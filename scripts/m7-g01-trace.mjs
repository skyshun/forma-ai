// M7-01 / G01 Full-Stack Single-User Trace Reconciliation & Sanitization Verifier.
// Spins up disposable PostgreSQL, Preview PostgreSQL and Redis via Docker Compose,
// runs the workspace Go Core, Python AI Orchestrator and Node.js BFF natively with
// a deterministic local HTTP model stub, executes all G01 scenarios (connection test,
// clarify, query, query semantic repair, change draft repair, upstream 503 failure,
// and user cancellation), reconciles every stage & outbound HTTP attempt by request_id,
// verifies zero leakage of prompts/replies/tokens/API keys across all three services,
// and writes the M7-01 G01 report to examples/demos/m7-baseline/.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const isWin = process.platform === 'win32';
const pythonBin = join(root, 'services/ai-orchestrator/.venv', isWin ? 'Scripts/python.exe' : 'bin/python');
const coreBin = join(root, 'tmp', isWin ? 'm7-g01-core.exe' : 'm7-g01-core');
const outDir = join(root, 'examples/demos/m7-baseline');

const SECRET_API_KEY = 'sk-m7-g01-super-secret-api-key-9999';
const SECRET_PROMPT_SENTINEL = 'M7G01_SECRET_PROMPT_SENTINEL_13800138000';
const SECRET_REPLY_SENTINEL = 'M7G01_SECRET_MODEL_REPLY_SENTINEL';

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
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function parseTraceLines(text) {
  const records = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Go Core outputs pure JSON slog lines with "msg":"m7_trace"
    if (line.startsWith('{') && line.includes('"m7_trace"')) {
      try {
        const obj = JSON.parse(line);
        if (obj.msg === 'm7_trace' && obj.event) {
          records.push(obj);
          continue;
        }
      } catch {
        // ignore non-json
      }
    }
    // BFF & Python emit "... m7_trace {json}"
    const idx = line.indexOf('m7_trace {');
    if (idx >= 0) {
      try {
        records.push(JSON.parse(line.slice(idx + 'm7_trace '.length)));
      } catch {
        // ignore malformed
      }
    }
  }
  return records;
}

const project = 'forma-m7-g01-' + randomBytes(5).toString('hex');
const [pgPort, previewPort, redisPort, coreHttpPort, coreGrpcPort, aiPort, bffPort, stubPort] =
  await Promise.all(Array.from({ length: 8 }, () => freePort()));

const pgPass = randomBytes(16).toString('hex');
const pgCorePass = randomBytes(16).toString('hex');
const pgRoPass = randomBytes(16).toString('hex');
const previewAdminPass = randomBytes(16).toString('hex');
const previewPass = randomBytes(16).toString('hex');
const coreBffKey = randomBytes(32).toString('hex');
const coreAiKey = randomBytes(32).toString('hex');
const jwtSeed = randomBytes(32).toString('hex');
const modelKey = randomBytes(32).toString('hex');
const adminPassword = 'M7G01AdminPass!' + randomBytes(6).toString('hex');
const adminEmail = 'm7-g01@example.test';
const origin = `http://127.0.0.1:${bffPort}`;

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

// Deterministic HTTP Model Stub supporting realistic latency, semantic/draft repairs, 503 and slow cancel.
const stubCalls = [];
let stubConnSeq = 0;
const stubConnIds = new WeakMap();
const repairCounters = { query_repair: 0, change_repair: 0 };

