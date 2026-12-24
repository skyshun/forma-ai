import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { once } from 'node:events';
import { z } from 'zod';
import {
  Client, credentials, Server, ServerCredentials, status, type Metadata,
} from '@grpc/grpc-js';
import { createApp } from '../src/app.js';
import {
  AuthServiceService, CrudServiceService, ModelServiceService, ProposalServiceService, RegistryServiceService,
  type CrudServiceServer, type ModelServiceServer,
  type AuthServiceServer, type RegistryServiceServer, type ProposalServiceServer,
} from '../src/gen/forma/v1/core.js';

const origin = 'https://app.example.test';
const serviceKey = 'ab'.repeat(32);
const token = 'signed.access.token';
const login = { email: 'admin@example.test', password: 'test-password' };
const configId = 'fc24cbd9-c92f-43fe-96f6-a27b62a2f33f';
const modelFields = {
  name: 'Demo', baseUrl: 'https://example.test/v1', modelId: 'demo-1',
  timeoutSeconds: 15, maxRetries: 0, enabled: true,
};
const model = { ...modelFields, id: configId, keyMask: '****', isDefault: false, version: 1 };
const sessionBody = z.object({ csrfToken: z.string().min(1) });
const errorBody = z.object({
  requestId: z.string(), code: z.string().min(1), message: z.string().min(1),
  fieldPath: z.string(), retryable: z.boolean(),
}).strict();
const server = new Server();
const calls: { metadata: Metadata; request: unknown; deadline: number | Date }[] = [];
let core: Client;
let app: ReturnType<typeof createApp>;
let cookie: string;
let csrf: string;

function record(rpc: { metadata: Metadata; request: unknown; getDeadline(): number | Date }) {
  calls.push({ request: rpc.request, metadata: rpc.metadata, deadline: rpc.getDeadline() });
}

let onPending: ((cancelled: Promise<unknown>) => void) | undefined;
let approveCount = 0;

