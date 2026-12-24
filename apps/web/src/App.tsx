import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { Database, FileDiff, LogOut, RefreshCw, SlidersHorizontal, Sparkles, Table2 } from 'lucide-react';
import { Button } from '@forma-ai/ui';
import { ApiError, createApi, loadWorkspace, type Api, type ResourceSchema, type ResourceSummary } from './api.js';
import { parseResource } from './engine/index.js';
import { Brand, Login } from './Login.js';

const Preview = lazy(() => import('./Preview.js'));
const Models = lazy(() => import('./models/Models.js'));
const CopilotPanel = lazy(() => import('./copilot/CopilotPanel.js'));
const ProposalPage = lazy(() => import('./proposals/ProposalPage.js').then(module => ({ default: module.ProposalPage })));
const ResourcePage = lazy(() => import('./engine/ResourcePage.js').then(module => ({ default: module.ResourcePage })));

type Workspace = Awaited<ReturnType<typeof loadWorkspace>>;
type Screen = { kind: 'loading' } | { kind: 'login'; expired: boolean } |
  { kind: 'error'; message: string } | { kind: 'ready'; workspace: Workspace };

function Loading() {
  return <div role="status" className="flex justify-center gap-2 p-12 text-sm text-slate-500">
    <RefreshCw size={16} aria-hidden className="motion-safe:animate-spin" />正在加载…
  </div>;
}

function Failure({ text, retry }: { text: string; retry: () => void }) {
  return <div role="alert" className="grid justify-items-center gap-4 p-10 text-sm text-slate-700">
    {text}<Button variant="outline" onClick={retry}>重新加载</Button>
  </div>;
}

function Resource({ api, selected, permissions, refresh }: {
  api: Api; selected: ResourceSummary; permissions: string[]; refresh: () => void;
}) {
  const [schema, setSchema] = useState<ResourceSchema>();
  const [error, setError] = useState('');
  useEffect(() => {
    const request = new AbortController();
    api('/api/resources/' + selected.resource, { signal: request.signal })
      .then(data => {
        if (!request.signal.aborted) setSchema(parseResource(data, selected, permissions));
      })
      .catch(err => { if (!request.signal.aborted) setError(err.message); });
    return () => request.abort();
  }, [api, selected, permissions]);
  if (error) return <Failure text={error} retry={refresh} />;
  return schema ? (
    <ResourcePage
      schema={schema}
      onRefresh={refresh}
      api={api}
      canPropose={permissions.includes('sys:schema:propose')}
      canApprove={permissions.includes('sys:schema:approve')}
      onApplied={() => refresh()}
    />
  ) : <Loading />;
}

