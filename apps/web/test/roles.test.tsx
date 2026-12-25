import './dom.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.js';
import type { AdminRole, AdminUser, AiCapability, PermissionItem } from '../src/system/adminApi.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  window.history.replaceState(null, '', '/');
});

const CATALOG_PERMISSIONS: PermissionItem[] = [
  { code: 'sys:super_admin:manage', label: '超级管理员身份管理', category: 'system_admin', resource: '', reservedOnly: true, delegatable: false },
  { code: 'sys:model:manage', label: '模型配置管理', category: 'system_admin', resource: '', reservedOnly: false, delegatable: false },
  { code: 'sys:user:read', label: '查看用户', category: 'system_admin', resource: '', reservedOnly: false, delegatable: false },
  { code: 'sys:role:read', label: '查看角色与权限目录', category: 'system_admin', resource: '', reservedOnly: false, delegatable: false },
  { code: 'sys:role:write', label: '维护普通角色', category: 'system_admin', resource: '', reservedOnly: false, delegatable: false },
  { code: 'sys:schema:propose', label: '提交建模与视图变更提案', category: 'schema', resource: '', reservedOnly: false, delegatable: true },
  { code: 'sys:schema:approve', label: '审批发布业务变更提案', category: 'schema', resource: '', reservedOnly: false, delegatable: true },
  { code: 'app:suppliers:read', label: '供应商 · 查看列表与详情', category: 'resource', resource: 'suppliers', reservedOnly: false, delegatable: true },
  { code: 'app:suppliers:create', label: '供应商 · 新增记录', category: 'resource', resource: 'suppliers', reservedOnly: false, delegatable: true },
  { code: 'app:suppliers:update', label: '供应商 · 编辑记录', category: 'resource', resource: 'suppliers', reservedOnly: false, delegatable: true },
  { code: 'app:suppliers:delete', label: '供应商 · 软删除记录', category: 'resource', resource: 'suppliers', reservedOnly: false, delegatable: true },
  { code: 'app:suppliers:export', label: '供应商 · 导出 Excel', category: 'resource', resource: 'suppliers', reservedOnly: false, delegatable: true },
  { code: 'app:suppliers:ai_query', label: '供应商 · AI 只读智能问答', category: 'resource', resource: 'suppliers', reservedOnly: false, delegatable: true },
];

const CATALOG_AI: AiCapability[] = [
  {
    capabilityId: 'system.roles',
    label: '角色管理',
    category: 'system_admin',
    resource: '',
    actionId: '',
    revision: 0,
    businessSummary: '在系统管理页面人工维护普通角色与权限矩阵，严禁 AI 修改任何角色或管理员权限。',
    aiMode: 'guide_only',
    requiredPermissions: ['sys:role:read'],
    delegationScope: '',
    dataScopeSummary: '仅限授权管理员在可信管理界面访问',
    denialMessage: '角色与权限定义不可通过 AI 修改，请前往「系统管理 → 角色管理」人工操作。',
  },
  {
    capabilityId: 'resource.suppliers.query',
    label: '供应商 · AI 只读问答',
    category: 'business',
    resource: 'suppliers',
    actionId: 'list',
    revision: 1,
    businessSummary: '支持按条件统计与只读查询供应商记录',
    aiMode: 'read_query',
    requiredPermissions: ['app:suppliers:read', 'app:suppliers:ai_query'],
    delegationScope: 'query',
    dataScopeSummary: '遵循当前用户的行策略与字段脱敏规则',
    denialMessage: '无权使用供应商 AI 问答',
  },
  {
    capabilityId: 'resource.suppliers.export',
    label: '供应商 · 受控导出',
    category: 'business',
    resource: 'suppliers',
    actionId: 'export',
    revision: 1,
    businessSummary: '发起供应商数据异步导出任务',
    aiMode: 'controlled_export',
    requiredPermissions: ['app:suppliers:read', 'app:suppliers:export'],
    delegationScope: 'export',
    dataScopeSummary: '导出文件遵循字段脱敏与行范围限制',
    denialMessage: '无权导出供应商数据',
  },
];

