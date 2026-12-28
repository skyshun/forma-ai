import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { Client, credentials, Server, ServerCredentials, status } from '@grpc/grpc-js';
import { createApp } from '../src/app.js';
import {
  AuthServiceService,
  ModelRoutingMode,
  ModelServiceService,
  type AuthServiceServer,
  type ModelRoutingPolicy,
  type ModelServiceServer,
} from '../src/gen/forma/v1/core.js';

const origin = 'http://127.0.0.1:3000';
const serviceKey = 'ab'.repeat(32);
const modelA = '11111111-1111-4111-8111-111111111111';
const modelB = '22222222-2222-4222-8222-222222222222';

let grpcServer: Server;
let core: Client;
let app: ReturnType<typeof createApp>;
let cookie: string;
let csrf: string;
let savedPolicy: ModelRoutingPolicy | undefined;

before(async () => {
  grpcServer = new Server();
  const authImpl: AuthServiceServer = {
    login(_call, cb) {
      cb(null, { accessToken: 'signed.human.session.m711', expiresAt: new Date(Date.now() + 300_000).toISOString() });
    },
    verifyToken(_call, cb) {
      cb(null, { valid: true, userId: 'u-admin', workspaceId: 'default', roles: ['admin'], permissions: ['sys:model:manage'] });
    },
    checkPermission(_call, cb) {
      cb(null, { allowed: true, reason: '' });
    },
    issueDelegation(_call, cb) {
      cb(null, { accessToken: 'del', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    },
  };
  const modelImpl: ModelServiceServer = {
    listModels(_c, cb) { cb(null, { models: [] }); },
    saveModel(_c, cb) { cb({ code: status.UNIMPLEMENTED, details: 'unused' } as never); },
    deleteModel(_c, cb) { cb({ code: status.UNIMPLEMENTED, details: 'unused' } as never); },
    setDefaultModel(_c, cb) { cb({ code: status.UNIMPLEMENTED, details: 'unused' } as never); },
    resolveModel(_c, cb) { cb({ code: status.UNIMPLEMENTED, details: 'unused' } as never); },
    reportModelTest(_c, cb) { cb({ code: status.UNIMPLEMENTED, details: 'unused' } as never); },
    getModelRoutingPolicy(_c, cb) {
      cb(null, {
        policy: savedPolicy ?? {
          mode: ModelRoutingMode.MODEL_ROUTING_MODE_DEFAULT_ONLY,
          routeModelId: '',
          queryModelId: '',
          generateModelId: '',
          repairModelId: '',
          pool: [],
          allowCrossProvider: false,
          version: 0,
        },
      });
    },
    saveModelRoutingPolicy(call, cb) {
      const p = call.request.policy;
      assert(p);
      savedPolicy = { ...p, version: (p.version ?? 0) + 1 };
      cb(null, { policy: savedPolicy });
    },
  };
  grpcServer.addService(AuthServiceService, authImpl);
  grpcServer.addService(ModelServiceService, modelImpl);
  const port = await new Promise<number>((resolve, reject) => {
    grpcServer.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (err, p) => (err ? reject(err) : resolve(p)));
  });
  core = new Client(`127.0.0.1:${port}`, credentials.createInsecure());
  app = createApp({ core, serviceKey, origin, aiUrl: 'http://127.0.0.1:8000', timeoutMs: 5000 });

  const loginRes = await app.request('/api/login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.test', password: 'secret' }),
  });
  assert.equal(loginRes.status, 200);
  cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  csrf = ((await loginRes.json()) as { csrfToken: string }).csrfToken;
});

after(() => {
  core?.close();
  grpcServer?.forceShutdown();
});

