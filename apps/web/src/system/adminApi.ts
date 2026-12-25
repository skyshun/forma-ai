import { z } from 'zod';
import { ApiError } from '../api.js';

export const adminUserSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().default('default'),
  email: z.string().min(1),
  displayName: z.string(),
  status: z.enum(['active', 'disabled']),
  roles: z.array(z.string()).default([]),
  authVersion: z.union([z.string(), z.number()]).transform(String).default('1'),
  version: z.number().int().min(1),
  isProtected: z.boolean().default(false),
  createdAt: z.string().default(''),
});

export type AdminUser = z.infer<typeof adminUserSchema>;

export const adminRoleSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().default('default'),
  code: z.string().min(1),
  name: z.string().min(1),
  permissions: z.array(z.string()).default([]),
  isReserved: z.boolean().default(false),
  isProtected: z.boolean().default(false),
  memberCount: z.number().int().min(0).default(0),
  version: z.number().int().min(1).default(1),
});

export type AdminRole = z.infer<typeof adminRoleSchema>;

export const listUsersResponseSchema = z.object({
  users: z.array(adminUserSchema),
  total: z.number().int().min(0),
});

export const userResponseSchema = z.object({
  user: adminUserSchema,
});

export const listRolesResponseSchema = z.object({
  roles: z.array(adminRoleSchema),
});

export const roleResponseSchema = z.object({
  role: adminRoleSchema,
});

export const permissionItemSchema = z.object({
  code: z.string().min(1),
  label: z.string().min(1),
  category: z.string().default(''),
  resource: z.string().default(''),
  reservedOnly: z.boolean().default(false),
  delegatable: z.boolean().default(false),
});

export type PermissionItem = z.infer<typeof permissionItemSchema>;

export const aiCapabilitySchema = z.object({
  capabilityId: z.string().min(1),
  label: z.string().min(1),
  category: z.string().default(''),
  resource: z.string().default(''),
  actionId: z.string().default(''),
  revision: z.number().int().min(0).default(0),
  businessSummary: z.string().default(''),
  aiMode: z.string().default('forbidden'),
  requiredPermissions: z.array(z.string()).default([]),
  delegationScope: z.string().default(''),
  dataScopeSummary: z.string().default(''),
  denialMessage: z.string().default(''),
});

export type AiCapability = z.infer<typeof aiCapabilitySchema>;

export const permissionCatalogResponseSchema = z.object({
  permissions: z.array(permissionItemSchema),
  aiCapabilities: z.array(aiCapabilitySchema),
});

export const reauthResponseSchema = z.object({
  reauthToken: z.string().min(16),
  expiresAt: z.string().default(''),
});

export const maskStrategySchema = z.enum(['none', 'phone', 'email', 'last4', 'full']);
export type MaskStrategy = z.infer<typeof maskStrategySchema>;

export const rowPolicyOperatorSchema = z.enum(['eq', 'neq', 'in']);
export type RowPolicyOperator = z.infer<typeof rowPolicyOperatorSchema>;

export const rowPolicyScalarSchema = z.union([z.string(), z.number(), z.boolean()]);
export type RowPolicyScalar = z.infer<typeof rowPolicyScalarSchema>;

export const resourceFieldMetaSchema = z.object({
  name: z.string().min(1),
  label: z.string().min(1),
  type: z.string().default('text'),
  permissionKey: z.string().default(''),
  systemManaged: z.boolean().default(false),
  deprecated: z.boolean().default(false),
  enumValues: z.array(z.string()).default([]),
});
export type ResourceFieldMeta = z.infer<typeof resourceFieldMetaSchema>;

export const policyResourceCatalogSchema = z.object({
  resource: z.string().min(1),
  displayName: z.string().min(1),
  revision: z.number().int().min(0).default(1),
  fields: z.array(resourceFieldMetaSchema).default([]),
});
export type PolicyResourceCatalog = z.infer<typeof policyResourceCatalogSchema>;

export const roleFieldPolicySchema = z.object({
  resource: z.string().min(1),
  fieldName: z.string().min(1),
  canRead: z.boolean(),
  canWrite: z.boolean(),
  maskStrategy: maskStrategySchema,
});
export type RoleFieldPolicy = z.infer<typeof roleFieldPolicySchema>;

