// Requirements: PR-006, SR-003（E-169：单文件 25MB 与每租户 5GB 配额）
import { describe, expect, it } from "vitest";
import { KnowledgeDraftService } from "@/src/modules/knowledge/application/draft-service";
import { KnowledgeService } from "@/src/modules/knowledge/application/service";
import { InMemoryKnowledgeRepository } from "@/src/modules/knowledge/infrastructure/in-memory-repository";
import { InMemoryKnowledgeDraftRepository } from "@/src/modules/knowledge/infrastructure/in-memory-draft-repository";
import { InMemoryFileAccessLogRepository } from "@/src/modules/knowledge/infrastructure/in-memory-access-log-repository";
import { DEFAULT_TENANT_QUOTA_BYTES, decideFileAccess } from "@/src/modules/knowledge/domain/file-access";
import { InMemoryFileStore } from "@/src/platform/storage/file-store";
import { resolveTenantQuotaBytes } from "@/src/modules/governance-workspace/runtime";
import { createDevelopmentRequestContext, DEMO_MANAGER_ID, DEMO_TENANT_ID } from "@/src/platform/context/development-context";
import type { RequestContext } from "@/src/platform/context/request-context";

const FIXED_NOW = new Date("2026-09-10T09:00:00.000Z");
const GB = 1024 * 1024 * 1024;

/** 配额上限由 fixture 传入；`undefined` 表示"不限制"。 */
function fixture(quotaBytes: number | undefined) {
  const repository = new InMemoryKnowledgeRepository(false);
  const draftRepository = new InMemoryKnowledgeDraftRepository();
  const files = new InMemoryFileStore();
  const log = new InMemoryFileAccessLogRepository();
  const knowledge = new KnowledgeService(repository, () => FIXED_NOW, files, undefined, log).withQuotaBytes(quotaBytes);
  const drafts = new KnowledgeDraftService(draftRepository, knowledge, () => FIXED_NOW, files, undefined, log).withQuotaBytes(quotaBytes);
  return { repository, draftRepository, files, log, knowledge, drafts };
}

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return { ...createDevelopmentRequestContext("quota-owner"), ...overrides };
}

/** 造一份指定大小的"PDF"（以 PDF 魔数开头，能过类型白名单）。 */
function bytesOf(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
  for (let index = 8; index < size; index += 7) bytes[index] = 0x20;
  return bytes;
}

describe("E-169 配额：环境变量映射", () => {
  it("未配置时取默认 5GB", () => {
    expect(resolveTenantQuotaBytes({})).toBe(DEFAULT_TENANT_QUOTA_BYTES);
    expect(DEFAULT_TENANT_QUOTA_BYTES).toBe(5 * GB);
  });

  it("NEXUS_FILE_QUOTA_GB 按 GB 换算", () => {
    expect(resolveTenantQuotaBytes({ NEXUS_FILE_QUOTA_GB: "2" })).toBe(2 * GB);
    expect(resolveTenantQuotaBytes({ NEXUS_FILE_QUOTA_GB: " 0.5 " })).toBe(Math.floor(0.5 * GB));
  });

  it("0 表示不限制；非法值退回默认而不是抛错（配额是运营约束，不是安全边界）", () => {
    expect(resolveTenantQuotaBytes({ NEXUS_FILE_QUOTA_GB: "0" })).toBeUndefined();
    expect(resolveTenantQuotaBytes({ NEXUS_FILE_QUOTA_GB: "-1" })).toBe(DEFAULT_TENANT_QUOTA_BYTES);
    expect(resolveTenantQuotaBytes({ NEXUS_FILE_QUOTA_GB: "abc" })).toBe(DEFAULT_TENANT_QUOTA_BYTES);
  });
});

