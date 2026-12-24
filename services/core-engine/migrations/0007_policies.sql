CREATE TABLE forma_sys.sys_field_policies (
    workspace_id TEXT NOT NULL,
    id UUID NOT NULL DEFAULT gen_random_uuid(),
    role_id UUID NOT NULL,
    resource TEXT NOT NULL CHECK (resource ~ '^[a-z][a-z0-9_]{1,62}$'),
    field_name TEXT NOT NULL CHECK (field_name ~ '^[a-z][a-z0-9_]{1,62}$'),
    can_read BOOLEAN NOT NULL DEFAULT true,
    can_write BOOLEAN NOT NULL DEFAULT false,
    mask_strategy TEXT NOT NULL DEFAULT 'none' CHECK (mask_strategy IN ('none', 'phone', 'email', 'full', 'last4')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, role_id, resource, field_name),
    FOREIGN KEY (workspace_id, role_id) REFERENCES forma_sys.sys_roles(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_sys_field_policies_role_resource
    ON forma_sys.sys_field_policies (workspace_id, role_id, resource);

CREATE TABLE forma_sys.sys_row_policies (
    workspace_id TEXT NOT NULL,
    id UUID NOT NULL DEFAULT gen_random_uuid(),
    role_id UUID NOT NULL,
    resource TEXT NOT NULL CHECK (resource ~ '^[a-z][a-z0-9_]{1,62}$'),
    field_name TEXT NOT NULL CHECK (field_name ~ '^[a-z][a-z0-9_]{1,62}$'),
    operator TEXT NOT NULL CHECK (operator IN ('eq', 'neq', 'in')),
    values_json JSONB NOT NULL CHECK (jsonb_typeof(values_json) = 'array' AND jsonb_array_length(values_json) > 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, role_id) REFERENCES forma_sys.sys_roles(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_sys_row_policies_role_resource
    ON forma_sys.sys_row_policies (workspace_id, role_id, resource);

CREATE TABLE forma_sys.sys_workspace_policies (
    workspace_id TEXT PRIMARY KEY,
    require_two_person_approval BOOLEAN NOT NULL DEFAULT false,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

REVOKE ALL ON forma_sys.sys_field_policies FROM PUBLIC, forma_readonly, forma_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON forma_sys.sys_field_policies TO forma_core;

REVOKE ALL ON forma_sys.sys_row_policies FROM PUBLIC, forma_readonly, forma_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON forma_sys.sys_row_policies TO forma_core;

REVOKE ALL ON forma_sys.sys_workspace_policies FROM PUBLIC, forma_readonly, forma_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON forma_sys.sys_workspace_policies TO forma_core;
