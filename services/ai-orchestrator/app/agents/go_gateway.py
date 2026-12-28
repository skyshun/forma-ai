"""Go ModelGatewayService gRPC adapter (M7-08).

Routes model_test, route, route/stream, query, generate, and semantic repair
exclusively through Go Core's ModelGatewayService without ever calling legacy
ResolveModel or handling plaintext API keys in Python.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from collections.abc import AsyncIterator

import grpc

from app.agents.context import sanitize_history, scrub_text
from app.agents.gateway import (
    PROMPT,
    UNDERSTAND_PROMPT,
    ModelGateway,
    Unavailable,
    UnderstandDecision,
)
from app.agents.router import Decision
from app.telemetry import current_request_id, current_stage
from forma.v1 import core_pb2 as pb

_DEFAULT_ATTEMPT_BUDGET = 6
_DEFAULT_TIMEOUT_S = 60.0
_MAX_TIMEOUT_S = 180.0


def use_go_model_gateway() -> bool:
    """Return True only when explicitly switched to the Go model gateway path."""
    return (os.getenv("AI_MODEL_GATEWAY") or "python").strip().lower() == "go"


def _unavailable_from_grpc(err: grpc.RpcError) -> Unavailable:
    code = err.code()
    if code == grpc.StatusCode.RESOURCE_EXHAUSTED:
        return Unavailable("rate_limited", retryable=True)
    if code == grpc.StatusCode.DEADLINE_EXCEEDED:
        return Unavailable("timeout", retryable=True)
    if code == grpc.StatusCode.CANCELLED:
        return Unavailable("cancelled", retryable=False)
    if code == grpc.StatusCode.PERMISSION_DENIED:
        return Unavailable("permission_denied", retryable=False)
    if code == grpc.StatusCode.UNAUTHENTICATED:
        return Unavailable("unauthenticated", retryable=False)
    if code == grpc.StatusCode.FAILED_PRECONDITION:
        return Unavailable("precondition", retryable=False)
    if code == grpc.StatusCode.UNAVAILABLE:
        return Unavailable("transport", retryable=True)
    return Unavailable("configuration", retryable=False)


def _unavailable_from_model_error(model_err: pb.ModelError | None) -> Unavailable:
    if model_err is None:
        return Unavailable("configuration", retryable=False)
    c = model_err.code
    if c in (
        pb.MODEL_ERROR_CODE_RATE_LIMITED,
        pb.MODEL_ERROR_CODE_QUEUE_SATURATED,
    ):
        return Unavailable("rate_limited", retryable=bool(model_err.retryable))
    if c == pb.MODEL_ERROR_CODE_TIMEOUT:
        return Unavailable("timeout", retryable=bool(model_err.retryable))
    if c == pb.MODEL_ERROR_CODE_CANCELLED:
        return Unavailable("cancelled", retryable=False)
    if c in (pb.MODEL_ERROR_CODE_UPSTREAM_AUTH, pb.MODEL_ERROR_CODE_PERMISSION_DENIED):
        return Unavailable("permission_denied", retryable=False)
    if c in (
        pb.MODEL_ERROR_CODE_NO_DEFAULT_MODEL,
        pb.MODEL_ERROR_CODE_ENDPOINT_FORBIDDEN,
        pb.MODEL_ERROR_CODE_CIRCUIT_OPEN,
        pb.MODEL_ERROR_CODE_BUDGET_EXHAUSTED,
    ):
        return Unavailable("precondition", retryable=False)
    if c == pb.MODEL_ERROR_CODE_PROTOCOL_INVALID:
        return Unavailable("invalid_response", retryable=False)
    return Unavailable("transport", retryable=bool(model_err.retryable))


def _usage_dict(usage: pb.ModelUsage | None) -> dict[str, int] | None:
    if usage is None or usage.status in (
        pb.MODEL_USAGE_STATUS_UNSPECIFIED,
        pb.MODEL_USAGE_STATUS_UNKNOWN,
    ):
        return None
    total = int(usage.total_tokens) or (int(usage.prompt_tokens) + int(usage.completion_tokens))
    return {
        "input": int(usage.prompt_tokens),
        "output": int(usage.completion_tokens),
        "total": total,
    }


class GoModelGateway:
    """Drop-in Go-gateway-backed adapter with the same public API as ModelGateway.

    Never holds plaintext API keys or direct outbound HTTP clients. Network
    retries are owned exclusively by Go Core; Python owns semantic repair loops
    while sharing one bounded attempt budget via ModelCorrelation.
    """

    def __init__(
        self,
        core,
        *,
        task_type: int,
        stage: str,
        session_id: str = "",
        turn_key: str = "",
        turn_deadline_ms: int = 0,
        attempt_budget: int = _DEFAULT_ATTEMPT_BUDGET,
    ):
        self._core = core
        self._task_type = task_type
        self._stage = stage
        self._session_id = session_id
        self._turn_key = turn_key
        self._created_mono = time.monotonic()
        self._turn_deadline_mono = (
            self._created_mono + (turn_deadline_ms / 1000.0) if turn_deadline_ms > 0 else 0.0
        )
        self._attempt_budget = max(1, min(attempt_budget, _DEFAULT_ATTEMPT_BUDGET))
        self._calls = 0

        self.config_id: str = ""
        self.version: int = 0
        self.model: str = ""
        self.timeout: int = 30
        self.usage: list[dict[str, int]] = []

    def close(self) -> None:
        # Shared gRPC channel lifecycle is managed by sessions.py; no local HTTP pool.
        return

    def _effective_timeout_s(self, generation_timeout: float | None = None) -> float:
        candidates: list[float] = [_DEFAULT_TIMEOUT_S]
        if generation_timeout is not None and generation_timeout > 0:
            candidates.append(float(generation_timeout))
        if self._turn_deadline_mono > 0:
            rem = self._turn_deadline_mono - time.monotonic()
            if rem <= 0.05:
                raise Unavailable("timeout", retryable=False)
            candidates.append(rem)
        return max(0.1, min(_MAX_TIMEOUT_S, min(candidates)))

    def _next_task_type(self) -> int:
        self._calls += 1
        if self._calls > 1 and self._task_type in (
            pb.MODEL_TASK_TYPE_QUERY,
            pb.MODEL_TASK_TYPE_GENERATE,
        ):
            return pb.MODEL_TASK_TYPE_REPAIR
        return self._task_type

    def _correlation(self, timeout_s: float) -> pb.ModelCorrelation:
        req_id = self._core.request_id or current_request_id()
        return pb.ModelCorrelation(
            request_id=req_id[:128],
            turn_key=self._turn_key[:128],
            session_id=self._session_id[:128],
            stage=self._stage[:64],
            attempt_budget_remaining=max(1, self._attempt_budget),
            deadline_ms=int(min(_MAX_TIMEOUT_S, timeout_s) * 1000),
        )

    def _record_meta_and_usage(
        self,
        meta: pb.ModelExecutionMeta | None,
        usage: pb.ModelUsage | None,
    ) -> None:
        stage = current_stage()
        attempts_used = 1
        if meta is not None:
            if meta.config_id:
                self.config_id = meta.config_id
            if meta.config_version:
                self.version = int(meta.config_version)
            if meta.model_id:
                self.model = meta.model_id
            if meta.attempts_used > 0:
                attempts_used = int(meta.attempts_used)
            if stage is not None and self.config_id:
                stage.bind_model(self.config_id, self.version, self.model)
        self._attempt_budget = max(0, self._attempt_budget - attempts_used)
        usage_d = _usage_dict(usage)
        if usage_d is not None:
            self.usage.append(usage_d)
        if stage is not None:
            stage.model_calls += 1
            stage.http_attempts += attempts_used
            stage.record_usage(usage_d)

    def _build_messages(self, instruction: str, payload: str) -> list[pb.ModelMessage]:
        msgs: list[pb.ModelMessage] = []
        if instruction:
            msgs.append(pb.ModelMessage(role=pb.MODEL_MESSAGE_ROLE_SYSTEM, content=instruction))
        msgs.append(pb.ModelMessage(role=pb.MODEL_MESSAGE_ROLE_USER, content=payload))
        return msgs

    def complete(
        self,
        instruction: str,
        payload: str,
        *,
        probe: bool = False,
        generation_timeout: float | None = None,
        max_tokens: int | None = None,
    ) -> str:
        if probe:
            raise Unavailable("configuration", retryable=False)
        if self._attempt_budget <= 0:
            raise Unavailable("precondition", retryable=False)
        timeout_s = self._effective_timeout_s(generation_timeout)
        req = pb.CompleteRequest(
            task_type=self._next_task_type(),
            messages=self._build_messages(instruction, payload),
            response_format=pb.MODEL_RESPONSE_FORMAT_JSON_OBJECT,
            max_output_tokens=int(max_tokens or 2048),
            correlation=self._correlation(timeout_s),
        )
        try:
            resp = self._core.model_gateway.Complete(
                req,
                metadata=self._core.metadata,
                timeout=timeout_s,
            )
        except grpc.RpcError as err:
            raise _unavailable_from_grpc(err) from None
        self._record_meta_and_usage(resp.meta, resp.usage)
        if resp.finish_reason == pb.MODEL_FINISH_REASON_ERROR or (
            resp.HasField("error") and resp.error.code != pb.MODEL_ERROR_CODE_UNSPECIFIED
        ):
            raise _unavailable_from_model_error(resp.error if resp.HasField("error") else None)
        return resp.text

    async def acomplete(
        self,
        instruction: str,
        payload: str,
        *,
        probe: bool = False,
        generation_timeout: float | None = None,
        max_tokens: int | None = None,
    ) -> str:
        if probe:
            raise Unavailable("configuration", retryable=False)
        if self._attempt_budget <= 0:
            raise Unavailable("precondition", retryable=False)
        timeout_s = self._effective_timeout_s(generation_timeout)
        req = pb.CompleteRequest(
            task_type=self._next_task_type(),
            messages=self._build_messages(instruction, payload),
            response_format=pb.MODEL_RESPONSE_FORMAT_JSON_OBJECT,
            max_output_tokens=int(max_tokens or 2048),
            correlation=self._correlation(timeout_s),
        )
        try:
            resp = await self._core.model_gateway.Complete(
                req,
                metadata=self._core.metadata,
                timeout=timeout_s,
            )
        except grpc.RpcError as err:
            raise _unavailable_from_grpc(err) from None
        self._record_meta_and_usage(resp.meta, resp.usage)
        if resp.finish_reason == pb.MODEL_FINISH_REASON_ERROR or (
            resp.HasField("error") and resp.error.code != pb.MODEL_ERROR_CODE_UNSPECIFIED
        ):
            raise _unavailable_from_model_error(resp.error if resp.HasField("error") else None)
        return resp.text

    async def astream_complete(
        self,
        instruction: str,
        payload: str,
        *,
        generation_timeout: float | None = None,
        max_tokens: int | None = None,
    ) -> AsyncIterator[str]:
        """Stream assistant text chunks from Go Core StreamComplete.

        Cancelling or closing the async iterator immediately cancels the gRPC
        StreamComplete call so Go Core aborts the upstream HTTP request.
        """
        if self._attempt_budget <= 0:
            raise Unavailable("precondition", retryable=False)
        timeout_s = self._effective_timeout_s(generation_timeout)
        req = pb.StreamCompleteRequest(
            task_type=self._next_task_type(),
            messages=self._build_messages(instruction, payload),
            # Python's SafeClarifyStreamFilter validates/buffers structured JSON and
            # only emits plain-text clarify deltas downstream to BFF/Web.
            response_format=pb.MODEL_RESPONSE_FORMAT_TEXT,
            max_output_tokens=int(max_tokens or 2048),
            correlation=self._correlation(timeout_s),
            emit_text_deltas=True,
        )
        stream_call = self._core.model_gateway.StreamComplete(
            req,
            metadata=self._core.metadata,
            timeout=timeout_s,
        )
        saw_delta = False
        saw_terminal = False
        try:
            async for ev in stream_call:
                which = ev.WhichOneof("event")
                if which == "text_delta":
                    delta = ev.text_delta.delta
                    if delta:
                        saw_delta = True
                        yield delta
                elif which == "terminal":
                    saw_terminal = True
                    term = ev.terminal
                    self._record_meta_and_usage(term.meta, term.usage)
                    if term.status == pb.MODEL_STREAM_TERMINAL_STATUS_CANCELLED:
                        raise Unavailable("cancelled", retryable=False)
                    if term.status == pb.MODEL_STREAM_TERMINAL_STATUS_ERROR:
                        raise _unavailable_from_model_error(
                            term.error if term.HasField("error") else None
                        )
                    if not saw_delta and term.text:
                        yield term.text
                    return
        except grpc.RpcError as err:
            raise _unavailable_from_grpc(err) from None
        except asyncio.CancelledError:
            stream_call.cancel()
            raise
        finally:
            if not saw_terminal:
                stream_call.cancel()

    def probe_model(self, config_id: str) -> None:
        timeout_s = self._effective_timeout_s(20.0)
        req = pb.ProbeModelRequest(
            model_config_id=config_id,
            correlation=self._correlation(timeout_s),
        )
        try:
            resp = self._core.model_gateway.ProbeModel(
                req,
                metadata=self._core.metadata,
                timeout=timeout_s,
            )
        except grpc.RpcError as err:
            raise _unavailable_from_grpc(err) from None
        self._record_meta_and_usage(resp.meta, resp.usage)
        if not resp.reachable:
            raise _unavailable_from_model_error(resp.error if resp.HasField("error") else None)

    async def aprobe_model(self, config_id: str) -> None:
        timeout_s = self._effective_timeout_s(20.0)
        req = pb.ProbeModelRequest(
            model_config_id=config_id,
            correlation=self._correlation(timeout_s),
        )
        try:
            resp = await self._core.model_gateway.ProbeModel(
                req,
                metadata=self._core.metadata,
                timeout=timeout_s,
            )
        except grpc.RpcError as err:
            raise _unavailable_from_grpc(err) from None
        self._record_meta_and_usage(resp.meta, resp.usage)
        if not resp.reachable:
            raise _unavailable_from_model_error(resp.error if resp.HasField("error") else None)

    def _parse_understand_raw(self, raw: str) -> UnderstandDecision:
        return ModelGateway._parse_understand_raw(self, raw)  # type: ignore[arg-type]

    def classify(self, text: str, resource: str) -> Decision:
        raw = self.complete(PROMPT, json.dumps({"question": text, "resource": resource}, ensure_ascii=False))
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            return Decision("clarify")
        if isinstance(parsed, dict) and parsed.get("intent") in ("query", "change", "clarify", "refuse"):
            return Decision(parsed["intent"])
        return Decision("clarify")

    def understand(
        self,
        question: str,
        *,
        system_context: dict,
        last_resource: str = "",
        can_propose: bool = False,
        history: list[dict] | None = None,
        context_summary: str = "",
    ) -> UnderstandDecision:
        body: dict = {
            "question": scrub_text(question, max_len=2000),
            "lastResource": last_resource,
            "canPropose": can_propose,
            "system": system_context,
        }
        cleaned_history = sanitize_history(history)
        if cleaned_history:
            body["history"] = cleaned_history
        cleaned_summary = scrub_text(context_summary, max_len=1600) if context_summary else ""
        if cleaned_summary:
            body["earlierSummary"] = cleaned_summary
        raw = self.complete(
            UNDERSTAND_PROMPT,
            json.dumps(body, ensure_ascii=False),
            generation_timeout=max(self.timeout, 25),
        )
        return self._parse_understand_raw(raw)

    async def aunderstand(
        self,
        question: str,
        *,
        system_context: dict,
        last_resource: str = "",
        can_propose: bool = False,
        history: list[dict] | None = None,
        context_summary: str = "",
    ) -> UnderstandDecision:
        body: dict = {
            "question": scrub_text(question, max_len=2000),
            "lastResource": last_resource,
            "canPropose": can_propose,
            "system": system_context,
        }
        cleaned_history = sanitize_history(history)
        if cleaned_history:
            body["history"] = cleaned_history
        cleaned_summary = scrub_text(context_summary, max_len=1600) if context_summary else ""
        if cleaned_summary:
            body["earlierSummary"] = cleaned_summary
        raw = await self.acomplete(
            UNDERSTAND_PROMPT,
            json.dumps(body, ensure_ascii=False),
            generation_timeout=max(self.timeout, 25),
        )
        return self._parse_understand_raw(raw)
