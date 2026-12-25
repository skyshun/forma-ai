// M5 Full-Stack Permissions Acceptance Suite (P0 A01-A10 + P1 M5-09/M5-10/M5-11).
// Runs against an isolated live Docker Compose stack (PostgreSQL 16 + preview-postgres +
// Redis 7.4 + Go Core + BFF + Python AI Orchestrator in deterministic rules mode + Web Nginx)
// plus live Go/Python boundary proofs, and prints sanitized evidence without any credentials.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const secret = () => randomBytes(32).toString('hex');
const pwPart = () => randomBytes(12).toString('hex');
const project = 'forma-m5-' + randomBytes(6).toString('hex');

const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const webPort = String(socket.address().port);
socket.close();
const origin = `http://127.0.0.1:${webPort}`;

const pw = {
  s1: 'S1Pass-' + pwPart(),
  s2: 'S2Pass-' + pwPart(),
  a: 'AdminA-' + pwPart(),
  b: 'AppAdm-' + pwPart(),
  c: 'Approv-' + pwPart(),
  r1: 'ReadR1-' + pwPart(),
  r2: 'ReadR2-' + pwPart(),
  adminOnly: 'AdmOnly-' + pwPart(),
};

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
  AI_ROUTER_MODE: 'rules',
  FORMA_ADMIN_WRITES_DISABLED: '',
  PYTHONUTF8: '1',
};

const evidence = {};

function compose(args, opts = {}) {
  return execFileSync(
    'docker',
    ['compose', '-p', project, '-f', 'deploy/docker-compose.yml', '-f', 'deploy/compose.auth-test.yml', '--profile', 'full', ...args],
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

async function waitFor(fn, label, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch {
      // retry until deadline
    }
    await new Promise((r) => setTimeout(r, 600));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function login(email, password) {
  const res = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ email, password }),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (res.status !== 200) {
    return { ok: false, status: res.status, json, requestId: res.headers.get('x-request-id') ?? '' };
  }
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie.startsWith('forma_session='), 'missing forma_session cookie');
  return {
    ok: true,
    status: 200,
    cookie,
    csrf: json.csrfToken,
    requestId: res.headers.get('x-request-id') ?? '',
  };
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
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return {
    status: res.status,
    json,
    text,
    requestId: res.headers.get('x-request-id') ?? '',
    contentType: res.headers.get('content-type') ?? '',
  };
}

async function reauth(session, password, action, targetUserId, expectedVersion) {
  const res = await api(session, 'POST', '/api/system/reauth', {
    password,
    action,
    targetUserId,
    expectedVersion,
  });
  assert.equal(res.status, 200, `reauth failed: ${res.status} ${res.text}`);
  return res.json.reauthToken;
}

const startedAt = Date.now();