const modelStub = http.createServer(async (req, res) => {
  if (!stubConnIds.has(req.socket)) {
    stubConnSeq += 1;
    stubConnIds.set(req.socket, stubConnSeq);
  }
  const connId = stubConnIds.get(req.socket);
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const rawBody = Buffer.concat(chunks).toString('utf8');
  const parsed = JSON.parse(rawBody);
  assert.equal(req.headers.authorization, `Bearer ${SECRET_API_KEY}`, 'model stub expected API key');
  const messages = parsed.messages ?? [];
  const sys = String(messages[0]?.content ?? '');
  const usr = String(messages[1]?.content ?? '');

  stubCalls.push({
    ts: new Date().toISOString(),
    path: req.url,
    model: parsed.model,
    connId,
  });

  const respondJson = async (status, obj, firstDelayMs = 20, tailDelayMs = 15) => {
    await new Promise((r) => setTimeout(r, firstDelayMs));
    if (res.destroyed) return;
    const payload = JSON.stringify(obj);
    const split = Math.max(1, Math.floor(payload.length / 2));
    res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'keep-alive' });
    res.write(payload.slice(0, split));
    await new Promise((r) => setTimeout(r, tailDelayMs));
    if (res.destroyed) return;
    res.end(payload.slice(split));
  };

  const okChat = (content, usage = { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 }) => ({
    id: 'chatcmpl-m7-g01',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: parsed.model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    ...(usage ? { usage } : {}),
  });

  // 1. Connection test probe
  if (usr === 'ping' && sys.includes('OK')) {
    await respondJson(200, okChat('OK', { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }));
    return;
  }

  let usrObj = {};
  try {
    usrObj = JSON.parse(usr);
  } catch {
    usrObj = {};
  }
  const question = String(usrObj.question ?? '');

  // 2. Slow cancel trigger
  if (question.includes('触发慢响应并取消')) {
    await new Promise((r) => setTimeout(r, 4000));
    if (!res.destroyed) {
      await respondJson(200, okChat(JSON.stringify({ intent: 'clarify', resource: '', reply: 'late' })), 1, 1);
    }
    return;
  }

  // 3. Upstream 503 trigger
  if (question.includes('触发上游服务不可用')) {
    await respondJson(503, { error: { message: 'upstream overloaded' } }, 15, 5);
    return;
  }

  // 4. Intelligent routing prompt
  if (sys.includes('对话理解与路由大脑')) {
    if (question.includes('帮我看看')) {
      await respondJson(
        200,
        okChat(
          JSON.stringify({
            intent: 'clarify',
            resource: '',
            reply: `请明确需要查看的资源（${SECRET_REPLY_SENTINEL}）。`,
          }),
        ),
      );
      return;
    }
    if (question.includes('按客户状态统计人数')) {
      await respondJson(200, okChat(JSON.stringify({ intent: 'query', resource: 'customers', reply: '' })));
      return;
    }
    if (question.includes('导出 Excel 按钮')) {
      await respondJson(200, okChat(JSON.stringify({ intent: 'change', resource: 'customers', reply: '' })));
      return;
    }
    await respondJson(200, okChat(JSON.stringify({ intent: 'clarify', resource: '', reply: '请补充需求。' })));
    return;
  }

  // 5. ChatBI read-only query prompt
  if (sys.includes('单表只读统计规划助手')) {
    if (question.includes('并展示柱状图')) {
      repairCounters.query_repair += 1;
      if (repairCounters.query_repair === 1) {
        // Trigger local/semantic repair on attempt 1 (unknown field)
        await respondJson(
          200,
          okChat(
            JSON.stringify({
              groupBy: ['nonexistent_col'],
              metrics: [{ op: 'count', field: '*', alias: 'cnt', label: '人数' }],
              limit: 100,
            }),
          ),
        );
        return;
      }
    }
    await respondJson(
      200,
      okChat(
        JSON.stringify({
          groupBy: ['status'],
          metrics: [{ op: 'count', field: '*', alias: 'customer_count', label: '人数' }],
          sort: [{ field: 'customer_count', direction: 'desc' }],
          limit: 100,
        }),
      ),
    );
    return;
  }

  // 6. Generation / Patch prompt
  if (sys.includes('单表结构、视图与动作设计助手')) {
    repairCounters.change_repair += 1;
    if (repairCounters.change_repair === 1) {
      // Trigger draft schema repair on attempt 1
      await respondJson(200, okChat('[{"op":"unknown_op"}]'));
      return;
    }
    await respondJson(
      200,
      okChat(
        JSON.stringify([
          {
            op: 'mount_action',
            action: {
              id: 'export_excel',
              label: '导出 Excel',
              scope: 'toolbar',
              variant: 'outline',
              icon: 'file-spreadsheet',
              permission: 'app:customers:export',
              handler: { kind: 'builtin_export', format: 'xlsx' },
              enabled: true,
            },
          },
        ]),
      ),
    );
    return;
  }

  await respondJson(500, { error: 'unexpected prompt' }, 1, 1);
});