const ROLE_SUPER: AdminRole = {
  id: '11111111-1111-4111-8111-111111111111',
  workspaceId: 'default',
  code: 'super_admin',
  name: '超级管理员',
  permissions: ['sys:super_admin:manage', 'sys:role:read', 'sys:role:write', 'app:*:read'],
  isReserved: true,
  isProtected: true,
  memberCount: 1,
  version: 1,
};

const ROLE_SHARED: AdminRole = {
  id: '22222222-2222-4222-8222-222222222222',
  workspaceId: 'default',
  code: 'team_admin',
  name: '团队管理员',
  permissions: ['sys:role:read', 'sys:role:write', 'app:suppliers:read'],
  isReserved: false,
  isProtected: false,
  memberCount: 2,
  version: 2,
};

const ROLE_VIEWER: AdminRole = {
  id: '33333333-3333-4333-8333-333333333333',
  workspaceId: 'default',
  code: 'viewer',
  name: '只读人员',
  permissions: [],
  isReserved: false,
  isProtected: false,
  memberCount: 1,
  version: 1,
};

const MEMBER_R: AdminUser = {
  id: '44444444-4444-4444-8444-444444444444',
  workspaceId: 'default',
  email: 'reader@example.test',
  displayName: '只读小李',
  status: 'active',
  roles: ['viewer'],
  authVersion: '1',
  version: 1,
  isProtected: false,
  createdAt: '2026-12-24T00:00:00Z',
};

test('A04: protects reserved roles & own shared role, rejects reserved code creation, and surfaces 409 stale version conflict', async () => {
  const user = userEvent.setup();
  const roles = [ROLE_SUPER, ROLE_SHARED, ROLE_VIEWER];
  const writes: { url: string; method: string; body: Record<string, unknown> }[] = [];

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/session') {
      return Response.json({
        valid: true,
        userId: 'actor-a',
        workspaceId: 'default',
        roles: ['team_admin'],
        permissions: ['sys:role:read', 'sys:role:write', 'sys:user:read', 'app:suppliers:read', 'app:suppliers:export', 'app:suppliers:ai_query'],
        csrfToken: 'csrf-a04',
      });
    }
    if (url === '/api/resources') return Response.json({ resources: [] });
    if (url === '/api/system/roles' && method === 'GET') return Response.json({ roles });
    if (url === '/api/system/permissions') return Response.json({ permissions: CATALOG_PERMISSIONS, aiCapabilities: CATALOG_AI });
    if (url.startsWith('/api/system/users?')) return Response.json({ users: [MEMBER_R], total: 1 });

    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    writes.push({ url, method, body });
    if (url === `/api/system/roles/${ROLE_VIEWER.id}` && method === 'PATCH') {
      return Response.json(
        { code: 'ABORTED', message: '版本冲突或资源忙，请先刷新状态' },
        { status: 409, headers: { 'X-Request-Id': 'req-a04-409' } },
      );
    }
    throw new Error(`Unhandled ${method} ${url}`);
  };

  render(<App />);
  await user.click(await screen.findByRole('button', { name: '角色管理' }));
  await screen.findByRole('heading', { name: '角色管理' });
  await screen.findByText('存量通配符权限覆盖范围说明');
  assert.match(document.body.textContent ?? '', /该角色属于平台保留\/受保护角色，禁止编辑定义/);
  assert.equal(screen.queryByRole('button', { name: '删除角色' }), null);

  // Own shared role (team_admin) must be strictly read-only
  const sidebar = await screen.findByRole('complementary', { name: '角色列表' });
  await user.click(within(sidebar).getByRole('button', { name: /团队管理员/ }));
  await screen.findByText(/当前账号持有此角色.*禁止编辑或删除本人所属角色/);
  assert.equal(screen.queryByRole('button', { name: '删除角色' }), null);

  // Create role dialog rejects copying reserved role code "super_admin" before hitting server
  await user.click(screen.getByRole('button', { name: '新建角色' }));
  const createDialog = screen.getByRole('dialog');
  await user.type(within(createDialog).getByLabelText(/角色标识/), 'super_admin');
  await user.type(within(createDialog).getByLabelText(/角色名称/), '伪造超管');
  await user.click(within(createDialog).getByRole('button', { name: '确认创建' }));
  assert.match((await within(createDialog).findByRole('alert')).textContent ?? '', /禁止创建或复制平台保留身份标识/);
  assert.equal(writes.length, 0);
  await user.click(within(createDialog).getByRole('button', { name: '取消' }));

  // Stale save on viewer role returns 409 with requestId without overwriting
  await user.click(within(sidebar).getByRole('button', { name: /只读人员/ }));
  await screen.findByText('只读小李');
  // Non-super-admin cannot toggle ungranted delete permission
  assert.equal(screen.getByLabelText('供应商 删除').hasAttribute('disabled'), true);
  await user.click(screen.getByLabelText('供应商 查看'));
  await user.click(screen.getByRole('button', { name: '保存角色变更' }));
  assert.match((await screen.findByRole('alert')).textContent ?? '', /数据版本已变化.*req-a04-409/);
  assert.equal(writes[0]?.body.expectedVersion, 1);
});