export const roleRowPolicySchema = z.object({
  resource: z.string().min(1),
  fieldName: z.string().min(1),
  operator: rowPolicyOperatorSchema,
  values: z.array(rowPolicyScalarSchema).min(1),
});
export type RoleRowPolicy = z.infer<typeof roleRowPolicySchema>;

export const rolePoliciesResponseSchema = z.object({
  role: adminRoleSchema,
  resources: z.array(policyResourceCatalogSchema).default([]),
  fieldPolicies: z.array(roleFieldPolicySchema).default([]),
  rowPolicies: z.array(roleRowPolicySchema).default([]),
  supportedOperators: z.array(rowPolicyOperatorSchema).default(['eq', 'neq', 'in']),
  supportedMaskStrategies: z.array(maskStrategySchema).default(['none', 'phone', 'email', 'last4', 'full']),
  supportedVariables: z.array(z.string()).default(['$current_user_id', '$current_workspace_id']),
});
export type RolePoliciesResponse = z.infer<typeof rolePoliciesResponseSchema>;

export const replaceRolePoliciesResponseSchema = z.object({
  role: adminRoleSchema,
  fieldPolicies: z.array(roleFieldPolicySchema).default([]),
  rowPolicies: z.array(roleRowPolicySchema).default([]),
});

export const MASK_STRATEGY_LABELS: Readonly<Record<MaskStrategy, string>> = {
  none: '不脱敏（明文）',
  phone: '手机号脱敏（139****9999）',
  email: '邮箱脱敏（a***@domain）',
  last4: '仅留后 4 位（****1234）',
  full: '全脱敏（****）',
};

export const ROW_OPERATOR_LABELS: Readonly<Record<RowPolicyOperator, string>> = {
  eq: '等于 (eq)',
  neq: '不等于 (neq)',
  in: '属于列表 (in)',
};

export const POLICY_VARIABLE_LABELS: Readonly<Record<string, string>> = {
  $current_user_id: '当前用户 ID ($current_user_id)',
  $current_workspace_id: '当前工作区 ID ($current_workspace_id)',
};

export const effectiveRoleSummarySchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  isReserved: z.boolean().default(false),
  isProtected: z.boolean().default(false),
  permissions: z.array(z.string()).default([]),
  wildcardPermissions: z.array(z.string()).default([]),
});
export type EffectiveRoleSummary = z.infer<typeof effectiveRoleSummarySchema>;

export const effectivePermissionSourceSchema = z.object({
  code: z.string().min(1),
  label: z.string().min(1),
  category: z.string().default(''),
  resource: z.string().default(''),
  sourceRoleCodes: z.array(z.string()).default([]),
  viaWildcard: z.boolean().default(false),
  wildcardRoleCodes: z.array(z.string()).default([]),
});
export type EffectivePermissionSource = z.infer<typeof effectivePermissionSourceSchema>;

export const fieldPolicySourceSchema = z.object({
  roleCode: z.string().min(1),
  canRead: z.boolean(),
  canWrite: z.boolean(),
  maskStrategy: maskStrategySchema,
});

export const effectiveFieldAccessSchema = z.object({
  fieldName: z.string().min(1),
  label: z.string().min(1),
  type: z.string().default('text'),
  permissionKey: z.string().default(''),
  systemManaged: z.boolean().default(false),
  canRead: z.boolean(),
  canWrite: z.boolean(),
  canFilterSortAggregate: z.boolean(),
  effectiveMaskStrategy: maskStrategySchema,
  maskResolution: z.string().default('default_plaintext'),
  explanation: z.string().default(''),
  roleSources: z.array(fieldPolicySourceSchema).default([]),
});
export type EffectiveFieldAccess = z.infer<typeof effectiveFieldAccessSchema>;

export const effectiveRowRuleSchema = z.object({
  fieldName: z.string().min(1),
  operator: rowPolicyOperatorSchema,
  values: z.array(rowPolicyScalarSchema).default([]),
  resolvedValues: z.array(rowPolicyScalarSchema).default([]),
});

