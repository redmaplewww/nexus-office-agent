import { randomUUID } from "node:crypto";
import type { RequestContext } from "@/src/platform/context/request-context";
import type { FileObjectStore } from "@/src/platform/storage/file-store";
import { digestBytes } from "@/src/platform/storage/file-store";
import type {
  FileAccessLogRepository, KnowledgeDraftRepository,
} from "@/src/modules/knowledge/application/contracts";
import { decideFileAccess } from "@/src/modules/knowledge/domain/file-access";
import { DEFAULT_FILE_LIMITS } from "@/src/modules/knowledge/application/service";
import type { ActorApplicability, KnowledgeService } from "@/src/modules/knowledge/application/service";
import { fileRefForPromotion, fileRefFromDraft, resolveDraftTtl } from "@/src/modules/knowledge/domain/draft";
import type { FileDraft, FileDraftStatus } from "@/src/modules/knowledge/domain/draft";
import type { DocumentCategory, DocumentKind } from "@/src/modules/knowledge/domain/document";
import { DOCUMENT_CATEGORIES } from "@/src/modules/knowledge/domain/document";
import type { FileAction, FileDecision, FileScope } from "@/src/modules/knowledge/domain/file-access";

/**
 * 属于"资源约束"的拒绝码（E-169）：只有这几类由 `quotaDecision` 提前接管。
 *
 * 为什么要收窄：`write_draft` 的完整判定里还有租户/权限/适用范围等规则，
 * 若在配额这一层就把整条裁决接管过去，拒绝码的口径会分成两处。
 */
const RESOURCE_DENY_REASONS = ["FILE_SIZE_LIMIT_EXCEEDED", "FILE_QUOTA_EXCEEDED", "FILE_MEDIA_TYPE_NOT_ALLOWED"] as const;

/**
 * E-164：草稿区服务 —— "Agent 能起草，但不能自己定档案" 这条规则的服务端落点。
 *
 * 三个动作的分工（都先过门禁内核 [file-access.ts]，服务层不另写一套判断）：
 *
 * - **写入草稿**（`createTextDraft` / `createFileDraft`）：`write_draft`（R1）在内核里是 `auto`，
 *   因为草稿影响不到任何人（不进检索、只有生成者可见、带 TTL）。Agent 可以自行调用。
 * - **读草稿**（`readDraft`）：`read_content`，内核里草稿只对生成者可见（`FILE_DRAFT_OWNER_ONLY`）。
 * - **入库**（`promoteDraft`）：目标是**企业信息库**，动作为 `publish`（R2，内核返回 `ask`），
 *   因此**必须带人工确认**，否则一律 `DRAFT_CONFIRMATION_REQUIRED`。这一步是不可绕过的：
 *   没有确认标志，Agent 无论怎么调都进不了库。
 *
 * 关于"确认后由谁执行"：确认之后执行的是**人的授权**，`context` 应当是确认人的上下文
 * （Agent 只是发起者，通过 `runId`/`confirmationRef` 留痕）。这也是内核第 10 条
 * （Agent 不得直接写企业库）能成立的前提——否则"人点了确认"就等于"Agent 自己放行自己"。
 *
 * 边界（有意为之）：
 * - 草稿**物理删除时不回收对象存储里的字节**：内容寻址意味着同一份字节可能被正式条目或别的草稿共享，
 *   回收需要跨 `document_versions`/`file_drafts` 统计引用，属于运维批次的活（见 docs/26 的后续批次）。
 * - 草稿**不做版本**：草稿是"待确认的一次产出"，要改就再生成一份；版本语义只在正式条目上成立。
 */
export class KnowledgeDraftService {
  constructor(
    private readonly drafts: KnowledgeDraftRepository,
    private readonly knowledge: KnowledgeService,
    private readonly now: () => Date = () => new Date(),
    private readonly files?: FileObjectStore,
    private readonly fileLimits: { maxBytes: number; allowedMediaTypes: readonly string[] } = DEFAULT_FILE_LIMITS,
    private readonly accessLog?: FileAccessLogRepository,
  ) {}

