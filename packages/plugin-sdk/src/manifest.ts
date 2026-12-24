import type { ActionItem } from '@forma-ai/schema';

export type PluginKind = 'worker' | 'webhook';
export type PluginCapability = 'read_records' | 'emit_webhook' | 'notify';

export interface ConfigFieldSpec {
  type: 'string' | 'number' | 'boolean';
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  secretRef?: boolean;
}

export interface FormaPluginManifest {
  schemaVersion: '1.0';
  pluginKey: string;
  version: string;
  kind: PluginKind;
  displayName: string;
  description?: string;
  entryPoint: string;
  capabilities: PluginCapability[];
  timeoutMs: number;
  maxMemoryMb?: number;
  configSchema: Record<string, ConfigFieldSpec>;
  allowedHosts?: string[];
  actions?: ActionItem[];
}

const PLUGIN_KEY_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const SECRET_REF_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ALLOWED_CAPABILITIES = new Set<PluginCapability>(['read_records', 'emit_webhook', 'notify']);

export function validatePluginManifest(manifest: FormaPluginManifest): string[] {
  const errors: string[] = [];
  if (manifest.schemaVersion !== '1.0') errors.push('schemaVersion must be "1.0"');
  if (!PLUGIN_KEY_RE.test(manifest.pluginKey)) errors.push('invalid pluginKey');
  if (!SEMVER_RE.test(manifest.version)) errors.push('version must be exact semver (x.y.z)');
  if (manifest.kind !== 'worker' && manifest.kind !== 'webhook') errors.push('kind must be worker or webhook');
  if (!manifest.displayName || manifest.displayName.trim().length === 0 || manifest.displayName.length > 80) {
    errors.push('displayName must be 1..80 chars');
  }
  if (!manifest.entryPoint || manifest.entryPoint.length > 128) {
    errors.push('entryPoint must be 1..128 chars');
  } else if (
    manifest.entryPoint.includes('..') ||
    manifest.entryPoint.startsWith('/') ||
    manifest.entryPoint.startsWith('\\') ||
    manifest.entryPoint.includes(':')
  ) {
    errors.push('entryPoint must be a safe relative identifier without path traversal');
  }
  if (!Array.isArray(manifest.capabilities) || manifest.capabilities.length === 0) {
    errors.push('capabilities must be a non-empty list');
  } else {
    const seen = new Set<string>();
    for (const cap of manifest.capabilities) {
      if (!ALLOWED_CAPABILITIES.has(cap)) errors.push(`unsupported capability: ${String(cap)}`);
      if (seen.has(cap)) errors.push(`duplicate capability: ${cap}`);
      seen.add(cap);
    }
  }
  if (!Number.isInteger(manifest.timeoutMs) || manifest.timeoutMs < 100 || manifest.timeoutMs > 15000) {
    errors.push('timeoutMs must be an integer between 100 and 15000');
  }
  if (
    manifest.maxMemoryMb !== undefined &&
    (!Number.isInteger(manifest.maxMemoryMb) || manifest.maxMemoryMb < 32 || manifest.maxMemoryMb > 256)
  ) {
    errors.push('maxMemoryMb must be an integer between 32 and 256');
  }
  if (!manifest.configSchema || typeof manifest.configSchema !== 'object' || Array.isArray(manifest.configSchema)) {
    errors.push('configSchema must be an object');
  } else {
    for (const [key, spec] of Object.entries(manifest.configSchema)) {
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key)) errors.push(`invalid configSchema key: ${key}`);
      if (!['string', 'number', 'boolean'].includes(spec.type)) errors.push(`invalid configSchema type for ${key}`);
      if (spec.secretRef && spec.type !== 'string') errors.push(`secretRef field ${key} must be string`);
    }
  }
  if (manifest.allowedHosts !== undefined) {
    for (const host of manifest.allowedHosts) {
      const normalized = host.toLowerCase();
      if (!HOSTNAME_RE.test(normalized) || normalized === 'localhost' || normalized.endsWith('.local')) {
        errors.push(`invalid allowedHost: ${host}`);
      }
    }
  }
  return errors;
}

export function defineFormaPlugin(manifest: FormaPluginManifest): Readonly<FormaPluginManifest> {
  const errors = validatePluginManifest(manifest);
  if (errors.length > 0) {
    throw new Error(`Invalid Forma plugin manifest: ${errors.join('; ')}`);
  }
  return Object.freeze({ ...manifest });
}

export function validatePluginConfig(
  manifest: FormaPluginManifest,
  config: Record<string, unknown>,
): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, errors: ['config must be a JSON object'] };
  }
  const schema = manifest.configSchema ?? {};
  for (const key of Object.keys(config)) {
    if (!(key in schema)) errors.push(`unknown config key: ${key}`);
  }
  for (const [key, spec] of Object.entries(schema)) {
    const val = config[key];
    if (val === undefined || val === null) {
      if (spec.required) errors.push(`missing required config key: ${key}`);
      continue;
    }
    if (typeof val !== spec.type || (spec.type === 'number' && !Number.isFinite(val))) {
      errors.push(`config.${key} must be ${spec.type}`);
      continue;
    }
    if (spec.type === 'string' && typeof val === 'string') {
      if (spec.minLength !== undefined && val.length < spec.minLength) {
        errors.push(`config.${key} length < ${spec.minLength}`);
      }
      if (spec.maxLength !== undefined && val.length > spec.maxLength) {
        errors.push(`config.${key} length > ${spec.maxLength}`);
      }
      if (spec.secretRef && !SECRET_REF_RE.test(val)) {
        errors.push(`config.${key} must be a secret reference name (e.g. CRM_SYNC_TOKEN), never an inline secret`);
      }
    }
    if (spec.type === 'number' && typeof val === 'number') {
      if (spec.min !== undefined && val < spec.min) errors.push(`config.${key} < ${spec.min}`);
      if (spec.max !== undefined && val > spec.max) errors.push(`config.${key} > ${spec.max}`);
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalize(v);
    }
    return out;
  }
  return value;
}

export function canonicalManifestJson(manifest: FormaPluginManifest): string {
  return JSON.stringify(canonicalize(manifest));
}