export const effectiveRowGroupSchema = z.object({
  roleCode: z.string().min(1),
  kind: z.string().default('granting'),
  rules: z.array(effectiveRowRuleSchema).default([]),
});

export const effectiveRowScopeSchema = z.object({
  mode: z.string().default('denied'),
  summary: z.string().default(''),
  unrestrictedByRoles: z.array(z.string()).default([]),
  grantingGroups: z.array(effectiveRowGroupSchema).default([]),
  restrictionGroups: z.array(effectiveRowGroupSchema).default([]),
});
export type EffectiveRowScope = z.infer<typeof effectiveRowScopeSchema>;

export const effectiveResourceAccessSchema = z.object({
  resource: z.string().min(1),
  displayName: z.string().min(1),
  revision: z.number().int().min(0).default(1),
  canRead: z.boolean(),
  canCreate: z.boolean(),
  canUpdate: z.boolean(),
  canDelete: z.boolean(),
  canExport: z.boolean(),
  canAiQuery: z.boolean(),
  fields: z.array(effectiveFieldAccessSchema).default([]),
  rowScope: effectiveRowScopeSchema,
});
export type EffectiveResourceAccess = z.infer<typeof effectiveResourceAccessSchema>;

export const effectiveAiCapabilitySchema = z.object({
  capabilityId: z.string().min(1),
  label: z.string().min(1),
  category: z.string().default(''),
  resource: z.string().default(''),
  actionId: z.string().default(''),
  aiMode: z.string().default('forbidden'),
  delegationScope: z.string().default(''),
  allowed: z.boolean(),
  requiredPermissions: z.array(z.string()).default([]),
  missingPermissions: z.array(z.string()).default([]),
  sourceRoleCodes: z.array(z.string()).default([]),
  dataScopeSummary: z.string().default(''),
  reason: z.string().default(''),
});
export type EffectiveAiCapability = z.infer<typeof effectiveAiCapabilitySchema>;

export const effectivePermissionsResponseSchema = z.object({
  user: adminUserSchema,
  accountActive: z.boolean(),
  issuedTargetToken: z.boolean(),
  queriedBusinessRows: z.boolean(),
  roles: z.array(effectiveRoleSummarySchema).default([]),
  permissions: z.array(effectivePermissionSourceSchema).default([]),
  resources: z.array(effectiveResourceAccessSchema).default([]),
  aiCapabilities: z.array(effectiveAiCapabilitySchema).default([]),
});
export type EffectivePermissionsResponse = z.infer<typeof effectivePermissionsResponseSchema>;

export const MASK_RESOLUTION_LABELS: Readonly<Record<string, string>> = {
  default_plaintext: '明文可读',
  masked: '已脱敏',
  unmasked_by_merge: '多角色合并变为明文',
  denied_by_sensitive_grant: '缺少敏感字段授权',
  hidden_by_field_policy: '字段策略隐藏',
  denied_by_resource: '无资源读权限',
};

export const auditLogEntrySchema = z.object({
  id: z.number().int(),
  workspaceId: z.string().default('default'),
  actorId: z.string(),
  actorEmail: z.string().default(''),
  actorDisplayName: z.string().default(''),
  actorRoles: z.array(z.string()).default([]),
  action: z.string(),
  resource: z.string(),
  targetId: z.string().default(''),
  requestId: z.string().default(''),
  metadata: z.record(z.unknown()).default({}),
  createdAt: z.string(),
});
export type AuditLogEntry = z.infer<typeof auditLogEntrySchema>;

export const listAuditLogsResponseSchema = z.object({
  items: z.array(auditLogEntrySchema),
  total: z.number().int().min(0),
});

export const AUDIT_ACTION_LABELS: Readonly<Record<string, string>> = {
  admin_user_created: '创建用户',
  admin_user_profile_updated: '更新用户资料',
  admin_user_status_changed: '变更账号状态',
  admin_user_password_reset: '重置用户密码',
  admin_user_roles_assigned: '分配普通角色',
  admin_privileged_role_changed: '特权身份变更',
  admin_reauth_verified: '高危重验通过',
  admin_role_created: '创建角色',
  admin_role_updated: '更新角色权限',
  admin_role_deleted: '删除角色',
  admin_role_policies_updated: '更新字段与行数据策略',
};

