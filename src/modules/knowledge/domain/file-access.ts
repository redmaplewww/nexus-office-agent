import { evaluateAccess } from "@/src/modules/authorization/domain/policy";
import type { RequestContext } from "@/src/platform/context/request-context";
import type { DataClassification } from "@/src/modules/knowledge/domain/document";

/**
 * E-163：文件读写门禁的**判定内核**（纯函数，无 IO、无副作用）。
 *
 * 为什么单独抽出来：平台里现在有四类"文件"——企业信息库（长期档案）、任务交付物（跟随任务）、
 * 草稿区（Agent 产出、待确认）、Pi 代码工作区（沙箱内路径）——它们的存储、生命周期和权限语义都不同，
 * 但"**谁能对这份文件做这个动作**"必须是同一套语义，否则迟早出现"这边能读、那边不能"的裂缝。
 *
 * 设计借鉴（来源见 docs/26-file-access-and-workspace.md）：Codex CLI 用
 * `assess_patch_safety() -> SafetyCheck{AutoApprove | AskUser | Reject{reason}}` 三态判定 +
 * 条目化权限（`FileSystemSandboxEntry{path, access: read|write|deny}`）+ 保护元数据不可写
 * （`.git/.agents/.codex`）。我们把它搬到服务端多租户语境：
 *
 * - **三态**：`auto`（直接放行）/ `ask`（必须人工确认）/ `deny`（直接拒绝，且给结构化拒绝码）。
 *   现在平台的 `confirmationPolicy` 只有"确认/不确认"两态，缺的正是"连问都不问、直接拒"。
 * - **纯函数 + 有序规则**：规则按顺序判定，第一条命中即返回；判定结果可被单测穷举。
 * - **结构化拒绝码**：`FileDenyReason` 是稳定枚举，前端/审计/Agent 都靠它分支，不解析中文文案。
 * - **保护路径**：`ref.protected` 的引用（门禁规则自身、审计、权限配置）**任何动作都拒绝**，
 *   包括管理员——这是"Agent 不能改定义自己规则的东西"在文件域的落地。
 *
 * 边界（有意为之）：
 * - 这里不做字节读写、不查数据库、不认识 HTTP；它只回答"这个动作现在该 auto / ask / deny"。
 * - 领域特有的额外约束（例如 Pi 沙箱内的相对路径校验、只读挂载、orchestrator 保护路径）由调用方
 *   **叠加**在本内核之上，不替换它。
 */

/** 文件所在的域：决定生命周期、可见性与是否需要人工确认。 */
export type FileDomain = "library" | "task_artifact" | "draft" | "pi_workspace";

export const FILE_DOMAIN_LABELS: Record<FileDomain, string> = {
  library: "企业信息库",
  task_artifact: "任务交付物",
  draft: "草稿区",
  pi_workspace: "Pi 代码工作区",
};

/** 对文件的动作。风险分层：读 < 写草稿 < 入库/归档 < 外发。 */
export type FileAction = "read_meta" | "read_content" | "write_draft" | "publish" | "archive" | "share";

export const FILE_ACTION_RISK: Record<FileAction, 0 | 1 | 2 | 3> = {
  read_meta: 0,
  read_content: 0,
  write_draft: 1,
  publish: 2,
  archive: 2,
  share: 3,
};

/** 适用范围（与 `DocumentAccess` 同构，但这里是门禁视角的只读快照）。 */
export type FileScope = {
  allowedUserIds: string[];
  allowedRoleCodes: string[];
  /** 项目范围：命中调用人的 project 数据范围即可读（与既有知识条目的语义一致）。 */
  projectIds: string[];
  allowedOrgUnitIds: string[];
  allowedPositionNames: string[];
};

export const EMPTY_FILE_SCOPE: FileScope = { allowedUserIds: [], allowedRoleCodes: [], projectIds: [], allowedOrgUnitIds: [], allowedPositionNames: [] };

/**
 * 统一文件寻址：四类域用同一个引用结构描述，工具、界面与审计都靠它定位。
 * `digest` 是内容寻址的主键（企业库/草稿区），`path` 只在 Pi 工作区有意义。
 */
