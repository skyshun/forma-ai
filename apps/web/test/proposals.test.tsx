import './dom.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Api } from '../src/api.js';
import { ProposalPage } from '../src/proposals/ProposalPage.js';

afterEach(cleanup);

const digest = { baseRevision: 0, planHash: 'b'.repeat(64) };
const id = '1af017a1-30aa-40e8-9098-8e94613f7d42';
const draft = {
  schemaVersion: '1.0', revision: 1, resource: 'books', displayName: '图书',
  fields: [{ name: 'name', type: 'text', label: '书名' }],
};
const addition = { kind: 'add', path: 'name', description: '新增书名' };
const proposal = {
  ...digest, proposalId: id, resource: 'books', riskLevel: 'warning', status: 'pending',
  diff: { data: [addition], view: [], action: [] }, impact: '增加图书表',
  expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(), dryRunSqlPreview: ['CREATE TABLE books …'],
};
const propose = 'sys:schema:propose';
const approve = 'sys:schema:approve';
const button = (name: string) => screen.getByRole('button', { name });
type Options = NonNullable<Parameters<Api>[1]>;

function setup(respond: (path: string, options: Options) => unknown, permissions = [propose, approve]) {
  const calls: { path: string; options: Options }[] = [];
  const applied: string[] = [];
  async function api<T>(path: string, options: Options = {}): Promise<T> {
    calls.push({ path, options });
    return respond(path, options) as T;
  }
  render(<ProposalPage api={api} resources={[{ resource: 'books', displayName: '图书', description: '', revision: 3 }]}
    permissions={permissions} onApplied={resource => applied.push(resource)} />);
  return { calls, applied, user: userEvent.setup() };
}

test('Data file uses baseline zero, displays the server plan and requires explicit approval', async () => {
  const { user, calls, applied } = setup(path => path === '/api/proposals'
    ? { proposal } : { result: { status: 'applied', resource: 'books', newRevision: 1 } });
  const file = new window.File([JSON.stringify(draft)], 'data.json', { type: 'application/json' });
  await user.upload(screen.getByLabelText('选择 JSON 文件'), file);
  await screen.findByDisplayValue(JSON.stringify(draft));
  await user.click(button('提交预演'));
  assert.equal(calls.length, 1);
  assert(calls[0]?.options.key);
  assert.equal(calls[0]?.options.method, 'POST');
  assert.equal((calls[0]?.options.body as typeof digest).baseRevision, 0);
  assert.match(JSON.stringify(calls[0]?.options.body), /"revision":0/);
  for (const name of ['数据结构', '视图', '动作']) assert(screen.getByRole('region', { name }));
  for (const value of ['CREATE TABLE books …', '新增书名', '需注意', 'v0 → v1', digest.planHash]) assert(screen.getByText(value));
  await user.click(button('批准并应用'));
  assert.equal(calls.length, 1);
  await user.click(button('确认批准'));
  assert.deepEqual(calls[1], { path: '/api/proposals/' + id + '/approve', options: { method: 'POST', body: digest } });
  assert.deepEqual(applied, ['books']);
  assert(screen.getByText('已应用'));
  assert.equal(screen.queryByRole('button', { name: '批准并应用' }), null);
});

test('a proposer can validate and retry a patch with the same key, without approval controls', async () => {
  let attempt = 0;
  const { user, calls } = setup(() => {
    if (!attempt++) throw new Error('预演请求超时');
    return { proposal: { ...proposal, baseRevision: 3 } };
  }, [propose]);
  const input = screen.getByLabelText('草稿 JSON');
  fireEvent.change(input, { target: { value: JSON.stringify(proposal) } });
  await user.click(button('提交预演'));
  assert.equal(calls.length, 0);
  assert(screen.getByRole('alert'));
  const patch = {
    schemaVersion: '1.0', resource: 'books', baseRevision: 3, summary: '停用字段',
    operations: [{ op: 'deprecate_field', fieldName: 'author' }],
  };
  fireEvent.change(input, { target: { value: JSON.stringify(patch) } });
  await user.click(button('提交预演'));
  assert.match(screen.getByRole('alert').textContent!, /超时/);
  await user.click(button('提交预演'));
  assert.deepEqual(calls[1]?.options.body, patch);
  assert(calls[0]?.options.key);
  assert.equal(calls[0]?.options.key, calls[1]?.options.key);
  assert.equal(screen.queryByRole('button', { name: '批准并应用' }), null);
});

test('approval-only lookup, a required rejection reason and a status read after ambiguous failure', async () => {
  let rejected = false;
  const { user, calls, applied } = setup(path => {
    if (path.endsWith('/reject')) {
      rejected = true;
      throw new Error('请求超时');
    }
    return { proposal: rejected ? { ...proposal, status: 'rejected' } : proposal };
  }, [approve]);
  assert.equal(screen.queryByLabelText('草稿 JSON'), null);
  await user.type(screen.getByLabelText('提案 ID'), id);
  await user.click(button('查看提案'));
  await user.click(button('驳回提案'));
  assert(button('确认驳回').hasAttribute('disabled'));
  await user.type(screen.getByLabelText('驳回原因'), ' 待补充 ');
  await user.click(button('确认驳回'));
  assert.deepEqual(calls[1], {
    path: '/api/proposals/' + id + '/reject', options: { method: 'POST', body: { ...digest, reason: '待补充' } },
  });
  assert(button('批准并应用').hasAttribute('disabled'));
  await user.click(button('刷新状态'));
  assert(screen.getByText('已驳回'));
  assert.equal(calls.length, 3);
  assert.equal(calls[2]?.path, '/api/proposals/' + id);
  assert.deepEqual(applied, []);
});

test('rollback uses the current resource revision and expired previews cannot be approved', async () => {
  const { user, calls } = setup(() => ({
    proposal: { ...proposal, baseRevision: 3, expiresAt: new Date(0).toISOString() },
  }));
  await user.click(button('回退配置'));
  await user.type(screen.getByLabelText('目标版本'), '1');
  await user.click(button('提交回退预演'));
  assert.equal(calls[0]?.path, '/api/resources/books/rollback-proposals');
  assert.deepEqual(calls[0]?.options.body, { baseRevision: 3, targetRevision: 1 });
  assert(calls[0]?.options.key);
  assert(screen.getByText('已过期'));
  assert.equal(screen.queryByRole('button', { name: '批准并应用' }), null);
});
