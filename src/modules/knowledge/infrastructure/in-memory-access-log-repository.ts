import { randomUUID } from "node:crypto";
import type { FileAccessLogEntry, FileAccessLogRepository, NewFileAccessLogEntry } from "@/src/modules/knowledge/application/contracts";

/** 访问账本内存仓储（开发/测试用）。 */
export class InMemoryFileAccessLogRepository implements FileAccessLogRepository {
  private readonly entries: FileAccessLogEntry[] = [];

  async appendFileAccess(entry: NewFileAccessLogEntry): Promise<FileAccessLogEntry> {
    const stored: FileAccessLogEntry = {
      ...entry,
      id: entry.id ?? randomUUID(),
      outcome: entry.outcome ?? "attempted",
      occurredAt: entry.occurredAt ?? new Date().toISOString(),
      detail: structuredClone(entry.detail),
    };
    this.entries.push(stored);
    return structuredClone(stored);
  }

  async settleFileAccess(tenantId: string, id: string, outcome: "succeeded" | "failed", detail?: Record<string, unknown>): Promise<void> {
    const entry = this.entries.find((item) => item.tenantId === tenantId && item.id === id);
    if (!entry) return;
    entry.outcome = outcome;
    if (detail) entry.detail = { ...entry.detail, ...structuredClone(detail) };
  }

  async listFileAccess(tenantId: string, options: { targetId?: string; limit?: number } = {}): Promise<FileAccessLogEntry[]> {
    return this.entries
      .filter((entry) => entry.tenantId === tenantId)
      .filter((entry) => !options.targetId || entry.targetId === options.targetId)
      .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt) || right.id.localeCompare(left.id))
      .slice(0, Math.max(1, options.limit ?? 100))
      .map((entry) => structuredClone(entry));
  }

  /** 仅供测试观察：某个目标上记录到的裁决序列。 */
  decisionsFor(targetId: string): string[] {
    return this.entries.filter((entry) => entry.targetId === targetId).map((entry) => `${entry.action}:${entry.decision}:${entry.outcome}`);
  }
}
