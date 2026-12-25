import './dom.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.js';
import type { AdminRole, AdminUser } from '../src/system/adminApi.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  window.history.replaceState(null, '', '/');
});

const ROLES: AdminRole[] = [
  { id: 'r-super', workspaceId: 'default', code: 'super_admin', name: '超级管理员', permissions: ['sys:super_admin:manage'], isReserved: true, isProtected: true, memberCount: 1, version: 1 },
  { id: 'r-admin', workspaceId: 'default', code: 'admin', name: '既有管理员', permissions: ['sys:model:manage'], isReserved: true, isProtected: true, memberCount: 1, version: 1 },
  { id: 'r-op', workspaceId: 'default', code: 'operator', name: '业务人员', permissions: ['app:orders:read'], isReserved: false, isProtected: false, memberCount: 1, version: 1 },
  { id: 'r-viewer', workspaceId: 'default', code: 'viewer', name: '只读人员', permissions: ['app:orders:read'], isReserved: false, isProtected: false, memberCount: 1, version: 1 },
];

const USER_S1: AdminUser = {
  id: '11111111-1111-4111-8111-111111111111',
  workspaceId: 'default',
  email: 's1@example.test',
  displayName: '超管一号',
  status: 'active',
  roles: ['super_admin'],
  authVersion: '3',
  version: 2,
  isProtected: true,
  createdAt: '2026-12-24T00:00:00Z',
};

const USER_A: AdminUser = {
  id: '22222222-2222-4222-8222-222222222222',
  workspaceId: 'default',
  email: 'admin-a@example.test',
  displayName: '普通管理甲',
  status: 'active',
  roles: ['operator'],
  authVersion: '1',
  version: 1,
  isProtected: false,
  createdAt: '2026-12-24T01:00:00Z',
};

const USER_R: AdminUser = {
  id: '33333333-3333-4333-8333-333333333333',
  workspaceId: 'default',
  email: 'reader@example.test',
  displayName: '只读小李',
  status: 'active',
  roles: ['viewer'],
  authVersion: '1',
  version: 1,
  isProtected: false,
  createdAt: '2026-12-24T02:00:00Z',
};

interface RecordedRequest {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
  csrf: string | null;
}

test('A09: admin-only account with zero business resources accesses UsersPage without AI service, while reader is blocked on direct /system/users route', async () => {
  const requests: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    if (url === '/api/session') {
      return Response.json({
        valid: true,
        userId: USER_A.id,
        workspaceId: 'default',
        roles: ['user_admin'],
        permissions: ['sys:user:read', 'sys:user:write'],
        csrfToken: 'csrf-a09',
      });
    }
    if (url === '/api/resources') return Response.json({ resources: [] });
    if (url.startsWith('/api/system/users')) {
      return Response.json({ users: [USER_S1, USER_A, USER_R], total: 3 });
    }
    throw new Error('Unexpected fetch: ' + url);
  };

  render(<App />);
  await screen.findByRole('heading', { name: '用户管理' });
  await screen.findByText('只读小李');
  assert.equal(requests.some(u => u.includes('/api/copilot') || u.includes('/api/models')), false);

  cleanup();
  requests.length = 0;

  // Reader directly accesses /system/users -> no System nav, clear alert, 0 calls to /api/system/users
  window.history.replaceState(null, '', '/system/users');
  globalThis.fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    if (url === '/api/session') {
      return Response.json({
        valid: true,
        userId: USER_R.id,
        workspaceId: 'default',
        roles: ['viewer'],
        permissions: ['app:orders:read'],
        csrfToken: 'csrf-r',
      });
    }
    if (url === '/api/resources') return Response.json({ resources: [] });
    throw new Error('Unexpected fetch for reader: ' + url);
  };

  render(<App />);
  assert.match((await screen.findByRole('alert')).textContent ?? '', /无权访问该系统管理页面/);
  assert.equal(screen.queryByText('系统管理'), null);
  assert.equal(screen.queryByRole('button', { name: '用户管理' }), null);
  assert.equal(requests.some(u => u.startsWith('/api/system/')), false);
});

