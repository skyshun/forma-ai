"""Deterministic presentation cards (table, metric, bar chart) from Core query results.

Raw business rows are never sent back to an external LLM (ADR-008).
"""

from __future__ import annotations

import json
from typing import Any

from app.contracts import ResourceSchemas
from forma.v1 import core_pb2 as pb

NUMERIC_TYPES = {"integer", "decimal"}


def _enum_labels(snapshot: ResourceSchemas) -> dict[str, dict[str, str]]:
    mapping: dict[str, dict[str, str]] = {}
    for f in snapshot.data.fields:
        validation = (f.model_extra or {}).get("validation") or {}
        options = validation.get("enumOptions") or []
        if options:
            mapping[f.name] = {
                opt["value"]: opt.get("label") or opt["value"]
                for opt in options
                if isinstance(opt, dict) and isinstance(opt.get("value"), str)
            }
    return mapping


def _format_scalar(value: Any) -> str:
    if value is None:
        return "无"
    if isinstance(value, bool):
        return "是" if value else "否"
    return str(value)


def build_answer(
    plan: dict[str, Any],
    snapshot: ResourceSchemas,
    reply: pb.ExecuteReadQueryResponse,
    *,
    attempts: int,
    failures: list[str],
) -> dict[str, Any]:
    columns = [{"key": col.key, "label": col.label, "type": col.type} for col in reply.columns]
    rows: list[dict[str, Any]] = json.loads(reply.rows_json.decode("utf-8")) if reply.rows_json else []
    table = {
        "columns": columns,
        "rows": rows,
        "row_count": reply.row_count,
        "truncated": reply.truncated,
    }

    group_by: list[str] = plan.get("groupBy") or []
    metrics_spec: list[dict[str, Any]] = plan.get("metrics") or []
    enum_map = _enum_labels(snapshot)

    visualization = "table"
    metrics_card: list[dict[str, Any]] | None = None
    chart_card: dict[str, Any] | None = None

    if metrics_spec and not group_by and len(rows) == 1:
        visualization = "metric"
        row = rows[0]
        metrics_card = [
            {
                "key": col["key"],
                "label": col["label"],
                "value": row.get(col["key"]),
                "type": col["type"],
            }
            for col in columns
        ]
        parts = [f"{item['label']} {_format_scalar(item['value'])}" for item in metrics_card]
        summary = "统计结果：" + "；".join(parts) + "。"
    elif metrics_spec and len(group_by) == 1 and rows:
        x_key = group_by[0]
        x_col = next((c for c in columns if c["key"] == x_key), columns[0])
        series = [c for c in columns if c["key"] != x_key and c["type"] in NUMERIC_TYPES]
        if series:
            visualization = "bar"
            labels = enum_map.get(x_key, {})
            data = []
            for row in rows:
                raw_cat = row.get(x_key)
                cat_label = labels.get(raw_cat, _format_scalar(raw_cat)) if isinstance(raw_cat, str) else _format_scalar(raw_cat)
                data.append(
                    {
                        "category": raw_cat,
                        "category_label": cat_label,
                        "values": {s["key"]: row.get(s["key"]) for s in series},
                    }
                )
            chart_card = {
                "type": "bar",
                "x_key": x_col["key"],
                "x_label": x_col["label"],
                "series": series,
                "data": data,
            }
            summary = f"按{x_col['label']}统计共返回 {reply.row_count} 组结果。"
        else:
            summary = f"统计共返回 {reply.row_count} 组结果。"
    else:
        if reply.row_count == 0:
            summary = "未查询到匹配记录。"
        elif metrics_spec:
            summary = f"统计共返回 {reply.row_count} 组结果。"
        else:
            summary = f"查询返回 {reply.row_count} 条记录。"

    if reply.truncated:
        summary += f" 结果超过上限，仅显示前 {reply.row_count} 条。"

    return {
        "intent": "query",
        "resource": reply.resource,
        "revision": reply.revision,
        "attempts": attempts,
        "failures": failures,
        "visualization": visualization,
        "summary": summary,
        "table": table,
        "metrics": metrics_card,
        "chart": chart_card,
    }
