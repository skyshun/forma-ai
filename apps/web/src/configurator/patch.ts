import {
  CreateProposalInput,
  type CreateProposalInputType,
  type DataField,
  type PatchOperation,
  type ViewSchemaType,
} from '@forma-ai/schema';
import type { ResourceSchema } from '../api.js';

export type TableColumn = ViewSchemaType['columns'][number];
export type FormFieldLayout = ViewSchemaType['form']['sections'][number]['fields'][number];
export type WidgetType = FormFieldLayout['widget'];
export type ColumnWidth = TableColumn['width'];
export type ColumnFormatter = TableColumn['formatter'];

export interface OptionItem<T extends string> {
  value: T;
  label: string;
}

const WIDGET_LABELS: Record<WidgetType, string> = {
  input: '单行输入',
  textarea: '多行文本',
  number_input: '数字输入',
  switch: '开关',
  select: '下拉选择',
  badge: '只读徽章',
  date_picker: '日期选择',
  datetime_picker: '日期时间选择',
  phone_mask: '脱敏手机',
};

const FORMATTER_LABELS: Record<ColumnFormatter, string> = {
  plain: '纯文本',
  badge: '状态徽章',
  date: '日期',
  datetime: '日期时间',
  currency: '金额',
  boolean_tag: '布尔标签',
};

export const WIDTH_OPTIONS: readonly OptionItem<ColumnWidth>[] = [
  { value: 'auto', label: '自适应' },
  { value: 'xs', label: '超窄 (xs)' },
  { value: 'sm', label: '窄 (sm)' },
  { value: 'md', label: '中 (md)' },
  { value: 'lg', label: '宽 (lg)' },
];

export const FIELD_TYPE_LABELS: Record<DataField['type'], string> = {
  text: '文本',
  longtext: '长文本',
  integer: '整数',
  decimal: '小数',
  boolean: '布尔',
  date: '日期',
  datetime: '日期时间',
  enum: '枚举',
  json: 'JSON',
};

const WIDGETS_BY_TYPE: Record<DataField['type'], readonly WidgetType[]> = {
  text: ['input', 'textarea', 'phone_mask'],
  longtext: ['textarea'],
  json: ['textarea'],
  integer: ['number_input'],
  decimal: ['number_input'],
  boolean: ['switch'],
  enum: ['select', 'badge'],
  date: ['date_picker'],
  datetime: ['datetime_picker'],
};

const FORMATTERS_BY_TYPE: Record<DataField['type'], readonly ColumnFormatter[]> = {
  text: ['plain'],
  longtext: ['plain'],
  json: ['plain'],
  integer: ['plain', 'currency'],
  decimal: ['plain', 'currency'],
  boolean: ['plain', 'boolean_tag'],
  enum: ['plain', 'badge'],
  date: ['plain', 'date'],
  datetime: ['plain', 'datetime'],
};

export function widgetOptionsFor(type: DataField['type']): OptionItem<WidgetType>[] {
  return WIDGETS_BY_TYPE[type].map(value => ({ value, label: WIDGET_LABELS[value] }));
}

export function formatterOptionsFor(type: DataField['type']): OptionItem<ColumnFormatter>[] {
  return FORMATTERS_BY_TYPE[type].map(value => ({ value, label: FORMATTER_LABELS[value] }));
}

export interface ColumnDraft {
  field: string;
  label: string;
  width: ColumnWidth;
  sortable: boolean;
  formatter: ColumnFormatter;
  visible: boolean;
}

export interface FormFieldDraft {
  sectionTitle: string;
  field: string;
  widget: WidgetType;
  colSpan: 1 | 2;
  readonlyOnEdit: boolean;
  hiddenInCreate: boolean;
}

export interface ViewDraft {
  columns: ColumnDraft[];
  formFields: FormFieldDraft[];
}

export function createDraft(schema: ResourceSchema): ViewDraft {
  const fieldLabels = new Map(schema.data.fields.map(field => [field.name, field.label]));
  const columns: ColumnDraft[] = schema.view.columns.map(col => ({
    field: col.field,
    label: col.label ?? fieldLabels.get(col.field) ?? col.field,
    width: col.width,
    sortable: col.sortable,
    formatter: col.formatter,
    visible: col.visible,
  }));
  const formFields: FormFieldDraft[] = schema.view.form.sections.flatMap(section =>
    section.fields.map(item => ({
      sectionTitle: section.title,
      field: item.field,
      widget: item.widget,
      colSpan: item.colSpan,
      readonlyOnEdit: item.readonlyOnEdit,
      hiddenInCreate: item.hiddenInCreate,
    })),
  );
  return { columns, formFields };
}

