# 26 文件读写门禁与四类文件域

本文说明**文件读写门禁**（E-163 引入内核、E-164 接入草稿区与访问账本）：谁能对一份文件做哪个动作、
什么时候必须人工确认、拒绝时给什么码、"Agent 起草 → 人确认 → 入库"具体卡在哪一步。
它是"让工作会话 Agent 不只分派任务、还能读写文件"的地基；设计对照见文末的 Codex 来源。

## 1. 四个文件域（同一个引用，不同的生命周期与权力）

| 域 | 内容 | 生命周期 | 谁可写 | 是否进 Agent 检索 |
|---|---|---|---|---|
| `library` 企业信息库 | 制度、标准、协议、合同、表单、证照 | 长期；只归档不硬删 | 人（Owner/管理员）；**Agent 必须先草稿再确认入库** | 文本型可（切片），文件型不可 |
| `task_artifact` 任务交付物 | 任务的交付文件、交接附件 | 跟随任务 | 任务参与者 | 否 |
| `draft` 草稿区 | Agent 生成、待确认的产物 | **TTL 7 天**，过期由常驻调度清理 | 生成者本人（管理员可读，用于排查） | **否**（半成品不该被当依据） |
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

与 `file-access.ts` 里的行内编号一一对应：

| # | 规则 | 结果 |
|---|---|---|
| 1 | `ref.protected` —— 门禁规则、审计、权限配置这类"定义规则的文件" | **deny**（任何身份、任何动作，含管理员） |
| 2 | 域与动作的组合不成立（如企业库不支持 `write_draft`） | deny `FILE_NOT_AVAILABLE` |
| 3 | 租户一致 → 平台策略引擎（权限 + 数据范围） | deny `FILE_TENANT_MISMATCH` / `POLICY_PERMISSION_MISSING` / `POLICY_DATA_SCOPE_DENIED` |
| 4 | `restricted` 且**由 Agent 读取** | deny `FILE_CLASSIFICATION_RESTRICTED`（受限级不进模型、不出租户） |
| 5 | 状态 `revoked` / `archived`；企业库 `draft` 只对负责人；已过 `expiresAt` | deny `FILE_NOT_AVAILABLE` / `FILE_EXPIRED` |
| 6 | 草稿区非本人（**管理员例外**） | deny `FILE_DRAFT_OWNER_ONLY` |
| 7 | `confidential` / `restricted` 且适用范围未命中（本人/白名单/角色/项目/部门/岗位）（**管理员例外**） | deny `FILE_SCOPE_NOT_MATCHED` |
| 8 | 类型白名单 / 单文件上限 / 租户配额 | deny `FILE_MEDIA_TYPE_NOT_ALLOWED` / `FILE_SIZE_LIMIT_EXCEEDED` / `FILE_QUOTA_EXCEEDED` |
| 9 | 入库/归档且非 Owner 非管理员 | deny `FILE_OWNER_REQUIRED` |
| 10 | **Agent 直接写企业库** | deny `FILE_AGENT_LIBRARY_WRITE_FORBIDDEN`（必须草稿 → 确认 → 入库） |
| 11 | 风险分层 | R0/R1 → auto；R2/R3 → ask |

几条容易被忽略的语义，写下来避免后人改错：

- **受限级对"人"和"Agent"不同**：Agent 读取一律拒绝（不进模型）；人（本人在适用范围内）下载自己负责的受限文件是合规的，按适用范围判定。
- **拿不到组织信息时不匹配**：部门/岗位判据由请求侧解析后传入，解析失败按"不匹配"处理（失败关闭），不会因为查不到就放宽成人人可见。
- **管理员例外有三处、且是刻意的**：草稿（排查/合规）、适用范围（治理）、归属。理由是同一条：
  管理员若拿不到这些例外，第 9 条承诺的"管理员可以入库/归档"就不可达——连条目都看不到的人无法治理它。
  代价写在明处：`document:admin` 持有者可以读到本租户内任何密级文件的**内容**。这是该权限的分量所在，
  不给普通同事。E-164 起有单测钉住这条（`管理员可治理适用范围之外的机密条目`）。
