import { useEffect, useId, useMemo, useState } from 'react';
import { AlertTriangle, Bot, Eye, Filter, Layers, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { Badge, Button } from '@forma-ai/ui';
import type { Api } from '../api.js';
import {
  AI_MODE_LABELS,
  effectivePermissionsResponseSchema,
  formatAdminError,
  MASK_RESOLUTION_LABELS,
  MASK_STRATEGY_LABELS,
  roleDisplayName,
  type AdminRole,
  type AdminUser,
  type EffectivePermissionsResponse,
} from './adminApi.js';

const CATEGORY_LABELS: Readonly<Record<string, string>> = {
  system_admin: '平台管理',
  schema: '建模与审批',
  resource: '业务资源',
  field: '敏感字段',
};

const ROW_MODE_LABELS: Readonly<Record<string, { label: string; tone: 'success' | 'warning' | 'destructive' | 'default' }>> = {
  unrestricted: { label: '全部行（无行限制）', tone: 'warning' },
  restricted: { label: '受行策略约束', tone: 'success' },
  denied: { label: '无读取权限', tone: 'destructive' },
  fail_closed: { label: '默认拒绝（Fail-Closed）', tone: 'destructive' },
};

export function EffectivePermissionsDialog({
  api,
  user,
  roleMap,
  onClose,
}: {
  api: Api;
  user: AdminUser;
  roleMap: ReadonlyMap<string, AdminRole>;
  onClose: () => void;
}) {
  const titleId = useId();
  const permCaptionId = useId();
  const fieldCaptionId = useId();
  const [data, setData] = useState<EffectivePermissionsResponse>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [activeTab, setActiveTab] = useState<'sources' | 'data_scope' | 'ai'>('sources');
  const [selectedResource, setSelectedResource] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    api(`/api/system/users/${user.id}/effective-permissions`, {
      signal: controller.signal,
      suppressForbidden: true,
    })
      .then(raw => {
        if (controller.signal.aborted) return;
        const parsed = effectivePermissionsResponseSchema.parse(raw);
        setData(parsed);
        setSelectedResource(parsed.resources[0]?.resource ?? '');
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(formatAdminError(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [api, user.id]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const currentResource = useMemo(
    () => data?.resources.find(r => r.resource === selectedResource) ?? data?.resources[0],
    [data, selectedResource],
  );

  const businessAiCaps = useMemo(
    () => data?.aiCapabilities.filter(c => c.category === 'business') ?? [],
    [data],
  );
  const adminAiCaps = useMemo(
    () => data?.aiCapabilities.filter(c => c.category === 'system_admin') ?? [],
    [data],
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[90dvh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl"
      >
        {/* Header */}
        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Eye size={18} aria-hidden className="text-blue-600" />
              <h2 id={titleId} className="text-base font-semibold text-slate-950">
                实际权限预览 · {user.displayName || user.email}
              </h2>
              <Badge tone={user.status === 'active' ? 'success' : 'destructive'}>
                {user.status === 'active' ? '启用' : '已停用'}
              </Badge>
              {user.isProtected && <Badge tone="warning">受保护账号</Badge>}
            </div>
            <p className="font-mono text-xs text-slate-500">
              {user.email} · ID: {user.id}
            </p>
          </div>
          <Button type="button" size="icon" variant="ghost" aria-label="关闭权限预览" onClick={onClose}>
            <X size={18} aria-hidden />
          </Button>
        </header>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
          {/* Safety Guardrail Strip */}
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-2.5 text-xs text-emerald-950">
            <ShieldCheck size={15} aria-hidden className="shrink-0 text-emerald-700" />
            <span>
              <strong>安全只读预览</strong>：直接基于系统元数据与 Go Core 统一策略引擎计算多角色叠加结果，
              <strong>不签发目标用户令牌</strong>，<strong>不读取任何真实业务数据行</strong>。
            </span>
          </div>

          {loading && (
            <p role="status" className="py-10 text-center text-sm text-slate-500">正在计算多角色叠加后的最终权限…</p>
          )}

          {error && (
            <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700">
              {error}
            </div>
          )}

          {data && (
            <>
              {!data.accountActive && (
                <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-900">
                  <ShieldAlert size={15} aria-hidden className="mt-0.5 shrink-0 text-rose-700" />
                  <span>
                    该账号当前为<strong>停用状态</strong>：运行时登录、所有数据接口及全部 AI 委托均会被拒绝。下方仍展示其所绑角色的合并定义，供恢复启用前核查。
                  </span>
                </div>
              )}

              {/* Summary Strip */}
              <div className="grid gap-3 sm:grid-cols-4">
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                  <div className="text-[11px] text-slate-500">绑定角色数</div>
                  <div className="mt-1 text-lg font-semibold text-slate-950">{data.roles.length}</div>
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                  <div className="text-[11px] text-slate-500">生效权限项</div>
                  <div className="mt-1 text-lg font-semibold text-slate-950">{data.permissions.length}</div>
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                  <div className="text-[11px] text-slate-500">可读业务模块</div>
                  <div className="mt-1 text-lg font-semibold text-slate-950">
                    {data.resources.filter(r => r.canRead).length} / {data.resources.length}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                  <div className="text-[11px] text-slate-500">可执行 AI 业务动作</div>
                  <div className="mt-1 text-lg font-semibold text-slate-950">
                    {businessAiCaps.filter(c => c.allowed).length} / {businessAiCaps.length}
                  </div>
                </div>
              </div>

              {/* Navigation Tabs */}
              <div role="tablist" aria-label="权限预览视图" className="flex flex-wrap gap-2 border-b border-slate-200 pb-3">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'sources'}
                  onClick={() => setActiveTab('sources')}
                  className={`flex cursor-pointer items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${
                    activeTab === 'sources' ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200/80'
                  }`}
                >
                  <Layers size={14} aria-hidden />权限来源与角色合并（{data.permissions.length}）
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'data_scope'}
                  onClick={() => setActiveTab('data_scope')}
                  className={`flex cursor-pointer items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${
                    activeTab === 'data_scope' ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200/80'
                  }`}
                >
                  <Filter size={14} aria-hidden />明文/脱敏变化与行范围（{data.resources.length}）
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'ai'}
                  onClick={() => setActiveTab('ai')}
                  className={`flex cursor-pointer items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${
                    activeTab === 'ai' ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200/80'
                  }`}
                >
                  <Bot size={14} aria-hidden />AI 可用动作（{businessAiCaps.filter(c => c.allowed).length}）
                </button>
              </div>

              {/* Tab 1: Sources & Role Merge */}
              {activeTab === 'sources' && (
                <div role="tabpanel" className="space-y-4">
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold text-slate-700">参与合并的角色（{data.roles.length}）</h3>
                    {data.roles.length === 0 ? (
                      <p className="rounded-xl border border-dashed border-slate-200 py-4 text-center text-xs text-slate-500">
                        该用户尚未分配任何角色，无任何操作权限。
                      </p>
                    ) : (
                      <div className="flex flex-wrap gap-2">
                        {data.roles.map(r => (
                          <div key={r.id} className="flex flex-wrap items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
                            <span className="font-semibold text-slate-900">{r.name}</span>
                            <span className="font-mono text-[11px] text-slate-500">{r.code}</span>
                            {r.isReserved && <Badge tone="warning">保留</Badge>}
                            {r.wildcardPermissions.length > 0 && (
                              <Badge tone="warning">{`含 ${r.wildcardPermissions.length} 项通配符`}</Badge>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="admin-table-wrap rounded-xl border border-slate-200">
                    <table className="w-full min-w-[620px] border-separate border-spacing-0 text-left text-xs">
                      <caption id={permCaptionId} className="sr-only">生效权限与角色来源列表</caption>
                      <thead>
                        <tr className="bg-slate-50 font-medium text-slate-600">
                          <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">权限项</th>
                          <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">分类</th>
                          <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">权限来源角色</th>
                          <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">覆盖说明</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {data.permissions.length === 0 ? (
                          <tr>
                            <td colSpan={4} className="px-4 py-6 text-center text-slate-500">无任何生效权限项。</td>
                          </tr>
                        ) : (
                          data.permissions.map(perm => (
                            <tr key={perm.code}>
                              <th scope="row" className="px-3.5 py-2.5 font-medium text-slate-900">
                                <div>{perm.label}</div>
                                <div className="font-mono text-[11px] font-normal text-slate-500">{perm.code}</div>
                              </th>
                              <td className="px-3.5 py-2.5">
                                <Badge tone="default">{CATEGORY_LABELS[perm.category] ?? perm.category}</Badge>
                              </td>
                              <td className="px-3.5 py-2.5">
                                <div className="flex flex-wrap gap-1">
                                  {perm.sourceRoleCodes.map(rc => (
                                    <Badge key={rc} tone="secondary">{roleDisplayName(rc, roleMap)}</Badge>
                                  ))}
                                </div>
                              </td>
                              <td className="px-3.5 py-2.5 text-slate-600">
                                {perm.viaWildcard ? (
                                  <Badge tone="warning">
                                    {`经通配符 app:* 覆盖（${perm.wildcardRoleCodes.join(', ')}）`}
                                  </Badge>
                                ) : (
                                  <span>显式授予</span>
                                )}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Tab 2: Field Masking Changes & Row Scope */}
              {activeTab === 'data_scope' && (
                <div role="tabpanel" className="space-y-5">
                  {data.resources.length === 0 ? (
                    <p className="rounded-xl border border-dashed border-slate-200 py-8 text-center text-xs text-slate-500">
                      当前工作区暂无已发布的业务资源。
                    </p>
                  ) : (
                    <>
                      <div role="radiogroup" aria-label="选择预览业务资源" className="flex flex-wrap gap-2">
                        {data.resources.map(res => {
                          const active = currentResource?.resource === res.resource;
                          return (
                            <button
                              key={res.resource}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              onClick={() => setSelectedResource(res.resource)}
                              className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-xs transition-colors ${
                                active
                                  ? 'border-blue-400 bg-blue-50 font-semibold text-blue-950'
                                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                              }`}
                            >
                              <span>{res.displayName}</span>
                              <Badge tone={res.canRead ? 'success' : 'default'}>
                                {res.canRead ? '可读' : '不可读'}
                              </Badge>
                            </button>
                          );
                        })}
                      </div>

                      {currentResource && (
                        <div className="space-y-4">
                          {/* Resource Verbs Summary */}
                          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3 text-xs">
                            <span className="font-semibold text-slate-900">
                              {currentResource.displayName}（{currentResource.resource} · rev {currentResource.revision}）动作合并：
                            </span>
                            {[
                              { ok: currentResource.canRead, label: '查看' },
                              { ok: currentResource.canCreate, label: '新增' },
                              { ok: currentResource.canUpdate, label: '编辑' },
                              { ok: currentResource.canDelete, label: '删除' },
                              { ok: currentResource.canExport, label: '导出' },
                              { ok: currentResource.canAiQuery, label: 'AI 问答' },
                            ].map(item => (
                              <Badge key={item.label} tone={item.ok ? 'success' : 'default'}>
                                {`${item.label}：${item.ok ? '允许' : '禁止'}`}
                              </Badge>
                            ))}
                          </div>

                          {/* Row Scope Merge Result */}
                          <div className="space-y-2.5 rounded-xl border border-slate-200 p-4 text-xs">
                            <div className="flex flex-wrap items-center gap-2">
                              <h4 className="font-semibold text-slate-900">可见数据范围（行级策略合并）</h4>
                              <Badge tone={ROW_MODE_LABELS[currentResource.rowScope.mode]?.tone ?? 'default'}>
                                {ROW_MODE_LABELS[currentResource.rowScope.mode]?.label ?? currentResource.rowScope.mode}
                              </Badge>
                            </div>
                            <p className="leading-5 text-slate-700">{currentResource.rowScope.summary}</p>

                            {currentResource.rowScope.unrestrictedByRoles.length > 0
                              && currentResource.rowScope.grantingGroups.length > 0 && (
                                <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-950">
                                  <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0 text-amber-700" />
                                  <span>
                                    多角色叠加提醒：角色 {currentResource.rowScope.unrestrictedByRoles.join('、')} 未配置行限制，授权范围并集已覆盖其他角色的行条件。
                                  </span>
                                </div>
                              )}

                            {(currentResource.rowScope.grantingGroups.length > 0 || currentResource.rowScope.restrictionGroups.length > 0) && (
                              <div className="space-y-2 pt-1">
                                {currentResource.rowScope.grantingGroups.map(g => (
                                  <div key={`g-${g.roleCode}`} className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                                    <div className="font-medium text-slate-800">
                                      授权角色组（OR）：{roleDisplayName(g.roleCode, roleMap)}（<span className="font-mono">{g.roleCode}</span>）
                                    </div>
                                    <ul className="mt-1 space-y-1 font-mono text-[11px] text-slate-600">
                                      {g.rules.map((rule, idx) => (
                                        <li key={idx}>
                                          {rule.fieldName} {rule.operator} {JSON.stringify(rule.values)}
                                          {JSON.stringify(rule.values) !== JSON.stringify(rule.resolvedValues) && (
                                            <span className="ml-2 text-blue-700">
                                              → 解析为 {JSON.stringify(rule.resolvedValues)}
                                            </span>
                                          )}
                                        </li>
                                      ))}
                                    </ul>
                                  </div>
                                ))}
                                {currentResource.rowScope.restrictionGroups.map(g => (
                                  <div key={`r-${g.roleCode}`} className="rounded-lg border border-amber-200 bg-amber-50/50 px-3 py-2">
                                    <div className="font-medium text-amber-950">
                                      附加限制角色组（AND）：{roleDisplayName(g.roleCode, roleMap)}（<span className="font-mono">{g.roleCode}</span>）
                                    </div>
                                    <ul className="mt-1 space-y-1 font-mono text-[11px] text-amber-900">
                                      {g.rules.map((rule, idx) => (
                                        <li key={idx}>
                                          {rule.fieldName} {rule.operator} {JSON.stringify(rule.values)}
                                          {JSON.stringify(rule.values) !== JSON.stringify(rule.resolvedValues) && (
                                            <span className="ml-2 text-blue-700">
                                              → 解析为 {JSON.stringify(rule.resolvedValues)}
                                            </span>
                                          )}
                                        </li>
                                      ))}
                                    </ul>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>

                          {/* Field Masking & Merge Table */}
                          <div className="admin-table-wrap rounded-xl border border-slate-200">
                            <table className="w-full min-w-[680px] border-separate border-spacing-0 text-left text-xs">
                              <caption id={fieldCaptionId} className="sr-only">
                                {`${currentResource.displayName} 字段最终读写与明文脱敏合并结果`}
                              </caption>
                              <thead>
                                <tr className="bg-slate-50 font-medium text-slate-600">
                                  <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">字段</th>
                                  <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">最终读写</th>
                                  <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">筛选/排序/聚合</th>
                                  <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">明文与脱敏变化</th>
                                  <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">角色来源与说明</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100">
                                {currentResource.fields.map(field => {
                                  const badgeTone = field.maskResolution === 'unmasked_by_merge'
                                    ? 'warning'
                                    : field.maskResolution === 'masked'
                                      ? 'secondary'
                                      : field.canRead
                                        ? 'success'
                                        : 'destructive';
                                  return (
                                    <tr key={field.fieldName} className={field.maskResolution === 'unmasked_by_merge' ? 'bg-amber-50/40' : undefined}>
                                      <th scope="row" className="px-3.5 py-2.5 font-medium text-slate-900">
                                        <div className="flex flex-wrap items-center gap-1.5">
                                          <span>{field.label}</span>
                                          <span className="font-mono text-[11px] font-normal text-slate-500">{field.fieldName}</span>
                                          {field.permissionKey && <Badge tone="warning">{field.permissionKey}</Badge>}
                                        </div>
                                      </th>
                                      <td className="px-3.5 py-2.5">
                                        <div className="flex gap-1">
                                          <Badge tone={field.canRead ? 'success' : 'destructive'}>{field.canRead ? '可读' : '不可读'}</Badge>
                                          <Badge tone={field.canWrite ? 'success' : 'default'}>{field.canWrite ? '可写' : '只读'}</Badge>
                                        </div>
                                      </td>
                                      <td className="px-3.5 py-2.5">
                                        <Badge tone={field.canFilterSortAggregate ? 'success' : 'default'}>
                                          {field.canFilterSortAggregate ? '允许' : '禁止'}
                                        </Badge>
                                      </td>
                                      <td className="px-3.5 py-2.5">
                                        <div className="flex flex-wrap items-center gap-1">
                                          <Badge tone={badgeTone}>
                                            {MASK_RESOLUTION_LABELS[field.maskResolution] ?? field.maskResolution}
                                          </Badge>
                                          {field.canRead && field.effectiveMaskStrategy !== 'none' && (
                                            <span className="font-mono text-[11px] text-slate-600">
                                              {MASK_STRATEGY_LABELS[field.effectiveMaskStrategy]}
                                            </span>
                                          )}
                                        </div>
                                      </td>
                                      <td className="px-3.5 py-2.5 space-y-1 text-slate-600">
                                        <div>{field.explanation}</div>
                                        {field.roleSources.length > 0 && (
                                          <div className="flex flex-wrap gap-1">
                                            {field.roleSources.map((src, i) => (
                                              <span
                                                key={`${src.roleCode}-${i}`}
                                                className="inline-block rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-700"
                                              >
                                                {`${src.roleCode}: 读=${src.canRead ? 'Y' : 'N'} 写=${src.canWrite ? 'Y' : 'N'} 脱敏=${src.maskStrategy}`}
                                              </span>
                                            ))}
                                          </div>
                                        )}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* Tab 3: AI Executable Capabilities */}
              {activeTab === 'ai' && (
                <div role="tabpanel" className="space-y-5">
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold text-slate-800">业务模块 AI 可用动作（{businessAiCaps.length}）</h3>
                    {businessAiCaps.length === 0 ? (
                      <p className="rounded-xl border border-dashed border-slate-200 py-5 text-center text-xs text-slate-500">
                        暂无已发布的业务模块 AI 能力。
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {businessAiCaps.map(cap => (
                          <div key={cap.capabilityId} className="space-y-1.5 rounded-xl border border-slate-200 p-3.5 text-xs">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-semibold text-slate-900">{cap.label}</span>
                                <Badge tone={cap.allowed ? 'success' : 'destructive'}>
                                  {cap.allowed ? 'AI 可执行' : '已拒绝'}
                                </Badge>
                                <Badge tone="default">{AI_MODE_LABELS[cap.aiMode] ?? cap.aiMode}</Badge>
                                {cap.delegationScope && (
                                  <span className="font-mono text-[11px] text-slate-500">scope: {cap.delegationScope}</span>
                                )}
                              </div>
                              {cap.sourceRoleCodes.length > 0 && (
                                <div className="flex flex-wrap gap-1">
                                  {cap.sourceRoleCodes.map(rc => (
                                    <Badge key={rc} tone="secondary">{roleDisplayName(rc, roleMap)}</Badge>
                                  ))}
                                </div>
                              )}
                            </div>
                            <p className="text-slate-700">{cap.reason}</p>
                            <p className="text-slate-500">数据范围：{cap.dataScopeSummary}</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold text-slate-800">平台管理入口（固定仅引导，AI 永远禁止写入）</h3>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {adminAiCaps.map(cap => (
                        <div key={cap.capabilityId} className="space-y-1 rounded-xl border border-slate-200 bg-slate-50/70 p-3 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-slate-900">{cap.label}</span>
                            <Badge tone="warning">仅人工引导</Badge>
                          </div>
                          <p className="text-slate-600">{cap.reason}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <footer className="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-6 py-3 text-xs text-slate-500">
          <span>
            {data
              ? `验证标记：issuedTargetToken=${String(data.issuedTargetToken)} · queriedBusinessRows=${String(data.queriedBusinessRows)}`
              : '只读预览模式'}
          </span>
          <Button type="button" size="sm" variant="outline" onClick={onClose}>关闭</Button>
        </footer>
      </div>
    </div>
  );
}
