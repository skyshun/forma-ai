import { useId, useState, type FormEvent } from 'react';
import { Eye, EyeOff, ShieldAlert, TriangleAlert } from 'lucide-react';
import { Badge, Button, FormDialog } from '@forma-ai/ui';
import type { Api } from '../api.js';
import {
  formatAdminError,
  isReservedRole,
  reauthResponseSchema,
  roleDisplayName,
  userResponseSchema,
  type AdminRole,
  type AdminUser,
} from './adminApi.js';

const inputClass = 'h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600 disabled:bg-slate-50 disabled:text-slate-500';
const labelClass = 'block text-sm font-medium text-slate-700';

function PasswordField({
  id,
  name,
  label,
  value,
  onChange,
  autoComplete,
  hint,
  minLength,
  maxLength,
  required = true,
  disabled = false,
}: {
  id: string;
  name: string;
  label: string;
  value: string;
  onChange: (next: string) => void;
  autoComplete: 'new-password' | 'current-password';
  hint?: string;
  minLength?: number;
  maxLength?: number;
  required?: boolean;
  disabled?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className={labelClass}>
        {label}
        {required && <span aria-hidden className="ml-1 text-red-600">*</span>}
      </label>
      <div className="relative flex items-center">
        <input
          id={id}
          name={name}
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={e => onChange(e.target.value)}
          autoComplete={autoComplete}
          minLength={minLength}
          maxLength={maxLength}
          required={required}
          disabled={disabled}
          aria-describedby={hintId}
          className={inputClass + ' pr-10'}
        />
        <button
          type="button"
          aria-pressed={visible}
          aria-label={visible ? '隐藏密码' : '显示密码'}
          disabled={disabled}
          onClick={() => setVisible(v => !v)}
          className="absolute right-2 rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800 focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          {visible ? <EyeOff size={16} aria-hidden /> : <Eye size={16} aria-hidden />}
        </button>
      </div>
      {hint && <p id={hintId} className="text-xs text-slate-500">{hint}</p>}
    </div>
  );
}

function TargetSummary({ user, roleMap }: { user: AdminUser; roleMap: ReadonlyMap<string, AdminRole> }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-slate-900">{user.displayName || user.email}</span>
        <span className="font-mono text-xs text-slate-500">v{user.version}</span>
      </div>
      <p className="mt-0.5 break-all text-xs text-slate-600">{user.email}</p>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {user.roles.length === 0 ? (
          <Badge tone="default">无角色</Badge>
        ) : (
          user.roles.map(code => (
            <Badge key={code} tone={isReservedRole(code) ? 'secondary' : 'default'}>
              {roleDisplayName(code, roleMap)}
            </Badge>
          ))
        )}
        <Badge tone={user.status === 'active' ? 'success' : 'destructive'}>
          {user.status === 'active' ? '启用' : '已停用'}
        </Badge>
      </div>
    </div>
  );
}

