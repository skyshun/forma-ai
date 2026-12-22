import type { ReactNode } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight, CircleAlert, Inbox } from 'lucide-react';
import { Button } from './primitives.js';

export interface DataTableColumn<T> {
  key: string;
  label: string;
  render: (row: T) => ReactNode;
  sortable?: boolean;
}

export interface TableSort {
  key: string;
  direction: 'asc' | 'desc';
}

export interface TablePagination {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
}

export interface DataTableProps<T> {
  label: string;
  columns: readonly DataTableColumn<T>[];
  /** The current page only. Sorting and pagination are controlled by the caller. */
  rows: readonly T[];
  rowKey: (row: T) => string;
  renderActions?: (row: T) => ReactNode;
  sort?: TableSort;
  onSort?: (next: TableSort) => void;
  pagination?: TablePagination;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  emptyText?: string;
}

function Pagination({ page, pageSize, total, onPageChange }: TablePagination) {
  const count = Math.max(1, Math.ceil(total / pageSize));
  const start = Math.max(1, Math.min(page - 2, count - 4));
  const pages = Array.from({ length: Math.min(5, count) }, (_, i) => start + i);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-5 py-3 text-sm text-slate-500">
      <span>共 {total} 条</span>
      <nav aria-label="分页" className="flex max-w-full flex-wrap items-center gap-1">
        <Button variant="ghost" size="icon" aria-label="上一页" disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}>
          <ChevronLeft aria-hidden size={16} />
        </Button>
        {pages.map((n) => (
          <Button key={n} size="icon" variant={n === page ? 'primary' : 'ghost'}
            className={Math.abs(n - page) > 1 ? 'hidden sm:inline-flex' : undefined}
            aria-label={`第 ${n} 页`} aria-current={n === page ? 'page' : undefined}
            onClick={() => { if (n !== page) onPageChange(n); }}>
            {n}
          </Button>
        ))}
        <Button variant="ghost" size="icon" aria-label="下一页" disabled={page >= count}
          onClick={() => onPageChange(page + 1)}>
          <ChevronRight aria-hidden size={16} />
        </Button>
      </nav>
    </div>
  );
}

export function DataTable<T>({
  label, columns, rows, rowKey, renderActions, sort, onSort, pagination,
  loading = false, error, onRetry, emptyText = '暂无数据',
}: DataTableProps<T>) {
  const span = columns.length + (renderActions ? 1 : 0);
  return (
    <div className="bg-white">
      {loading && <span role="status" className="sr-only">正在加载</span>}
      <div data-slot="table-container" className="w-full overflow-x-auto">
        <table data-slot="table" aria-label={label} aria-busy={loading}
          className="w-full caption-bottom text-left text-sm whitespace-nowrap text-slate-700 max-sm:block">
          <thead data-slot="table-header" className="border-y border-slate-100 bg-slate-50 text-slate-500 max-sm:block">
            <tr className="max-sm:flex max-sm:flex-wrap max-sm:justify-between max-sm:px-4">
              {columns.map(({ key, label, sortable }) => {
                const direction = sort?.key === key ? sort.direction : undefined;
                const Icon = direction === 'asc' ? ArrowUp : direction === 'desc' ? ArrowDown : ArrowUpDown;
                const handleSort = sortable && onSort;
                return (
                  <th key={key} scope="col" className={handleSort ? 'font-medium max-sm:text-xs sm:h-11 sm:px-5' : 'h-11 px-5 font-medium max-sm:sr-only'}
                    aria-sort={direction ? (direction === 'asc' ? 'ascending' : 'descending') : undefined}>
                    {handleSort ? (
                      <button type="button" disabled={loading}
                        className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-md hover:text-blue-600 focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:outline-none disabled:cursor-wait"
                        onClick={() => handleSort({ key, direction: direction === 'asc' ? 'desc' : 'asc' })}>
                        {label}
                        <Icon aria-hidden size={14} className={direction ? 'text-blue-600' : 'text-slate-400'} />
                      </button>
                    ) : label}
                  </th>
                );
              })}
              {renderActions && <th scope="col" className="h-11 px-5 text-right font-medium max-sm:sr-only">操作</th>}
            </tr>
          </thead>
          <tbody data-slot="table-body" className="divide-y divide-slate-100 max-sm:table max-sm:w-full max-sm:table-fixed">
            {loading ? (
              Array.from({ length: 5 }, (_, i) => (
                <tr key={i} aria-hidden>
                  {Array.from({ length: span }, (_, j) => (
                    <td key={j} className="h-[60px] px-5">
                      <div className="h-3 w-3/4 rounded bg-slate-100 motion-safe:animate-pulse" />
                    </td>
                  ))}
                </tr>
              ))
            ) : error || !rows.length ? (
              <tr>
                <td colSpan={span} className="px-5 py-14 text-center whitespace-normal">
                  {error ? (
                    <div role="alert" className="flex flex-col items-center gap-3 text-red-700">
                      <CircleAlert aria-hidden size={24} />
                      <span>{error}</span>
                      {onRetry && <Button variant="outline" size="sm" onClick={onRetry}>重试</Button>}
                    </div>
                  ) : (
                    <div role="status" className="flex flex-col items-center gap-3 text-slate-500">
                      <Inbox aria-hidden size={28} className="text-slate-400" />
                      {emptyText}
                    </div>
                  )}
                </td>
              </tr>
            ) : rows.map((row) => (
              <tr key={rowKey(row)} className="transition-colors hover:bg-slate-50 max-sm:grid max-sm:grid-cols-[1fr_auto] max-sm:gap-y-2 max-sm:p-4 max-sm:whitespace-normal">
                {columns.map(({ key, label, render }, index) => (
                  <td key={key} className="align-middle max-sm:flex max-sm:min-w-0 max-sm:items-center max-sm:gap-3 max-sm:wrap-anywhere max-sm:not-first:col-span-2 sm:h-[60px] sm:px-5 sm:py-2">
                    {index > 0 && <span aria-hidden className="w-16 shrink-0 text-xs text-slate-500 sm:hidden">{label}</span>}
                    {render(row)}
                  </td>
                ))}
                {renderActions && (
                  <td className="text-right max-sm:col-start-2 max-sm:row-start-1 sm:px-5 sm:py-2">
                    <div className="flex items-center justify-end gap-1">{renderActions(row)}</div>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!loading && !error && pagination && <Pagination {...pagination} />}
    </div>
  );
}
