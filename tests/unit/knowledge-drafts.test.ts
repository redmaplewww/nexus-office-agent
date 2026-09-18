// Requirements: PR-004, PR-008, MR-006, AC-012（E-164：草稿区、人工确认入库与文件访问账本）
import { describe, expect, it } from "vitest";
import { KnowledgeDraftService } from "@/src/modules/knowledge/application/draft-service";
import { KnowledgeService } from "@/src/modules/knowledge/application/service";
import { InMemoryKnowledgeRepository } from "@/src/modules/knowledge/infrastructure/in-memory-repository";
import { InMemoryKnowledgeDraftRepository } from "@/src/modules/knowledge/infrastructure/in-memory-draft-repository";
import { InMemoryFileAccessLogRepository } from "@/src/modules/knowledge/infrastructure/in-memory-access-log-repository";
import { decideFileAccess } from "@/src/modules/knowledge/domain/file-access";
import { DRAFT_TTL_MS } from "@/src/modules/knowledge/domain/draft";
import { InMemoryFileStore } from "@/src/platform/storage/file-store";
import { createDevelopmentRequestContext, DEMO_MANAGER_ID, DEMO_TENANT_ID } from "@/src/platform/context/development-context";
import type { RequestContext } from "@/src/platform/context/request-context";

const OTHER_ID = "10000000-0000-4000-8000-000000000002";
const FIXED_NOW = new Date("2026-09-10T09:00:00.000Z");

function fixture(now: () => Date = () => FIXED_NOW) {
  const repository = new InMemoryKnowledgeRepository(false);
  const draftRepository = new InMemoryKnowledgeDraftRepository();
  const files = new InMemoryFileStore();
  const log = new InMemoryFileAccessLogRepository();
  const knowledge = new KnowledgeService(repository, now, files, undefined, log);
  const drafts = new KnowledgeDraftService(draftRepository, knowledge, now, files, undefined, log);
  return { repository, draftRepository, files, log, knowledge, drafts };
}

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return { ...createDevelopmentRequestContext("draft-owner"), ...overrides };
}

/** 只读身份：有读权限、没有写权限，用来验证"权限判定在门禁里"而不是在服务层。 */
function reader(overrides: Partial<RequestContext> = {}): RequestContext {
  return context({ actorId: OTHER_ID, permissions: ["document:read"], roles: ["project_manager"], ...overrides });
}

const pdf = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x43]);

