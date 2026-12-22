import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { once } from 'node:events';
import { z } from 'zod';
import {
  Client, credentials, Server, ServerCredentials, status, type Metadata,
} from '@grpc/grpc-js';
import { createApp } from '../src/app.js';
import {
  AuthServiceService, CrudServiceService, ProposalServiceService, RegistryServiceService,
  type CrudServiceServer,
  type AuthServiceServer, type RegistryServiceServer, type ProposalServiceServer,
} from '../src/gen/forma/v1/core.js';

const origin = 'https://app.example.test';
const serviceKey = 'ab'.repeat(32);
const token = 'signed.access.token';
const login = { email: 'admin@example.test', password: 'test-password' };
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
  } satisfies Pick<AuthServiceServer, 'login' | 'verifyToken'>);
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
      done(null, { result: { resource: 'customers', newRevision: 1, status: 'applied' } });
    },
  } satisfies Pick<ProposalServiceServer, 'approveAndApplyProposal'>);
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