export const AUDIT_RESULT_OPTIONS = [
  { value: '', label: '全部结果' },
  { value: 'OK', label: '成功 (OK)' },
  { value: 'FAILED', label: '全部失败/拒绝' },
  { value: 'PermissionDenied', label: '越权拒绝 (PermissionDenied)' },
  { value: 'Aborted', label: '版本冲突 (Aborted)' },
  { value: 'FailedPrecondition', label: '前置阻断 (FailedPrecondition)' },
  { value: 'Unauthenticated', label: '未认证/会话失效 (Unauthenticated)' },
  { value: 'InvalidArgument', label: '参数无效 (InvalidArgument)' },
] as const;

export const RESOURCE_VERBS = [
  { verb: 'read', label: '查看' },
  { verb: 'create', label: '新增' },
  { verb: 'update', label: '编辑' },
  { verb: 'delete', label: '删除' },
  { verb: 'export', label: '导出' },
  { verb: 'ai_query', label: 'AI 问答' },
] as const;

export const AI_MODE_LABELS: Readonly<Record<string, string>> = {
  forbidden: '禁止 AI',
  guide_only: '仅人工引导',
  read_query: '只读问答',
  controlled_export: '受控导出',
  business_proposal: '业务提案',
};

export function isWildcardPermission(code: string): boolean {
  return code.startsWith('app:*:');
}

export function satisfiesPermission(granted: readonly string[], required: string): boolean {
  if (granted.includes(required)) return true;
  if (required.startsWith('app:')) {
    const parts = required.split(':');
    if (parts.length === 3 && parts[1] !== '*') {
      return granted.includes(`app:*:${parts[2]}`);
    }
  }
  return false;
}

export function diffPermissions(before: readonly string[], after: readonly string[]) {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return {
    added: after.filter(code => !beforeSet.has(code)),
    removed: before.filter(code => !afterSet.has(code)),
  };
}

export const RESERVED_ROLE_CODES = new Set(['super_admin', 'admin']);

export const PRESET_ROLE_LABELS: Readonly<Record<string, string>> = {
  super_admin: '超级管理员',
  admin: '既有管理员',
  app_admin: '应用管理员',
  approver: '审批人员',
  operator: '业务人员',
  viewer: '只读人员',
};

export function isReservedRole(code: string): boolean {
  return RESERVED_ROLE_CODES.has(code);
}

export function roleDisplayName(code: string, roleMap?: ReadonlyMap<string, AdminRole>): string {
  return roleMap?.get(code)?.name ?? PRESET_ROLE_LABELS[code] ?? code;
}

export function formatAdminError(err: unknown, context: 'default' | 'reauth' = 'default'): string {
  if (err instanceof ApiError) {
    const trace = err.requestId ? `（请求 ID：${err.requestId}）` : '';
    if (err.status === 412 || err.code === 'LAST_SUPER_ADMIN') {
      return `操作已阻止：系统必须至少保留一名启用且可登录的超级管理员。${trace}`;
    }
    if (err.status === 401 && context === 'reauth') {
      return `当前账号密码验证失败，请核对后重试。${trace}`;
    }
    if (err.status === 409) {
      if (err.code === 'ALREADY_EXISTS') {
        return `邮箱或标识已存在，请更换后重试。${trace}`;
      }
      return `数据版本已变化，请刷新列表后重试。${trace}`;
    }
    if (err.status === 403) {
      return `没有操作权限：目标可能属于受保护账号，或操作超出当前可授权范围。${trace}`;
    }
    if (err.status === 422 || err.status === 400) {
      return `${err.message || '输入参数不符合业务约束，请检查表单内容。'}${trace}`;
    }
    if (err.status === 404) {
      return `目标用户不存在或已被移除，请刷新列表。${trace}`;
    }
    return `${err.message || '操作失败，请稍后重试。'}${trace}`;
  }
  return '操作失败，请检查服务状态后重试。';
}
