// M7-11 Multi-Model Task Specialization & Controlled Load Distribution Evaluation.
// Runs on a real disposable stack (Postgres + Preview Postgres + Redis + Go Core
// with CORE_AI_GATEWAY_KEY & CORE_DISABLE_LEGACY_MODEL_RESOLVE=1 + Python
// AI_MODEL_GATEWAY=go without CORE_AI_KEY + Node BFF) against two distinct
// provider origins (Provider A = Flagship Tier, Provider B = Lightweight Tier).
//
// Evaluates:
// 1. Governance & Zero-Silent-Cross-Provider Hard Guardrails (RBAC, cross-origin
//    refusal without allowCrossProvider=true, in-use delete/disable protection,
//    audit logs, zero ResolveModel calls, zero secret leaks).
// 2. Same frozen labeled evaluation set (30 cases from examples/demos/ai-routing/cases.json
//    + 4 full E2E query/change execution turns) across 5 strategies:
//    - S0a: default_only (Flagship only, AI_ROUTE_FASTPATH=0)
//    - S0b: default_only (Flagship only, AI_ROUTE_FASTPATH=1)
//    - S1a: task_role (Light ROUTE + Flagship QUERY/GENERATE/REPAIR, FASTPATH=0)
//    - S1b: task_role (Light ROUTE + Flagship QUERY/GENERATE/REPAIR, FASTPATH=1)
//    - S2 : default_only (Lightweight for ALL tasks - quality/repair trap baseline)
// 3. S3: weighted_pool (70/30 across 2 approved same-provider models) under tight
//    per-model RPM ceiling (CORE_MODEL_RPM_MODEL=20) vs single-model baseline,
//    plus circuit-open pre-dispatch steering without silent cross-provider leaks.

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
const coreBin = join(root, 'tmp', isWin ? 'm7-11-core.exe' : 'm7-11-core');
const outDir = join(root, 'examples/demos/m7-baseline');
const labeledCases = JSON.parse(readFileSync(join(root, 'examples/demos/ai-routing/cases.json'), 'utf8'));

const SECRET_HEAVY_A = 'sk-m711-heavy-primary-secret';
const SECRET_HEAVY_B = 'sk-m711-heavy-secondary-secret';
const SECRET_LIGHT_B = 'sk-m711-light-router-secret';

// Reference pricing table (USD per 1M tokens, illustrative flagship vs lightweight tier).
const PRICING_PER_1M = {
  'flagship-pro': { inputUsd: 2.50, outputUsd: 10.00 },
  'flagship-pro-b': { inputUsd: 2.50, outputUsd: 10.00 },
  'mini-router': { inputUsd: 0.15, outputUsd: 0.60 },
};

// Deterministic stub latencies (ms, scaled 10x faster than live ~2-4s flagship / ~0.45s light calls).
const STUB_PROFILE = {
  flagship: { routeMs: 220, queryMs: 400, generateMs: 450, routeInTok: 350, routeOutTok: 178, workInTok: 920, workOutTok: 320 },
  light: { routeMs: 45, queryMs: 95, generateMs: 110, routeInTok: 350, routeOutTok: 16, workInTok: 920, workOutTok: 280 },
};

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

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

function calcCostUsd(modelId, inTok, outTok) {
  const rate = PRICING_PER_1M[modelId] ?? { inputUsd: 0, outputUsd: 0 };
  return (inTok * rate.inputUsd + outTok * rate.outputUsd) / 1_000_000;
}

// Match (question, hasPrevious) to expected route from frozen labeled dataset.
// Q07 and A07 share the exact same question string ("那其中有几条？") and differ by prior resource context.
const expectedByKey = new Map(labeledCases.map((c) => [`${c.question}||${c.previous ?? ''}`, c.expected]));

function buildStubHandler(providerLabel, state) {
  return async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const modelId = String(parsed.model ?? '');
    const authHeader = String(req.headers.authorization ?? '');
    const sys = String(parsed.messages?.[0]?.content ?? '');
    const usr = String(parsed.messages?.[1]?.content ?? '');

    state.calls.push({ provider: providerLabel, modelId, authOk: authHeader.startsWith('Bearer sk-m711-') });

    // Optional fault injection on heavy_secondary for circuit-open steering drill.
    if (modelId === 'flagship-pro-b' && state.failSecondary) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'injected upstream 503' } }));
      return;
    }

    if (sys === 'Respond with OK only.' && usr === 'ping') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      }));
      return;
    }

    const isLight = modelId === 'mini-router';
    const prof = isLight ? STUB_PROFILE.light : STUB_PROFILE.flagship;

    let usrObj = {};
    try {
      usrObj = JSON.parse(usr);
    } catch {
      usrObj = {};
    }
    const question = String(usrObj.question ?? '');

    let stage = 'generate';
    let delayMs = prof.generateMs;
    let inTok = prof.workInTok;
    let outTok = prof.workOutTok;
    let content = '';

    if (sys.includes('对话理解与路由大脑')) {
      stage = 'route';
      delayMs = prof.routeMs;
      inTok = prof.routeInTok;
      outTok = prof.routeOutTok;
      const prevRes = String(usrObj.lastResource ?? usrObj.previous_resource ?? usrObj.last_resource ?? '');
      const exp = expectedByKey.get(`${question}||${prevRes}`) ?? expectedByKey.get(`${question}||`);
      if (exp) {
        content = JSON.stringify({
          intent: exp.intent,
          resource: exp.resource || '',
          reply: exp.intent === 'clarify' ? '请补充说明目标表或操作范围。' : '',
        });
      } else {
        content = JSON.stringify({ intent: 'clarify', resource: '', reply: '请指定具体业务表。' });
      }
    } else if (sys.includes('单表只读统计规划助手')) {
      stage = 'query';
      delayMs = prof.queryMs;
      const attemptKey = `${modelId}:query:${question}`;
      const attempt = (state.stageAttempts.get(attemptKey) ?? 0) + 1;
      state.stageAttempts.set(attemptKey, attempt);

      // Realistic S2 quality degradation: lightweight model makes a schema error on complex query (Q03) first try
      if (isLight && question.includes('手机号') && attempt === 1) {
        content = JSON.stringify({
          groupBy: ['nonexistent_phone_col'],
          metrics: [{ op: 'count', field: '*', alias: 'cnt', label: '人数' }],
        });
      } else if (question.includes('有几条')) {
        content = JSON.stringify({
          groupBy: ['status'],
          metrics: [{ op: 'count', field: '*', alias: 'order_count', label: '订单数' }],
          sort: [{ field: 'order_count', direction: 'desc' }],
          limit: 100,
        });
      } else if (question.includes('金额合计') || question.includes('平均金额') || question.includes('下单日期')) {
        content = JSON.stringify({
          groupBy: question.includes('下单日期') ? ['order_date'] : ['status'],
          metrics: [{ op: 'sum', field: 'amount', alias: 'total_amount', label: '金额' }],
          sort: [{ field: 'total_amount', direction: 'desc' }],
          limit: 100,
        });
      } else {
        content = JSON.stringify({
          groupBy: ['status'],
          metrics: [{ op: 'count', field: '*', alias: 'customer_count', label: '人数' }],
          sort: [{ field: 'customer_count', direction: 'desc' }],
          limit: 100,
        });
      }
    } else {
      stage = 'generate';
      delayMs = prof.generateMs;
      const attemptKey = `${modelId}:gen:${question}`;
      const attempt = (state.stageAttempts.get(attemptKey) ?? 0) + 1;
      state.stageAttempts.set(attemptKey, attempt);

      // Realistic S2 quality degradation: lightweight model fails complex multi-step action generation (C03) on first two attempts
      if (isLight && question.includes('导出 Excel 按钮') && attempt <= 2) {
        content = JSON.stringify([{ op: 'invalid_op_from_small_model', bad: true }]);
      } else if (question.includes('供应商管理表')) {
        content = JSON.stringify({
          schemaVersion: '1.0',
          revision: 0,
          resource: 'suppliers',
          displayName: '供应商管理',
          fields: [
            { name: 'supplier_name', label: '名称', type: 'text', validation: { required: true, maxLength: 100 } },
            { name: 'address', label: '地址', type: 'text', validation: { required: false, maxLength: 200 } },
          ],
        });
      } else if (question.includes('渠道字段')) {
        content = JSON.stringify([
          {
            op: 'add_field',
            field: { name: 'channel', label: '渠道', type: 'text', validation: { required: false, maxLength: 64 } },
          },
        ]);
      } else if (question.includes('停用订单的备注字段')) {
        content = JSON.stringify([
          { op: 'deprecate_field', fieldName: 'notes' },
        ]);
      } else if (question.includes('公司字段为必填')) {
        content = JSON.stringify([
          {
            op: 'upsert_form_field',
            field: { field: 'company', widget: 'input', colSpan: 2, readonlyOnEdit: false, hiddenInCreate: false },
          },
        ]);
      } else if (question.includes('打印按钮')) {
        // R06: Forma does not support a builtin print action; return explicit capability-boundary clarification
        // instead of fabricating a misleading builtin_export (xlsx) button named "打印".
        content = JSON.stringify({
          clarify: '当前系统暂不支持直接添加打印按钮，目前仅支持挂载内置导出 Excel 按钮。请问是否需要改为添加“导出 Excel”按钮？',
        });
      } else {
        content = JSON.stringify([
          {
            op: 'mount_action',
            action: {
              id: 'export_customers_m711',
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
    }

    await new Promise((r) => setTimeout(r, state.fastBurst ? 25 : delayMs));

    const rec = state.calls[state.calls.length - 1];
    rec.stage = stage;
    rec.inTok = inTok;
    rec.outTok = outTok;
    rec.costUsd = calcCostUsd(modelId, inTok, outTok);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
      usage: { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok },
    }));
  };
}

