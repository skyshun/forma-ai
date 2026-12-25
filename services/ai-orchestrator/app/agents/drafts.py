"""Validate model-only Data or Patch output before delegating preview to Core."""

import json
import logging
from typing import Literal

from jsonschema import ValidationError as JsonSchemaValidationError

from app.contracts import CreateProposalInput, DataSchema, ResourceSchemas, _refine, _validator

logger = logging.getLogger(__name__)


class DraftError(ValueError):
    """Only fixed, non-sensitive repair instructions may cross the model boundary."""

    def __init__(self, stage: Literal["structure", "references"], hint: str):
        super().__init__(hint)
        self.stage = stage
        self.hint = hint


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate key")
    return obj


def _format_path(path_parts) -> str:
    parts = [str(p) for p in path_parts]
    return ".".join(parts) if parts else "root"


def _describe_schema_error(exc: JsonSchemaValidationError, create: bool) -> str:
    """Build a safe, schema-only repair hint (never echoes untrusted values)."""
    err = exc
    # Drill into anyOf/oneOf context for the most specific schema failure.
    if err.context:
        best = max(err.context, key=lambda item: len(list(item.absolute_path)))
        err = best
    path = _format_path(err.absolute_path)
    validator = err.validator
    if validator == "required" and isinstance(err.validator_value, list):
        missing = [
            k
            for k in err.validator_value
            if isinstance(k, str) and (not isinstance(err.instance, dict) or k not in err.instance)
        ]
        if missing:
            return f"路径 {path} 缺少必需字段：{', '.join(missing[:6])}。"
    if validator == "additionalProperties":
        allowed = (
            sorted(err.schema.get("properties", {}).keys())
            if isinstance(err.schema, dict) and isinstance(err.schema.get("properties"), dict)
            else []
        )
        if allowed:
            return f"路径 {path} 包含不允许的额外字段，仅允许：{', '.join(allowed[:12])}。"
        return f"路径 {path} 包含契约不允许的额外字段。"
    if validator == "enum" and isinstance(err.validator_value, list):
        allowed_vals = [str(v) for v in err.validator_value[:12]]
        return f"路径 {path} 取值不在允许枚举内，仅允许：{', '.join(allowed_vals)}。"
    if validator == "const":
        return f"路径 {path} 必须等于常量 {err.validator_value!r}。"
    if validator == "type":
        return f"路径 {path} 的 JSON 类型不正确，期望 {err.validator_value}。"
    if validator == "pattern":
        return f"路径 {path} 的标识符格式不符合契约（小写英文蛇形或权限码格式）。"
    if validator in ("minItems", "minLength", "minimum", "exclusiveMinimum"):
        return f"路径 {path} 未满足最小长度/下限要求（{validator}={err.validator_value}）。"
    return (
        "仅返回目标资源的 Data 对象，revision 为 0。检查字段名、类型及枚举选项。"
        if create
        else "仅返回非空 Patch 数组，核对操作字段、handler.kind 与权限码，不要返回提案外壳或完整资源。"
    )


from app.agents.gateway import unwrap_json_fence


def build_proposal(raw: str, resource: str, snapshot: ResourceSchemas | None) -> dict:
    create = snapshot is None
    try:
        value = json.loads(unwrap_json_fence(raw), object_pairs_hook=_unique)
        # Reject non-finite numbers and unpaired surrogates before any RPC.
        json.dumps(value, allow_nan=False, ensure_ascii=False).encode()
        if create:
            if not isinstance(value, dict):
                raise DraftError(
                    "structure",
                    "新建表必须返回单个 Data JSON 对象（含 schemaVersion、resource、revision:0、displayName、fields）。",
                )
            _validator("data-schema").validate(value)
            _refine("data-schema", value)
            DataSchema.model_validate(value)
            if not resource:
                resource = value["resource"]
            operations = [{"op": "create_resource", "dataSchema": value}]
        else:
            if not isinstance(value, list) or not value:
                raise DraftError(
                    "structure",
                    "修改既有表必须返回非空 Patch JSON 数组（如 [{\"op\":\"mount_action\",\"action\":...}]）。",
                )
            operations = value
        proposal = {
            "schemaVersion": "1.0",
            "resource": resource,
            "baseRevision": 0 if create else snapshot.revision,
            "summary": f"新建资源 {resource}" if create else f"修改资源 {resource}",
            "operations": operations,
        }
        _validator("create-proposal-input").validate(proposal)
        _refine("create-proposal-input", proposal)
        CreateProposalInput.model_validate(proposal)
    except DraftError:
        raise
    except JsonSchemaValidationError as exc:
        hint = _describe_schema_error(exc, create)
        logger.warning("draft_schema_invalid create=%s hint=%s", create, hint)
        raise DraftError("structure", hint) from None
    except (ValueError, TypeError, RecursionError) as exc:
        err_msg = str(exc)
        if "invalid action permission" in err_msg:
            hint = (
                "mount_action 的 permission 必须严格为 app:资源名:create|update|delete|export，"
                "handler.kind 须为 builtin_crud 或 builtin_export（format 为 xlsx），且 scope 不能为 batch。"
            )
        elif "enumOptions required" in err_msg:
            hint = "enum 类型字段必须在 validation.enumOptions 中提供非空选项数组。"
        elif "duplicate field" in err_msg:
            hint = "fields 中存在重复字段名，请去重。"
        elif "reserved identifier" in err_msg:
            hint = "不得使用 sys_ 或 pg_ 保留前缀。"
        else:
            hint = (
                "仅返回目标资源的 Data 对象，revision 为 0。检查字段名、类型及枚举选项。"
                if create
                else "仅返回非空 Patch 数组，核对操作字段、handler.kind 与权限码，不要返回提案外壳或完整资源。"
            )
        logger.warning("draft_structure_invalid create=%s err_type=%s", create, type(exc).__name__)
        raise DraftError("structure", hint) from None
    if create:
        _check_data(value)
    else:
        if resource != snapshot.resource:
            raise DraftError("references", "只能修改指定的资源。")
        _check_patch(operations, snapshot)
    return proposal


