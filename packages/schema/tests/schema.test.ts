import { readFileSync } from 'node:fs';
import * as contract from '../src/index.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ActionSchema, CreateProposalInput, DataSchema, ViewSchema } from '../src/index.js';

test('DataSchema rejects reserved sys_ prefix and SQL injection identifiers', () => {
  const badResource = DataSchema.safeParse({
    schemaVersion: '1.0',
    resource: 'sys_users',
    displayName: 'Users',
    revision: 1,
    fields: [{ name: 'name', label: 'Name', type: 'text' }],
  });
  assert.equal(badResource.success, false);

  const sqliField = DataSchema.safeParse({
    schemaVersion: '1.0',
    resource: 'customers',
    displayName: 'Customers',
    revision: 1,
    fields: [{ name: 'name; DROP TABLE x', label: 'Name', type: 'text' }],
  });
  assert.equal(sqliField.success, false);
});

test('ViewSchema rejects arbitrary style/className injection (strict guardrail)', () => {
  const injectedStyle = ViewSchema.safeParse({
    schemaVersion: '1.0',
    resource: 'customers',
    revision: 1,
    layout: 'standard_crud_table',
    columns: [{ field: 'name', className: 'bg-red-500 text-9xl' }],
    form: {
      mode: 'drawer',
      sections: [{ title: 'Basic', fields: [{ field: 'name', widget: 'input' }] }],
    },
  });
  assert.equal(injectedStyle.success, false);
});

test('ActionSchema enforces permission pattern and unique action IDs', () => {
  const duplicateAction = ActionSchema.safeParse({
    schemaVersion: '1.0',
    resource: 'customers',
    revision: 1,
    actions: [
      {
        id: 'export_excel',
        label: '导出 Excel',
        scope: 'toolbar',
        permission: 'app:customers:export',
        handler: { kind: 'builtin_export', format: 'xlsx' },
      },
      {
        id: 'export_excel',
        label: '重复导出',
        scope: 'toolbar',
        permission: 'app:customers:export',
        handler: { kind: 'builtin_export', format: 'xlsx' },
      },
    ],
  });
  assert.equal(duplicateAction.success, false);
});

test('CreateProposalInput accepts atomic mount_action patch', () => {
  const parsed = CreateProposalInput.parse({
    schemaVersion: '1.0',
    resource: 'customers',
    baseRevision: 1,
    summary: 'Add Export Excel button to customers toolbar',
    operations: [
      {
        op: 'mount_action',
        action: {
          id: 'export_excel',
          label: '导出 Excel',
          scope: 'toolbar',
          variant: 'outline',
          icon: 'file-spreadsheet',
          permission: 'app:customers:export',
          handler: { kind: 'builtin_export', format: 'xlsx' },
        },
      },
    ],
  });
  assert.equal('status' in parsed, false);
  assert.equal('riskLevel' in parsed, false);
});

const validators = {
  'login-input': contract.LoginInput,
  'create-proposal-input': contract.CreateProposalInput,
  'change-proposal': contract.ChangeProposalSchema,
  'approve-proposal-input': contract.ApproveProposalInput,
  'reject-proposal-input': contract.RejectProposalInput,
  'rollback-proposal-input': contract.RollbackProposalInput,
};
const cases: { schema: keyof typeof validators; name: string; valid: boolean; input: unknown }[] =
  JSON.parse(readFileSync(new URL('../../../contracts/fixtures/proposals.json', import.meta.url), 'utf8'));
for (const item of cases) {
  test(item.name, () => {
    const result = validators[item.schema].safeParse(item.input);
    assert.equal(result.success, item.valid, result.error?.message);
  });
}