test('A03: ordinary admin searches, creates user without reserved roles, edits profile only, assigns ordinary roles, resets password, toggles status, and is blocked from protected users', async () => {
  const user = userEvent.setup();
  let users: AdminUser[] = [USER_S1, USER_A, USER_R];
  const writes: RecordedRequest[] = [];
  const listUrls: string[] = [];

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    if (url === '/api/session') {
      return Response.json({
        valid: true,
        userId: USER_A.id,
        workspaceId: 'default',
        roles: ['operator'],
        permissions: ['sys:user:read', 'sys:user:write', 'sys:user:assign_role', 'sys:user:reset_password', 'sys:role:read'],
        csrfToken: 'csrf-a',
      });
    }
    if (url === '/api/resources') return Response.json({ resources: [] });
    if (url === '/api/system/roles') return Response.json({ roles: ROLES });
    if (url.startsWith('/api/system/users') && method === 'GET') {
      listUrls.push(url);
      return Response.json({ users, total: users.length });
    }
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    writes.push({ url, method, body, csrf: headers.get('X-CSRF-Token') });

    if (url === '/api/system/users' && method === 'POST') {
      const created: AdminUser = {
        id: '44444444-4444-4444-8444-444444444444',
        workspaceId: 'default',
        email: String(body?.email),
        displayName: String(body?.displayName),
        status: 'active',
        roles: (body?.roleCodes as string[]) ?? [],
        authVersion: '1',
        version: 1,
        isProtected: false,
        createdAt: '2026-12-24T03:00:00Z',
      };
      users = [...users, created];
      return Response.json({ user: created }, { status: 201 });
    }
    if (url === `/api/system/users/${USER_R.id}` && method === 'PATCH') {
      const updated = { ...USER_R, displayName: String(body?.displayName), version: 2 };
      users = users.map(item => (item.id === USER_R.id ? updated : item));
      return Response.json({ user: updated });
    }
    if (url === `/api/system/users/${USER_R.id}/roles` && method === 'PUT') {
      const updated = { ...users.find(u => u.id === USER_R.id)!, roles: (body?.roleCodes as string[]) ?? [], version: 3, authVersion: '2' };
      users = users.map(item => (item.id === USER_R.id ? updated : item));
      return Response.json({ user: updated });
    }
    if (url === `/api/system/users/${USER_R.id}/reset-password` && method === 'POST') {
      const updated = { ...users.find(u => u.id === USER_R.id)!, version: 4, authVersion: '3' };
      users = users.map(item => (item.id === USER_R.id ? updated : item));
      return Response.json({ user: updated });
    }
    if (url === `/api/system/users/${USER_R.id}/status` && method === 'POST') {
      const updated = { ...users.find(u => u.id === USER_R.id)!, status: body?.status as 'active' | 'disabled', version: 5, authVersion: '4' };
      users = users.map(item => (item.id === USER_R.id ? updated : item));
      return Response.json({ user: updated });
    }
    throw new Error(`Unhandled ${method} ${url}`);
  };

  render(<App />);
  await screen.findByText('只读小李');

  // Protected S1 row buttons are disabled for ordinary admin, and no 特权变更 button exists
  const s1Row = screen.getByText('超管一号').closest('tr')!;
  assert.equal(within(s1Row).queryByRole('button', { name: '特权变更' }), null);
  assert.equal(within(s1Row).getByRole('button', { name: '编辑资料' }).hasAttribute('disabled'), true);
  assert.equal(within(s1Row).getByRole('button', { name: '重置密码' }).hasAttribute('disabled'), true);
  assert.equal(within(s1Row).getByRole('button', { name: '停用' }).hasAttribute('disabled'), true);

  // Search & filter
  await user.type(screen.getByLabelText('关键词'), 'reader');
  await user.selectOptions(screen.getByLabelText('角色'), 'viewer');
  await user.selectOptions(screen.getByLabelText('状态'), 'active');
  await user.click(screen.getByRole('button', { name: '查询' }));
  assert.ok(listUrls.some(u => u.includes('query=reader') && u.includes('roleCode=viewer') && u.includes('status=active')));

  // Create user (reserved roles must not be offered as checkboxes)
  await user.click(screen.getByRole('button', { name: '新建用户' }));
  const createDialog = screen.getByRole('dialog');
  assert.equal(within(createDialog).queryByLabelText('超级管理员'), null);
  assert.equal(within(createDialog).queryByLabelText('既有管理员'), null);
  await user.type(within(createDialog).getByLabelText(/邮箱/), 'newbie@example.test');
  await user.type(within(createDialog).getByLabelText(/显示名称/), '新同事');
  await user.type(within(createDialog).getByLabelText(/^初始密码/), 'ValidPass123456!');
  await user.click(within(createDialog).getByLabelText('只读人员'));
  await user.click(within(createDialog).getByRole('button', { name: '确认创建' }));
  await screen.findByText('新同事');
  assert.deepEqual(writes[0], {
    url: '/api/system/users',
    method: 'POST',
    csrf: 'csrf-a',
    body: {
      email: 'newbie@example.test',
      displayName: '新同事',
      password: 'ValidPass123456!',
      roleCodes: ['viewer'],
    },
  });

  // Edit profile strictly sends displayName + expectedVersion only
  const rRow = screen.getByText('只读小李').closest('tr')!;
  await user.click(within(rRow).getByRole('button', { name: '编辑资料' }));
  const editDialog = screen.getByRole('dialog');
  const nameInput = within(editDialog).getByLabelText(/显示名称/);
  await user.clear(nameInput);
  await user.type(nameInput, '小李更新');
  await user.click(within(editDialog).getByRole('button', { name: '保存资料' }));
  await screen.findByText('小李更新');
  assert.deepEqual(writes[1]?.body, { displayName: '小李更新', expectedVersion: 1 });

  // Assign ordinary roles with impact preview
  const rRow2 = screen.getByText('小李更新').closest('tr')!;
  await user.click(within(rRow2).getByRole('button', { name: '分配角色' }));
  const roleDialog = screen.getByRole('dialog');
  await user.click(within(roleDialog).getByLabelText('业务人员'));
  assert.match(roleDialog.textContent ?? '', /新增：业务人员/);
  await user.click(within(roleDialog).getByRole('button', { name: '确认分配' }));
  await screen.findByText(/旧会话将失效/);
  assert.equal(writes[2]?.method, 'PUT');
  assert.deepEqual(writes[2]?.body, { roleCodes: ['viewer', 'operator'], expectedVersion: 2 });

  // Reset password
  const rRow3 = screen.getByText('小李更新').closest('tr')!;
  await user.click(within(rRow3).getByRole('button', { name: '重置密码' }));
  const resetDialog = screen.getByRole('dialog');
  await user.type(within(resetDialog).getByLabelText(/^新密码/), 'ResetPass123456!');
  await user.type(within(resetDialog).getByLabelText(/^确认新密码/), 'ResetPass123456!');
  await user.click(within(resetDialog).getByRole('button', { name: '确认重置密码' }));
  await screen.findByText(/原密码与旧会话已失效/);
  assert.deepEqual(writes[3]?.body, { newPassword: 'ResetPass123456!', expectedVersion: 3 });

  // Disable user
  const rRow4 = screen.getByText('小李更新').closest('tr')!;
  await user.click(within(rRow4).getByRole('button', { name: '停用' }));
  const statusDialog = screen.getByRole('dialog');
  await user.click(within(statusDialog).getByRole('button', { name: '确认停用' }));
  await screen.findByText(/已停用账号「小李更新」/);
  assert.deepEqual(writes[4]?.body, { status: 'disabled', expectedVersion: 4 });
});

