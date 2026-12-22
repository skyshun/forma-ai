import type { ActionItem } from '@forma-ai/schema';
import { Download, Eye, FileSpreadsheet, Pencil, Plus, RefreshCw, Sparkles, Trash2, Upload, Webhook } from 'lucide-react';
import { Button } from './primitives.js';

const icons = {
  plus: Plus, pencil: Pencil, trash: Trash2, download: Download, upload: Upload,
  refresh: RefreshCw, 'file-spreadsheet': FileSpreadsheet, webhook: Webhook,
  sparkles: Sparkles, eye: Eye,
} satisfies Record<NonNullable<ActionItem['icon']>, typeof Plus>;

export interface ToolbarAction {
  id: string;
  label: string;
  icon?: ActionItem['icon'];
  variant?: ActionItem['variant'];
  disabled?: boolean;
}

export interface ToolbarProps {
  label: string;
  actions: readonly ToolbarAction[];
  onAction: (id: string) => void;
  busy?: boolean;
}

export function Toolbar({ label, actions, onAction, busy }: ToolbarProps) {
  if (!actions.length) return null;
  return (
    <div role="group" aria-label={label} aria-busy={busy} className="flex flex-wrap items-center gap-2">
      {actions.map(({ id, label, icon, variant = 'outline', disabled }) => {
        if (icon !== undefined && !Object.hasOwn(icons, icon)) throw new Error('Unsupported action icon');
        if (!['primary', 'secondary', 'outline', 'destructive'].includes(variant)) throw new Error('Unsupported action variant');
        const Icon = icon && icons[icon];
        return (
          <Button key={id} variant={variant} disabled={disabled || busy} onClick={() => onAction(id)}>
            {Icon && <Icon size={16} aria-hidden />}
            {label}
          </Button>
        );
      })}
    </div>
  );
}
