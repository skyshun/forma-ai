import './dom.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.js';
import type { Model } from '../src/models/ModelForm.js';

const original = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = original;
});

const example: Model = {
  id: '25447140-f59c-46db-b213-369112aaeacf', name: 'Alpha',
  baseUrl: 'https://api.openai.com/v1', modelId: 'alpha-1', keyMask: '••••abcd',
  timeoutSeconds: 15, maxRetries: 0, enabled: true, isDefault: false, version: 1,
};

const button = (name: string) => screen.getByRole('button', { name });
const field = (name: string) => screen.getByLabelText<HTMLInputElement>(name);

function workspace(role: string, initial: Model[] = []) {
  const user = userEvent.setup();
  let models = initial;
  const writes: { path: string; method: string; body: Record<string, unknown>; csrf: string | null }[] = [];
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    if (path === '/api/session') return Response.json({
      valid: true, userId: 'person', workspaceId: 'default', roles: [role], permissions: [], csrfToken: 'token',
    });
    if (path === '/api/resources') return Response.json({ resources: [] });
    const method = init?.method ?? 'GET';
    if (path === '/api/models' && method === 'GET') return Response.json({ models });
    const body = JSON.parse(String(init?.body));
    writes.push({ path, method, body, csrf: new Headers(init?.headers).get('X-CSRF-Token') });
    if (path.endsWith('/test')) return Response.json({ message: 'secret-on-failure' }, { status: 502 });
    if (path.endsWith('/default')) {
      models = models.map(row => ({ ...row, isDefault: body.id === row.id }));
    } else if (method === 'DELETE') {
      models = [];
    } else if (method === 'POST' || method === 'PATCH') {
      const { apiKey: _, ...settings } = body;
      models = [{ ...example, ...settings }];
      return Response.json({ model: models[0] });
    }
    return Response.json({ ok: true });
  };
  render(<App />);
  return { user, writes };
}

test('a non-admin cannot open model settings', async () => {
  workspace('reader');
  await screen.findByText('工作区成员');
  assert.equal(screen.queryByText('系统管理'), null);
  assert.equal(screen.queryByRole('button', { name: '模型配置' }), null);
});

test('admin saves a masked key, preserves it on edit and must replace it for a different endpoint', async () => {
  const { user, writes } = workspace('admin');
  await user.click(await screen.findByRole('button', { name: '模型配置' }));
  await user.click(await screen.findByRole('button', { name: '新增模型' }));
  await user.type(field('显示名称'), example.name);
  await user.type(field('模型 ID'), example.modelId);
  assert.equal(field('API Key').type, 'password');
  await user.type(field('API Key'), 'fixture-abcd');
  await user.click(button('保存'));
  await screen.findByText('密钥 ••••abcd');
  const { id, keyMask, version, isDefault, ...settings } = example;
  assert.deepEqual(writes[0], {
    path: '/api/models', method: 'POST', csrf: 'token', body: { ...settings, apiKey: 'fixture-abcd' },
  });
  assert.equal(screen.queryByText(/fixture-abcd/), null);
  await user.click(button('编辑'));
  assert.equal(field('API Key').value, '');
  await user.click(button('保存'));
  await screen.findByRole('article', { name: example.name });
  assert.deepEqual(writes[1], {
    path: '/api/models/' + id, method: 'PATCH', csrf: 'token', body: { ...settings, version },
  });
  await user.click(button('编辑'));
  await user.type(field('API Key'), 'one-address-only');
  await user.click(button('Gemini'));
  assert.equal(field('API Key').value, '');
  assert.equal(field('API Key').required, true);
  assert.equal(field('Base URL').value, 'https://generativelanguage.googleapis.com/v1beta/openai');
  await user.click(button('保存'));
  assert.equal(writes.length, 2);
  await user.click(button('取消'));
  await user.click(button('测试连接'));
  assert.match((await screen.findByRole('alert')).textContent ?? '', /连接测试失败/);
  assert.equal(screen.queryByText(/secret-on-failure/), null);
});

test('clear default before deactivation and require confirmation before deletion', async () => {
  const { user, writes } = workspace('admin', [example]);
  await user.click(await screen.findByRole('button', { name: '模型配置' }));
  await user.click(await screen.findByRole('button', { name: '设为默认' }));
  await screen.findByText('默认模型');
  assert.equal(screen.queryByRole('button', { name: '停用' }), null);
  assert.equal(screen.queryByRole('button', { name: '删除' }), null);
  await user.click(button('清空默认'));
  await user.click(await screen.findByRole('button', { name: '停用' }));
  await screen.findByText('已停用');
  assert.ok(button('设为默认').hasAttribute('disabled'));
  await user.click(button('删除'));
  assert.equal(writes.length, 3);
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认删除' }));
  await screen.findByText('尚未配置模型');
  assert.deepEqual(writes.slice(0, 2).map(row => row.body), [{ id: example.id }, { id: '' }]);
  assert.equal(writes[2]?.body.enabled, false);
  assert.equal(writes[2]?.body.apiKey, undefined);
  assert.deepEqual(writes[3], {
    path: '/api/models/' + example.id, method: 'DELETE', body: { version: 1 }, csrf: 'token',
  });
});