  /**
   * 租户配额上限（E-169）。`undefined` = 不限制（默认）。
   *
   * 草稿与正式条目共用同一个租户配额：草稿虽然是临时区，但它同样占着对象存储的字节，
   * 让草稿绕过配额等于给"占满磁盘"留了一条不受限的口子。
   */
  private quotaBytes: number | undefined;
  withQuotaBytes(quotaBytes: number | undefined): this {
    this.quotaBytes = quotaBytes;
    return this;
  }

  /** 剩余配额：正式条目已用 + 草稿区已用 都要扣（未配置上限时返回 undefined = 不限制）。 */
  private async quotaRemaining(tenantId: string, allowanceBytes = 0): Promise<number | undefined> {
    if (this.quotaBytes === undefined) return undefined;
    const [libraryUsed, draftUsed] = await Promise.all([
      this.knowledge.sumStorageBytes(tenantId),
      this.drafts.sumStorageBytes(tenantId),
    ]);
    return Math.max(0, this.quotaBytes - libraryUsed - draftUsed + allowanceBytes);
  }

  /** 配额用量（给人看的：正式条目已用 / 草稿区已用 / 上限 / 剩余）。 */
  async quotaUsage(context: RequestContext): Promise<{ libraryUsedBytes: number; draftUsedBytes: number; quotaBytes: number | null; remainingBytes: number | null }> {
    const libraryUsedBytes = await this.knowledge.sumStorageBytes(context.tenantId);
    const draftUsedBytes = await this.drafts.sumStorageBytes(context.tenantId);
    if (this.quotaBytes === undefined) return { libraryUsedBytes, draftUsedBytes, quotaBytes: null, remainingBytes: null };
    return {
      libraryUsedBytes, draftUsedBytes, quotaBytes: this.quotaBytes,
      remainingBytes: Math.max(0, this.quotaBytes - libraryUsedBytes - draftUsedBytes),
    };
  }

  /** 文本草稿：Agent 写纪要、制度草稿、邮件回复等都走这里。 */
  async createTextDraft(context: RequestContext, input: {
    title: string;
    content: string;
    category?: DocumentCategory;
    classification?: FileDraft["classification"];
    summary?: string;
    scope?: Partial<FileScope>;
    sourceRef?: string;
    runId?: string;
    ttlMs?: number;
    byAgent?: boolean;
    applicability?: ActorApplicability;
  }): Promise<FileDraft> {
    const content = input.content.trim();
    if (!content) throw new Error("DRAFT_CONTENT_REQUIRED");
    if (!input.title.trim()) throw new Error("DRAFT_TITLE_REQUIRED");
    const draft = this.buildDraft(context, {
      kind: "text", title: input.title.trim(), summary: input.summary, category: input.category,
      classification: input.classification, scope: input.scope, sourceRef: input.sourceRef, runId: input.runId,
      ttlMs: input.ttlMs, content, contentDigest: digestBytes(new TextEncoder().encode(content)),
    });
    const settle = await this.openAudit(context, draft, "write_draft", input.byAgent, input.applicability, { kind: "text", sizeBytes: byteLength(content) });
    await this.runSettled(settle, async () => { await this.drafts.saveDraft(draft); });
    await settle("succeeded");
    return draft;
  }

