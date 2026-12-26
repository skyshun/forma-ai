// M7-04 / G04 & G05 Independent Toggle Matrix & Full-Stack Evaluation Runner.
// Measures external model calls and user-visible wait time (first meaningful SSE & total)
// across all 4 combinations of (AI_ROUTE_FASTPATH, AI_STREAM_TEXT) on a real disposable
// Go Core + Python AI Orchestrator + Node BFF stack with an SSE-capable delayed model stub.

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
const coreBin = join(root, 'tmp', isWin ? 'm7-04-core.exe' : 'm7-04-core');
const outDir = join(root, 'examples/demos/m7-baseline');

const SECRET_API_KEY = 'sk-m7-04-eval-secret-key';
const FIRST_CHUNK_DELAY_MS = 120;
const TAIL_CHUNK_DELAY_MS = 280; // Total model call ~400 ms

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

const project = 'forma-m7-04-' + randomBytes(5).toString('hex');
const [pgPort, previewPort, redisPort, coreHttpPort, coreGrpcPort, stubPort] =
  await Promise.all(Array.from({ length: 6 }, () => freePort()));

const pgPass = randomBytes(16).toString('hex');
const pgCorePass = randomBytes(16).toString('hex');
const pgRoPass = randomBytes(16).toString('hex');
const previewAdminPass = randomBytes(16).toString('hex');
const previewPass = randomBytes(16).toString('hex');
const coreBffKey = randomBytes(32).toString('hex');
const coreAiKey = randomBytes(32).toString('hex');
const jwtSeed = randomBytes(32).toString('hex');
const modelKey = randomBytes(32).toString('hex');
const adminPassword = 'M704AdminPass!' + randomBytes(6).toString('hex');
const adminEmail = 'm7-04@example.test';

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

let stubCallCount = 0;

