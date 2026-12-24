import type { RecordRow, ResourceSchema } from '../api.js';

export const SANDBOX_ATTR = 'allow-scripts';

export const SANDBOX_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
].join('; ');

export interface CustomViewSpec {
  pluginKey: string;
  version: string;
  displayName: string;
  resource: string;
  requiredPermission: string;
  /** Separate-origin URL (must NOT match host origin). Mutually exclusive with inlineHtml. */
  entryUrl?: string;
  /** Sandboxed opaque-origin HTML document body/markup wrapped with strict CSP. */
  inlineHtml?: string;
  bootTimeoutMs?: number;
  maxHeightPx?: number;
}

export type PluginInboundMessage =
  | { channelId: string; type: 'forma:plugin:ready' }
  | { channelId: string; type: 'forma:plugin:resize'; payload: { height: number } }
  | { channelId: string; type: 'forma:plugin:select_record'; payload: { recordId: string } }
  | { channelId: string; type: 'forma:plugin:request_refresh' }
  | { channelId: string; type: 'forma:plugin:error'; payload: { message: string } };

interface BrowserOrigin {
  readonly opaque: boolean;
  isSameOrigin(other: BrowserOrigin): boolean;
}

interface OriginConstructor {
  new (): BrowserOrigin;
  from(value: unknown): BrowserOrigin;
}

function getOriginApi(): OriginConstructor | undefined {
  const ctor = (globalThis as { Origin?: OriginConstructor }).Origin;
  return typeof ctor === 'function' && typeof ctor.from === 'function' ? ctor : undefined;
}