before(async () => {
  server.addService(AuthServiceService, {
    login(rpc, done) {
      record(rpc);
      done(null, { accessToken: token, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    },
    verifyToken(rpc, done) {
      record(rpc);
      done(null, { valid: true, userId: 'u1', workspaceId: 'default', roles: ['admin'], permissions: [] });
    },
    issueDelegation(rpc, done) {
      record(rpc);
      if (rpc.metadata.get('x-request-id')[0] === 'test-denied') {
        return done({ code: status.PERMISSION_DENIED, details: 'private information' });
      }
      done(null, { accessToken: 'test.delegation', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    },
  } satisfies Pick<AuthServiceServer, 'login' | 'verifyToken' | 'issueDelegation'>);
  server.addService(ModelServiceService, {
    listModels(rpc, done) {
      record(rpc);
      if (rpc.metadata.get('authorization')[0] === 'Bearer reader') {
        return done({ code: status.PERMISSION_DENIED, details: 'private information' });
      }
      done(null, { models: [model] });
    },
    saveModel(rpc, done) {
      record(rpc);
      done(null, { model });
    },
    setDefaultModel(rpc, done) {
      record(rpc);
      done(null, {});
    },
    deleteModel(rpc, done) {
      record(rpc);
      done(null, {});
    },
  } satisfies Pick<ModelServiceServer, 'listModels' | 'saveModel' | 'setDefaultModel' | 'deleteModel'>);
  server.addService(RegistryServiceService, {
    listResources(rpc, done) {
      record(rpc);
      if (onPending) {
        onPending(once(rpc, 'cancelled'));
        return;
      }
      done(null, { resources: [] });
    },
    getResourceSchemas(rpc, done) {
      const name = rpc.request.resource;
      const code = name === 'preview' ? status.FAILED_PRECONDITION : Number(name.slice(3));
      done({ code, details: name === 'preview' ? 'isolated schema preview failed' : 'private SQL error' });
    },
  } satisfies Pick<RegistryServiceServer, 'listResources' | 'getResourceSchemas'>);
  server.addService(ProposalServiceService, {
    approveAndApplyProposal(rpc, done) {
      record(rpc);
      approveCount += 1;
      done(null, { result: { resource: 'customers', newRevision: 1, status: 'applied' } });
    },
    getProposal(rpc, done) {
      record(rpc);
      done(null, {
        proposal: {
          proposalId: rpc.request.proposalId,
          status: 'pending',
          riskLevel: 'safe',
          dryRunSql: [],
          proposalJson: Buffer.from(JSON.stringify({
            proposalId: rpc.request.proposalId,
            resource: 'customers',
            baseRevision: 1,
            planHash: 'a'.repeat(64),
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            status: 'pending',
            riskLevel: 'safe',
            impact: '新增字段 channel',
            dryRunSqlPreview: ['ALTER TABLE "app_data"."customers" ADD COLUMN "channel" text'],
            diff: { data: [], view: [], action: [] },
          })),
          baseRevision: 1,
          planHash: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          diffJson: Buffer.from('{}'),
          impact: '新增字段 channel',
          resource: 'customers',
        },
      });
    },
  } satisfies Pick<ProposalServiceServer, 'approveAndApplyProposal' | 'getProposal'>);
  server.addService(CrudServiceService, {
    updateRecord(rpc, done) {
      record(rpc);
      done(null, { recordId: rpc.request.recordId, recordJson: Buffer.from('{}') });
    },
  } satisfies Pick<CrudServiceServer, 'updateRecord'>);
  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (err, port) =>
      err ? reject(err) : resolve(port));
  });
  core = new Client('127.0.0.1:' + port, credentials.createInsecure());
  app = createApp({ core, serviceKey, origin });
  const response = await post('/api/login', login);
  assert.equal(response.status, 200);
  cookie = response.headers.get('set-cookie')!.split(';')[0]!;
  csrf = sessionBody.parse(await response.json()).csrfToken;
});

after(() => {
  core.close();
  server.forceShutdown();
});

function post(path: string, value: unknown, headers: Record<string, string> = {}) {
  return app.request(path, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...headers },
    body: typeof value === 'string' ? value : JSON.stringify(value),
  });
}

test('login keeps the JWT in a host-only cookie and session refresh uses VerifyToken', async () => {
  const res = await post('/api/login', login, { cookie, authorization: 'Bearer forged' });
  const set = res.headers.get('set-cookie')!;
  assert.match(set, /^__Host-forma_session=/);
  for (const flag of ['HttpOnly', 'SameSite=Strict', 'Path=/', 'Secure', 'Expires=']) assert(set.includes(flag));
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert(!(await res.text()).includes(token));
  assert.deepEqual(calls.at(-1)!.metadata.get('authorization'), []);
  const current = await app.request('/api/session', { headers: { cookie } });
  assert.equal(sessionBody.parse(await current.json()).csrfToken, csrf);
  assert.deepEqual(calls.at(-1)!.request, { accessToken: token });
  assert.deepEqual(calls.at(-1)!.metadata.get('authorization'), []);
  const logout = await post('/api/logout', {}, { cookie, 'x-csrf-token': csrf });
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get('set-cookie')!, /Max-Age=0/);
});

test('exact origin, session and CSRF checks run before any upstream call', async () => {
  const count = calls.length;
  assert.throws(() => createApp({ core, serviceKey, origin: 'http://remote.example' }));
  const denied = await post('/api/login', login, { origin: origin + '.evil.test' });
  assert.equal(denied.status, 403);
  assert(!denied.headers.has('access-control-allow-origin'));
  assert.equal((await app.request('/api/login', { method: 'POST' })).status, 403);
  assert.equal((await app.request('/api/resources', { headers: { authorization: 'Bearer forged' } })).status, 401);
  assert.equal((await post('/api/proposals', {}, { cookie })).status, 403);
  assert.equal((await post('/api/proposals', {}, { cookie: cookie + 'x', 'x-csrf-token': csrf })).status, 403);
  const options = await app.request('/api/login', { method: 'OPTIONS', headers: { origin } });
  assert.equal(options.headers.get('access-control-allow-origin'), origin);
  assert.equal(options.headers.get('access-control-allow-credentials'), 'true');
  assert.equal(calls.length, count);
});

