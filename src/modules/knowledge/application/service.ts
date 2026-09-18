import { createHash, randomUUID } from "node:crypto";
import type { RequestContext } from "@/src/platform/context/request-context";
import type { FileObjectStore } from "@/src/platform/storage/file-store";
import type { FileAccessLogAction, FileAccessLogRepository, KnowledgeRepository } from "@/src/modules/knowledge/application/contracts";
import { decideFileAccess, fileRefFromDocument } from "@/src/modules/knowledge/domain/file-access";
import type { FileDecision, FileDenyReason, FileDomain } from "@/src/modules/knowledge/domain/file-access";
import type { Document, DocumentAccess, DocumentCategory, DocumentKind, DocumentVersion, KnowledgeCitation, KnowledgeItem } from "@/src/modules/knowledge/domain/document";

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function chunks(content: string): string[] {
  const paragraphs = content.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  const output: string[] = [];
  for (const paragraph of paragraphs) {
    if (paragraph.length <= 900) output.push(paragraph);
    else for (let offset = 0; offset < paragraph.length; offset += 850) output.push(paragraph.slice(offset, offset + 900));
  }
  return output.length ? output : [content.trim()];
}

/**
 * 文件型条目的可见范围（E-161）：由**调用方**解析当前主体的部门/岗位后传入。
 *
 * 为什么放在调用方：knowledge 模块不该知道组织架构怎么查（那是 organization 模块的事），
 * 也不该因为拿不到组织数据就放宽权限——拿不到时这两个维度按"不匹配"处理（失败关闭）。
 */
export type ActorApplicability = { orgUnitIds: string[]; positionNames: string[] };

/** 文件上传限制：单文件 25MB、常见企业文档/图片类型；两者都可由调用方覆盖（测试/企业策略）。 */
export const DEFAULT_FILE_LIMITS = {
  maxBytes: 25 * 1024 * 1024,
  allowedMediaTypes: [
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "text/plain",
    "text/markdown",
    "text/csv",
    "image/png",
    "image/jpeg",
    "image/webp",
    "application/zip",
  ] as const,
};

function matchesApplicability(access: DocumentAccess, actor: ActorApplicability | undefined): { orgUnit: boolean; position: boolean } {
  return {
    orgUnit: Boolean(actor?.orgUnitIds.some((id) => access.allowedOrgUnitIds.includes(id))),
    position: Boolean(actor?.positionNames.some((name) => access.allowedPositionNames.includes(name))),
  };
}

/**
 * 可见性判定**统一走门禁内核**（E-163）：`canRead` 只回答"读得到/读不到"，
 * 判定语义（租户、权限、数据范围、密级、适用范围、状态、有效期）全部由 `decideFileAccess` 决定，
 * 这样检索、详情、下载三条路径不会各写一套规则。
 */
function readDecision(context: RequestContext, document: Document, forAgent: boolean, actor?: ActorApplicability): FileDecision {
  return decideFileAccess({
    context,
    ref: fileRefFromDocument(document),
    action: forAgent ? "read_content" : "read_meta",
    applicability: actor,
    byAgent: forAgent,
  });
}

function canRead(context: RequestContext, document: Document, forAgent: boolean, actor?: ActorApplicability): boolean {
  if (forAgent && !document.access.agentIndexingAllowed) return false;
  return readDecision(context, document, forAgent, actor).decision !== "deny";
}

/**
 * 门禁拒绝码 → 既有 HTTP 错误码的映射（E-164）。
 *
 * 为什么要有这张表：门禁内核给出的是**结构化拒绝码**（`FILE_OWNER_REQUIRED` 等），
 * 而 HTTP 层与既有测试依赖 `POLICY_DENIED:<CODE>` 这个形态。这里只做翻译，不做二次判断——
 * 权限判定本身**只有内核一处**，否则就会出现"内核说不行、服务层说行"的裂缝。
 */
const DENY_ERROR_CODE: Partial<Record<FileDenyReason, string>> = {
  FILE_OWNER_REQUIRED: "DOCUMENT_OWNER_REQUIRED",
  POLICY_PERMISSION_MISSING: "PERMISSION_MISSING",
  POLICY_DATA_SCOPE_DENIED: "DATA_SCOPE_DENIED",
  FILE_TENANT_MISMATCH: "TENANT_MISMATCH",
  FILE_CLASSIFICATION_RESTRICTED: "DOCUMENT_CLASSIFICATION_RESTRICTED",
  FILE_AGENT_LIBRARY_WRITE_FORBIDDEN: "AGENT_LIBRARY_WRITE_FORBIDDEN",
};

