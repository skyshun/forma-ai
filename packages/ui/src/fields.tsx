import type { ViewSchemaType } from '@forma-ai/schema';
import { ChevronDown, Search } from 'lucide-react';
import { useId, useState } from 'react';
import { Badge } from './badge.js';
import { Button, Input, Label, control } from './primitives.js';

export type WidgetType = ViewSchemaType['filters'][number]['widget'];
// Keep decimal input as text until the caller performs type-specific validation.
export type FieldValue = string | boolean;
export type FieldValues = Readonly<Record<string, FieldValue>>;
export interface FieldSpec {
  field: string;
  label: string;
  widget: WidgetType;
  placeholder?: string;
  options?: readonly { value: string; label: string }[];
  required?: boolean;
  readOnly?: boolean;
  disabled?: boolean;
  colSpan?: 1 | 2;
}

export interface FieldControlProps {
  spec: FieldSpec;
  value: FieldValue;
  onChange: (value: FieldValue) => void;
  error?: string;
  compact?: boolean;
}

export function FieldControl({ spec, value, onChange, error, compact = false }: FieldControlProps) {
  const id = useId();
  const [editing, setEditing] = useState(false);
  const { field, label, widget, required, readOnly, disabled, options, placeholder } = spec;
  const text = typeof value === 'string' ? value : '';
  const locked = disabled || readOnly;
  const attributes = {
    id, name: field, disabled, required, 'aria-invalid': !!error,
    'aria-describedby': error ? id + '-error' : undefined,
  };

  function renderWidget() {
    switch (widget) {
      case 'input':
        return compact ? (
          <div className="relative">
            <Search aria-hidden className="pointer-events-none absolute top-2.5 left-3 size-4 text-slate-400" />
            <Input {...attributes} className="pl-9" value={text} placeholder={placeholder ?? label}
              readOnly={readOnly} onChange={event => onChange(event.target.value)} />
          </div>
        ) : (
          <Input {...attributes} value={text} placeholder={placeholder}
            readOnly={readOnly} onChange={event => onChange(event.target.value)} />
        );
      case 'phone_mask':
        return (
          <Input {...attributes} type="tel" autoComplete="tel" placeholder={placeholder} readOnly={readOnly}
            value={editing && !locked ? text : text.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2')}
            onFocus={() => setEditing(!locked)} onBlur={() => setEditing(false)}
            onChange={event => onChange(event.target.value)} />
        );
      case 'number_input':
      case 'date_picker':
      case 'datetime_picker':
        return (
          <Input {...attributes} type={widget === 'number_input' ? 'number' : widget === 'date_picker' ? 'date' : 'datetime-local'}
            step={widget === 'number_input' ? 'any' : 1} value={text} placeholder={placeholder}
            readOnly={readOnly} onChange={event => onChange(event.target.value)} />
        );
      case 'textarea':
        return (
          <textarea {...attributes} className={control + ' min-h-24 py-2'} value={text}
            placeholder={placeholder} readOnly={readOnly} onChange={event => onChange(event.target.value)} />
        );
      case 'select':
        return (
          <div className="relative">
            <select {...attributes} disabled={locked} value={text} onChange={event => onChange(event.target.value)}
              className={control + ' h-9 cursor-pointer appearance-none pr-9'}>
              <option value="">{placeholder ?? '请选择' + label}</option>
              {options?.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
            <ChevronDown aria-hidden className="pointer-events-none absolute top-2.5 right-3 size-4 text-slate-500" />
          </div>
        );
      case 'switch':
        return (
          <div className="flex h-9 items-center">
            <input {...attributes} role="switch" type="checkbox" checked={value === true} disabled={locked}
              onChange={event => onChange(event.target.checked)}
              className="h-5 w-9 cursor-pointer appearance-none rounded-full bg-slate-300 p-0.5 outline-offset-2 outline-blue-600 transition-colors before:block before:size-4 before:rounded-full before:bg-white before:shadow-xs before:transition-transform checked:bg-blue-600 checked:before:translate-x-4 disabled:cursor-not-allowed disabled:opacity-50" />
          </div>
        );
      case 'badge':
        return <output id={id}><Badge>{options?.find(item => item.value === text)?.label ?? (text || '—')}</Badge></output>;
      default: {
        const unsupported: never = widget;
        throw new Error('Unsupported widget: ' + unsupported);
      }
    }
  }

  return (
    <div className="grid min-w-0 gap-1.5">
      <Label htmlFor={id} className={compact && widget !== 'switch' ? 'sr-only' : undefined}>
        {label}{required && <span aria-hidden className="ml-1 text-red-600">*</span>}
      </Label>
      {renderWidget()}
      {error && <p id={id + '-error'} role="alert" className="text-xs text-red-600">{error}</p>}
    </div>
  );
}

interface FormProps {
  values: FieldValues;
  onChange: (field: string, value: FieldValue) => void;
  onSubmit: () => void;
  busy?: boolean;
}

export interface FilterBarProps extends FormProps {
  fields: readonly (FieldSpec | { from: FieldSpec; to: FieldSpec; label?: string })[];
  onReset: () => void;
}

export function FilterBar({ fields, values, onChange, onSubmit, onReset, busy }: FilterBarProps) {
  const input = (spec: FieldSpec) => (
    <FieldControl compact spec={spec} value={values[spec.field] ?? ''}
      onChange={value => onChange(spec.field, value)} />
  );
  return (
    <form role="search" aria-label="筛选记录" aria-busy={busy} className="flex flex-wrap items-end gap-3"
      onSubmit={event => { event.preventDefault(); if (!busy) onSubmit(); }}>
      {fields.map(spec => 'from' in spec ? (
        <div key={spec.from.field} role="group" aria-label={spec.label}
          className="flex w-full min-w-0 items-center gap-2 max-sm:flex-wrap sm:w-auto">
          {spec.label && <span className="shrink-0 text-sm text-slate-600 max-sm:w-full">{spec.label}</span>}
          <div className="min-w-0 flex-1 sm:w-44 sm:flex-none">{input(spec.from)}</div>
          <span aria-hidden className="text-sm text-slate-500">至</span>
          <div className="min-w-0 flex-1 sm:w-44 sm:flex-none">{input(spec.to)}</div>
        </div>
      ) : (
        <div key={spec.field} className={spec.widget === 'select' ? 'w-full sm:w-40' : 'w-full sm:w-52'}>
          {input(spec)}
        </div>
      ))}
      <div className="flex gap-2">
        <Button type="submit" variant="outline" disabled={busy}>查询</Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={onReset}>重置</Button>
      </div>
    </form>
  );
}

export interface RecordFormProps extends FormProps {
  sections: readonly { title: string; fields: readonly FieldSpec[] }[];
  errors?: Readonly<Record<string, string | undefined>>;
  onCancel: () => void;
  submitLabel?: string;
}

export function RecordForm({
  sections, values, errors, onChange, onSubmit, onCancel, busy, submitLabel = '保存',
}: RecordFormProps) {
  return (
    <form className="space-y-6" aria-busy={busy} onSubmit={event => { event.preventDefault(); if (!busy) onSubmit(); }}>
      {sections.map(section => (
        <fieldset key={section.title} disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
          <legend className="mb-4 text-sm font-semibold text-slate-900">{section.title}</legend>
          {section.fields.map(spec => (
            <div key={spec.field} className={spec.colSpan === 2 ? 'sm:col-span-2' : undefined}>
              <FieldControl spec={spec} value={values[spec.field] ?? ''} error={errors?.[spec.field]}
                onChange={value => onChange(spec.field, value)} />
            </div>
          ))}
        </fieldset>
      ))}
      <div className="flex justify-end gap-2 border-t border-slate-200 pt-4">
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>取消</Button>
        <Button type="submit" disabled={busy}>{busy ? '保存中…' : submitLabel}</Button>
      </div>
    </form>
  );
}