describe("E-164 草稿区：写入与可见性", () => {
  it("Agent 可以自行写草稿（write_draft 是 R1 自动放行），并且草稿不进检索", async () => {
    const { drafts, knowledge } = fixture();
    const owner = context();
    const draft = await drafts.createTextDraft(owner, {
      title: "实习生协议要点备忘", content: "实习生协议必须写明保密义务与竞业限制范围。",
      category: "agreement", byAgent: true, runId: "9a000000-0000-4000-8000-000000000001",
    });

    expect(draft).toMatchObject({ kind: "text", status: "draft", ownerId: DEMO_MANAGER_ID, tenantId: DEMO_TENANT_ID, classification: "internal" });
    expect(draft.contentDigest).toMatch(/^[a-f0-9]{64}$/);
    // 草稿没有切块，因此**检索不到**：Agent 无法用检索把别人的半成品当依据。
    expect(await knowledge.search(owner, "实习生协议")).toEqual([]);
    expect(await drafts.listDrafts(owner)).toHaveLength(1);
  });

  it("草稿只有生成者本人可读：同事读当作不存在，列表也只列自己的，且账本留下试探痕迹", async () => {
    const { drafts, log } = fixture();
    const owner = context();
    const draft = await drafts.createTextDraft(owner, { title: "内部备忘", content: "待确认的初稿。" });

    const colleague = reader();
    // **越权与不存在同响应**：草稿是私有草稿纸，连"这个 id 存在"都不告诉别人（与正式条目一致）。
    await expect(drafts.readDraft(colleague, draft.id)).rejects.toThrow("DRAFT_NOT_FOUND");
    await expect(drafts.readDraft(colleague, "85000000-0000-4000-8000-0000000000ff")).rejects.toThrow("DRAFT_NOT_FOUND");
    expect(await drafts.listDrafts(colleague)).toEqual([]);
    // 但账本里照实记了一行：审计要能看到"有人拿别人的草稿 id 来试过"。
    const denied = await log.listFileAccess(DEMO_TENANT_ID, { targetId: draft.id });
    expect(denied.some((entry) => entry.decision === "deny" && entry.reasonCode === "FILE_DRAFT_OWNER_ONLY" && entry.outcome === "failed")).toBe(true);

    // 管理员是唯一的例外（内核第 6 条显式放行）：支撑/审计场景要能处理"生成者已离职"的草稿，
    // 但列表仍然只按生成者过滤，不会因为管理员身份就把全租户草稿铺开。
    const admin = reader({ permissions: ["document:read", "document:admin"] });
    expect((await drafts.readDraft(admin, draft.id)).text).toBe("待确认的初稿。");
    expect(await drafts.listDrafts(admin)).toEqual([]);
  });

  it("受限密级的草稿：Agent 建不了（不进模型），人自己建可以", async () => {
    const { drafts } = fixture();
    const owner = context();
    await expect(drafts.createTextDraft(owner, { title: "受限草稿", content: "受控内容。", classification: "restricted", byAgent: true }))
      .rejects.toThrow("DRAFT_DENIED:FILE_CLASSIFICATION_RESTRICTED");
    const human = await drafts.createTextDraft(owner, { title: "受限草稿", content: "受控内容。", classification: "restricted" });
    expect(human.classification).toBe("restricted");
  });

  it("没有 document:create 权限的身份写不了草稿（权限判定只有门禁一处）", async () => {
    const { drafts } = fixture();
    await expect(drafts.createTextDraft(reader(), { title: "越权草稿", content: "正文。" }))
      .rejects.toThrow("DRAFT_DENIED:POLICY_PERMISSION_MISSING");
  });

  it("跨租户不可见：换一个租户上下文既读不到也列不到", async () => {
    const { drafts } = fixture();
    const owner = context();
    const draft = await drafts.createTextDraft(owner, { title: "租户内草稿", content: "正文。" });
    const foreign = context({ tenantId: "00000000-0000-4000-8000-0000000000ff" });
    expect(await drafts.listDrafts(foreign)).toEqual([]);
    await expect(drafts.readDraft(foreign, draft.id)).rejects.toThrow("DRAFT_NOT_FOUND");
  });
});

