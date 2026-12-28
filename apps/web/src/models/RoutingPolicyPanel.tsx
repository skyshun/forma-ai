import { useEffect, useId, useMemo, useState } from 'react';
import { Button } from '@forma-ai/ui';
import { z } from 'zod';
import { ApiError, type Api } from '../api.js';
import type { Model } from './ModelForm.js';

const MAX_POOL_SIZE = 8;
const MIN_POOL_SIZE = 2;

const routingModeSchema = z.enum(['default_only', 'task_role', 'weighted_pool']);
const policySchema = z.object({
  mode: routingModeSchema,
  routeModelId: z.string(),
  queryModelId: z.string(),
  generateModelId: z.string(),
  repairModelId: z.string(),
  pool: z.array(z.object({ modelConfigId: z.string(), weight: z.number().int() })),
  allowCrossProvider: z.boolean(),
  version: z.number().int(),
});
const runtimeSchema = z.object({
  primaryGateway: z.enum(['python', 'go', 'unknown']),
  canaryEnabled: z.boolean(),
  canaryPercent: z.number().int().min(0).max(100),
  canaryAllowlistCount: z.number().int().min(0),
  effectiveScope: z.enum(['go_full', 'go_canary', 'python_only', 'unknown']),
});
const policyResponse = z.object({
  policy: policySchema,
  runtime: runtimeSchema.optional(),
});

export type RoutingPolicy = z.infer<typeof policySchema>;
export type GatewayRuntime = z.infer<typeof runtimeSchema>;

const UNKNOWN_RUNTIME: GatewayRuntime = {
  primaryGateway: 'unknown',
  canaryEnabled: false,
  canaryPercent: 0,
  canaryAllowlistCount: 0,
  effectiveScope: 'unknown',
};

