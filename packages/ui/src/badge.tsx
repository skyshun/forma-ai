const tones = {
  default: 'bg-slate-100 text-slate-700 before:bg-slate-500',
  secondary: 'bg-blue-50 text-blue-700 before:bg-blue-500',
  success: 'bg-emerald-50 text-emerald-800 before:bg-emerald-500',
  warning: 'bg-amber-50 text-amber-800 before:bg-amber-500',
  destructive: 'bg-rose-50 text-rose-700 before:bg-rose-500',
};

export type BadgeTone = keyof typeof tones;

export function Badge({ tone = 'default', children }: { tone?: BadgeTone; children: string }) {
  if (!Object.hasOwn(tones, tone)) throw new Error('Unsupported badge tone');
  return (
    <span data-slot="badge" className={'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium whitespace-nowrap before:size-1.5 before:rounded-full ' + tones[tone]}>
      {children}
    </span>
  );
}
