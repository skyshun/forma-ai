from __future__ import annotations

import zipfile
from pathlib import Path

import openpyxl
import pytest

from app.data_worker.async_export import ArtifactError, ArtifactStore, run_async_export_job
from app.data_worker.templates import (
    ALLOWED_TEMPLATES,
    ExportColumnSpec,
    ExportHeaderSpec,
    TemplateError,
    build_xlsx_with_template,
    is_allowed_template,
)
from app.data_worker.xlsx import ExportStreamError


def _sample_header(max_rows: int = 100) -> ExportHeaderSpec:
    return ExportHeaderSpec(
        resource="customers",
        display_name="客户列表",
        revision=2,
        max_rows=max_rows,
        filter_summary="=HYPERLINK(\"http://evil.test\",\"click\")",
        columns=(
            ExportColumnSpec(key="full_name", label="姓名", type="string"),
            ExportColumnSpec(key="phone", label="手机号", type="string"),
            ExportColumnSpec(
                key="status",
                label="状态",
                type="enum",
                enum_labels={"lead": "潜在客户", "active": "成交客户"},
            ),
            ExportColumnSpec(key="score", label="评分", type="integer"),
        ),
    )


def _sample_rows() -> list[dict]:
    return [
        {"full_name": "=SUM(A1:A2)", "phone": "+13800138000", "status": "active", "score": 95},
        {"full_name": "-2+3", "phone": "@cmd|' /C calc'!A0", "status": "lead", "score": 60},
        {"full_name": "\t=1+1", "phone": "13900001111", "status": "active", "score": 88},
    ]


def _assert_zero_excel_formulas(xlsx_path: Path) -> None:
    with zipfile.ZipFile(xlsx_path, "r") as zf:
        for name in zf.namelist():
            if name.startswith("xl/worksheets/") and name.endswith(".xml"):
                xml_text = zf.read(name).decode("utf-8", errors="ignore")
                assert "<f>" not in xml_text and "<f " not in xml_text, (
                    f"unexpected Excel formula node found in {name}"
                )


def test_template_allowlist_and_rejection(tmp_path: Path) -> None:
    assert ALLOWED_TEMPLATES == ("standard_table", "executive_summary", "audit_report")
    for tpl in ALLOWED_TEMPLATES:
        assert is_allowed_template(tpl)
    assert not is_allowed_template("custom_macro")

    with pytest.raises(TemplateError):
        build_xlsx_with_template("custom_macro", _sample_header(), _sample_rows(), tmp_dir=tmp_path)
    assert list(tmp_path.iterdir()) == []


def test_executive_summary_template_and_zero_formulas(tmp_path: Path) -> None:
    out_path, written = build_xlsx_with_template(
        "executive_summary",
        _sample_header(),
        _sample_rows(),
        tmp_dir=tmp_path,
    )
    try:
        assert written == 3
        _assert_zero_excel_formulas(out_path)

        wb = openpyxl.load_workbook(out_path, data_only=False)
        try:
            assert wb.sheetnames == ["导出概览", "客户列表"]
            summary = wb["导出概览"]
            summary_rows = list(summary.iter_rows(values_only=True))
            # Verify summary counts and literal filter summary
            flat = {r[0]: r[1] for r in summary_rows if len(r) >= 2 and r[0] is not None}
            assert flat["资源标识"] == "customers"
            assert flat["导出总行数"] == 3
            assert flat["成交客户"] == 2
            assert flat["潜在客户"] == 1
            assert flat["筛选摘要"].startswith("=HYPERLINK(")

            data = wb["客户列表"]
            assert data["A2"].value == "=SUM(A1:A2)"
            assert data["A2"].data_type == "s"
            assert data["B2"].value == "+13800138000"
            assert data["B2"].data_type == "s"
            assert data["B3"].value == "@cmd|' /C calc'!A0"
            assert data["B3"].data_type == "s"
            assert data["C2"].value == "成交客户"
            assert data["D2"].value == 95
        finally:
            wb.close()
    finally:
        out_path.unlink(missing_ok=True)


def test_audit_report_template_and_row_limit(tmp_path: Path) -> None:
    out_path, written = build_xlsx_with_template(
        "audit_report",
        _sample_header(),
        _sample_rows(),
        tmp_dir=tmp_path,
    )
    try:
        assert written == 3
        _assert_zero_excel_formulas(out_path)
        wb = openpyxl.load_workbook(out_path, data_only=False)
        try:
            assert wb.sheetnames == ["审计报表"]
            ws = wb["审计报表"]
            values = [row for row in ws.iter_rows(values_only=True) if any(v is not None for v in row)]
            assert values[0][0] == "客户列表 · 审计导出报表"
            assert values[-1][0] == "导出总行数"
            assert values[-1][1] == 3
        finally:
            wb.close()
    finally:
        out_path.unlink(missing_ok=True)

    # Row limit enforcement cleans temp file cleanly.
    with pytest.raises(ExportStreamError, match="limit exceeded"):
        build_xlsx_with_template(
            "standard_table",
            _sample_header(max_rows=2),
            _sample_rows(),
            tmp_dir=tmp_path,
        )
    assert list(tmp_path.iterdir()) == []


def test_async_worker_interruption_atomic_store_and_expiration_cleanup(tmp_path: Path) -> None:
    work_tmp = tmp_path / "tmp"
    work_tmp.mkdir()
    store = ArtifactStore(tmp_path / "artifacts")

    # Simulate worker SIGTERM interruption mid-stream -> 0 temp files and 0 artifacts left behind.
    def interrupt_on_second_row(row_num: int) -> None:
        if row_num == 2:
            raise RuntimeError("simulated worker interruption")

    with pytest.raises(RuntimeError, match="simulated worker interruption"):
        run_async_export_job(
            store,
            workspace_id="default",
            job_id="job-interrupted-1",
            template_id="executive_summary",
            header=_sample_header(),
            rows_iter=_sample_rows(),
            tmp_dir=work_tmp,
            on_row=interrupt_on_second_row,
        )
    assert list(work_tmp.iterdir()) == []
    assert list((tmp_path / "artifacts").iterdir()) == []

    # Normal execution persists atomically with verifiable SHA-256 and cleans temp dir.
    res = run_async_export_job(
        store,
        workspace_id="default",
        job_id="job-ok-1",
        template_id="executive_summary",
        header=_sample_header(),
        rows_iter=_sample_rows(),
        tmp_dir=work_tmp,
    )
    assert res.artifact_key == "default/job-ok-1.xlsx"
    assert res.row_count == 3
    assert len(res.sha256) == 64
    assert list(work_tmp.iterdir()) == []

    verified_path = store.verify_and_open(res.artifact_key, res.sha256)
    _assert_zero_excel_formulas(verified_path)

    # Path traversal rejected.
    with pytest.raises(ArtifactError):
        store.resolve_key("../escape.xlsx")

    # Tampered artifact detected via SHA-256 check.
    verified_path.write_bytes(b"corrupted-bytes")
    with pytest.raises(ArtifactError, match="checksum mismatch"):
        store.verify_and_open(res.artifact_key, res.sha256)

    # Expiration sweep physically removes expired file.
    removed = store.sweep_expired([res.artifact_key])
    assert removed == 1
    assert not verified_path.exists()
    with pytest.raises(ArtifactError, match="missing"):
        store.verify_and_open(res.artifact_key, res.sha256)
