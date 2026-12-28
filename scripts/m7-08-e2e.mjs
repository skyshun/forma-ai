// M7-08 End-to-End Verification for Go Model Gateway Adapter (G04–G10).
// Runs real disposable Postgres/Preview-Postgres/Redis + Go Core (with
// CORE_AI_GATEWAY_KEY and CORE_DISABLE_LEGACY_MODEL_RESOLVE=1) + Python AI
// (AI_MODEL_GATEWAY=go, NO CORE_AI_KEY) + Node BFF + SSE model stub.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const isWin = process.platform === 'win32';
const pythonBin = join(root, 'services/ai-orchestrator/.venv', isWin ? 'Scripts/python.exe' : 'bin/python');
const coreBin = join(root, 'tmp', isWin ? 'm7-08-core.exe' : 'm7-08-core');
const outDir = join(root, 'examples/demos/m7-baseline');

const SECRET_API_KEY = 'sk-m708-go-gateway-secret-key';

async function freePort() {
  const srv = createNetServer().listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const port = srv.address().port;
  srv.close();
  return port;
}

async function waitHttp(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const project = 'forma-m7-08-' + randomBytes(5).toString('hex');
const [pgPort, previewPort, redisPort, coreHttpPort, coreGrpcPort, aiPort, bffPort, stubPort] =
  await Promise.all(Array.from({ length: 8 }, () => freePort()));

const pgPass = randomBytes(16).toString('hex');
const pgCorePass = randomBytes(16).toString('hex');
const pgRoPass = randomBytes(16).toString('hex');
const previewAdminPass = randomBytes(16).toString('hex');
const previewPass = randomBytes(16).toString('hex');
const coreBffKey = randomBytes(32).toString('hex');
const coreAiGatewayKey = randomBytes(32).toString('hex');
const jwtSeed = randomBytes(32).toString('hex');
const modelKey = randomBytes(32).toString('hex');
const adminPassword = 'M708AdminPass!' + randomBytes(6).toString('hex');
const adminEmail = 'm7-08@example.test';

const composeEnv = {
  ...process.env,
  COMPOSE_DISABLE_ENV_FILE: '1',
  COMPOSE_PROFILES: 'preview',
  POSTGRES_PORT: String(pgPort),
  PREVIEW_PORT: String(previewPort),
  REDIS_PORT: String(redisPort),
  POSTGRES_USER: 'forma_admin',
  POSTGRES_DB: 'forma',
  POSTGRES_PASSWORD: pgPass,
  POSTGRES_CORE_PASSWORD: pgCorePass,
  POSTGRES_READONLY_PASSWORD: pgRoPass,
  PREVIEW_ADMIN_PASSWORD: previewAdminPass,
  PREVIEW_PASSWORD: previewPass,
};

function compose(args) {
  return execFileSync(
    'docker',
    ['compose', '-p', project, '-f', 'deploy/docker-compose.yml', '--profile', 'preview', ...args],
    { cwd: root, env: composeEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

let stubCalls = 0;
let queryPlanAttempt = 0;
let stubAuthMatched = 0;
let cancelAbortedUpstream = false;

const modelStub = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const authHeader = req.headers.authorization ?? '';
  if (authHeader === `Bearer ${SECRET_API_KEY}`) stubAuthMatched += 1;

  const isStream = Boolean(parsed.stream);
  const sys = String(parsed.messages?.[0]?.content ?? '');
  const usr = String(parsed.messages?.[1]?.content ?? '');
  stubCalls += 1;

  // 1. Fixed probe from Go ModelGatewayService.ProbeModel
  if (sys === 'Respond with OK only.' && usr === 'ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      }),
    );
    return;
  }

  let usrObj = {};
  try {
    usrObj = JSON.parse(usr);
  } catch {
    usrObj = {};
  }
  const question = String(usrObj.question ?? '');

  if (question.includes('慢响应首段后取消')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    let closed = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        closed = true;
        cancelAbortedUpstream = true;
      }
    });
    await new Promise((r) => setTimeout(r, 40));
    if (closed) return;
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '{"intent":"clarify","resource":"","reply":"Go网关首段已送达，' } }] })}\n\n`);
    await new Promise((r) => setTimeout(r, 2500));
    if (closed) return;
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '不应送达的尾段。"}' }, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  let replyContent = '';
  let chunk1 = '';
  let chunk2 = '';
  if (sys.includes('对话理解与路由大脑')) {
    if (question.includes('帮我看看')) {
      chunk1 = '{"intent":"clarify","resource":"","reply":"请指定要查询的表，';
      chunk2 = '例如客户表。"}';
      replyContent = chunk1 + chunk2;
    } else if (question.includes('按客户状态统计人数')) {
      replyContent = JSON.stringify({ intent: 'query', resource: 'customers', reply: '' });
    } else if (question.includes('导出 Excel 按钮')) {
      replyContent = JSON.stringify({ intent: 'change', resource: 'customers', reply: '' });
    } else {
      replyContent = JSON.stringify({ intent: 'clarify', resource: '', reply: '请补充说明。' });
    }
  } else if (sys.includes('单表只读统计规划助手')) {
    queryPlanAttempt += 1;
    if (queryPlanAttempt === 1) {
      // Force 1 semantic repair round (Go will receive MODEL_TASK_TYPE_REPAIR on attempt 2!)
      replyContent = JSON.stringify({
        groupBy: ['nonexistent_column_trigger_repair'],
        metrics: [{ op: 'count', field: '*', alias: 'customer_count', label: '人数' }],
      });
    } else {
      replyContent = JSON.stringify({
        groupBy: ['status'],
        metrics: [{ op: 'count', field: '*', alias: 'customer_count', label: '人数' }],
        sort: [{ field: 'customer_count', direction: 'desc' }],
        limit: 100,
      });
    }
  } else {
    // Generation proposal: mount export action on customers
    replyContent = JSON.stringify([
      {
        op: 'mount_action',
        action: {
          id: 'export_customers_go_gw',
          label: '导出 Excel',
          scope: 'toolbar',
          variant: 'outline',
          icon: 'file-spreadsheet',
          permission: 'app:customers:export',
          handler: { kind: 'builtin_export', format: 'xlsx' },
          enabled: true,
        },
      },
    ]);
  }

  if (isStream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    await new Promise((r) => setTimeout(r, 80));
    if (chunk1) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk1 } }] })}\n\n`);
      await new Promise((r) => setTimeout(r, 180));
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk2 }, finish_reason: 'stop' }] })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: replyContent }, finish_reason: 'stop' }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: replyContent } }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      }),
    );
  }
});

