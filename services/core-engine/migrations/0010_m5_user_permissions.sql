-- M5-02: User & Role versioning, reserved/protected role flags, and one-time re-auth tokens.
-- Safe additive migration: never resets passwords, never expands existing user grants,
-- and never auto-promotes legacy `admin` accounts to `super_admin`.

ALTER TABLE forma_sys.sys_users
    ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE forma_sys.sys_roles
    ADD COLUMN IF NOT EXISTS is_reserved BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS is_protected BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Mark platform reserved roles without altering existing permissions or memberships.
UPDATE forma_sys.sys_roles
SET is_reserved = TRUE,
    is_protected = TRUE
WHERE code IN ('super_admin', 'admin');

-- Defense-in-depth trigger preventing accidental deletion of platform reserved roles.
CREATE OR REPLACE FUNCTION forma_sys.prevent_reserved_role_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.is_reserved OR OLD.code IN ('super_admin', 'admin') THEN
        RAISE EXCEPTION 'reserved platform role % cannot be deleted', OLD.code
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
END $$;

DROP TRIGGER IF EXISTS sys_roles_protect_reserved_delete ON forma_sys.sys_roles;
CREATE TRIGGER sys_roles_protect_reserved_delete
    BEFORE DELETE ON forma_sys.sys_roles
    FOR EACH ROW EXECUTE FUNCTION forma_sys.prevent_reserved_role_delete();

-- Short-lived one-time re-authentication confirmation tokens bound to actor, target, action, and version.
CREATE TABLE IF NOT EXISTS forma_sys.sys_reauth_tokens (
    workspace_id     TEXT NOT NULL,
    token_hash       TEXT NOT NULL,
    actor_id         UUID NOT NULL,
    action           TEXT NOT NULL CHECK (action IN ('change_privileged_role', 'disable_protected_user', 'reset_protected_password')),
    target_user_id   UUID NOT NULL,
    expected_version INTEGER NOT NULL CHECK (expected_version >= 1),
    expires_at       TIMESTAMPTZ NOT NULL,
    consumed_at      TIMESTAMPTZ NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, token_hash),
    FOREIGN KEY (workspace_id, actor_id) REFERENCES forma_sys.sys_users(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sys_reauth_tokens_expires
    ON forma_sys.sys_reauth_tokens (workspace_id, expires_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON forma_sys.sys_reauth_tokens TO forma_core;
REVOKE ALL ON forma_sys.sys_reauth_tokens FROM PUBLIC, forma_readonly;
