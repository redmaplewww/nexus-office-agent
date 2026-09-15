# 08 API 与事件契约

## 1. API 约定

基础路径：`/api/v1`。所有响应携带 `traceId`，错误使用稳定 code，不把内部异常和供应商响应原样返回。

### 1.1 请求上下文

服务端从会话推导：

```ts
type RequestContext = {
  tenantId: string;
  actorId: string;
  sessionId: string;
  channel: "web" | "feishu" | "dingtalk" | "wecom";
  traceId: string;
  policyContext: PolicyContext;
};
```

客户端不得指定 tenantId 或冒充 actorId。

### 1.2 错误格式

```json
{
  "error": {
    "code": "POLICY_DENIED",
    "message": "你没有执行此操作的权限",
    "details": {},
    "retryable": false
  },
  "traceId": "..."
}
```

### 1.3 写操作

- 支持 `Idempotency-Key`。
- 使用 `If-Match` 或 version 进行并发控制。
- R3/R4 动作返回 proposal，不直接执行。

## 2. 主要资源 API

```text
/session /me /organizations /users
/objectives /key-results /metrics
/portfolios /projects /milestones /tasks
/risks /issues /decisions /action-items
/meetings /documents /knowledge/search
/knowledge/documents /knowledge/documents/files /knowledge/documents/:id
/knowledge/documents/:id/versions /knowledge/documents/:id/versions/:version/content
/knowledge/drafts /knowledge/drafts/files /knowledge/drafts/:id /knowledge/drafts/:id/content /knowledge/drafts/:id/promote
/knowledge/quota
/process-definitions /process-instances /approvals
/agent/runs /agent/proposals /confirmations
/agent/proposals/:id /agent/proposals/:id/confirm /agent/proposals/:id/amend
/agent/task-drafts
/integrations /integrations/:id/sync /integrations/:id/health
/notifications /inbox
/task-command/workspace /task-command/board /task-command/people
/task-command/missions /task-command/packages /task-command/templates /task-command/message-pools/messages
/task-command/templates/:id
/task-command/packages/:id/claim /task-command/packages/:id/transition /task-command/packages/:id/handoffs
/task-command/packages/:id/timeline /task-command/handoffs/:id/response
/task-command/packages/:id/subtasks /task-command/packages/:id/subtasks/:subtaskId
/task-command/notifications /task-command/notifications/:id/read /task-command/notifications/read-all
/task-command/reports/export /task-command/events
/organization/members /organization/members/:id /organization/members/:id/reactivate
/auth/development-identities /auth/development-identities/switch
/admin/policies /admin/audit /admin/models
```

`GET /api/v1/task-command/board` 返回当前身份可见的任务、成员负载、使命与组织单元，作为任务看板、表格与筛选的单一授权数据源。`GET /api/v1/task-command/people` 返回成员负载只读视图。`GET /api/v1/task-command/reports/export` 复用该数据源并按 `scope=all|mine|published`、`status`、`overdueOnly`、`assigneeId`、`missionId`、`from/to` 过滤导出，行内容与页面筛选项一致。

开发/内网验证身份仅在本机开发或显式开启 `NEXUS_ALLOW_DEMO_IDENTITY` 时提供：`GET /auth/development-identities` 列出服务端定义的可选身份（不含权限明细），`POST /auth/development-identities/switch` 用 `key` 签发已签名会话 Cookie。关闭或未开启时二者分别返回 `403 DEMO_IDENTITY_DISABLED` 与 `503 DEMO_IDENTITY_SECRET_MISSING`，不会退化为任意扮演。

任务推进 `POST /packages/:id/transition` 是验收闭环的唯一写通道，接受 `expectedVersion/nextStatus`，并按目标状态要求 `evidenceRefs`、`blockedReason` 或验收退回原因 `reviewNote`。从 `in_review` 离开时只有发布人或管理员能决定 `completed`（通过，payload 记 `decision=accept`）或退回 `in_progress`（payload 记 `decision=reject` 与 `reviewNote`，退回原因至少 4 字）；执行人不可自我验收，AI 只能起草意见、不能代为通过/退回。

