"""Internal HTTP boundary. Core authenticates the caller's short-lived delegation."""

import asyncio
import json
import os
import re
import threading
import time
from collections.abc import AsyncIterator, Iterator
from typing import Annotated, Literal
from uuid import UUID, uuid4

import anyio
import grpc
import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from app.agents.context import abuild_system_context, sanitize_history, scrub_text
from app.agents.gateway import UNDERSTAND_PROMPT, ModelGateway, Unavailable, configured_classifier
from app.agents.generation import agenerate, generate
from app.agents.go_gateway import GoModelGateway, use_go_model_gateway
from app.agents.pool import async_io_enabled
from app.agents.router import (
    ADMIN_CONFIRM,
    ADMIN_GUIDE,
    ADMIN_GUIDE_MESSAGE,
    DENIED,
    EXPORT_CHANGE,
    SENSITIVE,
    UNKNOWN,
    Result,
    Rules,
    _check_sensitive_denied,
    _local_fastpath_plan,
    aroute,
    matches,
    route,
    route_fastpath_enabled,
)
from app.agents.streaming import SafeClarifyStreamFilter
from app.contracts import ResourceSchemas, validate_resource
from app.telemetry import current_stage, stage_scope
from app.text2sql import answer_query
from app.text2sql.qa import aanswer_query
from forma.v1 import core_pb2 as pb
from forma.v1 import core_pb2_grpc as rpc

router = APIRouter(prefix="/internal/ai/sessions", default_response_class=JSONResponse)
model_router = APIRouter(prefix="/internal/ai/models", default_response_class=JSONResponse)

ERRORS = {
    grpc.StatusCode.INVALID_ARGUMENT: 400,
    grpc.StatusCode.UNAUTHENTICATED: 401,
    grpc.StatusCode.PERMISSION_DENIED: 403,
    grpc.StatusCode.NOT_FOUND: 404,
    grpc.StatusCode.FAILED_PRECONDITION: 409,
    grpc.StatusCode.ABORTED: 409,
    grpc.StatusCode.ALREADY_EXISTS: 409,
    grpc.StatusCode.RESOURCE_EXHAUSTED: 429,
    grpc.StatusCode.DEADLINE_EXCEEDED: 504,
}


def _unavailable_http_status(exc: Unavailable) -> int:
    if exc.category in ("rate_limited", "queue_saturated"):
        return 429
    if exc.category == "timeout":
        return 504
    if exc.category == "permission_denied":
        return 403
    if exc.category == "unauthenticated":
        return 401
    return 503


def _is_model_gateway(obj: object) -> bool:
    return isinstance(obj, (ModelGateway, GoModelGateway))


class HistoryItem(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=1000)
    intent: Literal["query", "change", "clarify", "refuse", ""] = ""
    resource: str = Field(default="", pattern=r"^([a-z][a-z0-9_]{1,62})?$")


class Turn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    question: str = Field(min_length=1, max_length=2000)
    expected_seq: int = Field(ge=0, le=2**63 - 3)
    history: list[HistoryItem] = Field(default_factory=list, max_length=12)
    context_summary: str = Field(default="", max_length=2000)


class Change(Turn):
    resource: str = Field(pattern=r"^([a-z][a-z0-9_]{1,62})?$")
    base_revision: int = Field(ge=0, le=2**31 - 1)


class QueryTurn(Turn):
    resource: str = Field(pattern=r"^[a-z][a-z0-9_]{1,62}$")
    expected_revision: int = Field(ge=1, le=2**31 - 1)


class Core:
    def __init__(
        self,
        channel: grpc.Channel,
        metadata: tuple,
        request_id: str = "",
        turn_deadline_ms: int = 0,
        turn_key: str = "",
        core_addr: str = "",
    ):
        self.sessions = rpc.AiSessionServiceStub(channel)
        self.registry = rpc.RegistryServiceStub(channel)
        self.models = rpc.ModelServiceStub(channel)
        self._default_model_gateway = rpc.ModelGatewayServiceStub(channel)
        self._core_addr = core_addr
        self.proposals = rpc.ProposalServiceStub(channel)
        self.queries = rpc.QueryServiceStub(channel)
        self.metadata = metadata
        self.request_id = request_id
        self.turn_deadline_ms = turn_deadline_ms
        self.turn_key = turn_key

    @property
    def model_gateway(self):
        if not self._core_addr:
            return self._default_model_gateway
        gw_addr = _next_model_gateway_addr(self._core_addr)
        if gw_addr == self._core_addr:
            return self._default_model_gateway
        return rpc.ModelGatewayServiceStub(get_shared_grpc_channel(gw_addr))

    def call(self, method, request, *, phase: str = "prepare"):
        started = time.perf_counter()
        try:
            return method(request, metadata=self.metadata, timeout=5)
        finally:
            stage = current_stage()
            if stage is not None:
                elapsed = time.perf_counter() - started
                if phase == "commit":
                    stage.add_core_commit(elapsed)
                else:
                    stage.add_core_prepare(elapsed)

    def list_resources(self) -> dict[str, str]:
        response = self.call(self.registry.ListResources, pb.ListResourcesRequest())
        return {item.resource: item.display_name for item in response.resources}

    def resolve_model(self, model_id: str = "") -> pb.ResolveModelResponse:
        try:
            return self.call(self.models.ResolveModel, pb.ResolveModelRequest(id=model_id))
        except grpc.RpcError as error:
            if error.code() in (grpc.StatusCode.UNAUTHENTICATED, grpc.StatusCode.PERMISSION_DENIED):
                raise
            raise Unavailable from None

    def schemas(self, resource: str) -> ResourceSchemas:
        reply = self.call(
            self.registry.GetResourceSchemas, pb.GetResourceSchemasRequest(resource=resource)
        )
        if reply.resource != resource:
            raise Unavailable
        val_started = time.perf_counter()
        try:
            return validate_resource(
                resource,
                reply.revision,
                reply.data_schema_json,
                reply.view_schema_json,
                reply.action_schema_json,
            )
        except ValueError:
            raise Unavailable from None
        finally:
            stage = current_stage()
            if stage is not None:
                stage.add_validate(time.perf_counter() - val_started)

    def get(self, session_id: UUID) -> pb.AiSession:
        return self.call(
            self.sessions.GetSession, pb.GetSessionRequest(session_id=str(session_id))
        ).session

    def preview(self, session: pb.AiSession, proposal: dict) -> pb.ProposalSummary:
        started = time.perf_counter()
        try:
            return self.proposals.CreateProposal(
                pb.CreateProposalRequest(
                    proposal_json=json.dumps(proposal, ensure_ascii=False).encode(),
                    idempotency_key=f"generate:{session.session_id}:{session.last_seq}",
                ),
                metadata=self.metadata,
                timeout=12,
            ).proposal
        finally:
            stage = current_stage()
            if stage is not None:
                stage.add_core_commit(time.perf_counter() - started)

    def read_query(
        self,
        session: pb.AiSession,
        resource: str,
        expected_revision: int,
        plan: dict,
    ) -> pb.ExecuteReadQueryResponse:
        started = time.perf_counter()
        try:
            return self.queries.ExecuteReadQuery(
                pb.ExecuteReadQueryRequest(
                    resource=resource,
                    expected_revision=expected_revision,
                    session_id=session.session_id,
                    expected_seq=session.last_seq,
                    plan_json=json.dumps(plan, ensure_ascii=False).encode(),
                ),
                metadata=self.metadata,
                timeout=8,
            )
        finally:
            stage = current_stage()
            if stage is not None:
                stage.add_core_commit(time.perf_counter() - started)


