"""Internal HTTP boundary. Core authenticates the caller's short-lived delegation."""

import json
import os
import re
import time
from collections.abc import Iterator
from typing import Annotated, Literal
from uuid import UUID, uuid4

import grpc
from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from app.agents.gateway import ModelGateway, Unavailable, configured_classifier
from app.agents.generation import generate
from app.agents.router import DENIED, SENSITIVE, route
from app.contracts import ResourceSchemas, validate_resource
from app.text2sql import answer_query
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
    grpc.StatusCode.DEADLINE_EXCEEDED: 504,
}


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
    def __init__(self, channel: grpc.Channel, metadata: tuple):
        self.sessions = rpc.AiSessionServiceStub(channel)
        self.registry = rpc.RegistryServiceStub(channel)
        self.models = rpc.ModelServiceStub(channel)
        self.proposals = rpc.ProposalServiceStub(channel)
        self.queries = rpc.QueryServiceStub(channel)
        self.metadata = metadata

    def call(self, method, request):
        return method(request, metadata=self.metadata, timeout=5)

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

    def get(self, session_id: UUID) -> pb.AiSession:
        return self.call(
            self.sessions.GetSession, pb.GetSessionRequest(session_id=str(session_id))
        ).session

    def preview(self, session: pb.AiSession, proposal: dict) -> pb.ProposalSummary:
        return self.proposals.CreateProposal(
            pb.CreateProposalRequest(
                proposal_json=json.dumps(proposal, ensure_ascii=False).encode(),
                idempotency_key=f"generate:{session.session_id}:{session.last_seq}",
            ),
            metadata=self.metadata,
            timeout=12,
        ).proposal

    def read_query(
        self,
        session: pb.AiSession,
        resource: str,
        expected_revision: int,
        plan: dict,
    ) -> pb.ExecuteReadQueryResponse:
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


def connect(
    authorization: Annotated[str, Header()] = "",
    x_request_id: Annotated[str, Header()] = "",
) -> Iterator[Core]:
    if not re.fullmatch(r"Bearer [A-Za-z0-9._-]{1,4096}", authorization):
        raise HTTPException(401, "需要有效委托")
    key = os.getenv("CORE_AI_KEY", "")
    if not re.fullmatch("[0-9a-fA-F]{64}", key):
        raise Unavailable
    if not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", x_request_id):
        x_request_id = uuid4().hex
    metadata = (
        ("x-forma-service", "ai"),
        ("x-forma-service-key", key),
        ("authorization", authorization),
        ("x-request-id", x_request_id),
    )
    try:
        with grpc.insecure_channel(os.getenv("AI_CORE_GRPC_ADDR", "localhost:50051")) as channel:
            yield Core(channel, metadata)
    except grpc.RpcError as error:
        raise HTTPException(
            ERRORS.get(error.code(), 503), "Core 请求未完成，请核对权限及当前版本"
        ) from None


Client = Annotated[Core, Depends(connect)]


@model_router.post("/{config_id}/test")
def test_connection(config_id: UUID, core: Client):
    resolved = core.resolve_model(str(config_id))
    report = pb.ReportModelTestRequest(id=str(config_id), version=resolved.model.version)
    try:
        ModelGateway(resolved).complete("Respond with OK only.", "ping", probe=True)
        report.success = True
    finally:
        core.call(core.models.ReportModelTest, report)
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
def create(core: Client):
    return summary(core.call(core.sessions.CreateSession, pb.CreateSessionRequest()).session)


@router.get("/{session_id}")
def get(session_id: UUID, core: Client):
    return summary(core.get(session_id))


@router.post("/{session_id}/close")
def close(session_id: UUID, core: Client):
    return summary(
        core.call(
            core.sessions.CloseSession, pb.CloseSessionRequest(session_id=str(session_id))
        ).session
    )


@router.post("/{session_id}/route")
def classify(session_id: UUID, turn: Turn, core: Client):
    session = core.get(session_id)
    if session.can_generate or session.can_query:
        raise HTTPException(403, "需要路由委托")
    if session.status != "open" or session.last_seq != turn.expected_seq:
        raise HTTPException(409, "会话已关闭或已更新")
    classifier = configured_classifier(core.resolve_model)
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
        if isinstance(classifier, ModelGateway):
            classifier.close()
    # Recheck ownership, grants, expiry and sequence atomically after classification.
    updated = core.call(
        core.sessions.AppendTurn,
        pb.AppendTurnRequest(
            session_id=str(session_id),
            expected_seq=turn.expected_seq,
            intent=result.intent,
            resource=result.resource,
        ),
    ).session
    return {
        "session": summary(updated),
        "intent": result.intent,
        "resource": result.resource,
        "revision": result.revision,
        "message": result.message,
    }


@router.post("/{session_id}/generate")
def generate_change(session_id: UUID, turn: Change, core: Client):
    deadline = time.monotonic() + 75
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
    classifier = configured_classifier(core.resolve_model)
    if not isinstance(classifier, ModelGateway):
        raise Unavailable
    history = [item.model_dump() for item in turn.history]
    try:
        return generate(
            classifier,
            turn.question,
            turn.resource,
            snapshot,
            lambda proposal: core.preview(session, proposal),
            deadline,
            history=history,
            context_summary=turn.context_summary,
        )
    finally:
        classifier.close()


@router.post("/{session_id}/query")
def run_query(session_id: UUID, turn: QueryTurn, core: Client):
    deadline = time.monotonic() + 50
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
    classifier = configured_classifier(core.resolve_model)
    if not isinstance(classifier, ModelGateway):
        raise Unavailable
    history = [item.model_dump() for item in turn.history]
    try:
        return answer_query(
            classifier,
            turn.question,
            snapshot,
            lambda plan: core.read_query(session, turn.resource, turn.expected_revision, plan),
            deadline,
            history=history,
            context_summary=turn.context_summary,
        )
    finally:
        classifier.close()
