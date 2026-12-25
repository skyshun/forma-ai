import { useId, useMemo } from 'react';
import { Bot, Lock, ShieldAlert, Sparkles } from 'lucide-react';
import { Badge } from '@forma-ai/ui';
import {
  AI_MODE_LABELS,
  isWildcardPermission,
  RESOURCE_VERBS,
  satisfiesPermission,
  type AiCapability,
  type PermissionItem,
} from './adminApi.js';

export interface PermissionMatrixProps {
  catalogPermissions: readonly PermissionItem[];
  catalogAiCapabilities: readonly AiCapability[];
  selectedPermissions: readonly string[];
  onChange?: (next: string[]) => void;
  readOnly: boolean;
  isSuperAdmin: boolean;
  operatorPermissions: readonly string[];
  compact?: boolean;
}

interface ResourceGroup {
  resource: string;
  displayName: string;
  itemsByVerb: ReadonlyMap<string, PermissionItem>;
}

function resourceDisplayName(resource: string, item?: PermissionItem): string {
  if (!item) return resource;
  const idx = item.label.indexOf(' · ');
  return idx > 0 ? item.label.slice(0, idx) : resource;
}

export function PermissionMatrix({
  catalogPermissions,
  catalogAiCapabilities,
  selectedPermissions,
  onChange,
  readOnly,
  isSuperAdmin,
  operatorPermissions,
  compact = false,
}: PermissionMatrixProps) {
  const tableCaptionId = useId();
  const selectedSet = useMemo(() => new Set(selectedPermissions), [selectedPermissions]);

  const { resourceGroups, schemaItems, systemItems } = useMemo(() => {
    const groupsMap = new Map<string, { displayName: string; itemsByVerb: Map<string, PermissionItem> }>();
    const schema: PermissionItem[] = [];
    const system: PermissionItem[] = [];

    for (const item of catalogPermissions) {
      if (item.category === 'resource' && item.resource) {
        let group = groupsMap.get(item.resource);
        if (!group) {
          group = { displayName: resourceDisplayName(item.resource, item), itemsByVerb: new Map() };
          groupsMap.set(item.resource, group);
        }
        const verb = item.code.split(':')[2] ?? '';
        if (verb) group.itemsByVerb.set(verb, item);
      } else if (item.category === 'schema') {
        schema.push(item);
      } else if (item.category === 'system_admin') {
        system.push(item);
      }
    }

    const groups: ResourceGroup[] = Array.from(groupsMap.entries()).map(([resource, data]) => ({
      resource,
      displayName: data.displayName,
      itemsByVerb: data.itemsByVerb,
    }));

    return { resourceGroups: groups, schemaItems: schema, systemItems: system };
  }, [catalogPermissions]);

  const wildcardGrants = useMemo(
    () => selectedPermissions.filter(isWildcardPermission),
    [selectedPermissions],
  );

  const systemAiCaps = useMemo(
    () => catalogAiCapabilities.filter(c => c.category === 'system_admin'),
    [catalogAiCapabilities],
  );
  const businessAiCaps = useMemo(
    () => catalogAiCapabilities.filter(c => c.category !== 'system_admin'),
    [catalogAiCapabilities],
  );

  function canToggleItem(item: PermissionItem): { allowed: boolean; reason?: string } {
    if (readOnly) return { allowed: false, reason: '当前为只读状态' };
    if (item.reservedOnly) return { allowed: false, reason: '保留身份专属权限，禁止授予普通角色' };
    if (!isSuperAdmin) {
      if (!item.delegatable) return { allowed: false, reason: '平台管理权限仅超级管理员可配置' };
      if (!satisfiesPermission(operatorPermissions, item.code)) {
        return { allowed: false, reason: '超出当前账号可转授范围' };
      }
    }
    return { allowed: true };
  }

  function togglePermission(code: string) {
    if (!onChange || readOnly) return;
    const next = new Set(selectedSet);
    if (next.has(code)) {
      next.delete(code);
      // Enforcing A05 invariant: revoking app:<r>:read automatically revokes app:<r>:ai_query.
      if (code.startsWith('app:') && code.endsWith(':read')) {
        const resource = code.slice('app:'.length, -':read'.length);
        next.delete(`app:${resource}:ai_query`);
      }
    } else {
      next.add(code);
    }
    onChange(Array.from(next));
  }

  return (
    <div className="space-y-5">
      {wildcardGrants.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs leading-5 text-amber-950">
          <p className="flex items-center gap-1.5 font-semibold">
            <ShieldAlert size={15} aria-hidden className="text-amber-700" />
            存量通配符权限覆盖范围说明
          </p>
          <p className="mt-1">
            该角色持有通配符权限（{wildcardGrants.join('、')}），当前实际覆盖全部已发布业务资源：
            {resourceGroups.length > 0
              ? resourceGroups.map(g => `${g.displayName} (${g.resource})`).join('、')
              : '暂无已发布业务资源'}。
            普通及自定义角色禁止新增跨资源通配符。
          </p>
        </div>
      )}

      {/* Section A: Dynamic Resource Action Matrix */}
      <section className="space-y-2.5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-900">动态业务资源操作矩阵</h3>
          <span className="text-xs text-slate-500">
            未授权项默认关闭；开启“AI 问答”须先具备该资源的“查看”权限
          </span>
        </div>

        {resourceGroups.length === 0 ? (
          <p className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 px-4 py-6 text-center text-xs text-slate-500">
            当前暂无已发布的动态业务资源；模块发布后将自动出现在此矩阵且默认全部关闭。
          </p>
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-labelledby={tableCaptionId}
            className="admin-table-wrap rounded-xl border border-slate-200 bg-white"
          >
            <table className="w-full min-w-[600px] border-separate border-spacing-0 text-left text-xs">
              <caption id={tableCaptionId} className="sr-only">动态业务资源操作权限矩阵</caption>
              <thead>
                <tr className="bg-slate-50 font-medium text-slate-600">
                  <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">业务资源</th>
                  {RESOURCE_VERBS.map(v => (
                    <th key={v.verb} scope="col" className="border-b border-slate-200 px-2.5 py-2.5 text-center">
                      {v.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {resourceGroups.map(group => {
                  const hasRead = satisfiesPermission(selectedPermissions, `app:${group.resource}:read`);
                  return (
                    <tr key={group.resource} className="hover:bg-slate-50/60">
                      <th scope="row" className="px-3.5 py-2.5 font-normal">
                        <div className="font-medium text-slate-900">{group.displayName}</div>
                        <div className="font-mono text-[11px] text-slate-500">{group.resource}</div>
                      </th>
                      {RESOURCE_VERBS.map(({ verb, label }) => {
                        const item = group.itemsByVerb.get(verb);
                        const code = item?.code ?? `app:${group.resource}:${verb}`;
                        const checked = satisfiesPermission(selectedPermissions, code);
                        const wildcardCovered = !selectedSet.has(code) && checked;
                        const gate = item ? canToggleItem(item) : { allowed: false, reason: '权限项未注册' };
                        const aiRequiresRead = verb === 'ai_query' && !hasRead && !checked;
                        const disabled = !gate.allowed || wildcardCovered || aiRequiresRead;
                        const tooltip = wildcardCovered
                          ? '由通配符权限覆盖'
                          : aiRequiresRead
                            ? '须先勾选「查看」权限后方可开启 AI 问答'
                            : gate.reason;

                        return (
                          <td key={verb} className="px-2.5 py-2.5 text-center">
                            <input
                              type="checkbox"
                              aria-label={`${group.displayName} ${label}`}
                              checked={checked}
                              disabled={disabled}
                              title={tooltip}
                              onChange={() => togglePermission(code)}
                              className="size-4 cursor-pointer accent-blue-600 disabled:cursor-not-allowed disabled:opacity-45"
                            />
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Section B: Modeling & Approval Permissions */}
      <fieldset className="space-y-2.5 rounded-xl border border-slate-200 bg-white p-4">
        <legend className="px-1 text-sm font-semibold text-slate-900">建模与审批权限</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {schemaItems.map(item => {
            const checked = selectedSet.has(item.code);
            const gate = canToggleItem(item);
            return (
              <label
                key={item.code}
                title={gate.reason}
                className={`flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm ${
                  gate.allowed ? 'cursor-pointer border-slate-200 hover:bg-slate-50' : 'cursor-not-allowed border-slate-100 bg-slate-50/70 text-slate-500'
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!gate.allowed}
                  onChange={() => togglePermission(item.code)}
                  className="mt-0.5 size-4 accent-blue-600 disabled:cursor-not-allowed"
                />
                <span className="min-w-0">
                  <span className="block font-medium text-slate-900">{item.label}</span>
                  <span className="block font-mono text-xs text-slate-500">{item.code}</span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>

      {/* Section C: Platform System Admin Permissions */}
      <fieldset className="space-y-2.5 rounded-xl border border-slate-200 bg-white p-4">
        <legend className="px-1 text-sm font-semibold text-slate-900">平台管理权限</legend>
        <p className="text-xs text-slate-500">
          平台管理权限仅用于人工可信界面，AI 永远无法调用。超级管理员专属权限不可向普通角色授予。
        </p>
        <div className={`grid gap-2 ${compact ? 'grid-cols-1' : 'sm:grid-cols-2'}`}>
          {systemItems.map(item => {
            const checked = selectedSet.has(item.code);
            const gate = canToggleItem(item);
            return (
              <label
                key={item.code}
                title={gate.reason}
                className={`flex items-start gap-2.5 rounded-lg border px-3 py-2 text-xs ${
                  gate.allowed ? 'cursor-pointer border-slate-200 hover:bg-slate-50' : 'cursor-not-allowed border-slate-100 bg-slate-50/70 text-slate-500'
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!gate.allowed}
                  onChange={() => togglePermission(item.code)}
                  className="mt-0.5 size-4 accent-blue-600 disabled:cursor-not-allowed"
                />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5 font-medium text-slate-900">
                    {item.label}
                    {item.reservedOnly && <Badge tone="destructive">保留专属</Badge>}
                  </span>
                  <span className="block font-mono text-[11px] text-slate-500">{item.code}</span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>

      {/* Section D: Live AI Capability Scope Preview */}
      {!compact && (
        <section aria-label="AI 使用范围声明" className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
              <Sparkles size={15} aria-hidden className="text-blue-600" />
              AI 使用范围与实时生效预览
            </h3>
            <span className="text-xs text-slate-500">
              AI 实际可用能力 = 当前角色权限 ∩ 模块能力声明 ∩ 实时数据策略
            </span>
          </div>

          {businessAiCaps.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-xs font-medium text-slate-600">动态业务模块 AI 能力</h4>
              <div className="grid gap-2 md:grid-cols-2">
                {businessAiCaps.map(cap => {
                  const active = cap.requiredPermissions.length > 0
                    && cap.requiredPermissions.every(req => satisfiesPermission(selectedPermissions, req));
                  return (
                    <article
                      key={cap.capabilityId}
                      className="rounded-lg border border-slate-200 bg-white p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="font-semibold text-slate-900">
                          {cap.label}
                          {cap.revision > 0 && <span className="ml-1 font-mono font-normal text-slate-400">v{cap.revision}</span>}
                        </span>
                        <div className="flex items-center gap-1">
                          <Badge tone="secondary">{AI_MODE_LABELS[cap.aiMode] ?? cap.aiMode}</Badge>
                          <Badge tone={active ? 'success' : 'default'}>{active ? '已授权' : '未授权'}</Badge>
                        </div>
                      </div>
                      <p className="mt-1.5 text-slate-600">{cap.businessSummary}</p>
                      <p className="mt-1 text-[11px] text-slate-500">
                        所需权限：<span className="font-mono">{cap.requiredPermissions.join(' + ') || '无'}</span>
                        {cap.delegationScope && ` ｜ 委托范围：${cap.delegationScope}`}
                      </p>
                      {cap.dataScopeSummary && (
                        <p className="mt-0.5 text-[11px] text-slate-500">数据范围：{cap.dataScopeSummary}</p>
                      )}
                    </article>
                  );
                })}
              </div>
            </div>
          )}

          {systemAiCaps.length > 0 && (
            <div className="space-y-2">
              <h4 className="flex items-center gap-1 text-xs font-medium text-slate-600">
                <Lock size={12} aria-hidden />
                平台固定管理入口（永久禁止 AI 写入）
              </h4>
              <div className="grid gap-2 md:grid-cols-2">
                {systemAiCaps.map(cap => (
                  <article
                    key={cap.capabilityId}
                    className="rounded-lg border border-slate-200 bg-white/80 p-3 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="flex items-center gap-1 font-semibold text-slate-800">
                        <Bot size={13} aria-hidden className="text-slate-400" />
                        {cap.label}
                      </span>
                      <Badge tone="warning">{AI_MODE_LABELS[cap.aiMode] ?? cap.aiMode}</Badge>
                    </div>
                    <p className="mt-1 text-slate-600">{cap.denialMessage || cap.businessSummary}</p>
                  </article>
                ))}
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