export type FileRef = {
  domain: FileDomain;
  /** 所属租户：门禁第一道就是租户一致，跨租户一律拒绝。 */
  tenantId: string;
  /** 条目/交付物/草稿的稳定 ID。 */
  id: string;
  /** 沙箱内相对路径（仅 `pi_workspace` 使用）。 */
  path?: string;
  version?: number;
  /** sha256（内容寻址）。 */
  digest?: string;
  mediaType?: string;
  sizeBytes?: number;
  classification: DataClassification;
  scope?: FileScope;
  ownerId?: string;
  status?: "draft" | "published" | "archived" | "active" | "revoked";
  /**
   * 目标条目**是否已存在**（E-164）。
   *
   * 为什么要显式说出来：`publish` 这个动作既用于"新建条目"也用于"给已有条目追加版本"，
   * 而两者需要的基础权限不同——新建要 `document:create`，追加版本是 `document:update`
   * （E-161 交付的"管理员更新条目"就走这条路）。内核不能靠猜（版本号、id 是不是 uuid 都不可靠），
   * 因此由调用方明确告知；错报只会让判定更严（说 existing 但实际新建 → 要求 update 权限），
   * 而归属要求（第 9 条）与风险分层（第 11 条）不受影响。
   */
  existing?: boolean;
  /** 生效/失效（失效后连读内容都要拒）。 */
  expiresAt?: string;
  /** 保护引用：门禁规则、审计、权限配置等"定义规则的文件"，任何动作一律拒绝。 */
  protected?: boolean;
};

export type FileDenyReason =
  | "FILE_TENANT_MISMATCH"
  | "FILE_PROTECTED_REFERENCE"
  | "POLICY_PERMISSION_MISSING"
  | "POLICY_DATA_SCOPE_DENIED"
  | "FILE_CLASSIFICATION_RESTRICTED"
  | "FILE_SCOPE_NOT_MATCHED"
  | "FILE_NOT_AVAILABLE"
  | "FILE_EXPIRED"
  | "FILE_DRAFT_OWNER_ONLY"
  | "FILE_OWNER_REQUIRED"
  | "FILE_AGENT_LIBRARY_WRITE_FORBIDDEN"
  | "FILE_MEDIA_TYPE_NOT_ALLOWED"
  | "FILE_SIZE_LIMIT_EXCEEDED"
  | "FILE_QUOTA_EXCEEDED";

export type FileDecision =
  | { decision: "auto"; riskLevel: 0 | 1 | 2 | 3 }
  | { decision: "ask"; riskLevel: 0 | 1 | 2 | 3; reason: string }
  | { decision: "deny"; riskLevel: 0 | 1 | 2 | 3; reason: FileDenyReason; message: string };

/** 每个动作需要的基础权限（与平台既有权限词表对齐；`share` 复用 `document:read` + 强制确认）。 */
const REQUIRED_PERMISSION: Record<FileAction, string> = {
  read_meta: "document:read",
  read_content: "document:read",
  write_draft: "document:create",
  publish: "document:create",
  archive: "document:update",
  share: "document:read",
};

/** 给**已有条目**追加版本时，权限要求降为 `document:update`（新建才是 `document:create`）。 */
const REQUIRED_PERMISSION_EXISTING: Partial<Record<FileAction, string>> = { publish: "document:update" };

function requiredPermission(action: FileAction, ref: FileRef): string {
  return (ref.existing ? REQUIRED_PERMISSION_EXISTING[action] : undefined) ?? REQUIRED_PERMISSION[action];
}

/** 各域允许的动作（域本身也是一道门：不存在的组合直接拒绝）。 */
const DOMAIN_ACTIONS: Record<FileDomain, FileAction[]> = {
  library: ["read_meta", "read_content", "publish", "archive", "share"],
  task_artifact: ["read_meta", "read_content", "write_draft", "publish", "share"],
  draft: ["read_meta", "read_content", "write_draft", "publish"],
  pi_workspace: ["read_meta", "read_content", "write_draft"],
};

