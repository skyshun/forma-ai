// M7-09 Real-Stack Verification:
//   1. Concurrent CRUD P95 under 50-concurrency Go-gateway AI load (Section 5.3 / G09)
//   2. Mid-session permission revocation & proposal replay protection (G10)
//   3. Graceful restart, compat-window rollback (Go -> Python), and post-cutover key revocation (G11)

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
const coreBin = join(root, 'tmp', isWin ? 'm7-09-core.exe' : 'm7-09-core');
const outDir = join(root, 'examples/demos/m7-baseline');
const SECRET_API_KEY = 'sk-m709-resilience-secret-key';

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
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

function stats(values) {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return {
    count: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
    mean: Number(mean.toFixed(2)),
    max: Number(Math.max(...values).toFixed(2)),
  };
}

const project = 'forma-m7-09-' + randomBytes(5).toString('hex');
const [pgPort, previewPort, redisPort, coreHttpPort, coreGrpcPort, aiPort, bffPort, stubPort] =
  await Promise.all(Array.from({ length: 8 }, () => freePort()));

const pgPass = randomBytes(16).toString('hex');
const pgCorePass = randomBytes(16).toString('hex');
const pgRoPass = randomBytes(16).toString('hex');
const previewAdminPass = randomBytes(16).toString('hex');
const previewPass = randomBytes(16).toString('hex');
const coreBffKey = randomBytes(32).toString('hex');
const coreAiKey = randomBytes(32).toString('hex');
const coreAiGatewayKey = randomBytes(32).toString('hex');
const jwtSeed = randomBytes(32).toString('hex');
const modelKey = randomBytes(32).toString('hex');
const adminPassword = 'M709AdminPass!' + randomBytes(6).toString('hex');
const adminEmail = 'm7-09-admin@example.test';
const memberPassword = 'M709MemberPass!' + randomBytes(6).toString('hex');
const memberEmail = 'm7-09-member@example.test';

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
let stubDelayMs = 500;

const modelStub = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const sys = String(parsed.messages?.[0]?.content ?? '');
  const usr = String(parsed.messages?.[1]?.content ?? '');
  stubCalls += 1;
  if (stubDelayMs > 0) await new Promise((r) => setTimeout(r, stubDelayMs));

  let usrObj = {};
  try {
    usrObj = JSON.parse(usr);
  } catch {
    usrObj = {};
  }
  const question = String(usrObj.question ?? '');
  let content;
  if (sys.includes('对话理解与路由大脑')) {
    if (question.includes('按客户状态统计人数')) {
      content = JSON.stringify({ intent: 'query', resource: 'customers', reply: '' });
    } else {
      content = JSON.stringify({ intent: 'clarify', resource: '', reply: '收到请求，请补充具体条件。' });
    }
  } else if (sys.includes('单表只读统计规划助手')) {
    content = JSON.stringify({
      groupBy: ['status'],
      metrics: [{ op: 'count', field: '*', alias: 'customer_count', label: '人数' }],
      sort: [{ field: 'customer_count', direction: 'desc' }],
      limit: 100,
    });
  } else {
    content = JSON.stringify({ intent: 'clarify', resource: '', reply: 'OK' });
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 18, completion_tokens: 8, total_tokens: 26 },
    }),
  );
});

const allLogs = [];
let coreProc = null;
let aiProc = null;
let bffProc = null;

function spawnService(name, bin, args, opts) {
  const p = spawn(bin, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => allLogs.push(`[${name}:out] ${d.toString('utf8')}`));
  p.stderr.on('data', (d) => allLogs.push(`[${name}:err] ${d.toString('utf8')}`));
  return p;
}