_GRPC_LOCK = threading.Lock()
_GRPC_CHANNELS: dict[str, grpc.Channel] = {}
_ASYNC_GRPC_CHANNELS: dict[tuple[int, str], grpc.aio.Channel] = {}
_GW_ADDR_COUNTER = 0


def _next_model_gateway_addr(core_addr: str) -> str:
    """Resolve optional standalone ModelGatewayService gRPC target (supports comma-separated replicas)."""
    global _GW_ADDR_COUNTER
    raw = os.getenv("AI_MODEL_GATEWAY_GRPC_ADDR", "").strip()
    if not raw:
        return core_addr
    addrs = [item.strip() for item in raw.split(",") if item.strip()]
    if not addrs:
        return core_addr
    if len(addrs) == 1:
        return addrs[0]
    with _GRPC_LOCK:
        idx = _GW_ADDR_COUNTER % len(addrs)
        _GW_ADDR_COUNTER += 1
    return addrs[idx]

_ORIG_HTTP_HANDLE = httpx.HTTPTransport.handle_request
_ORIG_GW_COMPLETE = ModelGateway.complete
_ORIG_GW_CLASSIFY = ModelGateway.classify
_ORIG_CORE_RESOLVE = Core.resolve_model


def _use_async_io() -> bool:
    if not async_io_enabled():
        return False
    return (
        httpx.HTTPTransport.handle_request is _ORIG_HTTP_HANDLE
        and ModelGateway.complete is _ORIG_GW_COMPLETE
        and ModelGateway.classify is _ORIG_GW_CLASSIFY
        and Core.resolve_model is _ORIG_CORE_RESOLVE
    )


def _grpc_pool_enabled() -> bool:
    return (os.getenv("AI_GRPC_POOL_ENABLED") or "1").strip() not in ("0", "false", "False", "off")


_GRPC_CHANNEL_OPTIONS = (
    ("grpc.keepalive_time_ms", 30_000),
    ("grpc.keepalive_timeout_ms", 10_000),
    ("grpc.keepalive_permit_without_calls", 0),
    # M7-12: cap reconnect backoff so crashed Core/Gateway pods recover in <1s instead of up to 120s.
    ("grpc.initial_reconnect_backoff_ms", 100),
    ("grpc.min_reconnect_backoff_ms", 100),
    ("grpc.max_reconnect_backoff_ms", 1_000),
)


def get_shared_grpc_channel(addr: str) -> grpc.Channel:
    with _GRPC_LOCK:
        channel = _GRPC_CHANNELS.get(addr)
        if channel is None:
            channel = grpc.insecure_channel(addr, options=_GRPC_CHANNEL_OPTIONS)
            _GRPC_CHANNELS[addr] = channel
        return channel


def close_shared_grpc_channels() -> None:
    with _GRPC_LOCK:
        channels = list(_GRPC_CHANNELS.values())
        _GRPC_CHANNELS.clear()
    for ch in channels:
        ch.close()


def get_shared_async_grpc_channel(addr: str) -> grpc.aio.Channel:
    loop_id = id(asyncio.get_running_loop())
    key = (loop_id, addr)
    channel = _ASYNC_GRPC_CHANNELS.get(key)
    if channel is None:
        channel = grpc.aio.insecure_channel(addr, options=_GRPC_CHANNEL_OPTIONS)
        _ASYNC_GRPC_CHANNELS[key] = channel
    return channel


async def close_shared_async_grpc_channels() -> None:
    loop_id = id(asyncio.get_running_loop())
    keys = [k for k in list(_ASYNC_GRPC_CHANNELS.keys()) if k[0] == loop_id]
    channels = [_ASYNC_GRPC_CHANNELS.pop(k) for k in keys]
    for ch in channels:
        await ch.close()


