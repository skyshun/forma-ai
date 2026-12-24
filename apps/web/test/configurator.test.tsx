import './dom.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import type { ChangeProposalType, CreateProposalInputType } from '@forma-ai/schema';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import type { Api, RequestOptions, ResourceSchema } from '../src/api.js';
import { buildViewPatch, createDraft, moveColumn, widgetOptionsFor } from '../src/configurator/patch.js';
import ViewConfigurator from '../src/configurator/ViewConfigurator.js';
import { parseResource } from '../src/engine/index.js';
import { ResourcePage } from '../src/engine/ResourcePage.js';

afterEach(cleanup);

function loadCustomerSchema(revision = 1): ResourceSchema {
  const dir = new URL('../../../examples/schemas/customer/', import.meta.url);
  const read = (name: string) => JSON.parse(readFileSync(new URL(name, dir), 'utf8'));
  const data = { ...read('data.json'), revision };
  const view = { ...read('view.json'), revision };
  const action = { ...read('action.json'), revision };
  return parseResource(
    { resource: 'customers', revision, data, view, action },
    { resource: 'customers', revision, displayName: '客户管理' },
    [
      'app:customers:read',
      'app:customers:create',
      'app:customers:update',
      'app:customers:delete',
      'app:customers:export',
      'field:customers.phone:read',
      'field:customers.phone:write',
    ],
  );
}

const PROPOSAL_ID = '33333333-3333-4333-8333-333333333333';
const ROLLBACK_ID = '44444444-4444-4444-8444-444444444444';
const PLAN_HASH = 'b'.repeat(64);

function makeProposal(overrides: Partial<ChangeProposalType> = {}): ChangeProposalType {
  return {
    proposalId: PROPOSAL_ID,
    resource: 'customers',
    baseRevision: 1,
    planHash: PLAN_HASH,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    status: 'pending',
    riskLevel: 'safe',
    impact: '仅更新界面配置，业务数据保持不变。',
    dryRunSqlPreview: [],
    diff: {
      data: [],
      view: [
        { path: 'view.columns', kind: 'modify', description: '调整顺序 company、full_name、phone、status、created_at' },
        { path: 'view.columns.created_at', kind: 'modify', description: '修改 created_at' },
        { path: 'view.form.fields.company', kind: 'modify', description: '修改 company' },
      ],
      action: [],
    },
    ...overrides,
  };
}

test('buildViewPatch builds minimal restricted patch for reorder, visibility, and widget mapping', () => {
  const schema = loadCustomerSchema(1);
  const draft = createDraft(schema);

  // Unchanged draft returns error
  const empty = buildViewPatch(schema, draft);
  assert.equal(empty.ok, false);

  // Reorder columns, hide created_at, change company widget to textarea
  const companyIdx = draft.columns.findIndex(col => col.field === 'company');
  let reordered = moveColumn(draft.columns, companyIdx, -1);
  reordered = moveColumn(reordered, companyIdx - 1, -1);
  reordered = reordered.map(col => (col.field === 'created_at' ? { ...col, visible: false } : col));
  const formFields = draft.formFields.map(item =>
    item.field === 'company' ? { ...item, widget: 'textarea' as const, colSpan: 2 as const } : item,
  );

  const built = buildViewPatch(schema, { columns: reordered, formFields });
  assert.equal(built.ok, true);
  if (!built.ok) return;

  assert.equal(built.input.baseRevision, 1);
  assert.deepEqual(
    built.input.operations.map(op => op.op),
    ['upsert_view_column', 'reorder_view_columns', 'upsert_form_field'],
  );
  const reorderOp = built.input.operations.find(op => op.op === 'reorder_view_columns');
  assert.ok(reorderOp && reorderOp.op === 'reorder_view_columns');
  assert.equal(reorderOp.fields[0], 'company');

  const formOp = built.input.operations.find(op => op.op === 'upsert_form_field');
  assert.ok(formOp && formOp.op === 'upsert_form_field');
  assert.equal(formOp.field.field, 'company');
  assert.equal(formOp.field.widget, 'textarea');
  assert.equal(formOp.field.colSpan, 2);

  // Widget whitelist respects field type
  assert.deepEqual(widgetOptionsFor('text').map(o => o.value), ['input', 'textarea', 'phone_mask']);
  assert.deepEqual(widgetOptionsFor('enum').map(o => o.value), ['select', 'badge']);
  assert.deepEqual(widgetOptionsFor('decimal').map(o => o.value), ['number_input']);

  // Hiding every column is rejected
  const allHidden = buildViewPatch(schema, {
    ...draft,
    columns: draft.columns.map(col => ({ ...col, visible: false })),
  });
  assert.equal(allHidden.ok, false);
});