任务时间门禁：发布（`POST /missions`）时任务包的 `dueAt` 必须晚于开始时间，也必须晚于当前时间——数据库约束是 `due_at > created_at`，也就是"逾期任务只能随实际时间推移产生，不能在发布时直接写成过去时间"；违反时返回 `422 WORK_PACKAGE_DUE_AT_IN_PAST`（或开始时间不早于截止时间时的 `422 WORK_INVALID_TIME_RANGE`），而不是此前的 500。

任务包子任务（P3）：`GET /packages/:id/subtasks` 只读列出子任务与进度 `{done,total}`；`POST /packages/:id/subtasks` 新增（发布人/承接人/管理员可拆，`title` 2–160 字，每条记 `createdBy`）；`PATCH /packages/:id/subtasks/:subtaskId` 勾选 `done=true`（可带完成说明 `note` 与可核验 `evidenceRefs`，证据格式同任务验收）或重新打开 `done=false`；`DELETE /packages/:id/subtasks/:subtaskId?expectedVersion=` 删除。三条写操作都要求子任务版本 CAS（冲突返回 `409 WORK_PACKAGE_SUBTASK_CONFLICT`），并把 `package_progress_updated` 事件（payload `action` 为 `subtask_created/subtask_completed/subtask_reopened/subtask_deleted`）追加进任务事件链。锁定期规则：任务进入 `in_review/completed/cancelled` 后禁止新增/勾选/删除子任务（`409 WORK_PACKAGE_SUBTASKS_LOCKED`），发布人退回 `in_progress` 后恢复；若任务已拆分且存在未完成子任务，`in_progress → in_review` 被拦截（`409 WORK_PACKAGE_SUBTASKS_PENDING:done/total`）。子任务写通道同样只对负责人/发布人开放，AI 经 `work.add_package_subtask`/`work.update_package_subtask` 只能生成 R3 待确认提案、不能直接改状态。

成员管理（员工目录）：`GET /organization/members` 返回在职成员目录（成员+部门+岗位+状态+邮箱）与可选部门/岗位（`orgUnits`/`positions`）以及当前主体是否可管理（`canManage`），读取需 `organization_member:read`；`?includeDeparted=true` 连已停用成员一起返回，但**该参数仅对 `organization_member:admin` 生效**——普通成员默认只见在职同事，显式索取离职名单返回 `403 ACCESS_DENIED`（不静默降级，便于发现越权）。`POST /organization/members` 新增成员（`displayName`、可选 `email/orgUnitId/positionId/isManager`）；`PATCH /organization/members/:id` 按 `expectedVersion` 编辑资料/任职；`DELETE /organization/members/:id?expectedVersion=` 软停用（不物理删，保留 users 行、历史任务与审计），并在同一事务内到期角色授权、撤销委托、客户端设备与外部身份；`POST /organization/members/:id/reactivate` 重新启用（`expectedVersion`，可选 `orgUnitId/positionId/isManager`，留空沿用停用前任职），只恢复在职与任职，不自动恢复停用时收回的角色授权/委托/设备/外部身份。写操作需 `organization_member:admin`（开发白名单仅管理员持有；正式环境由授权解析器预置）。邮箱同租户唯一（`MEMBER_EMAIL_TAKEN`）、岗位必须属于所选部门（`MEMBER_POSITION_ORG_MISMATCH`）、旧版本写入（`MEMBER_VERSION_CONFLICT`）、不能停用自己（`MEMBER_SELF_DEACTIVATE_DENIED`）、仍有进行中任务的成员不能停用（`MEMBER_HAS_ACTIVE_WORK`，需先完成或交接）、非停用成员不能重新启用（`MEMBER_NOT_DEPARTED`）、目标部门已归档不能恢复（`MEMBER_ORG_NOT_ACTIVE`）、非管理员查看离职名单（`POLICY_DENIED:organization_member:admin` → 403）。写入 users/memberships 由 0001 RLS 与 0009 原子审计触发器兜底，变更即时反映到任务工作区的人员/负载与授权解析。

