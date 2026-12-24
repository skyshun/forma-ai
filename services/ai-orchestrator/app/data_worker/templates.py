"""Whitelisted complex XLSX templates for asynchronous exports.

All text cells are written strictly as literal inline strings (data_type='s')
so exported spreadsheets never contain executable Excel formulas (<f> nodes).
"""

from __future__ import annotations

import os
import tempfile
from collections import Counter
from collections.abc import Callable, Iterable
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.cell import WriteOnlyCell
from openpyxl.styles import Alignment, Font, PatternFill

from app.data_worker.xlsx import (
    ExportStreamError,
    _clean_xml,
    _export_tmp_dir,
    _format_cell,
    _literal_cell,
    _sheet_title,
    unlink_quietly,
)
from forma.v1 import core_pb2 as pb

ALLOWED_TEMPLATES: tuple[str, ...] = (
    "standard_table",
    "executive_summary",
    "audit_report",
)

_MAX_ENUM_BUCKETS = 50


class TemplateError(ValueError):
    """Raised when an export requests an unlisted or malformed template."""


def is_allowed_template(template_id: str) -> bool:
    return template_id in ALLOWED_TEMPLATES


@dataclass(frozen=True)
class ExportColumnSpec:
    key: str
    label: str
    type: str = "string"
    enum_labels: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class ExportHeaderSpec:
    resource: str
    display_name: str
    revision: int
    max_rows: int
    columns: tuple[ExportColumnSpec, ...]
    filter_summary: str = ""


def header_spec_from_pb(
    header: pb.ExportHeader,
    *,
    revision: int = 1,
    filter_summary: str = "",
) -> ExportHeaderSpec:
    cols = tuple(
        ExportColumnSpec(
            key=col.key,
            label=col.label or col.key,
            type=col.type or "string",
            enum_labels=dict(col.enum_labels),
        )
        for col in header.columns
    )
    return ExportHeaderSpec(
        resource=header.resource,
        display_name=header.display_name or header.resource,
        revision=revision,
        max_rows=header.max_rows,
        columns=cols,
        filter_summary=filter_summary,
    )


def _normalize_header(
    header: ExportHeaderSpec | pb.ExportHeader,
    *,
    filter_summary: str = "",
) -> ExportHeaderSpec:
    if isinstance(header, ExportHeaderSpec):
        if filter_summary and not header.filter_summary:
            return ExportHeaderSpec(
                resource=header.resource,
                display_name=header.display_name,
                revision=header.revision,
                max_rows=header.max_rows,
                columns=header.columns,
                filter_summary=filter_summary,
            )
        return header
    return header_spec_from_pb(header, filter_summary=filter_summary)


def _styled_header_cell(ws, text: str) -> WriteOnlyCell:
    cell = _literal_cell(ws, text)
    cell.font = Font(bold=True, color="FFFFFF")
    cell.fill = PatternFill(fill_type="solid", start_color="1F4E78", end_color="1F4E78")
    cell.alignment = Alignment(horizontal="left", vertical="center")
    return cell


def _styled_label_cell(ws, text: str) -> WriteOnlyCell:
    cell = _literal_cell(ws, text)
    cell.font = Font(bold=True, color="1F2937")
    cell.fill = PatternFill(fill_type="solid", start_color="EEF2F6", end_color="EEF2F6")
    return cell


def _styled_banner_cell(ws, text: str) -> WriteOnlyCell:
    cell = _literal_cell(ws, text)
    cell.font = Font(bold=True, size=13, color="111827")
    return cell


def _format_spec_cell(ws, col: ExportColumnSpec, value: Any) -> WriteOnlyCell:
    pb_col = pb.ExportColumn(
        key=col.key,
        label=col.label,
        type=col.type,
        enum_labels=col.enum_labels,
    )
    return _format_cell(ws, pb_col, value)


