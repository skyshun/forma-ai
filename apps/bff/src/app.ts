import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { LoginInput } from '@forma-ai/schema';
import type { Client } from '@grpc/grpc-js';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { cors } from 'hono/cors';
import { AuthServiceService as auth, RegistryServiceService as registry } from './gen/forma/v1/core.js';
import { ApiError, body, call, decodeJson, type Env, errorResponse, invalid, parse, resourceSchema } from './http.js';
import { registerAdmin } from './admin.js';
import { type AiCanaryConfig, createAiUpstreamRouter, loadCanaryConfigFromEnv } from './canary.js';
import { registerCopilot } from './copilot.js';
import { registerExports } from './exports.js';
import { registerModels } from './models.js';
import { registerProposals } from './proposals.js';
import { registerRecords } from './records.js';

const login = LoginInput.refine((input) => Buffer.byteLength(input.password) <= 72, { path: ['password'] });

function csrfToken(token: string) {
  return createHmac('sha256', token).update('forma-bff-csrf-v1').digest('base64url');
}

type Options = {
  core: Client;
  serviceKey: string;
  origin: string;
  timeoutMs?: number;
  aiUrl?: string;
  aiCanary?: AiCanaryConfig;
  streamText?: boolean;
};

export function createApp({
  core,
  serviceKey,
  origin,
  timeoutMs = 30_000,
  aiUrl = 'http://localhost:8000',
  aiCanary = loadCanaryConfigFromEnv(),
  streamText = (process.env.AI_STREAM_TEXT ?? '0').trim() === '1',
}: Options) {
  const aiRouter = createAiUpstreamRouter(aiUrl, aiCanary);
  const url = new URL(origin);
  const secure = url.protocol === 'https:';
  if (url.origin !== origin || (!secure && !(url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('BFF_ORIGIN must be an exact HTTPS origin or a local HTTP origin');
  }
  if (!/^[0-9a-f]{64}$/i.test(serviceKey)) throw new Error('Invalid CORE_BFF_KEY');
  const cookieName = secure ? '__Host-forma_session' : 'forma_session';
  const cookieOptions = { path: '/', httpOnly: true, sameSite: 'Strict', secure } as const;
  const app = new Hono<Env>();

  app.get('/healthz', (c) => c.json({
    status: 'ok', service: 'forma-bff', runtime: 'node-hono', timestamp: new Date().toISOString(),
  }));

  app.onError((err, c) => errorResponse(c, err));
  app.use('/api/*', async (c, next) => {
    const supplied = c.req.header('X-Request-Id');
    const requestId = supplied && /^[A-Za-z0-9_-]{8,64}$/.test(supplied) ? supplied : randomUUID();
    c.set('requestId', requestId);
    c.header('X-Request-Id', requestId);
    c.header('Cache-Control', 'no-store');
    c.header('Vary', 'Origin');
    c.set('deadline', Date.now() + timeoutMs);
    c.set('signal', AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(timeoutMs)]));
    const source = c.req.header('Origin');
    if (source !== origin && (source !== undefined || !['GET', 'HEAD'].includes(c.req.method))) {
      throw new ApiError(403, 'ORIGIN_DENIED', '请求来源不允许');
    }
    await next();
  });
  app.use('/api/*', cors({
    origin, credentials: true, allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowHeaders: ['Content-Type', 'X-CSRF-Token', 'X-Request-Id', 'Idempotency-Key'],
    exposeHeaders: ['X-Request-Id', 'Content-Disposition', 'X-Export-Row-Count'],
  }));

  app.use('/api/*', async (c, next) => {
    c.set('core', core);
    c.set('serviceKey', serviceKey);
    const allowsQuery =
      c.req.method === 'GET' &&
      (/^\/api\/resources\/[^/]+\/records$/.test(c.req.path) ||
        c.req.path === '/api/system/users' ||
        c.req.path === '/api/system/audit-logs' ||
        /^\/api\/system\/roles\/[^/]+\/policies$/.test(c.req.path) ||
        /^\/api\/system\/users\/[^/]+\/effective-permissions$/.test(c.req.path) ||
        c.req.path === '/api/copilot/threads' ||
        /^\/api\/copilot\/threads\/[^/]+\/messages$/.test(c.req.path) ||
        /^\/api\/copilot\/sessions\/[^/]+\/turns\/[^/]+$/.test(c.req.path));
    if (new URL(c.req.url).search && !allowsQuery) invalid('query');
    if (c.req.path !== '/api/login' || c.req.method !== 'POST') {
      const token = getCookie(c, cookieName);
      if (!token || !/^[A-Za-z0-9._-]{1,4096}$/.test(token)) {
        throw new ApiError(401, 'UNAUTHENTICATED', '请先登录');
      }
      c.set('token', token);
      if (!['GET', 'HEAD'].includes(c.req.method)) {
        const supplied = Buffer.from(c.req.header('X-CSRF-Token') ?? '');
        const expected = Buffer.from(csrfToken(token));
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          throw new ApiError(403, 'CSRF_DENIED', '写请求校验失败');
        }
      }
    }
    await next();
  });

  app.post('/api/login', async (c) => {
    const input = parse(login, await body(c));
    const { accessToken, expiresAt } = await call(c, auth.login, input);
    const expires = new Date(expiresAt);
    if (!accessToken || !(expires.getTime() > Date.now())) throw new Error('Invalid Core session');
    setCookie(c, cookieName, accessToken, { ...cookieOptions, expires });
    return c.json({ expiresAt, csrfToken: csrfToken(accessToken) });
  });

  app.get('/api/session', async (c) => {
    const accessToken = c.get('token');
    const session = await call(c, auth.verifyToken, { accessToken });
    if (!session.valid) throw new ApiError(401, 'UNAUTHENTICATED', '会话已失效');
    return c.json({ ...session, csrfToken: csrfToken(accessToken) });
  });

  app.post('/api/logout', (c) => {
    deleteCookie(c, cookieName, cookieOptions);
    return c.body(null, 204);
  });

  app.get('/api/resources', async (c) => c.json(await call(c, registry.listResources, { workspaceId: '' })));
  app.get('/api/resources/:resource', async (c) => {
    const resource = parse(resourceSchema, c.req.param('resource'));
    const schemas = await call(c, registry.getResourceSchemas, { workspaceId: '', resource });
    return c.json({
      resource: schemas.resource, revision: schemas.revision,
      data: decodeJson(schemas.dataSchemaJson), view: decodeJson(schemas.viewSchemaJson),
      action: decodeJson(schemas.actionSchemaJson),
    });
  });
  registerAdmin(app);
  registerModels(app, aiRouter);
  registerExports(app, aiUrl);
  registerCopilot(app, aiRouter, timeoutMs, streamText);
  registerProposals(app);
  registerRecords(app);
  app.all('/api/*', () => { throw new ApiError(404, 'NOT_FOUND', '接口不存在'); });
  return app;
}
