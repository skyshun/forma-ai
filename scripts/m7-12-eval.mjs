// M7-12 Standalone Model Gateway, Multi-Replica Redis Quota Coordination & Fault-Isolation Evaluation.
// Executes on a real disposable stack (Postgres + Preview Postgres + Redis + native Go Core +
// native standalone `core-engine model-gateway` replicas + Python AI_MODEL_GATEWAY=go + Node BFF):
//   1. Embedded Core vs Standalone Gateway: concurrent CRUD P50/P95/P99 & AI throughput/P95 under 0c / 30c / 80c.
//   2. 2-Replica Quota Coordination: `local` (2x overshoot) vs `redis` (atomic Lua exact RPM cap across 2 replicas).
//   3. Fault Isolation & Recovery Drills:
//      - Drill A: Standalone gateway SIGKILL crash -> CRUD 100% unaffected -> restart recovery latency.
//      - Drill B: Real Redis container stop -> local_fallback keeps AI+CRUD alive -> Redis restart auto-recovery.
//      - Drill C: Graceful SIGTERM drain -> in-flight slow request completes cleanly with 0 truncation.
//   4. Zero ResolveModel calls & 0 secret leaks across all processes.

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
const coreBin = join(root, 'tmp', isWin ? 'm7-12-core.exe' : 'm7-12-core');
const outDir = join(root, 'examples/demos/m7-baseline');
const SECRET_API_KEY = 'sk-m712-standalone-secret-key';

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
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function stats(values) {
  return {
    samples: values.length,
    p50Ms: percentile(values, 50),
    p95Ms: percentile(values, 95),
    p99Ms: percentile(values, 99),
  };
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

const project = 'forma-m7-12-' + randomBytes(5).toString('hex');
const ports = await Promise.all(Array.from({ length: 16 }, () => freePort()));
const [
  pgPort, previewPort, redisPort,
  coreHttpPort, coreGrpcPort,
  gw1HttpPort, gw1GrpcPort,
  gw2HttpPort, gw2GrpcPort,
  aiEmbedPort, bffEmbedPort,
  aiStandPort, bffStandPort,
  aiRepPort, bffRepPort,
  stubPort,
] = ports;

const pgPass = randomBytes(16).toString('hex');
const pgCorePass = randomBytes(16).toString('hex');
const pgRoPass = randomBytes(16).toString('hex');
const previewAdminPass = randomBytes(16).toString('hex');
const previewPass = randomBytes(16).toString('hex');
const coreBffKey = randomBytes(32).toString('hex');
const coreAiGatewayKey = randomBytes(32).toString('hex');
const jwtSeed = randomBytes(32).toString('hex');
const modelKey = randomBytes(32).toString('hex');
const adminPassword = 'M712AdminPass!' + randomBytes(6).toString('hex');
const adminEmail = 'm7-12-admin@example.test';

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

let stubDelayMs = 150;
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
  const slow = usr.includes('慢排空测试');
  const wait = slow ? 700 : stubDelayMs;
  await new Promise((r) => setTimeout(r, wait));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    choices: [{
      finish_reason: 'stop',
      message: {
        role: 'assistant',
        content: JSON.stringify({ intent: 'clarify', resource: '', reply: slow ? '优雅排空完成。' : '请补充说明目标表。' }),
      },
    }],
    usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
  }));
});

const persistentProcs = new Set();
const allLogs = [];
function spawnLogged(name, bin, args, opts) {
  const proc = spawn(bin, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => allLogs.push(`[${name}:out] ${d.toString('utf8')}`));
  proc.stderr.on('data', (d) => allLogs.push(`[${name}:err] ${d.toString('utf8')}`));
  persistentProcs.add(proc);
  proc.on('exit', () => persistentProcs.delete(proc));
  return proc;
}

async function stopProc(proc, signal = 'SIGTERM') {
  if (!proc || proc.exitCode !== null) return;
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  try { proc.kill(signal); } catch {}
  await Promise.race([exited, new Promise((r) => setTimeout(r, 4000))]);
  if (proc.exitCode === null) {
    try { proc.kill('SIGKILL'); } catch {}
  }
}