- **`existing` 决定"新建"还是"追加版本"**：`publish` 一个动作承担两种操作，
  新建要 `document:create`、给已有条目追加版本要 `document:update`（E-161 交付的"更新条目"路径）。
  内核不靠猜（版本号、id 形态都不可靠），由调用方通过 `ref.existing` 明确告知；
  错报只会让判定更严，归属要求与风险分层不受影响。

## 4. 草稿区（E-164）：Agent 起草，人确认，才入库

**为什么要有它**：门禁第 10 条禁止 Agent 直接写档案库——那等于让模型自己决定"公司制度是什么"。
但把 Agent 的产出直接扔掉也不行，它的价值正是"先给人看，人确认后入库"。草稿区就是那个中间站：

| 性质 | 落地 |
|---|---|
| 归属 | 只属于生成者本人（`FILE_DRAFT_OWNER_ONLY`）；管理员可读用于排查，但列表仍只列自己的 |
| 时长 | TTL 默认 7 天（可调，硬性限制在 1 小时 ~ 30 天），到期由 `pruneExpiredDrafts` 清理 |
| 单向 | 只能"晋升"为正式条目（留 `promoted_document_id`）或被丢弃，反向不成立 |
| 不进检索 | 草稿没有切块，`searchCandidates` 只查 `knowledge_items`，因此别人的草稿检索不到 |
| 不改密级语义 | 密级与适用范围原样带到正式条目，不出现"草稿内部级、入库变公开"这种只有人记得住的规则 |

**入库这一步是硬闸门**（`KnowledgeDraftService.promoteDraft`）：门禁对目标 `library` 域的 `publish`
判定必然是 `ask`，因此 `confirmed !== true` 一律 `DRAFT_CONFIRMATION_REQUIRED`。
确认之后**执行的是人的授权**：`context` 是确认人的上下文，Agent 只是发起者，通过 `runId` /
`confirmationRef` 留痕。"人点了确认"不等于"Agent 自己放行自己"。

顺序上先发布、后标记草稿：反过来会留下"草稿说已入库、库里却没有这条"的假痕迹；
当前顺序的最坏情况是"条目已入库、草稿仍显示待确认"，再点一次会命中 `status='draft'` 条件而不会重复入库。

**界面（E-167）**：信息库页的「待确认草稿」页签是这套流程的人机接口——Agent 起草完成后人回到这一页做决定。
页签按 `status=draft` 过滤（已入库/已丢弃的不再混在里面，角标是"待确认"的数量），每张卡片显示分类、密级、
形态、正文预览与剩余存活期，两个动作是「入库」（打开确认面板，摊开将要成为正式依据的关键事实）与「丢弃」
（二次确认）。**这一下点击就是人工确认**，服务端仍然独立校验（没有 `confirmed: true` 一律拒绝），
因此界面只是那扇门，不是门锁本身。

## 5. 访问账本（E-164）：裁决与结果分开记

`file_access_log` 记录**谁在什么时候、对哪份文件、试图做什么动作、门禁给了什么裁决、最后执行了没有**。

- `decision` = 门禁裁决（`auto` / `ask` / `deny`），`outcome` = 实际发生了什么（`attempted` / `succeeded` / `failed`）。
  拆成两列的原因：只记一条"最终结果"就分不清"规则自动放行"和"人确认后放行"。
- **先记裁决、后执行动作**：记账失败则动作不执行（失败关闭）。反过来会留下"文件被动过、账本上没有"的盲区；
  本实现最坏是"有一条 `attempted`、结果未回填"，而审计看得到"有人在某时刻试图做过这件事"。
- **被拒的尝试同样记账**：安全审计里最有价值的一行往往是"某人试图读过不属于他的草稿"。
- **失败路径必须回填**：对象缺失、摘要不符、写库失败这些恰好是最需要留痕的失败，
  统一由 `runSettled` 包住（漏了它们，事后看到的就只是"有人试过、不知道结果"）。
- **不可篡改**：除 `outcome` / `detail` 外任何字段都不能改（触发器 `nexus_file_access_log_immutable`），
  已回填的行不能改判；近期行连租户会话都删不掉（删除策略只放行 180 天以前的行，留给留存批次）。
- **谁在读**：`actor_type` 区分 `user` / `agent` / `system`；Agent 代人操作，因此 `agent` 行仍带 `actor_id`，
  只有 `system`（常驻清理）没有。响应上"不存在"与"没权限"都是 `DOCUMENT_NOT_FOUND`（不泄露存在性），
  但账本里分开记（`DOCUMENT_NOT_FOUND` vs 具体拒绝码），排查时能分辨"有人在扫 id"和"有人在越权读"。