test('trusted service, session and bounded request ID replace caller-supplied identities', async () => {
  const headers = { cookie, authorization: 'Bearer forged', 'x-forma-service': 'ai',
    'x-forma-service-key': 'wrong', 'x-request-id': 'request_001' };
  const res = await app.request('/api/resources', { headers });
  assert.deepEqual(await res.json(), { resources: [] });
  const { metadata, request, deadline } = calls.at(-1)!;
  assert.deepEqual(request, { workspaceId: '' });
  assert.deepEqual(metadata.get('x-forma-service'), ['bff']);
  assert.deepEqual(metadata.get('x-forma-service-key'), [serviceKey]);
  assert.deepEqual(metadata.get('authorization'), ['Bearer ' + token]);
  assert.deepEqual(metadata.get('x-request-id'), [res.headers.get('x-request-id')]);
  assert.equal(res.headers.get('x-request-id'), 'request_001');
  assert(Number(deadline) <= Date.now() + 31_000);
  const generated = await app.request('/api/resources', { headers: { cookie, 'x-request-id': 'bad' } });
  assert.match(generated.headers.get('x-request-id')!, /^[a-f0-9-]{36}$/);
});

test('malformed, duplicate, oversized, identity and version inputs are rejected locally', async () => {
  const count = calls.length;
  const headers = { cookie, 'x-csrf-token': csrf };
  assert.equal((await post('/api/login', '{')).status, 400);
  assert.equal((await post('/api/login', login, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post('/api/login', ' '.repeat(1048577))).status, 413);
  assert.equal((await post('/api/login', { ...login, userId: 'u' })).status, 422);
  const path = '/api/resources/customers/records';
  const duplicate = '{"payload":{"name":"a","na\\u006de":"b"}}';
  assert.equal((await post(path, duplicate, headers)).status, 422);
  for (const bad of [{ payload: { row_version: 2 } }, { payload: {}, workspaceId: 'other' }]) {
    assert.equal((await post(path, bad, headers)).status, 422);
  }
  for (const query of ['page=1&page=2', 'pageSize=101', 'sortDir=desc', 'workspaceId=other', 'filters={}']) {
    assert.equal((await app.request(path + '?' + query, { headers })).status, 422);
  }
  assert.equal((await post('/api/proposals', {}, headers)).status, 422);
  const approve = '/api/proposals/ea8e5924-b05a-4341-9715-e0e6d3d34201/approve';
  const planHash = 'a'.repeat(64);
  const missing = await post(approve, { planHash }, headers);
  assert.equal(errorBody.parse(await missing.json()).fieldPath, 'baseRevision');
  assert.equal((await post(approve, { planHash, baseRevision: 0, proposalId: 'other' }, headers)).status, 422);
  assert.equal(calls.length, count);
  assert.equal((await post(approve, { planHash, baseRevision: 0 }, headers)).status, 200);
  assert.deepEqual(calls.at(-1)!.request, { planHash, baseRevision: 0, proposalId: approve.split('/')[3] });
});

test('record writes preserve numeric tokens and reject fractional row versions', async () => {
  const id = 'ea8e5924-b05a-4341-9715-e0e6d3d34201';
  const payload = '{"count":1.00000000000000001,"info":[{"value":"}"}]}';
  const patch = (version: string) => app.request('/api/resources/customers/records/' + id, {
    method: 'PATCH',
    headers: { origin, cookie, 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: '{"payload":' + payload + ',"expectedRowVersion":' + version + '}',
  });
  assert.equal((await patch('1.00000000000000001')).status, 422);
  assert.equal((await patch('1')).status, 200);
  const request = calls.at(-1)!.request as { payloadJson: Uint8Array; expectedRowVersion: string };
  assert.equal(Buffer.from(request.payloadJson).toString(), payload);
  assert.equal(request.expectedRowVersion, '1');
});

test('Core status mapping never echoes raw details', async () => {
  for (const [code, expected] of [
    [status.UNAUTHENTICATED, 401], [status.PERMISSION_DENIED, 403], [status.NOT_FOUND, 404],
    [status.ALREADY_EXISTS, 409], [status.ABORTED, 409], [status.FAILED_PRECONDITION, 409],
    [status.INVALID_ARGUMENT, 422], [status.RESOURCE_EXHAUSTED, 429], [status.UNAVAILABLE, 503],
    [status.DEADLINE_EXCEEDED, 504], [status.INTERNAL, 500],
  ] as const) {
    const res = await app.request('/api/resources/err' + code, { headers: { cookie } });
    assert.equal(res.status, expected);
    const error = errorBody.parse(await res.json());
    assert.equal(error.requestId, res.headers.get('x-request-id'));
    assert.equal(error.retryable, [429, 503, 504].includes(expected));
    assert.equal(error.fieldPath, '');
    assert(!JSON.stringify(error).includes('private SQL'));
  }
  const preview = await app.request('/api/resources/preview', { headers: { cookie } });
  assert.equal(preview.status, 422);
  assert.equal(errorBody.parse(await preview.json()).code, 'PREVIEW_FAILED');
});

test('model administration keeps keys write-only and versions explicit', async () => {
  const headers = { cookie, origin, 'x-csrf-token': csrf, 'content-type': 'application/json' };
  const path = '/api/models/' + configId;
  const list = await app.request('/api/models', { headers });
  assert.deepEqual(await list.json(), { models: [model] });
  assert.equal(list.headers.get('cache-control'), 'no-store');
  const input = { ...modelFields, apiKey: 'fixture-secret' };
  const saved = await post('/api/models', input, headers);
  assert.deepEqual(await saved.json(), { model });
  assert.deepEqual(calls.at(-1)!.request, { ...input, id: '', version: 0 });
  const edit = { ...modelFields, version: 1, enabled: false };
  const updated = await app.request(path, { method: 'PATCH', headers, body: JSON.stringify(edit) });
  assert.deepEqual(await updated.json(), { model });
  assert.deepEqual(calls.at(-1)!.request, { ...edit, id: configId, apiKey: '' });
  for (const id of [configId, '']) {
    const action = await post('/api/models/default', { id }, headers);
    assert.deepEqual(await action.json(), { ok: true });
    assert.deepEqual(calls.at(-1)!.request, { id });
  }
  const removed = await app.request(path, { method: 'DELETE', headers, body: '{"version":1}' });
  assert.deepEqual(await removed.json(), { ok: true });
  assert.deepEqual(calls.at(-1)!.request, { id: configId, version: 1 });
});

test('model validation rejects identity overrides and invalid credentials before Core', async () => {
  const reader = await app.request('/api/models', { headers: { cookie: '__Host-forma_session=reader' } });
  assert.equal(reader.status, 403);
  const count = calls.length;
  const headers = { cookie, 'x-csrf-token': csrf };
  const input = { ...modelFields, apiKey: 'fixture-secret' };
  assert.equal((await post('/api/models', input, { cookie })).status, 403);
  for (const override of [
    { workspaceId: 'other' }, { version: 1 }, { apiKey: '' }, { apiKey: 'bad key' },
    { maxRetries: 4 }, { timeoutSeconds: 121 }, { timeoutSeconds: 0 },
  ]) {
    const response = await post('/api/models', { ...input, ...override }, headers);
    assert.equal(response.status, 422);
    assert(!JSON.stringify(await response.json()).includes('fixture-secret'));
  }
  assert.equal((await post('/api/models/not-an-id/test', {}, headers)).status, 422);
  assert.equal((await post('/api/models/' + configId + '/test', input, headers)).status, 422);
  assert.equal(calls.length, count);
});

test('connection tests only forward a dedicated delegation and sanitize provider responses', async (t) => {
  const path = '/api/models/' + configId + '/test';
  const headers = { cookie, 'x-csrf-token': csrf, 'x-request-id': 'test-connect' };
  const requests: Parameters<typeof fetch>[] = [];
  let response = Response.json({ ok: true, details: 'private information' });
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    requests.push(args);
    return response;
  });
  assert.equal((await post(path, {}, { ...headers, 'x-request-id': 'test-denied' })).status, 403);
  assert.equal(requests.length, 0);
  assert.deepEqual(await (await post(path, {}, headers)).json(), { ok: true });
  assert.deepEqual(calls.at(-1)!.request, {
    scope: 'model_test', resource: '', actionId: '', expectedRevision: 0, filterHash: '',
  });
  const [url, init] = requests[0]!;
  assert.equal(String(url), 'http://localhost:8000/internal/ai/models/' + configId + '/test');
  assert.equal(init?.redirect, 'error');
  assert.equal(init?.method, 'POST');
  assert.deepEqual(init?.headers, { authorization: 'Bearer test.delegation', 'x-request-id': 'test-connect' });
  for (response of [Response.json({ ok: false, details: 'private' }), new Response('private', { status: 503 })]) {
    const failure = await post(path, {}, headers);
    assert.equal(failure.status, 503);
    const error = errorBody.parse(await failure.json());
    assert.equal(error.code, 'AI_UNAVAILABLE');
    assert(!error.message.includes('private'));
  }
});

