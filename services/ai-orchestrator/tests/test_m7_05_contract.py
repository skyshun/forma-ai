"""M7-05 / G06 contract tests for generated Python ModelGatewayService stubs."""

from __future__ import annotations

from forma.v1 import core_pb2 as pb
from forma.v1 import core_pb2_grpc as pb_grpc

_FORBIDDEN_FIELDS = (
    "api_key",
    "apikey",
    "secret",
    "password",
    "ciphertext",
    "authorization",
    "bearer",
    "access_token",
    "credential",
)


def _walk_descriptor(desc, visited: set[str], found_bad: list[str]) -> None:
    if desc.full_name in visited:
        return
    visited.add(desc.full_name)
    for field in desc.fields:
        lname = field.name.lower()
        if any(bad in lname for bad in _FORBIDDEN_FIELDS):
            found_bad.append(f"{desc.full_name}.{field.name}")
        if field.message_type is not None:
            _walk_descriptor(field.message_type, visited, found_bad)


def test_m7_05_model_gateway_contract_has_zero_credential_fields() -> None:
    visited: set[str] = set()
    bad: list[str] = []
    for msg_cls in (
        pb.CompleteRequest,
        pb.CompleteResponse,
        pb.StreamCompleteRequest,
        pb.StreamCompleteResponse,
        pb.ProbeModelRequest,
        pb.ProbeModelResponse,
    ):
        _walk_descriptor(msg_cls.DESCRIPTOR, visited, bad)
    assert bad == [], f"Forbidden credential fields in ModelGatewayService contract: {bad}"


def test_m7_05_python_stub_and_roundtrip_serialization() -> None:
    assert hasattr(pb_grpc, "ModelGatewayServiceStub")
    assert hasattr(pb_grpc, "ModelGatewayServiceServicer")

    req = pb.StreamCompleteRequest(
        task_type=pb.MODEL_TASK_TYPE_ROUTE,
        messages=[
            pb.ModelMessage(role=pb.MODEL_MESSAGE_ROLE_SYSTEM, content="sys"),
            pb.ModelMessage(role=pb.MODEL_MESSAGE_ROLE_USER, content="hi"),
        ],
        response_format=pb.MODEL_RESPONSE_FORMAT_TEXT,
        max_output_tokens=256,
        sampling=pb.ModelSamplingParams(temperature=0.1),
        correlation=pb.ModelCorrelation(
            request_id="req-m705",
            turn_key="turn-1",
            session_id="sess-1",
            stage="route",
            attempt_budget_remaining=2,
            deadline_ms=15000,
        ),
        emit_text_deltas=True,
    )
    decoded = pb.StreamCompleteRequest.FromString(req.SerializeToString())
    assert decoded.task_type == pb.MODEL_TASK_TYPE_ROUTE
    assert decoded.emit_text_deltas is True
    assert decoded.correlation.request_id == "req-m705"

    term = pb.StreamCompleteResponse(
        seq=2,
        terminal=pb.ModelStreamTerminal(
            status=pb.MODEL_STREAM_TERMINAL_STATUS_DONE,
            text="hello",
            finish_reason=pb.MODEL_FINISH_REASON_STOP,
            usage=pb.ModelUsage(status=pb.MODEL_USAGE_STATUS_UNKNOWN),
            meta=pb.ModelExecutionMeta(
                config_id="11111111-1111-4111-8111-111111111111",
                config_version=5,
                model_id="gpt-4o-mini",
                protocol="chat_completions",
                attempts_used=1,
            ),
        ),
    )
    term_decoded = pb.StreamCompleteResponse.FromString(term.SerializeToString())
    assert term_decoded.seq == 2
    assert term_decoded.WhichOneof("event") == "terminal"
    assert term_decoded.terminal.usage.status == pb.MODEL_USAGE_STATUS_UNKNOWN
    assert term_decoded.terminal.meta.config_version == 5

    probe = pb.ProbeModelRequest(
        model_config_id="11111111-1111-4111-8111-111111111111",
        correlation=pb.ModelCorrelation(request_id="req-probe", stage="model_test"),
    )
    probe_decoded = pb.ProbeModelRequest.FromString(probe.SerializeToString())
    assert probe_decoded.model_config_id == "11111111-1111-4111-8111-111111111111"