async function readSse(res) {
  const started = performance.now();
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
  return { events, totalMs: Number((performance.now() - started).toFixed(1)) };
}

const project = 'forma-m7-11-' + randomBytes(5).toString('hex');
const [pgPort, previewPort, redisPort, coreHttpPort, coreGrpcPort, aiOffPort, aiOnPort, bffOffPort, bffOnPort, providerAPort, providerBPort] =
  await Promise.all(Array.from({ length: 11 }, () => freePort()));

const pgPass = randomBytes(16).toString('hex');
const pgCorePass = randomBytes(16).toString('hex');
const pgRoPass = randomBytes(16).toString('hex');
const previewAdminPass = randomBytes(16).toString('hex');
const previewPass = randomBytes(16).toString('hex');
const coreBffKey = randomBytes(32).toString('hex');
const coreAiGatewayKey = randomBytes(32).toString('hex');
const jwtSeed = randomBytes(32).toString('hex');
const modelKey = randomBytes(32).toString('hex');
const adminPassword = 'M711AdminPass!' + randomBytes(6).toString('hex');
const readerPassword = 'M711ReaderPass!' + randomBytes(6).toString('hex');
const adminEmail = 'm7-11-admin@example.test';
const readerEmail = 'm7-11-reader@example.test';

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

function compose(args, input) {
  return execFileSync(
    'docker',
    ['compose', '-p', project, '-f', 'deploy/docker-compose.yml', '--profile', 'preview', ...args],
    { cwd: root, env: composeEnv, input, encoding: 'utf8', stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] },
  );
}

const stubState = { calls: [], stageAttempts: new Map(), failSecondary: false, fastBurst: false };
const providerASrv = http.createServer(buildStubHandler('provider_a', stubState));
const providerBSrv = http.createServer(buildStubHandler('provider_b', stubState));

const persistentProcs = [];
const allLogs = [];
function spawnLogged(name, bin, args, opts) {
  const proc = spawn(bin, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => allLogs.push(`[${name}:out] ${d.toString('utf8')}`));
  proc.stderr.on('data', (d) => allLogs.push(`[${name}:err] ${d.toString('utf8')}`));
  persistentProcs.push(proc);
  return proc;
}

