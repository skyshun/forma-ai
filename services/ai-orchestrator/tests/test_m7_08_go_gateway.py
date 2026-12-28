"""M7-08 unit tests for GoModelGateway adapter, key isolation, budget sharing, and streaming cancel."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import grpc
import pytest

from app.agents.gateway import Unavailable
from app.agents.go_gateway import GoModelGateway, use_go_model_gateway
from app.sessions import _validate_headers
from app.telemetry import stage_scope
from forma.v1 import core_pb2 as pb


class _FakeRpcError(grpc.RpcError):
    def __init__(self, code: grpc.StatusCode, details: str = "err"):
        super().__init__()
        self._code = code
        self._details = details

    def code(self):
        return self._code

    def details(self):
        return self._details


class _FakeAsyncStream:
    def __init__(self, events: list[pb.StreamCompleteResponse]):
        self._events = list(events)
        self.cancelled = False

    def cancel(self):
        self.cancelled = True

    def __aiter__(self):
        return self

    async def __anext__(self):
        if not self._events:
            raise StopAsyncIteration
        return self._events.pop(0)


def test_m7_08_service_identity_isolation_and_header_propagation(monkeypatch):
    ai_key = "11" * 32
    gw_key = "22" * 32
    monkeypatch.setenv("CORE_AI_KEY", ai_key)
    monkeypatch.setenv("CORE_AI_GATEWAY_KEY", gw_key)

    monkeypatch.setenv("AI_MODEL_GATEWAY", "python")
    assert use_go_model_gateway() is False
    md_py, _, _, dl_py, tk_py = _validate_headers("Bearer tok123", "req-12345678", "25000", "turn-a1")
    md_py_dict = dict(md_py)
    assert md_py_dict["x-forma-service"] == "ai"
    assert md_py_dict["x-forma-service-key"] == ai_key
    assert dl_py == 25000
    assert tk_py == "turn-a1"

    monkeypatch.setenv("AI_MODEL_GATEWAY", "go")
    assert use_go_model_gateway() is True
    md_go, _, _, _, _ = _validate_headers("Bearer tok123", "req-12345678", "15000", "turn-b2")
    md_go_dict = dict(md_go)
    assert md_go_dict["x-forma-service"] == "ai_gateway"
    assert md_go_dict["x-forma-service-key"] == gw_key


@pytest.mark.anyio
async def test_m7_08_go_gateway_complete_repair_budget_and_unknown_usage():
    seen_reqs: list[pb.CompleteRequest] = []

    class _Stub:
        async def Complete(self, req: pb.CompleteRequest, metadata=None, timeout=None):
            seen_reqs.append(req)
            if len(seen_reqs) == 1:
                return pb.CompleteResponse(
                    text='{"sql":"bad"}',
                    finish_reason=pb.MODEL_FINISH_REASON_STOP,
                    usage=pb.ModelUsage(status=pb.MODEL_USAGE_STATUS_UNKNOWN),
                    meta=pb.ModelExecutionMeta(
                        config_id="11111111-1111-4111-8111-111111111111",
                        config_version=3,
                        model_id="stub-v1",
                        protocol="chat_completions",
                        attempts_used=2,
                    ),
                )
            return pb.CompleteResponse(
                text='{"sql":"fixed"}',
                finish_reason=pb.MODEL_FINISH_REASON_STOP,
                usage=pb.ModelUsage(
                    status=pb.MODEL_USAGE_STATUS_KNOWN,
                    prompt_tokens=10,
                    completion_tokens=5,
                    total_tokens=15,
                ),
                meta=pb.ModelExecutionMeta(
                    config_id="11111111-1111-4111-8111-111111111111",
                    config_version=3,
                    model_id="stub-v1",
                    protocol="chat_completions",
                    attempts_used=1,
                ),
            )

    core = SimpleNamespace(
        model_gateway=_Stub(),
        metadata=(("x-forma-service", "ai_gateway"),),
        request_id="req-m708-1",
    )
    gw = GoModelGateway(
        core,
        task_type=pb.MODEL_TASK_TYPE_QUERY,
        stage="query",
        session_id="sess-1",
        turn_key="turn-1",
        turn_deadline_ms=20000,
        attempt_budget=3,
    )
    with stage_scope("req-m708-1", "query", session_id="sess-1") as trace:
        r1 = await gw.acomplete("sys", "q1")
        assert r1 == '{"sql":"bad"}'
        assert gw.config_id == "11111111-1111-4111-8111-111111111111"
        assert gw.version == 3
        assert gw.usage == []  # UNKNOWN usage must NOT be appended as 0!
        assert seen_reqs[0].task_type == pb.MODEL_TASK_TYPE_QUERY
        assert seen_reqs[0].correlation.attempt_budget_remaining == 3

        r2 = await gw.acomplete("sys", "repair")
        assert r2 == '{"sql":"fixed"}'
        assert seen_reqs[1].task_type == pb.MODEL_TASK_TYPE_REPAIR
        assert seen_reqs[1].correlation.attempt_budget_remaining == 1
        assert gw.usage == [{"input": 10, "output": 5, "total": 15}]
        assert trace.model_calls == 2
        assert trace.http_attempts == 3

        # Attempt budget is now exhausted (3 - 2 - 1 = 0): 3rd call must stop locally without calling Go!
        with pytest.raises(Unavailable) as exc_info:
            await gw.acomplete("sys", "too-many")
        assert exc_info.value.category == "precondition"
        assert len(seen_reqs) == 2


@pytest.mark.anyio
async def test_m7_08_go_gateway_stream_and_cancel_propagates_to_grpc():
    stream_holder: list[_FakeAsyncStream] = []

    class _Stub:
        def StreamComplete(self, req: pb.StreamCompleteRequest, metadata=None, timeout=None):
            assert req.emit_text_deltas is True
            s = _FakeAsyncStream(
                [
                    pb.StreamCompleteResponse(
                        seq=1, progress=pb.ModelStreamProgress(step="connecting", label="...")
                    ),
                    pb.StreamCompleteResponse(
                        seq=2, text_delta=pb.ModelStreamDelta(delta="首段")
                    ),
                    pb.StreamCompleteResponse(
                        seq=3, text_delta=pb.ModelStreamDelta(delta="续段")
                    ),
                ]
            )
            stream_holder.append(s)
            return s

    core = SimpleNamespace(model_gateway=_Stub(), metadata=(), request_id="req-stream-1")
    gw = GoModelGateway(core, task_type=pb.MODEL_TASK_TYPE_ROUTE, stage="route")

    chunks: list[str] = []
    gen = gw.astream_complete("sys", "hello")
    async for ch in gen:
        chunks.append(ch)
        if ch == "首段":
            break
    await gen.aclose()

    assert chunks == ["首段"]
    assert len(stream_holder) == 1
    assert stream_holder[0].cancelled is True


@pytest.mark.anyio
async def test_m7_08_go_gateway_probe_maps_rate_limit_and_never_calls_resolve():
    called_probe: list[pb.ProbeModelRequest] = []

    class _Stub:
        async def ProbeModel(self, req: pb.ProbeModelRequest, metadata=None, timeout=None):
            called_probe.append(req)
            if req.model_config_id.startswith("1111"):
                return pb.ProbeModelResponse(
                    reachable=True,
                    meta=pb.ModelExecutionMeta(
                        config_id=req.model_config_id, config_version=2, model_id="m1", attempts_used=1
                    ),
                )
            return pb.ProbeModelResponse(
                reachable=False,
                meta=pb.ModelExecutionMeta(
                    config_id=req.model_config_id, config_version=2, model_id="m1", attempts_used=1
                ),
                error=pb.ModelError(
                    code=pb.MODEL_ERROR_CODE_RATE_LIMITED,
                    message="model rate limit exceeded",
                    retryable=True,
                ),
            )

    class _ForbiddenLegacyModels:
        async def ResolveModel(self, *args, **kwargs):
            raise AssertionError("Go gateway path must NEVER call legacy ResolveModel")

    core = SimpleNamespace(
        model_gateway=_Stub(),
        models=_ForbiddenLegacyModels(),
        metadata=(),
        request_id="req-probe-1",
    )
    gw = GoModelGateway(core, task_type=pb.MODEL_TASK_TYPE_UNSPECIFIED, stage="model_test")
    await gw.aprobe_model("11111111-1111-4111-8111-111111111111")
    assert len(called_probe) == 1

    with pytest.raises(Unavailable) as exc_info:
        await gw.aprobe_model("22222222-2222-4222-8222-222222222222")
    assert exc_info.value.category == "rate_limited"
    assert exc_info.value.retryable is True

    # Ensure gRPC RESOURCE_EXHAUSTED also maps to rate_limited.
    class _RateStub:
        async def Complete(self, req, metadata=None, timeout=None):
            raise _FakeRpcError(grpc.StatusCode.RESOURCE_EXHAUSTED)

    gw2 = GoModelGateway(
        SimpleNamespace(model_gateway=_RateStub(), metadata=(), request_id="req-rl"),
        task_type=pb.MODEL_TASK_TYPE_ROUTE,
        stage="route",
    )
    with pytest.raises(Unavailable) as exc2:
        await gw2.acomplete("sys", "hi")
    assert exc2.value.category == "rate_limited"
    await asyncio.sleep(0)
