import { z } from 'zod';
import { SafeIdentifierSchema } from './data-schema.js';

export const RESERVED_ROLE_CODES = ['super_admin', 'admin'] as const;
export const PRESET_ROLE_CODES = ['super_admin', 'admin', 'app_admin', 'approver', 'operator', 'viewer'] as const;

export const SYSTEM_PERMISSION_CODES = [
  'sys:super_admin:manage',
  'sys:model:manage',
  'sys:user:read',
  'sys:user:write',
  'sys:user:assign_role',
  'sys:user:reset_password',
  'sys:role:read',
  'sys:role:write',
  'sys:policy:manage',
  'sys:audit:read',
  'sys:schema:propose',
  'sys:schema:approve',
] as const;

export const ADMIN_ONLY_PERMISSION_PREFIXES = [
  'sys:super_admin:',
  'sys:user:',
  'sys:role:',
  'sys:policy:',
  'sys:audit:',
  'sys:model:',
] as const;

export const RESOURCE_VERBS = ['read', 'create', 'update', 'delete', 'export', 'ai_query'] as const;

const SYSTEM_PERMISSION_SET = new Set<string>(SYSTEM_PERMISSION_CODES);
const RESOURCE_VERB_SET = new Set<string>(RESOURCE_VERBS);
const RESOURCE_ID_RE = /^[a-z][a-z0-9_]{1,62}$/;
const FIELD_KEY_RE = /^[a-z0-9_.:-]{1,128}$/;

export function isValidPermissionCode(code: string, options: { allowWildcard?: boolean; allowSuperAdmin?: boolean } = {}): boolean {
  const { allowWildcard = true, allowSuperAdmin = true } = options;
  if (code === 'sys:super_admin:manage') {
    return allowSuperAdmin;
  }
  if (SYSTEM_PERMISSION_SET.has(code)) {
    return true;
  }
  if (code.startsWith('field:')) {
    const body = code.slice('field:'.length);
    const idx = body.lastIndexOf(':');
    if (idx < 1) return false;
    const key = body.slice(0, idx);
    const verb = body.slice(idx + 1);
    return FIELD_KEY_RE.test(key) && (verb === 'read' || verb === 'write');
  }
  const parts = code.split(':');
  if (parts.length !== 3 || parts[0] !== 'app') return false;
  const resource = parts[1];
  const verb = parts[2];
  if (!resource || !verb || !RESOURCE_VERB_SET.has(verb)) return false;
  if (resource === '*') return allowWildcard;
  return RESOURCE_ID_RE.test(resource) && !resource.startsWith('pg_') && !resource.startsWith('sys_');
}

export const PermissionCodeSchema = z
  .string()
  .min(5)
  .max(160)
  .refine((code) => isValidPermissionCode(code, { allowWildcard: true, allowSuperAdmin: true }), {
    message: 'Invalid permission code',
  });

/** Custom and ordinary roles cannot hold sys:super_admin:manage or app:*:<verb> wildcards. */
export const AssignableCustomPermissionSchema = z
  .string()
  .min(5)
  .max(160)
  .refine((code) => isValidPermissionCode(code, { allowWildcard: false, allowSuperAdmin: false }), {
    message: 'Permission code is not assignable to ordinary/custom roles',
  });

export const RoleCodeSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{1,48}$/, 'Role code must be lowercase alphanumeric with _ or -');

export const CustomRoleCodeSchema = RoleCodeSchema.refine(
  (code) => !(RESERVED_ROLE_CODES as readonly string[]).includes(code),
  { message: 'Reserved platform role codes cannot be created or overwritten' },
);

export const ReservedRoleCodeSchema = z.enum(RESERVED_ROLE_CODES);

const PasswordInputSchema = z
  .string()
  .min(12, 'Password must be at least 12 characters')
  .max(72, 'Password must be at most 72 characters')
  .refine((v) => v.trim().length > 0, { message: 'Password cannot be blank' });

const DisplayNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((v) => !/[\x00-\x1f\x7f]/.test(v), { message: 'Display name contains control characters' });

const PositiveVersionSchema = z.number().int().min(1);

export const CreateUserInput = z
  .object({
    email: z.string().trim().email().max(254),
    displayName: DisplayNameSchema,
    password: PasswordInputSchema,
    roleCodes: z.array(CustomRoleCodeSchema).max(20).default([]),
  })
  .strict();

/** Profile updates strictly forbid roles, status, permissions, or password smuggling. */
export const UpdateUserProfileInput = z
  .object({
    displayName: DisplayNameSchema,
    expectedVersion: PositiveVersionSchema,
  })
  .strict();

export const SetUserStatusInput = z
  .object({
    status: z.enum(['active', 'disabled']),
    expectedVersion: PositiveVersionSchema,
    reauthToken: z.string().min(16).max(256).optional(),
  })
  .strict();