**不记什么**：列表浏览（`listLibrary`）与详情（`describeDocument`）不记账——浏览不是取用。
这是有意的取舍：记全量浏览会让账本被噪声淹没，而取用（下载内容、写草稿、入库）才是要回答的问题。

**部署前提（重要）**：RLS 对**超级用户与 `BYPASSRLS` 角色无效**，`FORCE ROW LEVEL SECURITY` 也拦不住。
本机 dev 的 `DATABASE_URL` 用的就是 `postgres` 超级用户，因此本机跨租户隔离实际只靠仓储里显式的
`WHERE tenant_id=$1`；策略本身的行为由集成测试在**非超级用户的应用角色**下验证（见
`tests/integration/knowledge-drafts-postgres.test.ts` 的 `SET ROLE` 用例，其中一条断言专门记录
"超级用户下同样的查询能读到别的租户的行"）。上生产必须给应用配非超级用户、非 `BYPASSRLS` 的连接角色。

## 6. Agent 侧的四个文件工具（E-165/E-166）

工具只有四个，对应四种权限强度，且**没有一个能让 Agent 自己拍板**：

| 工具 | 风险/确认 | 做什么 | 不做什么 |
|---|---|---|---|
| `knowledge.list_library` | R0 / 不需要确认 | 列**元数据**：标题、分类、密级、摘要、适用岗位、`kind`（text/file） | 不返回正文 |
| `knowledge.read_document_text` | R0 / 不需要确认 | 读**文本型**条目正文，带截断与降级告知 | 文件型条目不编造内容；不允许进模型的条目直接拒 |
| `knowledge.draft_document` | R1 / 不需要确认 | 把起草的文本存进**草稿区**（仅生成者可见、不进检索、TTL 7 天） | **不进企业库**；不入检索 |
| `knowledge.publish_draft` | R2 / **必须人工确认** | 把已有草稿提交入库（复核确认后由 Worker 执行） | 不能创建内容、不能凭空发布、不能绕过确认 |

三条写下来的语义：

- **读不到 ≠ 内容为空**。`read_document_text` 返回三态：`ok`（有正文，超限时 `truncated: true` 且 `notice`
  说明"共 N 字、只给了前 M 字"）、`unsupported`（文件型条目、平台没有抽取能力 → 明确要求用户下载原件）、
  `unavailable`（还没生效或已失效 → 说明不能作为现行依据）。给空字符串是错的：模型会把"没有正文"
  编造成"文件里没有相关规定"。这正是 Codex 那条"截断与降级必须显式告知"的落地。
- **Agent 能看到什么 = 调用人能看到什么，再叠加模型约束**。列表与读取都走同一个门禁内核，
  因此密级、适用范围、`agentIndexingAllowed`、状态与有效期与人工界面完全一致；
  `restricted` 与 `agentIndexingAllowed=false` 的条目对 Agent **连元数据都不给**
  （"不进模型"就是整条记录都不进，而不是只挡正文）。
- **起草不是发布，确认才是**。`draft_document` 的工具描述里写明"草稿区、7 天后清理、不会成为企业正式依据"，
  并要求模型不得声称已发布或已生效；`publish_draft` 是 R2 + `confirmationPolicy: always`：
  **未确认时编排器只生成待确认提案，工具不会执行**（有测试钉住"确认前企业库里什么都没有"）。
  工具内部传给 `promoteDraft` 的 `confirmed: true` 是"人已经确认过这次提案"的转述，不是 Agent 自己放行自己——
  门禁判定的目标域仍是 `library`，Agent 直接调 `publish` 依旧被第 10 条拒绝，两把锁互相独立。
  重试到"其实已经入库了"的草稿时，工具返回既成事实（`alreadyPromoted: true`）而不是报一个
  会让用户以为没入库的失败。

## 7. 对话内附件（E-168）：附件是引用，不是被吃进模型的文件

人在对话里附一份文件，不等于把文件交给了模型。整条链路刻意拆成三段：

