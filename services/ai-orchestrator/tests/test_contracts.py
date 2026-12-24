import json
from pathlib import Path

import pytest
from jsonschema import ValidationError
from pydantic import ValidationError as ModelError

from app.contracts import CreateProposalInput, validate, validate_resource
from forma.v1 import core_pb2, core_pb2_grpc

ROOT = Path(__file__).resolve().parents[3] / "contracts"
CASES = json.loads((ROOT / "fixtures/proposals.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", CASES, ids=lambda item: item["name"])
def test_contract(case):
    name = case["schema"]
    schema = json.loads((ROOT / f"json-schema/{name}.json").read_text(encoding="utf-8"))
    if case["valid"]:
        validate(name, schema, case["input"])
    else:
        with pytest.raises((ValueError, ValidationError)):
            validate(name, schema, case["input"])


@pytest.mark.parametrize(
    "case",
    [case for case in CASES if case["schema"] == "create-proposal-input"],
    ids=lambda item: item["name"],
)
def test_proposal_adapter(case):
    if case["valid"]:
        proposal = CreateProposalInput.model_validate(case["input"])
        assert proposal.model_dump(by_alias=True) == case["input"]
    else:
        with pytest.raises(ModelError):
            CreateProposalInput.model_validate(case["input"])


def layers(example="customer"):
    path = ROOT.parent / "examples" / "schemas" / example
    return [(path / f"{name}.json").read_bytes() for name in ("data", "view", "action")]


@pytest.mark.parametrize("example", ["customer", "order"])
def test_registry_adapter(example):
    raw = layers(example)
    snapshot = validate_resource(f"{example}s", 1, *raw)
    assert snapshot.data.fields[0].name == "id"
    for layer, original in zip((snapshot.data, snapshot.view, snapshot.action), raw, strict=True):
        assert layer.model_dump(by_alias=True, exclude_unset=True) == json.loads(original)


def test_read_only_projection():
    data, view, action = map(json.loads, layers())
    data.update(fields=data["fields"][:1], indexes=[])
    view.pop("defaultSort", None)
    view.update(columns=[{"field": "id"}], filters=[])
    field = {"field": "id", "widget": "input", "hiddenInCreate": True, "readonlyOnEdit": True}
    view["form"]["sections"] = [{"title": "ID", "fields": [field]}]
    action["actions"] = []
    raw = [json.dumps(doc).encode() for doc in (data, view, action)]
    snapshot = validate_resource("customers", 1, *raw)
    assert [field.name for field in snapshot.data.fields] == ["id"]
    assert snapshot.action.actions == []


@pytest.mark.parametrize("index", [0, 1, 2])
@pytest.mark.parametrize("change", [{"revision": 2}, {"resource": "orders"}, {"unknown": True}])
def test_invalid_registry_snapshot(index, change):
    raw = layers()
    raw[index] = json.dumps(json.loads(raw[index]) | change).encode()
    with pytest.raises(ModelError):
        validate_resource("customers", 1, *raw)


def test_service():
    assert core_pb2_grpc.ProposalServiceStub
    methods = core_pb2.DESCRIPTOR.services_by_name["ProposalService"].methods_by_name
    assert "RollbackResource" not in methods
    assert {"GetProposal", "CreateRollbackProposal"} <= set(methods.keys())
