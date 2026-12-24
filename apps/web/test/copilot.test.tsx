import './dom.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { ChangeProposalType } from '@forma-ai/schema';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import type { Api, RequestOptions } from '../src/api.js';
import { CopilotPanel } from '../src/copilot/CopilotPanel.js';

afterEach(cleanup);

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const PROPOSAL_ID = '22222222-2222-4222-8222-222222222222';
const PLAN_HASH = 'a'.repeat(64);

const sampleProposal: ChangeProposalType = {
  proposalId: PROPOSAL_ID,
  resource: 'customers',
  baseRevision: 1,
  planHash: PLAN_HASH,
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  status: 'pending',
  riskLevel: 'safe',
  impact: '新增可空文本字段 channel',
  dryRunSqlPreview: ['ALTER TABLE "app_data"."customers" ADD COLUMN "channel" text'],
  diff: {
    data: [{ path: 'data.fields.channel', kind: 'add', description: '新增字段 channel（渠道）' }],
    view: [],
    action: [],
  },
};

function sseResponse(events: Array<{ event: string; data: unknown }>): Response {
  const encoder = new TextEncoder();
  const payload = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

test('Copilot streams ChatBI bar card and trusted ProposalReview with explicit human approval', async () => {
  const applied: string[] = [];
  const calls: Array<{ path: string; method?: string; key?: string; body?: unknown }> = [];
  let messageSeq = 0;

  const api: Api = async <T,>(path: string, options?: RequestOptions) => {
    calls.push({ path, method: options?.method, key: options?.key, body: options?.body });
    if (path === '/api/copilot/sessions') {
      return {
        sessionId: SESSION_ID,
        status: 'open',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        lastSeq: 0,
        lastResource: '',
      } as T;
    }
    if (path === `/api/copilot/sessions/${SESSION_ID}/messages`) {
      messageSeq += 2;
      const body = options?.body as { question: string };
      if (body.question.includes('统计')) {
        return sseResponse([
          { event: 'meta', data: { turnKey: options?.key, requestId: 'req-q1', sessionId: SESSION_ID } },
          { event: 'status', data: { step: 'querying', label: '正在执行受控只读统计…' } },
          { event: 'session', data: { sessionId: SESSION_ID, status: 'open', expiresAt: new Date(Date.now() + 600_000).toISOString(), lastSeq: messageSeq, lastResource: 'customers' } },
          { event: 'text', data: { intent: 'query', message: '按客户状态统计共返回 2 组结果。', resource: 'customers', revision: 1 } },
          {
            event: 'answer',
            data: {
              intent: 'query',
              resource: 'customers',
              revision: 1,
              attempts: 1,
              failures: [],
              visualization: 'bar',
              summary: '按客户状态统计共返回 2 组结果。',
              table: {
                columns: [
                  { key: 'status', label: '客户状态', type: 'enum' },
                  { key: 'cnt', label: '人数', type: 'integer' },
                ],
                rows: [{ status: 'active', cnt: 1 }, { status: 'lead', cnt: 1 }],
                row_count: 2,
                truncated: false,
              },
              metrics: null,
              chart: {
                type: 'bar',
                x_key: 'status',
                x_label: '客户状态',
                series: [{ key: 'cnt', label: '人数', type: 'integer' }],
                data: [
                  { category: 'active', category_label: '已成交', values: { cnt: 1 } },
                  { category: 'lead', category_label: '潜在客户', values: { cnt: 1 } },
                ],
              },
            },
          },
          { event: 'done', data: { turnKey: options?.key, status: 'done' } },
        ]) as T;
      }
      return sseResponse([
        { event: 'meta', data: { turnKey: options?.key, requestId: 'req-c1', sessionId: SESSION_ID } },
        { event: 'session', data: { sessionId: SESSION_ID, status: 'open', expiresAt: new Date(Date.now() + 600_000).toISOString(), lastSeq: messageSeq, lastResource: 'customers' } },
        { event: 'text', data: { intent: 'change', message: '提案已生成，请人工审批。', resource: 'customers', revision: 1 } },
        { event: 'proposal', data: sampleProposal },
        { event: 'done', data: { turnKey: options?.key, status: 'done' } },
      ]) as T;
    }
    if (path === `/api/proposals/${PROPOSAL_ID}/approve`) {
      return { result: { resource: 'customers', newRevision: 2, status: 'applied' } } as T;
    }
    throw new Error('Unexpected API call: ' + path);
  };

  render(createElement(CopilotPanel, {
    api,
    permissions: ['app:customers:read', 'sys:schema:propose', 'sys:schema:approve'],
    onApplied: (res) => applied.push(res),
  }));

  // 1. Query turn renders bar chart card
  const input = screen.getByLabelText('向 AI 助手提问或提出表结构变更');
  fireEvent.change(input, { target: { value: '按客户状态统计人数' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));

  await screen.findByText('按客户状态统计共返回 2 组结果。', { selector: 'p' });
  assert(screen.getByText('已成交'));
  assert(screen.getByText('潜在客户'));

  // 2. Change turn renders reused ProposalReview; never auto-approves until explicit confirm
  fireEvent.change(input, { target: { value: '给客户表增加字段 channel' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));

  await screen.findByText('新增可空文本字段 channel');
  assert.equal(applied.length, 0);
  assert(!calls.some((c) => c.path.includes('/approve')));

  fireEvent.click(screen.getByRole('button', { name: '批准并应用' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认批准' }));

  await waitFor(() => assert.deepEqual(applied, ['customers']));
});

test('Copilot recovers trusted proposal after SSE disconnect without re-submitting and cancels in-flight streams', async () => {
  const keys: string[] = [];
  let cancelCalled = false;
  let abortedUpstream = false;

  const api: Api = async <T,>(path: string, options?: RequestOptions) => {
    if (path === '/api/copilot/sessions') {
      return {
        sessionId: SESSION_ID,
        status: 'open',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        lastSeq: 0,
        lastResource: '',
      } as T;
    }
    if (path === `/api/copilot/sessions/${SESSION_ID}/messages`) {
      keys.push(options?.key ?? '');
      const body = options?.body as { question: string };
      if (body.question.includes('取消测试')) {
        const stream = new ReadableStream<Uint8Array>({
          start() {
            options?.signal?.addEventListener('abort', () => { abortedUpstream = true; });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        }) as T;
      }
      // Simulate SSE drop before 'done' event
      return sseResponse([
        { event: 'meta', data: { turnKey: options?.key, requestId: 'req-drop', sessionId: SESSION_ID } },
        { event: 'status', data: { step: 'generating', label: '正在生成结构变更并送交 Core 隔离预演…' } },
      ]) as T;
    }
    if (path.includes('/turns/') && path.endsWith('/cancel')) {
      cancelCalled = true;
      return { turnKey: keys.at(-1), status: 'cancelled' } as T;
    }
    if (path.includes('/turns/')) {
      return {
        turnKey: keys[0],
        sessionId: SESSION_ID,
        status: 'done',
        session: {
          sessionId: SESSION_ID,
          status: 'open',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          lastSeq: 2,
          lastResource: 'customers',
        },
        proposalId: PROPOSAL_ID,
        proposal: sampleProposal,
        events: [
          { event: 'text', data: { intent: 'change', message: '提案已生成（断流恢复）', resource: 'customers', revision: 1 } },
          { event: 'proposal', data: sampleProposal },
          { event: 'done', data: { turnKey: keys[0], status: 'done' } },
        ],
      } as T;
    }
    throw new Error('Unexpected call: ' + path);
  };

  render(createElement(CopilotPanel, {
    api,
    permissions: ['app:customers:read', 'sys:schema:propose', 'sys:schema:approve'],
    onApplied: () => {},
  }));

  // 1. Stream drops before done -> click "重连继续" reuses exact same Idempotency-Key -> click "查询结果" recovers trusted proposal
  const input = screen.getByLabelText('向 AI 助手提问或提出表结构变更');
  fireEvent.change(input, { target: { value: '新增字段 channel' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));

  await screen.findByText(/连接已中断/);
  fireEvent.click(screen.getByRole('button', { name: '重连继续' }));
  await screen.findByText(/连接已中断/);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);

  fireEvent.click(screen.getByRole('button', { name: '查询结果' }));
  await screen.findByText('提案已生成（断流恢复）');
  assert(screen.getByText('新增可空文本字段 channel'));

  // 2. In-flight turn cancelled via "停止生成"
  fireEvent.change(input, { target: { value: '取消测试' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  const stopBtn = await screen.findByRole('button', { name: '停止生成' });
  fireEvent.click(stopBtn);

  await waitFor(() => {
    assert.equal(abortedUpstream, true);
    assert.equal(cancelCalled, true);
  });
});