function extractOrigin(candidate: unknown): BrowserOrigin | undefined {
  const OriginApi = getOriginApi();
  if (!OriginApi) return undefined;
  try {
    return OriginApi.from(candidate);
  } catch {
    if (typeof MessageEvent !== 'undefined' && candidate instanceof MessageEvent) {
      try {
        return OriginApi.from(candidate.origin);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

/**
 * Validates that a custom view entryUrl is an explicit http(s) URL whose origin is
 * strictly distinct from the host origin (enforcing independent-origin isolation).
 */
export function validateSeparateOriginUrl(entryUrl: string, hostOrigin: string): { ok: true; origin: string } | { ok: false; error: string } {
  try {
    const parsed = new URL(entryUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, error: '插件地址必须为显式 HTTP(S) URL。' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: '插件地址禁止包含凭据。' };
    }
    if (parsed.origin === 'null') {
      return { ok: false, error: '无效的插件源地址。' };
    }
    const OriginApi = getOriginApi();
    if (OriginApi) {
      const target = OriginApi.from(parsed);
      const host = OriginApi.from(hostOrigin);
      if (target.isSameOrigin(host)) {
        return { ok: false, error: '自定义视图插件必须部署在独立源，禁止与宿主同源。' };
      }
    } else {
      const host = new URL(hostOrigin);
      if (host.origin !== 'null' && parsed.origin === host.origin) {
        return { ok: false, error: '自定义视图插件必须部署在独立源，禁止与宿主同源。' };
      }
    }
    return { ok: true, origin: parsed.origin };
  } catch {
    return { ok: false, error: '插件地址格式无效。' };
  }
}

export interface OriginPinState {
  pinned?: BrowserOrigin;
}

/**
 * Verifies message source window and origin using the Origin API when available
 * (preserving distinct opaque sandbox origins) with safe fallback for older browsers.
 */
export function verifySandboxEventOrigin(
  event: MessageEvent,
  expectedWindow: Window | null,
  mode: 'opaque' | 'cross-origin',
  expectedTupleOrigin: string | undefined,
  pinState: OriginPinState,
): boolean {
  if (!expectedWindow || event.source !== expectedWindow) {
    return false;
  }
  const OriginApi = getOriginApi();
  if (mode === 'cross-origin') {
    if (!expectedTupleOrigin || expectedTupleOrigin === 'null') return false;
    if (OriginApi) {
      const sender = extractOrigin(event);
      if (!sender || sender.opaque) return false;
      try {
        return sender.isSameOrigin(OriginApi.from(expectedTupleOrigin));
      } catch {
        return false;
      }
    }
    try {
      const senderUrl = new URL(event.origin);
      const expectedUrl = new URL(expectedTupleOrigin);
      return senderUrl.origin !== 'null' && senderUrl.origin === expectedUrl.origin;
    } catch {
      return false;
    }
  }

  // Opaque sandboxed iframe (<iframe sandbox="allow-scripts">): event.origin is "null".
  if (event.origin !== 'null') return false;
  if (OriginApi) {
    const sender = extractOrigin(event);
    if (sender) {
      if (!sender.opaque) return false;
      if (!pinState.pinned) {
        pinState.pinned = sender;
        return true;
      }
      return sender.isSameOrigin(pinState.pinned);
    }
  }
  return true;
}

const MAX_MESSAGE_BYTES = 64 * 1024;

export function parsePluginMessage(
  raw: unknown,
  expectedChannelId: string,
  validRecordIds: ReadonlySet<string>,
  maxHeightPx: number,
): { ok: true; message: PluginInboundMessage } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'invalid_shape' };
  }
  let serialized = '';
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return { ok: false, reason: 'unserializable_payload' };
  }
  if (serialized.length > MAX_MESSAGE_BYTES) {
    return { ok: false, reason: 'payload_too_large' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.channelId !== expectedChannelId) {
    return { ok: false, reason: 'channel_mismatch' };
  }
  switch (obj.type) {
    case 'forma:plugin:ready':
      return { ok: true, message: { channelId: expectedChannelId, type: 'forma:plugin:ready' } };
    case 'forma:plugin:request_refresh':
      return { ok: true, message: { channelId: expectedChannelId, type: 'forma:plugin:request_refresh' } };
    case 'forma:plugin:resize': {
      const payload = obj.payload as Record<string, unknown> | undefined;
      const h = Number(payload?.height);
      if (!Number.isFinite(h)) return { ok: false, reason: 'invalid_height' };
      const clamped = Math.max(120, Math.min(Math.round(h), maxHeightPx));
      return { ok: true, message: { channelId: expectedChannelId, type: 'forma:plugin:resize', payload: { height: clamped } } };
    }
    case 'forma:plugin:select_record': {
      const payload = obj.payload as Record<string, unknown> | undefined;
      const id = typeof payload?.recordId === 'string' ? payload.recordId : '';
      if (!id || !validRecordIds.has(id)) {
        return { ok: false, reason: 'unknown_record_id' };
      }
      return { ok: true, message: { channelId: expectedChannelId, type: 'forma:plugin:select_record', payload: { recordId: id } } };
    }
    case 'forma:plugin:error': {
      const payload = obj.payload as Record<string, unknown> | undefined;
      const msg = typeof payload?.message === 'string' ? payload.message.slice(0, 200) : '插件内部执行错误';
      return { ok: true, message: { channelId: expectedChannelId, type: 'forma:plugin:error', payload: { message: msg } } };
    }
    default:
      return { ok: false, reason: 'disallowed_message_type' };
  }
}

/**
 * Strips any non-declared or host-private fields before forwarding data to the sandbox.
 * Never includes CSRF tokens, cookies, session metadata, or API handles.
 */
export function sanitizeRecordsForPlugin(
  schema: ResourceSchema,
  records: readonly RecordRow[],
): Record<string, unknown>[] {
  const allowedFields = new Set(
    schema.data.fields.filter(f => !f.deprecatedAt).map(f => f.name),
  );
  allowedFields.add('id');
  return records.map(row => {
    const clean: Record<string, unknown> = {};
    for (const key of allowedFields) {
      if (key in row) clean[key] = row[key];
    }
    return clean;
  });
}

export function wrapSandboxedDocument(bodyOrDocHtml: string, csp = SANDBOX_CSP): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${csp.replaceAll('"', '&quot;')}">`;
  if (/<head[^>]*>/i.test(bodyOrDocHtml)) {
    return bodyOrDocHtml.replace(/<head[^>]*>/i, match => `${match}\n${meta}`);
  }
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">${meta}</head><body>${bodyOrDocHtml}</body></html>`;
}