_RESERVED = {
    "ctid",
    "xmin",
    "xmax",
    "cmin",
    "cmax",
    "tableoid",
    "deleted_at",
    "row_version",
    "updated_at",
}
_SYSTEM = {"id": "text", "created_at": "datetime"}


def _check_field(field: dict) -> None:
    name = field["name"]
    rules = field.get("validation", {})
    if name in _RESERVED or field.get("deprecatedAt") is not None:
        raise DraftError("references", "不要声明保留列或已停用的字段。")
    if name in _SYSTEM:
        if (
            not field.get("systemManaged")
            or field["type"] != _SYSTEM[name]
            or field.get("permissionKey")
            or field.get("defaultValue") is not None
            or (name == "id" and not (rules.get("required") and rules.get("unique")))
        ):
            raise DraftError("references", "省略 id 和 created_at，由系统补齐。")
    elif field.get("systemManaged"):
        raise DraftError("references", "业务字段不能设置为系统列。")
    options = rules.get("enumOptions", [])
    values = {option["value"] for option in options}
    if options and (
        field["type"] != "enum"
        or len(values) != len(options)
        or field.get("defaultValue") is not None
        and field["defaultValue"] not in values
    ):
        raise DraftError("references", "枚举选项仅用于 enum，值需唯一且包含默认值。")


def _check_data(data: dict) -> None:
    if (
        data.get("primaryKey", "id") != "id"
        or not data.get("softDelete", True)
        or data.get("relations")
    ):
        raise DraftError("references", "仅支持单表、id 主键和软删除。")
    names = set(_SYSTEM)  # Core derives missing system fields before validating indexes.
    for field in data["fields"]:
        _check_field(field)
        names.add(field["name"])
    indexes = {data["resource"]}
    for index in data.get("indexes", []):
        columns = set(index["columns"])
        if (
            index["name"] in indexes
            or not columns <= names
            or len(columns) != len(index["columns"])
        ):
            raise DraftError("references", "索引名不可重复或与资源同名，索引列必须存在且不重复。")
        indexes.add(index["name"])


def _optional(field: dict, indexed: set[str]) -> None:
    rules = field.get("validation", {})
    if (
        field["name"] in _SYSTEM
        or field["name"] in indexed
        or field.get("index")
        or field.get("defaultValue") is not None
        or rules.get("required")
        or rules.get("unique")
    ):
        raise DraftError("references", "只能新增或停用可空且无默认值、索引或唯一约束的业务字段。")


# Keep the cross-layer checks aligned with internal/registry/validate.go.
_FORMATTERS = {
    "badge": {"enum"},
    "date": {"date"},
    "datetime": {"datetime"},
    "currency": {"integer", "decimal"},
    "boolean_tag": {"boolean"},
}
_WIDGETS = {
    "input": {"text"},
    "phone_mask": {"text"},
    "textarea": {"text", "longtext", "json"},
    "number_input": {"integer", "decimal"},
    "switch": {"boolean"},
    "select": {"enum"},
    "badge": {"enum"},
    "date_picker": {"date"},
    "datetime_picker": {"datetime"},
}
_OPERATORS = {
    "ilike": {"text", "longtext"},
    "gte_lte": {"integer", "decimal"},
    "date_range": {"date", "datetime"},
}


