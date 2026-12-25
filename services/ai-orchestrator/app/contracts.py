"""Pydantic adapters over the shared Draft 7 contracts and proposal refinements."""

import json
from functools import cache
from pathlib import Path
from typing import ClassVar, Self

from jsonschema import Draft7Validator, FormatChecker, ValidationError
from pydantic import BaseModel, ConfigDict, Field, model_validator


def check_names(value):
    if isinstance(value, list):
        for item in value:
            check_names(item)
    if not isinstance(value, dict):
        return
    if value.get("type") == "enum" and not value.get("validation", {}).get("enumOptions"):
        raise ValueError("enumOptions required")
    names = [
        item["name"] for item in value.get("fields", []) if isinstance(item, dict) and "name" in item
    ]
    if len(names) != len(set(names)):
        raise ValueError("duplicate field")
    for key, item in value.items():
        if key in {
            "name",
            "field",
            "fieldName",
            "primaryKey",
            "foreignKey",
            "targetResource",
            "resource",
            "columns",
        }:
            for name in item if isinstance(item, list) else [item]:
                if isinstance(name, str) and name.startswith(("sys_", "pg_")):
                    raise ValueError("reserved identifier")
        check_names(item)


def validate(name, schema, payload):
    Draft7Validator(schema, format_checker=FormatChecker()).validate(payload)
    _refine(name, payload)


def _refine(name, payload):
    check_names(payload)
    if name == "rollback-proposal-input" and payload["targetRevision"] >= payload["baseRevision"]:
        raise ValueError("targetRevision must precede baseRevision")
    if name != "create-proposal-input":
        return
    for op in payload["operations"]:
        create = op["op"] == "create_resource"
        if create != (payload["baseRevision"] == 0):
            raise ValueError("invalid base revision")
        if create:
            data = op["dataSchema"]
            if (
                len(payload["operations"]) != 1
                or data["revision"] != 0
                or data["resource"] != payload["resource"]
            ):
                raise ValueError("invalid creation baseline")
        if op["op"] == "reorder_view_columns":
            order = op["fields"]
            if len(order) != len(set(order)):
                raise ValueError("duplicate column in reorder_view_columns")
            if any(name.startswith(("sys_", "pg_")) for name in order):
                raise ValueError("reserved identifier")
        if op["op"] == "mount_action":
            action = op["action"]
            handler = action["handler"]
            verb = None
            if handler["kind"] == "builtin_crud":
                verb = {"create": "create", "edit": "update", "delete": "delete"}.get(
                    handler["operation"]
                )
            if handler["kind"] == "builtin_export" and handler.get("format", "xlsx") == "xlsx":
                verb = "export"
            if (
                not verb
                or action["scope"] == "batch"
                or action["permission"] != f"app:{payload['resource']}:{verb}"
            ):
                raise ValueError("invalid action permission")


@cache
def _validator(name: str) -> Draft7Validator:
    # Docker copies the contracts next to app/. Source checkouts use the repository root.
    service = Path(__file__).resolve().parents[1]
    root = service if (service / "contracts").is_dir() else service.parents[1]
    path = root / "contracts" / "json-schema" / f"{name}.json"
    return Draft7Validator(json.loads(path.read_bytes()), format_checker=FormatChecker())


class _Contract(BaseModel):
    # The shared schema rejects unknown keys. Keep validated, untyped properties intact.
    model_config = ConfigDict(strict=True, extra="allow", hide_input_in_errors=True)
    contract: ClassVar[str]
    resource: str

    @model_validator(mode="before")
    @classmethod
    def check_contract(cls, value):
        try:
            _validator(cls.contract).validate(value)
            _refine(cls.contract, value)
        except ValidationError:
            raise ValueError(f"invalid {cls.contract}") from None
        return value


class DataField(BaseModel):
    model_config = ConfigDict(strict=True, extra="allow")
    name: str
    label: str
    type: str
    permission_key: str | None = Field(default=None, alias="permissionKey")
    system_managed: bool = Field(default=False, alias="systemManaged")


class DataSchema(_Contract):
    contract = "data-schema"
    revision: int
    display_name: str = Field(alias="displayName")
    fields: list[DataField]


class ViewSchema(_Contract):
    contract = "view-schema"
    revision: int
    columns: list[dict]


class ActionSchema(_Contract):
    contract = "action-schema"
    revision: int
    actions: list[dict]


class CreateProposalInput(_Contract):
    contract = "create-proposal-input"
    base_revision: int = Field(alias="baseRevision")
    summary: str
    operations: list[dict]


_ADMIN_PERM_PREFIXES = (
    "sys:super_admin:",
    "sys:user:",
    "sys:role:",
    "sys:policy:",
    "sys:audit:",
    "sys:model:",
)


class _JsonSchemaContract(BaseModel):
    model_config = ConfigDict(strict=True, extra="allow", hide_input_in_errors=True)
    contract: ClassVar[str]

    @model_validator(mode="before")
    @classmethod
    def check_contract(cls, value):
        try:
            _validator(cls.contract).validate(value)
        except ValidationError:
            raise ValueError(f"invalid {cls.contract}") from None
        return value


class AiCapabilityDeclaration(_JsonSchemaContract):
    contract = "ai-capability-declaration"
    capability_id: str = Field(alias="capabilityId")
    category: str
    resource: str
    ai_mode: str = Field(alias="aiMode")
    required_permissions: list[str] = Field(alias="requiredPermissions")
    delegation_scope: str = Field(alias="delegationScope")

    @model_validator(mode="after")
    def _enforce_ai_admin_boundary(self) -> Self:
        touches_admin = self.category == "system_admin" or any(
            p.startswith(_ADMIN_PERM_PREFIXES) for p in self.required_permissions
        )
        if touches_admin:
            if self.ai_mode not in ("forbidden", "guide_only"):
                raise ValueError("system admin capabilities must be forbidden or guide_only for AI")
            if self.delegation_scope != "":
                raise ValueError("system admin capabilities cannot declare an AI delegationScope")
        if self.ai_mode in ("forbidden", "guide_only"):
            if self.delegation_scope != "":
                raise ValueError("forbidden/guide_only capabilities must leave delegationScope empty")
        elif not self.delegation_scope:
            raise ValueError("executable AI capabilities must declare delegationScope")
        if self.ai_mode == "read_query":
            if (
                not self.resource
                or f"app:{self.resource}:read" not in self.required_permissions
                or f"app:{self.resource}:ai_query" not in self.required_permissions
            ):
                raise ValueError("read_query requires both app:<resource>:read and app:<resource>:ai_query")
            if self.delegation_scope != "query":
                raise ValueError("read_query requires query delegationScope")
        return self


class MigrationPreflightReport(_JsonSchemaContract):
    contract = "migration-preflight-report"
    status: str
    mode: str
    legacy_admins: list[dict] = Field(alias="legacyAdmins")


class ResourceSchemas(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", hide_input_in_errors=True)
    resource: str
    revision: int = Field(gt=0)
    data: DataSchema
    view: ViewSchema
    action: ActionSchema

    @model_validator(mode="after")
    def check_snapshot(self) -> Self:
        for layer in (self.data, self.view, self.action):
            if layer.resource != self.resource or layer.revision != self.revision:
                raise ValueError("inconsistent registry snapshot")
        return self


def validate_resource(
    resource: str, revision: int, data: bytes, view: bytes, action: bytes
) -> ResourceSchemas:
    return ResourceSchemas(
        resource=resource,
        revision=revision,
        data=DataSchema.model_validate_json(data),
        view=ViewSchema.model_validate_json(view),
        action=ActionSchema.model_validate_json(action),
    )