export type FileAccessLimits = {
  maxBytes?: number;
  quotaRemainingBytes?: number;
  allowedMediaTypes?: readonly string[];
};

/**
 * 每租户默认配额 5GB（E-163 目标里的"单文件 25MB / 每租户 5GB"）。
 *
 * 配额本身**不在这里查**：内核是纯函数，不认识仓储；"租户已用多少"由调用方（服务层）
 * 统计后作为 `limits.quotaRemainingBytes` 传进来。判定仍然只在内核这一处。
 */
export const DEFAULT_TENANT_QUOTA_BYTES = 5 * 1024 * 1024 * 1024;

export type ActorApplicability = { orgUnitIds: string[]; positionNames: string[] };

function hasPermission(context: RequestContext, permission: string): boolean {
  return context.permissions.includes("*") || context.permissions.includes(permission);
}

function isAdmin(context: RequestContext): boolean {
  return context.permissions.includes("*") || context.permissions.includes("document:admin");
}

/** 适用范围是否命中（本人 / 白名单 / 角色 / 项目 / 部门 / 岗位）。 */
export function matchesFileScope(context: RequestContext, ref: FileRef, applicability?: ActorApplicability): boolean {
  const scope = ref.scope ?? EMPTY_FILE_SCOPE;
  if (ref.ownerId === context.actorId) return true;
  if (scope.allowedUserIds.includes(context.actorId)) return true;
  if (scope.allowedRoleCodes.some((role) => context.roles.includes(role))) return true;
  if (scope.projectIds.some((projectId) => context.dataScopes.some((dataScope) => dataScope.type === "project" && dataScope.projectIds.includes(projectId)))) return true;
  if (scope.allowedOrgUnitIds.some((unit) => applicability?.orgUnitIds.includes(unit))) return true;
  if (scope.allowedPositionNames.some((position) => applicability?.positionNames.includes(position))) return true;
  return false;
}

/**
 * 判定入口。规则顺序（先命中先返回，顺序本身是安全语义，改动需同步测试）：
 *
 * 1. 保护引用 → deny（任何身份、任何动作，包括管理员）
 * 2. 域与动作的组合是否成立 → deny
 * 3. 基础权限（`evaluateAccess`：权限 + 数据范围 + 租户一致） → deny
 * 4. 受限密级 → deny（不进模型、不出租户，连元数据都不给 Agent）
 * 5. 失效/状态不可用 → deny
 * 6. 草稿区越权（非本人） → deny（管理员例外）
 * 7. 机密级适用范围未命中 → deny（管理员例外，见规则内注释）
 * 8. 资源约束（类型白名单、单文件大小、配额） → deny
 * 9. 入库/归档需要 Owner 或管理员 → 否则 deny
 * 10. 风险分层：读 → auto；写草稿 → auto；入库/归档 → ask；外发 → ask
 *
 * 另外两条"域规则"在 9/10 之间生效：**Agent 不得直接写企业信息库**（只能草稿 → 确认 → 入库），
 * 以及 **Pi 工作区只允许读写自身沙箱路径**（路径级校验由调用方叠加）。
 */
