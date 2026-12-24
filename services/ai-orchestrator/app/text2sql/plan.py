"""Strict single-table query plan parser and local semantic validator."""

from __future__ import annotations

import json
import re
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.contracts import ResourceSchemas

MAX_LIMIT = 500
DEFAULT_LIMIT = 100
MAX_FILTERS = 20
MAX_SELECT = 20
MAX_GROUP_BY = 4
MAX_METRICS = 8
MAX_SORT = 4

IDENT = re.compile(r"^[a-z][a-z0-9_]{1,62}$")
NUMERIC_TYPES = {"integer", "decimal"}
ORDERED_TYPES = {"integer", "decimal", "date", "datetime"}
TEXT_TYPES = {"text", "longtext", "enum"}
UNGROUPABLE_TYPES = {"json", "longtext"}

FilterOp = Literal[
    "eq",
    "neq",
    "gt",
    "gte",
    "lt",
    "lte",
    "ilike",
    "in",
    "between",
    "gte_lte",
    "date_range",
    "is_null",
    "is_not_null",
]
MetricOp = Literal["count", "sum", "avg", "min", "max"]
SortDir = Literal["asc", "desc"]


class PlanError(Exception):
    def __init__(self, stage: Literal["structure", "semantic"], hint: str):
        super().__init__(hint)
        self.stage = stage
        self.hint = hint


