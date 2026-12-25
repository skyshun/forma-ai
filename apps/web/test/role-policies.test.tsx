import './dom.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.js';
import type {
  AdminRole,
  AiCapability,
  PermissionItem,
  RolePoliciesResponse,
} from '../src/system/adminApi.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  window.history.replaceState(null, '', '/');
});

const CATALOG_PERMISSIONS: PermissionItem[] = [
  { code: 'sys:role:read', label: '查看角色与权限目录', category: 'system_admin', resource: '', reservedOnly: false, delegatable: false },
  { code: 'sys:policy:manage', label: '字段与行策略管理', category: 'system_admin', resource: '', reservedOnly: false, delegatable: false },
  { code: 'app:suppliers:read', label: '供应商 · 查看列表与详情', category: 'resource', resource: 'suppliers', reservedOnly: false, delegatable: true },
];

const CATALOG_AI: AiCapability[] = [
  {
    capabilityId: 'system.policies',
    label: '字段与行数据策略',
    category: 'system_admin',
    resource: '',
    actionId: '',
    revision: 0,
    businessSummary: '人工配置字段读写、脱敏与行级范围，严禁 AI 修改。',
    aiMode: 'guide_only',
    requiredPermissions: ['sys:policy:manage'],
    delegationScope: '',
    dataScopeSummary: '仅限管理员配置',
    denialMessage: '请前往系统管理人工配置',
  },
];

const ROLE_SUPER: AdminRole = {
  id: '11111111-1111-4111-8111-111111111111',
  workspaceId: 'default',
  code: 'super_admin',
  name: '超级管理员',
  permissions: ['sys:super_admin:manage', 'sys:role:read', 'sys:policy:manage'],
  isReserved: true,
  isProtected: true,
  memberCount: 1,
  version: 1,
};

const ROLE_VIEWER: AdminRole = {
  id: '22222222-2222-4222-8222-222222222222',
  workspaceId: 'default',
  code: 'viewer',
  name: '只读人员',
  permissions: ['app:suppliers:read'],
  isReserved: false,
  isProtected: false,
  memberCount: 3,
  version: 2,
};

