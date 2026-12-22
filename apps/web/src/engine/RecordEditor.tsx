import { useMemo } from 'react';
import { useForm } from 'react-hook-form';
import { FormDialog, RecordForm, type FieldSpec, type FieldValue } from '@forma-ai/ui';
import type { ResourceSchema, RecordRow } from '../api.js';
import { displayValue, parseField } from './form-values.js';

interface RecordEditorProps {
  schema: ResourceSchema;
  row?: RecordRow;
  onCancel: () => void;
  onSave: (payload: Record<string, unknown>) => Promise<void>;
}

function buildForm({ data, view }: ResourceSchema, row?: RecordRow) {
  const fields = new Map(data.fields.filter(field => !field.deprecatedAt).map(field => [field.name, field]));
  const sections = view.form.sections.map(section => ({
    title: section.title,
    fields: section.fields.flatMap<FieldSpec>(item => {
      const field = fields.get(item.field);
      if (!field || (!row && (item.hiddenInCreate || field.systemManaged))) return [];
      const readOnly = field.systemManaged || item.widget === 'badge' || (!!row && item.readonlyOnEdit);
      return [{
        field: field.name, label: field.label, widget: item.widget, colSpan: item.colSpan,
        // HTML "required" on a checkbox would make false impossible to submit.
        required: !readOnly && field.type !== 'boolean' && field.validation.required,
        options: field.validation.enumOptions, readOnly,
      }];
    }),
  })).filter(section => section.fields.length > 0);

  // Keep metadata names out of React Hook Form's property paths.
  const inputs = sections.flatMap(section => section.fields).map(spec => {
    const field = fields.get(spec.field)!;
    const original = row ? row[field.name] : field.defaultValue;
    // JSON defaults are already serialized in Data, while record values are native JSON.
    const initial = !row && field.type === 'json' && typeof original === 'string'
      ? original
      : displayValue(field, original);
    return { field, initial, readOnly: spec.readOnly };
  });
  const indexes = new Map(inputs.map(({ field }, index) => [field.name, index]));
  return { sections, inputs, indexes };
}

export function RecordEditor(props: RecordEditorProps) {
  const { schema, row } = props;
  return <Editor key={[schema.resource, schema.revision, row?.id, row?.row_version].join(':')} {...props} />;
}

function Editor({ schema, row, onCancel, onSave }: RecordEditorProps) {
  const { sections, inputs, indexes } = useMemo(() => buildForm(schema, row), [schema, row]);
  const { watch, setValue, handleSubmit, setError, clearErrors, formState } = useForm<{ values: FieldValue[] }>({
    defaultValues: { values: inputs.map(item => item.initial) },
  });
  const { isSubmitting, errors } = formState;
  const values = watch('values');

  const submit = handleSubmit(async ({ values }) => {
    const payload: Record<string, unknown> = {};
    let invalid = false;
    inputs.forEach(({ field, initial, readOnly }, index) => {
      const value = values[index] ?? '';
      if (readOnly || (row && initial === value)) return;
      // Let Core apply defaults, including high-precision timestamps and JSON.
      if (!row && initial === value && (field.defaultValue != null || (!field.validation.required && value === ''))) return;
      try {
        payload[field.name] = parseField(field, value);
      } catch (error) {
        invalid = true;
        setError(`values.${index}`, { message: error instanceof Error ? error.message : '输入有误' });
      }
    });
    if (invalid) return;
    if (row && !Object.keys(payload).length) {
      setError('root', { message: '请先修改要保存的字段' });
      return;
    }
    try {
      await onSave(payload);
    } catch (error) {
      setError('root', { message: error instanceof Error ? error.message : '保存失败' });
    }
  });

  function cancel() {
    if (!isSubmitting) onCancel();
  }

  return (
    <FormDialog title={(row ? '编辑' : '新增') + schema.data.displayName} mode={schema.view.form.mode}
      open onOpenChange={open => { if (!open) cancel(); }}>
      {errors.root?.message && <p role="alert" className="mb-4 text-sm text-red-700">{errors.root.message}</p>}
      <RecordForm sections={sections}
        values={Object.fromEntries(inputs.map(({ field }, index) => [field.name, values[index] ?? '']))}
        errors={Object.fromEntries(inputs.map(({ field }, index) => [field.name, errors.values?.[index]?.message]))}
        onChange={(name, value) => {
          const index = indexes.get(name);
          if (index === undefined || inputs[index]?.readOnly) return;
          clearErrors('root');
          clearErrors(`values.${index}`);
          setValue(`values.${index}`, value);
        }}
        onSubmit={() => { void submit(); }} onCancel={cancel} busy={isSubmitting} />
    </FormDialog>
  );
}
