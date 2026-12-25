import { useEffect, useId, useMemo, useState } from 'react';
import { Filter, Lock, Plus, RotateCcw, Save, ShieldCheck, Trash2, X } from 'lucide-react';
import { Badge, Button } from '@forma-ai/ui';
import type { Api } from '../api.js';
import {
  formatAdminError,
  MASK_STRATEGY_LABELS,
  POLICY_VARIABLE_LABELS,
  replaceRolePoliciesResponseSchema,
  rolePoliciesResponseSchema,
  ROW_OPERATOR_LABELS,
  type AdminRole,
  type MaskStrategy,
  type PolicyResourceCatalog,
  type ResourceFieldMeta,
  type RoleFieldPolicy,
  type RoleRowPolicy,
  type RowPolicyOperator,
  type RowPolicyScalar,
} from './adminApi.js';

type DraftFieldPolicy = {
  fieldName: string;
  canRead: boolean;
  canWrite: boolean;
  maskStrategy: MaskStrategy;
};

type DraftRowPolicy = {
  id: string;
  fieldName: string;
  operator: RowPolicyOperator;
  values: RowPolicyScalar[];
  pendingInput: string;
};

let rowDraftCounter = 0;
function nextDraftId(): string {
  rowDraftCounter += 1;
  return `row-policy-${rowDraftCounter}`;
}

function isTextField(field: ResourceFieldMeta | undefined): boolean {
  return field?.type === 'text' || field?.type === 'longtext';
}

function isSupportedVariable(v: RowPolicyScalar, supportedVars: readonly string[]): boolean {
  return typeof v === 'string' && supportedVars.includes(v);
}

function defaultScalarForField(field: ResourceFieldMeta, supportedVars: readonly string[]): RowPolicyScalar {
  if (isTextField(field)) {
    if (field.name.includes('owner') || field.name.includes('user') || field.name.includes('created_by')) {
      return supportedVars[0] ?? '$current_user_id';
    }
    return '';
  }
  if (field.type === 'enum') return field.enumValues[0] ?? '';
  if (field.type === 'boolean') return true;
  if (field.type === 'integer' || field.type === 'decimal') return 0;
  return '';
}

function parseInputForField(raw: string, field: ResourceFieldMeta, supportedVars: readonly string[]): { ok: true; value: RowPolicyScalar } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: '请输入取值' };
  if (trimmed.startsWith('$')) {
    if (!supportedVars.includes(trimmed)) {
      return { ok: false, error: `不支持的动态变量 ${trimmed}，仅允许 ${supportedVars.join('、')}` };
    }
    if (!isTextField(field)) {
      return { ok: false, error: `动态变量 ${trimmed} 仅支持文本类型字段` };
    }
    return { ok: true, value: trimmed };
  }
  if (field.type === 'boolean') {
    if (trimmed === 'true') return { ok: true, value: true };
    if (trimmed === 'false') return { ok: true, value: false };
    return { ok: false, error: '布尔字段仅支持 true 或 false' };
  }
  if (field.type === 'integer') {
    if (!/^-?\d+$/.test(trimmed)) return { ok: false, error: '整数字段必须输入有效整数' };
    return { ok: true, value: Number.parseInt(trimmed, 10) };
  }
  if (field.type === 'decimal') {
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return { ok: false, error: '数值字段必须输入有效数字' };
    return { ok: true, value: n };
  }
  if (field.type === 'enum' && field.enumValues.length > 0 && !field.enumValues.includes(trimmed)) {
    return { ok: false, error: `枚举值必须是 ${field.enumValues.join(' / ')} 之一` };
  }
  return { ok: true, value: trimmed };
}

function canonicalFieldKey(items: readonly DraftFieldPolicy[]): string {
  return JSON.stringify(
    [...items].sort((a, b) => a.fieldName.localeCompare(b.fieldName)),
  );
}

function canonicalRowKey(items: readonly { fieldName: string; operator: RowPolicyOperator; values: RowPolicyScalar[] }[]): string {
  return JSON.stringify(
    items
      .map(r => ({ fieldName: r.fieldName, operator: r.operator, values: r.values }))
      .sort((a, b) =>
        a.fieldName.localeCompare(b.fieldName)
        || a.operator.localeCompare(b.operator)
        || JSON.stringify(a.values).localeCompare(JSON.stringify(b.values)),
      ),
  );
}

function formatScalarLabel(v: RowPolicyScalar): string {
  if (typeof v === 'string' && POLICY_VARIABLE_LABELS[v]) {
    return POLICY_VARIABLE_LABELS[v];
  }
  if (typeof v === 'boolean') return v ? 'true（是）' : 'false（否）';
  return String(v);
}