class AsyncCore:
    def __init__(
        self,
        channel: grpc.aio.Channel,
        metadata: tuple,
        request_id: str = "",
        turn_deadline_ms: int = 0,
        turn_key: str = "",
        core_addr: str = "",
    ):
        self.sessions = rpc.AiSessionServiceStub(channel)
        self.registry = rpc.RegistryServiceStub(channel)
        self.models = rpc.ModelServiceStub(channel)
        self._default_model_gateway = rpc.ModelGatewayServiceStub(channel)
        self._core_addr = core_addr
        self.proposals = rpc.ProposalServiceStub(channel)
        self.queries = rpc.QueryServiceStub(channel)
        self.metadata = metadata
        self.request_id = request_id
        self.turn_deadline_ms = turn_deadline_ms
        self.turn_key = turn_key

    @property
    def model_gateway(self):
        if not self._core_addr:
            return self._default_model_gateway
        gw_addr = _next_model_gateway_addr(self._core_addr)
        if gw_addr == self._core_addr:
            return self._default_model_gateway
        return rpc.ModelGatewayServiceStub(get_shared_async_grpc_channel(gw_addr))

    async def call(self, method, request, *, phase: str = "prepare"):
        started = time.perf_counter()
        try:
            return await method(request, metadata=self.metadata, timeout=5)
        finally:
            stage = current_stage()
            if stage is not None:
                elapsed = time.perf_counter() - started
                if phase == "commit":
                    stage.add_core_commit(elapsed)
                else:
                    stage.add_core_prepare(elapsed)

    async def list_resources(self) -> dict[str, str]:
        response = await self.call(self.registry.ListResources, pb.ListResourcesRequest())
        return {item.resource: item.display_name for item in response.resources}

    async def resolve_model(self, model_id: str = "") -> pb.ResolveModelResponse:
        try:
            return await self.call(self.models.ResolveModel, pb.ResolveModelRequest(id=model_id))
        except grpc.RpcError as error:
            if error.code() in (grpc.StatusCode.UNAUTHENTICATED, grpc.StatusCode.PERMISSION_DENIED):
                raise
            raise Unavailable from None

    async def schemas(self, resource: str) -> ResourceSchemas:
        reply = await self.call(
            self.registry.GetResourceSchemas, pb.GetResourceSchemasRequest(resource=resource)
        )
        if reply.resource != resource:
            raise Unavailable
        val_started = time.perf_counter()
        try:
            return validate_resource(
                resource,
                reply.revision,
                reply.data_schema_json,
                reply.view_schema_json,
                reply.action_schema_json,
            )
        except ValueError:
            raise Unavailable from None
        finally:
            stage = current_stage()
            if stage is not None:
                stage.add_validate(time.perf_counter() - val_started)

    async def get(self, session_id: UUID) -> pb.AiSession:
        return (
            await self.call(
                self.sessions.GetSession, pb.GetSessionRequest(session_id=str(session_id))
            )
        ).session

    async def preview(self, session: pb.AiSession, proposal: dict) -> pb.ProposalSummary:
        started = time.perf_counter()
        try:
            return (
                await self.proposals.CreateProposal(
                    pb.CreateProposalRequest(
                        proposal_json=json.dumps(proposal, ensure_ascii=False).encode(),
                        idempotency_key=f"generate:{session.session_id}:{session.last_seq}",
                    ),
                    metadata=self.metadata,
                    timeout=12,
                )
            ).proposal
        finally:
            stage = current_stage()
            if stage is not None:
                stage.add_core_commit(time.perf_counter() - started)

    async def read_query(
        self,
        session: pb.AiSession,
        resource: str,
        expected_revision: int,
        plan: dict,
    ) -> pb.ExecuteReadQueryResponse:
        started = time.perf_counter()
        try:
            return await self.queries.ExecuteReadQuery(
                pb.ExecuteReadQueryRequest(
                    resource=resource,
                    expected_revision=expected_revision,
                    session_id=session.session_id,
                    expected_seq=session.last_seq,
                    plan_json=json.dumps(plan, ensure_ascii=False).encode(),
                ),
                metadata=self.metadata,
                timeout=8,
            )
        finally:
            stage = current_stage()
            if stage is not None:
                stage.add_core_commit(time.perf_counter() - started)


def _configured_gateway_sync(core: Core, *, task_type: int, stage: str, session_id: str = ""):
    mode = os.getenv("AI_ROUTER_MODE", "openai")
    if mode == "rules":
        return Rules()
    if mode != "openai":
        raise Unavailable
    if use_go_model_gateway():
        return GoModelGateway(
            core,
            task_type=task_type,
            stage=stage,
            session_id=session_id,
            turn_key=core.turn_key,
            turn_deadline_ms=core.turn_deadline_ms,
        )
    return configured_classifier(core.resolve_model)


async def _aconfigured_classifier(
    core: AsyncCore,
    *,
    task_type: int = pb.MODEL_TASK_TYPE_ROUTE,
    stage: str = "route",
    session_id: str = "",
):
    mode = os.getenv("AI_ROUTER_MODE", "openai")
    if mode == "rules":
        return Rules()
    if mode != "openai":
        raise Unavailable
    if use_go_model_gateway():
        return GoModelGateway(
            core,
            task_type=task_type,
            stage=stage,
            session_id=session_id,
            turn_key=core.turn_key,
            turn_deadline_ms=core.turn_deadline_ms,
        )
    resolved = await core.resolve_model()
    if not resolved.model.is_default or not resolved.model.enabled:
        raise Unavailable
    return ModelGateway(resolved)


def _parse_deadline_ms(raw: str) -> int:
    if not raw:
        return 0
    try:
        val = int(raw.strip())
    except ValueError:
        return 0
    if val < 100 or val > 180_000:
        return 0
    return val


