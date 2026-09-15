BEGIN;

-- E-163：草稿区（`file_drafts`）与文件访问账本（`file_access_log`）。
--
-- 为什么需要草稿区：Agent 应当能"起草文件"，但**不能直接改企业档案**（`decideFileAccess` 里
-- 有一条 `FILE_AGENT_LIBRARY_WRITE_FORBIDDEN`）。草稿区就是那个中间站：生成者本人可见、
-- 不进检索、带 TTL 自动过期，人确认后才"晋升"为正式条目（晋升由 `promoted_document_id` 留痕）。
--
-- 为什么需要账本：门禁的三态判定必须可审计——谁在什么时候、对哪份文件、做了什么动作、
-- 判定结果是 auto/ask/deny、拒绝码是什么。这张表是"Agent 读写文件"的审计面，
-- 与 append-only 的 `work_task_events` 互补（后者记业务事实，这张记访问决策）。
CREATE TABLE file_drafts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  owner_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('text','file')),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 180),
  summary text CHECK (summary IS NULL OR length(btrim(summary)) BETWEEN 1 AND 1000),
  category text NOT NULL CHECK (category IN (
    'policy','standard','agreement','contract','template','form','certificate','record','other'
  )),
  classification text NOT NULL CHECK (classification IN ('public','internal','confidential','restricted')),
  -- 文本型草稿有正文；文件型草稿有完整文件元数据 + 存储引用。两者必有其一。
  content text,
  file_name text CHECK (file_name IS NULL OR length(btrim(file_name)) BETWEEN 1 AND 255),
  media_type text CHECK (media_type IS NULL OR media_type ~ '^[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*$'),
  size_bytes bigint CHECK (size_bytes IS NULL OR size_bytes > 0),
  storage_ref text CHECK (storage_ref IS NULL OR (length(storage_ref) BETWEEN 8 AND 2000 AND storage_ref ~ '^local://')),
  content_digest text NOT NULL CHECK (content_digest ~ '^[a-f0-9]{64}$'),
  scope jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(scope) = 'object'),
  -- 来源与追踪字段都是**调用方可控的字符串**：没有长度上限就等于在业务表里开了一个自由文本列。
  source_ref text CHECK (source_ref IS NULL OR length(btrim(source_ref)) BETWEEN 1 AND 500),
  run_id uuid,
  trace_id text CHECK (trace_id IS NULL OR length(btrim(trace_id)) BETWEEN 1 AND 120),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','promoted','discarded')),
  expires_at timestamptz NOT NULL,
  promoted_document_id uuid REFERENCES documents(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT file_drafts_payload_check CHECK (content IS NOT NULL OR (storage_ref IS NOT NULL AND file_name IS NOT NULL AND media_type IS NOT NULL AND size_bytes IS NOT NULL)),
  CONSTRAINT file_drafts_expiry_check CHECK (expires_at > created_at)
);

CREATE INDEX idx_file_drafts_owner ON file_drafts(tenant_id, owner_id, created_at DESC);
CREATE INDEX idx_file_drafts_retention ON file_drafts(tenant_id, expires_at) WHERE status = 'draft';

CREATE TABLE file_access_log (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  actor_type text NOT NULL CHECK (actor_type IN ('user','agent','system')),
  -- 与既有通知/消息表的约定略有不同：Agent 是**代人操作**，所以 agent 行仍带 actor_id；
  -- 只有 system（常驻调度、清理任务）没有 actor。
  actor_id uuid REFERENCES users(id),
  run_id uuid,
  trace_id text,
  action text NOT NULL CHECK (action IN ('read_meta','read_content','write_draft','publish','archive','share','prune')),
  domain text NOT NULL CHECK (domain IN ('library','task_artifact','draft','pi_workspace')),
  target_id text NOT NULL CHECK (length(btrim(target_id)) BETWEEN 1 AND 200),
  -- decision 是**门禁裁决**（auto/ask/deny），outcome 是**实际发生了什么**：
  -- 判定写在前、结果回填在后，因此"裁决为 ask 但人没确认"= ask + failed，
  -- "裁决为 ask 且人确认后执行成功" = ask + succeeded。
  -- 之所以拆成两列：若只记一条"最终结果"，就分不清"规则给了自动放行"和"人确认后放行"。
  -- `prune` 这类常驻清理动作不经过门禁，记 auto（规则允许、无需人工）。
  decision text NOT NULL CHECK (decision IN ('auto','ask','deny')),
  outcome text NOT NULL DEFAULT 'attempted' CHECK (outcome IN ('attempted','succeeded','failed')),
  reason_code text CHECK (reason_code IS NULL OR length(btrim(reason_code)) BETWEEN 1 AND 80),
  -- 账本每读一次文件内容就写一行，因此 `detail` 必须有大小上限：调用方可控的 jsonb 不加约束
  -- 就是一条"低成本撑爆审计表"的路子（业务字段本就该是几个短键值，不是正文）。
  detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object' AND length(detail::text) <= 4000),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT file_access_log_actor_attribution_check CHECK ((actor_type = 'system') = (actor_id IS NULL)),
  CONSTRAINT file_access_log_trace_check CHECK (trace_id IS NULL OR length(btrim(trace_id)) BETWEEN 1 AND 120)
);