test('ViewConfigurator submits patch to preview approval and supports rollback', async () => {
  const schema = loadCustomerSchema(2);
  const calls: Array<{ path: string; method?: string; key?: string; body?: unknown }> = [];
  const applied: string[] = [];

  const api: Api = async <T,>(path: string, options?: RequestOptions) => {
    calls.push({ path, method: options?.method, key: options?.key, body: options?.body });
    if (path === '/api/proposals' && options?.method === 'POST') {
      return { proposal: makeProposal({ baseRevision: 2 }) } as T;
    }
    if (path === `/api/proposals/${PROPOSAL_ID}/approve`) {
      return { result: { resource: 'customers', newRevision: 3, status: 'applied' } } as T;
    }
    if (path === '/api/resources/customers/rollback-proposals') {
      return { proposal: makeProposal({ proposalId: ROLLBACK_ID, baseRevision: 2, riskLevel: 'warning' }) } as T;
    }
    throw new Error('Unexpected API call: ' + path);
  };

  render(createElement(ViewConfigurator, {
    schema,
    api,
    canApprove: true,
    onClose: () => undefined,
    onApplied: res => applied.push(res),
  }));

  // Move 所属公司 up twice so it precedes 客户姓名
  fireEvent.click(screen.getByRole('button', { name: '上移 所属公司 列' }));
  fireEvent.click(screen.getByRole('button', { name: '上移 所属公司 列' }));
  assert.match(screen.getByText(/当前可见列顺序：/).parentElement?.textContent ?? '', /所属公司 → 客户姓名/);

  // Hide 创建时间 column
  const createdRow = screen.getByLabelText(/列标题（created_at）/).closest('li')!;
  const visibleBox = createdRow.querySelector('input[type="checkbox"]') as HTMLInputElement;
  assert.equal(visibleBox.checked, true);
  fireEvent.click(visibleBox);
  assert.equal(visibleBox.checked, false);

  // Switch company widget from input to textarea
  const widgetSelects = screen.getAllByLabelText('控件类型') as HTMLSelectElement[];
  const companySelect = widgetSelects.find(sel => sel.id.endsWith('-form-company-widget'))!;
  fireEvent.change(companySelect, { target: { value: 'textarea' } });
  assert.equal(companySelect.value, 'textarea');

  // Submit patch -> ProposalReview opens
  fireEvent.click(screen.getByRole('button', { name: '保存并预览审批' }));
  await screen.findByText('批准并应用');

  const submitCall = calls.find(c => c.path === '/api/proposals');
  assert.ok(submitCall?.key);
  const body = submitCall.body as CreateProposalInputType;
  assert.equal(body.baseRevision, 2);
  assert.ok(body.operations.some(op => op.op === 'reorder_view_columns'));
  assert.ok(body.operations.some(op => op.op === 'upsert_view_column' && op.column.field === 'created_at' && !op.column.visible));
  assert.ok(body.operations.some(op => op.op === 'upsert_form_field' && op.field.field === 'company' && op.field.widget === 'textarea'));

  // Approve -> triggers onApplied
  fireEvent.click(screen.getByRole('button', { name: '批准并应用' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认批准' }));
  await waitFor(() => assert.deepEqual(applied, ['customers']));

  // Return to configurator and trigger rollback proposal to v1
  fireEvent.click(screen.getByRole('button', { name: '返回视图配置' }));
  fireEvent.click(await screen.findByRole('button', { name: '生成回退提案' }));
  await screen.findByText('批准并应用');
  const rbCall = calls.find(c => c.path === '/api/resources/customers/rollback-proposals');
  assert.deepEqual(rbCall?.body, { baseRevision: 2, targetRevision: 1 });
});

test('ResourcePage hides visual configurator entry from users without sys:schema:propose', async () => {
  const schema = loadCustomerSchema(1);
  const api: Api = async <T,>() => ({ items: [], total: 0 }) as T;

  const { rerender } = render(createElement(ResourcePage, {
    schema,
    api,
    onRefresh: () => undefined,
    canPropose: false,
    canApprove: false,
  }));
  await screen.findByText('客户管理');
  assert.equal(screen.queryByRole('button', { name: '配置视图' }), null);

  rerender(createElement(ResourcePage, {
    schema,
    api,
    onRefresh: () => undefined,
    canPropose: true,
    canApprove: true,
  }));
  assert.ok(screen.getByRole('button', { name: '配置视图' }));
});
