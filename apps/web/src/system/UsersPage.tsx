import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import {
  CheckCircle2,
  Eye,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  UserCog,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import { Badge, Button } from '@forma-ai/ui';
import type { Api, Session } from '../api.js';
import {
  formatAdminError,
  isReservedRole,
  listRolesResponseSchema,
  listUsersResponseSchema,
  PRESET_ROLE_LABELS,
  roleDisplayName,
  type AdminRole,
  type AdminUser,
} from './adminApi.js';
import { EffectivePermissionsDialog } from './EffectivePermissionsDialog.js';
import {
  AssignRolesDialog,
  CreateUserDialog,
  EditProfileDialog,
  PrivilegedRoleDialog,
  ResetPasswordDialog,
  ToggleStatusDialog,
} from './UserDialogs.js';

type ActiveDialog =
  | { kind: 'create' }
  | { kind: 'edit'; user: AdminUser }
  | { kind: 'roles'; user: AdminUser }
  | { kind: 'status'; user: AdminUser }
  | { kind: 'reset'; user: AdminUser }
  | { kind: 'privileged'; user: AdminUser }
  | { kind: 'preview'; user: AdminUser }
  | null;

const PAGE_SIZE = 20;

const selectClass = 'h-9 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600';

export default function UsersPage({ api, session }: { api: Api; session: Session }) {
  const captionId = useId();
  const queryId = useId();
  const roleFilterId = useId();
  const statusFilterId = useId();

  const permissions = session.permissions;
  const canWrite = permissions.includes('sys:user:write');
  const canAssignRole = permissions.includes('sys:user:assign_role');
  const canResetPassword = permissions.includes('sys:user:reset_password');
  const canManageSuperAdmin = permissions.includes('sys:super_admin:manage');
  const canReadRoles = permissions.includes('sys:role:read');
  const canPreviewPermissions = permissions.includes('sys:user:read')
    && (permissions.includes('sys:role:read') || permissions.includes('sys:policy:manage'));

  // Filter form draft vs applied query state
  const [draftQuery, setDraftQuery] = useState('');
  const [draftRole, setDraftRole] = useState('');
  const [draftStatus, setDraftStatus] = useState<'' | 'active' | 'disabled'>('');
  const [filters, setFilters] = useState<{ query: string; roleCode: string; status: '' | 'active' | 'disabled'; page: number }>({
    query: '',
    roleCode: '',
    status: '',
    page: 1,
  });

  const [users, setUsers] = useState<AdminUser[]>();
  const [total, setTotal] = useState(0);
  const [roles, setRoles] = useState<AdminRole[]>([]);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [dialog, setDialog] = useState<ActiveDialog>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    const params = new URLSearchParams();
    if (filters.query) params.set('query', filters.query);
    if (filters.roleCode) params.set('roleCode', filters.roleCode);
    if (filters.status) params.set('status', filters.status);
    params.set('page', String(filters.page));
    params.set('pageSize', String(PAGE_SIZE));

    api(`/api/system/users?${params.toString()}`, { signal, suppressForbidden: true })
      .then(data => {
        if (signal.aborted) return;
        const parsed = listUsersResponseSchema.parse(data);
        setUsers(parsed.users);
        setTotal(parsed.total);
        setError('');
      })
      .catch(err => {
        if (signal.aborted) return;
        setError(formatAdminError(err));
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [api, filters, revision]);

  useEffect(() => {
    if (!canReadRoles) return;
    const controller = new AbortController();
    api('/api/system/roles', { signal: controller.signal, suppressForbidden: true })
      .then(data => {
        if (!controller.signal.aborted) {
          setRoles(listRolesResponseSchema.parse(data).roles);
        }
      })
      .catch(() => {
        // Roles list is supplementary for filter/dropdown options; keep page operational if unavailable.
      });
    return () => controller.abort();
  }, [api, canReadRoles, revision]);

  const roleMap = useMemo(() => new Map(roles.map(r => [r.code, r])), [roles]);

  const ordinaryRoles = useMemo(() => {
    if (roles.length > 0) {
      return roles.filter(r => !r.isReserved && !isReservedRole(r.code));
    }
    return (['app_admin', 'approver', 'operator', 'viewer'] as const).map(code => ({
      id: code,
      workspaceId: session.workspaceId,
      code,
      name: PRESET_ROLE_LABELS[code] ?? code,
      permissions: [],
      isReserved: false,
      isProtected: false,
      memberCount: 0,
      version: 1,
    }));
  }, [roles, session.workspaceId]);

  const filterRoleOptions = useMemo(() => {
    if (roles.length > 0) return roles.map(r => ({ code: r.code, name: r.name }));
    return Object.entries(PRESET_ROLE_LABELS).map(([code, name]) => ({ code, name }));
  }, [roles]);

  // Proactive UI guard for the last active super_admin (authoritative lock still enforced in Go Core).
  const isUnfilteredFullList = !filters.query && !filters.roleCode && !filters.status && users !== undefined && total <= users.length;
  const activeSuperAdminCount = useMemo(() => {
    if (isUnfilteredFullList && users) {
      return users.filter(u => u.status === 'active' && u.roles.includes('super_admin')).length;
    }
    const superRole = roleMap.get('super_admin');
    if (superRole) return superRole.memberCount;
    return undefined;
  }, [isUnfilteredFullList, users, roleMap]);

  function isLastActiveSuperAdmin(user: AdminUser): boolean {
    if (user.status !== 'active' || !user.roles.includes('super_admin')) return false;
    return activeSuperAdminCount !== undefined && activeSuperAdminCount <= 1;
  }

  function reload(keepNotice = false) {
    if (!keepNotice) setNotice('');
    setError('');
    setRevision(n => n + 1);
  }

  function applySearch(e: FormEvent) {
    e.preventDefault();
    setNotice('');
    setFilters({
      query: draftQuery.trim(),
      roleCode: draftRole,
      status: draftStatus,
      page: 1,
    });
  }

  function resetFilters() {
    setDraftQuery('');
    setDraftRole('');
    setDraftStatus('');
    setNotice('');
    setFilters({ query: '', roleCode: '', status: '', page: 1 });
  }

  function handleMutationSuccess(message: string) {
    setDialog(null);
    setNotice(message);
    reload(true);
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-950">用户管理</h1>
          <p className="mt-2 text-sm leading-6 text-slate-600">
            管理后台账号、普通角色分配及特权身份变更。所有账号与授权写入仅限有权的真人在本界面完成，AI 无法代为执行。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="icon"
            aria-label="刷新用户列表"
            title="刷新用户列表"
            disabled={loading}
            onClick={() => reload()}
          >
            <RefreshCw size={16} aria-hidden />
          </Button>
          {canWrite && (
            <Button disabled={loading} onClick={() => { setNotice(''); setDialog({ kind: 'create' }); }}>
              <Plus size={16} aria-hidden />新建用户
            </Button>
          )}
        </div>
      </header>

      <form
        role="search"
        onSubmit={applySearch}
        aria-label="筛选用户"
        className="flex flex-wrap items-end gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs"
      >
          <div className="min-w-52 flex-1 space-y-1">
            <label htmlFor={queryId} className="block text-xs font-medium text-slate-600">
              关键词
            </label>
            <div className="relative">
              <Search aria-hidden size={15} className="pointer-events-none absolute top-2.5 left-3 text-slate-400" />
              <input
                id={queryId}
                name="query"
                type="search"
                value={draftQuery}
                onChange={e => setDraftQuery(e.target.value)}
                placeholder="按邮箱或显示名称搜索"
                autoComplete="off"
                spellCheck={false}
                className="h-9 w-full rounded-lg border border-slate-300 bg-white pr-3 pl-9 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600"
              />
            </div>
          </div>

          <div className="w-full space-y-1 sm:w-44">
            <label htmlFor={roleFilterId} className="block text-xs font-medium text-slate-600">
              角色
            </label>
            <select
              id={roleFilterId}
              name="roleCode"
              value={draftRole}
              onChange={e => setDraftRole(e.target.value)}
              className={selectClass + ' w-full'}
            >
              <option value="">全部角色</option>
              {filterRoleOptions.map(r => (
                <option key={r.code} value={r.code}>{r.name}</option>
              ))}
            </select>
          </div>

          <div className="w-full space-y-1 sm:w-36">
            <label htmlFor={statusFilterId} className="block text-xs font-medium text-slate-600">
              状态
            </label>
            <select
              id={statusFilterId}
              name="status"
              value={draftStatus}
              onChange={e => setDraftStatus(e.target.value as '' | 'active' | 'disabled')}
              className={selectClass + ' w-full'}
            >
              <option value="">全部状态</option>
              <option value="active">启用</option>
              <option value="disabled">已停用</option>
            </select>
          </div>

        <div className="flex gap-2">
          <Button type="submit" variant="outline" disabled={loading}>查询</Button>
          <Button type="button" variant="ghost" disabled={loading} onClick={resetFilters}>重置</Button>
        </div>
      </form>

      {notice && (
        <p role="status" className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          <CheckCircle2 size={16} aria-hidden className="shrink-0" />
          {notice}
        </p>
      )}

      {error && (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </p>
      )}

      {loading && !users && (
        <p role="status" className="p-8 text-center text-sm text-slate-500">正在加载用户列表…</p>
      )}

      {users && users.length === 0 && !loading && (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white px-5 py-14 text-center">
          <Users className="mx-auto mb-3 text-slate-400" aria-hidden />
          <h2 className="font-medium text-slate-900">未找到匹配的用户</h2>
          <p className="mt-1 text-sm text-slate-500">请尝试调整筛选条件，或点击右上角“新建用户”。</p>
        </div>
      )}

      {users && users.length > 0 && (
        <div className="rounded-2xl border border-slate-200 bg-white shadow-xs">
          <div
            tabIndex={0}
            role="region"
            aria-labelledby={captionId}
            className="admin-table-wrap rounded-t-2xl"
          >
            <table className="w-full min-w-[760px] border-separate border-spacing-0 text-left text-sm">
              <caption id={captionId} className="sr-only">工作区用户列表</caption>
              <thead>
                <tr className="bg-slate-50 text-xs font-medium text-slate-600">
                  <th scope="col" className="border-b border-slate-200 px-4 py-3">用户</th>
                  <th scope="col" className="border-b border-slate-200 px-4 py-3">角色</th>
                  <th scope="col" className="border-b border-slate-200 px-4 py-3">状态</th>
                  <th scope="col" className="border-b border-slate-200 px-4 py-3">版本</th>
                  <th scope="col" className="border-b border-slate-200 px-4 py-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {users.map(user => {
                  const isSelf = user.id === session.userId;
                  const lastSuper = isLastActiveSuperAdmin(user);
                  const protectedBlockedForNonSuper = user.isProtected && !canManageSuperAdmin;
                  const disableStatusBtn = (user.status === 'active' && (lastSuper || isSelf)) || protectedBlockedForNonSuper;
                  const disableRolesBtn = isSelf || protectedBlockedForNonSuper;
                  const disableResetBtn = protectedBlockedForNonSuper;

                  return (
                    <tr key={user.id} className="hover:bg-slate-50/70">
                      <th scope="row" className="px-4 py-3.5 font-normal">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-slate-900">{user.displayName || user.email}</span>
                          {isSelf && <Badge tone="secondary">当前账号</Badge>}
                          {user.isProtected && <Badge tone="warning">受保护</Badge>}
                        </div>
                        <p className="mt-0.5 break-all font-mono text-xs text-slate-500">{user.email}</p>
                      </th>
                      <td className="px-4 py-3.5">
                        <div className="flex flex-wrap gap-1.5">
                          {user.roles.length === 0 ? (
                            <span className="text-xs text-slate-400">未分配角色</span>
                          ) : (
                            user.roles.map(code => (
                              <Badge
                                key={code}
                                tone={code === 'super_admin' ? 'destructive' : code === 'admin' ? 'warning' : 'default'}
                              >
                                {roleDisplayName(code, roleMap)}
                              </Badge>
                            ))
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3.5">
                        <Badge tone={user.status === 'active' ? 'success' : 'destructive'}>
                          {user.status === 'active' ? '启用' : '已停用'}
                        </Badge>
                      </td>
                      <td className="px-4 py-3.5 font-mono text-xs text-slate-500">
                        <div>v{user.version}</div>
                        <div className="text-[11px] text-slate-400">auth v{user.authVersion}</div>
                      </td>
                      <td className="px-4 py-3.5 text-right">
                        <div className="flex flex-wrap justify-end gap-1">
                          {canPreviewPermissions && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setDialog({ kind: 'preview', user })}
                            >
                              <Eye size={14} aria-hidden />权限预览
                            </Button>
                          )}
                          {canWrite && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={protectedBlockedForNonSuper}
                              title={protectedBlockedForNonSuper ? '受保护账号仅超级管理员可维护' : undefined}
                              onClick={() => setDialog({ kind: 'edit', user })}
                            >
                              <UserCog size={14} aria-hidden />编辑资料
                            </Button>
                          )}
                          {canAssignRole && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={disableRolesBtn}
                              title={
                                isSelf
                                  ? '禁止修改自身角色'
                                  : protectedBlockedForNonSuper
                                    ? '受保护账号仅超级管理员可变更'
                                    : undefined
                              }
                              onClick={() => setDialog({ kind: 'roles', user })}
                            >
                              <UserPlus size={14} aria-hidden />分配角色
                            </Button>
                          )}
                          {canResetPassword && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={disableResetBtn}
                              title={protectedBlockedForNonSuper ? '受保护账号密码仅超级管理员可重置' : undefined}
                              onClick={() => setDialog({ kind: 'reset', user })}
                            >
                              <KeyRound size={14} aria-hidden />重置密码
                            </Button>
                          )}
                          {canWrite && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className={user.status === 'active' ? 'text-red-700' : 'text-emerald-700'}
                              disabled={disableStatusBtn}
                              title={
                                lastSuper
                                  ? '系统唯一启用中的超级管理员不可停用'
                                  : isSelf && user.status === 'active'
                                    ? '禁止停用当前登录账号'
                                    : protectedBlockedForNonSuper
                                      ? '受保护账号仅超级管理员可停用'
                                      : undefined
                              }
                              onClick={() => setDialog({ kind: 'status', user })}
                            >
                              <UserMinus size={14} aria-hidden />
                              {user.status === 'active' ? '停用' : '启用'}
                            </Button>
                          )}
                          {canManageSuperAdmin && !isSelf && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => setDialog({ kind: 'privileged', user })}
                            >
                              <ShieldCheck size={14} aria-hidden />特权变更
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-4 py-3 text-xs text-slate-600">
            <span>共 {total} 位用户 · 第 {filters.page} / {totalPages} 页</span>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={loading || filters.page <= 1}
                onClick={() => setFilters(prev => ({ ...prev, page: Math.max(1, prev.page - 1) }))}
              >
                上一页
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={loading || filters.page >= totalPages}
                onClick={() => setFilters(prev => ({ ...prev, page: Math.min(totalPages, prev.page + 1) }))}
              >
                下一页
              </Button>
            </div>
          </div>
        </div>
      )}

      {dialog?.kind === 'create' && (
        <CreateUserDialog
          api={api}
          ordinaryRoles={ordinaryRoles}
          onClose={() => setDialog(null)}
          onCreated={created => handleMutationSuccess(`已创建用户「${created.displayName}」（${created.email}）。`)}
        />
      )}

      {dialog?.kind === 'edit' && (
        <EditProfileDialog
          api={api}
          user={dialog.user}
          roleMap={roleMap}
          onClose={() => setDialog(null)}
          onSaved={updated => handleMutationSuccess(`已更新「${updated.displayName}」的基本资料（v${updated.version}）。`)}
        />
      )}

      {dialog?.kind === 'roles' && (
        <AssignRolesDialog
          api={api}
          user={dialog.user}
          ordinaryRoles={ordinaryRoles}
          roleMap={roleMap}
          onClose={() => setDialog(null)}
          onSaved={updated => handleMutationSuccess(`已更新「${updated.displayName}」的普通角色，旧会话将失效。`)}
        />
      )}

      {dialog?.kind === 'status' && (
        <ToggleStatusDialog
          api={api}
          user={dialog.user}
          roleMap={roleMap}
          isLastActiveSuperAdmin={isLastActiveSuperAdmin(dialog.user)}
          onClose={() => setDialog(null)}
          onSaved={updated => handleMutationSuccess(
            updated.status === 'disabled'
              ? `已停用账号「${updated.displayName}」，其旧会话已失效。`
              : `已恢复启用账号「${updated.displayName}」。`,
          )}
        />
      )}

      {dialog?.kind === 'reset' && (
        <ResetPasswordDialog
          api={api}
          user={dialog.user}
          roleMap={roleMap}
          onClose={() => setDialog(null)}
          onSaved={updated => handleMutationSuccess(`已重置「${updated.displayName}」的密码，原密码与旧会话已失效。`)}
        />
      )}

      {dialog?.kind === 'privileged' && (
        <PrivilegedRoleDialog
          api={api}
          user={dialog.user}
          roleMap={roleMap}
          isLastActiveSuperAdmin={isLastActiveSuperAdmin(dialog.user)}
          onClose={() => setDialog(null)}
          onSaved={updated => handleMutationSuccess(`已完成「${updated.displayName}」的特权身份变更，审计已记录。`)}
        />
      )}

      {dialog?.kind === 'preview' && (
        <EffectivePermissionsDialog
          api={api}
          user={dialog.user}
          roleMap={roleMap}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}