export function RolePolicyEditor({
  api,
  role,
  canManagePolicies,
  isProtectedRole,
  isOwnRole,
  reloadKey,
  onSaved,
}: {
  api: Api;
  role: AdminRole;
  canManagePolicies: boolean;
  isProtectedRole: boolean;
  isOwnRole: boolean;
  reloadKey: number;
  onSaved: (updatedRole: AdminRole, message: string) => void;
}) {
  const fieldCaptionId = useId();
  const [resources, setResources] = useState<PolicyResourceCatalog[]>([]);
  const [savedFieldPolicies, setSavedFieldPolicies] = useState<RoleFieldPolicy[]>([]);
  const [savedRowPolicies, setSavedRowPolicies] = useState<RoleRowPolicy[]>([]);
  const [supportedOperators, setSupportedOperators] = useState<RowPolicyOperator[]>(['eq', 'neq', 'in']);
  const [supportedMasks, setSupportedMasks] = useState<MaskStrategy[]>(['none', 'phone', 'email', 'last4', 'full']);
  const [supportedVariables, setSupportedVariables] = useState<string[]>(['$current_user_id', '$current_workspace_id']);
  const [roleVersion, setRoleVersion] = useState(role.version);

  const [selectedResource, setSelectedResource] = useState('');
  const [draftFields, setDraftFields] = useState<DraftFieldPolicy[]>([]);
  const [draftRows, setDraftRows] = useState<DraftRowPolicy[]>([]);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [validationError, setValidationError] = useState('');

  const canEdit = canManagePolicies && !isProtectedRole && !isOwnRole;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setValidationError('');
    api(`/api/system/roles/${role.id}/policies`, { signal: controller.signal, suppressForbidden: true })
      .then(data => {
        if (controller.signal.aborted) return;
        const parsed = rolePoliciesResponseSchema.parse(data);
        setResources(parsed.resources);
        setSavedFieldPolicies(parsed.fieldPolicies);
        setSavedRowPolicies(parsed.rowPolicies);
        setSupportedOperators(parsed.supportedOperators);
        setSupportedMasks(parsed.supportedMaskStrategies);
        setSupportedVariables(parsed.supportedVariables);
        setRoleVersion(parsed.role.version);
        setSelectedResource(prev => {
          if (prev && parsed.resources.some(r => r.resource === prev)) return prev;
          return parsed.resources[0]?.resource ?? '';
        });
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(formatAdminError(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [api, role.id, reloadKey]);

  const currentCatalog = useMemo(
    () => resources.find(r => r.resource === selectedResource),
    [resources, selectedResource],
  );

  const activeFields = useMemo(
    () => (currentCatalog?.fields ?? []).filter(f => !f.deprecated),
    [currentCatalog],
  );

  const fieldMetaMap = useMemo(
    () => new Map(activeFields.map(f => [f.name, f])),
    [activeFields],
  );

  const rowEligibleFields = useMemo(
    () => activeFields.filter(f => f.type !== 'json'),
    [activeFields],
  );

  const savedResourceFields = useMemo<DraftFieldPolicy[]>(
    () => savedFieldPolicies
      .filter(fp => fp.resource === selectedResource)
      .map(fp => ({
        fieldName: fp.fieldName,
        canRead: fp.canRead,
        canWrite: fp.canWrite,
        maskStrategy: fp.maskStrategy,
      })),
    [savedFieldPolicies, selectedResource],
  );

  const savedResourceRows = useMemo<RoleRowPolicy[]>(
    () => savedRowPolicies.filter(rp => rp.resource === selectedResource),
    [savedRowPolicies, selectedResource],
  );

  // Sync draft state when switching resource or after reload.
  useEffect(() => {
    setDraftFields(savedResourceFields.map(fp => ({ ...fp })));
    setDraftRows(
      savedResourceRows.map(rp => ({
        id: nextDraftId(),
        fieldName: rp.fieldName,
        operator: rp.operator,
        values: [...rp.values],
        pendingInput: '',
      })),
    );
    setValidationError('');
  }, [selectedResource, savedResourceFields, savedResourceRows]);

  const draftFieldMap = useMemo(
    () => new Map(draftFields.map(fp => [fp.fieldName, fp])),
    [draftFields],
  );

  const hasUnsavedChanges = useMemo(() => {
    if (!selectedResource) return false;
    const fieldsChanged = canonicalFieldKey(savedResourceFields) !== canonicalFieldKey(draftFields);
    const rowsChanged = canonicalRowKey(savedResourceRows) !== canonicalRowKey(draftRows);
    return fieldsChanged || rowsChanged;
  }, [selectedResource, savedResourceFields, draftFields, savedResourceRows, draftRows]);

  const fieldDiffSummary = useMemo(() => {
    const beforeMap = new Map(savedResourceFields.map(f => [f.fieldName, f]));
    const afterMap = new Map(draftFields.map(f => [f.fieldName, f]));
    const added: string[] = [];
    const updated: string[] = [];
    const removed: string[] = [];
    for (const [name, after] of afterMap) {
      const before = beforeMap.get(name);
      if (!before) added.push(name);
      else if (before.canRead !== after.canRead || before.canWrite !== after.canWrite || before.maskStrategy !== after.maskStrategy) {
        updated.push(name);
      }
    }
    for (const name of beforeMap.keys()) {
      if (!afterMap.has(name)) removed.push(name);
    }
    return { added, updated, removed };
  }, [savedResourceFields, draftFields]);

  function updateFieldRule(field: ResourceFieldMeta, patch: Partial<DraftFieldPolicy>) {
    if (!canEdit || saving) return;
    setValidationError('');
    setDraftFields(prev => {
      const existing = prev.find(item => item.fieldName === field.name);
      const base: DraftFieldPolicy = existing ?? {
        fieldName: field.name,
        canRead: true,
        canWrite: !field.systemManaged,
        maskStrategy: 'none',
      };
      const next: DraftFieldPolicy = { ...base, ...patch };
      if (field.systemManaged) next.canWrite = false;
      if (!next.canRead) next.maskStrategy = 'none';
      if (existing) {
        return prev.map(item => (item.fieldName === field.name ? next : item));
      }
      return [...prev, next];
    });
  }

  function removeFieldOverride(fieldName: string) {
    if (!canEdit || saving) return;
    setValidationError('');
    setDraftFields(prev => prev.filter(item => item.fieldName !== fieldName));
  }

  function addRowRule() {
    if (!canEdit || saving || rowEligibleFields.length === 0) return;
    setValidationError('');
    const preferred = rowEligibleFields.find(f => isTextField(f) && (f.name === 'owner_id' || f.name.includes('owner')))
      ?? rowEligibleFields[0];
    if (!preferred) return;
    const initialVal = defaultScalarForField(preferred, supportedVariables);
    setDraftRows(prev => [
      ...prev,
      {
        id: nextDraftId(),
        fieldName: preferred.name,
        operator: 'eq',
        values: initialVal === '' ? [] : [initialVal],
        pendingInput: typeof initialVal === 'string' && !isSupportedVariable(initialVal, supportedVariables) ? initialVal : '',
      },
    ]);
  }

  function updateRowRule(id: string, updater: (row: DraftRowPolicy) => DraftRowPolicy) {
    if (!canEdit || saving) return;
    setValidationError('');
    setDraftRows(prev => prev.map(row => (row.id === id ? updater(row) : row)));
  }

  function removeRowRule(id: string) {
    if (!canEdit || saving) return;
    setValidationError('');
    setDraftRows(prev => prev.filter(row => row.id !== id));
  }

  function resetDraft() {
    setDraftFields(savedResourceFields.map(fp => ({ ...fp })));
    setDraftRows(
      savedResourceRows.map(rp => ({
        id: nextDraftId(),
        fieldName: rp.fieldName,
        operator: rp.operator,
        values: [...rp.values],
        pendingInput: '',
      })),
    );
    setError('');
    setValidationError('');
  }

  async function savePolicies() {
    if (!canEdit || saving || !selectedResource || !hasUnsavedChanges) return;
    setError('');
    setValidationError('');

    // Validate all row policies before sending to BFF/Core.
    const serializedRows: Array<{ fieldName: string; operator: RowPolicyOperator; values: RowPolicyScalar[] }> = [];
    for (let i = 0; i < draftRows.length; i++) {
      const row = draftRows[i];
      if (!row) continue;
      const meta = fieldMetaMap.get(row.fieldName);
      if (!meta) {
        setValidationError(`第 ${i + 1} 条行规则引用了不可用字段。`);
        return;
      }
      let finalValues = row.values;
      if ((row.operator === 'eq' || row.operator === 'neq') && finalValues.length === 0 && row.pendingInput.trim() !== '') {
        const parsed = parseInputForField(row.pendingInput, meta, supportedVariables);
        if (!parsed.ok) {
          setValidationError(`第 ${i + 1} 条行规则（${meta.label}）：${parsed.error}`);
          return;
        }
        finalValues = [parsed.value];
      }
      if (finalValues.length === 0) {
        setValidationError(`第 ${i + 1} 条行规则（${meta.label}）至少需要 1 个取值。`);
        return;
      }
      if ((row.operator === 'eq' || row.operator === 'neq') && finalValues.length !== 1) {
        setValidationError(`第 ${i + 1} 条行规则（${meta.label}）：运算符 ${row.operator} 只能配置 1 个取值。`);
        return;
      }
      for (const val of finalValues) {
        if (typeof val === 'string' && val.trim() === '') {
          setValidationError(`第 ${i + 1} 条行规则（${meta.label}）取值不能为空。`);
          return;
        }
      }
      serializedRows.push({
        fieldName: row.fieldName,
        operator: row.operator,
        values: finalValues,
      });
    }

    setSaving(true);
    try {
      const res = await api(`/api/system/roles/${role.id}/policies`, {
        method: 'PUT',
        body: {
          resource: selectedResource,
          fieldPolicies: draftFields,
          rowPolicies: serializedRows,
          expectedVersion: roleVersion,
        },
        suppressForbidden: true,
      });
      const parsed = replaceRolePoliciesResponseSchema.parse(res);
      setRoleVersion(parsed.role.version);
      setSavedFieldPolicies(prev => [
        ...prev.filter(fp => fp.resource !== selectedResource),
        ...parsed.fieldPolicies,
      ]);
      setSavedRowPolicies(prev => [
        ...prev.filter(rp => rp.resource !== selectedResource),
        ...parsed.rowPolicies,
      ]);
      const displayName = currentCatalog?.displayName ?? selectedResource;
      onSaved(
        parsed.role,
        `已保存角色「${parsed.role.name}」对「${displayName}」的字段与行策略（v${parsed.role.version}），列表、AI 问答、导出与插件四端已同步生效。`,
      );
    } catch (err) {
      setError(formatAdminError(err));
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return <p role="status" className="py-8 text-center text-sm text-slate-500">正在加载字段与行数据策略…</p>;
  }

  return (
    <div className="space-y-5">
      <div className="flex items-start gap-2 rounded-xl border border-sky-200 bg-sky-50/70 px-4 py-3 text-xs leading-5 text-sky-950">
        <ShieldCheck size={15} aria-hidden className="mt-0.5 shrink-0 text-sky-700" />
        <span>
          所有数据策略均采用结构化字段、受控运算符（<span className="font-mono">eq</span> / <span className="font-mono">neq</span> / <span className="font-mono">in</span>）与动态变量（<span className="font-mono">$current_user_id</span>、<span className="font-mono">$current_workspace_id</span>），<strong>不接受任意 SQL</strong>；同一账号在列表、AI 问答、导出与插件四端共享同一套实时策略。
        </span>
      </div>

      {!isProtectedRole && !isOwnRole && !canManagePolicies && (
        <div className="flex items-start gap-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-600">
          <Lock size={14} aria-hidden className="mt-0.5 shrink-0 text-slate-500" />
          <span>当前账号仅具备查看权限，编辑字段与行数据策略需要“字段与行策略管理（sys:policy:manage）”权限。</span>
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700">
          {error}
        </div>
      )}

      {resources.length === 0 ? (
        <p className="rounded-xl border border-dashed border-slate-200 py-8 text-center text-xs text-slate-500">
          当前工作区暂无已发布的业务资源。发布业务模块后，即可在此配置字段读写、脱敏与行级数据范围。
        </p>
      ) : (
        <>
          {/* Published Resource Selector */}
          <div className="space-y-2">
            <div className="text-xs font-medium text-slate-600">选择业务资源（按资源独立保存）</div>
            <div role="radiogroup" aria-label="选择配置数据策略的业务资源" className="flex flex-wrap gap-2">
              {resources.map(res => {
                const active = res.resource === selectedResource;
                const fpCount = savedFieldPolicies.filter(fp => fp.resource === res.resource).length;
                const rpCount = savedRowPolicies.filter(rp => rp.resource === res.resource).length;
                return (
                  <button
                    key={res.resource}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => { setSelectedResource(res.resource); setError(''); }}
                    className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-xs transition-colors ${
                      active
                        ? 'border-blue-400 bg-blue-50 font-semibold text-blue-950'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <span>{res.displayName}</span>
                    <span className="font-mono text-[11px] text-slate-400">{res.resource}</span>
                    {(fpCount > 0 || rpCount > 0) && (
                      <Badge tone="secondary">{`${fpCount} 字段 / ${rpCount} 行`}</Badge>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {currentCatalog && (
            <div className="space-y-6">
              {/* Section 1: Field Read/Write & Masking Table */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      字段读写与脱敏策略 · {currentCatalog.displayName}（rev {currentCatalog.revision}）
                    </h3>
                    <p className="mt-0.5 text-xs text-slate-500">
                      未显式覆盖的字段遵循角色资源动作权限默认值；开启脱敏后自动禁止对该字段执行筛选、排序或聚合以防明文探测。
                    </p>
                  </div>
                  <Badge tone="default">{`已覆盖 ${draftFields.length} / ${activeFields.length} 个字段`}</Badge>
                </div>

                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby={fieldCaptionId}
                  className="admin-table-wrap rounded-xl border border-slate-200"
                >
                  <table className="w-full min-w-[680px] border-separate border-spacing-0 text-left text-xs">
                    <caption id={fieldCaptionId} className="sr-only">
                      {`${currentCatalog.displayName} 字段读写与脱敏策略`}
                    </caption>
                    <thead>
                      <tr className="bg-slate-50 font-medium text-slate-600">
                        <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">字段</th>
                        <th scope="col" className="border-b border-slate-200 px-3 py-2.5">策略状态</th>
                        <th scope="col" className="border-b border-slate-200 px-3 py-2.5 text-center">允许读取</th>
                        <th scope="col" className="border-b border-slate-200 px-3 py-2.5 text-center">允许写入</th>
                        <th scope="col" className="border-b border-slate-200 px-3 py-2.5">脱敏策略</th>
                        <th scope="col" className="border-b border-slate-200 px-3 py-2.5 text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {activeFields.map(field => {
                        const override = draftFieldMap.get(field.name);
                        const canRead = override ? override.canRead : true;
                        const canWrite = override ? override.canWrite : !field.systemManaged;
                        const maskStrategy: MaskStrategy = override ? override.maskStrategy : 'none';
                        return (
                          <tr key={field.name} className={override ? 'bg-blue-50/20' : undefined}>
                            <th scope="row" className="px-3.5 py-2.5 font-medium text-slate-900">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span>{field.label}</span>
                                <span className="font-mono text-[11px] font-normal text-slate-500">{field.name}</span>
                                <Badge tone="default">{field.type}</Badge>
                                {field.systemManaged && <Badge tone="secondary">系统托管</Badge>}
                                {field.permissionKey && <Badge tone="warning">{`敏感: ${field.permissionKey}`}</Badge>}
                              </div>
                            </th>
                            <td className="px-3 py-2.5">
                              {override ? (
                                <Badge tone="secondary">显式规则</Badge>
                              ) : (
                                <span className="text-slate-400">默认</span>
                              )}
                            </td>
                            <td className="px-3 py-2.5 text-center">
                              <input
                                type="checkbox"
                                aria-label={`${field.label} 允许读取`}
                                checked={canRead}
                                disabled={!canEdit || saving}
                                onChange={e => updateFieldRule(field, { canRead: e.target.checked })}
                                className="h-4 w-4 cursor-pointer rounded border-slate-300 text-blue-600 accent-blue-600 disabled:cursor-not-allowed"
                              />
                            </td>
                            <td className="px-3 py-2.5 text-center">
                              <input
                                type="checkbox"
                                aria-label={`${field.label} 允许写入`}
                                checked={canWrite}
                                disabled={!canEdit || saving || field.systemManaged}
                                title={field.systemManaged ? '系统托管字段不可写' : undefined}
                                onChange={e => updateFieldRule(field, { canWrite: e.target.checked })}
                                className="h-4 w-4 cursor-pointer rounded border-slate-300 text-blue-600 accent-blue-600 disabled:cursor-not-allowed"
                              />
                            </td>
                            <td className="px-3 py-2.5">
                              <div className="flex flex-wrap items-center gap-2">
                                <select
                                  aria-label={`${field.label} 脱敏策略`}
                                  value={maskStrategy}
                                  disabled={!canEdit || saving || !canRead}
                                  onChange={e => updateFieldRule(field, { maskStrategy: e.target.value as MaskStrategy })}
                                  className="h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900 disabled:bg-slate-100 disabled:text-slate-400"
                                >
                                  {supportedMasks.map(strategy => (
                                    <option key={strategy} value={strategy}>
                                      {MASK_STRATEGY_LABELS[strategy]}
                                    </option>
                                  ))}
                                </select>
                                {canRead && maskStrategy !== 'none' && (
                                  <Badge tone="warning">禁止筛选/排序/聚合</Badge>
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-right">
                              {override ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  disabled={!canEdit || saving}
                                  onClick={() => removeFieldOverride(field.name)}
                                >
                                  恢复默认
                                </Button>
                              ) : (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  disabled={!canEdit || saving}
                                  onClick={() => updateFieldRule(field, {})}
                                >
                                  显式配置
                                </Button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Section 2: Parameterized Row Scope Policies */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                      <Filter size={15} aria-hidden className="text-slate-500" />
                      行级数据范围策略（{draftRows.length} 条）
                    </h3>
                    <p className="mt-0.5 text-xs text-slate-500">
                      同一角色下的多条行规则按 <span className="font-mono font-semibold">AND</span> 叠加，全部编译为参数化条件（不接受自由 SQL）；不配置则默认不按行过滤。
                    </p>
                  </div>
                  {canEdit && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={saving || rowEligibleFields.length === 0}
                      onClick={addRowRule}
                    >
                      <Plus size={14} aria-hidden />新增行范围规则
                    </Button>
                  )}
                </div>

                {draftRows.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-slate-200 py-6 text-center text-xs text-slate-500">
                    当前角色对「{currentCatalog.displayName}」未配置行级过滤规则（按资源权限访问全部记录）。
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {draftRows.map((row, idx) => {
                      const field = fieldMetaMap.get(row.fieldName) ?? rowEligibleFields[0];
                      const textEligible = isTextField(field);
                      const singleVal = row.values[0];
                      const singleIsVar = singleVal !== undefined && isSupportedVariable(singleVal, supportedVariables);

                      return (
                        <div
                          key={row.id}
                          className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge tone="default">{idx === 0 ? `规则 #${idx + 1}` : `AND · 规则 #${idx + 1}`}</Badge>

                            <select
                              aria-label={`行规则 ${idx + 1} 字段`}
                              value={row.fieldName}
                              disabled={!canEdit || saving}
                              onChange={e => {
                                const nextMeta = fieldMetaMap.get(e.target.value);
                                if (!nextMeta) return;
                                const init = defaultScalarForField(nextMeta, supportedVariables);
                                updateRowRule(row.id, cur => ({
                                  ...cur,
                                  fieldName: nextMeta.name,
                                  values: init === '' ? [] : [init],
                                  pendingInput: '',
                                }));
                              }}
                              className="h-8 rounded-lg border border-slate-300 bg-white px-2.5 text-xs text-slate-900 disabled:bg-slate-100"
                            >
                              {rowEligibleFields.map(f => (
                                <option key={f.name} value={f.name}>
                                  {`${f.label} (${f.name})`}
                                </option>
                              ))}
                            </select>

                            <select
                              aria-label={`行规则 ${idx + 1} 运算符`}
                              value={row.operator}
                              disabled={!canEdit || saving}
                              onChange={e => {
                                const nextOp = e.target.value as RowPolicyOperator;
                                updateRowRule(row.id, cur => ({
                                  ...cur,
                                  operator: nextOp,
                                  values: (nextOp === 'eq' || nextOp === 'neq') ? cur.values.slice(0, 1) : cur.values,
                                }));
                              }}
                              className="h-8 rounded-lg border border-slate-300 bg-white px-2.5 text-xs text-slate-900 disabled:bg-slate-100"
                            >
                              {supportedOperators.map(op => (
                                <option key={op} value={op}>
                                  {ROW_OPERATOR_LABELS[op]}
                                </option>
                              ))}
                            </select>

                            {/* Value editor for eq / neq */}
                            {field && (row.operator === 'eq' || row.operator === 'neq') && (
                              <div className="flex flex-1 flex-wrap items-center gap-2">
                                {textEligible && (
                                  <select
                                    aria-label={`行规则 ${idx + 1} 取值来源`}
                                    value={singleIsVar ? String(singleVal) : '__literal__'}
                                    disabled={!canEdit || saving}
                                    onChange={e => {
                                      const sel = e.target.value;
                                      if (sel === '__literal__') {
                                        updateRowRule(row.id, cur => ({ ...cur, values: [], pendingInput: '' }));
                                      } else {
                                        updateRowRule(row.id, cur => ({ ...cur, values: [sel], pendingInput: '' }));
                                      }
                                    }}
                                    className="h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900 disabled:bg-slate-100"
                                  >
                                    {supportedVariables.map(v => (
                                      <option key={v} value={v}>
                                        {POLICY_VARIABLE_LABELS[v] ?? v}
                                      </option>
                                    ))}
                                    <option value="__literal__">固定文本值</option>
                                  </select>
                                )}

                                {(!textEligible || !singleIsVar) && field.type === 'enum' && field.enumValues.length > 0 && (
                                  <select
                                    aria-label={`行规则 ${idx + 1} 固定取值`}
                                    value={singleVal !== undefined ? String(singleVal) : field.enumValues[0]}
                                    disabled={!canEdit || saving}
                                    onChange={e => updateRowRule(row.id, cur => ({ ...cur, values: [e.target.value] }))}
                                    className="h-8 rounded-lg border border-slate-300 bg-white px-2.5 text-xs text-slate-900 disabled:bg-slate-100"
                                  >
                                    {field.enumValues.map(ev => (
                                      <option key={ev} value={ev}>{ev}</option>
                                    ))}
                                  </select>
                                )}

                                {(!textEligible || !singleIsVar) && field.type === 'boolean' && (
                                  <select
                                    aria-label={`行规则 ${idx + 1} 布尔取值`}
                                    value={singleVal === false ? 'false' : 'true'}
                                    disabled={!canEdit || saving}
                                    onChange={e => updateRowRule(row.id, cur => ({ ...cur, values: [e.target.value === 'true'] }))}
                                    className="h-8 rounded-lg border border-slate-300 bg-white px-2.5 text-xs text-slate-900 disabled:bg-slate-100"
                                  >
                                    <option value="true">true（是）</option>
                                    <option value="false">false（否）</option>
                                  </select>
                                )}

                                {(!textEligible || !singleIsVar) && (field.type === 'integer' || field.type === 'decimal') && (
                                  <input
                                    type="number"
                                    step={field.type === 'integer' ? 1 : 'any'}
                                    aria-label={`行规则 ${idx + 1} 数值取值`}
                                    value={singleVal !== undefined ? String(singleVal) : row.pendingInput}
                                    disabled={!canEdit || saving}
                                    onChange={e => {
                                      const raw = e.target.value;
                                      const parsed = parseInputForField(raw, field, supportedVariables);
                                      updateRowRule(row.id, cur => ({
                                        ...cur,
                                        pendingInput: raw,
                                        values: parsed.ok ? [parsed.value] : [],
                                      }));
                                    }}
                                    className="h-8 w-36 rounded-lg border border-slate-300 bg-white px-2.5 text-xs text-slate-900 disabled:bg-slate-100"
                                  />
                                )}

                                {(!textEligible || !singleIsVar) && field.type !== 'enum' && field.type !== 'boolean' && field.type !== 'integer' && field.type !== 'decimal' && (
                                  <input
                                    type="text"
                                    aria-label={`行规则 ${idx + 1} 固定取值`}
                                    placeholder="输入固定值（不含 SQL）"
                                    value={singleVal !== undefined ? String(singleVal) : row.pendingInput}
                                    disabled={!canEdit || saving}
                                    onChange={e => {
                                      const raw = e.target.value;
                                      const trimmed = raw.trim();
                                      updateRowRule(row.id, cur => ({
                                        ...cur,
                                        pendingInput: raw,
                                        values: trimmed ? [trimmed] : [],
                                      }));
                                    }}
                                    className="h-8 min-w-[180px] flex-1 rounded-lg border border-slate-300 bg-white px-2.5 text-xs text-slate-900 disabled:bg-slate-100"
                                  />
                                )}
                              </div>
                            )}

                            {canEdit && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                aria-label={`删除行规则 ${idx + 1}`}
                                className="ml-auto text-red-700"
                                disabled={saving}
                                onClick={() => removeRowRule(row.id)}
                              >
                                <Trash2 size={14} aria-hidden />删除
                              </Button>
                            )}
                          </div>

                          {/* Multi-value chip builder for `in` operator */}
                          {field && row.operator === 'in' && (
                            <div className="space-y-2 border-t border-slate-200/70 pt-2.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {row.values.length === 0 ? (
                                  <span className="text-slate-400">尚未添加列表取值</span>
                                ) : (
                                  row.values.map((val, vIdx) => (
                                    <span
                                      key={`${String(val)}-${vIdx}`}
                                      className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-slate-800"
                                    >
                                      <span>{formatScalarLabel(val)}</span>
                                      {canEdit && (
                                        <button
                                          type="button"
                                          aria-label={`移除取值 ${String(val)}`}
                                          disabled={saving}
                                          onClick={() => updateRowRule(row.id, cur => ({
                                            ...cur,
                                            values: cur.values.filter((_, i) => i !== vIdx),
                                          }))}
                                          className="cursor-pointer text-slate-400 hover:text-red-600"
                                        >
                                          <X size={12} aria-hidden />
                                        </button>
                                      )}
                                    </span>
                                  ))
                                )}
                              </div>
                              {canEdit && (
                                <div className="flex flex-wrap items-center gap-2">
                                  {field.type === 'enum' && field.enumValues.length > 0 ? (
                                    <select
                                      aria-label={`行规则 ${idx + 1} 添加枚举值`}
                                      value={row.pendingInput || field.enumValues[0]}
                                      disabled={saving}
                                      onChange={e => updateRowRule(row.id, cur => ({ ...cur, pendingInput: e.target.value }))}
                                      className="h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs"
                                    >
                                      {field.enumValues.map(ev => (
                                        <option key={ev} value={ev}>{ev}</option>
                                      ))}
                                    </select>
                                  ) : field.type === 'boolean' ? (
                                    <select
                                      aria-label={`行规则 ${idx + 1} 添加布尔值`}
                                      value={row.pendingInput || 'true'}
                                      disabled={saving}
                                      onChange={e => updateRowRule(row.id, cur => ({ ...cur, pendingInput: e.target.value }))}
                                      className="h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs"
                                    >
                                      <option value="true">true</option>
                                      <option value="false">false</option>
                                    </select>
                                  ) : (
                                    <input
                                      type={field.type === 'integer' || field.type === 'decimal' ? 'number' : 'text'}
                                      aria-label={`行规则 ${idx + 1} 添加列表值`}
                                      placeholder="输入列表值后点击添加"
                                      value={row.pendingInput}
                                      disabled={saving}
                                      onChange={e => updateRowRule(row.id, cur => ({ ...cur, pendingInput: e.target.value }))}
                                      className="h-8 min-w-[160px] rounded-lg border border-slate-300 bg-white px-2.5 text-xs"
                                    />
                                  )}
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    disabled={saving}
                                    onClick={() => {
                                      const raw = row.pendingInput
                                        || (field.type === 'enum' ? (field.enumValues[0] ?? '') : field.type === 'boolean' ? 'true' : '');
                                      const parsed = parseInputForField(raw, field, supportedVariables);
                                      if (!parsed.ok) {
                                        setValidationError(`规则 #${idx + 1}：${parsed.error}`);
                                        return;
                                      }
                                      updateRowRule(row.id, cur => ({
                                        ...cur,
                                        values: cur.values.includes(parsed.value) ? cur.values : [...cur.values, parsed.value],
                                        pendingInput: '',
                                      }));
                                    }}
                                  >
                                    添加值
                                  </Button>
                                  {textEligible && supportedVariables.map(v => (
                                    <Button
                                      key={v}
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      disabled={saving}
                                      onClick={() => updateRowRule(row.id, cur => ({
                                        ...cur,
                                        values: cur.values.includes(v) ? cur.values : [...cur.values, v],
                                      }))}
                                    >
                                      {`+ ${v}`}
                                    </Button>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {validationError && (
                <p role="alert" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900">
                  {validationError}
                </p>
              )}

              {/* Unsaved Policy Diff & Commit Bar */}
              {canEdit && hasUnsavedChanges && (
                <div
                  aria-label="数据策略变更差异预览"
                  className="space-y-3 rounded-xl border border-blue-200 bg-blue-50/70 p-4 text-xs leading-5 text-slate-800"
                >
                  <p className="font-semibold text-blue-950">
                    待保存数据策略变更 · {currentCatalog.displayName}（当前角色版本 v{roleVersion}）
                  </p>
                  {(fieldDiffSummary.added.length > 0 || fieldDiffSummary.updated.length > 0 || fieldDiffSummary.removed.length > 0) && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-slate-700">字段策略变化：</span>
                      {fieldDiffSummary.added.map(name => (
                        <Badge key={`add-${name}`} tone="success">{`+ ${fieldMetaMap.get(name)?.label ?? name}`}</Badge>
                      ))}
                      {fieldDiffSummary.updated.map(name => (
                        <Badge key={`upd-${name}`} tone="warning">{`~ ${fieldMetaMap.get(name)?.label ?? name}`}</Badge>
                      ))}
                      {fieldDiffSummary.removed.map(name => (
                        <Badge key={`del-${name}`} tone="destructive">{`- ${fieldMetaMap.get(name)?.label ?? name}`}</Badge>
                      ))}
                    </div>
                  )}
                  <p className="text-slate-700">
                    行范围规则：{savedResourceRows.length} 条 → <strong>{draftRows.length} 条</strong>
                  </p>
                  <p className="text-slate-600">
                    保存后将自动递增角色版本与全部 {role.memberCount} 名成员的授权版本，列表、ChatBI 问答、导出与插件将按新策略实时对账执行。
                  </p>
                  <div className="flex flex-wrap justify-end gap-2 pt-1">
                    <Button type="button" size="sm" variant="outline" disabled={saving} onClick={resetDraft}>
                      <RotateCcw size={14} aria-hidden />撤销修改
                    </Button>
                    <Button type="button" size="sm" disabled={saving} onClick={savePolicies}>
                      <Save size={14} aria-hidden />{saving ? '保存中…' : '保存数据策略'}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
