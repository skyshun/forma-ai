import './dom.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.js';
import type { AdminRole, AdminUser, EffectivePermissionsResponse } from '../src/system/adminApi.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  window.history.replaceState(null, '', '/');
});

const USER_MULTI: AdminUser = {
  id: '33333333-3333-4333-8333-333333333333',
  workspaceId: 'default',
  email: 'multi@example.test',
  displayName: '多角色专员',
  status: 'active',
  roles: ['sales_masked', 'auditor_plain', 'status_guard'],
  authVersion: '2',
  version: 1,
  isProtected: false,
  createdAt: '2026-12-25T00:00:00Z',
};

const ROLES_LIST: AdminRole[] = [
  {
    id: '44444444-4444-4444-8444-444444444444', workspaceId: 'default',
    code: 'sales_masked', name: '脱敏销售', permissions: ['app:suppliers:read', 'app:suppliers:ai_query'],
    isReserved: false, isProtected: false, memberCount: 1, version: 1,
  },
  {
    id: '55555555-5555-4555-8555-555555555555', workspaceId: 'default',
    code: 'auditor_plain', name: '明文稽核', permissions: ['app:suppliers:read', 'app:suppliers:export'],
    isReserved: false, isProtected: false, memberCount: 1, version: 1,
  },
  {
    id: '66666666-6666-4666-8666-666666666666', workspaceId: 'default',
    code: 'status_guard', name: '状态限制附加组', permissions: [],
    isReserved: false, isProtected: false, memberCount: 1, version: 1,
  },
];

const PREVIEW_RESPONSE: EffectivePermissionsResponse = {
  user: USER_MULTI,
  accountActive: true,
  issuedTargetToken: false,
  queriedBusinessRows: false,
  roles: [
    {
      id: ROLES_LIST[0]!.id, code: 'sales_masked', name: '脱敏销售',
      isReserved: false, isProtected: false,
      permissions: ['app:suppliers:read', 'app:suppliers:ai_query'], wildcardPermissions: [],
    },
    {
      id: ROLES_LIST[1]!.id, code: 'auditor_plain', name: '明文稽核',
      isReserved: false, isProtected: false,
      permissions: ['app:suppliers:read', 'app:suppliers:export'], wildcardPermissions: [],
    },
    {
      id: ROLES_LIST[2]!.id, code: 'status_guard', name: '状态限制附加组',
      isReserved: false, isProtected: false,
      permissions: [], wildcardPermissions: [],
    },
  ],
  permissions: [
    {
      code: 'app:suppliers:read', label: '供应商管理 · 查看列表与详情', category: 'resource',
      resource: 'suppliers', sourceRoleCodes: ['auditor_plain', 'sales_masked'],
      viaWildcard: false, wildcardRoleCodes: [],
    },
    {
      code: 'app:suppliers:ai_query', label: '供应商管理 · AI 只读智能问答', category: 'resource',
      resource: 'suppliers', sourceRoleCodes: ['sales_masked'],
      viaWildcard: false, wildcardRoleCodes: [],
    },
  ],
  resources: [
    {
      resource: 'suppliers', displayName: '供应商管理', revision: 2,
      canRead: true, canCreate: false, canUpdate: false, canDelete: false, canExport: true, canAiQuery: true,
      fields: [
        {
          fieldName: 'phone', label: '手机号', type: 'text', permissionKey: 'suppliers.phone', systemManaged: false,
          canRead: true, canWrite: false, canFilterSortAggregate: true,
          effectiveMaskStrategy: 'none', maskResolution: 'unmasked_by_merge',
          explanation: '多角色合并由脱敏变为明文：存在角色配置了脱敏，但叠加了允许不脱敏（none）读取的角色，最终输出明文',
          roleSources: [
            { roleCode: 'sales_masked', canRead: true, canWrite: false, maskStrategy: 'phone' },
            { roleCode: 'auditor_plain', canRead: true, canWrite: false, maskStrategy: 'none' },
          ],
        },
        {
          fieldName: 'internal_note', label: '内部备注', type: 'text', permissionKey: '', systemManaged: false,
          canRead: false, canWrite: false, canFilterSortAggregate: false,
          effectiveMaskStrategy: 'none', maskResolution: 'hidden_by_field_policy',
          explanation: '被角色字段策略设为不可读（隐藏）',
          roleSources: [
            { roleCode: 'sales_masked', canRead: false, canWrite: false, maskStrategy: 'none' },
          ],
        },
      ],
      rowScope: {
        mode: 'restricted',
        summary: '授权角色并集（OR）：sales_masked(owner_id = "$current_user_id") OR auditor_plain(region = "east")；且同时满足 附加限制角色交集（AND）：status_guard(status != "churned")',
        unrestrictedByRoles: [],
        grantingGroups: [
          {
            roleCode: 'sales_masked', kind: 'granting',
            rules: [{ fieldName: 'owner_id', operator: 'eq', values: ['$current_user_id'], resolvedValues: [USER_MULTI.id] }],
          },
          {
            roleCode: 'auditor_plain', kind: 'granting',
            rules: [{ fieldName: 'region', operator: 'eq', values: ['east'], resolvedValues: ['east'] }],
          },
        ],
        restrictionGroups: [
          {
            roleCode: 'status_guard', kind: 'restriction',
            rules: [{ fieldName: 'status', operator: 'neq', values: ['churned'], resolvedValues: ['churned'] }],
          },
        ],
      },
    },
  ],
  aiCapabilities: [
    {
      capabilityId: 'app.suppliers.query', label: '供应商管理 · AI 只读问答', category: 'business',
      resource: 'suppliers', actionId: 'list', aiMode: 'read_query', delegationScope: 'query',
      allowed: true, requiredPermissions: ['app:suppliers:read', 'app:suppliers:ai_query'],
      missingPermissions: [], sourceRoleCodes: ['sales_masked'],
      dataScopeSummary: '多角色合并变为明文：phone｜隐藏字段：internal_note',
      reason: '已通过权限合并校验，运行时经 query 委托受控执行',
    },
    {
      capabilityId: 'app.suppliers.propose', label: '供应商管理 · 结构变更提案', category: 'business',
      resource: 'suppliers', actionId: 'propose', aiMode: 'business_proposal', delegationScope: 'generate',
      allowed: false, requiredPermissions: ['sys:schema:propose'],
      missingPermissions: ['sys:schema:propose'], sourceRoleCodes: [],
      dataScopeSummary: '仅基于授权元数据生成待人工审批提案',
      reason: '缺少必需权限：sys:schema:propose',
    },
    {
      capabilityId: 'system.effective_permissions', label: '实际权限预览', category: 'system_admin',
      resource: '', actionId: '', aiMode: 'guide_only', delegationScope: '',
      allowed: false, requiredPermissions: ['sys:user:read', 'sys:role:read'],
      missingPermissions: ['sys:user:read', 'sys:role:read'], sourceRoleCodes: [],
      dataScopeSummary: '仅限管理员只读查看',
      reason: '平台管理能力强制为仅引导（guide_only），AI 永远不能代为执行',
    },
  ],
};