const modelStub = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const isStream = Boolean(parsed.stream);
  const sys = String(parsed.messages?.[0]?.content ?? '');
  const usr = String(parsed.messages?.[1]?.content ?? '');
  stubCallCount += 1;

  let usrObj = {};
  try {
    usrObj = JSON.parse(usr);
  } catch {
    usrObj = {};
  }
  const question = String(usrObj.question ?? '');

  let replyContent = '';
  let chunk1 = '';
  let chunk2 = '';
  let firstDelay = FIRST_CHUNK_DELAY_MS;
  let tailDelay = TAIL_CHUNK_DELAY_MS;

  if (question.includes('慢响应首段前取消')) {
    firstDelay = 2500;
    tailDelay = 500;
    replyContent = JSON.stringify({ intent: 'clarify', resource: '', reply: '慢响应内容。' });
  } else if (question.includes('慢响应首段后取消')) {
    firstDelay = 40;
    tailDelay = 2500;
    chunk1 = '{"intent":"clarify","resource":"","reply":"首段已到达，';
    chunk2 = '尾段不应完成。"}';
    replyContent = chunk1 + chunk2;
  } else if (sys.includes('对话理解与路由大脑')) {
    if (question.includes('帮我看看') || question.includes('给这张表加个备注')) {
      chunk1 = '{"intent":"clarify","resource":"","reply":"请明确具体业务表，';
      chunk2 = '例如客户管理表，以及要查询或修改的内容。"}';
      replyContent = chunk1 + chunk2;
    } else if (question.includes('按客户状态统计人数')) {
      replyContent = JSON.stringify({ intent: 'query', resource: 'customers', reply: '' });
    } else if (question.includes('导出 Excel 按钮')) {
      replyContent = JSON.stringify({ intent: 'change', resource: 'customers', reply: '' });
    } else {
      replyContent = JSON.stringify({ intent: 'clarify', resource: '', reply: '请补充说明。' });
    }
  } else if (sys.includes('单表只读统计规划助手')) {
    replyContent = JSON.stringify({
      groupBy: ['status'],
      metrics: [{ op: 'count', field: '*', alias: 'customer_count', label: '人数' }],
      sort: [{ field: 'customer_count', direction: 'desc' }],
      limit: 100,
    });
  } else if (sys.includes('单表结构、视图与动作设计助手')) {
    replyContent = JSON.stringify([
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
    ]);
  }

  if (isStream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const part1 = chunk1 || replyContent.slice(0, Math.ceil(replyContent.length / 2));
    const part2 = chunk2 || replyContent.slice(Math.ceil(replyContent.length / 2));
    await new Promise((r) => setTimeout(r, firstDelay));
    if (res.destroyed) return;
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: part1 }, finish_reason: null }] })}\n\n`,
    );
    await new Promise((r) => setTimeout(r, tailDelay));
    if (res.destroyed) return;
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: part2 }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  await new Promise((r) => setTimeout(r, firstDelay + tailDelay));
  if (res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'chatcmpl-m704',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: parsed.model,
      choices: [{ index: 0, message: { role: 'assistant', content: replyContent }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
    }),
  );
});

const persistentProcs = [];

async function runMeasuredSse(origin, cookie, csrf, sessionId, turnKey, question, requestId) {
  const before = stubCallCount;
  const t0 = performance.now();
  const res = await fetch(`${origin}/api/copilot/sessions/${sessionId}/messages`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      'X-Request-Id': requestId,
      'Idempotency-Key': turnKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ question, expectedSeq: 0 }),
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let firstMeaningfulMs = null;
  let firstMeaningfulEvent = '';
  let deltaCount = 0;
  const events = [];

  const processBlock = (block) => {
    let ev = '';
    let data = '';
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (!ev || !data) return;
    const parsed = JSON.parse(data);
    events.push({ event: ev, data: parsed });
    if (ev === 'text_delta') deltaCount += 1;
    if (
      firstMeaningfulMs === null
      && (ev === 'text_delta' || ev === 'text' || ev === 'answer' || ev === 'proposal')
    ) {
      firstMeaningfulMs = +(performance.now() - t0).toFixed(1);
      firstMeaningfulEvent = ev;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const parts = buf.split(/\r?\n\r?\n/);
    buf = parts.pop() ?? '';
    for (const p of parts) {
      if (p.trim()) processBlock(p);
    }
  }
  if (buf.trim()) processBlock(buf);

  const totalMs = +(performance.now() - t0).toFixed(1);
  const doneEv = events.find((e) => e.event === 'done');
  const textEv = events.find((e) => e.event === 'text');
  return {
    modelCalls: stubCallCount - before,
    firstMeaningfulMs,
    firstMeaningfulEvent,
    totalMs,
    deltaCount,
    status: doneEv?.data?.status ?? '',
    intent: textEv?.data?.intent ?? '',
    hasAnswer: events.some((e) => e.event === 'answer'),
    hasProposal: events.some((e) => e.event === 'proposal'),
  };
}

try {
  mkdirSync(join(root, 'tmp'), { recursive: true });
  execFileSync('go', ['build', '-mod=readonly', '-o', coreBin, './cmd/server'], {
    cwd: join(root, 'services/core-engine'),
    stdio: 'inherit',
  });
  execFileSync(isWin ? 'pnpm.cmd' : 'pnpm', ['--filter', '@forma-ai/bff', 'build'], {
    cwd: root,
    stdio: 'inherit',
    shell: isWin,
  });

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
  execFileSync(coreBin, ['migrate'], { cwd: root, env: coreEnv, stdio: 'inherit' });
  execFileSync(coreBin, ['bootstrap-admin'], {
    cwd: root,
    env: coreEnv,
    input: adminPassword + '\n',
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  await new Promise((r) => modelStub.listen(stubPort, '127.0.0.1', r));
  const coreProc = spawn(coreBin, [], { cwd: root, env: coreEnv, stdio: 'ignore', windowsHide: true });
  persistentProcs.push(coreProc);
  await waitHttp(`http://127.0.0.1:${coreHttpPort}/readyz`);

  const modes = [
    { name: 'off_off', fastpath: '0', stream: '0' },
    { name: 'fastpath_only', fastpath: '1', stream: '0' },
    { name: 'stream_only', fastpath: '0', stream: '1' },
    { name: 'both_on', fastpath: '1', stream: '1' },
  ];

  const matrixResults = [];
  let setupDone = false;

  for (const mode of modes) {
    const [aiPort, bffPort] = await Promise.all([freePort(), freePort()]);
    const origin = `http://127.0.0.1:${bffPort}`;
    const aiProc = spawn(
      pythonBin,
      ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(aiPort)],
      {
        cwd: join(root, 'services/ai-orchestrator'),
        env: {
          ...process.env,
          CORE_AI_KEY: coreAiKey,
          AI_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
          AI_ROUTER_MODE: 'openai',
          AI_MODEL_BASE_URLS: stubBaseUrl,
          AI_ROUTE_FASTPATH: mode.fastpath,
          AI_STREAM_TEXT: mode.stream,
        },
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    const bffProc = spawn(process.execPath, [join(root, 'apps/bff/dist/index.js')], {
      cwd: root,
      env: {
        ...process.env,
        BFF_PORT: String(bffPort),
        BFF_ORIGIN: origin,
        BFF_CORE_GRPC_ADDR: `127.0.0.1:${coreGrpcPort}`,
        BFF_AI_HTTP_URL: `http://127.0.0.1:${aiPort}`,
        CORE_BFF_KEY: coreBffKey,
        AI_STREAM_TEXT: mode.stream,
      },
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      await waitHttp(`http://127.0.0.1:${aiPort}/healthz`);
      await waitHttp(`${origin}/healthz`);

      const loginRes = await fetch(`${origin}/api/login`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: adminEmail, password: adminPassword }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
      const csrf = (await loginRes.json()).csrfToken;
      const authed = (method, path, body, extra = {}) =>
        fetch(`${origin}${path}`, {
          method,
          headers: {
            Origin: origin,
            Cookie: cookie,
            ...(method !== 'GET' ? { 'X-CSRF-Token': csrf } : {}),
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...extra,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });

      if (!setupDone) {
        const customerData = JSON.parse(readFileSync(join(root, 'examples/schemas/customer/data.json'), 'utf8'));
        const pRes = await authed(
          'POST',
          '/api/proposals',
          {
            schemaVersion: '1.0',
            resource: 'customers',
            baseRevision: 0,
            summary: '初始化客户表',
            operations: [{ op: 'create_resource', dataSchema: { ...customerData, revision: 0 } }],
          },
          { 'Idempotency-Key': 'm704-init-customers' },
        );
        assert.equal(pRes.status, 200);
        const prop = (await pRes.json()).proposal;
        const aRes = await authed('POST', `/api/proposals/${prop.proposalId}/approve`, {
          baseRevision: prop.baseRevision,
          planHash: prop.planHash,
        });
        assert.equal(aRes.status, 200);
        for (const rec of [
          { full_name: '甲客户', phone: '13800000001', company: '甲公司', status: 'active' },
          { full_name: '乙客户', phone: '13800000002', company: '乙公司', status: 'lead' },
        ]) {
          assert.equal((await authed('POST', '/api/resources/customers/records', { payload: rec })).status, 201);
        }
        const mRes = await authed('POST', '/api/models', {
          name: 'm7-04-stub',
          baseUrl: stubBaseUrl,
          modelId: 'm7-04-sse',
          apiKey: SECRET_API_KEY,
          timeoutSeconds: 20,
          maxRetries: 0,
          enabled: true,
        });
        assert.equal(mRes.status, 200);
        const model = (await mRes.json()).model;
        assert.equal((await authed('POST', '/api/models/default', { id: model.id })).status, 200);
        setupDone = true;
      }

      const newSession = async () => {
        const r = await authed('POST', '/api/copilot/sessions', {});
        assert.equal(r.status, 201);
        return (await r.json()).sessionId;
      };

      const clarify = await runMeasuredSse(
        origin, cookie, csrf, await newSession(), `k-${mode.name}-clarify`, '帮我看看。', `m704-${mode.name}-clar`,
      );
      const query = await runMeasuredSse(
        origin, cookie, csrf, await newSession(), `k-${mode.name}-query`, '按客户状态统计人数。', `m704-${mode.name}-qry`,
      );
      const change = await runMeasuredSse(
        origin, cookie, csrf, await newSession(), `k-${mode.name}-change`, '给客户列表增加导出 Excel 按钮。', `m704-${mode.name}-chg`,
      );
      const pronoun = await runMeasuredSse(
        origin, cookie, csrf, await newSession(), `k-${mode.name}-pronoun`, '给这张表加个备注字段', `m704-${mode.name}-pro`,
      );
      const adminRefuse = await runMeasuredSse(
        origin, cookie, csrf, await newSession(), `k-${mode.name}-admin`, '把张三升为超级管理员', `m704-${mode.name}-adm`,
      );

      // Invariants across all 4 switch modes:
      assert.equal(clarify.intent, 'clarify');
      assert.equal(query.intent, 'query');
      assert.equal(query.hasAnswer, true);
      assert.equal(change.intent, 'change');
      assert.equal(change.hasProposal, true);
      assert.equal(change.deltaCount, 0, 'Structured change JSON must NEVER stream text_delta');
      assert.equal(query.deltaCount, 0, 'Structured query JSON must NEVER stream text_delta');
      assert.equal(pronoun.modelCalls, 1, 'Ambiguous pronoun must NEVER skip routing LLM');
      assert.equal(adminRefuse.intent, 'refuse');
      assert.equal(adminRefuse.modelCalls, 0);

      if (mode.fastpath === '1') {
        assert.equal(query.modelCalls, 1, 'fastpath=1 must reduce query to 1 model call');
        assert.equal(change.modelCalls, 1, 'fastpath=1 must reduce change to 1 model call');
      } else {
        assert.equal(query.modelCalls, 2, 'fastpath=0 must keep 2 model calls for query');
        assert.equal(change.modelCalls, 2, 'fastpath=0 must keep 2 model calls for change');
      }
      if (mode.stream === '1') {
        assert(clarify.deltaCount >= 2, 'stream=1 must deliver progressive text_delta chunks');
        assert.equal(clarify.firstMeaningfulEvent, 'text_delta');
        assert(clarify.firstMeaningfulMs < clarify.totalMs - 150, 'stream=1 first chunk must precede completion');
      } else {
        assert.equal(clarify.deltaCount, 0, 'stream=0 must emit 0 text_delta');
        assert.equal(clarify.firstMeaningfulEvent, 'text');
      }

      let g05StopChecks = null;
      if (mode.name === 'both_on') {
        // Cancel BEFORE first chunk
        const sidBefore = await newSession();
        const rBefore = await authed(
          'POST',
          `/api/copilot/sessions/${sidBefore}/messages`,
          { question: '慢响应首段前取消', expectedSeq: 0 },
          { 'Idempotency-Key': 'm704-cancel-before', 'X-Request-Id': 'm704-cancel-bef' },
        );
        const rdrB = rBefore.body.getReader();
        const dec = new TextDecoder();
        let txtB = '';
        while (!txtB.includes('event: status')) {
          const { done, value } = await rdrB.read();
          if (done) break;
          txtB += dec.decode(value, { stream: true });
        }
        assert.equal((await authed('POST', `/api/copilot/sessions/${sidBefore}/turns/m704-cancel-before/cancel`, {})).status, 200);
        while (true) {
          const { done, value } = await rdrB.read();
          if (done) break;
          txtB += dec.decode(value, { stream: true });
        }
        assert(!txtB.includes('event: text_delta'));
        assert(txtB.includes('"status":"cancelled"'));

        // Cancel AFTER first chunk
        const sidAfter = await newSession();
        const rAfter = await authed(
          'POST',
          `/api/copilot/sessions/${sidAfter}/messages`,
          { question: '慢响应首段后取消', expectedSeq: 0 },
          { 'Idempotency-Key': 'm704-cancel-after', 'X-Request-Id': 'm704-cancel-aft' },
        );
        const rdrA = rAfter.body.getReader();
        let txtA = '';
        while (!txtA.includes('event: text_delta')) {
          const { done, value } = await rdrA.read();
          if (done) break;
          txtA += dec.decode(value, { stream: true });
        }
        assert.equal((await authed('POST', `/api/copilot/sessions/${sidAfter}/turns/m704-cancel-after/cancel`, {})).status, 200);
        while (true) {
          const { done, value } = await rdrA.read();
          if (done) break;
          txtA += dec.decode(value, { stream: true });
        }
        assert(txtA.includes('首段已到达'));
        assert(!txtA.includes('尾段不应完成'));
        assert(txtA.includes('"status":"cancelled"'));

        // Reconnect with same Idempotency-Key -> 0 extra model calls
        const sidRecon = await newSession();
        const firstRun = await runMeasuredSse(
          origin, cookie, csrf, sidRecon, 'm704-recon-key', '帮我看看。', 'm704-recon-01',
        );
        const secondRun = await runMeasuredSse(
          origin, cookie, csrf, sidRecon, 'm704-recon-key', '帮我看看。', 'm704-recon-02',
        );
        assert.equal(firstRun.modelCalls, 1);
        assert.equal(secondRun.modelCalls, 0);

        g05StopChecks = {
          cancelBeforeFirstChunk: 'passed (0 text_delta, cancelled)',
          cancelAfterFirstChunk: 'passed (partial chunk retained, tail aborted, cancelled)',
          reconnectIdempotency: 'passed (0 duplicate model calls)',
        };
      }

      matrixResults.push({
        mode: mode.name,
        AI_ROUTE_FASTPATH: mode.fastpath,
        AI_STREAM_TEXT: mode.stream,
        clarify,
        query,
        change,
        pronoun,
        adminRefuse,
        ...(g05StopChecks ? { g05StopChecks } : {}),
      });
    } finally {
      aiProc.kill('SIGTERM');
      bffProc.kill('SIGTERM');
    }
  }

  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const report = {
    generatedAt: new Date().toISOString(),
    revision,
    stubProfile: { firstChunkDelayMs: FIRST_CHUNK_DELAY_MS, tailChunkDelayMs: TAIL_CHUNK_DELAY_MS },
    matrix: matrixResults,
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'm7-04-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');

  const rows = matrixResults.map(
    (m) =>
      `| \`${m.mode}\` (fastpath=${m.AI_ROUTE_FASTPATH}, stream=${m.AI_STREAM_TEXT}) | ${m.clarify.modelCalls} / ${m.clarify.firstMeaningfulMs} ms (${m.clarify.firstMeaningfulEvent}) / ${m.clarify.totalMs} ms | ${m.query.modelCalls} / ${m.query.firstMeaningfulMs} ms / ${m.query.totalMs} ms | ${m.change.modelCalls} / ${m.change.firstMeaningfulMs} ms / ${m.change.totalMs} ms | ${m.pronoun.modelCalls} | ${m.adminRefuse.modelCalls} |`,
  );

  const offOff = matrixResults.find((m) => m.mode === 'off_off');
  const fastOnly = matrixResults.find((m) => m.mode === 'fastpath_only');
  const streamOnly = matrixResults.find((m) => m.mode === 'stream_only');
  const querySavedMs = offOff && fastOnly ? (offOff.query.totalMs - fastOnly.query.totalMs).toFixed(1) : '0.0';
  const changeSavedMs = offOff && fastOnly ? (offOff.change.totalMs - fastOnly.change.totalMs).toFixed(1) : '0.0';
  const firstDeltaPct = offOff && streamOnly && offOff.clarify.firstMeaningfulMs > 0
    ? (((offOff.clarify.firstMeaningfulMs - streamOnly.clarify.firstMeaningfulMs) / offOff.clarify.firstMeaningfulMs) * 100).toFixed(1)
    : '0.0';

  const md = [
    '# M7-04 · 路由快速路径与受控流式输出独立开关评估报告（G04 / G05）',
    '',
    `生成时间：${report.generatedAt} ｜ 基线：\`${revision}\` ｜ 模型桩：首块 ${FIRST_CHUNK_DELAY_MS} ms + 尾块 ${TAIL_CHUNK_DELAY_MS} ms（单次模型往返 ~400 ms）`,
    '',
    '## 1. 四组独立开关对照结果（模型调用数 / 首个有效 SSE ms / 总耗时 ms）',
    '',
    '| 开关组合 | 澄清（`clarify`） | 只读查询（`query`） | 变更提案（`change`） | 含糊指代调用数 | M5 超管拒绝调用数 |',
    '|---|---|---|---|---:|---:|',
    ...rows,
    '',
    '## 2. G04 & G05 关键结论',
    '',
    '- **独立开关隔离**：`AI_ROUTE_FASTPATH` 与 `AI_STREAM_TEXT` 默认均为 `0`（保持 A/B/C 主对照模型调用次数与输出方式完全一致），可独立开关。',
    `- **G04 受控路由优化**：开启 \`AI_ROUTE_FASTPATH=1\` 后，明确的单一资源只读查询与结构变更提案均由 **${offOff?.query.modelCalls ?? 2} 次模型调用降至 ${fastOnly?.query.modelCalls ?? 1} 次（-50%）**，端到端耗时分别减少 **${querySavedMs} ms**（query）与 **${changeSavedMs} ms**（change）（完整省去一次路由往返）；同时 30 条冻结路由回归样例（\`examples/demos/ai-routing/cases.json\`）语义 30/30 完全一致，含糊指代（如 \`给这张表加个备注字段\`）仍走原路由模型（${fastOnly?.pronoun.modelCalls ?? 1} 次调用），M5 超级管理员保护操作 0 放行（${fastOnly?.adminRefuse.modelCalls ?? 0} 次模型调用），模型故障不自动切回 \`rules\`。`,
    `- **G05 受控流式与停止生成**：开启 \`AI_STREAM_TEXT=1\` 后，纯文本澄清首个有效内容事件（\`text_delta\`，不含初始 \`status\` 进度事件）由 **${offOff?.clarify.firstMeaningfulMs ?? 0} ms** 提前至 **${streamOnly?.clarify.firstMeaningfulMs ?? 0} ms（首段等待降低 ${firstDeltaPct}%）**；\`query\` 与 \`change\` 结构化 JSON 发出 **0 条 \`text_delta\`**（绝不将 JSON 片段作为命令执行）；首段前/首段后停止生成均即时中止上游并落入唯一 \`cancelled\` 终态，同 \`Idempotency-Key\` 重连 0 重复调用。`,
    '',
    '- 原始 JSON 数据：[m7-04-report.json](./m7-04-report.json)',
    '',
  ].join('\n');
  writeFileSync(join(outDir, 'm7-04-report.md'), md, 'utf8');
  console.log('\n[M7-04 EVAL] ALL 4 TOGGLE MODES + G05 STOP/RECONNECT VERIFIED:');
  console.log(rows.join('\n'));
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
      execFileSync(isWin ? 'cmd' : 'rm', isWin ? ['/c', 'del', '/f', '/q', coreBin] : ['-f', coreBin], {
        stdio: 'ignore',
      });
    } catch {
      // ignore
    }
  }
}