R3 提案（可编辑预览卡）：`GET /agent/proposals/:id` 返回本人可见的提案结构（含工具输入）；`POST /agent/proposals/:id/amend`（`proposalHash + input`）把人修正后的输入重新解析为一份新提案，并把原提案作废为 `revoked`——R3 提案本身不可篡改，只有新提案可被确认执行。无实际变更返回 `409 PROPOSAL_AMEND_NO_CHANGE`，非本人或非 pending 提案无法 amend，版本漂移在 amend 时同样拦截。

站内通知（P4）：`GET /task-command/notifications?unreadOnly=&limit=` 返回当前主体自己的通知与未读数（`{notifications, unreadCount}`，收件人恒为会话身份，**不接受客户端指定他人**，`limit` 1–100 默认 30）；`POST /task-command/notifications/:id/read` 标记本人一条已读（幂等，不覆盖更早的 `read_at`）；`POST /task-command/notifications/read-all` 一键把本人未读清空。读取需 `work_task:read`。九类通知来自任务链路的真实事件——`task_assigned`（定向分派给某人）、`task_claimed`（公开承接被他人领取，通知发布人）、`handoff_requested`（待对方签收）、`handoff_responded`（签收/退回/撤回结果）、`review_requested`（待发布人验收）、`review_decided`（验收通过或被退回，退回原因进正文），以及常驻调度器产生的 `task_due_soon`/`task_overdue`/`task_blocked`（临期、逾期、阻塞升级；见 docs/18 §4.4）；操作人等于收件人时不产生通知，`open_claim` 只挂部门池没有收件人时也不产生通知，子任务勾选不通知（避免噪声）。前六类通知与业务变更、`work_task_events` 审计事件在**同一租户事务**内写入：版本 CAS 冲突或校验失败时既不写事件也不写通知；后三类由后台扫描产生，没有对应的任务事件行，改用 `日期+任务+类型+收件人` 的确定性 `source_event_id` 落到唯一索引上做幂等。定时提醒以 `actor_type/kind='system'`、`actor_id` 为空写入（`work_task_notifications.actor_type`、`work_pool_messages.author_type`、`work_message_events.actor_type`），`CHECK ((actor_type='user') = (actor_id IS NOT NULL))` 保证"系统署名不挂真人、真人署名必须有 ID"。越权（他人通知 ID）与不存在统一返回 `404 WORK_NOTIFICATION_NOT_FOUND`，不泄露存在性。`GET /task-command/workspace` 的载荷同时携带 `notifications`（本人最近 30 条）与 `unreadNotificationCount`，客户端据此渲染未读角标，不需要额外轮询接口。Agent 侧只提供只读工具 `work.list_my_notifications`（R0，无确认），不提供任何通知写工具。

通知通道偏好（P4 外部通道）：`GET /api/v1/me/channel-preferences` 返回**当前主体本人**的偏好视图 `{orderedProviders, quietHours, digestEnabled, updatedAt, configured, availableProviders}`，未设置过时返回默认值（`orderedProviders=["web"]`、`configured=false`）而不是 404；`PUT` 覆盖写入，body 为 `{orderedProviders: ("web"|"feishu"|"dingtalk"|"wecom")[], quietHours?: {start,end,timezoneOffsetMinutes} | null, digestEnabled?: boolean}`，`strict()` 校验（多余字段如 `userId` 直接 422，没有"替他人设通道"的入口），`quietHours` 传 `null` 表示清空、不传表示保留原值。该偏好同时是外部通道的 **opt-in 名单**：默认只含 `web`（站内），只有本人显式加入 IM 通道后，`notification-dispatch` worker 才会把站内通知推到飞书/钉钉/企微（详见 docs/18 §4.8）。偏好变更不影响站内通知的产生与已读语义。

