"""Streaming bounded XLSX writer with strict literal text handling and temp cleanup."""

from __future__ import annotations

import json
import os
import re
import tempfile
from collections.abc import Callable, Iterable, Iterator
from contextlib import suppress
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.cell import WriteOnlyCell

from forma.v1 import core_pb2 as pb

XML_ILLEGAL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
SHEET_INVALID = re.compile(r"[:\\/?*\[\]]")


class ExportStreamError(Exception):
    pass


def _clean_xml(text: str) -> str:
    return XML_ILLEGAL.sub("", text)


def _sheet_title(raw: str) -> str:
    cleaned = SHEET_INVALID.sub("_", _clean_xml(raw)).strip()
    return (cleaned or "导出数据")[:31]


def _literal_cell(ws, text: str) -> WriteOnlyCell:
    # Always force data_type='s' (inline string) so values starting with '=', '+', '-', '@'
    # or '\t' are stored strictly as literal strings and never as Excel formulas.
    cell = WriteOnlyCell(ws)
    cell.value = _clean_xml(text)
    cell.data_type = "s"
    return cell


def _format_cell(ws, col: pb.ExportColumn, value: Any) -> WriteOnlyCell:
    if value is None:
        return WriteOnlyCell(ws, value=None)
    kind = col.type
    if kind == "integer" and isinstance(value, int) and not isinstance(value, bool):
        return WriteOnlyCell(ws, value=value)
    if kind == "boolean" and isinstance(value, bool):
        return _literal_cell(ws, "是" if value else "否")
    if kind == "enum" and isinstance(value, str):
        return _literal_cell(ws, col.enum_labels.get(value, value))
    if kind == "json" and not isinstance(value, str):
        return _literal_cell(ws, json.dumps(value, ensure_ascii=False, separators=(",", ":")))
    return _literal_cell(ws, str(value))


def _export_tmp_dir() -> Path | None:
    raw = os.getenv("AI_EXPORT_TMP_DIR", "").strip()
    if not raw:
        return None
    path = Path(raw)
    path.mkdir(parents=True, exist_ok=True)
    return path


def unlink_quietly(path: Path | None) -> None:
    if path is None:
        return
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def build_xlsx_from_stream(
    chunks: Iterable[pb.StreamExportResponse],
    *,
    tmp_dir: Path | None = None,
    on_batch: Callable[[], None] | None = None,
) -> tuple[Path, pb.ExportHeader, int]:
    directory = tmp_dir if tmp_dir is not None else _export_tmp_dir()
    fd, raw_path = tempfile.mkstemp(
        prefix="forma-export-",
        suffix=".xlsx",
        dir=str(directory) if directory is not None else None,
    )
    os.close(fd)
    out_path = Path(raw_path)

    wb: openpyxl.Workbook | None = None
    header: pb.ExportHeader | None = None
    written = 0
    try:
        wb = openpyxl.Workbook(write_only=True)
        ws = None
        for chunk in chunks:
            if on_batch is not None:
                on_batch()
            kind = chunk.WhichOneof("payload")
            if kind == "header":
                if header is not None:
                    raise ExportStreamError("duplicate export header")
                header = chunk.header
                if not header.columns or header.max_rows < 1:
                    raise ExportStreamError("invalid export header")
                ws = wb.create_sheet(title=_sheet_title(header.display_name or header.resource))
                ws.append([_literal_cell(ws, col.label or col.key) for col in header.columns])
            elif kind == "rows_json":
                if header is None or ws is None:
                    raise ExportStreamError("rows received before export header")
                batch = json.loads(chunk.rows_json.decode("utf-8"))
                if not isinstance(batch, list):
                    raise ExportStreamError("invalid row batch")
                for row in batch:
                    if not isinstance(row, dict):
                        raise ExportStreamError("invalid row object")
                    written += 1
                    if written > header.max_rows:
                        raise ExportStreamError("export row limit exceeded")
                    ws.append([_format_cell(ws, col, row.get(col.key)) for col in header.columns])
        if header is None:
            raise ExportStreamError("missing export header")
        wb.save(out_path)
        wb.close()
        wb = None
        return out_path, header, written
    except BaseException:
        if ws is not None:
            with suppress(OSError, ValueError):
                ws.close()
        if wb is not None:
            with suppress(OSError, ValueError):
                wb.close()
        unlink_quietly(out_path)
        raise


def iter_file_and_cleanup(path: Path, chunk_size: int = 65536) -> Iterator[bytes]:
    try:
        with path.open("rb") as fh:
            while True:
                data = fh.read(chunk_size)
                if not data:
                    break
                yield data
    finally:
        unlink_quietly(path)
