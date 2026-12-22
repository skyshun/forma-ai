import { useState } from 'react';
import {
  Badge, Button, ConfirmDialog, DataTable, FilterBar, FormDialog, RecordForm, Toolbar,
  type DataTableColumn, type FieldValue, type FieldValues, type TableSort,
} from '@forma-ai/ui';
import { ChevronDown, Monitor, Pencil, RotateCcw, Trash2 } from 'lucide-react';
import { customers, fields, filters, statuses, type Customer } from './customers.js';

const pageSize = 10;
const colors = [
  'bg-blue-100 text-blue-700', 'bg-violet-100 text-violet-700', 'bg-teal-100 text-teal-800',
  'bg-orange-100 text-orange-800', 'bg-sky-100 text-sky-800', 'bg-rose-100 text-rose-700',
];
const dateFormat = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'short', hour12: false });

const columns: DataTableColumn<Customer>[] = [
  { key: 'name', label: '客户姓名', sortable: true, render: row => (
    <div className="flex items-center gap-3 font-medium text-slate-900">
      <span aria-hidden className={'grid size-8 place-items-center rounded-full text-xs font-semibold ' + colors[Number(row.id) % colors.length]}>
        {Array.from(row.name)[0]}
      </span>
      {row.name}
    </div>
  ) },
  { key: 'phone', label: '手机号', render: row =>
    <span className="tabular-nums">{row.phone.slice(0, 3)} **** {row.phone.slice(-4)}</span> },
  { key: 'company', label: '所属公司', render: row => row.company || '—' },
  { key: 'status', label: '客户状态', sortable: true, render: row =>
    <Badge tone={row.status.tone}>{row.status.label}</Badge> },
  { key: 'createdAt', label: '创建时间', sortable: true, render: row =>
    <span className="tabular-nums text-slate-500">{dateFormat.format(row.createdAt)}</span> },
];

function compare(a: Customer, b: Customer, key: string) {
  if (key === 'name') return a.name.localeCompare(b.name, 'zh-CN');
  if (key === 'status') return statuses.indexOf(a.status) - statuses.indexOf(b.status);
  return a.createdAt - b.createdAt;
}

const defaultSort: TableSort = { key: 'createdAt', direction: 'desc' };
type Editor = { row?: Customer; values: FieldValues };