  /**
   * 文件草稿：先写对象存储、再写库；写库失败只回收**本次新建**的对象
   * （内容寻址的字节可能已被正式条目共享，删共享对象会把别人在用的文件一起删掉）。
   */
  async createFileDraft(context: RequestContext, input: {
    title: string;
    fileName: string;
    mediaType: string;
    bytes: Uint8Array;
    category?: DocumentCategory;
    classification?: FileDraft["classification"];
    summary?: string;
    scope?: Partial<FileScope>;
    sourceRef?: string;
    runId?: string;
    ttlMs?: number;
    byAgent?: boolean;
    applicability?: ActorApplicability;
  }): Promise<FileDraft> {
    if (!this.files) throw new Error("FILE_STORAGE_NOT_CONFIGURED");
    if (!input.title.trim()) throw new Error("DRAFT_TITLE_REQUIRED");
    if (!input.fileName.trim() || input.fileName.length > 255) throw new Error("DOCUMENT_FILE_NAME_INVALID");
    if (!input.bytes.byteLength) throw new Error("FILE_EMPTY");
    if (input.bytes.byteLength > this.fileLimits.maxBytes) throw new Error("DOCUMENT_FILE_TOO_LARGE");
    const mediaType = input.mediaType.trim().toLocaleLowerCase();
    if (!this.fileLimits.allowedMediaTypes.includes(mediaType)) throw new Error("DOCUMENT_FILE_TYPE_NOT_ALLOWED");
    const draft = this.buildDraft(context, {
      kind: "file", title: input.title.trim(), summary: input.summary, category: input.category,
      classification: input.classification, scope: input.scope, sourceRef: input.sourceRef, runId: input.runId,
      ttlMs: input.ttlMs, fileName: input.fileName, mediaType,
      contentDigest: digestBytes(input.bytes), sizeBytes: input.bytes.byteLength,
    });
    const settle = await this.openAudit(context, draft, "write_draft", input.byAgent, input.applicability, {
      kind: "file", fileName: draft.fileName, mediaType: draft.mediaType, sizeBytes: draft.sizeBytes,
    }, await this.quotaDecision(context, draft, input.applicability, input.byAgent));
    // 写对象存储与写库都在 `runSettled` 里：任何一步抛错都会把账本行标成 failed，
    // 并在"本次新建了对象"时把它回收（共享对象留给引用它的记录）。
    const persisted = await this.runSettled(settle, async () => {
      const stored = await this.files!.put({ tenantId: context.tenantId, bytes: input.bytes });
      try {
        await this.drafts.saveDraft({ ...draft, storageRef: stored.storageRef, contentDigest: stored.contentDigest, sizeBytes: stored.sizeBytes });
      } catch (error) {
        if (stored.created) await this.files!.delete(stored.storageRef).catch(() => undefined);
        throw error;
      }
      return { ...draft, storageRef: stored.storageRef, contentDigest: stored.contentDigest, sizeBytes: stored.sizeBytes };
    });
    await settle("succeeded", { storageRef: persisted.storageRef });
    return persisted;
  }

  /**
   * 我自己的草稿列表。**没有**"看别人的草稿"这个开关：草稿的语义就是"只有生成者"，
   * 管理员要看也得先入库（这就是 `FILE_DRAFT_OWNER_ONLY` 存在的意义）。
   */
  async listDrafts(context: RequestContext, options: { status?: FileDraftStatus; limit?: number } = {}): Promise<FileDraft[]> {
    return this.drafts.listDrafts(context.tenantId, { ownerId: context.actorId, status: options.status, limit: options.limit });
  }

  /** 读草稿内容：文本返回正文，文件返回字节（走门禁；不属于我的草稿当作不存在）。 */
  async readDraft(context: RequestContext, draftId: string, options: { applicability?: ActorApplicability; byAgent?: boolean } = {}): Promise<{ draft: FileDraft; text?: string; bytes?: Uint8Array }> {
    const draft = await this.requireOwnDraft(context, draftId, "read_content");
    const settle = await this.openAudit(context, draft, "read_content", options.byAgent, options.applicability);
    if (draft.kind === "text") {
      await settle("succeeded", { sizeBytes: byteLength(draft.content ?? "") });
      return { draft, text: draft.content ?? "" };
    }
    if (!this.files || !draft.storageRef) {
      await settle("failed", { error: "FILE_STORAGE_NOT_CONFIGURED" });
      throw new Error("FILE_STORAGE_NOT_CONFIGURED");
    }
    const bytes = await this.runSettled(settle, async () => {
      const read = await this.files!.get(draft.storageRef!);
      // 内容寻址的意义之一：读出来的字节必须仍然对得上摘要，否则说明存储层被改过。
      if (digestBytes(read) !== draft.contentDigest) throw new Error("DRAFT_CONTENT_DIGEST_MISMATCH");
      return read;
    });
    await settle("succeeded", { sizeBytes: bytes.byteLength });
    return { draft, bytes };
  }