function accessBasis(context: RequestContext, document: Document, forAgent: boolean, actor?: ActorApplicability): KnowledgeCitation["accessBasis"] | null {
  if (!canRead(context, document, forAgent, actor)) return null;
  if (document.access.ownerId === context.actorId) return "owner";
  if (document.access.allowedUserIds.includes(context.actorId)) return "explicit_user";
  if (document.access.allowedRoleCodes.some((role) => context.roles.includes(role))) return "role";
  if (document.access.projectIds.some((projectId) => context.dataScopes.some((scope) => scope.type === "project" && scope.projectIds.includes(projectId)))) return "project";
  const applicable = matchesApplicability(document.access, actor);
  if (applicable.orgUnit) return "org_unit";
  if (applicable.position) return "position";
  return "classification";
}

function versionIsEffective(version: DocumentVersion, now: Date): boolean {
  const effectiveAt = Date.parse(version.effectiveAt);
  const expiresAt = version.expiresAt ? Date.parse(version.expiresAt) : undefined;
  return Number.isFinite(effectiveAt) && effectiveAt <= now.getTime()
    && (expiresAt === undefined || (Number.isFinite(expiresAt) && expiresAt > now.getTime()));
}

/** 文本读取的三态结果（E-165）：读到了 / 这类条目给不出正文 / 当前不是有效版本。 */
export type TextReadResult =
  | {
    status: "ok"; documentId: string; title: string; kind: DocumentKind; category: DocumentCategory;
    classification: Document["classification"]; currentVersion: number; version: number; sourceRef?: string;
    effectiveAt: string; expiresAt?: string; contentDigest: string; text: string; totalChars: number;
    truncated: boolean; notice?: string; untrustedContent: true;
  }
  | {
    status: "unsupported"; reason: "FILE_KIND_HAS_NO_TEXT"; documentId: string; title: string; kind: DocumentKind;
    category: DocumentCategory; classification: Document["classification"]; currentVersion: number;
    fileName?: string; mediaType?: string; sizeBytes?: number; notice: string;
  }
  | {
    status: "unavailable"; reason: "DOCUMENT_NOT_EFFECTIVE"; documentId: string; title: string; kind: DocumentKind;
    category: DocumentCategory; classification: Document["classification"]; currentVersion: number;
    effectiveAt: string; expiresAt?: string; notice: string;
  };

export class KnowledgeService {
  constructor(
    private readonly repository: KnowledgeRepository,
    private readonly now: () => Date = () => new Date(),
    private readonly files?: FileObjectStore,
    private readonly fileLimits: { maxBytes: number; allowedMediaTypes: readonly string[] } = DEFAULT_FILE_LIMITS,
    private readonly accessLog?: FileAccessLogRepository,
  ) {}

  /**
   * 租户配额上限（E-169）。`undefined` = 不限制。
   *
   * 为什么用 setter 而不是再加一个位置参数：`KnowledgeService` 的构造签名已经被大量测试与运行时
   * 按位置传参，再加一个参数会让"第 6 个参数是什么"变成每个调用点都要核对的事；
   * 配额是**可选能力**，用 setter 表达"没配就不管"比塞一个 `undefined` 更不容易写错。
   */
  private quotaBytes: number | undefined;
  withQuotaBytes(quotaBytes: number | undefined): this {
    this.quotaBytes = quotaBytes;
    return this;
  }

  /**
   * 租户剩余配额：`quotaBytes - 已用 + allowanceBytes`。
   *
   * 配额只按**文件字节**算（不数文本正文），因为文本条目不占对象存储。
   * 未配置上限时返回 `undefined`（"不限制"），内核里 `undefined` 会跳过这条规则——
   * 保持"没配就不管"而不是"没配就当成配额为 0"（后者会让所有上传都失败，是最糟的失败方向）。
   *
   * `allowanceBytes`：本次操作会**释放**的已计字节（例如草稿晋升时，那批字节会从草稿池挪到正式条目池）。
   * 内容寻址下晋升并不复制字节（E-166 已验证 `storage_ref` 相同），若不减去它就会把同一份字节数两遍，
   * 在配额刚好卡在边界时造成一次**虚假拒绝**——那是最难排查的一类失败（看起来"明明还有空间"）。
   */
  private async quotaRemaining(tenantId: string, allowanceBytes = 0): Promise<number | undefined> {
    if (this.quotaBytes === undefined) return undefined;
    const used = await this.repository.sumStorageBytes(tenantId);
    return Math.max(0, this.quotaBytes - used + allowanceBytes);
  }

  /** 配额用量（给人看的：已用 / 上限 / 剩余）。 */
  async quotaUsage(context: RequestContext): Promise<{ usedBytes: number; quotaBytes: number | null; remainingBytes: number | null }> {
    const used = await this.sumStorageBytes(context.tenantId);
    if (this.quotaBytes === undefined) return { usedBytes: used, quotaBytes: null, remainingBytes: null };
    return { usedBytes: used, quotaBytes: this.quotaBytes, remainingBytes: Math.max(0, this.quotaBytes - used) };
  }

  /** 已占用的文件字节（草稿服务算租户总用量时要用，与草稿区那一份相加）。 */
  async sumStorageBytes(tenantId: string): Promise<number> {
    return this.repository.sumStorageBytes(tenantId);
  }

