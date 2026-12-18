"""Structural validation plus the proposal refinements not encoded in Draft 7."""

from jsonschema import Draft7Validator, FormatChecker


def check_names(value):
    if isinstance(value, list):
        for item in value:
            check_names(item)
    if not isinstance(value, dict):
        return
    if value.get("type") == "enum" and not value.get("validation", {}).get("enumOptions"):
        raise ValueError("enumOptions required")
    names = [item["name"] for item in value.get("fields", []) if "name" in item]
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
