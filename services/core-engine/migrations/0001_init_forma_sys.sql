-- =============================================================================
-- Forma Core System Tables (Schema: forma_sys)
-- Physically isolated from dynamic business tables in `app_data`.
-- Every table reserves `workspace_id` for Phase 2 multi-workspace evolution (ADR-002).
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Metadata Schema Registry (Current active revision per resource)
CREATE TABLE IF NOT EXISTS forma_sys.sys_schemas (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id       TEXT NOT NULL DEFAULT 'default',
    resource           TEXT NOT NULL,
    display_name       TEXT NOT NULL,
    current_revision   INTEGER NOT NULL DEFAULT 1,
    data_schema        JSONB NOT NULL,
    view_schema        JSONB NOT NULL,
    action_schema      JSONB NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (workspace_id, resource)
);

CREATE INDEX IF NOT EXISTS idx_sys_schemas_workspace ON forma_sys.sys_schemas (workspace_id);

-- 2. Immutable Schema Revision Snapshots & Migration SQL History
CREATE TABLE IF NOT EXISTS forma_sys.sys_schema_revisions (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id       TEXT NOT NULL DEFAULT 'default',
    resource           TEXT NOT NULL,
    revision           INTEGER NOT NULL,
    data_schema        JSONB NOT NULL,
    view_schema        JSONB NOT NULL,
    action_schema      JSONB NOT NULL,
    applied_sql        TEXT[] NOT NULL DEFAULT '{}',
    reversible         BOOLEAN NOT NULL DEFAULT TRUE,
    proposal_id        UUID NULL,
    applied_by         TEXT NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (workspace_id, resource, revision)
);

-- 3. AI Change Proposals & Human Approval State Machine (ADR-003)
CREATE TABLE IF NOT EXISTS forma_sys.sys_change_proposals (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id       TEXT NOT NULL DEFAULT 'default',
    resource           TEXT NOT NULL,
    base_revision      INTEGER NOT NULL,
    summary            TEXT NOT NULL,
    proposal_payload   JSONB NOT NULL,
    dry_run_sql        TEXT[] NOT NULL DEFAULT '{}',
    risk_level         TEXT NOT NULL CHECK (risk_level IN ('safe', 'warning', 'breaking')),
    status             TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'applied', 'rolled_back')),
    proposer_id        TEXT NOT NULL,
    approver_id        TEXT NULL,
    decision_reason    TEXT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    decided_at         TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_sys_proposals_lookup
    ON forma_sys.sys_change_proposals (workspace_id, resource, status, created_at DESC);

-- 4. Minimal RBAC Tables (Users, Roles, Permissions)
CREATE TABLE IF NOT EXISTS forma_sys.sys_users (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id       TEXT NOT NULL DEFAULT 'default',
    email              TEXT NOT NULL,
    password_hash      TEXT NOT NULL,
    display_name       TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (workspace_id, email)
);

CREATE TABLE IF NOT EXISTS forma_sys.sys_roles (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id       TEXT NOT NULL DEFAULT 'default',
    code               TEXT NOT NULL,
    name               TEXT NOT NULL,
    permissions        TEXT[] NOT NULL DEFAULT '{}',
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (workspace_id, code)
);

CREATE TABLE IF NOT EXISTS forma_sys.sys_user_roles (
    user_id            UUID NOT NULL REFERENCES forma_sys.sys_users(id) ON DELETE CASCADE,
    role_id            UUID NOT NULL REFERENCES forma_sys.sys_roles(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, role_id)
);

-- 5. Security & DDL Audit Logs
CREATE TABLE IF NOT EXISTS forma_sys.sys_audit_logs (
    id                 BIGSERIAL PRIMARY KEY,
    workspace_id       TEXT NOT NULL DEFAULT 'default',
    actor_id           TEXT NOT NULL,
    action             TEXT NOT NULL,
    resource           TEXT NOT NULL,
    target_id          TEXT NULL,
    request_id         TEXT NULL,
    metadata           JSONB NOT NULL DEFAULT '{}',
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sys_audit_workspace_time
    ON forma_sys.sys_audit_logs (workspace_id, created_at DESC);

-- 6. Async Export & Background Job Tracker
CREATE TABLE IF NOT EXISTS forma_sys.sys_async_jobs (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id       TEXT NOT NULL DEFAULT 'default',
    job_type           TEXT NOT NULL,
    resource           TEXT NOT NULL,
    status             TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    requested_by       TEXT NOT NULL,
    params             JSONB NOT NULL DEFAULT '{}',
    artifact_path      TEXT NULL,
    error_message      TEXT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
