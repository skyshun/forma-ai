"""Intent classification only. No tool calls or authority from model output."""

import re
from dataclasses import dataclass
from typing import Literal, Protocol

from pydantic import BaseModel, ConfigDict

from app.contracts import ResourceSchemas


class Decision(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", hide_input_in_errors=True)
    intent: Literal["query", "change", "clarify", "refuse"]


@dataclass(frozen=True)
class Result:
    intent: str
    resource: str = ""
    revision: int = 0

    @property
    def message(self) -> str:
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
    r"(?:增加|新增|添加|修改|调整|隐藏|停用|恢复|移除|重命名|挂载|加上?|改成|设为)"
    r".*(?:字段|列|按钮|动作|必填|可选|唯一|筛选|排序)|(?:字段|列).*(?:改名|改为|停用|必填|可选)"
)
QUERY = re.compile(
    r"查|统计|列出|显示|多少|几条|几个|总数|总额|合计|平均|汇总|排名|分组|最高|最低|有几|看看"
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
) -> Result:
    text = question.strip().casefold()
    if DENIED.search(text) or ("导出" in text and not re.search("按钮|动作", text)):
        return Result("refuse")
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
