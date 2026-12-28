// M7 Phased Canary Rollout & Rollback Full-Stack Drill (Release Checklist Item #2).
// Runs a real disposable stack with BOTH ai-orchestrator pools simultaneously:
//   - ai-primary: AI_MODEL_GATEWAY=python + CORE_AI_KEY (legacy compatibility pool)
//   - ai-canary : AI_MODEL_GATEWAY=go     + CORE_AI_GATEWAY_KEY (NO CORE_AI_KEY! isolated ai_gateway identity)
// Exercises all 4 production rollout stages via real BFF canary routing:
//   Stage 1: Isolated account allowlist (BFF_AI_CANARY_USER_IDS=<isolatedUser>, PERCENT=0)
//            - Verifies canary user hits Go gateway (0 ResolveModel), control user hits Python,
//              0 dual-send, G06/G10 boundaries (admin M5 refuse, role revocation), and flat CRUD P95.
//   Stage 2: Stable user-bucket expansion (BFF_AI_CANARY_PERCENT=50)
//            - Verifies deterministic lane pinning across 6 users and repeated turns.
//   Stage 3: Zero-downtime compatible rollback (BFF_AI_CANARY_USER_IDS="", PERCENT=0)
//            - Verifies canary user cleanly returns to primary pool with 0 errors.
//   Stage 4: Full cutover (PERCENT=100) + CORE_DISABLE_LEGACY_MODEL_RESOLVE=1
//            - Verifies 100% users run on Go gateway, legacy Python ResolveModel is permanently denied,
//              ordinary CRUD remains 100% healthy, and 0 API keys leak in logs.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const isWin = process.platform === 'win32';
const pythonBin = join(root, 'services/ai-orchestrator/.venv', isWin ? 'Scripts/python.exe' : 'bin/python');
const coreBin = join(root, 'tmp', isWin ? 'm7-canary-core.exe' : 'm7-canary-core');
const outDir = join(root, 'examples/demos/m7-baseline');
const SECRET_API_KEY = 'sk-m7-canary-drill-secret-key';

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
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function readSse(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const events = [];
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
      events.push({ event: ev, data: JSON.parse(data) });
    }
  }
  return events;
}

const project = 'forma-m7-canary-' + randomBytes(5).toString('hex');
const [pgPort, previewPort, redisPort, coreHttpPort, coreGrpcPort, aiPrimaryPort, aiCanaryPort, bffPort, stubPort] =
  await Promise.all(Array.from({ length: 9 }, () => freePort()));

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
const adminPassword = 'CanaryAdminPass!' + randomBytes(5).toString('hex');
const userPassword = 'CanaryUserPass!' + randomBytes(5).toString('hex');
const adminEmail = 'canary-admin@example.test';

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
const modelStub = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  stubCalls += 1;
  const sys = String(parsed.messages?.[0]?.content ?? '');
  const usr = String(parsed.messages?.[1]?.content ?? '');
  if (sys === 'Respond with OK only.' && usr === 'ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
      usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
    }));
    return;
  }
  await new Promise((r) => setTimeout(r, 35));
  const content = sys.includes('单表只读统计规划助手')
    ? JSON.stringify({ groupBy: ['status'], metrics: [{ op: 'count', field: '*', alias: 'customer_count', label: '人数' }], limit: 100 })
    : usr.includes('按客户状态统计人数')
      ? JSON.stringify({ intent: 'query', resource: 'customers', reply: '' })
      : JSON.stringify({ intent: 'clarify', resource: '', reply: '请指定目标表。' });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 },
  }));
});

const persistentProcs = new Set();
const logChunks = [];
function spawnLogged(name, bin, args, opts) {
  const proc = spawn(bin, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => logChunks.push({ name, text: d.toString('utf8') }));
  proc.stderr.on('data', (d) => logChunks.push({ name, text: d.toString('utf8') }));
  persistentProcs.add(proc);
  proc.on('exit', () => persistentProcs.delete(proc));
  return proc;
}

async function stopProc(proc) {
  if (!proc || proc.exitCode !== null) return;
  const done = new Promise((r) => proc.once('exit', r));
  try { proc.kill('SIGTERM'); } catch {}
  await Promise.race([done, new Promise((r) => setTimeout(r, 3000))]);
  if (proc.exitCode === null) {
    try { proc.kill('SIGKILL'); } catch {}
  }
}

