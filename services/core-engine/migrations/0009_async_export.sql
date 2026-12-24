ALTER TABLE forma_sys.sys_async_jobs
    ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    ADD COLUMN IF NOT EXISTS idempotency_key TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS template_id TEXT NOT NULL DEFAULT 'standard_table',
    ADD COLUMN IF NOT EXISTS attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 5),
    ADD COLUMN IF NOT EXISTS worker_id TEXT NULL,
    ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS artifact_sha256 TEXT NULL CHECK (artifact_sha256 IS NULL OR artifact_sha256 ~ '^[a-f0-9]{64}$'),
    ADD COLUMN IF NOT EXISTS artifact_expires_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0);

ALTER TABLE forma_sys.sys_async_jobs
    ADD CONSTRAINT sys_async_jobs_workspace_id_unique UNIQUE (workspace_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sys_async_jobs_idempotency
    ON forma_sys.sys_async_jobs (workspace_id, requested_by, job_type, idempotency_key)
    WHERE idempotency_key <> '';

CREATE INDEX IF NOT EXISTS idx_sys_async_jobs_status_updated
    ON forma_sys.sys_async_jobs (workspace_id, status, updated_at);

CREATE INDEX IF NOT EXISTS idx_sys_async_jobs_expired_artifacts
    ON forma_sys.sys_async_jobs (workspace_id, artifact_expires_at)
    WHERE artifact_path IS NOT NULL;

CREATE TABLE IF NOT EXISTS forma_sys.sys_outbox (
    workspace_id TEXT NOT NULL,
    id UUID NOT NULL DEFAULT gen_random_uuid(),
    event_type TEXT NOT NULL,
    job_id UUID NOT NULL,
    attempt INTEGER NOT NULL CHECK (attempt >= 1),
    available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, job_id, attempt),
    FOREIGN KEY (workspace_id, job_id)
        REFERENCES forma_sys.sys_async_jobs(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sys_outbox_pending
    ON forma_sys.sys_outbox (workspace_id, available_at)
    WHERE sent_at IS NULL;

REVOKE ALL ON forma_sys.sys_async_jobs FROM PUBLIC, forma_readonly, forma_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON forma_sys.sys_async_jobs TO forma_core;

REVOKE ALL ON forma_sys.sys_outbox FROM PUBLIC, forma_readonly, forma_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON forma_sys.sys_outbox TO forma_core;
