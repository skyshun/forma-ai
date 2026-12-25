import {
  AssignUserRolesInput,
  ChangePrivilegedRoleInput,
  CreateRoleInput,
  CreateUserInput,
  DeleteRoleInput,
  ReplaceRolePoliciesInput,
  ResetUserPasswordInput,
  RoleCodeSchema,
  SafeIdentifierSchema,
  SetUserStatusInput,
  UpdateRoleInput,
  UpdateUserProfileInput,
  VerifyReauthInput,
} from '@forma-ai/schema';
import type { Hono } from 'hono';
import { z } from 'zod';
import { AdminServiceService as admin } from './gen/forma/v1/core.js';
import { ApiError, body, call, decodeJson, type Env, invalid, parse } from './http.js';

const uuidParam = z.string().uuid();

function assertAdminWritesEnabled() {
  const raw = (process.env.FORMA_ADMIN_WRITES_DISABLED ?? '').trim().toLowerCase();
  if (raw === '1' || raw === 'true' || raw === 'yes') {
    throw new ApiError(503, 'ADMIN_WRITES_DISABLED', '系统维护中，账号与权限写入入口已临时关闭', '', true);
  }
}

const listUsersQuerySchema = z
  .object({
    query: z.string().trim().max(120).optional().default(''),
    roleCode: RoleCodeSchema.or(z.literal('')).optional().default(''),
    status: z.enum(['', 'active', 'disabled']).optional().default(''),
    page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
    pageSize: z.coerce.number().int().min(1).max(100).optional().default(20),
  })
  .strict();

const listAuditQuerySchema = z
  .object({
    actorId: z.string().trim().max(128).optional().default(''),
    roleCode: RoleCodeSchema.or(z.literal('')).optional().default(''),
    action: z.string().trim().max(128).optional().default(''),
    resource: z.string().trim().max(64).optional().default(''),
    result: z.string().trim().max(64).optional().default(''),
    requestId: z.string().trim().max(128).optional().default(''),
    fromTime: z.string().datetime({ offset: true }).or(z.literal('')).optional().default(''),
    toTime: z.string().datetime({ offset: true }).or(z.literal('')).optional().default(''),
    page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
    pageSize: z.coerce.number().int().min(1).max(100).optional().default(20),
  })
  .strict();

const rolePoliciesQuerySchema = z
  .object({
    resource: SafeIdentifierSchema.or(z.literal('')).optional().default(''),
  })
  .strict();

function decodeRowPolicyValues(raw: string): Array<string | number | boolean> {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed as Array<string | number | boolean>;
}

function queryObject(rawUrl: string): Record<string, string> {
  const params = new URL(rawUrl).searchParams;
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    if (Object.prototype.hasOwnProperty.call(out, k)) invalid(k);
    out[k] = v;
  }
  return out;
}

/**
 * Registers M5 human-only platform administration routes under /api/system/*.
 * Strictly isolated from AI Orchestrator: zero AI HTTP calls and zero delegation issuance.
 */
