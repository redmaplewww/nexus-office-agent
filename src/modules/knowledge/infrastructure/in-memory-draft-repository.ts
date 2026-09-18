import type { KnowledgeDraftRepository } from "@/src/modules/knowledge/application/contracts";
import type { FileDraft, FileDraftStatus } from "@/src/modules/knowledge/domain/draft";

/**
 * 草稿区内存仓储（开发/测试用）。语义必须与 Postgres 版一致：
 * 状态转移只能从 `draft` 出发一次，过期扫描只看 `draft` 状态的行。
 */
export class InMemoryKnowledgeDraftRepository implements KnowledgeDraftRepository {
  private readonly drafts = new Map<string, FileDraft>();

  async saveDraft(draft: FileDraft): Promise<void> {
    this.drafts.set(draft.id, structuredClone(draft));
  }

  async getDraft(tenantId: string, id: string): Promise<FileDraft | null> {
    const draft = this.drafts.get(id);
    return draft?.tenantId === tenantId ? structuredClone(draft) : null;
  }

  async listDrafts(tenantId: string, options: { ownerId?: string; status?: FileDraftStatus; limit?: number } = {}): Promise<FileDraft[]> {
    return [...this.drafts.values()]
      .filter((draft) => draft.tenantId === tenantId)
      .filter((draft) => !options.ownerId || draft.ownerId === options.ownerId)
      .filter((draft) => !options.status || draft.status === options.status)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
      .slice(0, Math.max(1, options.limit ?? 100))
      .map((draft) => structuredClone(draft));
  }

  async markDraftPromoted(tenantId: string, id: string, documentId: string, at: Date): Promise<boolean> {
    return this.transition(tenantId, id, { status: "promoted", promotedDocumentId: documentId, updatedAt: at.toISOString() });
  }

  async markDraftDiscarded(tenantId: string, id: string, at: Date): Promise<boolean> {
    return this.transition(tenantId, id, { status: "discarded", updatedAt: at.toISOString() });
  }

  async deleteDrafts(tenantId: string, ids: string[], at: Date): Promise<FileDraft[]> {
    const removed: FileDraft[] = [];
    for (const id of ids) {
      const draft = this.drafts.get(id);
      if (!draft || draft.tenantId !== tenantId || draft.status !== "draft" || Date.parse(draft.expiresAt) > at.getTime()) continue;
      removed.push(structuredClone(draft));
      this.drafts.delete(id);
    }
    return removed;
  }

  async listExpiredDrafts(tenantId: string, now: Date, limit: number): Promise<FileDraft[]> {
    return [...this.drafts.values()]
      .filter((draft) => draft.tenantId === tenantId && draft.status === "draft" && Date.parse(draft.expiresAt) <= now.getTime())
      .sort((left, right) => left.expiresAt.localeCompare(right.expiresAt))
      .slice(0, Math.max(1, limit))
      .map((draft) => structuredClone(draft));
  }

  /** 只数仍是 draft 的行：已晋升草稿的字节由正式条目那边统计（内容寻址下晋升不复制字节）。 */
  async sumStorageBytes(tenantId: string): Promise<number> {
    return [...this.drafts.values()]
      .filter((draft) => draft.tenantId === tenantId && draft.status === "draft" && draft.storageRef)
      .reduce((sum, draft) => sum + (draft.sizeBytes ?? 0), 0);
  }

  /** 只有 `draft` 状态能转移一次；已晋升的草稿再点一次"入库"必须失败，而不是覆盖 documentId。 */
  private transition(tenantId: string, id: string, patch: Partial<FileDraft>): boolean {
    const draft = this.drafts.get(id);
    if (!draft || draft.tenantId !== tenantId || draft.status !== "draft") return false;
    this.drafts.set(id, { ...draft, ...patch });
    return true;
  }
}
