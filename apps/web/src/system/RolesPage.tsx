import { useEffect, useId, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Shield,
  Trash2,
  Users,
} from 'lucide-react';
import { Badge, Button } from '@forma-ai/ui';
import type { Api, Session } from '../api.js';
import {
  diffPermissions,
  formatAdminError,
  isReservedRole,
  listRolesResponseSchema,
  listUsersResponseSchema,
  permissionCatalogResponseSchema,
  roleResponseSchema,
  type AdminRole,
  type AdminUser,
  type AiCapability,
  type PermissionItem,
} from './adminApi.js';
import { PermissionMatrix } from './PermissionMatrix.js';
import { CreateRoleDialog, DeleteRoleDialog } from './RoleDialogs.js';
import { RolePolicyEditor } from './RolePolicyEditor.js';

export default function RolesPage({ api, session }: { api: Api; session: Session }) {
  const nameInputId = useId();
  const membersCaptionId = useId();

  const permissions = session.permissions;
  const canWriteRoles = permissions.includes('sys:role:write');
  const canManagePolicies = permissions.includes('sys:policy:manage');
  const canReadUsers = permissions.includes('sys:user:read');
  const isSuperAdmin = session.roles.includes('super_admin') || permissions.includes('sys:super_admin:manage');
  const [activeTab, setActiveTab] = useState<'permissions' | 'policies'>('permissions');

  const [roles, setRoles] = useState<AdminRole[]>();
  const [catalogPermissions, setCatalogPermissions] = useState<PermissionItem[]>([]);
  const [catalogAiCapabilities, setCatalogAiCapabilities] = useState<AiCapability[]>([]);
  const [selectedRoleId, setSelectedRoleId] = useState<string>('');
  const [draftName, setDraftName] = useState('');
  const [draftPermissions, setDraftPermissions] = useState<string[]>([]);

  const [members, setMembers] = useState<AdminUser[]>();
  const [membersTotal, setMembersTotal] = useState(0);
  const [membersLoading, setMembersLoading] = useState(false);

  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<AdminRole | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);

    Promise.all([
      api('/api/system/roles', { signal, suppressForbidden: true }),
      api('/api/system/permissions', { signal, suppressForbidden: true }),
    ])
      .then(([rolesData, catalogData]) => {
        if (signal.aborted) return;
        const parsedRoles = listRolesResponseSchema.parse(rolesData).roles;
        const parsedCatalog = permissionCatalogResponseSchema.parse(catalogData);
        setRoles(parsedRoles);
        setCatalogPermissions(parsedCatalog.permissions);
        setCatalogAiCapabilities(parsedCatalog.aiCapabilities);
        setSelectedRoleId(prev => {
          if (prev && parsedRoles.some(r => r.id === prev)) return prev;
          return parsedRoles[0]?.id ?? '';
        });
        setError('');
      })
      .catch(err => {
        if (!signal.aborted) setError(formatAdminError(err));
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [api, revision]);

  const selectedRole = useMemo(
    () => roles?.find(r => r.id === selectedRoleId) ?? roles?.[0],
    [roles, selectedRoleId],
  );

  // Sync draft state when switching roles or after server reload.
  useEffect(() => {
    if (!selectedRole) {
      setDraftName('');
      setDraftPermissions([]);
      return;
    }
    setDraftName(selectedRole.name);
    setDraftPermissions([...selectedRole.permissions]);
  }, [selectedRole]);

  // Load members for selected role when operator has sys:user:read.
  useEffect(() => {
    if (!selectedRole || !canReadUsers) {
      setMembers(undefined);
      setMembersTotal(0);
      return;
    }
    const controller = new AbortController();
    setMembersLoading(true);
    api(`/api/system/users?roleCode=${encodeURIComponent(selectedRole.code)}&page=1&pageSize=20`, {
      signal: controller.signal,
      suppressForbidden: true,
    })
      .then(data => {
        if (controller.signal.aborted) return;
        const parsed = listUsersResponseSchema.parse(data);
        setMembers(parsed.users);
        setMembersTotal(parsed.total);
      })
      .catch(() => {
        if (!controller.signal.aborted) setMembers([]);
      })
      .finally(() => {
        if (!controller.signal.aborted) setMembersLoading(false);
      });
    return () => controller.abort();
  }, [api, canReadUsers, selectedRole, revision]);

  const permissionLabelMap = useMemo(
    () => new Map(catalogPermissions.map(item => [item.code, item.label])),
    [catalogPermissions],
  );

  const isOwnRole = selectedRole ? session.roles.includes(selectedRole.code) : false;
  const isProtectedRole = selectedRole ? (selectedRole.isReserved || selectedRole.isProtected || isReservedRole(selectedRole.code)) : false;
  const canEditSelected = Boolean(selectedRole && canWriteRoles && !isProtectedRole && !isOwnRole);

  const diff = useMemo(
    () => diffPermissions(selectedRole?.permissions ?? [], draftPermissions),
    [selectedRole, draftPermissions],
  );
  const nameChanged = Boolean(selectedRole && draftName.trim() !== selectedRole.name);
  const hasUnsavedChanges = nameChanged || diff.added.length > 0 || diff.removed.length > 0;

  function reload(keepNotice = false) {
    if (!keepNotice) setNotice('');
    setError('');
    setRevision(n => n + 1);
  }

  function resetDraft() {
    if (!selectedRole) return;
    setDraftName(selectedRole.name);
    setDraftPermissions([...selectedRole.permissions]);
    setError('');
  }

  async function saveSelectedRole() {
    if (!selectedRole || !canEditSelected || saving || !hasUnsavedChanges) return;
    const trimmedName = draftName.trim();
    if (!trimmedName) {
      setError('角色名称不能为空。');
      return;
    }
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await api(`/api/system/roles/${selectedRole.id}`, {
        method: 'PATCH',
        body: {
          name: trimmedName,
          permissions: draftPermissions,
          expectedVersion: selectedRole.version,
        },
        suppressForbidden: true,
      });
      const updated = roleResponseSchema.parse(res).role;
      setNotice(`已保存角色「${updated.name}」（v${updated.version}），前端菜单与 AI 授权目录将同步生效。`);
      reload(true);
    } catch (err) {
      setError(formatAdminError(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-950">角色管理</h1>
          <p className="mt-2 text-sm leading-6 text-slate-600">
            维护普通角色、动态资源操作矩阵及 AI 使用范围。平台保留角色受保护，新增业务模块默认关闭，保存后前端与 AI 权限同步生效。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="icon"
            aria-label="刷新角色与权限目录"
            title="刷新角色与权限目录"
            disabled={loading || saving}
            onClick={() => reload()}
          >
            <RefreshCw size={16} aria-hidden />
          </Button>
          {canWriteRoles && (
            <Button disabled={loading || saving} onClick={() => { setNotice(''); setCreateOpen(true); }}>
              <Plus size={16} aria-hidden />新建角色
            </Button>
          )}
        </div>
      </header>

      {notice && (
        <p role="status" className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          <CheckCircle2 size={16} aria-hidden className="shrink-0" />
          {notice}
        </p>
      )}

      {error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <span>{error}</span>
          <Button size="sm" variant="outline" onClick={() => reload()}>刷新最新数据</Button>
        </div>
      )}

      {loading && !roles && (
        <p role="status" className="p-8 text-center text-sm text-slate-500">正在加载角色与动态权限目录…</p>
      )}

      {roles && roles.length > 0 && (
        <div className="grid gap-5 lg:grid-cols-[270px_minmax(0,1fr)]">
          {/* Role List Sidebar */}
          <aside aria-label="角色列表" className="space-y-2 rounded-2xl border border-slate-200 bg-white p-3 shadow-xs">
            <div className="px-2 py-1 text-xs font-medium text-slate-500">
              工作区角色（{roles.length}）
            </div>
            <div className="space-y-1">
              {roles.map(role => {
                const active = selectedRole?.id === role.id;
                const reserved = role.isReserved || role.isProtected || isReservedRole(role.code);
                const own = session.roles.includes(role.code);
                return (
                  <button
                    key={role.id}
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    onClick={() => { setSelectedRoleId(role.id); setError(''); setNotice(''); }}
                    className={`w-full cursor-pointer rounded-xl border px-3 py-2.5 text-left transition-colors ${
                      active
                        ? 'border-blue-300 bg-blue-50/80 text-blue-950'
                        : 'border-transparent hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 font-semibold text-sm text-slate-900">
                        <Shield size={14} aria-hidden className={reserved ? 'text-amber-600' : 'text-slate-400'} />
                        {role.name}
                      </span>
                      <span className="text-xs text-slate-500">{role.memberCount} 人</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[11px] text-slate-500">{role.code}</span>
                      <span className="font-mono text-[11px] text-slate-400">v{role.version}</span>
                      {reserved && <Badge tone="warning">保留受保护</Badge>}
                      {own && <Badge tone="secondary">当前持有</Badge>}
                    </div>
                  </button>
                );
              })}
            </div>
          </aside>

          {/* Role Detail & Matrix Pane */}
          {selectedRole && (
            <div className="space-y-5 min-w-0">
              <section className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs sm:p-6">
                <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-4">
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {canEditSelected ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <label htmlFor={nameInputId} className="sr-only">角色名称</label>
                          <input
                            id={nameInputId}
                            type="text"
                            value={draftName}
                            maxLength={80}
                            disabled={saving}
                            onChange={e => setDraftName(e.target.value)}
                            className="h-9 rounded-lg border border-slate-300 bg-white px-3 text-base font-semibold text-slate-950 focus-visible:outline-2 focus-visible:outline-blue-600"
                          />
                        </div>
                      ) : (
                        <h2 className="text-lg font-semibold text-slate-950">{selectedRole.name}</h2>
                      )}
                      <Badge tone="default">{selectedRole.code}</Badge>
                      <Badge tone="default">{`v${selectedRole.version}`}</Badge>
                      {isProtectedRole && <Badge tone="warning">保留受保护</Badge>}
                      {isOwnRole && <Badge tone="secondary">当前持有</Badge>}
                    </div>
                    <p className="text-xs text-slate-500">
                      已授予 {draftPermissions.length} 项权限 · 关联成员 {selectedRole.memberCount} 人
                    </p>
                  </div>

                  {canEditSelected && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-red-700"
                      disabled={saving}
                      onClick={() => setDeleteTarget(selectedRole)}
                    >
                      <Trash2 size={14} aria-hidden />删除角色
                    </Button>
                  )}
                </div>

                {isProtectedRole && (
                  <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-950">
                    <Lock size={15} aria-hidden className="mt-0.5 shrink-0 text-amber-700" />
                    <span>
                      该角色属于平台保留/受保护角色，禁止编辑定义、复制提权或删除。超级管理员及既有管理员身份仅可通过「用户管理 → 特权变更」人工授予或撤销。
                    </span>
                  </div>
                )}

                {!isProtectedRole && isOwnRole && (
                  <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-950">
                    <Lock size={15} aria-hidden className="mt-0.5 shrink-0 text-amber-700" />
                    <span>
                      当前账号持有此角色。为防止自行提权或修改自身授权，禁止编辑或删除本人所属角色，请由其他有权管理员办理。
                    </span>
                  </div>
                )}

                <div role="tablist" aria-label="角色配置视图" className="flex flex-wrap gap-2 border-b border-slate-200 pb-3">
                  <button
                    type="button"
                    role="tab"
                    id="tab-role-permissions"
                    aria-selected={activeTab === 'permissions'}
                    aria-controls="panel-role-permissions"
                    onClick={() => setActiveTab('permissions')}
                    className={`cursor-pointer rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${
                      activeTab === 'permissions'
                        ? 'bg-blue-600 text-white'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200/80'
                    }`}
                  >
                    功能与操作权限
                  </button>
                  <button
                    type="button"
                    role="tab"
                    id="tab-role-policies"
                    aria-selected={activeTab === 'policies'}
                    aria-controls="panel-role-policies"
                    onClick={() => setActiveTab('policies')}
                    className={`cursor-pointer rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${
                      activeTab === 'policies'
                        ? 'bg-blue-600 text-white'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200/80'
                    }`}
                  >
                    字段与行数据策略
                  </button>
                </div>

                {activeTab === 'permissions' ? (
                  <div id="panel-role-permissions" role="tabpanel" aria-labelledby="tab-role-permissions" className="space-y-5">
                    {!isProtectedRole && !isOwnRole && !canWriteRoles && (
                      <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-600">
                        当前账号仅具备角色查看权限，所有权限矩阵为只读展示。
                      </div>
                    )}

                    <PermissionMatrix
                      catalogPermissions={catalogPermissions}
                      catalogAiCapabilities={catalogAiCapabilities}
                      selectedPermissions={draftPermissions}
                      onChange={setDraftPermissions}
                      readOnly={!canEditSelected || saving}
                      isSuperAdmin={isSuperAdmin}
                      operatorPermissions={permissions}
                    />

                    {/* Unsaved Change Diff & Commit Bar */}
                    {canEditSelected && hasUnsavedChanges && (
                      <div
                        aria-label="变更差异预览"
                        className="space-y-3 rounded-xl border border-blue-200 bg-blue-50/70 p-4 text-xs leading-5 text-slate-800"
                      >
                        <p className="font-semibold text-blue-950">待保存变更差异（当前版本 v{selectedRole.version}）</p>
                        {nameChanged && (
                          <p>
                            名称变更：<span className="line-through text-slate-500">{selectedRole.name}</span> →{' '}
                            <span className="font-semibold text-slate-900">{draftName.trim()}</span>
                          </p>
                        )}
                        {diff.added.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-emerald-800">新增权限（+{diff.added.length}）：</span>
                            {diff.added.map(code => (
                              <Badge key={code} tone="success">
                                {permissionLabelMap.get(code) ?? code}
                              </Badge>
                            ))}
                          </div>
                        )}
                        {diff.removed.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-rose-800">移除权限（-{diff.removed.length}）：</span>
                            {diff.removed.map(code => (
                              <Badge key={code} tone="destructive">
                                {permissionLabelMap.get(code) ?? code}
                              </Badge>
                            ))}
                          </div>
                        )}
                        <p className="text-slate-600">
                          保存后将自动递增全部 {selectedRole.memberCount} 名成员的授权版本，前端菜单、数据接口与 AI 委托将按最新权限同步复核，旧会话与已撤销委托立即失效。
                        </p>
                        <div className="flex flex-wrap justify-end gap-2 pt-1">
                          <Button type="button" size="sm" variant="outline" disabled={saving} onClick={resetDraft}>
                            <RotateCcw size={14} aria-hidden />撤销修改
                          </Button>
                          <Button type="button" size="sm" disabled={saving} onClick={saveSelectedRole}>
                            <Save size={14} aria-hidden />{saving ? '保存中…' : '保存角色变更'}
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div id="panel-role-policies" role="tabpanel" aria-labelledby="tab-role-policies">
                    <RolePolicyEditor
                      api={api}
                      role={selectedRole}
                      canManagePolicies={canManagePolicies}
                      isProtectedRole={isProtectedRole}
                      isOwnRole={isOwnRole}
                      reloadKey={revision}
                      onSaved={(updatedRole, message) => {
                        setRoles(prev => prev?.map(r => (r.id === updatedRole.id ? updatedRole : r)));
                        setNotice(message);
                        setError('');
                      }}
                    />
                  </div>
                )}
              </section>

              {/* Role Members Panel */}
              <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs sm:p-6">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                    <Users size={15} aria-hidden className="text-slate-500" />
                    角色成员列表（{canReadUsers ? membersTotal : selectedRole.memberCount}）
                  </h3>
                </div>

                {!canReadUsers ? (
                  <p className="text-xs text-slate-500">
                    需具备“查看用户（sys:user:read）”权限方可查看成员明细；当前共关联 {selectedRole.memberCount} 名成员。
                  </p>
                ) : membersLoading ? (
                  <p role="status" className="text-xs text-slate-500">正在加载成员列表…</p>
                ) : !members || members.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-slate-200 py-6 text-center text-xs text-slate-500">
                    当前暂无成员分配此角色。
                  </p>
                ) : (
                  <div
                    tabIndex={0}
                    role="region"
                    aria-labelledby={membersCaptionId}
                    className="admin-table-wrap rounded-xl border border-slate-200"
                  >
                    <table className="w-full min-w-[520px] border-separate border-spacing-0 text-left text-xs">
                      <caption id={membersCaptionId} className="sr-only">当前角色成员列表</caption>
                      <thead>
                        <tr className="bg-slate-50 font-medium text-slate-600">
                          <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">成员</th>
                          <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">邮箱</th>
                          <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">状态</th>
                          <th scope="col" className="border-b border-slate-200 px-3.5 py-2.5">授权版本</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {members.map(member => (
                          <tr key={member.id}>
                            <th scope="row" className="px-3.5 py-2.5 font-medium text-slate-900">
                              {member.displayName || member.email}
                            </th>
                            <td className="px-3.5 py-2.5 font-mono text-slate-600">{member.email}</td>
                            <td className="px-3.5 py-2.5">
                              <Badge tone={member.status === 'active' ? 'success' : 'destructive'}>
                                {member.status === 'active' ? '启用' : '已停用'}
                              </Badge>
                            </td>
                            <td className="px-3.5 py-2.5 font-mono text-slate-500">auth v{member.authVersion}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      )}

      {createOpen && (
        <CreateRoleDialog
          api={api}
          catalogPermissions={catalogPermissions}
          catalogAiCapabilities={catalogAiCapabilities}
          isSuperAdmin={isSuperAdmin}
          operatorPermissions={permissions}
          onClose={() => setCreateOpen(false)}
          onCreated={created => {
            setCreateOpen(false);
            setSelectedRoleId(created.id);
            setNotice(`已创建普通角色「${created.name}」（${created.code}）。`);
            reload(true);
          }}
        />
      )}

      {deleteTarget && (
        <DeleteRoleDialog
          api={api}
          role={deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={() => {
            const removedName = deleteTarget.name;
            setDeleteTarget(null);
            setSelectedRoleId('');
            setNotice(`已删除普通角色「${removedName}」，受影响成员旧会话将立即失效。`);
            reload(true);
          }}
        />
      )}
    </div>
  );
}
