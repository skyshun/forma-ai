"""Private artifact storage and async export worker execution helpers."""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import shutil
import uuid
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from app.data_worker.templates import ExportHeaderSpec, build_xlsx_with_template
from app.data_worker.xlsx import unlink_quietly
from forma.v1 import core_pb2 as pb

_SEGMENT_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_ARTIFACT_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9/_-]{2,180}\.xlsx$")
_SHA256_RE = re.compile(r"^[a-f0-9]{64}$")


class ArtifactError(RuntimeError):
    """Raised when artifact validation, persistence, or integrity checks fail."""


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


class ArtifactStore:
    """Confined local private object store for async export XLSX files."""

    def __init__(self, root_dir: Path) -> None:
        self.root_dir = Path(root_dir).resolve()
        self.root_dir.mkdir(parents=True, exist_ok=True)

    def resolve_key(self, rel_key: str) -> Path:
        normalized = rel_key.replace("\\", "/")
        if not _ARTIFACT_KEY_RE.fullmatch(normalized) or ".." in normalized.split("/"):
            raise ArtifactError(f"invalid artifact key: {rel_key!r}")
        target = (self.root_dir / normalized).resolve()
        if not target.is_relative_to(self.root_dir):
            raise ArtifactError("artifact path escapes store root")
        return target

    def save_atomic(self, workspace_id: str, job_id: str, tmp_file: Path) -> tuple[str, str]:
        ws_seg = workspace_id.strip().lower()
        job_seg = job_id.strip().lower()
        if not _SEGMENT_RE.fullmatch(ws_seg) or not _SEGMENT_RE.fullmatch(job_seg):
            raise ArtifactError("invalid workspace_id or job_id for artifact key")

        rel_key = f"{ws_seg}/{job_seg}.xlsx"
        target = self.resolve_key(rel_key)
        target.parent.mkdir(parents=True, exist_ok=True)

        staged = target.parent / f".staging-{uuid.uuid4().hex}.xlsx"
        try:
            shutil.copyfile(tmp_file, staged)
            sha256_hex = _sha256_file(staged)
            os.replace(staged, target)
            return rel_key, sha256_hex
        except BaseException:
            unlink_quietly(staged)
            raise
        finally:
            unlink_quietly(tmp_file)

    def verify_and_open(self, rel_key: str, expected_sha256: str) -> Path:
        if not _SHA256_RE.fullmatch(expected_sha256):
            raise ArtifactError("invalid sha256 checksum format")
        target = self.resolve_key(rel_key)
        if not target.is_file():
            raise ArtifactError("artifact file missing or already cleaned up")
        actual = _sha256_file(target)
        if not hmac.compare_digest(actual, expected_sha256):
            raise ArtifactError("artifact checksum mismatch")
        return target

    def sweep_expired(self, rel_keys: Iterable[str]) -> int:
        removed = 0
        for rel_key in rel_keys:
            target = self.resolve_key(rel_key)
            if target.exists():
                target.unlink(missing_ok=True)
                removed += 1
        return removed


@dataclass(frozen=True)
class AsyncExportResult:
    artifact_key: str
    sha256: str
    row_count: int
    template_id: str


def run_async_export_job(
    store: ArtifactStore,
    *,
    workspace_id: str,
    job_id: str,
    template_id: str,
    header: ExportHeaderSpec | pb.ExportHeader,
    rows_iter: Iterable[dict[str, Any]],
    tmp_dir: Path | None = None,
    on_row: Callable[[int], None] | None = None,
    filter_summary: str = "",
) -> AsyncExportResult:
    """Render an async export via a whitelisted template and persist it atomically."""
    tmp_path: Path | None = None
    try:
        tmp_path, row_count = build_xlsx_with_template(
            template_id,
            header,
            rows_iter,
            tmp_dir=tmp_dir,
            on_row=on_row,
            filter_summary=filter_summary,
        )
        rel_key, sha256_hex = store.save_atomic(workspace_id, job_id, tmp_path)
        tmp_path = None
        return AsyncExportResult(
            artifact_key=rel_key,
            sha256=sha256_hex,
            row_count=row_count,
            template_id=template_id,
        )
    finally:
        unlink_quietly(tmp_path)
