import './dom.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import type { Api, RecordRow, ResourceSchema } from '../src/api.js';
import { parseResource } from '../src/engine/index.js';
import { ResourcePage } from '../src/engine/ResourcePage.js';
import PluginViewSandbox from '../src/sandbox/PluginViewSandbox.js';
import {
  parsePluginMessage,
  SANDBOX_ATTR,
  SANDBOX_CSP,
  sanitizeRecordsForPlugin,
  validateSeparateOriginUrl,
  wrapSandboxedDocument,
} from '../src/sandbox/protocol.js';

afterEach(cleanup);

function loadCustomerSchema(): ResourceSchema {
  const dir = new URL('../../../examples/schemas/customer/', import.meta.url);
  const read = (name: string) => JSON.parse(readFileSync(new URL(name, dir), 'utf8'));
  return parseResource(
    { resource: 'customers', revision: 1, data: read('data.json'), view: read('view.json'), action: read('action.json') },
    { resource: 'customers', revision: 1, displayName: '客户管理' },
    [
      'app:customers:read',
      'app:customers:create',
      'field:customers.phone:read',
      'field:customers.phone:write',
    ],
  );
}

test('sandbox protocol enforces independent origin, strict CSP, channel/payload rules, and strips secrets', () => {
  assert.equal(SANDBOX_ATTR, 'allow-scripts');
  assert.equal(SANDBOX_ATTR.includes('allow-same-origin'), false);
  assert.ok(SANDBOX_CSP.includes("connect-src 'none'"));
  assert.ok(SANDBOX_CSP.includes("object-src 'none'"));

  // Independent origin validation
  assert.equal(validateSeparateOriginUrl('https://host.example.com/plugin.html', 'https://host.example.com').ok, false);
  assert.equal(validateSeparateOriginUrl('javascript:alert(1)', 'https://host.example.com').ok, false);
  assert.equal(validateSeparateOriginUrl('https://user:pass@plugins.example.com/view.html', 'https://host.example.com').ok, false);
  const separate = validateSeparateOriginUrl('https://plugins.example.com/view.html', 'https://host.example.com');
  assert.equal(separate.ok, true);

  // Message channel & payload validation
  const validIds = new Set(['rec-1']);
  assert.equal(parsePluginMessage({ channelId: 'wrong', type: 'forma:plugin:ready' }, 'ch-1', validIds, 640).ok, false);
  assert.equal(parsePluginMessage({ channelId: 'ch-1', type: 'forma:plugin:get_token' }, 'ch-1', validIds, 640).ok, false);
  assert.equal(
    parsePluginMessage({ channelId: 'ch-1', type: 'forma:plugin:select_record', payload: { recordId: 'rec-unknown' } }, 'ch-1', validIds, 640).ok,
    false,
  );
  const resized = parsePluginMessage({ channelId: 'ch-1', type: 'forma:plugin:resize', payload: { height: 9999 } }, 'ch-1', validIds, 640);
  assert.equal(resized.ok, true);
  if (resized.ok && resized.message.type === 'forma:plugin:resize') {
    assert.equal(resized.message.payload.height, 640);
  }

  // Record sanitization strips undeclared host secrets
  const schema = loadCustomerSchema();
  const rows: RecordRow[] = [
    { id: 'rec-1', row_version: 1, full_name: '甲', phone: '139****0001', company: '星河科技', status: 'active', csrfToken: 'SECRET_CSRF', cookie: 'SECRET_COOKIE' },
  ];
  const clean = sanitizeRecordsForPlugin(schema, rows);
  assert.equal(clean[0]?.full_name, '甲');
  assert.equal('csrfToken' in (clean[0] ?? {}), false);
  assert.equal('cookie' in (clean[0] ?? {}), false);

  // CSP meta injection precedes script execution
  const doc = wrapSandboxedDocument('<html><head><title>X</title></head><body>hi</body></html>');
  assert.ok(doc.includes('http-equiv="Content-Security-Policy"'));
  assert.ok(doc.includes("connect-src 'none'"));
});

