// Requirements: PR-004, MR-006, AC-012（E-164：草稿区与访问账本的持久化路径 + 0054 迁移）
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KnowledgeDraftService } from "@/src/modules/knowledge/application/draft-service";
import { KnowledgeService } from "@/src/modules/knowledge/application/service";
import { PostgresFileAccessLogRepository } from "@/src/modules/knowledge/infrastructure/postgres-access-log-repository";
import { PostgresKnowledgeDraftRepository } from "@/src/modules/knowledge/infrastructure/postgres-draft-repository";
import { PostgresKnowledgeRepository } from "@/src/modules/knowledge/infrastructure/postgres-repository";
import { InMemoryFileStore } from "@/src/platform/storage/file-store";
import type { DatabaseExecutor, SqlPrimitive, TransactionalDatabase } from "@/src/platform/database/executor";
import { createDevelopmentRequestContext, DEMO_MANAGER_ID, DEMO_TENANT_ID } from "@/src/platform/context/development-context";

const OTHER_TENANT_ID = "00000000-0000-4000-8000-0000000000ff";
const OTHER_USER_ID = "10000000-0000-4000-8000-0000000000ff";
const MIGRATIONS = [
  "0001_foundation.sql", "0002_management_loop.sql", "0003_agent_platform.sql", "0004_connector_platform.sql",
  "0005_workflow_knowledge.sql", "0006_strategy_organization_talent.sql", "0007_client_platform.sql",
  "0008_security_hardening.sql", "0009_atomic_audit.sql", "0010_immutable_audit.sql", "0011_enterprise_governance.sql",
  "0012_enterprise_acceptance.sql", "0013_connector_test_notifications.sql", "0014_durable_runtime.sql",
  "0015_agent_job_control.sql", "0016_management_intelligence.sql", "0017_work_command_center.sql",
  "0018_work_message_pools.sql", "0019_work_task_handoffs.sql", "0023_work_artifact_evidence_chain.sql",
  "0043_work_task_templates.sql", "0045_work_task_progress_tracking.sql", "0046_work_task_handoff_card.sql",
  "0047_announcement_center.sql", "0048_work_package_subtasks.sql", "0049_work_task_notifications.sql",
  "0050_task_reminder_scheduler.sql", "0051_task_notification_retention.sql", "0052_task_notification_channel_worker.sql",
  "0053_enterprise_file_library.sql", "0054_file_drafts_and_access_log.sql",
];

const FIXED_NOW = new Date("2026-09-10T09:00:00.000Z");
const pdf = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x44]);