export function decideFileAccess(input: {
  context: RequestContext;
  ref: FileRef;
  action: FileAction;
  applicability?: ActorApplicability;
  now?: Date;
  limits?: FileAccessLimits;
  /** 由 Agent 发起（而非人直接操作）时置 true：写入企业库会被拒。 */
  byAgent?: boolean;
}): FileDecision {
  const { context, ref, action } = input;
  const riskLevel = FILE_ACTION_RISK[action];
  const deny = (reason: FileDenyReason, message: string): FileDecision => ({ decision: "deny", riskLevel, reason, message });
  const now = input.now ?? new Date();

  // 1. 保护引用：门禁规则、审计、权限配置这类"定义规则的文件"永远不可写、不可读内容。
  if (ref.protected) {
    return deny("FILE_PROTECTED_REFERENCE", "这是门禁规则/审计类受保护文件，任何身份都不能读写；如需变更请走发布流程修改规则本身。");
  }

  // 2. 域与动作的组合。
  if (!DOMAIN_ACTIONS[ref.domain].includes(action)) {
    return deny("FILE_NOT_AVAILABLE", `${FILE_DOMAIN_LABELS[ref.domain]}不支持「${action}」这个动作。`);
  }

  // 3. 权限 + 数据范围 + 租户一致（复用平台唯一策略引擎）。
  if (ref.tenantId !== context.tenantId) {
    return deny("FILE_TENANT_MISMATCH", "该文件不属于当前租户。");
  }
  const policy = evaluateAccess({
    context,
    action: action === "read_meta" || action === "read_content" ? "read" : action === "archive" ? "update" : (ref.existing ? "update" : "create"),
    // `projectId` 必须带上：平台的数据范围判定里 `project` 作用域是靠它命中的，
    // 少传会让"按项目授权"的调用人突然读不到文件（E-161 的既有行为）。
    resource: { tenantId: ref.tenantId, type: "document", id: ref.id, ownerId: ref.ownerId, projectId: ref.scope?.projectIds[0] },
  });
  if (!policy.allowed) {
    const required = requiredPermission(action, ref);
    if (policy.reason === "TENANT_MISMATCH") return deny("FILE_TENANT_MISMATCH", "该文件不属于当前租户。");
    if (policy.reason === "PERMISSION_MISSING" && !hasPermission(context, required)) {
      return deny("POLICY_PERMISSION_MISSING", `当前身份缺少 ${required} 权限。`);
    }
    return deny("POLICY_DATA_SCOPE_DENIED", "该文件不在你的数据范围内。");
  }

  // 4. 受限密级：**由 Agent 读取一律拒绝**（不进模型、不出租户）。人自己的操作按适用范围判定，
  //    因为"本人下载自己负责的受限文件"是合规的，而"把受限文件喂给模型"不是。
  if (ref.classification === "restricted" && input.byAgent) {
    return deny("FILE_CLASSIFICATION_RESTRICTED", "该文件是受限级，不进入模型、不外发，需要走企业受控的敏感数据流程。");
  }

  // 5. 状态与有效期。`draft` 状态的企业库条目只对负责人可见（半成品不该被当依据）。
  if (ref.status === "revoked" || ref.status === "archived") {
    return deny("FILE_NOT_AVAILABLE", ref.status === "revoked" ? "该文件已作废。" : "该文件已归档，只能查询历史，不再作为当前有效依据。");
  }
  if (ref.status === "draft" && ref.domain === "library" && ref.ownerId !== context.actorId && !isAdmin(context)) {
    return deny("FILE_NOT_AVAILABLE", "该条目仍在草稿状态，只有负责人可见。");
  }
  if (ref.expiresAt && Date.parse(ref.expiresAt) <= now.getTime()) {
    return deny("FILE_EXPIRED", "该文件已过有效期，请更新版本后再使用。");
  }

  // 6. 草稿区只属于生成者：别人（含管理员）不能读内容，避免"半成品被当依据"。
  if (ref.domain === "draft" && ref.ownerId && ref.ownerId !== context.actorId && !isAdmin(context)) {
    return deny("FILE_DRAFT_OWNER_ONLY", "草稿只有生成者本人可见；要共享请先走确认入库。");
  }

  // 7. 机密级与受限级的适用范围判定（公开/内部不需要）。
  //
  //    **管理员例外**（与第 6 条草稿、第 9 条归属保持一致）：`document:admin` 的职责就是治理任何条目
  //    （员工离职后归档、密级定错后更正），而"适用范围"表达的是"这份制度/协议对谁生效"，
  //    不是"谁负责维护这份档案"。少了这个例外会出现一种荒唐状态：管理员能按第 9 条入库/归档，
  //    却因为不在适用范围内连条目都看不到——治理权限等于拿不到。
  //    代价是明确的：管理员可以读到本租户内任何密级的文件内容。这是有意的（治理需要），
  //    因此它是 `document:admin` 这个权限本身的分量所在，普通同事不受影响。
  if ((ref.classification === "confidential" || ref.classification === "restricted")
    && !isAdmin(context) && !matchesFileScope(context, ref, input.applicability)) {
    return deny("FILE_SCOPE_NOT_MATCHED", `该文件是${ref.classification === "restricted" ? "受限" : "机密"}级，且你的身份（本人/角色/部门/岗位）不在它的适用范围内。`);
  }

  // 8. 资源约束。
  const limits = input.limits;
  if (limits?.allowedMediaTypes?.length && ref.mediaType && !limits.allowedMediaTypes.includes(ref.mediaType.toLocaleLowerCase())) {
    return deny("FILE_MEDIA_TYPE_NOT_ALLOWED", `不支持的文件类型：${ref.mediaType}。`);
  }
  if (limits?.maxBytes && ref.sizeBytes && ref.sizeBytes > limits.maxBytes) {
    return deny("FILE_SIZE_LIMIT_EXCEEDED", `文件超过单文件上限（${Math.round(limits.maxBytes / 1024 / 1024)}MB）。`);
  }
  if (limits?.quotaRemainingBytes !== undefined && ref.sizeBytes && ref.sizeBytes > limits.quotaRemainingBytes) {
    return deny("FILE_QUOTA_EXCEEDED", "租户文件配额不足，请先归档或清理历史版本。");
  }

  // 9. 入库/归档的归属要求：Owner 或管理员（普通同事不能改别人的档案）。
  if ((action === "publish" || action === "archive") && ref.id && ref.ownerId && ref.ownerId !== context.actorId && !isAdmin(context)) {
    return deny("FILE_OWNER_REQUIRED", "只有该条目的负责人或管理员可以入库/归档。");
  }

  // 10. 域规则：Agent 不得直接改企业库（必须草稿 → 人工确认 → 入库）。
  if (input.byAgent && action === "publish" && ref.domain === "library") {
    return deny("FILE_AGENT_LIBRARY_WRITE_FORBIDDEN", "Agent 不能直接写入企业信息库；请先生成草稿，由人确认后再入库。");
  }

  // 11. 风险分层：读与草稿 auto，入库与外发 ask。
  if (action === "publish" || action === "archive") {
    return { decision: "ask", riskLevel, reason: action === "publish" ? "该动作会让文件成为企业正式依据，需要你确认。" : "归档会影响可见性，需要你确认。" };
  }
  if (action === "share") {
    return { decision: "ask", riskLevel, reason: "外发企业文件会离开平台边界，需要你确认并记录接收方。" };
  }
  return { decision: "auto", riskLevel };
}

