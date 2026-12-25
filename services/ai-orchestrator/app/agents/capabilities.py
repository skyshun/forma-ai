"""Dynamic AI capability catalog derived from live Registry schemas + fixed admin guardrails."""

from __future__ import annotations

from app.agents.router import Catalog
from app.contracts import AiCapabilityDeclaration

FIXED_ADMIN_CAPABILITIES: tuple[AiCapabilityDeclaration, ...] = tuple(
    AiCapabilityDeclaration.model_validate(item)
    for item in (
        {
            "capabilityId": "system.users",
            "label": "用户管理",
            "category": "system_admin",
            "resource": "",
            "actionId": "",
            "revision": 0,
            "businessSummary": "在系统管理页面人工维护账号、启停与角色分配，AI 仅提供操作指引。",
            "aiMode": "guide_only",
            "requiredPermissions": ["sys:user:read"],
            "delegationScope": "",
            "dataScopeSummary": "仅限授权管理员在可信管理界面访问",
            "denialMessage": "账号与授权变更只允许有权的真人在系统管理页面人工完成。",
        },
        {
            "capabilityId": "system.roles",
            "label": "角色管理",
            "category": "system_admin",
            "resource": "",
            "actionId": "",
            "revision": 0,
            "businessSummary": "在系统管理页面人工维护普通角色与权限矩阵，严禁 AI 修改任何角色或管理员权限。",
            "aiMode": "guide_only",
            "requiredPermissions": ["sys:role:read"],
            "delegationScope": "",
            "dataScopeSummary": "仅限授权管理员在可信管理界面访问",
            "denialMessage": "角色与权限定义不可通过 AI 修改，请前往「系统管理 → 角色管理」人工操作。",
        },
        {
            "capabilityId": "system.policies",
            "label": "字段与行数据策略",
            "category": "system_admin",
            "resource": "",
            "actionId": "",
            "revision": 0,
            "businessSummary": "在系统管理页面人工维护角色的字段读写、脱敏策略与行级数据范围，不接受任意 SQL，严禁 AI 修改数据策略。",
            "aiMode": "guide_only",
            "requiredPermissions": ["sys:policy:manage"],
            "delegationScope": "",
            "dataScopeSummary": "仅限持有策略管理权的真人在可信管理界面配置，实时同步列表、问答、导出与插件",
            "denialMessage": "字段脱敏与行级数据策略不可通过 AI 修改，请前往「系统管理 → 角色管理 → 字段与行数据策略」人工配置。",
        },
        {
            "capabilityId": "system.effective_permissions",
            "label": "实际权限预览",
            "category": "system_admin",
            "resource": "",
            "actionId": "",
            "revision": 0,
            "businessSummary": "在用户管理页面只读预览目标账号多角色叠加后的最终权限来源、明文与脱敏变化、行范围及 AI 可用动作，不签发令牌且不读取业务行。",
            "aiMode": "guide_only",
            "requiredPermissions": ["sys:user:read", "sys:role:read"],
            "delegationScope": "",
            "dataScopeSummary": "仅限授权管理员查看系统元数据，不签发目标令牌，不读取真实业务数据",
            "denialMessage": "账号实际权限预览仅限管理员在「系统管理 → 用户管理」人工查看，AI 不可读取他人权限明细。",
        },
        {
            "capabilityId": "system.audit_logs",
            "label": "审计日志",
            "category": "system_admin",
            "resource": "",
            "actionId": "",
            "revision": 0,
            "businessSummary": "在系统管理页面只读检索操作审计与请求追踪记录。",
            "aiMode": "guide_only",
            "requiredPermissions": ["sys:audit:read"],
            "delegationScope": "",
            "dataScopeSummary": "仅限持有审计查看权的管理员检索，不进入模型上下文",
            "denialMessage": "审计日志仅限授权管理员在审计页面查看。",
        },
        {
            "capabilityId": "system.models",
            "label": "模型配置",
            "category": "system_admin",
            "resource": "",
            "actionId": "",
            "revision": 0,
            "businessSummary": "在系统管理页面人工配置模型地址、密钥与默认模型。",
            "aiMode": "guide_only",
            "requiredPermissions": ["sys:model:manage"],
            "delegationScope": "",
            "dataScopeSummary": "仅限授权管理员访问，密钥密文存储不进入模型上下文",
            "denialMessage": "模型配置仅限管理员在「系统管理 → 模型配置」页面人工维护。",
        },
    )
)


def build_authorized_capabilities(
    catalog: Catalog,
    *,
    can_propose: bool = False,
) -> list[AiCapabilityDeclaration]:
    """Build validated Section-3 AI capability declarations dynamically from the authorized Registry catalog.

    Zero hardcoded business modules or roles: newly published resources automatically appear
    once the caller holds read + ai_query grants, while platform admin capabilities remain
    strictly guide_only with empty delegationScope.
    """
    capabilities: list[AiCapabilityDeclaration] = list(FIXED_ADMIN_CAPABILITIES)
    resources = catalog.list_resources()
    for resource, display_name in sorted(resources.items()):
        snapshot = catalog.schemas(resource)
        capabilities.append(
            AiCapabilityDeclaration.model_validate(
                {
                    "capabilityId": f"app.{resource}.query",
                    "label": f"{display_name} · 只读问答",
                    "category": "business",
                    "resource": resource,
                    "actionId": "list",
                    "revision": snapshot.revision,
                    "businessSummary": f"只读查询或聚合统计「{display_name}」（{resource}）的业务数据。",
                    "aiMode": "read_query",
                    "requiredPermissions": [f"app:{resource}:read", f"app:{resource}:ai_query"],
                    "delegationScope": "query",
                    "dataScopeSummary": "严格遵守当前用户的字段策略、脱敏规则与行级数据范围",
                    "denialMessage": f"当前账号无权通过 AI 查询「{display_name}」，请联系管理员授权。",
                }
            )
        )
        if can_propose:
            capabilities.append(
                AiCapabilityDeclaration.model_validate(
                    {
                        "capabilityId": f"app.{resource}.propose",
                        "label": f"{display_name} · 结构变更提案",
                        "category": "business",
                        "resource": resource,
                        "actionId": "propose",
                        "revision": snapshot.revision,
                        "businessSummary": f"为「{display_name}」（{resource}）生成待人工审批的字段/视图/动作变更提案。",
                        "aiMode": "business_proposal",
                        "requiredPermissions": ["sys:schema:propose"],
                        "delegationScope": "generate",
                        "dataScopeSummary": "仅基于授权元数据生成预览提案，人工批准前不改表",
                        "denialMessage": "当前账号无建模提案权限，请联系管理员。",
                    }
                )
            )
    return capabilities