企业信息库（E-161）：同一份"企业信息"底座同时承载**文本知识**与**文件**，靠条目的 `kind` 区分（`text` 有正文并切块进 `knowledge_items`；`file` 的字节在对象存储里、不产生知识条目、因此不会被 Agent 检索）。

- `GET /api/v1/knowledge/documents?category=&kind=&keyword=&applicableOnly=`：列出**当前主体读得到的已发布条目**（服务端过滤，越权条目不出现在响应里），返回 `{id,title,kind,category,summary,classification,currentVersion,applicableTo:{orgUnits,positions,users,roles},agentIndexingAllowed}`。`applicableOnly=true` 只看"有明确适用范围（本人/角色/部门/岗位）"的条目。
- `POST /api/v1/knowledge/documents`：发布/追加**文本型**条目（原契约不变），新增可选 `category`（`policy|standard|agreement|contract|template|form|certificate|record|other`）、`summary`、`allowedOrgUnitIds`、`allowedPositionNames`。
- `POST /api/v1/knowledge/documents/files`：`multipart/form-data` 上传**文件型**条目。`file` 字段是字节，其余是元数据（`title`/`category`/`classification`/`summary`/`sourceRef`/`effectiveAt`/`expiresAt`/`agentIndexingAllowed` + 适用范围 `allowedUserIds`/`allowedRoleCodes`/`projectIds`/`allowedOrgUnitIds`/`allowedPositionNames`，多人/多值时用逗号或空格分隔）。返回 201；单文件超过 25MB → `413`，MIME 不在白名单 → `422 DOCUMENT_FILE_TYPE_NOT_ALLOWED`，缺少 `file` → `422 DOCUMENT_FILE_REQUIRED`。
- `POST /api/v1/knowledge/documents/:id/versions`：同一表单再传一版，保留历史版本与 `supersedesVersion`；只有条目 Owner 或 `document:admin` 可以追加（`POLICY_DENIED:DOCUMENT_OWNER_REQUIRED`）。文本型与文件型不能互相追加（`DOCUMENT_KIND_MISMATCH`）。
- `GET /api/v1/knowledge/documents/:id`：详情，含版本历史（文件名/MIME/大小/摘要/生效期/发布人）与 `accessBasis`（本次为什么能看：`owner`/`explicit_user`/`role`/`project`/`org_unit`/`position`/`classification`）。
- `GET /api/v1/knowledge/documents/:id/versions/:version/content`：下载字节（`?inline=1` 用于预览）。响应带 `content-type`、`x-content-digest`、`content-disposition`（RFC 5987 支持中文文件名）与 `cache-control: private, no-store`；越权与不存在统一 `404`。文件存储未配置时 `503 FILE_STORAGE_NOT_CONFIGURED`（失败关闭）。

可见性口径：密级 `public`/`internal` 对全员可读；`confidential`/`restricted` 必须命中本人（Owner 或显式用户）、角色、项目、**部门**或**岗位**之一。部门/岗位判据由请求侧按当前主体解析后传入，解析不到即视为不匹配（失败关闭），不会因为"查不到组织信息"而放宽成人人可见。

### 草稿区（E-164）

Agent 或人产出的"还没成为企业依据"的东西。草稿**只有生成者可见**（管理员可读用于排查）、**不进入检索**、默认 7 天后自动清理；不属于你的草稿一律按不存在处理（`404`，不确认"这个 id 存在"）。

