-- M6-01: Long-term Copilot conversation threads, turns, retention policies,
-- summaries, and purge tombstones separated from 24h execution sessions.
-- Execution session cleanup (sys_ai_sessions) MUST NEVER cascade to long-term
-- history, and thread deletion MUST NEVER cascade to proposals or audit logs.

CREATE TABLE forma_sys.sys_copilot_threads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id TEXT NOT NULL,
    owner_id UUID NOT NULL,
    title TEXT NOT NULL DEFAULT '新会话' CHECK (length(title) >= 1 AND length(title) <= 120),
    title_source TEXT NOT NULL DEFAULT 'auto' CHECK (title_source IN ('auto', 'manual')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'deleted')),
    pinned BOOLEAN NOT NULL DEFAULT false,
    pinned_at TIMESTAMPTZ,
    archived_at TIMESTAMPTZ,
    deleted_at TIMESTAMPTZ,
    purge_after TIMESTAMPTZ,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '90 days',
    last_active_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_resource TEXT NOT NULL DEFAULT '',
    current_session_id UUID,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    message_count INTEGER NOT NULL DEFAULT 0 CHECK (message_count >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, id),
    FOREIGN KEY (workspace_id, owner_id) REFERENCES forma_sys.sys_users(workspace_id, id),
    FOREIGN KEY (workspace_id, current_session_id) REFERENCES forma_sys.sys_ai_sessions(workspace_id, id)
        ON DELETE SET NULL (current_session_id)
);

CREATE INDEX idx_sys_copilot_threads_owner_page
    ON forma_sys.sys_copilot_threads (workspace_id, owner_id, status, pinned DESC, last_active_at DESC, id DESC);

CREATE INDEX idx_sys_copilot_threads_expiry
    ON forma_sys.sys_copilot_threads (status, expires_at);

CREATE INDEX idx_sys_copilot_threads_deleted
    ON forma_sys.sys_copilot_threads (deleted_at)
    WHERE deleted_at IS NOT NULL;

CREATE TABLE forma_sys.sys_copilot_turns (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id TEXT NOT NULL,
    thread_id UUID NOT NULL,
    owner_id UUID NOT NULL,
    seq BIGINT NOT NULL CHECK (seq > 0),
    turn_key TEXT NOT NULL CHECK (length(turn_key) >= 8 AND length(turn_key) <= 128),
    fingerprint TEXT NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
    request_id TEXT NOT NULL,
    session_id UUID,
    status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'cancelled', 'error')),
    intent TEXT NOT NULL DEFAULT '' CHECK (intent IN ('', 'query', 'change', 'clarify', 'refuse')),
    resource TEXT NOT NULL DEFAULT '',
    resource_revision INTEGER NOT NULL DEFAULT 0 CHECK (resource_revision >= 0),
    user_content TEXT NOT NULL CHECK (length(user_content) >= 1 AND length(user_content) <= 4000),
    assistant_content TEXT NOT NULL DEFAULT '' CHECK (length(assistant_content) <= 8000),
    query_spec JSONB CHECK (query_spec IS NULL OR jsonb_typeof(query_spec) = 'object'),
    proposal_id UUID,
    error_code TEXT NOT NULL DEFAULT '',
    error_message TEXT NOT NULL DEFAULT '',
    sensitivity_flags JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(sensitivity_flags) = 'object'),
    events JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(events) = 'array'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ,
    UNIQUE (workspace_id, thread_id, seq),
    UNIQUE (workspace_id, owner_id, thread_id, turn_key),
    FOREIGN KEY (workspace_id, thread_id) REFERENCES forma_sys.sys_copilot_threads(workspace_id, id)
        ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, owner_id) REFERENCES forma_sys.sys_users(workspace_id, id),
    FOREIGN KEY (workspace_id, session_id) REFERENCES forma_sys.sys_ai_sessions(workspace_id, id)
        ON DELETE SET NULL (session_id),
    FOREIGN KEY (workspace_id, proposal_id) REFERENCES forma_sys.sys_change_proposals(workspace_id, id)
);

CREATE INDEX idx_sys_copilot_turns_thread_seq
    ON forma_sys.sys_copilot_turns (workspace_id, thread_id, seq DESC);

CREATE INDEX idx_sys_copilot_turns_proposal
    ON forma_sys.sys_copilot_turns (workspace_id, proposal_id)
    WHERE proposal_id IS NOT NULL;

CREATE TABLE forma_sys.sys_copilot_thread_summaries (
    workspace_id TEXT NOT NULL,
    thread_id UUID NOT NULL,
    summary_text TEXT NOT NULL CHECK (length(summary_text) <= 4000),
    through_seq BIGINT NOT NULL CHECK (through_seq > 0),
    source_turn_seqs BIGINT[] NOT NULL DEFAULT '{}',
    referenced_resources TEXT[] NOT NULL DEFAULT '{}',
    auth_version INTEGER NOT NULL DEFAULT 0 CHECK (auth_version >= 0),
    invalidated_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, thread_id),
    FOREIGN KEY (workspace_id, thread_id) REFERENCES forma_sys.sys_copilot_threads(workspace_id, id)
        ON DELETE CASCADE
);

CREATE TABLE forma_sys.sys_copilot_retention_policies (
    workspace_id TEXT PRIMARY KEY,
    normal_retention_days INTEGER NOT NULL DEFAULT 90 CHECK (normal_retention_days >= 1 AND normal_retention_days <= 3650),
    archive_retention_days INTEGER NOT NULL DEFAULT 180 CHECK (archive_retention_days >= 1 AND archive_retention_days <= 3650),
    enterprise_max_days INTEGER NOT NULL DEFAULT 365 CHECK (enterprise_max_days >= 1 AND enterprise_max_days <= 3650),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (normal_retention_days <= enterprise_max_days),
    CHECK (archive_retention_days <= enterprise_max_days)
);

CREATE TABLE forma_sys.sys_copilot_purge_tombstones (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id TEXT NOT NULL,
    owner_id UUID NOT NULL,
    thread_id UUID NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('user_delete', 'clear_all', 'retention_expired')),
    requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    purged_at TIMESTAMPTZ,
    retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
    UNIQUE (workspace_id, thread_id)
);

CREATE INDEX idx_sys_copilot_purge_pending
    ON forma_sys.sys_copilot_purge_tombstones (requested_at)
    WHERE purged_at IS NULL;

-- History tables are strictly excluded from forma_readonly and AI SQL queries.
REVOKE ALL ON
    forma_sys.sys_copilot_threads,
    forma_sys.sys_copilot_turns,
    forma_sys.sys_copilot_thread_summaries,
    forma_sys.sys_copilot_retention_policies,
    forma_sys.sys_copilot_purge_tombstones
FROM forma_core, forma_readonly, PUBLIC;

GRANT SELECT, INSERT, UPDATE, DELETE ON
    forma_sys.sys_copilot_threads,
    forma_sys.sys_copilot_turns,
    forma_sys.sys_copilot_thread_summaries,
    forma_sys.sys_copilot_retention_policies,
    forma_sys.sys_copilot_purge_tombstones
TO forma_core;
