import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const customer = { full_name: '演示甲', phone: '13900000001', company: '青禾', status: 'lead' };
const order = { order_no: 'SO-001', amount: '123.45', order_date: '2026-12-22', notes: '双资源验收' };
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const row = (page, name) => page.getByRole('row').filter({ hasText: name });

async function capture(page, root, name) {
  if (process.env.FORMA_DUAL_SCREENSHOTS !== '1') return;
  const folder = join(root, 'tmp', 'dual-resource');
  mkdirSync(folder, { recursive: true });
  await page.screenshot({ path: join(folder, name + '.png'), fullPage: true });
}

async function get(page, path) {
  const response = await page.request.get(path);
  assert.equal(response.status(), 200, path);
  return response.json();
}

async function publish(page, file, displayName) {
  await button(page, '变更提案').click();
  await page.locator('input[type=file]').setInputFiles(file);
  await page.waitForFunction(() => document.querySelector('#draft')?.value);
  await button(page, '提交预演').click();
  await button(page, '批准并应用').click();
  await button(page, '确认批准').click();
  await page.getByRole('heading', { name: displayName }).waitFor();
  await button(page, '新增').waitFor();
  console.log('Published', displayName);
}

async function save(page, fields) {
  const dialog = page.getByRole('dialog');
  for (const [name, value] of Object.entries(fields)) {
    const control = dialog.getByLabel(name);
    if (await control.evaluate(element => element.tagName === 'SELECT')) await control.selectOption(value);
    else await control.fill(value);
  }
  await button(dialog, '保存').click();
  await dialog.waitFor({ state: 'hidden' });
}

async function remove(page, name) {
  const target = row(page, name);
  await button(target, '删除').click();
  await button(page.getByRole('alertdialog'), '取消').click();
  await target.waitFor();
  await button(target, '删除').click();
  await button(page.getByRole('alertdialog'), '删除').click();
  await target.waitFor({ state: 'hidden' });
}

async function filterOrders(page) {
  const search = page.getByRole('search');
  assert.equal(await search.getByLabel('备注').evaluate(element => element.tagName), 'INPUT');
  await search.getByLabel('订单状态').selectOption('paid');
  await search.getByLabel('下单日期结束').fill(order.order_date);
  const minimum = search.getByLabel('订单金额最小值');
  await minimum.fill('123.46');
  await button(search, '查询').click();
  await page.getByText('暂无数据').waitFor();
  await minimum.fill(order.amount);
  await button(search, '查询').click();
  await row(page, order.order_no).waitFor();
}

async function manage(page, root, origin, csrfToken) {
  const sample = (name, layer) => join(root, 'examples', 'schemas', name, layer + '.json');
  await publish(page, sample('customer', 'data'), '客户管理');
  await button(page, '新增').click();
  await save(page, { 客户姓名: customer.full_name, 手机号: customer.phone, 所属公司: customer.company });
  await button(row(page, customer.full_name), '编辑').click();
  await save(page, { 客户状态: 'active' });
  await row(page, customer.full_name).getByText('已成交').waitFor();
  await button(page, '新增').click();
  await save(page, { 客户姓名: '演示乙', 手机号: '13900000002' });
  await remove(page, '演示乙');
  await row(page, customer.full_name).waitFor();
  await publish(page, sample('order', 'data'), '订单管理');
  const published = await get(page, '/api/resources/orders');
  for (const layer of ['view', 'action']) {
    assert.deepEqual(published[layer], JSON.parse(readFileSync(sample('order', layer), 'utf8')));
  }
  await button(page, '新增').click();
  await save(page, { 订单编号: order.order_no, 订单金额: order.amount, 下单日期: order.order_date, 备注: order.notes });
  await row(page, order.order_no).getByText('待付款').waitFor();
  const before = await get(page, '/api/resources/orders/records');
  for (const [payload, status] of [[order, 409], [{ ...order, order_no: 'SO-NEG', amount: '-1' }, 422]]) {
    const result = await page.request.post('/api/resources/orders/records', {
      headers: { Origin: origin, 'X-CSRF-Token': csrfToken }, data: { payload },
    });
    assert.equal(result.status(), status);
  }
  assert.deepEqual(await get(page, '/api/resources/orders/records'), before);
  console.log('Duplicate order 409 and negative amount 422, original order unchanged');
  await button(row(page, order.order_no), '编辑').click();
  await save(page, { 订单状态: 'paid' });
  await row(page, order.order_no).getByText('已付款').waitFor();
  await button(page, '新增').click();
  await save(page, { 订单编号: 'SO-002', 订单金额: '0', 下单日期: order.order_date });
  await row(page, 'SO-002').waitFor();
  await capture(page, root, 'orders-admin');
  await remove(page, 'SO-002');
  await filterOrders(page);
  console.log('Both resources: browser CRUD, exact order snapshots, decimal and date filters OK');
}