def build_xlsx_with_template(
    template_id: str,
    header: ExportHeaderSpec | pb.ExportHeader,
    rows_iter: Iterable[dict[str, Any]],
    *,
    tmp_dir: Path | None = None,
    on_row: Callable[[int], None] | None = None,
    filter_summary: str = "",
) -> tuple[Path, int]:
    """Render rows using a whitelisted template into a temporary XLSX file.

    Guarantees:
    - Rejects any template not in ALLOWED_TEMPLATES.
    - Enforces header.max_rows bound.
    - Writes zero Excel formulas (all text cells have data_type='s').
    - Removes the temporary file cleanly if interrupted or on any error.
    """
    if not is_allowed_template(template_id):
        raise TemplateError(f"template not in allowlist: {template_id!r}")

    spec = _normalize_header(header, filter_summary=filter_summary)
    if not spec.columns or spec.max_rows < 1:
        raise ExportStreamError("invalid export header")

    directory = tmp_dir if tmp_dir is not None else _export_tmp_dir()
    fd, raw_path = tempfile.mkstemp(
        prefix="forma-async-export-",
        suffix=".xlsx",
        dir=str(directory) if directory is not None else None,
    )
    os.close(fd)
    out_path = Path(raw_path)

    wb: openpyxl.Workbook | None = None
    open_sheets: list[Any] = []
    written = 0

    try:
        wb = openpyxl.Workbook(write_only=True)

        if template_id == "standard_table":
            ws = wb.create_sheet(title=_sheet_title(spec.display_name or spec.resource))
            open_sheets.append(ws)
            ws.append([_styled_header_cell(ws, col.label or col.key) for col in spec.columns])
            for row in rows_iter:
                if not isinstance(row, dict):
                    raise ExportStreamError("invalid row object")
                written += 1
                if written > spec.max_rows:
                    raise ExportStreamError("export row limit exceeded")
                if on_row is not None:
                    on_row(written)
                ws.append([_format_spec_cell(ws, col, row.get(col.key)) for col in spec.columns])

        elif template_id == "executive_summary":
            data_title = _sheet_title(spec.display_name or spec.resource)
            if data_title == "导出概览":
                data_title = "明细数据"
            ws_data = wb.create_sheet(title=data_title)
            open_sheets.append(ws_data)
            ws_data.append([_styled_header_cell(ws_data, col.label or col.key) for col in spec.columns])

            enum_col = next((c for c in spec.columns if c.type == "enum"), None)
            enum_counts: Counter[str] = Counter()
            overflow_bucket = 0

            for row in rows_iter:
                if not isinstance(row, dict):
                    raise ExportStreamError("invalid row object")
                written += 1
                if written > spec.max_rows:
                    raise ExportStreamError("export row limit exceeded")
                if on_row is not None:
                    on_row(written)
                ws_data.append(
                    [_format_spec_cell(ws_data, col, row.get(col.key)) for col in spec.columns]
                )
                if enum_col is not None:
                    raw_val = row.get(enum_col.key)
                    label = (
                        enum_col.enum_labels.get(str(raw_val), str(raw_val))
                        if raw_val is not None
                        else "（空）"
                    )
                    if label in enum_counts or len(enum_counts) < _MAX_ENUM_BUCKETS:
                        enum_counts[label] += 1
                    else:
                        overflow_bucket += 1

            ws_summary = wb.create_sheet(title="导出概览", index=0)
            open_sheets.append(ws_summary)
            ws_summary.append([_styled_banner_cell(ws_summary, f"{spec.display_name} · 汇总概览")])
            ws_summary.append([])
            ws_summary.append(
                [_styled_label_cell(ws_summary, "资源标识"), _literal_cell(ws_summary, spec.resource)]
            )
            ws_summary.append(
                [_styled_label_cell(ws_summary, "资源版本"), WriteOnlyCell(ws_summary, value=spec.revision)]
            )
            ws_summary.append(
                [_styled_label_cell(ws_summary, "模板编号"), _literal_cell(ws_summary, template_id)]
            )
            ws_summary.append(
                [
                    _styled_label_cell(ws_summary, "筛选摘要"),
                    _literal_cell(ws_summary, spec.filter_summary or "无"),
                ]
            )
            ws_summary.append(
                [_styled_label_cell(ws_summary, "导出总行数"), WriteOnlyCell(ws_summary, value=written)]
            )
            if enum_col is not None:
                ws_summary.append([])
                ws_summary.append(
                    [
                        _styled_header_cell(ws_summary, f"{enum_col.label or enum_col.key}分布"),
                        _styled_header_cell(ws_summary, "记录数"),
                    ]
                )
                for label, count in sorted(enum_counts.items(), key=lambda kv: (-kv[1], kv[0])):
                    ws_summary.append(
                        [_literal_cell(ws_summary, _clean_xml(label)), WriteOnlyCell(ws_summary, value=count)]
                    )
                if overflow_bucket > 0:
                    ws_summary.append(
                        [_literal_cell(ws_summary, "其他"), WriteOnlyCell(ws_summary, value=overflow_bucket)]
                    )

        elif template_id == "audit_report":
            ws = wb.create_sheet(title="审计报表")
            open_sheets.append(ws)
            ws.append([_styled_banner_cell(ws, f"{spec.display_name} · 审计导出报表")])
            ws.append(
                [
                    _styled_label_cell(ws, "资源标识"),
                    _literal_cell(ws, spec.resource),
                    _styled_label_cell(ws, "版本"),
                    WriteOnlyCell(ws, value=spec.revision),
                ]
            )
            ws.append(
                [
                    _styled_label_cell(ws, "模板编号"),
                    _literal_cell(ws, template_id),
                    _styled_label_cell(ws, "筛选条件"),
                    _literal_cell(ws, spec.filter_summary or "无"),
                ]
            )
            ws.append([])
            ws.append([_styled_header_cell(ws, col.label or col.key) for col in spec.columns])
            for row in rows_iter:
                if not isinstance(row, dict):
                    raise ExportStreamError("invalid row object")
                written += 1
                if written > spec.max_rows:
                    raise ExportStreamError("export row limit exceeded")
                if on_row is not None:
                    on_row(written)
                ws.append([_format_spec_cell(ws, col, row.get(col.key)) for col in spec.columns])
            ws.append([])
            ws.append(
                [_styled_label_cell(ws, "导出总行数"), WriteOnlyCell(ws, value=written)]
            )

        wb.save(out_path)
        wb.close()
        wb = None
        return out_path, written
    except BaseException:
        for sheet in open_sheets:
            with suppress(OSError, ValueError):
                sheet.close()
        if wb is not None:
            with suppress(OSError, ValueError):
                wb.close()
        unlink_quietly(out_path)
        raise
