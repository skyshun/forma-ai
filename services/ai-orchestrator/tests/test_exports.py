"""Unit tests for M3-4 streaming XLSX export worker, literal cells, limits, and cleanup."""

from __future__ import annotations

import io
import json
import zipfile

import openpyxl
import pytest

from app.agents.drafts import build_proposal
from app.contracts import validate_resource
from app.data_worker import ExportStreamError, build_xlsx_from_stream, iter_file_and_cleanup
from forma.v1 import core_pb2 as pb


def _header(max_rows: int = 5000, total_rows: int = 0) -> pb.StreamExportResponse:
    return pb.StreamExportResponse(
        header=pb.ExportHeader(
            resource="customers",
            display_name="客户管理",
            action_id="export_excel",
            revision=2,
            max_rows=max_rows,
            total_rows=total_rows,
            columns=[
                pb.ExportColumn(key="full_name", label="客户姓名", type="text"),
                pb.ExportColumn(key="phone", label="手机号", type="text"),
                pb.ExportColumn(key="company", label="所属公司", type="text"),
                pb.ExportColumn(
                    key="status",
                    label="客户状态",
                    type="enum",
                    enum_labels={"active": "已成交", "lead": "潜在客户"},
                ),
                pb.ExportColumn(key="amount", label="金额", type="decimal"),
                pb.ExportColumn(key="age", label="年龄", type="integer"),
                pb.ExportColumn(key="vip", label="重点客户", type="boolean"),
            ],
        )
    )


def _rows_chunk(rows: list[dict]) -> pb.StreamExportResponse:
    return pb.StreamExportResponse(rows_json=json.dumps(rows, ensure_ascii=False).encode("utf-8"))


def test_empty_set_writes_chinese_headers_only_and_cleans_up(tmp_path):
    path, header, written = build_xlsx_from_stream([_header(total_rows=0)], tmp_dir=tmp_path)
    assert header.resource == "customers" and written == 0
    assert path.exists()

    raw = b"".join(iter_file_and_cleanup(path))
    assert not path.exists()
    assert list(tmp_path.glob("*")) == []

    wb = openpyxl.load_workbook(io.BytesIO(raw), data_only=False)
    ws = wb.active
    assert ws.title == "客户管理"
    assert ws.max_row == 1
    assert [ws.cell(1, i).value for i in range(1, 8)] == [
        "客户姓名",
        "手机号",
        "所属公司",
        "客户状态",
        "金额",
        "年龄",
        "重点客户",
    ]


def test_formula_like_text_and_types_remain_literal_strings(tmp_path):
    rows = [
        {
            "full_name": "=SUM(A1:A2)",
            "phone": "+13900000001",
            "company": "-2+3\x00\x0b@cmd",
            "status": "active",
            "amount": "1200.50",
            "age": 32,
            "vip": True,
        },
        {
            "full_name": "\t=1+1",
            "phone": "@SUM(1,2)",
            "company": None,
            "status": "lead",
            "amount": "0.00",
            "age": 0,
            "vip": False,
        },
    ]
    path, _, written = build_xlsx_from_stream(
        [_header(total_rows=2), _rows_chunk(rows)], tmp_dir=tmp_path
    )
    assert written == 2
    raw = b"".join(iter_file_and_cleanup(path))
    assert list(tmp_path.glob("*")) == []

    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        xml = zf.read("xl/worksheets/sheet1.xml").decode("utf-8")
        assert "<f>" not in xml and "<f " not in xml

    wb = openpyxl.load_workbook(io.BytesIO(raw), data_only=False)
    ws = wb.active
    assert ws.max_row == 3
    assert ws.cell(2, 1).value == "=SUM(A1:A2)" and ws.cell(2, 1).data_type == "s"
    assert ws.cell(2, 2).value == "+13900000001" and ws.cell(2, 2).data_type == "s"
    assert ws.cell(2, 3).value == "-2+3@cmd" and ws.cell(2, 3).data_type == "s"
    assert ws.cell(2, 4).value == "已成交" and ws.cell(2, 4).data_type == "s"
    assert ws.cell(2, 5).value == "1200.50" and ws.cell(2, 5).data_type == "s"
    assert ws.cell(2, 6).value == 32
    assert ws.cell(2, 7).value == "是" and ws.cell(2, 7).data_type == "s"
    assert ws.cell(3, 1).value == "\t=1+1" and ws.cell(3, 1).data_type == "s"
    assert ws.cell(3, 2).value == "@SUM(1,2)" and ws.cell(3, 2).data_type == "s"
    assert ws.cell(3, 3).value is None
    assert ws.cell(3, 4).value == "潜在客户"
    assert ws.cell(3, 7).value == "否"


def test_5000_boundary_succeeds_and_5001_fails_with_cleanup(tmp_path):
    batch = [
        {"full_name": f"客户{i}", "phone": f"139{i:08d}", "status": "active", "age": i}
        for i in range(250)
    ]
    chunks_5000 = [_header(max_rows=5000, total_rows=5000)] + [_rows_chunk(batch) for _ in range(20)]
    path, _, written = build_xlsx_from_stream(chunks_5000, tmp_dir=tmp_path)
    assert written == 5000
    raw = b"".join(iter_file_and_cleanup(path))
    assert list(tmp_path.glob("*")) == []
    assert len(raw) > 1000

    chunks_5001 = chunks_5000 + [_rows_chunk([batch[0]])]
    with pytest.raises(ExportStreamError, match="limit exceeded"):
        build_xlsx_from_stream(chunks_5001, tmp_dir=tmp_path)
    assert list(tmp_path.glob("*")) == []


def test_cancellation_cleans_up_temp_files(tmp_path):
    # 1. Cancel mid-stream while receiving gRPC batches
    calls = 0

    def abort_second_batch():
        nonlocal calls
        calls += 1
        if calls == 2:
            raise KeyboardInterrupt("client disconnected")

    with pytest.raises(KeyboardInterrupt):
        build_xlsx_from_stream(
            [_header(total_rows=1), _rows_chunk([{"full_name": "甲"}])],
            tmp_dir=tmp_path,
            on_batch=abort_second_batch,
        )
    assert list(tmp_path.glob("*")) == []

    # 2. Cancel mid-download while reading response iterator
    path, _, _ = build_xlsx_from_stream(
        [_header(total_rows=1), _rows_chunk([{"full_name": "甲"}])], tmp_dir=tmp_path
    )
    gen = iter_file_and_cleanup(path, chunk_size=64)
    first_chunk = next(gen)
    assert len(first_chunk) > 0
    gen.close()
    assert not path.exists()
    assert list(tmp_path.glob("*")) == []


def test_drafts_accepts_valid_builtin_export_patch():
    from pathlib import Path

    root = Path(__file__).resolve().parents[3] / "examples" / "schemas" / "order"
    snapshot = validate_resource(
        "orders",
        1,
        (root / "data.json").read_bytes(),
        (root / "view.json").read_bytes(),
        (root / "action.json").read_bytes(),
    )
    ops = [
        {
            "op": "mount_action",
            "action": {
                "id": "export_excel",
                "label": "导出 Excel",
                "scope": "toolbar",
                "variant": "outline",
                "icon": "file-spreadsheet",
                "permission": "app:orders:export",
                "handler": {
                    "kind": "builtin_export",
                    "format": "xlsx",
                    "columns": ["order_no", "amount", "status", "order_date"],
                    "asyncThresholdRows": 5000,
                },
                "enabled": True,
            },
        }
    ]
    proposal = build_proposal(json.dumps(ops), "orders", snapshot)
    assert proposal["operations"] == ops