test('A02: super_admin privileged role confirmation verifies reauth password without logout on failure, surfaces 412 last super_admin guard, and submits reauth token', async () => {
  const user = userEvent.setup();
  let users: AdminUser[] = [USER_S1, USER_A];
  const writes: RecordedRequest[] = [];
  let reauthAttempts = 0;

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    if (url === '/api/session') {
      return Response.json({
        valid: true,
        userId: USER_S1.id,
        workspaceId: 'default',
        roles: ['super_admin'],
        permissions: [
          'sys:super_admin:manage',
          'sys:user:read',
          'sys:user:write',
          'sys:user:assign_role',
          'sys:user:reset_password',
          'sys:role:read',
        ],
        csrfToken: 'csrf-s1',
      });
    }
    if (url === '/api/resources') return Response.json({ resources: [] });
    if (url === '/api/system/roles') return Response.json({ roles: ROLES });
    if (url.startsWith('/api/system/users') && method === 'GET') {
      return Response.json({ users, total: users.length });
    }
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    writes.push({ url, method, body, csrf: headers.get('X-CSRF-Token') });

    if (url === '/api/system/reauth' && method === 'POST') {
      reauthAttempts++;
      if (body?.password !== 'SuperSecret123!') {
        return Response.json(
          { code: 'UNAUTHENTICATED', message: '登录失败或会话已失效' },
          { status: 401, headers: { 'X-Request-Id': 'req-bad-pw' } },
        );
      }
      return Response.json({ reauthToken: 'one-time-reauth-token-99999', expiresAt: '2026-12-24T16:00:00Z' });
    }
    if (url === `/api/system/users/${USER_A.id}/privileged-roles` && method === 'POST') {
      if (body?.operation === 'revoke') {
        return Response.json(
          { code: 'LAST_SUPER_ADMIN', message: '系统必须至少保留一名启用且可登录的超级管理员' },
          { status: 412, headers: { 'X-Request-Id': 'req-a02-412' } },
        );
      }
      const promoted: AdminUser = {
        ...USER_A,
        roles: [...USER_A.roles, 'super_admin'],
        isProtected: true,
        version: 2,
        authVersion: '2',
      };
      users = users.map(u => (u.id === USER_A.id ? promoted : u));
      return Response.json({ user: promoted });
    }
    throw new Error(`Unhandled ${method} ${url}`);
  };

  render(<App />);
  await screen.findByText('普通管理甲');

  // Last active super_admin (S1) cannot be disabled or self-privileged
  const s1Row = screen.getByText('超管一号').closest('tr')!;
  assert.equal(within(s1Row).getByRole('button', { name: '停用' }).hasAttribute('disabled'), true);
  assert.equal(within(s1Row).queryByRole('button', { name: '特权变更' }), null);

  // Open privileged role change dialog for USER_A
  const aRow = screen.getByText('普通管理甲').closest('tr')!;
  await user.click(within(aRow).getByRole('button', { name: '特权变更' }));
  const dialog = screen.getByRole('dialog');
  assert.match(dialog.textContent ?? '', /授予「超级管理员」/);
  assert.match(dialog.textContent ?? '', /变更前：业务人员/);
  assert.match(dialog.textContent ?? '', /变更后：业务人员、超级管理员/);

  // Wrong reauth password must NOT log out the operator; shows inline error with requestId
  await user.type(within(dialog).getByLabelText(/变更原因/), '新增备份超管');
  await user.type(within(dialog).getByLabelText(/当前超级管理员密码/), 'WrongPass123!');
  await user.click(within(dialog).getByRole('button', { name: '验证并确认授予' }));
  assert.match((await within(dialog).findByRole('alert')).textContent ?? '', /当前账号密码验证失败.*req-bad-pw/);
  assert.equal(reauthAttempts, 1);

  // Correct reauth password succeeds and sends reauthToken to /privileged-roles
  const pwInput = within(dialog).getByLabelText(/当前超级管理员密码/);
  await user.clear(pwInput);
  await user.type(pwInput, 'SuperSecret123!');
  await user.click(within(dialog).getByRole('button', { name: '验证并确认授予' }));
  await screen.findByText(/已完成「普通管理甲」的特权身份变更/);

  assert.deepEqual(writes[1], {
    url: '/api/system/reauth',
    method: 'POST',
    csrf: 'csrf-s1',
    body: {
      password: 'SuperSecret123!',
      action: 'change_privileged_role',
      targetUserId: USER_A.id,
      expectedVersion: 1,
    },
  });
  assert.deepEqual(writes[2], {
    url: `/api/system/users/${USER_A.id}/privileged-roles`,
    method: 'POST',
    csrf: 'csrf-s1',
    body: {
      roleCode: 'super_admin',
      operation: 'grant',
      expectedVersion: 1,
      reauthToken: 'one-time-reauth-token-99999',
      reason: '新增备份超管',
    },
  });

  // Server-side 412 LAST_SUPER_ADMIN surfaced cleanly during revoke race
  const promotedRow = screen.getByText('普通管理甲').closest('tr')!;
  await user.click(within(promotedRow).getByRole('button', { name: '特权变更' }));
  const revokeDialog = screen.getByRole('dialog');
  assert.match(revokeDialog.textContent ?? '', /撤销「超级管理员」/);
  await user.type(within(revokeDialog).getByLabelText(/变更原因/), '测试并发回退');
  await user.type(within(revokeDialog).getByLabelText(/当前超级管理员密码/), 'SuperSecret123!');
  await user.click(within(revokeDialog).getByRole('button', { name: '验证并确认撤销' }));
  assert.match((await within(revokeDialog).findByRole('alert')).textContent ?? '', /至少保留一名启用且可登录的超级管理员.*req-a02-412/);
});
