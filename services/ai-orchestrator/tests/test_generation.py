import json
from time import monotonic
from unittest.mock import Mock

import grpc
import pytest

from app.agents.gateway import Unavailable
from app.agents.generation import generate
from forma.v1 import core_pb2 as pb

DATA = json.dumps(
    {
        "schemaVersion": "1.0",
        "resource": "items",
        "revision": 0,
        "displayName": "物品",
        "fields": [{"name": "title", "label": "名称", "type": "text"}],
    }
)


def run(responses, submit, retries=0):
    gateway = Mock(retries=retries)
    gateway.complete.side_effect = responses
    result = generate(gateway, "建立物品表 13800000000", "", None, submit, monotonic() + 20)
    return result, gateway.complete


def error(code, detail="private diagnostic"):
    exc = grpc.RpcError()
    exc.code = lambda: code
    exc.details = lambda: detail
    return exc


def test_transport_and_repair_share_budget(monkeypatch):
    monkeypatch.setattr("app.agents.generation.time.sleep", lambda _: None)
    submit = Mock(
        side_effect=[
            error(grpc.StatusCode.FAILED_PRECONDITION, "isolated schema preview failed"),
            pb.ProposalSummary(resource="items", proposal_id="ref-1", status="pending"),
        ]
    )
    result, calls = run(
        [Unavailable("transport", True), "not JSON private diagnostic", DATA, DATA], submit, 3
    )
    assert result["proposal_id"] == "ref-1"
    assert result["failures"] == ["transport", "structure", "preview"]
    assert result["attempts"] == calls.call_count == 4
    assert all(
        "private diagnostic" not in str(c) and "13800000000" not in str(c)
        for c in calls.call_args_list
    )
    assert submit.call_count == 2
    assert submit.call_args.args[0]["resource"] == "items"


def test_budget_exhausted_at_preview():
    submit = Mock(side_effect=error(grpc.StatusCode.INVALID_ARGUMENT))
    result, calls = run([DATA] * 4, submit)
    assert result["intent"] == "clarify" and "proposal_id" not in result
    assert calls.call_count == submit.call_count == 4
    assert "private diagnostic" not in str(calls.call_args_list)


@pytest.mark.parametrize(
    "code",
    [
        grpc.StatusCode.PERMISSION_DENIED,
        grpc.StatusCode.UNAUTHENTICATED,
        grpc.StatusCode.ABORTED,
        grpc.StatusCode.ALREADY_EXISTS,
        grpc.StatusCode.UNAVAILABLE,
        grpc.StatusCode.DEADLINE_EXCEEDED,
        grpc.StatusCode.FAILED_PRECONDITION,
    ],
)
def test_failed_authority_or_uncertain_commit_is_terminal(code):
    submit = Mock(side_effect=error(code))
    with pytest.raises(grpc.RpcError):
        run([DATA], submit, 3)
    submit.assert_called_once()


@pytest.mark.parametrize(
    ("fault", "retries"),
    [
        (Unavailable("http_401"), 3),
        (Unavailable("http_403"), 3),
        (Unavailable("transport", True), 0),
    ],
)
def test_gateway_failure_does_not_fall_back(fault, retries):
    submit = Mock()
    with pytest.raises(Unavailable):
        run([fault], submit, retries)
    submit.assert_not_called()


def test_null_clarifies_without_proposal():
    submit = Mock()
    result, calls = run(["null"], submit)
    assert result["intent"] == "clarify" and calls.call_count == 1
    submit.assert_not_called()


def test_deadline_blocks_initial_request():
    gateway = Mock()
    with pytest.raises(Unavailable):
        generate(gateway, "创建物品表", "items", None, Mock(), monotonic() - 1)
    gateway.complete.assert_not_called()
