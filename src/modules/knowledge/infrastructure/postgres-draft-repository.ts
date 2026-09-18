import type { TransactionalDatabase } from "@/src/platform/database/executor";
import type { KnowledgeDraftRepository } from "@/src/modules/knowledge/application/contracts";
import type { FileDraft, FileDraftStatus } from "@/src/modules/knowledge/domain/draft";

type Row = Record<string, unknown>;
const asText = (value: unknown) => value instanceof Date ? value.toISOString() : String(value);
const optionalText = (value: unknown) => value === null || value === undefined ? undefined : asText(value);
const optionalNumber = (value: unknown) => value === null || value === undefined ? undefined : Number(value);
function json<T>(value: unknown): T { return (typeof value === "string" ? JSON.parse(value) : value) as T; }

/** 老行/手写行可能缺 scope 字段：补齐成空范围而不是让门禁判定崩掉（与 `mapAccess` 同一考虑）。 */
function mapScope(value: unknown): FileDraft["scope"] {
  const scope = json<Partial<FileDraft["scope"]>>(value) ?? {};
  return {
    allowedUserIds: scope.allowedUserIds ?? [],
    allowedRoleCodes: scope.allowedRoleCodes ?? [],
    projectIds: scope.projectIds ?? [],
    allowedOrgUnitIds: scope.allowedOrgUnitIds ?? [],
    allowedPositionNames: scope.allowedPositionNames ?? [],
  };
}

function mapDraft(row: Row): FileDraft {
  return {
    id: asText(row.id), tenantId: asText(row.tenant_id), ownerId: asText(row.owner_id),
    kind: row.kind as FileDraft["kind"], title: asText(row.title), summary: optionalText(row.summary),
    category: row.category as FileDraft["category"], classification: row.classification as FileDraft["classification"],
    content: optionalText(row.content), fileName: optionalText(row.file_name), mediaType: optionalText(row.media_type),
    sizeBytes: optionalNumber(row.size_bytes), storageRef: optionalText(row.storage_ref),
    contentDigest: asText(row.content_digest), scope: mapScope(row.scope),
    sourceRef: optionalText(row.source_ref), runId: optionalText(row.run_id), traceId: optionalText(row.trace_id),
    status: row.status as FileDraftStatus, expiresAt: asText(row.expires_at),
    promotedDocumentId: optionalText(row.promoted_document_id),
    createdAt: asText(row.created_at), updatedAt: asText(row.updated_at),
  };
}

/** `expires_at > created_at` 是表级约束，但 createdAt 是调用方传入的字符串；这里兜一层防呆。 */
function expiryStillValid(draft: FileDraft): boolean {
  return Date.parse(draft.expiresAt) > Date.parse(draft.createdAt);
}

export class PostgresKnowledgeDraftRepository implements KnowledgeDraftRepository {
  constructor(private readonly database: TransactionalDatabase) {}

  async saveDraft(draft: FileDraft): Promise<void> {
    if (!expiryStillValid(draft)) throw new Error("DRAFT_EXPIRY_INVALID");
    await this.database.withTenant(draft.tenantId, async (executor) => {
      await executor.query(
        `INSERT INTO file_drafts(id,tenant_id,owner_id,kind,title,summary,category,classification,content,file_name,media_type,
           size_bytes,storage_ref,content_digest,scope,source_ref,run_id,trace_id,status,expires_at,promoted_document_id,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
         ON CONFLICT(id) DO UPDATE SET title=EXCLUDED.title,summary=EXCLUDED.summary,category=EXCLUDED.category,
           classification=EXCLUDED.classification,content=EXCLUDED.content,file_name=EXCLUDED.file_name,
           media_type=EXCLUDED.media_type,size_bytes=EXCLUDED.size_bytes,storage_ref=EXCLUDED.storage_ref,
           content_digest=EXCLUDED.content_digest,scope=EXCLUDED.scope,source_ref=EXCLUDED.source_ref,
           run_id=EXCLUDED.run_id,trace_id=EXCLUDED.trace_id,expires_at=EXCLUDED.expires_at,updated_at=EXCLUDED.updated_at`,
        [draft.id, draft.tenantId, draft.ownerId, draft.kind, draft.title, draft.summary ?? null, draft.category,
          draft.classification, draft.content ?? null, draft.fileName ?? null, draft.mediaType ?? null,
          draft.sizeBytes ?? null, draft.storageRef ?? null, draft.contentDigest, draft.scope, draft.sourceRef ?? null,
          draft.runId ?? null, draft.traceId ?? null, draft.status, draft.expiresAt, draft.promotedDocumentId ?? null,
          draft.createdAt, draft.updatedAt],
      );
    });
  }