describe("E-169 配额：草稿区写入", () => {
  it("配额充足时正常写入，用量反映在 quotaUsage 上", async () => {
    const { drafts } = fixture(1 * GB);
    await drafts.createFileDraft(context(), { title: "小文件", fileName: "a.pdf", mediaType: "application/pdf", bytes: bytesOf(1024) });

    const usage = await drafts.quotaUsage(context());
    expect(usage).toMatchObject({ draftUsedBytes: 1024, libraryUsedBytes: 0, quotaBytes: GB });
    expect(usage.remainingBytes).toBe(GB - 1024);
  });

  it("超过租户配额时拒绝，并给出 FILE_QUOTA_EXCEEDED（账本留痕）", async () => {
    const { drafts, log } = fixture(2048);
    await drafts.createFileDraft(context(), { title: "第一份", fileName: "a.pdf", mediaType: "application/pdf", bytes: bytesOf(1024) });

    // 已用 1024、上限 2048、再来 2048 → 剩余 1024 不够。
    await expect(drafts.createFileDraft(context(), { title: "第二份", fileName: "b.pdf", mediaType: "application/pdf", bytes: bytesOf(2048) }))
      .rejects.toThrow("DRAFT_DENIED:FILE_QUOTA_EXCEEDED");

    const denied = await log.listFileAccess(DEMO_TENANT_ID);
    expect(denied.some((entry) => entry.decision === "deny" && entry.reasonCode === "FILE_QUOTA_EXCEEDED" && entry.outcome === "failed")).toBe(true);
  });

  it("刚好用满配额是允许的（边界不能差一字节）", async () => {
    const { drafts } = fixture(2048);
    await drafts.createFileDraft(context(), { title: "第一份", fileName: "a.pdf", mediaType: "application/pdf", bytes: bytesOf(1024) });
    await expect(drafts.createFileDraft(context(), { title: "第二份", fileName: "b.pdf", mediaType: "application/pdf", bytes: bytesOf(1024) })).resolves.toBeTruthy();
    expect((await drafts.quotaUsage(context())).remainingBytes).toBe(0);
  });

  it("未配置配额时不限制（失败关闭的方向是\"不管\"而不是\"全禁\"）", async () => {
    const { drafts } = fixture(undefined);
    await expect(drafts.createFileDraft(context(), { title: "超大文件", fileName: "a.pdf", mediaType: "application/pdf", bytes: bytesOf(64 * 1024) })).resolves.toBeTruthy();
    expect((await drafts.quotaUsage(context())).quotaBytes).toBeNull();
  });

  it("草稿占的字节计入租户配额：草稿与正式条目共用同一个池子", async () => {
    const { drafts } = fixture(4096);
    await drafts.createFileDraft(context(), { title: "草稿", fileName: "a.pdf", mediaType: "application/pdf", bytes: bytesOf(1024) });
    // 正式条目那边还剩 3072，再写 4096 的草稿必须被拒。
    await expect(drafts.createFileDraft(context(), { title: "再一份", fileName: "b.pdf", mediaType: "application/pdf", bytes: bytesOf(4096) }))
      .rejects.toThrow("DRAFT_DENIED:FILE_QUOTA_EXCEEDED");
  });
});

describe("E-169 配额：正式条目入库", () => {
  it("入库时超过配额被拒，且拒绝码与草稿区同口径", async () => {
    const { knowledge } = fixture(1024);
    await expect(knowledge.publishFile(context(), {
      title: "大文件", category: "other", classification: "internal",
      fileName: "a.pdf", mediaType: "application/pdf", bytes: bytesOf(2048),
    })).rejects.toThrow("POLICY_DENIED:FILE_QUOTA_EXCEEDED");
  });

  it("入库成功后用量进入配额统计", async () => {
    const { knowledge, drafts } = fixture(1 * GB);
    await knowledge.publishFile(context(), {
      title: "制度附件", category: "policy", classification: "internal",
      fileName: "a.pdf", mediaType: "application/pdf", bytes: bytesOf(4096),
    });
    const usage = await drafts.quotaUsage(context());
    expect(usage.libraryUsedBytes).toBe(4096);
    expect(usage.remainingBytes).toBe(GB - 4096);
  });

  it("文本条目不占对象存储字节，因此不参与配额", async () => {
    const { knowledge, drafts } = fixture(64);
    await expect(knowledge.publish(context(), { title: "制度", content: "很长的一段正文。".repeat(20), classification: "internal" })).resolves.toBeTruthy();
    expect((await drafts.quotaUsage(context())).libraryUsedBytes).toBe(0);
  });

  it("草稿晋升不把同一份字节数两遍：配额刚好卡在边界时仍能入库", async () => {
    // 上限 1024；先写一份 1024 的文件草稿（此时剩余 0）。
    const { drafts } = fixture(1024);
    const draft = await drafts.createFileDraft(context(), { title: "待入库", fileName: "a.pdf", mediaType: "application/pdf", bytes: bytesOf(1024) });
    expect((await drafts.quotaUsage(context())).remainingBytes).toBe(0);

    // 晋升时字节只是从草稿池搬到正式条目池（内容寻址不复制），因此**不应该**被配额拒绝。
    const promoted = await drafts.promoteDraft(context(), draft.id, { confirmed: true });
    expect(promoted.documentId).toBeTruthy();

    const usage = await drafts.quotaUsage(context());
    expect(usage.libraryUsedBytes).toBe(1024);
    // 草稿已晋升，不再计入草稿池——总量仍然是 1024，不是 2048。
    expect(usage.draftUsedBytes).toBe(0);
    expect(usage.remainingBytes).toBe(0);
  });
});