def resolve_service_identity() -> tuple[str, str]:
    """Select the Core gRPC service identity and secret for the active gateway mode.

    G06 service-identity isolation: when AI_MODEL_GATEWAY=go and CORE_AI_GATEWAY_KEY
    is set, authenticate as "ai_gateway" (permanently forbidden from legacy ResolveModel)
    for every Core RPC including Copilot sessions, models, and synchronous XLSX exports.
    """
    service_name = "ai"
    key = os.getenv("CORE_AI_KEY", "")
    if use_go_model_gateway():
        gw_key = os.getenv("CORE_AI_GATEWAY_KEY", "")
        if gw_key:
            service_name = "ai_gateway"
            key = gw_key
    if not re.fullmatch("[0-9a-fA-F]{64}", key):
        raise Unavailable
    return service_name, key


def _validate_headers(
    authorization: str,
    x_request_id: str,
    x_turn_deadline_ms: str = "",
    x_turn_key: str = "",
) -> tuple[tuple, str, str, int, str]:
    if not re.fullmatch(r"Bearer [A-Za-z0-9._-]{1,4096}", authorization):
        raise HTTPException(401, "需要有效委托")
    service_name, key = resolve_service_identity()
    if not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", x_request_id):
        x_request_id = uuid4().hex
    safe_turn_key = x_turn_key if re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", x_turn_key) else ""
    metadata = (
        ("x-forma-service", service_name),
        ("x-forma-service-key", key),
        ("authorization", authorization),
        ("x-request-id", x_request_id),
    )
    addr = os.getenv("AI_CORE_GRPC_ADDR", "localhost:50051")
    return metadata, x_request_id, addr, _parse_deadline_ms(x_turn_deadline_ms), safe_turn_key


def connect(
    authorization: Annotated[str, Header()] = "",
    x_request_id: Annotated[str, Header()] = "",
    x_turn_deadline_ms: Annotated[str, Header()] = "",
    x_turn_key: Annotated[str, Header()] = "",
) -> Iterator[Core]:
    metadata, req_id, addr, deadline_ms, turn_key = _validate_headers(
        authorization, x_request_id, x_turn_deadline_ms, x_turn_key
    )
    try:
        if _grpc_pool_enabled():
            yield Core(
                get_shared_grpc_channel(addr),
                metadata,
                request_id=req_id,
                turn_deadline_ms=deadline_ms,
                turn_key=turn_key,
                core_addr=addr,
            )
        else:
            with grpc.insecure_channel(addr) as channel:
                yield Core(
                    channel,
                    metadata,
                    request_id=req_id,
                    turn_deadline_ms=deadline_ms,
                    turn_key=turn_key,
                    core_addr=addr,
                )
    except grpc.RpcError as error:
        raise HTTPException(
            ERRORS.get(error.code(), 503), "Core 请求未完成，请核对权限及当前版本"
        ) from None


async def aconnect(
    authorization: Annotated[str, Header()] = "",
    x_request_id: Annotated[str, Header()] = "",
    x_turn_deadline_ms: Annotated[str, Header()] = "",
    x_turn_key: Annotated[str, Header()] = "",
) -> AsyncIterator[tuple[tuple, str, str, int, str]]:
    metadata, req_id, addr, deadline_ms, turn_key = _validate_headers(
        authorization, x_request_id, x_turn_deadline_ms, x_turn_key
    )
    try:
        yield metadata, req_id, addr, deadline_ms, turn_key
    except grpc.RpcError as error:
        raise HTTPException(
            ERRORS.get(error.code(), 503), "Core 请求未完成，请核对权限及当前版本"
        ) from None


Client = Annotated[Core, Depends(connect)]
ConnInfo = Annotated[tuple[tuple, str, str, int, str], Depends(aconnect)]


def _sync_core_ctx(conn: tuple[tuple, str, str, int, str], fn):
    metadata, req_id, addr, deadline_ms, turn_key = conn
    if _grpc_pool_enabled():
        return fn(
            Core(
                get_shared_grpc_channel(addr),
                metadata,
                request_id=req_id,
                turn_deadline_ms=deadline_ms,
                turn_key=turn_key,
                core_addr=addr,
            )
        )
    with grpc.insecure_channel(addr) as channel:
        return fn(
            Core(
                channel,
                metadata,
                request_id=req_id,
                turn_deadline_ms=deadline_ms,
                turn_key=turn_key,
                core_addr=addr,
            )
        )


def _async_core_from(conn: tuple[tuple, str, str, int, str]) -> tuple[AsyncCore, grpc.aio.Channel | None]:
    metadata, req_id, addr, deadline_ms, turn_key = conn
    if _grpc_pool_enabled():
        return (
            AsyncCore(
                get_shared_async_grpc_channel(addr),
                metadata,
                request_id=req_id,
                turn_deadline_ms=deadline_ms,
                turn_key=turn_key,
                core_addr=addr,
            ),
            None,
        )
    ch = grpc.aio.insecure_channel(addr)
    return (
        AsyncCore(
            ch,
            metadata,
            request_id=req_id,
            turn_deadline_ms=deadline_ms,
            turn_key=turn_key,
            core_addr=addr,
        ),
        ch,
    )


@model_router.post("/{config_id}/test")
async def test_connection(config_id: UUID, conn: ConnInfo):
    if not _use_async_io():
        return await anyio.to_thread.run_sync(_sync_core_ctx, conn, lambda core: _test_connection_sync(config_id, core))
    core, owned_ch = _async_core_from(conn)
    try:
        with stage_scope(core.request_id, "model_test") as trace:
            if use_go_model_gateway():
                gw = GoModelGateway(
                    core,
                    task_type=pb.MODEL_TASK_TYPE_UNSPECIFIED,
                    stage="model_test",
                    turn_key=core.turn_key,
                    turn_deadline_ms=core.turn_deadline_ms,
                )
                await gw.aprobe_model(str(config_id))
                return {"ok": True}
            resolved = await core.resolve_model(str(config_id))
            trace.bind_model(resolved.model.id, resolved.model.version, resolved.model.model_id)
            report = pb.ReportModelTestRequest(id=str(config_id), version=resolved.model.version)
            gateway = ModelGateway(resolved)
            try:
                await gateway.acomplete("Respond with OK only.", "ping", probe=True)
                report.success = True
            finally:
                gateway.close()
                await core.call(core.models.ReportModelTest, report, phase="commit")
            return {"ok": True}
    finally:
        if owned_ch is not None:
            await owned_ch.close()


