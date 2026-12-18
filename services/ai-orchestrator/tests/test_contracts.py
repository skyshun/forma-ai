import json
from pathlib import Path

import pytest
from jsonschema import ValidationError

from app.contracts import validate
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


def test_service():
    assert core_pb2_grpc.ProposalServiceStub
    methods = core_pb2.DESCRIPTOR.services_by_name["ProposalService"].methods_by_name
    assert "RollbackResource" not in methods
    assert {"GetProposal", "CreateRollbackProposal"} <= set(methods.keys())