test('PluginViewSandbox enforces permissions, independent origin, sandbox attribute, and timeout isolation', async () => {
  const schema = loadCustomerSchema();
  const rows: RecordRow[] = [{ id: 'rec-1', row_version: 1, full_name: '甲', status: 'active' }];

  // Missing permission -> refuses to mount iframe
  const { rerender } = render(createElement(PluginViewSandbox, {
    spec: {
      pluginKey: 'customer-kanban',
      version: '1.0.0',
      displayName: '客户状态看板',
      resource: 'customers',
      requiredPermission: 'app:customers:read',
      inlineHtml: '<p>demo</p>',
      bootTimeoutMs: 120,
    },
    schema,
    records: rows,
    permissions: [],
  }));
  assert.ok(screen.getByRole('alert').textContent?.includes('缺少自定义视图插件所需权限'));
  assert.equal(document.querySelector('iframe'), null);

  // Same-origin entryUrl -> rejected
  rerender(createElement(PluginViewSandbox, {
    spec: {
      pluginKey: 'customer-kanban',
      version: '1.0.0',
      displayName: '客户状态看板',
      resource: 'customers',
      requiredPermission: 'app:customers:read',
      entryUrl: window.location.origin + '/same-origin-plugin.html',
      bootTimeoutMs: 120,
    },
    schema,
    records: rows,
    permissions: ['app:customers:read'],
  }));
  assert.ok(screen.getByRole('alert').textContent?.includes('独立源'));
  assert.equal(document.querySelector('iframe'), null);

  // Valid opaque-origin sandbox mounts with sandbox="allow-scripts", then isolates cleanly on boot timeout
  rerender(createElement(PluginViewSandbox, {
    spec: {
      pluginKey: 'customer-kanban',
      version: '1.0.0',
      displayName: '客户状态看板',
      resource: 'customers',
      requiredPermission: 'app:customers:read',
      inlineHtml: '<p>slow</p>',
      bootTimeoutMs: 100,
    },
    schema,
    records: rows,
    permissions: ['app:customers:read'],
  }));
  const frame = document.querySelector('iframe');
  assert.ok(frame, 'expected sandboxed iframe');
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(frame.getAttribute('referrerpolicy'), 'no-referrer');
  assert.ok(frame.getAttribute('srcdoc')?.includes("connect-src 'none'"));

  await waitFor(() => {
    assert.ok(screen.getByRole('alert').textContent?.includes('启动超时，已自动隔离'));
  });
});

test('Plugin fault never blocks standard ResourcePage table rendering or controls', async () => {
  const schema = loadCustomerSchema();
  const api: Api = async <T,>() =>
    ({
      total: 1,
      items: [{ id: 'rec-1', row_version: 1, full_name: '甲', phone: '139****0001', company: '星河集团', status: 'active' }],
    }) as T;

  render(createElement(ResourcePage, {
    schema,
    api,
    onRefresh: () => undefined,
    permissions: ['app:customers:read', 'app:customers:create', 'field:customers.phone:read'],
    customView: {
      pluginKey: 'broken-kanban',
      version: '1.0.0',
      displayName: '客户状态看板',
      resource: 'customers',
      requiredPermission: 'app:customers:read',
      inlineHtml: '<script>throw new Error("boom")</script>',
      bootTimeoutMs: 100,
    },
  }));

  await screen.findByText('星河集团');
  fireEvent.click(screen.getByRole('button', { name: '客户状态看板' }));

  // Even after the plugin times out / faults, the standard table row remains visible and interactive.
  await waitFor(() => {
    assert.ok(screen.getByRole('alert').textContent?.includes('已自动隔离，标准数据表不受影响'));
  });
  assert.ok(screen.getByText('星河集团'));
  assert.ok(screen.getByRole('button', { name: '刷新资源' }));
});
