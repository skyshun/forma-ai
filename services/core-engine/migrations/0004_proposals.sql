-- Legacy rows remain readable by operators but cannot be approved without a trusted plan.
ALTER TABLE forma_sys.sys_change_proposals
    ADD COLUMN request_key text,
    ADD COLUMN input_hash text,
    ADD COLUMN plan_hash text,
    ADD COLUMN expires_at timestamptz,
    ADD COLUMN result_revision integer,
    ADD UNIQUE (workspace_id, proposer_id, request_key),
    ADD UNIQUE (workspace_id, resource, id),
    ADD CHECK (request_key IS NULL OR (
        input_hash IS NOT NULL AND plan_hash IS NOT NULL AND expires_at IS NOT NULL
        AND input_hash ~ '^[0-9a-f]{64}$' AND plan_hash ~ '^[0-9a-f]{64}$'
        AND ((status = 'applied' AND result_revision IS NOT NULL AND result_revision = base_revision + 1)
             OR (status <> 'applied' AND result_revision IS NULL))));

ALTER TABLE forma_sys.sys_schema_revisions
    ADD COLUMN restored_from_revision integer,
    ADD COLUMN plan_hash text,
    ADD UNIQUE (workspace_id, proposal_id),
    ADD FOREIGN KEY (workspace_id, resource, proposal_id)
        REFERENCES forma_sys.sys_change_proposals(workspace_id, resource, id),
    ADD FOREIGN KEY (workspace_id, resource, restored_from_revision)
        REFERENCES forma_sys.sys_schema_revisions(workspace_id, resource, revision);

-- Plan fields are immutable to the runtime role. Only transition columns may change.
REVOKE UPDATE, DELETE, TRUNCATE ON forma_sys.sys_schema_revisions, forma_sys.sys_change_proposals FROM forma_core;
GRANT UPDATE (status, approver_id, decision_reason, decided_at, result_revision)
    ON forma_sys.sys_change_proposals TO forma_core;