def _test_connection_sync(config_id: UUID, core: Core):
    with stage_scope(core.request_id, "model_test") as trace:
        if use_go_model_gateway():
            gw = GoModelGateway(
                core,
                task_type=pb.MODEL_TASK_TYPE_UNSPECIFIED,
                stage="model_test",
                turn_key=core.turn_key,
                turn_deadline_ms=core.turn_deadline_ms,
            )
            gw.probe_model(str(config_id))
            return {"ok": True}
        resolved = core.resolve_model(str(config_id))
        trace.bind_model(resolved.model.id, resolved.model.version, resolved.model.model_id)
        report = pb.ReportModelTestRequest(id=str(config_id), version=resolved.model.version)
        gateway = ModelGateway(resolved)
        try:
            gateway.complete("Respond with OK only.", "ping", probe=True)
            report.success = True
        finally:
            gateway.close()
            core.call(core.models.ReportModelTest, report, phase="commit")
        return {"ok": True}


def summary(session: pb.AiSession) -> dict:
    return {
        "session_id": session.session_id,
        "status": session.status,
        "expires_at": session.expires_at,
        "last_seq": session.last_seq,
        "last_resource": session.last_resource,
    }


@router.post("", status_code=201)
async def create(conn: ConnInfo):
    if not _use_async_io():
        return await anyio.to_thread.run_sync(
            _sync_core_ctx,
            conn,
            lambda core: summary(core.call(core.sessions.CreateSession, pb.CreateSessionRequest()).session),
        )
    core, owned_ch = _async_core_from(conn)
    try:
        return summary((await core.call(core.sessions.CreateSession, pb.CreateSessionRequest())).session)
    finally:
        if owned_ch is not None:
            await owned_ch.close()


@router.get("/{session_id}")
async def get(session_id: UUID, conn: ConnInfo):
    if not _use_async_io():
        return await anyio.to_thread.run_sync(_sync_core_ctx, conn, lambda core: summary(core.get(session_id)))
    core, owned_ch = _async_core_from(conn)
    try:
        return summary(await core.get(session_id))
    finally:
        if owned_ch is not None:
            await owned_ch.close()


@router.post("/{session_id}/close")
async def close(session_id: UUID, conn: ConnInfo):
    if not _use_async_io():
        return await anyio.to_thread.run_sync(
            _sync_core_ctx,
            conn,
            lambda core: summary(
                core.call(
                    core.sessions.CloseSession, pb.CloseSessionRequest(session_id=str(session_id))
                ).session
            ),
        )
    core, owned_ch = _async_core_from(conn)
    try:
        return summary(
            (
                await core.call(
                    core.sessions.CloseSession, pb.CloseSessionRequest(session_id=str(session_id))
                )
            ).session
        )
    finally:
        if owned_ch is not None:
            await owned_ch.close()


def _sse(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, separators=(',', ':'))}\n\n"