/**
 * 把企业信息库的条目（+可选版本）适配成统一 `FileRef`。
 *
 * 存在的意义：门禁内核不认识 `Document`/`DocumentVersion` 也不该认识（那是 knowledge 模块的内部结构），
 * 但**判定必须只有一份**。适配层把"条目 → 引用"的映射固定下来，避免每个调用点各写一套翻译。
 */
export function fileRefFromDocument(document: {
  id: string; tenantId: string; classification: DataClassification; status: "draft" | "published" | "archived";
  currentVersion: number; ownerId: string;
  access: { allowedUserIds: string[]; allowedRoleCodes: string[]; projectIds: string[]; allowedOrgUnitIds: string[]; allowedPositionNames: string[] };
}, version?: { version: number; contentDigest: string; mediaType?: string; sizeBytes?: number; expiresAt?: string }): FileRef {
  return {
    domain: "library",
    tenantId: document.tenantId,
    id: document.id,
    version: version?.version ?? document.currentVersion,
    digest: version?.contentDigest,
    mediaType: version?.mediaType,
    sizeBytes: version?.sizeBytes,
    classification: document.classification,
    scope: {
      allowedUserIds: document.access.allowedUserIds,
      allowedRoleCodes: document.access.allowedRoleCodes,
      projectIds: document.access.projectIds,
      allowedOrgUnitIds: document.access.allowedOrgUnitIds,
      allowedPositionNames: document.access.allowedPositionNames,
    },
    ownerId: document.ownerId,
    status: document.status,
    expiresAt: version?.expiresAt,
  };
}