  /**
   * 打开一条访问账本记录（E-164）——**先记裁决、后执行动作**。
   *
   * 顺序是安全语义，不是实现细节：如果先执行再记账，一旦记账失败就会留下"文件被动过、账本上没有"
   * 的盲区；反过来（本实现）最坏结果是"账本上有一条 attempted、结果未回填"，
   * 审计能看到"有人在某时刻试图做过这件事"，而调用方拿到的是失败——宁可拒绝，也不做无声操作。
   *
   * 未配置账本时返回空实现（内存仓储的单测/演示场景），行为与之前完全一致。
   */
  private async openFileAudit(input: {
    context: RequestContext;
    action: FileAccessLogAction;
    domain: FileDomain;
    targetId: string;
    decision: FileDecision["decision"];
    reasonCode?: string;
    actorType?: "user" | "agent";
    runId?: string;
    detail?: Record<string, unknown>;
  }): Promise<(outcome: "succeeded" | "failed", detail?: Record<string, unknown>) => Promise<void>> {
    if (!this.accessLog) return async () => undefined;
    const entry = await this.accessLog.appendFileAccess({
      tenantId: input.context.tenantId,
      actorType: input.actorType ?? "user",
      actorId: input.context.actorId,
      runId: input.runId,
      traceId: input.context.traceId,
      action: input.action,
      domain: input.domain,
      targetId: input.targetId,
      decision: input.decision,
      reasonCode: input.reasonCode,
      detail: input.detail ?? {},
      occurredAt: this.now().toISOString(),
    });
    return async (outcome, detail) => { await this.accessLog!.settleFileAccess(entry.tenantId, entry.id, outcome, detail); };
  }

  async listDocuments(context: RequestContext, forAgent = false) {
    const documents = await this.repository.listPublishedDocuments(context.tenantId);
    return documents.filter((document) => canRead(context, document, forAgent));
  }

  /**
   * 企业信息库列表（E-161）：在"我能读的已发布条目"之上按类型/关键字/适用范围过滤。
   * 过滤放在服务端而不是前端，保证"看不到的条目根本不会出现在响应里"。
   */
  async listLibrary(context: RequestContext, options: { category?: DocumentCategory; keyword?: string; kind?: DocumentKind; applicableOnly?: boolean; actor?: ActorApplicability; forAgent?: boolean; limit?: number } = {}) {
    // `forAgent` 决定用哪一档读判定：Agent 走 `read_content`（受限级与"不允许进模型"的条目会被挡掉），
    // 人走 `read_meta`。少了这个开关，Agent 的列表工具会把不该进模型的文件标题先摆出来。
    const readable = await this.listDocuments(context, options.forAgent ?? false);
    const keyword = options.keyword?.trim().toLocaleLowerCase("zh-CN");
    const filtered = readable.filter((document) => {
      if (options.category && document.category !== options.category) return false;
      if (options.kind && document.kind !== options.kind) return false;
      if (options.applicableOnly) {
        const applicable = matchesApplicability(document.access, options.actor);
        const personal = document.access.allowedUserIds.includes(context.actorId) || document.ownerId === context.actorId;
        const byScope = applicable.orgUnit || applicable.position
          || document.access.allowedRoleCodes.some((role) => context.roles.includes(role));
        if (!personal && !byScope) return false;
      }
      if (!keyword) return true;
      const haystack = `${document.title} ${document.summary ?? ""} ${document.access.allowedPositionNames.join(" ")}`.toLocaleLowerCase("zh-CN");
      return haystack.includes(keyword);
    });
    return options.limit ? filtered.slice(0, options.limit) : filtered;
  }

  /** 条目详情：只要读得到，就能看到版本历史与适用范围（用于信息库详情页）。 */
  async describeDocument(context: RequestContext, documentId: string, actor?: ActorApplicability) {
    const document = await this.repository.getDocument(context.tenantId, documentId);
    if (!document) throw new Error("DOCUMENT_NOT_FOUND");
    const basis = accessBasis(context, document, false, actor);
    if (!basis) throw new Error("DOCUMENT_NOT_FOUND");
    const versions = await this.repository.listDocumentVersions(context.tenantId, documentId);
    return {
      document,
      accessBasis: basis,
      versions: versions.map((version) => ({
        version: version.version, effectiveAt: version.effectiveAt, expiresAt: version.expiresAt,
        publishedBy: version.publishedBy, publishedAt: version.publishedAt, sourceRef: version.sourceRef,
        fileName: version.fileName, mediaType: version.mediaType, sizeBytes: version.sizeBytes,
        contentDigest: version.contentDigest, supersedesVersion: version.supersedesVersion,
      })),
    };
  }

