import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import {
  Client,
  credentials,
  Server,
  ServerCredentials,
  status,
  type Metadata,
} from '@grpc/grpc-js';
import { createApp } from '../src/app.js';
import {
  AdminServiceService,
  AuthServiceService,
  type AdminServiceServer,
  type AuthServiceServer,
} from '../src/gen/forma/v1/core.js';

const origin = 'https://app.example.test';
const serviceKey = 'cd'.repeat(32);
const token = 'signed.admin.jwt';
const userId = '11111111-1111-4111-8111-111111111111';
const roleId = '22222222-2222-4222-8222-222222222222';

const sampleUser = {
  id: userId,
  workspaceId: 'default',
  email: 'r@example.test',
  displayName: '只读用户R',
  status: 'active',
  roles: ['viewer'],
  authVersion: '1',
  version: 1,
  isProtected: false,
  createdAt: '2026-12-24T00:00:00Z',
};

const sampleRole = {
  id: roleId,
  workspaceId: 'default',
  code: 'supplier_reader',
  name: '供应商只读',
  permissions: ['app:suppliers:read', 'app:suppliers:ai_query'],
  isReserved: false,
  isProtected: false,
  memberCount: 1,
  version: 1,
};

const server = new Server();
const calls: { method: string; request: unknown; metadata: Metadata }[] = [];
let aiHttpHits = 0;
let core: Client;
let app: ReturnType<typeof createApp>;
let aiServer: ReturnType<typeof createServer>;
let cookie = '';
let csrf = '';
let failMode: 'none' | 'denied' | 'conflict' | 'last_super' = 'none';

function errObj(code: status, details: string) {
  return Object.assign(new Error(details), { code, details });
}