export function moveColumn(columns: readonly ColumnDraft[], index: number, delta: -1 | 1): ColumnDraft[] {
  const nextIndex = index + delta;
  if (index < 0 || nextIndex < 0 || index >= columns.length || nextIndex >= columns.length) {
    return [...columns];
  }
  const copy = [...columns];
  const [moved] = copy.splice(index, 1);
  copy.splice(nextIndex, 0, moved!);
  return copy;
}

export type BuildPatchResult =
  | { ok: true; input: CreateProposalInputType; highlights: string[] }
  | { ok: false; error: string };

export function buildViewPatch(schema: ResourceSchema, draft: ViewDraft): BuildPatchResult {
  if (!draft.columns.some(col => col.visible)) {
    return { ok: false, error: '至少保留一个可见列表列。' };
  }

  const fieldByName = new Map(schema.data.fields.map(field => [field.name, field]));
  const origCols = new Map(schema.view.columns.map(col => [col.field, col]));
  const operations: PatchOperation[] = [];
  const highlights: string[] = [];

  let changedVisibility = false;
  let changedColumnProps = false;

  for (const col of draft.columns) {
    const prev = origCols.get(col.field);
    if (!prev) continue;
    const defaultLabel = fieldByName.get(col.field)?.label ?? col.field;
    const trimmedLabel = col.label.trim();
    if (!trimmedLabel) {
      return { ok: false, error: `列 ${col.field} 的标题不能为空。` };
    }
    const prevLabel = prev.label ?? defaultLabel;
    const labelChanged = trimmedLabel !== prevLabel;
    const visibleChanged = col.visible !== prev.visible;
    const propChanged =
      col.width !== prev.width ||
      col.sortable !== prev.sortable ||
      col.formatter !== prev.formatter ||
      labelChanged;

    if (visibleChanged || propChanged) {
      if (visibleChanged) changedVisibility = true;
      if (propChanged) changedColumnProps = true;
      const nextColumn: TableColumn = {
        field: col.field,
        ...(prev.label !== undefined || trimmedLabel !== defaultLabel ? { label: trimmedLabel } : {}),
        width: col.width,
        sortable: col.sortable,
        formatter: col.formatter,
        visible: col.visible,
      };
      operations.push({ op: 'upsert_view_column', column: nextColumn });
    }
  }

  const prevOrder = schema.view.columns.map(col => col.field);
  const nextOrder = draft.columns.map(col => col.field);
  const orderChanged =
    prevOrder.length === nextOrder.length && prevOrder.some((name, idx) => name !== nextOrder[idx]);
  if (orderChanged) {
    operations.push({ op: 'reorder_view_columns', fields: nextOrder });
    highlights.push('调整列顺序');
  }
  if (changedVisibility) highlights.push('更新列显隐');
  if (changedColumnProps) highlights.push('调整列展示属性');

  const origFormFields = new Map<string, FormFieldLayout>();
  for (const section of schema.view.form.sections) {
    for (const item of section.fields) {
      origFormFields.set(item.field, item);
    }
  }

  let changedWidget = false;
  let changedFormLayout = false;
  for (const item of draft.formFields) {
    const prev = origFormFields.get(item.field);
    if (!prev) continue;
    const dataField = fieldByName.get(item.field);
    if (dataField?.systemManaged && (!item.readonlyOnEdit || !item.hiddenInCreate)) {
      return { ok: false, error: `系统字段 ${item.field} 必须保持编辑只读且新建隐藏。` };
    }
    const widgetChanged = item.widget !== prev.widget;
    const layoutChanged =
      item.colSpan !== prev.colSpan ||
      item.readonlyOnEdit !== prev.readonlyOnEdit ||
      item.hiddenInCreate !== prev.hiddenInCreate;

    if (widgetChanged || layoutChanged) {
      if (widgetChanged) changedWidget = true;
      if (layoutChanged) changedFormLayout = true;
      operations.push({
        op: 'upsert_form_field',
        field: {
          field: item.field,
          widget: item.widget,
          colSpan: item.colSpan,
          readonlyOnEdit: item.readonlyOnEdit,
          hiddenInCreate: item.hiddenInCreate,
        },
        sectionTitle: item.sectionTitle,
      });
    }
  }
  if (changedWidget) highlights.push('更新表单控件映射');
  if (changedFormLayout) highlights.push('调整表单布局');

  if (operations.length === 0) {
    return { ok: false, error: '当前配置与已发布版本一致，暂无需要提交的变更。' };
  }

  const summary = `可视化更新 ${schema.data.displayName} 视图配置（${highlights.join('、')}）`;
  const candidate: CreateProposalInputType = {
    schemaVersion: '1.0',
    resource: schema.resource,
    baseRevision: schema.revision,
    summary: summary.slice(0, 256),
    operations,
  };
  const checked = CreateProposalInput.safeParse(candidate);
  if (!checked.success) {
    return { ok: false, error: checked.error.issues[0]?.message ?? '视图配置校验失败。' };
  }
  return { ok: true, input: candidate, highlights };
}