function makePoliciesPayload(role: AdminRole, overrides?: Partial<RolePoliciesResponse>): RolePoliciesResponse {
  return {
    role,
    resources: [
      {
        resource: 'suppliers',
        displayName: '供应商管理',
        revision: 2,
        fields: [
          { name: 'id', label: 'ID', type: 'text', permissionKey: '', systemManaged: true, deprecated: false, enumValues: [] },
          { name: 'name', label: '名称', type: 'text', permissionKey: '', systemManaged: false, deprecated: false, enumValues: [] },
          { name: 'phone', label: '手机号', type: 'text', permissionKey: 'suppliers.phone', systemManaged: false, deprecated: false, enumValues: [] },
          { name: 'owner_id', label: '负责人', type: 'text', permissionKey: '', systemManaged: false, deprecated: false, enumValues: [] },
          { name: 'region', label: '区域', type: 'enum', permissionKey: '', systemManaged: false, deprecated: false, enumValues: ['east', 'north', 'west'] },
        ],
      },
    ],
    fieldPolicies: [
      { resource: 'suppliers', fieldName: 'phone', canRead: true, canWrite: false, maskStrategy: 'phone' },
    ],
    rowPolicies: [
      { resource: 'suppliers', fieldName: 'owner_id', operator: 'eq', values: ['$current_user_id'] },
    ],
    supportedOperators: ['eq', 'neq', 'in'],
    supportedMaskStrategies: ['none', 'phone', 'email', 'last4', 'full'],
    supportedVariables: ['$current_user_id', '$current_workspace_id'],
    ...overrides,
  };
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('M5-09 edits field read/write/masking and structured row policies (eq/in + dynamic variables) with diff preview and optimistic locking', async () => {
  const user = userEvent.setup();
  let roles: AdminRole[] = [ROLE_SUPER, ROLE_VIEWER];
  let viewerPolicy = makePoliciesPayload(ROLE_VIEWER);
  const putBodies: Record<string, unknown>[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.endsWith('/api/session')) {
      return jsonResponse({
        valid: true,
        userId: 'u-s1', workspaceId: 'default', roles: ['super_admin'],
        permissions: ['sys:super_admin:manage', 'sys:role:read', 'sys:role:write', 'sys:policy:manage'],
        csrfToken: 'csrf-1',
      });
    }
    if (url.endsWith('/api/resources')) return jsonResponse({ resources: [] });
    if (url.endsWith('/api/system/roles')) return jsonResponse({ roles });
    if (url.endsWith('/api/system/permissions')) {
      return jsonResponse({ permissions: CATALOG_PERMISSIONS, aiCapabilities: CATALOG_AI });
    }
    if (url.endsWith(`/api/system/roles/${ROLE_SUPER.id}/policies`) && method === 'GET') {
      return jsonResponse(makePoliciesPayload(ROLE_SUPER, { fieldPolicies: [], rowPolicies: [] }));
    }
    if (url.endsWith(`/api/system/roles/${ROLE_VIEWER.id}/policies`) && method === 'GET') {
      return jsonResponse(viewerPolicy);
    }
    if (url.endsWith(`/api/system/roles/${ROLE_VIEWER.id}/policies`) && method === 'PUT') {
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      putBodies.push(parsedBody);
      const updatedRole = { ...ROLE_VIEWER, version: ROLE_VIEWER.version + 1 };
      roles = [ROLE_SUPER, updatedRole];
      viewerPolicy = {
        ...viewerPolicy,
        role: updatedRole,
        fieldPolicies: (parsedBody.fieldPolicies as RolePoliciesResponse['fieldPolicies']).map(fp => ({
          ...fp, resource: 'suppliers',
        })),
        rowPolicies: (parsedBody.rowPolicies as RolePoliciesResponse['rowPolicies']).map(rp => ({
          ...rp, resource: 'suppliers',
        })),
      };
      return jsonResponse({
        role: updatedRole,
        fieldPolicies: viewerPolicy.fieldPolicies,
        rowPolicies: viewerPolicy.rowPolicies,
      });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  window.history.replaceState(null, '', '/system/roles');
  render(<App />);

  // Select ordinary role `viewer` and switch to Data Policy tab.
  const viewerBtn = await screen.findByRole('button', { name: /只读人员/ });
  await user.click(viewerBtn);

  const policyTab = screen.getByRole('tab', { name: '字段与行数据策略' });
  await user.click(policyTab);

  // Verify existing field mask policy & dynamic variable row policy loaded.
  const phoneMask = await screen.findByLabelText('手机号 脱敏策略') as HTMLSelectElement;
  assert.equal(phoneMask.value, 'phone');
  assert.ok(screen.getByText('禁止筛选/排序/聚合'));
  const idWrite = screen.getByLabelText('ID 允许写入') as HTMLInputElement;
  assert.equal(idWrite.disabled, true);

  // Change phone mask strategy to `last4` and hide `name` write permission.
  await user.selectOptions(phoneMask, 'last4');
  await user.click(screen.getByLabelText('名称 允许写入'));

  // Add a second row rule: `region in [east, north]`.
  await user.click(screen.getByRole('button', { name: /新增行范围规则/ }));
  const rule2Field = screen.getByLabelText('行规则 2 字段');
  await user.selectOptions(rule2Field, 'region');
  const rule2Op = screen.getByLabelText('行规则 2 运算符');
  await user.selectOptions(rule2Op, 'in');
  const rule2EnumSelect = screen.getByLabelText('行规则 2 添加枚举值');
  await user.selectOptions(rule2EnumSelect, 'north');
  await user.click(screen.getByRole('button', { name: '添加值' }));

  // Diff preview appears with current role version v2.
  const diffBar = screen.getByLabelText('数据策略变更差异预览');
  assert.ok(within(diffBar).getByText(/v2/));
  assert.ok(within(diffBar).getByText(/1 条 →/));

  await user.click(within(diffBar).getByRole('button', { name: '保存数据策略' }));

  await screen.findByText(/已保存角色「只读人员」对「供应商管理」的字段与行策略（v3）/);
  const lastPutBody = putBodies[0];
  assert.ok(lastPutBody);
  assert.equal(lastPutBody.resource, 'suppliers');
  assert.equal(lastPutBody.expectedVersion, 2);
  const sentFields = lastPutBody.fieldPolicies as Array<{ fieldName: string; maskStrategy: string; canWrite: boolean }>;
  assert.equal(sentFields.find(f => f.fieldName === 'phone')?.maskStrategy, 'last4');
  assert.equal(sentFields.find(f => f.fieldName === 'name')?.canWrite, false);
  const sentRows = lastPutBody.rowPolicies as Array<{ fieldName: string; operator: string; values: unknown[] }>;
  assert.deepEqual(sentRows[0], { fieldName: 'owner_id', operator: 'eq', values: ['$current_user_id'] });
  assert.deepEqual(sentRows[1], { fieldName: 'region', operator: 'in', values: ['east', 'north'] });
});

test('M5-09 enforces read-only mode on reserved roles and when operator lacks sys:policy:manage', async () => {
  const user = userEvent.setup();
  let putCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.endsWith('/api/session')) {
      return jsonResponse({
        valid: true,
        userId: 'u-ro', workspaceId: 'default', roles: ['role_auditor'],
        permissions: ['sys:role:read'], // No sys:policy:manage
        csrfToken: 'csrf-2',
      });
    }
    if (url.endsWith('/api/resources')) return jsonResponse({ resources: [] });
    if (url.endsWith('/api/system/roles')) return jsonResponse({ roles: [ROLE_SUPER, ROLE_VIEWER] });
    if (url.endsWith('/api/system/permissions')) {
      return jsonResponse({ permissions: CATALOG_PERMISSIONS, aiCapabilities: CATALOG_AI });
    }
    if (url.includes('/policies') && method === 'GET') {
      return jsonResponse(makePoliciesPayload(ROLE_VIEWER));
    }
    if (method === 'PUT') {
      putCalls += 1;
      return jsonResponse({}, 403);
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  window.history.replaceState(null, '', '/system/roles');
  render(<App />);

  await user.click(await screen.findByRole('button', { name: /只读人员/ }));
  await user.click(screen.getByRole('tab', { name: '字段与行数据策略' }));

  await screen.findByText(/编辑字段与行数据策略需要“字段与行策略管理（sys:policy:manage）”权限/);
  assert.equal((screen.getByLabelText('手机号 脱敏策略') as HTMLSelectElement).disabled, true);
  assert.equal(screen.queryByRole('button', { name: /新增行范围规则/ }), null);
  assert.equal(putCalls, 0);
});
