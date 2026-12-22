import { useState } from 'react';
import { Database } from 'lucide-react';
import { CustomerPreview, ResetPreview } from './CustomerPreview.js';

export default function Preview() {
  const [revision, setRevision] = useState(0);
  return (
    <>
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-8">
          <div className="flex items-center gap-2">
            <svg aria-hidden width="30" height="30" viewBox="0 0 32 32">
              <path fill="#315eea" d="M2 9 12 2h19l-9 7H2Zm0 3h20l-9 7H2V12Zm0 10h10L2 30z" />
            </svg>
            <a href="/" aria-label="返回工作区" className="text-[22px] font-bold tracking-tight text-slate-950">Forma</a>
            <span className="ml-1 border-l border-slate-200 pl-3 text-xs text-slate-500 sm:ml-3 sm:pl-5 sm:text-sm">组件预览</span>
          </div>
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <span className="hidden items-center gap-1.5 border-r border-slate-200 pr-5 sm:flex">
              <Database size={14} aria-hidden />本地示例数据
            </span>
            <ResetPreview onReset={() => setRevision(value => value + 1)} />
          </div>
        </div>
      </header>
      <CustomerPreview key={revision} />
    </>
  );
}
