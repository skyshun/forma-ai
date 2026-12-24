import './dom.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { ApiError, type Api, type ExportDownload, type ResourceSchema } from '../src/api.js';
import { parseResource } from '../src/engine/index.js';
import { ResourcePage } from '../src/engine/ResourcePage.js';

afterEach(cleanup);

function loadCustomer(permissions: string[]): ResourceSchema {
  const dir = new URL('../../../examples/schemas/customer/', import.meta.url);
  const input = {
    resource: 'customers',
    revision: 1,
    data: JSON.parse(readFileSync(new URL('data.json', dir), 'utf8')),
    view: JSON.parse(readFileSync(new URL('view.json', dir), 'utf8')),
    action: JSON.parse(readFileSync(new URL('action.json', dir), 'utf8')),
  };
  return parseResource(
    input,
    { resource: 'customers', revision: 1, displayName: '客户管理' },
    permissions,
  );
}

test('parseResource retains xlsx export only for authorized exporters and triggers download with active filters', async () => {
  const readonly = loadCustomer(['app:customers:read', 'field:customers.phone:read']);
  assert.equal(readonly.action.actions.some((a) => a.id === 'export_excel'), false);

  const schema = loadCustomer([
    'app:customers:read',
    'app:customers:create',
    'app:customers:export',
    'field:customers.phone:read',
    'field:customers.phone:write',
  ]);
  assert.equal(schema.action.actions.some((a) => a.id === 'export_excel'), true);

  const calls: Array<{ path: string; body?: unknown; responseType?: string }> = [];
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  let downloaded = 0;
  URL.createObjectURL = () => 'blob:mock-xlsx';
  URL.revokeObjectURL = () => { downloaded += 1; };

  try {
    let failOverLimit = false;
    const api: Api = async <T,>(path: string, options?: { method?: string; body?: unknown; responseType?: string }) => {
      calls.push({ path, body: options?.body, responseType: options?.responseType });
      if (path.includes('/records')) {
        return { items: [], total: 0 } as T;
      }
      if (failOverLimit) {
        throw new ApiError(422, '导出行数超过上限（5000 行），请缩小筛选范围后重试', 'EXPORT_LIMIT_EXCEEDED');
      }
      return {
        blob: new Blob(['xlsx-bytes']),
        filename: 'customers-export_excel.xlsx',
        rowCount: 1,
      } satisfies ExportDownload as T;
    };

    const view = render(createElement(ResourcePage, { schema, api, onRefresh: () => {} }));
    const button = await screen.findByRole('button', { name: '导出 Excel' });
    fireEvent.click(button);

    await waitFor(() => assert.equal(downloaded, 1));
    const exportCall = calls.find((c) => c.path === '/api/resources/customers/actions/export_excel/export');
    assert.ok(exportCall);
    assert.equal(exportCall.responseType, 'blob');
    assert.deepEqual(exportCall.body, { expectedRevision: 1, filters: '[]' });

    failOverLimit = true;
    fireEvent.click(button);
    const alert = await screen.findByRole('alert');
    assert.match(alert.textContent ?? '', /5000 行/);
    view.unmount();
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  }
});