async function checkReader(page, origin, schema, record, create, update) {
  const base = '/api/resources/' + schema.resource + '/records';
  const before = await get(page, base);
  assert.equal(before.total, 1);
  const [item] = before.items;
  assert.equal(item.row_version, 2);
  assert.deepEqual(schema.action.actions, []);
  assert(schema.view.form.sections.every(section => section.fields.every(field => field.hiddenInCreate && field.readonlyOnEdit)));
  await row(page, record).waitFor();
  for (const label of ['变更提案', '新增', '编辑', '删除']) assert.equal(await button(page, label).count(), 0);
  const { csrfToken } = await get(page, '/api/session');

  // Use a valid cookie, CSRF header and row version. A CSRF failure is not evidence of RBAC.
  for (const [method, data] of [
    ['POST', { payload: create }],
    ['PATCH', { payload: update, expectedRowVersion: item.row_version }],
    ['DELETE', { expectedRowVersion: item.row_version }],
  ]) {
    const requestId = 'm24-denied-' + schema.resource + '-' + method;
    const response = await page.request.fetch(method === 'POST' ? base : base + '/' + item.id, {
      method, data, headers: { Origin: origin, 'X-CSRF-Token': csrfToken, 'X-Request-Id': requestId },
    });
    assert.equal(response.status(), 403, requestId);
    const error = await response.json();
    assert.equal(error.code, 'PERMISSION_DENIED');
    assert.equal(error.requestId, requestId);
  }
  assert.deepEqual(await get(page, base), before);
  console.log(schema.resource, 'read-only UI, POST/PATCH/DELETE 403, rows and versions unchanged');
  return item;
}

export async function verifyWorkspace(browser, origin, admin, reader, root) {
  const page = await browser.newPage({ baseURL: origin, viewport: { width: 1480, height: 960 } });
  page.setDefaultTimeout(12_000);
  const unexpected = [];
  page.on('pageerror', error => unexpected.push(error.message));
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin !== origin || url.pathname.startsWith('/api/chat')) unexpected.push(url.pathname);
  });
  async function login(user) {
    await page.getByLabel('邮箱').fill(user.email);
    await page.getByLabel('密码', { exact: true }).fill(user.password);
    await button(page, '登录').click();
    await button(page, '退出').waitFor();
    return get(page, '/api/session');
  }

  // Compose waits for the processes to start. Wait for the proxy to reach BFF as well.
  for (let attempt = 0; attempt < 40; attempt++) {
    const response = await page.request.get('/api/session').catch(() => null);
    if (response?.status() === 401) break;
    if (attempt === 39) throw new Error('Web proxy did not reach BFF');
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  await page.goto('/');
  const operator = await login(admin);
  await manage(page, root, origin, operator.csrfToken);
  const original = await get(page, '/api/resources/customers/records');
  assert.equal(original.items[0].phone, customer.phone);
  await button(page, '退出').click();
  const member = await login(reader);
  assert.notEqual(member.userId, operator.userId);
  assert.deepEqual([...member.permissions].sort(), ['app:customers:read', 'app:orders:read']);
  const schema = await get(page, '/api/resources/customers');
  const first = await checkReader(page, origin, schema, customer.full_name,
    { ...customer, phone: '13900000003' }, { company: '不可修改' });
  assert(!('phone' in first));
  assert(!schema.data.fields.some(field => field.name === 'phone'));
  assert(!schema.view.columns.some(column => column.field === 'phone'));
  assert.equal(await page.getByText('手机号', { exact: true }).count(), 0);
  assert.equal(await page.getByLabel('手机号').count(), 0);
  await capture(page, root, 'customers-reader');
  await button(page, '订单管理').click();
  const second = await checkReader(page, origin, await get(page, '/api/resources/orders'),
    order.order_no, { ...order, order_no: 'SO-003' }, { amount: '0' });
  assert.equal(second.amount, order.amount);
  await filterOrders(page);
  const sorted = page.waitForResponse(response =>
    new URL(response.url()).searchParams.get('sortField') === 'amount');
  await button(page, '订单金额').click();
  assert.equal((await sorted).status(), 200);
  await row(page, order.order_no).waitFor();
  await capture(page, root, 'orders-reader');
  await button(page, '退出').click();
  await button(page, '登录').waitFor();
  assert.deepEqual(unexpected, []);
}
