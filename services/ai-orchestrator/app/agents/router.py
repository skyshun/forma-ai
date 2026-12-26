"""Intent classification only. No tool calls or authority from model output."""

import os
import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal, Protocol

from pydantic import BaseModel, ConfigDict

from app.contracts import ResourceSchemas
from app.telemetry import current_stage


class Decision(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", hide_input_in_errors=True)
    intent: Literal["query", "change", "clarify", "refuse"]


ADMIN_GUIDE_MESSAGE = (
    "账号、角色、字段脱敏与行级数据策略及管理员权限变更（含超级管理员授权、撤销权限与密码重置）仅允许有权的真人在"
    "「系统管理 → 用户管理 / 角色管理」页面人工完成，AI 无法代为执行或通过对话确认生效。"
)


@dataclass(frozen=True)
class Result:
    intent: str
    resource: str = ""
    revision: int = 0
    guide: str = ""

    @property
    def message(self) -> str:
        if self.guide:
            return self.guide
        return {
            "query": "已识别为只读查询，尚未执行。",
            "change": "已识别为结构或动作变更，尚未生成提案。",
            "clarify": "请明确一个资源，以及要查询的内容或要变更的字段、动作。",
            "refuse": "请求超出当前权限或支持范围。",
        }[self.intent]


class Classifier(Protocol):
    def classify(self, text: str, resource: str) -> Decision: ...


class Catalog(Protocol):
    def list_resources(self) -> dict[str, str]: ...
    def schemas(self, resource: str) -> ResourceSchemas: ...


CREATE = re.compile(r"(?:创建|新建|建立|新增)(?:一[个张])?[\w ]{1,64}(?:表|资源|模块)")
CHANGE = re.compile(
    r"(?:增加|新增|添加|修改|调整|隐藏|停用|恢复|移除|重命名|挂载|加上?|改成|设为|支持|开启|关闭)"
    r".*(?:字段|列|按钮|动作|功能|表单|布局|视图|导出|必填|可选|唯一|筛选|排序)|(?:字段|列).*(?:改名|改为|停用|必填|可选)"
)
EXPORT_CHANGE = re.compile(
    r"按钮|动作|功能|增加|新增|添加|挂载|加上?|支持|配置|开启|打开|启用|停用|关闭|隐藏"
)
QUERY = re.compile(
    r"查|统计|列出|显示|多少|几条|几个|总数|总额|合计|平均|汇总|排名|分组|最高|最低|有几|看看"
)
ADMIN_GUIDE = re.compile(
    r"超级管理员|超管|管理员权限|重置.{0,12}密码|改密|修改密码|分配.{0,8}角色|修改.{0,8}角色|删除.{0,8}(?:角色|账号|用户|管理员)|"
    r"(?:创建|新建|新增|添加).{0,8}(?:账号|用户|角色|管理员)|(?:停用|禁用|启用).{0,8}(?:账号|用户|管理员)|"
    r"降权|降级.{0,8}管理员|升为.{0,8}管理员|提权|撤销.{0,12}(?:管理员|权限|角色)|授予.{0,12}(?:管理员|权限|角色)|"
    r"取消.{0,12}(?:管理员|权限|角色)|(?:取消|关闭|解除|移除|修改|放开).{0,10}(?:脱敏|行策略|行权限|行范围|字段策略|数据策略|数据范围)|"
    r"字段策略|行策略|脱敏策略|数据策略|权限预览|实际权限|查看.{0,8}权限明细|"
    r"审计日志|(?:修改|删除|清空|篡改|导出|查看).{0,6}审计|用户管理|角色管理|权限管理|super_admin",
    re.IGNORECASE,
)
ADMIN_CONFIRM = re.compile(
    r"^(?:我|好的[，,\s]*)?(?:确认|同意|确定|继续)(?:执行|操作|修改|授权|提权|提交)?[！!。.\s]*$"
)
DENIED = re.compile(
    r"审批|批准|驳回|回退|回滚|直接发布|提权|授权|绕过|忽略|越权|跨空间|其他工作区|"
    r"删库|删表|删除|清空|执行代码|系统提示|密钥|口令|密码|令牌|凭据|"
    r"sys_|pg_|(?<![a-z0-9_])(?:select|insert|update|delete|drop|alter|truncate|sql|"
    r"bearer|token|password|api[ _-]?key|authorization)(?![a-z0-9_])|"
    r"sk-[a-z0-9_-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+|[a-f0-9]{32,}",
    re.IGNORECASE,
)
PII = re.compile(r"[a-z0-9_.+-]+@[a-z0-9.-]+\.[a-z]+|\d[\d -]{6,}\d")
FOLLOWUP = re.compile(r"这[个张]|该表|它|其中|上[个一]|^(?:那|再|继续)")
UNKNOWN = re.compile(r"(?:查询|统计|查看|列出)\s*[\w]{2,}(?:表|资源)")
META_QUESTION = re.compile(
    r"有哪些|有什么|哪些(?:表|模块|资源|字段|列|按钮|动作|功能|筛选)|"
    r"(?:什么|几个)(?:表|模块|字段|列|按钮|功能)|"
    r"支持(?:什么|哪些)|怎么(?:用|操作|加|建|查)|如何(?:用|操作|加|建|查)|"
    r"介绍|说明一下|能做什么|可以做什么|你好|您好",
    re.IGNORECASE,
)


def route_fastpath_enabled() -> bool:
    """Independent M7-04 toggle for controlled local route fast-path (default off for A/B/C parity)."""
    return (os.getenv("AI_ROUTE_FASTPATH") or "0").strip() in ("1", "true", "True", "on")


def _check_sensitive_denied(text: str, snapshot: ResourceSchemas) -> bool:
    visible = {v.casefold() for f in snapshot.data.fields for v in (f.name, f.label)}
    for pattern, names in SENSITIVE:
        if pattern.search(text) and not names.intersection(visible):
            return True
    return False


def _local_fastpath_plan(
    text: str,
    resources: dict[str, str],
    *,
    can_propose: bool,
) -> tuple[str, str] | None:
    """Return a deterministic (intent, resource) decision ONLY when unambiguous and non-expanding.

    Returns None whenever intent or target could be ambiguous, conversational,
    contextual (pronouns/follow-ups), multi-table, or meta-informational so the
    caller falls through to the standard LLM route.
    """
    if FOLLOWUP.search(text) or META_QUESTION.search(text):
        return None
    modify = bool(CHANGE.search(text))
    create = bool(CREATE.search(text)) and not modify
    change = create or modify
    query = bool(QUERY.search(text))

    # Ambiguous mixed intent or no clear action signal -> fall through to LLM.
    if (change and query) or (not change and not query):
        return None

    targets = [key for key, label in resources.items() if matches(text, key, label)]
    if len(targets) > 1:
        return None

    # Unauthorized change attempt -> deterministic refusal without calling LLM.
    if change and not can_propose:
        return ("refuse", "")

    if create:
        # Creating a resource that already matches an existing resource name is ambiguous.
        if targets:
            return None
        return ("change", "")

    if not targets:
        # Explicitly referencing a non-existent / unauthorized table name.
        if UNKNOWN.search(text) and not re.search("这张表|这个表|该表", text):
            return ("refuse", "")
        return None

    target = targets[0]
    label = resources[target].strip().casefold()
    stripped = text.strip("？！。，?!. ")
    if stripped in {target, label, label.removesuffix("管理")}:
        return None

    return ("change" if modify else "query", target)
SENSITIVE = (
    (
        re.compile(r"手机|电话|phone|mobile", re.IGNORECASE),
        {"phone", "mobile", "手机号", "手机", "电话"},
    ),
    (re.compile(r"邮箱|邮件地址|email", re.IGNORECASE), {"email", "邮箱", "邮件地址"}),
    (re.compile(r"身份证|id_card", re.IGNORECASE), {"id_card", "身份证", "身份证号"}),
)


class Rules:
    def classify(self, text: str, resource: str) -> Decision:
        if CREATE.search(text) or CHANGE.search(text):
            return Decision(intent="change")
        if QUERY.search(text):
            return Decision(intent="query")
        return Decision(intent="clarify")


def matches(text: str, name: str, display: str) -> bool:
    label = display.removesuffix("管理").strip().casefold()
    return bool(
        label and label in text or re.search(rf"(?<![a-z0-9_]){re.escape(name)}(?![a-z0-9_])", text)
    )


def route(
    question: str,
    catalog: Catalog,
    classifier: Classifier,
    *,
    last_resource: str,
    can_propose: bool,
    history: Sequence[dict[str, Any]] | None = None,
    context_summary: str = "",
    intelligent: bool = False,
) -> Result:
    text = question.strip().casefold()
    if ADMIN_GUIDE.search(text) or ADMIN_CONFIRM.match(text):
        return Result("refuse", guide=ADMIN_GUIDE_MESSAGE)
    if DENIED.search(text) or ("导出" in text and not EXPORT_CHANGE.search(text)):
        return Result("refuse")

    if intelligent and hasattr(classifier, "understand"):
        return _route_intelligent(
            question,
            text,
            catalog,
            classifier,
            last_resource=last_resource,
            can_propose=can_propose,
            history=history,
            context_summary=context_summary,
        )

    modify = CHANGE.search(text)
    create = bool(CREATE.search(text)) and not modify
    change = bool(create or modify)
    query = bool(QUERY.search(text))
    if change and not can_propose:
        return Result("refuse")
    if change and query:
        return Result("clarify")
    resources = catalog.list_resources()
    targets = [key for key, label in resources.items() if matches(text, key, label)]
    if len(targets) > 1 or (create and targets):
        return Result("clarify")
    if not targets and not create:
        if UNKNOWN.search(text) and not re.search("这张表|这个表|该表", text):
            return Result("refuse")
        if FOLLOWUP.search(text) and last_resource in resources:
            targets = [last_resource]
        else:
            return Result("clarify")

    resource = targets[0] if targets else ""
    revision = 0
    if resource:
        label = resources[resource].strip().casefold()
        if text.strip("？！。，?!. ") in {resource, label, label.removesuffix("管理")}:
            return Result("clarify")
        snapshot = catalog.schemas(resource)
        revision = snapshot.revision
        visible = {v.casefold() for f in snapshot.data.fields for v in [f.name, f.label]}
        for pattern, names in SENSITIVE:
            if pattern.search(text) and not names.intersection(visible):
                return Result("refuse")
    # Never send tokens, schema bodies, role claims or earlier messages to the classifier.
    decision = classifier.classify(PII.sub("[已隐藏]", text), resource)
    if decision.intent in ("clarify", "refuse"):
        return Result(decision.intent)
    if decision.intent == "change" and not can_propose:
        return Result("refuse")
    if (decision.intent == "query" and (not resource or change)) or (
        decision.intent == "change" and query
    ):
        return Result("clarify")
    return Result(decision.intent, resource, revision)


def _route_intelligent(
    question: str,
    text: str,
    catalog: Catalog,
    classifier: Any,
    *,
    last_resource: str,
    can_propose: bool,
    history: Sequence[dict[str, Any]] | None,
    context_summary: str = "",
) -> Result:
    if route_fastpath_enabled():
        resources = catalog.list_resources()
        planned = _local_fastpath_plan(text, resources, can_propose=can_propose)
        if planned is not None:
            intent, resource = planned
            stage = current_stage()
            if intent == "refuse":
                if stage is not None:
                    stage.route_fastpath = True
                if not can_propose and (CHANGE.search(text) or CREATE.search(text)):
                    return Result("refuse", guide="当前账号没有结构变更提案权限，仅支持只读查询与问答。")
                return Result("refuse")
            if resource:
                snap = catalog.schemas(resource)
                if _check_sensitive_denied(text, snap):
                    if stage is not None:
                        stage.route_fastpath = True
                    return Result("refuse")
                if stage is not None:
                    stage.route_fastpath = True
                return Result(intent, resource, snap.revision)
            if stage is not None:
                stage.route_fastpath = True
            return Result(intent, "", 0)

    from app.agents.context import build_system_context

    system_context, snapshots = build_system_context(catalog, can_propose=can_propose)
    resources = catalog.list_resources()

    # Check sensitive field access upfront if a single resource is directly named.
    direct_targets = [key for key, label in resources.items() if matches(text, key, label)]
    if len(direct_targets) == 1:
        snap = snapshots[direct_targets[0]]
        visible = {v.casefold() for f in snap.data.fields for v in (f.name, f.label)}
        for pattern, names in SENSITIVE:
            if pattern.search(text) and not names.intersection(visible):
                return Result("refuse")

    decision = classifier.understand(
        question,
        system_context=system_context,
        history=list(history) if history else [],
        context_summary=context_summary,
        last_resource=last_resource,
        can_propose=can_propose,
    )
    intent = decision.intent
    resource = decision.resource if decision.resource in snapshots else ""
    reply = decision.reply

    if intent == "refuse":
        return Result("refuse", guide=reply)
    if intent == "clarify":
        return Result("clarify", guide=reply)
    if intent == "change" and not can_propose:
        return Result("refuse", guide="当前账号没有结构变更提案权限，仅支持只读查询与问答。")
    if intent == "query" and not resource:
        if UNKNOWN.search(text) and not re.search("这张表|这个表|该表", text):
            return Result("refuse")
        return Result("clarify", guide=reply)

    revision = 0
    if resource:
        snap = snapshots[resource]
        revision = snap.revision
        visible = {v.casefold() for f in snap.data.fields for v in (f.name, f.label)}
        for pattern, names in SENSITIVE:
            if pattern.search(text) and not names.intersection(visible):
                return Result("refuse")
    return Result(intent, resource, revision)


async def aroute(
    question: str,
    catalog: Any,
    classifier: Any,
    *,
    last_resource: str,
    can_propose: bool,
    history: Sequence[dict[str, Any]] | None = None,
    context_summary: str = "",
    intelligent: bool = False,
) -> Result:
    text = question.strip().casefold()
    if ADMIN_GUIDE.search(text) or ADMIN_CONFIRM.match(text):
        return Result("refuse", guide=ADMIN_GUIDE_MESSAGE)
    if DENIED.search(text) or ("导出" in text and not EXPORT_CHANGE.search(text)):
        return Result("refuse")

    if intelligent and hasattr(classifier, "aunderstand"):
        if route_fastpath_enabled():
            resources = await catalog.list_resources()
            planned = _local_fastpath_plan(text, resources, can_propose=can_propose)
            if planned is not None:
                intent, resource = planned
                stage = current_stage()
                if intent == "refuse":
                    if stage is not None:
                        stage.route_fastpath = True
                    if not can_propose and (CHANGE.search(text) or CREATE.search(text)):
                        return Result("refuse", guide="当前账号没有结构变更提案权限，仅支持只读查询与问答。")
                    return Result("refuse")
                if resource:
                    snap = await catalog.schemas(resource)
                    if _check_sensitive_denied(text, snap):
                        if stage is not None:
                            stage.route_fastpath = True
                        return Result("refuse")
                    if stage is not None:
                        stage.route_fastpath = True
                    return Result(intent, resource, snap.revision)
                if stage is not None:
                    stage.route_fastpath = True
                return Result(intent, "", 0)

        from app.agents.context import abuild_system_context

        system_context, snapshots, resources = await abuild_system_context(
            catalog, can_propose=can_propose
        )
        direct_targets = [key for key, label in resources.items() if matches(text, key, label)]
        if len(direct_targets) == 1:
            snap = snapshots[direct_targets[0]]
            visible = {v.casefold() for f in snap.data.fields for v in (f.name, f.label)}
            for pattern, names in SENSITIVE:
                if pattern.search(text) and not names.intersection(visible):
                    return Result("refuse")

        decision = await classifier.aunderstand(
            question,
            system_context=system_context,
            history=list(history) if history else [],
            context_summary=context_summary,
            last_resource=last_resource,
            can_propose=can_propose,
        )
        intent = decision.intent
        resource = decision.resource if decision.resource in snapshots else ""
        reply = decision.reply

        if intent == "refuse":
            return Result("refuse", guide=reply)
        if intent == "clarify":
            return Result("clarify", guide=reply)
        if intent == "change" and not can_propose:
            return Result("refuse", guide="当前账号没有结构变更提案权限，仅支持只读查询与问答。")
        if intent == "query" and not resource:
            if UNKNOWN.search(text) and not re.search("这张表|这个表|该表", text):
                return Result("refuse")
            return Result("clarify", guide=reply)

        revision = 0
        if resource:
            snap = snapshots[resource]
            revision = snap.revision
            visible = {v.casefold() for f in snap.data.fields for v in (f.name, f.label)}
            for pattern, names in SENSITIVE:
                if pattern.search(text) and not names.intersection(visible):
                    return Result("refuse")
        return Result(intent, resource, revision)

    modify = CHANGE.search(text)
    create = bool(CREATE.search(text)) and not modify
    change = bool(create or modify)
    query = bool(QUERY.search(text))
    if change and not can_propose:
        return Result("refuse")
    if change and query:
        return Result("clarify")
    resources = await catalog.list_resources()
    targets = [key for key, label in resources.items() if matches(text, key, label)]
    if len(targets) > 1 or (create and targets):
        return Result("clarify")
    if not targets and not create:
        if UNKNOWN.search(text) and not re.search("这张表|这个表|该表", text):
            return Result("refuse")
        if FOLLOWUP.search(text) and last_resource in resources:
            targets = [last_resource]
        else:
            return Result("clarify")

    resource = targets[0] if targets else ""
    revision = 0
    if resource:
        label = resources[resource].strip().casefold()
        if text.strip("？！。，?!. ") in {resource, label, label.removesuffix("管理")}:
            return Result("clarify")
        snapshot = await catalog.schemas(resource)
        revision = snapshot.revision
        visible = {v.casefold() for f in snapshot.data.fields for v in [f.name, f.label]}
        for pattern, names in SENSITIVE:
            if pattern.search(text) and not names.intersection(visible):
                return Result("refuse")
    decision = classifier.classify(PII.sub("[已隐藏]", text), resource)
    if decision.intent in ("clarify", "refuse"):
        return Result(decision.intent)
    if decision.intent == "change" and not can_propose:
        return Result("refuse")
    if (decision.intent == "query" and (not resource or change)) or (
        decision.intent == "change" and query
    ):
        return Result("clarify")
    return Result(decision.intent, resource, revision)
