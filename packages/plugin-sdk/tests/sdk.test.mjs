import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalManifestJson,
  CUSTOM_VIEW_CSP,
  CUSTOM_VIEW_SANDBOX_ATTR,
  defineFormaPlugin,
  executeInvocationJson,
  validateCustomViewManifest,
  validatePluginConfig,
  validatePluginManifest,
} from '../dist/index.js';

const validManifest = {
  schemaVersion: '1.0',
  pluginKey: 'customer-sync',
  version: '1.0.0',
  kind: 'worker',
  displayName: '客户状态汇总同步',
  description: '读取当前用户有权访问的客户记录并按状态汇总',
  entryPoint: 'worker.mjs',
  capabilities: ['read_records'],
  timeoutMs: 3000,
  maxMemoryMb: 128,
  configSchema: {
    tagPrefix: { type: 'string', required: true, minLength: 1, maxLength: 32 },
    apiTokenRef: { type: 'string', required: true, secretRef: true },
    simulateDelayMs: { type: 'number', required: false, min: 0, max: 10000 },
  },
  allowedHosts: ['hooks.example.com'],
};

test('defineFormaPlugin validates exact semver, entryPoint confinement, and capabilities', () => {
  const frozen = defineFormaPlugin(validManifest);
  assert.equal(frozen.pluginKey, 'customer-sync');
  assert.equal(Object.isFrozen(frozen), true);

  // Reject path traversal, non-semver, localhost host, out-of-range timeout
  const bad = validatePluginManifest({
    ...validManifest,
    version: '1.0',
    entryPoint: '../escape.mjs',
    timeoutMs: 99999,
    allowedHosts: ['localhost', '127.0.0.1'],
  });
  assert.ok(bad.length >= 4, `expected >= 4 errors, got ${JSON.stringify(bad)}`);
});

test('validatePluginConfig enforces config schema and rejects inline plaintext secrets', () => {
  assert.deepEqual(
    validatePluginConfig(validManifest, { tagPrefix: 'crm', apiTokenRef: 'CRM_SYNC_TOKEN' }),
    { ok: true },
  );

  // Reject inline API key in secretRef field
  const inlineSecret = validatePluginConfig(validManifest, {
    tagPrefix: 'crm',
    apiTokenRef: 'sk-live-plaintext-secret-1234',
  });
  assert.equal(inlineSecret.ok, false);

  // Reject unknown keys and missing required fields
  const unknown = validatePluginConfig(validManifest, {
    tagPrefix: 'crm',
    apiTokenRef: 'CRM_SYNC_TOKEN',
    extra: true,
  });
  assert.equal(unknown.ok, false);
});

test('canonicalManifestJson is deterministic regardless of key order', () => {
  const a = canonicalManifestJson(validManifest);
  const b = canonicalManifestJson({
    configSchema: {
      simulateDelayMs: { max: 10000, min: 0, required: false, type: 'number' },
      apiTokenRef: { secretRef: true, required: true, type: 'string' },
      tagPrefix: { maxLength: 32, minLength: 1, required: true, type: 'string' },
    },
    allowedHosts: ['hooks.example.com'],
    maxMemoryMb: 128,
    timeoutMs: 3000,
    capabilities: ['read_records'],
    entryPoint: 'worker.mjs',
    description: '读取当前用户有权访问的客户记录并按状态汇总',
    displayName: '客户状态汇总同步',
    kind: 'worker',
    version: '1.0.0',
    pluginKey: 'customer-sync',
    schemaVersion: '1.0',
  });
  assert.equal(a, b);
});

test('executeInvocationJson invokes worker handler and returns structured output or error', async () => {
  const res = await executeInvocationJson(
    JSON.stringify({
      requestId: 'req-1',
      workspaceId: 'default',
      actorId: 'u-1',
      resource: 'customers',
      actionId: 'sync_customers',
      pluginKey: 'customer-sync',
      version: '1.0.0',
      entryPoint: 'worker.mjs',
      config: { tagPrefix: 'crm' },
      records: [{ full_name: '甲', status: 'active' }],
      timeoutMs: 1000,
    }),
    ctx => ({
      summary: `synced ${ctx.records.length}`,
      output: { count: ctx.records.length, prefix: ctx.config.tagPrefix },
    }),
  );
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.summary, 'synced 1');
    assert.deepEqual(res.output, { count: 1, prefix: 'crm' });
  }

  const bad = await executeInvocationJson('{bad json', () => ({ summary: '', output: {} }));
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.code, 'INVALID_INPUT');
});

test('validateCustomViewManifest enforces sandbox constants and permissions', () => {
  assert.equal(CUSTOM_VIEW_SANDBOX_ATTR, 'allow-scripts');
  assert.equal(CUSTOM_VIEW_SANDBOX_ATTR.includes('allow-same-origin'), false);
  assert.ok(CUSTOM_VIEW_CSP.includes("connect-src 'none'"));
  assert.ok(CUSTOM_VIEW_CSP.includes("object-src 'none'"));

  const errs = validateCustomViewManifest({
    schemaVersion: '1.0',
    pluginKey: 'customer-kanban',
    version: '1.0.0',
    kind: 'custom_view',
    displayName: '客户状态看板',
    resource: 'customers',
    requiredPermission: 'app:customers:read',
    bootTimeoutMs: 3000,
    maxHeightPx: 640,
  });
  assert.deepEqual(errs, []);

  const badErrs = validateCustomViewManifest({
    schemaVersion: '1.0',
    pluginKey: 'customer-kanban',
    version: '1.0',
    kind: 'custom_view',
    displayName: 'Bad',
    resource: 'customers',
    entryUrl: 'http://evil.test/view.html',
    requiredPermission: 'app:orders:read',
    bootTimeoutMs: 50,
    maxHeightPx: 2000,
  });
  assert.ok(badErrs.length >= 4);
});