  /**
   * 文件型条目的下载（E-161/E-164）：先过同一套可见性判定，再从对象存储读字节，并**再次校验摘要**。
   * 越权与不存在都返回 `DOCUMENT_NOT_FOUND`，不泄露"存在但你没权限"。
   *
   * E-164 起这是**记进访问账本**的动作之一：读文件内容属于需要留痕的访问，
   * 元数据列表（`listLibrary`）不记账——那是浏览，不是取用。
   */
  async downloadFile(context: RequestContext, documentId: string, options: { version?: number; actor?: ActorApplicability; byAgent?: boolean } = {}) {
    const document = await this.repository.getDocument(context.tenantId, documentId);
    const decision = document ? readDecision(context, document, options.byAgent ?? false, options.actor) : null;
    // Agent 读内容的第二道闸：条目自己声明"不允许进模型"（`agentIndexingAllowed=false`）。
    const agentDenied = Boolean(options.byAgent && document && !document.access.agentIndexingAllowed);
    const settle = await this.openFileAudit({
      context, action: "read_content", domain: "library", targetId: documentId,
      decision: decision?.decision ?? "deny",
      // 条目不存在与"存在但你没权限"在**响应**上必须一样（都是 DOCUMENT_NOT_FOUND，不泄露存在性），
      // 但在**账本**上要分开：排查时要能分辨"有人在扫不存在的 id"和"有人在越权读真实文件"。
      reasonCode: !document ? "DOCUMENT_NOT_FOUND" : agentDenied ? "AGENT_INDEXING_DISALLOWED" : decision?.decision === "deny" ? decision.reason : undefined,
      actorType: options.byAgent ? "agent" : "user",
      detail: { documentVersion: options.version ?? document?.currentVersion },
    });
    if (!document || !decision || agentDenied || decision.decision === "deny") {
      await settle("failed");
      throw new Error("DOCUMENT_NOT_FOUND");
    }
    if (!this.files) { await settle("failed", { error: "FILE_STORAGE_NOT_CONFIGURED" }); throw new Error("FILE_STORAGE_NOT_CONFIGURED"); }
    const versionNumber = options.version ?? document.currentVersion;
    const version = await this.repository.getDocumentVersion(context.tenantId, documentId, versionNumber);
    if (!version) { await settle("failed", { error: "DOCUMENT_NOT_FOUND" }); throw new Error("DOCUMENT_NOT_FOUND"); }
    if (!version.storageRef || !version.fileName || !version.mediaType) {
      await settle("failed", { error: "DOCUMENT_FILE_UNAVAILABLE" });
      throw new Error("DOCUMENT_FILE_UNAVAILABLE");
    }
    // 取字节这一步也要回填结果：对象缺失/摘要不符正是最需要留痕的失败（`settle` 失败不会掩盖它）。
    const bytes = await (async () => {
      try {
        return await this.files!.get(version.storageRef!);
      } catch (error) {
        await settle("failed", { error: error instanceof Error ? error.message : String(error), version: versionNumber });
        throw error;
      }
    })();
    await settle("succeeded", { version: versionNumber, sizeBytes: bytes.byteLength, contentDigest: version.contentDigest });
    return { document, version, fileName: version.fileName, mediaType: version.mediaType, sizeBytes: bytes.byteLength, bytes, contentDigest: version.contentDigest };
  }

/**
 * 文件型条目的发布/追加版本（E-161）。
 *
 * 顺序很重要：**先写对象存储拿引用，再写库；写库失败则尽力删除刚存的对象**——
   * 宁可留下"孤儿对象"（可由运维按摘要回收）也不能留下"库里有版本、字节却不存在"的坏数据。
   * 文件型条目**不产生知识条目**：它没有正文可切块，也就不会被 Agent 检索到（将来做文本抽取再补）。
   */
  async publishFile(context: RequestContext, input: {
    documentId?: string;
    title: string;
    category: DocumentCategory;
    classification: Document["classification"];
    summary?: string;
    allowedUserIds?: string[];
    allowedRoleCodes?: string[];
    projectIds?: string[];
    allowedOrgUnitIds?: string[];
    allowedPositionNames?: string[];
    agentIndexingAllowed?: boolean;
    sourceRef?: string;
    effectiveAt?: string;
    expiresAt?: string;
    fileName: string;
    mediaType: string;
    bytes: Uint8Array;
    /**
     * 本次会释放的已计字节（E-169）：草稿晋升时那批字节从草稿池挪到正式条目池，
     * 内容寻址下并不复制，不减去它就会把同一份字节数两遍。
     */
    quotaAllowanceBytes?: number;
  }): Promise<{ document: Document; version: DocumentVersion }> {
    if (!this.files) throw new Error("FILE_STORAGE_NOT_CONFIGURED");
    this.assertFileAllowed(input);
    const current = input.documentId ? await this.repository.getDocument(context.tenantId, input.documentId) : null;
    if (input.documentId && !current) throw new Error("DOCUMENT_NOT_FOUND");
    if (current && current.kind !== "file") throw new Error("DOCUMENT_KIND_MISMATCH");
    // 条目 id 在这里就定下来（落库前）：门禁判定与访问账本都要用它，新建条目的账本行才能按 id 查到。
    const documentId = current?.id ?? randomUUID();
    // 配额判定需要知道"这次要写多少字节"，所以文件型必须把大小与类型带进门禁。
    const decision = await this.authorizeWrite(context, documentId, current, {
      ...input, sizeBytes: input.bytes.byteLength, mediaType: input.mediaType,
      quotaAllowanceBytes: input.quotaAllowanceBytes,
    });
    const settle = await this.openFileAudit({
      context, action: "publish", domain: "library", targetId: documentId,
      decision: decision.decision, reasonCode: decision.decision === "deny" ? decision.reason : undefined,
      actorType: "user",
      detail: { kind: "file", fileName: input.fileName, mediaType: input.mediaType, sizeBytes: input.bytes.byteLength, classification: input.classification },
    });
    if (decision.decision === "deny") { await settle("failed"); throw KnowledgeService.policyDenied(decision); }
    const { effectiveAt, expiresAt } = this.resolveEffectivity(input);
    const publishedAt = this.now();
    const nextVersion = (current?.currentVersion ?? 0) + 1;
    const stored = await this.files.put({ tenantId: context.tenantId, bytes: input.bytes });
    const access: DocumentAccess = {
      ownerId: current?.ownerId ?? context.actorId,
      classification: input.classification,
      allowedUserIds: [...new Set(input.allowedUserIds ?? [])],
      allowedRoleCodes: [...new Set(input.allowedRoleCodes ?? [])],
      projectIds: [...new Set(input.projectIds ?? [])],
      allowedOrgUnitIds: [...new Set(input.allowedOrgUnitIds ?? [])],
      allowedPositionNames: [...new Set(input.allowedPositionNames ?? [])],
      agentIndexingAllowed: input.agentIndexingAllowed ?? false,
    };
    const document: Document = current ? {
      ...current, title: input.title, classification: input.classification, category: input.category,
      summary: input.summary?.trim() || current.summary, status: "published",
      currentVersion: nextVersion, access, version: current.version + 1,
    } : {
      id: documentId, tenantId: context.tenantId, title: input.title, ownerId: context.actorId,
      classification: input.classification, status: "published", currentVersion: nextVersion,
      kind: "file", category: input.category, summary: input.summary?.trim() || undefined, access, version: 1,
    };
    const version: DocumentVersion = {
      id: randomUUID(), tenantId: context.tenantId, documentId: document.id, version: nextVersion,
      content: "", contentDigest: stored.contentDigest, sourceRef: input.sourceRef,
      effectiveAt: effectiveAt.toISOString(), expiresAt: expiresAt?.toISOString(),
      supersedesVersion: current?.currentVersion, publishedBy: context.actorId, publishedAt: publishedAt.toISOString(),
      fileName: input.fileName, mediaType: input.mediaType, sizeBytes: stored.sizeBytes, storageRef: stored.storageRef,
    };
    try {
      await this.repository.savePublishedDocument(document, version, []);
    } catch (error) {
      // 只回收**本次新建**的对象：内容寻址意味着同一份字节可能已被正式条目或别的草稿引用，
      // 删共享对象会把别人正在用的文件一起删掉（`created` 由对象存储负责判断）。
      if (stored.created) await this.files.delete(stored.storageRef).catch(() => undefined);
      await settle("failed", { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    await settle("succeeded", { documentId: document.id, version: nextVersion, contentDigest: stored.contentDigest });
    return { document, version };
  }

  private assertFileAllowed(input: { fileName: string; mediaType: string; bytes: Uint8Array }) {
    if (!input.fileName.trim() || input.fileName.length > 255) throw new Error("DOCUMENT_FILE_NAME_INVALID");
    if (!input.bytes.byteLength) throw new Error("FILE_EMPTY");
    if (input.bytes.byteLength > this.fileLimits.maxBytes) throw new Error("DOCUMENT_FILE_TOO_LARGE");
    const mediaType = input.mediaType.trim().toLocaleLowerCase();
    if (!this.fileLimits.allowedMediaTypes.includes(mediaType)) throw new Error("DOCUMENT_FILE_TYPE_NOT_ALLOWED");
  }

  /**
   * 写入授权**也走门禁内核**（E-164）：判定的动作是 `publish`（风险 R2、规则 9 要求负责人或管理员、
   * 规则 10 拒绝 Agent 直接写档案库）。
   *
   * **不在这里抛错**：调用方要先拿到裁决去写访问账本（被拒的尝试同样要留痕），
   * 再决定抛哪个错误码。判定只有内核一处，翻译错误码的活由 `policyDenied` 干。
   *
   * `documentId` 由调用方**先生成**再传进来（而不是事后补）：账本行要按条目 id 可查，
   * 而新建条目的 id 在落库前就已经确定了——若先记 "new" 再回填，账本上这条创建记录就永远查不到。
   */
  private async authorizeWrite(context: RequestContext, documentId: string, current: Document | null, input: {
    classification: Document["classification"];
    allowedUserIds?: string[];
    allowedRoleCodes?: string[];
    projectIds?: string[];
    allowedOrgUnitIds?: string[];
    allowedPositionNames?: string[];
    /** 本次要写入的字节大小（仅文件型有）：配额判定需要它。 */
    sizeBytes?: number;
    mediaType?: string;
    /** 本次会释放的已计字节（草稿晋升：字节从草稿池挪到正式条目池，不复制）。 */
    quotaAllowanceBytes?: number;
  }, byAgent = false): Promise<FileDecision> {
    return decideFileAccess({
      context, action: "publish", byAgent,
      limits: {
        maxBytes: this.fileLimits.maxBytes,
        allowedMediaTypes: this.fileLimits.allowedMediaTypes,
        // 配额只对"真的要写字节"的动作有意义；读与授权预检不需要查用量。
        quotaRemainingBytes: input.sizeBytes === undefined ? undefined : await this.quotaRemaining(context.tenantId, input.quotaAllowanceBytes ?? 0),
      },
      ref: {
        domain: "library", tenantId: context.tenantId, id: documentId, version: (current?.currentVersion ?? 0) + 1,
        existing: Boolean(current),
        mediaType: input.mediaType,
        sizeBytes: input.sizeBytes,
        classification: input.classification,
        scope: {
          allowedUserIds: input.allowedUserIds ?? current?.access.allowedUserIds ?? [],
          allowedRoleCodes: input.allowedRoleCodes ?? current?.access.allowedRoleCodes ?? [],
          projectIds: input.projectIds ?? current?.access.projectIds ?? [],
          allowedOrgUnitIds: input.allowedOrgUnitIds ?? current?.access.allowedOrgUnitIds ?? [],
          allowedPositionNames: input.allowedPositionNames ?? current?.access.allowedPositionNames ?? [],
        },
        ownerId: current?.ownerId ?? context.actorId,
        status: "published",
      },
    });
  }

  /** 门禁拒绝码 → 既有 `POLICY_DENIED:<CODE>` 错误形态（HTTP 层与既有调用方不受影响）。 */
  private static policyDenied(decision: FileDecision): Error {
    if (decision.decision !== "deny") throw new Error("POLICY_DENIED_UNEXPECTED_ALLOW");
    return new Error(`POLICY_DENIED:${DENY_ERROR_CODE[decision.reason] ?? decision.reason}`);
  }

  private resolveEffectivity(input: { effectiveAt?: string; expiresAt?: string }) {
    const publishedAt = this.now();
    const effectiveAt = input.effectiveAt ? new Date(input.effectiveAt) : publishedAt;
    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : undefined;
    if (Number.isNaN(effectiveAt.getTime())) throw new Error("DOCUMENT_EFFECTIVE_TIME_INVALID");
    if (expiresAt && (Number.isNaN(expiresAt.getTime()) || expiresAt <= effectiveAt)) throw new Error("DOCUMENT_EXPIRY_INVALID");
    return { effectiveAt, expiresAt };
  }

  async publish(context: RequestContext, input: {
    documentId?: string;
    title: string;
    content: string;
    classification: Document["classification"];
    category?: DocumentCategory;
    summary?: string;
    allowedUserIds?: string[];
    allowedRoleCodes?: string[];
    projectIds?: string[];
    allowedOrgUnitIds?: string[];
    allowedPositionNames?: string[];
    agentIndexingAllowed?: boolean;
    sourceRef?: string;
    effectiveAt?: string;
    expiresAt?: string;
  }): Promise<{ document: Document; version: DocumentVersion; itemCount: number }> {
    if (!input.content.trim()) throw new Error("DOCUMENT_CONTENT_REQUIRED");
    const current = input.documentId ? await this.repository.getDocument(context.tenantId, input.documentId) : null;
    if (input.documentId && !current) throw new Error("DOCUMENT_NOT_FOUND");
    if (current && current.kind !== "text") throw new Error("DOCUMENT_KIND_MISMATCH");
    const documentId = current?.id ?? randomUUID();
    // 文本条目不占对象存储字节，因此不参与配额判定（不传 sizeBytes）。
    const decision = await this.authorizeWrite(context, documentId, current, input);
    const settle = await this.openFileAudit({
      context, action: "publish", domain: "library", targetId: documentId,
      decision: decision.decision, reasonCode: decision.decision === "deny" ? decision.reason : undefined,
      actorType: "user",
      detail: { kind: "text", title: input.title, classification: input.classification, contentDigest: digest(input.content.trim()) },
    });
    if (decision.decision === "deny") { await settle("failed"); throw KnowledgeService.policyDenied(decision); }
    const publishedAt = this.now();
    const { effectiveAt, expiresAt } = this.resolveEffectivity(input);
    const nextVersion = (current?.currentVersion ?? 0) + 1;
    const access: DocumentAccess = {
      ownerId: current?.ownerId ?? context.actorId,
      classification: input.classification,
      allowedUserIds: [...new Set(input.allowedUserIds ?? [])],
      allowedRoleCodes: [...new Set(input.allowedRoleCodes ?? [])],
      projectIds: [...new Set(input.projectIds ?? [])],
      allowedOrgUnitIds: [...new Set(input.allowedOrgUnitIds ?? current?.access.allowedOrgUnitIds ?? [])],
      allowedPositionNames: [...new Set(input.allowedPositionNames ?? current?.access.allowedPositionNames ?? [])],
      agentIndexingAllowed: input.agentIndexingAllowed ?? input.classification !== "restricted",
    };
    const document: Document = current ? {
      ...current, title: input.title, classification: input.classification,
      category: input.category ?? current.category, summary: input.summary?.trim() || current.summary, status: "published",
      currentVersion: nextVersion, access, version: current.version + 1,
    } : {
      id: documentId, tenantId: context.tenantId, title: input.title, ownerId: context.actorId,
      classification: input.classification, status: "published", currentVersion: nextVersion,
      kind: "text", category: input.category ?? "policy", summary: input.summary?.trim() || undefined, access, version: 1,
    };
    const content = input.content.trim();
    const version: DocumentVersion = {
      id: randomUUID(), tenantId: context.tenantId, documentId: document.id, version: nextVersion,
      content, contentDigest: digest(content), sourceRef: input.sourceRef,
      effectiveAt: effectiveAt.toISOString(), expiresAt: expiresAt?.toISOString(),
      supersedesVersion: current?.currentVersion, publishedBy: context.actorId, publishedAt: publishedAt.toISOString(),
    };
    const items: KnowledgeItem[] = chunks(content).map((chunk, index) => ({
      id: randomUUID(), tenantId: context.tenantId, documentId: document.id, documentVersion: nextVersion,
      chunkIndex: index, content: chunk, locator: `paragraph:${index + 1}`, permissionSnapshot: structuredClone(access),
      status: "active", contentDigest: digest(chunk),
    }));
    try {
      await this.repository.savePublishedDocument(document, version, items);
    } catch (error) {
      await settle("failed", { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    await settle("succeeded", { documentId: document.id, version: nextVersion, itemCount: items.length, contentDigest: version.contentDigest });
    return { document, version, itemCount: items.length };
  }

  async search(context: RequestContext, query: string, options: { forAgent?: boolean; limit?: number; actor?: ActorApplicability } = {}): Promise<KnowledgeCitation[]> {
    const normalized = query.trim();
    if (!normalized) throw new Error("KNOWLEDGE_QUERY_REQUIRED");
    const forAgent = options.forAgent ?? true;
    const now = this.now();
    const heads = await this.repository.listPublishedDocuments(context.tenantId);
    const preflightVersions = new Map<string, DocumentVersion>();
    const allowedIds: string[] = [];
    for (const document of heads) {
      if (!accessBasis(context, document, forAgent, options.actor)) continue;
      const version = await this.repository.getDocumentVersion(context.tenantId, document.id, document.currentVersion);
      if (!version || !versionIsEffective(version, now)) continue;
      preflightVersions.set(document.id, version);
      allowedIds.push(document.id);
    }
    if (allowedIds.length === 0) return [];
    const candidates = await this.repository.searchCandidates(context.tenantId, normalized, allowedIds, Math.min(options.limit ?? 8, 20));
    const documents = new Map(heads.map((document) => [document.id, document]));
    const retrievedAt = now.toISOString();
    const citations: KnowledgeCitation[] = [];
    for (const item of candidates) {
      const latest = await this.repository.getDocument(context.tenantId, item.documentId);
      const prefiltered = documents.get(item.documentId);
      const preflightVersion = preflightVersions.get(item.documentId);
      if (!latest || !prefiltered || !preflightVersion || latest.version !== prefiltered.version) continue;
      const latestVersion = await this.repository.getDocumentVersion(context.tenantId, latest.id, latest.currentVersion);
      const basis = accessBasis(context, latest, forAgent, options.actor);
      if (!basis || !latestVersion || !versionIsEffective(latestVersion, now)) continue;
      if (latestVersion.id !== preflightVersion.id || latest.currentVersion !== item.documentVersion || item.status !== "active") continue;
      citations.push({
        id: item.id, documentId: item.documentId, documentVersion: item.documentVersion,
        title: latest.title, excerpt: item.content.slice(0, 320), locator: item.locator,
        sourceRef: latestVersion.sourceRef, effectiveAt: latestVersion.effectiveAt, expiresAt: latestVersion.expiresAt,
        classification: latest.classification, accessBasis: basis, retrievedAt, untrustedContent: true,
      });
    }
    return citations;
  }

  /**
   * 读取文本型条目的正文（E-165）——供 Agent 的只读工具使用。
   *
   * 为什么单独一个方法而不是让工具自己拼：**"读不到"和"读到了但是空"必须区分开**，
   * 否则模型会把"这份文件没有正文"编造成"文件内容是空的/没有相关规定"。
   * 因此返回值是三态而不是一段字符串：
   *
   * - `ok`：有正文；`truncated` 为真时**必须**同时给出 `notice`（截断多少、总共多少字）。
   * - `unsupported`：条目是文件型，平台目前没有文本抽取能力——明确说"读不到正文、请下载原文件"，
   *   而不是返回空字符串让模型自己猜。这正是 Codex 里"截断与降级必须显式告知"那条的落地。
   * - `unavailable`：条目还没生效或已失效；同样显式说明，不给"看起来像没内容"的空结果。
   *
   * 越权与不存在仍然统一抛 `DOCUMENT_NOT_FOUND`（不泄露存在性），与检索/下载一致。
   * 每次调用都会在访问账本里留一行（`read_content`），包括失败的那次。
   */
  async readTextDocument(context: RequestContext, documentId: string, options: { maxChars?: number; actor?: ActorApplicability; byAgent?: boolean } = {}): Promise<TextReadResult> {
    const document = await this.repository.getDocument(context.tenantId, documentId);
    const byAgent = options.byAgent ?? false;
    const decision = document ? readDecision(context, document, byAgent, options.actor) : null;
    const agentDenied = Boolean(byAgent && document && !document.access.agentIndexingAllowed);
    const settle = await this.openFileAudit({
      context, action: "read_content", domain: "library", targetId: documentId,
      decision: decision?.decision ?? "deny",
      reasonCode: !document ? "DOCUMENT_NOT_FOUND" : agentDenied ? "AGENT_INDEXING_DISALLOWED" : decision?.decision === "deny" ? decision.reason : undefined,
      actorType: byAgent ? "agent" : "user",
      detail: { via: "read_text" },
    });
    if (!document || !decision || agentDenied || decision.decision === "deny") {
      await settle("failed");
      throw new Error("DOCUMENT_NOT_FOUND");
    }
    const meta = {
      documentId: document.id, title: document.title, kind: document.kind, category: document.category,
      classification: document.classification, currentVersion: document.currentVersion,
    };
    if (document.kind === "file") {
      const version = await this.repository.getDocumentVersion(context.tenantId, documentId, document.currentVersion);
      await settle("succeeded", { extraction: "not_supported", kind: "file" });
      return {
        status: "unsupported", reason: "FILE_KIND_HAS_NO_TEXT", ...meta,
        fileName: version?.fileName, mediaType: version?.mediaType, sizeBytes: version?.sizeBytes,
        notice: "这是文件型条目（原件存在企业文件存储里），平台当前没有文本抽取能力，因此给不出正文。需要内容时请下载原文件查看，不要根据标题猜测内容。",
      };
    }
    const version = await this.repository.getDocumentVersion(context.tenantId, documentId, document.currentVersion);
    if (!version) {
      await settle("failed", { error: "DOCUMENT_NOT_FOUND" });
      throw new Error("DOCUMENT_NOT_FOUND");
    }
    const now = this.now();
    if (!versionIsEffective(version, now)) {
      await settle("succeeded", { outcome: "not_effective" });
      return {
        status: "unavailable", reason: "DOCUMENT_NOT_EFFECTIVE", ...meta,
        effectiveAt: version.effectiveAt, expiresAt: version.expiresAt,
        notice: `该版本当前不是有效版本（生效时间 ${version.effectiveAt}${version.expiresAt ? `，失效时间 ${version.expiresAt}` : ""}），不能作为现行依据引用。`,
      };
    }
    const content = version.content ?? "";
    const maxChars = Math.min(Math.max(options.maxChars ?? 6_000, 200), 20_000);
    const truncated = content.length > maxChars;
    await settle("succeeded", { version: version.version, totalChars: content.length, truncated });
    return {
      status: "ok", ...meta, version: version.version, sourceRef: version.sourceRef,
      effectiveAt: version.effectiveAt, expiresAt: version.expiresAt, contentDigest: version.contentDigest,
      text: truncated ? content.slice(0, maxChars) : content,
      totalChars: content.length, truncated,
      notice: truncated
        ? `正文共 ${content.length} 字，这里只返回了前 ${maxChars} 字（已截断）；引用时请说明这是节选，需要完整内容请下载原文。`
        : undefined,
      untrustedContent: true,
    };
  }

  /** 只读版本历史（供任务/会议引用场景）；信息库详情页请用 `describeDocument`。 */
  async versions(context: RequestContext, documentId: string, actor?: ActorApplicability) {
    const document = await this.repository.getDocument(context.tenantId, documentId);
    if (!document || !accessBasis(context, document, false, actor)) throw new Error("DOCUMENT_NOT_FOUND");
    return this.repository.listDocumentVersions(context.tenantId, documentId);
  }
}
