import { useEffect, useState } from 'react';
import { ChangeProposalSchema, type ChangeProposalType } from '@forma-ai/schema';
import { Badge, Button, ConfirmDialog, FormDialog } from '@forma-ai/ui';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import type { Api } from '../api.js';

interface Props {
  api: Api;
  initial: ChangeProposalType;
  canApprove: boolean;
  backLabel?: string;
  onBack?: () => void;
  onApplied: (resource: string) => void;
  onProposalChange?: (updated: ChangeProposalType) => void;
}

const statuses = { pending: '待审批', applied: '已应用', rejected: '已驳回', approved: '已批准', rolled_back: '已回退' };
const risks = {
  safe: ['低风险', 'success'], warning: ['需注意', 'warning'], breaking: ['破坏性变更', 'destructive'],
} as const;
const layers = [['data', '数据结构'], ['view', '视图'], ['action', '动作']] as const;
const kinds = { add: '新增', modify: '修改', remove: '移除' };
const kindStyles = {
  add: 'bg-emerald-50 text-emerald-800', modify: 'bg-blue-50 text-blue-700', remove: 'bg-rose-50 text-rose-700',
};
const card = 'space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs sm:p-6';

function Plan({ proposal, expired }: { proposal: ChangeProposalType; expired: boolean }) {
  const [risk, tone] = risks[proposal.riskLevel];
  return (
    <>
      <section className={card} aria-label="预演摘要">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="break-all text-lg font-semibold">{proposal.resource}</h2>
          <Badge tone={tone}>{risk}</Badge>
          <Badge>{expired ? '已过期' : statuses[proposal.status]}</Badge>
        </div>
        <p className="text-sm leading-6 text-slate-700">{proposal.impact}</p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm text-slate-500">
          <dt>版本</dt>
          <dd>v{proposal.baseRevision} → v{proposal.resultRevision ?? proposal.baseRevision + 1}</dd>
          <dt>到期时间</dt>
          <dd><time dateTime={proposal.expiresAt}>{new Date(proposal.expiresAt).toLocaleString('zh-CN')}</time></dd>
          <dt>提案 ID</dt><dd className="font-mono break-all select-all">{proposal.proposalId}</dd>
          <dt>计划摘要</dt><dd className="font-mono break-all select-all">{proposal.planHash}</dd>
        </dl>
      </section>
      <div className="grid gap-4 xl:grid-cols-3">
        {layers.map(([layer, label]) => (
          <section key={layer} className={card + ' min-w-0'} aria-label={label}>
            <h3 className="font-semibold">{label} <span className="ml-1 text-sm text-slate-500">{proposal.diff[layer].length}</span></h3>
            {!proposal.diff[layer].length && <p className="text-sm text-slate-500">无变化</p>}
            <div className="max-h-72 divide-y divide-slate-100 overflow-y-auto text-sm text-slate-700">
              {proposal.diff[layer].map(({ path, kind, description }, index) => (
                <details key={index}>
                  <summary className="cursor-pointer py-2.5 marker:text-slate-400 hover:text-blue-700">
                    <span className={'mr-2 rounded px-1.5 py-1 text-xs font-medium ' + kindStyles[kind]}>{kinds[kind]}</span>
                    <code className="text-xs break-all">{path}</code>
                  </summary>
                  <p className="pb-3 text-sm leading-6 break-words text-slate-600">{description}</p>
                </details>
              ))}
            </div>
          </section>
        ))}
      </div>
      <section className={card}>
        <h3 className="font-semibold">SQL 预览</h3>
        {proposal.dryRunSqlPreview.length
          ? <pre className="max-h-80 overflow-auto rounded-lg bg-slate-950 p-4 text-sm leading-6 break-all whitespace-pre-wrap text-slate-100"><code>{proposal.dryRunSqlPreview.join('\n')}</code></pre>
          : <p className="text-sm text-slate-500">本次变更无需执行 SQL。</p>}
      </section>
    </>
  );
}