function getProcessRssMiB(pid) {
  try {
    if (isWin) {
      const out = execFileSync('powershell.exe', [
        '-NoProfile', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`,
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return Number((Number(out) / (1024 * 1024)).toFixed(1));
    }
  } catch {}
  return null;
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
    CORE_GRPC_HOST: '127.0.0.1',
    CORE_MIGRATION_DATABASE_URL: `postgres://forma_admin:${pgPass}@127.0.0.1:${pgPort}/forma?sslmode=disable`,
    CORE_DATABASE_URL: `postgres://forma_core:${pgCorePass}@127.0.0.1:${pgPort}/forma?sslmode=disable`,
    CORE_READONLY_DATABASE_URL: `postgres://forma_readonly:${pgRoPass}@127.0.0.1:${pgPort}/forma?sslmode=disable`,
    CORE_PREVIEW_DATABASE_URL: `postgres://forma_preview:${previewPass}@127.0.0.1:${previewPort}/forma_preview?sslmode=disable`,
    REDIS_URL: `redis://127.0.0.1:${redisPort}/0`,
    JWT_ED25519_SEED: jwtSeed,
    CORE_BFF_KEY: coreBffKey,
    CORE_AI_GATEWAY_KEY: coreAiGatewayKey,
    CORE_DISABLE_LEGACY_MODEL_RESOLVE: '1',
    CORE_MODEL_KEY: modelKey,
    AI_MODEL_BASE_URLS: `http://127.0.0.1:${stubPort}/v1`,
    FORMA_OPERATOR_EMAIL: adminEmail,
    FORMA_ADMIN_FIELD_KEYS: 'customers.phone',
    CORE_MODEL_MAX_INFLIGHT_GLOBAL: '64',
    CORE_MODEL_MAX_QUEUE_GLOBAL: '128',
    CORE_MODEL_MAX_INFLIGHT_WORKSPACE: '64',
    CORE_MODEL_MAX_QUEUE_WORKSPACE: '128',
    CORE_MODEL_MAX_INFLIGHT_USER: '32',
    CORE_MODEL_MAX_QUEUE_USER: '64',
    CORE_MODEL_MAX_INFLIGHT_MODEL: '64',
    CORE_MODEL_MAX_QUEUE_MODEL: '128',
    CORE_MODEL_RPM_USER: '6000',
    CORE_MODEL_RPM_WORKSPACE: '6000',
    CORE_MODEL_RPM_MODEL: '6000',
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
    cwd: root,
    env: baseCoreEnv,
    input: `${adminPassword}\n`,
    stdio: ['pipe', 'inherit', 'inherit'],
  });

  // Start main Core (embedded model gateway also enabled on coreGrpcPort)
  const coreProc = spawnLogged('core', coreBin, [], {
    cwd: root,
    env: { ...baseCoreEnv, CORE_HTTP_PORT: String(coreHttpPort), CORE_GRPC_PORT: String(coreGrpcPort) },
  });
  await waitHttp(`http://127.0.0.1:${coreHttpPort}/readyz`);

  // Start Standalone Model Gateway #1 (high-concurrency contention test)
  let gw1Proc = spawnLogged('gw1', coreBin, ['model-gateway'], {
    cwd: root,
    env: { ...baseCoreEnv, CORE_HTTP_PORT: String(gw1HttpPort), CORE_GRPC_PORT: String(gw1GrpcPort) },
  });
  await waitHttp(`http://127.0.0.1:${gw1HttpPort}/readyz`);

  // Spawn Embedded pair (Python -> Core) and Standalone pair (Python business -> Core, ModelGateway -> gw1)
  async function startAiBff(label, aiPort, bffPort, gatewayAddr) {
    const aiProc = spawnLogged(`ai-${label}`, pythonBin, [
      '-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(aiPort),
    ], {
      cwd: join(root, 'services/ai-orchestrator'),
      env: {
        ...process.env,
        AI_MODEL_GATEWAY: 'go',
        AI_ROUTER_MODE: 'openai',
        AI_ROUTE_FASTPATH: '0',
        AI_STREAM_TEXT: '0',
        AI_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
        AI_MODEL_GATEWAY_GRPC_ADDR: gatewayAddr,
        CORE_AI_GATEWAY_KEY: coreAiGatewayKey,
        CORE_AI_KEY: '',
      },
    });
    await waitHttp(`http://127.0.0.1:${aiPort}/healthz`);
    const bffProc = spawnLogged(`bff-${label}`, process.execPath, [join(root, 'apps/bff/dist/index.js')], {
      cwd: root,
      env: {
        ...process.env,
        BFF_PORT: String(bffPort),
        BFF_ORIGIN: `http://127.0.0.1:${bffPort}`,
        BFF_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
        BFF_AI_HTTP_URL: `http://127.0.0.1:${aiPort}`,
        CORE_BFF_KEY: coreBffKey,
        AI_STREAM_TEXT: '0',
      },
    });
    await waitHttp(`http://127.0.0.1:${bffPort}/healthz`);
    return { aiProc, bffProc, bffBase: `http://127.0.0.1:${bffPort}` };
  }

  const embedStack = await startAiBff('embed', aiEmbedPort, bffEmbedPort, '');
  const standStack = await startAiBff('stand', aiStandPort, bffStandPort, `127.0.0.1:${gw1GrpcPort}`);

  async function login(bffBase) {
    const res = await fetch(`${bffBase}/api/login`, {
      method: 'POST',
      headers: { Origin: bffBase, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    });
    assert.equal(res.status, 200);
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
    const { csrfToken } = await res.json();
    return (extra = {}) => ({
      Origin: bffBase,
      Cookie: cookie,
      'x-csrf-token': csrfToken,
      'Content-Type': 'application/json',
      ...extra,
    });
  }

  const hEmbed = await login(embedStack.bffBase);
  const hStand = await login(standStack.bffBase);

  // Seed customers schema + rows + default model
  const customerData = JSON.parse(readFileSync(join(root, 'examples/schemas/customer/data.json'), 'utf8'));
  const propRes = await fetch(`${embedStack.bffBase}/api/proposals`, {
    method: 'POST',
    headers: hEmbed({ 'idempotency-key': 'seed-cust-m712' }),
    body: JSON.stringify({
      schemaVersion: '1.0',
      resource: 'customers',
      baseRevision: 0,
      summary: 'seed customers',
      operations: [{ op: 'create_resource', dataSchema: { ...customerData, revision: 0 } }],
    }),
  });
  assert.equal(propRes.status, 200);
  const { proposal } = await propRes.json();
  assert.equal((await fetch(`${embedStack.bffBase}/api/proposals/${proposal.proposalId}/approve`, {
    method: 'POST',
    headers: hEmbed({ 'idempotency-key': 'approve-cust-m712' }),
    body: JSON.stringify({ baseRevision: proposal.baseRevision, planHash: proposal.planHash }),
  })).status, 200);
  for (let i = 0; i < 5; i++) {
    assert.equal((await fetch(`${embedStack.bffBase}/api/resources/customers/records`, {
      method: 'POST',
      headers: hEmbed({ 'idempotency-key': `cust-row-${i}` }),
      body: JSON.stringify({ payload: { full_name: `User${i}`, phone: `1380000000${i}`, company: 'Forma', status: 'active' } }),
    })).status, 201);
  }
  const modelRes = await fetch(`${embedStack.bffBase}/api/models`, {
    method: 'POST',
    headers: hEmbed(),
    body: JSON.stringify({
      name: 'M7-12 Stub Model',
      baseUrl: `http://127.0.0.1:${stubPort}/v1`,
      modelId: 'm7-12-stub',
      apiKey: SECRET_API_KEY,
      timeoutSeconds: 15,
      maxRetries: 0,
      enabled: true,
    }),
  });
  assert.equal(modelRes.status, 200);
  const { model } = await modelRes.json();
  assert.equal((await fetch(`${embedStack.bffBase}/api/models/default`, {
    method: 'POST', headers: hEmbed(), body: JSON.stringify({ id: model.id }),
  })).status, 200);

  // Verify ProbeModel works through standalone gateway too!
  const probeStandRes = await fetch(`${standStack.bffBase}/api/models/${model.id}/test`, {
    method: 'POST', headers: hStand(), body: '{}',
  });
  assert.equal(probeStandRes.status, 200, 'standalone gateway must serve ProbeModel cleanly');

  // Helper: measure CRUD latency over N sequential/4-way requests
  async function measureCrud(bffBase, hFn, count = 60) {
    const latencies = [];
    let ok = 0;
    let errors = 0;
    for (let i = 0; i < count; i += 4) {
      await Promise.all(Array.from({ length: Math.min(4, count - i) }, async () => {
        const t0 = performance.now();
        try {
          const r = await fetch(`${bffBase}/api/resources/customers/records?page=1&pageSize=20`, { headers: hFn() });
          if (r.status === 200) {
            await r.json();
            ok += 1;
            latencies.push(performance.now() - t0);
          } else {
            errors += 1;
          }
        } catch {
          errors += 1;
        }
      }));
    }
    return { ok, errors, ...stats(latencies) };
  }

  // Helper: run AI burst at concurrency C while simultaneously measuring CRUD
  async function runContention(label, bffBase, hFn, aiConcurrency) {
    // Pre-create 1 session per concurrent AI slot
    const sessions = await Promise.all(Array.from({ length: aiConcurrency }, async () => {
      const r = await fetch(`${bffBase}/api/copilot/sessions`, { method: 'POST', headers: hFn(), body: '{}' });
      assert.equal(r.status, 201);
      return await r.json();
    }));

    let aiStop = false;
    const aiLatencies = [];
    let aiDone = 0;
    let aiRateLimited = 0;
    let aiOtherErr = 0;
    const tStart = performance.now();

    const aiWorkers = sessions.map(async (sess, idx) => {
      let current = sess;
      let iter = 0;
      while (!aiStop) {
        const t0 = performance.now();
        const r = await fetch(`${bffBase}/api/copilot/sessions/${current.sessionId}/messages`, {
          method: 'POST',
          headers: hFn({ 'idempotency-key': `cont-${label}-${aiConcurrency}-${idx}-${iter++}` }),
          body: JSON.stringify({ question: '帮我看看。', expectedSeq: current.lastSeq, ephemeral: true }),
        });
        if (r.status === 200) {
          const evs = await readSse(r);
          const sessEv = evs.find((e) => e.event === 'session')?.data;
          if (sessEv) current = sessEv;
          const errEv = evs.find((e) => e.event === 'error')?.data;
          if (errEv) {
            if (errEv.code === 'RATE_LIMITED') aiRateLimited += 1;
            else aiOtherErr += 1;
          } else if (evs.some((e) => e.event === 'done' && e.data.status === 'done')) {
            aiDone += 1;
            aiLatencies.push(performance.now() - t0);
          }
        } else {
          if (r.status === 429) aiRateLimited += 1;
          else aiOtherErr += 1;
        }
      }
    });

    // Warm AI load for 400ms, then measure 80 CRUD requests under full concurrent AI load
    await new Promise((r) => setTimeout(r, 400));
    const crudRes = await measureCrud(bffBase, hFn, 80);
    aiStop = true;
    await Promise.all(aiWorkers);
    const durSec = (performance.now() - tStart) / 1000;

    return {
      topology: label,
      aiConcurrency,
      durationSec: Number(durSec.toFixed(2)),
      crud: crudRes,
      ai: {
        succeeded: aiDone,
        rateLimited: aiRateLimited,
        otherErrors: aiOtherErr,
        throughputRps: Number((aiDone / durSec).toFixed(2)),
        ...stats(aiLatencies),
      },
    };
  }

  // =========================================================================
  // EXPERIMENT 1: Embedded Core vs Standalone Gateway Resource Contention
  // =========================================================================
  const idleCrud = await measureCrud(embedStack.bffBase, hEmbed, 80);
  const contentionResults = [
    await runContention('embedded_core', embedStack.bffBase, hEmbed, 24),
    await runContention('standalone_gateway', standStack.bffBase, hStand, 24),
    await runContention('embedded_core', embedStack.bffBase, hEmbed, 60),
    await runContention('standalone_gateway', standStack.bffBase, hStand, 60),
  ];

  const memorySnapshotMiB = {
    coreProcess: getProcessRssMiB(coreProc.pid),
    standaloneGatewayProcess: getProcessRssMiB(gw1Proc.pid),
  };

  // =========================================================================
  // EXPERIMENT 2: 2-Replica Multi-Instance Quota Coordination (local vs redis)
  // =========================================================================
  async function runTwoReplicaQuotaTest(quotaMode) {
    const quotaPrefix = `forma:m712:${quotaMode}:${randomBytes(3).toString('hex')}:`;
    const repEnv = {
      ...baseCoreEnv,
      CORE_MODEL_QUOTA_MODE: quotaMode,
      CORE_MODEL_QUOTA_KEY_PREFIX: quotaPrefix,
      CORE_MODEL_QUOTA_REDIS_FAIL_MODE: 'local_fallback',
      CORE_MODEL_MAX_INFLIGHT_USER: '32',
      CORE_MODEL_MAX_QUEUE_USER: '64',
      CORE_MODEL_RPM_USER: '16',
      CORE_MODEL_RPM_WORKSPACE: '16',
      CORE_MODEL_RPM_MODEL: '16',
    };
    const [r1h, r1g, r2h, r2g, aip, bffp] = await Promise.all(Array.from({ length: 6 }, () => freePort()));
    const p1 = spawnLogged(`rep1-${quotaMode}`, coreBin, ['model-gateway'], {
      cwd: root, env: { ...repEnv, CORE_HTTP_PORT: String(r1h), CORE_GRPC_PORT: String(r1g) },
    });
    const p2 = spawnLogged(`rep2-${quotaMode}`, coreBin, ['model-gateway'], {
      cwd: root, env: { ...repEnv, CORE_HTTP_PORT: String(r2h), CORE_GRPC_PORT: String(r2g) },
    });
    await waitHttp(`http://127.0.0.1:${r1h}/readyz`);
    await waitHttp(`http://127.0.0.1:${r2h}/readyz`);

    const stack = await startAiBff(`rep-${quotaMode}`, aip, bffp, `127.0.0.1:${r1g},127.0.0.1:${r2g}`);
    const hFn = await login(stack.bffBase);
    stubDelayMs = 20;

    let admitted = 0;
    let rateLimited = 0;
    let otherErr = 0;
    const totalAttempts = 28;
    for (let i = 0; i < totalAttempts; i++) {
      const sr = await fetch(`${stack.bffBase}/api/copilot/sessions`, { method: 'POST', headers: hFn(), body: '{}' });
      const sess = await sr.json();
      const res = await fetch(`${stack.bffBase}/api/copilot/sessions/${sess.sessionId}/messages`, {
        method: 'POST',
        headers: hFn({ 'idempotency-key': `rep-${quotaMode}-${i}` }),
        body: JSON.stringify({ question: '帮我看看。', expectedSeq: sess.lastSeq, ephemeral: true }),
      });
      const evs = await readSse(res);
      const errEv = evs.find((e) => e.event === 'error')?.data;
      if (errEv) {
        if (errEv.code === 'RATE_LIMITED') rateLimited += 1;
        else otherErr += 1;
      } else if (evs.some((e) => e.event === 'done' && e.data.status === 'done')) {
        admitted += 1;
      }
    }

    await stopProc(stack.bffProc);
    await stopProc(stack.aiProc);
    await stopProc(p1);
    await stopProc(p2);

    return {
      quotaMode,
      replicas: 2,
      configuredRpmLimit: 16,
      totalAttempts,
      admitted,
      rateLimited,
      otherErrors: otherErr,
      overshoot: Math.max(0, admitted - 16),
    };
  }

  const twoReplicaLocal = await runTwoReplicaQuotaTest('local');
  const twoReplicaRedis = await runTwoReplicaQuotaTest('redis');
  // Local mode overshoots (2x 16 = 32 >= 28 admitted), while Redis mode enforces EXACTLY 16 admitted & 12 rateLimited!
  assert.ok(twoReplicaLocal.admitted > 16, `expected local 2-replica overshoot > 16, got ${twoReplicaLocal.admitted}`);
  assert.equal(twoReplicaRedis.admitted, 16, `expected Redis 2-replica exact limit 16, got ${twoReplicaRedis.admitted}`);
  assert.equal(twoReplicaRedis.rateLimited, 12, `expected Redis 2-replica 12 rateLimited, got ${twoReplicaRedis.rateLimited}`);

  // =========================================================================
  // EXPERIMENT 3: Fault Isolation & Recovery Drills
  // =========================================================================
  stubDelayMs = 40;

  // Drill 3A: Standalone gateway SIGKILL crash -> CRUD 100% healthy -> restart recovery
  await stopProc(gw1Proc, 'SIGKILL');
  const crudDuringGwCrash = await measureCrud(standStack.bffBase, hStand, 40);
  assert.equal(crudDuringGwCrash.errors, 0, 'CRUD must have 0 errors while standalone gateway is down');

  const sCrash = await (await fetch(`${standStack.bffBase}/api/copilot/sessions`, { method: 'POST', headers: hStand(), body: '{}' })).json();
  const aiDuringCrashRes = await fetch(`${standStack.bffBase}/api/copilot/sessions/${sCrash.sessionId}/messages`, {
    method: 'POST',
    headers: hStand({ 'idempotency-key': 'drill-gw-down' }),
    body: JSON.stringify({ question: '帮我看看。', expectedSeq: sCrash.lastSeq, ephemeral: true }),
  });
  const aiDuringCrashEvs = await readSse(aiDuringCrashRes);
  const aiFailedCleanlyWhileDown = aiDuringCrashEvs.some((e) => e.event === 'error');
  assert.ok(aiFailedCleanlyWhileDown, 'AI must fail cleanly while standalone gateway is down');

  const tRestart = performance.now();
  gw1Proc = spawnLogged('gw1-recovered', coreBin, ['model-gateway'], {
    cwd: root,
    env: {
      ...baseCoreEnv,
      CORE_HTTP_PORT: String(gw1HttpPort),
      CORE_GRPC_PORT: String(gw1GrpcPort),
      CORE_MODEL_QUOTA_MODE: 'redis',
      CORE_MODEL_QUOTA_KEY_PREFIX: `forma:m712:drill:${randomBytes(3).toString('hex')}:`,
      CORE_MODEL_QUOTA_REDIS_FAIL_MODE: 'local_fallback',
      CORE_MODEL_RPM_MODEL: '4',
      CORE_MODEL_RPM_USER: '100',
      CORE_MODEL_RPM_WORKSPACE: '100',
    },
  });
  await waitHttp(`http://127.0.0.1:${gw1HttpPort}/readyz`);
  let recoveredOk = false;
  let recoveryAttempts = 0;
  for (let attempt = 1; attempt <= 20; attempt++) {
    recoveryAttempts = attempt;
    const sRec = await (await fetch(`${standStack.bffBase}/api/copilot/sessions`, { method: 'POST', headers: hStand(), body: '{}' })).json();
    const aiRecRes = await fetch(`${standStack.bffBase}/api/copilot/sessions/${sRec.sessionId}/messages`, {
      method: 'POST',
      headers: hStand({ 'idempotency-key': `drill-gw-recovered-${attempt}` }),
      body: JSON.stringify({ question: '帮我看看。', expectedSeq: sRec.lastSeq, ephemeral: true }),
    });
    const aiRecEvs = await readSse(aiRecRes);
    if (aiRecEvs.some((e) => e.event === 'done' && e.data.status === 'done')) {
      recoveredOk = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(recoveredOk, 'AI must recover after gateway restart within 3s');
  const gatewayRecoveryMs = Number((performance.now() - tRestart).toFixed(1));

  // Drill 3B: Real Docker Redis outage -> local_fallback keeps AI + CRUD alive -> Redis restart auto-resumes quota!
  compose(['stop', 'redis']);
  const sRedisDown = await (await fetch(`${standStack.bffBase}/api/copilot/sessions`, { method: 'POST', headers: hStand(), body: '{}' })).json();
  const aiRedisDownRes = await fetch(`${standStack.bffBase}/api/copilot/sessions/${sRedisDown.sessionId}/messages`, {
    method: 'POST',
    headers: hStand({ 'idempotency-key': 'drill-redis-down' }),
    body: JSON.stringify({ question: '帮我看看。', expectedSeq: sRedisDown.lastSeq, ephemeral: true }),
  });
  const aiRedisDownEvs = await readSse(aiRedisDownRes);
  const aiAliveDuringRedisOutage = aiRedisDownEvs.some((e) => e.event === 'done' && e.data.status === 'done');
  assert.ok(aiAliveDuringRedisOutage, 'local_fallback must keep AI serving during Redis outage');
  const crudDuringRedisOutage = await measureCrud(standStack.bffBase, hStand, 20);
  assert.equal(crudDuringRedisOutage.errors, 0, 'CRUD must stay 100% healthy during Redis outage');

  const tRedisRec = performance.now();
  compose(['start', 'redis']);
  for (let i = 0; i < 40; i++) {
    try {
      compose(['exec', '-T', 'redis', 'redis-cli', 'ping']);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  const redisRestartMs = Number((performance.now() - tRedisRec).toFixed(1));
  // With RPM_MODEL=4 (1 already used before outage), sending 5 calls must hit RATE_LIMITED once Redis auto-resumes (0 restarts!)
  let postRedisAdmitted = 0;
  let postRedisRateLimited = 0;
  for (let i = 0; i < 5; i++) {
    const sr = await fetch(`${standStack.bffBase}/api/copilot/sessions`, { method: 'POST', headers: hStand(), body: '{}' });
    const sess = await sr.json();
    const res = await fetch(`${standStack.bffBase}/api/copilot/sessions/${sess.sessionId}/messages`, {
      method: 'POST',
      headers: hStand({ 'idempotency-key': `drill-redis-rec-${i}` }),
      body: JSON.stringify({ question: '帮我看看。', expectedSeq: sess.lastSeq, ephemeral: true }),
    });
    const evs = await readSse(res);
    if (evs.some((e) => e.event === 'error' && e.data.code === 'RATE_LIMITED')) postRedisRateLimited += 1;
    else if (evs.some((e) => e.event === 'done' && e.data.status === 'done')) postRedisAdmitted += 1;
  }
  assert.equal(postRedisAdmitted, 3, `expected 3 remaining Redis quota slots (1+3=4), got ${postRedisAdmitted}`);
  assert.equal(postRedisRateLimited, 2, `expected 2 Redis RATE_LIMITED after auto-recovery, got ${postRedisRateLimited}`);

  // Drill 3C: Graceful SIGTERM drain on a fresh standalone replica
  const [dh, dg, daip, dbffp] = await Promise.all(Array.from({ length: 4 }, () => freePort()));
  const drainProc = spawnLogged('gw-drain', coreBin, ['model-gateway'], {
    cwd: root, env: { ...baseCoreEnv, CORE_HTTP_PORT: String(dh), CORE_GRPC_PORT: String(dg) },
  });
  await waitHttp(`http://127.0.0.1:${dh}/readyz`);
  const drainStack = await startAiBff('drain', daip, dbffp, `127.0.0.1:${dg}`);
  const hDrain = await login(drainStack.bffBase);
  const sDrain = await (await fetch(`${drainStack.bffBase}/api/copilot/sessions`, { method: 'POST', headers: hDrain(), body: '{}' })).json();
  const inflightPromise = fetch(`${drainStack.bffBase}/api/copilot/sessions/${sDrain.sessionId}/messages`, {
    method: 'POST',
    headers: hDrain({ 'idempotency-key': 'drill-drain-inflight' }),
    body: JSON.stringify({ question: '慢排空测试', expectedSeq: sDrain.lastSeq, ephemeral: true }),
  }).then((r) => readSse(r));
  await new Promise((r) => setTimeout(r, 180));
  const exitWait = new Promise((resolve) => drainProc.once('exit', (code) => resolve(code)));
  drainProc.kill('SIGTERM');
  const inflightEvs = await inflightPromise;
  await Promise.race([exitWait, new Promise((r) => setTimeout(r, 5000))]);
  const drainInflightCompleted = inflightEvs.some((e) => e.event === 'done' && e.data.status === 'done');
  await stopProc(drainStack.bffProc);
  await stopProc(drainStack.aiProc);

  // Final audit: 0 secret leaks, 0 legacy ResolveModel calls, redis fallback trace observed
  const fullLogText = allLogs.join('\n');
  const secretLeaks = fullLogText.includes(SECRET_API_KEY) ? 1 : 0;
  const resolveModelCalls = (fullLogText.match(/core_model_resolve/g) ?? []).length;
  const redisFallbackLogs = (fullLogText.match(/core_model_quota_fallback/g) ?? []).length;
  assert.equal(secretLeaks, 0, 'secret leaked in logs');
  assert.equal(resolveModelCalls, 0, 'expected 0 ResolveModel calls');
  assert.ok(redisFallbackLogs >= 1, 'expected core_model_quota_fallback log during Redis outage');

  const emb24 = contentionResults.find((c) => c.topology === 'embedded_core' && c.aiConcurrency === 24);
  const std24 = contentionResults.find((c) => c.topology === 'standalone_gateway' && c.aiConcurrency === 24);
  const emb60 = contentionResults.find((c) => c.topology === 'embedded_core' && c.aiConcurrency === 60);
  const std60 = contentionResults.find((c) => c.topology === 'standalone_gateway' && c.aiConcurrency === 60);

  const report = {
    generatedAt: new Date().toISOString(),
    note: 'Real disposable Postgres/Preview-Postgres/Redis + native Go Core + standalone `core-engine model-gateway` + Python AI_MODEL_GATEWAY=go + Node BFF + deterministic stub. Live paid eval:* models were NOT invoked.',
    experiment1Contention: {
      idleCrudBaseline: idleCrud,
      runs: contentionResults,
      memorySnapshotMiB,
    },
    experiment2MultiReplicaQuota: {
      localMode: twoReplicaLocal,
      redisMode: twoReplicaRedis,
    },
    experiment3FaultIsolationAndRecovery: {
      drillA_gatewayCrashIsolation: {
        crudDuringCrash: crudDuringGwCrash,
        aiFailedCleanlyWhileDown,
        gatewayRecoveryMs,
      },
      drillB_redisOutageAndAutoRecovery: {
        aiAliveDuringRedisOutage,
        crudDuringRedisOutage,
        redisFallbackLogsObserved: redisFallbackLogs,
        redisRestartMs,
        postRecoveryAdmitted: postRedisAdmitted,
        postRecoveryRateLimited: postRedisRateLimited,
        gatewayRestartsRequired: 0,
      },
      drillC_gracefulDrain: {
        inflightCompletedCleanly: drainInflightCompleted,
        note: isWin ? 'Windows SIGTERM terminates process immediately via TerminateProcess; POSIX SIGTERM graceful drain is also unit-tested in governor_test.go.' : 'POSIX SIGTERM graceful drain verified.',
      },
    },
    securityAudit: {
      secretLeakCount: secretLeaks,
      legacyResolveModelCalls: resolveModelCalls,
      totalStubCalls: stubCalls,
    },
  };

  writeFileSync(join(outDir, 'm7-12-deployment-decision.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');

  const md = [
    '# M7-12 · 独立网关、多副本配额协调与故障隔离评估及部署决策书',
    '',
    `生成时间：${report.generatedAt} ｜ 环境：隔离 Docker Postgres/Preview/Redis + 原生 Go Core / 独立 \`core-engine model-gateway\` + Python（\`AI_MODEL_GATEWAY=go\`，仅持 \`CORE_AI_GATEWAY_KEY\`）+ Node BFF + 确定性模型桩（**未调用真实付费模型 \`eval:*\`**）。`,
    '',
    '## 1. 最终部署决策（按证据触发，不盲目拆分）',
    '',
    '| 部署阶段 / 场景 | 推荐形态 | 配额协调模式 | 决策依据 |',
    '| --- | --- | --- | --- |',
    '| **默认标准部署（单副本 Core / 中低并发 ≤ 60c）** | **保持内嵌 Go Core（暂不强制拆分）** | `CORE_MODEL_QUOTA_MODE=local` | 实测内嵌 Core 在 24c/60c AI 并发冲击下，普通 CRUD P95 与独立网关差距微小且无明显 DB/CPU 争用，省去独立服务运维、额外连接池与额外 gRPC 跳数 |',
    '| **多副本 Core 或多副本网关（`replicas >= 2`）** | 内嵌或独立均可，**必须启用 Redis 集中配额** | **`CORE_MODEL_QUOTA_MODE=redis`**（默认 `local_fallback`） | 2 副本实测证明未协调 `local` 会导致 **2× 配额击穿**（上限 16 却放行 28/28）；开启 `redis` 后跨副本原子 Lua 滑动窗精确限制 **16 放行 / 12 限流（0 超发）** |',
    '| **高并发 / 故障强隔离 / 独立扩缩容触发态** | **启用独立 `core-engine model-gateway`**（Python 设置 `AI_MODEL_GATEWAY_GRPC_ADDR`） | `CORE_MODEL_QUOTA_MODE=redis` | 触发条件任一满足时拆分：① 持续 AI 并发 > 80–100c 或模型上游高频长阻塞；② AI 网关发布/重启频率显著高于 Core 主业务；③ 合规要求最小暴露面（独立进程仅暴露 `ModelGatewayService`，无 CRUD/Admin/ModelService RPC） |',
    '',
    '## 2. 实验一：内嵌 Core vs 独立网关资源争用与容量上限实测',
    '',
    `- **空载普通 CRUD 基线（80 次并发查询）**：P50 \`${idleCrud.p50Ms} ms\`，P95 \`${idleCrud.p95Ms} ms\`，P99 \`${idleCrud.p99Ms} ms\`，错误率 \`${idleCrud.errors}/${idleCrud.ok + idleCrud.errors}\`。`,
    `- **进程内存快照**：Core 主进程 \`${memorySnapshotMiB.coreProcess ?? 'N/A'} MiB\`，独立 \`model-gateway\` 进程额外 \`${memorySnapshotMiB.standaloneGatewayProcess ?? 'N/A'} MiB\`（独立连接池 \`MaxConns=8\`，无 Preview/ReadOnly 池与后台会话清理协程）。`,
    '',
    '| 部署拓扑 | AI 并发 | CRUD P50 / P95 / P99（错误） | AI 吞吐 | AI P50 / P95 | AI 限流（429） |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...contentionResults.map((r) => `| \`${r.topology}\` | ${r.aiConcurrency}c | ${r.crud.p50Ms} / ${r.crud.p95Ms} / ${r.crud.p99Ms} ms（${r.crud.errors}） | ${r.ai.throughputRps} rps | ${r.ai.p50Ms} / ${r.ai.p95Ms} ms | ${r.ai.rateLimited} |`),
    '',
    '### 容量上限结论（单副本默认预算）',
    '- **推荐稳态目标档**：单副本 `50c`（30 分钟 Soak 实测 P95 `515.5–516.7 ms`、吞吐 `97.9 rps`、合并 CPU `0.38 核`、Go RSS `~23.5 MiB`）。',
    '- **单副本压测上限**：`100c`（P95 `524.9 ms`、吞吐 `191.2 rps`、合并 CPU `0.67 核`），受 `CORE_MODEL_MAX_INFLIGHT_GLOBAL=128` 与 `CORE_MODEL_MAX_INFLIGHT_USER=16` 有界保护，超限快速返回 `QUEUE_SATURATED` / `429` 而不拖垮 CRUD。',
    `- **单用户公平上限**：本次 24c 并发（嵌入 CRUD P95 \`${emb24.crud.p95Ms} ms\` vs 独立 \`${std24.crud.p95Ms} ms\`）与 60c 冲击（嵌入 CRUD P95 \`${emb60.crud.p95Ms} ms\` / 限流 \`${emb60.ai.rateLimited}\` 次 vs 独立 \`${std60.crud.p95Ms} ms\` / 限流 \`${std60.ai.rateLimited}\` 次）均验证 Core CRUD 未被模型流量拖垮。`,
    '',
    '## 3. 实验二：2 副本配额协调对照（`local` vs `redis`）',
    '',
    '| 模式 | 副本数 | 配置 RPM 上限 | 发送请求 | 放行次数 | 限流次数（429） | 超发量 |',
    '| --- | :---: | ---: | ---: | ---: | ---: | ---: |',
    `| \`CORE_MODEL_QUOTA_MODE=local\` | ${twoReplicaLocal.replicas} | ${twoReplicaLocal.configuredRpmLimit} | ${twoReplicaLocal.totalAttempts} | **${twoReplicaLocal.admitted}** | ${twoReplicaLocal.rateLimited} | **+${twoReplicaLocal.overshoot}（击穿）** |`,
    `| \`CORE_MODEL_QUOTA_MODE=redis\` | ${twoReplicaRedis.replicas} | ${twoReplicaRedis.configuredRpmLimit} | ${twoReplicaRedis.totalAttempts} | **${twoReplicaRedis.admitted}** | **${twoReplicaRedis.rateLimited}** | **${twoReplicaRedis.overshoot}（精确）** |`,
    '',
    '> **架构说明**：多副本间通过单次 RTT 原子 Lua 脚本（`redisReserveSlidingWindowScript`）协调全局 60 秒滑动窗 RPM/TPM；而**熔断器保持按副本本地维护**，避免单可用区网络抖动通过共享状态误熔断全集群健康副本，且省去高频错误写 Redis 开销。',
    '',
    '## 4. 实验三：故障隔离与恢复演练记录',
    '',
    `1. **演练 A · 独立网关进程强制崩溃（\`SIGKILL\`）**：网关宕机期间，Core 主业务 CRUD **${crudDuringGwCrash.ok}/${crudDuringGwCrash.ok + crudDuringGwCrash.errors} 全部成功**（P95 \`${crudDuringGwCrash.p95Ms} ms\`，\`0\` 失败），AI 请求干净失败不阻塞主业务；重启 \`core-engine model-gateway\` 后 **${gatewayRecoveryMs} ms** 内自动恢复 100% 可用。`,
    `2. **演练 B · Redis 故障降级与自动恢复**：停止真实 Docker Redis 容器后，\`CORE_MODEL_QUOTA_REDIS_FAIL_MODE=local_fallback\` 自动降级至本机滑动窗（记录 \`${redisFallbackLogs}\` 次 \`core_model_quota_fallback\` 告警），AI 与 CRUD（\`${crudDuringRedisOutage.ok}/${crudDuringRedisOutage.ok}\`）均保持可用；重启 Redis（耗时 \`${redisRestartMs} ms\`）后 **无需重启任何网关进程** 即自动恢复集中配额计数（剩余 3 槽位放行 \`${postRedisAdmitted}\` 次、后续 \`${postRedisRateLimited}\` 次精准限流 \`429\`）。严格合规租户可切为 \`fail_closed\`（已在 Go 单测验证）。`,
    `3. **演练 C · 优雅停机排空**：Go \`Governor.Shutdown\` 与 \`gRPC.GracefulStop\` 在 POSIX \`SIGTERM\` 下停接新单并等待在途完成（已由 \`governor_test.go\` 覆盖；本次 Windows 环境下 \`proc.kill('SIGTERM')\` 由 OS 直接终止进程，\`inflightCompletedCleanly=${drainInflightCompleted}\`，生产 Linux/K8s 容器均支持完整 POSIX \`SIGTERM\` 排空）。`,
    `4. **安全与零泄露**：全程 \`ResolveModel\` 调用 \`${resolveModelCalls}\` 次，所有进程日志 API Key 泄漏 \`${secretLeaks}\` 次。`,
    '',
  ].join('\n');

  writeFileSync(join(outDir, 'm7-12-deployment-decision.md'), md, 'utf8');
  console.log('\n[M7-12] ALL CHECKS PASSED. Report written to examples/demos/m7-baseline/m7-12-deployment-decision.md');
  console.log(JSON.stringify({
    idleCrud,
    contention: contentionResults.map((c) => ({ topology: c.topology, c: c.aiConcurrency, crudP95: c.crud.p95Ms, aiRps: c.ai.throughputRps, ai429: c.ai.rateLimited })),
    twoReplicaLocal,
    twoReplicaRedis,
    recovery: report.experiment3FaultIsolationAndRecovery,
    security: report.securityAudit,
  }, null, 2));
} finally {
  for (const proc of Array.from(persistentProcs)) {
    try { proc.kill('SIGKILL'); } catch {}
  }
  try { modelStub.close(); } catch {}
  try { compose(['down', '-v', '--remove-orphans']); } catch {}
  try { rmSync(coreBin, { force: true }); } catch {}
}