CREATE INDEX idx_file_access_log_target ON file_access_log(tenant_id, target_id, occurred_at DESC);
CREATE INDEX idx_file_access_log_actor ON file_access_log(tenant_id, actor_id, occurred_at DESC);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['file_drafts','file_access_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', table_name || '_tenant_select_policy', table_name);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', table_name || '_tenant_insert_policy', table_name);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', table_name || '_tenant_update_policy', table_name);
  END LOOP;
END;
$$;

-- 删除策略两张表不一样，而且是安全语义，所以不放进上面那个循环：
--
-- 1) `file_drafts`：只允许删**仍是 draft** 的行。服务层的 `deleteDrafts` 已经带了状态与时间条件，
--    但策略层再拦一道，是为了防住"手写 SQL / 将来某个新调用点"把 `promoted` 草稿删掉——
--    那条行是"某个正式条目由哪份草稿晋升而来"的唯一线索，删了就再也查不回来。
CREATE POLICY file_drafts_delete_draft_only ON file_drafts FOR DELETE
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND status = 'draft');

-- 2) `file_access_log`：只允许删**半年以前**的行（给留存批次留出可自动化的口子），
--    近期行连租户会话都删不掉。账本的意义就在于"出了事能查"，一个随时能被抹掉的账本不算账本。
CREATE POLICY file_access_log_delete_aged_out ON file_access_log FOR DELETE
  USING (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND occurred_at < now() - interval '180 days'
  );

/**
 * 账本行的**不可篡改**约束。
 *
 * 为什么必须有：`file_access_log` 有一个正当的更新动作——`settleFileAccess` 回填 outcome。
 * 有更新就有"改别的字段"的可能，而 `UPDATE` 权限是按表授的，不能按列授（在 RLS 之外）。
 * 因此用触发器把可改范围钉死：
 *   - 除 `outcome` / `detail` 之外的任何字段被改动 → `FILE_ACCESS_LOG_IMMUTABLE`；
 *   - 已经回填过的行不能再次回填（`FILE_ACCESS_LOG_ALREADY_SETTLED`），
 *     否则一个成功执行过的动作可以被"改判"成失败，反过来也一样。
 * 数据库层的另一道影子记录是 `audit_events`（`nexus_atomic_audit_change` 触发器），
 * 两道机制都拦不住"有超级用户权限的人"，但都拦得住"应用代码写错"和"应用侧凭据被盗"。
 */
CREATE FUNCTION nexus_file_access_log_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.actor_type IS DISTINCT FROM OLD.actor_type
     OR NEW.actor_id IS DISTINCT FROM OLD.actor_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.trace_id IS DISTINCT FROM OLD.trace_id
     OR NEW.action IS DISTINCT FROM OLD.action
     OR NEW.domain IS DISTINCT FROM OLD.domain
     OR NEW.target_id IS DISTINCT FROM OLD.target_id
     OR NEW.decision IS DISTINCT FROM OLD.decision
     OR NEW.reason_code IS DISTINCT FROM OLD.reason_code
     OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
  THEN
    RAISE EXCEPTION 'FILE_ACCESS_LOG_IMMUTABLE'
      USING HINT = 'file_access_log 只允许更新 outcome 与 detail';
  END IF;
  IF OLD.outcome <> 'attempted' AND NEW.outcome IS DISTINCT FROM OLD.outcome THEN
    RAISE EXCEPTION 'FILE_ACCESS_LOG_ALREADY_SETTLED'
      USING HINT = '已经回填过结果的行不能被改判';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER nexus_file_access_log_immutable BEFORE UPDATE ON file_access_log
  FOR EACH ROW EXECUTE FUNCTION nexus_file_access_log_immutable();

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['file_drafts','file_access_log'] LOOP
    EXECUTE format('CREATE TRIGGER nexus_atomic_audit AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION nexus_atomic_audit_change()', table_name);
  END LOOP;
END;
$$;

COMMIT;
