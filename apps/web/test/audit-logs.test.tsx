import './dom.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.js';
import type { AuditLogEntry } from '../src/system/adminApi.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  window.history.replaceState(null, '', '/');
});

const AUDIT_ITEMS: AuditLogEntry[] = [
  {
    id: 102,
    workspaceId: 'default',
    actorId: '11111111-1111-4111-8111-111111111111',
    actorEmail: 's1@example.test',
    actorDisplayName: '超管一号',
    actorRoles: ['super_admin'],
    action: 'admin_role_updated',
    resource: 'sys_roles',
    targetId: '22222222-2222-4222-8222-222222222222',
    requestId: 'req-diff-102',
    metadata: {
      result: 'OK',
      service: 'bff',
      code: 'custom_ops',
      beforePermissions: ['app:suppliers:read', 'app:suppliers:delete'],
      afterPermissions: ['app:suppliers:read', 'app:suppliers:ai_query'],
      version: 2,
    },
    createdAt: '2026-12-25T01:10:00Z',
  },
  {
    id: 101,
    workspaceId: 'default',
    actorId: '33333333-3333-4333-8333-333333333333',
    actorEmail: 'viewer@example.test',
    actorDisplayName: '只读成员',
    actorRoles: ['viewer'],
    action: 'ListUsers',
    resource: 'sys_users',
    targetId: '',
    requestId: 'req-deny-101',
    metadata: {
      result: 'PermissionDenied',
      service: 'bff',
      reason: '缺少 sys:user:read 权限',
    },
    createdAt: '2026-12-25T01:05:00Z',
  },
];

test('M5-11 filters read-only audit logs by actor, role, result, requestId, and inspects before/after permission diff and failure reason', async () => {
  const user = userEvent.setup();
  const auditRequests: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/session')) {
      return Response.json({
        valid: true,
        userId: 'u-auditor', workspaceId: 'default', roles: ['auditor'],
        permissions: ['sys:audit:read'], // Pure read-only auditor with 0 business resources!
        csrfToken: 'csrf-audit',
      });
    }
    if (url.endsWith('/api/resources')) return Response.json({ resources: [] });
    if (url.startsWith('/api/system/audit-logs?')) {
      auditRequests.push(url);
      const parsed = new URL(url, 'http://localhost');
      const reqId = parsed.searchParams.get('requestId');
      const result = parsed.searchParams.get('result');
      let filtered = AUDIT_ITEMS;
      if (reqId) filtered = filtered.filter(i => i.requestId === reqId);
      if (result === 'PermissionDenied') filtered = filtered.filter(i => i.metadata.result === 'PermissionDenied');
      return Response.json({ items: filtered, total: filtered.length });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  window.history.replaceState(null, '', '/system/audit-logs');
  render(<App />);

  // Pure auditor lands directly on AuditLogsPage with immutability notice & zero edit/delete controls.
  await screen.findByText(/不可篡改只读审计/);
  await screen.findByText('req-diff-102');
  assert.equal(screen.queryByRole('button', { name: /删除|编辑|修改/ }), null);

  // Open detail dialog for role permission update -> inspect before/after permission diff.
  const detailButtons = screen.getAllByRole('button', { name: /查看详情/ });
  await user.click(detailButtons[0]!);
  const dialog = await screen.findByRole('dialog');
  assert.ok(within(dialog).getByText('授权前后差异追踪'));
  assert.ok(within(dialog).getByText('+ app:suppliers:ai_query'));
  assert.ok(within(dialog).getByText('- app:suppliers:delete'));
  assert.ok(within(dialog).getByText(/只读记录，禁止任何角色修改或删除/));
  await user.click(within(dialog).getByRole('button', { name: '关闭' }));

  // Filter by actor + role + result = PermissionDenied.
  await user.type(screen.getByLabelText(/人员/), 'viewer@example.test');
  await user.selectOptions(screen.getByLabelText('角色'), 'viewer');
  await user.selectOptions(screen.getByLabelText('结果'), 'PermissionDenied');
  await user.click(screen.getByRole('button', { name: '查询' }));

  await screen.findByText('失败原因：缺少 sys:user:read 权限');
  const lastQuery = auditRequests[auditRequests.length - 1] ?? '';
  assert.ok(lastQuery.includes('actorId=viewer%40example.test'));
  assert.ok(lastQuery.includes('roleCode=viewer'));
  assert.ok(lastQuery.includes('result=PermissionDenied'));

  // Open failure record detail -> inspect failure highlight banner.
  await user.click(screen.getByRole('button', { name: /查看详情/ }));
  const failDialog = await screen.findByRole('dialog');
  assert.ok(within(failDialog).getByText(/操作未通过 \/ 失败原因（PermissionDenied）/));
  assert.ok(within(failDialog).getByText('缺少 sys:user:read 权限'));
});

test('M5-11 blocks unauthorized user visiting /system/audit-logs directly with zero audit API calls', async () => {
  let auditHits = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/session')) {
      return Response.json({
        valid: true,
        userId: 'u-viewer', workspaceId: 'default', roles: ['viewer'],
        permissions: ['app:suppliers:read'], // No sys:audit:read
        csrfToken: 'csrf-v',
      });
    }
    if (url.endsWith('/api/resources')) return Response.json({ resources: [] });
    if (url.includes('/api/system/audit-logs')) {
      auditHits += 1;
      return Response.json({}, { status: 403 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  window.history.replaceState(null, '', '/system/audit-logs');
  render(<App />);

  await screen.findByText('无权访问该系统管理页面');
  assert.equal(screen.queryByRole('button', { name: '审计日志' }), null);
  assert.equal(auditHits, 0);
});
