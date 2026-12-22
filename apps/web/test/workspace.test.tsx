import './dom.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.js';
import { createApi } from '../src/api.js';
import { parseResource } from '../src/engine/index.js';

const original = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = original;
});

const button = (name: string) => screen.getByRole('button', { name });
const resource = 'books';
const summary = { resource, revision: 1, displayName: '图书' };
const session = {
  valid: true, userId: 'user', workspaceId: 'default', roles: ['operator'],
  permissions: ['app:books:read', 'app:books:create'], csrfToken: 'session-key',
};

function metadata(revision = 1) {
  const base = { resource, revision, schemaVersion: '1.0' };
  return {
    resource, revision,
    data: { ...base, displayName: summary.displayName, fields: [
      { name: 'id', label: 'ID', type: 'text', systemManaged: true },
      { name: 'title', label: revision === 1 ? '书名' : '标题', type: 'text' },
    ] },
    view: { ...base, layout: 'standard_crud_table', columns: [{ field: 'title' }],
      form: { sections: [{ title: '基础', fields: [{ field: 'title', widget: 'input' }] }] } },
    action: { ...base, actions: [
      { id: 'add', label: '录入', scope: 'toolbar', permission: 'app:books:create',
        handler: { kind: 'builtin_crud', operation: 'create' } },
    ] },
  };
}

test('invalid widgets, mixed revisions and references to missing or ungranted fields fail closed', () => {
  const permissions = ['app:*:read'];
  const bad = metadata();
  bad.view.form.sections[0]!.fields[0]!.widget = 'script';
  assert.throws(() => parseResource(bad, summary, permissions), /配置无效/);
  const mixed = metadata();
  mixed.action.revision++;
  assert.throws(() => parseResource(mixed, summary, permissions), /版本/);
  assert.throws(() => parseResource(metadata(2), summary, permissions), /版本/);
  const missing = metadata();
  missing.view.columns[0]!.field = 'deleted';
  assert.throws(() => parseResource(missing, summary, permissions), /不可用字段/);
  const sensitive = metadata();
  Object.assign(sensitive.data.fields[1]!, { permissionKey: 'books.title' });
  assert.throws(() => parseResource(sensitive, summary, permissions), /不可用字段/);
  const parsed = parseResource(sensitive, summary, [...permissions, 'field:books.title:read']);
  assert.equal(parsed.view.form.sections[0]?.fields[0]?.readonlyOnEdit, true);
  assert.equal(parsed.action.actions.length, 0);
});

test('session login, authorized menu, version change, removal of permissions and logout', async () => {
  let authenticated = false;
  let revision = 1;
  let permissions = session.permissions;
  const paths: string[] = [];
  globalThis.fetch = async (input, init) => {
    const path = String(input).split('?')[0]!;
    paths.push(path);
    assert.equal(init?.credentials, 'same-origin');
    const headers = new Headers(init?.headers);
    if (path === '/api/login') {
      assert.equal(headers.has('X-CSRF-Token'), false);
      assert.deepEqual(JSON.parse(String(init?.body)), { email: 'reader@example.test', password: 'demo' });
      authenticated = true;
      return Response.json({ csrfToken: session.csrfToken });
    }
    if (path === '/api/logout') {
      assert.equal(headers.get('X-CSRF-Token'), session.csrfToken);
      authenticated = false;
      return new Response(null, { status: 204 });
    }
    if (!authenticated) return Response.json({ message: '未登录' }, { status: 401 });
    if (path === '/api/session') return Response.json({ ...session, permissions });
    if (path === '/api/resources') return Response.json({ resources: [
      { ...summary, revision }, { ...summary, resource: 'hidden', displayName: '隐藏资源' },
    ] });
    if (path === '/api/resources/books') return Response.json(metadata(revision));
    if (path === '/api/resources/books/records') return Response.json({
      items: [{ id: 'id1', title: '书籍示例', row_version: 1 }], total: 1,
    });
    throw new Error(path);
  };
  const user = userEvent.setup();
  render(<App />);
  await user.type(await screen.findByLabelText('邮箱'), 'reader@example.test');
  await user.type(screen.getByLabelText('密码'), 'demo');
  await user.click(button('登录'));
  await screen.findByText('书籍示例', {}, { timeout: 3000 });
  assert(button('录入'));
  assert(screen.getByText('书名'));
  assert.equal(screen.queryByText('隐藏资源'), null);
  assert.equal(screen.queryByText('变更提案'), null);
  revision++;
  permissions = ['app:books:read'];
  await user.click(button('刷新目录'));
  await screen.findByText('标题');
  assert.equal(screen.queryByText('录入'), null);
  assert.equal(screen.queryByText('书名'), null);
  assert(screen.getByText('v2'));
  permissions = [];
  await user.click(button('刷新目录'));
  await screen.findByText(/暂无可访问/);
  assert.equal(screen.queryByText('图书'), null);
  assert.equal(paths.includes('/api/resources/hidden'), false);
  await user.click(button('退出'));
  await screen.findByRole('button', { name: '登录' });
  assert.equal(authenticated, false);
});

test('writes send a session token and idempotency key without retry, expired sessions invalidate the UI', async () => {
  let calls = 0;
  let expired = false;
  globalThis.fetch = async (_path, options) => {
    calls++;
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('x-csrf-token'), 'csrf');
    assert.equal(headers.get('idempotency-key'), 'key');
    assert.equal(headers.has('authorization'), false);
    return Response.json({ message: '会话失效', code: 'UNAUTHENTICATED' }, { status: 401 });
  };
  const api = createApi('csrf', () => { expired = true; });
  await assert.rejects(api('/api/proposals', { method: 'POST', body: {}, key: 'key' }), /会话失效/);
  assert.equal(calls, 1);
  assert(expired);
});

test('a forbidden response clears the old navigation and rows before refreshing permissions', async () => {
  let denied = false;
  globalThis.fetch = async input => {
    const path = String(input);
    if (path === '/api/session') return Response.json(session);
    if (path === '/api/resources') return Response.json({ resources: denied ? [] : [summary] });
    if (path === '/api/resources/books') return Response.json(metadata());
    denied = true;
    return Response.json({ message: '拒绝' }, { status: 403 });
  };
  render(<App />);
  await screen.findByText(/权限已变化/);
  assert.equal(screen.queryByRole('navigation'), null);
  await userEvent.setup().click(button('重新加载'));
  await waitFor(() => assert(screen.getByText(/暂无可访问/)));
});