describe("E-164 草稿区：文件型草稿", () => {
  it("文件草稿的字节进对象存储、摘要可核对，读回与写入一致", async () => {
    const { drafts, files } = fixture();
    const draft = await drafts.createFileDraft(context(), {
      title: "协议扫描件", fileName: "intern.pdf", mediaType: "application/pdf", bytes: pdf(),
    });

    expect(draft).toMatchObject({ kind: "file", fileName: "intern.pdf", mediaType: "application/pdf", sizeBytes: pdf().byteLength });
    expect(draft.storageRef).toMatch(/^local:\/\//);
    expect(Array.from(await files.get(draft.storageRef!))).toEqual(Array.from(pdf()));

    const read = await drafts.readDraft(context(), draft.id);
    expect(Array.from(read.bytes!)).toEqual(Array.from(pdf()));
  });

  it("大小/类型/空文件在写对象之前就被拒（不产生孤儿字节）", async () => {
    const { drafts, files } = fixture();
    const owner = context();
    const base = { title: "标准文件", fileName: "s.pdf", mediaType: "application/pdf" };

    await expect(drafts.createFileDraft(owner, { ...base, bytes: new Uint8Array() })).rejects.toThrow("FILE_EMPTY");
    await expect(drafts.createFileDraft(owner, { ...base, bytes: new Uint8Array(26 * 1024 * 1024) })).rejects.toThrow("DOCUMENT_FILE_TOO_LARGE");
    await expect(drafts.createFileDraft(owner, { ...base, mediaType: "application/x-msdownload", bytes: pdf() })).rejects.toThrow("DOCUMENT_FILE_TYPE_NOT_ALLOWED");
    await expect(drafts.createFileDraft(owner, { ...base, fileName: "  ", bytes: pdf() })).rejects.toThrow("DOCUMENT_FILE_NAME_INVALID");
    await expect(drafts.createFileDraft(owner, { ...base, title: "  ", bytes: pdf() })).rejects.toThrow("DRAFT_TITLE_REQUIRED");

    // 没有落到草稿表，也没有留下对象。
    expect(await drafts.listDrafts(owner)).toEqual([]);
    expect(files.size).toBe(0);
  });

  it("写库失败时只回收本次新建的对象：不会删掉被正式条目共享的同一份字节", async () => {
    const { drafts, draftRepository, knowledge, files } = fixture();
    const owner = context();
    // 先让同一份字节成为正式条目（对象存储按摘要存一份，草稿与条目共享它）。
    const published = await knowledge.publishFile(owner, {
      title: "已入库的协议", category: "agreement", classification: "internal",
      fileName: "shared.pdf", mediaType: "application/pdf", bytes: pdf(),
    });

    draftRepository.saveDraft = async () => { throw new Error("DB_WRITE_FAILED"); };
    await expect(drafts.createFileDraft(owner, {
      title: "失败的文件草稿", fileName: "shared.pdf", mediaType: "application/pdf", bytes: pdf(),
    })).rejects.toThrow("DB_WRITE_FAILED");

    // 共享对象仍在：正式条目依然可以下载出完整字节（这正是 `created` 标志要防的那类事故）。
    const downloaded = await knowledge.downloadFile(owner, published.document.id, {});
    expect(Array.from(downloaded.bytes)).toEqual(Array.from(pdf()));
    expect(files.size).toBe(1);
  });

  it("新建对象在写库失败时被回收：不留下没人引用的孤儿字节", async () => {
    const { drafts, draftRepository, files } = fixture();
    draftRepository.saveDraft = async () => { throw new Error("DB_WRITE_FAILED"); };
    await expect(drafts.createFileDraft(context(), {
      title: "第一次上传", fileName: "orphan.pdf", mediaType: "application/pdf", bytes: pdf(),
    })).rejects.toThrow("DB_WRITE_FAILED");
    expect(files.size).toBe(0);
  });
});

describe("E-164 草稿区：TTL 与过期清理", () => {
  it("默认存活 7 天，越界的 TTL 直接被拒（不允许出现永久草稿）", async () => {
    const { drafts } = fixture();
    const draft = await drafts.createTextDraft(context(), { title: "默认 TTL", content: "正文。" });
    expect(Date.parse(draft.expiresAt) - Date.parse(draft.createdAt)).toBe(DRAFT_TTL_MS);

    await expect(drafts.createTextDraft(context(), { title: "永久草稿", content: "正文。", ttlMs: 0 })).rejects.toThrow("DRAFT_TTL_INVALID");
    await expect(drafts.createTextDraft(context(), { title: "超长草稿", content: "正文。", ttlMs: 31 * 24 * 60 * 60 * 1000 })).rejects.toThrow("DRAFT_TTL_INVALID");
    const short = await drafts.createTextDraft(context(), { title: "一小时草稿", content: "正文。", ttlMs: 60 * 60 * 1000 });
    expect(Date.parse(short.expiresAt) - Date.parse(short.createdAt)).toBe(60 * 60 * 1000);
  });

  it("过期草稿读不到（内核第 5 条），清理只删已过期且仍是 draft 的行，并逐条记账", async () => {
    let clock = FIXED_NOW;
    const { drafts, log } = fixture(() => clock);
    const owner = context();
    const expired = await drafts.createTextDraft(owner, { title: "会过期的草稿", content: "正文。", ttlMs: 60 * 60 * 1000 });
    const alive = await drafts.createTextDraft(owner, { title: "还早的草稿", content: "正文。", ttlMs: 7 * 24 * 60 * 60 * 1000 });

    clock = new Date(FIXED_NOW.getTime() + 2 * 60 * 60 * 1000);
    await expect(drafts.readDraft(owner, expired.id)).rejects.toThrow("DRAFT_DENIED:FILE_EXPIRED");
    const pruned = await drafts.pruneExpiredDrafts({ tenantId: DEMO_TENANT_ID });

    expect(pruned.pruned.map((draft) => draft.id)).toEqual([expired.id]);
    expect((await drafts.listDrafts(owner)).map((draft) => draft.id)).toEqual([alive.id]);
    // 系统身份的清理痕迹：谁在什么时候清掉了哪份草稿必须可查。
    const entries = await log.listFileAccess(DEMO_TENANT_ID, { targetId: expired.id });
    expect(entries.some((entry) => entry.action === "prune" && entry.actorType === "system" && entry.actorId === undefined)).toBe(true);
  });
});

describe("E-164 草稿区：人工确认后入库", () => {
  it("没有确认就不入库：ask 裁决 + 未确认 = 拒绝，草稿仍是 draft，账本留下被拒记录", async () => {
    const { drafts, knowledge, log } = fixture();
    const owner = context();
    const draft = await drafts.createTextDraft(owner, { title: "待确认的制度草稿", content: "第一条 目的。", category: "policy" });

    await expect(drafts.promoteDraft(owner, draft.id, { confirmed: false })).rejects.toThrow("DRAFT_CONFIRMATION_REQUIRED");
    const stored = (await drafts.listDrafts(owner))[0];
    expect(stored.status).toBe("draft");
    expect(stored.promotedDocumentId).toBeUndefined();
    expect(await knowledge.listLibrary(owner)).toEqual([]);
    const entries = await log.listFileAccess(DEMO_TENANT_ID, { targetId: draft.id });
    expect(entries.find((entry) => entry.action === "publish")).toMatchObject({ decision: "ask", outcome: "failed" });
  });

  it("确认后入库：条目出现在企业库、草稿留下 promoted 与 documentId 痕迹，且不能重复入库", async () => {
    const { drafts, knowledge, log } = fixture();
    const owner = context();
    const draft = await drafts.createTextDraft(owner, {
      title: "数据分级管理办法（草稿）", content: "第一条 目的。\n\n第二条 适用范围。", category: "policy", summary: "分级与适用范围。",
    });
    const result = await drafts.promoteDraft(owner, draft.id, { confirmed: true, confirmationRef: "approval:handoff-1" });

    expect(result.kind).toBe("text");
    const library = await knowledge.listLibrary(owner);
    expect(library.map((item) => item.id)).toEqual([result.documentId]);
    const stored = await drafts.listDrafts(owner);
    expect(stored[0]).toMatchObject({ status: "promoted", promotedDocumentId: result.documentId });
    // 入库后正文可被检索到（草稿阶段检索不到，入库后是正式依据）。
    expect((await knowledge.search(owner, "适用范围")).length).toBeGreaterThan(0);

    await expect(drafts.promoteDraft(owner, draft.id, { confirmed: true })).rejects.toThrow("DRAFT_STATUS_NOT_PROMOTABLE:promoted");
    const entries = await log.listFileAccess(DEMO_TENANT_ID, { targetId: draft.id });
    // 一次成功的入库只留一条 publish 记录：裁决是 ask（会让文件成为企业正式依据），确认后执行成功。
    expect(entries.filter((entry) => entry.action === "publish")).toHaveLength(1);
    expect(entries.find((entry) => entry.action === "publish")).toMatchObject({ decision: "ask", outcome: "succeeded" });
    expect(entries.find((entry) => entry.action === "publish")?.detail).toMatchObject({ confirmed: true, confirmationRef: "approval:handoff-1" });
  });

  it("文件草稿入库：字节成为正式条目的一部分，可按版本下载，摘要与草稿一致", async () => {
    const { drafts, knowledge, files } = fixture();
    const owner = context();
    const draft = await drafts.createFileDraft(owner, {
      title: "实习生协议（2026）", category: "agreement", classification: "confidential",
      scope: { allowedRoleCodes: ["enterprise_manager"] },
      fileName: "intern-2026.pdf", mediaType: "application/pdf", bytes: pdf(),
    });
    const result = await drafts.promoteDraft(owner, draft.id, { confirmed: true });

    expect(result.kind).toBe("file");
    const described = await knowledge.describeDocument(owner, result.documentId, { orgUnitIds: [], positionNames: [] });
    expect(described.document).toMatchObject({ kind: "file", category: "agreement", classification: "confidential" });
    expect(described.document.access.allowedRoleCodes).toEqual(["enterprise_manager"]);
    const downloaded = await knowledge.downloadFile(owner, result.documentId, {});
    expect(Array.from(downloaded.bytes)).toEqual(Array.from(pdf()));
    expect(downloaded.contentDigest).toBe(draft.contentDigest);
    // 内容寻址的直接好处：晋升没有复制字节，草稿与条目引用同一个对象。
    expect(files.size).toBe(1);
  });

  it("不能晋升别人的草稿（不属于我的草稿当作不存在，管理员例外）", async () => {
    const { drafts } = fixture();
    const owner = context();
    const draft = await drafts.createTextDraft(owner, { title: "别人的草稿", content: "正文。" });
    const colleague = reader({ permissions: ["document:read", "document:create", "document:update"] });
    await expect(drafts.promoteDraft(colleague, draft.id, { confirmed: true })).rejects.toThrow("DRAFT_NOT_FOUND");

    // 管理员可以（与 E-161 的"管理员可更新他人条目"同一口径：治理需要能处置离职同事留下的草稿）。
    const admin = reader({ permissions: ["document:read", "document:create", "document:update", "document:admin"] });
    const promoted = await drafts.promoteDraft(admin, draft.id, { confirmed: true });
    expect(promoted.kind).toBe("text");
    // 归属不因管理员代办而转移：条目仍挂在原生成者名下。
    expect((await drafts.listDrafts(owner))[0]).toMatchObject({ status: "promoted", ownerId: DEMO_MANAGER_ID });
  });

  it("晋升的目标域是企业库：Agent 无论怎么调都拿不到 publish 放行（内核第 10 条）", async () => {
    const owner = context();
    const decision = decideFileAccess({
      context: owner, byAgent: true, action: "publish",
      ref: { domain: "library", tenantId: DEMO_TENANT_ID, id: "draft-1", classification: "internal", ownerId: DEMO_MANAGER_ID, status: "published" },
    });
    expect(decision).toMatchObject({ decision: "deny", reason: "FILE_AGENT_LIBRARY_WRITE_FORBIDDEN" });
  });

  it("丢弃草稿：状态留下 discarded，再丢弃与再读取都被拒", async () => {
    const { drafts } = fixture();
    const owner = context();
    const draft = await drafts.createTextDraft(owner, { title: "不要的草稿", content: "正文。" });
    expect((await drafts.discardDraft(owner, draft.id)).status).toBe("discarded");
    await expect(drafts.discardDraft(owner, draft.id)).rejects.toThrow("DRAFT_STATUS_NOT_DISCARDABLE:discarded");
    // 作废的草稿连生成者本人都读不到了（内核把 discarded 映射为 revoked）。
    await expect(drafts.readDraft(owner, draft.id)).rejects.toThrow("DRAFT_DENIED:FILE_NOT_AVAILABLE");
  });
});

describe("E-164 访问账本：失败路径也要有结果", () => {
  it("对象缺失/摘要不符这类失败会回填 failed，不会停在 attempted", async () => {
    const { drafts, files, log } = fixture();
    const owner = context();
    const draft = await drafts.createFileDraft(owner, {
      title: "会被破坏的文件草稿", fileName: "x.pdf", mediaType: "application/pdf", bytes: pdf(),
    });

    // 模拟存储层出问题：对象被清掉 / 内容被改过。这两种情况下"读失败"必须可查，
    // 因为事后排查要分辨"人越权读"和"文件本身读不出来"。
    await files.delete(draft.storageRef!);
    await expect(drafts.readDraft(owner, draft.id)).rejects.toThrow("FILE_OBJECT_NOT_FOUND");
    const failed = await log.listFileAccess(DEMO_TENANT_ID, { targetId: draft.id });
    const readEntry = failed.find((entry) => entry.action === "read_content");
    expect(readEntry).toMatchObject({ decision: "auto", outcome: "failed" });
    expect(readEntry?.detail).toMatchObject({ error: "FILE_OBJECT_NOT_FOUND" });
  });

  it("企业库下载的失败同样回填 failed，并区分'不存在'与'没权限'", async () => {
    const { knowledge, files, log } = fixture();
    const owner = context();
    const published = await knowledge.publishFile(owner, {
      title: "标准文件", category: "standard", classification: "internal",
      fileName: "std.pdf", mediaType: "application/pdf", bytes: pdf(),
    });
    await files.delete(published.version.storageRef!);
    await expect(knowledge.downloadFile(owner, published.document.id, {})).rejects.toThrow("FILE_OBJECT_NOT_FOUND");
    const entries = await log.listFileAccess(DEMO_TENANT_ID, { targetId: published.document.id });
    expect(entries.find((entry) => entry.action === "read_content")).toMatchObject({ outcome: "failed" });

    // 不存在的条目：响应仍是 DOCUMENT_NOT_FOUND（不泄露存在性），但账本上记的是"条目不存在"。
    await expect(knowledge.downloadFile(owner, "85000000-0000-4000-8000-0000000000ff", {})).rejects.toThrow("DOCUMENT_NOT_FOUND");
    const missing = await log.listFileAccess(DEMO_TENANT_ID, { targetId: "85000000-0000-4000-8000-0000000000ff" });
    expect(missing[0]).toMatchObject({ decision: "deny", outcome: "failed", reasonCode: "DOCUMENT_NOT_FOUND" });
  });

  it("入库被拒的尝试也进账本：门禁裁决 + 拒绝码 + failed", async () => {
    const { knowledge, log } = fixture();
    const stranger = reader({ actorId: OTHER_ID, permissions: ["document:read"] });
    await expect(knowledge.publish(stranger, { title: "越权发布", content: "正文。", classification: "internal" }))
      .rejects.toThrow("POLICY_DENIED:PERMISSION_MISSING");
    const entries = await log.listFileAccess(DEMO_TENANT_ID);
    expect(entries.find((entry) => entry.action === "publish")).toMatchObject({
      decision: "deny", reasonCode: "POLICY_PERMISSION_MISSING", outcome: "failed",
    });
  });

  it("新建条目的账本行按**最终条目 id** 记录，而不是一个占位符", async () => {
    const { knowledge, log } = fixture();
    const published = await knowledge.publishFile(context(), {
      title: "新建条目", category: "standard", classification: "internal",
      fileName: "n.pdf", mediaType: "application/pdf", bytes: pdf(),
    });
    // 账本行必须能用条目 id 查到，否则"这条是谁建的"在审计时永远查不回来。
    const entries = await log.listFileAccess(DEMO_TENANT_ID, { targetId: published.document.id });
    expect(entries.filter((entry) => entry.action === "publish")).toHaveLength(1);
  });
});