describe("Postgres 草稿区与访问账本（E-164）", () => {
  let database: PGlite;
  let adapter: TransactionalDatabase;
  let draftRepository: PostgresKnowledgeDraftRepository;
  let accessLog: PostgresFileAccessLogRepository;
  let service: KnowledgeDraftService;
  let knowledge: KnowledgeService;

  beforeEach(async () => {
    database = new PGlite();
    for (const file of MIGRATIONS) await database.exec(await readFile(path.resolve("src/platform/database/migrations", file), "utf8"));
    const executor: DatabaseExecutor = { async query<T extends Record<string, unknown>>(sql: string, params: SqlPrimitive[] = []) { return (await database.query<T>(sql, params as never[])).rows; } };
    adapter = {
      ...executor,
      async withTenant<T>(tenantId: string, work: (scoped: DatabaseExecutor) => Promise<T>) {
        await database.query("SELECT set_config('app.tenant_id',$1,false)", [tenantId]);
        return work(executor);
      },
      async close() { await database.close(); },
    };
    await database.query("INSERT INTO tenants(id,slug,name,status) VALUES($1,'demo','Demo','active')", [DEMO_TENANT_ID]);
    await database.query("INSERT INTO tenants(id,slug,name,status) VALUES($1,'other','Other','active')", [OTHER_TENANT_ID]);
    await database.query("SELECT set_config('app.tenant_id',$1,false)", [DEMO_TENANT_ID]);
    await database.query("INSERT INTO users(id,tenant_id,display_name,email,status) VALUES($1,$2,'Manager','manager@example.test','active')", [DEMO_MANAGER_ID, DEMO_TENANT_ID]);
    await database.query("INSERT INTO users(id,tenant_id,display_name,email,status) VALUES($1,$2,'Other','other@example.test','active')", [OTHER_USER_ID, OTHER_TENANT_ID]);

    draftRepository = new PostgresKnowledgeDraftRepository(adapter);
    accessLog = new PostgresFileAccessLogRepository(adapter);
    const files = new InMemoryFileStore();
    knowledge = new KnowledgeService(new PostgresKnowledgeRepository(adapter), () => FIXED_NOW, files, undefined, accessLog);
    service = new KnowledgeDraftService(draftRepository, knowledge, () => FIXED_NOW, files, undefined, accessLog);

    // 应用角色：**非超级用户、非表属主**。RLS 只对这类角色真正生效——
    // 超级用户（本机 dev 的 `postgres`、PGlite 的默认会话）会绕过 RLS，连 FORCE 也拦不住。
    // 因此"策略到底有没有用"必须在应用角色下验证，否则测的只是"显式 WHERE 写对了"。
    await database.query("CREATE ROLE nexus_app_test");
    await database.query("GRANT USAGE ON SCHEMA public TO nexus_app_test");
    await database.query("GRANT SELECT, INSERT, UPDATE, DELETE ON file_drafts, file_access_log TO nexus_app_test");
  });

  afterEach(async () => { await database.close(); });

  /** 在应用角色下执行（策略生效），执行完恢复超级用户会话。 */
  async function asAppRole<T>(work: () => Promise<T>): Promise<T> {
    await database.query("SET ROLE nexus_app_test");
    try { return await work(); } finally { await database.query("RESET ROLE"); }
  }

  it("迁移 0054 生效：草稿行的两种形态可落库，缺正文缺文件的空壳被约束拦住", async () => {
    const owner = createDevelopmentRequestContext("draft-postgres");
    const text = await service.createTextDraft(owner, { title: "分级办法草稿", content: "第一条 目的。", category: "policy" });
    const row = (await database.query<{ kind: string; status: string; content: string; content_digest: string; scope: Record<string, unknown> }>(
      "SELECT kind,status,content,content_digest,scope FROM file_drafts WHERE id=$1", [text.id],
    )).rows[0];
    expect(row).toMatchObject({ kind: "text", status: "draft", content: "第一条 目的。" });
    expect(row.content_digest).toBe(text.contentDigest);

    // 只有存储引用、没有文件元数据的行不合法（文件型必须元数据齐全）。
    await expect(database.query(
      `INSERT INTO file_drafts(id,tenant_id,owner_id,kind,title,category,classification,storage_ref,content_digest,expires_at,created_at)
       VALUES($1,$2,$3,'file','缺元数据','other','internal','local://x',$4,now()+interval '1 day',now())`,
      ["99999999-9999-4999-8999-999999999990", DEMO_TENANT_ID, DEMO_MANAGER_ID, "c".repeat(64)],
    )).rejects.toThrow(/file_drafts_payload_check|file_drafts_storage_ref_check/);

    // 过期时间必须晚于创建时间：不允许插入"出生即过期"或"永不过期"的草稿。
    await expect(database.query(
      `INSERT INTO file_drafts(id,tenant_id,owner_id,kind,title,category,classification,content,content_digest,expires_at,created_at)
       VALUES($1,$2,$3,'text','时间倒挂','other','internal','正文',$4,now()-interval '1 day',now())`,
      ["99999999-9999-4999-8999-999999999991", DEMO_TENANT_ID, DEMO_MANAGER_ID, "d".repeat(64)],
    )).rejects.toThrow(/file_drafts_expiry_check/);
  });

  it("仓储：按生成者查、状态只能转移一次、清理只删过期草稿", async () => {
    const owner = createDevelopmentRequestContext("draft-repo");
    const expiring = await service.createTextDraft(owner, { title: "一小时后过期", content: "正文。", ttlMs: 60 * 60 * 1000 });
    const stable = await service.createTextDraft(owner, { title: "七天后过期", content: "正文。" });

    expect((await draftRepository.listDrafts(DEMO_TENANT_ID, { ownerId: DEMO_MANAGER_ID })).map((draft) => draft.id).sort())
      .toEqual([expiring.id, stable.id].sort());
    expect(await draftRepository.listDrafts(DEMO_TENANT_ID, { ownerId: OTHER_USER_ID })).toEqual([]);
    expect(await draftRepository.listDrafts(DEMO_TENANT_ID, { status: "promoted" })).toEqual([]);

    // 晋升痕迹只能指向**真实存在**的条目（外键约束挡住编造的 documentId）。
    const published = await knowledge.publish(owner, { title: "正式条目", content: "正文。", classification: "internal" });
    const later = new Date(FIXED_NOW.getTime() + 2 * 60 * 60 * 1000);
    const expiredRows = await draftRepository.listExpiredDrafts(DEMO_TENANT_ID, later, 10);
    expect(expiredRows.map((draft) => draft.id)).toEqual([expiring.id]);
    // 还没过期的草稿即使被点名也不会被删（`deleteDrafts` 的条件里有状态与时间双重约束）。
    expect(await draftRepository.deleteDrafts(DEMO_TENANT_ID, [stable.id], later)).toEqual([]);
    const removed = await draftRepository.deleteDrafts(DEMO_TENANT_ID, [expiring.id], later);
    expect(removed.map((draft) => draft.id)).toEqual([expiring.id]);
    expect(await draftRepository.getDraft(DEMO_TENANT_ID, expiring.id)).toBeNull();

    // 状态转移只能从 draft 出发一次。
    expect(await draftRepository.markDraftPromoted(DEMO_TENANT_ID, stable.id, published.document.id, later)).toBe(true);
    expect(await draftRepository.markDraftPromoted(DEMO_TENANT_ID, stable.id, published.document.id, later)).toBe(false);
    expect((await draftRepository.getDraft(DEMO_TENANT_ID, stable.id))?.promotedDocumentId).toBe(published.document.id);
  });

  it("租户隔离：应用角色下 FORCE RLS 生效（跨租户读不到、写不进），超级用户连接则形同虚设", async () => {
    const owner = createDevelopmentRequestContext("draft-rls");
    const draft = await service.createTextDraft(owner, { title: "租户内草稿", content: "正文。" });
    expect((await accessLog.listFileAccess(DEMO_TENANT_ID)).length).toBeGreaterThan(0);

    // 先把会话切到另一个租户：**超级用户**照样能读到别的租户的行——这就是"RLS 需要应用角色"的证据。
    await database.query("SELECT set_config('app.tenant_id',$1,false)", [OTHER_TENANT_ID]);
    const viaSuperuser = await database.query<{ count: number }>("SELECT count(*)::int AS count FROM file_drafts WHERE tenant_id=$1", [DEMO_TENANT_ID]);
    expect(Number(viaSuperuser.rows[0].count)).toBe(1);

    await asAppRole(async () => {
      const hidden = await database.query<{ count: number }>("SELECT count(*)::int AS count FROM file_drafts WHERE tenant_id=$1", [DEMO_TENANT_ID]);
      expect(Number(hidden.rows[0].count)).toBe(0);
      const hiddenLog = await database.query<{ count: number }>("SELECT count(*)::int AS count FROM file_access_log WHERE tenant_id=$1", [DEMO_TENANT_ID]);
      expect(Number(hiddenLog.rows[0].count)).toBe(0);
      // 写入同样过策略：往别的租户插一行会被 WITH CHECK 挡掉。
      await expect(database.query(
        `INSERT INTO file_access_log(id,tenant_id,actor_type,actor_id,action,domain,target_id,decision)
         VALUES($1,$2,'user',$3,'read_content','draft','x','auto')`,
        ["99999999-9999-4999-8999-999999999993", DEMO_TENANT_ID, OTHER_USER_ID],
      )).rejects.toThrow(/row-level security/);
    });

    // 切回本租户后，应用角色能看到自己的草稿与账本（隔离没把合法访问一起挡掉）。
    await database.query("SELECT set_config('app.tenant_id',$1,false)", [DEMO_TENANT_ID]);
    await asAppRole(async () => {
      const visible = await database.query<{ count: number }>("SELECT count(*)::int AS count FROM file_drafts WHERE tenant_id=$1", [DEMO_TENANT_ID]);
      expect(Number(visible.rows[0].count)).toBe(1);
    });
    expect(await draftRepository.getDraft(DEMO_TENANT_ID, draft.id)).not.toBeNull();
  });

  it("访问账本：裁决先落库、结果后回填；system 行没有 actor_id", async () => {
    const entry = await accessLog.appendFileAccess({
      tenantId: DEMO_TENANT_ID, actorType: "user", actorId: DEMO_MANAGER_ID, runId: null as never,
      traceId: "trace-1", action: "publish", domain: "draft", targetId: "draft-1", decision: "ask",
      detail: { confirmed: true }, occurredAt: FIXED_NOW.toISOString(),
    });
    expect(entry.outcome).toBe("attempted");
    await accessLog.settleFileAccess(DEMO_TENANT_ID, entry.id, "succeeded", { documentId: "doc-1" });
    const stored = (await accessLog.listFileAccess(DEMO_TENANT_ID, { targetId: "draft-1" }))[0];
    expect(stored).toMatchObject({ decision: "ask", outcome: "succeeded", actorType: "user", actorId: DEMO_MANAGER_ID });
    expect(stored.detail).toMatchObject({ confirmed: true, documentId: "doc-1" });

    // 常驻清理以 system 身份记账：有 actor_type 就不能有 actor_id（约束保证"不冒名"）。
    const system = await accessLog.appendFileAccess({
      tenantId: DEMO_TENANT_ID, actorType: "system", action: "prune", domain: "draft", targetId: "draft-2",
      decision: "auto", outcome: "succeeded", reasonCode: "DRAFT_EXPIRED", detail: {},
    });
    expect(system.actorId).toBeUndefined();
    await expect(database.query(
      `INSERT INTO file_access_log(id,tenant_id,actor_type,actor_id,action,domain,target_id,decision)
       VALUES($1,$2,'system',$3,'prune','draft','x','auto')`,
      ["99999999-9999-4999-8999-999999999992", DEMO_TENANT_ID, DEMO_MANAGER_ID],
    )).rejects.toThrow(/file_access_log_actor_attribution_check/);
  });

  it("账本不可篡改：除 outcome/detail 外的字段改不动，已回填的行不能改判", async () => {
    const entry = await accessLog.appendFileAccess({
      tenantId: DEMO_TENANT_ID, actorType: "user", actorId: DEMO_MANAGER_ID, action: "read_content",
      domain: "library", targetId: "doc-immutable", decision: "auto", detail: {},
    });
    // 篡改裁决本身（把 deny 改成 auto 之类）必须被数据库拒绝。
    await expect(database.query("UPDATE file_access_log SET decision='deny' WHERE id=$1", [entry.id]))
      .rejects.toThrow(/FILE_ACCESS_LOG_IMMUTABLE/);
    await expect(database.query("UPDATE file_access_log SET target_id='other' WHERE id=$1", [entry.id]))
      .rejects.toThrow(/FILE_ACCESS_LOG_IMMUTABLE/);
    await expect(database.query("UPDATE file_access_log SET actor_id=$2 WHERE id=$1", [entry.id, OTHER_USER_ID]))
      .rejects.toThrow(/FILE_ACCESS_LOG_IMMUTABLE/);

    // 允许的更新只有两个字段：outcome 与 detail。
    await accessLog.settleFileAccess(DEMO_TENANT_ID, entry.id, "succeeded", { ok: true });
    expect((await accessLog.listFileAccess(DEMO_TENANT_ID, { targetId: "doc-immutable" }))[0]).toMatchObject({ outcome: "succeeded" });
    // 回填一次之后就不能改判：否则一次成功执行过的动作可以被事后写成失败。
    await expect(database.query("UPDATE file_access_log SET outcome='failed' WHERE id=$1", [entry.id]))
      .rejects.toThrow(/FILE_ACCESS_LOG_ALREADY_SETTLED/);

    // detail 有 4000 字符上限：调用方可控的 jsonb 不能变成撑爆账本的通道。
    await expect(accessLog.settleFileAccess(DEMO_TENANT_ID, entry.id, "succeeded", { blob: "x".repeat(5000) }))
      .resolves.toBeUndefined();
    const oversized = await database.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM file_access_log WHERE id=$1 AND length(detail::text) > 4000", [entry.id],
    );
    expect(Number(oversized.rows[0].count)).toBe(0);
  });

  it("删除策略：应用角色下近期账本行删不掉、晋升过的草稿删不掉，仍是 draft 的行可以删", async () => {
    const owner = createDevelopmentRequestContext("draft-delete-policy");
    const draft = await service.createTextDraft(owner, { title: "会被晋升的草稿", content: "正文。" });
    const doomed = await service.createTextDraft(owner, { title: "待清理草稿", content: "正文。", ttlMs: 60 * 60 * 1000 });
    const published = await knowledge.publish(owner, { title: "正式条目", content: "正文。", classification: "internal" });
    await draftRepository.markDraftPromoted(DEMO_TENANT_ID, draft.id, published.document.id, FIXED_NOW);
    const logEntry = await accessLog.appendFileAccess({
      tenantId: DEMO_TENANT_ID, actorType: "user", actorId: DEMO_MANAGER_ID, action: "read_content",
      domain: "library", targetId: published.document.id, decision: "auto", detail: {},
    });

    await asAppRole(async () => {
      // 晋升痕迹是"某个正式条目由哪份草稿晋升而来"的唯一线索：策略层直接不许删。
      const refusedDraft = await database.query("DELETE FROM file_drafts WHERE id=$1 RETURNING id", [draft.id]);
      expect(refusedDraft.rows).toEqual([]);
      // 近期账本行同理（留存批次只能删半年以前的行）。
      const refusedLog = await database.query("DELETE FROM file_access_log WHERE id=$1 RETURNING id", [logEntry.id]);
      expect(refusedLog.rows).toEqual([]);
      // 正常清理路径不受影响：仍是 draft 的行可以删。
      const allowedDraft = await database.query("DELETE FROM file_drafts WHERE id=$1 RETURNING id", [doomed.id]);
      expect(allowedDraft.rows).toHaveLength(1);
    });

    expect((await draftRepository.getDraft(DEMO_TENANT_ID, draft.id))?.status).toBe("promoted");
    // 账本里这条条目的记录还在：一行 publish（谁建的）+ 一行 read_content（谁读过内容）。
    expect((await accessLog.listFileAccess(DEMO_TENANT_ID, { targetId: published.document.id })).map((entry) => entry.action).sort())
      .toEqual(["publish", "read_content"]);
  });

  it("端到端：草稿落库 → 人确认 → 入库后 documents/document_versions/file_drafts 三处一致", async () => {
    const owner = createDevelopmentRequestContext("draft-promote-postgres");
    const draft = await service.createFileDraft(owner, {
      title: "转正评估标准", category: "standard", classification: "internal",
      fileName: "standard.pdf", mediaType: "application/pdf", bytes: pdf(),
    });
    const result = await service.promoteDraft(owner, draft.id, { confirmed: true, confirmationRef: "approval:1" });

    const documentRow = (await database.query<{ kind: string; category: string; status: string; current_version: number }>(
      "SELECT kind,category,status,current_version FROM documents WHERE id=$1", [result.documentId],
    )).rows[0];
    expect(documentRow).toMatchObject({ kind: "file", category: "standard", status: "published", current_version: 1 });

    const versionRow = (await database.query<{ file_name: string; storage_ref: string; content_digest: string }>(
      "SELECT file_name,storage_ref,content_digest FROM document_versions WHERE document_id=$1 AND version=1", [result.documentId],
    )).rows[0];
    expect(versionRow.file_name).toBe("standard.pdf");
    // 内容寻址：草稿与正式条目引用同一个对象（晋升不复制字节）。
    expect(versionRow.storage_ref).toBe(draft.storageRef);
    expect(versionRow.content_digest).toBe(draft.contentDigest);

    const draftRow = (await database.query<{ status: string; promoted_document_id: string }>(
      "SELECT status,promoted_document_id FROM file_drafts WHERE id=$1", [draft.id],
    )).rows[0];
    expect(draftRow).toMatchObject({ status: "promoted", promoted_document_id: result.documentId });

    const logRow = (await database.query<{ decision: string; outcome: string; detail: Record<string, unknown> }>(
      "SELECT decision,outcome,detail FROM file_access_log WHERE target_id=$1 AND action='publish'", [draft.id],
    )).rows[0];
    expect(logRow).toMatchObject({ decision: "ask", outcome: "succeeded" });
    expect(logRow.detail).toMatchObject({ confirmed: true, confirmationRef: "approval:1", documentId: result.documentId });
  });
});