const procs = [];
const logs = { core: '', ai: '', bff: '' };

function spawnLogged(name, bin, args, opts) {
  const child = spawn(bin, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.on('data', (chunk) => {
    logs[name] += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    logs[name] += chunk.toString('utf8');
  });
  procs.push(child);
  return child;
}

let sessionCookie = '';
let csrfToken = '';

async function bffReq(path, { method = 'GET', body, headers = {}, requestId } = {}) {
  const h = {
    Origin: origin,
    ...(sessionCookie ? { Cookie: sessionCookie } : {}),
    ...(csrfToken && method !== 'GET' ? { 'X-CSRF-Token': csrfToken } : {}),
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(requestId ? { 'X-Request-Id': requestId } : {}),
    ...headers,
  };
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: h,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return res;
}

async function consumeSse(res) {
  const events = [];
  const text = await res.text();
  for (const block of text.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let ev = '';
    let data = '';
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (ev) {
      let parsed = data;
      try {
        parsed = JSON.parse(data);
      } catch {
        // keep raw
      }
      events.push({ event: ev, data: parsed });
    }
  }
  return events;
}

try {
  mkdirSync(join(root, 'tmp'), { recursive: true });
  console.log('[M7-01 G01] Building Go core-engine & BFF from workspace...');
  execFileSync('go', ['build', '-mod=readonly', '-o', coreBin, './cmd/server'], {
    cwd: join(root, 'services/core-engine'),
    stdio: 'inherit',
  });
  execFileSync(isWin ? 'pnpm.cmd' : 'pnpm', ['--filter', '@forma-ai/bff', 'build'], {
    cwd: root,
    stdio: 'inherit',
    shell: isWin,
  });

  console.log(`[M7-01 G01] Starting disposable infra (${project})...`);
  compose(['up', '-d', '--wait', '--wait-timeout', '90', 'postgres', 'preview-postgres', 'redis']);

  const adminDbUrl = `postgres://forma_admin:${pgPass}@127.0.0.1:${pgPort}/forma?sslmode=disable`;
  const coreDbUrl = `postgres://forma_core:${pgCorePass}@127.0.0.1:${pgPort}/forma?sslmode=disable`;
  const roDbUrl = `postgres://forma_readonly:${pgRoPass}@127.0.0.1:${pgPort}/forma?sslmode=disable`;
  const previewDbUrl = `postgres://forma_preview:${previewPass}@127.0.0.1:${previewPort}/forma_preview?sslmode=disable`;
  const redisUrl = `redis://127.0.0.1:${redisPort}/0`;
  const stubBaseUrl = `http://127.0.0.1:${stubPort}/v1`;

  const coreEnv = {
    ...process.env,
    CORE_HTTP_PORT: String(coreHttpPort),
    CORE_GRPC_PORT: String(coreGrpcPort),
    CORE_GRPC_HOST: '127.0.0.1',
    CORE_MIGRATION_DATABASE_URL: adminDbUrl,
    CORE_DATABASE_URL: coreDbUrl,
    CORE_READONLY_DATABASE_URL: roDbUrl,
    CORE_PREVIEW_DATABASE_URL: previewDbUrl,
    REDIS_URL: redisUrl,
    JWT_ISSUER: 'forma-core',
    JWT_ACCESS_TTL_SECONDS: '900',
    JWT_ED25519_SEED: jwtSeed,
    CORE_BFF_KEY: coreBffKey,
    CORE_AI_KEY: coreAiKey,
    CORE_MODEL_KEY: modelKey,
    AI_MODEL_BASE_URLS: stubBaseUrl,
    FORMA_OPERATOR_EMAIL: adminEmail,
    FORMA_ADMIN_FIELD_KEYS: 'customers.phone',
  };

  console.log('[M7-01 G01] Running Core migrations & bootstrapping admin...');
  execFileSync(coreBin, ['migrate'], { cwd: root, env: coreEnv, stdio: 'inherit' });
  execFileSync(coreBin, ['bootstrap-admin'], {
    cwd: root,
    env: coreEnv,
    input: adminPassword + '\n',
    stdio: ['pipe', 'inherit', 'inherit'],
  });

  await new Promise((resolve) => modelStub.listen(stubPort, '127.0.0.1', resolve));

  console.log('[M7-01 G01] Launching workspace Go Core, Python AI Orchestrator & Node BFF...');
  spawnLogged('core', coreBin, [], { cwd: root, env: coreEnv });
  await waitHttp(`http://127.0.0.1:${coreHttpPort}/readyz`);

  const aiEnv = {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    CORE_AI_KEY: coreAiKey,
    AI_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
    AI_ROUTER_MODE: 'openai',
    AI_MODEL_BASE_URLS: stubBaseUrl,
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
    BFF_ORIGIN: origin,
    BFF_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
    BFF_AI_HTTP_URL: `http://127.0.0.1:${aiPort}`,
    CORE_BFF_KEY: coreBffKey,
  };
  spawnLogged('bff', process.execPath, [join(root, 'apps/bff/dist/index.js')], { cwd: root, env: bffEnv });
  await waitHttp(`${origin}/healthz`);

  // Login & setup customer resource + model config
  const loginRes = await bffReq('/api/login', {
    method: 'POST',
    body: { email: adminEmail, password: adminPassword },
    requestId: 'm7g01-setup-login',
  });
  assert.equal(loginRes.status, 200);
  sessionCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
  csrfToken = (await loginRes.json()).csrfToken;
  assert(sessionCookie && csrfToken);

  // Create & approve customers table + seed 2 records
  const customerData = JSON.parse(readFileSync(join(root, 'examples/schemas/customer/data.json'), 'utf8'));
  const propRes = await bffReq('/api/proposals', {
    method: 'POST',
    body: {
      schemaVersion: '1.0',
      resource: 'customers',
      baseRevision: 0,
      summary: '初始化客户管理',
      operations: [{ op: 'create_resource', dataSchema: { ...customerData, revision: 0 } }],
    },
    headers: { 'Idempotency-Key': 'm7g01-init-customers' },
    requestId: 'm7g01-setup-proposal',
  });
  assert.equal(propRes.status, 200, `create proposal failed: ${await propRes.clone().text()}`);
  const createdProp = (await propRes.json()).proposal;
  const approveRes = await bffReq(`/api/proposals/${createdProp.proposalId}/approve`, {
    method: 'POST',
    body: { baseRevision: createdProp.baseRevision, planHash: createdProp.planHash },
    requestId: 'm7g01-setup-approve',
  });
  assert.equal(approveRes.status, 200, `approve failed: ${await approveRes.clone().text()}`);

  for (const [idx, rec] of [
    { full_name: '甲客户', phone: '13800000001', company: '甲公司', status: 'active' },
    { full_name: '乙客户', phone: '13800000002', company: '乙公司', status: 'lead' },
  ].entries()) {
    const r = await bffReq('/api/resources/customers/records', {
      method: 'POST',
      body: { payload: rec },
      requestId: `m7g01-setup-rec-0${idx + 1}`,
    });
    assert.equal(r.status, 201);
  }

  // Save & select default model config
  const saveModelRes = await bffReq('/api/models', {
    method: 'POST',
    body: {
      name: 'm7-g01-stub',
      baseUrl: stubBaseUrl,
      modelId: 'm7-stub-chat',
      apiKey: SECRET_API_KEY,
      timeoutSeconds: 20,
      maxRetries: 0,
      enabled: true,
    },
    requestId: 'm7g01-setup-model',
  });
  assert.equal(saveModelRes.status, 200, `save model failed: ${await saveModelRes.clone().text()}`);
  const savedModel = (await saveModelRes.json()).model;
  const setDefaultRes = await bffReq('/api/models/default', {
    method: 'POST',
    body: { id: savedModel.id },
    requestId: 'm7g01-setup-default',
  });
  assert.equal(setDefaultRes.status, 200);

  async function newSession(reqId) {
    const res = await bffReq('/api/copilot/sessions', { method: 'POST', body: {}, requestId: reqId });
    assert.equal(res.status, 201);
    return (await res.json()).sessionId;
  }

  const scenarioRuns = [];

  async function runScenario(id, requestId, fn) {
    const beforeCalls = stubCalls.length;
    const t0 = performance.now();
    const detail = await fn();
    const elapsedMs = +(performance.now() - t0).toFixed(3);
    const stubDelta = stubCalls.slice(beforeCalls);
    scenarioRuns.push({ id, requestId, clientElapsedMs: elapsedMs, stubCallsCount: stubDelta.length, stubDelta, ...detail });
  }

  // Scenario 1: model_test
  await runScenario('model_test', 'm7g01-probe-0001', async () => {
    const res = await bffReq(`/api/models/${savedModel.id}/test`, {
      method: 'POST',
      body: {},
      requestId: 'm7g01-probe-0001',
    });
    assert.equal(res.status, 200);
    return { httpStatus: res.status };
  });

  // Scenario 2: clarify (includes sensitive sentinel in question to verify log sanitization)
  await runScenario('clarify', 'm7g01-clarify-001', async () => {
    const sid = await newSession('m7g01-sess-clarify');
    const res = await bffReq(`/api/copilot/sessions/${sid}/messages`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'm7g01-key-clarify-001' },
      body: { question: `帮我看看。${SECRET_PROMPT_SENTINEL}`, expectedSeq: 0 },
      requestId: 'm7g01-clarify-001',
    });
    assert.equal(res.status, 200);
    const events = await consumeSse(res);
    assert(events.some((e) => e.event === 'text' && e.data.intent === 'clarify'));
    return { sessionId: sid, sseEventTypes: events.map((e) => e.event) };
  });

  // Scenario 3: query (ChatBI read-only)
  await runScenario('query', 'm7g01-query-0001', async () => {
    const sid = await newSession('m7g01-sess-query');
    const res = await bffReq(`/api/copilot/sessions/${sid}/messages`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'm7g01-key-query-001' },
      body: { question: '按客户状态统计人数。', expectedSeq: 0 },
      requestId: 'm7g01-query-0001',
    });
    assert.equal(res.status, 200);
    const events = await consumeSse(res);
    assert(events.some((e) => e.event === 'answer' && e.data.intent === 'query'));
    return { sessionId: sid, sseEventTypes: events.map((e) => e.event) };
  });

  // Scenario 4: query_repair (ChatBI semantic repair: 1 route + 2 query model calls)
  await runScenario('query_repair', 'm7g01-qrepair-01', async () => {
    const sid = await newSession('m7g01-sess-qrepair');
    const res = await bffReq(`/api/copilot/sessions/${sid}/messages`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'm7g01-key-qrepair-001' },
      body: { question: '按客户状态统计人数并展示柱状图。', expectedSeq: 0 },
      requestId: 'm7g01-qrepair-01',
    });
    assert.equal(res.status, 200);
    const events = await consumeSse(res);
    const ans = events.find((e) => e.event === 'answer');
    assert(ans && ans.data.attempts === 2);
    return { sessionId: sid, sseEventTypes: events.map((e) => e.event) };
  });

  // Scenario 5: change_repair (Generation draft repair: 1 route + 2 generate model calls)
  await runScenario('change_repair', 'm7g01-crepair-01', async () => {
    const sid = await newSession('m7g01-sess-crepair');
    const res = await bffReq(`/api/copilot/sessions/${sid}/messages`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'm7g01-key-crepair-001' },
      body: { question: '给客户列表增加导出 Excel 按钮。', expectedSeq: 0 },
      requestId: 'm7g01-crepair-01',
    });
    assert.equal(res.status, 200);
    const events = await consumeSse(res);
    const prop = events.find((e) => e.event === 'proposal');
    assert(prop && prop.data.resource === 'customers' && prop.data.status === 'pending');
    return { sessionId: sid, proposalId: prop.data.proposalId, sseEventTypes: events.map((e) => e.event) };
  });

  // Scenario 6: error_upstream (503 failure path)
  await runScenario('error_upstream', 'm7g01-error-0001', async () => {
    const sid = await newSession('m7g01-sess-error');
    const res = await bffReq(`/api/copilot/sessions/${sid}/messages`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'm7g01-key-error-001' },
      body: { question: '触发上游服务不可用故障。', expectedSeq: 0 },
      requestId: 'm7g01-error-0001',
    });
    assert.equal(res.status, 200);
    const events = await consumeSse(res);
    assert(events.some((e) => e.event === 'done' && e.data.status === 'error'));
    return { sessionId: sid, sseEventTypes: events.map((e) => e.event) };
  });

  // Scenario 7: cancelled (user cancel mid-flight)
  await runScenario('cancelled', 'm7g01-cancel-001', async () => {
    const sid = await newSession('m7g01-sess-cancel');
    const res = await bffReq(`/api/copilot/sessions/${sid}/messages`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'm7g01-key-cancel-001' },
      body: { question: '触发慢响应并取消本次对话。', expectedSeq: 0 },
      requestId: 'm7g01-cancel-001',
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (!buf.includes('event: status')) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    const cancelRes = await bffReq(`/api/copilot/sessions/${sid}/turns/m7g01-key-cancel-001/cancel`, {
      method: 'POST',
      body: {},
      requestId: 'm7g01-cancel-cmd',
    });
    assert.equal(cancelRes.status, 200);
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    assert(buf.includes('"status":"cancelled"'));
    return { sessionId: sid };
  });

  // Allow any asynchronous log flushes to land
  await new Promise((r) => setTimeout(r, 400));

  // Parse all structured m7_trace events across all 3 services
  const allTraces = [
    ...parseTraceLines(logs.core),
    ...parseTraceLines(logs.ai),
    ...parseTraceLines(logs.bff),
  ];

  // Sanitization check across raw stdout/stderr of ALL 3 services
  const combinedRawLogs = `${logs.core}\n${logs.ai}\n${logs.bff}`;
  const forbiddenSecrets = [
    ['api_key', SECRET_API_KEY],
    ['prompt_sentinel', SECRET_PROMPT_SENTINEL],
    ['reply_sentinel', SECRET_REPLY_SENTINEL],
    ['admin_password', adminPassword],
    ['core_bff_key', coreBffKey],
    ['core_ai_key', coreAiKey],
    ['core_model_key', modelKey],
    ['jwt_bearer', 'Bearer eyJ'],
    ['jwt_prefix', 'eyJhbGci'],
  ];
  const leaks = [];
  for (const [label, secret] of forbiddenSecrets) {
    if (combinedRawLogs.includes(secret)) {
      leaks.push(label);
    }
  }
  assert.equal(leaks.length, 0, `Sensitive values leaked into service logs: ${leaks.join(', ')}`);

  // Reconcile every scenario by request_id across BFF, Python AI, and Go Core
  const reconciled = scenarioRuns.map((run) => {
    const byReq = allTraces.filter((t) => t.request_id === run.requestId);
    const bffTurn = byReq.find((t) => t.event === 'bff_turn' || t.event === 'bff_model_test') ?? null;
    const bffStages = byReq.filter((t) => t.event === 'bff_stage');
    const aiStages = byReq.filter((t) => t.event === 'ai_stage');
    const aiHttpAttempts = byReq.filter((t) => t.event === 'ai_http_attempt');
    const coreRpcs = byReq.filter((t) => t.event === 'core_rpc');
    const coreModelEvents = byReq.filter(
      (t) => t.event === 'core_model_resolve' || t.event === 'core_model_test_report',
    );

    const totalAiHttpAttempts = aiStages.reduce((s, x) => s + (x.http_attempts ?? 0), 0);
    const totalAiModelCalls = aiStages.reduce((s, x) => s + (x.model_calls ?? 0), 0);
    const totalRepairs = aiStages.reduce((s, x) => s + (x.repair_attempts ?? 0), 0);

    // Core assertions per G01
    assert(bffTurn, `${run.id}: missing bff_turn / bff_model_test for ${run.requestId}`);
    assert(coreRpcs.length > 0, `${run.id}: missing core_rpc events for ${run.requestId}`);
    if (run.id !== 'cancelled') {
      assert(aiStages.length > 0, `${run.id}: missing ai_stage events for ${run.requestId}`);
      assert.equal(
        aiHttpAttempts.length,
        run.stubCallsCount,
        `${run.id}: ai_http_attempt count (${aiHttpAttempts.length}) != model stub calls (${run.stubCallsCount})`,
      );
      assert.equal(
        totalAiHttpAttempts,
        run.stubCallsCount,
        `${run.id}: ai_stage.http_attempts sum (${totalAiHttpAttempts}) != stub calls (${run.stubCallsCount})`,
      );
    }

    if (run.id === 'model_test') {
      assert.equal(run.stubCallsCount, 1);
      assert.equal(bffTurn.outcome, 'ok');
      assert(coreModelEvents.some((e) => e.event === 'core_model_resolve'));
      assert(coreModelEvents.some((e) => e.event === 'core_model_test_report' && e.probe_success === true));
    } else if (run.id === 'clarify') {
      assert.equal(run.stubCallsCount, 1);
      assert.equal(bffTurn.outcome, 'done');
      assert.equal(bffTurn.intent, 'clarify');
      assert(typeof bffTurn.first_meaningful_sse_ms === 'number');
    } else if (run.id === 'query') {
      assert.equal(run.stubCallsCount, 2);
      assert.equal(totalAiModelCalls, 2);
      assert.equal(bffTurn.outcome, 'done');
      assert.equal(bffTurn.intent, 'query');
      assert(coreRpcs.some((r) => r.method.endsWith('/ExecuteReadQuery')));
    } else if (run.id === 'query_repair') {
      assert.equal(run.stubCallsCount, 3);
      assert.equal(totalAiModelCalls, 3);
      assert.equal(totalRepairs, 1);
      assert.equal(bffTurn.outcome, 'done');
    } else if (run.id === 'change_repair') {
      assert.equal(run.stubCallsCount, 3);
      assert.equal(totalAiModelCalls, 3);
      assert.equal(totalRepairs, 1);
      assert.equal(bffTurn.outcome, 'done');
      assert(typeof bffTurn.proposal_fetch_ms === 'number');
      assert(coreRpcs.some((r) => r.method.endsWith('/CreateProposal')));
      assert(coreRpcs.some((r) => r.method.endsWith('/GetProposal')));
    } else if (run.id === 'error_upstream') {
      assert.equal(run.stubCallsCount, 1);
      assert.equal(bffTurn.outcome, 'error');
      assert.equal(bffTurn.first_meaningful_sse_ms, null);
      assert.equal(aiHttpAttempts[0].http_status, 503);
    } else if (run.id === 'cancelled') {
      assert.equal(bffTurn.outcome, 'cancelled');
      assert.equal(bffTurn.error_code, 'CANCELLED');
      assert.equal(bffTurn.first_meaningful_sse_ms, null);
    }

    return {
      scenario: run.id,
      requestId: run.requestId,
      clientElapsedMs: run.clientElapsedMs,
      stubCallsCount: run.stubCallsCount,
      distinctStubConnections: new Set(run.stubDelta.map((c) => c.connId)).size,
      totalAiModelCalls,
      totalAiHttpAttempts,
      totalRepairs,
      bffTurn,
      bffStages,
      aiStages,
      aiHttpAttempts,
      coreRpcCount: coreRpcs.length,
      coreRpcTotalMs: +coreRpcs.reduce((s, r) => s + (r.elapsed_ms ?? 0), 0).toFixed(3),
      coreModelEvents,
    };
  });

  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const report = {
    generatedAt: new Date().toISOString(),
    revision,
    project,
    sanitization: {
      checkedPatterns: forbiddenSecrets.map(([k]) => k),
      leaksFound: leaks.length,
      passed: true,
    },
    scenarios: reconciled,
  };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'm7-01-g01-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');

  // Build concise Markdown summary table
  const rows = reconciled.map((s) => {
    const firstByte = s.aiHttpAttempts[0]?.first_byte_ms ?? '—';
    const connectMs = s.aiHttpAttempts[0]?.connect_ms ?? '—';
    const firstMeaningful =
      s.bffTurn?.first_meaningful_sse_ms !== undefined && s.bffTurn?.first_meaningful_sse_ms !== null
        ? s.bffTurn.first_meaningful_sse_ms
        : '—';
    const outcome = s.bffTurn?.outcome ?? '—';
    return `| ${s.scenario} | \`${s.requestId}\` | ${outcome} | ${s.totalAiModelCalls} | ${s.stubCallsCount} (${s.distinctStubConnections} 新建连接) | ${s.totalRepairs} | ${connectMs} | ${firstByte} | ${firstMeaningful} | ${s.bffTurn?.total_ms ?? '—'} | ${s.coreRpcCount} (${s.coreRpcTotalMs} ms) |`;
  });

  const md = [
    '# M7-01 · G01 单轮全链路追踪对账与脱敏验收报告',
    '',
    `生成时间：${report.generatedAt} ｜ 代码基线：\`${revision}\` ｜ 隔离环境：\`${project}\`（原生编译 Go Core + Python Uvicorn + Node BFF + 确定性本机模型桩）`,
    '',
    '## 1. 分场景按 `request_id` 还原对账',
    '',
    '| 场景 | `request_id` | 终态 | 模型调用 | 实际 HTTP 尝试（TCP 连接） | 语义/草案修复 | 首尝试建连 ms | 首尝试 TTFB ms | BFF 首个有效 SSE ms | BFF 总耗时 ms | Go Core RPC 数（累计 ms） |',
    '|---|---|---|---:|---|---:|---:|---:|---:|---:|---|',
    ...rows,
    '',
    '## 2. 脱敏扫描结果',
    '',
    `- 扫描范围：Go Core + Python AI Orchestrator + Node BFF 全部标准输出与错误日志。`,
    `- 校验项（${forbiddenSecrets.length} 类）：\`${forbiddenSecrets.map(([k]) => k).join('`, `')}\`。`,
    `- 泄露计数：**0**（通过）。`,
    '',
    '## 3. 原始数据与冻结规范',
    '',
    '- 冻结测试数据与 5.3 节阈值：[m7-01-frozen-spec.json](./m7-01-frozen-spec.json)',
    '- 完整 G01 三端关联原始记录：[m7-01-g01-report.json](./m7-01-g01-report.json)',
    '- 优化前 Python A 组 3 轮并发基线：[a-20261225/complete.json](./a-20261225/complete.json)（已校验 93,202 请求，`source_verified: true`）',
    '- 优化前单用户浏览器基线：[e2e/README.md](./e2e/README.md)',
    '',
  ].join('\n');
  writeFileSync(join(outDir, 'm7-01-g01-report.md'), md, 'utf8');

  console.log('\n[M7-01 G01] ALL 7 SCENARIOS RECONCILED & SANITIZATION VERIFIED (0 LEAKS):');
  console.log(rows.join('\n'));
} finally {
  for (const child of procs) {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  await new Promise((resolve) => modelStub.close(() => resolve()));
  try {
    compose(['down', '-v', '--remove-orphans']);
  } catch {
    // ignore cleanup failure
  }
  if (existsSync(coreBin)) {
    try {
      // leave cleanup best-effort on Windows
      execFileSync(isWin ? 'cmd' : 'rm', isWin ? ['/c', 'del', '/f', '/q', coreBin] : ['-f', coreBin], {
        stdio: 'ignore',
      });
    } catch {
      // ignore
    }
  }
}
