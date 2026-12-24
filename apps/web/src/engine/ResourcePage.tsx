import type { ActionItem } from '@forma-ai/schema';
import { Button, ConfirmDialog, DataTable, Toolbar } from '@forma-ai/ui';
import { flexRender, getCoreRowModel, useReactTable, type Row, type SortingState } from '@tanstack/react-table';
import { LayoutGrid, Pencil, RefreshCw, SlidersHorizontal, Trash2 } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { Api, ExportDownload, RecordRow, ResourceSchema } from '../api.js';
import type { CustomViewSpec } from '../sandbox/protocol.js';
import { recordColumns } from './columns.js';
import { RecordFilters } from './filters.js';
import { RecordEditor } from './RecordEditor.js';
import { crudVerb, isXlsxExport } from './index.js';

const ViewConfigurator = lazy(() => import('../configurator/ViewConfigurator.js'));
const PluginViewSandbox = lazy(() => import('../sandbox/PluginViewSandbox.js'));

interface ResourceProps {
  schema: ResourceSchema;
  api: Api;
  onRefresh: () => void;
  canPropose?: boolean;
  canApprove?: boolean;
  onApplied?: (resource: string) => void;
  permissions?: readonly string[];
  customView?: CustomViewSpec;
}

type Page = { items: RecordRow[]; total: number };

function useRecords(api: Api, path: string, reload: number) {
  const [result, setResult] = useState<{ page?: Page; error?: string }>({});
  useEffect(() => {
    const request = new AbortController();
    setResult({});
    api<Page>(path, { signal: request.signal }).then(page => {
      if (!request.signal.aborted) setResult({ page });
    }).catch(error => {
      if (!request.signal.aborted) setResult({ error: error.message || '记录加载失败' });
    });
    return () => request.abort();
  }, [api, path, reload]);
  return result;
}

function ConfirmAction({ action, run }: { action: ActionItem; run: () => void | Promise<void> }) {
  const deleting = action.handler.kind === 'builtin_crud' && action.handler.operation === 'delete';
  return <ConfirmDialog title={action.confirm?.title ?? '确认删除这条记录？'}
    description={action.confirm?.description || (deleting ? '删除后该记录将从列表中移除。' : action.label)}
    confirmLabel={action.label} destructive={deleting || action.variant === 'destructive'} onConfirm={run}
    trigger={<Button variant={action.scope === 'row' ? 'ghost' : action.variant} size={action.scope === 'row' ? 'sm' : 'default'}>
      {deleting && <Trash2 aria-hidden size={14} />}{action.label}
    </Button>} />;
}