test('M5-10 displays multi-role permission sources, mask-to-plaintext merge change, row scope, and AI executable actions without issuing tokens', async () => {
  const user = userEvent.setup();
  let previewCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/session')) {
      return Response.json({
        valid: true,
        userId: 'u-s1', workspaceId: 'default', roles: ['super_admin'],
        permissions: ['sys:super_admin:manage', 'sys:user:read', 'sys:role:read', 'sys:policy:manage'],
        csrfToken: 'csrf-m510',
      });
    }
    if (url.endsWith('/api/resources')) return Response.json({ resources: [] });
    if (url.startsWith('/api/system/users?')) return Response.json({ users: [USER_MULTI], total: 1 });
    if (url.endsWith('/api/system/roles')) return Response.json({ roles: ROLES_LIST });
    if (url.endsWith(`/api/system/users/${USER_MULTI.id}/effective-permissions`)) {
      previewCalls += 1;
      return Response.json(PREVIEW_RESPONSE);
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  window.history.replaceState(null, '', '/system/users');
  render(<App />);

  const previewBtn = await screen.findByRole('button', { name: '权限预览' });
  await user.click(previewBtn);

  const dialog = await screen.findByRole('dialog');
  assert.equal(previewCalls, 1);
  assert.ok(within(dialog).getByText(/不签发目标用户令牌/));
  assert.ok(within(dialog).getByText(/不读取任何真实业务数据行/));
  assert.ok(within(dialog).getByText(/issuedTargetToken=false · queriedBusinessRows=false/));

  // Tab 1: Permission sources
  assert.ok(within(dialog).getByText('app:suppliers:read'));
  assert.ok(within(dialog).getAllByText('脱敏销售').length >= 2);
  assert.ok(within(dialog).getAllByText('明文稽核').length >= 2);

  // Tab 2: Field masking change & row scope
  await user.click(within(dialog).getByRole('tab', { name: /明文\/脱敏变化与行范围/ }));
  assert.ok(within(dialog).getByText('多角色合并变为明文'));
  assert.ok(within(dialog).getByText('字段策略隐藏'));
  assert.ok(within(dialog).getByText(/sales_masked: 读=Y 写=N 脱敏=phone/));
  assert.ok(within(dialog).getByText(/auditor_plain: 读=Y 写=N 脱敏=none/));
  assert.ok(within(dialog).getByText(new RegExp(`解析为.*${USER_MULTI.id}`)));
  assert.ok(within(dialog).getByText(/附加限制角色组（AND）/));

  // Tab 3: AI executable actions
  await user.click(within(dialog).getByRole('tab', { name: /AI 可用动作/ }));
  assert.ok(within(dialog).getByText('供应商管理 · AI 只读问答'));
  assert.ok(within(dialog).getByText('AI 可执行'));
  assert.ok(within(dialog).getByText('缺少必需权限：sys:schema:propose'));
  assert.ok(within(dialog).getByText('仅人工引导'));
});

test('M5-10 hides preview button when operator only holds sys:user:read without sys:role:read or sys:policy:manage', async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/session')) {
      return Response.json({
        valid: true,
        userId: 'u-only', workspaceId: 'default', roles: ['user_reader'],
        permissions: ['sys:user:read'],
        csrfToken: 'csrf-uo',
      });
    }
    if (url.endsWith('/api/resources')) return Response.json({ resources: [] });
    if (url.startsWith('/api/system/users?')) return Response.json({ users: [USER_MULTI], total: 1 });
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  window.history.replaceState(null, '', '/system/users');
  render(<App />);

  await screen.findByText('多角色专员');
  assert.equal(screen.queryByRole('button', { name: '权限预览' }), null);
});
