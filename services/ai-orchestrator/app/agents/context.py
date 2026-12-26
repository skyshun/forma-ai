"""Live RBAC-projected full-system context & sanitized multi-turn history builders."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Sequence
from typing import Any

from app.agents.capabilities import build_authorized_capabilities
from app.contracts import ResourceSchemas

_PII_RE = re.compile(r"[a-z0-9_.+-]+@[a-z0-9.-]+\.[a-z]+|\d[\d -]{6,}\d", re.IGNORECASE)
_SECRET_RE = re.compile(
    r"(?:bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+|[a-f0-9]{32,})",
    re.IGNORECASE,
)


def scrub_text(value: str, *, max_len: int = 400) -> str:
    """Remove PII and credential-like strings before crossing the model boundary."""
    text = _SECRET_RE.sub("[已隐藏]", value.strip())
    text = _PII_RE.sub("[已隐藏]", text)
    if len(text) > max_len:
        text = text[: max_len - 1] + "…"
    return text


def sanitize_history(
    history: Sequence[dict[str, Any]] | None,
    *,
    max_items: int = 12,
    max_chars: int = 400,
) -> list[dict[str, str]]:
    """Return a bounded, PII/secret-scrubbed list of recent conversation turns."""
    if not history:
        return []
    cleaned: list[dict[str, str]] = []
    for item in history[-max_items:]:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        content = item.get("content")
        if role not in ("user", "assistant") or not isinstance(content, str):
            continue
        text = scrub_text(content, max_len=max_chars)
        if not text:
            continue
        entry: dict[str, str] = {"role": role, "content": text}
        intent = item.get("intent")
        if isinstance(intent, str) and intent in ("query", "change", "clarify", "refuse"):
            entry["intent"] = intent
        resource = item.get("resource")
        if isinstance(resource, str) and re.fullmatch(r"[a-z][a-z0-9_]{1,62}", resource):
            entry["resource"] = resource
        cleaned.append(entry)
    return cleaned


def build_resource_detail(
    snapshot: ResourceSchemas,
    *,
    include_system_fields: bool = False,
) -> dict[str, Any]:
    """Extract a complete, safe summary of a resource's data, view layout, and actions."""
    data_extra = snapshot.data.model_extra or {}
    view_extra = snapshot.view.model_extra or {}

    fields: list[dict[str, Any]] = []
    for f in snapshot.data.fields:
        extra = f.model_extra or {}
        if extra.get("deprecatedAt") is not None:
            continue
        if f.system_managed and not include_system_fields:
            continue
        validation = extra.get("validation") or {}
        item: dict[str, Any] = {
            "name": f.name,
            "label": scrub_text(f.label, max_len=64),
            "type": f.type,
        }
        if f.system_managed:
            item["systemManaged"] = True
        if validation.get("required"):
            item["required"] = True
        if validation.get("unique"):
            item["unique"] = True
        if extra.get("index"):
            item["index"] = True
        if extra.get("defaultValue") is not None:
            item["defaultValue"] = extra["defaultValue"]
        enum_opts = validation.get("enumOptions") or []
        if enum_opts:
            item["enumOptions"] = [
                {
                    "value": opt["value"],
                    "label": scrub_text(str(opt.get("label", opt["value"])), max_len=64),
                }
                for opt in enum_opts
                if isinstance(opt, dict) and isinstance(opt.get("value"), str)
            ]
        fields.append(item)

    columns: list[dict[str, Any]] = []
    for col in snapshot.view.columns:
        if not isinstance(col, dict) or not isinstance(col.get("field"), str):
            continue
        entry: dict[str, Any] = {"field": col["field"]}
        if isinstance(col.get("label"), str) and col["label"]:
            entry["label"] = scrub_text(col["label"], max_len=64)
        if "visible" in col:
            entry["visible"] = bool(col["visible"])
        if "sortable" in col:
            entry["sortable"] = bool(col["sortable"])
        if isinstance(col.get("formatter"), str) and col["formatter"] != "plain":
            entry["formatter"] = col["formatter"]
        columns.append(entry)

    filters: list[dict[str, Any]] = []
    for flt in view_extra.get("filters") or []:
        if not isinstance(flt, dict) or not isinstance(flt.get("field"), str):
            continue
        entry = {"field": flt["field"]}
        if isinstance(flt.get("label"), str) and flt["label"]:
            entry["label"] = scrub_text(flt["label"], max_len=64)
        if isinstance(flt.get("operator"), str):
            entry["operator"] = flt["operator"]
        if isinstance(flt.get("widget"), str):
            entry["widget"] = flt["widget"]
        filters.append(entry)

    form_sections: list[dict[str, Any]] = []
    form_obj = view_extra.get("form")
    if isinstance(form_obj, dict) and isinstance(form_obj.get("sections"), list):
        for sec in form_obj["sections"]:
            if not isinstance(sec, dict):
                continue
            sec_fields = [
                {
                    "field": ff["field"],
                    **(
                        {"widget": ff["widget"]}
                        if isinstance(ff.get("widget"), str)
                        else {}
                    ),
                }
                for ff in (sec.get("fields") or [])
                if isinstance(ff, dict) and isinstance(ff.get("field"), str)
            ]
            form_sections.append(
                {
                    "title": scrub_text(str(sec.get("title") or ""), max_len=64),
                    "fields": sec_fields,
                }
            )

    actions: list[dict[str, Any]] = []
    for act in snapshot.action.actions:
        if not isinstance(act, dict) or not isinstance(act.get("id"), str):
            continue
        act_entry: dict[str, Any] = {
            "id": act["id"],
            "label": scrub_text(str(act.get("label") or act["id"]), max_len=64),
            "scope": act.get("scope", ""),
            "enabled": bool(act.get("enabled", True)),
            "permission": act.get("permission", ""),
        }
        if isinstance(act.get("handler"), dict):
            act_entry["handler"] = act["handler"]
        actions.append(act_entry)

    detail: dict[str, Any] = {
        "resource": snapshot.resource,
        "displayName": scrub_text(snapshot.data.display_name, max_len=64),
        "revision": snapshot.revision,
        "fields": fields,
        "view": {
            "columns": columns,
            "filters": filters,
            **({"formSections": form_sections} if form_sections else {}),
        },
        "actions": actions,
    }
    desc = data_extra.get("description")
    if isinstance(desc, str) and desc.strip():
        detail["description"] = scrub_text(desc, max_len=160)
    return detail