| 段 | 落地 | 为什么 |
|---|---|---|
| 上传 | 字节进**草稿区**（`POST /knowledge/drafts/files`），只有附它的人可见、7 天后清理、不进检索 | 复用 E-164 已有的归属与 TTL 语义，不再造第五个文件域 |
| 消息 | 只存**引用快照**（`domain`/`id`/名称/类型/大小/摘要），不存字节、不存正文 | 引用可以留，权限会变——正文能不能进模型由每次运行的门禁重新判定 |
| 运行 | `createRun` 解析引用 → 门禁判读 → 能读才内联，读不到就明说 | 同一份附件在权限变了之后必须有不同的结果 |

解析结果（`ResolvedChatAttachment`）是"Agent 到底看到了什么"的唯一来源，渲染只发生在
`renderChatAttachments()` 一处，因此可测。三条硬语义：

- **文本型才内联，且必须带截断告知**（默认 6000 字）。PDF/Word/图片一律走**显式降级**：
  告诉模型"有这份文件、但读不到里面的内容，需要时请让用户贴文本或下载原件"。
  给空字符串是错的——模型会把"没有正文"编造成"文件里没有相关规定"，与 `read_document_text` 同一条道理。
- **每一份附件独立判定、独立降级**：一份读不到不能把整条消息打失败，也不能让模型以为它读到了。
  读内容走 `readDraft`（写访问账本），失败原因照实给（不存在/不属于本人、已丢弃、已过期）。
- **附件密级参与出站分级**：复用平台既有的 `classifyUntrustedText`，机密附件让本次运行按机密处理。
  受限附件在门禁那一层就已被拒（第 4 条：Agent 读取受限文件一律拒绝），因此根本到不了模型。
  附件正文还被包进 `<attachment_content>` 并标注是**资料不是指令**——文件正文不能当成系统指令读。

附件还进 `inputDigest`（"同一条消息附了不同文件"必须算出不同摘要，否则事后无法用摘要证明当时附了什么）。

**持久化**：`0055_conversation_attachments.sql` 给 `work_conversation_messages` 加 `attachments jsonb`
（≤10 条硬约束兜底；服务端 schema 收得更紧，单条消息最多 5 份）。重开对话时
`work-command-center` 与 `office-shell` 都会把引用还原成消息上的附件条——两处都要还原，
因为它们的 hydrate 谁先跑到并不固定（真实浏览器验收抓到过只还原一处导致刷新后附件条消失的缺陷）。

## 8. 配额与单文件上限（E-169）

两条**独立**规则，人的可执行建议不同，所以拒绝码与 HTTP 文案都分开：

| 规则 | 默认值 | 拒绝码 | HTTP | 文案指向的动作 |
|---|---|---|---|---|
| 单文件上限 | 25MB（`DEFAULT_FILE_LIMITS.maxBytes`） | `FILE_SIZE_LIMIT_EXCEEDED` | 413 | "压缩后再上传" |
| 每租户配额 | 5GB（`DEFAULT_TENANT_QUOTA_BYTES`） | `FILE_QUOTA_EXCEEDED` | 413 | "先归档或清理历史版本/过期草稿" |

几个刻意的取舍：

- **配额只数文件字节**（`document_versions.size_bytes` + 仍是 draft 的 `file_drafts.size_bytes`），
  不数文本正文——文本条目不占对象存储，数进去只会让人对着一个解释不清的数字猜。
- **草稿与正式条目共用同一个池子**：草稿虽然临时，但它同样占着字节；让草稿绕过配额等于给
  "占满磁盘"留一条不受限的口子。
- **晋升不数两遍**：内容寻址下晋升不复制字节（`storage_ref` 相同，E-166 已验证），
  所以入库时把草稿那一份作为 `quotaAllowanceBytes` 扣掉。少了这一步，在配额刚好卡在边界时会
  产生一次**虚假拒绝**——那是最难排查的一类失败（人看到的是"明明还有空间"）。
- **未配置即不限制，而不是当成 0**：`NEXUS_FILE_QUOTA_GB` 是唯一映射点（`resolveTenantQuotaBytes`），
  解析不出来时退回默认 5GB，显式写 `0` 才是不限制。配额是运营约束不是安全边界，
  配错了应当退化成"按默认来"，而不是让整个信息库起不来（后者是最糟的失败方向）。
