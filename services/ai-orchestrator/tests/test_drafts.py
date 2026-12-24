import json
from pathlib import Path

import pytest

from app.agents.drafts import DraftError, build_proposal
from app.contracts import validate_resource

ROOT = Path(__file__).resolve().parents[3] / "examples/schemas"
FIELD = {"name": "region", "label": "地区", "type": "text"}
DATA = {
    "schemaVersion": "1.0",
    "resource": "orders",
    "revision": 0,
    "displayName": "订单",
    "fields": [FIELD],
}
ADD = {"op": "add_field", "field": FIELD}
COLUMN = {"op": "upsert_view_column", "column": {"field": "region"}}
FILTER = {
    "op": "upsert_view_filter",
    "filter": {"field": "region", "widget": "input", "operator": "ilike"},
}
ACTION = {
    "id": "edit_order_again",
    "label": "编辑",
    "scope": "row",
    "handler": {"kind": "builtin_crud", "operation": "edit"},
    "permission": "app:orders:update",
}
TOGGLE = {"op": "toggle_action", "actionId": "edit_order_again", "enabled": False}


@pytest.fixture
def snapshot():
    layers = [
        (ROOT / "order" / f"{layer}.json").read_bytes() for layer in ("data", "view", "action")
    ]
    return validate_resource("orders", 1, *layers)


def test_data_only_core_derives_system_fields():
    data = dict(DATA, indexes=[{"name": "by_region", "columns": ["region", "created_at"]}])
    result = build_proposal(json.dumps(data), "orders", None)
    assert result["baseRevision"] == 0
    assert result["operations"] == [{"op": "create_resource", "dataSchema": data}]
    assert set(result) == {"schemaVersion", "resource", "baseRevision", "summary", "operations"}


def test_full_supported_data():
    data = json.loads((ROOT / "customer/data.json").read_bytes())
    data["revision"] = 0
    assert build_proposal(json.dumps(data), "customers", None)["resource"] == "customers"


@pytest.mark.parametrize(
    "raw",
    [
        "DROP TABLE orders",
        "{} {}",
        json.dumps(DATA) + " ; DROP TABLE x",
        json.dumps(dict(DATA, sql="private-value")),
        json.dumps(dict(DATA, revision=1)),
        json.dumps(dict(DATA, resource="other")),
        json.dumps(dict(DATA, actions=[])),
        json.dumps(dict(DATA, fields=[dict(FIELD, unknown="private-value")])),
        json.dumps(dict(DATA, fields=[FIELD, FIELD])),
        json.dumps([ADD]),
        json.dumps(DATA).replace('"revision": 0', '"revision": 1, "revision": 0'),
        json.dumps(dict(DATA, fields=[dict(FIELD, defaultValue=float("nan"))])),
    ],
)
def test_structure_rejected(raw):
    with pytest.raises(DraftError) as error:
        build_proposal(raw, "orders", None)
    assert error.value.stage == "structure"
    assert "private-value" not in error.value.hint


@pytest.mark.parametrize(
    "changes",
    [
        {"primaryKey": "region"},
        {"softDelete": False},
        {
            "relations": [
                {
                    "name": "owner",
                    "foreignKey": "user_id",
                    "targetResource": "users",
                    "type": "one_to_one",
                }
            ]
        },
        {"indexes": [{"name": "by_region", "columns": ["region", "region"]}]},
        {"indexes": [{"name": "by_region", "columns": ["other"]}]},
        {"indexes": [{"name": "orders", "columns": ["region"]}]},
        {"indexes": [{"name": "duplicate", "columns": ["region"]}] * 2},
        {"fields": [dict(FIELD, name="updated_at")]},
        {"fields": [dict(FIELD, name="created_at")]},
        {"fields": [dict(FIELD, name="id", systemManaged=True)]},
        {"fields": [dict(FIELD, systemManaged=True)]},
    ],
)
def test_invalid_data_references(changes):
    with pytest.raises(DraftError) as error:
        build_proposal(json.dumps(DATA | changes), "orders", None)
    assert error.value.stage == "references"


def test_patch_order_and_immutable_projection(snapshot):
    original = snapshot.model_dump()
    ops = [ADD, COLUMN, FILTER, {"op": "mount_action", "action": ACTION}, TOGGLE]
    result = build_proposal(json.dumps(ops), "orders", snapshot)
    assert result["baseRevision"] == 1
    assert result["operations"] == ops
    assert snapshot.model_dump() == original


def test_projected_action_catalog(snapshot):
    snapshot.action.actions.clear()
    ops = [dict(TOGGLE, actionId="edit")]
    assert build_proposal(json.dumps(ops), "orders", snapshot)["operations"] == ops
    spoof = dict(ACTION, permission="app:other:update")
    with pytest.raises(DraftError):
        build_proposal(json.dumps([{"op": "mount_action", "action": spoof}]), "orders", snapshot)


def test_deactivation_requires_a_published_field(snapshot):
    operation = {"op": "deprecate_field", "fieldName": "notes"}
    assert build_proposal(json.dumps([operation]), "orders", snapshot)["operations"] == [operation]
    with pytest.raises(DraftError):
        build_proposal(json.dumps([ADD, dict(operation, fieldName="region")]), "orders", snapshot)


@pytest.mark.parametrize(
    "ops",
    [
        DATA,
        [],
        {"operations": [ADD], "baseRevision": 1},
        [{"op": "create_resource", "dataSchema": DATA}],
        [dict(ADD, sql="ALTER TABLE ...")],
        [COLUMN, ADD],
        [ADD, ADD],
        [ADD, {"op": "deprecate_field", "fieldName": "region"}, FILTER],
        [{"op": "deprecate_field", "fieldName": "id"}],
        [{"op": "deprecate_field", "fieldName": "amount"}],
        [{"op": "deprecate_field", "fieldName": "invisible"}],
        [dict(ADD, field=dict(FIELD, name="created_at"))],
        [dict(ADD, field=dict(FIELD, validation={"required": True}))],
        [dict(ADD, field=dict(FIELD, index=True))],
        [dict(COLUMN, column={"field": "notes", "formatter": "date"})],
        [dict(FILTER, filter={"field": "amount", "widget": "input", "operator": "eq"})],
        [dict(FILTER, filter={"field": "amount", "widget": "number_input", "operator": "ilike"})],
        [{"op": "mount_action", "action": dict(ACTION, scope="toolbar")}],
        [{"op": "mount_action", "action": ACTION}] * 2,
        [
            {
                "op": "mount_action",
                "action": dict(
                    ACTION,
                    handler={"kind": "builtin_export", "format": "xlsx", "columns": ["unknown"]},
                    scope="toolbar",
                    permission="app:orders:export",
                ),
            }
        ],
        [
            {
                "op": "mount_action",
                "action": dict(
                    ACTION,
                    handler={"kind": "builtin_export", "format": "xlsx"},
                    scope="row",
                    permission="app:orders:export",
                ),
            }
        ],
    ],
)
def test_bad_patch(snapshot, ops):
    with pytest.raises(DraftError):
        build_proposal(json.dumps(ops), "orders", snapshot)


def test_snapshot_identity_and_visible_fields(snapshot):
    with pytest.raises(DraftError):
        build_proposal(json.dumps([ADD]), "other", snapshot)
    snapshot.data.fields = [field for field in snapshot.data.fields if field.name != "amount"]
    with pytest.raises(DraftError):
        build_proposal(json.dumps([dict(COLUMN, column={"field": "amount"})]), "orders", snapshot)
