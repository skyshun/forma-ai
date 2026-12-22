import './dom.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { useState } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  Badge, Button, ConfirmDialog, DataTable, FieldControl, FilterBar, RecordForm, Toolbar,
  type FieldSpec, type FieldValues, type TableSort, type WidgetType,
} from '../src/index.js';

afterEach(cleanup);
const button = (name: string) => screen.getByRole('button', { name });
const nameField: FieldSpec = { field: 'name', label: '姓名', widget: 'input' };
const table = {
  label: '名单', columns: [{ key: 'name', label: '姓名', sortable: true, render: (name: string) => name }],
  rows: ['陈思远'], rowKey: (name: string) => name,
};

test('loading, failure and empty rows replace stale data and retry is keyboard accessible', async () => {
  const user = userEvent.setup();
  let retries = 0;
  const { rerender } = render(<DataTable {...table} loading />);
  assert.equal(screen.getByRole('table').getAttribute('aria-busy'), 'true');
  assert.equal(screen.getByRole('status').textContent, '正在加载');
  assert.equal(screen.queryByText('陈思远'), null);
  rerender(<DataTable {...table} error="连接失败" onRetry={() => retries++} />);
  assert.match(screen.getByRole('alert').textContent!, /连接失败/);
  assert.equal(screen.queryByText('陈思远'), null);
  await user.tab();
  assert.equal(document.activeElement, button('重试'));
  await user.keyboard('{Enter}');
  assert.equal(retries, 1);
  rerender(<DataTable {...table} rows={[]} />);
  assert.match(screen.getByRole('status').textContent!, /暂无数据/);
  assert.equal(screen.queryByRole('alert'), null);
});

test('sorting and paging use controlled state with accessible direction and bounds', async () => {
  const user = userEvent.setup();
  let sort: TableSort | undefined;
  let page = 1;
  render(<DataTable {...table} sort={{ key: 'name', direction: 'asc' }} onSort={next => { sort = next; }}
    pagination={{ page, pageSize: 10, total: 11, onPageChange: next => { page = next; } }} />);
  assert.equal(screen.getByRole('columnheader', { name: '姓名' }).getAttribute('aria-sort'), 'ascending');
  await user.tab();
  await user.keyboard(' ');
  assert.deepEqual(sort, { key: 'name', direction: 'desc' });
  assert(button('上一页').hasAttribute('disabled'));
  assert.equal(button('第 1 页').getAttribute('aria-current'), 'page');
  await user.click(button('下一页'));
  assert.equal(page, 2);
});

test('filter keeps draft inputs until Enter and supports resetting selects', async () => {
  const user = userEvent.setup();
  let submitted: FieldValues = {};
  function Search() {
    const [values, set] = useState<FieldValues>({});
    return <FilterBar fields={[nameField, { field: 'status', widget: 'select', label: '状态',
      options: [{ label: '已成交', value: 'active' }] }]}
      values={values} onChange={(key, value) => set({ ...values, [key]: value })}
      onSubmit={() => { submitted = values; }} onReset={() => set({})} />;
  }
  render(<Search />);
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: '姓名' });
  const select = screen.getByRole<HTMLSelectElement>('combobox', { name: '状态' });
  await user.selectOptions(select, 'active');
  await user.type(input, '林');
  assert.deepEqual(submitted, {});
  await user.keyboard('{Enter}');
  assert.deepEqual(submitted, { name: '林', status: 'active' });
  await user.click(button('重置'));
  assert.equal(input.value, '');
  assert.equal(select.value, '');
});

test('form fields expose errors and read-only controls, switch works with Space, busy blocks submit', async () => {
  const user = userEvent.setup();
  let checked: unknown;
  let saves = 0;
  const props = {
    sections: [{ title: '信息', fields: [
      { ...nameField, readOnly: true },
      { field: 'enabled', widget: 'switch', label: '启用' },
    ] as FieldSpec[] }],
    values: { name: '张明' }, errors: { name: '姓名已存在' }, onCancel() {},
    onChange: (_: string, value: unknown) => { checked = value; }, onSubmit: () => { saves++; },
  };
  const { rerender } = render(<RecordForm {...props} />);
  const name = screen.getByRole<HTMLInputElement>('textbox', { name: '姓名', description: '姓名已存在' });
  assert(name.readOnly);
  assert.equal(name.getAttribute('aria-invalid'), 'true');
  await user.tab();
  await user.tab();
  assert.equal(document.activeElement, screen.getByRole('switch'));
  await user.keyboard(' ');
  assert.equal(checked, true);
  await user.click(button('保存'));
  rerender(<RecordForm {...props} busy />);
  await user.click(button('保存中…'));
  assert.equal(saves, 1);
});

