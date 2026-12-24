import { Badge, Button } from '@forma-ai/ui';
import { AlertTriangle, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { Component, type ErrorInfo, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import type { RecordRow, ResourceSchema } from '../api.js';
import {
  type CustomViewSpec,
  type OriginPinState,
  parsePluginMessage,
  SANDBOX_ATTR,
  SANDBOX_CSP,
  sanitizeRecordsForPlugin,
  validateSeparateOriginUrl,
  verifySandboxEventOrigin,
  wrapSandboxedDocument,
} from './protocol.js';

export interface PluginViewSandboxProps {
  spec: CustomViewSpec;
  schema: ResourceSchema;
  records: readonly RecordRow[];
  permissions: readonly string[];
  onRefresh?: () => void;
  onSelectRecord?: (recordId: string) => void;
  onClose?: () => void;
  onBlockedMessage?: (reason: string) => void;
}

class SandboxErrorBoundary extends Component<
  { pluginName: string; onReset: () => void; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Fault is contained within the sandbox card so standard CRUD UI keeps running.
  }

  render() {
    if (this.state.hasError) {
      return (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          <span className="flex items-center gap-2">
            <AlertTriangle size={16} aria-hidden />
            自定义视图插件「{this.props.pluginName}」渲染异常，已自动隔离，标准数据表不受影响。
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              this.setState({ hasError: false });
              this.props.onReset();
            }}
          >
            重新加载插件
          </Button>
        </div>
      );
    }
    return this.props.children;
  }
}

