import type { DataField, ViewSchemaType } from '@forma-ai/schema';
import { FilterBar, type FieldSpec, type FieldValues } from '@forma-ai/ui';
import { useState } from 'react';
import type { ResourceSchema } from '../api.js';

type Filter = ViewSchemaType['filters'][number];
type Binding = { filter: Filter; field: DataField; controls: FieldSpec[] };

function bindings({ view, data }: ResourceSchema): Binding[] {
  return view.filters.map((filter, index) => {
    const field = data.fields.find(item => item.name === filter.field)!;
    const label = filter.label ?? field.label;
    const input: FieldSpec = {
      field: 'filter' + index, label, widget: filter.widget === 'textarea' ? 'input' : filter.widget,
      options: field.validation.enumOptions,
      placeholder: filter.placeholder ?? label,
    };
    if (filter.operator === 'gte_lte' || filter.operator === 'date_range') {
      const bounds = filter.operator === 'gte_lte' ? ['最小值', '最大值'] : ['开始', '结束'];
      return { filter, field, controls: bounds.map((bound, i) => ({
        ...input, field: input.field + '_' + i, label: label + bound, placeholder: label + bound,
      })) };
    }
    if (filter.operator === 'in') {
      input.widget = 'input';
      input.placeholder = label + '（逗号分隔）';
    } else if (field.type === 'boolean') {
      // Unlike a switch, a filter must distinguish false from no condition.
      input.widget = 'select';
      input.options = [{ label: '是', value: 'true' }, { label: '否', value: 'false' }];
    } else if (filter.widget === 'badge') {
      input.widget = 'select';
    }
    return { filter, field, controls: [input] };
  });
}

function scalar(field: DataField, text: string) {
  switch (field.type) {
    case 'integer':
      if (/^-?\d+$/.test(text) && Number.isSafeInteger(Number(text))) return Number(text);
      break;
    case 'decimal':
      if (/^-?\d+(\.\d+)?$/.test(text)) return text;
      break;
    case 'datetime': {
      const date = new Date(text);
      if (Number.isFinite(date.getTime())) return date.toISOString();
      break;
    }
    case 'boolean':
      if (text === 'true' || text === '是') return true;
      if (text === 'false' || text === '否') return false;
      break;
    case 'enum': {
      const options = field.validation.enumOptions ?? [];
      const option = options.find(item => item.value === text) ?? options.find(item => item.label === text);
      if (option) return option.value;
      break;
    }
    default: return text;
  }
  throw new Error('请检查“' + field.label + '”的筛选值');
}

function encode(items: Binding[], draft: FieldValues) {
  const result = [];
  for (const { filter, field, controls } of items) {
    const values = controls.map(control => String(draft[control.field] ?? ''));
    if (!values.some(Boolean)) continue;
    let value;
    if (filter.operator === 'in') {
      const entries = values[0]!.split(/[,，]/).map(item => item.trim());
      if (entries.length > 100 || entries.includes('')) throw new Error('请填写 1 至 100 个非空筛选值');
      value = entries.map(entry => scalar(field, entry));
    } else if (values.length === 2) {
      value = values.map(entry => entry === '' ? null : scalar(field, entry));
    } else {
      value = scalar(field, values[0]!);
    }
    result.push({ field: filter.field, operator: filter.operator, value });
  }
  if (result.length > 20) throw new Error('最多同时使用 20 个筛选条件');
  return result.length ? JSON.stringify(result) : '';
}

export function RecordFilters({ schema, apply }: { schema: ResourceSchema; apply: (filters: string) => void }) {
  const [draft, setDraft] = useState<FieldValues>({});
  const [error, setError] = useState('');
  const items = bindings(schema);
  if (!items.length) return null;
  const fields = items.map(({ filter, field, controls: [from, to] }) => to ? {
    from: from!, to, label: filter.operator === 'date_range' ? filter.label ?? field.label : undefined,
  } : from!);
  return (
    <div className="space-y-3 p-5">
      <FilterBar fields={fields} values={draft}
        onChange={(key, value) => setDraft(previous => ({ ...previous, [key]: value }))}
        onReset={() => { setError(''); setDraft({}); apply(''); }}
        onSubmit={() => {
          try {
            apply(encode(items, draft));
            setError('');
          } catch (error) {
            setError(error instanceof Error ? error.message : '请检查筛选条件');
          }
        }} />
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    </div>
  );
}
