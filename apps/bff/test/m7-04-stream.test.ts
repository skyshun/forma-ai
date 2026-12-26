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
const serviceKey = 'ef'.repeat(32);
const sessionToken = 'signed.human.session.m704';
const delegationToken = 'signed.delegation.m704';
const sessionId = '44444444-4444-4444-8444-444444444444';

let grpcServer: Server;
let core: Client;
let aiServer: http.Server;
let aiUrl: string;
let app: ReturnType<typeof createApp>;
let cookie: string;
let csrf: string;
const traces: BffTraceRecord[] = [];
let aiRequests = 0;
let aiHandler: (req: http.IncomingMessage, res: http.ServerResponse) => void;

function parseSseBlocks(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
  const out: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let ev = '';
    let data = '';
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (ev && data) out.push({ event: ev, data: JSON.parse(data) as Record<string, unknown> });
  }
  return out;
}

before(async () => {
  setBffTraceSink((rec) => traces.push(rec));
  grpcServer = new Server();
  grpcServer.addService(AuthServiceService, {
    login(_rpc, done) {
      done(null, { accessToken: sessionToken, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    },
    verifyToken(_rpc, done) {
      done(null, { valid: true, userId: 'u-m704', workspaceId: 'default', roles: ['admin'], permissions: [] });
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
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end();
  };
  aiServer = http.createServer((req, res) => {
    aiRequests += 1;
    aiHandler(req, res);
  });
  await new Promise<void>((resolve) => aiServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = aiServer.address();
  assert(addr && typeof addr !== 'string');
  aiUrl = `http://127.0.0.1:${addr.port}`;

  app = createApp({ core, serviceKey, origin, aiUrl, timeoutMs: 5_000, streamText: true });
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

test('G05 BFF streams text_delta before completion, records first_meaningful_sse_ms, and replays idempotently', async () => {
  traces.length = 0;
  aiRequests = 0;
  aiHandler = (req, res) => {
    assert.equal(req.url, `/internal/ai/sessions/${sessionId}/route/stream`);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    setTimeout(() => {
      res.write('event: text_delta\ndata: {"seq":1,"delta":"首段澄清："}\n\n');
    }, 25);
    setTimeout(() => {
      res.write('event: text_delta\ndata: {"seq":2,"delta":"请指定目标表。"}\n\n');
      res.write(
        `event: result\ndata: ${JSON.stringify({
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
          message: '首段澄清：请指定目标表。',
        })}\n\n`,
      );
      res.end();
    }, 95);
  };

  const res = await app.request(`/api/copilot/sessions/${sessionId}/messages`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      'X-Request-Id': 'm704-bff-stream-01',
      'Idempotency-Key': 'm704-turn-stream-01',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ question: '帮我看看', expectedSeq: 0 }),
  });
  assert.equal(res.status, 200);
  const events = parseSseBlocks(await res.text());
  const deltas = events.filter((e) => e.event === 'text_delta');
  assert.equal(deltas.length, 2);
  assert.equal(deltas[0]!.data.delta, '首段澄清：');
  assert.equal(deltas[1]!.data.delta, '请指定目标表。');
  const dones = events.filter((e) => e.event === 'done');
  assert.equal(dones.length, 1);
  assert.equal(dones[0]!.data.status, 'done');

  const turn = traces.find((t) => t.event === 'bff_turn' && t.request_id === 'm704-bff-stream-01');
  assert(turn);
  assert.equal(turn.first_meaningful_event, 'text_delta');
  assert.ok((turn.first_meaningful_sse_ms as number) >= 15);
  assert.ok((turn.first_meaningful_sse_ms as number) < (turn.total_ms as number) - 30);

  // Reconnect with same Idempotency-Key must replay with 0 extra upstream AI calls
  const replayRes = await app.request(`/api/copilot/sessions/${sessionId}/messages`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      'X-Request-Id': 'm704-bff-stream-02',
      'Idempotency-Key': 'm704-turn-stream-01',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ question: '帮我看看', expectedSeq: 0 }),
  });
  assert.equal(replayRes.status, 200);
  await replayRes.text();
  assert.equal(aiRequests, 1);
});

test('G05 BFF cancel after first text_delta aborts upstream and yields single cancelled terminal state', async () => {
  traces.length = 0;
  let upstreamClosed!: () => void;
  const upstreamClosedPromise = new Promise<void>((resolve) => {
    upstreamClosed = resolve;
  });
  aiHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: text_delta\ndata: {"seq":1,"delta":"已输出首段"}\n\n');
    res.on('close', () => {
      upstreamClosed();
      if (!res.writableEnded) res.end();
    });
  };

  const res = await app.request(`/api/copilot/sessions/${sessionId}/messages`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      'X-Request-Id': 'm704-bff-cancel-after',
      'Idempotency-Key': 'm704-turn-cancel-after',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ question: '长回答', expectedSeq: 0 }),
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let acc = '';
  while (!acc.includes('event: text_delta')) {
    const { done, value } = await reader.read();
    if (done) break;
    acc += decoder.decode(value, { stream: true });
  }

  const cancelRes = await app.request(`/api/copilot/sessions/${sessionId}/turns/m704-turn-cancel-after/cancel`, {
    method: 'POST',
    headers: { Origin: origin, Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(cancelRes.status, 200);
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    acc += decoder.decode(value, { stream: true });
  }
  const events = parseSseBlocks(acc);
  assert.equal(events.filter((e) => e.event === 'text_delta').length, 1);
  const dones = events.filter((e) => e.event === 'done');
  assert.equal(dones.length, 1);
  assert.equal(dones[0]!.data.status, 'cancelled');
  await Promise.race([
    upstreamClosedPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('upstream stream was not closed on cancel')), 1500)),
  ]);

  const turn = traces.find((t) => t.event === 'bff_turn' && t.request_id === 'm704-bff-cancel-after');
  assert(turn);
  assert.equal(turn.outcome, 'cancelled');
  assert.equal(turn.first_meaningful_event, 'text_delta');
});