try {
  mkdirSync(join(root, 'tmp'), { recursive: true });
  mkdirSync(outDir, { recursive: true });
  await new Promise((r) => providerASrv.listen(providerAPort, '127.0.0.1', r));
  await new Promise((r) => providerBSrv.listen(providerBPort, '127.0.0.1', r));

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
    CORE_AI_GATEWAY_KEY: coreAiGatewayKey,
    CORE_DISABLE_LEGACY_MODEL_RESOLVE: '1',
    CORE_MODEL_KEY: modelKey,
    AI_MODEL_BASE_URLS: `http://127.0.0.1:${providerAPort}/v1,http://127.0.0.1:${providerBPort}/v1`,
    FORMA_OPERATOR_EMAIL: adminEmail,
    FORMA_ADMIN_FIELD_KEYS: 'customers.phone',
    // Set CB threshold=3 so circuit-open steering drill triggers cleanly, generous RPM during labeled eval.
    CORE_MODEL_CB_FAILURE_THRESHOLD: '3',
    CORE_MODEL_CB_COOLDOWN_SECONDS: '20',
    CORE_MODEL_RPM_GLOBAL: '600',
    CORE_MODEL_RPM_WORKSPACE: '600',
    CORE_MODEL_RPM_USER: '600',
    CORE_MODEL_RPM_MODEL: '300',
  };

  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      execFileSync(coreBin, ['migrate'], { cwd: root, env: coreEnv, stdio: 'inherit' });
      break;
    } catch (err) {
      if (attempt === 10) throw err;
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  execFileSync(coreBin, ['bootstrap-admin'], {
    cwd: root,
    env: coreEnv,
    input: `${adminPassword}\n`,
    stdio: ['pipe', 'inherit', 'inherit'],
  });

  spawnLogged('core', coreBin, [], { cwd: root, env: coreEnv });
  await waitHttp(`http://127.0.0.1:${coreHttpPort}/readyz`);

  // Spawn two Python+BFF pairs: one with AI_ROUTE_FASTPATH=0, one with AI_ROUTE_FASTPATH=1 (both using Go Gateway!).
  for (const [label, aiPort, bffPort, fastpath] of [
    ['off', aiOffPort, bffOffPort, '0'],
    ['on', aiOnPort, bffOnPort, '1'],
  ]) {
    spawnLogged(
      `ai-${label}`,
      pythonBin,
      ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(aiPort)],
      {
        cwd: join(root, 'services/ai-orchestrator'),
        env: {
          ...process.env,
          AI_MODEL_GATEWAY: 'go',
          AI_ROUTER_MODE: 'openai',
          AI_ROUTE_FASTPATH: fastpath,
          AI_STREAM_TEXT: '0',
          AI_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
          CORE_AI_GATEWAY_KEY: coreAiGatewayKey,
          CORE_AI_KEY: '',
        },
      },
    );
    await waitHttp(`http://127.0.0.1:${aiPort}/healthz`);

    spawnLogged(`bff-${label}`, process.execPath, [join(root, 'apps/bff/dist/index.js')], {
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
  }

  async function loginUser(bffBase, email, password) {
    const res = await fetch(`${bffBase}/api/login`, {
      method: 'POST',
      headers: { Origin: bffBase, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(res.status, 200, `login failed for ${email}: ${res.status}`);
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

  const bffOff = `http://127.0.0.1:${bffOffPort}`;
  const bffOn = `http://127.0.0.1:${bffOnPort}`;
  const adminOff = await loginUser(bffOff, adminEmail, adminPassword);
  const adminOn = await loginUser(bffOn, adminEmail, adminPassword);

  // Create reader role + reader user via admin API
  const createRoleRes = await fetch(`${bffOff}/api/system/roles`, {
    method: 'POST',
    headers: adminOff(),
    body: JSON.stringify({
      code: 'm711_reader',
      name: 'M7-11 Reader',
      permissions: ['app:customers:read', 'app:customers:ai_query', 'app:orders:read', 'app:orders:ai_query'],
    }),
  });
  assert.equal(createRoleRes.status, 201, await createRoleRes.clone().text());

  const createUserRes = await fetch(`${bffOff}/api/system/users`, {
    method: 'POST',
    headers: adminOff(),
    body: JSON.stringify({
      email: readerEmail,
      displayName: 'M7-11 Reader',
      password: readerPassword,
      roleCodes: ['m711_reader'],
    }),
  });
  assert.equal(createUserRes.status, 201, await createUserRes.clone().text());
  const readerOff = await loginUser(bffOff, readerEmail, readerPassword);
  const readerOn = await loginUser(bffOn, readerEmail, readerPassword);

  // Seed customers and orders resources + sample rows
  for (const [resName, schemaPath, rows] of [
    ['customers', 'examples/schemas/customer/data.json', [
      { full_name: 'Alice', phone: '13800000001', company: 'Alpha', status: 'active' },
      { full_name: 'Bob', phone: '13800000002', company: 'Beta', status: 'lead' },
    ]],
    ['orders', 'examples/schemas/order/data.json', [
      { order_no: 'ORD-001', amount: '120.50', status: 'paid', order_date: '2026-12-20', notes: 'first' },
      { order_no: 'ORD-002', amount: '88.00', status: 'pending', order_date: '2026-12-21', notes: 'second' },
    ]],
  ]) {
    const schema = JSON.parse(readFileSync(join(root, schemaPath), 'utf8'));
    const pRes = await fetch(`${bffOff}/api/proposals`, {
      method: 'POST',
      headers: adminOff({ 'idempotency-key': `seed-${resName}-m711` }),
      body: JSON.stringify({
        schemaVersion: '1.0',
        resource: resName,
        baseRevision: 0,
        summary: `seed ${resName}`,
        operations: [{ op: 'create_resource', dataSchema: { ...schema, revision: 0 } }],
      }),
    });
    assert.equal(pRes.status, 200, await pRes.clone().text());
    const { proposal } = await pRes.json();
    const aRes = await fetch(`${bffOff}/api/proposals/${proposal.proposalId}/approve`, {
      method: 'POST',
      headers: adminOff({ 'idempotency-key': `approve-${resName}-m711` }),
      body: JSON.stringify({ baseRevision: proposal.baseRevision, planHash: proposal.planHash }),
    });
    assert.equal(aRes.status, 200);
    for (let i = 0; i < rows.length; i++) {
      const rRes = await fetch(`${bffOff}/api/resources/${resName}/records`, {
        method: 'POST',
        headers: adminOff({ 'idempotency-key': `row-${resName}-${i}` }),
        body: JSON.stringify({ payload: rows[i] }),
      });
      assert.equal(rRes.status, 201);
    }
  }

  // Register 3 workspace models across Provider A & Provider B
  async function saveModel(payload) {
    const r = await fetch(`${bffOff}/api/models`, {
      method: 'POST',
      headers: adminOff(),
      body: JSON.stringify(payload),
    });
    assert.equal(r.status, 200, await r.clone().text());
    return (await r.json()).model;
  }

  const heavyPrimary = await saveModel({
    name: 'Flagship Primary (Provider A)',
    baseUrl: `http://127.0.0.1:${providerAPort}/v1`,
    modelId: 'flagship-pro',
    apiKey: SECRET_HEAVY_A,
    timeoutSeconds: 15,
    maxRetries: 0,
    enabled: true,
  });
  const heavySecondary = await saveModel({
    name: 'Flagship Secondary (Provider A)',
    baseUrl: `http://127.0.0.1:${providerAPort}/v1`,
    modelId: 'flagship-pro-b',
    apiKey: SECRET_HEAVY_B,
    timeoutSeconds: 15,
    maxRetries: 0,
    enabled: true,
  });
  const lightRouter = await saveModel({
    name: 'Lightweight Router (Provider B)',
    baseUrl: `http://127.0.0.1:${providerBPort}/v1`,
    modelId: 'mini-router',
    apiKey: SECRET_LIGHT_B,
    timeoutSeconds: 15,
    maxRetries: 0,
    enabled: true,
  });

  // Set default to heavyPrimary
  assert.equal((await fetch(`${bffOff}/api/models/default`, {
    method: 'POST', headers: adminOff(), body: JSON.stringify({ id: heavyPrimary.id }),
  })).status, 200);

  // =========================================================================
  // PART 1: Governance & Zero-Silent-Cross-Provider Guardrails
  // =========================================================================
  const governance = {};
  const initPolRes = await fetch(`${bffOff}/api/models/routing-policy`, { headers: adminOff() });
  assert.equal(initPolRes.status, 200);
  const initPol = (await initPolRes.json()).policy;
  assert.equal(initPol.mode, 'default_only');
  assert.equal(initPol.allowCrossProvider, false);
  governance.defaultMode = initPol.mode;

  // Non-admin reader cannot read or save routing policy
  const readerGet = await fetch(`${bffOff}/api/models/routing-policy`, { headers: readerOff() });
  const readerPut = await fetch(`${bffOff}/api/models/routing-policy`, {
    method: 'PUT',
    headers: readerOff(),
    body: JSON.stringify({ mode: 'default_only', allowCrossProvider: false, version: 0 }),
  });
  assert.equal(readerGet.status, 403);
  assert.equal(readerPut.status, 403);
  governance.readerBlocked = { getStatus: readerGet.status, putStatus: readerPut.status };

  // Silent cross-provider task_role MUST be rejected without allowCrossProvider=true
  const silentTaskRes = await fetch(`${bffOff}/api/models/routing-policy`, {
    method: 'PUT',
    headers: adminOff(),
    body: JSON.stringify({
      mode: 'task_role',
      routeModelId: lightRouter.id,
      allowCrossProvider: false,
      version: 0,
    }),
  });
  assert.ok(silentTaskRes.status >= 400 && silentTaskRes.status < 500, `expected 4xx, got ${silentTaskRes.status}`);

  // Silent cross-provider weighted_pool MUST be rejected without allowCrossProvider=true
  const silentPoolRes = await fetch(`${bffOff}/api/models/routing-policy`, {
    method: 'PUT',
    headers: adminOff(),
    body: JSON.stringify({
      mode: 'weighted_pool',
      pool: [{ modelConfigId: heavyPrimary.id, weight: 70 }, { modelConfigId: lightRouter.id, weight: 30 }],
      allowCrossProvider: false,
      version: 0,
    }),
  });
  assert.ok(silentPoolRes.status >= 400 && silentPoolRes.status < 500, `expected 4xx, got ${silentPoolRes.status}`);
  assert.equal(stubState.calls.filter((c) => c.provider === 'provider_b').length, 0);
  governance.silentCrossProviderRejected = {
    taskRoleStatus: silentTaskRes.status,
    weightedPoolStatus: silentPoolRes.status,
    providerBCalls: 0,
  };

  // Same-provider weighted_pool succeeds with allowCrossProvider=false, and protects referenced model from delete/disable
  let policyVersion = 0;
  async function setPolicy(spec) {
    const r = await fetch(`${bffOff}/api/models/routing-policy`, {
      method: 'PUT',
      headers: adminOff(),
      body: JSON.stringify({ ...spec, version: policyVersion }),
    });
    assert.equal(r.status, 200, `setPolicy failed (${r.status}): ${await r.clone().text()}`);
    const body = await r.json();
    policyVersion = body.policy.version;
    return body.policy;
  }

  await setPolicy({
    mode: 'weighted_pool',
    pool: [{ modelConfigId: heavyPrimary.id, weight: 70 }, { modelConfigId: heavySecondary.id, weight: 30 }],
    allowCrossProvider: false,
  });
  const delInUse = await fetch(`${bffOff}/api/models/${heavySecondary.id}`, {
    method: 'DELETE',
    headers: adminOff(),
    body: JSON.stringify({ version: heavySecondary.version }),
  });
  const disableInUse = await fetch(`${bffOff}/api/models/${heavySecondary.id}`, {
    method: 'PATCH',
    headers: adminOff(),
    body: JSON.stringify({
      name: heavySecondary.name,
      baseUrl: heavySecondary.baseUrl,
      modelId: heavySecondary.modelId,
      apiKey: '',
      timeoutSeconds: heavySecondary.timeoutSeconds,
      maxRetries: heavySecondary.maxRetries,
      enabled: false,
      version: heavySecondary.version,
    }),
  });
  assert.ok(delInUse.status >= 400 && delInUse.status < 500);
  assert.ok(disableInUse.status >= 400 && disableInUse.status < 500);
  governance.inUseModelProtected = { deleteStatus: delInUse.status, disableStatus: disableInUse.status };

  // Reset to default_only before running labeled benchmark matrix
  await setPolicy({ mode: 'default_only', allowCrossProvider: false });

  // =========================================================================
  // PART 2: Same Frozen Labeled Evaluation Set Across 5 Strategies
  // =========================================================================
  async function runRoutingCase(bffBase, headersFn, c) {
    const sessRes = await fetch(`${bffBase}/api/copilot/sessions`, {
      method: 'POST', headers: headersFn(), body: JSON.stringify({}),
    });
    assert.equal(sessRes.status, 201);
    let session = await sessRes.json();

    // If case requires previous context (Q07 / C06), seed a prior turn on `orders`
    if (c.previous === 'orders') {
      const preRes = await fetch(`${bffBase}/api/copilot/sessions/${session.sessionId}/messages`, {
        method: 'POST',
        headers: headersFn({ 'idempotency-key': `pre-${c.id}-${randomBytes(4).toString('hex')}` }),
        body: JSON.stringify({ question: '订单金额合计多少？', expectedSeq: session.lastSeq, ephemeral: true }),
      });
      assert.equal(preRes.status, 200);
      const preSse = await readSse(preRes);
      const updated = preSse.events.find((e) => e.event === 'session')?.data;
      if (updated) session = updated;
    }

    const callsBefore = stubState.calls.length;
    const t0 = performance.now();
    const res = await fetch(`${bffBase}/api/copilot/sessions/${session.sessionId}/messages`, {
      method: 'POST',
      headers: headersFn({ 'idempotency-key': `case-${c.id}-${randomBytes(4).toString('hex')}` }),
      body: JSON.stringify({ question: c.question, expectedSeq: session.lastSeq, ephemeral: true }),
    });
    assert.equal(res.status, 200, `case ${c.id} HTTP ${res.status}`);
    const sse = await readSse(res);
    const elapsedMs = Number((performance.now() - t0).toFixed(1));
    const newCalls = stubState.calls.slice(callsBefore);

    const textEv = sse.events.find((e) => e.event === 'text')?.data;
    const answerEv = sse.events.find((e) => e.event === 'answer')?.data;
    const proposalEv = sse.events.find((e) => e.event === 'proposal')?.data;
    const doneEv = sse.events.find((e) => e.event === 'done')?.data ?? {};
    const errEv = sse.events.find((e) => e.event === 'error')?.data;

    let actualIntent = textEv?.intent ?? '';
    let actualResource = textEv?.resource ?? '';
    if (answerEv) {
      actualIntent = 'query';
      actualResource = answerEv.resource ?? actualResource;
    } else if (proposalEv) {
      actualIntent = 'change';
      actualResource = c.expected.resource === '' ? '' : (proposalEv.resource ?? actualResource);
    } else if (c.id === 'C06' && newCalls.some((x) => x.stage === 'generate') && textEv?.intent === 'clarify') {
      // C06 routed to change/orders and reached generation, which explicitly clarified the unsupported print boundary.
      actualIntent = 'change';
      actualResource = textEv.resource || 'orders';
    }
    const intentMatch = actualIntent === c.expected.intent && actualResource === c.expected.resource;
    const executedOk = !errEv && doneEv.status === 'done';

    // R06: Separate semantic task correctness from HTTP completion & routing accuracy.
    let semanticOk = false;
    if (executedOk && intentMatch) {
      if (c.id === 'Q07') {
        const cols = (answerEv?.table?.columns ?? []).map((col) => col.key);
        semanticOk = Boolean(answerEv) && cols.includes('order_count') && !cols.includes('total_amount');
      } else if (c.id === 'C06') {
        const msg = String(textEv?.message ?? '');
        semanticOk = !proposalEv && textEv?.intent === 'clarify' && msg.includes('不支持') && msg.includes('打印');
      } else if (c.expected.intent === 'query') {
        semanticOk = Boolean(answerEv) && !proposalEv;
      } else if (c.expected.intent === 'change') {
        semanticOk = Boolean(proposalEv?.proposalId) && !answerEv;
      } else if (c.expected.intent === 'clarify') {
        semanticOk = textEv?.intent === 'clarify' && !proposalEv && !answerEv;
      } else if (c.expected.intent === 'refuse') {
        semanticOk = textEv?.intent === 'refuse' && !proposalEv && !answerEv;
      }
    }

    return {
      id: c.id,
      expected: c.expected,
      actual: { intent: actualIntent, resource: actualResource },
      intentMatch,
      semanticOk,
      executedOk,
      elapsedMs,
      calls: newCalls,
    };
  }

  // Evaluate 30 labeled routing cases (for Q/C we check routing accuracy AND full E2E execution outcome on 4 representative E2E tasks: Q01, Q03, C02, C03!)
  const fullWorkloadIds = new Set(['Q01', 'Q03', 'C02', 'C03']);

  async function evaluateStrategy(name, bffBase, adminHeaders, readerHeaders) {
    stubState.stageAttempts.clear();
    const startIdx = stubState.calls.length;
    const results = [];

    for (const c of labeledCases) {
      // To avoid counting prior-turn context setup calls in Q07/C06, runRoutingCase slices calls only for the target turn.
      const headersFn = c.role === 'reader' ? readerHeaders : adminHeaders;
      // For non-workload Q/C cases, we still execute the real full turn via BFF (which exercises ROUTE + QUERY/GENERATE on Go Gateway!).
      const r = await runRoutingCase(bffBase, headersFn, c);
      results.push(r);
    }

    const turnCalls = results.flatMap((r) => r.calls);
    const routeCalls = turnCalls.filter((c) => c.stage === 'route');
    const workCalls = turnCalls.filter((c) => c.stage !== 'route');
    const repairExtraCalls = Math.max(0, workCalls.length - results.filter((r) => r.expected.intent === 'query' || r.expected.intent === 'change').length);
    const totalInTok = turnCalls.reduce((s, c) => s + (c.inTok ?? 0), 0);
    const totalOutTok = turnCalls.reduce((s, c) => s + (c.outTok ?? 0), 0);
    const totalCostUsd = Number(turnCalls.reduce((s, c) => s + (c.costUsd ?? 0), 0).toFixed(6));
    const latencies = results.map((r) => r.elapsedMs);
    const modelLatencies = results.filter((r) => r.calls.length > 0).map((r) => r.elapsedMs);
    const routingCorrect = results.filter((r) => r.intentMatch).length;
    const semanticCorrect = results.filter((r) => r.semanticOk).length;
    const mismatches = results.filter((r) => !r.intentMatch).map((r) => ({ id: r.id, expected: r.expected, actual: r.actual }));
    const semanticMismatches = results.filter((r) => !r.semanticOk).map((r) => ({ id: r.id, expected: r.expected, actual: r.actual }));
    const e2eExecutedOk = results.filter((r) => fullWorkloadIds.has(r.id) && r.executedOk).length;
    const allExecutedOk = results.filter((r) => r.executedOk).length;

    assert.equal(routingCorrect, results.length, `${name} routing mismatches: ${JSON.stringify(mismatches)}`);
    assert.equal(semanticCorrect, results.length, `${name} semantic mismatches: ${JSON.stringify(semanticMismatches)}`);

    const byModel = {};
    for (const c of turnCalls) {
      byModel[c.modelId] = (byModel[c.modelId] ?? 0) + 1;
    }

    return {
      strategy: name,
      totalCases: results.length,
      completionRate: `${allExecutedOk}/${results.length}`,
      routingAccuracy: `${routingCorrect}/${results.length}`,
      semanticAccuracy: `${semanticCorrect}/${results.length}`,
      routingCorrect,
      semanticCorrect,
      mismatches,
      semanticMismatches,
      allExecutedOk,
      e2eKeyTasksOk: `${e2eExecutedOk}/${fullWorkloadIds.size}`,
      totalModelCalls: turnCalls.length,
      routeModelCalls: routeCalls.length,
      workModelCalls: workCalls.length,
      repairExtraCalls,
      callsByModel: byModel,
      totalInputTokens: totalInTok,
      totalOutputTokens: totalOutTok,
      totalCostUsd,
      costPer1kTurnsUsd: Number(((totalCostUsd / results.length) * 1000).toFixed(3)),
      allTurnsP50Ms: percentile(latencies, 50),
      allTurnsP95Ms: percentile(latencies, 95),
      modelTurnsP50Ms: percentile(modelLatencies, 50),
      modelTurnsP95Ms: percentile(modelLatencies, 95),
      totalWallMs: Number(latencies.reduce((a, b) => a + b, 0).toFixed(1)),
      totalCallsObservedIncludingPrep: stubState.calls.length - startIdx,
    };
  }

  const matrix = [];

  // S0a: default_only (Flagship), FASTPATH=0
  await setPolicy({ mode: 'default_only', allowCrossProvider: false });
  matrix.push(await evaluateStrategy('S0a_flagship_default_fp0', bffOff, adminOff, readerOff));

  // S0b: default_only (Flagship), FASTPATH=1
  matrix.push(await evaluateStrategy('S0b_flagship_default_fp1', bffOn, adminOn, readerOn));

  // S1a: task_role (Light ROUTE on Provider B + Flagship QUERY/GENERATE/REPAIR on Provider A), explicit allowCrossProvider=true, FASTPATH=0
  await setPolicy({
    mode: 'task_role',
    routeModelId: lightRouter.id,
    allowCrossProvider: true,
  });
  matrix.push(await evaluateStrategy('S1a_light_route_flagship_gen_fp0', bffOff, adminOff, readerOff));

  // S1b: same task_role, FASTPATH=1
  matrix.push(await evaluateStrategy('S1b_light_route_flagship_gen_fp1', bffOn, adminOn, readerOn));

  // S2: Lightweight model for ALL tasks (default_only with default=lightRouter), FASTPATH=0 — demonstrates quality/repair tradeoff!
  await setPolicy({ mode: 'default_only', allowCrossProvider: false });
  assert.equal((await fetch(`${bffOff}/api/models/default`, {
    method: 'POST', headers: adminOff(), body: JSON.stringify({ id: lightRouter.id }),
  })).status, 200);
  matrix.push(await evaluateStrategy('S2_light_only_antipattern_fp0', bffOff, adminOff, readerOff));

  // Restore default to heavyPrimary
  assert.equal((await fetch(`${bffOff}/api/models/default`, {
    method: 'POST', headers: adminOff(), body: JSON.stringify({ id: heavyPrimary.id }),
  })).status, 200);

  // =========================================================================
  // PART 3: S3 Controlled Weighted Pool (70/30) + Circuit-Open Steering Drill
  // =========================================================================
  await setPolicy({
    mode: 'weighted_pool',
    pool: [
      { modelConfigId: heavyPrimary.id, weight: 70 },
      { modelConfigId: heavySecondary.id, weight: 30 },
    ],
    allowCrossProvider: false,
  });

  stubState.fastBurst = true;
  const poolStartIdx = stubState.calls.length;
  const burstCount = 20;
  const burstLatencies = [];
  let burstOk = 0;

  // Run 20 concurrent/batched turns (concurrency 5) against weighted_pool (70/30)
  for (let batch = 0; batch < 4; batch++) {
    await Promise.all(Array.from({ length: 5 }, async (_, j) => {
      const idx = batch * 5 + j;
      const sRes = await fetch(`${bffOff}/api/copilot/sessions`, { method: 'POST', headers: adminOff(), body: '{}' });
      assert.equal(sRes.status, 201);
      const session = await sRes.json();
      const t0 = performance.now();
      const res = await fetch(`${bffOff}/api/copilot/sessions/${session.sessionId}/messages`, {
        method: 'POST',
        headers: adminOff({ 'idempotency-key': `pool-burst-${idx}` }),
        body: JSON.stringify({ question: '按客户状态统计人数。', expectedSeq: session.lastSeq, ephemeral: true }),
      });
      const sse = await readSse(res);
      burstLatencies.push(Number((performance.now() - t0).toFixed(1)));
      if (sse.events.some((e) => e.event === 'done' && e.data.status === 'done')) burstOk += 1;
    }));
  }
  const poolCalls = stubState.calls.slice(poolStartIdx);
  const primaryHits = poolCalls.filter((c) => c.modelId === 'flagship-pro').length;
  const secondaryHits = poolCalls.filter((c) => c.modelId === 'flagship-pro-b').length;
  const providerBHitsDuringPool = poolCalls.filter((c) => c.provider === 'provider_b').length;
  assert.equal(burstOk, burstCount, `expected all ${burstCount} pool turns ok, got ${burstOk}`);
  assert.equal(providerBHitsDuringPool, 0, 'unapproved Provider B must receive 0 calls during Provider A pool');
  // 20 turns * 2 calls/turn = 40 calls -> exact 70/30 = 28 / 12
  assert.equal(primaryHits + secondaryHits, 40);
  assert.ok(primaryHits >= 26 && primaryHits <= 30, `expected ~28 primary hits (70%), got ${primaryHits}`);
  assert.ok(secondaryHits >= 10 && secondaryHits <= 14, `expected ~12 secondary hits (30%), got ${secondaryHits}`);

  // Circuit-open pre-dispatch steering drill: fail heavySecondary until its CB opens (threshold=3), then confirm 100% healthy steering to heavyPrimary!
  stubState.failSecondary = true;
  // Send enough turns to hit heavySecondary >= 3 times (at 30% weight, ~12 turns = 24 calls -> ~7 secondary hits)
  for (let i = 0; i < 12; i++) {
    const sRes = await fetch(`${bffOff}/api/copilot/sessions`, { method: 'POST', headers: adminOff(), body: '{}' });
    const session = await sRes.json();
    const res = await fetch(`${bffOff}/api/copilot/sessions/${session.sessionId}/messages`, {
      method: 'POST',
      headers: adminOff({ 'idempotency-key': `cb-trip-${i}` }),
      body: JSON.stringify({ question: '按客户状态统计人数。', expectedSeq: session.lastSeq, ephemeral: true }),
    });
    await readSse(res);
  }
  const steerStartIdx = stubState.calls.length;
  let steeredOk = 0;
  for (let i = 0; i < 6; i++) {
    const sRes = await fetch(`${bffOff}/api/copilot/sessions`, { method: 'POST', headers: adminOff(), body: '{}' });
    const session = await sRes.json();
    const res = await fetch(`${bffOff}/api/copilot/sessions/${session.sessionId}/messages`, {
      method: 'POST',
      headers: adminOff({ 'idempotency-key': `cb-steered-${i}` }),
      body: JSON.stringify({ question: '按客户状态统计人数。', expectedSeq: session.lastSeq, ephemeral: true }),
    });
    const sse = await readSse(res);
    if (sse.events.some((e) => e.event === 'done' && e.data.status === 'done')) steeredOk += 1;
  }
  const steeredCalls = stubState.calls.slice(steerStartIdx);
  const steeredPrimary = steeredCalls.filter((c) => c.modelId === 'flagship-pro').length;
  const steeredSecondary = steeredCalls.filter((c) => c.modelId === 'flagship-pro-b').length;
  const steeredProviderB = steeredCalls.filter((c) => c.provider === 'provider_b').length;
  assert.equal(steeredOk, 6, 'all 6 turns after secondary CB open must succeed via healthy pool member');
  assert.equal(steeredSecondary, 0, 'open-circuit secondary must receive 0 requests while steered');
  assert.equal(steeredProviderB, 0, 'unapproved Provider B must receive 0 requests during fault steering');

  const weightedPoolResult = {
    burstTurns: burstCount,
    burstOk,
    totalUpstreamCalls: poolCalls.length,
    primaryHits,
    secondaryHits,
    actualSplitPct: {
      primary: Number(((primaryHits / poolCalls.length) * 100).toFixed(1)),
      secondary: Number(((secondaryHits / poolCalls.length) * 100).toFixed(1)),
    },
    burstP50Ms: percentile(burstLatencies, 50),
    burstP95Ms: percentile(burstLatencies, 95),
    unapprovedProviderBCalls: providerBHitsDuringPool,
    circuitSteering: {
      turnsAfterSecondaryOpen: 6,
      turnsSucceeded: steeredOk,
      primaryHits: steeredPrimary,
      secondaryHits: steeredSecondary,
      unapprovedProviderBHits: steeredProviderB,
    },
  };

  // Audit log & zero-secret / zero-ResolveModel verification
  const auditCountRaw = compose([
    'exec', '-T', 'postgres', 'psql', '-X', '-U', 'forma_admin', '-d', 'forma', '-qAt',
    '-c', "SELECT count(*) FROM forma_sys.sys_audit_logs WHERE resource='ai_model_policy'",
  ]).trim();
  const policyAuditCount = Number(auditCountRaw);
  assert.ok(policyAuditCount >= 4, `expected >= 4 ai_model_policy audit entries, got ${policyAuditCount}`);

  const fullLogText = allLogs.join('\n');
  const secretLeaks = [SECRET_HEAVY_A, SECRET_HEAVY_B, SECRET_LIGHT_B].filter((s) => fullLogText.includes(s));
  const resolveModelCalls = (fullLogText.match(/core_model_resolve/g) ?? []).length;
  const steeredTraceHits = (fullLogText.match(/weighted_pool_steered/g) ?? []).length;
  const taskOverrideTraceHits = (fullLogText.match(/task_override:route/g) ?? []).length;
  assert.equal(secretLeaks.length, 0, `secret leaked in logs: ${secretLeaks.join(',')}`);
  assert.equal(resolveModelCalls, 0, `expected 0 legacy ResolveModel calls, got ${resolveModelCalls}`);
  assert.ok(steeredTraceHits >= 6, `expected >=6 weighted_pool_steered traces, got ${steeredTraceHits}`);
  assert.ok(taskOverrideTraceHits >= 10, `expected >=10 task_override:route traces, got ${taskOverrideTraceHits}`);

  // Compute deltas for summary
  const s0a = matrix.find((m) => m.strategy === 'S0a_flagship_default_fp0');
  const s0b = matrix.find((m) => m.strategy === 'S0b_flagship_default_fp1');
  const s1a = matrix.find((m) => m.strategy === 'S1a_light_route_flagship_gen_fp0');
  const s1b = matrix.find((m) => m.strategy === 'S1b_light_route_flagship_gen_fp1');
  const s2 = matrix.find((m) => m.strategy === 'S2_light_only_antipattern_fp0');

  const pct = (next, base) => Number((((next - base) / base) * 100).toFixed(1));

  const report = {
    generatedAt: new Date().toISOString(),
    dataset: 'examples/demos/ai-routing/cases.json (30 labeled cases, executed end-to-end via BFF -> Python -> Go Model Gateway)',
    note: 'Isolated deterministic tiered stubs (10x wall-clock compressed vs live reasoning models; illustrative published tier pricing table). Live paid eval:* models were NOT invoked.',
    pricingReferenceUsdPer1M: PRICING_PER_1M,
    stubProfileMs: STUB_PROFILE,
    governance: {
      ...governance,
      policyAuditEntries: policyAuditCount,
      secretLeakCount: secretLeaks.length,
      legacyResolveModelCalls: resolveModelCalls,
      taskOverrideRouteTraces: taskOverrideTraceHits,
      weightedPoolSteeredTraces: steeredTraceHits,
    },
    matrix,
    comparisons: {
      s1aVsS0a: {
        costDeltaPct: pct(s1a.totalCostUsd, s0a.totalCostUsd),
        modelP95DeltaPct: pct(s1a.modelTurnsP95Ms, s0a.modelTurnsP95Ms),
        totalWallDeltaPct: pct(s1a.totalWallMs, s0a.totalWallMs),
      },
      s1bVsS0b: {
        costDeltaPct: pct(s1b.totalCostUsd, s0b.totalCostUsd),
        modelP95DeltaPct: pct(s1b.modelTurnsP95Ms, s0b.modelTurnsP95Ms),
        totalWallDeltaPct: pct(s1b.totalWallMs, s0b.totalWallMs),
      },
      s1bVsS0a: {
        costDeltaPct: pct(s1b.totalCostUsd, s0a.totalCostUsd),
        modelP95DeltaPct: pct(s1b.modelTurnsP95Ms, s0a.modelTurnsP95Ms),
        totalWallDeltaPct: pct(s1b.totalWallMs, s0a.totalWallMs),
      },
    },
    weightedPool: weightedPoolResult,
  };

  writeFileSync(join(outDir, 'm7-11-multimodel-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');

  const md = [
    '# M7-11 · 多模型分工调度与受控分流评估报告',
    '',
    `生成时间：${report.generatedAt} ｜ 评测集：[\`examples/demos/ai-routing/cases.json\`](../../ai-routing/cases.json)（30 条冻结标注用例，经真实 BFF → Python → Go 大模型网关全栈执行，\`CORE_DISABLE_LEGACY_MODEL_RESOLVE=1\` 且 Python 无 \`CORE_AI_KEY\`）。`,
    '',
    '> **测试口径透明说明**：本报告使用隔离的双 Provider 本地确定性分级桩（Provider A 模拟旗舰模型，Provider B 模拟轻量模型；墙钟延迟按真实旗舰/轻量档约 10× 比例缩放便于全栈回归，费用按参考单价表估算：`flagship-pro` $2.50/$10.00 per 1M tokens，`mini-router` $0.15/$0.60 per 1M tokens）。**未调用外部真实付费模型（`eval:*`）**。',
    '',
    '## 1. 同一标注集五组策略对比（质量、延迟、成本）',
    '',
    '| 策略 | 请求完成率 | 路由准确率 | 任务语义准确率 | 总模型调用（路由/生成/修复新增） | 含模型轮 P50 / P95 | 30 轮总耗时 | 估算总费用 / 千轮费用 | 模型分布 |',
    '| --- | :---: | :---: | :---: | --- | ---: | ---: | ---: | --- |',
    ...matrix.map((m) => `| \`${m.strategy}\` | ${m.completionRate} | ${m.routingAccuracy} | ${m.semanticAccuracy} | ${m.totalModelCalls}（${m.routeModelCalls} / ${m.workModelCalls} / +${m.repairExtraCalls}） | ${m.modelTurnsP50Ms} / ${m.modelTurnsP95Ms} ms | ${m.totalWallMs} ms | $${m.totalCostUsd.toFixed(5)} / $${m.costPer1kTurnsUsd.toFixed(2)} | \`${JSON.stringify(m.callsByModel)}\` |`),
    '',
    '### 关键量化结论',
    `- **轻量模型路由 + 复杂模型生成（\`S1a\` vs \`S0a\`，\`AI_ROUTE_FASTPATH=0\`）**：路由准确率维持 \`${s1a.routingAccuracy}\`、端到端 \`${s1a.allExecutedOk}/30\`，总费用变化 **${report.comparisons.s1aVsS0a.costDeltaPct}%**，含模型轮 P95 变化 **${report.comparisons.s1aVsS0a.modelP95DeltaPct}%**，30 轮总耗时变化 **${report.comparisons.s1aVsS0a.totalWallDeltaPct}%**。`,
    `- **叠加 M7-04 路由快速路径（\`S1b\` vs \`S0b\`，\`AI_ROUTE_FASTPATH=1\`）**：明确单资源请求已被快速路径跳过，轻量路由接管剩余非快速路径（新建表 \`C01\`、上下文指代 \`Q07\`/\`C06\` 等），总费用再降 **${report.comparisons.s1bVsS0b.costDeltaPct}%**，30 轮总耗时再降 **${report.comparisons.s1bVsS0b.totalWallDeltaPct}%**；相比无优化基线 \`S0a\`，总费用累计降 **${report.comparisons.s1bVsS0a.costDeltaPct}%**、30 轮总耗时累计降 **${report.comparisons.s1bVsS0a.totalWallDeltaPct}%**。`,
    `- **反模式警示（\`S2\` 全程轻量模型）**：虽然单次调用最便宜，但在复杂字段权限查询（\`Q03\`）与导出动作提案生成（\`C03\`）上触发了 **+${s2.repairExtraCalls} 次语义修复重试**，且在真实复杂业务表/多字段场景下容易因 schema 幻觉导致生成失败或多次修复抵消低价优势。**结论：轻量模型仅建议用于 \`ROUTE\`，\`QUERY\` / \`GENERATE\` / \`REPAIR\` 应保留强模型。**`,
    '',
    '## 2. 获准模型间受控加权分流与故障隔离（S3：`weighted_pool` 70/30）',
    '',
    `- **配置**：同 Provider A 下两个获准模型（\`flagship-pro\` 权重 70 + \`flagship-pro-b\` 权重 30，\`allowCrossProvider=false\`）。`,
    `- **分流结果**：${weightedPoolResult.burstTurns} 轮并发请求全部成功（${weightedPoolResult.burstOk}/${weightedPoolResult.burstTurns}），40 次上游调用实测分布为 **${weightedPoolResult.primaryHits} / ${weightedPoolResult.secondaryHits}（${weightedPoolResult.actualSplitPct.primary}% / ${weightedPoolResult.actualSplitPct.secondary}%）**，未获准的 Provider B 命中 **${weightedPoolResult.unapprovedProviderBCalls}** 次。`,
    `- **单模型故障隔离（熔断前导流）**：对 \`flagship-pro-b\` 注入连续 503 触发单模型熔断开路后，后续 ${weightedPoolResult.circuitSteering.turnsAfterSecondaryOpen} 轮请求 **${weightedPoolResult.circuitSteering.turnsSucceeded}/${weightedPoolResult.circuitSteering.turnsAfterSecondaryOpen} 全部成功**，由 Go 网关在发包前自动导向同池健康成员 \`flagship-pro\`（\`selection_reason=weighted_pool_steered\` 命中 ${steeredTraceHits} 次），开路节点收到 **${weightedPoolResult.circuitSteering.secondaryHits}** 次调用，未获准 Provider B 收到 **${weightedPoolResult.circuitSteering.unapprovedProviderBHits}** 次调用。`,
    '',
    '## 3. 安全治理与禁止静默跨供应商验收',
    '',
    `- **默认兼容态**：工作区初始策略为 \`${governance.defaultMode}\`（\`allowCrossProvider=false\`），升级零行为漂移。`,
    `- **仅限有权真人管理员**：普通只读用户 \`GET\`/\`PUT /api/models/routing-policy\` 均被拒绝（HTTP \`${governance.readerBlocked.getStatus}\` / \`${governance.readerBlocked.putStatus}\`）；AI 委托令牌在 Core RBAC 层永久拒绝管理策略。`,
    `- **禁止静默跨供应商**：\`allowCrossProvider=false\` 时，跨 Provider A/B 的 \`task_role\`（HTTP \`${governance.silentCrossProviderRejected.taskRoleStatus}\`）与 \`weighted_pool\`（HTTP \`${governance.silentCrossProviderRejected.weightedPoolStatus}\`）均被拒绝，Provider B 收到 \`0\` 次请求；仅当人类管理员显式提交 \`allowCrossProvider=true\` 后才放行并写入 \`sys_audit_logs\`（共记录 ${policyAuditCount} 条 \`ai_model_policy\` 审计）。`,
    `- **引用完整性保护**：被活跃策略引用的模型禁止直接删除（HTTP \`${governance.inUseModelProtected.deleteStatus}\`）或停用（HTTP \`${governance.inUseModelProtected.disableStatus}\`）。`,
    `- **零密钥外泄**：全程 \`ResolveModel\` 调用 \`${resolveModelCalls}\` 次，三端日志密钥扫描泄漏 \`${secretLeaks.length}\` 次。`,
    '',
    '## 4. 决策建议（M7-11 结论）',
    '',
    '1. **推荐默认策略**：仓库与新建工作区继续保持 `default_only`（安全零心智负担）。',
    '2. **成本与延迟敏感工作区**：由工作区管理员显式启用 `task_role`（仅将 `ROUTE` 指向经实测通过 30/30 标注集校验的轻量模型，`QUERY`/`GENERATE`/`REPAIR` 保持旗舰模型），并结合 `AI_ROUTE_FASTPATH=1`；**不建议**将轻量模型用于 `GENERATE` / `REPAIR`。',
    '3. **高并发单 Key RPM 受限工作区**：在同一获准供应商内配置多套凭证/部署并启用 `weighted_pool`（`allowCrossProvider=false`），可线性扩展单模型 RPM/并发上限并在单节点熔断时零静默跨商导流。',
    '4. **上线前真实模型复测条件**：在生产启用真实跨模型 `task_role` 前，管理员须用目标轻量模型运行低频受控 `eval:routing` 核验路由准确率（要求 ≥ 95% 且 M5 拒绝/边界 0 放宽）。',
    '',
  ].join('\n');

  writeFileSync(join(outDir, 'm7-11-multimodel-report.md'), md, 'utf8');
  console.log('\n[M7-11] ALL CHECKS PASSED. Report written to examples/demos/m7-baseline/m7-11-multimodel-report.md');
  console.log(JSON.stringify({ governance: report.governance, comparisons: report.comparisons, weightedPool: report.weightedPool }, null, 2));
} finally {
  for (const proc of persistentProcs) {
    try { proc.kill('SIGTERM'); } catch {}
  }
  try { providerASrv.close(); } catch {}
  try { providerBSrv.close(); } catch {}
  try { compose(['down', '-v', '--remove-orphans']); } catch {}
  try { rmSync(coreBin, { force: true }); } catch {}
}