class FilterClause(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    field: str = Field(min_length=2, max_length=63)
    operator: FilterOp
    value: Any = None


class MetricSpec(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    op: MetricOp
    field: str = Field(min_length=1, max_length=63)
    alias: str = Field(min_length=2, max_length=63)
    label: str = Field(default="", max_length=64)


class SortClause(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    field: str = Field(min_length=2, max_length=63)
    direction: SortDir = "asc"


class QueryPlan(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    select: list[str] = Field(default_factory=list, max_length=MAX_SELECT)
    filters: list[FilterClause] = Field(default_factory=list, max_length=MAX_FILTERS)
    groupBy: list[str] = Field(default_factory=list, max_length=MAX_GROUP_BY)
    metrics: list[MetricSpec] = Field(default_factory=list, max_length=MAX_METRICS)
    sort: list[SortClause] = Field(default_factory=list, max_length=MAX_SORT)
    limit: int = Field(default=DEFAULT_LIMIT, ge=1, le=MAX_LIMIT)


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in pairs:
        if key in out:
            raise PlanError("structure", "JSON 中存在重复键，请输出规范的查询计划对象。")
        out[key] = value
    return out


def _no_constants(token: str):
    raise PlanError("structure", "JSON 不允许 NaN 或 Infinity，请输出标准 JSON。")


def _valid_ident(name: str) -> bool:
    return bool(IDENT.fullmatch(name)) and not name.startswith(("sys_", "pg_"))


def _visible_fields(snapshot: ResourceSchemas) -> dict[str, dict[str, Any]]:
    fields: dict[str, dict[str, Any]] = {}
    for f in snapshot.data.fields:
        extra = f.model_extra or {}
        if extra.get("deprecatedAt") is not None:
            continue
        validation = extra.get("validation") or {}
        enum_values = {
            opt["value"]
            for opt in validation.get("enumOptions", [])
            if isinstance(opt, dict) and isinstance(opt.get("value"), str)
        }
        fields[f.name] = {
            "name": f.name,
            "label": f.label,
            "type": f.type,
            "enum_values": enum_values,
        }
    return fields


def _coerce_value(field_info: dict[str, Any], value: Any, *, check_enum: bool) -> Any:
    kind = field_info["type"]
    if value is None:
        raise PlanError("semantic", "筛选值不能为空，请检查字段值或改用 is_null/is_not_null。")
    if kind == "integer":
        if isinstance(value, bool) or not isinstance(value, int) or not (-(2**31) <= value < 2**31):
            raise PlanError("semantic", "整数字段筛选值必须为合法整数。")
        return value
    if kind == "decimal":
        if isinstance(value, bool):
            raise PlanError("semantic", "数值字段筛选值必须为数字或数字字符串。")
        if isinstance(value, (int, Decimal)):
            text = str(value)
        elif isinstance(value, str):
            text = value.strip()
        else:
            raise PlanError("semantic", "数值字段筛选值必须为数字或数字字符串。")
        try:
            d = Decimal(text)
        except InvalidOperation:
            raise PlanError("semantic", "数值字段筛选值格式无效。") from None
        if not d.is_finite():
            raise PlanError("semantic", "数值字段筛选值必须为有限数字。")
        return text
    if kind == "boolean":
        if not isinstance(value, bool):
            raise PlanError("semantic", "布尔字段筛选值必须为 true 或 false。")
        return value
    if kind == "date":
        if not isinstance(value, str):
            raise PlanError("semantic", "日期字段筛选值必须为 YYYY-MM-DD 字符串。")
        try:
            date.fromisoformat(value)
        except ValueError:
            raise PlanError("semantic", "日期字段筛选值必须为 YYYY-MM-DD 格式。") from None
        return value
    if kind == "datetime":
        if not isinstance(value, str):
            raise PlanError("semantic", "时间字段筛选值必须为 ISO-8601 时间字符串。")
        try:
            dt = datetime.fromisoformat(value)
        except ValueError:
            raise PlanError("semantic", "时间字段筛选值必须为 ISO-8601 格式。") from None
        if dt.tzinfo is None:
            raise PlanError("semantic", "时间字段筛选值必须包含时区（如 Z）。")
        return value
    if not isinstance(value, str) or "\x00" in value:
        raise PlanError("semantic", "文本或枚举字段筛选值必须为字符串。")
    if check_enum and kind == "enum" and value not in field_info["enum_values"]:
        raise PlanError("semantic", "枚举筛选值不在允许选项内，请使用提供的 enumOptions.value。")
    return value


def _validate_filter(flt: FilterClause, visible: dict[str, dict[str, Any]]) -> dict[str, Any]:
    if not _valid_ident(flt.field):
        raise PlanError("semantic", "筛选字段名非法或包含系统保留前缀。")
    info = visible.get(flt.field)
    if flt.operator in ("is_null", "is_not_null"):
        if flt.value is not None:
            raise PlanError("semantic", "is_null / is_not_null 不应提供 value。")
        if info and info["type"] == "json":
            raise PlanError("semantic", "json 字段不支持筛选。")
        return {"field": flt.field, "operator": flt.operator}

    if info is None:
        # Leave unknown vs unauthorized distinction to Core so unauthorized fields
        # are audited and rejected with PERMISSION_DENIED immediately.
        value = flt.value
        if isinstance(value, dict):
            raise PlanError("semantic", "筛选值不能为对象。")
        if isinstance(value, Decimal):
            value = str(value)
        elif isinstance(value, list):
            if any(isinstance(v, (dict, list)) for v in value):
                raise PlanError("semantic", "筛选数组元素不能为对象或嵌套数组。")
            value = [str(v) if isinstance(v, Decimal) else v for v in value]
        return {"field": flt.field, "operator": flt.operator, "value": value}

    kind = info["type"]
    if kind == "json":
        raise PlanError("semantic", "json 字段不支持筛选。")
    if flt.operator in ("eq", "neq"):
        val = _coerce_value(info, flt.value, check_enum=True)
        return {"field": flt.field, "operator": flt.operator, "value": val}
    if flt.operator in ("gt", "gte", "lt", "lte"):
        if kind not in ORDERED_TYPES:
            raise PlanError("semantic", "大小比较仅支持数值、日期或时间字段。")
        val = _coerce_value(info, flt.value, check_enum=False)
        return {"field": flt.field, "operator": flt.operator, "value": val}
    if flt.operator == "ilike":
        if kind not in TEXT_TYPES:
            raise PlanError("semantic", "ilike 模糊匹配仅支持文本或枚举字段。")
        val = _coerce_value(info, flt.value, check_enum=False)
        return {"field": flt.field, "operator": flt.operator, "value": val}
    if flt.operator == "in":
        if not isinstance(flt.value, list) or not (1 <= len(flt.value) <= 100):
            raise PlanError("semantic", "in 筛选的 value 必须为 1 到 100 项的数组。")
        vals = [_coerce_value(info, item, check_enum=True) for item in flt.value]
        return {"field": flt.field, "operator": flt.operator, "value": vals}
    # between / gte_lte / date_range
    if kind not in ORDERED_TYPES:
        raise PlanError("semantic", "区间筛选仅支持数值、日期或时间字段。")
    if not isinstance(flt.value, list) or len(flt.value) != 2:
        raise PlanError("semantic", "区间筛选的 value 必须为长度 2 的数组 [下界, 上界]。")
    low = None if flt.value[0] is None else _coerce_value(info, flt.value[0], check_enum=False)
    high = None if flt.value[1] is None else _coerce_value(info, flt.value[1], check_enum=False)
    if low is None and high is None:
        raise PlanError("semantic", "区间筛选至少需要提供一个非空边界。")
    return {"field": flt.field, "operator": flt.operator, "value": [low, high]}


def parse_plan(raw: str, snapshot: ResourceSchemas) -> dict[str, Any]:
    from app.agents.gateway import unwrap_json_fence

    text = unwrap_json_fence(raw)
    if not text.startswith("{"):
        raise PlanError("structure", "只输出纯 JSON 对象，不要包含 Markdown、解释或 SQL。")
    try:
        parsed = json.loads(
            text,
            object_pairs_hook=_no_duplicate_keys,
            parse_float=Decimal,
            parse_constant=_no_constants,
        )
    except PlanError:
        raise
    except json.JSONDecodeError:
        raise PlanError("structure", "输出完整、合法的纯 JSON 查询计划对象。") from None
    if not isinstance(parsed, dict):
        raise PlanError("structure", "查询计划必须是一个 JSON 对象。")

    try:
        plan = QueryPlan.model_validate(parsed)
    except ValidationError:
        raise PlanError(
            "structure",
            "查询计划结构无效。仅允许 select、filters、groupBy、metrics、sort 和 limit（1~500）。",
        ) from None

    visible = _visible_fields(snapshot)
    is_agg = bool(plan.metrics or plan.groupBy)

    if not is_agg:
        if not plan.select:
            raise PlanError("semantic", "明细查询必须提供非空 select 字段列表，或改用 metrics 聚合。")
        if len(set(plan.select)) != len(plan.select):
            raise PlanError("semantic", "select 中存在重复字段。")
        for name in plan.select:
            if not _valid_ident(name):
                raise PlanError("semantic", "select 字段名非法或包含系统保留前缀。")
        seen_sort: set[str] = set()
        for clause in plan.sort:
            if not _valid_ident(clause.field) or clause.field in seen_sort:
                raise PlanError("semantic", "sort 字段名非法或重复。")
            seen_sort.add(clause.field)
            info = visible.get(clause.field)
            if info and info["type"] == "json":
                raise PlanError("semantic", "json 字段不能用于排序。")
    else:
        if not plan.metrics:
            raise PlanError("semantic", "使用 groupBy 时必须同时提供至少一个 metrics 聚合项。")
        if len(set(plan.groupBy)) != len(plan.groupBy):
            raise PlanError("semantic", "groupBy 中存在重复字段。")
        group_set = set(plan.groupBy)
        for name in plan.groupBy:
            if not _valid_ident(name):
                raise PlanError("semantic", "groupBy 字段名非法或包含系统保留前缀。")
            info = visible.get(name)
            if info and info["type"] in UNGROUPABLE_TYPES:
                raise PlanError("semantic", "longtext 或 json 字段不能用于分组。")
        for name in plan.select:
            if name not in group_set:
                raise PlanError("semantic", "聚合查询时 select 留空，或仅包含 groupBy 中的字段。")
        used_keys = set(group_set)
        for m in plan.metrics:
            if not _valid_ident(m.alias) or m.alias in used_keys:
                raise PlanError("semantic", "指标 alias 必须为唯一的小写英文蛇形标识符且不与分组字段重名。")
            used_keys.add(m.alias)
            if m.op == "count":
                if m.field != "*" and not _valid_ident(m.field):
                    raise PlanError("semantic", "count 的 field 必须为 * 或有效字段名。")
            else:
                if not _valid_ident(m.field):
                    raise PlanError("semantic", f"{m.op} 的 field 必须为有效字段名，不能为 *。")
                info = visible.get(m.field)
                if info:
                    if m.op in ("sum", "avg") and info["type"] not in NUMERIC_TYPES:
                        raise PlanError("semantic", f"{m.op} 仅支持 integer 或 decimal 数值字段。")
                    if m.op in ("min", "max") and info["type"] not in ORDERED_TYPES:
                        raise PlanError("semantic", f"{m.op} 仅支持数值、日期或时间字段。")
        seen_sort = set()
        for clause in plan.sort:
            if clause.field not in used_keys or clause.field in seen_sort:
                raise PlanError("semantic", "聚合查询的 sort 字段必须来自 groupBy 或指标 alias 且不重复。")
            seen_sort.add(clause.field)

    filters = [_validate_filter(flt, visible) for flt in plan.filters]
    return {
        "select": plan.select,
        "filters": filters,
        "groupBy": plan.groupBy,
        "metrics": [m.model_dump() for m in plan.metrics],
        "sort": [s.model_dump() for s in plan.sort],
        "limit": plan.limit,
    }