test('connection tests honor client cancellation and BFF deadlines', { timeout: 4000 }, async (t) => {
  const short = createApp({ core, serviceKey, origin, timeoutMs: 500 });
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const signal = init.signal!;
    signals.push(signal);
    if (signals.length === 1) controller.abort();
    if (!signal.aborted) await once(signal, 'abort');
    signal.throwIfAborted();
  });
  const path = '/api/models/' + configId + '/test';
  const options = {
    method: 'POST', body: '{}',
    headers: { origin, cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
  };
  assert.equal((await app.request(path, { ...options, signal: controller.signal })).status, 408);
  assert.equal((await short.request(path, options)).status, 504);
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true]);
});

test('client disconnect cancels a pending gRPC request', { timeout: 3000 }, async () => {
  const abort = new AbortController();
  try {
    const pending = new Promise<{ cancelled: Promise<unknown> }>((resolve) => {
      onPending = (cancelled) => resolve({ cancelled });
    });
    const result = app.request('/api/resources', { headers: { cookie }, signal: abort.signal });
    const { cancelled } = await pending;
    abort.abort();
    assert.equal((await result).status, 408);
    await cancelled;
  } finally {
    onPending = undefined;
  }
});

test('synchronous xlsx export binds delegation digest, streams workbook, maps limit errors and cancels cleanly', async (t) => {
  const path = '/api/resources/customers/actions/export_excel/export';
  const headers = { cookie, 'x-csrf-token': csrf, 'x-request-id': 'exp-req-01' };
  const requests: Parameters<typeof fetch>[] = [];
  const xlsxType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  let nextResponse: () => Promise<Response> | Response = () => new Response(new Uint8Array([80, 75, 3, 4]), {
    status: 200,
    headers: {
      'content-type': xlsxType,
      'content-disposition': 'attachment; filename="customers-export_excel.xlsx"',
      'x-export-row-count': '2',
    },
  });
  t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    requests.push(args);
    return await nextResponse();
  });

  // Missing CSRF or invalid body rejected before Core.
  assert.equal((await post(path, { expectedRevision: 2 }, { cookie })).status, 403);
  assert.equal((await post(path, { expectedRevision: 0 }, headers)).status, 422);
  assert.equal((await post(path, { expectedRevision: 2, sortDir: 'asc' }, headers)).status, 422);
  assert.equal(requests.length, 0);

  // Core denial prevents any AI call.
  assert.equal((await post(path, { expectedRevision: 2 }, { ...headers, 'x-request-id': 'test-denied' })).status, 403);
  assert.equal(requests.length, 0);

  // Happy path: bound delegation + binary xlsx stream.
  const filters = '[{"field":"status","operator":"eq","value":"active"}]';
  const ok = await post(path, { expectedRevision: 2, filters, sortField: 'full_name', sortDir: 'asc' }, headers);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), xlsxType);
  assert.equal(ok.headers.get('x-export-row-count'), '2');
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), new Uint8Array([80, 75, 3, 4]));
  const delegation = calls.at(-1)!.request as {
    scope: string; resource: string; actionId: string; expectedRevision: number; filterHash: string;
  };
  assert.equal(delegation.scope, 'export');
  assert.equal(delegation.resource, 'customers');
  assert.equal(delegation.actionId, 'export_excel');
  assert.equal(delegation.expectedRevision, 2);
  assert.match(delegation.filterHash, /^[0-9a-f]{64}$/);
  assert.equal(String(requests[0]![0]), 'http://localhost:8000/internal/ai/exports/xlsx');

  // 5001-row limit error maps cleanly to 422 EXPORT_LIMIT_EXCEEDED.
  nextResponse = () => Response.json(
    { code: 'EXPORT_LIMIT_EXCEEDED', detail: 'limit' },
    { status: 422 },
  );
  const limited = await post(path, { expectedRevision: 2 }, headers);
  assert.equal(limited.status, 422);
  assert.equal(errorBody.parse(await limited.json()).code, 'EXPORT_LIMIT_EXCEEDED');

  // Client cancel propagates AbortSignal to AI export fetch.
  const controller = new AbortController();
  let observedAbort = false;
  nextResponse = async () => {
    const signal = requests.at(-1)![1]!.signal!;
    controller.abort();
    observedAbort = signal.aborted;
    signal.throwIfAborted();
    return new Response(null, { status: 200 });
  };
  const cancelled = await app.request(path, {
    method: 'POST',
    signal: controller.signal,
    headers: { origin, cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ expectedRevision: 2 }),
  });
  assert.equal(cancelled.status, 408);
  assert.equal(observedAbort, true);
});

