import { Client, Metadata, status, type MethodDefinition, type ServiceError } from '@grpc/grpc-js';
import { SafeIdentifierSchema } from '@forma-ai/schema';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';
import { AuthServiceService as auth } from './gen/forma/v1/core.js';

export type Env = {
  Variables: {
    core: Client;
    serviceKey: string;
    token: string;
    requestId: string;
    deadline: number;
    signal: AbortSignal;
  };
};

export class ApiError extends Error {
  constructor(
    readonly httpStatus: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly fieldPath = '',
    readonly retryable = false,
  ) {
    super(message);
  }
}

export function invalid(fieldPath: string): never {
  throw new ApiError(422, 'INVALID_ARGUMENT', '请检查输入参数', fieldPath);
}

export const resourceSchema = SafeIdentifierSchema;

export function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    invalid(issue.path.join('.') || (issue.code === 'unrecognized_keys' ? issue.keys[0] : '') || 'body');
  }
  return result.data;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

export function decodeJson(bytes: Uint8Array): unknown {
  return JSON.parse(utf8.decode(bytes));
}

// JSON.parse validates the grammar but silently keeps the last occurrence of a key.
// Keep the original record payload so Core validates numeric tokens before rounding.
function checkKeys(text: string): string | undefined {
  const stack: Set<string>[] = [];
  let field = '';
  let start = 0;
  let payload: string | undefined;
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}\[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const token = match[0];
    if (token === '{' || token === '[') {
      if (stack.length >= 64) invalid('body');
      if (stack.length === 1 && field === 'payload') start = match.index!;
      stack.push(new Set());
    } else if (token === '}' || token === ']') {
      stack.pop();
      if (stack.length === 1 && field === 'payload') payload = text.slice(start, match.index! + 1);
    } else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = stack.at(-1)!;
      if (keys.has(key)) invalid('body');
      keys.add(key);
      if (stack.length === 1) field = key;
    } else if (stack.length === 1 && [
      'expectedRowVersion', 'expectedRevision', 'expectedSeq', 'baseRevision', 'targetRevision', 'version', 'timeoutSeconds', 'maxRetries',
    ].includes(field)
        && !/^\d+$/.test(token)) {
      invalid(field);
    }
  }
  return payload;
}

const maxBytes = 1024 * 1024;
export async function body(c: Context<Env>): Promise<unknown> {
  return (await readJson(c)).input;
}

export async function readJson(c: Context<Env>) {
  if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', '需要 application/json 请求体');
  }
  const reader = c.req.raw.body?.getReader();
  if (!reader) invalid('body');
  const signal = c.get('signal');
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        cancel();
        throw new ApiError(413, 'PAYLOAD_TOO_LARGE', '请求体超过 1 MiB');
      }
      chunks.push(value);
    }
    signal.throwIfAborted();
    const text = utf8.decode(Buffer.concat(chunks));
    const input: unknown = JSON.parse(text);
    return { input, rawPayload: checkKeys(text) };
  } catch (err) {
    if (err instanceof ApiError || signal.aborted) throw err;
    throw new ApiError(400, 'INVALID_JSON', '请求体必须是有效的 UTF-8 JSON', 'body');
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

const timeout = () => new ApiError(504, 'DEADLINE_EXCEEDED', '请求超时，请先查询操作结果', '', true);

function rpcError(err: ServiceError): ApiError {
  switch (err.code) {
    case status.UNAUTHENTICATED: return new ApiError(401, 'UNAUTHENTICATED', '登录失败或会话已失效');
    case status.PERMISSION_DENIED: return new ApiError(403, 'PERMISSION_DENIED', '没有操作权限');
    case status.NOT_FOUND: return new ApiError(404, 'NOT_FOUND', '目标不存在');
    case status.ALREADY_EXISTS: return new ApiError(409, 'ALREADY_EXISTS', '数据或幂等键冲突');
    case status.ABORTED: return new ApiError(409, 'ABORTED', '版本冲突或资源忙，请先刷新状态');
    case status.FAILED_PRECONDITION:
      if (err.details === 'isolated schema preview failed') {
        return new ApiError(422, 'PREVIEW_FAILED', '隔离预演失败，请检查提案');
      }
      if (err.details === 'at least one active super_admin must remain') {
        return new ApiError(412, 'LAST_SUPER_ADMIN', '系统必须至少保留一名启用且可登录的超级管理员');
      }
      return new ApiError(409, 'FAILED_PRECONDITION', '当前状态不允许此操作，请重新检查版本与方案');
    case status.INVALID_ARGUMENT:
    case status.OUT_OF_RANGE: return new ApiError(422, 'INVALID_ARGUMENT', '参数不符合业务约束');
    case status.RESOURCE_EXHAUSTED: return new ApiError(429, 'RESOURCE_EXHAUSTED', '请求过多，请稍后重试', '', true);
    case status.UNAVAILABLE: return new ApiError(503, 'UNAVAILABLE', '核心服务暂不可用', '', true);
    case status.DEADLINE_EXCEEDED: return timeout();
    case status.CANCELLED: return new ApiError(408, 'CANCELLED', '请求已取消');
    default: return new ApiError(500, 'INTERNAL', '服务内部错误');
  }
}

export function call<Req, Res>(
  c: Context<Env>, method: MethodDefinition<Req, Res>, request: Req,
): Promise<Res> {
  const { core, serviceKey, token, requestId, deadline, signal } = c.var;
  const metadata = new Metadata();
  metadata.set('x-forma-service', 'bff');
  metadata.set('x-forma-service-key', serviceKey);
  metadata.set('x-request-id', requestId);
  if (method.path !== auth.login.path && method.path !== auth.verifyToken.path) {
    metadata.set('authorization', 'Bearer ' + token);
  }
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const rpc = core.makeUnaryRequest(
      method.path, method.requestSerialize, method.responseDeserialize,
      request, metadata, { deadline }, (err, response) => {
        signal.removeEventListener('abort', cancel);
        if (err) reject(rpcError(err));
        else if (!response) reject(new Error('Missing Core response'));
        else resolve(response);
      },
    );
    const cancel = () => rpc.cancel();
    signal.addEventListener('abort', cancel, { once: true });
  });
}

export function errorResponse(c: Context<Env>, error: Error) {
  const signal = c.get('signal');
  const failure = signal?.aborted
    ? signal.reason?.name === 'TimeoutError' ? timeout() : new ApiError(408, 'CANCELLED', '请求已取消')
    : error instanceof ApiError ? error : new ApiError(500, 'INTERNAL', '服务内部错误');
  const { code, message, fieldPath, retryable, httpStatus } = failure;
  return c.json({ code, message, fieldPath, requestId: c.get('requestId'), retryable }, httpStatus);
}
