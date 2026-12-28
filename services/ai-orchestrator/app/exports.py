"""Internal HTTP boundary for synchronous bounded XLSX exports."""

from __future__ import annotations

import os
import re
from typing import Annotated, Literal
from urllib.parse import quote
from uuid import uuid4

import grpc
from fastapi import APIRouter, Header, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from app.agents.gateway import Unavailable
from app.data_worker import ExportStreamError, build_xlsx_from_stream, iter_file_and_cleanup
from app.sessions import (
    _grpc_pool_enabled,
    get_shared_grpc_channel,
    resolve_service_identity,
)
from forma.v1 import core_pb2 as pb
from forma.v1 import core_pb2_grpc as rpc

export_router = APIRouter(prefix="/internal/ai/exports", default_response_class=JSONResponse)

XLSX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

EXPORT_ERRORS = {
    grpc.StatusCode.INVALID_ARGUMENT: (400, "INVALID_ARGUMENT", "导出筛选或排序参数无效"),
    grpc.StatusCode.UNAUTHENTICATED: (401, "UNAUTHENTICATED", "需要有效导出委托"),
    grpc.StatusCode.PERMISSION_DENIED: (403, "PERMISSION_DENIED", "没有导出权限"),
    grpc.StatusCode.NOT_FOUND: (404, "NOT_FOUND", "导出动作或资源不存在"),
    grpc.StatusCode.ABORTED: (409, "ABORTED", "资源版本已变更，请刷新后重试"),
    grpc.StatusCode.FAILED_PRECONDITION: (409, "FAILED_PRECONDITION", "当前状态不允许导出"),
    grpc.StatusCode.DEADLINE_EXCEEDED: (504, "DEADLINE_EXCEEDED", "导出超时，请缩小筛选范围后重试"),
    grpc.StatusCode.CANCELLED: (408, "CANCELLED", "导出已取消"),
}


class ExportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    resource: str = Field(pattern=r"^[a-z][a-z0-9_]{1,62}$")
    action_id: str = Field(pattern=r"^[a-z][a-z0-9_-]{1,50}$")
    expected_revision: int = Field(ge=1, le=2**31 - 1)
    sort_field: str = Field(default="", pattern=r"^([a-z][a-z0-9_]{1,62})?$")
    sort_dir: Literal["", "asc", "desc"] = ""
    filters_json: str = Field(default="[]", max_length=65536)


def _content_disposition(resource: str, action_id: str) -> str:
    ascii_name = f"{resource}-{action_id}.xlsx"
    encoded = quote(ascii_name, safe="")
    return f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{encoded}'


@export_router.post("/xlsx")
def export_xlsx(
    body: ExportRequest,
    authorization: Annotated[str, Header()] = "",
    x_request_id: Annotated[str, Header()] = "",
):
    if not re.fullmatch(r"Bearer [A-Za-z0-9._-]{1,4096}", authorization):
        raise HTTPException(401, "需要有效导出委托")
    service_name, key = resolve_service_identity()
    if not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", x_request_id):
        x_request_id = uuid4().hex
    metadata = (
        ("x-forma-service", service_name),
        ("x-forma-service-key", key),
        ("authorization", authorization),
        ("x-request-id", x_request_id),
    )

    addr = os.getenv("AI_CORE_GRPC_ADDR", "localhost:50051")
    req = pb.StreamExportRequest(
        resource=body.resource,
        action_id=body.action_id,
        expected_revision=body.expected_revision,
        sort_field=body.sort_field,
        sort_dir=body.sort_dir,
        filters_json=body.filters_json.encode("utf-8"),
    )

    def _run_export(channel: grpc.Channel):
        stub = rpc.ExportServiceStub(channel)
        stream = stub.StreamExport(req, metadata=metadata, timeout=25)
        try:
            return build_xlsx_from_stream(stream)
        except BaseException:
            stream.cancel()
            raise

    try:
        if _grpc_pool_enabled():
            path, header, written = _run_export(get_shared_grpc_channel(addr))
        else:
            with grpc.insecure_channel(addr) as channel:
                path, header, written = _run_export(channel)
    except grpc.RpcError as exc:
        if (
            exc.code() == grpc.StatusCode.FAILED_PRECONDITION
            and exc.details() == "export row limit exceeded"
        ):
            return JSONResponse(
                {
                    "code": "EXPORT_LIMIT_EXCEEDED",
                    "detail": "导出行数超过上限（5000 行），请缩小筛选范围后重试",
                },
                status_code=422,
            )
        status_code, code, message = EXPORT_ERRORS.get(
            exc.code(), (503, "UNAVAILABLE", "导出服务暂不可用")
        )
        return JSONResponse({"code": code, "detail": message}, status_code=status_code)
    except ExportStreamError:
        return JSONResponse({"code": "EXPORT_FAILED", "detail": "导出文件生成失败"}, status_code=502)

    return StreamingResponse(
        iter_file_and_cleanup(path),
        media_type=XLSX_MEDIA_TYPE,
        headers={
            "Content-Disposition": _content_disposition(header.resource, header.action_id),
            "X-Export-Row-Count": str(written),
            "X-Request-Id": x_request_id,
            "Cache-Control": "no-store",
        },
    )
