import './dom.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ActionSchema, DataFieldSchema, DataSchema, ViewSchema } from '@forma-ai/schema';
import { RecordEditor } from '../src/engine/RecordEditor.js';
import { displayValue, parseField } from '../src/engine/form-values.js';

afterEach(cleanup);
const base = { schemaVersion: '1.0', resource: 'items', revision: 2 };
const schema = {
  resource: base.resource, revision: base.revision,
  data: DataSchema.parse({ ...base, displayName: '商品', fields: [
    { name: 'id', label: '编号', type: 'text', systemManaged: true },
    { name: 'name', label: '名称', type: 'text', validation: { required: true, minLength: 2 } },
    { name: 'cost', label: '价格', type: 'decimal', validation: { min: 0 } },
    { name: 'count', label: '件数', type: 'integer', defaultValue: 5 },
    { name: 'active', label: '启用', type: 'boolean', validation: { required: true } },
    { name: 'info', label: '详情', type: 'json' },
  ] }),
  view: ViewSchema.parse({ ...base, layout: 'standard_crud_table', columns: [{ field: 'name' }],
    form: { mode: 'drawer', sections: [{ title: '商品资料', fields: [
      { field: 'id', widget: 'input', hiddenInCreate: true, readonlyOnEdit: true },
      { field: 'name', widget: 'input', readonlyOnEdit: true },
      { field: 'cost', widget: 'number_input' },
      { field: 'count', widget: 'number_input' },
      { field: 'active', widget: 'switch' },
      { field: 'info', widget: 'textarea', hiddenInCreate: true },
    ] }] },
  }),
  action: ActionSchema.parse({ ...base, actions: [] }),
};
const row = { id: '1', row_version: 2, name: '商品甲', cost: '1.23', count: 3, active: true, info: { color: '红' } };
const save = () => screen.getByRole('button', { name: '保存' });

test('create form follows projected permissions, validates values and preserves decimal precision', async () => {
  const user = userEvent.setup();
  const calls: unknown[] = [];
  render(<RecordEditor schema={schema} onCancel={() => {}} onSave={async payload => { calls.push(payload); }} />);
  assert(screen.getByRole('dialog', { name: '新增商品' }));
  assert.equal(screen.queryByLabelText('编号'), null);
  assert.equal(screen.queryByLabelText('详情'), null);
  assert.equal(screen.getByLabelText<HTMLInputElement>('件数').value, '5');
  const name = screen.getByRole('textbox', { name: '名称' });
  await user.type(name, '甲');
  await user.type(screen.getByLabelText('价格'), '100.0000000000000001');
  await user.click(save());
  assert.equal((await screen.findByRole('alert')).textContent, '至少输入 2 个字符');
  assert.equal(calls.length, 0);
  await user.type(name, '乙');
  await user.click(save());
  await waitFor(() => assert.deepEqual(calls, [{ name: '甲乙', cost: '100.0000000000000001', active: false }]));
});

test('edit sends only changed fields, supports null and JSON, and retains drafts on failure', async () => {
  const user = userEvent.setup();
  const calls: unknown[] = [];
  render(<RecordEditor schema={schema} row={row} onCancel={() => {}} onSave={async payload => {
    calls.push(payload);
    throw new Error('数据已更新');
  }} />);
  assert(screen.getByRole<HTMLInputElement>('textbox', { name: '名称' }).readOnly);
  await user.click(save());
  assert.equal((await screen.findByRole('alert')).textContent, '请先修改要保存的字段');
  await user.clear(screen.getByLabelText('价格'));
  const info = screen.getByLabelText<HTMLTextAreaElement>('详情');
  await user.clear(info);
  await user.type(info, '错误');
  await user.click(save());
  assert.equal((await screen.findByRole('alert')).textContent, '请输入有效的 JSON');
  assert.equal(calls.length, 0);
  await user.clear(info);
  await user.type(info, '{{"color":"蓝"}');
  await user.click(save());
  assert.equal((await screen.findByRole('alert')).textContent, '数据已更新');
  assert.equal(info.value, '{"color":"蓝"}');
  assert.deepEqual(calls, [{ cost: null, info: { color: '蓝' } }]);
});

test('datetime inputs round-trip local time to UTC, invalid dates and non-int32 values fail', () => {
  const field = (type: string) => DataFieldSchema.parse({ name: 'value', label: '值', type });
  const datetime = field('datetime');
  const stamp = '2026-02-02T15:16:17.000Z';
  assert.equal(parseField(datetime, displayValue(datetime, stamp)), stamp);
  assert.equal(parseField(field('date'), '2024-02-29'), '2024-02-29');
  assert.throws(() => parseField(field('date'), '2026-02-29'));
  assert.throws(() => parseField(field('integer'), '2147483648'));
  assert.throws(() => parseField(field('integer'), '1.1'));
  assert.equal(parseField(field('integer'), '0'), 0);
  assert.throws(() => parseField(field('json'), '{"n":9007199254740993}'));
});
