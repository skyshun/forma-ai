import { Badge } from '@forma-ai/ui';
import type { CopilotAnswer } from './sse.js';

function displayCell(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function DataTableView({ answer, caption }: { answer: CopilotAnswer; caption: string }) {
  const { columns, rows, row_count, truncated } = answer.table;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
        <span>共 {row_count} 行</span>
        {truncated && <Badge tone="warning">{`结果已达上限，仅显示前 ${row_count} 条`}</Badge>}
      </div>
      {rows.length === 0 ? (
        <p className="rounded-lg border border-dashed border-slate-200 p-4 text-center text-sm text-slate-500">
          未查询到匹配记录
        </p>
      ) : (
        <div className="max-h-72 overflow-auto rounded-lg border border-slate-200">
          <table className="w-full border-collapse text-left text-sm">
            <caption className="sr-only">{caption}</caption>
            <thead className="bg-slate-50 text-xs font-medium text-slate-600">
              <tr>
                {columns.map((col) => (
                  <th key={col.key} scope="col" className="border-b border-slate-200 px-3 py-2 whitespace-nowrap">
                    {col.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white text-slate-800">
              {rows.map((row, idx) => (
                <tr key={idx}>
                  {columns.map((col) => (
                    <td key={col.key} className="px-3 py-2 tabular-nums whitespace-nowrap">
                      {displayCell(row[col.key])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function AnswerCard({ answer }: { answer: CopilotAnswer }) {
  return (
    <div className="space-y-4 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge tone="secondary">只读统计</Badge>
          <span className="text-xs text-slate-500">{answer.resource} · v{answer.revision}</span>
        </div>
      </div>

      {answer.visualization === 'metric' && answer.metrics && (
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {answer.metrics.map((item) => (
            <div key={item.key} className="rounded-lg border border-slate-200 bg-white p-3.5 shadow-2xs">
              <dt className="text-xs font-medium text-slate-500">{item.label}</dt>
              <dd className="mt-1 text-2xl font-semibold tracking-tight text-slate-950 tabular-nums">
                {displayCell(item.value)}
              </dd>
            </div>
          ))}
        </dl>
      )}

      {answer.visualization === 'bar' && answer.chart && (
        <div className="space-y-3">
          <figure className="space-y-3 rounded-lg border border-slate-200 bg-white p-4">
            <figcaption className="text-xs font-medium text-slate-600">
              按 {answer.chart.x_label} 分组统计（柱状图）
            </figcaption>
            {answer.chart.series.map((series) => {
              const values = answer.chart!.data.map((d) => toNumber(d.values[series.key]));
              const max = Math.max(...values, 1);
              return (
                <div key={series.key} className="space-y-2">
                  <div className="text-xs font-medium text-slate-500">{series.label}</div>
                  <ul className="space-y-2">
                    {answer.chart!.data.map((item, idx) => {
                      const rawVal = item.values[series.key];
                      const numeric = toNumber(rawVal);
                      const pct = Math.max(2, Math.round((numeric / max) * 100));
                      return (
                        <li key={idx} className="grid grid-cols-[minmax(4.5rem,auto)_1fr_auto] items-center gap-3 text-sm">
                          <span className="truncate font-medium text-slate-700">{item.category_label}</span>
                          <div className="h-3 overflow-hidden rounded-full bg-slate-100" aria-hidden="true">
                            <div className="h-full rounded-full bg-blue-600" style={{ width: `${pct}%` }} />
                          </div>
                          <span className="font-mono text-xs text-slate-700 tabular-nums">{displayCell(rawVal)}</span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
          </figure>
          <details className="text-xs text-slate-600">
            <summary className="cursor-pointer font-medium hover:text-blue-700">查看明细数据表</summary>
            <div className="mt-2">
              <DataTableView answer={answer} caption={`${answer.resource} 统计明细表`} />
            </div>
          </details>
        </div>
      )}

      {answer.visualization === 'table' && (
        <DataTableView answer={answer} caption={`${answer.resource} 只读查询结果`} />
      )}
    </div>
  );
}
