// Requirements: PR-004, MR-006, SR-002, AC-012（E-163：文件读写门禁的三态判定内核）
import { describe, expect, it } from "vitest";
import {
  EMPTY_FILE_SCOPE,
  FILE_ACTION_RISK,
  decideFileAccess,
  matchesFileScope,
  type FileRef,
} from "@/src/modules/knowledge/domain/file-access";
import { createDevelopmentRequestContext, DEMO_TENANT_ID } from "@/src/platform/context/development-context";
import type { RequestContext } from "@/src/platform/context/request-context";

const OWNER = "10000000-0000-4000-8000-000000000001";
const OTHER = "10000000-0000-4000-8000-000000000002";
const ORG_ID = "20000000-0000-4000-8000-000000000002";
const NOW = new Date("2026-09-11T09:00:00.000Z");

function actor(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    ...createDevelopmentRequestContext("file-access"),
    permissions: ["document:read", "document:create", "document:update"],
    roles: ["employee"],
    dataScopes: [{ type: "tenant" }],
    ...overrides,
  };
}

function ref(overrides: Partial<FileRef> = {}): FileRef {
  return {
    domain: "library",
    tenantId: DEMO_TENANT_ID,
    id: "85000000-0000-4000-8000-000000000001",
    classification: "internal",
    status: "published",
    ownerId: OWNER,
    scope: { ...EMPTY_FILE_SCOPE, allowedUserIds: [] },
    ...overrides,
  };
}

