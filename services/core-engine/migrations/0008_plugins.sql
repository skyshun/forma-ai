CREATE TABLE forma_sys.sys_plugins (
    workspace_id TEXT NOT NULL,
    id UUID NOT NULL DEFAULT gen_random_uuid(),
    plugin_key TEXT NOT NULL CHECK (plugin_key ~ '^[a-z0-9][a-z0-9_-]{1,62}$'),
    version TEXT NOT NULL CHECK (version ~ '^[0-9]+\.[0-9]+\.[0-9]+$'),
    kind TEXT NOT NULL CHECK (kind IN ('worker', 'webhook')),
    manifest JSONB NOT NULL,
    digest TEXT NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
    config JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'disabled' CHECK (status IN ('enabled', 'disabled')),
    installed_by UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, plugin_key, version),
    FOREIGN KEY (workspace_id, installed_by) REFERENCES forma_sys.sys_users(workspace_id, id)
);

CREATE INDEX idx_sys_plugins_status
    ON forma_sys.sys_plugins (workspace_id, status, plugin_key);

CREATE TABLE forma_sys.sys_webhook_endpoints (
    workspace_id TEXT NOT NULL,
    endpoint_ref TEXT NOT NULL CHECK (endpoint_ref ~ '^[a-z0-9][a-z0-9_-]{1,62}$'),
    target_url TEXT NOT NULL CHECK (length(target_url) BETWEEN 8 AND 512),
    secret_value TEXT NOT NULL DEFAULT '',
    enabled BOOLEAN NOT NULL DEFAULT true,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, endpoint_ref)
);

REVOKE ALL ON forma_sys.sys_plugins FROM PUBLIC, forma_readonly, forma_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON forma_sys.sys_plugins TO forma_core;

REVOKE ALL ON forma_sys.sys_webhook_endpoints FROM PUBLIC, forma_readonly, forma_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON forma_sys.sys_webhook_endpoints TO forma_core;