export function registerAdmin(app: Hono<Env>) {
  // --- Users ---
  app.get('/api/system/users', async (c) => {
    const q = parse(listUsersQuerySchema, queryObject(c.req.url));
    const res = await call(c, admin.listUsers, {
      query: q.query,
      roleCode: q.roleCode,
      status: q.status,
      page: q.page,
      pageSize: q.pageSize,
    });
    return c.json({ users: res.users, total: Number(res.total) });
  });

  app.post('/api/system/users', async (c) => {
    assertAdminWritesEnabled();
    const input = parse(CreateUserInput, await body(c));
    const res = await call(c, admin.createUser, {
      email: input.email,
      displayName: input.displayName,
      password: input.password,
      roleCodes: input.roleCodes,
    });
    return c.json({ user: res.user }, 201);
  });

  // Strictly profile-only: roles, status, permissions, and password are forbidden by UpdateUserProfileInput.strict().
  app.patch('/api/system/users/:id', async (c) => {
    assertAdminWritesEnabled();
    const userId = parse(uuidParam, c.req.param('id'));
    const input = parse(UpdateUserProfileInput, await body(c));
    const res = await call(c, admin.updateUserProfile, {
      userId,
      displayName: input.displayName,
      expectedVersion: input.expectedVersion,
    });
    return c.json({ user: res.user });
  });

  app.post('/api/system/users/:id/status', async (c) => {
    assertAdminWritesEnabled();
    const userId = parse(uuidParam, c.req.param('id'));
    const input = parse(SetUserStatusInput, await body(c));
    const res = await call(c, admin.setUserStatus, {
      userId,
      status: input.status,
      expectedVersion: input.expectedVersion,
      reauthToken: input.reauthToken ?? '',
    });
    return c.json({ user: res.user });
  });

  app.post('/api/system/users/:id/reset-password', async (c) => {
    assertAdminWritesEnabled();
    const userId = parse(uuidParam, c.req.param('id'));
    const input = parse(ResetUserPasswordInput, await body(c));
    const res = await call(c, admin.resetUserPassword, {
      userId,
      newPassword: input.newPassword,
      expectedVersion: input.expectedVersion,
      reauthToken: input.reauthToken ?? '',
    });
    return c.json({ user: res.user });
  });

  app.put('/api/system/users/:id/roles', async (c) => {
    assertAdminWritesEnabled();
    const userId = parse(uuidParam, c.req.param('id'));
    const input = parse(AssignUserRolesInput, await body(c));
    const res = await call(c, admin.assignUserRoles, {
      userId,
      roleCodes: input.roleCodes,
      expectedVersion: input.expectedVersion,
    });
    return c.json({ user: res.user });
  });

  // Dedicated super_admin privileged identity endpoint (requires one-time reauthToken + reason).
  app.post('/api/system/users/:id/privileged-roles', async (c) => {
    assertAdminWritesEnabled();
    const targetUserId = parse(uuidParam, c.req.param('id'));
    const input = parse(ChangePrivilegedRoleInput, await body(c));
    const res = await call(c, admin.changePrivilegedRole, {
      targetUserId,
      roleCode: input.roleCode,
      operation: input.operation,
      expectedVersion: input.expectedVersion,
      reauthToken: input.reauthToken,
      reason: input.reason,
    });
    return c.json({ user: res.user });
  });

  app.post('/api/system/reauth', async (c) => {
    assertAdminWritesEnabled();
    const input = parse(VerifyReauthInput, await body(c));
    const res = await call(c, admin.verifyReauth, {
      password: input.password,
      action: input.action,
      targetUserId: input.targetUserId,
      expectedVersion: input.expectedVersion,
    });
    return c.json({ reauthToken: res.reauthToken, expiresAt: res.expiresAt });
  });

  // --- Read-Only Effective Permissions Preview (M5-10) ---
  // Never issues target user tokens and never queries business data tables.
  app.get('/api/system/users/:id/effective-permissions', async (c) => {
    const userId = parse(uuidParam, c.req.param('id'));
    const q = parse(rolePoliciesQuerySchema, queryObject(c.req.url));
    const res = await call(c, admin.previewEffectivePermissions, {
      userId,
      resource: q.resource,
    });
    const mapGroup = (g: { roleCode: string; kind: string; rules: Array<{ fieldName: string; operator: string; valuesJson: string; resolvedValuesJson: string }> }) => ({
      roleCode: g.roleCode,
      kind: g.kind,
      rules: g.rules.map((r) => ({
        fieldName: r.fieldName,
        operator: r.operator,
        values: decodeRowPolicyValues(r.valuesJson),
        resolvedValues: decodeRowPolicyValues(r.resolvedValuesJson),
      })),
    });
    return c.json({
      user: res.user,
      accountActive: res.accountActive,
      issuedTargetToken: res.issuedTargetToken,
      queriedBusinessRows: res.queriedBusinessRows,
      roles: res.roles,
      permissions: res.permissions,
      resources: res.resources.map((item) => ({
        resource: item.resource,
        displayName: item.displayName,
        revision: item.revision,
        canRead: item.canRead,
        canCreate: item.canCreate,
        canUpdate: item.canUpdate,
        canDelete: item.canDelete,
        canExport: item.canExport,
        canAiQuery: item.canAiQuery,
        fields: item.fields,
        rowScope: item.rowScope
          ? {
              mode: item.rowScope.mode,
              summary: item.rowScope.summary,
              unrestrictedByRoles: item.rowScope.unrestrictedByRoles,
              grantingGroups: item.rowScope.grantingGroups.map(mapGroup),
              restrictionGroups: item.rowScope.restrictionGroups.map(mapGroup),
            }
          : { mode: 'denied', summary: '', unrestrictedByRoles: [], grantingGroups: [], restrictionGroups: [] },
      })),
      aiCapabilities: res.aiCapabilities,
    });
  });

  // --- Roles ---
  app.get('/api/system/roles', async (c) => {
    const res = await call(c, admin.listRoles, {});
    return c.json({ roles: res.roles });
  });

  app.post('/api/system/roles', async (c) => {
    assertAdminWritesEnabled();
    const input = parse(CreateRoleInput, await body(c));
    const res = await call(c, admin.createRole, {
      code: input.code,
      name: input.name,
      permissions: input.permissions,
    });
    return c.json({ role: res.role }, 201);
  });

  app.patch('/api/system/roles/:id', async (c) => {
    assertAdminWritesEnabled();
    const roleId = parse(uuidParam, c.req.param('id'));
    const input = parse(UpdateRoleInput, await body(c));
    const res = await call(c, admin.updateRole, {
      roleId,
      name: input.name,
      permissions: input.permissions,
      expectedVersion: input.expectedVersion,
    });
    return c.json({ role: res.role });
  });

  app.delete('/api/system/roles/:id', async (c) => {
    assertAdminWritesEnabled();
    const roleId = parse(uuidParam, c.req.param('id'));
    const input = parse(DeleteRoleInput, await body(c));
    await call(c, admin.deleteRole, {
      roleId,
      expectedVersion: input.expectedVersion,
    });
    return c.json({ ok: true });
  });

  // --- Fine-Grained Field & Row Data Policies (M5-09) ---
  app.get('/api/system/roles/:id/policies', async (c) => {
    const roleId = parse(uuidParam, c.req.param('id'));
    const q = parse(rolePoliciesQuerySchema, queryObject(c.req.url));
    const res = await call(c, admin.getRolePolicies, {
      roleId,
      resource: q.resource,
    });
    return c.json({
      role: res.role,
      resources: res.resources,
      fieldPolicies: res.fieldPolicies,
      rowPolicies: res.rowPolicies.map((rp) => ({
        resource: rp.resource,
        fieldName: rp.fieldName,
        operator: rp.operator,
        values: decodeRowPolicyValues(rp.valuesJson),
      })),
      supportedOperators: res.supportedOperators,
      supportedMaskStrategies: res.supportedMaskStrategies,
      supportedVariables: res.supportedVariables,
    });
  });

  app.put('/api/system/roles/:id/policies', async (c) => {
    assertAdminWritesEnabled();
    const roleId = parse(uuidParam, c.req.param('id'));
    const input = parse(ReplaceRolePoliciesInput, await body(c));
    const res = await call(c, admin.replaceRolePolicies, {
      roleId,
      resource: input.resource,
      fieldPolicies: input.fieldPolicies.map((fp) => ({
        resource: input.resource,
        fieldName: fp.fieldName,
        canRead: fp.canRead,
        canWrite: fp.canWrite,
        maskStrategy: fp.maskStrategy,
      })),
      rowPolicies: input.rowPolicies.map((rp) => ({
        resource: input.resource,
        fieldName: rp.fieldName,
        operator: rp.operator,
        valuesJson: JSON.stringify(rp.values),
      })),
      expectedVersion: input.expectedVersion,
    });
    return c.json({
      role: res.role,
      fieldPolicies: res.fieldPolicies,
      rowPolicies: res.rowPolicies.map((rp) => ({
        resource: rp.resource,
        fieldName: rp.fieldName,
        operator: rp.operator,
        values: decodeRowPolicyValues(rp.valuesJson),
      })),
    });
  });

  // --- Permission Catalog & AI Capability Declarations ---
  app.get('/api/system/permissions', async (c) => {
    const res = await call(c, admin.getPermissionCatalog, {});
    return c.json({ permissions: res.permissions, aiCapabilities: res.aiCapabilities });
  });

  // --- Read-Only Audit Logs ---
  app.get('/api/system/audit-logs', async (c) => {
    const q = parse(listAuditQuerySchema, queryObject(c.req.url));
    const res = await call(c, admin.listAuditLogs, {
      actorId: q.actorId ?? '',
      roleCode: q.roleCode ?? '',
      action: q.action ?? '',
      resource: q.resource ?? '',
      result: q.result ?? '',
      requestId: q.requestId ?? '',
      fromTime: q.fromTime ?? '',
      toTime: q.toTime ?? '',
      page: q.page,
      pageSize: q.pageSize,
    });
    return c.json({
      items: res.items.map((item) => ({
        id: Number(item.id),
        workspaceId: item.workspaceId,
        actorId: item.actorId,
        actorEmail: item.actorEmail,
        actorDisplayName: item.actorDisplayName,
        actorRoles: item.actorRoles,
        action: item.action,
        resource: item.resource,
        targetId: item.targetId,
        requestId: item.requestId,
        metadata: item.metadataJson.length > 0 ? decodeJson(item.metadataJson) : {},
        createdAt: item.createdAt,
      })),
      total: Number(res.total),
    });
  });
}