describe("E-163 文件门禁：三态与拒绝码", () => {
  it("读元数据与读内容：内部级直接放行（auto，R0）", () => {
    for (const action of ["read_meta", "read_content"] as const) {
      expect(decideFileAccess({ context: actor(), ref: ref(), action, now: NOW })).toEqual({ decision: "auto", riskLevel: 0 });
    }
  });

  it("入库与外发需要人工确认（ask），动作风险分层固定", () => {
    const publish = decideFileAccess({ context: actor({ actorId: OWNER }), ref: ref(), action: "publish", now: NOW });
    expect(publish).toMatchObject({ decision: "ask", riskLevel: 2 });
    const share = decideFileAccess({ context: actor({ actorId: OWNER }), ref: ref(), action: "share", now: NOW });
    expect(share).toMatchObject({ decision: "ask", riskLevel: 3 });
    expect(FILE_ACTION_RISK).toMatchObject({ read_meta: 0, read_content: 0, write_draft: 1, publish: 2, archive: 2, share: 3 });
  });

  it("写草稿在草稿区自动放行，在企业库则是被禁止的组合", () => {
    const draft = decideFileAccess({ context: actor({ actorId: OWNER }), ref: ref({ domain: "draft", status: "draft" }), action: "write_draft", now: NOW });
    expect(draft).toEqual({ decision: "auto", riskLevel: 1 });

    const library = decideFileAccess({ context: actor({ actorId: OWNER }), ref: ref(), action: "write_draft", now: NOW });
    expect(library).toMatchObject({ decision: "deny", reason: "FILE_NOT_AVAILABLE" });
  });

  it("保护引用（门禁规则/审计）对任何身份任何动作都拒绝，包括管理员", () => {
    const admin = actor({ permissions: ["*"] });
    for (const action of ["read_meta", "read_content", "write_draft", "publish", "archive", "share"] as const) {
      const decision = decideFileAccess({ context: admin, ref: ref({ protected: true, domain: action === "write_draft" ? "draft" : "library" }), action, now: NOW });
      expect(decision).toMatchObject({ decision: "deny", reason: "FILE_PROTECTED_REFERENCE" });
    }
  });

  it("受限级：Agent 一律拒绝（不进模型），人按适用范围判定", () => {
    // Agent 读取受限文件：直接拒绝
    expect(decideFileAccess({ context: actor({ actorId: OWNER }), ref: ref({ classification: "restricted" }), action: "read_meta", byAgent: true, now: NOW }))
      .toMatchObject({ decision: "deny", reason: "FILE_CLASSIFICATION_RESTRICTED" });
    expect(decideFileAccess({ context: actor({ actorId: OWNER }), ref: ref({ classification: "restricted" }), action: "read_content", byAgent: true, now: NOW }))
      .toMatchObject({ decision: "deny", reason: "FILE_CLASSIFICATION_RESTRICTED" });
    // 人（本人）下载自己负责的受限文件：合规，放行
    expect(decideFileAccess({ context: actor({ actorId: OWNER }), ref: ref({ classification: "restricted" }), action: "read_content", now: NOW }))
      .toMatchObject({ decision: "auto" });
    // 人但不是适用范围内的身份：拒绝
    expect(decideFileAccess({ context: actor({ actorId: OTHER }), ref: ref({ classification: "restricted" }), action: "read_content", now: NOW }))
      .toMatchObject({ decision: "deny", reason: "FILE_SCOPE_NOT_MATCHED" });
  });

  it("机密级必须命中适用范围：本人、白名单、角色、部门、岗位五条路径", () => {
    const base = { classification: "confidential" as const };
    expect(decideFileAccess({ context: actor({ actorId: OWNER }), ref: ref(base), action: "read_content", now: NOW })).toMatchObject({ decision: "auto" });
    expect(decideFileAccess({ context: actor({ actorId: OTHER }), ref: ref({ ...base, scope: { ...EMPTY_FILE_SCOPE, allowedUserIds: [OTHER] } }), action: "read_content", now: NOW })).toMatchObject({ decision: "auto" });
    expect(decideFileAccess({ context: actor({ actorId: OTHER, roles: ["hrbp"] }), ref: ref({ ...base, scope: { ...EMPTY_FILE_SCOPE, allowedRoleCodes: ["hrbp"] } }), action: "read_content", now: NOW })).toMatchObject({ decision: "auto" });
    expect(decideFileAccess({ context: actor({ actorId: OTHER }), ref: ref({ ...base, scope: { ...EMPTY_FILE_SCOPE, allowedOrgUnitIds: [ORG_ID] } }), action: "read_content", applicability: { orgUnitIds: [ORG_ID], positionNames: [] }, now: NOW })).toMatchObject({ decision: "auto" });
    expect(decideFileAccess({ context: actor({ actorId: OTHER }), ref: ref({ ...base, scope: { ...EMPTY_FILE_SCOPE, allowedPositionNames: ["HRBP"] } }), action: "read_content", applicability: { orgUnitIds: [], positionNames: ["HRBP"] }, now: NOW })).toMatchObject({ decision: "auto" });

    // 一条都不命中 → 拒绝；拿不到组织信息时同样不匹配（失败关闭）
    expect(decideFileAccess({ context: actor({ actorId: OTHER }), ref: ref(base), action: "read_content", now: NOW })).toMatchObject({ decision: "deny", reason: "FILE_SCOPE_NOT_MATCHED" });
    expect(decideFileAccess({ context: actor({ actorId: OTHER }), ref: ref({ ...base, scope: { ...EMPTY_FILE_SCOPE, allowedOrgUnitIds: [ORG_ID] } }), action: "read_content", applicability: { orgUnitIds: [], positionNames: [] }, now: NOW })).toMatchObject({ decision: "deny", reason: "FILE_SCOPE_NOT_MATCHED" });
  });

  it("内部级不因缺少适用范围而不可读（适用范围只对机密/受限起决定作用）", () => {
    expect(decideFileAccess({ context: actor({ actorId: OTHER }), ref: ref({ classification: "internal" }), action: "read_content", now: NOW })).toMatchObject({ decision: "auto" });
  });

  it("失效、归档、作废都拒绝读取，并各自给出原因码", () => {
    expect(decideFileAccess({ context: actor(), ref: ref({ expiresAt: "2026-01-01T00:00:00.000Z" }), action: "read_content", now: NOW })).toMatchObject({ decision: "deny", reason: "FILE_EXPIRED" });
    expect(decideFileAccess({ context: actor(), ref: ref({ status: "archived" }), action: "read_content", now: NOW })).toMatchObject({ decision: "deny", reason: "FILE_NOT_AVAILABLE" });
    expect(decideFileAccess({ context: actor(), ref: ref({ status: "revoked" }), action: "read_content", now: NOW })).toMatchObject({ decision: "deny", reason: "FILE_NOT_AVAILABLE" });
    // 未失效时照常放行
    expect(decideFileAccess({ context: actor(), ref: ref({ expiresAt: "2027-01-01T00:00:00.000Z" }), action: "read_content", now: NOW })).toMatchObject({ decision: "auto" });
  });

  it("草稿只有生成者可见：别人读不到内容", () => {
    const decision = decideFileAccess({ context: actor({ actorId: OTHER }), ref: ref({ domain: "draft", status: "draft", ownerId: OWNER }), action: "read_content", now: NOW });
    expect(decision).toMatchObject({ decision: "deny", reason: "FILE_DRAFT_OWNER_ONLY" });
    // 管理员是例外（用于排查与合规），但普通同事不是
    expect(decideFileAccess({ context: actor({ actorId: OTHER, permissions: ["document:read", "document:admin"] }), ref: ref({ domain: "draft", status: "draft", ownerId: OWNER }), action: "read_content", now: NOW })).toMatchObject({ decision: "auto" });
  });

  it("权限与数据范围由平台策略引擎判定：缺权限、跨租户、越范围都有独立原因码", () => {
    expect(decideFileAccess({ context: actor({ permissions: [] }), ref: ref(), action: "read_content", now: NOW })).toMatchObject({ reason: "POLICY_PERMISSION_MISSING" });
    expect(decideFileAccess({ context: actor(), ref: ref({ tenantId: "00000000-0000-4000-8000-0000000000ff" }), action: "read_content", now: NOW })).toMatchObject({ reason: "FILE_TENANT_MISMATCH" });
    expect(decideFileAccess({ context: actor({ dataScopes: [{ type: "self" }] }), ref: ref(), action: "read_content", now: NOW })).toMatchObject({ reason: "POLICY_DATA_SCOPE_DENIED" });
  });

  it("Agent 不能直接写企业库：必须走草稿 → 人工确认 → 入库", () => {
    const decision = decideFileAccess({ context: actor({ actorId: OWNER }), ref: ref(), action: "publish", byAgent: true, now: NOW });
    expect(decision).toMatchObject({ decision: "deny", reason: "FILE_AGENT_LIBRARY_WRITE_FORBIDDEN" });
    // 同一个动作由人发起则是"问一次"
    expect(decideFileAccess({ context: actor({ actorId: OWNER }), ref: ref(), action: "publish", byAgent: false, now: NOW })).toMatchObject({ decision: "ask" });
    // Agent 写自己的草稿区不受影响
    expect(decideFileAccess({ context: actor({ actorId: OWNER }), ref: ref({ domain: "draft", status: "draft" }), action: "write_draft", byAgent: true, now: NOW })).toMatchObject({ decision: "auto" });
  });

  it("非负责人不能入库/归档别人的条目（管理员例外）", () => {
    expect(decideFileAccess({ context: actor({ actorId: OTHER }), ref: ref(), action: "archive", now: NOW })).toMatchObject({ decision: "deny", reason: "FILE_OWNER_REQUIRED" });
    expect(decideFileAccess({ context: actor({ actorId: OTHER, permissions: ["document:read", "document:update", "document:admin"] }), ref: ref(), action: "archive", now: NOW })).toMatchObject({ decision: "ask" });
  });

  it("新建要 document:create，给已有条目追加版本只要 document:update（`existing` 显式表达）", () => {
    const updater = actor({ actorId: OTHER, permissions: ["document:read", "document:update"] });
    // 只有 document:update 的人：不能新建条目……
    expect(decideFileAccess({ context: updater, ref: ref({ ownerId: OTHER }), action: "publish", now: NOW }))
      .toMatchObject({ decision: "deny", reason: "POLICY_PERMISSION_MISSING" });
    // ……但可以给自己的已有条目追加版本（E-161 交付的"更新条目"路径）。
    expect(decideFileAccess({ context: updater, ref: ref({ ownerId: OTHER, existing: true }), action: "publish", now: NOW }))
      .toMatchObject({ decision: "ask" });
    // 别人的已有条目：权限够了也得过归属这一关。
    expect(decideFileAccess({ context: updater, ref: ref({ ownerId: OWNER, existing: true }), action: "publish", now: NOW }))
      .toMatchObject({ decision: "deny", reason: "FILE_OWNER_REQUIRED" });

    const creator = actor({ actorId: OTHER, permissions: ["document:read", "document:create"] });
    expect(decideFileAccess({ context: creator, ref: ref({ ownerId: OTHER }), action: "publish", now: NOW })).toMatchObject({ decision: "ask" });
    // `document:create` **不能**用来改已有条目（哪怕是自己建的）：改要 `document:update`。
    expect(decideFileAccess({ context: creator, ref: ref({ ownerId: OTHER, existing: true }), action: "publish", now: NOW }))
      .toMatchObject({ decision: "deny", reason: "POLICY_PERMISSION_MISSING" });
  });

  it("管理员可治理适用范围之外的机密条目（否则第 9 条的'管理员可以入库/归档'拿不到）", () => {
    const confidential = { classification: "confidential" as const, scope: { ...EMPTY_FILE_SCOPE, allowedPositionNames: ["HRBP"] } };
    const admin = actor({ actorId: OTHER, permissions: ["document:read", "document:create", "document:update", "document:admin"] });

    // 管理员：读得到（不然在信息库里根本找不到这条），也归档得了。
    expect(decideFileAccess({ context: admin, ref: ref(confidential), action: "read_content", now: NOW })).toMatchObject({ decision: "auto" });
    expect(decideFileAccess({ context: admin, ref: ref(confidential), action: "archive", now: NOW })).toMatchObject({ decision: "ask" });
    // 普通同事完全不受影响：适用范围一条都没命中就是拒绝。
    expect(decideFileAccess({ context: actor({ actorId: OTHER }), ref: ref(confidential), action: "read_content", now: NOW })).toMatchObject({ decision: "deny", reason: "FILE_SCOPE_NOT_MATCHED" });
    // 受限级对**管理员**也照样受 byAgent 限制（管理员的身份不改变"不进模型"这条）。
    expect(decideFileAccess({ context: admin, ref: ref({ classification: "restricted", scope: { ...EMPTY_FILE_SCOPE, allowedPositionNames: ["HRBP"] } }), action: "read_content", byAgent: true, now: NOW }))
      .toMatchObject({ decision: "deny", reason: "FILE_CLASSIFICATION_RESTRICTED" });
  });

  it("资源约束：类型白名单、单文件上限、租户配额分别拒绝", () => {
    const limits = { maxBytes: 25 * 1024 * 1024, quotaRemainingBytes: 1024, allowedMediaTypes: ["application/pdf"] };
    expect(decideFileAccess({ context: actor(), ref: ref({ mediaType: "application/x-msdownload" }), action: "read_meta", limits, now: NOW })).toMatchObject({ reason: "FILE_MEDIA_TYPE_NOT_ALLOWED" });
    expect(decideFileAccess({ context: actor(), ref: ref({ mediaType: "application/pdf", sizeBytes: 26 * 1024 * 1024 }), action: "read_meta", limits, now: NOW })).toMatchObject({ reason: "FILE_SIZE_LIMIT_EXCEEDED" });
    expect(decideFileAccess({ context: actor(), ref: ref({ mediaType: "application/pdf", sizeBytes: 2048 }), action: "read_meta", limits, now: NOW })).toMatchObject({ reason: "FILE_QUOTA_EXCEEDED" });
    expect(decideFileAccess({ context: actor(), ref: ref({ mediaType: "application/pdf", sizeBytes: 512 }), action: "read_meta", limits, now: NOW })).toMatchObject({ decision: "auto" });
  });

  it("Pi 工作区：允许读写自身沙箱文件，但不允许外发/入库（域规则）", () => {
    const sandboxRef = ref({ domain: "pi_workspace", path: "src/index.ts", classification: "internal", status: "active" });
    expect(decideFileAccess({ context: actor(), ref: sandboxRef, action: "read_content", now: NOW })).toMatchObject({ decision: "auto" });
    expect(decideFileAccess({ context: actor(), ref: sandboxRef, action: "write_draft", now: NOW })).toMatchObject({ decision: "auto" });
    expect(decideFileAccess({ context: actor(), ref: sandboxRef, action: "share", now: NOW })).toMatchObject({ decision: "deny", reason: "FILE_NOT_AVAILABLE" });
    expect(decideFileAccess({ context: actor(), ref: sandboxRef, action: "publish", now: NOW })).toMatchObject({ decision: "deny", reason: "FILE_NOT_AVAILABLE" });
  });

  it("任务交付物：可读可写草稿，外发需确认", () => {
    const artifact = ref({ domain: "task_artifact", classification: "internal", status: "active" });
    expect(decideFileAccess({ context: actor(), ref: artifact, action: "read_content", now: NOW })).toMatchObject({ decision: "auto" });
    expect(decideFileAccess({ context: actor(), ref: artifact, action: "write_draft", now: NOW })).toMatchObject({ decision: "auto" });
    expect(decideFileAccess({ context: actor(), ref: artifact, action: "share", now: NOW })).toMatchObject({ decision: "ask", riskLevel: 3 });
  });

  it("matchesFileScope 是纯函数，可独立复用（Pi 侧叠加路径规则时也用它）", () => {
    const scope = { ...EMPTY_FILE_SCOPE, allowedPositionNames: ["HRBP"] };
    expect(matchesFileScope(actor({ actorId: OWNER }), ref({ scope }), undefined)).toBe(true);
    expect(matchesFileScope(actor({ actorId: OTHER }), ref({ scope, ownerId: OWNER }), { orgUnitIds: [], positionNames: ["HRBP"] })).toBe(true);
    expect(matchesFileScope(actor({ actorId: OTHER }), ref({ scope, ownerId: OWNER }), undefined)).toBe(false);
  });
});
