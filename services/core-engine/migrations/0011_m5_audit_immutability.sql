-- M5-11: Enforce strict append-only immutability on forma_sys.sys_audit_logs for ALL roles
-- (including database owners/superusers accidentally executing UPDATE/DELETE) and add
-- targeted indexes for time, actor, and result filtering.

CREATE OR REPLACE FUNCTION forma_sys.prevent_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'audit logs are immutable and cannot be modified or deleted'
        USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_sys_audit_logs_immutable ON forma_sys.sys_audit_logs;
CREATE TRIGGER trg_sys_audit_logs_immutable
BEFORE UPDATE OR DELETE ON forma_sys.sys_audit_logs
FOR EACH ROW
EXECUTE FUNCTION forma_sys.prevent_audit_log_mutation();

REVOKE UPDATE, DELETE, TRUNCATE ON forma_sys.sys_audit_logs FROM PUBLIC, forma_readonly, forma_core;

CREATE INDEX IF NOT EXISTS idx_sys_audit_actor_time
    ON forma_sys.sys_audit_logs (workspace_id, actor_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sys_audit_result_time
    ON forma_sys.sys_audit_logs (workspace_id, (metadata->>'result'), created_at DESC);