  async getDraft(tenantId: string, id: string): Promise<FileDraft | null> {
    return this.database.withTenant(tenantId, async (executor) => {
      const rows = await executor.query("SELECT * FROM file_drafts WHERE tenant_id=$1 AND id=$2", [tenantId, id]);
      return rows[0] ? mapDraft(rows[0]) : null;
    });
  }

  async listDrafts(tenantId: string, options: { ownerId?: string; status?: FileDraftStatus; limit?: number } = {}): Promise<FileDraft[]> {
    return this.database.withTenant(tenantId, async (executor) => {
      const rows = await executor.query(
        `SELECT * FROM file_drafts WHERE tenant_id=$1 AND ($2::uuid IS NULL OR owner_id=$2) AND ($3::text IS NULL OR status=$3)
         ORDER BY created_at DESC, id DESC LIMIT $4`,
        [tenantId, options.ownerId ?? null, options.status ?? null, Math.max(1, options.limit ?? 100)],
      );
      return rows.map(mapDraft);
    });
  }

  async markDraftPromoted(tenantId: string, id: string, documentId: string, at: Date): Promise<boolean> {
    return this.database.withTenant(tenantId, async (executor) => {
      const rows = await executor.query(
        "UPDATE file_drafts SET status='promoted',promoted_document_id=$3,updated_at=$4 WHERE tenant_id=$1 AND id=$2 AND status='draft' RETURNING id",
        [tenantId, id, documentId, at.toISOString()],
      );
      return rows.length > 0;
    });
  }

  async markDraftDiscarded(tenantId: string, id: string, at: Date): Promise<boolean> {
    return this.database.withTenant(tenantId, async (executor) => {
      const rows = await executor.query(
        "UPDATE file_drafts SET status='discarded',updated_at=$3 WHERE tenant_id=$1 AND id=$2 AND status='draft' RETURNING id",
        [tenantId, id, at.toISOString()],
      );
      return rows.length > 0;
    });
  }

  /**
   * 物理删除过期草稿。条件里重申 `status='draft'` 与 `expires_at <= now`：
   * 即使调用方拿错了 id 列表，也不可能删掉一份还没过期的草稿或一份已入库的痕迹。
   */
  async deleteDrafts(tenantId: string, ids: string[], at: Date): Promise<FileDraft[]> {
    if (ids.length === 0) return [];
    const placeholders = ids.map((_, index) => `$${index + 3}`).join(",");
    return this.database.withTenant(tenantId, async (executor) => {
      const rows = await executor.query(
        `DELETE FROM file_drafts WHERE tenant_id=$1 AND status='draft' AND expires_at <= $2 AND id IN (${placeholders}) RETURNING *`,
        [tenantId, at.toISOString(), ...ids],
      );
      return rows.map(mapDraft);
    });
  }

  async listExpiredDrafts(tenantId: string, now: Date, limit: number): Promise<FileDraft[]> {
    return this.database.withTenant(tenantId, async (executor) => {
      const rows = await executor.query(
        "SELECT * FROM file_drafts WHERE tenant_id=$1 AND status='draft' AND expires_at <= $2 ORDER BY expires_at LIMIT $3",
        [tenantId, now.toISOString(), Math.max(1, limit)],
      );
      return rows.map(mapDraft);
    });
  }

  /**
   * 草稿区已占用字节（E-169）：只数**仍是 draft** 的行。
   *
   * 已晋升的草稿不数——它的字节已经以正式条目的身份被 `document_versions` 统计过了，
   * 两边都数会把同一份字节算两遍（内容寻址下晋升并不复制字节，见 E-166）。
   */
  async sumStorageBytes(tenantId: string): Promise<number> {
    return this.database.withTenant(tenantId, async (executor) => {
      const rows = await executor.query(
        "SELECT coalesce(sum(size_bytes),0)::bigint AS total FROM file_drafts WHERE tenant_id=$1 AND status='draft' AND storage_ref IS NOT NULL",
        [tenantId],
      );
      return Number(rows[0]?.total ?? 0);
    });
  }
}
