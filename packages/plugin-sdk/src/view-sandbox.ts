export interface CustomViewPluginManifest {
  schemaVersion: '1.0';
  pluginKey: string;
  version: string;
  kind: 'custom_view';
  displayName: string;
  description?: string;
  resource: string;
  /** Either an exact separate-origin HTTPS URL or a bundled inline document key. */
  entryUrl?: string;
  requiredPermission: string;
  bootTimeoutMs: number;
  maxHeightPx: number;
}

export const CUSTOM_VIEW_SANDBOX_ATTR = 'allow-scripts';

export const CUSTOM_VIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
].join('; ');

export interface HostToPluginInitMessage {
  channelId: string;
  type: 'forma:host:init';
  payload: {
    pluginKey: string;
    version: string;
    resource: string;
    revision: number;
    displayName: string;
    columns: Array<{ field: string; label: string }>;
    records: Record<string, unknown>[];
  };
}

export interface HostToPluginDataMessage {
  channelId: string;
  type: 'forma:host:data';
  payload: {
    revision: number;
    records: Record<string, unknown>[];
  };
}

export type HostToPluginMessage = HostToPluginInitMessage | HostToPluginDataMessage;

export type PluginToHostMessage =
  | { channelId: string; type: 'forma:plugin:ready' }
  | { channelId: string; type: 'forma:plugin:resize'; payload: { height: number } }
  | { channelId: string; type: 'forma:plugin:select_record'; payload: { recordId: string } }
  | { channelId: string; type: 'forma:plugin:request_refresh' }
  | { channelId: string; type: 'forma:plugin:error'; payload: { message: string } };

const PLUGIN_KEY_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const RESOURCE_RE = /^[a-z][a-z0-9_]{1,62}$/;
const READ_PERM_RE = /^app:[a-z][a-z0-9_]{1,62}:read$/;

export function validateCustomViewManifest(manifest: CustomViewPluginManifest): string[] {
  const errors: string[] = [];
  if (manifest.schemaVersion !== '1.0') errors.push('schemaVersion must be "1.0"');
  if (!PLUGIN_KEY_RE.test(manifest.pluginKey)) errors.push('invalid pluginKey');
  if (!SEMVER_RE.test(manifest.version)) errors.push('version must be exact semver');
  if (manifest.kind !== 'custom_view') errors.push('kind must be custom_view');
  if (!manifest.displayName || manifest.displayName.trim().length === 0 || manifest.displayName.length > 80) {
    errors.push('displayName must be 1..80 chars');
  }
  if (!RESOURCE_RE.test(manifest.resource)) errors.push('invalid resource');
  if (!READ_PERM_RE.test(manifest.requiredPermission) || manifest.requiredPermission !== `app:${manifest.resource}:read`) {
    errors.push('requiredPermission must match app:<resource>:read');
  }
  if (!Number.isInteger(manifest.bootTimeoutMs) || manifest.bootTimeoutMs < 200 || manifest.bootTimeoutMs > 10000) {
    errors.push('bootTimeoutMs must be 200..10000');
  }
  if (!Number.isInteger(manifest.maxHeightPx) || manifest.maxHeightPx < 160 || manifest.maxHeightPx > 1200) {
    errors.push('maxHeightPx must be 160..1200');
  }
  if (manifest.entryUrl !== undefined) {
    if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?\//i.test(manifest.entryUrl)) {
      errors.push('entryUrl must be an explicit https:// URL');
    }
  }
  return errors;
}