test('M7-11 BFF /api/models/routing-policy GET and PUT round-trip proto fields and reject invalid input', async () => {
  const getRes = await app.request('/api/models/routing-policy', {
    headers: { cookie },
  });
  assert.equal(getRes.status, 200);
  const getBody = (await getRes.json()) as { policy: Record<string, unknown>; runtime: Record<string, unknown> };
  assert.equal(getBody.policy.mode, 'default_only');
  assert.equal(getBody.policy.allowCrossProvider, false);
  assert.equal(getBody.runtime.effectiveScope, 'unknown');
  assert.equal(getBody.runtime.canaryEnabled, false);
  assert.equal(getBody.policy.version, 0);

  const putRes = await app.request('/api/models/routing-policy', {
    method: 'PUT',
    headers: { cookie, 'x-csrf-token': csrf, origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      mode: 'task_role',
      routeModelId: modelA,
      queryModelId: '',
      generateModelId: modelB,
      repairModelId: '',
      pool: [],
      allowCrossProvider: true,
      version: 0,
    }),
  });
  assert.equal(putRes.status, 200);
  const putBody = (await putRes.json()) as { policy: Record<string, unknown> };
  assert.equal(putBody.policy.mode, 'task_role');
  assert.equal(putBody.policy.routeModelId, modelA);
  assert.equal(putBody.policy.generateModelId, modelB);
  assert.equal(putBody.policy.allowCrossProvider, true);
  assert.equal(putBody.policy.version, 1);
  assert.equal(savedPolicy?.mode, ModelRoutingMode.MODEL_ROUTING_MODE_TASK_ROLE);

  // Reject out-of-range pool weight (must be 1..100).
  const badRes = await app.request('/api/models/routing-policy', {
    method: 'PUT',
    headers: { cookie, 'x-csrf-token': csrf, origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      mode: 'weighted_pool',
      pool: [{ modelConfigId: modelA, weight: 0 }, { modelConfigId: modelB, weight: 50 }],
      allowCrossProvider: false,
      version: 1,
    }),
  });
  assert.equal(badRes.status, 422);
});

test('R08: /api/models/routing-policy reports sanitized runtime effectiveScope across python, canary, go_full, and rollback/unknown', async () => {
  let reportedMode: 'python' | 'go' | 'down' = 'python';
  const healthSrv = http.createServer((req, res) => {
    if (req.url === '/healthz' && reportedMode !== 'down') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', model_gateway: reportedMode }));
      return;
    }
    res.writeHead(503);
    res.end();
  });
  await new Promise<void>((resolve) => healthSrv.listen(0, '127.0.0.1', resolve));
  const addr = healthSrv.address();
  assert(addr && typeof addr === 'object');
  const primaryUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Python compatibility mode (no canary)
    const pyApp = createApp({ core, serviceKey, origin, aiUrl: primaryUrl, timeoutMs: 5000 });
    const r1 = await (await pyApp.request('/api/models/routing-policy', { headers: { cookie } })).json() as { runtime: Record<string, unknown> };
    assert.equal(r1.runtime.primaryGateway, 'python');
    assert.equal(r1.runtime.effectiveScope, 'python_only');
    assert.equal(r1.runtime.canaryEnabled, false);

    // 2. Dual-lane canary mode (primary python + canary Go)
    const canaryApp = createApp({
      core,
      serviceKey,
      origin,
      aiUrl: primaryUrl,
      aiCanary: {
        canaryUrl: 'http://127.0.0.1:18001',
        canaryUserIds: ['u-1', 'u-2'],
        canaryPercent: 25,
      },
      timeoutMs: 5000,
    });
    const r2 = await (await canaryApp.request('/api/models/routing-policy', { headers: { cookie } })).json() as { runtime: Record<string, unknown> };
    assert.equal(r2.runtime.primaryGateway, 'python');
    assert.equal(r2.runtime.effectiveScope, 'go_canary');
    assert.equal(r2.runtime.canaryPercent, 25);
    assert.equal(r2.runtime.canaryAllowlistCount, 2);
    assert.ok(!JSON.stringify(r2.runtime).includes('18001'), 'internal canary URL must never leak');

    // 3. Full Go gateway cutover
    reportedMode = 'go';
    const r3 = await (await pyApp.request('/api/models/routing-policy', { headers: { cookie } })).json() as { runtime: Record<string, unknown> };
    assert.equal(r3.runtime.primaryGateway, 'go');
    assert.equal(r3.runtime.effectiveScope, 'go_full');

    // 4. Rollback to Python
    reportedMode = 'python';
    const r4 = await (await pyApp.request('/api/models/routing-policy', { headers: { cookie } })).json() as { runtime: Record<string, unknown> };
    assert.equal(r4.runtime.effectiveScope, 'python_only');

    // 5. Unreachable AI orchestrator -> unknown (never claims active)
    reportedMode = 'down';
    const r5 = await (await pyApp.request('/api/models/routing-policy', { headers: { cookie } })).json() as { runtime: Record<string, unknown> };
    assert.equal(r5.runtime.primaryGateway, 'unknown');
    assert.equal(r5.runtime.effectiveScope, 'unknown');
  } finally {
    await new Promise<void>((resolve) => healthSrv.close(() => resolve()));
  }
});
