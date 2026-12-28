CREATE TABLE forma_sys.sys_model_routing_policies (
    workspace_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT 'default_only'
        CHECK (mode IN ('default_only', 'task_role', 'weighted_pool')),
    route_model_id UUID,
    query_model_id UUID,
    generate_model_id UUID,
    repair_model_id UUID,
    pool_json JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(pool_json) = 'array'),
    allow_cross_provider BOOLEAN NOT NULL DEFAULT false,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (workspace_id, route_model_id)
        REFERENCES forma_sys.sys_models (workspace_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, query_model_id)
        REFERENCES forma_sys.sys_models (workspace_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, generate_model_id)
        REFERENCES forma_sys.sys_models (workspace_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (workspace_id, repair_model_id)
        REFERENCES forma_sys.sys_models (workspace_id, id) ON DELETE RESTRICT
);

REVOKE ALL ON forma_sys.sys_model_routing_policies FROM PUBLIC, forma_readonly, forma_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON forma_sys.sys_model_routing_policies TO forma_core;
