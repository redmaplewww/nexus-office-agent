BEGIN;

-- 回滚：附件列是纯新增（默认空数组），删列不影响既有消息。
ALTER TABLE work_conversation_messages DROP CONSTRAINT IF EXISTS work_conversation_messages_attachments_check;
ALTER TABLE work_conversation_messages DROP COLUMN IF EXISTS attachments;

COMMIT;
