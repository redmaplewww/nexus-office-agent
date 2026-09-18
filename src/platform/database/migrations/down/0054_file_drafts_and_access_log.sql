BEGIN;

-- 回滚：草稿区与访问账本都是纯新增表，直接删除即可。
-- 1) `nexus_file_access_log_immutable()` 是本迁移新建的独立函数，删表不会带走它，必须显式删除。
-- 2) 草稿的**字节**在对象存储里，删表不会删对象；回滚后应按 `storage_ref` 摘要清理孤儿对象
--    （与 0053 回滚时的处理一致，且要先确认没有被 document_versions 引用）。
DROP TRIGGER IF EXISTS nexus_file_access_log_immutable ON file_access_log;
DROP TABLE IF EXISTS file_access_log;
DROP TABLE IF EXISTS file_drafts;
DROP FUNCTION IF EXISTS nexus_file_access_log_immutable();

COMMIT;