- `GET /api/v1/knowledge/drafts?status=draft|promoted|discarded&limit=`：列出**我自己的**草稿。返回元数据与 `contentPreview`（前 200 字）而**不返回整篇正文**（草稿正文可达 20 万字，列表接口不该搬运它们）。
- `POST /api/v1/knowledge/drafts`：建**文本型**草稿（`{title, content, category?, classification?, summary?, sourceRef?, ttlMs?, 适用范围…}`，`classification` 默认 `internal`）。`ttlMs` 必须在 1 小时～30 天之间，越界 `422 DRAFT_TTL_INVALID`（不允许"永久草稿"）。
- `POST /api/v1/knowledge/drafts/files`：`multipart/form-data` 建**文件型**草稿（`file` 字段是字节，元数据同上传条目，但没有生效期——生效期属于入库后的正式条目）。
- `GET /api/v1/knowledge/drafts/:id`：详情（文本型返回 `text`，文件型返回元数据）；`DELETE /api/v1/knowledge/drafts/:id` 丢弃（状态置 `discarded` 并保留痕迹，置为 discarded 后本人也读不到）。
- `GET /api/v1/knowledge/drafts/:id/content`：文件型草稿的字节（带 `x-content-digest`、`x-draft-id`，读取时校验摘要）。
- `POST /api/v1/knowledge/drafts/:id/promote`：**入库**，`{confirmed: boolean, confirmationRef?, agentIndexingAllowed?, effectiveAt?, expiresAt?}`。这是"人工确认"那一下：门禁对目标 `library` 域的判定必然是 `ask`，因此 `confirmed !== true` → `409 DRAFT_CONFIRMATION_REQUIRED`，企业库里不会出现任何条目。成功后返回 `{documentId, version, kind}`，草稿状态置 `promoted` 并留下 `promotedDocumentId`；同一条草稿再入库 → `409`。已作废/已过期的草稿 → `404 DRAFT_NOT_AVAILABLE`。

对应的 Agent 工具（`docs/26` §6）：`knowledge.list_library`（只给元数据）、`knowledge.read_document_text`（截断与"文件型给不出正文"都显式告知）、`knowledge.draft_document`（R1 写草稿）、`knowledge.publish_draft`（R2，`confirmationPolicy: always`——未确认时编排器只生成待确认提案，工具根本不会执行）。

### 文件配额（E-169）

- `GET /api/v1/knowledge/quota`：只读返回本租户的文件用量 `{libraryUsedBytes, draftUsedBytes, usedBytes, quotaBytes, remainingBytes, unlimited}`。
  正式条目与草稿区**分开列出**：人看到"配额快满了"时要能判断该归档历史版本还是去清过期草稿。
  未配置上限时 `quotaBytes`/`remainingBytes` 为 `null` 且 `unlimited: true`（显式说"不限制"，不让前端拿 `null` 去猜）。
  刻意**没有**调整配额的入口——配额由部署配置决定（唯一映射点 `NEXUS_FILE_QUOTA_GB`，默认 5GB，`0` 表示不限制）。

单文件上限 25MB 与租户配额 5GB 是两条独立规则：单文件超限 → `413 DOCUMENT_FILE_TOO_LARGE`（"压缩后再上传"）；
配额不足 → `413 FILE_QUOTA_EXCEEDED`（"先归档或清理历史版本/过期草稿"）。草稿与正式条目共用同一个池子；
内容寻址下晋升不复制字节，因此入库时不会把同一份字节数两遍（详见 `docs/26` §8）。

### 对话内附件（E-168）

`POST /api/v1/agent/runs` 的 body 新增可选 `attachments`（最多 5 份）：`{domain: "draft", id, name?, mediaType?, sizeBytes?, digest?}`。
**只传引用，不传字节**——字节在上一步已落草稿区（`POST /knowledge/drafts/files`），服务端在每次运行时重新过门禁决定
能不能把正文给模型（引用可以留，权限会变）。文件草稿的字节同样受单文件 25MB 与租户配额约束。

用户消息落库时只存**引用快照**（`0055` 迁移给 `work_conversation_messages` 加 `attachments jsonb`），
因此重开对话还能看到"当时附了哪份文件"，而正文能不能进模型由每次运行重新判定。附件还会进 `inputDigest`：
同一条消息附了不同文件必须算出不同摘要。