test('phone mask hides digits outside editing, read-only keeps masking', async () => {
  const user = userEvent.setup();
  const spec: FieldSpec = { field: 'phone', label: '电话', widget: 'phone_mask' };
  const { rerender } = render(<FieldControl spec={spec} value="13800008888" onChange={() => {}} />);
  const input = screen.getByRole<HTMLInputElement>('textbox');
  assert.equal(input.value, '138****8888');
  await user.tab();
  assert.equal(input.value, '13800008888');
  await user.tab();
  assert.equal(input.value, '138****8888');
  rerender(<FieldControl spec={{ ...spec, readOnly: true }} value="13800008888" onChange={() => {}} />);
  await user.click(input);
  assert.equal(input.value, '138****8888');
});

test('fixed widgets map to native inputs and render badge data as text', () => {
  const view = (widget: WidgetType) => <FieldControl spec={{ ...nameField, widget }}
    value={widget === 'badge' ? '<img src=x>' : ''} onChange={() => {}} />;
  const { rerender, container } = render(view('textarea'));
  assert.equal(screen.getByLabelText('姓名').tagName, 'TEXTAREA');
  for (const [widget, type] of [['date_picker', 'date'], ['datetime_picker', 'datetime-local'], ['number_input', 'number']] as const) {
    rerender(view(widget));
    assert.equal(screen.getByLabelText<HTMLInputElement>('姓名').type, type);
  }
  rerender(view('badge'));
  assert.equal(container.querySelector('img'), null);
  assert(screen.getByText('<img src=x>'));
});

test('unknown controls, prototype keys, icons and badge tones are rejected', () => {
  for (const widget of ['script', '__proto__', 'constructor']) {
    assert.throws(() => render(<FieldControl spec={{ ...nameField, widget: widget as WidgetType }}
      value="" onChange={() => {}} />), /Unsupported widget/);
  }
  assert.throws(() => render(<Toolbar label="操作" actions={[{ id: 'x', label: '操作', icon: 'constructor' as never }]}
    onAction={() => {}} />), /Unsupported action icon/);
  assert.throws(() => render(<Badge tone={'bg-red-500' as never}>示例</Badge>), /Unsupported badge tone/);
});

test('toolbar only dispatches enabled actions by id', async () => {
  const user = userEvent.setup();
  const calls: string[] = [];
  render(<Toolbar label="操作" actions={[
    { id: 'add', label: '新增', icon: 'plus', variant: 'primary' },
    { id: 'remove', label: '删除', disabled: true, variant: 'destructive' },
  ]} onAction={id => calls.push(id)} />);
  await user.click(button('删除'));
  await user.tab();
  await user.keyboard('{Enter}');
  assert.deepEqual(calls, ['add']);
});

test('confirmation starts on cancel, Escape restores focus, Enter confirms only on explicit selection', async () => {
  const user = userEvent.setup();
  let confirmed = 0;
  render(<ConfirmDialog title="移除客户" description="确认删除这条记录？" destructive
    trigger={<Button>删除</Button>} onConfirm={() => { confirmed++; }} />);
  const trigger = button('删除');
  await user.click(trigger);
  assert(screen.getByRole('alertdialog', { description: '确认删除这条记录？' }));
  assert.equal(document.activeElement, button('取消'));
  await user.keyboard('{Escape}');
  await waitFor(() => assert.equal(document.activeElement, trigger));
  assert.equal(confirmed, 0);
  await user.keyboard('{Enter}');
  await user.tab();
  assert.equal(document.activeElement, button('确认'));
  await user.keyboard('{Enter}');
  await waitFor(() => assert.equal(screen.queryByRole('alertdialog'), null));
  assert.equal(confirmed, 1);
});

test('pending confirmation cannot be repeated and a failure stays visible without leaking details', async () => {
  const user = userEvent.setup();
  let fail!: (error: Error) => void;
  let attempts = 0;
  render(<ConfirmDialog title="确认操作" description="确认保存？" trigger={<Button>提交</Button>}
    onConfirm={() => {
      attempts++;
      return new Promise<void>((_, reject) => { fail = reject; });
    }} />);
  await user.click(button('提交'));
  await user.click(button('确认'));
  assert(button('处理中…').hasAttribute('disabled'));
  await user.keyboard('{Escape}{Enter}');
  assert.equal(attempts, 1);
  fail(new Error('private details'));
  assert.equal((await screen.findByRole('alert')).textContent, '操作失败，请检查当前状态。');
  assert(!button('确认').hasAttribute('disabled'));
  await user.click(button('取消'));
  assert.equal(screen.queryByRole('alertdialog'), null);
});