export const ResetUserPasswordInput = z
  .object({
    newPassword: PasswordInputSchema,
    expectedVersion: PositiveVersionSchema,
    reauthToken: z.string().min(16).max(256).optional(),
  })
  .strict();

/** Ordinary role assignment cannot add or remove reserved platform roles (super_admin/admin). */
export const AssignUserRolesInput = z
  .object({
    roleCodes: z.array(CustomRoleCodeSchema).max(20),
    expectedVersion: PositiveVersionSchema,
  })
  .strict();

export const ChangePrivilegedRoleInput = z
  .object({
    roleCode: ReservedRoleCodeSchema,
    operation: z.enum(['grant', 'revoke']),
    expectedVersion: PositiveVersionSchema,
    reauthToken: z.string().min(16).max(256),
    reason: z.string().trim().min(2).max(256),
  })
  .strict();

export const VerifyReauthInput = z
  .object({
    password: z.string().min(1).max(1024),
    action: z.enum(['change_privileged_role', 'disable_protected_user', 'reset_protected_password']),
    targetUserId: z.string().uuid(),
    expectedVersion: PositiveVersionSchema,
  })
  .strict();

export const CreateRoleInput = z
  .object({
    code: CustomRoleCodeSchema,
    name: DisplayNameSchema,
    permissions: z.array(AssignableCustomPermissionSchema).max(200),
  })
  .strict();

export const UpdateRoleInput = z
  .object({
    name: DisplayNameSchema,
    permissions: z.array(AssignableCustomPermissionSchema).max(200),
    expectedVersion: PositiveVersionSchema,
  })
  .strict();

export const DeleteRoleInput = z
  .object({
    expectedVersion: PositiveVersionSchema,
  })
  .strict();

export const AdminUserMutationInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('create'), payload: CreateUserInput }).strict(),
  z.object({ kind: z.literal('update_profile'), payload: UpdateUserProfileInput }).strict(),
  z.object({ kind: z.literal('set_status'), payload: SetUserStatusInput }).strict(),
  z.object({ kind: z.literal('reset_password'), payload: ResetUserPasswordInput }).strict(),
  z.object({ kind: z.literal('assign_roles'), payload: AssignUserRolesInput }).strict(),
  z.object({ kind: z.literal('change_privileged_role'), payload: ChangePrivilegedRoleInput }).strict(),
]);

export const AdminRoleMutationInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('create'), payload: CreateRoleInput }).strict(),
  z.object({ kind: z.literal('update'), payload: UpdateRoleInput }).strict(),
  z.object({ kind: z.literal('delete'), payload: DeleteRoleInput }).strict(),
]);

export const AiCapabilityModeSchema = z.enum([
  'forbidden',
  'guide_only',
  'read_query',
  'controlled_export',
  'business_proposal',
]);

export const AiDelegationScopeSchema = z.enum([
  '',
  'catalog',
  'route',
  'propose',
  'generate',
  'query',
  'export',
]);

export const AiCapabilityDeclarationSchema = z
  .object({
    capabilityId: z.string().regex(/^[a-z][a-z0-9_.-]{2,80}$/),
    label: z.string().trim().min(1).max(80),
    category: z.enum(['system_admin', 'business']),
    resource: SafeIdentifierSchema.or(z.literal('')),
    actionId: z.string().regex(/^[a-z][a-z0-9_-]{1,50}$/).or(z.literal('')),
    revision: z.number().int().min(0),
    businessSummary: z.string().trim().min(4).max(300),
    aiMode: AiCapabilityModeSchema,
    requiredPermissions: z.array(PermissionCodeSchema).min(1).max(10),
    delegationScope: AiDelegationScopeSchema,
    dataScopeSummary: z.string().trim().min(2).max(200),
    denialMessage: z.string().trim().min(2).max(200),
  })
  .strict()
  .superRefine((val, ctx) => {
    const touchesAdminPerm = val.requiredPermissions.some((p) =>
      ADMIN_ONLY_PERMISSION_PREFIXES.some((prefix) => p.startsWith(prefix)),
    );
    if (val.category === 'system_admin' || touchesAdminPerm) {
      if (val.aiMode !== 'forbidden' && val.aiMode !== 'guide_only') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['aiMode'],
          message: 'System admin capabilities must be forbidden or guide_only for AI',
        });
      }
      if (val.delegationScope !== '') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['delegationScope'],
          message: 'System admin capabilities cannot declare an AI delegationScope',
        });
      }
    }
    if (val.aiMode === 'forbidden' || val.aiMode === 'guide_only') {
      if (val.delegationScope !== '') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['delegationScope'],
          message: 'forbidden/guide_only capabilities must leave delegationScope empty',
        });
      }
    } else if (val.delegationScope === '') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['delegationScope'],
        message: 'Executable AI capabilities must declare an explicit delegationScope',
      });
    }
    if (val.aiMode === 'read_query') {
      if (!val.resource) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['resource'], message: 'read_query requires resource' });
      } else {
        const needRead = `app:${val.resource}:read`;
        const needAiQuery = `app:${val.resource}:ai_query`;
        if (!val.requiredPermissions.includes(needRead) || !val.requiredPermissions.includes(needAiQuery)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['requiredPermissions'],
            message: `read_query must require both ${needRead} and ${needAiQuery}`,
          });
        }
      }
      if (val.delegationScope !== 'query') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['delegationScope'], message: 'read_query requires query scope' });
      }
    }
  });

