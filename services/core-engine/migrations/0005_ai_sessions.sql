CREATE TABLE forma_sys.sys_ai_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id TEXT NOT NULL,
    owner_id UUID NOT NULL,
    title TEXT NOT NULL DEFAULT '新会话',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '24 hours',
    UNIQUE (workspace_id, id),
    FOREIGN KEY (workspace_id, owner_id) REFERENCES forma_sys.sys_users(workspace_id, id)
);
CREATE INDEX ON forma_sys.sys_ai_sessions (workspace_id, owner_id, updated_at DESC);
CREATE INDEX ON forma_sys.sys_ai_sessions (expires_at);

ALTER TABLE forma_sys.sys_change_proposals ADD UNIQUE (workspace_id, id);
CREATE TABLE forma_sys.sys_ai_messages (
    workspace_id TEXT NOT NULL,
    session_id UUID NOT NULL,
    seq BIGINT NOT NULL CHECK (seq > 0),
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
    content JSONB NOT NULL CHECK (jsonb_typeof(content) = 'object'),
    request_id TEXT NOT NULL,
    proposal_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, session_id, seq),
    FOREIGN KEY (workspace_id, session_id) REFERENCES forma_sys.sys_ai_sessions(workspace_id, id)
        ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, proposal_id) REFERENCES forma_sys.sys_change_proposals(workspace_id, id)
);

REVOKE ALL ON forma_sys.sys_ai_sessions, forma_sys.sys_ai_messages FROM forma_core, PUBLIC;
GRANT SELECT, INSERT, DELETE, UPDATE (status, updated_at) ON forma_sys.sys_ai_sessions TO forma_core;
GRANT SELECT, INSERT ON forma_sys.sys_ai_messages TO forma_core;
