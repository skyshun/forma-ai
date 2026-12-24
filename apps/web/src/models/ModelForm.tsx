import { useState, type FormEvent } from 'react';
import { Button, FormDialog } from '@forma-ai/ui';
import { z } from 'zod';

const endpoints = {
  OpenAI: 'https://api.openai.com/v1',
  Gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
};

export const modelSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(80),
  baseUrl: z.string().url().max(512),
  modelId: z.string().min(1).max(128),
  keyMask: z.string().regex(/^••••(?:[!-~]{4})?$/),
  timeoutSeconds: z.number().int().min(1).max(120),
  maxRetries: z.number().int().min(0).max(3),
  enabled: z.boolean(),
  isDefault: z.boolean(),
  version: z.number().int().positive(),
}).strict();

export type Model = z.infer<typeof modelSchema>;
export type Settings = Omit<Model, 'id' | 'isDefault' | 'keyMask' | 'version'> & {
  apiKey?: string;
  version?: number;
};

export function settings(model: Model): Settings {
  const { name, baseUrl, modelId, enabled, maxRetries, timeoutSeconds, version } = model;
  return { name, baseUrl, modelId, enabled, maxRetries, timeoutSeconds, version };
}

const input = 'mt-1.5 block w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal text-slate-900 shadow-xs outline-blue-600';
const label = 'block text-sm font-medium text-slate-700';

interface Props {
  model: Model | null;
  busy: boolean;
  error: string;
  cancel: () => void;
  save: (values: Settings) => void;
}

function protocolHint(baseUrl: string) {
  const lower = baseUrl.toLowerCase();
  if (lower.endsWith('/responses')) return '协议自动识别：OpenAI Responses API（直接 POST 至该地址）';
  if (lower.endsWith('/chat/completions')) return '协议自动识别：Chat Completions（直接 POST 至该地址）';
  return '协议自动识别：OpenAI 兼容接口（自动附加 /chat/completions）';
}

export function ModelForm({ model, busy, error, cancel, save }: Props) {
  const [address, setAddress] = useState(model?.baseUrl ?? endpoints.OpenAI);
  const baseUrl = address.trim().replace(/\/+$/, '');
  const replaceKey = !model || baseUrl !== model.baseUrl;
  const isCustom = !Object.values(endpoints).includes(baseUrl);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const apiKey = String(values.get('apiKey') ?? '');
    save({
      name: String(values.get('name')).trim(),
      baseUrl,
      modelId: String(values.get('modelId')).trim(),
      ...(apiKey && { apiKey }),
      timeoutSeconds: Number(values.get('timeoutSeconds')),
      maxRetries: Number(values.get('maxRetries')),
      enabled: model?.isDefault || values.has('enabled'),
      ...(model && { version: model.version }),
    });
  }

  return (
    <FormDialog open mode="drawer" title={model ? '编辑模型' : '新增模型'}
      onOpenChange={open => { if (!open && !busy) cancel(); }}>
      <form onSubmit={submit} autoComplete="off">
        <fieldset disabled={busy} className="min-w-0 space-y-5">
          <label className={label}>显示名称
            <input className={input} name="name" required maxLength={80} pattern=".*\S.*"
              placeholder="例如，工作区助手" defaultValue={model?.name} />
          </label>
          <div>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="base-url" className={label}>Base URL</label>
              <div className="flex flex-wrap gap-1">
                {Object.entries(endpoints).map(([name, url]) => (
                  <Button key={name} size="sm" variant={baseUrl === url ? 'secondary' : 'ghost'}
                    aria-pressed={baseUrl === url} onClick={() => setAddress(url)}>{name}</Button>
                ))}
                <Button size="sm" variant={isCustom ? 'secondary' : 'ghost'}
                  aria-pressed={isCustom} onClick={() => { if (!isCustom) setAddress('https://'); }}>自定义/中转</Button>
              </div>
            </div>
            <input className={input} id="base-url" type="url" required maxLength={512}
              placeholder="例如 https://api.example.com/v1 或 https://relay.example.com/responses"
              value={address} onChange={e => setAddress(e.target.value)} spellCheck={false} />
            <p className="mt-1.5 text-xs text-slate-500">
              支持任意公网 HTTPS 平台或中转接口。{baseUrl ? protocolHint(baseUrl) : ''}
            </p>
          </div>
          <label className={label}>模型 ID
            <input className={input} name="modelId" required maxLength={128} pattern="\S+"
              placeholder="填写服务商提供的模型 ID" defaultValue={model?.modelId} spellCheck={false} />
          </label>
          <div>
            <label className={label}>API Key
              <input key={baseUrl} className={input} name="apiKey" type="password" autoComplete="new-password"
                required={replaceKey} maxLength={512} pattern="[!-~]+" spellCheck={false}
                placeholder={replaceKey ? '填写 API 密钥' : '留空沿用当前密钥'} />
            </label>
            <p className="mt-1.5 text-xs leading-5 text-slate-500">
              {!model ? '请使用服务商的 API 密钥，勿填写账号密码。'
                : replaceKey ? '地址已更改，请填写新地址对应的密钥。' : '当前密钥 ' + model.keyMask}
            </p>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <label className={label}>超时（秒）
              <input className={input} name="timeoutSeconds" type="number" required min={1} max={120}
                defaultValue={model?.timeoutSeconds ?? 15} />
            </label>
            <label className={label}>重试次数
              <input className={input} name="maxRetries" type="number" required min={0} max={3}
                defaultValue={model?.maxRetries ?? 0} />
            </label>
          </div>
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input name="enabled" type="checkbox" defaultChecked={model?.enabled ?? true}
              disabled={model?.isDefault} className="size-4 accent-blue-600" />启用模型
          </label>
          {model?.isDefault && <p className="text-xs text-slate-500">停用前请先切换或清空默认模型。</p>}
          {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
          <div className="flex justify-end gap-2 border-t border-slate-100 pt-5">
            <Button variant="outline" onClick={cancel}>取消</Button>
            <Button type="submit">{busy ? '保存中…' : '保存'}</Button>
          </div>
        </fieldset>
      </form>
    </FormDialog>
  );
}