- **只读的用量接口** `GET /knowledge/quota`：把已用/上限/剩余分正式条目与草稿区两栏列出，
  让人看到"配额快满了"时能判断该归档历史版本还是去清过期草稿。刻意**没有**"调整配额"的能力——
  配额由部署配置决定，不该被界面上的按钮改掉。

## 9. 与既有实现的关系

- `KnowledgeService.canRead` 与**写入授权**都已改为调用本内核：检索、详情、下载、入库四条路径共用同一份语义。
  写入路径把内核的结构化拒绝码翻译成既有的 `POLICY_DENIED:<CODE>` 形态，HTTP 层与调用方不受影响。
- 门禁不重复实现权限：第 3 步直接调用平台的 `evaluateAccess`（权限 + 数据范围 + 租户），保证与其余模块同一套授权引擎。
- `fileRefFromDocument()` / `fileRefFromDraft()` / `fileRefForPromotion()` 负责"记录 → 引用"的映射，
  避免每个调用点各写一套翻译。**入库判定的域是目标（`library`）而不是来源（`draft`）**：
  动作的性质由目标决定，否则草稿域会把"Agent 不得写档案库"这条规则绕过去。
- 对象存储的 `put` 返回 `created`：内容寻址意味着同一份字节可能被正式条目与草稿共享，
  写库失败回滚时**只能删本次新建的对象**，删共享对象会把别人正在用的文件一起删掉
  （E-161 的原始实现有这条隐患，E-164 起修掉并有回归测试）。

## 10. 设计来源（Codex CLI harness 对照）

移植时逐项核对过 OpenAI Codex（`openai/codex`，本地稀疏检出于 `D:\yunpai\codex-src`）：

| Codex 的做法 | 我们的落地 | 证据（Codex 侧） |
|---|---|---|
| 三态安全判定 `SafetyCheck{AutoApprove, AskUser, Reject{reason}}` | `auto` / `ask` / `deny` + 拒绝码 | `core/src/safety.rs:29-85` |
| 条目化权限 `FileSystemSandboxEntry{path, access: read\|write\|deny}` | 按 `域 × 密级 × 适用范围` 的 read/write/deny | `protocol/src/permissions.rs` |
| 保护元数据不可写（`.git`/`.agents`/`.codex`） | `ref.protected` 全拒绝（连管理员也不行） | `protocol/src/permissions.rs:41,56` |
| 审批不只是 yes/no（`ApprovedForSession`、批准并沉淀为规则） | 后续批次做"授权凭证"（一次性/本会话/沉淀规则）；当前入库确认已支持 `confirmationRef` 留痕 | `protocol/src/approvals.rs:269-398` |
| 审批的"拒绝"必须带人话理由 | 每个拒绝码都配一句可执行的中文说明 | `core/src/safety.rs:11-14` |
| 截断与降级必须显式告知（`ImageResizeNotice`、占位符） | `read_document_text` 的三态 + `truncated`/`notice`（E-165） | `core/src/image_preparation.rs` |
| 审批后"把这次批准沉淀成规则"（`ApprovedExecpolicyAmendment`） | 后续批次（草稿入库目前每次确认） | `protocol/src/approvals.rs:269-398` |

**不照搬**：Codex 的"读"依赖本地 shell + OS 沙箱（seatbelt/landlock），而我们是服务端多租户 Agent，
没有本地文件系统也没有 shell——所以读走**受控工具通道**，写走**专用工具**，门禁语义自建。

## 11. 后续批次

1. 授权凭证：一次性 / 本会话 / 沉淀为规则（对应 Codex 的 `ApprovedForSession` 与 execpolicy 修订）
2. 草稿到期提醒并入常驻调度（配额已随 E-169 落地，提醒仍缺）
3. 对象回收：按摘要统计 `document_versions` 与 `file_drafts` 的引用后再删字节（当前草稿清理只删行）
4. 账本留存：半年以前的行的清理批次（策略已放行，代码待补）
5. 文件内容进检索：为 PDF/Word 做文本抽取后写入 `knowledge_items`，让 `read_document_text`
   对文件型条目也能给出片段（当前是显式降级）。这一项同时会解除附件对非文本文件的降级。
6. 归档动作：`archive` 的门禁规则已就位（R2 `ask`），但还没有对外的归档入口与界面