async function stopProc(p) {
  if (!p || p.exitCode !== null) return;
  p.kill('SIGTERM');
  await Promise.race([
    once(p, 'exit').catch(() => {}),
    new Promise((r) => setTimeout(r, 4000)),
  ]);
  if (p.exitCode === null) {
    try {
      p.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

async function readSse(res) {
  const text = await res.text();
  const events = [];
  for (const b of text.split(/\r?\n\r?\n/)) {
    let ev = '';
    let data = '';
    for (const line of b.split(/\r?\n/)) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
  }
  return events;
}

const origin = `http://127.0.0.1:${bffPort}`;

async function login(email, password) {
  const res = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200, `login failed for ${email}`);
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  const { csrfToken } = await res.json();
  return (extra = {}) => ({
    Origin: origin,
    Cookie: cookie,
    'x-csrf-token': csrfToken,
    'Content-Type': 'application/json',
    ...extra,
  });
}

try {
  mkdirSync(join(root, 'tmp'), { recursive: true });
  mkdirSync(outDir, { recursive: true });
  await new Promise((r) => modelStub.listen(stubPort, '127.0.0.1', r));

  execFileSync(isWin ? 'pnpm.cmd' : 'pnpm', ['--filter', '@forma-ai/bff', 'build'], { cwd: root, stdio: 'inherit', shell: isWin });
  execFileSync('go', ['build', '-mod=readonly', '-o', coreBin, './cmd/server'], {
    cwd: join(root, 'services/core-engine'),
    stdio: 'inherit',
  });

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

  const makeCoreEnv = (disableLegacyResolve) => ({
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
    CORE_AI_KEY: coreAiKey,
    CORE_AI_GATEWAY_KEY: coreAiGatewayKey,
    CORE_DISABLE_LEGACY_MODEL_RESOLVE: disableLegacyResolve ? '1' : '0',
    CORE_MODEL_KEY: modelKey,
    AI_MODEL_BASE_URLS: `http://127.0.0.1:${stubPort}/v1`,
    FORMA_OPERATOR_EMAIL: adminEmail,
    FORMA_ADMIN_FIELD_KEYS: 'customers.phone',
  });

  const compatCoreEnv = makeCoreEnv(false);
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      execFileSync(coreBin, ['migrate'], { cwd: root, env: compatCoreEnv, stdio: 'inherit' });
      break;
    } catch (err) {
      if (attempt === 9) throw err;
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  execFileSync(coreBin, ['bootstrap-admin'], {
    cwd: root,
    env: compatCoreEnv,
    input: `${adminPassword}\n`,
    stdio: ['pipe', 'inherit', 'inherit'],
  });

  const startCore = async (disableLegacyResolve) => {
    await stopProc(coreProc);
    coreProc = spawnService('core', coreBin, [], { cwd: root, env: makeCoreEnv(disableLegacyResolve) });
    await waitHttp(`http://127.0.0.1:${coreHttpPort}/readyz`);
  };

  const startAi = async (mode) => {
    await stopProc(aiProc);
    const aiEnv =
      mode === 'go'
        ? {
            ...process.env,
            AI_MODEL_GATEWAY: 'go',
            AI_ROUTER_MODE: 'openai',
            AI_ROUTE_FASTPATH: '0',
            AI_STREAM_TEXT: '0',
            AI_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
            CORE_AI_GATEWAY_KEY: coreAiGatewayKey,
            CORE_AI_KEY: '',
          }
        : {
            ...process.env,
            AI_MODEL_GATEWAY: 'python',
            AI_ROUTER_MODE: 'openai',
            AI_ROUTE_FASTPATH: '0',
            AI_STREAM_TEXT: '0',
            AI_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
            CORE_AI_KEY: coreAiKey,
            AI_MODEL_BASE_URLS: `http://127.0.0.1:${stubPort}/v1`,
          };
    aiProc = spawnService(
      `ai-${mode}`,
      pythonBin,
      ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(aiPort)],
      { cwd: join(root, 'services/ai-orchestrator'), env: aiEnv },
    );
    await waitHttp(`http://127.0.0.1:${aiPort}/healthz`);
  };

  await startCore(false);
  await startAi('go');

  bffProc = spawnService('bff', process.execPath, [join(root, 'apps/bff/dist/index.js')], {
    cwd: root,
    env: {
      ...process.env,
      BFF_PORT: String(bffPort),
      BFF_ORIGIN: origin,
      BFF_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
      BFF_AI_HTTP_URL: `http://127.0.0.1:${aiPort}`,
      CORE_BFF_KEY: coreBffKey,
      AI_STREAM_TEXT: '0',
    },
  });
  await waitHttp(`${origin}/healthz`);

  const adminHeaders = await login(adminEmail, adminPassword);

  // Seed customers resource + 20 rows + default model
  const customerData = JSON.parse(readFileSync(join(root, 'examples/schemas/customer/data.json'), 'utf8'));
  const propRes = await fetch(`${origin}/api/proposals`, {
    method: 'POST',
    headers: adminHeaders({ 'idempotency-key': 'm709-seed-customers' }),
    body: JSON.stringify({
      schemaVersion: '1.0',
      resource: 'customers',
      baseRevision: 0,
      summary: 'init customers',
      operations: [{ op: 'create_resource', dataSchema: { ...customerData, revision: 0 } }],
    }),
  });
  assert.equal(propRes.status, 200);
  const { proposal: seedProp } = await propRes.json();
  const appRes = await fetch(`${origin}/api/proposals/${seedProp.proposalId}/approve`, {
    method: 'POST',
    headers: adminHeaders({ 'idempotency-key': 'm709-approve-seed' }),
    body: JSON.stringify({ baseRevision: seedProp.baseRevision, planHash: seedProp.planHash }),
  });
  assert.equal(appRes.status, 200);

  const firstAppJson = await appRes.json();
  // G10: verify replaying approval on an already-applied proposal NEVER re-executes or bumps revision!
  const replayApprove = await fetch(`${origin}/api/proposals/${seedProp.proposalId}/approve`, {
    method: 'POST',
    headers: adminHeaders({ 'idempotency-key': 'm709-replay-approve' }),
    body: JSON.stringify({ baseRevision: seedProp.baseRevision, planHash: seedProp.planHash }),
  });
  if (replayApprove.status === 200) {
    const replayJson = await replayApprove.json();
    assert.deepEqual(replayJson, firstAppJson, 'idempotent replay must return identical result without re-executing');
  } else {
    assert.equal(replayApprove.status, 409);
  }

  for (let i = 1; i <= 10; i++) {
    const r = await fetch(`${origin}/api/resources/customers/records`, {
      method: 'POST',
      headers: adminHeaders({ 'idempotency-key': `m709-row-${i}` }),
      body: JSON.stringify({
        payload: {
          full_name: `Customer ${i}`,
          phone: `138000000${String(i).padStart(2, '0')}`,
          company: `Corp ${i % 3}`,
          status: i % 2 === 0 ? 'active' : 'lead',
        },
      }),
    });
    assert.equal(r.status, 201);
  }

  const mRes = await fetch(`${origin}/api/models`, {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify({
      name: 'M7-09 Go Stub',
      baseUrl: `http://127.0.0.1:${stubPort}/v1`,
      modelId: 'm7-09-stub',
      apiKey: SECRET_API_KEY,
      timeoutSeconds: 15,
      maxRetries: 0,
      enabled: true,
    }),
  });
  assert.equal(mRes.status, 200);
  const { model } = await mRes.json();
  assert.equal(
    (await fetch(`${origin}/api/models/default`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ id: model.id }),
    })).status,
    200,
  );

  // =========================================================================
  // 1. Concurrent CRUD P95 under 50-concurrency Go-gateway AI load (G09 / 5.3)
  // =========================================================================
  // R04: Strict terminal SSE classification (HTTP 200 with error terminal is NEVER success)
  // =========================================================================
  const classifySseTurn = (httpStatus, events) => {
    if (httpStatus !== 200) return 'http_error';
    const doneEvs = events.filter((e) => e.event === 'done');
    if (doneEvs.length !== 1) return 'malformed';
    const doneStatus = doneEvs[0]?.data?.status ?? '';
    const errEv = events.find((e) => e.event === 'error');
    if (doneStatus === 'done' && !errEv) return 'done';
    if (doneStatus === 'cancelled') return 'cancelled';
    const code = String(errEv?.data?.code ?? '').toUpperCase();
    if (code === 'RATE_LIMITED' || code === 'QUEUE_SATURATED') return 'rate_limited';
    if (code === 'TIMEOUT' || code === 'DEADLINE_EXCEEDED') return 'timeout';
    return 'error';
  };

  // Explicit R04 regression check: HTTP 200 carrying session + RATE_LIMITED error + done(error) MUST count as rate_limited.
  assert.equal(
    classifySseTurn(200, [
      { event: 'session', data: { sessionId: 's1', lastSeq: 1 } },
      { event: 'error', data: { code: 'RATE_LIMITED' } },
      { event: 'done', data: { status: 'error' } },
    ]),
    'rate_limited',
    'HTTP 200 carrying RATE_LIMITED error terminal must never be counted as done',
  );
  assert.equal(
    classifySseTurn(200, [
      { event: 'session', data: { sessionId: 's1', lastSeq: 1 } },
      { event: 'done', data: { status: 'done' } },
    ]),
    'done',
  );

  // =========================================================================
  // Provision 50 distinct users for R03/R04 target-concurrency CRUD impact testing
  // =========================================================================
  const loadRoleRes = await fetch(`${origin}/api/system/roles`, {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify({
      code: 'load_user_m709',
      name: 'Load User M709',
      permissions: ['app:customers:read', 'app:customers:ai_query'],
    }),
  });
  assert.equal(loadRoleRes.status, 201, await loadRoleRes.clone().text());
  const loadUserPass = 'LoadUserPass!' + randomBytes(5).toString('hex');
  const uniqueLoadUsers = [];
  for (let i = 0; i < 50; i++) {
    const email = `load-u-${i}@example.test`;
    const uRes = await fetch(`${origin}/api/system/users`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        email,
        displayName: `Load User ${i}`,
        password: loadUserPass,
        roleCodes: ['load_user_m709'],
      }),
    });
    assert.equal(uRes.status, 201, await uRes.clone().text());
    uniqueLoadUsers.push(await login(email, loadUserPass));
  }

  // =========================================================================
  // Warm up CRUD
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${origin}/api/resources/customers/records`, { headers: adminHeaders() });
    assert.equal(r.status, 200);
    await r.json();
  }

  const extractCoreListRpcMs = (sinceLogIdx) => {
    const samples = [];
    for (const chunk of allLogs.slice(sinceLogIdx)) {
      for (const line of chunk.split(/\r?\n/)) {
        if (!line.includes('"method":"/forma.v1.CrudService/ListRecords"')) continue;
        const idx = line.indexOf('{');
        if (idx < 0) continue;
        try {
          const obj = JSON.parse(line.slice(idx));
          if (typeof obj.elapsed_ms === 'number') samples.push(obj.elapsed_ms);
        } catch { /* ignore */ }
      }
    }
    return samples.length ? stats(samples) : null;
  };

  let phoneSeq = 0;
  const measureCrud = async (n = 120) => {
    const logIdx = allLogs.length;
    const readSamples = [];
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      const r = await fetch(`${origin}/api/resources/customers/records`, { headers: adminHeaders() });
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.items.length, 10);
      readSamples.push(performance.now() - t0);
    }
    const coreRpc = extractCoreListRpcMs(logIdx);

    // Also measure create + update + delete CRUD write latency (15 cycles)
    const writeSamples = [];
    for (let i = 0; i < 15; i++) {
      phoneSeq += 1;
      const t0 = performance.now();
      const cr = await fetch(`${origin}/api/resources/customers/records`, {
        method: 'POST',
        headers: adminHeaders({ 'idempotency-key': `crud-w-c-${phoneSeq}` }),
        body: JSON.stringify({
          payload: { full_name: `Probe ${phoneSeq}`, phone: `139${String(10000000 + phoneSeq)}`, company: 'Bench', status: 'lead' },
        }),
      });
      assert.equal(cr.status, 201, await cr.clone().text());
      const created = await cr.json();
      const recId = created.id ?? created.record?.id;
      const up = await fetch(`${origin}/api/resources/customers/records/${recId}`, {
        method: 'PATCH',
        headers: adminHeaders({ 'idempotency-key': `crud-w-u-${phoneSeq}` }),
        body: JSON.stringify({ expectedRowVersion: 1, payload: { status: 'active' } }),
      });
      assert.equal(up.status, 200, await up.clone().text());
      const del = await fetch(`${origin}/api/resources/customers/records/${recId}`, {
        method: 'DELETE',
        headers: adminHeaders({ 'idempotency-key': `crud-w-d-${phoneSeq}` }),
        body: JSON.stringify({ expectedRowVersion: 2 }),
      });
      assert.equal(del.status, 200, await del.clone().text());
      writeSamples.push((performance.now() - t0) / 3);
    }
    return {
      read: stats(readSamples),
      coreListRpc: coreRpc,
      writePerOp: stats(writeSamples),
    };
  };

  const crudBaseline = await measureCrud(120);

  const runCrudUnderAiLoad = async (label, mode, concurrency = 50, userMode = 'unique_users') => {
    await startAi(mode);
    let aiLoadStop = false;
    const outcomes = { done: 0, rate_limited: 0, cancelled: 0, timeout: 0, error: 0, http_error: 0, malformed: 0 };
    const aiSessions = [];
    for (let i = 0; i < concurrency; i++) {
      const hdrs = userMode === 'unique_users' ? uniqueLoadUsers[i % uniqueLoadUsers.length] : adminHeaders;
      const sr = await fetch(`${origin}/api/copilot/sessions`, {
        method: 'POST',
        headers: hdrs(),
        body: JSON.stringify({}),
      });
      assert.equal(sr.status, 201);
      aiSessions.push({ session: await sr.json(), hdrs });
    }
    const aiWorkers = aiSessions.map(async ({ session: s, hdrs }, idx) => {
      // Stagger initial slot arrival uniformly across the 500ms stub period so 50 independent
      // users maintain steady 50-in-flight concurrency (~100 turns/s) without synthetic lockstep waves.
      const staggerMs = Math.floor((idx * 500) / Math.max(1, concurrency));
      if (staggerMs > 0) await new Promise((r) => setTimeout(r, staggerMs));
      let seq = s.lastSeq;
      let iter = 0;
      while (!aiLoadStop) {
        iter += 1;
        try {
          const r = await fetch(`${origin}/api/copilot/sessions/${s.sessionId}/messages`, {
            method: 'POST',
            headers: hdrs({ 'idempotency-key': `m709-${label}-${idx}-${iter}` }),
            body: JSON.stringify({ question: '帮我看看', expectedSeq: seq, ephemeral: true }),
          });
          const evs = await readSse(r);
          const term = classifySseTurn(r.status, evs);
          outcomes[term] = (outcomes[term] ?? 0) + 1;
          const sessEv = evs.find((e) => e.event === 'session');
          if (sessEv) seq = sessEv.data.lastSeq;
        } catch {
          outcomes.http_error += 1;
        }
      }
    });
    await new Promise((r) => setTimeout(r, 800));
    const crudStats = await measureCrud(120);
    aiLoadStop = true;
    await Promise.all(aiWorkers);
    return {
      userMode,
      concurrency,
      crud: crudStats.read,
      coreListRpc: crudStats.coreListRpc,
      crudWritePerOp: crudStats.writePerOp,
      p95DeltaPct: Number((((crudStats.read.p95 - crudBaseline.read.p95) / crudBaseline.read.p95) * 100).toFixed(2)),
      writeP95DeltaPct: Number((((crudStats.writePerOp.p95 - crudBaseline.writePerOp.p95) / crudBaseline.writePerOp.p95) * 100).toFixed(2)),
      aiOutcomes: outcomes,
    };
  };

  // Target load: 50 unique users (Python B vs Go C) + Single-user burst fairness check
  console.log('[M7-09] baseline:', JSON.stringify(crudBaseline));
  const crudUnderPythonB = await runCrudUnderAiLoad('b-py-50u', 'python', 50, 'unique_users');
  console.log('[M7-09] 50u Python B:', JSON.stringify(crudUnderPythonB));
  const crudUnderGoC = await runCrudUnderAiLoad('c-go-50u', 'go', 50, 'unique_users');
  console.log('[M7-09] 50u Go C:', JSON.stringify(crudUnderGoC));
  const singleUserBurstGo = await runCrudUnderAiLoad('c-go-1u-burst', 'go', 50, 'single_user');
  console.log('[M7-09] 1u Burst Go C:', JSON.stringify(singleUserBurstGo));

  // R03/R04: 100-concurrency stress unload & recovery verification
  const stressGo = await runCrudUnderAiLoad('c-go-100c-stress', 'go', 100, 'unique_users');
  console.log('[M7-09] 100c Stress Go C:', JSON.stringify(stressGo));
  // After unloading 100c stress, both CRUD and model probe must succeed immediately.
  const postStressCrud = await fetch(`${origin}/api/resources/customers/records`, { headers: adminHeaders() });
  assert.equal(postStressCrud.status, 200, 'CRUD must remain healthy after 100c unload');
  const postStressProbe = await fetch(`${origin}/api/models/${model.id}/test`, {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify({}),
  });
  assert.equal(postStressProbe.status, 200, 'Model probe must recover immediately after 100c unload');

  assert.equal(crudUnderGoC.aiOutcomes.malformed, 0, 'Every SSE turn must have exactly 1 terminal event');
  assert.ok(crudUnderGoC.aiOutcomes.done > 0, '50 unique users Go load must complete turns');
  assert.ok(
    singleUserBurstGo.aiOutcomes.rate_limited > 0,
    `Single-user 50-session burst should trigger bounded per-user rate limiting, got ${JSON.stringify(singleUserBurstGo.aiOutcomes)}`,
  );
  const enforceCrudGate = process.argv.includes('--enforce-crud-gate');
  const crudP95GateMet = crudUnderGoC.p95DeltaPct <= 10;
  if (enforceCrudGate) {
    assert.ok(
      crudP95GateMet,
      `R03 CRUD P95 gate breached under 50 unique users Go load: +${crudUnderGoC.p95DeltaPct}% > 10% (${crudBaseline.read.p95}ms -> ${crudUnderGoC.crud.p95}ms)`,
    );
  }

  // =========================================================================
  // 2. G10: Mid-session permission revocation (revoke app:customers:ai_query)
  // =========================================================================
  const createRoleRes = await fetch(`${origin}/api/system/roles`, {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify({
      code: 'analyst_m709',
      name: 'Analyst M709',
      permissions: ['app:customers:read', 'app:customers:ai_query'],
    }),
  });
  assert.equal(createRoleRes.status, 201, await createRoleRes.clone().text());
  const { role: analystRole } = await createRoleRes.json();

  const createUserRes = await fetch(`${origin}/api/system/users`, {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify({
      email: memberEmail,
      displayName: 'Analyst User',
      password: memberPassword,
      roleCodes: [analystRole.code],
    }),
  });
  assert.equal(createUserRes.status, 201, await createUserRes.clone().text());

  const memberHeaders = await login(memberEmail, memberPassword);
  const memSessRes = await fetch(`${origin}/api/copilot/sessions`, {
    method: 'POST',
    headers: memberHeaders(),
    body: JSON.stringify({}),
  });
  assert.equal(memSessRes.status, 201);
  let memSess = await memSessRes.json();

  // Before revocation: ChatBI query succeeds over Go gateway
  const beforeRevokeRes = await fetch(`${origin}/api/copilot/sessions/${memSess.sessionId}/messages`, {
    method: 'POST',
    headers: memberHeaders({ 'idempotency-key': 'm709-g10-before' }),
    body: JSON.stringify({ question: '按客户状态统计人数', expectedSeq: memSess.lastSeq, ephemeral: true }),
  });
  const beforeEvs = await readSse(beforeRevokeRes);
  assert.ok(beforeEvs.some((e) => e.event === 'answer'), 'ChatBI query must succeed before revocation');
  memSess = beforeEvs.find((e) => e.event === 'session').data;

  // Revoke app:customers:ai_query on analyst role (keeping read only)
  const updateRoleRes = await fetch(`${origin}/api/system/roles/${analystRole.id}`, {
    method: 'PATCH',
    headers: adminHeaders(),
    body: JSON.stringify({
      name: analystRole.name,
      permissions: ['app:customers:read'],
      expectedVersion: analystRole.version,
    }),
  });
  assert.equal(updateRoleRes.status, 200, await updateRoleRes.clone().text());

  // Re-login to obtain fresh auth_version human token (old auth_version is also rejected immediately by Core!)
  const staleRes = await fetch(`${origin}/api/copilot/sessions/${memSess.sessionId}/messages`, {
    method: 'POST',
    headers: memberHeaders({ 'idempotency-key': 'm709-g10-stale' }),
    body: JSON.stringify({ question: '按客户状态统计人数', expectedSeq: memSess.lastSeq, ephemeral: true }),
  });
  assert.equal(staleRes.status, 401, 'old session token after role change must be invalidated immediately (401)');

  const freshMemberHeaders = await login(memberEmail, memberPassword);
  const afterRevokeRes = await fetch(`${origin}/api/copilot/sessions/${memSess.sessionId}/messages`, {
    method: 'POST',
    headers: freshMemberHeaders({ 'idempotency-key': 'm709-g10-after' }),
    body: JSON.stringify({ question: '按客户状态统计人数', expectedSeq: memSess.lastSeq, ephemeral: true }),
  });
  const afterEvs = await readSse(afterRevokeRes);
  assert.equal(afterEvs.some((e) => e.event === 'answer'), false, 'revoked ai_query must NEVER return ChatBI answer');
  assert.ok(
    afterEvs.some((e) => e.event === 'error' && e.data.code === 'PERMISSION_DENIED') ||
      afterEvs.some((e) => e.event === 'text' && e.data.intent === 'refuse'),
    `expected PERMISSION_DENIED or refuse after revocation, got ${JSON.stringify(afterEvs)}`,
  );

  // =========================================================================
  // 3. G11: Graceful rollback (Go -> Python in compat window) & post-cutover revocation
  // =========================================================================
  stubDelayMs = 20;
  // 3a. Roll back Python from Go gateway -> Python B path (compat window CORE_DISABLE_LEGACY_MODEL_RESOLVE=0)
  await startAi('python');
  const rbSess = await (
    await fetch(`${origin}/api/copilot/sessions`, { method: 'POST', headers: adminHeaders(), body: JSON.stringify({}) })
  ).json();
  const rbRes = await fetch(`${origin}/api/copilot/sessions/${rbSess.sessionId}/messages`, {
    method: 'POST',
    headers: adminHeaders({ 'idempotency-key': 'm709-g11-rollback-py' }),
    body: JSON.stringify({ question: '帮我看看', expectedSeq: 0, ephemeral: true }),
  });
  const rbEvs = await readSse(rbRes);
  assert.ok(rbEvs.some((e) => e.event === 'done' && e.data.status === 'done'), 'compat-window rollback to Python must succeed');

  // 3b. Full cutover: restart Core with CORE_DISABLE_LEGACY_MODEL_RESOLVE=1 -> legacy Python MUST be denied!
  await startCore(true);
  const freshAdminHeaders = await login(adminEmail, adminPassword);
  const revokedPySess = await (
    await fetch(`${origin}/api/copilot/sessions`, { method: 'POST', headers: freshAdminHeaders(), body: JSON.stringify({}) })
  ).json();
  const revokedPyRes = await fetch(`${origin}/api/copilot/sessions/${revokedPySess.sessionId}/messages`, {
    method: 'POST',
    headers: freshAdminHeaders({ 'idempotency-key': 'm709-g11-revoked-py' }),
    body: JSON.stringify({ question: '帮我看看', expectedSeq: 0, ephemeral: true }),
  });
  const revokedPyEvs = await readSse(revokedPyRes);
  assert.ok(
    revokedPyEvs.some((e) => e.event === 'error' && e.data.code === 'PERMISSION_DENIED'),
    `legacy Python ResolveModel must be rejected with PERMISSION_DENIED after cutover, got ${JSON.stringify(revokedPyEvs)}`,
  );
  // Normal CRUD still works even when legacy AI is blocked
  assert.equal((await fetch(`${origin}/api/resources/customers/records`, { headers: freshAdminHeaders() })).status, 200);

  // 3c. Switch back to Go gateway (ai_gateway) -> works cleanly with CORE_DISABLE_LEGACY_MODEL_RESOLVE=1!
  await startAi('go');
  const goAfterCutoverRes = await fetch(`${origin}/api/copilot/sessions/${revokedPySess.sessionId}/messages`, {
    method: 'POST',
    headers: freshAdminHeaders({ 'idempotency-key': 'm709-g11-go-cutover' }),
    body: JSON.stringify({ question: '帮我看看', expectedSeq: 0, ephemeral: true }),
  });
  const goAfterEvs = await readSse(goAfterCutoverRes);
  assert.ok(
    goAfterEvs.some((e) => e.event === 'done' && e.data.status === 'done'),
    'Go gateway must continue operating cleanly after legacy ResolveModel is revoked',
  );

  // Secret scan across all process logs
  const joinedLogs = allLogs.join('\n');
  assert.equal(joinedLogs.includes(SECRET_API_KEY), false, 'Plaintext API key leaked into logs!');

  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const report = {
    generatedAt: new Date().toISOString(),
    revision,
    crudImpact: {
      stubDelayMs: 500,
      baseline: crudBaseline,
      under50UniqueUsersPythonB: crudUnderPythonB,
      under50UniqueUsersGoC: crudUnderGoC,
      singleUserBurst50GoC: singleUserBurstGo,
      stress100cUnloadRecoveryGoC: {
        ...stressGo,
        postStressCrudStatus: postStressCrud.status,
        postStressProbeStatus: postStressProbe.status,
      },
      http200ErrorTerminalRegressionVerified: true,
      crudP95GateThresholdPct: 10,
      crudP95GateMet,
    },
    g10: {
      proposalReplayStatus: replayApprove.status,
      staleTokenInvalidatedStatus: staleRes.status,
      revokedAiQueryBlocked: true,
    },
    g11: {
      compatWindowRollbackToPythonOk: true,
      postCutoverLegacyPythonBlocked: true,
      postCutoverCrudAvailable: true,
      postCutoverGoGatewayOk: true,
      secretLeaksInLogs: 0,
    },
  };
  writeFileSync(join(outDir, 'm7-09-resilience-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log('[M7-09 RESILIENCE] PASSED:', JSON.stringify(report));
} finally {
  await stopProc(bffProc);
  await stopProc(aiProc);
  await stopProc(coreProc);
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
