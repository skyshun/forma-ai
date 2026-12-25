import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  AiCapabilityDeclarationSchema,
  AssignableCustomPermissionSchema,
  AssignUserRolesInput,
  ChangePrivilegedRoleInput,
  CreateRoleInput,
  CreateUserInput,
  MigrationPreflightReportSchema,
  PermissionCodeSchema,
  ReplaceRolePoliciesInput,
  UpdateUserProfileInput,
} from '../src/index.js';

const fixturePath = resolve(process.cwd(), '../../contracts/fixtures/m5_permissions.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));

test('M5 permission code whitelist accepts frozen codes and rejects invalid/wildcard custom grants', () => {
  for (const code of fixture.validPermissionCodes) {
    assert.equal(PermissionCodeSchema.safeParse(code).success, true, `expected valid: ${code}`);
  }
  for (const code of fixture.invalidPermissionCodes) {
    assert.equal(PermissionCodeSchema.safeParse(code).success, false, `expected invalid: ${code}`);
  }
  for (const code of fixture.forbiddenCustomRolePermissions) {
    assert.equal(
      AssignableCustomPermissionSchema.safeParse(code).success,
      false,
      `expected forbidden for custom role: ${code}`,
    );
  }
});

test('M5 user profile update strictly forbids smuggling roles, status, permissions, or password', () => {
  assert.equal(
    UpdateUserProfileInput.safeParse({ displayName: '张三', expectedVersion: 2 }).success,
    true,
  );
  for (const extra of [
    { roles: ['super_admin'] },
    { roleCodes: ['super_admin'] },
    { status: 'disabled' },
    { permissions: ['sys:super_admin:manage'] },
    { password: 'new-secret-password' },
  ]) {
    assert.equal(
      UpdateUserProfileInput.safeParse({ displayName: '张三', expectedVersion: 2, ...extra }).success,
      false,
      `profile update must reject ${JSON.stringify(extra)}`,
    );
  }
});

test('M5 role assignment and role creation isolate reserved platform roles', () => {
  assert.equal(
    CreateUserInput.safeParse({
      email: 'ops@example.test',
      displayName: '运营人员',
      password: 'correct-horse-battery',
      roleCodes: ['operator'],
    }).success,
    true,
  );
  assert.equal(
    CreateUserInput.safeParse({
      email: 'ops@example.test',
      displayName: '运营人员',
      password: 'correct-horse-battery',
      roleCodes: ['super_admin'],
    }).success,
    false,
  );
  assert.equal(
    AssignUserRolesInput.safeParse({ roleCodes: ['super_admin'], expectedVersion: 1 }).success,
    false,
  );
  assert.equal(
    ChangePrivilegedRoleInput.safeParse({
      roleCode: 'super_admin',
      operation: 'grant',
      expectedVersion: 1,
      reauthToken: 'reauth-token-1234567890',
      reason: '指定备用超级管理员',
    }).success,
    true,
  );
  assert.equal(
    CreateRoleInput.safeParse({
      code: 'super_admin',
      name: '伪造超管',
      permissions: ['app:suppliers:read'],
    }).success,
    false,
  );
  assert.equal(
    CreateRoleInput.safeParse({
      code: 'supplier_reader',
      name: '供应商只读',
      permissions: ['app:suppliers:read', 'app:suppliers:ai_query'],
    }).success,
    true,
  );
});

test('M5 AI capability declarations enforce guide_only/forbidden for admin and dual grants for read_query', () => {
  for (const cap of fixture.validCapabilities) {
    assert.equal(
      AiCapabilityDeclarationSchema.safeParse(cap).success,
      true,
      `expected valid capability: ${cap.capabilityId}`,
    );
  }
  for (const cap of fixture.invalidCapabilities) {
    assert.equal(
      AiCapabilityDeclarationSchema.safeParse(cap).success,
      false,
      `expected invalid capability: ${cap.capabilityId}`,
    );
  }
});

test('M5 migration preflight report sample matches frozen schema', () => {
  const parsed = MigrationPreflightReportSchema.safeParse(fixture.samplePreflightBlocked);
  assert.equal(parsed.success, true);
});

test('M5-09 ReplaceRolePoliciesInput accepts structured policies and rejects raw SQL, unknown variables, or invalid operators', () => {
  assert.equal(
    ReplaceRolePoliciesInput.safeParse({
      resource: 'suppliers',
      fieldPolicies: [
        { fieldName: 'phone', canRead: true, canWrite: false, maskStrategy: 'phone' },
        { fieldName: 'internal_note', canRead: false, canWrite: false, maskStrategy: 'none' },
      ],
      rowPolicies: [
        { fieldName: 'owner_id', operator: 'eq', values: ['$current_user_id'] },
        { fieldName: 'region', operator: 'in', values: ['east', 'north'] },
      ],
      expectedVersion: 1,
    }).success,
    true,
  );

  // Reject raw SQL / unknown keys (strict object)
  assert.equal(
    ReplaceRolePoliciesInput.safeParse({
      resource: 'suppliers',
      fieldPolicies: [],
      rowPolicies: [{ fieldName: 'owner_id', operator: 'eq', values: ['u1'], sql: '1=1' }],
      expectedVersion: 1,
    }).success,
    false,
  );
  assert.equal(
    ReplaceRolePoliciesInput.safeParse({
      resource: 'suppliers',
      fieldPolicies: [],
      rowPolicies: [],
      where: '1=1',
      expectedVersion: 1,
    }).success,
    false,
  );
  // Reject unsupported dynamic variables
  assert.equal(
    ReplaceRolePoliciesInput.safeParse({
      resource: 'suppliers',
      fieldPolicies: [],
      rowPolicies: [{ fieldName: 'owner_id', operator: 'eq', values: ['$admin_bypass'] }],
      expectedVersion: 1,
    }).success,
    false,
  );
  // Reject unsupported operator
  assert.equal(
    ReplaceRolePoliciesInput.safeParse({
      resource: 'suppliers',
      fieldPolicies: [],
      rowPolicies: [{ fieldName: 'owner_id', operator: 'like', values: ['%'] }],
      expectedVersion: 1,
    }).success,
    false,
  );
  // Reject eq with multiple values
  assert.equal(
    ReplaceRolePoliciesInput.safeParse({
      resource: 'suppliers',
      fieldPolicies: [],
      rowPolicies: [{ fieldName: 'region', operator: 'eq', values: ['east', 'west'] }],
      expectedVersion: 1,
    }).success,
    false,
  );
  // Reject duplicate fieldName
  assert.equal(
    ReplaceRolePoliciesInput.safeParse({
      resource: 'suppliers',
      fieldPolicies: [
        { fieldName: 'phone', canRead: true, canWrite: false, maskStrategy: 'phone' },
        { fieldName: 'phone', canRead: true, canWrite: true, maskStrategy: 'none' },
      ],
      rowPolicies: [],
      expectedVersion: 1,
    }).success,
    false,
  );
});
