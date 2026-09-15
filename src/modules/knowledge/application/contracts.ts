import type { Document, DocumentVersion, KnowledgeItem } from "@/src/modules/knowledge/domain/document";
import type { FileAction, FileDomain } from "@/src/modules/knowledge/domain/file-access";
import type { FileDraft, FileDraftStatus } from "@/src/modules/knowledge/domain/draft";

export interface KnowledgeRepository {
  getDocument(tenantId: string, id: string): Promise<Document | null>;
  getDocumentVersion(tenantId: string, documentId: string, version: number): Promise<DocumentVersion | null>;
  listPublishedDocuments(tenantId: string): Promise<Document[]>;
  savePublishedDocument(document: Document, version: DocumentVersion, items: KnowledgeItem[]): Promise<void>;
  searchCandidates(tenantId: string, query: string, allowedDocumentIds: string[], limit: number): Promise<KnowledgeItem[]>;
  listDocumentVersions(tenantId: string, documentId: string): Promise<DocumentVersion[]>;
  /**
   * 租户已占用的存储字节数（E-169）：只统计**文件型**版本行的 `size_bytes`。
   *
   * 为什么不数 `octet_length(content)`：文本正文与文件字节不是同一种配额对象——内容寻址下
   * 同一份文件字节可能被多个版本共享，按 `size_bytes` 统计的是"逻辑占用"，与对象存储的实际
   * 占用量最接近，也最容易向人解释（"你传了多大的文件"）。
   */
  sumStorageBytes(tenantId: string): Promise<number>;
}

/**
 * 草稿区仓储（E-164）。
 *
 * `listDrafts` 故意**不提供"列出全租户草稿"**的开关：草稿的可见性语义就是"只有生成者"，
 * 留一个 `allTenants`/`allOwners` 的口子迟早会被某个界面顺手用上。需要按人查就传 ownerId。
 */
export interface KnowledgeDraftRepository {
  saveDraft(draft: FileDraft): Promise<void>;
  getDraft(tenantId: string, id: string): Promise<FileDraft | null>;
  listDrafts(tenantId: string, options: { ownerId?: string; status?: FileDraftStatus; limit?: number }): Promise<FileDraft[]>;
  /** 晋升：写入 `promotedDocumentId` 并把状态置为 promoted（只能从 draft 转移一次）。 */
  markDraftPromoted(tenantId: string, id: string, documentId: string, at: Date): Promise<boolean>;
  markDraftDiscarded(tenantId: string, id: string, at: Date): Promise<boolean>;
  /** 清理过期草稿：返回被删掉的草稿（调用方据此回收对象存储里的字节）。 */
  deleteDrafts(tenantId: string, ids: string[], at: Date): Promise<FileDraft[]>;
  /** 过期草稿扫描（含已过期但尚未清理的行）。 */
  listExpiredDrafts(tenantId: string, now: Date, limit: number): Promise<FileDraft[]>;
  /** 租户草稿区已占用的字节数（E-169）：只数仍是 draft 的行——已入库的字节由正式条目那边统计。 */
  sumStorageBytes(tenantId: string): Promise<number>;
}

/** 访问账本里记录的动作：门禁动作，外加"清理"这个不由门禁裁决的系统动作。 */
export type FileAccessLogAction = FileAction | "prune";

export type FileAccessLogDecision = "auto" | "ask" | "deny";
export type FileAccessLogOutcome = "attempted" | "succeeded" | "failed";

export type FileAccessLogEntry = {
  id: string;
  tenantId: string;
  actorType: "user" | "agent" | "system";
  actorId?: string;
  runId?: string;
  traceId?: string;
  action: FileAccessLogAction;
  domain: FileDomain;
  targetId: string;
  decision: FileAccessLogDecision;
  outcome: FileAccessLogOutcome;
  reasonCode?: string;
  detail: Record<string, unknown>;
  occurredAt: string;
};

export type NewFileAccessLogEntry = Omit<FileAccessLogEntry, "id" | "outcome" | "occurredAt"> & {
  id?: string;
  outcome?: FileAccessLogOutcome;
  occurredAt?: string;
};

/**
 * 文件访问账本（E-164）。
 *
 * 与 `work_task_events` 的分工：那些表记**业务事实**（任务被谁推进了），这张表记**文件访问裁决**
 * （谁读了哪份文件的内容、门禁给了什么结论、最后执行了没有）。
 * 写入顺序是"先记裁决、后回填结果"（见 `recordFileAccess`），因此审计面永远不会出现
 * "文件被动过、账本上却没有一行"的情况。
 */
export interface FileAccessLogRepository {
  appendFileAccess(entry: NewFileAccessLogEntry): Promise<FileAccessLogEntry>;
  /** 回填结果。失败时**不抛出**：账本上留 `attempted` 表示"裁决已记、结果未回填"，比丢掉这一行诚实。 */
  settleFileAccess(tenantId: string, id: string, outcome: "succeeded" | "failed", detail?: Record<string, unknown>): Promise<void>;
  listFileAccess(tenantId: string, options?: { targetId?: string; limit?: number }): Promise<FileAccessLogEntry[]>;
}