function originOf(rawUrl: string): string {
  try {
    const u = new URL(rawUrl.trim());
    const port = (u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80') ? '' : u.port;
    return `${u.protocol.toLowerCase()}//${u.hostname.toLowerCase()}${port ? ':' + port : ''}`;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

function describeRuntime(runtime: GatewayRuntime): { tone: string; label: string; detail: string } {
  if (runtime.effectiveScope === 'go_full') {
    return {
      tone: 'border-emerald-200 bg-emerald-50 text-emerald-950',
      label: '当前生效通道：Go 大模型网关（全量生效）',
      detail: '所有对话与模型调用均走 Go 网关，已保存的多模型调度策略即时生效。',
    };
  }
  if (runtime.effectiveScope === 'go_canary') {
    return {
      tone: 'border-sky-200 bg-sky-50 text-sky-950',
      label: `当前生效通道：双轨灰度（白名单 ${runtime.canaryAllowlistCount} 人 / 分桶 ${runtime.canaryPercent}% 走 Go 网关）`,
      detail: '本页多模型策略仅对命中的 Go 灰度流量生效；未命中灰度的流量仍走 Python 默认兼容路径。',
    };
  }
  if (runtime.effectiveScope === 'python_only') {
    return {
      tone: 'border-amber-200 bg-amber-50 text-amber-950',
      label: '当前生效通道：Python 兼容路径（策略暂未接管流量）',
      detail: '修改后的多模型策略会持久化保存至 Core，待开启 Go 网关或灰度流量后自动生效。',
    };
  }
  return {
    tone: 'border-slate-200 bg-slate-50 text-slate-800',
    label: '生效状态待确认',
    detail: '未能读取 AI 运行通道状态，策略保存仍会写入 Core，请在服务恢复后核对当前生效通道。',
  };
}

function saveNoticeFor(runtime: GatewayRuntime): string {
  if (runtime.effectiveScope === 'go_full') {
    return '多模型调度策略已保存并生效（当前通道：Go 大模型网关全量模式）。';
  }
  if (runtime.effectiveScope === 'go_canary') {
    return `多模型调度策略已保存，当前仅对 Go 灰度流量生效（白名单 ${runtime.canaryAllowlistCount} 人 / 分桶 ${runtime.canaryPercent}%）。`;
  }
  if (runtime.effectiveScope === 'python_only') {
    return '多模型调度策略已保存（当前运行在 Python 兼容路径，切换至 Go 网关或开启灰度后生效）。';
  }
  return '策略已保存，生效状态待确认。';
}

export function RoutingPolicyPanel({ api, models, onClose }: { api: Api; models: Model[]; onClose: () => void }) {
  const baseId = useId();
  const [policy, setPolicy] = useState<RoutingPolicy>();
  const [runtime, setRuntime] = useState<GatewayRuntime>(UNKNOWN_RUNTIME);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const enabledModels = useMemo(() => models.filter(m => m.enabled), [models]);
  const enabledById = useMemo(() => new Map(enabledModels.map(m => [m.id, m])), [enabledModels]);
  const defaultModel = useMemo(() => enabledModels.find(m => m.isDefault), [enabledModels]);

  useEffect(() => {
    const controller = new AbortController();
    api('/api/models/routing-policy', { signal: controller.signal })
      .then(data => {
        if (!controller.signal.aborted) {
          const parsed = policyResponse.parse(data);
          setPolicy(parsed.policy);
          setRuntime(parsed.runtime ?? UNKNOWN_RUNTIME);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('无法加载模型调度策略，请检查服务状态后重试。');
      });
    return () => controller.abort();
  }, [api]);

  const isCrossProvider = useMemo(() => {
    if (!policy || policy.mode === 'default_only') return false;
    const origins = new Set<string>();
    if (policy.mode === 'task_role') {
      if (defaultModel) origins.add(originOf(defaultModel.baseUrl));
      for (const id of [policy.routeModelId, policy.queryModelId, policy.generateModelId, policy.repairModelId]) {
        const m = id ? enabledById.get(id) : undefined;
        if (m) origins.add(originOf(m.baseUrl));
      }
    } else if (policy.mode === 'weighted_pool') {
      for (const entry of policy.pool) {
        const m = enabledById.get(entry.modelConfigId);
        if (m) origins.add(originOf(m.baseUrl));
      }
    }
    return origins.size > 1;
  }, [policy, enabledById, defaultModel]);

  const poolValidationError = useMemo(() => {
    if (!policy || policy.mode !== 'weighted_pool') return '';
    if (policy.pool.length < MIN_POOL_SIZE || policy.pool.length > MAX_POOL_SIZE) {
      return `加权分流池须配置 ${MIN_POOL_SIZE}–${MAX_POOL_SIZE} 个已启用模型。`;
    }
    const seen = new Set<string>();
    for (const entry of policy.pool) {
      if (!entry.modelConfigId || !enabledById.has(entry.modelConfigId)) {
        return '分流池仅允许选择已启用模型，请移除或替换已停用项。';
      }
      if (seen.has(entry.modelConfigId)) {
        return '分流池不能包含重复模型，请调整成员选择。';
      }
      seen.add(entry.modelConfigId);
      if (!Number.isInteger(entry.weight) || entry.weight < 1 || entry.weight > 100) {
        return '每个分流成员的权重必须为 1–100 的整数。';
      }
    }
    return '';
  }, [policy, enabledById]);

  const totalPoolWeight = useMemo(() => {
    if (!policy || policy.mode !== 'weighted_pool') return 0;
    return policy.pool.reduce((sum, item) => sum + (Number.isFinite(item.weight) && item.weight > 0 ? item.weight : 0), 0);
  }, [policy]);

  const canAddPoolMember = Boolean(
    policy &&
    policy.mode === 'weighted_pool' &&
    policy.pool.length < MAX_POOL_SIZE &&
    policy.pool.length < enabledModels.length,
  );

  function addPoolMember() {
    if (!policy || !canAddPoolMember) return;
    const used = new Set(policy.pool.map(item => item.modelConfigId));
    const nextModel = enabledModels.find(m => !used.has(m.id));
    if (!nextModel) return;
    setError('');
    setNotice('');
    setPolicy({
      ...policy,
      pool: [...policy.pool, { modelConfigId: nextModel.id, weight: 20 }],
    });
  }

  function switchMode(mode: RoutingPolicy['mode']) {
    if (!policy) return;
    setError('');
    setNotice('');
    if (mode === 'default_only') {
      setPolicy({
        ...policy,
        mode,
        routeModelId: '',
        queryModelId: '',
        generateModelId: '',
        repairModelId: '',
        pool: [],
        allowCrossProvider: false,
      });
    } else if (mode === 'task_role') {
      setPolicy({ ...policy, mode, pool: [] });
    } else {
      const nextPool = policy.pool.length >= MIN_POOL_SIZE
        ? policy.pool
        : enabledModels.slice(0, MIN_POOL_SIZE).map((m, idx) => ({ modelConfigId: m.id, weight: idx === 0 ? 70 : 30 }));
      setPolicy({
        ...policy,
        mode,
        routeModelId: '',
        queryModelId: '',
        generateModelId: '',
        repairModelId: '',
        pool: nextPool,
      });
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!policy || saving || poolValidationError) return;
    setError('');
    setNotice('');
    setSaving(true);
    try {
      const res = await api('/api/models/routing-policy', { method: 'PUT', body: policy });
      const parsed = policyResponse.parse(res);
      const nextRuntime = parsed.runtime ?? runtime;
      setPolicy(parsed.policy);
      setRuntime(nextRuntime);
      setNotice(saveNoticeFor(nextRuntime));
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setError('策略版本已变化，请关闭后重新打开。');
      } else if (err instanceof ApiError && (err.status === 400 || err.status === 412 || err.status === 422)) {
        setError(err.message || '策略校验未通过：跨供应商分流须显式勾选同意，且目标模型须已启用。');
      } else {
        setError('保存策略失败，请检查服务状态后重试。');
      }
    } finally {
      setSaving(false);
    }
  }

  const runtimeBanner = describeRuntime(runtime);

  return (
    <section aria-label="多模型调度策略" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">多模型调度策略</h2>
          <p className="mt-1 text-xs leading-5 text-slate-600">
            默认仅使用工作区默认模型。按任务分工或加权分流须由管理员显式启用，跨供应商发送须显式授权，禁止静默跨供应商转发。
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={onClose}>收起</Button>
      </div>

      <div role="status" aria-label="当前运行通道与生效范围" className={`rounded-xl border px-3.5 py-2.5 text-xs leading-5 ${runtimeBanner.tone}`}>
        <p className="font-medium">{runtimeBanner.label}</p>
        <p className="mt-0.5 opacity-90">{runtimeBanner.detail}</p>
      </div>

      {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {!policy && !error && <p role="status" className="text-sm text-slate-500">正在加载调度策略…</p>}

      {policy && (
        <form onSubmit={submit} className="space-y-4">
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-slate-800">调度模式</legend>
            <div className="flex flex-wrap gap-4 text-sm">
              <label className="flex items-center gap-1.5">
                <input type="radio" name={baseId + '-mode'} checked={policy.mode === 'default_only'}
                  onChange={() => switchMode('default_only')} />
                仅默认模型（默认）
              </label>
              <label className="flex items-center gap-1.5">
                <input type="radio" name={baseId + '-mode'} checked={policy.mode === 'task_role'}
                  disabled={enabledModels.length < 1}
                  onChange={() => switchMode('task_role')} />
                按任务分工（轻量路由 / 复杂生成）
              </label>
              <label className="flex items-center gap-1.5">
                <input type="radio" name={baseId + '-mode'} checked={policy.mode === 'weighted_pool'}
                  disabled={enabledModels.length < MIN_POOL_SIZE}
                  onChange={() => switchMode('weighted_pool')} />
                获准模型加权分流
              </label>
            </div>
          </fieldset>

          {policy.mode === 'task_role' && (
            <div className="grid gap-3 sm:grid-cols-2">
              {([
                ['routeModelId', '路由模型（ROUTE）'],
                ['queryModelId', '查询模型（QUERY / ChatBI）'],
                ['generateModelId', '生成模型（GENERATE）'],
                ['repairModelId', '语义修复模型（REPAIR）'],
              ] as const).map(([key, label]) => (
                <label key={key} htmlFor={baseId + '-' + key} className="block space-y-1 text-sm">
                  <span className="text-slate-700">{label}</span>
                  <select id={baseId + '-' + key} value={policy[key]}
                    onChange={e => setPolicy({ ...policy, [key]: e.target.value })}
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900">
                    <option value="">跟随默认模型</option>
                    {enabledModels.map(m => (
                      <option key={m.id} value={m.id}>{m.name}（{m.modelId}）</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          )}

          {policy.mode === 'weighted_pool' && (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-slate-600">
                  配置 {MIN_POOL_SIZE}–{MAX_POOL_SIZE} 个已启用模型（权重 1–100，当前 {policy.pool.length}/{Math.min(MAX_POOL_SIZE, enabledModels.length)}），Go 网关按权重平滑分流并隔离各模型熔断器。
                </p>
                <Button type="button" size="sm" variant="secondary" disabled={!canAddPoolMember} onClick={addPoolMember}>
                  添加分流成员
                </Button>
              </div>
              {policy.pool.map((entry, idx) => {
                const sharePct = totalPoolWeight > 0 && entry.weight > 0
                  ? ((entry.weight / totalPoolWeight) * 100).toFixed(1)
                  : '0.0';
                return (
                  <div key={idx} className="flex flex-wrap items-center gap-2">
                    <select aria-label={`分流模型 ${idx + 1}`} value={entry.modelConfigId}
                      onChange={e => {
                        const next = [...policy.pool];
                        next[idx] = { ...entry, modelConfigId: e.target.value };
                        setPolicy({ ...policy, pool: next });
                      }}
                      className="min-w-48 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm">
                      {enabledModels.map(m => (
                        <option key={m.id} value={m.id}>{m.name}（{m.modelId}）</option>
                      ))}
                    </select>
                    <input type="number" aria-label={`权重 ${idx + 1}`} min={1} max={100} value={entry.weight}
                      onChange={e => {
                        const raw = e.target.value === '' ? 0 : Number(e.target.value);
                        const next = [...policy.pool];
                        next[idx] = { ...entry, weight: raw };
                        setPolicy({ ...policy, pool: next });
                      }}
                      className="w-20 rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
                    <span className="w-24 text-xs text-slate-600 tabular-nums">预计占比 {sharePct}%</span>
                    {policy.pool.length > MIN_POOL_SIZE && (
                      <Button type="button" size="sm" variant="ghost"
                        onClick={() => setPolicy({ ...policy, pool: policy.pool.filter((_, i) => i !== idx) })}>
                        移除
                      </Button>
                    )}
                  </div>
                );
              })}
              {poolValidationError && <p role="alert" className="text-xs text-red-700">{poolValidationError}</p>}
            </div>
          )}

          {policy.mode !== 'default_only' && (
            <label className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-950">
              <input type="checkbox" className="mt-0.5" checked={policy.allowCrossProvider}
                onChange={e => setPolicy({ ...policy, allowCrossProvider: e.target.checked })} />
              <span>
                显式允许跨供应商地址路由
                {isCrossProvider ? '（当前配置包含多个不同供应商地址，须勾选确认才可保存）' : '（当前均指向同一供应商地址）'}
              </span>
            </label>
          )}

          <div className="flex justify-end gap-2">
            <Button type="submit" disabled={saving || Boolean(poolValidationError) || (isCrossProvider && !policy.allowCrossProvider)}>
              {saving ? '保存中…' : '保存调度策略'}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