export const MigrationPreflightReportSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    workspaceId: z.string().min(1).max(64),
    checkedAt: z.string().datetime({ offset: true }),
    status: z.enum(['ready', 'blocked']),
    mode: z.enum(['fresh_bootstrap', 'legacy_upgrade', 'already_upgraded']),
    designatedSuperAdminId: z.string().uuid().nullable(),
    activeSuperAdminCount: z.number().int().min(0),
    legacyAdmins: z.array(
      z
        .object({
          userId: z.string().uuid(),
          email: z.string().email(),
          status: z.enum(['active', 'disabled']),
          roles: z.array(RoleCodeSchema),
        })
        .strict(),
    ),
    wildcardRoles: z.array(
      z
        .object({
          roleId: z.string().uuid(),
          code: RoleCodeSchema,
          wildcardPermissions: z.array(PermissionCodeSchema).min(1),
          coveredResources: z.array(SafeIdentifierSchema),
          memberCount: z.number().int().min(0),
        })
        .strict(),
    ),
    blockingReasons: z.array(z.string().min(1)),
    remediationSteps: z.array(z.string().min(1)),
  })
  .strict();

export const AuditLogQueryInput = z
  .object({
    actorId: z.string().max(128).optional(),
    roleCode: RoleCodeSchema.or(z.literal('')).optional(),
    action: z.string().max(128).optional(),
    resource: z.string().max(64).optional(),
    result: z.string().max(64).optional(),
    requestId: z.string().max(128).optional(),
    fromTime: z.string().datetime({ offset: true }).optional(),
    toTime: z.string().datetime({ offset: true }).optional(),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(1).max(100).default(20),
  })
  .strict();

export const MASK_STRATEGIES = ['none', 'phone', 'email', 'last4', 'full'] as const;
export const ROW_POLICY_OPERATORS = ['eq', 'neq', 'in'] as const;
export const ROW_POLICY_VARIABLES = ['$current_user_id', '$current_workspace_id'] as const;

const ROW_POLICY_VARIABLE_SET = new Set<string>(ROW_POLICY_VARIABLES);

export const MaskStrategySchema = z.enum(MASK_STRATEGIES);
export const RowPolicyOperatorSchema = z.enum(ROW_POLICY_OPERATORS);

export const RowPolicyScalarSchema = z.union([
  z
    .string()
    .min(1)
    .max(200)
    .refine((v) => !/[\x00-\x1f\x7f]/.test(v), { message: 'Row policy value contains control characters' })
    .refine((v) => !v.startsWith('$') || ROW_POLICY_VARIABLE_SET.has(v), {
      message: 'Unsupported dynamic policy variable (allowed: $current_user_id, $current_workspace_id)',
    }),
  z.number().finite(),
  z.boolean(),
]);

export const FieldPolicyInputSchema = z
  .object({
    fieldName: SafeIdentifierSchema,
    canRead: z.boolean(),
    canWrite: z.boolean(),
    maskStrategy: MaskStrategySchema,
  })
  .strict();

export const RowPolicyInputSchema = z
  .object({
    fieldName: SafeIdentifierSchema,
    operator: RowPolicyOperatorSchema,
    values: z.array(RowPolicyScalarSchema).min(1).max(50),
  })
  .strict()
  .superRefine((val, ctx) => {
    if ((val.operator === 'eq' || val.operator === 'neq') && val.values.length !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['values'],
        message: `Operator "${val.operator}" requires exactly one value`,
      });
    }
  });

/**
 * Structured field/mask/row policy replacement input for a single published resource on a role.
 * Strictly forbids raw SQL expressions or unknown keys.
 */
export const ReplaceRolePoliciesInput = z
  .object({
    resource: SafeIdentifierSchema,
    fieldPolicies: z.array(FieldPolicyInputSchema).max(100),
    rowPolicies: z.array(RowPolicyInputSchema).max(50),
    expectedVersion: PositiveVersionSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < val.fieldPolicies.length; i++) {
      const fp = val.fieldPolicies[i];
      if (!fp) continue;
      if (seen.has(fp.fieldName)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['fieldPolicies', i, 'fieldName'],
          message: `Duplicate field policy for field "${fp.fieldName}"`,
        });
      }
      seen.add(fp.fieldName);
    }
  });

export type FieldPolicyInput = z.infer<typeof FieldPolicyInputSchema>;
export type RowPolicyInput = z.infer<typeof RowPolicyInputSchema>;
export type ReplaceRolePoliciesInputType = z.infer<typeof ReplaceRolePoliciesInput>;
