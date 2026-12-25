import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Eye,
  FileSearch,
  Lock,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import { Badge, Button } from '@forma-ai/ui';
import type { Api, Session } from '../api.js';
import {
  AUDIT_ACTION_LABELS,
  AUDIT_RESULT_OPTIONS,
  diffPermissions,
  formatAdminError,
  listAuditLogsResponseSchema,
  listRolesResponseSchema,
  PRESET_ROLE_LABELS,
  roleDisplayName,
  type AdminRole,
  type AuditLogEntry,
} from './adminApi.js';

const PAGE_SIZE = 20;

const inputClass = 'h-9 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600';

type AuditFilters = {
  actorId: string;
  roleCode: string;
  result: string;
  requestId: string;
  fromLocal: string;
  toLocal: string;
  page: number;
};

const EMPTY_FILTERS: AuditFilters = {
  actorId: '',
  roleCode: '',
  result: '',
  requestId: '',
  fromLocal: '',
  toLocal: '',
  page: 1,
};

function localInputToUtcIso(local: string): string {
  const trimmed = local.trim();
  if (!trimmed) return '';
  const dt = new Date(trimmed);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toISOString();
}

function formatDateTime(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleString('zh-CN', { hour12: false });
}

function entryResult(entry: AuditLogEntry): string {
  const r = entry.metadata.result;
  return typeof r === 'string' && r ? r : 'UNKNOWN';
}

