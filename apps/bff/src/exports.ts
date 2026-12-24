import { createHash } from 'node:crypto';
import { SafeIdentifierSchema } from '@forma-ai/schema';
import type { Hono } from 'hono';
import { z } from 'zod';
import { AuthServiceService as auth } from './gen/forma/v1/core.js';
import { ApiError, body, call, type Env, parse, resourceSchema } from './http.js';
import { encodeFilters } from './records.js';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const exportPath = z.object({
  resource: resourceSchema,
  actionId: z.string().regex(/^[a-z][a-z0-9_-]{1,50}$/),
}).strict();

const exportBody = z.object({
  expectedRevision: z.number().int().min(1).max(2_147_483_647),
  sortField: SafeIdentifierSchema.or(z.literal('')).default(''),
  sortDir: z.enum(['', 'asc', 'desc']).default(''),
  filters: z.string().max(65_536).default('[]'),
}).strict().refine((input) => !input.sortDir || input.sortField, { path: ['sortDir'] });

function filterDigest(sortField: string, sortDir: string, filtersRaw: string): string {
  return createHash('sha256')
    .update(sortField)
    .update('\n')
    .update(sortDir)
    .update('\n')
    .update(filtersRaw)
    .digest('hex');
}

export function registerExports(app: Hono<Env>, aiUrl: string) {
  app.post('/api/resources/:resource/actions/:actionId/export', async (c) => {
    const { resource, actionId } = parse(exportPath, c.req.param());
    const { expectedRevision, sortField, sortDir, filters } = parse(exportBody, await body(c));
    const filtersRaw = Buffer.from(encodeFilters(filters)).toString('utf8');
    const filterHash = filterDigest(sortField, sortDir, filtersRaw);

    const { accessToken } = await call(c, auth.issueDelegation, {
      scope: 'export',
      resource,
      actionId,
      expectedRevision,
      filterHash,
    });

    const signal = c.get('signal');
    let response: Response;
    try {
      response = await fetch(new URL('/internal/ai/exports/xlsx', aiUrl), {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          authorization: 'Bearer ' + accessToken,
          'content-type': 'application/json',
          'x-request-id': c.get('requestId'),
        },
        body: JSON.stringify({
          resource,
          action_id: actionId,
          expected_revision: expectedRevision,
          sort_field: sortField,
          sort_dir: sortDir,
          filters_json: filtersRaw,
        }),
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new ApiError(503, 'EXPORT_UNAVAILABLE', '导出服务暂不可用，请稍后重试', '', true);
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (response.status === 200 && contentType.toLowerCase().startsWith(XLSX_TYPE) && response.body) {
      const disposition = response.headers.get('content-disposition')
        ?? `attachment; filename="${resource}-${actionId}.xlsx"`;
      const rowCount = response.headers.get('x-export-row-count') ?? '0';
      return new Response(response.body, {
        status: 200,
        headers: {
          'Content-Type': XLSX_TYPE,
          'Content-Disposition': disposition,
          'X-Export-Row-Count': rowCount,
          'X-Request-Id': c.get('requestId'),
          'Cache-Control': 'no-store',
          Vary: 'Origin',
        },
      });
    }

    const payload = await response.json().catch(() => null) as { code?: string; detail?: string } | null;
    if (response.status === 422 && payload?.code === 'EXPORT_LIMIT_EXCEEDED') {
      throw new ApiError(422, 'EXPORT_LIMIT_EXCEEDED', '导出行数超过上限（5000 行），请缩小筛选范围后重试');
    }
    switch (response.status) {
      case 400:
        throw new ApiError(422, 'INVALID_ARGUMENT', '导出筛选或排序参数无效');
      case 401:
        throw new ApiError(401, 'UNAUTHENTICATED', '会话已失效，请重新登录');
      case 403:
        throw new ApiError(403, 'PERMISSION_DENIED', '没有导出权限');
      case 404:
        throw new ApiError(404, 'NOT_FOUND', '导出动作或资源不存在');
      case 408:
        throw new ApiError(408, 'CANCELLED', '导出已取消');
      case 409:
        throw new ApiError(409, 'ABORTED', '资源版本已变更，请刷新后重试');
      case 504:
        throw new ApiError(504, 'DEADLINE_EXCEEDED', '导出超时，请缩小筛选范围后重试', '', true);
      default:
        throw new ApiError(503, 'EXPORT_UNAVAILABLE', '导出服务暂不可用，请稍后重试', '', true);
    }
  });
}