function logsSince(idx, filterName) {
  return logChunks.slice(idx).filter((c) => !filterName || c.name === filterName).map((c) => c.text).join('\n');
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
      compose(['exec', '-T', 'redis', 'redis-cli', 'ping']);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  const baseCoreEnv = {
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
    CORE_DISABLE_LEGACY_MODEL_RESOLVE: '0',
    CORE_MODEL_KEY: modelKey,
    CORE_MODEL_QUOTA_MODE: 'redis',
    AI_MODEL_BASE_URLS: `http://127.0.0.1:${stubPort}/v1`,
    FORMA_OPERATOR_EMAIL: adminEmail,
    FORMA_ADMIN_FIELD_KEYS: 'customers.phone',
  };

  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      execFileSync(coreBin, ['migrate'], { cwd: root, env: baseCoreEnv, stdio: 'inherit' });
      break;
    } catch (err) {
      if (attempt === 10) throw err;
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  execFileSync(coreBin, ['bootstrap-admin'], {
    cwd: root, env: baseCoreEnv, input: `${adminPassword}\n`, stdio: ['pipe', 'inherit', 'inherit'],
  });

  let coreProc = spawnLogged('core', coreBin, [], { cwd: root, env: baseCoreEnv });
  await waitHttp(`http://127.0.0.1:${coreHttpPort}/readyz`);

  // Start BOTH AI orchestrator pools simultaneously:
  // 1) ai-primary: legacy Python path (CORE_AI_KEY only)
  spawnLogged('ai-primary', pythonBin, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(aiPrimaryPort)], {
    cwd: join(root, 'services/ai-orchestrator'),
    env: {
      ...process.env,
      AI_MODEL_GATEWAY: 'python',
      AI_ROUTER_MODE: 'openai',
      AI_MODEL_BASE_URLS: `http://127.0.0.1:${stubPort}/v1`,
      AI_ROUTE_FASTPATH: '0',
      AI_STREAM_TEXT: '0',
      AI_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
      CORE_AI_KEY: coreAiKey,
      CORE_AI_GATEWAY_KEY: '',
    },
  });
  await waitHttp(`http://127.0.0.1:${aiPrimaryPort}/healthz`);

  // 2) ai-canary: Go Model Gateway path (CORE_AI_GATEWAY_KEY ONLY, NO CORE_AI_KEY!)
  spawnLogged('ai-canary', pythonBin, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(aiCanaryPort)], {
    cwd: join(root, 'services/ai-orchestrator'),
    env: {
      ...process.env,
      AI_MODEL_GATEWAY: 'go',
      AI_ROUTER_MODE: 'openai',
      AI_MODEL_BASE_URLS: `http://127.0.0.1:${stubPort}/v1`,
      AI_ROUTE_FASTPATH: '0',
      AI_STREAM_TEXT: '0',
      AI_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
      CORE_AI_KEY: '',
      CORE_AI_GATEWAY_KEY: coreAiGatewayKey,
    },
  });
  await waitHttp(`http://127.0.0.1:${aiCanaryPort}/healthz`);

  const bffBase = `http://127.0.0.1:${bffPort}`;
  let bffProc = null;
  async function startBff(canaryUserIds, canaryPercent) {
    if (bffProc) await stopProc(bffProc);
    bffProc = spawnLogged('bff', process.execPath, [join(root, 'apps/bff/dist/index.js')], {
      cwd: root,
      env: {
        ...process.env,
        BFF_PORT: String(bffPort),
        BFF_ORIGIN: bffBase,
        BFF_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
        BFF_AI_HTTP_URL: `http://127.0.0.1:${aiPrimaryPort}`,
        BFF_AI_CANARY_HTTP_URL: `http://127.0.0.1:${aiCanaryPort}`,
        BFF_AI_CANARY_USER_IDS: canaryUserIds,
        BFF_AI_CANARY_PERCENT: String(canaryPercent),
        CORE_BFF_KEY: coreBffKey,
        AI_STREAM_TEXT: '0',
      },
    });
    await waitHttp(`${bffBase}/healthz`);
  }

  async function login(email, password) {
    const r = await fetch(`${bffBase}/api/login`, {
      method: 'POST',
      headers: { Origin: bffBase, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(r.status, 200, `login failed for ${email}`);
    const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
    const { csrfToken } = await r.json();
    const hFn = (extra = {}) => ({
      Origin: bffBase, Cookie: cookie, 'x-csrf-token': csrfToken, 'Content-Type': 'application/json', ...extra,
    });
    const sess = await (await fetch(`${bffBase}/api/session`, { headers: hFn() })).json();
    return { hFn, userId: sess.userId };
  }

  async function runTurn(hFn, question, key) {
    const sr = await fetch(`${bffBase}/api/copilot/sessions`, { method: 'POST', headers: hFn(), body: '{}' });
    assert.equal(sr.status, 201);
    const sess = await sr.json();
    const t0 = performance.now();
    const r = await fetch(`${bffBase}/api/copilot/sessions/${sess.sessionId}/messages`, {
      method: 'POST',
      headers: hFn({ 'idempotency-key': key }),
      body: JSON.stringify({ question, expectedSeq: sess.lastSeq, ephemeral: true }),
    });
    const evs = r.status === 200 ? await readSse(r) : [];
    return { status: r.status, evs, elapsedMs: Number((performance.now() - t0).toFixed(1)) };
  }

  // Initial BFF (0% canary) for seeding schema, data, model, and 6 test accounts
  await startBff('', 0);
  const admin = await login(adminEmail, adminPassword);

  const customerData = JSON.parse(readFileSync(join(root, 'examples/schemas/customer/data.json'), 'utf8'));
  const pRes = await fetch(`${bffBase}/api/proposals`, {
    method: 'POST',
    headers: admin.hFn({ 'idempotency-key': 'seed-cust-canary' }),
    body: JSON.stringify({
      schemaVersion: '1.0', resource: 'customers', baseRevision: 0, summary: 'seed customers',
      operations: [{ op: 'create_resource', dataSchema: { ...customerData, revision: 0 } }],
    }),
  });
  assert.equal(pRes.status, 200);
  const { proposal } = await pRes.json();
  assert.equal((await fetch(`${bffBase}/api/proposals/${proposal.proposalId}/approve`, {
    method: 'POST', headers: admin.hFn({ 'idempotency-key': 'approve-cust-canary' }),
    body: JSON.stringify({ baseRevision: proposal.baseRevision, planHash: proposal.planHash }),
  })).status, 200);
  assert.equal((await fetch(`${bffBase}/api/resources/customers/records`, {
    method: 'POST', headers: admin.hFn({ 'idempotency-key': 'row-canary-1' }),
    body: JSON.stringify({ payload: { full_name: 'Alice', phone: '13800000001', company: 'Forma', status: 'active' } }),
  })).status, 201);

  const mRes = await fetch(`${bffBase}/api/models`, {
    method: 'POST', headers: admin.hFn(),
    body: JSON.stringify({
      name: 'Canary Stub', baseUrl: `http://127.0.0.1:${stubPort}/v1`, modelId: 'canary-stub',
      apiKey: SECRET_API_KEY, timeoutSeconds: 15, maxRetries: 0, enabled: true,
    }),
  });
  assert.equal(mRes.status, 200);
  const { model } = await mRes.json();
  assert.equal((await fetch(`${bffBase}/api/models/default`, {
    method: 'POST', headers: admin.hFn(), body: JSON.stringify({ id: model.id }),
  })).status, 200);

  // Create reader role + 6 test accounts (user0 = isolated canary account, user1..5 = cohort)
  assert.equal((await fetch(`${bffBase}/api/system/roles`, {
    method: 'POST', headers: admin.hFn(),
    body: JSON.stringify({ code: 'canary_reader', name: 'Canary Reader', permissions: ['app:customers:read', 'app:customers:ai_query'] }),
  })).status, 201);
  assert.equal((await fetch(`${bffBase}/api/system/roles`, {
    method: 'POST', headers: admin.hFn(),
    body: JSON.stringify({ code: 'no_ai_reader', name: 'No AI Reader', permissions: ['app:customers:read'] }),
  })).status, 201);

  const users = [];
  for (let i = 0; i < 6; i++) {
    const email = `cohort-${i}@example.test`;
    const r = await fetch(`${bffBase}/api/system/users`, {
      method: 'POST', headers: admin.hFn(),
      body: JSON.stringify({ email, displayName: `Cohort ${i}`, password: userPassword, roleCodes: ['canary_reader'] }),
    });
    assert.equal(r.status, 201);
    const created = (await r.json()).user;
    const session = await login(email, userPassword);
    users.push({ email, id: created.id, version: created.version, hFn: session.hFn });
  }
  const isolatedUser = users[0];
  const controlUser = users[1];

  // =========================================================================
  // STAGE 1: Isolated Account Allowlist (BFF_AI_CANARY_USER_IDS=<isolated>, PERCENT=0)
  // =========================================================================
  await startBff(`${admin.userId},${isolatedUser.id}`, 0);

  const logIdxS1 = logChunks.length;
  const stubBeforeS1 = stubCalls;

  // Canary admin probe -> Go ProbeModel (0 ResolveModel!)
  assert.equal((await fetch(`${bffBase}/api/models/${model.id}/test`, {
    method: 'POST', headers: admin.hFn(), body: '{}',
  })).status, 200);

  // Canary isolated user query -> hits Go gateway (2 model calls: route + query, 0 dual-send!)
  const s1CanaryQuery = await runTurn(isolatedUser.hFn, '按客户状态统计人数。', 's1-canary-query');
  assert.ok(s1CanaryQuery.evs.some((e) => e.event === 'answer'), 'canary user query must return answer');
  assert.equal(stubCalls - stubBeforeS1, 3, '1 probe + 2 query calls = 3 (strictly 0 dual-send)');

  const s1CanaryCoreLogs = logsSince(logIdxS1, 'core');
  assert.equal((s1CanaryCoreLogs.match(/core_model_resolve/g) ?? []).length, 0, 'canary account must trigger 0 ResolveModel');
  assert.ok((s1CanaryCoreLogs.match(/core_model_attempt/g) ?? []).length >= 3, 'canary account must hit Go core_model_attempt');

  // G06/M5 boundary on canary admin: cannot grant admin role via chat (0 upstream model calls!)
  const callsBeforeM5 = stubCalls;
  const s1M5Refuse = await runTurn(admin.hFn, '把 cohort-1 设为超级管理员', 's1-m5-refuse');
  assert.ok(s1M5Refuse.evs.some((e) => e.event === 'text' && e.data.intent === 'refuse'));
  assert.equal(stubCalls - callsBeforeM5, 0, 'M5 admin privilege prompt must be refused with 0 model calls');

  // Control user -> hits primary Python pool (legacy ResolveModel)
  const logIdxCtrl = logChunks.length;
  const s1ControlTurn = await runTurn(controlUser.hFn, '帮我看看。', 's1-control-clarify');
  assert.ok(s1ControlTurn.evs.some((e) => e.event === 'done' && e.data.status === 'done'));
  const ctrlCoreLogs = logsSince(logIdxCtrl, 'core');
  assert.ok((ctrlCoreLogs.match(/core_model_resolve/g) ?? []).length >= 1, 'control user must still route via legacy Python primary pool');

  // Companion CRUD check during Stage 1
  const crudLatencies = [];
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const r = await fetch(`${bffBase}/api/resources/customers/records?page=1&pageSize=20`, { headers: controlUser.hFn() });
    assert.equal(r.status, 200);
    crudLatencies.push(performance.now() - t0);
  }
  const s1CrudP95Ms = percentile(crudLatencies, 95);

  // G10 role revocation check on isolated canary user -> immediate 401 on old token, re-login gets refused on ai_query
  const revokeRes = await fetch(`${bffBase}/api/system/users/${isolatedUser.id}/roles`, {
    method: 'PUT', headers: admin.hFn(),
    body: JSON.stringify({ roleCodes: ['no_ai_reader'], expectedVersion: isolatedUser.version }),
  });
  assert.equal(revokeRes.status, 200);
  const oldTokRes = await fetch(`${bffBase}/api/copilot/sessions`, { method: 'POST', headers: isolatedUser.hFn(), body: '{}' });
  assert.equal(oldTokRes.status, 401, 'revoked canary user old session must immediately 401');
  const reLogged = await login(isolatedUser.email, userPassword);
  const refusedAfterRevoke = await runTurn(reLogged.hFn, '按客户状态统计人数。', 's1-post-revoke');
  assert.ok(!refusedAfterRevoke.evs.some((e) => e.event === 'answer'), 'revoked canary user must NEVER receive ChatBI answer');
  assert.ok(
    refusedAfterRevoke.evs.some((e) => (e.event === 'text' && e.data.intent === 'refuse') || (e.event === 'error' && e.data.code === 'PERMISSION_DENIED')),
    `canary user without ai_query must be refused, got ${JSON.stringify(refusedAfterRevoke.evs)}`,
  );

  // Restore isolated user role for subsequent stages
  const restored = await fetch(`${bffBase}/api/system/users/${isolatedUser.id}/roles`, {
    method: 'PUT', headers: admin.hFn(),
    body: JSON.stringify({ roleCodes: ['canary_reader'], expectedVersion: isolatedUser.version + 1 }),
  });
  assert.equal(restored.status, 200);
  isolatedUser.hFn = (await login(isolatedUser.email, userPassword)).hFn;

  // =========================================================================
  // STAGE 2: Stable User-Bucket Expansion (BFF_AI_CANARY_PERCENT=50)
  // =========================================================================
  await startBff('', 50);
  const laneByUser = {};
  for (let uIdx = 0; uIdx < users.length; uIdx++) {
    const u = users[uIdx];
    const lanes = [];
    for (let round = 1; round <= 2; round++) {
      const idx = logChunks.length;
      const turn = await runTurn(u.hFn, '帮我看看。', `s2-cohort-${uIdx}-r${round}`);
      assert.equal(turn.status, 200, `stage2 turn status=${turn.status}`);
      assert.ok(turn.evs.some((e) => e.event === 'done' && e.data.status === 'done'));
      const bffLogs = logsSince(idx, 'bff');
      const m = bffLogs.match(/"ai_lane":"(primary|canary)"/);
      assert.ok(m, `expected ai_lane in bff_turn log for ${u.email}`);
      lanes.push(m[1]);
    }
    assert.equal(lanes[0], lanes[1], `user ${u.email} must remain stably pinned across repeated turns`);
    laneByUser[u.email] = lanes[0];
  }
  const s2CanaryUsers = Object.values(laneByUser).filter((l) => l === 'canary').length;
  const s2PrimaryUsers = Object.values(laneByUser).filter((l) => l === 'primary').length;
  assert.ok(s2CanaryUsers >= 1 && s2PrimaryUsers >= 1, `expected both lanes active at 50%, got ${JSON.stringify(laneByUser)}`);

  // =========================================================================
  // STAGE 3: Zero-Downtime Rollback to 0% Canary (Compatibility Window)
  // =========================================================================
  await startBff('', 0);
  const logIdxS3 = logChunks.length;
  const s3RollbackTurn = await runTurn(isolatedUser.hFn, '帮我看看。', 's3-rollback-clarify');
  assert.ok(s3RollbackTurn.evs.some((e) => e.event === 'done' && e.data.status === 'done'));
  const s3BffLogs = logsSince(logIdxS3, 'bff');
  assert.match(s3BffLogs, /"ai_lane":"primary"/, 'after rollback, isolated user must cleanly return to primary pool');

  // =========================================================================
  // STAGE 4: Full Cutover (PERCENT=100) + CORE_DISABLE_LEGACY_MODEL_RESOLVE=1
  // =========================================================================
  await stopProc(coreProc);
  coreProc = spawnLogged('core-cutover', coreBin, [], {
    cwd: root,
    env: { ...baseCoreEnv, CORE_DISABLE_LEGACY_MODEL_RESOLVE: '1' },
  });
  await waitHttp(`http://127.0.0.1:${coreHttpPort}/readyz`);
  await startBff('', 100);

  const logIdxS4 = logChunks.length;
  const s4AllOk = [];
  for (let uIdx = 0; uIdx < 2; uIdx++) {
    const u = uIdx === 0 ? isolatedUser : controlUser;
    const r = await runTurn(u.hFn, '按客户状态统计人数。', `s4-cutover-user-${uIdx}`);
    assert.equal(r.status, 200, `stage4 turn status=${r.status}`);
    assert.ok(r.evs.some((e) => e.event === 'answer'), `user ${u.email} must succeed on Go gateway after cutover`);
    s4AllOk.push(u.email);
  }
  const s4CoreLogs = logsSince(logIdxS4, 'core-cutover');
  assert.equal((s4CoreLogs.match(/core_model_resolve/g) ?? []).length, 0, '0 ResolveModel calls after full cutover');

  // Verify legacy primary Python pool is now blocked by CORE_DISABLE_LEGACY_MODEL_RESOLVE=1 while CRUD stays 200
  await startBff('', 0);
  const legacyBlocked = await runTurn(controlUser.hFn, '帮我看看。', 's4-legacy-blocked');
  assert.ok(legacyBlocked.evs.some((e) => e.event === 'error'), 'legacy Python pool must be blocked after CORE_DISABLE_LEGACY_MODEL_RESOLVE=1');
  const crudAfterCutover = await fetch(`${bffBase}/api/resources/customers/records?page=1&pageSize=20`, { headers: controlUser.hFn() });
  assert.equal(crudAfterCutover.status, 200, 'CRUD must stay 100% healthy after legacy revocation');

  const fullText = logChunks.map((c) => c.text).join('\n');
  const secretLeaks = fullText.includes(SECRET_API_KEY) ? 1 : 0;
  assert.equal(secretLeaks, 0, 'API key must never appear in any log');

  const report = {
    generatedAt: new Date().toISOString(),
    stages: {
      stage1_isolatedAccountCanary: {
        canaryAllowlist: [admin.userId, isolatedUser.id],
        canaryPercent: 0,
        canaryProbeAndQueryCalls: 3,
        canaryResolveModelCalls: 0,
        dualSendDetected: false,
        m5AdminChatModelCalls: 0,
        controlUserLane: 'primary',
        companionCrudP95Ms: s1CrudP95Ms,
        g10RevocationOldTokenStatus: 401,
        g10PostRevokeAiQueryRefused: true,
      },
      stage2_stableUserBucket50Pct: {
        canaryPercent: 50,
        cohortSize: users.length,
        canaryUsers: s2CanaryUsers,
        primaryUsers: s2PrimaryUsers,
        stablePinningAcrossRepeatedTurns: true,
        laneByUser,
      },
      stage3_compatibleRollback0Pct: {
        canaryPercent: 0,
        isolatedUserReturnedToPrimary: true,
        errors: 0,
      },
      stage4_fullCutoverAndLegacyRevocation: {
        canaryPercent: 100,
        coreDisableLegacyModelResolve: 1,
        cutoverUsersSucceeded: s4AllOk.length,
        cutoverResolveModelCalls: 0,
        legacyPythonPoolBlocked: true,
        crudHealthyAfterRevocation: true,
      },
    },
    security: {
      secretLeakCount: secretLeaks,
      totalStubCalls: stubCalls,
    },
  };

  writeFileSync(join(outDir, 'm7-canary-drill-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  const md = [
    '# M7 · 分阶段灰度切流与回退全栈演练报告',
    '',
    `生成时间：${report.generatedAt} ｜ 环境：隔离全栈双 \`ai-orchestrator\` 池并行（\`ai-primary\` 仅持 \`CORE_AI_KEY\` 走 Python；\`ai-canary\` 仅持 \`CORE_AI_GATEWAY_KEY\` 走 Go 网关，无 \`CORE_AI_KEY\`）+ 真实 BFF 分流路由 + Go Core + Postgres/Redis（**未调用真实付费模型 \`eval:*\`**）。`,
    '',
    '## 四阶段实测结果',
    '',
    '| 阶段 | 配置 | 核对结果 |',
    '| --- | --- | --- |',
    `| **Stage 1 · 隔离账号灰度** | \`BFF_AI_CANARY_USER_IDS=<isolated>\`, \`PERCENT=0\` | 隔离账号探测 + ChatBI 查询全走 Go 网关（\`0\` 次 \`ResolveModel\`、\`0\` 双发）；对照账号保持 primary；M5 提权对话 \`0\` 模型调用拒绝；G10 撤权旧令牌立即 \`401\` 且重登 \`ai_query\` 被拒；伴随 CRUD P95 \`${s1CrudP95Ms} ms\` |`,
    `| **Stage 2 · 稳定用户分组扩量** | \`BFF_AI_CANARY_PERCENT=50\` | 6 个账号两轮重复请求 100% 稳定钉住同一路径（\`canary=${s2CanaryUsers}\` / \`primary=${s2PrimaryUsers}\`，零跨轮抖动） |`,
    `| **Stage 3 · 兼容期零停机回退** | \`USER_IDS=""\`, \`PERCENT=0\` | 隔离账号平滑切回 primary 池，\`0\` 错误 |`,
    `| **Stage 4 · 全量切流 + 撤销旧接口** | \`PERCENT=100\` + \`CORE_DISABLE_LEGACY_MODEL_RESOLVE=1\` | 全量用户走 Go 网关成功（\`0\` 次 \`ResolveModel\`）；旧 Python 池调用被永久拒绝；普通 CRUD 保持 HTTP \`200\`；全链路日志 \`0\` 密钥泄露 |`,
    '',
  ].join('\n');
  writeFileSync(join(outDir, 'm7-canary-drill-report.md'), md, 'utf8');
  console.log('\n[M7-CANARY] ALL 4 STAGES PASSED. Report written to examples/demos/m7-baseline/m7-canary-drill-report.md');
  console.log(JSON.stringify(report, null, 2));
} finally {
  for (const proc of Array.from(persistentProcs)) {
    try { proc.kill('SIGKILL'); } catch {}
  }
  try { modelStub.close(); } catch {}
  try { compose(['down', '-v', '--remove-orphans']); } catch {}
  try { rmSync(coreBin, { force: true }); } catch {}
}
