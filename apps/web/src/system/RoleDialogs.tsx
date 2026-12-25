import { useId, useState, type FormEvent } from 'react';
import { TriangleAlert } from 'lucide-react';
import { Button, FormDialog } from '@forma-ai/ui';
import type { Api } from '../api.js';
import {
  formatAdminError,
  isReservedRole,
  roleResponseSchema,
  type AdminRole,
  type AiCapability,
  type PermissionItem,
} from './adminApi.js';
import { PermissionMatrix } from './PermissionMatrix.js';

const ROLE_CODE_RE = /^[a-z][a-z0-9_-]{1,48}$/;
const inputClass = 'h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600 disabled:bg-slate-50';

export function CreateRoleDialog({
  api,
  catalogPermissions,
  catalogAiCapabilities,
  isSuperAdmin,
  operatorPermissions,
  onClose,
  onCreated,
}: {
  api: Api;
  catalogPermissions: readonly PermissionItem[];
  catalogAiCapabilities: readonly AiCapability[];
  isSuperAdmin: boolean;
  operatorPermissions: readonly string[];
  onClose: () => void;
  onCreated: (role: AdminRole) => void;
}) {
  const uid = useId();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [permissions, setPermissions] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const normalizedCode = code.trim().toLowerCase();
    if (!ROLE_CODE_RE.test(normalizedCode)) {
      setError('角色标识须以小写字母开头，仅含小写字母、数字、下划线或连字符（2–49 位）。');
      return;
    }
    if (isReservedRole(normalizedCode)) {
      setError('禁止创建或复制平台保留身份标识（super_admin / admin）。');
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('请填写角色显示名称。');
      return;
    }
    setError('');
    setBusy(true);
    try {
      const res = await api('/api/system/roles', {
        method: 'POST',
        body: {
          code: normalizedCode,
          name: trimmedName,
          permissions,
        },
        suppressForbidden: true,
      });
      onCreated(roleResponseSchema.parse(res).role);
    } catch (err) {
      setError(formatAdminError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormDialog open mode="drawer" title="新建普通角色" onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <form onSubmit={submit} className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor={`${uid}-code`} className="block text-sm font-medium text-slate-700">
            角色标识<span aria-hidden className="ml-1 text-red-600">*</span>
          </label>
          <input
            id={`${uid}-code`}
            name="code"
            type="text"
            required
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            disabled={busy}
            value={code}
            onChange={e => setCode(e.target.value)}
            placeholder="例如：supplier_reviewer"
            className={inputClass + ' font-mono'}
          />
          <p className="text-xs text-slate-500">
            唯一稳定标识（小写字母/数字/`_`/`-`），禁止使用 `super_admin` 或 `admin`。
          </p>
        </div>

        <div className="space-y-1.5">
          <label htmlFor={`${uid}-name`} className="block text-sm font-medium text-slate-700">
            角色名称<span aria-hidden className="ml-1 text-red-600">*</span>
          </label>
          <input
            id={`${uid}-name`}
            name="name"
            type="text"
            required
            maxLength={80}
            disabled={busy}
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder="例如：供应商审核员"
            className={inputClass}
          />
        </div>

        <PermissionMatrix
          compact
          catalogPermissions={catalogPermissions}
          catalogAiCapabilities={catalogAiCapabilities}
          selectedPermissions={permissions}
          onChange={setPermissions}
          readOnly={busy}
          isSuperAdmin={isSuperAdmin}
          operatorPermissions={operatorPermissions}
        />

        {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" disabled={busy}>{busy ? '创建中…' : '确认创建'}</Button>
        </div>
      </form>
    </FormDialog>
  );
}

export function DeleteRoleDialog({
  api,
  role,
  onClose,
  onDeleted,
}: {
  api: Api;
  role: AdminRole;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      await api(`/api/system/roles/${role.id}`, {
        method: 'DELETE',
        body: { expectedVersion: role.version },
        suppressForbidden: true,
      });
      onDeleted();
    } catch (err) {
      setError(formatAdminError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormDialog open title="删除普通角色" onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <form onSubmit={submit} className="space-y-4">
        <div className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50 p-3.5 text-sm text-red-900">
          <TriangleAlert size={18} aria-hidden className="mt-0.5 shrink-0 text-red-600" />
          <div>
            <p className="font-semibold">
              确认删除角色「{role.name}」（{role.code} · v{role.version}）？
            </p>
            <p className="mt-1 text-xs leading-5">
              该角色当前关联 {role.memberCount} 名成员。删除后，成员将立即失去该角色授予的权限，其旧会话和委托令牌随之失效。
            </p>
          </div>
        </div>

        {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" variant="destructive" disabled={busy}>{busy ? '删除中…' : '确认删除'}</Button>
        </div>
      </form>
    </FormDialog>
  );
}
