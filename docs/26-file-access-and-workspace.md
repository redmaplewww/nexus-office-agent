# 26 文件读写门禁与四类文件域

本文说明 E-163 引入的**文件读写门禁**：谁能对一份文件做哪个动作、什么时候必须人工确认、拒绝时给什么码。
它是"让工作会话 Agent 不只分派任务、还能读写文件"的地基；设计对照见文末的 Codex 来源。

## 1. 四个文件域（同一个引用，不同的生命周期与权力）

| 域 | 内容 | 生命周期 | 谁可写 | 是否进 Agent 检索 |
|---|---|---|---|---|
| `library` 企业信息库 | 制度、标准、协议、合同、表单、证照 | 长期；只归档不硬删 | 人（Owner/管理员）；**Agent 必须先草稿再确认入库** | 文本型可（切片），文件型不可 |
| `task_artifact` 任务交付物 | 任务的交付文件、交接附件 | 跟随任务 | 任务参与者 | 否 |
| `draft` 草稿区 | Agent 生成、待确认的产物 | **TTL 7 天**，过期由常驻调度清理 | 生成者本人 | **否**（半成品不该被当依据） |
| `pi_workspace` Pi 代码工作区 | 沙箱内代码与产物 | 由 Pi 沙箱与对象存储管 | 沙箱内的 Agent | 否（与企业库完全隔离） |

四个域**共用同一个引用结构与判定内核**，但保留各自的存储与凭据边界：
Pi 侧的路径级约束（相对路径、保护路径、只读挂载）由 Pi 的 gateway **叠加**在门禁之上，不替换它。

## 2. 三态判定（不是"要不要弹窗"的二态）

`decideFileAccess()`（`src/modules/knowledge/domain/file-access.ts`，纯函数、无 IO）返回：

- `auto`：直接放行（读元数据/读内容/写草稿，且判定全通过）
- `ask`：必须人工确认（入库、归档、外发）
- `deny`：直接拒绝，并给出**结构化拒绝码**（`FileDenyReason`），前端/审计/Agent 都按码分支，不解析中文

动作风险分层：`read_meta` / `read_content` = R0，`write_draft` = R1，`publish` / `archive` = R2，`share` = R3。

## 3. 规则顺序（顺序本身是安全语义，改动必须同步测试）

| # | 规则 | 结果 |
|---|---|---|
| 1 | `ref.protected` —— 门禁规则、审计、权限配置这类"定义规则的文件" | **deny**（任何身份、任何动作，含管理员） |
| 2 | 域与动作的组合不成立（如企业库不支持 `write_draft`） | deny `FILE_NOT_AVAILABLE` |
| 3 | 租户一致 → 平台策略引擎（权限 + 数据范围） | deny `FILE_TENANT_MISMATCH` / `POLICY_PERMISSION_MISSING` / `POLICY_DATA_SCOPE_DENIED` |
| 4 | `restricted` 且**由 Agent 读取** | deny `FILE_CLASSIFICATION_RESTRICTED`（受限级不进模型、不出租户） |
| 5 | 状态 `revoked` / `archived`；企业库 `draft` 只对负责人 | deny `FILE_NOT_AVAILABLE` |
| 6 | 已过 `expiresAt` | deny `FILE_EXPIRED` |
| 7 | 草稿区非本人（管理员例外，用于排查） | deny `FILE_DRAFT_OWNER_ONLY` |
| 8 | `confidential` / `restricted` 且适用范围未命中（本人/白名单/角色/项目/部门/岗位） | deny `FILE_SCOPE_NOT_MATCHED` |
| 9 | 类型白名单 / 单文件上限 / 租户配额 | deny `FILE_MEDIA_TYPE_NOT_ALLOWED` / `FILE_SIZE_LIMIT_EXCEEDED` / `FILE_QUOTA_EXCEEDED` |
| 10 | 入库/归档且非 Owner 非管理员 | deny `FILE_OWNER_REQUIRED` |
| 11 | **Agent 直接写企业库** | deny `FILE_AGENT_LIBRARY_WRITE_FORBIDDEN`（必须草稿 → 确认 → 入库） |
| 12 | 风险分层 | R0/R1 → auto；R2/R3 → ask |

两条容易被忽略的语义，写下来避免后人改错：

- **受限级对"人"和"Agent"不同**：Agent 读取一律拒绝（不进模型）；人（本人在适用范围内）下载自己负责的受限文件是合规的，按适用范围判定。
- **拿不到组织信息时不匹配**：部门/岗位判据由请求侧解析后传入，解析失败按"不匹配"处理（失败关闭），不会因为查不到就放宽成人人可见。

## 4. 与既有实现的关系

- `KnowledgeService.canRead` 已改为调用本内核，因此**检索、详情、下载三条路径共用同一份语义**（E-161 的 18 项知识测试在新语义下仍全绿）。
- 门禁不重复实现权限：第 3 步直接调用平台的 `evaluateAccess`（权限 + 数据范围 + 租户），保证与其余模块同一套授权引擎。
- `fileRefFromDocument()` 负责"条目 → 引用"的映射，避免每个调用点各写一套翻译。

## 5. 设计来源（Codex CLI harness 对照）

移植时逐项核对过 OpenAI Codex（`openai/codex`，本地稀疏检出于 `D:\yunpai\codex-src`）：

| Codex 的做法 | 我们的落地 | 证据（Codex 侧） |
|---|---|---|
| 三态安全判定 `SafetyCheck{AutoApprove, AskUser, Reject{reason}}` | `auto` / `ask` / `deny` + 拒绝码 | `core/src/safety.rs:29-85` |
| 条目化权限 `FileSystemSandboxEntry{path, access: read\|write\|deny}` | 按 `域 × 密级 × 适用范围` 的 read/write/deny | `protocol/src/permissions.rs` |
| 保护元数据不可写（`.git`/`.agents`/`.codex`） | `ref.protected` 全拒绝（连管理员也不行） | `protocol/src/permissions.rs:41,56` |
| 审批不只是 yes/no（`ApprovedForSession`、批准并沉淀为规则） | 后续批次做"授权凭证"（一次性/本会话/沉淀规则） | `protocol/src/approvals.rs:269-398` |
| 审批的"拒绝"必须带人话理由 | 每个拒绝码都配一句可执行的中文说明 | `core/src/safety.rs:11-14` |
| 截断与降级必须显式告知（`ImageResizeNotice`、占位符） | 后续批次做"抽取失败/截断/密级降级都要说出来" | `core/src/image_preparation.rs` |

**不照搬**：Codex 的"读"依赖本地 shell + OS 沙箱（seatbelt/landlock），而我们是服务端多租户 Agent，没有本地文件系统也没有 shell——所以读走**受控工具通道**，写走**专用工具**，门禁语义自建。

## 6. 后续批次

1. 草稿区（表 + 存储命名空间 + `work.draft_document`，TTL 7 天，不进检索）
2. 读工具（`work.search_library` 元数据 / `work.read_document_text` 抽取片段 + 截断告知）
3. 入库与归档（R2 人工确认）+ 授权凭证
4. 对话内 `Attachment{fileRef}` 输入项 + 上传到草稿区 + 浏览器验收
5. 配额（25MB/5GB）与到期提醒并入常驻调度