def build_system_context(
    catalog: Any,
    *,
    can_propose: bool,
    snapshots: dict[str, ResourceSchemas] | None = None,
) -> tuple[dict[str, Any], dict[str, ResourceSchemas]]:
    """Build a live, RBAC-projected overview of all authorized tables, views, actions & capabilities."""
    resources_map: dict[str, str] = catalog.list_resources()
    loaded: dict[str, ResourceSchemas] = dict(snapshots or {})
    resource_details: list[dict[str, Any]] = []
    for res_name in sorted(resources_map):
        if res_name not in loaded:
            loaded[res_name] = catalog.schemas(res_name)
        resource_details.append(build_resource_detail(loaded[res_name], include_system_fields=True))

    class _CachedCatalog:
        def list_resources(self) -> dict[str, str]:
            return resources_map

        def schemas(self, resource: str) -> ResourceSchemas:
            return loaded[resource]

    caps = build_authorized_capabilities(_CachedCatalog(), can_propose=can_propose)
    capability_summary = [
        {
            "id": c.capability_id,
            "label": c.label,
            "category": c.category,
            "resource": c.resource,
            "mode": c.ai_mode,
            "summary": (c.model_extra or {}).get("businessSummary", ""),
        }
        for c in caps
    ]

    context = {
        "canPropose": can_propose,
        "resources": resource_details,
        "capabilities": capability_summary,
    }
    return context, loaded


async def abuild_system_context(
    catalog: Any,
    *,
    can_propose: bool,
    snapshots: dict[str, ResourceSchemas] | None = None,
) -> tuple[dict[str, Any], dict[str, ResourceSchemas], dict[str, str]]:
    """Async counterpart of build_system_context using concurrent schema loads."""
    resources_map: dict[str, str] = await catalog.list_resources()
    loaded: dict[str, ResourceSchemas] = dict(snapshots or {})
    missing = [name for name in sorted(resources_map) if name not in loaded]
    if missing:
        fetched = await asyncio.gather(*(catalog.schemas(name) for name in missing))
        for name, snap in zip(missing, fetched, strict=True):
            loaded[name] = snap
    resource_details = [
        build_resource_detail(loaded[res_name], include_system_fields=True)
        for res_name in sorted(resources_map)
    ]

    class _CachedCatalog:
        def list_resources(self) -> dict[str, str]:
            return resources_map

        def schemas(self, resource: str) -> ResourceSchemas:
            return loaded[resource]

    caps = build_authorized_capabilities(_CachedCatalog(), can_propose=can_propose)
    capability_summary = [
        {
            "id": c.capability_id,
            "label": c.label,
            "category": c.category,
            "resource": c.resource,
            "mode": c.ai_mode,
            "summary": (c.model_extra or {}).get("businessSummary", ""),
        }
        for c in caps
    ]
    context = {
        "canPropose": can_propose,
        "resources": resource_details,
        "capabilities": capability_summary,
    }
    return context, loaded, resources_map
