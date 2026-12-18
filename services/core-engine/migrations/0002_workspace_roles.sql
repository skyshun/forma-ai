-- Writers must not add memberships between preflight and backfill.
LOCK TABLE forma_sys.sys_users, forma_sys.sys_roles, forma_sys.sys_user_roles
    IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE bad record;
BEGIN
    SELECT m.user_id, m.role_id INTO bad
    FROM forma_sys.sys_user_roles m
    LEFT JOIN forma_sys.sys_users u ON u.id = m.user_id
    LEFT JOIN forma_sys.sys_roles r ON r.id = m.role_id
    WHERE u.id IS NULL OR r.id IS NULL OR u.workspace_id <> r.workspace_id
    LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'Invalid workspace membership user_id=% role_id=%', bad.user_id, bad.role_id;
    END IF;
END $$;

ALTER TABLE forma_sys.sys_users ADD UNIQUE (workspace_id, id);
ALTER TABLE forma_sys.sys_roles ADD UNIQUE (workspace_id, id);
ALTER TABLE forma_sys.sys_user_roles ADD COLUMN workspace_id text;
UPDATE forma_sys.sys_user_roles m SET workspace_id = u.workspace_id
FROM forma_sys.sys_users u WHERE m.user_id = u.id;

ALTER TABLE forma_sys.sys_user_roles
    ALTER COLUMN workspace_id SET NOT NULL,
    DROP CONSTRAINT sys_user_roles_pkey,
    DROP CONSTRAINT sys_user_roles_user_id_fkey,
    DROP CONSTRAINT sys_user_roles_role_id_fkey,
    ADD PRIMARY KEY (workspace_id, user_id, role_id),
    ADD FOREIGN KEY (workspace_id, user_id) REFERENCES forma_sys.sys_users(workspace_id, id) ON DELETE CASCADE,
    ADD FOREIGN KEY (workspace_id, role_id) REFERENCES forma_sys.sys_roles(workspace_id, id) ON DELETE CASCADE;
CREATE INDEX idx_sys_user_roles_role ON forma_sys.sys_user_roles (workspace_id, role_id);
CREATE INDEX idx_sys_audit_request ON forma_sys.sys_audit_logs (workspace_id, request_id);
