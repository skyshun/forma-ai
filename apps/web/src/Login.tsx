import { ArrowRight, Eye, EyeOff, PanelsTopLeft } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Button } from '@forma-ai/ui';
import { createApi } from './api.js';

export function Brand() {
  return (
    <span className="inline-flex items-center gap-2 text-[23px] font-bold tracking-tight">
      <svg aria-hidden width="30" height="30" viewBox="0 0 32 32" fill="currentColor">
        <path d="M2 9 12 2h19l-9 7H2Zm0 3h20l-9 7H2V12Zm0 10h10L2 30z" />
      </svg>
      Forma
    </span>
  );
}

const input = 'mt-2 h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-[15px] font-normal text-slate-900 shadow-xs outline-none placeholder:text-slate-400 focus:border-blue-600 focus:ring-3 focus:ring-blue-600/10';

export function Login({ expired, onSuccess }: { expired: boolean; onSuccess: () => void }) {
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(expired ? '登录已过期，请重新登录。' : '');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await createApi()('/api/login', {
        method: 'POST', body: { email: data.get('email'), password: data.get('password') },
      });
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败，请稍后重试。');
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-dvh bg-white lg:grid-cols-[minmax(0,46fr)_minmax(0,54fr)]">
      <section className="relative hidden overflow-hidden bg-[#173bb1] text-white lg:flex lg:flex-col lg:justify-between">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_80%_24%,#537dfb,transparent_65%),linear-gradient(145deg,#244fdb,#112976)]" />
        <img alt="" className="absolute top-1/2 left-1/2 w-full max-w-[740px] -translate-x-1/2 -translate-y-[57%]" src="/layers.svg" />
        <div className="relative px-[10%] pt-12"><Brand /></div>
        <div className="relative bg-linear-to-t from-[#142e88] to-transparent px-[10%] pt-16 pb-[11%]">
          <h2 className="text-3xl leading-tight font-semibold tracking-tight">元数据工作台</h2>
          <p className="mt-3 leading-7 text-blue-100">管理业务数据，预览并审批每一次结构变更。</p>
        </div>
      </section>
      <div className="flex items-center justify-center px-6 py-12 sm:px-12">
        <div className="w-full max-w-[380px]">
          <div className="mb-12 text-blue-600 lg:hidden"><Brand /></div>
          <h1 className="text-3xl font-semibold tracking-tight text-slate-950">登录工作区</h1>
          <p className="mt-3 text-sm text-slate-500">使用你的 Forma 账号继续</p>
          <form onSubmit={submit} aria-busy={busy} className="mt-9 space-y-5 text-sm font-medium text-slate-700">
            <label className="block">邮箱
              <input name="email" type="email" autoComplete="username" placeholder="name@example.com" required
                className={input} disabled={busy} />
            </label>
            <div>
              <label htmlFor="password">密码</label>
              <div className="relative">
                <input id="password" name="password" type={show ? 'text' : 'password'} autoComplete="current-password"
                  required className={input + ' pr-12'} placeholder="请输入密码" disabled={busy} />
                <Button aria-label={show ? '隐藏密码' : '显示密码'} variant="ghost" size="icon"
                  className="absolute right-2 bottom-1.5" onClick={() => setShow(!show)}>
                  {show ? <EyeOff size={17} /> : <Eye size={17} />}
                </Button>
              </div>
            </div>
            {error && <p role="alert" className="text-red-700">{error}</p>}
            <Button type="submit" disabled={busy} className="mt-2 min-h-11 w-full">
              {busy ? '正在登录…' : '登录'}<ArrowRight size={16} aria-hidden />
            </Button>
          </form>
          <div className="mt-9 border-t border-slate-100 pt-6 text-center">
            <a href="?preview=1" className="inline-flex items-center gap-2 text-sm text-slate-500 hover:text-blue-600">
              <PanelsTopLeft size={16} aria-hidden />浏览本地组件示例
            </a>
          </div>
        </div>
      </div>
    </main>
  );
}
