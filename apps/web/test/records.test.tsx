import './dom.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { ActionSchema, DataSchema, ViewSchema } from '@forma-ai/schema';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError, type Api, type RequestOptions, type ResourceSchema } from '../src/api.js';
import { ResourcePage } from '../src/engine/ResourcePage.js';

afterEach(cleanup);

const base = { schemaVersion: '1.0', revision: 3, resource: 'books' };
const schema: ResourceSchema = {
  resource: base.resource, revision: base.revision,
  data: DataSchema.parse({ ...base, displayName: '图书', fields: [
    { name: 'title', label: '书名', type: 'text' },
    { name: 'price', label: '售价', type: 'decimal' },
    { name: 'stock', label: '库存', type: 'integer' },
    { name: 'available', label: '上架', type: 'boolean' },
    { name: 'published', label: '出版日期', type: 'date' },
  ] }),
  view: ViewSchema.parse({ ...base, layout: 'standard_crud_table', pageSize: 10,
    columns: [{ field: 'title', sortable: true }, { field: 'price', formatter: 'currency' },
      { field: 'available', formatter: 'boolean_tag' }, { field: 'stock', visible: false }],
    filters: [
      { field: 'title', operator: 'ilike', widget: 'input' },
      { field: 'price', operator: 'gte_lte', widget: 'number_input' },
      { field: 'stock', operator: 'in', widget: 'number_input' },
      { field: 'available', operator: 'eq', widget: 'switch' },
      { field: 'published', operator: 'date_range', widget: 'date_picker' },
    ],
    form: { mode: 'dialog', sections: [{ title: '信息', fields: [{ field: 'title', widget: 'input' }] }] },
  }),
  action: ActionSchema.parse({ ...base, actions: [
    { id: 'add', label: '录入', scope: 'toolbar', permission: 'app:books:create', handler: { kind: 'builtin_crud', operation: 'create' } },
    { id: 'revise', label: '修改', scope: 'row', permission: 'app:books:update', handler: { kind: 'builtin_crud', operation: 'edit' } },
    { id: 'remove', label: '移除', scope: 'row', permission: 'app:books:delete', handler: { kind: 'builtin_crud', operation: 'delete' } },
    { id: 'inactive', label: '不可用', enabled: false, scope: 'row', permission: 'app:books:delete', handler: { kind: 'builtin_crud', operation: 'delete' } },
    { id: 'download', label: '下载', scope: 'toolbar', permission: 'app:books:export', handler: { kind: 'builtin_export', format: 'xlsx' } },
  ] }),
};

function setup(conflict = false) {
  const reads: URLSearchParams[] = [];
  const writes: { path: string; method?: string; body: unknown }[] = [];
  const api: Api = async <T,>(path: string, options?: RequestOptions) => {
    if (!options?.method || options.method === 'GET') {
      reads.push(new URL(path, 'http://localhost').searchParams);
      return { items: [{ id: 'item1', row_version: 7, title: '物理学', price: '12345.67', available: true }], total: 11 } as T;
    }
    writes.push({ path, method: options.method, body: options.body });
    if (conflict) throw new ApiError(409, '记录版本冲突');
    return {} as T;
  };
  render(<ResourcePage schema={schema} api={api} onRefresh={() => {}} />);
  return { user: userEvent.setup(), reads, writes };
}

test('published fields, formatting, server pagination and typed filtering', async () => {
  const { user, reads } = setup();
  await screen.findByText('物理学');
  assert(screen.getByText('v3'));
  assert(screen.getByText('¥12,345.67'));
  assert(screen.getByText('是', { selector: 'span' }));
  assert(!screen.queryByRole('columnheader', { name: '库存' }));
  assert(!screen.queryByText('下载'));
  assert(!screen.queryByText('不可用'));
  await user.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => assert.equal(reads.at(-1)?.get('page'), '2'));
  await user.click(screen.getByRole('button', { name: '书名' }));
  await waitFor(() => assert.equal(reads.at(-1)?.get('sortField'), 'title'));
  assert.equal(reads.at(-1)?.get('page'), '1');
  assert.equal(reads.at(-1)?.get('pageSize'), '10');
  assert.equal(reads.at(-1)?.get('sortDir'), 'asc');
  const search = within(screen.getByRole('search'));
  await user.type(search.getByLabelText('书名'), '物');
  await user.type(search.getByLabelText('售价最小值'), '0.01');
  await user.type(search.getByLabelText('库存'), '0,1');
  await user.selectOptions(search.getByLabelText('上架'), 'false');
  await user.type(search.getByLabelText('出版日期结束'), '2026-01-02');
  await user.click(search.getByText('查询'));
  await waitFor(() => assert(reads.at(-1)?.has('filters')));
  assert.deepEqual(JSON.parse(reads.at(-1)!.get('filters')!), [
    { field: 'title', operator: 'ilike', value: '物' },
    { field: 'price', operator: 'gte_lte', value: ['0.01', null] },
    { field: 'stock', operator: 'in', value: [0, 1] },
    { field: 'available', operator: 'eq', value: false },
    { field: 'published', operator: 'date_range', value: [null, '2026-01-02'] },
  ]);
  await user.click(search.getByText('重置'));
  await waitFor(() => assert(!reads.at(-1)?.has('filters')));
});

test('create and edit send only the changed payload and observed row version', async () => {
  const { user, writes } = setup();
  await user.click(screen.getByText('录入'));
  const create = within(await screen.findByRole('dialog'));
  await user.type(create.getByRole('textbox'), '生物学');
  await user.click(create.getByText('保存'));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  await user.click(await screen.findByText('修改'));
  const edit = within(await screen.findByRole('dialog'));
  await user.type(edit.getByRole('textbox'), '入门');
  await user.click(edit.getByText('保存'));
  await waitFor(() => assert.equal(writes.length, 2));
  assert.deepEqual(writes, [
    { path: '/api/resources/books/records', method: 'POST', body: { payload: { title: '生物学' } } },
    { path: '/api/resources/books/records/item1', method: 'PATCH', body: { expectedRowVersion: 7, payload: { title: '物理学入门' } } },
  ]);
});

test('delete requires explicit confirmation and never replays on version conflict', async () => {
  const { user, reads, writes } = setup(true);
  await user.click(await screen.findByText('移除'));
  assert.equal(writes.length, 0);
  await user.click(within(screen.getByRole('alertdialog')).getByText('移除'));
  await screen.findByText('记录版本冲突');
  await user.click(screen.getByText('重新加载记录'));
  await waitFor(() => assert.equal(reads.length, 2));
  assert.deepEqual(writes, [
    { path: '/api/resources/books/records/item1', method: 'DELETE', body: { expectedRowVersion: 7 } },
  ]);
});