@router.post("/{session_id}/route/stream")
async def classify_stream(session_id: UUID, turn: Turn, request: Request, conn: ConnInfo):
    """Controlled streaming route endpoint (M7-04 / G05).

    Streams sanitized plain-text clarify deltas incrementally while buffering all
    structured JSON intents (query/change/refuse) until full validation and
    atomic AppendTurn completion.
    """
    core, owned_ch = _async_core_from(conn)
    try:
        session = await core.get(session_id)
    except grpc.RpcError as error:
        if owned_ch is not None:
            await owned_ch.close()
        raise HTTPException(
            ERRORS.get(error.code(), 503), "Core 请求未完成，请核对权限及当前版本"
        ) from None
    if session.can_generate or session.can_query:
        if owned_ch is not None:
            await owned_ch.close()
        raise HTTPException(403, "需要路由委托")
    if session.status != "open" or session.last_seq != turn.expected_seq:
        if owned_ch is not None:
            await owned_ch.close()
        raise HTTPException(409, "会话已关闭或已更新")
    try:
        classifier = await _aconfigured_classifier(
            core,
            task_type=pb.MODEL_TASK_TYPE_ROUTE,
            stage="route",
            session_id=str(session_id),
        )
    except Exception:
        if owned_ch is not None:
            await owned_ch.close()
        raise

    history = [item.model_dump() for item in turn.history]

    async def event_gen() -> AsyncIterator[str]:
        try:
            with stage_scope(core.request_id, "route", session_id=str(session_id)) as trace:
                trace.stream_text = True
                if _is_model_gateway(classifier) and classifier.config_id:
                    trace.bind_model(classifier.config_id, classifier.version, classifier.model)
                text = turn.question.strip().casefold()
                result: Result | None = None
                if ADMIN_GUIDE.search(text) or ADMIN_CONFIRM.match(text):
                    result = Result("refuse", guide=ADMIN_GUIDE_MESSAGE)
                elif DENIED.search(text) or ("导出" in text and not EXPORT_CHANGE.search(text)):
                    result = Result("refuse")
                elif _is_model_gateway(classifier):
                    if route_fastpath_enabled():
                        resources = await core.list_resources()
                        planned = _local_fastpath_plan(text, resources, can_propose=session.can_propose)
                        if planned is not None:
                            p_intent, p_res = planned
                            trace.route_fastpath = True
                            if p_intent == "refuse":
                                result = Result("refuse")
                            elif p_res:
                                snap = await core.schemas(p_res)
                                if _check_sensitive_denied(text, snap):
                                    result = Result("refuse")
                                else:
                                    result = Result(p_intent, p_res, snap.revision)
                            else:
                                result = Result(p_intent, "", 0)

                    if result is None:
                        system_context, snapshots, resources = await abuild_system_context(
                            core, can_propose=session.can_propose
                        )
                        direct_targets = [
                            key for key, label in resources.items() if matches(text, key, label)
                        ]
                        if len(direct_targets) == 1 and _check_sensitive_denied(
                            text, snapshots[direct_targets[0]]
                        ):
                            result = Result("refuse")
                        else:
                            body: dict = {
                                "question": scrub_text(turn.question, max_len=2000),
                                "lastResource": session.last_resource,
                                "canPropose": session.can_propose,
                                "system": system_context,
                            }
                            cleaned_history = sanitize_history(history)
                            if cleaned_history:
                                body["history"] = cleaned_history
                            cleaned_summary = (
                                scrub_text(turn.context_summary, max_len=1600)
                                if turn.context_summary
                                else ""
                            )
                            if cleaned_summary:
                                body["earlierSummary"] = cleaned_summary
                            payload_str = json.dumps(body, ensure_ascii=False)
                            stream_filter = SafeClarifyStreamFilter()
                            seq = 0
                            async for raw_chunk in classifier.astream_complete(
                                UNDERSTAND_PROMPT,
                                payload_str,
                                generation_timeout=max(classifier.timeout, 25),
                            ):
                                if await request.is_disconnected():
                                    trace.outcome = "cancelled"
                                    trace.error_code = "cancelled"
                                    return
                                delta = stream_filter.feed(raw_chunk)
                                if delta:
                                    seq += 1
                                    yield _sse("text_delta", {"seq": seq, "delta": delta})
                            if await request.is_disconnected():
                                trace.outcome = "cancelled"
                                trace.error_code = "cancelled"
                                return
                            decision = classifier._parse_understand_raw(stream_filter.full_text)
                            d_intent = decision.intent
                            d_res = decision.resource if decision.resource in snapshots else ""
                            d_reply = decision.reply
                            if d_intent == "refuse":
                                result = Result("refuse", guide=d_reply)
                            elif d_intent == "clarify":
                                result = Result("clarify", guide=d_reply)
                            elif d_intent == "change" and not session.can_propose:
                                result = Result(
                                    "refuse",
                                    guide="当前账号没有结构变更提案权限，仅支持只读查询与问答。",
                                )
                            elif d_intent == "query" and not d_res:
                                if UNKNOWN.search(text) and not re.search("这张表|这个表|该表", text):
                                    result = Result("refuse")
                                else:
                                    result = Result("clarify", guide=d_reply)
                            else:
                                rev = 0
                                if d_res:
                                    snap = snapshots[d_res]
                                    rev = snap.revision
                                    if _check_sensitive_denied(text, snap):
                                        result = Result("refuse")
                                if result is None:
                                    result = Result(d_intent, d_res, rev)
                else:
                    result = await aroute(
                        turn.question,
                        core,
                        classifier,
                        last_resource=session.last_resource,
                        can_propose=session.can_propose,
                        history=history,
                        context_summary=turn.context_summary,
                        intelligent=False,
                    )

                updated = (
                    await core.call(
                        core.sessions.AppendTurn,
                        pb.AppendTurnRequest(
                            session_id=str(session_id),
                            expected_seq=turn.expected_seq,
                            intent=result.intent,
                            resource=result.resource,
                        ),
                        phase="commit",
                    )
                ).session
                trace.intent = result.intent
                trace.resource = result.resource
                trace.revision = result.revision
                if result.intent in ("clarify", "refuse"):
                    trace.outcome = result.intent
                yield _sse(
                    "result",
                    {
                        "session": summary(updated),
                        "intent": result.intent,
                        "resource": result.resource,
                        "revision": result.revision,
                        "message": result.message,
                    },
                )
        except Unavailable as exc:
            yield _sse("error", {"status": _unavailable_http_status(exc), "detail": "AI 不可用"})
        except grpc.RpcError as error:
            yield _sse(
                "error",
                {"status": ERRORS.get(error.code(), 503), "detail": "Core 请求未完成，请核对权限及当前版本"},
            )
        finally:
            if _is_model_gateway(classifier):
                classifier.close()
            if owned_ch is not None:
                await owned_ch.close()

    return StreamingResponse(
        event_gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@router.post("/{session_id}/route")
async def classify(session_id: UUID, turn: Turn, conn: ConnInfo):
    if not _use_async_io():
        return await anyio.to_thread.run_sync(_sync_core_ctx, conn, lambda core: _classify_sync(session_id, turn, core))
    core, owned_ch = _async_core_from(conn)
    try:
        with stage_scope(core.request_id, "route", session_id=str(session_id)) as trace:
            session = await core.get(session_id)
            if session.can_generate or session.can_query:
                raise HTTPException(403, "需要路由委托")
            if session.status != "open" or session.last_seq != turn.expected_seq:
                raise HTTPException(409, "会话已关闭或已更新")
            classifier = await _aconfigured_classifier(
                core,
                task_type=pb.MODEL_TASK_TYPE_ROUTE,
                stage="route",
                session_id=str(session_id),
            )
            if _is_model_gateway(classifier) and classifier.config_id:
                trace.bind_model(classifier.config_id, classifier.version, classifier.model)
            history = [item.model_dump() for item in turn.history]
            try:
                result = await aroute(
                    turn.question,
                    core,
                    classifier,
                    last_resource=session.last_resource,
                    can_propose=session.can_propose,
                    history=history,
                    context_summary=turn.context_summary,
                    intelligent=True,
                )
            finally:
                if _is_model_gateway(classifier):
                    classifier.close()
            updated = (
                await core.call(
                    core.sessions.AppendTurn,
                    pb.AppendTurnRequest(
                        session_id=str(session_id),
                        expected_seq=turn.expected_seq,
                        intent=result.intent,
                        resource=result.resource,
                    ),
                    phase="commit",
                )
            ).session
            trace.intent = result.intent
            trace.resource = result.resource
            trace.revision = result.revision
            if result.intent in ("clarify", "refuse"):
                trace.outcome = result.intent
            return {
                "session": summary(updated),
                "intent": result.intent,
                "resource": result.resource,
                "revision": result.revision,
                "message": result.message,
            }
    finally:
        if owned_ch is not None:
            await owned_ch.close()


def _classify_sync(session_id: UUID, turn: Turn, core: Core):
    with stage_scope(core.request_id, "route", session_id=str(session_id)) as trace:
        session = core.get(session_id)
        if session.can_generate or session.can_query:
            raise HTTPException(403, "需要路由委托")
        if session.status != "open" or session.last_seq != turn.expected_seq:
            raise HTTPException(409, "会话已关闭或已更新")
        classifier = _configured_gateway_sync(
            core,
            task_type=pb.MODEL_TASK_TYPE_ROUTE,
            stage="route",
            session_id=str(session_id),
        )
        if _is_model_gateway(classifier) and classifier.config_id:
            trace.bind_model(classifier.config_id, classifier.version, classifier.model)
        history = [item.model_dump() for item in turn.history]
        try:
            result = route(
                turn.question,
                core,
                classifier,
                last_resource=session.last_resource,
                can_propose=session.can_propose,
                history=history,
                context_summary=turn.context_summary,
                intelligent=True,
            )
        finally:
            if _is_model_gateway(classifier):
                classifier.close()
        updated = core.call(
            core.sessions.AppendTurn,
            pb.AppendTurnRequest(
                session_id=str(session_id),
                expected_seq=turn.expected_seq,
                intent=result.intent,
                resource=result.resource,
            ),
            phase="commit",
        ).session
        trace.intent = result.intent
        trace.resource = result.resource
        trace.revision = result.revision
        if result.intent in ("clarify", "refuse"):
            trace.outcome = result.intent
        return {
            "session": summary(updated),
            "intent": result.intent,
            "resource": result.resource,
            "revision": result.revision,
            "message": result.message,
        }


@router.post("/{session_id}/generate")
async def generate_change(session_id: UUID, turn: Change, conn: ConnInfo):
    if not _use_async_io():
        return await anyio.to_thread.run_sync(
            _sync_core_ctx, conn, lambda core: _generate_change_sync(session_id, turn, core)
        )
    core, owned_ch = _async_core_from(conn)
    try:
        with stage_scope(core.request_id, "generate", session_id=str(session_id)) as trace:
            deadline = time.monotonic() + (
                min(75.0, core.turn_deadline_ms / 1000.0) if core.turn_deadline_ms > 0 else 75.0
            )
            session = await core.get(session_id)
            if not session.can_generate:
                raise HTTPException(403, "需要生成委托")
            if (
                session.status != "open"
                or session.last_seq != turn.expected_seq
                or session.last_intent != "change"
                or bool(session.last_resource) != bool(turn.base_revision)
                or (turn.base_revision and turn.resource != session.last_resource)
            ):
                raise HTTPException(409, "变更目标或会话已更新，请重新路由")
            if DENIED.search(turn.question) or turn.resource.startswith(("sys_", "pg_")):
                raise HTTPException(403, "请求超出支持范围")
            snapshot = await core.schemas(turn.resource) if turn.base_revision else None
            if snapshot and snapshot.revision != turn.base_revision:
                raise HTTPException(409, "资源已更新，请重新路由")
            classifier = await _aconfigured_classifier(
                core,
                task_type=pb.MODEL_TASK_TYPE_GENERATE,
                stage="generate",
                session_id=str(session_id),
            )
            if not _is_model_gateway(classifier):
                raise Unavailable
            if classifier.config_id:
                trace.bind_model(classifier.config_id, classifier.version, classifier.model)
            history = [item.model_dump() for item in turn.history]
            try:
                out = await agenerate(
                    classifier,
                    turn.question,
                    turn.resource,
                    snapshot,
                    lambda proposal: core.preview(session, proposal),
                    deadline,
                    history=history,
                    context_summary=turn.context_summary,
                )
                trace.intent = str(out.get("intent") or "")
                trace.resource = str(out.get("resource") or turn.resource)
                trace.revision = int(out.get("base_revision", turn.base_revision) or 0)
                if trace.intent == "clarify":
                    trace.outcome = "clarify"
                return out
            finally:
                classifier.close()
    finally:
        if owned_ch is not None:
            await owned_ch.close()


def _generate_change_sync(session_id: UUID, turn: Change, core: Core):
    with stage_scope(core.request_id, "generate", session_id=str(session_id)) as trace:
        deadline = time.monotonic() + (
            min(75.0, core.turn_deadline_ms / 1000.0) if core.turn_deadline_ms > 0 else 75.0
        )
        session = core.get(session_id)
        if not session.can_generate:
            raise HTTPException(403, "需要生成委托")
        if (
            session.status != "open"
            or session.last_seq != turn.expected_seq
            or session.last_intent != "change"
            or bool(session.last_resource) != bool(turn.base_revision)
            or (turn.base_revision and turn.resource != session.last_resource)
        ):
            raise HTTPException(409, "变更目标或会话已更新，请重新路由")
        if DENIED.search(turn.question) or turn.resource.startswith(("sys_", "pg_")):
            raise HTTPException(403, "请求超出支持范围")
        snapshot = core.schemas(turn.resource) if turn.base_revision else None
        if snapshot and snapshot.revision != turn.base_revision:
            raise HTTPException(409, "资源已更新，请重新路由")
        classifier = _configured_gateway_sync(
            core,
            task_type=pb.MODEL_TASK_TYPE_GENERATE,
            stage="generate",
            session_id=str(session_id),
        )
        if not _is_model_gateway(classifier):
            raise Unavailable
        if classifier.config_id:
            trace.bind_model(classifier.config_id, classifier.version, classifier.model)
        history = [item.model_dump() for item in turn.history]
        try:
            out = generate(
                classifier,
                turn.question,
                turn.resource,
                snapshot,
                lambda proposal: core.preview(session, proposal),
                deadline,
                history=history,
                context_summary=turn.context_summary,
            )
            trace.intent = str(out.get("intent") or "")
            trace.resource = str(out.get("resource") or turn.resource)
            trace.revision = int(out.get("base_revision", turn.base_revision) or 0)
            if trace.intent == "clarify":
                trace.outcome = "clarify"
            return out
        finally:
            classifier.close()


@router.post("/{session_id}/query")
async def run_query(session_id: UUID, turn: QueryTurn, conn: ConnInfo):
    if not _use_async_io():
        return await anyio.to_thread.run_sync(
            _sync_core_ctx, conn, lambda core: _run_query_sync(session_id, turn, core)
        )
    core, owned_ch = _async_core_from(conn)
    try:
        with stage_scope(core.request_id, "query", session_id=str(session_id)) as trace:
            deadline = time.monotonic() + (
                min(50.0, core.turn_deadline_ms / 1000.0) if core.turn_deadline_ms > 0 else 50.0
            )
            session = await core.get(session_id)
            if not session.can_query:
                raise HTTPException(403, "需要只读查询委托")
            if (
                session.status != "open"
                or session.last_seq != turn.expected_seq
                or session.last_intent != "query"
                or session.last_resource != turn.resource
            ):
                raise HTTPException(409, "查询目标或会话已更新，请重新路由")
            if DENIED.search(turn.question) or turn.resource.startswith(("sys_", "pg_")):
                raise HTTPException(403, "请求超出支持范围")
            snapshot = await core.schemas(turn.resource)
            if snapshot.revision != turn.expected_revision:
                raise HTTPException(409, "资源已更新，请重新路由")
            visible = {v.casefold() for f in snapshot.data.fields for v in (f.name, f.label)}
            for pattern, names in SENSITIVE:
                if pattern.search(turn.question) and not names.intersection(visible):
                    raise HTTPException(403, "请求超出当前字段权限")
            classifier = await _aconfigured_classifier(
                core,
                task_type=pb.MODEL_TASK_TYPE_QUERY,
                stage="query",
                session_id=str(session_id),
            )
            if not _is_model_gateway(classifier):
                raise Unavailable
            if classifier.config_id:
                trace.bind_model(classifier.config_id, classifier.version, classifier.model)
            history = [item.model_dump() for item in turn.history]
            try:
                out = await aanswer_query(
                    classifier,
                    turn.question,
                    snapshot,
                    lambda plan: core.read_query(session, turn.resource, turn.expected_revision, plan),
                    deadline,
                    history=history,
                    context_summary=turn.context_summary,
                )
                trace.intent = str(out.get("intent") or "")
                trace.resource = str(out.get("resource") or turn.resource)
                trace.revision = int(out.get("revision", turn.expected_revision) or 0)
                if trace.intent == "clarify":
                    trace.outcome = "clarify"
                return out
            finally:
                classifier.close()
    finally:
        if owned_ch is not None:
            await owned_ch.close()


def _run_query_sync(session_id: UUID, turn: QueryTurn, core: Core):
    with stage_scope(core.request_id, "query", session_id=str(session_id)) as trace:
        deadline = time.monotonic() + (
            min(50.0, core.turn_deadline_ms / 1000.0) if core.turn_deadline_ms > 0 else 50.0
        )
        session = core.get(session_id)
        if not session.can_query:
            raise HTTPException(403, "需要只读查询委托")
        if (
            session.status != "open"
            or session.last_seq != turn.expected_seq
            or session.last_intent != "query"
            or session.last_resource != turn.resource
        ):
            raise HTTPException(409, "查询目标或会话已更新，请重新路由")
        if DENIED.search(turn.question) or turn.resource.startswith(("sys_", "pg_")):
            raise HTTPException(403, "请求超出支持范围")
        snapshot = core.schemas(turn.resource)
        if snapshot.revision != turn.expected_revision:
            raise HTTPException(409, "资源已更新，请重新路由")
        visible = {v.casefold() for f in snapshot.data.fields for v in (f.name, f.label)}
        for pattern, names in SENSITIVE:
            if pattern.search(turn.question) and not names.intersection(visible):
                raise HTTPException(403, "请求超出当前字段权限")
        classifier = _configured_gateway_sync(
            core,
            task_type=pb.MODEL_TASK_TYPE_QUERY,
            stage="query",
            session_id=str(session_id),
        )
        if not _is_model_gateway(classifier):
            raise Unavailable
        if classifier.config_id:
            trace.bind_model(classifier.config_id, classifier.version, classifier.model)
        history = [item.model_dump() for item in turn.history]
        try:
            out = answer_query(
                classifier,
                turn.question,
                snapshot,
                lambda plan: core.read_query(session, turn.resource, turn.expected_revision, plan),
                deadline,
                history=history,
                context_summary=turn.context_summary,
            )
            trace.intent = str(out.get("intent") or "")
            trace.resource = str(out.get("resource") or turn.resource)
            trace.revision = int(out.get("revision", turn.expected_revision) or 0)
            if trace.intent == "clarify":
                trace.outcome = "clarify"
            return out
        finally:
            classifier.close()