test('Copilot SSE streams query cards and trusted proposals, replays without duplicate submission, and cancels upstream', async (t) => {
  const sid = '11111111-1111-4111-8111-111111111111';
  const pid = '22222222-2222-4222-8222-222222222222';
  const headers = { cookie, 'x-csrf-token': csrf };
  const aiCalls: Array<{ url: string; method?: string; body?: unknown; signal?: AbortSignal | null }> = [];
  let holdAbort = false;

  t.mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    aiCalls.push({ url, method: init?.method, body: parsedBody, signal: init?.signal });
    if (holdAbort && url.endsWith('/route')) {
      const sig = init!.signal!;
      if (!sig.aborted) await once(sig, 'abort');
      sig.throwIfAborted();
    }
    if (url.endsWith('/internal/ai/sessions')) {
      return Response.json({
        session_id: sid, status: 'open', expires_at: new Date(Date.now() + 600_000).toISOString(),
        last_seq: 0, last_resource: '',
      }, { status: 201 });
    }
    if (url.endsWith(`/internal/ai/sessions/${sid}/route`)) {
      const isChange = String(parsedBody?.question ?? '').includes('新增');
      return Response.json({
        session: {
          session_id: sid, status: 'open', expires_at: new Date(Date.now() + 600_000).toISOString(),
          last_seq: Number(parsedBody?.expected_seq ?? 0) + 2, last_resource: 'customers',
        },
        intent: isChange ? 'change' : 'query',
        resource: 'customers',
        revision: 1,
        message: isChange ? '已识别变更' : '已识别查询',
      });
    }
    if (url.endsWith(`/internal/ai/sessions/${sid}/query`)) {
      return Response.json({
        intent: 'query',
        resource: 'customers',
        revision: 1,
        attempts: 1,
        failures: [],
        visualization: 'metric',
        summary: '统计结果：人数 2。',
        table: { columns: [{ key: 'cnt', label: '人数', type: 'integer' }], rows: [{ cnt: 2 }], row_count: 1, truncated: false },
        metrics: [{ key: 'cnt', label: '人数', value: 2, type: 'integer' }],
        chart: null,
      });
    }
    if (url.endsWith(`/internal/ai/sessions/${sid}/generate`)) {
      return Response.json({
        intent: 'change',
        attempts: 1,
        failures: [],
        proposal_id: pid,
        resource: 'customers',
        status: 'pending',
        message: '提案已生成，请审批。',
      });
    }
    if (url.endsWith(`/internal/ai/sessions/${sid}/close`)) {
      return Response.json({
        session_id: sid, status: 'closed', expires_at: new Date(Date.now() + 600_000).toISOString(),
        last_seq: 4, last_resource: 'customers',
      });
    }
    return new Response('not found', { status: 404 });
  });

  // 1. Create session
  const created = await post('/api/copilot/sessions', {}, headers);
  assert.equal(created.status, 201);
  assert.equal((await created.json() as { sessionId: string }).sessionId, sid);

  // 2. Query SSE stream
  const qRes = await post(
    `/api/copilot/sessions/${sid}/messages`,
    { question: '客户总数是多少', expectedSeq: 0 },
    { ...headers, 'idempotency-key': 'turn-query-0001' },
  );
  assert.equal(qRes.status, 200);
  assert.equal(qRes.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(qRes.headers.get('x-accel-buffering'), 'no');
  const qText = await qRes.text();
  assert(qText.includes('event: status'));
  assert(qText.includes('event: answer'));
  assert(qText.includes('event: done'));

  // 3. Change SSE stream fetches authoritative Core proposal via human session (never auto-approves)
  const approvesBefore = approveCount;
  const cRes = await post(
    `/api/copilot/sessions/${sid}/messages`,
    { question: '给客户表新增字段 channel', expectedSeq: 2 },
    { ...headers, 'idempotency-key': 'turn-change-0001' },
  );
  assert.equal(cRes.status, 200);
  const cText = await cRes.text();
  assert(cText.includes('event: proposal'));
  assert(cText.includes(pid));
  assert.equal(approveCount, approvesBefore);

  // 4. Reconnect with same Idempotency-Key replays recorded SSE with ZERO extra AI calls
  const countBeforeReplay = aiCalls.length;
  const replay = await post(
    `/api/copilot/sessions/${sid}/messages`,
    { question: '给客户表新增字段 channel', expectedSeq: 2 },
    { ...headers, 'idempotency-key': 'turn-change-0001' },
  );
  assert.equal(replay.status, 200);
  assert((await replay.text()).includes(pid));
  assert.equal(aiCalls.length, countBeforeReplay);

  // Different question with same key returns 409 conflict
  const conflict = await post(
    `/api/copilot/sessions/${sid}/messages`,
    { question: '不同的问题', expectedSeq: 2 },
    { ...headers, 'idempotency-key': 'turn-change-0001' },
  );
  assert.equal(conflict.status, 409);

  // 5. Disconnect recovery: GET turn returns trusted proposal
  const lookup = await app.request(`/api/copilot/sessions/${sid}/turns/turn-change-0001`, {
    headers: { cookie },
  });
  assert.equal(lookup.status, 200);
  const recovered = await lookup.json() as { status: string; proposalId: string; proposal: { proposalId: string } };
  assert.equal(recovered.status, 'done');
  assert.equal(recovered.proposalId, pid);
  assert.equal(recovered.proposal.proposalId, pid);

  // 6. Client cancel aborts upstream AI fetch
  holdAbort = true;
  const controller = new AbortController();
  const pendingRes = await app.request(`/api/copilot/sessions/${sid}/messages`, {
    method: 'POST',
    signal: controller.signal,
    headers: {
      origin, cookie, 'x-csrf-token': csrf, 'content-type': 'application/json',
      'idempotency-key': 'turn-cancel-0001',
    },
    body: JSON.stringify({ question: '取消测试', expectedSeq: 4 }),
  });
  assert.equal(pendingRes.status, 200);
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await pendingRes.body?.cancel();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(aiCalls.at(-1)?.signal?.aborted, true);
});
