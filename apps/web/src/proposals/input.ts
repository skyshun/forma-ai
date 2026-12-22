import { CreateProposalInput, DataSchema, RollbackProposalInput } from '@forma-ai/schema';

export const maxSize = 1024 * 1024;
export const sizeError = '草稿不能超过 1 MiB。';

export function parseDraft(source: string) {
  if (new TextEncoder().encode(source).length > maxSize) throw new Error(sizeError);
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error('无法解析 JSON，请检查引号、逗号和括号。');
  }

  // A standalone Data schema describes a new resource, even when copied from a v1 example.
  // Never rewrite the baseline or operations in a complete change request.
  const data = DataSchema.safeParse(value);
  const parsed = CreateProposalInput.safeParse(data.success ? {
    schemaVersion: '1.0',
    resource: data.data.resource,
    baseRevision: 0,
    summary: '创建' + data.data.displayName,
    operations: [{ op: 'create_resource', dataSchema: { ...data.data, revision: 0 } }],
  } : value);
  if (!parsed.success) {
    const issue = !data.success && value && typeof value === 'object' && 'fields' in value
      ? data.error.issues[0] : parsed.error.issues[0];
    throw new Error('草稿校验失败，请检查 ' + (issue?.path.join('.') || 'JSON 结构') + '。');
  }
  return { path: '/api/proposals', body: parsed.data };
}

export function rollback(resource: string, baseRevision: number, targetRevision: string) {
  const result = RollbackProposalInput.safeParse({ resource, baseRevision, targetRevision: Number(targetRevision) });
  if (!result.success) throw new Error('目标版本必须是小于当前版本的正整数。');
  return { path: '/api/resources/' + resource + '/rollback-proposals', body: { baseRevision, targetRevision: result.data.targetRevision } };
}