function Workbench({ workspace, preferred, refresh, signOut }: {
  workspace: Workspace;
  preferred: string;
  refresh: (target: string) => void;
  signOut: (expired: boolean) => void;
}) {
  const { session, resources } = workspace;
  const [selected, setSelected] = useState(preferred);
  const [error, setError] = useState('');
  const canReview = session.permissions.some(value => value === 'sys:schema:propose' || value === 'sys:schema:approve');
  const isAdmin = session.roles.includes('admin');
  const showCopilot = selected === '#copilot';
  const showModels = selected === '#models' && isAdmin;
  const current = showCopilot || showModels || (selected === '#proposals' && canReview) ? undefined
    : resources.find(item => item.resource === selected) ?? resources[0];
  const [copilotMounted, setCopilotMounted] = useState(showCopilot);
  useEffect(() => {
    if (showCopilot) setCopilotMounted(true);
  }, [showCopilot]);
  const api = useMemo(() => createApi(session.csrfToken, () => signOut(true),
    () => setError('权限已变化，请重新加载工作区。')), [session.csrfToken, signOut]);

  async function logout() {
    try {
      await api('/api/logout', { method: 'POST' });
      signOut(false);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) setError('退出失败，请刷新后重试。');
    }
  }

  if (error) return <Failure text={error} retry={() => refresh(selected)} />;
  const navStyle = 'flex shrink-0 items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm font-medium cursor-pointer hover:bg-slate-100 aria-[current=page]:bg-blue-50 aria-[current=page]:text-blue-700';
  return (
    <div className="min-h-dvh">
      <header className="flex min-h-16 items-center justify-between border-b border-slate-200 bg-white px-4 sm:px-7">
        <div className="flex items-center gap-5">
          <span className="flex text-blue-600"><Brand /></span>
          <span className="hidden items-center gap-2 border-l border-slate-200 pl-5 text-sm text-slate-600 sm:flex">
            <Database size={15} aria-hidden />{session.workspaceId === 'default' ? '默认工作区' : session.workspaceId}
          </span>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-sm text-slate-600">{isAdmin ? '管理员' : '工作区成员'}</span>
          <Button variant="ghost" size="sm" onClick={logout}><LogOut size={15} aria-hidden />退出</Button>
        </div>
      </header>
      <div className="lg:grid lg:min-h-[calc(100dvh-4rem)] lg:grid-cols-[220px_minmax(0,1fr)]">
        <nav aria-label="工作区导航" className="flex items-center gap-1 overflow-x-auto border-b border-slate-200 bg-white p-3 text-slate-600 lg:flex-col lg:items-stretch lg:border-r lg:border-b-0 lg:py-6">
          <div className="flex shrink-0 items-center justify-between px-1 lg:mb-1 lg:pl-3">
            <span className="hidden text-xs font-medium text-slate-500 lg:block">数据资源</span>
            <Button size="icon" variant="ghost" aria-label="刷新目录" title="刷新目录" onClick={() => refresh(selected)}>
              <RefreshCw aria-hidden size={15} />
            </Button>
          </div>
          {resources.map(item => <button key={item.resource} type="button" className={navStyle}
            aria-current={current === item ? 'page' : undefined} onClick={() => setSelected(item.resource)}>
            <Table2 size={17} className="shrink-0" aria-hidden /><span className="break-all">{item.displayName}</span>
          </button>)}
          {resources.length === 0 && <span className="hidden px-3 text-xs text-slate-500 lg:block">暂无授权资源</span>}
          <div className="my-4 hidden border-t border-slate-100 lg:block" />
          <button type="button" className={navStyle} aria-current={showCopilot ? 'page' : undefined}
            onClick={() => setSelected('#copilot')}><Sparkles size={17} aria-hidden />AI 助手</button>
          {canReview && <>
            <button type="button" className={navStyle} aria-current={!current && !showModels && !showCopilot ? 'page' : undefined}
              onClick={() => setSelected('#proposals')}><FileDiff size={17} aria-hidden />变更提案</button>
          </>}
          {isAdmin && <>
            <div className="mt-4 mb-1 hidden border-t border-slate-100 pt-4 pl-3 text-xs font-medium text-slate-500 lg:block">系统管理</div>
            <button type="button" className={navStyle} aria-current={showModels ? 'page' : undefined}
              onClick={() => setSelected('#models')}><SlidersHorizontal size={17} aria-hidden />模型配置</button>
          </>}
        </nav>
        <main className="mx-auto w-full min-w-0 max-w-[1500px] p-4 sm:p-7 xl:p-9">
          <Suspense fallback={<Loading />}>
            {copilotMounted && (
              <div hidden={!showCopilot}>
                <CopilotPanel api={api} permissions={session.permissions} onApplied={refresh} />
              </div>
            )}
            {!showCopilot && (showModels ? <Models api={api} />
              : current ? <Resource key={current.resource + ':' + current.revision} api={api} selected={current}
                permissions={session.permissions} refresh={() => refresh(current.resource)} />
              : canReview ? <ProposalPage api={api} permissions={session.permissions} resources={resources} onApplied={refresh} />
              : <p role="status" className="p-8 text-center text-slate-600">暂无可访问的资源，请联系管理员分配权限。</p>)}
          </Suspense>
        </main>
      </div>
    </div>
  );
}

function SessionGate() {
  const [screen, setScreen] = useState<Screen>({ kind: 'loading' });
  const [target, setTarget] = useState({ resource: '' });
  const signOut = useCallback((expired: boolean) => setScreen({ kind: 'login', expired }), []);
  const refresh = useCallback((resource: string) => {
    setScreen({ kind: 'loading' });
    setTarget({ resource });
  }, []);

  useEffect(() => {
    const request = new AbortController();
    loadWorkspace(request.signal).then(workspace => {
      if (!request.signal.aborted) setScreen({ kind: 'ready', workspace });
    }).catch(err => {
      if (request.signal.aborted) return;
      if (err instanceof ApiError && err.status === 401) signOut(false);
      else setScreen({ kind: 'error', message: err.message });
    });
    return () => request.abort();
  }, [target, signOut]);

  switch (screen.kind) {
    case 'loading': return <Loading />;
    case 'login': return <Login expired={screen.expired} onSuccess={() => refresh('')} />;
    case 'error': return <main className="py-12 text-center">
      <Failure text={screen.message} retry={() => refresh(target.resource)} />
      <a href="?preview=1" className="text-sm text-blue-700">浏览本地组件示例</a>
    </main>;
    case 'ready': return <Workbench workspace={screen.workspace} preferred={target.resource} refresh={refresh} signOut={signOut} />;
  }
}

export function App() {
  return new URLSearchParams(window.location.search).get('preview') === '1'
    ? <Suspense fallback={<Loading />}><Preview /></Suspense>
    : <SessionGate />;
}