  /**
   * 晋升入库：草稿 → 企业正式条目。
   *
   * 两道硬条件（缺一不可）：
   * 1. `confirmed === true`：内核把 `publish` 判为 `ask`（会让文件成为企业正式依据），必须有人确认；
   * 2. 目标在门禁里必须是 `library` 域（`fileRefForPromotion`），于是第 9 条（负责人/管理员）
   *    与第 10 条（Agent 不得直接写库）照常生效——**确认不会把 Agent 变成档案管理员**。
   *
   * 顺序：先发布成功拿到 documentId，再把草稿置为 promoted。反过来会留下"草稿说已入库、
   * 库里却没有这条"的假痕迹；当前顺序的最坏情况是"条目已入库、草稿仍显示待确认"，
   * 再点一次会命中 `markDraftPromoted` 的 `status='draft'` 条件而不会重复入库。
   */
  async promoteDraft(context: RequestContext, draftId: string, input: {
    confirmed: boolean;
    confirmationRef?: string;
    applicability?: ActorApplicability;
    agentIndexingAllowed?: boolean;
    effectiveAt?: string;
    expiresAt?: string;
  }): Promise<{ draft: FileDraft; documentId: string; version: number; kind: DocumentKind }> {
    const draft = await this.requireOwnDraft(context, draftId, "publish");
    if (draft.status !== "draft") throw new Error(`DRAFT_STATUS_NOT_PROMOTABLE:${draft.status}`);
    const decision = decideFileAccess({
      context, ref: fileRefForPromotion(draft), action: "publish",
      applicability: input.applicability, now: this.now(),
    });
    const settle = await this.openAudit(context, draft, "publish", false, input.applicability, {
      kind: draft.kind, fileName: draft.fileName, confirmed: input.confirmed, confirmationRef: input.confirmationRef ?? null,
    }, decision);
    if (decision.decision === "deny") {
      await settle("failed", { error: decision.reason });
      throw new Error(`DRAFT_DENIED:${decision.reason}`);
    }
    // 内核说 ask（入库必然 ask）：没有人工确认就不执行。这里不是"可选的礼貌检查"，是硬闸门。
    if (!input.confirmed) {
      await settle("failed", { error: "DRAFT_CONFIRMATION_REQUIRED" });
      throw new Error("DRAFT_CONFIRMATION_REQUIRED");
    }
    const shared = {
      title: draft.title, category: draft.category, classification: draft.classification,
      summary: draft.summary, sourceRef: draft.sourceRef,
      allowedUserIds: draft.scope.allowedUserIds, allowedRoleCodes: draft.scope.allowedRoleCodes,
      projectIds: draft.scope.projectIds, allowedOrgUnitIds: draft.scope.allowedOrgUnitIds,
      allowedPositionNames: draft.scope.allowedPositionNames,
      agentIndexingAllowed: input.agentIndexingAllowed ?? (draft.kind === "text"),
      effectiveAt: input.effectiveAt, expiresAt: input.expiresAt,
      /**
       * 晋升不复制字节（内容寻址，`storage_ref` 相同），因此这批字节只是从草稿池搬到正式条目池。
       * 把草稿那一份从已用量里扣掉，否则同一份字节会被数两遍——在配额卡边界时会造成虚假拒绝。
       */
      quotaAllowanceBytes: draft.kind === "file" ? (draft.sizeBytes ?? 0) : 0,
    };
    const published = await this.runSettled(settle, async () => (draft.kind === "text"
      ? this.knowledge.publish(context, { ...shared, content: draft.content ?? "" })
      : this.publishDraftFile(context, draft, shared)));
    await this.runSettled(settle, async () => {
      const marked = await this.drafts.markDraftPromoted(context.tenantId, draft.id, published.document.id, this.now());
      // 条目已经发布，但草稿没被标记：这是"入库成功、痕迹没写上"，必须让调用方看到，
      // 不能返回成功——否则界面会显示"待确认"，而库里已经有一条正式条目了。
      if (!marked) throw new Error("DRAFT_PROMOTION_MARK_FAILED");
    });
    await settle("succeeded", { documentId: published.document.id, version: published.document.currentVersion, confirmationRef: input.confirmationRef ?? null });
    return { draft: { ...draft, status: "promoted", promotedDocumentId: published.document.id }, documentId: published.document.id, version: published.document.currentVersion, kind: draft.kind };
  }