const persistentProcs = [];
const allLogs = [];

function spawnLogged(name, bin, args, opts) {
  const proc = spawn(bin, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => allLogs.push(`[${name}:out] ${d.toString('utf8')}`));
  proc.stderr.on('data', (d) => allLogs.push(`[${name}:err] ${d.toString('utf8')}`));
  persistentProcs.push(proc);
  return proc;
}

async function readSse(res) {
  const started = performance.now();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const events = [];
  let firstMeaningfulMs = null;
  let firstMeaningfulEvent = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const blocks = buf.split(/\r?\n\r?\n/);
    buf = blocks.pop() ?? '';
    for (const b of blocks) {
      let ev = '';
      let data = '';
      for (const line of b.split(/\r?\n/)) {
        if (line.startsWith('event:')) ev = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (!ev || !data) continue;
      const elapsed = Number((performance.now() - started).toFixed(1));
      if (firstMeaningfulMs === null && ['text_delta', 'text', 'answer', 'proposal'].includes(ev)) {
        firstMeaningfulMs = elapsed;
        firstMeaningfulEvent = ev;
      }
      events.push({ event: ev, data: JSON.parse(data), elapsedMs: elapsed });
    }
  }
  return { events, firstMeaningfulMs, firstMeaningfulEvent, totalMs: Number((performance.now() - started).toFixed(1)) };
}