function SandboxFrame({
  spec,
  schema,
  records,
  permissions,
  onRefresh,
  onSelectRecord,
  onClose,
  onBlockedMessage,
}: PluginViewSandboxProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const pinRef = useRef<OriginPinState>({});
  const [attempt, setAttempt] = useState(0);
  const [channelId, setChannelId] = useState(() => crypto.randomUUID());
  const [phase, setPhase] = useState<'booting' | 'ready' | 'faulted'>('booting');
  const [faultReason, setFaultReason] = useState('');
  const [height, setHeight] = useState(280);
  const [blockedCount, setBlockedCount] = useState(0);

  const bootTimeoutMs = spec.bootTimeoutMs ?? 3000;
  const maxHeightPx = spec.maxHeightPx ?? 640;

  const hasPermission = permissions.includes(spec.requiredPermission) && spec.resource === schema.resource;

  const mode = spec.entryUrl ? 'cross-origin' : 'opaque';
  const urlValidation = useMemo(() => {
    if (!spec.entryUrl) return { ok: true as const, origin: undefined as string | undefined };
    return validateSeparateOriginUrl(spec.entryUrl, window.location.origin);
  }, [spec.entryUrl]);

  const sanitizedRecords = useMemo(() => sanitizeRecordsForPlugin(schema, records), [schema, records]);
  const validRecordIds = useMemo(() => new Set(records.map(r => r.id)), [records]);
  const safeSrcDoc = useMemo(
    () => (spec.inlineHtml ? wrapSandboxedDocument(spec.inlineHtml, SANDBOX_CSP) : undefined),
    [spec.inlineHtml],
  );

  // Boot handshake timeout watchdog: isolate hanging plugins without blocking the host page.
  useEffect(() => {
    if (!hasPermission || !urlValidation.ok || phase !== 'booting') return;
    const timer = window.setTimeout(() => {
      setPhase('faulted');
      setFaultReason('自定义视图插件启动超时，已自动隔离，标准数据表不受影响。');
    }, bootTimeoutMs);
    return () => window.clearTimeout(timer);
  }, [hasPermission, urlValidation.ok, phase, bootTimeoutMs, attempt]);

  // Listen to restricted message channel with strict source/origin/channel/payload verification.
  useEffect(() => {
    if (!hasPermission || !urlValidation.ok || phase === 'faulted') return;
    const expectedOrigin = urlValidation.origin;

    function onMessage(event: MessageEvent) {
      const targetWindow = iframeRef.current?.contentWindow ?? null;
      const originOk = verifySandboxEventOrigin(event, targetWindow, mode, expectedOrigin, pinRef.current);
      if (!originOk) {
        // Ignore messages from unrelated windows/origins; count spoof attempts targeting our channel.
        if (event.data && typeof event.data === 'object' && (event.data as { channelId?: unknown }).channelId === channelId) {
          setBlockedCount(c => c + 1);
          onBlockedMessage?.('origin_or_source_mismatch');
        }
        return;
      }

      const parsed = parsePluginMessage(event.data, channelId, validRecordIds, maxHeightPx);
      if (!parsed.ok) {
        setBlockedCount(c => c + 1);
        onBlockedMessage?.(parsed.reason);
        return;
      }

      switch (parsed.message.type) {
        case 'forma:plugin:ready':
          setPhase('ready');
          break;
        case 'forma:plugin:resize':
          setHeight(parsed.message.payload.height);
          break;
        case 'forma:plugin:select_record':
          onSelectRecord?.(parsed.message.payload.recordId);
          break;
        case 'forma:plugin:request_refresh':
          onRefresh?.();
          break;
        case 'forma:plugin:error':
          setPhase('faulted');
          setFaultReason(`插件报错：${parsed.message.payload.message}（已隔离，标准数据表不受影响）`);
          break;
      }
    }

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [hasPermission, urlValidation, phase, mode, channelId, validRecordIds, maxHeightPx, onSelectRecord, onRefresh, onBlockedMessage]);

  function postInit() {
    const targetWindow = iframeRef.current?.contentWindow;
    if (!targetWindow) return;
    const targetOrigin = mode === 'cross-origin' && urlValidation.ok && urlValidation.origin ? urlValidation.origin : '*';
    const columns = schema.view.columns
      .filter(col => col.visible)
      .map(col => ({
        field: col.field,
        label: col.label ?? schema.data.fields.find(f => f.name === col.field)?.label ?? col.field,
      }));
    targetWindow.postMessage(
      {
        channelId,
        type: 'forma:host:init',
        payload: {
          pluginKey: spec.pluginKey,
          version: spec.version,
          resource: schema.resource,
          revision: schema.revision,
          displayName: schema.data.displayName,
          columns,
          records: sanitizedRecords,
        },
      },
      targetOrigin,
    );
  }

  // Push updated sanitized data when records/revision change while plugin is ready.
  useEffect(() => {
    if (phase !== 'ready') return;
    const targetWindow = iframeRef.current?.contentWindow;
    if (!targetWindow) return;
    const targetOrigin = mode === 'cross-origin' && urlValidation.ok && urlValidation.origin ? urlValidation.origin : '*';
    targetWindow.postMessage(
      {
        channelId,
        type: 'forma:host:data',
        payload: {
          revision: schema.revision,
          records: sanitizedRecords,
        },
      },
      targetOrigin,
    );
  }, [phase, channelId, mode, urlValidation, schema.revision, sanitizedRecords]);

  function reloadPlugin() {
    pinRef.current = {};
    setChannelId(crypto.randomUUID());
    setFaultReason('');
    setPhase('booting');
    setAttempt(a => a + 1);
  }

  if (!hasPermission) {
    return (
      <div role="alert" className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700">
        当前账号缺少自定义视图插件所需权限（<code>{spec.requiredPermission}</code>），已拒绝加载。
      </div>
    );
  }

  if (!urlValidation.ok) {
    return (
      <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
        {urlValidation.error}
      </div>
    );
  }

  return (
    <section
      aria-label={`自定义视图沙箱：${spec.displayName}`}
      className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/70 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <ShieldCheck size={15} className="text-emerald-600" aria-hidden />
          <span className="font-medium text-slate-900">{spec.displayName}</span>
          <Badge tone="secondary">{`${spec.pluginKey}@${spec.version}`}</Badge>
          <Badge tone={phase === 'faulted' ? 'destructive' : phase === 'ready' ? 'success' : 'secondary'}>
            {phase === 'faulted' ? '已隔离' : phase === 'ready' ? '沙箱隔离中' : '加载中'}
          </Badge>
          {blockedCount > 0 && (
            <span className="text-xs text-amber-700">{`已拦截非法消息 ${blockedCount} 条`}</span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button type="button" size="sm" variant="ghost" onClick={reloadPlugin}>
            <RefreshCw size={14} aria-hidden />重载插件
          </Button>
          {onClose && (
            <Button type="button" size="sm" variant="ghost" aria-label="关闭自定义视图" onClick={onClose}>
              <X size={14} aria-hidden />关闭
            </Button>
          )}
        </div>
      </div>

      {phase === 'faulted' ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 bg-amber-50 p-4 text-sm text-amber-900">
          <span className="flex items-center gap-2">
            <AlertTriangle size={16} aria-hidden />
            {faultReason}
          </span>
          <Button type="button" size="sm" variant="outline" onClick={reloadPlugin}>
            重试加载插件
          </Button>
        </div>
      ) : (
        <iframe
          key={`${spec.pluginKey}:${spec.version}:${attempt}`}
          ref={iframeRef}
          title={`${spec.displayName}（隔离沙箱）`}
          sandbox={SANDBOX_ATTR}
          referrerPolicy="no-referrer"
          src={spec.entryUrl}
          srcDoc={safeSrcDoc}
          onLoad={postInit}
          style={{ height: `${height}px` }}
          className="block w-full border-0 bg-white"
        />
      )}
    </section>
  );
}

export default function PluginViewSandbox(props: PluginViewSandboxProps) {
  const [boundaryKey, setBoundaryKey] = useState(0);
  return (
    <SandboxErrorBoundary
      key={boundaryKey}
      pluginName={props.spec.displayName}
      onReset={() => setBoundaryKey(k => k + 1)}
    >
      <SandboxFrame {...props} />
    </SandboxErrorBoundary>
  );
}
