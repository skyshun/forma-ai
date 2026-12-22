import * as AlertDialog from '@radix-ui/react-alert-dialog';
import * as Dialog from '@radix-ui/react-dialog';
import { TriangleAlert, X } from 'lucide-react';
import { useRef, useState, type ReactElement, type ReactNode } from 'react';
import { Button } from './primitives.js';

const overlay = 'fixed inset-0 z-40 bg-slate-950/35';
const panel = 'fixed top-1/2 left-1/2 z-50 max-h-[90dvh] w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-slate-200 bg-white p-6 shadow-xl outline-none';
const titleStyle = 'text-lg font-semibold text-slate-950';

export interface ConfirmDialogProps {
  trigger: ReactElement;
  title: string;
  description: string;
  confirmLabel?: string;
  destructive?: boolean;
  onConfirm: () => void | Promise<void>;
}

export function ConfirmDialog({
  trigger, title, description, confirmLabel = '确认', destructive, onConfirm,
}: ConfirmDialogProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await onConfirm();
      setOpen(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <AlertDialog.Root open={open} onOpenChange={next => {
      if (!busy) { setOpen(next); setFailed(false); }
    }}>
      <AlertDialog.Trigger asChild>{trigger}</AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className={overlay} />
        <AlertDialog.Content className={panel + ' max-w-md'} aria-busy={busy}>
          <AlertDialog.Title className={titleStyle + ' flex items-center gap-2'}>
            {destructive && <TriangleAlert aria-hidden size={20} className="text-red-600" />}
            {title}
          </AlertDialog.Title>
          <AlertDialog.Description className="mt-3 text-sm leading-6 break-words text-slate-600">
            {description}
          </AlertDialog.Description>
          {failed && <p role="alert" className="mt-3 text-sm text-red-600">操作失败，请检查当前状态。</p>}
          <div className="mt-6 flex justify-end gap-2">
            <AlertDialog.Cancel asChild><Button variant="outline" disabled={busy}>取消</Button></AlertDialog.Cancel>
            <Button variant={destructive ? 'destructive' : 'primary'} disabled={busy} onClick={confirm}>
              {busy ? '处理中…' : confirmLabel}
            </Button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

export interface FormDialogProps {
  title: string;
  children: ReactNode;
  open: boolean;
  mode?: 'drawer' | 'dialog';
  onOpenChange: (open: boolean) => void;
}

export function FormDialog({ title, children, open, onOpenChange, mode = 'dialog' }: FormDialogProps) {
  const previous = useRef<HTMLElement | null>(null);
  const content = mode === 'drawer'
    ? 'fixed inset-y-0 right-0 z-50 w-full max-w-lg overflow-y-auto border-l border-slate-200 bg-white p-6 shadow-xl outline-none'
    : panel + ' max-w-lg';
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={overlay} />
        <Dialog.Content className={content} aria-describedby={undefined}
          onOpenAutoFocus={() => {
            previous.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }}
          onCloseAutoFocus={event => { event.preventDefault(); previous.current?.focus(); }}>
          <Dialog.Title className={titleStyle + ' mb-5 pr-8'}>{title}</Dialog.Title>
          {children}
          <Dialog.Close asChild>
            <Button aria-label="关闭" variant="ghost" size="icon" className="absolute top-5 right-5"><X aria-hidden size={17} /></Button>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