test('A05 & A08: dynamic suppliers matrix defaults off, enforces read->ai_query coupling, updates AI capability preview, supports export grant/revoke and role create/delete', async () => {
  const user = userEvent.setup();
  let roles: AdminRole[] = [ROLE_SUPER, ROLE_VIEWER];
  const writes: { url: string; method: string; body: Record<string, unknown> }[] = [];

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/session') {
      return Response.json({
        valid: true,
        userId: 'super-1',
        workspaceId: 'default',
        roles: ['super_admin'],
        permissions: [
          'sys:super_admin:manage',
          'sys:role:read',
          'sys:role:write',
          'sys:user:read',
          'sys:schema:propose',
          'sys:schema:approve',
        ],
        csrfToken: 'csrf-s1',
      });
    }
    if (url === '/api/resources') return Response.json({ resources: [] });
    if (url === '/api/system/roles' && method === 'GET') return Response.json({ roles });
    if (url === '/api/system/permissions') return Response.json({ permissions: CATALOG_PERMISSIONS, aiCapabilities: CATALOG_AI });
    if (url.startsWith('/api/system/users?')) return Response.json({ users: [MEMBER_R], total: 1 });

    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    writes.push({ url, method, body });
    if (url === `/api/system/roles/${ROLE_VIEWER.id}` && method === 'PATCH') {
      const current = roles.find(r => r.id === ROLE_VIEWER.id)!;
      const updated: AdminRole = {
        ...current,
        name: String(body.name),
        permissions: (body.permissions as string[]) ?? [],
        version: current.version + 1,
      };
      roles = roles.map(r => (r.id === updated.id ? updated : r));
      return Response.json({ role: updated });
    }
    if (url === '/api/system/roles' && method === 'POST') {
      const created: AdminRole = {
        id: '55555555-5555-4555-8555-555555555555',
        workspaceId: 'default',
        code: String(body.code),
        name: String(body.name),
        permissions: (body.permissions as string[]) ?? [],
        isReserved: false,
        isProtected: false,
        memberCount: 0,
        version: 1,
      };
      roles = [...roles, created];
      return Response.json({ role: created }, { status: 201 });
    }
    if (url === '/api/system/roles/55555555-5555-4555-8555-555555555555' && method === 'DELETE') {
      roles = roles.filter(r => r.id !== '55555555-5555-4555-8555-555555555555');
      return Response.json({ ok: true });
    }
    throw new Error(`Unhandled ${method} ${url}`);
  };

  window.history.replaceState(null, '', '/system/roles');
  render(<App />);
  await screen.findByRole('heading', { name: '角色管理' });

  // Switch to viewer role: dynamic suppliers module appears with all verbs OFF by default
  const sidebar = await screen.findByRole('complementary', { name: '角色列表' });
  await user.click(within(sidebar).getByRole('button', { name: /只读人员/ }));
  const readBox = screen.getByLabelText<HTMLInputElement>('供应商 查看');
  const aiBox = screen.getByLabelText<HTMLInputElement>('供应商 AI 问答');
  const exportBox = screen.getByLabelText<HTMLInputElement>('供应商 导出');
  assert.equal(readBox.checked, false);
  assert.equal(aiBox.checked, false);
  assert.equal(aiBox.disabled, true); // Cannot enable ai_query before read

  // Step 1 (A05): Grant read only -> AI query capability still unauthorized
  await user.click(readBox);
  assert.equal(aiBox.disabled, false);
  const aiPreview = screen.getByRole('region', { name: 'AI 使用范围声明' });
  const queryCard = within(aiPreview).getByText('供应商 · AI 只读问答').closest('article')!;
  assert.match(queryCard.textContent ?? '', /未授权/);

  // Step 2 (A05): Also grant ai_query + export (A08) -> preview switches live and shows change diff
  await user.click(aiBox);
  await user.click(exportBox);
  assert.match(queryCard.textContent ?? '', /已授权/);
  const exportCard = within(aiPreview).getByText('供应商 · 受控导出').closest('article')!;
  assert.match(exportCard.textContent ?? '', /已授权/);
  assert.match(screen.getByText(/待保存变更差异/).textContent ?? '', /v1/);

  await user.click(screen.getByRole('button', { name: '保存角色变更' }));
  await screen.findByText(/前端菜单与 AI 授权目录将同步生效/);
  assert.deepEqual(writes[0], {
    url: `/api/system/roles/${ROLE_VIEWER.id}`,
    method: 'PATCH',
    body: {
      name: '只读人员',
      permissions: ['app:suppliers:read', 'app:suppliers:ai_query', 'app:suppliers:export'],
      expectedVersion: 1,
    },
  });

  // Step 3 (A08): Revoke export -> diff shows removed export, version increments to 2
  await user.click(screen.getByLabelText('供应商 导出'));
  assert.match(screen.getByText(/移除权限（-1）/).parentElement?.textContent ?? '', /供应商 · 导出 Excel/);
  await user.click(screen.getByRole('button', { name: '保存角色变更' }));
  await screen.findByText(/已保存角色「只读人员」（v3）/);
  assert.deepEqual(writes[1], {
    url: `/api/system/roles/${ROLE_VIEWER.id}`,
    method: 'PATCH',
    body: {
      name: '只读人员',
      permissions: ['app:suppliers:read', 'app:suppliers:ai_query'],
      expectedVersion: 2,
    },
  });

  // Create custom role and delete it cleanly
  await user.click(screen.getByRole('button', { name: '新建角色' }));
  const createDialog = screen.getByRole('dialog');
  await user.type(within(createDialog).getByLabelText(/角色标识/), 'supplier_auditor');
  await user.type(within(createDialog).getByLabelText(/角色名称/), '供应商审计员');
  await user.click(within(createDialog).getByLabelText('供应商 查看'));
  await user.click(within(createDialog).getByRole('button', { name: '确认创建' }));
  await screen.findByText(/已创建普通角色「供应商审计员」/);

  await user.click(screen.getByRole('button', { name: '删除角色' }));
  const deleteDialog = screen.getByRole('dialog');
  await user.click(within(deleteDialog).getByRole('button', { name: '确认删除' }));
  await screen.findByText(/已删除普通角色「供应商审计员」/);
  assert.deepEqual(writes[3], {
    url: '/api/system/roles/55555555-5555-4555-8555-555555555555',
    method: 'DELETE',
    body: { expectedVersion: 1 },
  });
});

test('unauthorized reader directly visiting /system/roles is blocked with zero /api/system calls', async () => {
  const urls: string[] = [];
  window.history.replaceState(null, '', '/system/roles');
  globalThis.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url === '/api/session') {
      return Response.json({
        valid: true,
        userId: MEMBER_R.id,
        workspaceId: 'default',
        roles: ['viewer'],
        permissions: ['app:suppliers:read'],
        csrfToken: 'csrf-r',
      });
    }
    if (url === '/api/resources') return Response.json({ resources: [] });
    throw new Error('Unexpected fetch: ' + url);
  };

  render(<App />);
  assert.match((await screen.findByRole('alert')).textContent ?? '', /无权访问该系统管理页面/);
  assert.equal(screen.queryByRole('button', { name: '角色管理' }), null);
  assert.equal(urls.some(u => u.startsWith('/api/system/')), false);
});