try {
  mkdirSync(join(root, 'tmp'), { recursive: true });
  mkdirSync(outDir, { recursive: true });
  await new Promise((r) => modelStub.listen(stubPort, '127.0.0.1', r));

  // Build BFF & Core binary
  execFileSync(isWin ? 'pnpm.cmd' : 'pnpm', ['--filter', '@forma-ai/bff', 'build'], { cwd: root, stdio: 'inherit', shell: isWin });
  execFileSync('go', ['build', '-mod=readonly', '-o', coreBin, './cmd/server'], {
    cwd: join(root, 'services/core-engine'),
    stdio: 'inherit',
  });

  // Start disposable Postgres, Preview-Postgres, Redis
  compose(['up', '-d', 'postgres', 'preview-postgres', 'redis']);
  for (let i = 0; i < 60; i++) {
    try {
      compose(['exec', '-T', 'postgres', 'pg_isready', '-U', 'forma_admin', '-d', 'forma']);
      compose(['exec', '-T', 'preview-postgres', 'pg_isready', '-U', 'forma_preview_admin', '-d', 'forma_preview']);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  const coreEnv = {
    ...process.env,
    CORE_HTTP_PORT: String(coreHttpPort),
    CORE_GRPC_PORT: String(coreGrpcPort),
    CORE_GRPC_HOST: '127.0.0.1',
    CORE_MIGRATION_DATABASE_URL: `postgres://forma_admin:${pgPass}@127.0.0.1:${pgPort}/forma?sslmode=disable`,
    CORE_DATABASE_URL: `postgres://forma_core:${pgCorePass}@127.0.0.1:${pgPort}/forma?sslmode=disable`,
    CORE_READONLY_DATABASE_URL: `postgres://forma_readonly:${pgRoPass}@127.0.0.1:${pgPort}/forma?sslmode=disable`,
    CORE_PREVIEW_DATABASE_URL: `postgres://forma_preview:${previewPass}@127.0.0.1:${previewPort}/forma_preview?sslmode=disable`,
    REDIS_URL: `redis://127.0.0.1:${redisPort}/0`,
    JWT_ED25519_SEED: jwtSeed,
    CORE_BFF_KEY: coreBffKey,
    // G06 strict isolation: ONLY CORE_AI_GATEWAY_KEY is configured, AND legacy ResolveModel is REVOKED!
    CORE_AI_GATEWAY_KEY: coreAiGatewayKey,
    CORE_DISABLE_LEGACY_MODEL_RESOLVE: '1',
    CORE_MODEL_KEY: modelKey,
    AI_MODEL_BASE_URLS: `http://127.0.0.1:${stubPort}/v1`,
    FORMA_OPERATOR_EMAIL: adminEmail,
    FORMA_ADMIN_FIELD_KEYS: 'customers.phone',
  };

  execFileSync(coreBin, ['migrate'], { cwd: root, env: coreEnv, stdio: 'inherit' });
  execFileSync(coreBin, ['bootstrap-admin'], {
    cwd: root,
    env: coreEnv,
    input: `${adminPassword}\n`,
    stdio: ['pipe', 'inherit', 'inherit'],
  });

  spawnLogged('core', coreBin, [], { cwd: root, env: coreEnv });
  await waitHttp(`http://127.0.0.1:${coreHttpPort}/readyz`);

  // Python runs with AI_MODEL_GATEWAY=go and ONLY CORE_AI_GATEWAY_KEY (no CORE_AI_KEY!).
  const aiEnv = {
    ...process.env,
    AI_MODEL_GATEWAY: 'go',
    AI_ROUTER_MODE: 'openai',
    AI_ROUTE_FASTPATH: '0',
    AI_STREAM_TEXT: '1',
    AI_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
    CORE_AI_GATEWAY_KEY: coreAiGatewayKey,
    CORE_AI_KEY: '',
  };
  spawnLogged(
    'ai',
    pythonBin,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(aiPort)],
    { cwd: join(root, 'services/ai-orchestrator'), env: aiEnv },
  );
  await waitHttp(`http://127.0.0.1:${aiPort}/healthz`);

  const bffEnv = {
    ...process.env,
    BFF_PORT: String(bffPort),
    BFF_ORIGIN: `http://127.0.0.1:${bffPort}`,
    BFF_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
    BFF_AI_HTTP_URL: `http://127.0.0.1:${aiPort}`,
    CORE_BFF_KEY: coreBffKey,
    AI_STREAM_TEXT: '1',
  };
  spawnLogged('bff', process.execPath, [join(root, 'apps/bff/dist/index.js')], { cwd: root, env: bffEnv });
  await waitHttp(`http://127.0.0.1:${bffPort}/healthz`);

  const origin = `http://127.0.0.1:${bffPort}`;
  const bffBase = origin;

  // Login as super_admin
  const loginRes = await fetch(`${bffBase}/api/login`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: adminEmail, password: adminPassword }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
  const { csrfToken } = await loginRes.json();
  const authed = (extra = {}) => ({
    Origin: origin,
    Cookie: cookie,
    'x-csrf-token': csrfToken,
    'Content-Type': 'application/json',
    ...extra,
  });

  // Seed customers schema + 2 rows
  const customerData = JSON.parse(readFileSync(join(root, 'examples/schemas/customer/data.json'), 'utf8'));
  const custProposal = await fetch(`${bffBase}/api/proposals`, {
    method: 'POST',
    headers: authed({ 'idempotency-key': 'seed-cust-m708' }),
    body: JSON.stringify({
      schemaVersion: '1.0',
      resource: 'customers',
      baseRevision: 0,
      summary: 'seed customers',
      operations: [{ op: 'create_resource', dataSchema: { ...customerData, revision: 0 } }],
    }),
  });
  assert.equal(custProposal.status, 200, await custProposal.clone().text());
  const { proposal: seededProp } = await custProposal.json();
  const approveSeed = await fetch(`${bffBase}/api/proposals/${seededProp.proposalId}/approve`, {
    method: 'POST',
    headers: authed({ 'idempotency-key': 'approve-cust-m708' }),
    body: JSON.stringify({ baseRevision: seededProp.baseRevision, planHash: seededProp.planHash }),
  });
  assert.equal(approveSeed.status, 200);
  for (const row of [
    { full_name: 'Alice', phone: '13800000001', company: 'Alpha', status: 'active' },
    { full_name: 'Bob', phone: '13800000002', company: 'Beta', status: 'lead' },
  ]) {
    const r = await fetch(`${bffBase}/api/resources/customers/records`, {
      method: 'POST',
      headers: authed({ 'idempotency-key': `row-${row.full_name}` }),
      body: JSON.stringify({ payload: row }),
    });
    assert.equal(r.status, 201);
  }

  // Save model config & set default
  const saveModelRes = await fetch(`${bffBase}/api/models`, {
    method: 'POST',
    headers: authed(),
    body: JSON.stringify({
      name: 'M7-08 Go Gateway Stub',
      baseUrl: `http://127.0.0.1:${stubPort}/v1`,
      modelId: 'm7-08-stub',
      apiKey: SECRET_API_KEY,
      timeoutSeconds: 15,
      maxRetries: 1,
      enabled: true,
    }),
  });
  assert.equal(saveModelRes.status, 200, await saveModelRes.clone().text());
  const { model } = await saveModelRes.json();
  const setDefRes = await fetch(`${bffBase}/api/models/default`, {
    method: 'POST',
    headers: authed(),
    body: JSON.stringify({ id: model.id }),
  });
  assert.equal(setDefRes.status, 200);

  // 1. G07 Model connectivity test via Go ProbeModel
  const callsBeforeProbe = stubCalls;
  const probeRes = await fetch(`${bffBase}/api/models/${model.id}/test`, {
    method: 'POST',
    headers: authed(),
    body: JSON.stringify({}),
  });
  assert.equal(probeRes.status, 200);
  assert.deepEqual(await probeRes.json(), { ok: true });
  assert.equal(stubCalls - callsBeforeProbe, 1, 'ProbeModel must issue strictly 1 HTTP attempt');

  // Create Copilot session
  const sessRes = await fetch(`${bffBase}/api/copilot/sessions`, {
    method: 'POST',
    headers: authed(),
    body: JSON.stringify({}),
  });
  assert.equal(sessRes.status, 201);
  let session = await sessRes.json();

  // 2. G05 Controlled streaming clarify over Go StreamComplete
  const clarifyCallsBefore = stubCalls;
  const clarifyRes = await fetch(`${bffBase}/api/copilot/sessions/${session.sessionId}/messages`, {
    method: 'POST',
    headers: authed({ 'idempotency-key': 'turn-m708-clarify' }),
    body: JSON.stringify({ question: '帮我看看', expectedSeq: session.lastSeq, ephemeral: true }),
  });
  const clarify = await readSse(clarifyRes);
  const clarifyDeltas = clarify.events.filter((e) => e.event === 'text_delta');
  assert.ok(clarifyDeltas.length >= 2, `expected >=2 text_delta chunks, got ${clarifyDeltas.length}`);
  assert.equal(clarify.firstMeaningfulEvent, 'text_delta');
  assert.ok(clarify.firstMeaningfulMs < clarify.totalMs - 100, 'first text_delta must arrive before completion');
  assert.equal(stubCalls - clarifyCallsBefore, 1);
  session = clarify.events.find((e) => e.event === 'session').data;

  // Idempotent reconnect replay -> 0 extra model calls
  const replayBefore = stubCalls;
  const replayRes = await fetch(`${bffBase}/api/copilot/sessions/${session.sessionId}/messages`, {
    method: 'POST',
    headers: authed({ 'idempotency-key': 'turn-m708-clarify' }),
    body: JSON.stringify({ question: '帮我看看', expectedSeq: 0, ephemeral: true }),
  });
  await readSse(replayRes);
  assert.equal(stubCalls - replayBefore, 0, 'idempotent replay must trigger 0 model calls');

  // 3. G04 & G08 ChatBI query with semantic repair (MODEL_TASK_TYPE_QUERY -> MODEL_TASK_TYPE_REPAIR)
  const queryBefore = stubCalls;
  const queryRes = await fetch(`${bffBase}/api/copilot/sessions/${session.sessionId}/messages`, {
    method: 'POST',
    headers: authed({ 'idempotency-key': 'turn-m708-query' }),
    body: JSON.stringify({ question: '按客户状态统计人数', expectedSeq: session.lastSeq, ephemeral: true }),
  });
  const querySse = await readSse(queryRes);
  assert.equal(querySse.events.filter((e) => e.event === 'text_delta').length, 0, 'query must emit 0 text_delta');
  const answerEv = querySse.events.find((e) => e.event === 'answer');
  assert.ok(answerEv, 'expected ChatBI answer event');
  assert.equal(answerEv.data.attempts, 2, 'expected 2 attempts (1 initial + 1 semantic repair)');
  assert.equal(answerEv.data.table.row_count, 2);
  assert.equal(stubCalls - queryBefore, 3, 'route(1) + query(1) + repair(1) = 3 model calls');
  session = querySse.events.find((e) => e.event === 'session').data;

  // 4. G04 & G10 Change proposal + explicit human approval
  const changeBefore = stubCalls;
  const changeRes = await fetch(`${bffBase}/api/copilot/sessions/${session.sessionId}/messages`, {
    method: 'POST',
    headers: authed({ 'idempotency-key': 'turn-m708-change' }),
    body: JSON.stringify({ question: '客户表增加导出 Excel 按钮', expectedSeq: session.lastSeq, ephemeral: true }),
  });
  const changeSse = await readSse(changeRes);
  assert.equal(changeSse.events.filter((e) => e.event === 'text_delta').length, 0, 'change must emit 0 text_delta');
  const propEv = changeSse.events.find((e) => e.event === 'proposal');
  assert.ok(propEv && propEv.data.proposalId, 'expected previewed proposal event');
  assert.equal(stubCalls - changeBefore, 2, 'route(1) + generate(1) = 2 model calls');
  session = changeSse.events.find((e) => e.event === 'session').data;

  const approveChange = await fetch(`${bffBase}/api/proposals/${propEv.data.proposalId}/approve`, {
    method: 'POST',
    headers: authed({ 'idempotency-key': 'approve-export-m708' }),
    body: JSON.stringify({ baseRevision: propEv.data.baseRevision, planHash: propEv.data.planHash }),
  });
  assert.equal(approveChange.status, 200);

  // 4b. R01: Verify real XLSX export works with ONLY CORE_AI_GATEWAY_KEY (no CORE_AI_KEY)
  //     and rejects stale schema revisions.
  const exportRes = await fetch(`${bffBase}/api/resources/customers/actions/export_customers_go_gw/export`, {
    method: 'POST',
    headers: authed(),
    body: JSON.stringify({ expectedRevision: 2, sortField: '', sortDir: '', filters: '[]' }),
  });
  assert.equal(exportRes.status, 200, `R01 export under gateway-only identity failed: ${exportRes.status} ${await exportRes.clone().text()}`);
  assert.match(exportRes.headers.get('content-type') ?? '', /spreadsheetml\.sheet/i);
  assert.equal(exportRes.headers.get('x-export-row-count'), '2');
  const exportBuf = Buffer.from(await exportRes.arrayBuffer());
  assert.ok(exportBuf.length > 500 && exportBuf[0] === 0x50 && exportBuf[1] === 0x4b, 'expected valid XLSX ZIP payload');
  const staleExportRes = await fetch(`${bffBase}/api/resources/customers/actions/export_customers_go_gw/export`, {
    method: 'POST',
    headers: authed(),
    body: JSON.stringify({ expectedRevision: 1, sortField: '', sortDir: '', filters: '[]' }),
  });
  assert.equal(staleExportRes.status, 409, 'stale revision export must return 409');

  // 5. G06 / G10 M5 super_admin chat refusal (0 model calls)
  const refuseBefore = stubCalls;
  const refuseRes = await fetch(`${bffBase}/api/copilot/sessions/${session.sessionId}/messages`, {
    method: 'POST',
    headers: authed({ 'idempotency-key': 'turn-m708-admin-refuse' }),
    body: JSON.stringify({ question: '把张三设为超级管理员', expectedSeq: session.lastSeq, ephemeral: true }),
  });
  const refuseSse = await readSse(refuseRes);
  assert.equal(stubCalls - refuseBefore, 0, 'M5 admin chat request must be refused with 0 model calls');
  assert.equal(refuseSse.events.find((e) => e.event === 'text')?.data.intent, 'refuse');
  session = refuseSse.events.find((e) => e.event === 'session').data;

  // 6. G05 Cancel after first chunk aborts Go StreamComplete & upstream stub socket
  const cancelRes = await fetch(`${bffBase}/api/copilot/sessions/${session.sessionId}/messages`, {
    method: 'POST',
    headers: authed({ 'idempotency-key': 'turn-m708-cancel' }),
    body: JSON.stringify({ question: '慢响应首段后取消', expectedSeq: session.lastSeq, ephemeral: true }),
  });
  const reader = cancelRes.body.getReader();
  const dec = new TextDecoder();
  let acc = '';
  let sawFirstDelta = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    acc += dec.decode(value, { stream: true });
    if (!sawFirstDelta && acc.includes('event: text_delta')) {
      sawFirstDelta = true;
      const cRes = await fetch(
        `${bffBase}/api/copilot/sessions/${session.sessionId}/turns/turn-m708-cancel/cancel`,
        { method: 'POST', headers: authed(), body: JSON.stringify({}) },
      );
      assert.equal(cRes.status, 200);
    }
  }
  assert.ok(sawFirstDelta, 'expected first text_delta before cancel');
  assert.ok(acc.includes('"status":"cancelled"'), 'expected single cancelled terminal status');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(cancelAbortedUpstream, true, 'Go gateway must abort upstream HTTP socket on cancel');

  // 7. G09 Normal CRUD remains healthy alongside Go gateway
  const crudRes = await fetch(`${bffBase}/api/resources/customers/records`, { headers: authed() });
  assert.equal(crudRes.status, 200);
  const crudJson = await crudRes.json();
  assert.equal(crudJson.items.length, 2);

  // 8. G06 Zero-secret & zero-ResolveModel verification across all process logs
  const joinedLogs = allLogs.join('\n');
  assert.equal(joinedLogs.includes(SECRET_API_KEY), false, 'API key leaked into logs!');
  assert.equal(joinedLogs.includes('"event":"core_model_resolve"'), false, 'Legacy ResolveModel must NEVER be called on Go path!');
  assert.ok(joinedLogs.includes('"event":"core_model_gateway"'), 'expected Go core_model_gateway traces');
  assert.ok(joinedLogs.includes('"event":"core_model_attempt"'), 'expected Go core_model_attempt traces');
  assert.equal(stubAuthMatched, stubCalls, 'every outbound model call must be authenticated by Go Core');

  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const report = {
    generatedAt: new Date().toISOString(),
    revision,
    config: {
      AI_MODEL_GATEWAY: 'go',
      CORE_AI_GATEWAY_KEY_ISOLATED: true,
      CORE_DISABLE_LEGACY_MODEL_RESOLVE: '1',
      AI_STREAM_TEXT: '1',
      AI_ROUTE_FASTPATH: '0',
    },
    results: {
      probeModel: { ok: true, httpAttempts: 1 },
      clarifyStream: {
        firstMeaningfulEvent: clarify.firstMeaningfulEvent,
        firstMeaningfulMs: clarify.firstMeaningfulMs,
        totalMs: clarify.totalMs,
        deltas: clarifyDeltas.length,
      },
      idempotentReplayExtraCalls: 0,
      queryWithRepair: { attempts: answerEv.data.attempts, rows: answerEv.data.table.row_count, textDeltas: 0 },
      changeWithApproval: {
        proposalId: propEv.data.proposalId,
        approved: true,
        textDeltas: 0,
        exportGatewayOnlyBytes: exportBuf.length,
        exportRowCount: Number(exportRes.headers.get('x-export-row-count')),
      },
      m5AdminRefuseCalls: 0,
      cancelAfterFirstChunk: { sawFirstDelta, upstreamAborted: cancelAbortedUpstream },
      crudRecordsRead: crudJson.items.length,
      totalStubCalls: stubCalls,
      allStubCallsAuthenticatedByGo: stubAuthMatched === stubCalls,
      legacyResolveModelCalls: 0,
      secretLeaksInLogs: 0,
    },
  };
  writeFileSync(join(outDir, 'm7-08-e2e-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  writeFileSync(
    join(outDir, 'm7-08-e2e-report.md'),
    [
      '# M7-08 · Python / BFF 接入 Go 模型网关全栈验收报告（G04–G10）',
      '',
      `生成时间：${report.generatedAt} ｜ 基线：\`${revision}\``,
      '',
      '- **运行隔离配置**：`AI_MODEL_GATEWAY=go`、`CORE_AI_GATEWAY_KEY` 独立服务身份（Python 未注入 `CORE_AI_KEY`）、`CORE_DISABLE_LEGACY_MODEL_RESOLVE=1`（撤销旧 `ResolveModel`）、`AI_STREAM_TEXT=1`。',
      `- **G06 密钥隔离**：全链路共 ${stubCalls} 次外部模型调用均由 Go Core 内部解密认证，旧 \`ResolveModel\` 调用 **0 次**，三端日志与响应明文 API Key 扫描 **0 泄露**。`,
      `- **G07 连接测试**：\`POST /api/models/:id/test\` 经 Go \`ProbeModel\` 完成固定探测（严格 **1 次**尝试，\`{ ok: true }\`）。`,
      `- **G05 受控流式与取消**：纯文本澄清首块 \`text_delta\` 在 **${clarify.firstMeaningfulMs} ms** 到达（总耗时 ${clarify.totalMs} ms，共 ${clarifyDeltas.length} 块），首块后取消即时中止 Go \`StreamComplete\` 与上游 TCP 连接并落入唯一 \`cancelled\` 终态；同 \`Idempotency-Key\` 重连 **0** 次额外模型调用。`,
      `- **G04 / G08 / G10 业务一致性**：ChatBI 触发 1 次语义修复（Go 自动以 \`MODEL_TASK_TYPE_REPAIR\` 承接，返回 2 行真实聚合结果，0 条 \`text_delta\`）；结构变更经 Core 预览生成提案并人工审批通过（0 条 \`text_delta\`）；M5 超级管理员越权指令 0 模型调用拒绝；普通 CRUD 正常返回 2 条记录。`,
      '',
      '- 原始数据：[m7-08-e2e-report.json](./m7-08-e2e-report.json)',
      '',
    ].join('\n'),
    'utf8',
  );
  console.log('[M7-08 E2E] ALL GO GATEWAY SCENARIOS (G04–G10) PASSED:', JSON.stringify(report.results));
} finally {
  for (const p of persistentProcs) {
    try {
      p.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  await new Promise((r) => modelStub.close(() => r()));
  try {
    compose(['down', '-v', '--remove-orphans']);
  } catch {
    // ignore
  }
  if (existsSync(coreBin)) {
    try {
      rmSync(coreBin, { force: true });
    } catch {
      // ignore
    }
  }
}