export function ResourcePage({ schema, api, onRefresh, canPropose, canApprove, onApplied, permissions, customView }: ResourceProps) {
  const { data, resource, view, revision } = schema;
  const base = '/api/resources/' + encodeURIComponent(resource) + '/records';
  const [configuring, setConfiguring] = useState(false);
  const [showCustomView, setShowCustomView] = useState(false);
  const [filters, setFilters] = useState('');
  const [pagination, setPagination] = useState({ pageIndex: 0, pageSize: view.pageSize as number });
  const [sorting, setSorting] = useState<SortingState>([]);
  const [reload, setReload] = useState(0);
  const [editing, setEditing] = useState<{ row?: RecordRow }>();
  const [mutationError, setMutationError] = useState('');
  const [exporting, setExporting] = useState(false);
  const exportAbort = useRef<AbortController | null>(null);
  useEffect(() => () => exportAbort.current?.abort(), []);
  const { pageIndex, pageSize } = pagination;
  const params = new URLSearchParams({ page: String(pageIndex + 1), pageSize: String(pageSize) });
  if (filters) params.set('filters', filters);
  // A published default sort may not be user-sortable. Leave it implicit until the first click.
  if (sorting[0]) {
    params.set('sortField', sorting[0].id);
    params.set('sortDir', sorting[0].desc ? 'desc' : 'asc');
  }
  const { page, error } = useRecords(api, base + '?' + params, reload);
  const columns = useMemo(() => recordColumns(schema), [schema]);
  const table = useReactTable({
    data: page?.items ?? [], columns, state: { pagination, sorting },
    manualSorting: true, manualPagination: true, rowCount: page?.total ?? 0,
    onPaginationChange: setPagination, onSortingChange: setSorting,
    getRowId: row => row.id, getCoreRowModel: getCoreRowModel(),
  });
  useEffect(() => {
    if (!page) return;
    const last = Math.max(0, Math.ceil(page.total / pageSize) - 1);
    if (pageIndex > last) setPagination({ pageIndex: last, pageSize });
  }, [page, pageIndex, pageSize]);

  const actions = schema.action.actions.filter(item => crudVerb(item, resource) || isXlsxExport(item, resource));
  const toolbarActions = actions.filter(item => item.scope === 'toolbar');
  const rowActions = actions.filter(item => item.scope === 'row' && crudVerb(item, resource));
  const activeSort = sorting[0];
  const sort = activeSort
    ? { key: activeSort.id, direction: activeSort.desc ? 'desc' as const : 'asc' as const }
    : view.defaultSort && { key: view.defaultSort.field, direction: view.defaultSort.direction };

  function refresh() {
    setMutationError('');
    setReload(value => value + 1);
  }

  async function runExport(action: ActionItem) {
    if (exporting) return;
    setMutationError('');
    setExporting(true);
    const controller = new AbortController();
    exportAbort.current = controller;
    try {
      const path = '/api/resources/' + encodeURIComponent(resource) + '/actions/' + encodeURIComponent(action.id) + '/export';
      const download = await api<ExportDownload>(path, {
        method: 'POST',
        responseType: 'blob',
        signal: controller.signal,
        body: {
          expectedRevision: revision,
          filters: filters || '[]',
          ...(activeSort ? { sortField: activeSort.id, sortDir: activeSort.desc ? 'desc' : 'asc' } : {}),
        },
      });
      const href = URL.createObjectURL(download.blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = href;
        anchor.download = download.filename;
        anchor.click();
      } finally {
        URL.revokeObjectURL(href);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setMutationError(error instanceof Error ? error.message : '导出失败，请稍后重试');
      }
    } finally {
      if (exportAbort.current === controller) exportAbort.current = null;
      setExporting(false);
    }
  }

  function runToolbarAction(action: ActionItem) {
    if (isXlsxExport(action, resource)) {
      void runExport(action);
      return;
    }
    setEditing({});
  }

  async function write(method: 'POST' | 'PATCH' | 'DELETE', row?: RecordRow, payload?: Record<string, unknown>) {
    const body = { ...(payload && { payload }), ...(row && { expectedRowVersion: row.row_version }) };
    try {
      await api(row ? base + '/' + encodeURIComponent(row.id) : base, { method, body });
      if (method === 'POST') table.setPageIndex(0);
      setEditing(undefined);
      refresh();
    } catch (error) {
      // Keep the original version on a conflict. Never resubmit against a newer row automatically.
      const message = error instanceof Error ? error.message : '记录保存失败';
      setMutationError(message);
      if (method !== 'DELETE') throw error;
    }
  }

  if (configuring && canPropose) {
    return (
      <Suspense fallback={<div role="status" className="p-8 text-center text-sm text-slate-500">正在加载视图配置器…</div>}>
        <ViewConfigurator
          schema={schema}
          api={api}
          canApprove={Boolean(canApprove)}
          onClose={() => setConfiguring(false)}
          onApplied={targetResource => {
            setConfiguring(false);
            if (onApplied) onApplied(targetResource);
            else onRefresh();
          }}
        />
      </Suspense>
    );
  }

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-2xl font-semibold text-slate-950">{data.displayName}</h1>
          <span className="rounded-md bg-slate-200/70 px-2 py-1 text-xs text-slate-600">v{revision}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {customView && (
            <Button variant="outline" onClick={() => setShowCustomView(v => !v)}>
              <LayoutGrid size={15} aria-hidden />{showCustomView ? '隐藏自定义视图' : customView.displayName}
            </Button>
          )}
          {canPropose && (
            <Button variant="outline" onClick={() => setConfiguring(true)}>
              <SlidersHorizontal size={15} aria-hidden />配置视图
            </Button>
          )}
          <Button variant="outline" aria-label="刷新资源" title="刷新资源" onClick={() => { refresh(); onRefresh(); }}>
            <RefreshCw size={15} aria-hidden />刷新
          </Button>
          <Toolbar label="记录操作" busy={exporting} actions={toolbarActions.filter(item => !item.confirm?.enabled)}
            onAction={id => {
              const target = toolbarActions.find(item => item.id === id);
              if (target) runToolbarAction(target);
            }} />
          {toolbarActions.filter(item => item.confirm?.enabled).map(item =>
            <ConfirmAction key={item.id} action={item} run={() => runToolbarAction(item)} />)}
        </div>
      </div>
      {mutationError && <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg bg-red-50 p-3 text-sm text-red-800">
        {mutationError}<Button size="sm" variant="outline" onClick={refresh}>重新加载记录</Button>
      </div>}
      {customView && showCustomView && (
        <Suspense fallback={<div role="status" className="p-4 text-center text-sm text-slate-500">正在加载自定义视图沙箱…</div>}>
          <PluginViewSandbox
            spec={customView}
            schema={schema}
            records={page?.items ?? []}
            permissions={permissions ?? [`app:${resource}:read`]}
            onRefresh={refresh}
            onClose={() => setShowCustomView(false)}
          />
        </Suspense>
      )}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
        <RecordFilters schema={schema} apply={value => { setFilters(value); table.setPageIndex(0); refresh(); }} />
        <DataTable<Row<RecordRow>> label={data.displayName} rows={table.getRowModel().rows} rowKey={row => row.id}
          columns={table.getVisibleLeafColumns().map((column, index) => ({
            key: column.id, label: String(column.columnDef.header), sortable: column.getCanSort(),
            render: row => flexRender(column.columnDef.cell, row.getVisibleCells()[index]!.getContext()),
          }))}
          sort={sort} onSort={next => {
            table.setSorting([{ id: next.key, desc: next.direction === 'desc' }]);
            table.setPageIndex(0);
          }}
          pagination={{ page: pageIndex + 1, pageSize, total: table.getRowCount(), onPageChange: n => table.setPageIndex(n - 1) }}
          loading={!page && !error} error={error} onRetry={refresh}
          renderActions={rowActions.length ? ({ original }) => rowActions.map(item => {
            if (item.handler.kind !== 'builtin_crud') return null;
            if (item.handler.operation === 'delete') return <ConfirmAction key={item.id} action={item}
              run={() => write('DELETE', original)} />;
            const edit = () => setEditing({ row: original });
            return item.confirm?.enabled ? <ConfirmAction key={item.id} action={item} run={edit} />
              : <Button key={item.id} variant="ghost" size="sm" onClick={edit}><Pencil size={14} aria-hidden />{item.label}</Button>;
          }) : undefined} />
      </div>
      {editing && <RecordEditor schema={schema} row={editing.row} onCancel={() => setEditing(undefined)}
        onSave={payload => write(editing.row ? 'PATCH' : 'POST', editing.row, payload)} />}
    </section>
  );
}