export function CreateUserDialog({
  api,
  ordinaryRoles,
  onClose,
  onCreated,
}: {
  api: Api;
  ordinaryRoles: readonly AdminRole[];
  onClose: () => void;
  onCreated: (user: AdminUser) => void;
}) {
  const uid = useId();
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [selectedRoles, setSelectedRoles] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  function toggleRole(code: string) {
    setSelectedRoles(prev => (prev.includes(code) ? prev.filter(c => c !== code) : [...prev, code]));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (password.length < 12 || password.length > 72) {
      setError('初始密码长度须为 12 至 72 位字符。');
      return;
    }
    setError('');
    setBusy(true);
    try {
      const res = await api('/api/system/users', {
        method: 'POST',
        body: {
          email: email.trim(),
          displayName: displayName.trim(),
          password,
          roleCodes: selectedRoles,
        },
        suppressForbidden: true,
      });
      const parsed = userResponseSchema.parse(res);
      setPassword('');
      onCreated(parsed.user);
    } catch (err) {
      setError(formatAdminError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormDialog open title="新建用户" onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <form onSubmit={submit} className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor={`${uid}-email`} className={labelClass}>
            邮箱<span aria-hidden className="ml-1 text-red-600">*</span>
          </label>
          <input
            id={`${uid}-email`}
            name="email"
            type="email"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            required
            maxLength={254}
            disabled={busy}
            value={email}
            onChange={e => setEmail(e.target.value)}
            placeholder="member@company.com"
            className={inputClass}
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor={`${uid}-name`} className={labelClass}>
            显示名称<span aria-hidden className="ml-1 text-red-600">*</span>
          </label>
          <input
            id={`${uid}-name`}
            name="displayName"
            type="text"
            required
            maxLength={80}
            disabled={busy}
            value={displayName}
            onChange={e => setDisplayName(e.target.value)}
            placeholder="例如：张明"
            className={inputClass}
          />
        </div>

        <PasswordField
          id={`${uid}-password`}
          name="password"
          label="初始密码"
          value={password}
          onChange={setPassword}
          autoComplete="new-password"
          minLength={12}
          maxLength={72}
          hint="12 至 72 位字符；请通过安全渠道线下告知用户。"
          disabled={busy}
        />

        <fieldset className="space-y-2 rounded-xl border border-slate-200 p-3.5">
          <legend className="px-1 text-sm font-medium text-slate-700">普通角色（可选）</legend>
          {ordinaryRoles.length === 0 ? (
            <p className="text-xs text-slate-500">当前无可选普通角色，可在创建后再分配。</p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {ordinaryRoles.map(role => {
                const checked = selectedRoles.includes(role.code);
                const cid = `${uid}-role-${role.code}`;
                return (
                  <label
                    key={role.code}
                    htmlFor={cid}
                    className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm hover:bg-slate-50"
                  >
                    <input
                      id={cid}
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={() => toggleRole(role.code)}
                      className="size-4 accent-blue-600"
                    />
                    <span className="min-w-0 truncate text-slate-800">{role.name}</span>
                  </label>
                );
              })}
            </div>
          )}
          <p className="text-xs text-slate-500">
            保留身份（超级管理员 / 既有管理员）不可在新建时直接授予，须创建后由超级管理员经专用“特权变更”流程审批并重验密码。
          </p>
        </fieldset>

        {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" disabled={busy}>{busy ? '创建中…' : '确认创建'}</Button>
        </div>
      </form>
    </FormDialog>
  );
}

export function EditProfileDialog({
  api,
  user,
  roleMap,
  onClose,
  onSaved,
}: {
  api: Api;
  user: AdminUser;
  roleMap: ReadonlyMap<string, AdminRole>;
  onClose: () => void;
  onSaved: (user: AdminUser) => void;
}) {
  const uid = useId();
  const [displayName, setDisplayName] = useState(user.displayName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const res = await api(`/api/system/users/${user.id}`, {
        method: 'PATCH',
        body: {
          displayName: displayName.trim(),
          expectedVersion: user.version,
        },
        suppressForbidden: true,
      });
      onSaved(userResponseSchema.parse(res).user);
    } catch (err) {
      setError(formatAdminError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormDialog open title="编辑用户资料" onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <form onSubmit={submit} className="space-y-4">
        <TargetSummary user={user} roleMap={roleMap} />

        <div className="space-y-1.5">
          <label htmlFor={`${uid}-name`} className={labelClass}>
            显示名称<span aria-hidden className="ml-1 text-red-600">*</span>
          </label>
          <input
            id={`${uid}-name`}
            name="displayName"
            type="text"
            required
            maxLength={80}
            disabled={busy}
            value={displayName}
            onChange={e => setDisplayName(e.target.value)}
            className={inputClass}
          />
          <p className="text-xs text-slate-500">资料更新仅修改基本展示信息，不会改变角色、启用状态或密码。</p>
        </div>

        {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" disabled={busy}>{busy ? '保存中…' : '保存资料'}</Button>
        </div>
      </form>
    </FormDialog>
  );
}

export function AssignRolesDialog({
  api,
  user,
  ordinaryRoles,
  roleMap,
  onClose,
  onSaved,
}: {
  api: Api;
  user: AdminUser;
  ordinaryRoles: readonly AdminRole[];
  roleMap: ReadonlyMap<string, AdminRole>;
  onClose: () => void;
  onSaved: (user: AdminUser) => void;
}) {
  const uid = useId();
  const initialOrdinary = user.roles.filter(code => !isReservedRole(code));
  const reservedOnUser = user.roles.filter(code => isReservedRole(code));
  const [selected, setSelected] = useState<string[]>(initialOrdinary);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const added = selected.filter(code => !initialOrdinary.includes(code));
  const removed = initialOrdinary.filter(code => !selected.includes(code));

  function toggle(code: string) {
    setSelected(prev => (prev.includes(code) ? prev.filter(c => c !== code) : [...prev, code]));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const res = await api(`/api/system/users/${user.id}/roles`, {
        method: 'PUT',
        body: {
          roleCodes: selected,
          expectedVersion: user.version,
        },
        suppressForbidden: true,
      });
      onSaved(userResponseSchema.parse(res).user);
    } catch (err) {
      setError(formatAdminError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormDialog open title="分配普通角色" onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <form onSubmit={submit} className="space-y-4">
        <TargetSummary user={user} roleMap={roleMap} />

        {reservedOnUser.length > 0 && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs leading-5 text-amber-900">
            该账号持有的保留身份（{reservedOnUser.map(c => roleDisplayName(c, roleMap)).join('、')}）将保持不变；特权身份变更请使用“特权变更”入口。
          </div>
        )}

        <fieldset className="space-y-2 rounded-xl border border-slate-200 p-3.5">
          <legend className="px-1 text-sm font-medium text-slate-700">勾选普通角色</legend>
          {ordinaryRoles.length === 0 ? (
            <p className="text-xs text-slate-500">暂无可分配的普通角色。</p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {ordinaryRoles.map(role => {
                const cid = `${uid}-assign-${role.code}`;
                return (
                  <label
                    key={role.code}
                    htmlFor={cid}
                    className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm hover:bg-slate-50"
                  >
                    <input
                      id={cid}
                      type="checkbox"
                      checked={selected.includes(role.code)}
                      disabled={busy}
                      onChange={() => toggle(role.code)}
                      className="size-4 accent-blue-600"
                    />
                    <span className="min-w-0 truncate text-slate-800">{role.name}</span>
                  </label>
                );
              })}
            </div>
          )}
        </fieldset>

        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs leading-5 text-slate-700">
          <p className="font-medium text-slate-900">变更影响预览</p>
          <p className="mt-1">
            新增：{added.length > 0 ? added.map(c => roleDisplayName(c, roleMap)).join('、') : '无'}
            {' ｜ '}
            移除：{removed.length > 0 ? removed.map(c => roleDisplayName(c, roleMap)).join('、') : '无'}
          </p>
          <p className="mt-1 text-slate-500">保存后将立即刷新目标账号授权版本，旧会话与已签发委托随之失效。</p>
        </div>

        {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" disabled={busy}>{busy ? '保存中…' : '确认分配'}</Button>
        </div>
      </form>
    </FormDialog>
  );
}

export function ToggleStatusDialog({
  api,
  user,
  roleMap,
  isLastActiveSuperAdmin,
  onClose,
  onSaved,
}: {
  api: Api;
  user: AdminUser;
  roleMap: ReadonlyMap<string, AdminRole>;
  isLastActiveSuperAdmin: boolean;
  onClose: () => void;
  onSaved: (user: AdminUser) => void;
}) {
  const uid = useId();
  const nextStatus = user.status === 'active' ? 'disabled' : 'active';
  const disabling = nextStatus === 'disabled';
  const blockedLastSuperAdmin = disabling && isLastActiveSuperAdmin;
  const needsReauth = disabling && user.isProtected;
  const [operatorPassword, setOperatorPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || blockedLastSuperAdmin) return;
    setError('');
    setBusy(true);
    try {
      let reauthToken: string | undefined;
      if (needsReauth) {
        if (!operatorPassword) {
          setError('停用受保护账号须验证当前操作者密码。');
          setBusy(false);
          return;
        }
        const reauth = await api('/api/system/reauth', {
          method: 'POST',
          body: {
            password: operatorPassword,
            action: 'disable_protected_user',
            targetUserId: user.id,
            expectedVersion: user.version,
          },
          suppressUnauthorized: true,
          suppressForbidden: true,
        });
        reauthToken = reauthResponseSchema.parse(reauth).reauthToken;
      }
      const res = await api(`/api/system/users/${user.id}/status`, {
        method: 'POST',
        body: {
          status: nextStatus,
          expectedVersion: user.version,
          ...(reauthToken ? { reauthToken } : {}),
        },
        suppressForbidden: true,
      });
      setOperatorPassword('');
      onSaved(userResponseSchema.parse(res).user);
    } catch (err) {
      setError(formatAdminError(err, needsReauth ? 'reauth' : 'default'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormDialog
      open
      title={disabling ? '停用用户账号' : '恢复启用用户账号'}
      onOpenChange={open => { if (!open && !busy) onClose(); }}
    >
      <form onSubmit={submit} className="space-y-4">
        <TargetSummary user={user} roleMap={roleMap} />

        <div className={`rounded-xl border p-3.5 text-sm leading-6 ${
          disabling ? 'border-amber-200 bg-amber-50 text-amber-950' : 'border-emerald-200 bg-emerald-50 text-emerald-950'
        }`}>
          <p className="font-medium">
            状态变更：{user.status === 'active' ? '启用' : '已停用'} → {disabling ? '已停用' : '启用'}
          </p>
          <p className="mt-1 text-xs">
            {disabling
              ? '停用后该账号将无法登录，所有现有登录会话及排队中的受托操作将立即失效。'
              : '恢复启用后，该账号可重新登录并按最新角色权限访问系统。'}
          </p>
        </div>

        {blockedLastSuperAdmin && (
          <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3.5 text-sm text-red-800">
            <TriangleAlert size={18} aria-hidden className="mt-0.5 shrink-0" />
            <span>操作已阻止：该账号是系统唯一启用中的超级管理员，为防止系统锁死，禁止停用。</span>
          </div>
        )}

        {needsReauth && !blockedLastSuperAdmin && (
          <PasswordField
            id={`${uid}-reauth`}
            name="operatorPassword"
            label="当前操作者密码（二次身份验证）"
            value={operatorPassword}
            onChange={setOperatorPassword}
            autoComplete="current-password"
            hint="目标属于受保护管理员账号，须再次验证您的登录密码后方可停用。"
            disabled={busy}
          />
        )}

        {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button
            type="submit"
            variant={disabling ? 'destructive' : 'primary'}
            disabled={busy || blockedLastSuperAdmin}
          >
            {busy ? '处理中…' : disabling ? '确认停用' : '确认启用'}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}

export function ResetPasswordDialog({
  api,
  user,
  roleMap,
  onClose,
  onSaved,
}: {
  api: Api;
  user: AdminUser;
  roleMap: ReadonlyMap<string, AdminRole>;
  onClose: () => void;
  onSaved: (user: AdminUser) => void;
}) {
  const uid = useId();
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [operatorPassword, setOperatorPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const needsReauth = user.isProtected;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (newPassword.length < 12 || newPassword.length > 72) {
      setError('新密码长度须为 12 至 72 位字符。');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致。');
      return;
    }
    setError('');
    setBusy(true);
    let step: 'reauth' | 'default' = 'default';
    try {
      let reauthToken: string | undefined;
      if (needsReauth) {
        if (!operatorPassword) {
          setError('重置受保护账号密码须验证当前操作者密码。');
          setBusy(false);
          return;
        }
        step = 'reauth';
        const reauth = await api('/api/system/reauth', {
          method: 'POST',
          body: {
            password: operatorPassword,
            action: 'reset_protected_password',
            targetUserId: user.id,
            expectedVersion: user.version,
          },
          suppressUnauthorized: true,
          suppressForbidden: true,
        });
        reauthToken = reauthResponseSchema.parse(reauth).reauthToken;
      }
      step = 'default';
      const res = await api(`/api/system/users/${user.id}/reset-password`, {
        method: 'POST',
        body: {
          newPassword,
          expectedVersion: user.version,
          ...(reauthToken ? { reauthToken } : {}),
        },
        suppressForbidden: true,
      });
      setNewPassword('');
      setConfirmPassword('');
      setOperatorPassword('');
      onSaved(userResponseSchema.parse(res).user);
    } catch (err) {
      setError(formatAdminError(err, step));
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormDialog open title="重置用户密码" onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <form onSubmit={submit} className="space-y-4">
        <TargetSummary user={user} roleMap={roleMap} />

        <p className="rounded-lg bg-amber-50 px-3.5 py-2.5 text-xs leading-5 text-amber-900">
          重置密码后，该账号的原密码及所有已签发的登录会话将立即失效；审计日志不会记录任何明文密码。
        </p>

        <PasswordField
          id={`${uid}-new-pw`}
          name="newPassword"
          label="新密码"
          value={newPassword}
          onChange={setNewPassword}
          autoComplete="new-password"
          minLength={12}
          maxLength={72}
          hint="12 至 72 位字符。"
          disabled={busy}
        />

        <PasswordField
          id={`${uid}-confirm-pw`}
          name="confirmPassword"
          label="确认新密码"
          value={confirmPassword}
          onChange={setConfirmPassword}
          autoComplete="new-password"
          minLength={12}
          maxLength={72}
          disabled={busy}
        />

        {needsReauth && (
          <PasswordField
            id={`${uid}-reauth`}
            name="operatorPassword"
            label="当前操作者密码（二次身份验证）"
            value={operatorPassword}
            onChange={setOperatorPassword}
            autoComplete="current-password"
            hint="目标账号属于受保护身份，须验证您的当前密码。"
            disabled={busy}
          />
        )}

        {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" variant="destructive" disabled={busy}>{busy ? '重置中…' : '确认重置密码'}</Button>
        </div>
      </form>
    </FormDialog>
  );
}

export function PrivilegedRoleDialog({
  api,
  user,
  roleMap,
  isLastActiveSuperAdmin,
  onClose,
  onSaved,
}: {
  api: Api;
  user: AdminUser;
  roleMap: ReadonlyMap<string, AdminRole>;
  isLastActiveSuperAdmin: boolean;
  onClose: () => void;
  onSaved: (user: AdminUser) => void;
}) {
  const uid = useId();
  const [roleCode, setRoleCode] = useState<'super_admin' | 'admin'>('super_admin');
  const hasSelectedRole = user.roles.includes(roleCode);
  const operation: 'grant' | 'revoke' = hasSelectedRole ? 'revoke' : 'grant';
  const blockedLastSuperAdmin = roleCode === 'super_admin' && operation === 'revoke' && isLastActiveSuperAdmin;

  const afterRoles = operation === 'grant'
    ? [...user.roles, roleCode]
    : user.roles.filter(code => code !== roleCode);

  const [reason, setReason] = useState('');
  const [operatorPassword, setOperatorPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || blockedLastSuperAdmin) return;
    const trimmedReason = reason.trim();
    if (trimmedReason.length < 2) {
      setError('请填写不少于 2 个字符的变更原因，以便审计追踪。');
      return;
    }
    if (!operatorPassword) {
      setError('请输入当前超级管理员密码完成二次身份验证。');
      return;
    }
    setError('');
    setBusy(true);
    let step: 'reauth' | 'default' = 'reauth';
    try {
      const reauth = await api('/api/system/reauth', {
        method: 'POST',
        body: {
          password: operatorPassword,
          action: 'change_privileged_role',
          targetUserId: user.id,
          expectedVersion: user.version,
        },
        suppressUnauthorized: true,
        suppressForbidden: true,
      });
      const { reauthToken } = reauthResponseSchema.parse(reauth);

      step = 'default';
      const res = await api(`/api/system/users/${user.id}/privileged-roles`, {
        method: 'POST',
        body: {
          roleCode,
          operation,
          expectedVersion: user.version,
          reauthToken,
          reason: trimmedReason,
        },
        suppressForbidden: true,
      });
      setOperatorPassword('');
      setReason('');
      onSaved(userResponseSchema.parse(res).user);
    } catch (err) {
      setError(formatAdminError(err, step));
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormDialog open title="特权身份变更确认" onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <form onSubmit={submit} className="space-y-4">
        <div className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50/80 p-3.5 text-xs leading-5 text-red-900">
          <ShieldAlert size={18} aria-hidden className="mt-0.5 shrink-0 text-red-600" />
          <div>
            <p className="font-semibold">高危人工授权操作</p>
            <p className="mt-0.5">
              仅超级管理员可在可信管理界面执行特权身份变更。该操作绑定目标版本（v{user.version}）与一次性重验令牌，并写入不可篡改审计日志。
            </p>
          </div>
        </div>

        <TargetSummary user={user} roleMap={roleMap} />

        <fieldset className="space-y-2 rounded-xl border border-slate-200 p-3.5">
          <legend className="px-1 text-sm font-medium text-slate-700">选择要变更的特权身份</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {(['super_admin', 'admin'] as const).map(code => {
              const held = user.roles.includes(code);
              const rid = `${uid}-priv-${code}`;
              return (
                <label
                  key={code}
                  htmlFor={rid}
                  className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-sm ${
                    roleCode === code ? 'border-blue-600 bg-blue-50/60' : 'border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <input
                    id={rid}
                    type="radio"
                    name="privilegedRole"
                    value={code}
                    checked={roleCode === code}
                    disabled={busy}
                    onChange={() => { setRoleCode(code); setError(''); }}
                    className="mt-0.5 size-4 accent-blue-600"
                  />
                  <span>
                    <span className="block font-medium text-slate-900">{roleDisplayName(code, roleMap)}</span>
                    <span className="block text-xs text-slate-500">
                      当前{held ? '已持有 → 本次将撤销' : '未持有 → 本次将授予'}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>

        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs leading-5 text-slate-700">
          <p className="font-semibold text-slate-900">
            变更差异：{operation === 'grant' ? '授予' : '撤销'}「{roleDisplayName(roleCode, roleMap)}」
          </p>
          <p className="mt-1">
            变更前：{user.roles.length > 0 ? user.roles.map(c => roleDisplayName(c, roleMap)).join('、') : '无角色'}
          </p>
          <p className="mt-0.5">
            变更后：{afterRoles.length > 0 ? afterRoles.map(c => roleDisplayName(c, roleMap)).join('、') : '无角色'}
          </p>
          <p className="mt-1.5 text-slate-600">
            {roleCode === 'super_admin' && operation === 'grant'
              ? '影响：目标账号将获得平台最高管理权（含维护其他管理员与安全配置），旧会话立即失效。'
              : roleCode === 'super_admin' && operation === 'revoke'
                ? '影响：目标账号将失去超级管理员权限，旧会话立即失效；系统将强制校验至少保留一名活跃超级管理员。'
                : operation === 'grant'
                  ? '影响：目标账号将获得既有管理员兼容身份（模型配置与业务全权），旧会话立即失效。'
                  : '影响：目标账号将失去既有管理员兼容身份，旧会话立即失效。'}
          </p>
        </div>

        {blockedLastSuperAdmin && (
          <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3.5 text-sm text-red-800">
            <TriangleAlert size={18} aria-hidden className="mt-0.5 shrink-0" />
            <span>操作已阻止：该账号是系统唯一启用中的超级管理员，禁止撤销最后一名超级管理员身份。</span>
          </div>
        )}

        <div className="space-y-1.5">
          <label htmlFor={`${uid}-reason`} className={labelClass}>
            变更原因<span aria-hidden className="ml-1 text-red-600">*</span>
          </label>
          <input
            id={`${uid}-reason`}
            name="reason"
            type="text"
            required
            minLength={2}
            maxLength={256}
            disabled={busy || blockedLastSuperAdmin}
            value={reason}
            onChange={e => setReason(e.target.value)}
            placeholder="例如：岗位交接新增平台超级管理员"
            className={inputClass}
          />
        </div>

        <PasswordField
          id={`${uid}-reauth`}
          name="operatorPassword"
          label="当前超级管理员密码（二次身份验证）"
          value={operatorPassword}
          onChange={setOperatorPassword}
          autoComplete="current-password"
          hint="验证通过后将签发一次性重验令牌，仅对本次目标及版本有效。"
          disabled={busy || blockedLastSuperAdmin}
        />

        {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button
            type="submit"
            variant="destructive"
            disabled={busy || blockedLastSuperAdmin}
          >
            {busy ? '验证并提交中…' : operation === 'grant' ? '验证并确认授予' : '验证并确认撤销'}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}