  /** 丢弃草稿：状态置为 discarded（保留痕迹），字节按引用规则留给运维批次回收。 */
  async discardDraft(context: RequestContext, draftId: string): Promise<FileDraft> {
    const draft = await this.requireOwnDraft(context, draftId, "write_draft");
    // 状态检查放在门禁之前：已入库/已丢弃的草稿是"状态不对"而不是"权限不够"，
    // 报错要说清楚是哪一种，否则界面只能显示一句没用的"操作失败"。
    if (draft.status !== "draft") throw new Error(`DRAFT_STATUS_NOT_DISCARDABLE:${draft.status}`);
    const settle = await this.openAudit(context, draft, "write_draft", false, undefined, { op: "discard" });
    const updated = await this.runSettled(settle, () => this.drafts.markDraftDiscarded(context.tenantId, draft.id, this.now()));
    if (!updated) {
      await settle("failed", { error: "DRAFT_STATUS_CHANGED" });
      throw new Error("DRAFT_STATUS_CHANGED");
    }
    await settle("succeeded");
    return { ...draft, status: "discarded" };
  }

  /**
   * 过期清理（常驻 Worker 调用）：删除**已过期且仍是 draft 状态**的行，并逐条写账本。
   *
   * 为什么以 system 身份记账、`decision` 记 `auto`：这个动作不经过门禁裁决也不需要人确认，
   * 但"谁在什么时候清掉了哪份草稿"必须可查——否则用户会发现草稿"莫名消失"而无人能解释。
   * 字节不在这里回收（理由见类注释），`storageRefs` 交给运维批次。
   */
  async pruneExpiredDrafts(input: { tenantId: string; limit?: number; now?: Date }): Promise<{ pruned: FileDraft[]; storageRefs: string[] }> {
    const now = input.now ?? this.now();
    const limit = Math.max(1, input.limit ?? 200);
    const expired = await this.drafts.listExpiredDrafts(input.tenantId, now, limit);
    if (expired.length === 0) return { pruned: [], storageRefs: [] };
    const removed = await this.drafts.deleteDrafts(input.tenantId, expired.map((draft) => draft.id), now);
    for (const draft of removed) {
      await this.accessLog?.appendFileAccess({
        tenantId: input.tenantId, actorType: "system", action: "prune", domain: "draft", targetId: draft.id,
        decision: "auto", outcome: "succeeded", reasonCode: "DRAFT_EXPIRED",
        detail: { kind: draft.kind, ownerId: draft.ownerId, expiresAt: draft.expiresAt, storageRef: draft.storageRef ?? null, contentDigest: draft.contentDigest },
        occurredAt: now.toISOString(),
      }).catch(() => undefined);
    }
    return { pruned: removed, storageRefs: removed.map((draft) => draft.storageRef).filter((ref): ref is string => Boolean(ref)) };
  }

  private async publishDraftFile(context: RequestContext, draft: FileDraft, shared: {
    title: string; category: DocumentCategory; classification: FileDraft["classification"]; summary?: string; sourceRef?: string;
    allowedUserIds: string[]; allowedRoleCodes: string[]; projectIds: string[]; allowedOrgUnitIds: string[]; allowedPositionNames: string[];
    agentIndexingAllowed: boolean; effectiveAt?: string; expiresAt?: string; quotaAllowanceBytes?: number;
  }) {
    if (!this.files || !draft.storageRef || !draft.fileName || !draft.mediaType) throw new Error("DRAFT_FILE_UNAVAILABLE");
    const bytes = await this.files.get(draft.storageRef);
    if (digestBytes(bytes) !== draft.contentDigest) throw new Error("DRAFT_CONTENT_DIGEST_MISMATCH");
    return this.knowledge.publishFile(context, { ...shared, fileName: draft.fileName, mediaType: draft.mediaType, bytes });
  }

