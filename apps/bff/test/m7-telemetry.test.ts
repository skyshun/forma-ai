import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { Client, credentials, Server, ServerCredentials } from '@grpc/grpc-js';
import { createApp } from '../src/app.js';
import { setBffTraceSink, type BffTraceRecord } from '../src/telemetry.js';
import {
  AuthServiceService,
  ProposalServiceService,
  type AuthServiceServer,
  type ProposalServiceServer,
} from '../src/gen/forma/v1/core.js';

const origin = 'https://app.example.test';
const serviceKey = 'cd'.repeat(32);
const sessionToken = 'signed.human.session.token.secret';
const delegationToken = 'signed.delegation.jwt.secret';
const secretQuestion = 'PRIVATE_CHAT_QUESTION_13800138000';
const secretAssistant = 'PRIVATE_ASSISTANT_TEXT_DO_NOT_LOG';
const configId = 'fc24cbd9-c92f-43fe-96f6-a27b62a2f33f';
const sessionId = '11111111-1111-4111-8111-111111111111';

let grpcServer: Server;
let core: Client;
let aiServer: http.Server;
let aiUrl: string;
let app: ReturnType<typeof createApp>;
let cookie: string;
let csrf: string;
const traces: BffTraceRecord[] = [];
let aiHandler: (req: http.IncomingMessage, res: http.ServerResponse) => void;

before(async () => {
  setBffTraceSink((rec) => traces.push(rec));
  grpcServer = new Server();
  grpcServer.addService(AuthServiceService, {
    login(_rpc, done) {
      done(null, { accessToken: sessionToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    },
    verifyToken(_rpc, done) {
      done(null, { valid: true, userId: 'u-m7', workspaceId: 'default', roles: ['admin'], permissions: [] });
    },
    issueDelegation(_rpc, done) {
      done(null, { accessToken: delegationToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    },
  } satisfies Pick<AuthServiceServer, 'login' | 'verifyToken' | 'issueDelegation'>);
  grpcServer.addService(ProposalServiceService, {
    getProposal(_rpc, done) {
      done(null, { proposal: undefined });
    },
  } satisfies Pick<ProposalServiceServer, 'getProposal'>);

  const port = await new Promise<number>((resolve, reject) => {
    grpcServer.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (err, bound) => {
      if (err) reject(err);
      else resolve(bound);
    });
  });
  core = new Client(`127.0.0.1:${port}`, credentials.createInsecure());

  aiHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  };
  aiServer = http.createServer((req, res) => aiHandler(req, res));
  await new Promise<void>((resolve) => aiServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = aiServer.address();
  assert(addr && typeof addr !== 'string');
  aiUrl = `http://127.0.0.1:${addr.port}`;

  app = createApp({ core, serviceKey, origin, aiUrl, timeoutMs: 5_000 });
  const loginRes = await app.request('/api/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.test', password: 'test-password' }),
  });
  assert.equal(loginRes.status, 200);
  cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  csrf = ((await loginRes.json()) as { csrfToken: string }).csrfToken;
});

after(async () => {
  setBffTraceSink(null);
  core.close();
  await new Promise<void>((resolve) => grpcServer.tryShutdown(() => resolve()));
  await new Promise<void>((resolve) => aiServer.close(() => resolve()));
});

function assertSanitized(records: BffTraceRecord[]) {
  const serialized = JSON.stringify(records);
  for (const forbidden of [secretQuestion, secretAssistant, sessionToken, delegationToken, csrf]) {
    assert.ok(!serialized.includes(forbidden), `Sensitive value leaked: ${forbidden}`);
  }
}

test('M7-01 BFF model_test emits sanitized bff_model_test trace', async () => {
  traces.length = 0;
  aiHandler = (req, res) => {
    assert.equal(req.headers['x-request-id'], 'm7-bff-probe-01');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  };
  const res = await app.request(`/api/models/${configId}/test`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      'X-Request-Id': 'm7-bff-probe-01',
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(res.status, 200);
  const rec = traces.find((t) => t.event === 'bff_model_test' && t.request_id === 'm7-bff-probe-01');
  assert(rec);
  assert.equal(rec.outcome, 'ok');
  assert.equal(rec.http_status, 200);
  assert.equal(typeof rec.delegation_ms, 'number');
  assert.equal(typeof rec.ai_call_ms, 'number');
  assert.equal(typeof rec.total_ms, 'number');
  assertSanitized(traces);
});

test('M7-01 BFF copilot turn emits stage, first_meaningful_sse_ms (excluding status), and sanitized turn trace', async () => {
  traces.length = 0;
  aiHandler = (req, res) => {
    assert.equal(req.headers['x-request-id'], 'm7-bff-clarify-01');
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        session: {
          session_id: sessionId,
          status: 'open',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          last_seq: 1,
          last_resource: '',
        },
        intent: 'clarify',
        resource: '',
        revision: 0,
        message: secretAssistant,
      }));
    }, 25);
  };

  const res = await app.request(`/api/copilot/sessions/${sessionId}/messages`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      'X-Request-Id': 'm7-bff-clarify-01',
      'Idempotency-Key': 'm7-turn-key-01',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ question: secretQuestion, expectedSeq: 0 }),
  });
  assert.equal(res.status, 200);
  await res.text();

  const stage = traces.find((t) => t.event === 'bff_stage' && t.stage === 'route' && t.request_id === 'm7-bff-clarify-01');
  const turn = traces.find((t) => t.event === 'bff_turn' && t.request_id === 'm7-bff-clarify-01');
  assert(stage);
  assert(turn);
  assert.equal(stage.outcome, 'ok');
  assert.equal(turn.outcome, 'done');
  assert.equal(turn.intent, 'clarify');
  assert.equal(turn.first_meaningful_event, 'text');
  assert.equal(typeof turn.first_meaningful_sse_ms, 'number');
  assert.ok((turn.first_meaningful_sse_ms as number) >= 15, 'first_meaningful_sse_ms must exclude initial status event');
  assert.equal(typeof turn.route_ms, 'number');
  assertSanitized(traces);
});

test('M7-01 BFF cancelled turn emits cancelled stage and turn trace', async () => {
  traces.length = 0;
  const releaseBox: { fn?: () => void } = {};
  aiHandler = (_req, res) => {
    releaseBox.fn = () => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      }
    };
  };

  const ac = new AbortController();
  const res = await app.request(`/api/copilot/sessions/${sessionId}/messages`, {
    method: 'POST',
    signal: ac.signal,
    headers: {
      Origin: origin,
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      'X-Request-Id': 'm7-bff-cancel-01',
      'Idempotency-Key': 'm7-turn-key-cancel-01',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ question: secretQuestion, expectedSeq: 0 }),
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  await reader.read(); // read initial meta/status events

  const cancelRes = await app.request(`/api/copilot/sessions/${sessionId}/turns/m7-turn-key-cancel-01/cancel`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(cancelRes.status, 200);
  while (!(await reader.read()).done) {
    // drain until stream closes on done/cancelled
  }
  releaseBox.fn?.();

  const turn = traces.find((t) => t.event === 'bff_turn' && t.request_id === 'm7-bff-cancel-01');
  assert(turn);
  assert.equal(turn.outcome, 'cancelled');
  assert.equal(turn.error_code, 'CANCELLED');
  assert.equal(turn.first_meaningful_sse_ms, null);
  assertSanitized(traces);
});
