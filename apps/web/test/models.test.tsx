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
    if (path === '/api/models/routing-policy' && method === 'GET') {
      return Response.json({
        policy: {
          mode: 'default_only', routeModelId: '', queryModelId: '', generateModelId: '', repairModelId: '',
          pool: [], allowCrossProvider: false, version: 0,
        },
      });
    }
    const body = JSON.parse(String(init?.body));
    writes.push({ path, method, body, csrf: new Headers(init?.headers).get('X-CSRF-Token') });
    if (path === '/api/models/routing-policy' && method === 'PUT') {
      return Response.json({ policy: { ...body, version: Number(body.version ?? 0) + 1 } });
    }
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

test('multi-model routing policy requires explicit opt-in for cross-provider task routing', async () => {
  const lightModel: Model = {
    id: '35447140-f59c-46db-b213-369112aaeacf', name: 'Gemini Flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', modelId: 'gemini-flash', keyMask: '••••efgh',
    timeoutSeconds: 15, maxRetries: 0, enabled: true, isDefault: false, version: 1,
  };
  const { user, writes } = workspace('admin', [{ ...example, isDefault: true }, lightModel]);
  await user.click(await screen.findByRole('button', { name: '模型配置' }));
  await user.click(await screen.findByRole('button', { name: '多模型调度策略' }));
  await screen.findByText('调度模式');
  await user.click(screen.getByLabelText('按任务分工（轻量路由 / 复杂生成）'));
  await user.selectOptions(screen.getByLabelText('路由模型（ROUTE）'), lightModel.id);

  // Cross-provider save is blocked until admin checks explicit consent.
  const saveBtn = screen.getByRole('button', { name: '保存调度策略' });
  assert.ok(saveBtn.hasAttribute('disabled'));
  await user.click(screen.getByRole('checkbox'));
  assert.ok(!saveBtn.hasAttribute('disabled'));
  await user.click(saveBtn);
  await screen.findByText(/策略已保存/);
  assert.equal(writes[0]?.path, '/api/models/routing-policy');
  assert.equal(writes[0]?.method, 'PUT');
  assert.equal(writes[0]?.body.mode, 'task_role');
  assert.equal(writes[0]?.body.routeModelId, lightModel.id);
  assert.equal(writes[0]?.body.allowCrossProvider, true);
});

test('R07 & R08: weighted pool supports 3-8 members, dedupe, weight share preview, and runtime status banner', async () => {
  const models: Model[] = Array.from({ length: 9 }, (_, i) => ({
    id: `10000000-0000-4000-8000-00000000000${i + 1}`,
    name: `Pool Model ${i + 1}`,
    baseUrl: 'https://api.openai.com/v1',
    modelId: `gpt-pool-${i + 1}`,
    keyMask: `••••000${i + 1}`,
    timeoutSeconds: 30,
    maxRetries: 1,
    enabled: true,
    isDefault: i === 0,
    version: 1,
  }));
  const { user, writes } = workspace('admin', models);
  await user.click(await screen.findByRole('button', { name: '模型配置' }));
  await user.click(await screen.findByRole('button', { name: '多模型调度策略' }));

  // R08: unknown runtime status is visibly distinguished when backend omits runtime metadata
  await screen.findByText('生效状态待确认');

  // R07: switch to weighted_pool and add members up to 8 (9th must be blocked by disabled Add button)
  await user.click(screen.getByLabelText('获准模型加权分流'));
  const addBtn = screen.getByRole('button', { name: '添加分流成员' });
  await user.click(addBtn); // 3rd member
  assert.ok(screen.getByLabelText('分流模型 3'));
  for (let i = 3; i < 8; i++) {
    await user.click(addBtn);
  }
  assert.ok(screen.getByLabelText('分流模型 8'));
  assert.ok(addBtn.hasAttribute('disabled'), 'Pool must cap at 8 members even when 9 models are enabled');
  assert.ok(screen.getAllByText(/预计占比/).length === 8);

  // Duplicate model selection triggers validation error and disables save
  await user.selectOptions(screen.getByLabelText('分流模型 2'), models[0]!.id);
  await screen.findByText(/不能包含重复模型/);
  assert.ok(screen.getByRole('button', { name: '保存调度策略' }).hasAttribute('disabled'));

  // Fix duplicate and save 8-member pool
  await user.selectOptions(screen.getByLabelText('分流模型 2'), models[1]!.id);
  const saveBtn = screen.getByRole('button', { name: '保存调度策略' });
  assert.ok(!saveBtn.hasAttribute('disabled'));
  await user.click(saveBtn);
  await screen.findByText('策略已保存，生效状态待确认。');
  assert.equal(writes[0]?.body.mode, 'weighted_pool');
  assert.equal((writes[0]?.body.pool as unknown[])?.length, 8);
});