  private async requireDraft(context: RequestContext, draftId: string): Promise<FileDraft> {
    const draft = await this.drafts.getDraft(context.tenantId, draftId);
    if (!draft) throw new Error("DRAFT_NOT_FOUND");
    return draft;
  }

  private isAdmin(context: RequestContext): boolean {
    return context.permissions.includes("*") || context.permissions.includes("document:admin");
  }

  /**
   * 读/改草稿的入口：**不属于我（且我不是管理员）的草稿一律当作不存在**。
   *
   * 为什么不能返回"这是别人的草稿"（403）：草稿是私有草稿纸，连"这个 id 存在"本身都是信息。
   * 正式条目早就这么做（越权与不存在同响应，不泄露存在性），草稿没有理由更宽松。
   * 代价是**对外的错误无法区分**，所以账本里照实记一行 `deny/FILE_DRAFT_OWNER_ONLY`
   * （"有人拿别人的草稿 id 来试"这件事，审计要看得见）。
   */
  private async requireOwnDraft(context: RequestContext, draftId: string, action: "read_content" | "write_draft" | "publish" = "read_content"): Promise<FileDraft> {
    const draft = await this.requireDraft(context, draftId);
    if (draft.ownerId === context.actorId || this.isAdmin(context)) return draft;
    await this.accessLog?.appendFileAccess({
      tenantId: context.tenantId, actorType: "user", actorId: context.actorId, traceId: context.traceId,
      action, domain: "draft", targetId: draft.id, decision: "deny", outcome: "failed",
      reasonCode: "FILE_DRAFT_OWNER_ONLY", detail: { visibility: "hidden_as_not_found" },
      occurredAt: this.now().toISOString(),
    }).catch(() => undefined);
    throw new Error("DRAFT_NOT_FOUND");
  }

