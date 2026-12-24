import { ActionSchema, DataSchema, ViewSchema, type ActionItem } from '@forma-ai/schema';
import { z } from 'zod';
import { canAccess, type ResourceSchema, type ResourceSummary } from '../api.js';

const snapshot = z.object({
  resource: z.string(), revision: z.number().int().positive(),
  data: DataSchema, view: ViewSchema, action: ActionSchema,
}).strict();

export function crudVerb(item: ActionItem, resource: string) {
  const { handler, enabled, scope, permission } = item;
  if (!enabled || handler.kind !== 'builtin_crud' || handler.operation === 'batch_delete') return;
  const verb = handler.operation === 'edit' ? 'update' : handler.operation;
  if (scope === (verb === 'create' ? 'toolbar' : 'row') && permission === 'app:' + resource + ':' + verb) return verb;
}

export function isXlsxExport(item: ActionItem, resource: string) {
  const { handler, enabled, scope, permission } = item;
  return Boolean(
    enabled &&
    scope === 'toolbar' &&
    handler.kind === 'builtin_export' &&
    (handler.format ?? 'xlsx') === 'xlsx' &&
    permission === 'app:' + resource + ':export',
  );
}

// The Core response is already projected. Never merge it with older or local metadata.
export function parseResource(input: unknown, selected: ResourceSummary, permissions: readonly string[]): ResourceSchema {
  const parsed = snapshot.safeParse(input);
  if (!parsed.success) throw new Error('资源配置无效，请核对字段、控件和动作定义。');
  const { resource, revision, data, view, action } = parsed.data;
  if (selected.resource !== resource || selected.revision !== revision ||
      [data, view, action].some(layer => layer.resource !== resource || layer.revision !== revision)) {
    throw new Error('资源版本已变化，请刷新目录后重试。');
  }
  if (!canAccess(permissions, resource, 'read')) throw new Error('没有此资源的读取权限。');
  const fields = new Map(data.fields.map(field => [field.name, field]));
  const layout = view.form.sections.flatMap(section => section.fields);
  const references: { field: string }[] = [...view.columns, ...view.filters, ...layout];
  if (view.defaultSort) references.push(view.defaultSort);
  if (!fields.has(data.primaryKey) || references.some(item => !fields.has(item.field)) ||
      data.fields.some(field => field.deprecatedAt || (field.permissionKey &&
        !permissions.includes('field:' + field.permissionKey + ':read')))) {
    throw new Error('资源包含不可用字段，请刷新目录。');
  }

  for (const item of layout) {
    const field = fields.get(item.field)!;
    if (field.systemManaged || (field.permissionKey && !permissions.includes('field:' + field.permissionKey + ':write'))) {
      item.hiddenInCreate = true;
      item.readonlyOnEdit = true;
    }
  }
  action.actions = action.actions.filter(item => {
    const verb = crudVerb(item, resource);
    if (verb) return canAccess(permissions, resource, verb);
    return isXlsxExport(item, resource) && canAccess(permissions, resource, 'export');
  });
  return parsed.data;
}