会议确认转化的决定保存 `sourceMeetingId`，服务端校验来源会议和决定属于同一租户、同一项目；行动项通过 `decisionId` 关联该决定。知识搜索只返回当前已生效且未过期版本，并在引用中返回原始 `sourceRef`、版本定位、有效时间和不泄露 ACL 明细的 `accessBasis`。

## 3. Agent API

### 创建运行

`POST /api/v1/agent/runs`

默认返回一次性 JSON（`201`，`{run, proposal}`），供渠道与企业微信等同步调用方使用。带 `?stream=1` 或 `Accept: text/event-stream` 时改为 SSE：先 `ready`，随后按服务端真实进度推送 `stage` 事件（`classification`/`context`/`thinking`/`tool`/`answer`，字段 `label`/`round`/`toolId`/`skillTitle`/`phase`/`at`），最后推 `final`（`{run, proposal}`）；运行中失败（响应头已发出时）用 `error` 事件表达，`code`/`message` 与普通 HTTP 错误映射完全一致。阶段事件只是"走到哪一步"的真实旁路：回调异常或客户端断开都不会影响运行本身与落库结果。

输入包含 message、contextRefs 和 clientRequestId；服务端解析身份与权限。返回 runId 和流式事件地址。

主工作对话调用还包含 `conversationId`，用户消息、Agent 最终答复和实际 Skill/Tool 路由会幂等写回该会话。

### 纪要→任务草稿

`POST /api/v1/agent/task-drafts`（`{text, projectId?}`，需 `work_task:create`）

把一段会议纪要/口头安排拆成可发布的任务包**草稿**：返回 `{source, title, objective, packages[], notes[], model?, generatedAt}`，每条 package 含标题、说明、验收标准、所需技能、负责人**姓名**（不含任何 ID）、优先级、时间、工期、容量点，以及 `missingFields`（待补充字段）与 `warnings`（例如模型给的截止时间已过期被丢弃）。`source` 为 `model`（模型抽取）或 `fallback`（模型不可用/不可解析时按纪要条目拆候选，字段全部待补充）。该接口**只读**：不落库、不发布、不授予权限——发布仍走 `POST /task-command/missions` 的同一套校验；负责人姓名由客户端按名册解析成 `assigneeId`，解析不到按公开承接处理。`text` 少于 10 字返回 `422 VALIDATION_FAILED`；模型不可用且纪要无可拆条目时返回 `TASK_DRAFT_UNAVAILABLE`。

### 运行事件

`POST /api/v1/agent/runs` 的流式通道（`?stream=1` 或 `Accept: text/event-stream`）用 SSE 推送四类事件：

- `ready`：响应头已建立，载荷为 `{traceId, actorId}`。
- `stage`：服务端真的走到了哪一步（`classification` → `context` → 逐轮 `thinking` → 逐个 `tool`（`started`/`finished`）→ `answer`），载荷为 `AgentStageEvent`（含人话 `label`、`round`、`at`）。不做百分比、不预测耗时。
- `delta`（P5 token 级流式）：正在生成的**回答文本增量**，载荷为 `{text, round, at}`。`text` 是从模型结构化 JSON 的**顶层 `answer` 字段**解码出来的片段（转义序列跨分片也不会吐半个字符），不是原始 JSON 片段；它只是"正在生成"的预览，最终回答仍以 `final` 里经服务端校验的 `run.output.content` 为准，客户端收到 `final` 后应当用正式卡片替换预览。模型通道不支持流式（或没有 `stream: true` 能力）时不会有 `delta` 事件，属预期降级。
- `final`：`{run, proposal?}`，与一次性 JSON 契约同一份载荷。
- `error`：响应头已发出后失败时的唯一表达方式，`{code, message, fields?}` 与普通 HTTP 通道共用同一份错误映射。

非流式请求（不带 `stream=1`）保持原有一次性 `201 application/json` 契约不变；企业微信等通道继续走该路径。

领域事件名（异步/审计侧）沿用：run.started / retrieval.completed / response.delta / proposal.created / confirmation.required / tool.started / tool.completed / run.completed / run.failed。