  /**
   * 统一"执行 + 回填结果"：动作抛错时把账本行标记为 failed（带上错误信息）再抛出。
   *
   * 为什么不能只靠各方法自己 `settle("failed")`：漏掉的分支恰好是**最需要留痕的那几类**——
   * "对象存储里找不到字节"、"摘要对不上"、"清理时数据库写失败"。
   * 这些路径如果留在 `attempted`，事后看到的就只是"有人试过、不知道结果"，而排查恰恰需要这个结果。
   */
  private async runSettled<T>(
    settle: (outcome: "succeeded" | "failed", detail?: Record<string, unknown>) => Promise<void>,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      await settle("failed", { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /** 组装草稿实体：TTL、编号、可见范围默认值都只在这一处决定，避免各入口各写一份。 */
  private buildDraft(context: RequestContext, input: {
    kind: DocumentKind; title: string; summary?: string; category?: DocumentCategory;
    classification?: FileDraft["classification"]; scope?: Partial<FileScope>; sourceRef?: string; runId?: string;
    ttlMs?: number; content?: string; fileName?: string; mediaType?: string; sizeBytes?: number; contentDigest: string;
  }): FileDraft {
    const createdAt = this.now();
    const category = input.category ?? "other";
    if (!DOCUMENT_CATEGORIES.includes(category)) throw new Error("DRAFT_CATEGORY_INVALID");
    const ttlMs = resolveDraftTtl(input.ttlMs);
    const scope: FileScope = {
      allowedUserIds: [...new Set(input.scope?.allowedUserIds ?? [])],
      allowedRoleCodes: [...new Set(input.scope?.allowedRoleCodes ?? [])],
      projectIds: [...new Set(input.scope?.projectIds ?? [])],
      allowedOrgUnitIds: [...new Set(input.scope?.allowedOrgUnitIds ?? [])],
      allowedPositionNames: [...new Set(input.scope?.allowedPositionNames ?? [])],
    };
    return {
      id: randomUUID(), tenantId: context.tenantId, ownerId: context.actorId, kind: input.kind,
      title: input.title, summary: input.summary?.trim() || undefined, category,
      classification: input.classification ?? "internal",
      content: input.content, fileName: input.fileName, mediaType: input.mediaType,
      sizeBytes: input.sizeBytes, contentDigest: input.contentDigest, scope,
      sourceRef: input.sourceRef, runId: input.runId, traceId: context.traceId,
      status: "draft", expiresAt: new Date(createdAt.getTime() + ttlMs).toISOString(),
      createdAt: createdAt.toISOString(), updatedAt: createdAt.toISOString(),
    };
  }

  /**
   * 配额/类型/大小这条规则交给内核判（E-169），而不是服务层自己 `throw`。
   *
   * 为什么：拒绝必须**先进账本再抛错**（`openAudit` 的职责），而且拒绝码要跟正式条目同口径
   * （`FILE_QUOTA_EXCEEDED` / `FILE_SIZE_LIMIT_EXCEEDED`）。服务层各写一句 `throw` 会绕开这两件事。
   *
   * 返回的裁决通过 `preset` 传给 `openAudit`——即"已经判定过的裁决，不要再判第二遍"。
   */
  private async quotaDecision(
    context: RequestContext, draft: FileDraft, applicability: ActorApplicability | undefined, byAgent: boolean | undefined,
  ): Promise<FileDecision | undefined> {
    const quotaRemainingBytes = await this.quotaRemaining(context.tenantId);
    const decision = decideFileAccess({
      context, ref: fileRefFromDraft(draft), action: "write_draft", applicability, byAgent, now: this.now(),
      limits: {
        maxBytes: this.fileLimits.maxBytes,
        allowedMediaTypes: this.fileLimits.allowedMediaTypes,
        quotaRemainingBytes,
      },
    });
    // 只接管"资源约束"这一类拒绝；其余动作/归属等规则留给调用方那一次完整判定，避免语义分叉。
    if (decision.decision !== "deny") return { decision: "auto", riskLevel: decision.riskLevel };
    return RESOURCE_DENY_REASONS.includes(decision.reason as (typeof RESOURCE_DENY_REASONS)[number]) ? decision : undefined;
  }

  /**
   * 门禁 + 账本（先记账、后动手）。未配置账本时退化成"只做门禁判定"，
   * 但**门禁判定永远在**：拒绝码会以 `DRAFT_DENIED:<CODE>` 抛给调用方。
   *
   * **被拒的尝试也记账**（`decision=deny` + `outcome=failed`）：安全审计里最有价值的一行
   * 往往是"某人试图读过不属于他的草稿"，而不是成功的那几行。
   */
  private async openAudit(
    context: RequestContext, draft: FileDraft, action: FileAction, byAgent: boolean | undefined,
    applicability: ActorApplicability | undefined, detail: Record<string, unknown> = {},
    preset?: FileDecision,
  ): Promise<(outcome: "succeeded" | "failed", extraDetail?: Record<string, unknown>) => Promise<void>> {
    const decision = preset ?? decideFileAccess({
      context, ref: fileRefFromDraft(draft), action, applicability, byAgent, now: this.now(),
    });
    if (!this.accessLog) {
      if (decision.decision === "deny") throw new Error(`DRAFT_DENIED:${decision.reason}`);
      return async () => undefined;
    }
    const entry = await this.accessLog.appendFileAccess({
      tenantId: context.tenantId, actorType: byAgent ? "agent" : "user", actorId: context.actorId,
      runId: draft.runId, traceId: context.traceId, action, domain: "draft", targetId: draft.id,
      decision: decision.decision, outcome: decision.decision === "deny" ? "failed" : "attempted",
      reasonCode: decision.decision === "deny" ? decision.reason : undefined,
      detail, occurredAt: this.now().toISOString(),
    });
    if (decision.decision === "deny") throw new Error(`DRAFT_DENIED:${decision.reason}`);
    return async (outcome, extraDetail) => { await this.accessLog!.settleFileAccess(entry.tenantId, entry.id, outcome, extraDetail); };
  }
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
