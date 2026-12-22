import './dom.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.js';
import type { ResourceSchema } from '../src/api.js';

function sample(directory: string): ResourceSchema {
  const load = (part: string) => JSON.parse(readFileSync(
    new URL(`../../../examples/schemas/${directory}/${part}.json`, import.meta.url), 'utf8',
  ));
  const data = load('data');
  return { resource: data.resource, revision: data.revision, data, view: load('view'), action: load('action') };
}

test('the same workspace switches real customer/order schemas and discards privileged UI on refresh', async t => {
  const customer = sample('customer');
  const order = sample('order');
  const original = globalThis.fetch;
  const unexpected: string[] = [];
  const queries: URL[] = [];
  let reader = false;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const resources = reader ? [order] : [customer, order];
    if (url.origin === 'http://localhost' && init?.method === 'GET') {
      if (url.pathname === '/api/session') return Response.json({
        valid: true, userId: reader ? 'reader' : 'admin', workspaceId: 'default',
        roles: [reader ? 'reader' : 'admin'], csrfToken: 'test-token',
        permissions: reader ? ['app:orders:read'] : [
          'app:*:read', 'app:*:create', 'app:*:update', 'app:*:delete',
          'field:customers.phone:read', 'field:customers.phone:write', 'sys:schema:propose',
        ],
      });
      if (url.pathname === '/api/resources') return Response.json({ resources: resources.map(item => ({
        resource: item.resource, displayName: item.data.displayName, revision: item.revision,
      })) });
      for (const schema of resources) {
        const base = '/api/resources/' + schema.resource;
        if (url.pathname === base) return Response.json(reader
          ? { ...schema, action: { ...schema.action, actions: [] } } : schema);
        if (url.pathname !== base + '/records') continue;
        queries.push(url);
        const values = schema === customer
          ? { full_name: '陈一', phone: '13900000001', status: 'active' }
          : { order_no: reader ? 'SO-002' : 'SO-001', amount: '128.50', status: 'paid', order_date: '2026-12-22' };
        return Response.json({ items: [{ ...values, id: 'row-1', row_version: 1 }], total: 1 });
      }
    }
    unexpected.push(String(input));
    return Response.json({ message: '未配置的请求' }, { status: 404 });
  };
  t.after(() => { globalThis.fetch = original; });
  const user = userEvent.setup();
  const button = (name: string) => screen.getByRole('button', { name });
  const search = () => within(screen.getByRole('search'));
  const table = () => within(screen.getByRole('table'));
  const app = render(<App />);
  t.after(app.unmount);

  await screen.findByText('陈一', {}, { timeout: 3000 });
  assert(table().getByRole('columnheader', { name: '手机号' }));
  await user.type(search().getByLabelText('客户姓名'), '陈{Enter}');
  await user.click(button('新增客户'));
  const customerForm = within(await screen.findByRole('dialog'));
  assert(customerForm.getByRole('textbox', { name: '客户姓名' }));
  await user.click(customerForm.getByText('取消'));

  await user.click(button('订单管理'));
  await screen.findByText('SO-001');
  assert.equal(screen.queryByText('陈一'), null);
  assert.equal(screen.queryByText('新增客户'), null);
  assert.equal(search().queryByLabelText('客户姓名'), null);
  assert.equal(table().queryByRole('columnheader', { name: '手机号' }), null);
  assert(table().getByRole('columnheader', { name: '订单金额' }));
  assert(table().getByText('已付款'));
  const firstOrder = queries.find(query => query.pathname === '/api/resources/orders/records');
  assert(firstOrder && !firstOrder.searchParams.has('filters'));
  await user.type(search().getByLabelText('订单编号'), 'SO{Enter}');
  await screen.findByText('SO-001');
  assert.deepEqual(queries.filter(query => query.searchParams.has('filters')).map(query => [
    query.pathname, JSON.parse(query.searchParams.get('filters')!),
  ]), [
    ['/api/resources/customers/records', [{ field: 'full_name', operator: 'ilike', value: '陈' }]],
    ['/api/resources/orders/records', [{ field: 'order_no', operator: 'ilike', value: 'SO' }]],
  ]);
  await user.click(button('编辑'));
  const orderForm = within(await screen.findByRole('dialog'));
  assert(orderForm.getByDisplayValue('SO-001'));
  assert(orderForm.getByRole('spinbutton', { name: '订单金额' }));
  assert.equal(orderForm.queryByRole('textbox', { name: '客户姓名' }), null);
  await user.click(orderForm.getByText('取消'));

  reader = true;
  await user.click(button('刷新目录'));
  await screen.findByText('SO-002');
  assert.equal(screen.queryByText('SO-001'), null);
  assert.equal(screen.queryByRole('group', { name: '记录操作' }), null);
  for (const name of ['客户管理', '变更提案', '编辑', '删除']) {
    assert.equal(screen.queryByRole('button', { name }), null);
  }
  assert.equal(search().getByLabelText<HTMLInputElement>('订单编号').value, '');
  assert.deepEqual(unexpected, []);
});
