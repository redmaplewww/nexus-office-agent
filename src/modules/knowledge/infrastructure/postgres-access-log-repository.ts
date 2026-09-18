import { randomUUID } from "node:crypto";
import type { TransactionalDatabase } from "@/src/platform/database/executor";
import type { FileAccessLogEntry, FileAccessLogRepository, NewFileAccessLogEntry } from "@/src/modules/knowledge/application/contracts";

type Row = Record<string, unknown>;
const asText = (value: unknown) => value instanceof Date ? value.toISOString() : String(value);
const optionalText = (value: unknown) => value === null || value === undefined ? undefined : asText(value);
function json<T>(value: unknown): T { return (typeof value === "string" ? JSON.parse(value) : value) as T; }

function mapEntry(row: Row): FileAccessLogEntry {
  return {
    id: asText(row.id), tenantId: asText(row.tenant_id), actorType: row.actor_type as FileAccessLogEntry["actorType"],
    actorId: optionalText(row.actor_id), runId: optionalText(row.run_id), traceId: optionalText(row.trace_id),
    action: row.action as FileAccessLogEntry["action"], domain: row.domain as FileAccessLogEntry["domain"],
    targetId: asText(row.target_id), decision: row.decision as FileAccessLogEntry["decision"],
    outcome: row.outcome as FileAccessLogEntry["outcome"], reasonCode: optionalText(row.reason_code),
    detail: json<Record<string, unknown>>(row.detail) ?? {}, occurredAt: asText(row.occurred_at),
  };
}

/**
 * 访问账本的 Postgres 实现。
 *
 * 两条刻意的设计：
 * - `appendFileAccess` 由**调用方**决定 `occurredAt`（默认数据库 now()）：服务层先写裁决、再执行动作，
 *   时间戳应当反映"裁决发生的时刻"，而不是"这行落库的时刻"。
 * - `settleFileAccess` **不抛错**：账本上留 `attempted` 表示"裁决已记、结果未回填"，
 *   这比"因为回填失败而让整件事看起来没发生过"更诚实，也不会把一次已经成功的入库回滚成失败。
 */
export class PostgresFileAccessLogRepository implements FileAccessLogRepository {
  constructor(private readonly database: TransactionalDatabase) {}

  async appendFileAccess(entry: NewFileAccessLogEntry): Promise<FileAccessLogEntry> {
    const id = entry.id ?? randomUUID();
    await this.database.withTenant(entry.tenantId, async (executor) => {
      await executor.query(
        `INSERT INTO file_access_log(id,tenant_id,actor_type,actor_id,run_id,trace_id,action,domain,target_id,decision,outcome,reason_code,detail,occurred_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,COALESCE($14::timestamptz, now()))`,
        [id, entry.tenantId, entry.actorType, entry.actorId ?? null, entry.runId ?? null, entry.traceId ?? null,
          entry.action, entry.domain, entry.targetId, entry.decision, entry.outcome ?? "attempted",
          entry.reasonCode ?? null, entry.detail, entry.occurredAt ?? null],
      );
    });
    return { ...entry, id, outcome: entry.outcome ?? "attempted", occurredAt: entry.occurredAt ?? new Date().toISOString(), detail: structuredClone(entry.detail) };
  }

  async settleFileAccess(tenantId: string, id: string, outcome: "succeeded" | "failed", detail?: Record<string, unknown>): Promise<void> {
    await this.database.withTenant(tenantId, async (executor) => {
      await executor.query(
        "UPDATE file_access_log SET outcome=$3, detail=detail || COALESCE($4::jsonb,'{}'::jsonb) WHERE tenant_id=$1 AND id=$2",
        [tenantId, id, outcome, detail ?? null],
      );
    }).catch(() => undefined);
  }

  async listFileAccess(tenantId: string, options: { targetId?: string; limit?: number } = {}): Promise<FileAccessLogEntry[]> {
    return this.database.withTenant(tenantId, async (executor) => {
      const rows = await executor.query(
        `SELECT * FROM file_access_log WHERE tenant_id=$1 AND ($2::text IS NULL OR target_id=$2)
         ORDER BY occurred_at DESC, id DESC LIMIT $3`,
        [tenantId, options.targetId ?? null, Math.max(1, options.limit ?? 100)],
      );
      return rows.map(mapEntry);
    });
  }
}