def _check_patch(operations: list[dict], snapshot: ResourceSchemas) -> None:
    # This snapshot can be projected by RBAC. Never merge or resubmit it as the new schema.
    data = snapshot.data.model_dump(by_alias=True, exclude_unset=True)
    original = {f["name"] for f in data["fields"]}
    active = {f["name"]: f for f in data["fields"] if not f.get("deprecatedAt")}
    indexed = {name for idx in data.get("indexes", []) for name in idx["columns"]}
    actions = {item["id"]: item["handler"] for item in snapshot.action.actions}
    for op in operations:
        kind = op["op"]
        if kind == "add_field":
            field = op["field"]
            _check_field(field)
            _optional(field, indexed)
            if field["name"] in original or field["name"] in active:
                raise DraftError("references", "新增字段名不能与已有字段或本批操作重名。")
            active[field["name"]] = field
        elif kind == "deprecate_field":
            name = op["fieldName"]
            if name not in active or name not in original:
                raise DraftError("references", "只能停用已发布且当前可用的字段。")
            _optional(active.pop(name), indexed)
            if any(name in handler.get("columns", []) for handler in actions.values()):
                raise DraftError("references", "字段仍被导出动作引用，不能停用。")
        elif kind in {"upsert_view_column", "upsert_view_filter"}:
            item = op.get("column") or op["filter"]
            if item["field"] not in active:
                raise DraftError("references", "视图只能引用当前可见且尚未停用的字段。")
            dtype = active[item["field"]]["type"]
            if "column" in op:
                fmt = item.get("formatter", "plain")
                if fmt != "plain" and dtype not in _FORMATTERS[fmt]:
                    raise DraftError("references", "列格式与字段类型不兼容。")
            else:
                operator = item["operator"]
                if (
                    dtype == "json"
                    or dtype not in _WIDGETS[item["widget"]]
                    or (operator in _OPERATORS and dtype not in _OPERATORS[operator])
                ):
                    raise DraftError("references", "筛选控件和操作符必须匹配字段类型。")
        elif kind == "reorder_view_columns":
            order = op["fields"]
            if len(set(order)) != len(order) or any(name not in active for name in order):
                raise DraftError("references", "列顺序必须包含不重复且当前可用的字段。")
        elif kind == "upsert_form_field":
            item = op["field"]
            if item["field"] not in active:
                raise DraftError("references", "表单只能引用当前可见且尚未停用的字段。")
            field_def = active[item["field"]]
            if field_def["type"] not in _WIDGETS[item["widget"]]:
                raise DraftError("references", "表单控件必须匹配字段类型。")
            if field_def.get("systemManaged") and not (
                item.get("readonlyOnEdit") and item.get("hiddenInCreate")
            ):
                raise DraftError("references", "系统字段在表单中不能设置为可写。")
        elif kind == "mount_action":
            action = op["action"]
            handler = action["handler"]
            if action["id"] in actions:
                raise DraftError("references", "动作 ID 已存在，请使用唯一 ID。")
            if handler["kind"] == "builtin_crud":
                scope = "toolbar" if handler.get("operation") == "create" else "row"
                if action["scope"] != scope:
                    raise DraftError(
                        "references",
                        "仅挂载不同 ID 的内置 CRUD 动作，新建在工具栏，编辑和删除在行内。",
                    )
            elif handler["kind"] == "builtin_export":
                columns = handler.get("columns")
                threshold = handler.get("asyncThresholdRows", 5000)
                if (
                    action["scope"] != "toolbar"
                    or handler.get("format", "xlsx") != "xlsx"
                    or not isinstance(threshold, int)
                    or not (1 <= threshold <= 5000)
                ):
                    raise DraftError(
                        "references", "导出动作仅支持工具栏 xlsx，且上限为 1 到 5000 行。"
                    )
                if columns is not None and (
                    not columns
                    or len(set(columns)) != len(columns)
                    or any(name not in active for name in columns)
                ):
                    raise DraftError("references", "导出列必须为非空、不重复且当前可用的字段。")
            else:
                raise DraftError("references", "仅支持内置 CRUD 或 xlsx 导出动作。")
            actions[action["id"]] = handler
        elif kind == "toggle_action":
            # AI catalog reads can return no actions. Core checks the authoritative action ID.
            handler = actions.get(op["actionId"])
            if handler and handler["kind"] not in {"builtin_crud", "builtin_export"}:
                raise DraftError("references", "仅能启停内置 CRUD 或导出动作。")
        else:
            raise DraftError("references", "该操作不适用于已发布资源。")
