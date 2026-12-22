import type { ComponentProps } from 'react';

// Local shadcn/ui primitives. Class names are owned by the component layer.
const variants = {
  primary: 'bg-blue-600 text-white shadow-xs hover:bg-blue-700',
  secondary: 'bg-slate-100 text-slate-800 hover:bg-slate-200',
  outline: 'border border-slate-200 bg-white text-slate-700 shadow-xs hover:bg-slate-50',
  destructive: 'bg-red-600 text-white shadow-xs hover:bg-red-700',
  ghost: 'text-slate-600 hover:bg-slate-100 hover:text-slate-900',
};
const sizes = { default: 'h-9 px-4', sm: 'h-8 px-3 text-xs', icon: 'size-8' };

type ButtonProps = ComponentProps<'button'> & {
  variant?: keyof typeof variants;
  size?: keyof typeof sizes;
};

export function Button({ variant = 'primary', size = 'default', type = 'button', className, ...props }: ButtonProps) {
  return <button data-slot="button" type={type} className={[
    'inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-lg text-sm font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:pointer-events-none disabled:opacity-45',
    variants[variant], sizes[size], className,
  ].join(' ')} {...props} />;
}

export const control = 'w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 shadow-xs outline-none placeholder:text-slate-400 focus-visible:border-blue-600 focus-visible:ring-2 focus-visible:ring-blue-600/15 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500 aria-invalid:border-red-500';

export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input data-slot="input" className={[control, 'h-9 min-w-0', className].join(' ')} {...props} />;
}

export function Label({ className, ...props }: ComponentProps<'label'>) {
  return <label data-slot="label" className={['text-sm font-medium text-slate-700', className].join(' ')} {...props} />;
}
