import type { DataClassification, DocumentCategory, DocumentKind } from "@/src/modules/knowledge/domain/document";
import type { FileRef, FileScope } from "@/src/modules/knowledge/domain/file-access";
import { EMPTY_FILE_SCOPE } from "@/src/modules/knowledge/domain/file-access";

/**
 * E-164：草稿区 —— Agent（或人）产出的"还没成为企业依据"的文件。
 *
 * 为什么企业信息库之外还要一个草稿区：门禁内核里有一条 `FILE_AGENT_LIBRARY_WRITE_FORBIDDEN`，
 * Agent 不能直接把生成的东西写进档案库（那等于让模型自己决定"公司制度是什么"）。
 * 但把 Agent 生成的文件**扔掉**也不行——它的价值恰恰在于"先给人看，人确认后入库"。
 * 草稿区就是那个中间站，三条性质把它和正式条目区分开：
 *
 * 1. **归属**：只属于生成者本人（`FILE_DRAFT_OWNER_ONLY`），连管理员读内容都要走正式流程；
 * 2. **时长**：带 TTL（默认 7 天），到期由常驻 Worker 清理，不会无限堆积；
 * 3. **单向**：只能"晋升"为正式条目（留 `promotedDocumentId` 痕迹）或被丢弃，不能反向把正式条目降级成草稿。
 *
 * 边界（有意为之）：
 * - 草稿**不进检索**：`searchCandidates` 只查 `knowledge_items`，草稿没有切块，因此 Agent 检索不到别人的草稿。
 * - 草稿**不改密级语义**：它沿用 `DataClassification` 与 `FileScope`，晋升时原样带过去，
 *   避免出现"草稿是内部级、入库后变公开"这种只有人记得住的隐性规则。
 */

export type FileDraftStatus = "draft" | "promoted" | "discarded";

export const FILE_DRAFT_STATUS_LABELS: Record<FileDraftStatus, string> = {
  draft: "待确认",
  promoted: "已入库",
  discarded: "已丢弃",
};

/** 草稿存活期（默认 7 天，与用户确认的口径一致）。 */
export const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DRAFT_MIN_TTL_MS = 60 * 60 * 1000;
export const DRAFT_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * 一份草稿。文本型与文件型共用一个结构（与 `documents` 的 kind 维度同构）：
 * `kind='text'` 用 `content`，`kind='file'` 用文件元数据 + `storageRef`，两者的 `contentDigest` 都必须有
 * （内容寻址，晋升时用来核对"入库的确实是当初那份草稿"）。
 */
export type FileDraft = {
  id: string;
  tenantId: string;
  ownerId: string;
  kind: DocumentKind;
  title: string;
  summary?: string;
  category: DocumentCategory;
  classification: DataClassification;
  content?: string;
  fileName?: string;
  mediaType?: string;
  sizeBytes?: number;
  storageRef?: string;
  contentDigest: string;
  scope: FileScope;
  sourceRef?: string;
  /** Agent 产出时记录是哪次运行写的（人手动建草稿时为空）。 */
  runId?: string;
  traceId?: string;
  status: FileDraftStatus;
  expiresAt: string;
  promotedDocumentId?: string;
  createdAt: string;
  updatedAt: string;
};

/** 晋升时要把草稿的可见范围原样搬到正式条目上，草稿本身只留一个只读快照。 */
export function draftScope(draft: Pick<FileDraft, "scope">): FileScope {
  return { ...EMPTY_FILE_SCOPE, ...structuredClone(draft.scope) };
}

/**
 * 草稿 → 统一 `FileRef`（草稿域）。
 *
 * 与 `fileRefFromDocument` 同样的理由：门禁内核不认识 `FileDraft`，但判定必须只有一份。
 * `expiresAt` 直接带进去，于是"过期草稿"在门禁第 5 条就被拒，而不是靠服务层再写一遍时间比较。
 */
export function fileRefFromDraft(draft: FileDraft): FileRef {
  return {
    domain: "draft",
    tenantId: draft.tenantId,
    id: draft.id,
    version: 1,
    digest: draft.contentDigest,
    mediaType: draft.mediaType,
    sizeBytes: draft.sizeBytes,
    classification: draft.classification,
    scope: draftScope(draft),
    ownerId: draft.ownerId,
    status: draft.status === "promoted" ? "published" : draft.status === "discarded" ? "revoked" : "draft",
    expiresAt: draft.expiresAt,
  };
}

/**
 * 晋升目标（企业信息库条目）的引用：用于"入库"动作的门禁判定。
 *
 * 关键点：`domain` 是 `library` 而不是 `draft`——因为**动作的性质由目标决定**：
 * 往档案库里写东西就走 `publish` 规则（风险 R2、必须人工确认、Agent 不能自行推进）。
 */
export function fileRefForPromotion(draft: FileDraft): FileRef {
  return {
    domain: "library",
    tenantId: draft.tenantId,
    id: draft.promotedDocumentId ?? draft.id,
    version: 1,
    digest: draft.contentDigest,
    mediaType: draft.mediaType,
    sizeBytes: draft.sizeBytes,
    classification: draft.classification,
    scope: draftScope(draft),
    ownerId: draft.ownerId,
    status: "published",
    expiresAt: undefined,
  };
}

export function draftExpired(draft: Pick<FileDraft, "expiresAt" | "status">, now: Date): boolean {
  return draft.status === "draft" && Date.parse(draft.expiresAt) <= now.getTime();
}

/** TTL 允许调用方覆盖（测试/企业策略），但必须落在 [1 小时, 30 天] 内，避免"永久草稿"悄悄出现。 */
export function resolveDraftTtl(ttlMs?: number): number {
  if (ttlMs === undefined) return DRAFT_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs < DRAFT_MIN_TTL_MS || ttlMs > DRAFT_MAX_TTL_MS) throw new Error("DRAFT_TTL_INVALID");
  return Math.floor(ttlMs);
}