before(async () => {
  aiServer = createServer((_req, res) => {
    aiHttpHits++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  aiServer.listen(0, '127.0.0.1');
  await once(aiServer, 'listening');
  const aiAddr = aiServer.address();
  const aiPort = typeof aiAddr === 'object' && aiAddr ? aiAddr.port : 0;

  server.addService(AuthServiceService, {
    login(_rpc, cb) {
      cb(null, { accessToken: token, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    },
    verifyToken(_rpc, cb) {
      cb(null, { valid: true, userId, workspaceId: 'default', roles: ['super_admin'], permissions: ['sys:user:read'] });
    },
    checkPermission(_rpc, cb) {
      cb(null, { allowed: true, reason: '' });
    },
    issueDelegation(_rpc, cb) {
      cb(null, { accessToken: 'delegation.jwt', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    },
  } satisfies AuthServiceServer);

  server.addService(AdminServiceService, {
    listUsers(rpc, cb) {
      calls.push({ method: 'listUsers', request: rpc.request, metadata: rpc.metadata });
      if (failMode === 'denied') return cb(errObj(status.PERMISSION_DENIED, 'permission denied'));
      cb(null, { users: [sampleUser], total: '1' });
    },
    createUser(rpc, cb) {
      calls.push({ method: 'createUser', request: rpc.request, metadata: rpc.metadata });
      cb(null, { user: sampleUser });
    },
    updateUserProfile(rpc, cb) {
      calls.push({ method: 'updateUserProfile', request: rpc.request, metadata: rpc.metadata });
      if (failMode === 'conflict') return cb(errObj(status.ABORTED, 'resource version conflict'));
      cb(null, { user: { ...sampleUser, displayName: rpc.request.displayName, version: 2 } });
    },
    setUserStatus(rpc, cb) {
      calls.push({ method: 'setUserStatus', request: rpc.request, metadata: rpc.metadata });
      if (failMode === 'last_super') return cb(errObj(status.FAILED_PRECONDITION, 'at least one active super_admin must remain'));
      cb(null, { user: { ...sampleUser, status: rpc.request.status, version: 2 } });
    },
    resetUserPassword(rpc, cb) {
      calls.push({ method: 'resetUserPassword', request: rpc.request, metadata: rpc.metadata });
      if (failMode === 'denied') return cb(errObj(status.PERMISSION_DENIED, 'permission denied'));
      cb(null, { user: { ...sampleUser, authVersion: '2', version: 2 } });
    },
    assignUserRoles(rpc, cb) {
      calls.push({ method: 'assignUserRoles', request: rpc.request, metadata: rpc.metadata });
      cb(null, { user: { ...sampleUser, roles: rpc.request.roleCodes, version: 2 } });
    },
    changePrivilegedRole(rpc, cb) {
      calls.push({ method: 'changePrivilegedRole', request: rpc.request, metadata: rpc.metadata });
      if (failMode === 'denied') return cb(errObj(status.PERMISSION_DENIED, 'permission denied'));
      cb(null, { user: { ...sampleUser, roles: ['viewer', 'super_admin'], version: 2 } });
    },
    verifyReauth(rpc, cb) {
      calls.push({ method: 'verifyReauth', request: rpc.request, metadata: rpc.metadata });
      cb(null, { reauthToken: 'one-time-reauth-token-123456', expiresAt: '2026-12-24T00:05:00Z' });
    },
    listRoles(rpc, cb) {
      calls.push({ method: 'listRoles', request: rpc.request, metadata: rpc.metadata });
      cb(null, { roles: [sampleRole] });
    },
    createRole(rpc, cb) {
      calls.push({ method: 'createRole', request: rpc.request, metadata: rpc.metadata });
      cb(null, { role: sampleRole });
    },
    updateRole(rpc, cb) {
      calls.push({ method: 'updateRole', request: rpc.request, metadata: rpc.metadata });
      if (failMode === 'conflict') return cb(errObj(status.ABORTED, 'resource version conflict'));
      cb(null, { role: { ...sampleRole, version: 2 } });
    },
    deleteRole(rpc, cb) {
      calls.push({ method: 'deleteRole', request: rpc.request, metadata: rpc.metadata });
      cb(null, {});
    },
    getRolePolicies(rpc, cb) {
      calls.push({ method: 'getRolePolicies', request: rpc.request, metadata: rpc.metadata });
      if (failMode === 'denied') return cb(errObj(status.PERMISSION_DENIED, 'permission denied'));
      cb(null, {
        role: sampleRole,
        resources: [{
          resource: 'suppliers',
          displayName: '供应商管理',
          revision: 1,
          fields: [
            { name: 'id', label: 'ID', type: 'text', permissionKey: '', systemManaged: true, deprecated: false, enumValues: [] },
            { name: 'phone', label: '手机号', type: 'text', permissionKey: 'suppliers.phone', systemManaged: false, deprecated: false, enumValues: [] },
            { name: 'owner_id', label: '负责人', type: 'text', permissionKey: '', systemManaged: false, deprecated: false, enumValues: [] },
          ],
        }],
        fieldPolicies: [{ resource: 'suppliers', fieldName: 'phone', canRead: true, canWrite: false, maskStrategy: 'phone' }],
        rowPolicies: [{ resource: 'suppliers', fieldName: 'owner_id', operator: 'eq', valuesJson: '["$current_user_id"]' }],
        supportedOperators: ['eq', 'neq', 'in'],
        supportedMaskStrategies: ['none', 'phone', 'email', 'last4', 'full'],
        supportedVariables: ['$current_user_id', '$current_workspace_id'],
      });
    },
    replaceRolePolicies(rpc, cb) {
      calls.push({ method: 'replaceRolePolicies', request: rpc.request, metadata: rpc.metadata });
      if (failMode === 'denied') return cb(errObj(status.PERMISSION_DENIED, 'permission denied'));
      if (failMode === 'conflict') return cb(errObj(status.ABORTED, 'resource version conflict'));
      cb(null, {
        role: { ...sampleRole, version: rpc.request.expectedVersion + 1 },
        fieldPolicies: rpc.request.fieldPolicies,
        rowPolicies: rpc.request.rowPolicies,
      });
    },
    getPermissionCatalog(rpc, cb) {
      calls.push({ method: 'getPermissionCatalog', request: rpc.request, metadata: rpc.metadata });
      cb(null, {
        permissions: [{ code: 'sys:user:read', label: '查看用户', category: 'system_admin', resource: '', reservedOnly: false, delegatable: false }],
        aiCapabilities: [{
          capabilityId: 'system.users', label: '用户管理', category: 'system_admin', resource: '', actionId: '',
          revision: 0, businessSummary: '人工管理', aiMode: 'guide_only', requiredPermissions: ['sys:user:read'],
          delegationScope: '', dataScopeSummary: '管理员', denialMessage: '禁止AI调用',
        }],
      });
    },
    previewEffectivePermissions(rpc, cb) {
      calls.push({ method: 'previewEffectivePermissions', request: rpc.request, metadata: rpc.metadata });
      if (failMode === 'denied') return cb(errObj(status.PERMISSION_DENIED, 'permission denied'));
      cb(null, {
        user: sampleUser,
        accountActive: true,
        issuedTargetToken: false,
        queriedBusinessRows: false,
        roles: [{
          id: roleId, code: 'sales_masked', name: '脱敏销售', isReserved: false, isProtected: false,
          permissions: ['app:suppliers:read', 'app:suppliers:ai_query'], wildcardPermissions: [],
        }],
        permissions: [{
          code: 'app:suppliers:read', label: '供应商管理 · 查看列表与详情', category: 'resource',
          resource: 'suppliers', sourceRoleCodes: ['sales_masked'], viaWildcard: false, wildcardRoleCodes: [],
        }],
        resources: [{
          resource: 'suppliers', displayName: '供应商管理', revision: 1,
          canRead: true, canCreate: false, canUpdate: false, canDelete: false, canExport: false, canAiQuery: true,
          fields: [{
            fieldName: 'phone', label: '手机号', type: 'text', permissionKey: 'suppliers.phone', systemManaged: false,
            canRead: true, canWrite: false, canFilterSortAggregate: false,
            effectiveMaskStrategy: 'phone', maskResolution: 'masked',
            explanation: '应用脱敏策略（phone）',
            roleSources: [{ roleCode: 'sales_masked', canRead: true, canWrite: false, maskStrategy: 'phone' }],
          }],
          rowScope: {
            mode: 'restricted',
            summary: '授权角色并集（OR）：sales_masked(owner_id = "$current_user_id")',
            unrestrictedByRoles: [],
            grantingGroups: [{
              roleCode: 'sales_masked',
              kind: 'granting',
              rules: [{
                fieldName: 'owner_id', operator: 'eq',
                valuesJson: '["$current_user_id"]',
                resolvedValuesJson: JSON.stringify([userId]),
              }],
            }],
            restrictionGroups: [],
          },
        }],
        aiCapabilities: [{
          capabilityId: 'app.suppliers.query', label: '供应商管理 · AI 只读问答', category: 'business',
          resource: 'suppliers', actionId: 'list', aiMode: 'read_query', delegationScope: 'query',
          allowed: true, requiredPermissions: ['app:suppliers:read', 'app:suppliers:ai_query'],
          missingPermissions: [], sourceRoleCodes: ['sales_masked'],
          dataScopeSummary: '脱敏字段：phone', reason: '已通过权限合并校验',
        }],
      });
    },
    listAuditLogs(rpc, cb) {
      calls.push({ method: 'listAuditLogs', request: rpc.request, metadata: rpc.metadata });
      if (failMode === 'denied') return cb(errObj(status.PERMISSION_DENIED, 'permission denied'));
      cb(null, {
        items: [{
          id: '1', workspaceId: 'default', actorId: userId,
          actorEmail: 's1@example.test', actorDisplayName: '超管一号', actorRoles: ['super_admin'],
          action: 'admin_role_updated',
          resource: 'sys_roles', targetId: roleId, requestId: 'req-1',
          metadataJson: Buffer.from(JSON.stringify({
            result: 'OK', service: 'bff',
            beforePermissions: ['app:suppliers:read'],
            afterPermissions: ['app:suppliers:read', 'app:suppliers:ai_query'],
          })),
          createdAt: '2026-12-24T00:00:00Z',
        }],
        total: '1',
      });
    },
  } satisfies AdminServiceServer);

  const port = await new Promise<number>((res, rej) =>
    server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (e, p) => (e ? rej(e) : res(p))),
  );
  core = new Client(`127.0.0.1:${port}`, credentials.createInsecure());
  app = createApp({ core, serviceKey, origin, aiUrl: `http://127.0.0.1:${aiPort}` });

  const loginRes = await app.request('/api/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 's1@example.test', password: 'test-password-123' }),
  });
  assert.equal(loginRes.status, 200);
  cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const body = (await loginRes.json()) as { csrfToken: string };
  csrf = body.csrfToken;
});

after(() => {
  core.close();
  server.forceShutdown();
  aiServer.close();
});

async function req(method: string, path: string, payload?: unknown, opts: { noAuth?: boolean; noCsrf?: boolean; badOrigin?: boolean } = {}) {
  const headers: Record<string, string> = {};
  if (!opts.badOrigin) headers.Origin = origin;
  else headers.Origin = 'https://evil.example.test';
  if (!opts.noAuth) headers.Cookie = cookie;
  if (method !== 'GET' && !opts.noCsrf) headers['X-CSRF-Token'] = csrf;
  if (payload !== undefined) headers['Content-Type'] = 'application/json';
  const res = await app.request(path, {
    method,
    headers,
    body: payload !== undefined ? JSON.stringify(payload) : undefined,
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown>, headers: res.headers };
}

test('M5-05 enforces session (401), origin (403), CSRF (403), and strict query whitelist (422) on /api/system/*', async () => {
  assert.equal((await req('GET', '/api/system/users', undefined, { noAuth: true })).status, 401);
  assert.equal((await req('GET', '/api/system/users', undefined, { badOrigin: true })).status, 403);
  assert.equal((await req('POST', '/api/system/users', {}, { noCsrf: true })).status, 403);
  // Unknown query parameter rejected before reaching Core.
  const beforeCalls = calls.length;
  assert.equal((await req('GET', '/api/system/users?evil=1')).status, 422);
  assert.equal((await req('GET', '/api/system/roles?page=1')).status, 422);
  assert.equal(calls.length, beforeCalls);
});

test('M5-05 enforces strict parameter whitelist blocking privilege smuggling before Core', async () => {
  const beforeCalls = calls.length;

  // Profile update forbids smuggling roles, status, permissions, or password.
  for (const extra of [{ roles: ['super_admin'] }, { status: 'disabled' }, { password: 'password-123456' }]) {
    const r = await req('PATCH', `/api/system/users/${userId}`, { displayName: '张三', expectedVersion: 1, ...extra });
    assert.equal(r.status, 422);
  }
  // Ordinary role assignment forbids reserved platform roles (super_admin/admin).
  assert.equal(
    (await req('PUT', `/api/system/users/${userId}/roles`, { roleCodes: ['super_admin'], expectedVersion: 1 })).status,
    422,
  );
  // Creating a role with reserved code, wildcard, or sys:super_admin:manage is rejected at BFF.
  assert.equal(
    (await req('POST', '/api/system/roles', { code: 'super_admin', name: '伪造', permissions: ['app:suppliers:read'] })).status,
    422,
  );
  assert.equal(
    (await req('POST', '/api/system/roles', { code: 'wild_role', name: '通配', permissions: ['app:*:read'] })).status,
    422,
  );
  assert.equal(
    (await req('POST', '/api/system/roles', { code: 'sneaky', name: '越权', permissions: ['sys:super_admin:manage'] })).status,
    422,
  );
  assert.equal(calls.length, beforeCalls, 'Invalid admin payloads must never reach Core');
});

test('M5-05 proxies valid admin CRUD, reauth, privileged roles, catalog, and audit logs with zero AI service calls', async () => {
  failMode = 'none';
  aiHttpHits = 0;

  const list = await req('GET', '/api/system/users?query=R&status=active&page=1&pageSize=10');
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('cache-control'), 'no-store');
  assert.equal(list.json.total, 1);

  assert.equal(
    (await req('POST', '/api/system/users', {
      email: 'new@example.test', displayName: '新成员', password: 'correct-horse-battery', roleCodes: ['viewer'],
    })).status,
    201,
  );
  assert.equal((await req('PATCH', `/api/system/users/${userId}`, { displayName: '改名', expectedVersion: 1 })).status, 200);
  assert.equal((await req('PUT', `/api/system/users/${userId}/roles`, { roleCodes: ['viewer'], expectedVersion: 1 })).status, 200);
  assert.equal((await req('POST', `/api/system/users/${userId}/reset-password`, { newPassword: 'new-strong-password-1', expectedVersion: 1 })).status, 200);

  const reauth = await req('POST', '/api/system/reauth', {
    password: 'operator-password', action: 'change_privileged_role', targetUserId: userId, expectedVersion: 1,
  });
  assert.equal(reauth.status, 200);
  assert.equal(reauth.json.reauthToken, 'one-time-reauth-token-123456');

  assert.equal(
    (await req('POST', `/api/system/users/${userId}/privileged-roles`, {
      roleCode: 'super_admin', operation: 'grant', expectedVersion: 1,
      reauthToken: 'one-time-reauth-token-123456', reason: '双超管容灾',
    })).status,
    200,
  );

  assert.equal((await req('GET', '/api/system/roles')).status, 200);
  assert.equal((await req('POST', '/api/system/roles', { code: 'sup_ops', name: '供应商运营', permissions: ['app:suppliers:read'] })).status, 201);
  assert.equal((await req('PATCH', `/api/system/roles/${roleId}`, { name: '供应商运营v2', permissions: ['app:suppliers:read'], expectedVersion: 1 })).status, 200);
  assert.equal((await req('DELETE', `/api/system/roles/${roleId}`, { expectedVersion: 2 })).status, 200);

  const perms = await req('GET', '/api/system/permissions');
  assert.equal(perms.status, 200);
  assert.ok(Array.isArray(perms.json.permissions) && Array.isArray(perms.json.aiCapabilities));

  const audits = await req('GET', '/api/system/audit-logs?action=admin_user_created&page=1&pageSize=20');
  assert.equal(audits.status, 200);
  assert.equal(audits.json.total, 1);

  // Verify AI route isolation: ZERO requests hit the AI Orchestrator during all admin operations.
  assert.equal(aiHttpHits, 0, 'Admin management routes must never contact AI Orchestrator');
});

test('M5-05 maps Core permission denied (403), version conflict (409), and last super_admin (412) cleanly', async () => {
  failMode = 'denied';
  assert.equal((await req('GET', '/api/system/users')).status, 403);
  assert.equal(
    (await req('POST', `/api/system/users/${userId}/privileged-roles`, {
      roleCode: 'super_admin', operation: 'grant', expectedVersion: 1,
      reauthToken: 'one-time-reauth-token-123456', reason: 'test',
    })).status,
    403,
  );

  failMode = 'conflict';
  assert.equal((await req('PATCH', `/api/system/roles/${roleId}`, { name: '冲突', permissions: [], expectedVersion: 1 })).status, 409);

  failMode = 'last_super';
  const lastRes = await req('POST', `/api/system/users/${userId}/status`, { status: 'disabled', expectedVersion: 1 });
  assert.equal(lastRes.status, 412);
  assert.equal(lastRes.json.code, 'LAST_SUPER_ADMIN');
  failMode = 'none';
});

test('M5-09 proxies role data policy GET/PUT with strict schema whitelist (zero raw SQL, zero AI calls)', async () => {
  failMode = 'none';
  aiHttpHits = 0;

  // Reject unknown query param and raw SQL smuggling before Core.
  const beforeCalls = calls.length;
  assert.equal((await req('GET', `/api/system/roles/${roleId}/policies?where=1=1`)).status, 422);
  assert.equal(
    (await req('PUT', `/api/system/roles/${roleId}/policies`, {
      resource: 'suppliers',
      fieldPolicies: [],
      rowPolicies: [{ fieldName: 'owner_id', operator: 'eq', values: ['$current_user_id'], sql: 'OR 1=1' }],
      expectedVersion: 1,
    })).status,
    422,
  );
  assert.equal(
    (await req('PUT', `/api/system/roles/${roleId}/policies`, {
      resource: 'suppliers',
      fieldPolicies: [],
      rowPolicies: [{ fieldName: 'owner_id', operator: 'like', values: ['%'] }],
      expectedVersion: 1,
    })).status,
    422,
  );
  assert.equal(
    (await req('PUT', `/api/system/roles/${roleId}/policies`, {
      resource: 'suppliers',
      fieldPolicies: [],
      rowPolicies: [{ fieldName: 'owner_id', operator: 'eq', values: ['$unknown_var'] }],
      expectedVersion: 1,
    })).status,
    422,
  );
  assert.equal(calls.length, beforeCalls, 'Invalid policy payloads must never reach Core');

  // Valid GET returns parsed typed values array.
  const got = await req('GET', `/api/system/roles/${roleId}/policies?resource=suppliers`);
  assert.equal(got.status, 200);
  const rowPolicies = got.json.rowPolicies as Array<{ fieldName: string; operator: string; values: unknown[] }>;
  assert.deepEqual(rowPolicies[0]?.values, ['$current_user_id']);

  // Valid PUT forwards canonical JSON values to Core and returns updated version.
  const put = await req('PUT', `/api/system/roles/${roleId}/policies`, {
    resource: 'suppliers',
    fieldPolicies: [{ fieldName: 'phone', canRead: true, canWrite: false, maskStrategy: 'last4' }],
    rowPolicies: [{ fieldName: 'owner_id', operator: 'in', values: ['$current_user_id', 'u-backup'] }],
    expectedVersion: 1,
  });
  assert.equal(put.status, 200);
  assert.equal((put.json.role as { version: number }).version, 2);
  assert.deepEqual((put.json.rowPolicies as Array<{ values: unknown[] }>)[0]?.values, ['$current_user_id', 'u-backup']);

  // Error mappings for 403 & 409.
  failMode = 'denied';
  assert.equal((await req('PUT', `/api/system/roles/${roleId}/policies`, {
    resource: 'suppliers', fieldPolicies: [], rowPolicies: [], expectedVersion: 2,
  })).status, 403);
  failMode = 'conflict';
  assert.equal((await req('PUT', `/api/system/roles/${roleId}/policies`, {
    resource: 'suppliers', fieldPolicies: [], rowPolicies: [], expectedVersion: 1,
  })).status, 409);
  failMode = 'none';
  assert.equal(aiHttpHits, 0);
});

test('M5-10 proxies read-only effective permissions preview with strict query whitelist, zero tokens, and zero AI calls', async () => {
  failMode = 'none';
  aiHttpHits = 0;

  const beforeCalls = calls.length;
  assert.equal((await req('GET', `/api/system/users/${userId}/effective-permissions?evil=1`)).status, 422);
  assert.equal(calls.length, beforeCalls, 'Unknown query param must be blocked before Core');

  const res = await req('GET', `/api/system/users/${userId}/effective-permissions?resource=suppliers`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.json.issuedTargetToken, false);
  assert.equal(res.json.queriedBusinessRows, false);
  const resources = res.json.resources as Array<{ rowScope: { grantingGroups: Array<{ rules: Array<{ resolvedValues: unknown[] }> }> } }>;
  assert.deepEqual(resources[0]?.rowScope.grantingGroups[0]?.rules[0]?.resolvedValues, [userId]);

  failMode = 'denied';
  assert.equal((await req('GET', `/api/system/users/${userId}/effective-permissions`)).status, 403);
  failMode = 'none';
  assert.equal(aiHttpHits, 0);
});

test('M5-11 supports read-only audit filtering by time, actor, roleCode, result, requestId and blocks any audit write route', async () => {
  failMode = 'none';
  aiHttpHits = 0;

  const beforeCalls = calls.length;
  // Unknown query param and invalid roleCode rejected with 422 before Core.
  assert.equal((await req('GET', '/api/system/audit-logs?sql=1')).status, 422);
  assert.equal((await req('GET', '/api/system/audit-logs?roleCode=BAD!ROLE')).status, 422);
  assert.equal(calls.length, beforeCalls);

  // Full multi-dimensional read-only query.
  const q = new URLSearchParams({
    actorId: 's1@example.test',
    roleCode: 'super_admin',
    result: 'OK',
    requestId: 'req-1',
    fromTime: '2026-12-24T00:00:00Z',
    toTime: '2026-12-25T00:00:00Z',
    page: '1',
    pageSize: '20',
  });
  const res = await req('GET', `/api/system/audit-logs?${q.toString()}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const items = res.json.items as Array<{ actorEmail: string; actorRoles: string[]; metadata: Record<string, unknown> }>;
  assert.equal(items[0]?.actorEmail, 's1@example.test');
  assert.deepEqual(items[0]?.actorRoles, ['super_admin']);

  // No write/modify/delete endpoints exist for audit logs.
  assert.equal((await req('DELETE', '/api/system/audit-logs')).status, 404);
  assert.equal((await req('PATCH', '/api/system/audit-logs', { action: 'tamper' })).status, 404);

  failMode = 'denied';
  assert.equal((await req('GET', '/api/system/audit-logs')).status, 403);
  failMode = 'none';
  assert.equal(aiHttpHits, 0);
});