export function ProposalReview({
  api, initial, canApprove, backLabel, onBack, onApplied, onProposalChange,
}: Props) {
  const [proposal, setProposal] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [error, setError] = useState('');
  const { proposalId, resource, baseRevision, planHash, status, expiresAt } = proposal;
  const deadline = Date.parse(expiresAt);
  const [expired, setExpired] = useState(deadline <= Date.now());

  useEffect(() => {
    setProposal((prev) =>
      prev.proposalId === initial.proposalId &&
      prev.status === initial.status &&
      prev.resultRevision === initial.resultRevision
        ? prev
        : initial,
    );
  }, [initial]);

  useEffect(() => {
    if (status !== 'pending') return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [status, deadline]);

  async function act(action: 'approve' | 'reject' | 'refresh') {
    const refresh = action === 'refresh';
    if (busy || (!refresh && (!canApprove || status !== 'pending' || error))) return;
    if (!refresh && Date.now() >= deadline) {
      setExpired(true);
      setRejecting(false);
      return;
    }
    setBusy(true);
    setError('');
    const path = '/api/proposals/' + proposalId;
    const digest = { baseRevision, planHash };
    try {
      let updated: ChangeProposalType;
      if (action === 'approve') {
        const { result } = await api<{ result: { resource: string; newRevision: number; status: string } }>(
          path + '/approve', { method: 'POST', body: digest });
        if (result.resource !== resource || result.newRevision !== baseRevision + 1 || result.status !== 'applied') {
          throw new Error('发布结果与预演不一致。');
        }
        updated = { ...proposal, status: 'applied', resultRevision: result.newRevision };
      } else {
        const result = refresh ? await api<{ proposal: unknown }>(path)
          : await api<{ proposal: unknown }>(path + '/reject', { method: 'POST', body: { ...digest, reason: reason.trim() } });
        const parsed = ChangeProposalSchema.safeParse(result.proposal);
        if (!parsed.success || parsed.data.proposalId !== proposalId || parsed.data.planHash !== planHash ||
          parsed.data.resource !== resource || parsed.data.baseRevision !== baseRevision) {
          throw new Error('返回摘要与预演不一致。');
        }
        updated = parsed.data;
      }
      setProposal(updated);
      onProposalChange?.(updated);
      if (action === 'approve' && updated.status === 'applied' && status !== 'applied') {
        onApplied(resource);
      }
    } catch (err) {
      // Do not replay a decision after a network error. Require an explicit status read first.
      setError((err instanceof Error ? err.message : '请求失败。') + ' 请刷新状态后再操作。');
    } finally {
      setBusy(false);
      setRejecting(false);
    }
  }

  const stale = status === 'pending' && expired;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap justify-between gap-2">
        {onBack
          ? <Button variant="ghost" disabled={busy} onClick={onBack}><ArrowLeft size={15} aria-hidden />{backLabel ?? '返回提案入口'}</Button>
          : <span className="text-xs font-medium text-slate-500">可信提案审批卡（来自 Core）</span>}
        <Button variant="outline" disabled={busy} onClick={() => act('refresh')}><RefreshCw size={15} aria-hidden />刷新状态</Button>
      </div>
      <Plan proposal={proposal} expired={stale} />
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {status === 'pending' && !stale && (canApprove ? (
        <div className="flex flex-wrap justify-end gap-3">
          <Button variant="outline" disabled={busy || !!error} onClick={() => setRejecting(true)}>驳回提案</Button>
          <ConfirmDialog title="批准并应用变更" destructive={proposal.riskLevel === 'breaking'}
            description={'确认将 ' + resource + ' 从 v' + baseRevision + ' 发布到 v' + (baseRevision + 1) + '？'}
            confirmLabel="确认批准" onConfirm={() => act('approve')}
            trigger={<Button disabled={busy || !!error}>批准并应用</Button>} />
          <FormDialog title="驳回提案" open={rejecting} onOpenChange={open => { if (!busy) setRejecting(open); }}>
            <form onSubmit={event => { event.preventDefault(); if (reason.trim()) void act('reject'); }}>
              <label className="block text-sm font-medium">驳回原因
                <textarea className="mt-2 block min-h-24 w-full rounded-lg border border-slate-200 p-3 outline-blue-600"
                  required maxLength={256} value={reason} disabled={busy} onChange={event => setReason(event.target.value)} />
              </label>
              <div className="mt-5 flex justify-end gap-2">
                <Button variant="outline" disabled={busy} onClick={() => setRejecting(false)}>取消</Button>
                <Button type="submit" variant="destructive" disabled={busy || !reason.trim()}>确认驳回</Button>
              </div>
            </form>
          </FormDialog>
        </div>
      ) : <p className="text-sm text-slate-500">请将提案 ID 交给有审批权限的用户处理。</p>)}
    </div>
  );
}
