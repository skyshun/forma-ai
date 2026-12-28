import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { Client, credentials, Server, ServerCredentials } from '@grpc/grpc-js';
import { createApp } from '../src/app.js';
import {
  AuthServiceService,
  type AuthServiceServer,
} from '../src/gen/forma/v1/core.js';

const origin = 'https://app.example.test';
const serviceKey = 'ab'.repeat(32);
const sessionToken = 'signed.human.session.m708';
const delegationToken = 'signed.delegation.m708';
const sessionId = '77777777-7777-4777-8777-777777777777';

let grpcServer: Server;
let core: Client;
let aiServer: http.Server;
let aiUrl: string;
let app: ReturnType<typeof createApp>;
let cookie: string;
let csrf: string;
const seenHeaders: Record<string, http.IncomingHttpHeaders> = {};

before(async () => {
  grpcServer = new Server();
  const authImpl: AuthServiceServer = {
    login(_call, cb) {
      cb(null, {
        accessToken: sessionToken,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
    },
    verifyToken(_call, cb) {
      cb(null, {
        valid: true,
        userId: 'u-m708',
        workspaceId: 'default',
        roles: ['member'],
        permissions: ['app:customers:read', 'app:customers:ai_query'],
      });
    },
    checkPermission(_call, cb) {
      cb(null, { allowed: true, reason: '' });
    },
    issueDelegation(_call, cb) {
      cb(null, {
        accessToken: delegationToken,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    },
  };
  grpcServer.addService(AuthServiceService, authImpl);
  const port = await new Promise<number>((resolve, reject) => {
    grpcServer.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (err, p) => {
      if (err) reject(err);
      else resolve(p);
    });
  });
  core = new Client(`127.0.0.1:${port}`, credentials.createInsecure());

  aiServer = http.createServer((req, res) => {
    const url = req.url ?? '';
    seenHeaders[url] = { ...req.headers };
    if (url.endsWith('/route')) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: '模型请求过于频繁，请稍后重试' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => aiServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = aiServer.address();
  assert(addr && typeof addr !== 'string');
  aiUrl = `http://127.0.0.1:${addr.port}`;

  app = createApp({ core, serviceKey, origin, aiUrl, timeoutMs: 15_000, streamText: false });
  const loginRes = await app.request('/api/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'member@example.test', password: 'test-password' }),
  });
  assert.equal(loginRes.status, 200);
  cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  csrf = ((await loginRes.json()) as { csrfToken: string }).csrfToken;
});

after(async () => {
  core.close();
  await new Promise<void>((resolve) => grpcServer.tryShutdown(() => resolve()));
  await new Promise<void>((resolve) => aiServer.close(() => resolve()));
});

test('M7-08 BFF propagates x-turn-deadline-ms & x-turn-key and surfaces HTTP 429 as RATE_LIMITED', async () => {
  const res = await app.request(`/api/copilot/sessions/${sessionId}/messages`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'x-csrf-token': csrf,
      'content-type': 'application/json',
      'idempotency-key': 'turn-m708-rate-01',
    },
    body: JSON.stringify({ question: '查客户', expectedSeq: 0, ephemeral: true }),
  });
  assert.equal(res.status, 200);
  const sseText = await res.text();
  assert.ok(sseText.includes('"code":"RATE_LIMITED"'), `expected RATE_LIMITED in SSE, got:\n${sseText}`);
  assert.ok(sseText.includes('"status":"error"'), 'expected terminal done(error) event');

  const routeHeaders = seenHeaders[`/internal/ai/sessions/${sessionId}/route`];
  assert.ok(routeHeaders, 'expected /route call');
  assert.equal(routeHeaders['x-turn-key'], 'turn-m708-rate-01');
  const dlMs = Number(routeHeaders['x-turn-deadline-ms']);
  assert.ok(Number.isFinite(dlMs) && dlMs >= 1000 && dlMs <= 16_000, `unexpected x-turn-deadline-ms: ${routeHeaders['x-turn-deadline-ms']}`);
});
