import { useRef, useState, type FormEvent } from 'react';
import { ApproveProposalInput, ChangeProposalSchema, type ChangeProposalType } from '@forma-ai/schema';
import { Button } from '@forma-ai/ui';
import { FileJson, History, Search, Upload } from 'lucide-react';
import type { Api, ResourceSummary } from '../api.js';
import { maxSize, parseDraft, rollback, sizeError } from './input.js';
import { ProposalReview } from './ProposalReview.js';

interface Props {
  api: Api;
  permissions: readonly string[];
  resources: readonly ResourceSummary[];
  onApplied: (resource: string) => void;
}

const modes = [
  { id: 'draft', label: '导入草稿', icon: FileJson },
  { id: 'rollback', label: '回退配置', icon: History },
  { id: 'lookup', label: '按 ID 查看', icon: Search },
] as const;

const control = 'mt-2 block w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal text-slate-900 outline-blue-600 disabled:bg-slate-50';
const card = 'rounded-2xl border border-slate-200 bg-white p-5 shadow-xs sm:p-6';

export function ProposalPage({ api, permissions, resources, onApplied }: Props) {
  const canPropose = permissions.includes('sys:schema:propose');
  const canApprove = permissions.includes('sys:schema:approve');
  const [mode, setMode] = useState<typeof modes[number]['id']>('draft');
  const selected = canPropose ? mode : 'lookup';
  const [source, setSource] = useState('');
  const [resource, setResource] = useState('');
  const [target, setTarget] = useState('');
  const [id, setId] = useState('');
  const [proposal, setProposal] = useState<ChangeProposalType>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<{ signature: string; key: string } | null>(null);
  const candidates = resources.filter(item => item.revision > 1);
  const current = candidates.find(item => item.resource === resource) ?? candidates[0];

  if (!canPropose && !canApprove) return <p role="alert">没有查看提案的权限。</p>;

  function importFile(file?: File) {
    if (!file) return;
    setError('');
    setSource('');
    if (file.size > maxSize) return setError(sizeError);
    const reader = new window.FileReader();
    setBusy(true);
    reader.onload = () => setSource(String(reader.result));
    reader.onerror = () => setError('读取失败，请重新选择文件。');
    reader.onloadend = () => setBusy(false);
    reader.readAsText(file);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      let response: { proposal: unknown };
      let matches: (plan: ChangeProposalType) => boolean;
      if (selected === 'lookup') {
        const parsed = ApproveProposalInput.shape.proposalId.safeParse(id.trim());
        if (!parsed.success) throw new Error('请输入有效的提案 ID（UUID）。');
        matches = plan => plan.proposalId === parsed.data.toLowerCase();
        response = await api('/api/proposals/' + parsed.data);
      } else {
        const { path, body } = selected === 'draft' ? parseDraft(source)
          : rollback(current?.resource ?? '', current?.revision ?? 0, target);
        const expected = 'resource' in body ? body.resource : current?.resource;
        matches = plan => plan.resource === expected && plan.baseRevision === body.baseRevision;
        // A manual retry after an ambiguous failure must use the original idempotency key.
        const signature = JSON.stringify([path, body]);
        if (pending.current?.signature !== signature) pending.current = { signature, key: crypto.randomUUID() };
        response = await api(path, { method: 'POST', body, key: pending.current.key });
      }
      const result = ChangeProposalSchema.safeParse(response.proposal);
      if (!result.success || !matches(result.data)) throw new Error('提案与请求不一致，请重新读取。');
      if (selected !== 'lookup') pending.current = null;
      setProposal(result.data);
      setId(result.data.proposalId);
    } catch (err) {
      setError(err instanceof Error ? err.message : '请求失败，请稍后重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight text-slate-950">变更提案</h1>
      {proposal ? (
        <ProposalReview api={api} initial={proposal} canApprove={canApprove}
          onApplied={onApplied} onBack={() => setProposal(undefined)} />
      ) : (
        <form onSubmit={submit} className={card}>
          <fieldset className="space-y-5" disabled={busy}>
            <div role="group" aria-label="提案入口" className="flex flex-wrap gap-2 border-b border-slate-100 pb-4">
              {modes.map(({ id, label, icon: Icon }) => (canPropose || id === 'lookup') && (
                <Button key={id} variant={id === selected ? 'secondary' : 'ghost'} aria-pressed={id === selected}
                  onClick={() => { setMode(id); setError(''); }}>
                  <Icon aria-hidden size={16} />{label}
                </Button>
              ))}
            </div>
            {selected === 'draft' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <label htmlFor="draft" className="text-sm font-medium">草稿 JSON</label>
                    <p className="mt-1 text-sm leading-6 text-slate-500">新建资源请导入 Data 定义，基准版本自动设为 0。修改已有资源请导入完整变更提案。</p>
                  </div>
                  <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 text-sm font-medium hover:bg-slate-50 focus-within:outline-2 focus-within:outline-blue-600">
                    <Upload aria-hidden size={16} />选择 JSON 文件
                    <input className="sr-only" type="file" accept=".json,application/json"
                      onChange={event => { importFile(event.target.files?.[0]); event.target.value = ''; }} />
                  </label>
                </div>
                <textarea id="draft" value={source} onChange={event => setSource(event.target.value)} required
                  placeholder="粘贴 JSON 或选择本地文件，最大 1 MiB" spellCheck={false}
                  className={control + ' min-h-72 font-mono leading-6'} />
              </div>
            )}
            {selected === 'lookup' && (
              <label className="block max-w-xl text-sm font-medium">提案 ID
                <input value={id} required className={control} onChange={event => setId(event.target.value)}
                  placeholder="请输入提案 UUID" />
              </label>
            )}
            {selected === 'rollback' && (current ? (
              <div className="space-y-4">
                <p className="text-sm text-slate-500">回退将在批准后发布为新版本，保留历史和业务记录。</p>
                <div className="grid max-w-xl gap-4 text-sm font-medium sm:grid-cols-2">
                  <label>回退资源
                    <select className={control} value={current.resource} onChange={event => {
                      setResource(event.target.value);
                      setTarget('');
                    }}>
                      {candidates.map(item => <option key={item.resource} value={item.resource}>
                        {item.displayName} · v{item.revision}
                      </option>)}
                    </select>
                  </label>
                  <label>目标版本
                    <input className={control} type="number" min={1} max={current.revision - 1} required
                      value={target} onChange={event => setTarget(event.target.value)} />
                  </label>
                </div>
              </div>
            ) : <p role="status" className="text-sm text-slate-500">当前没有可回退的资源，需要至少两个已发布版本。</p>)}
            {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
            <div className="flex flex-wrap items-center justify-end gap-4">
              {selected !== 'lookup' && <p className="text-xs text-slate-500">预演不会发布变更，仍需人工批准。</p>}
              <Button type="submit" disabled={busy || (selected === 'rollback' && !current)}>
                {busy ? '处理中…' : selected === 'lookup' ? '查看提案' : selected === 'rollback' ? '提交回退预演' : '提交预演'}
              </Button>
            </div>
          </fieldset>
        </form>
      )}
    </div>
  );
}
