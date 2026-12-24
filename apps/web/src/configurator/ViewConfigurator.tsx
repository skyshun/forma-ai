import { ChangeProposalSchema, type ChangeProposalType, type DataField } from '@forma-ai/schema';
import { Badge, Button } from '@forma-ai/ui';
import { ArrowDown, ArrowLeft, ArrowUp, History, RotateCcw, Save } from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import type { Api, ResourceSchema } from '../api.js';
import { ProposalReview } from '../proposals/ProposalReview.js';
import {
  buildViewPatch,
  createDraft,
  FIELD_TYPE_LABELS,
  formatterOptionsFor,
  moveColumn,
  widgetOptionsFor,
  WIDTH_OPTIONS,
  type ColumnDraft,
  type ColumnFormatter,
  type ColumnWidth,
  type FormFieldDraft,
  type ViewDraft,
  type WidgetType,
} from './patch.js';

interface Props {
  schema: ResourceSchema;
  api: Api;
  canApprove: boolean;
  onClose: () => void;
  onApplied: (resource: string) => void;
}

const selectClass =
  'min-h-10 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm text-slate-900 outline-blue-600 disabled:bg-slate-50 disabled:text-slate-400';
const inputClass =
  'min-h-10 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm text-slate-900 outline-blue-600';

export default function ViewConfigurator({ schema, api, canApprove, onClose, onApplied }: Props) {
  const headingId = useId();
  const baseId = useId();
  const [draft, setDraft] = useState<ViewDraft>(() => createDraft(schema));
  const [proposal, setProposal] = useState<ChangeProposalType>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const [rollbackTarget, setRollbackTarget] = useState(Math.max(1, schema.revision - 1));
  const errorRef = useRef<HTMLParagraphElement>(null);

  const fieldMap = useMemo(
    () => new Map<string, DataField>(schema.data.fields.map(field => [field.name, field])),
    [schema.data.fields],
  );

  const visiblePreview = useMemo(
    () => draft.columns.filter(col => col.visible).map(col => col.label.trim() || col.field),
    [draft.columns],
  );

  const groupedFormFields = useMemo(() => {
    const groups: { title: string; items: FormFieldDraft[] }[] = [];
    for (const item of draft.formFields) {
      let group = groups.find(g => g.title === item.sectionTitle);
      if (!group) {
        group = { title: item.sectionTitle, items: [] };
        groups.push(group);
      }
      group.items.push(item);
    }
    return groups;
  }, [draft.formFields]);

  function updateColumn(field: string, patch: Partial<ColumnDraft>) {
    setError('');
    setDraft(prev => {
      if (patch.visible === false) {
        const remaining = prev.columns.filter(col => (col.field === field ? false : col.visible));
        if (remaining.length === 0) {
          setError('至少保留一个可见列表列。');
          return prev;
        }
      }
      return {
        ...prev,
        columns: prev.columns.map(col => (col.field === field ? { ...col, ...patch } : col)),
      };
    });
  }

  function reorderColumn(index: number, delta: -1 | 1) {
    setError('');
    const target = draft.columns[index];
    if (!target) return;
    const nextColumns = moveColumn(draft.columns, index, delta);
    setDraft(prev => ({ ...prev, columns: nextColumns }));
    const label = target.label.trim() || target.field;
    setAnnouncement(`已将列“${label}”${delta < 0 ? '上移' : '下移'}至第 ${index + delta + 1} 位`);
  }

  function updateFormField(field: string, patch: Partial<FormFieldDraft>) {
    setError('');
    setDraft(prev => ({
      ...prev,
      formFields: prev.formFields.map(item => (item.field === field ? { ...item, ...patch } : item)),
    }));
  }

  function resetDraft() {
    setError('');
    setDraft(createDraft(schema));
    setAnnouncement('已恢复为当前已发布版本的视图配置');
  }

  async function submitPatch(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    const built = buildViewPatch(schema, draft);
    if (!built.ok) {
      setError(built.error);
      errorRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const response = await api<{ proposal: unknown }>('/api/proposals', {
        method: 'POST',
        body: built.input,
        key: crypto.randomUUID(),
      });
      const parsed = ChangeProposalSchema.safeParse(response.proposal);
      if (!parsed.success) throw new Error('预演响应格式不符合契约。');
      setProposal(parsed.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交视图配置预演失败。');
      errorRef.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  async function submitRollback() {
    if (busy || schema.revision < 2) return;
    setError('');
    setBusy(true);
    try {
      const response = await api<{ proposal: unknown }>(
        '/api/resources/' + encodeURIComponent(schema.resource) + '/rollback-proposals',
        {
          method: 'POST',
          body: { baseRevision: schema.revision, targetRevision: rollbackTarget },
          key: crypto.randomUUID(),
        },
      );
      const parsed = ChangeProposalSchema.safeParse(response.proposal);
      if (!parsed.success) throw new Error('回退预演响应格式不符合契约。');
      setProposal(parsed.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交回退预演失败。');
      errorRef.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  if (proposal) {
    return (
      <section className="space-y-4">
        <ProposalReview
          api={api}
          initial={proposal}
          canApprove={canApprove}
          backLabel="返回视图配置"
          onBack={() => setProposal(undefined)}
          onApplied={onApplied}
        />
      </section>
    );
  }

  const earlierRevisions = Array.from({ length: Math.max(0, schema.revision - 1) }, (_, idx) => schema.revision - 1 - idx);

  return (
    <section className="space-y-6">
      <div className="sr-only" role="status" aria-live="polite">
        {announcement}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            <ArrowLeft size={15} aria-hidden />返回列表
          </Button>
          <h1 id={headingId} className="text-2xl font-semibold text-slate-950">
            视图配置 · {schema.data.displayName}
          </h1>
          <Badge tone="secondary">{`v${schema.revision}`}</Badge>
        </div>

        {earlierRevisions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={`${baseId}-rollback`} className="text-sm text-slate-600">
              回退历史版本
            </label>
            <select
              id={`${baseId}-rollback`}
              className={selectClass}
              value={rollbackTarget}
              disabled={busy}
              onChange={event => setRollbackTarget(Number(event.target.value))}
            >
              {earlierRevisions.map(rev => (
                <option key={rev} value={rev}>
                  {`v${rev}`}
                </option>
              ))}
            </select>
            <Button type="button" variant="outline" disabled={busy} onClick={() => { void submitRollback(); }}>
              <History size={15} aria-hidden />生成回退提案
            </Button>
          </div>
        )}
      </div>

      <p className="text-sm text-slate-600">
        调整列表列顺序、显隐、展示格式及表单控件映射。所有改动均以受限 Patch 提交至 Core 预演审批，不会直接改动数据库表结构，发布后可随时回退。
      </p>

      {error && (
        <p ref={errorRef} tabIndex={-1} role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      <form aria-labelledby={headingId} className="space-y-6" onSubmit={event => { void submitPatch(event); }}>
        <fieldset className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
          <legend className="px-1 text-base font-semibold text-slate-950">列表列顺序、显隐与展示格式</legend>

          <div className="rounded-lg bg-slate-50 px-3.5 py-2.5 text-sm text-slate-700">
            <span className="font-medium text-slate-900">当前可见列顺序：</span>
            {visiblePreview.length ? visiblePreview.join(' → ') : '无'}
          </div>

          <ol className="space-y-3">
            {draft.columns.map((col, index) => {
              const dataField = fieldMap.get(col.field);
              const fieldType = dataField?.type ?? 'text';
              const displayLabel = col.label.trim() || col.field;
              const colId = `${baseId}-col-${col.field}`;
              return (
                <li
                  key={col.field}
                  className="grid gap-3 rounded-xl border border-slate-200 p-4 md:grid-cols-[auto_minmax(0,1fr)] md:items-center"
                >
                  <div className="flex items-center gap-1.5">
                    <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-slate-100 text-xs font-semibold text-slate-600">
                      {index + 1}
                    </span>
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      aria-label={`上移 ${displayLabel} 列`}
                      disabled={busy || index === 0}
                      onClick={() => reorderColumn(index, -1)}
                    >
                      <ArrowUp size={15} aria-hidden />
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      aria-label={`下移 ${displayLabel} 列`}
                      disabled={busy || index === draft.columns.length - 1}
                      onClick={() => reorderColumn(index, 1)}
                    >
                      <ArrowDown size={15} aria-hidden />
                    </Button>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(130px,1.2fr)_minmax(110px,1fr)_minmax(120px,1fr)_auto_auto] xl:items-end">
                    <div className="flex flex-col gap-1">
                      <label htmlFor={`${colId}-label`} className="text-xs font-medium text-slate-600">
                        列标题（<code>{col.field}</code>）
                      </label>
                      <input
                        id={`${colId}-label`}
                        type="text"
                        maxLength={64}
                        required
                        className={inputClass}
                        value={col.label}
                        disabled={busy}
                        onChange={event => updateColumn(col.field, { label: event.target.value })}
                      />
                    </div>

                    <div className="flex flex-col gap-1">
                      <label htmlFor={`${colId}-width`} className="text-xs font-medium text-slate-600">
                        列宽
                      </label>
                      <select
                        id={`${colId}-width`}
                        className={selectClass}
                        value={col.width}
                        disabled={busy}
                        onChange={event => updateColumn(col.field, { width: event.target.value as ColumnWidth })}
                      >
                        {WIDTH_OPTIONS.map(opt => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex flex-col gap-1">
                      <label htmlFor={`${colId}-formatter`} className="text-xs font-medium text-slate-600">
                        展示格式
                      </label>
                      <select
                        id={`${colId}-formatter`}
                        className={selectClass}
                        value={col.formatter}
                        disabled={busy}
                        onChange={event => updateColumn(col.field, { formatter: event.target.value as ColumnFormatter })}
                      >
                        {formatterOptionsFor(fieldType).map(opt => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex min-h-10 items-center gap-2">
                      <input
                        id={`${colId}-visible`}
                        type="checkbox"
                        className="h-4 w-4 rounded border-slate-300 text-blue-600"
                        checked={col.visible}
                        disabled={busy}
                        onChange={event => updateColumn(col.field, { visible: event.target.checked })}
                      />
                      <label htmlFor={`${colId}-visible`} className="text-sm text-slate-700">
                        显示列
                      </label>
                    </div>

                    <div className="flex min-h-10 items-center gap-2">
                      <input
                        id={`${colId}-sortable`}
                        type="checkbox"
                        className="h-4 w-4 rounded border-slate-300 text-blue-600"
                        checked={col.sortable}
                        disabled={busy}
                        onChange={event => updateColumn(col.field, { sortable: event.target.checked })}
                      />
                      <label htmlFor={`${colId}-sortable`} className="text-sm text-slate-700">
                        允许排序
                      </label>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        </fieldset>

        <fieldset className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
          <legend className="px-1 text-base font-semibold text-slate-950">表单控件映射与布局</legend>

          {groupedFormFields.map(group => (
            <div key={group.title} className="space-y-3">
              <h2 className="text-sm font-medium text-slate-700">{group.title}</h2>
              <div className="space-y-3">
                {group.items.map(item => {
                  const dataField = fieldMap.get(item.field);
                  const fieldType = dataField?.type ?? 'text';
                  const systemManaged = Boolean(dataField?.systemManaged);
                  const fieldId = `${baseId}-form-${item.field}`;
                  return (
                    <div
                      key={item.field}
                      className="grid gap-3 rounded-xl border border-slate-200 p-4 sm:grid-cols-2 xl:grid-cols-[minmax(160px,1.2fr)_minmax(150px,1fr)_minmax(110px,0.8fr)_auto_auto] xl:items-end"
                    >
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-slate-900">
                            {dataField?.label ?? item.field}
                          </span>
                          <Badge tone="secondary">{FIELD_TYPE_LABELS[fieldType]}</Badge>
                        </div>
                        <p className="text-xs text-slate-500">
                          <code>{item.field}</code>
                          {systemManaged ? ' · 系统托管字段固定只读且新建隐藏' : ''}
                        </p>
                      </div>

                      <div className="flex flex-col gap-1">
                        <label htmlFor={`${fieldId}-widget`} className="text-xs font-medium text-slate-600">
                          控件类型
                        </label>
                        <select
                          id={`${fieldId}-widget`}
                          className={selectClass}
                          value={item.widget}
                          disabled={busy}
                          onChange={event => updateFormField(item.field, { widget: event.target.value as WidgetType })}
                        >
                          {widgetOptionsFor(fieldType).map(opt => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="flex flex-col gap-1">
                        <label htmlFor={`${fieldId}-span`} className="text-xs font-medium text-slate-600">
                          栅格跨度
                        </label>
                        <select
                          id={`${fieldId}-span`}
                          className={selectClass}
                          value={item.colSpan}
                          disabled={busy}
                          onChange={event => updateFormField(item.field, { colSpan: Number(event.target.value) as 1 | 2 })}
                        >
                          <option value={1}>1 列</option>
                          <option value={2}>2 列（通栏）</option>
                        </select>
                      </div>

                      <div className="flex min-h-10 items-center gap-2">
                        <input
                          id={`${fieldId}-readonly`}
                          type="checkbox"
                          className="h-4 w-4 rounded border-slate-300 text-blue-600"
                          checked={item.readonlyOnEdit}
                          disabled={busy || systemManaged}
                          onChange={event => updateFormField(item.field, { readonlyOnEdit: event.target.checked })}
                        />
                        <label htmlFor={`${fieldId}-readonly`} className="text-sm text-slate-700">
                          编辑只读
                        </label>
                      </div>

                      <div className="flex min-h-10 items-center gap-2">
                        <input
                          id={`${fieldId}-hidden`}
                          type="checkbox"
                          className="h-4 w-4 rounded border-slate-300 text-blue-600"
                          checked={item.hiddenInCreate}
                          disabled={busy || systemManaged}
                          onChange={event => updateFormField(item.field, { hiddenInCreate: event.target.checked })}
                        />
                        <label htmlFor={`${fieldId}-hidden`} className="text-sm text-slate-700">
                          新建隐藏
                        </label>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </fieldset>

        <div className="flex flex-wrap items-center justify-end gap-3">
          <Button type="button" variant="outline" disabled={busy} onClick={resetDraft}>
            <RotateCcw size={15} aria-hidden />重置更改
          </Button>
          <Button type="submit" disabled={busy}>
            <Save size={15} aria-hidden />{busy ? '正在生成预演…' : '保存并预览审批'}
          </Button>
        </div>
      </form>
    </section>
  );
}