function resultTone(result: string): 'success' | 'destructive' | 'warning' | 'default' {
  if (result === 'OK') return 'success';
  if (result === 'Aborted' || result === 'FailedPrecondition') return 'warning';
  if (result === 'PermissionDenied' || result === 'Unauthenticated' || result === 'InvalidArgument') return 'destructive';
  return 'default';
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function buildCompactSummary(entry: AuditLogEntry): string {
  const meta = entry.metadata;
  const res = entryResult(entry);
  if (res !== 'OK') {
    const reason = typeof meta.reason === 'string' ? meta.reason : typeof meta.error === 'string' ? meta.error : '';
    return reason ? `失败原因：${reason}` : `执行结果：${res}`;
  }
  if (Array.isArray(meta.beforePermissions) || Array.isArray(meta.afterPermissions)) {
    const d = diffPermissions(asStringArray(meta.beforePermissions), asStringArray(meta.afterPermissions));
    return `权限差异：+${d.added.length} / -${d.removed.length}`;
  }
  if (Array.isArray(meta.beforeRoles) || Array.isArray(meta.afterRoles)) {
    const d = diffPermissions(asStringArray(meta.beforeRoles), asStringArray(meta.afterRoles));
    return `角色差异：+${d.added.length} / -${d.removed.length}`;
  }
  if (Array.isArray(meta.afterFieldPolicies) || Array.isArray(meta.afterRowPolicies)) {
    const targetRes = typeof meta.targetResource === 'string' ? meta.targetResource : '';
    const fCount = Array.isArray(meta.afterFieldPolicies) ? meta.afterFieldPolicies.length : 0;
    const rCount = Array.isArray(meta.afterRowPolicies) ? meta.afterRowPolicies.length : 0;
    return `${targetRes ? `资源 ${targetRes} · ` : ''}${fCount} 条字段策略 / ${rCount} 条行策略`;
  }
  if (typeof meta.operation === 'string' && typeof meta.roleCode === 'string') {
    return `${meta.operation === 'grant' ? '授予' : '撤销'} ${meta.roleCode}${typeof meta.reason === 'string' && meta.reason ? `（${meta.reason}）` : ''}`;
  }
  if (typeof meta.beforeStatus === 'string' && typeof meta.afterStatus === 'string') {
    return `状态：${meta.beforeStatus} → ${meta.afterStatus}`;
  }
  return entry.targetId ? `目标：${entry.targetId}` : '—';
}

function AuditDetailDialog({
  entry,
  roleMap,
  onFilterByRequestId,
  onClose,
}: {
  entry: AuditLogEntry;
  roleMap: ReadonlyMap<string, AdminRole>;
  onFilterByRequestId: (reqId: string) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const res = entryResult(entry);
  const meta = entry.metadata;

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const roleDiff = useMemo(() => {
    if (!Array.isArray(meta.beforeRoles) && !Array.isArray(meta.afterRoles)) return null;
    const before = asStringArray(meta.beforeRoles);
    const after = asStringArray(meta.afterRoles);
    return { before, after, ...diffPermissions(before, after) };
  }, [meta]);

  const permDiff = useMemo(() => {
    if (!Array.isArray(meta.beforePermissions) && !Array.isArray(meta.afterPermissions)) return null;
    const before = asStringArray(meta.beforePermissions);
    const after = asStringArray(meta.afterPermissions);
    return { before, after, ...diffPermissions(before, after) };
  }, [meta]);

  const hasPolicyDiff = Array.isArray(meta.beforeFieldPolicies)
    || Array.isArray(meta.afterFieldPolicies)
    || Array.isArray(meta.beforeRowPolicies)
    || Array.isArray(meta.afterRowPolicies);

  const hasStatusDiff = typeof meta.beforeStatus === 'string' || typeof meta.afterStatus === 'string';
  const hasPrivilegedChange = typeof meta.operation === 'string' && typeof meta.roleCode === 'string';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[88dvh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl"
      >
        <header className="flex items-start justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <FileSearch size={18} aria-hidden className="text-blue-600" />
              <h2 id={titleId} className="text-base font-semibold text-slate-950">
                审计记录详情 #{entry.id}
              </h2>
              <Badge tone={resultTone(res)}>{res}</Badge>
            </div>
            <p className="text-xs text-slate-500">
              {AUDIT_ACTION_LABELS[entry.action] ?? entry.action}（<span className="font-mono">{entry.action}</span>）· {formatDateTime(entry.createdAt)}
            </p>
          </div>
          <Button type="button" size="icon" variant="ghost" aria-label="关闭审计详情" onClick={onClose}>
            <X size={18} aria-hidden />
          </Button>
        </header>

        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5 text-xs">
          {/* Failure / Denial Highlight */}
          {res !== 'OK' && (
            <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-4 text-rose-950">
              <AlertTriangle size={15} aria-hidden className="mt-0.5 shrink-0 text-rose-700" />
              <div className="space-y-1">
                <div className="font-semibold">操作未通过 / 失败原因（{res}）</div>
                <p>
                  {typeof meta.reason === 'string' && meta.reason
                    ? meta.reason
                    : typeof meta.error === 'string' && meta.error
                      ? meta.error
                      : `服务端按 ${res} 策略拦截该请求，未产生部分写入。`}
                </p>
              </div>
            </div>
          )}

          {/* Core Metadata Grid */}
          <dl className="grid gap-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4 sm:grid-cols-2">
            <div>
              <dt className="text-slate-500">操作者</dt>
              <dd className="mt-0.5 font-medium text-slate-900">
                {entry.actorDisplayName || entry.actorEmail || entry.actorId}
                {entry.actorEmail && <span className="ml-1.5 font-mono text-[11px] text-slate-500">{entry.actorEmail}</span>}
              </dd>
              <dd className="font-mono text-[11px] text-slate-400">ID: {entry.actorId}</dd>
            </div>
            <div>
              <dt className="text-slate-500">操作者角色</dt>
              <dd className="mt-1 flex flex-wrap gap-1">
                {entry.actorRoles.length === 0 ? (
                  <span className="text-slate-400">无 / 系统路径</span>
                ) : (
                  entry.actorRoles.map(rc => (
                    <Badge key={rc} tone="secondary">{roleDisplayName(rc, roleMap)}</Badge>
                  ))
                )}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">目标资源与对象 ID</dt>
              <dd className="mt-0.5 font-mono text-slate-800">
                {entry.resource}{entry.targetId ? ` / ${entry.targetId}` : ''}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">请求 ID 与来源</dt>
              <dd className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-slate-800">
                <span>{entry.requestId || '—'}</span>
                {typeof meta.service === 'string' && <Badge tone="default">{meta.service}</Badge>}
                {entry.requestId && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => { onFilterByRequestId(entry.requestId); onClose(); }}
                  >
                    追踪同请求
                  </Button>
                )}
              </dd>
            </div>
          </dl>

          {/* Authorization Before/After Diff Section */}
          {(roleDiff || permDiff || hasPolicyDiff || hasStatusDiff || hasPrivilegedChange) && (
            <section aria-label="授权前后差异" className="space-y-3 rounded-xl border border-blue-200 bg-blue-50/50 p-4">
              <h3 className="font-semibold text-blue-950">授权前后差异追踪</h3>

              {hasPrivilegedChange && (
                <div className="space-y-1 text-slate-800">
                  <div>
                    特权角色操作：<strong>{meta.operation === 'grant' ? '授予' : '撤销'}</strong>{' '}
                    <Badge tone="warning">{String(meta.roleCode)}</Badge>
                  </div>
                  {typeof meta.reason === 'string' && meta.reason && (
                    <div>变更理由：{meta.reason}</div>
                  )}
                </div>
              )}

              {hasStatusDiff && (
                <div className="text-slate-800">
                  账号状态变化：<span className="font-mono">{String(meta.beforeStatus ?? '—')}</span> →{' '}
                  <strong className="font-mono">{String(meta.afterStatus ?? '—')}</strong>
                </div>
              )}

              {roleDiff && (
                <div className="space-y-1.5">
                  <div className="font-medium text-slate-700">角色变更前后：</div>
                  <div className="flex flex-wrap gap-1.5">
                    {roleDiff.added.map(rc => (
                      <Badge key={`r-add-${rc}`} tone="success">{`+ ${roleDisplayName(rc, roleMap)} (${rc})`}</Badge>
                    ))}
                    {roleDiff.removed.map(rc => (
                      <Badge key={`r-rem-${rc}`} tone="destructive">{`- ${roleDisplayName(rc, roleMap)} (${rc})`}</Badge>
                    ))}
                    {roleDiff.added.length === 0 && roleDiff.removed.length === 0 && (
                      <span className="text-slate-500">角色集合无增减（{roleDiff.after.join(', ') || '空'}）</span>
                    )}
                  </div>
                </div>
              )}

              {permDiff && (
                <div className="space-y-1.5">
                  <div className="font-medium text-slate-700">权限码变更前后：</div>
                  <div className="flex flex-wrap gap-1.5">
                    {permDiff.added.map(code => (
                      <Badge key={`p-add-${code}`} tone="success">{`+ ${code}`}</Badge>
                    ))}
                    {permDiff.removed.map(code => (
                      <Badge key={`p-rem-${code}`} tone="destructive">{`- ${code}`}</Badge>
                    ))}
                    {permDiff.added.length === 0 && permDiff.removed.length === 0 && (
                      <span className="text-slate-500">权限集合无增减</span>
                    )}
                  </div>
                </div>
              )}

              {hasPolicyDiff && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="rounded-lg border border-slate-200 bg-white p-3">
                    <div className="font-medium text-slate-700">变更前策略（Before）</div>
                    <pre className="mt-1.5 max-h-40 overflow-auto font-mono text-[11px] text-slate-600">
                      {JSON.stringify({
                        fieldPolicies: meta.beforeFieldPolicies ?? [],
                        rowPolicies: meta.beforeRowPolicies ?? [],
                      }, null, 2)}
                    </pre>
                  </div>
                  <div className="rounded-lg border border-slate-200 bg-white p-3">
                    <div className="font-medium text-slate-700">变更后策略（After）</div>
                    <pre className="mt-1.5 max-h-40 overflow-auto font-mono text-[11px] text-slate-800">
                      {JSON.stringify({
                        fieldPolicies: meta.afterFieldPolicies ?? [],
                        rowPolicies: meta.afterRowPolicies ?? [],
                      }, null, 2)}
                    </pre>
                  </div>
                </div>
              )}
            </section>
          )}

          {/* Raw Redacted Metadata */}
          <div className="space-y-1.5">
            <h3 className="font-semibold text-slate-700">脱敏审计元数据（只读）</h3>
            <pre className="max-h-56 overflow-auto rounded-xl border border-slate-200 bg-slate-950 p-3.5 font-mono text-[11px] leading-5 text-slate-100">
              {JSON.stringify(meta, null, 2)}
            </pre>
          </div>
        </div>

        <footer className="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-6 py-3 text-xs text-slate-500">
          <span className="flex items-center gap-1.5">
            <Lock size={13} aria-hidden />只读记录，禁止任何角色修改或删除
          </span>
          <Button type="button" size="sm" variant="outline" onClick={onClose}>关闭</Button>
        </footer>
      </div>
    </div>
  );
}

