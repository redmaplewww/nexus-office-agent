BEGIN;

-- E-168：对话内附件（消息上的文件引用）。
--
-- 为什么落在消息表上而不是只挂在运行上：对话是"人对 Agent 提要求"的地方，附件是那句话的一部分。
-- 只把引用记在运行里，重新打开对话就看不到"我当时附了哪份文件"，而"我到底给了它什么"恰恰是
-- 事后复核 Agent 结论时最先要回答的问题。
--
-- 引用是**草稿区的对象**（`file_drafts`）：人在对话里附一份文件，它先落进草稿区（只有自己可见、
-- 7 天后清理、不进检索），Agent 看到的是一份引用 + 明确的可读/不可读说明，而不是"文件被吃进模型"。
-- 因此这里只存引用快照（domain/id/名称/类型/大小/摘要），不存字节、也不存正文：
-- 正文能不能给模型，由门禁在**每次运行时**重新判定（引用可以留，权限可以变）。
ALTER TABLE work_conversation_messages
  ADD COLUMN attachments jsonb NOT NULL DEFAULT '[]'::jsonb;

-- 附件是"每轮对话最多几条"的量级：给一个上限，避免有人把消息表当对象存储用。
ALTER TABLE work_conversation_messages
  ADD CONSTRAINT work_conversation_messages_attachments_check CHECK (
    jsonb_typeof(attachments) = 'array' AND jsonb_array_length(attachments) <= 10
  );

COMMIT;