export function CustomerPreview() {
  const [rows, setRows] = useState(customers);
  const [mode, setMode] = useState('ready');
  const [status, setStatus] = useState('');
  const [draft, setDraft] = useState<FieldValues>({});
  const [applied, setApplied] = useState<FieldValues>({});
  const [sort, setSort] = useState(defaultSort);
  const [page, setPage] = useState(1);
  const [editor, setEditor] = useState<Editor>();
  const [errors, setErrors] = useState<Record<string, string>>({});

  const keyword = String(applied.keyword ?? '').trim().toLowerCase();
  const phoneQuery = String(applied.phone ?? '').trim();
  const matches = rows.filter(row =>
    (row.name.toLowerCase().includes(keyword) || row.company.toLowerCase().includes(keyword)) &&
    row.phone.includes(phoneQuery));
  const sorted = matches.filter(row => !status || row.status.value === status)
    .sort((a, b) => compare(a, b, sort.key) * (sort.direction === 'asc' ? 1 : -1));
  const current = Math.min(page, Math.ceil(sorted.length / pageSize) || 1);
  const start = (current - 1) * pageSize;

  function resetFilters() {
    setDraft({});
    setApplied({});
    setStatus('');
    setPage(1);
    setMode('ready');
  }

  function edit(row?: Customer) {
    setErrors({});
    setEditor({ row, values: row
      ? { name: row.name, company: row.company, phone: row.phone, status: row.status.value }
      : { status: 'lead' },
    });
  }

  function change(field: string, value: FieldValue) {
    if (!editor) return;
    setEditor({ ...editor, values: { ...editor.values, [field]: value } });
    setErrors({ ...errors, [field]: '' });
  }

  function save() {
    if (!editor) return;
    const { row, values } = editor;
    const name = String(values.name ?? '').trim();
    const phone = String(values.phone ?? '').trim();
    const company = String(values.company ?? '').trim();
    const nextStatus = statuses.find(item => item.value === values.status);
    const issues: Record<string, string> = {};
    if (!name || name.length > 64) issues.name = '请输入 1 至 64 个字符的姓名';
    if (!/^1[3-9]\d{9}$/.test(phone)) issues.phone = '请输入正确的 11 位手机号';
    else if (rows.some(item => item.phone === phone && item !== row)) issues.phone = '此手机号已存在';
    if (company.length > 128) issues.company = '公司名称最多 128 个字符';
    if (!nextStatus) issues.status = '请选择状态';
    setErrors(issues);
    if (!nextStatus || Object.keys(issues).length) return;
    const data = { name, phone, company, status: nextStatus };
    if (row) setRows(rows.map(item => item === row ? { ...row, ...data } : item));
    else {
      setRows([{ ...data, id: String(Date.now()), createdAt: Date.now() }, ...rows]);
      resetFilters();
      setSort(defaultSort);
    }
    setEditor(undefined);
  }

  return (
    <main className="mx-auto max-w-7xl px-4 py-7 sm:px-8 sm:py-9">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-950">客户管理</h1>
        <Toolbar label="客户操作" actions={[{ id: 'create', label: '新增客户', variant: 'primary', icon: 'plus' }]}
          onAction={() => edit()} />
      </div>
      <section aria-label="客户列表" className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
        <div className="hidden gap-8 overflow-x-auto border-b border-slate-100 px-5 sm:flex" role="group" aria-label="按状态筛选">
          {[{ value: '', label: '全部客户' }, ...statuses].map(item => {
            const active = item.value === status;
            const count = matches.filter(row => !item.value || item.value === row.status.value).length;
            return (
              <button type="button" key={item.value} aria-pressed={active}
                className={'flex h-14 shrink-0 cursor-pointer items-center gap-2 border-b-2 text-sm font-medium outline-offset-[-3px] transition-colors ' +
                  (active ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 hover:text-slate-900')}
                onClick={() => { setStatus(item.value); setPage(1); }}>
                {item.label}
                <span className={'rounded-md px-1.5 py-0.5 text-xs tabular-nums ' + (active ? 'bg-blue-50' : 'bg-slate-100')}>
                  {count}
                </span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
          <select aria-label="按状态筛选" value={status} onChange={event => { setStatus(event.target.value); setPage(1); }}
            className="h-9 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700 sm:hidden">
            <option value="">全部客户 ({matches.length})</option>
            {statuses.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
          <FilterBar fields={filters} values={draft}
            onChange={(field, value) => setDraft({ ...draft, [field]: value })}
            onSubmit={() => { setApplied(draft); setPage(1); setMode('ready'); }} onReset={resetFilters} />
          <label className="relative inline-flex items-center text-sm text-slate-600 max-sm:order-[-1]">
            <Monitor aria-hidden size={16} className="pointer-events-none absolute left-3" />
            <select aria-label="预览表格状态" value={mode} onChange={event => setMode(event.target.value)}
              className="h-9 cursor-pointer appearance-none rounded-lg border border-slate-200 bg-white pr-8 pl-9 shadow-xs outline-blue-600">
              <option value="ready">正常显示</option>
              <option value="loading">加载中</option>
              <option value="empty">空数据</option>
              <option value="error">加载失败</option>
            </select>
            <ChevronDown aria-hidden size={15} className="pointer-events-none absolute right-2.5" />
          </label>
        </div>
        <DataTable label="客户记录" columns={columns} rowKey={row => row.id}
          rows={mode === 'empty' ? [] : sorted.slice(start, start + pageSize)}
          sort={sort} onSort={next => { setSort(next); setPage(1); }}
          loading={mode === 'loading'} error={mode === 'error' ? '客户列表加载失败' : undefined}
          onRetry={() => setMode('ready')} emptyText="暂无符合条件的客户"
          pagination={{ page: mode === 'empty' ? 1 : current, pageSize, total: mode === 'empty' ? 0 : sorted.length, onPageChange: setPage }}
          renderActions={row => (
            <>
              <Button variant="ghost" size="icon" aria-label={'编辑' + row.name} title="编辑" onClick={() => edit(row)}>
                <Pencil aria-hidden size={16} />
              </Button>
              <ConfirmDialog destructive title="删除客户" description={'确定删除客户“' + row.name + '”吗？'}
                confirmLabel="删除" onConfirm={() => setRows(rows.filter(item => item !== row))}
                trigger={<Button variant="ghost" size="icon" aria-label={'删除' + row.name} title="删除">
                  <Trash2 aria-hidden size={16} className="text-slate-500 hover:text-red-600" />
                </Button>} />
            </>
          )} />
      </section>
      <FormDialog title={editor?.row ? '编辑客户' : '新增客户'} open={!!editor}
        onOpenChange={open => { if (!open) setEditor(undefined); }}>
        {editor && <RecordForm sections={[{ title: '基础信息', fields }]} values={editor.values} errors={errors}
          onChange={change} onCancel={() => setEditor(undefined)} onSubmit={save} />}
      </FormDialog>
    </main>
  );
}

export function ResetPreview({ onReset }: { onReset: () => void }) {
  return <ConfirmDialog title="恢复示例数据" description="将清除本页的临时修改，恢复初始客户列表。" confirmLabel="恢复"
    onConfirm={onReset} trigger={<Button variant="ghost" size="sm"><RotateCcw size={15} aria-hidden />恢复示例</Button>} />;
}