export default function AuditLogsPage({ api, session }: { api: Api; session: Session }) {
  const captionId = useId();
  const actorIdInputId = useId();
  const roleSelectId = useId();
  const resultSelectId = useId();
  const requestIdInputId = useId();
  const fromTimeInputId = useId();
  const toTimeInputId = useId();

  const canReadRoles = session.permissions.includes('sys:role:read');

  const [draft, setDraft] = useState<AuditFilters>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<AuditFilters>(EMPTY_FILTERS);
  const [roles, setRoles] = useState<AdminRole[]>([]);
  const [items, setItems] = useState<AuditLogEntry[]>();
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [selectedEntry, setSelectedEntry] = useState<AuditLogEntry | null>(null);

  useEffect(() => {
    if (!canReadRoles) return;
    const controller = new AbortController();
    api('/api/system/roles', { signal: controller.signal, suppressForbidden: true })
      .then(data => {
        if (!controller.signal.aborted) setRoles(listRolesResponseSchema.parse(data).roles);
      })
      .catch(() => { /* fallback to preset roles */ });
    return () => controller.abort();
  }, [api, canReadRoles]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    const params = new URLSearchParams();
    if (applied.actorId.trim()) params.set('actorId', applied.actorId.trim());
    if (applied.roleCode) params.set('roleCode', applied.roleCode);
    if (applied.result) params.set('result', applied.result);
    if (applied.requestId.trim()) params.set('requestId', applied.requestId.trim());
    const fromIso = localInputToUtcIso(applied.fromLocal);
    const toIso = localInputToUtcIso(applied.toLocal);
    if (fromIso) params.set('fromTime', fromIso);
    if (toIso) params.set('toTime', toIso);
    params.set('page', String(applied.page));
    params.set('pageSize', String(PAGE_SIZE));

    api(`/api/system/audit-logs?${params.toString()}`, { signal: controller.signal, suppressForbidden: true })
      .then(data => {
        if (controller.signal.aborted) return;
        const parsed = listAuditLogsResponseSchema.parse(data);
        setItems(parsed.items);
        setTotal(parsed.total);
        setError('');
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(formatAdminError(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [api, applied, revision]);

  const roleMap = useMemo(() => new Map(roles.map(r => [r.code, r])), [roles]);
  const roleFilterOptions = useMemo(() => {
    const map = new Map<string, string>(Object.entries(PRESET_ROLE_LABELS));
    for (const r of roles) map.set(r.code, r.name);
    return Array.from(map.entries());
  }, [roles]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const fromIso = localInputToUtcIso(draft.fromLocal);
    const toIso = localInputToUtcIso(draft.toLocal);
    if (fromIso && toIso && fromIso > toIso) {
      setError('开始时间不能晚于结束时间，请调整时间范围。');
      return;
    }
    setError('');
    setApplied({ ...draft, page: 1 });
  }

  function handleReset() {
    setDraft(EMPTY_FILTERS);
    setApplied(EMPTY_FILTERS);
    setError('');
  }

  function filterByRequestId(reqId: string) {
    const next: AuditFilters = { ...EMPTY_FILTERS, requestId: reqId };
    setDraft(next);
    setApplied(next);
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-950">审计日志</h1>
          <p className="mt-2 text-sm leading-6 text-slate-600">
            只读检索账号、角色、策略与业务操作记录，支持按时间、人员、角色、结果及请求 ID 追踪授权前后差异与失败原因。
          </p>
        </div>
        <Button
          variant="outline"
          size="icon"
          aria-label="刷新审计日志"
          title="刷新审计日志"
          disabled={loading}
          onClick={() => setRevision(n => n + 1)}
        >
          <RefreshCw size={16} aria-hidden />
        </Button>
      </header>

      <div className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-3 text-xs leading-5 text-emerald-950">
        <ShieldCheck size={15} aria-hidden className="mt-0.5 shrink-0 text-emerald-700" />
        <span>
          <strong>不可篡改只读审计</strong>：审计日志由数据库触发器与最小权限联合保护，任何角色（含超级管理员）均不可修改或删除历史记录；日志不保存密码、令牌或密钥明文。
        </span>
      </div>

      {/* Filter Bar */}
      <form
        onSubmit={handleSubmit}
        aria-label="审计日志筛选条件"
        className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs"
      >
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label htmlFor={actorIdInputId} className="mb-1 block text-xs font-medium text-slate-600">人员（邮箱 / 姓名 / ID）</label>
            <input
              id={actorIdInputId}
              type="text"
              placeholder="输入邮箱、姓名或操作者 ID"
              value={draft.actorId}
              onChange={e => setDraft(prev => ({ ...prev, actorId: e.target.value }))}
              className={`w-full ${inputClass}`}
            />
          </div>
          <div>
            <label htmlFor={roleSelectId} className="mb-1 block text-xs font-medium text-slate-600">角色</label>
            <select
              id={roleSelectId}
              value={draft.roleCode}
              onChange={e => setDraft(prev => ({ ...prev, roleCode: e.target.value }))}
              className={`w-full ${inputClass}`}
            >
              <option value="">全部角色</option>
              {roleFilterOptions.map(([code, label]) => (
                <option key={code} value={code}>{`${label} (${code})`}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={resultSelectId} className="mb-1 block text-xs font-medium text-slate-600">结果</label>
            <select
              id={resultSelectId}
              value={draft.result}
              onChange={e => setDraft(prev => ({ ...prev, result: e.target.value }))}
              className={`w-full ${inputClass}`}
            >
              {AUDIT_RESULT_OPTIONS.map(opt => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={requestIdInputId} className="mb-1 block text-xs font-medium text-slate-600">请求 ID</label>
            <input
              id={requestIdInputId}
              type="text"
              placeholder="精确匹配 request_id"
              value={draft.requestId}
              onChange={e => setDraft(prev => ({ ...prev, requestId: e.target.value }))}
              className={`w-full font-mono ${inputClass}`}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-end justify-between gap-3 pt-1">
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label htmlFor={fromTimeInputId} className="mb-1 block text-xs font-medium text-slate-600">开始时间</label>
              <input
                id={fromTimeInputId}
                type="datetime-local"
                value={draft.fromLocal}
                onChange={e => setDraft(prev => ({ ...prev, fromLocal: e.target.value }))}
                className={inputClass}
              />
            </div>
            <div>
              <label htmlFor={toTimeInputId} className="mb-1 block text-xs font-medium text-slate-600">结束时间</label>
              <input
                id={toTimeInputId}
                type="datetime-local"
                value={draft.toLocal}
                onChange={e => setDraft(prev => ({ ...prev, toLocal: e.target.value }))}
                className={inputClass}
              />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={handleReset}>
              <RotateCcw size={14} aria-hidden />重置
            </Button>
            <Button type="submit" size="sm" disabled={loading}>
              <Search size={14} aria-hidden />查询
            </Button>
          </div>
        </div>
      </form>

      {error && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      )}

      {loading && !items && (
        <p role="status" className="p-8 text-center text-sm text-slate-500">正在加载审计日志…</p>
      )}

      {items && (
        <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
          <div
            tabIndex={0}
            role="region"
            aria-labelledby={captionId}
            className="admin-table-wrap"
          >
            <table className="w-full min-w-[820px] border-separate border-spacing-0 text-left text-xs">
              <caption id={captionId} className="sr-only">只读审计日志列表</caption>
              <thead>
                <tr className="bg-slate-50 font-medium text-slate-600">
                  <th scope="col" className="border-b border-slate-200 px-4 py-3">时间</th>
                  <th scope="col" className="border-b border-slate-200 px-4 py-3">操作者 / 角色</th>
                  <th scope="col" className="border-b border-slate-200 px-4 py-3">动作与资源</th>
                  <th scope="col" className="border-b border-slate-200 px-4 py-3">结果</th>
                  <th scope="col" className="border-b border-slate-200 px-4 py-3">变更摘要 / 失败原因</th>
                  <th scope="col" className="border-b border-slate-200 px-4 py-3">请求 ID</th>
                  <th scope="col" className="border-b border-slate-200 px-4 py-3 text-right">详情</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {items.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-10 text-center text-slate-500">
                      未找到符合条件的审计日志记录。
                    </td>
                  </tr>
                ) : (
                  items.map(entry => {
                    const res = entryResult(entry);
                    return (
                      <tr key={entry.id} className="hover:bg-slate-50/70">
                        <td className="whitespace-nowrap px-4 py-3 font-mono text-slate-600">
                          {formatDateTime(entry.createdAt)}
                        </td>
                        <th scope="row" className="px-4 py-3 font-normal">
                          <div className="font-medium text-slate-900">
                            {entry.actorDisplayName || entry.actorEmail || entry.actorId}
                          </div>
                          {entry.actorEmail && (
                            <div className="font-mono text-[11px] text-slate-500">{entry.actorEmail}</div>
                          )}
                          {entry.actorRoles.length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {entry.actorRoles.map(rc => (
                                <Badge key={rc} tone="secondary">{roleDisplayName(rc, roleMap)}</Badge>
                              ))}
                            </div>
                          )}
                        </th>
                        <td className="px-4 py-3">
                          <div className="font-medium text-slate-900">
                            {AUDIT_ACTION_LABELS[entry.action] ?? entry.action}
                          </div>
                          <div className="font-mono text-[11px] text-slate-500">
                            {entry.resource}{entry.targetId ? ` · ${entry.targetId.slice(0, 12)}` : ''}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <Badge tone={resultTone(res)}>{res}</Badge>
                        </td>
                        <td className="max-w-[260px] px-4 py-3 text-slate-700">
                          {buildCompactSummary(entry)}
                        </td>
                        <td className="px-4 py-3 font-mono text-[11px]">
                          {entry.requestId ? (
                            <button
                              type="button"
                              title="按此请求 ID 筛选"
                              onClick={() => filterByRequestId(entry.requestId)}
                              className="cursor-pointer text-blue-700 underline decoration-dotted hover:text-blue-900"
                            >
                              {entry.requestId}
                            </button>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => setSelectedEntry(entry)}
                          >
                            <Eye size={14} aria-hidden />查看详情
                          </Button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-4 py-3 text-xs text-slate-600">
            <span>共 {total} 条只读记录 · 第 {applied.page} / {totalPages} 页</span>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={loading || applied.page <= 1}
                onClick={() => setApplied(prev => ({ ...prev, page: Math.max(1, prev.page - 1) }))}
              >
                上一页
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={loading || applied.page >= totalPages}
                onClick={() => setApplied(prev => ({ ...prev, page: Math.min(totalPages, prev.page + 1) }))}
              >
                下一页
              </Button>
            </div>
          </div>
        </div>
      )}

      {selectedEntry && (
        <AuditDetailDialog
          entry={selectedEntry}
          roleMap={roleMap}
          onFilterByRequestId={filterByRequestId}
          onClose={() => setSelectedEntry(null)}
        />
      )}
    </div>
  );
}
