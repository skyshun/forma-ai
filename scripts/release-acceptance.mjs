// M4-5 Platform Release Acceptance Drill:
// Verifies Helm chart + live Docker Compose drills:
// 1) Migration & idempotency  2) Schema publish & rollback  3) pg_dump/pg_restore backup & recovery
// 4) Secret/key rotation      5) Readiness/alert probes     6) Redis & AI graceful degradation
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const secret = () => randomBytes(32).toString('hex');
const project = 'forma-m45-' + randomBytes(6).toString('hex');
const admin = { email: 'admin@example.test', password: secret() };

const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const webPort = String(socket.address().port);
socket.close();
const origin = `http://127.0.0.1:${webPort}`;

const env = {
  ...process.env,
  COMPOSE_DISABLE_ENV_FILE: '1',
  COMPOSE_PROFILES: '',
  WEB_PORT: webPort,
  BFF_ORIGIN: origin,
  BFF_PORT: '0',
  POSTGRES_PORT: '0',
  REDIS_PORT: '0',
  PREVIEW_PORT: '0',
  POSTGRES_USER: 'forma_admin',
  POSTGRES_DB: 'forma',
  POSTGRES_PASSWORD: secret(),
  POSTGRES_CORE_PASSWORD: secret(),
  POSTGRES_READONLY_PASSWORD: secret(),
  PREVIEW_ADMIN_PASSWORD: secret(),
  PREVIEW_PASSWORD: secret(),
  CORE_BFF_KEY: secret(),
  JWT_ED25519_SEED: secret(),
  CORE_AI_KEY: secret(),
  CORE_MODEL_KEY: secret(),
  JWT_ISSUER: 'forma-core',
  JWT_ACCESS_TTL_SECONDS: '900',
  AI_ROUTER_MODE: 'openai',
};

function compose(args, opts = {}) {
  return execFileSync(
    'docker',
    ['compose', '-p', project, '-f', 'deploy/docker-compose.yml', '--profile', 'full', ...args],
    {
      cwd: root,
      windowsHide: true,
      env: opts.env ?? env,
      input: opts.input,
      stdio: 'pipe',
      encoding: 'utf8',
      maxBuffer: 16 << 20,
    },
  ).trim();
}