### 确认

`POST /api/v1/agent/proposals/:id/confirm`

必须携带 proposalHash；服务端重新校验权限、策略、对象版本和有效期。成功返回 `202 Accepted`、唯一 `jobId` 和状态查询地址，只创建持久化 Agent Tool Job，不同步执行工具。重复确认返回同一任务；执行前 Worker 再次鉴权。

## 4. 领域事件

```ts
type DomainEvent<T> = {
  id: string;
  type: string;
  version: number;
  tenantId: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  occurredAt: string;
  actor: { type: "user" | "agent" | "system"; id: string };
  traceId: string;
  causationId?: string;
  correlationId?: string;
  payload: T;
};
```

首期事件：

- objective.activated / objective.status_changed
- project.approved / project.status_changed
- milestone.at_risk
- risk.identified / risk.realized / risk.closed
- decision.decided / decision.superseded
- action_item.assigned / action_item.overdue / action_item.completed
- approval.requested / approval.decided
- meeting.record_confirmed
- integration.event_received / integration.sync_failed
- agent.proposal_created / agent.action_executed
- work.mission_published / work.package_published / work.package_claimed / work.package_status_changed / work.package_progress_updated

子任务相关事件 `package_progress_updated` 的 payload：`action`（`subtask_created|subtask_completed|subtask_reopened|subtask_deleted`）、`subtaskId`、`title`，完成类动作带 `done/note/evidenceRefs`。工作区任务对象附带聚合后的 `progress:{done,total}`，与 `package_progress_updated` 事件一一对应。

## 5. 事件兼容

- 事件只追加字段，不改变既有字段语义。
- 破坏性变化提升 version，并保留旧消费者过渡期。
- 消费者忽略未知字段。
- Schema 存放在代码仓并通过契约测试验证。

## 6. Outbox/Inbox

业务事务写 aggregate 和 outbox 同一事务。Dispatcher 使用租约领用，并以 eventId 写入唯一发布回执；消费者使用 eventId 写 inbox 去重。失败按类型进入有限重试、结果未知或死信，旧租约令牌不能提交终态。完整协议见 [持久化执行设计](./16-durable-runtime.md)。

## 7. Webhook 处理

接入路由：

```text
/api/integrations/feishu/events
/api/integrations/dingtalk/events
/api/integrations/wecom/events
```

公开路由只做连接绑定、协议验证、大小限制、HTTP replay claim、完整统一事件信封的 Inbox 幂等持久化和 ACK，不执行模型推理或复杂业务。平台长连接事件复用标准化与 Inbox 层，不使用 HTTP replay claim。Replay claim 记录首次接收时间；若后续 Inbox 持久化失败，平台重试必须使用该时间重新生成稳定事件 ID 并重试 Inbox。数据库首次持久化失败时不得返回成功 ACK；只有 Inbox 已存在的合法 duplicate 才返回平台成功 ACK，同时报告 duplicate 且不得重复入队。

## 8. Deep Link

平台卡片链接只传内部 opaque reference，不传敏感业务值。打开网页后重新认证、授权并读取最新状态。确认动作不能只依赖 Deep Link 参数。

## 9. 管理智能中枢 API 与事件

M12 的完整资源 API 见 [17 管理智能中枢](./17-management-intelligence-web-wecom.md)。新增领域事件包括：

- `management_cadence.created`
- `cadence_occurrence.prepared` / `cadence_occurrence.status_changed`
- `metric_semantic_profile.updated` / `metric_quality.checked`
- `portfolio_scenario.created` / `portfolio_scenario.selected`
- `enterprise_case.created` / `enterprise_case.status_changed`
- `ai_governance.evaluated`
- `management_channel_action.created` / `management_channel_action.executed`

所有写 API 仍使用请求上下文推导租户和主体、以版本拒绝丢失更新，并通过与业务事实相同的数据库事务追加 Outbox 事件。