describe("E-169 单文件 25MB 上限", () => {
  it("门禁内核对超过单文件上限的文件拒绝（FILE_SIZE_LIMIT_EXCEEDED）", () => {
    const decision = decideFileAccess({
      context: context(), action: "publish",
      ref: { domain: "library", tenantId: DEMO_TENANT_ID, id: "1", sizeBytes: 26 * 1024 * 1024, classification: "internal" },
      limits: { maxBytes: 25 * 1024 * 1024 },
    });
    expect(decision.decision).toBe("deny");
    expect(decision).toMatchObject({ reason: "FILE_SIZE_LIMIT_EXCEEDED" });
    // 拒绝说明里要写明上限是多少 MB，否则人不知道该把文件压到多小。
    expect(decision.decision === "deny" && decision.message).toContain("25MB");
  });

  it("配额与单文件上限是两条独立规则：配额充足但单文件超限仍被拒", () => {
    const decision = decideFileAccess({
      context: context(), action: "publish",
      ref: { domain: "library", tenantId: DEMO_TENANT_ID, id: "1", sizeBytes: 30 * 1024 * 1024, classification: "internal" },
      limits: { maxBytes: 25 * 1024 * 1024, quotaRemainingBytes: 4 * GB },
    });
    expect(decision).toMatchObject({ decision: "deny", reason: "FILE_SIZE_LIMIT_EXCEEDED" });
  });

  it("草稿区单文件超限被拒：先由服务层挡（413 文案），门禁内核同口径（FILE_SIZE_LIMIT_EXCEEDED）", async () => {
    const { drafts } = fixture(undefined);
    // 服务层的先行校验给出既有错误码（`api-response` 映射成 413 并带"压到 25MB 以内"的人话），
    // 与门禁内核的 `FILE_SIZE_LIMIT_EXCEEDED` 是同一条规则的两个落点，不是两套口径。
    await expect(drafts.createFileDraft(context(), { title: "超大草稿", fileName: "a.pdf", mediaType: "application/pdf", bytes: bytesOf(26 * 1024 * 1024) }))
      .rejects.toThrow("DOCUMENT_FILE_TOO_LARGE");

    const decision = decideFileAccess({
      context: context(), action: "write_draft",
      ref: { domain: "draft", tenantId: DEMO_TENANT_ID, id: "1", ownerId: DEMO_MANAGER_ID, sizeBytes: 26 * 1024 * 1024, classification: "internal" },
      limits: { maxBytes: 25 * 1024 * 1024 },
    });
    expect(decision).toMatchObject({ decision: "deny", reason: "FILE_SIZE_LIMIT_EXCEEDED" });
  });

  it("配额在单文件上限之内仍然生效：不超限但配额不足时被拒", async () => {
    const { drafts } = fixture(512);
    // 300 字节 < 25MB，但已用 0 + 300 > 剩余 512? 不：先写一份 400，再写 300 就超了。
    await drafts.createFileDraft(context(), { title: "第一份", fileName: "a.pdf", mediaType: "application/pdf", bytes: bytesOf(400) });
    await expect(drafts.createFileDraft(context(), { title: "第二份", fileName: "b.pdf", mediaType: "application/pdf", bytes: bytesOf(300) }))
      .rejects.toThrow("DRAFT_DENIED:FILE_QUOTA_EXCEEDED");
  });
});

describe("E-169 配额：租户隔离", () => {
  it("一个租户用满不影响另一个租户", async () => {
    const { drafts } = fixture(1024);
    await drafts.createFileDraft(context(), { title: "占满", fileName: "a.pdf", mediaType: "application/pdf", bytes: bytesOf(1024) });
    const other = context({ tenantId: "30000000-0000-4000-8000-000000000009" });
    expect((await drafts.quotaUsage(other)).remainingBytes).toBe(1024);
    await expect(drafts.createFileDraft(other, { title: "另一个租户", fileName: "b.pdf", mediaType: "application/pdf", bytes: bytesOf(1024) })).resolves.toBeTruthy();
  });

  it("配额统计按生成者所在的租户算，别人的草稿不算在我头上", async () => {
    const { drafts } = fixture(4096);
    const other = context({ tenantId: "30000000-0000-4000-8000-000000000009", actorId: DEMO_MANAGER_ID });
    await drafts.createFileDraft(other, { title: "别人租户的草稿", fileName: "a.pdf", mediaType: "application/pdf", bytes: bytesOf(2048) });
    expect((await drafts.quotaUsage(context())).remainingBytes).toBe(4096);
  });
});
