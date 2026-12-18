import { FORMA_UI_DESIGN_VERSION } from '@forma-ai/ui';

export function App() {
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center px-6 py-16">
      <div className="rounded-xl border border-neutral-200 bg-white p-8 shadow-xs">
        <p className="text-xs font-medium tracking-wider text-neutral-500 uppercase">
          Forma Workspace Skeleton · UI v{FORMA_UI_DESIGN_VERSION}
        </p>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight text-neutral-900">
          AI-Native Metadata-Driven Admin Engine
        </h1>
        <p className="mt-3 text-sm leading-6 text-neutral-600">
          M0 工程底座已就绪。Schema 渲染引擎（<code>src/engine</code>）与 Copilot 审批流（<code>src/copilot</code>）将在 M2–M3 按计划接入。
        </p>
      </div>
    </main>
  );
}
