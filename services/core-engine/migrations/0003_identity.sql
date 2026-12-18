-- Prevent ambiguous logins in legacy workspaces. Existing collisions abort migration.
CREATE UNIQUE INDEX sys_users_login ON forma_sys.sys_users (workspace_id, lower(email));

ALTER TABLE forma_sys.sys_users ADD COLUMN auth_version bigint NOT NULL DEFAULT 1;

-- Revocation survives a later re-enable, including status changes made by operators.
CREATE FUNCTION forma_sys.bump_auth_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status IS DISTINCT FROM OLD.status OR NEW.password_hash IS DISTINCT FROM OLD.password_hash THEN
        NEW.auth_version := OLD.auth_version + 1;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER sys_user_revocation BEFORE UPDATE ON forma_sys.sys_users
    FOR EACH ROW EXECUTE FUNCTION forma_sys.bump_auth_version();

REVOKE UPDATE, DELETE, TRUNCATE ON forma_sys.sys_audit_logs FROM forma_core;
