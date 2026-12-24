CREATE TABLE forma_sys.sys_models (
    workspace_id TEXT NOT NULL,
    id UUID NOT NULL,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    base_url TEXT NOT NULL CHECK (length(base_url) BETWEEN 1 AND 512),
    model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 128),
    key_ciphertext BYTEA NOT NULL CHECK (octet_length(key_ciphertext) BETWEEN 29 AND 540),
    key_mask TEXT NOT NULL CHECK (length(key_mask) BETWEEN 4 AND 8),
    timeout_seconds INTEGER NOT NULL CHECK (timeout_seconds BETWEEN 1 AND 120),
    max_retries INTEGER NOT NULL CHECK (max_retries BETWEEN 0 AND 3),
    enabled BOOLEAN NOT NULL,
    is_default BOOLEAN NOT NULL DEFAULT false CHECK (NOT is_default OR enabled),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, id)
);

CREATE UNIQUE INDEX sys_models_one_default
    ON forma_sys.sys_models (workspace_id) WHERE is_default;

REVOKE ALL ON forma_sys.sys_models FROM PUBLIC, forma_readonly, forma_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON forma_sys.sys_models TO forma_core;
