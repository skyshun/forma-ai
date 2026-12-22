import type { DataField, ViewSchemaType } from '@forma-ai/schema';
import { Badge } from '@forma-ai/ui';
import type { ColumnDef } from '@tanstack/react-table';
import type { RecordRow, ResourceSchema } from '../api.js';

type Column = ViewSchemaType['columns'][number];
const widths = { xs: 'max-w-24', sm: 'max-w-36', md: 'max-w-48', lg: 'max-w-72', auto: 'max-w-64' };
const time = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function cell(field: DataField, column: Column, value: unknown) {
  if (value === null || value === undefined || value === '') return <span className="text-slate-400">—</span>;
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  switch (column.formatter) {
    case 'badge': {
      const option = field.validation.enumOptions?.find(item => item.value === text);
      return <Badge tone={option?.tone}>{option?.label ?? text}</Badge>;
    }
    case 'boolean_tag':
      return <Badge tone={value ? 'success' : 'default'}>{value ? '是' : '否'}</Badge>;
    case 'currency': {
      // Decimal values travel as exact strings. Never round them via Number.
      const [whole, fraction = ''] = text.split('.');
      const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      return <span className="tabular-nums">¥{grouped}.{fraction.padEnd(2, '0')}</span>;
    }
    case 'datetime': {
      const date = new Date(text);
      return Number.isFinite(date.getTime()) ? <time dateTime={text}>{time.format(date)}</time> : '—';
    }
    case 'date':
      return <time dateTime={text}>{text}</time>;
    case 'plain':
      return <span className={'block truncate ' + widths[column.width]} title={text}>{text}</span>;
  }
}

export function recordColumns({ data, view }: ResourceSchema): ColumnDef<RecordRow>[] {
  const fields = new Map(data.fields.map(field => [field.name, field]));
  return view.columns.filter(column => column.visible).map(column => {
    const field = fields.get(column.field)!;
    const display = column.field === data.primaryKey && column.width === 'auto'
      ? { ...column, width: 'sm' as const } : column;
    return {
      id: column.field,
      header: column.label ?? field.label,
      accessorFn: row => row[column.field],
      enableSorting: column.sortable,
      cell: context => cell(field, display, context.getValue()),
    };
  });
}