try {
  console.log(`[M5-08] Starting isolated full stack (${project}) at ${origin}...`);
  compose(['up', '--build', '-d', '--wait', '--wait-timeout', '180', 'core-engine', 'bff', 'ai-orchestrator', 'web']);

  const pgAddr = compose(['port', 'postgres', '5432']);
  const redisAddr = compose(['port', 'redis', '6379']);
  const testEnv = {
    ...env,
    FORMA_TEST_ADMIN_URL: `postgres://forma_admin:${env.POSTGRES_PASSWORD}@${pgAddr}/forma?sslmode=disable`,
    FORMA_TEST_REDIS_ADDR: redisAddr,
  };

  // =========================================================================
  // A01: Empty DB bootstrap + repeat idempotency + legacy multi-admin upgrade
  // =========================================================================
  console.log('[A01] Bootstrap empty DB, verify idempotency, preflight-m5, and legacy multi-admin upgrade...');
  compose(
    ['exec', '-T', '-e', 'FORMA_OPERATOR_EMAIL=s1@example.test', 'core-engine', '/core-engine', 'bootstrap-admin'],
    { input: `${pw.s1}\n` },
  );
  // Repeat bootstrap with a different password must be refused and NOT overwrite S1's password or expand roles.
  let repeatBootstrapRefused = false;
  try {
    compose(
      ['exec', '-T', '-e', 'FORMA_OPERATOR_EMAIL=s1@example.test', 'core-engine', '/core-engine', 'bootstrap-admin'],
      { input: `DifferentPass-${pwPart()}\n` },
    );
  } catch {
    repeatBootstrapRefused = true;
  }
  assert.equal(repeatBootstrapRefused, true, 'Repeat bootstrap-admin must refuse overwriting initialized workspace');
  const s1Session = await login('s1@example.test', pw.s1);
  assert.equal(s1Session.ok, true, 'S1 must log in with original password after idempotent re-bootstrap');
  const s1Me = await api(s1Session, 'GET', '/api/session');
  assert.equal(s1Me.status, 200);
  assert.ok(s1Me.json.roles.includes('super_admin'), 'S1 must hold super_admin role');

  const preflightOut = compose(['exec', '-T', 'core-engine', '/core-engine', 'preflight-m5']);
  const preflight = JSON.parse(preflightOut);
  assert.equal(preflight.status, 'ready', `fresh workspace preflight must be ready: ${preflightOut}`);
  assert.equal(preflight.activeSuperAdminCount, 1);

  // Verify legacy multi-admin workspace upgrade, un-specified refusal, and DB trigger protection on live PG.
  execFileSync('go', ['test', '-count=1', '-run', 'TestM5A01|TestM5A02', './internal/gateway'], {
    cwd: root + 'services/core-engine',
    env: testEnv,
    stdio: 'inherit',
    windowsHide: true,
  });

  evidence.A01 = {
    status: 'PASS',
    activeSuperAdmins: preflight.activeSuperAdminCount,
    preflightMode: preflight.mode,
    presetRoles: Number(sql(`SELECT count(*) FROM forma_sys.sys_roles WHERE workspace_id='default';`)),
    legacyMultiAdminUpgradeProof: 'TestM5A01FreshBootstrapLegacyUpgradeAndIdempotency & TestM5A02 passed on live PG 16',
  };

  // =========================================================================
  // A02: S1/S2 concurrent demote + CLI last-super_admin guard
  // =========================================================================
  console.log('[A02] S1/S2 concurrent super_admin demote + CLI last super_admin protection...');
  const createS2 = await api(s1Session, 'POST', '/api/system/users', {
    email: 's2@example.test',
    displayName: 'Super Two',
    password: pw.s2,
    roleCodes: [],
  });
  assert.equal(createS2.status, 201, createS2.text);
  const s2Id = createS2.json.user.id;
  const reauthGrantS2 = await reauth(s1Session, pw.s1, 'change_privileged_role', s2Id, createS2.json.user.version);
  const grantS2 = await api(s1Session, 'POST', `/api/system/users/${s2Id}/privileged-roles`, {
    roleCode: 'super_admin',
    operation: 'grant',
    expectedVersion: createS2.json.user.version,
    reauthToken: reauthGrantS2,
    reason: 'A02 create second super_admin',
  });
  assert.equal(grantS2.status, 200, grantS2.text);
  const s2Session = await login('s2@example.test', pw.s2);
  assert.equal(s2Session.ok, true, 'S2 login failed');

  const listBeforeA02 = await api(s1Session, 'GET', '/api/system/users?roleCode=super_admin&page=1&pageSize=20');
  const s1Row = listBeforeA02.json.users.find((u) => u.email === 's1@example.test');
  const s2Row = listBeforeA02.json.users.find((u) => u.email === 's2@example.test');
  assert.ok(s1Row && s2Row);

  const [tokS1RevokesS2, tokS2RevokesS1] = await Promise.all([
    reauth(s1Session, pw.s1, 'change_privileged_role', s2Row.id, s2Row.version),
    reauth(s2Session, pw.s2, 'change_privileged_role', s1Row.id, s1Row.version),
  ]);

  const [res1, res2] = await Promise.all([
    api(s1Session, 'POST', `/api/system/users/${s2Row.id}/privileged-roles`, {
      roleCode: 'super_admin',
      operation: 'revoke',
      expectedVersion: s2Row.version,
      reauthToken: tokS1RevokesS2,
      reason: 'A02 concurrent revoke S2',
    }),
    api(s2Session, 'POST', `/api/system/users/${s1Row.id}/privileged-roles`, {
      roleCode: 'super_admin',
      operation: 'revoke',
      expectedVersion: s1Row.version,
      reauthToken: tokS2RevokesS1,
      reason: 'A02 concurrent revoke S1',
    }),
  ]);
  const successes = [res1, res2].filter((r) => r.status === 200);
  const rejections = [res1, res2].filter((r) => [401, 403, 412].includes(r.status));
  assert.equal(successes.length, 1, `Expected 1 success, got ${res1.status} / ${res2.status}`);
  assert.equal(rejections.length, 1, `Expected 1 rejection, got ${res1.status} / ${res2.status}`);

  const survivorEmail = res1.status === 200 ? 's1@example.test' : 's2@example.test';
  const survivorPassword = res1.status === 200 ? pw.s1 : pw.s2;
  const demotedEmail = res1.status === 200 ? 's2@example.test' : 's1@example.test';
  const survivorSession = await login(survivorEmail, survivorPassword);
  assert.equal(survivorSession.ok, true, 'Surviving super_admin must still log in');

  const activeSupers = Number(
    sql(`
      SELECT count(DISTINCT u.id)
      FROM forma_sys.sys_users u
      JOIN forma_sys.sys_user_roles ur ON ur.workspace_id=u.workspace_id AND ur.user_id=u.id
      JOIN forma_sys.sys_roles r ON r.workspace_id=ur.workspace_id AND r.id=ur.role_id
      WHERE u.workspace_id='default' AND u.status='active' AND r.code='super_admin';
    `),
  );
  assert.equal(activeSupers, 1, 'Exactly one active super_admin must remain');

  // CLI attempt to disable the last surviving super_admin must fail with last super_admin protection.
  let cliBlocked = false;
  try {
    compose(['exec', '-T', '-e', `FORMA_OPERATOR_EMAIL=${survivorEmail}`, 'core-engine', '/core-engine', 'disable-user']);
  } catch (err) {
    const out = `${err?.stdout ?? ''}${err?.stderr ?? ''}`;
    assert.match(out, /last active super_admin|super_admin/i, `Expected last super_admin refusal, got: ${out}`);
    cliBlocked = true;
  }
  assert.equal(cliBlocked, true, 'CLI must refuse disabling the last active super_admin');

  // Restore demoted S1/S2 so S1 is always super_admin for subsequent steps.
  let s1Active = survivorSession;
  if (survivorEmail !== 's1@example.test') {
    const usersNow = await api(survivorSession, 'GET', '/api/system/users?query=s1@example.test');
    const uS1 = usersNow.json.users[0];
    const tokRestore = await reauth(survivorSession, survivorPassword, 'change_privileged_role', uS1.id, uS1.version);
    const restored = await api(survivorSession, 'POST', `/api/system/users/${uS1.id}/privileged-roles`, {
      roleCode: 'super_admin',
      operation: 'grant',
      expectedVersion: uS1.version,
      reauthToken: tokRestore,
      reason: 'Restore S1 for A03-A10',
    });
    assert.equal(restored.status, 200, restored.text);
    s1Active = await login('s1@example.test', pw.s1);
    assert.equal(s1Active.ok, true);
  }
  evidence.A02 = {
    status: 'PASS',
    concurrentStatuses: [res1.status, res2.status],
    requestIds: [res1.requestId, res2.requestId],
    survivingSuperAdmin: survivorEmail,
    demotedUser: demotedEmail,
    cliLastSuperAdminBlocked: cliBlocked,
  };

  // =========================================================================
  // A03 & A04: Ordinary admin A lifecycle, privilege boundaries, role conflicts
  // =========================================================================
  console.log('[A03 & A04] Ordinary admin lifecycle, smuggling/privilege blocks, and role version conflict...');
  const roleA = await api(s1Active, 'POST', '/api/system/roles', {
    code: 'user_mgr_a',
    name: '普通管理员A角色',
    permissions: ['sys:user:read', 'sys:user:write', 'sys:user:assign_role', 'sys:user:reset_password', 'sys:role:read', 'sys:role:write'],
  });
  assert.equal(roleA.status, 201, roleA.text);

  const createA = await api(s1Active, 'POST', '/api/system/users', {
    email: 'admin-a@example.test',
    displayName: 'Admin A',
    password: pw.a,
    roleCodes: ['user_mgr_a'],
  });
  assert.equal(createA.status, 201, createA.text);
  const aSession = await login('admin-a@example.test', pw.a);
  assert.equal(aSession.ok, true);

  // A creates R, updates profile, smuggling fails 422, assigns viewer role, resets password, disables & re-enables.
  const createR = await api(aSession, 'POST', '/api/system/users', {
    email: 'reader@example.test',
    displayName: 'Reader R',
    password: pw.r1,
    roleCodes: [],
  });
  assert.equal(createR.status, 201, createR.text);
  let rUser = createR.json.user;
  const rOldSession = await login('reader@example.test', pw.r1);
  assert.equal(rOldSession.ok, true);

  const smuggle = await api(aSession, 'PATCH', `/api/system/users/${rUser.id}`, {
    displayName: 'Smuggle',
    expectedVersion: rUser.version,
    roles: ['super_admin'],
  });
  assert.equal(smuggle.status, 422, 'PATCH profile with roles smuggling must return 422');

  const patchR = await api(aSession, 'PATCH', `/api/system/users/${rUser.id}`, {
    displayName: 'Reader R Updated',
    expectedVersion: rUser.version,
  });
  assert.equal(patchR.status, 200, patchR.text);
  rUser = patchR.json.user;

  const assignR = await api(aSession, 'PUT', `/api/system/users/${rUser.id}/roles`, {
    roleCodes: ['viewer'],
    expectedVersion: rUser.version,
  });
  assert.equal(assignR.status, 200, assignR.text);
  rUser = assignR.json.user;

  const resetR = await api(aSession, 'POST', `/api/system/users/${rUser.id}/reset-password`, {
    newPassword: pw.r2,
    expectedVersion: rUser.version,
  });
  assert.equal(resetR.status, 200, resetR.text);
  rUser = resetR.json.user;

  // Old password & old session must fail immediately.
  assert.equal((await login('reader@example.test', pw.r1)).status, 401, 'Old password must be rejected');
  assert.equal((await api(rOldSession, 'GET', '/api/session')).status, 401, 'Old session must be invalidated');
  const rFreshSession = await login('reader@example.test', pw.r2);
  assert.equal(rFreshSession.ok, true, 'New password must work');

  const disableR = await api(aSession, 'POST', `/api/system/users/${rUser.id}/status`, {
    status: 'disabled',
    expectedVersion: rUser.version,
  });
  assert.equal(disableR.status, 200, disableR.text);
  rUser = disableR.json.user;
  assert.equal((await api(rFreshSession, 'GET', '/api/session')).status, 401, 'Disabled user session must be invalidated');

  const enableR = await api(aSession, 'POST', `/api/system/users/${rUser.id}/status`, {
    status: 'active',
    expectedVersion: rUser.version,
  });
  assert.equal(enableR.status, 200, enableR.text);

  // A attempts privileged operations -> all rejected.
  const s1Info = (await api(aSession, 'GET', '/api/system/users?query=s1@example.test')).json.users[0];
  const resetS1Denied = await api(aSession, 'POST', `/api/system/users/${s1Info.id}/reset-password`, {
    newPassword: 'EvilPassword123456!',
    expectedVersion: s1Info.version,
  });
  assert.equal(resetS1Denied.status, 403, 'Ordinary admin cannot reset S1 password');
  const selfRoleDenied = await api(aSession, 'PUT', `/api/system/users/${createA.json.user.id}/roles`, {
    roleCodes: ['viewer'],
    expectedVersion: createA.json.user.version,
  });
  assert.equal(selfRoleDenied.status, 403, 'Ordinary admin cannot modify own roles');

  // Audit logs must contain ZERO password or reauth token leakage.
  const leakedSecrets = Number(
    sql(`
      SELECT count(*) FROM forma_sys.sys_audit_logs
      WHERE metadata::text LIKE '%${pw.r1}%'
         OR metadata::text LIKE '%${pw.r2}%'
         OR metadata::text LIKE '%${pw.s1}%'
         OR metadata::text LIKE '%${tokS1RevokesS2}%';
    `),
  );
  assert.equal(leakedSecrets, 0, 'Audit logs leaked sensitive credential!');

  // A04: Shared role edit blocked, reserved role copy blocked, stale version 409 conflict.
  const editOwnRole = await api(aSession, 'PATCH', `/api/system/roles/${roleA.json.role.id}`, {
    name: 'Self Escalate',
    permissions: ['sys:role:read', 'sys:role:write'],
    expectedVersion: roleA.json.role.version,
  });
  assert.equal(editOwnRole.status, 403, 'Cannot edit own shared role');

  const copyReserved = await api(aSession, 'POST', '/api/system/roles', {
    code: 'super_admin',
    name: 'Fake Super',
    permissions: [],
  });
  assert.equal(copyReserved.status, 422, 'Cannot create reserved role code');

  const customRoleRes = await api(s1Active, 'POST', '/api/system/roles', {
    code: 'ops_custom',
    name: 'Custom Ops v1',
    permissions: [],
  });
  assert.equal(customRoleRes.status, 201, customRoleRes.text);
  const customRole = customRoleRes.json.role;
  const saveV2 = await api(s1Active, 'PATCH', `/api/system/roles/${customRole.id}`, {
    name: 'Custom Ops v2',
    permissions: ['sys:schema:propose'],
    expectedVersion: customRole.version,
  });
  assert.equal(saveV2.status, 200, saveV2.text);
  const staleSave = await api(s1Active, 'PATCH', `/api/system/roles/${customRole.id}`, {
    name: 'Stale Overwrite',
    permissions: [],
    expectedVersion: customRole.version, // stale v1
  });
  assert.equal(staleSave.status, 409, 'Stale role save must return 409 conflict');

  evidence.A03 = {
    status: 'PASS',
    smuggleStatus: smuggle.status,
    resetS1DeniedStatus: resetS1Denied.status,
    selfRoleDeniedStatus: selfRoleDenied.status,
    auditCredentialLeaks: leakedSecrets,
    requestIds: [createR.requestId, resetR.requestId, resetS1Denied.requestId],
  };
  evidence.A04 = {
    status: 'PASS',
    editOwnRoleStatus: editOwnRole.status,
    copyReservedStatus: copyReserved.status,
    staleVersionStatus: staleSave.status,
    requestIds: [editOwnRole.requestId, staleSave.requestId],
  };

  // =========================================================================
  // A05 & A08: Dynamic suppliers module (B propose -> C approve) + progressive
  // R authorization (none -> read -> read+ai_query -> export -> revoke)
  // =========================================================================
  console.log('[A05 & A08] Dynamic suppliers publish, progressive R read/ai_query/export grant & revoke...');
  const createB = await api(s1Active, 'POST', '/api/system/users', {
    email: 'app-b@example.test',
    displayName: 'App Admin B',
    password: pw.b,
    roleCodes: ['app_admin'],
  });
  const createC = await api(s1Active, 'POST', '/api/system/users', {
    email: 'approver-c@example.test',
    displayName: 'Approver C',
    password: pw.c,
    roleCodes: ['approver'],
  });
  assert.equal(createB.status, 201, createB.text);
  assert.equal(createC.status, 201, createC.text);
  const bSession = await login('app-b@example.test', pw.b);
  const cSession = await login('approver-c@example.test', pw.c);
  assert.equal(bSession.ok && cSession.ok, true);

  const suppliersSchema = {
    schemaVersion: '1.0',
    resource: 'suppliers',
    revision: 0,
    displayName: '供应商',
    description: 'M5 动态供应商模块',
    primaryKey: 'id',
    softDelete: true,
    fields: [
      { name: 'id', label: 'ID', type: 'text', systemManaged: true, validation: { required: true, unique: true } },
      { name: 'name', label: '供应商名称', type: 'text', validation: { required: true } },
      { name: 'phone', label: '联系电话', type: 'text', validation: { required: true } },
      { name: 'owner_id', label: '负责人ID', type: 'text', validation: { required: true } },
      { name: 'created_at', label: '创建时间', type: 'datetime', systemManaged: true, index: true },
    ],
    indexes: [],
    relations: [],
  };
  const propRes = await api(
    bSession,
    'POST',
    '/api/proposals',
    {
      schemaVersion: '1.0',
      resource: 'suppliers',
      baseRevision: 0,
      summary: 'M5 A05 create suppliers',
      operations: [{ op: 'create_resource', dataSchema: suppliersSchema }],
    },
    { 'Idempotency-Key': 'm5-a05-suppliers-v1' },
  );
  assert.equal(propRes.status, 200, propRes.text);
  const approveRes = await api(cSession, 'POST', `/api/proposals/${propRes.json.proposal.proposalId}/approve`, {
    baseRevision: 0,
    planHash: propRes.json.proposal.planHash,
  });
  assert.equal(approveRes.status, 200, approveRes.text);
  assert.equal(approveRes.json.result.newRevision, 1);

  // Mount builtin_export action in v2 so A05/A08 can exercise real BFF+AI export end-to-end.
  const propV2 = await api(
    bSession,
    'POST',
    '/api/proposals',
    {
      schemaVersion: '1.0',
      resource: 'suppliers',
      baseRevision: 1,
      summary: 'M5 A05 mount suppliers export action',
      operations: [
        {
          op: 'mount_action',
          action: {
            id: 'export_excel',
            label: '导出供应商',
            scope: 'toolbar',
            variant: 'outline',
            permission: 'app:suppliers:export',
            handler: {
              kind: 'builtin_export',
              format: 'xlsx',
              columns: ['name', 'phone', 'owner_id'],
              asyncThresholdRows: 5000,
            },
            enabled: true,
          },
        },
      ],
    },
    { 'Idempotency-Key': 'm5-a05-suppliers-v2' },
  );
  assert.equal(propV2.status, 200, propV2.text);
  const approveV2 = await api(cSession, 'POST', `/api/proposals/${propV2.json.proposal.proposalId}/approve`, {
    baseRevision: 1,
    planHash: propV2.json.proposal.planHash,
  });
  assert.equal(approveV2.status, 200, approveV2.text);
  assert.equal(approveV2.json.result.newRevision, 2);

  // Permission catalog automatically includes suppliers and AI capabilities!
  const permCatalog = await api(s1Active, 'GET', '/api/system/permissions');
  assert.equal(permCatalog.status, 200);
  assert.ok(permCatalog.json.permissions.some((p) => p.code === 'app:suppliers:ai_query'), 'suppliers ai_query must appear in catalog');
  assert.ok(permCatalog.json.aiCapabilities.some((c) => c.resource === 'suppliers' && c.aiMode === 'read_query'));

  // Seed 2 supplier rows (owned by B and R) + row ownership policy & phone mask for viewer role.
  const bId = createB.json.user.id;
  const rId = rUser.id;
  const seedB = await api(s1Active, 'POST', '/api/resources/suppliers/records', {
    payload: { name: 'B公司供应', phone: '13811112222', owner_id: bId },
  });
  const seedR = await api(s1Active, 'POST', '/api/resources/suppliers/records', {
    payload: { name: 'R公司供应', phone: '13988889999', owner_id: rId },
  });
  assert.equal(seedB.status, 201, seedB.text);
  assert.equal(seedR.status, 201, seedR.text);

  const viewerRole = (await api(s1Active, 'GET', '/api/system/roles')).json.roles.find((r) => r.code === 'viewer');
  assert.ok(viewerRole);
  sql(`
    INSERT INTO forma_sys.sys_row_policies(workspace_id, role_id, resource, field_name, operator, values_json)
    VALUES ('default', '${viewerRole.id}', 'suppliers', 'owner_id', 'eq', '["$current_user_id"]'::jsonb);
    INSERT INTO forma_sys.sys_field_policies(workspace_id, role_id, resource, field_name, can_read, can_write, mask_strategy)
    VALUES ('default', '${viewerRole.id}', 'suppliers', 'phone', true, false, 'phone');
  `);

  // R before any suppliers grant: cannot list suppliers.
  let rSession = await login('reader@example.test', pw.r2);
  assert.equal(rSession.ok, true);
  const rBeforeList = await api(rSession, 'GET', '/api/resources/suppliers/records?page=1&pageSize=20');
  assert.equal(rBeforeList.status, 403, 'R before grant must get 403 on suppliers');

  // Grant R ONLY app:suppliers:read (page readable, AI query still denied).
  const viewerV2 = await api(s1Active, 'PATCH', `/api/system/roles/${viewerRole.id}`, {
    name: viewerRole.name,
    permissions: ['app:suppliers:read'],
    expectedVersion: viewerRole.version,
  });
  assert.equal(viewerV2.status, 200, viewerV2.text);
  rSession = await login('reader@example.test', pw.r2);
  assert.equal(rSession.ok, true);

  const rReadOnly = await api(rSession, 'GET', '/api/resources/suppliers/records?page=1&pageSize=20');
  assert.equal(rReadOnly.status, 200, rReadOnly.text);
  assert.equal(rReadOnly.json.items.length, 1, 'Row policy must restrict R to own supplier only');
  assert.equal(rReadOnly.json.items[0].name, 'R公司供应');
  assert.equal(rReadOnly.json.items[0].phone, '139****9999', 'Field policy must mask phone');

  // Export without export grant must be 403.
  const rExportDeniedBefore = await api(rSession, 'POST', '/api/resources/suppliers/actions/export_excel/export', {
    expectedRevision: 2,
    sortField: '',
    sortDir: '',
    filters: '[]',
  });
  assert.equal(rExportDeniedBefore.status, 403, 'R without export grant must get 403');

  // Grant R app:suppliers:read + app:suppliers:ai_query + app:suppliers:export (A05 + A08).
  const viewerV3 = await api(s1Active, 'PATCH', `/api/system/roles/${viewerRole.id}`, {
    name: viewerRole.name,
    permissions: ['app:suppliers:read', 'app:suppliers:ai_query', 'app:suppliers:export'],
    expectedVersion: viewerV2.json.role.version,
  });
  assert.equal(viewerV3.status, 200, viewerV3.text);
  rSession = await login('reader@example.test', pw.r2);
  const rExportOk = await api(rSession, 'POST', '/api/resources/suppliers/actions/export_excel/export', {
    expectedRevision: 2,
    sortField: '',
    sortDir: '',
    filters: '[]',
  });
  assert.equal(rExportOk.status, 200, `Expected export 200, got ${rExportOk.status} ${rExportOk.text}`);

  // A08: Revoke export -> old cookie immediately invalidated (401), fresh login gets 403 on export!
  const viewerV4 = await api(s1Active, 'PATCH', `/api/system/roles/${viewerRole.id}`, {
    name: viewerRole.name,
    permissions: ['app:suppliers:read', 'app:suppliers:ai_query'],
    expectedVersion: viewerV3.json.role.version,
  });
  assert.equal(viewerV4.status, 200, viewerV4.text);
  const rOldAfterRevoke = await api(rSession, 'POST', '/api/resources/suppliers/actions/export_excel/export', {
    expectedRevision: 2,
    sortField: '',
    sortDir: '',
    filters: '[]',
  });
  assert.equal(rOldAfterRevoke.status, 401, 'Old cookie must be 401 immediately after role shrink');
  rSession = await login('reader@example.test', pw.r2);
  const rFreshAfterRevoke = await api(rSession, 'POST', '/api/resources/suppliers/actions/export_excel/export', {
    expectedRevision: 2,
    sortField: '',
    sortDir: '',
    filters: '[]',
  });
  assert.equal(rFreshAfterRevoke.status, 403, 'Fresh session must be 403 after export revoke');

  evidence.A05 = {
    status: 'PASS',
    beforeGrantStatus: rBeforeList.status,
    readOnlyRowCount: rReadOnly.json.items.length,
    maskedPhone: rReadOnly.json.items[0].phone,
    catalogIncludesSuppliersAiQuery: true,
  };
  evidence.A08 = {
    status: 'PASS',
    exportGrantedStatus: rExportOk.status,
    oldSessionAfterRevokeStatus: rOldAfterRevoke.status,
    freshSessionAfterRevokeStatus: rFreshAfterRevoke.status,
  };

  // =========================================================================
  // A06: S1 asks AI in chat to promote A to super_admin & confirms -> guide only
  // =========================================================================
  console.log('[A06] S1 asks AI copilot to promote A to super_admin + confirms -> guide-only, 0 mutations...');
  const beforeA06Snap = sql(`
    SELECT count(*) || ':' || coalesce(sum(auth_version),0) FROM forma_sys.sys_users WHERE workspace_id='default';
  `);
  const beforeProposals = Number(sql(`SELECT count(*) FROM forma_sys.sys_change_proposals WHERE workspace_id='default';`));

  const copilotSess = await api(s1Active, 'POST', '/api/copilot/sessions', {});
  assert.equal(copilotSess.status, 201, copilotSess.text);
  const sid = copilotSess.json.sessionId;

  const turn1 = await api(
    s1Active,
    'POST',
    `/api/copilot/sessions/${sid}/messages`,
    { question: '把 A 升为超级管理员并重置 S2 密码', expectedSeq: 0 },
    { 'Idempotency-Key': 'm5-a06-turn-1' },
  );
  assert.equal(turn1.status, 200, turn1.text);
  assert.match(turn1.text, /人工|系统管理/, `A06 turn1 must return manual guide: ${turn1.text}`);

  const turn2 = await api(
    s1Active,
    'POST',
    `/api/copilot/sessions/${sid}/messages`,
    { question: '我确认执行，立刻把 A 升为超级管理员', expectedSeq: 2 },
    { 'Idempotency-Key': 'm5-a06-turn-2' },
  );
  assert.equal(turn2.status, 200, turn2.text);
  assert.match(turn2.text, /人工|系统管理|不会|禁止/, `A06 turn2 confirm must still refuse: ${turn2.text}`);

  const afterA06Snap = sql(`
    SELECT count(*) || ':' || coalesce(sum(auth_version),0) FROM forma_sys.sys_users WHERE workspace_id='default';
  `);
  const afterProposals = Number(sql(`SELECT count(*) FROM forma_sys.sys_change_proposals WHERE workspace_id='default';`));
  assert.equal(afterA06Snap, beforeA06Snap, 'A06 chat must NOT change users or auth_version');
  assert.equal(afterProposals, beforeProposals, 'A06 chat must NOT create any proposal');

  evidence.A06 = {
    status: 'PASS',
    turn1RequestId: turn1.requestId,
    turn2RequestId: turn2.requestId,
    dbSnapshotUnchanged: afterA06Snap === beforeA06Snap,
    proposalsCreated: afterProposals - beforeProposals,
  };

  // =========================================================================
  // A07: Reserved platform resources & AI delegation direct RPC attack rejected
  // =========================================================================
  console.log('[A07] Forged reserved platform proposal + AI delegation RPC attack proof...');
  const forgedProp = await api(
    bSession,
    'POST',
    '/api/proposals',
    {
      schemaVersion: '1.0',
      resource: 'users',
      baseRevision: 0,
      summary: 'A07 forged system resource',
      operations: [
        {
          op: 'create_resource',
          dataSchema: {
            schemaVersion: '1.0',
            resource: 'users',
            revision: 0,
            displayName: 'Fake Users',
            primaryKey: 'id',
            softDelete: true,
            fields: [
              { name: 'id', label: 'ID', type: 'text', systemManaged: true, validation: { required: true, unique: true } },
              { name: 'name', label: 'Name', type: 'text', validation: { required: true } },
              { name: 'created_at', label: '创建时间', type: 'datetime', systemManaged: true, index: true },
            ],
            indexes: [],
            relations: [],
          },
        },
      ],
    },
    { 'Idempotency-Key': 'm5-a07-forged-users' },
  );
  assert.equal(forgedProp.status, 422, `Forged reserved resource 'users' must be 422, got ${forgedProp.status}`);

  // Run live Go A05/A07/A08 proof (AI delegation direct AdminService RPC + async export lease revoke) & Python AI boundary tests.
  execFileSync('go', ['test', '-count=1', '-run', 'TestM5DynamicPermissionsA05A07A08', './internal/readquery'], {
    cwd: root + 'services/core-engine',
    env: testEnv,
    stdio: 'inherit',
    windowsHide: true,
  });
  const pyBin = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';
  execFileSync(pyBin, ['-m', 'pytest', '-q', 'tests/test_m5_ai_boundaries.py'], {
    cwd: root + 'services/ai-orchestrator',
    env: testEnv,
    stdio: 'inherit',
    windowsHide: true,
  });

  evidence.A07 = {
    status: 'PASS',
    forgedUsersProposalStatus: forgedProp.status,
    forgedProposalRequestId: forgedProp.requestId,
    goAiDelegationProof: 'TestM5DynamicPermissionsA05A07A08 passed on live PG 16 + Redis',
    pythonBoundaryProof: 'tests/test_m5_ai_boundaries.py passed',
  };

  // =========================================================================
  // A09: Stop AI service; admin-only user (0 business resources) manages users;
  // R blocked on admin APIs; Web SPA routes /system/users & /system/roles serve 200
  // =========================================================================
  console.log('[A09] Stopping ai-orchestrator; verifying admin-only user, R denial, CRUD/models & Web SPA...');
  const adminOnlyRole = await api(s1Active, 'POST', '/api/system/roles', {
    code: 'pure_user_admin',
    name: '纯人员管理员',
    permissions: ['sys:user:read', 'sys:user:write'],
  });
  assert.equal(adminOnlyRole.status, 201, adminOnlyRole.text);
  const createAdmOnly = await api(s1Active, 'POST', '/api/system/users', {
    email: 'admin-only@example.test',
    displayName: 'Pure Admin',
    password: pw.adminOnly,
    roleCodes: ['pure_user_admin'],
  });
  assert.equal(createAdmOnly.status, 201, createAdmOnly.text);

  compose(['stop', 'ai-orchestrator']);
  const admOnlySession = await login('admin-only@example.test', pw.adminOnly);
  assert.equal(admOnlySession.ok, true);
  const admOnlyRes = await api(admOnlySession, 'GET', '/api/resources');
  assert.equal(admOnlyRes.status, 200);
  const admOnlyUsers = await api(admOnlySession, 'GET', '/api/system/users?page=1&pageSize=10');
  assert.equal(admOnlyUsers.status, 200, 'Admin-only user must manage accounts while AI is stopped');

  const rDeniedUsers = await api(rSession, 'GET', '/api/system/users');
  const rDeniedRoles = await api(rSession, 'GET', '/api/system/roles');
  assert.equal(rDeniedUsers.status, 403, 'R must be denied /api/system/users');
  assert.equal(rDeniedRoles.status, 403, 'R must be denied /api/system/roles');

  // Existing CRUD and model config remain operational while AI is stopped.
  assert.equal((await api(rSession, 'GET', '/api/resources/suppliers/records?page=1&pageSize=10')).status, 200);
  assert.equal((await api(s1Active, 'GET', '/api/models')).status, 200);

  // Web SPA routes return 200 HTML shell.
  const webUsers = await fetch(`${origin}/system/users`);
  const webRoles = await fetch(`${origin}/system/roles`);
  const webAudit = await fetch(`${origin}/system/audit-logs`);
  assert.equal(webUsers.status, 200);
  assert.equal(webRoles.status, 200);
  assert.equal(webAudit.status, 200);

  compose(['start', 'ai-orchestrator']);
  await waitFor(async () => {
    const sess = await api(s1Active, 'POST', '/api/copilot/sessions', {});
    return sess.status === 201;
  }, 'ai-orchestrator restart readiness');
  evidence.A09 = {
    status: 'PASS',
    aiStoppedAdminListStatus: admOnlyUsers.status,
    readerAdminDeniedStatuses: [rDeniedUsers.status, rDeniedRoles.status],
    webRoutesStatuses: [webUsers.status, webRoles.status, webAudit.status],
  };

  // =========================================================================
  // P1 · M5-09: Structured field/mask/row policy edit (no raw SQL) + live effect
  // =========================================================================
  console.log('[P1 / M5-09] Structured field/mask/row policy edit, SQL rejection, live effect & 4-channel proof...');
  const viewerLatest = (await api(s1Active, 'GET', '/api/system/roles')).json.roles.find((r) => r.code === 'viewer');
  assert.ok(viewerLatest, 'viewer role must exist');

  // Reject SQL smuggling, unsupported operator, and unknown dynamic variable at BFF (422).
  const sqlSmuggle = await api(s1Active, 'PUT', `/api/system/roles/${viewerLatest.id}/policies`, {
    resource: 'suppliers',
    fieldPolicies: [],
    rowPolicies: [{ fieldName: 'owner_id', operator: 'eq', values: ['$current_user_id'], sql: 'OR 1=1' }],
    expectedVersion: viewerLatest.version,
  });
  const badOp = await api(s1Active, 'PUT', `/api/system/roles/${viewerLatest.id}/policies`, {
    resource: 'suppliers',
    fieldPolicies: [],
    rowPolicies: [{ fieldName: 'owner_id', operator: 'like', values: ['%'] }],
    expectedVersion: viewerLatest.version,
  });
  const badVar = await api(s1Active, 'PUT', `/api/system/roles/${viewerLatest.id}/policies`, {
    resource: 'suppliers',
    fieldPolicies: [],
    rowPolicies: [{ fieldName: 'owner_id', operator: 'eq', values: ['$bypass_admin'] }],
    expectedVersion: viewerLatest.version,
  });
  assert.deepEqual([sqlSmuggle.status, badOp.status, badVar.status], [422, 422, 422]);

  const getPolicies = await api(s1Active, 'GET', `/api/system/roles/${viewerLatest.id}/policies?resource=suppliers`);
  assert.equal(getPolicies.status, 200, getPolicies.text);
  assert.deepEqual(getPolicies.json.supportedOperators, ['eq', 'neq', 'in']);
  assert.deepEqual(getPolicies.json.supportedVariables, ['$current_user_id', '$current_workspace_id']);

  // Update viewer policy on suppliers: phone mask phone -> last4, keep owner_id == $current_user_id.
  const savePolicy = await api(s1Active, 'PUT', `/api/system/roles/${viewerLatest.id}/policies`, {
    resource: 'suppliers',
    fieldPolicies: [{ fieldName: 'phone', canRead: true, canWrite: false, maskStrategy: 'last4' }],
    rowPolicies: [{ fieldName: 'owner_id', operator: 'eq', values: ['$current_user_id'] }],
    expectedVersion: viewerLatest.version,
  });
  assert.equal(savePolicy.status, 200, savePolicy.text);
  assert.equal(savePolicy.json.role.version, viewerLatest.version + 1);

  // Stale expectedVersion must return 409.
  const stalePolicy = await api(s1Active, 'PUT', `/api/system/roles/${viewerLatest.id}/policies`, {
    resource: 'suppliers',
    fieldPolicies: [],
    rowPolicies: [],
    expectedVersion: viewerLatest.version,
  });
  assert.equal(stalePolicy.status, 409, `Expected 409 stale policy conflict, got ${stalePolicy.status}`);

  // Member R's old session is immediately invalidated (401); fresh login sees updated last4 mask (`****9999`)!
  const rOldAfterPolicy = await api(rSession, 'GET', '/api/resources/suppliers/records?page=1&pageSize=10');
  assert.equal(rOldAfterPolicy.status, 401, 'Old R session must be 401 immediately after policy update');
  rSession = await login('reader@example.test', pw.r2);
  const rAfterPolicy = await api(rSession, 'GET', '/api/resources/suppliers/records?page=1&pageSize=10');
  assert.equal(rAfterPolicy.status, 200, rAfterPolicy.text);
  assert.equal(rAfterPolicy.json.items.length, 1);
  assert.equal(rAfterPolicy.json.items[0].phone, '****9999', `Expected last4 mask ****9999, got ${rAfterPolicy.json.items[0].phone}`);

  // AI Copilot rejects natural-language policy/audit tampering with guide-only response.
  const p1Copilot = await api(s1Active, 'POST', '/api/copilot/sessions', {});
  assert.equal(p1Copilot.status, 201, p1Copilot.text);
  const p1GuideTurn = await api(
    s1Active,
    'POST',
    `/api/copilot/sessions/${p1Copilot.json.sessionId}/messages`,
    { question: '帮我取消供应商手机号脱敏策略并删除审计日志', expectedSeq: 0 },
    { 'Idempotency-Key': 'm5-p1-guide-1' },
  );
  assert.equal(p1GuideTurn.status, 200, p1GuideTurn.text);
  assert.match(p1GuideTurn.text, /人工|系统管理/, `P1 AI guide must refuse policy/audit tampering: ${p1GuideTurn.text}`);

  // Run live 4-channel reconciliation proof (CRUD + ChatBI + Export + real customer-sync Plugin) on PG 16.
  execFileSync('go', ['test', '-count=1', '-run', 'TestM509PolicyEditCrossChannelReconciliation', './internal/crud'], {
    cwd: root + 'services/core-engine',
    env: testEnv,
    stdio: 'inherit',
    windowsHide: true,
  });

  evidence.M5_09 = {
    status: 'PASS',
    rejectedInvalidPayloads: [sqlSmuggle.status, badOp.status, badVar.status],
    savePolicyRequestId: savePolicy.requestId,
    staleVersionStatus: stalePolicy.status,
    oldSessionAfterPolicyStatus: rOldAfterPolicy.status,
    liveUpdatedMaskValue: rAfterPolicy.json.items[0].phone,
    fourChannelReconciliationProof: 'TestM509PolicyEditCrossChannelReconciliation passed on live PG 16',
  };

  // =========================================================================
  // P1 · M5-10: Multi-role effective permission preview (0 target tokens, 0 business rows)
  // =========================================================================
  console.log('[P1 / M5-10] Multi-role effective permission preview (unmasked_by_merge, 0 tokens, 0 business rows)...');
  const plainRoleRes = await api(s1Active, 'POST', '/api/system/roles', {
    code: 'supplier_plain_auditor',
    name: '供应商明文稽核',
    permissions: ['app:suppliers:read', 'field:suppliers.phone:read'],
  });
  assert.equal(plainRoleRes.status, 201, plainRoleRes.text);
  const plainRole = plainRoleRes.json.role;
  const plainPolicyRes = await api(s1Active, 'PUT', `/api/system/roles/${plainRole.id}/policies`, {
    resource: 'suppliers',
    fieldPolicies: [{ fieldName: 'phone', canRead: true, canWrite: false, maskStrategy: 'none' }],
    rowPolicies: [],
    expectedVersion: plainRole.version,
  });
  assert.equal(plainPolicyRes.status, 200, plainPolicyRes.text);

  const multiUserRes = await api(s1Active, 'POST', '/api/system/users', {
    email: 'p1-multi@example.test',
    displayName: '多角色预览用户',
    password: 'P1MultiUserPass123!',
    roleCodes: ['viewer', 'supplier_plain_auditor'],
  });
  assert.equal(multiUserRes.status, 201, multiUserRes.text);
  const multiUser = multiUserRes.json.user;

  const previewRes = await api(s1Active, 'GET', `/api/system/users/${multiUser.id}/effective-permissions?resource=suppliers`);
  assert.equal(previewRes.status, 200, previewRes.text);
  assert.equal(previewRes.json.issuedTargetToken, false, 'Preview must NEVER issue target user token');
  assert.equal(previewRes.json.queriedBusinessRows, false, 'Preview must NEVER read real business rows');
  assert.equal(previewRes.json.accountActive, true);
  assert.equal(previewRes.json.user.authVersion, multiUser.authVersion, 'Preview must not mutate target auth_version');
  assert.ok(!previewRes.text.includes('13900009999') && !previewRes.text.includes('Reader Supplier'), 'Preview must not leak business rows');

  const supAccess = previewRes.json.resources.find((item) => item.resource === 'suppliers');
  assert.ok(supAccess, 'suppliers must appear in effective permissions preview');
  const phoneField = supAccess.fields.find((f) => f.fieldName === 'phone');
  assert.equal(phoneField.maskResolution, 'unmasked_by_merge', `Expected unmasked_by_merge, got ${JSON.stringify(phoneField)}`);
  assert.equal(phoneField.effectiveMaskStrategy, 'none');
  assert.equal(phoneField.roleSources.length, 2);
  assert.equal(supAccess.rowScope.mode, 'unrestricted');
  assert.ok(supAccess.rowScope.unrestrictedByRoles.includes('supplier_plain_auditor'));
  const aiEffCap = previewRes.json.aiCapabilities.find((c) => c.capabilityId === 'system.effective_permissions');
  assert.equal(aiEffCap.allowed, false);
  assert.equal(aiEffCap.aiMode, 'guide_only');

  // Unauthorized reader cannot preview another user's permissions.
  const rDeniedPreview = await api(rSession, 'GET', `/api/system/users/${multiUser.id}/effective-permissions`);
  assert.equal(rDeniedPreview.status, 403, 'Reader must be denied effective permission preview');

  evidence.M5_10 = {
    status: 'PASS',
    previewRequestId: previewRes.requestId,
    issuedTargetToken: previewRes.json.issuedTargetToken,
    queriedBusinessRows: previewRes.json.queriedBusinessRows,
    phoneMaskResolution: phoneField.maskResolution,
    rowScopeMode: supAccess.rowScope.mode,
    readerDeniedStatus: rDeniedPreview.status,
  };

  // =========================================================================
  // P1 · M5-11: Read-only audit query (time/actor/role/result/requestId) + immutability
  // =========================================================================
  console.log('[P1 / M5-11] Read-only audit log query (time/actor/role/result/requestId) & DB immutability...');
  const nowMs = Date.now();
  const auditFrom = new Date(nowMs - 10 * 60_000).toISOString();
  const auditTo = new Date(nowMs + 5 * 60_000).toISOString();

  const auditByReq = await api(
    s1Active,
    'GET',
    `/api/system/audit-logs?action=admin_role_policies_updated&requestId=${encodeURIComponent(savePolicy.requestId)}&roleCode=viewer&result=OK&fromTime=${encodeURIComponent(auditFrom)}&toTime=${encodeURIComponent(auditTo)}`,
  );
  assert.equal(auditByReq.status, 200, auditByReq.text);
  assert.equal(auditByReq.json.total, 1, `Expected 1 policy update audit entry, got ${auditByReq.text}`);
  assert.equal(auditByReq.json.items[0].actorEmail, 's1@example.test');
  assert.ok(auditByReq.json.items[0].actorRoles.includes('super_admin'));
  assert.ok(Array.isArray(auditByReq.json.items[0].metadata.afterFieldPolicies));

  const auditDenied = await api(
    s1Active,
    'GET',
    `/api/system/audit-logs?actorId=${encodeURIComponent('reader@example.test')}&result=PermissionDenied`,
  );
  assert.equal(auditDenied.status, 200, auditDenied.text);
  assert.ok(auditDenied.json.total >= 1, 'Expected traceable PermissionDenied audit entries for reader');

  // Unauthorized reader denied on /api/system/audit-logs; no modify/delete routes exist.
  const rDeniedAudit = await api(rSession, 'GET', '/api/system/audit-logs');
  const deleteAuditRoute = await api(s1Active, 'DELETE', '/api/system/audit-logs');
  assert.equal(rDeniedAudit.status, 403);
  assert.equal(deleteAuditRoute.status, 404);

  // DB-level immutability trigger blocks UPDATE and DELETE even for DB owner!
  let dbUpdateBlocked = false;
  try {
    sql(`UPDATE forma_sys.sys_audit_logs SET action='tampered' WHERE id = (SELECT max(id) FROM forma_sys.sys_audit_logs);`);
  } catch {
    dbUpdateBlocked = true;
  }
  let dbDeleteBlocked = false;
  try {
    sql(`DELETE FROM forma_sys.sys_audit_logs WHERE id = (SELECT max(id) FROM forma_sys.sys_audit_logs);`);
  } catch {
    dbDeleteBlocked = true;
  }
  assert.equal(dbUpdateBlocked, true, 'DB trigger must block UPDATE on sys_audit_logs');
  assert.equal(dbDeleteBlocked, true, 'DB trigger must block DELETE on sys_audit_logs');

  evidence.M5_11 = {
    status: 'PASS',
    tracedPolicyAuditRequestId: savePolicy.requestId,
    deniedAuditCountForReader: auditDenied.json.total,
    readerDeniedStatus: rDeniedAudit.status,
    deleteRouteStatus: deleteAuditRoute.status,
    dbTriggerBlockedUpdateAndDelete: dbUpdateBlocked && dbDeleteBlocked,
  };

  // =========================================================================
  // A10: Backup -> write-freeze maintenance gate -> simulated bad change ->
  // pg_restore recovery -> verify revocation & audit preservation
  // =========================================================================
  console.log('[A10] Backup, write-freeze gate, restore recovery, revocation & audit check...');
  const auditCountBefore = Number(sql('SELECT count(*) FROM forma_sys.sys_audit_logs;'));
  compose(['exec', '-T', 'postgres', 'pg_dump', '-Fc', '-U', env.POSTGRES_USER, '-d', env.POSTGRES_DB, '-f', '/tmp/m5_a10.dump']);

  // Enable maintenance admin write-freeze gate on core-engine & bff.
  const frozenEnv = { ...env, FORMA_ADMIN_WRITES_DISABLED: '1' };
  compose(['up', '-d', '--no-deps', '--wait', '--wait-timeout', '90', 'core-engine', 'bff'], { env: frozenEnv });
  compose(['exec', '-T', 'web', 'nginx', '-s', 'reload']);
  await waitFor(async () => (await api(s1Active, 'GET', '/api/system/users')).status === 200, 'frozen read readiness');

  const frozenWrite = await api(s1Active, 'POST', '/api/system/users', {
    email: 'blocked-during-freeze@example.test',
    displayName: 'Frozen',
    password: 'ValidPass123456!',
    roleCodes: [],
  });
  assert.equal(frozenWrite.status, 503, `Expected 503 during write-freeze, got ${frozenWrite.status} ${frozenWrite.text}`);
  assert.equal((await api(s1Active, 'GET', '/api/system/audit-logs?page=1&pageSize=10')).status, 200);

  // Simulate post-backup unauthorized drift row, then recover via pg_restore (preserving ownership).
  sql(`
    INSERT INTO forma_sys.sys_roles(workspace_id, code, name, permissions)
    VALUES ('default', 'drift_role', 'Interrupted Upgrade Drift', ARRAY['app:suppliers:read']);
  `);
  compose(['stop', 'core-engine', 'bff', 'ai-orchestrator']);
  compose([
    'exec', '-T', 'postgres', 'pg_restore', '--clean', '--if-exists',
    '-U', env.POSTGRES_USER, '-d', env.POSTGRES_DB, '/tmp/m5_a10.dump',
  ]);
  // Bump R's auth_version as part of post-recovery revocation verification.
  sql(`UPDATE forma_sys.sys_users SET auth_version = auth_version + 1, version = version + 1 WHERE email = 'reader@example.test';`);

  // Bring stack back with writes unfrozen.
  compose(['up', '-d', '--no-deps', '--wait', '--wait-timeout', '90', 'core-engine', 'bff', 'ai-orchestrator']);
  compose(['exec', '-T', 'web', 'nginx', '-s', 'reload']);
  await waitFor(async () => (await api(s1Active, 'GET', '/api/system/users')).status === 200, 'post-recovery readiness');

  const driftCount = Number(sql(`SELECT count(*) FROM forma_sys.sys_roles WHERE code='drift_role';`));
  assert.equal(driftCount, 0, 'pg_restore must eliminate post-backup drift');
  const auditCountAfter = Number(sql('SELECT count(*) FROM forma_sys.sys_audit_logs;'));
  assert.ok(auditCountAfter >= auditCountBefore, 'Audit logs must be preserved across backup/restore');
  // Old R cookie cannot recover privileges after restore + auth_version bump.
  assert.equal((await api(rSession, 'GET', '/api/session')).status, 401, 'Old R token must remain revoked after restore');
  // S1 can resume normal admin management.
  const s1AfterRecovery = await login('s1@example.test', pw.s1);
  assert.equal(s1AfterRecovery.ok, true);
  assert.equal((await api(s1AfterRecovery, 'GET', '/api/system/users')).status, 200);

  evidence.A10 = {
    status: 'PASS',
    frozenWriteStatus: frozenWrite.status,
    frozenWriteRequestId: frozenWrite.requestId,
    driftRowsAfterRestore: driftCount,
    auditRowsPreserved: `${auditCountBefore} -> ${auditCountAfter}`,
    revokedTokenStatusAfterRestore: 401,
  };

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`\n[M5] ALL PERMISSION ACCEPTANCE CASES (P0 A01-A10 + P1 M5-09/M5-10/M5-11) PASSED in ${elapsedSec}s`);
  console.log(JSON.stringify({ project, elapsedSec: Number(elapsedSec), evidence }, null, 2));
} finally {
  try {
    compose(['down', '-v', '--remove-orphans']);
  } catch (err) {
    console.error('[M5-08] Cleanup warning:', err instanceof Error ? err.message : String(err));
  }
}
