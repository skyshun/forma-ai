import { z } from 'zod';
import { SafeIdentifierSchema, type ActionSchemaType, type DataSchemaType, type ViewSchemaType } from '@forma-ai/schema';

export type ResourceSchema = {
  resource: string;
  revision: number;
  data: DataSchemaType;
  view: ViewSchemaType;
  action: ActionSchemaType;
};
export type RecordRow = Record<string, unknown> & { id: string; row_version: number };

export const sessionSchema = z.object({
  valid: z.literal(true),
  userId: z.string().min(1),
  workspaceId: z.string().min(1),
  roles: z.array(z.string()),
  permissions: z.array(z.string()),
  csrfToken: z.string().min(1),
});
export type Session = z.infer<typeof sessionSchema>;

const resourceSummary = z.object({
  resource: SafeIdentifierSchema,
  revision: z.number().int().positive(),
  displayName: z.string().min(1),
  description: z.string().optional(),
});
export type ResourceSummary = z.infer<typeof resourceSummary>;
export const catalogSchema = z.object({ resources: z.array(resourceSummary) });

export class ApiError extends Error {
  constructor(
    readonly status: number, message: string, readonly code = '', readonly requestId = '',
    readonly fieldPath = '',
  ) {
    super(message);
  }
}

export interface ExportDownload {
  blob: Blob;
  filename: string;
  rowCount: number;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  key?: string;
  responseType?: 'json' | 'blob' | 'stream';
  suppressUnauthorized?: boolean;
  suppressForbidden?: boolean;
}
export type Api = <T>(path: string, options?: RequestOptions) => Promise<T>;

function parseFilename(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const utf8 = /filename\*=UTF-8''([^;\s]+)/i.exec(header);
  if (utf8?.[1]) {
    try {
      return decodeURIComponent(utf8[1]);
    } catch {
      return fallback;
    }
  }
  const quoted = /filename="([^"]+)"/i.exec(header);
  return quoted?.[1] || fallback;
}

export function createApi(csrfToken = '', onExpired?: () => void, onForbidden?: () => void): Api {
  return async <T>(
    path: string,
    { method = 'GET', body, signal, key, responseType = 'json', suppressUnauthorized = false, suppressForbidden = false }: RequestOptions = {},
  ) => {
    if (!path.startsWith('/api/')) throw new Error('接口路径无效');
    const headers = new Headers({
      Accept: responseType === 'blob'
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/json'
        : responseType === 'stream'
          ? 'text/event-stream, application/json'
          : 'application/json',
    });
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    if (method !== 'GET' && csrfToken) headers.set('X-CSRF-Token', csrfToken);
    if (key) headers.set('Idempotency-Key', key);
    let response: Response;
    try {
      response = await fetch(path, {
        method, headers, signal, credentials: 'same-origin', redirect: 'error',
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ApiError(0, '暂时无法连接服务，请检查网络和 BFF 状态。');
    }
    if (response.status === 204) return undefined as T;
    if (response.ok && responseType === 'stream') {
      return response as T;
    }
    if (response.ok && responseType === 'blob') {
      const blob = await response.blob();
      const filename = parseFilename(response.headers.get('Content-Disposition'), 'export.xlsx');
      const rowCount = Number(response.headers.get('X-Export-Row-Count') ?? '0');
      return { blob, filename, rowCount: Number.isFinite(rowCount) ? rowCount : 0 } as T;
    }
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 401 && !suppressUnauthorized) onExpired?.();
      if (response.status === 403 && !suppressForbidden) onForbidden?.();
      const message = typeof result?.message === 'string' ? result.message : '请求失败，请稍后重试。';
      const requestId = response.headers.get('X-Request-Id') ?? '';
      throw new ApiError(response.status, message, result?.code, requestId, result?.fieldPath);
    }
    if (result === null) throw new ApiError(502, '服务返回了无效的数据。');
    return result as T;
  };
}

export function canAccess(permissions: readonly string[], resource: string, verb: string) {
  return permissions.includes('app:' + resource + ':' + verb) || permissions.includes('app:*:' + verb);
}

export async function loadWorkspace(signal: AbortSignal) {
  const request = createApi();
  const session = sessionSchema.safeParse(await request('/api/session', { signal }));
  if (!session.success) throw new Error('会话数据无效，请重新登录。');
  const catalog = catalogSchema.safeParse(await request('/api/resources', { signal }));
  if (!catalog.success) throw new Error('资源目录数据无效。');
  const resources = catalog.data.resources.filter(item => canAccess(session.data.permissions, item.resource, 'read'));
  return { session: session.data, resources };
}
