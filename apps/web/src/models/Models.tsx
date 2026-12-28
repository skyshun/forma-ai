import { useEffect, useState } from 'react';
import { Cable, Plus, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { Badge, Button, ConfirmDialog } from '@forma-ai/ui';
import { z } from 'zod';
import { ApiError, type Api, type RequestOptions } from '../api.js';
import { ModelForm, modelSchema, settings, type Model } from './ModelForm.js';
import { RoutingPolicyPanel } from './RoutingPolicyPanel.js';

const list = z.object({ models: z.array(modelSchema) });
const ok = z.object({ ok: z.literal(true) });
const saved = z.object({ model: modelSchema });
const path = '/api/models';

function failure(err: unknown, testing: boolean) {
  if (testing) return '连接测试失败，请检查模型 ID、接口地址、密钥和服务状态。';
  if (err instanceof ApiError) {
    if (err.status === 409 || err.status === 404) return '配置已变化，请刷新列表后重试。';
    if (err.status === 400 || err.status === 422) return '请检查配置参数，接口地址须为有效的公网 HTTPS 地址（或服务端白名单地址）。';
  }
  return '无法完成操作，请检查模型服务状态并刷新列表。';
}

function protocolBadge(baseUrl: string) {
  return baseUrl.toLowerCase().endsWith('/responses') ? 'Responses API' : 'Chat Completions';
}

export default function Models({ api }: { api: Api }) {
  const [models, setModels] = useState<Model[]>();
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState<Model | null>();
  const [showPolicy, setShowPolicy] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    api(path, { signal }).then(data => {
      if (!signal.aborted) setModels(list.parse(data).models);
    }).catch(() => {
      if (!signal.aborted) {
        setNotice('');
        setError('无法加载模型配置，请检查服务状态后重试。');
      }
    });
    return () => request.abort();
  }, [api, revision]);

  function reload() {
    setError('');
    setNotice('');
    setModels(undefined);
    setRevision(n => n + 1);
  }

  function edit(next: Model | null | undefined) {
    setNotice('');
    setError('');
    setEditor(next);
  }

  async function execute(url: string, method: RequestOptions['method'], body: unknown, message: string) {
    if (busy) return;
    const testing = url.endsWith('/test');
    setError('');
    setNotice('');
    setBusy(url);
    try {
      const result = await api(url, { method, body });
      if (method === 'PATCH' || url === path) saved.parse(result);
      else ok.parse(result);
      if (!testing) {
        setEditor(undefined);
        reload();
      }
      setNotice(message);
    } catch (err) {
      setError(failure(err, testing));
    } finally {
      setBusy('');
    }
  }

  const disabled = Boolean(busy);
  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-950">模型配置</h1>
          <p className="mt-2 text-sm leading-6 text-slate-600">工作区切换默认模型后，下一次 AI 请求即生效。</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="icon" aria-label="刷新模型列表" title="刷新模型列表"
            disabled={disabled} onClick={reload}><RefreshCw size={16} aria-hidden /></Button>
          {models && models.length > 0 && (
            <Button variant="outline" disabled={disabled} onClick={() => setShowPolicy(v => !v)}>
              <SlidersHorizontal size={16} aria-hidden />多模型调度策略
            </Button>
          )}
          <Button disabled={disabled || !models} onClick={() => edit(null)}>
            <Plus size={16} aria-hidden />新增模型
          </Button>
        </div>
      </header>
      {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
      {editor === undefined && error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {showPolicy && models && models.length > 0 && (
        <RoutingPolicyPanel api={api} models={models} onClose={() => setShowPolicy(false)} />
      )}
      {!models && !error && <p role="status" className="text-sm text-slate-500">正在加载模型配置…</p>}
      {models?.length === 0 && (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white px-5 py-16 text-center">
          <SlidersHorizontal className="mx-auto mb-4 text-slate-400" aria-hidden />
          <h2 className="font-medium text-slate-900">尚未配置模型</h2>
          <p className="mt-2 text-sm text-slate-500">新增模型后，测试连接并设为默认模型即可启用 AI。</p>
        </div>
      )}
      {models && models.length > 0 && <>
        {!models.some(item => item.isDefault) && (
          <p className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900">尚未设置默认模型，AI 暂不可用。</p>
        )}
        <div className="divide-y divide-slate-100 rounded-2xl border border-slate-200 bg-white shadow-xs">
          {models.map(model => {
            const url = path + '/' + model.id;
            const testing = busy === url + '/test';
            return (
              <article key={model.id} aria-label={model.name} className="flex flex-wrap items-center justify-between gap-4 p-5 sm:p-6">
                <div className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="font-semibold break-all text-slate-900">{model.name}</h2>
                    <Badge tone={model.enabled ? 'success' : 'default'}>{model.enabled ? '已启用' : '已停用'}</Badge>
                    <Badge tone="default">{protocolBadge(model.baseUrl)}</Badge>
                    {model.isDefault && <Badge tone="secondary">默认模型</Badge>}
                  </div>
                  <div className="space-y-1 text-sm break-all">
                    <p className="font-mono text-slate-700">{model.modelId}</p>
                    <p className="text-slate-500">{model.baseUrl}</p>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
                    <span>密钥 {model.keyMask}</span><span>超时 {model.timeoutSeconds} 秒</span>
                    <span>重试 {model.maxRetries} 次</span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button size="sm" variant="outline" disabled={disabled}
                    onClick={() => execute(url + '/test', 'POST', {}, model.name + ' 连接成功。')}>
                    <Cable size={15} aria-hidden />{testing ? '测试中…' : '测试连接'}
                  </Button>
                  <Button size="sm" variant={model.isDefault ? 'outline' : 'primary'}
                    disabled={disabled || !model.enabled}
                    onClick={() => execute(path + '/default', 'POST', { id: model.isDefault ? '' : model.id },
                      model.isDefault ? '已清空默认模型。' : '默认模型已切换为 ' + model.name + '。')}>
                    {model.isDefault ? '清空默认' : '设为默认'}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={disabled} onClick={() => edit(model)}>编辑</Button>
                  {!model.isDefault && <>
                    <Button size="sm" variant="ghost" disabled={disabled}
                      onClick={() => execute(url, 'PATCH', { ...settings(model), enabled: !model.enabled },
                        model.enabled ? '模型已停用。' : '模型已启用。')}>{model.enabled ? '停用' : '启用'}</Button>
                    <ConfirmDialog title="删除模型？" description={'将永久删除「' + model.name + '」的配置和密钥。'}
                      destructive confirmLabel="确认删除"
                      trigger={<Button size="sm" variant="ghost" className="text-red-700" disabled={disabled}>删除</Button>}
                      onConfirm={() => execute(url, 'DELETE', { version: model.version }, '模型已删除。')} />
                  </>}
                </div>
              </article>
            );
          })}
        </div>
      </>}
      {editor !== undefined && <ModelForm model={editor} busy={disabled} error={error}
        cancel={() => edit(undefined)} save={body => execute(editor ? path + '/' + editor.id : path,
          editor ? 'PATCH' : 'POST', body, '模型配置已保存。')} />}
    </div>
  );
}