function sql(query) {
  return compose(
    ['exec', '-T', 'postgres', 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', env.POSTGRES_USER, '-d', env.POSTGRES_DB, '-qAt'],
    { input: query },
  );
}

function coreHealthcheckOk() {
  try {
    compose(['exec', '-T', 'core-engine', '/core-engine', 'healthcheck']);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(fn, label, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch {
      // retry until deadline
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function apiLogin() {
  const res = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ email: admin.email, password: admin.password }),
  });
  assert.equal(res.status, 200, `login failed: ${res.status}`);
  const setCookie = res.headers.get('set-cookie') || '';
  const cookie = setCookie.split(';')[0];
  assert.ok(cookie.startsWith('forma_session='), `missing session cookie: ${setCookie}`);
  const body = await res.json();
  assert.ok(body.csrfToken, 'missing csrfToken');
  return { cookie, csrf: body.csrfToken };
}

async function api(session, method, path, body, extraHeaders = {}) {
  const headers = {
    Origin: origin,
    Cookie: session.cookie,
    ...extraHeaders,
  };
  if (method !== 'GET' && method !== 'HEAD') {
    headers['X-CSRF-Token'] = session.csrf;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${origin}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

// Step 0: Verify Helm chart lint, template rendering, and credential boundaries.
console.log('[M4-5 0/6] Verifying Helm chart (lint + template + security boundaries)...');
execFileSync(process.execPath, [resolve(root, 'scripts/check-helm.mjs')], {
  cwd: root,
  stdio: 'inherit',
});

const startedAt = Date.now();
try {
  // Step 1: Full-stack boot + migration idempotency check.
  console.log(`[M4-5 1/6] Booting isolated full stack ${project} and verifying migrations...`);
  compose(['up', '--build', '-d', '--wait', '--wait-timeout', '180']);
  const migCount = Number(sql('SELECT count(*) FROM forma_sys.schema_migrations;'));
  assert.equal(migCount, 10, `Expected 10 migrations (0001..0010), got ${migCount}`);
  // Re-run migrate container to confirm idempotent upgrade.
  compose(['run', '--rm', 'migrate']);
  assert.equal(Number(sql('SELECT count(*) FROM forma_sys.schema_migrations;')), 10);
  assert.equal(coreHealthcheckOk(), true, 'core-engine /readyz must be 200');
  const webRoot = await fetch(`${origin}/`);
  assert.equal(webRoot.status, 200, 'Web Nginx root must return 200');

  compose(
    ['exec', '-T', '-e', `FORMA_OPERATOR_EMAIL=${admin.email}`, '-e', 'FORMA_ADMIN_FIELD_KEYS=customers.phone',
      'core-engine', '/core-engine', 'bootstrap-admin'],
    { input: `${admin.password}\n` },
  );
  let session = await apiLogin();

  // Step 2: Schema publish (v1 -> v2 disable field -> rollback to v3) + data preservation.
  console.log('[M4-5 2/6] Running schema publish & rollback drill (v1 -> v2 -> rollback v3)...');
  const dataSchema = JSON.parse(
    readFileSync(resolve(root, 'examples/schemas/customer/data.json'), 'utf8'),
  );
  dataSchema.revision = 0;

  const p1 = await api(
    session,
    'POST',
    '/api/proposals',
    {
      schemaVersion: '1.0',
      resource: 'customers',
      baseRevision: 0,
      summary: 'M4-5 create customers v1',
      operations: [{ op: 'create_resource', dataSchema }],
    },
    { 'Idempotency-Key': 'm45-create-v1' },
  );
  assert.equal(p1.status, 200, p1.text);
  const a1 = await api(session, 'POST', `/api/proposals/${p1.json.proposal.proposalId}/approve`, {
    baseRevision: 0,
    planHash: p1.json.proposal.planHash,
  });
  assert.equal(a1.status, 200, a1.text);
  assert.equal(a1.json.result.newRevision, 1);

  const recA = await api(session, 'POST', '/api/resources/customers/records', {
    payload: { full_name: '甲客户', phone: '13900001001', company: '旧公司', status: 'active' },
  });
  assert.equal(recA.status, 201, recA.text);

  // Publish v2 disabling `company`.
  const p2 = await api(
    session,
    'POST',
    '/api/proposals',
    {
      schemaVersion: '1.0',
      resource: 'customers',
      baseRevision: 1,
      summary: 'M4-5 deprecate company v2',
      operations: [{ op: 'deprecate_field', fieldName: 'company', reason: 'M4-5 rollback drill' }],
    },
    { 'Idempotency-Key': 'm45-disable-v2' },
  );
  assert.equal(p2.status, 200, p2.text);
  const a2 = await api(session, 'POST', `/api/proposals/${p2.json.proposal.proposalId}/approve`, {
    baseRevision: 1,
    planHash: p2.json.proposal.planHash,
  });
  assert.equal(a2.status, 200, a2.text);
  assert.equal(a2.json.result.newRevision, 2);

  const recB = await api(session, 'POST', '/api/resources/customers/records', {
    payload: { full_name: '乙客户', phone: '13900001002', status: 'lead' },
  });
  assert.equal(recB.status, 201, recB.text);

  // Rollback to v1 -> publishes v3.
  const rb = await api(
    session,
    'POST',
    '/api/resources/customers/rollback-proposals',
    { baseRevision: 2, targetRevision: 1 },
    { 'Idempotency-Key': 'm45-rollback-v3' },
  );
  assert.equal(rb.status, 200, rb.text);
  const a3 = await api(session, 'POST', `/api/proposals/${rb.json.proposal.proposalId}/approve`, {
    baseRevision: 2,
    planHash: rb.json.proposal.planHash,
  });
  assert.equal(a3.status, 200, a3.text);
  assert.equal(a3.json.result.newRevision, 3);

  const listV3 = await api(session, 'GET', '/api/resources/customers/records?page=1&pageSize=20');
  assert.equal(listV3.status, 200, listV3.text);
  assert.equal(listV3.json.items.length, 2);
  const restoredA = listV3.json.items.find((r) => r.full_name === '甲客户');
  assert.equal(restoredA?.company, '旧公司', 'Rollback must preserve pre-disable column value');

  // Step 3: Logical Backup & Disaster Recovery Drill (pg_dump -> destructive drop -> pg_restore).
  console.log('[M4-5 3/6] Running PostgreSQL backup & disaster recovery drill (pg_dump / pg_restore)...');
  compose([
    'exec', '-T', 'postgres',
    'pg_dump', '-U', env.POSTGRES_USER, '-d', env.POSTGRES_DB,
    '-n', 'forma_sys', '-n', 'app_data', '-Fc', '-f', '/tmp/forma-backup.dump',
  ]);
  // Stop writers before simulating catastrophic database loss.
  compose(['stop', 'core-engine']);
  sql('DROP SCHEMA IF EXISTS app_data CASCADE; DROP SCHEMA IF EXISTS forma_sys CASCADE;');
  assert.equal(
    sql("SELECT count(*) FROM information_schema.schemata WHERE schema_name IN ('forma_sys','app_data');"),
    '0',
    'Disaster simulation must drop forma_sys and app_data',
  );
  // Restore from backup dump preserving role ownership (forma_admin -> forma_sys, forma_core -> app_data).
  compose([
    'exec', '-T', 'postgres',
    'pg_restore', '-U', env.POSTGRES_USER, '-d', env.POSTGRES_DB, '--exit-on-error', '/tmp/forma-backup.dump',
  ]);
  // Re-run migrate (idempotent) and bring core-engine back up.
  compose(['run', '--rm', 'migrate']);
  compose(['start', 'core-engine']);
  await waitFor(() => coreHealthcheckOk(), 'core-engine healthy after backup restore');

  let afterRestore = null;
  let lastRestoreResp = null;
  await waitFor(async () => {
    const r = await api(session, 'GET', '/api/resources/customers/records?page=1&pageSize=20');
    lastRestoreResp = `${r.status} ${r.text}`;
    if (r.status === 200) {
      afterRestore = r;
      return true;
    }
    return false;
  }, `BFF reconnected to core-engine after backup restore (last: ${lastRestoreResp ?? 'none'})`);
  assert.equal(afterRestore.json.items.length, 2, 'All 2 customer rows must be restored');
  assert.equal(
    afterRestore.json.items.find((r) => r.full_name === '甲客户')?.company,
    '旧公司',
  );

  // Step 4: Secret / Key Rotation Drill (rotate JWT_ED25519_SEED, CORE_BFF_KEY, CORE_AI_KEY).
  console.log('[M4-5 4/6] Running secret & key rotation drill (JWT + BFF/AI service keys)...');
  const oldSession = session;
  const rotatedEnv = {
    ...env,
    JWT_ED25519_SEED: secret(),
    CORE_BFF_KEY: secret(),
    CORE_AI_KEY: secret(),
  };
  compose(['up', '-d', '--no-deps', '--force-recreate', 'core-engine', 'bff', 'ai-orchestrator'], {
    env: rotatedEnv,
  });
  compose(['restart', 'web'], { env: rotatedEnv });
  await waitFor(() => coreHealthcheckOk(), 'core-engine ready after key rotation');
  await waitFor(async () => {
    const r = await fetch(`${origin}/api/session`, { headers: { Cookie: oldSession.cookie } });
    return r.status === 401;
  }, 'old JWT rejected with 401 after JWT_ED25519_SEED rotation');

  // Re-authenticate with rotated keys and verify full access.
  session = await apiLogin();
  const afterRotate = await api(session, 'GET', '/api/resources/customers/records?page=1&pageSize=20');
  assert.equal(afterRotate.status, 200, afterRotate.text);
  assert.equal(afterRotate.json.items.length, 2);

  // Step 5: Alerting & Readiness Probes Drill (stop PostgreSQL -> /readyz fails -> recover).
  console.log('[M4-5 5/6] Running readiness probe & alert trigger drill (PostgreSQL outage & recovery)...');
  compose(['stop', 'postgres']);
  await waitFor(() => !coreHealthcheckOk(), 'core-engine /readyz returns 503 when PostgreSQL stops');
  compose(['start', 'postgres']);
  await waitFor(() => coreHealthcheckOk(), 'core-engine /readyz recovers to 200 after PostgreSQL restart');

  // Step 6: Graceful Degradation Drills (Redis outage + AI Orchestrator outage).
  console.log('[M4-5 6/6] Running graceful degradation drills (Redis outage + AI service outage)...');
  // 6a. Redis outage: /readyz turns 503 (alerting), while CRUD reads fall back to PG and still return 200.
  compose(['stop', 'redis']);
  await waitFor(() => !coreHealthcheckOk(), 'core-engine /readyz signals 503 during Redis outage');
  const duringRedisOutage = await api(session, 'GET', '/api/resources/customers/records?page=1&pageSize=20');
  assert.equal(duringRedisOutage.status, 200, 'CRUD must degrade gracefully when Redis is down');
  assert.equal(duringRedisOutage.json.items.length, 2);
  compose(['start', 'redis']);
  await waitFor(() => coreHealthcheckOk(), 'core-engine /readyz recovers after Redis restart');

  // 6b. AI Orchestrator outage: Copilot fails cleanly (502/503 on session + SSE error event), while CRUD read + write continue.
  const copilotSession = await api(session, 'POST', '/api/copilot/sessions', {});
  assert.equal(copilotSession.status, 201, copilotSession.text);
  compose(['stop', 'ai-orchestrator']);
  const newSessionWhileDown = await api(session, 'POST', '/api/copilot/sessions', {});
  assert.ok(
    newSessionWhileDown.status === 502 || newSessionWhileDown.status === 503,
    `Expected 502/503 for new copilot session when AI is down, got ${newSessionWhileDown.status}: ${newSessionWhileDown.text}`,
  );
  const copilotTurn = await api(
    session,
    'POST',
    `/api/copilot/sessions/${copilotSession.json.sessionId}/messages`,
    { question: '统计客户状态', expectedSeq: 0, targetResource: 'customers' },
    { 'Idempotency-Key': 'm45-ai-down-01' },
  );
  assert.ok(
    copilotTurn.status === 502 || copilotTurn.status === 503 || copilotTurn.text.includes('event: error'),
    `Expected unavailable error when AI Orchestrator is down, got ${copilotTurn.status}: ${copilotTurn.text}`,
  );
  const crudWhileAiDown = await api(session, 'POST', '/api/resources/customers/records', {
    payload: { full_name: '丙客户', phone: '13900001003', company: '降级验证公司', status: 'active' },
  });
  assert.equal(crudWhileAiDown.status, 201, `CRUD create must succeed while AI is offline: ${crudWhileAiDown.text}`);

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`M4-5 Release Acceptance PASSED in ${elapsedSec}s (Helm + 6/6 operational drills).`);
} finally {
  compose(['down', '--volumes', '--rmi', 'local']);
  console.log('Cleaned up isolated release drill stack', project);
}
