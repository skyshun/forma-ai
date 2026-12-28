import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { Client, credentials, Server, ServerCredentials } from '@grpc/grpc-js';
import { createApp } from '../src/app.js';
import { createAiUpstreamRouter, stableUserBucket } from '../src/canary.js';
import { AuthServiceService, type AuthServiceServer } from '../src/gen/forma/v1/core.js';

test('M7 canary router pins isolated allowlist accounts and deterministic stable user buckets', () => {
  const off = createAiUpstreamRouter('http://primary:8000', { canaryUrl: '', canaryUserIds: ['u-iso'], canaryPercent: 100 });
  assert.equal(off.hasCanary, false);
  assert.deepEqual(off.resolve('u-iso'), { url: 'http://primary:8000', lane: 'primary', reason: 'default_primary' });

  const stage1 = createAiUpstreamRouter('http://primary:8000', {
    canaryUrl: 'http://canary:8001',
    canaryUserIds: ['u-iso-1', 'u-iso-2'],
    canaryPercent: 0,
  });
  assert.equal(stage1.hasCanary, true);
  assert.deepEqual(stage1.resolve('u-iso-1'), { url: 'http://canary:8001', lane: 'canary', reason: 'canary_user_allowlist' });
  assert.deepEqual(stage1.resolve('u-regular'), { url: 'http://primary:8000', lane: 'primary', reason: 'default_primary' });

  // Stable deterministic hashing across repeated evaluations and monotonic expansion 0% -> 50% -> 100%.
  const stage2 = createAiUpstreamRouter('http://primary:8000', {
    canaryUrl: 'http://canary:8001',
    canaryPercent: 50,
  });
  let canaryCount = 0;
  for (let i = 0; i < 100; i++) {
    const uid = `user-${i}`;
    const first = stage2.resolve(uid);
    const second = stage2.resolve(uid);
    assert.deepEqual(first, second, 'user bucket must be deterministic across turns');
    assert.equal(first.lane === 'canary', stableUserBucket(uid) < 50);
    if (first.lane === 'canary') canaryCount += 1;
  }
  assert.ok(canaryCount >= 35 && canaryCount <= 65, `expected ~50% canary split, got ${canaryCount}%`);

  const stage3 = createAiUpstreamRouter('http://primary:8000', { canaryUrl: 'http://canary:8001', canaryPercent: 100 });
  assert.equal(stage3.resolve('any-user').lane, 'canary');
});

let grpcServer: Server;
let core: Client;
let primarySrv: http.Server;
let canarySrv: http.Server;
let primaryHits = 0;
let canaryHits = 0;
let activeUser = 'u-control';

before(async () => {
  grpcServer = new Server();
  const authImpl: AuthServiceServer = {
    login(_c, cb) {
      cb(null, { accessToken: 'tok.' + activeUser, expiresAt: new Date(Date.now() + 300_000).toISOString() });
    },
    verifyToken(call, cb) {
      const uid = call.request.accessToken.replace(/^tok\./, '') || 'u-control';
      cb(null, { valid: true, userId: uid, workspaceId: 'default', roles: ['admin'], permissions: ['sys:model:manage'] });
    },
    checkPermission(_c, cb) { cb(null, { allowed: true, reason: '' }); },
    issueDelegation(_c, cb) {
      cb(null, { accessToken: 'del-tok', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    },
  };
  grpcServer.addService(AuthServiceService, authImpl);
  const gPort = await new Promise<number>((resolve, reject) => {
    grpcServer.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (err, p) => (err ? reject(err) : resolve(p)));
  });
  core = new Client(`127.0.0.1:${gPort}`, credentials.createInsecure());

  const makeAiStub = (onHit: () => void) => http.createServer((req, res) => {
    onHit();
    if (req.url?.endsWith('/test')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url?.endsWith('/route')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        intent: 'clarify',
        resource: '',
        revision: 0,
        message: 'ok',
        session: { session_id: '77777777-7777-4777-8777-777777777777', status: 'active', expires_at: '', last_seq: 2, last_resource: '' },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  primarySrv = makeAiStub(() => { primaryHits += 1; });
  canarySrv = makeAiStub(() => { canaryHits += 1; });
  await Promise.all([
    new Promise<void>((r) => primarySrv.listen(0, '127.0.0.1', () => r())),
    new Promise<void>((r) => canarySrv.listen(0, '127.0.0.1', () => r())),
  ]);
});

after(() => {
  core?.close();
  grpcServer?.forceShutdown();
  primarySrv?.close();
  canarySrv?.close();
});

test('M7 BFF routes isolated canary account exclusively to canary pool with zero dual-send', async () => {
  const origin = 'http://127.0.0.1:3000';
  const pAddr = primarySrv.address();
  const cAddr = canarySrv.address();
  assert(pAddr && typeof pAddr !== 'string' && cAddr && typeof cAddr !== 'string');
  const app = createApp({
    core,
    serviceKey: 'ab'.repeat(32),
    origin,
    aiUrl: `http://127.0.0.1:${pAddr.port}`,
    aiCanary: {
      canaryUrl: `http://127.0.0.1:${cAddr.port}`,
      canaryUserIds: ['u-isolated-canary'],
      canaryPercent: 0,
    },
    timeoutMs: 5000,
    streamText: false,
  });

  async function loginAs(uid: string) {
    activeUser = uid;
    const r = await app.request('/api/login', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ email: `${uid}@example.test`, password: 'secret' }),
    });
    assert.equal(r.status, 200);
    const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]!;
    const { csrfToken } = (await r.json()) as { csrfToken: string };
    return { cookie, origin, 'x-csrf-token': csrfToken, 'content-type': 'application/json' };
  }

  const hCanary = await loginAs('u-isolated-canary');
  const hControl = await loginAs('u-control');
  primaryHits = 0;
  canaryHits = 0;

  // 1. Isolated canary user -> model_test & copilot turn hit ONLY canary pool (0 dual-send to primary!)
  const t1 = await app.request('/api/models/11111111-1111-4111-8111-111111111111/test', {
    method: 'POST', headers: hCanary, body: '{}',
  });
  assert.equal(t1.status, 200);
  const m1 = await app.request('/api/copilot/sessions/77777777-7777-4777-8777-777777777777/messages', {
    method: 'POST',
    headers: { ...hCanary, 'idempotency-key': 'turn-canary-1' },
    body: JSON.stringify({ question: '帮我看看', expectedSeq: 0, ephemeral: true }),
  });
  assert.equal(m1.status, 200);
  await m1.text();
  assert.equal(canaryHits, 2);
  assert.equal(primaryHits, 0);

  // 2. Regular control user -> hits ONLY primary pool (0 calls to canary!)
  const t2 = await app.request('/api/models/11111111-1111-4111-8111-111111111111/test', {
    method: 'POST', headers: hControl, body: '{}',
  });
  assert.equal(t2.status, 200);
  const m2 = await app.request('/api/copilot/sessions/77777777-7777-4777-8777-777777777777/messages', {
    method: 'POST',
    headers: { ...hControl, 'idempotency-key': 'turn-control-1' },
    body: JSON.stringify({ question: '帮我看看', expectedSeq: 0, ephemeral: true }),
  });
  assert.equal(m2.status, 200);
  await m2.text();
  assert.equal(primaryHits, 2);
  assert.equal(canaryHits, 2);
});
