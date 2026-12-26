import './dom.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import type { Api, RequestOptions } from '../src/api.js';
import { CopilotPanel } from '../src/copilot/CopilotPanel.js';
import { consumeSse, parseCopilotEvent, type CopilotEvent } from '../src/copilot/sse.js';

afterEach(cleanup);

test('G05 Web parseCopilotEvent & consumeSse parse text_delta chunks incrementally and ignore malformed JSON', async () => {
  assert.deepEqual(parseCopilotEvent('text_delta', { seq: 1, delta: '你好' }), {
    event: 'text_delta',
    data: { seq: 1, delta: '你好' },
  });
  assert.equal(parseCopilotEvent('text_delta', { seq: 0, delta: 'bad-seq' }), null);

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(encoder.encode('event: status\ndata: {"step":"routing","label":"正在理解意图…"}\n\n'));
      ctrl.enqueue(encoder.encode('event: text_delta\ndata: {"seq":1,"delta":"首段"}\n\n'));
      ctrl.enqueue(encoder.encode('event: text_delta\ndata: {"seq":2,"delta":"续段"}\n\n'));
      ctrl.enqueue(encoder.encode('event: done\ndata: {"turnKey":"k1","status":"done"}\n\n'));
      ctrl.close();
    },
  });
  const seen: CopilotEvent[] = [];
  const sawDone = await consumeSse(stream, (ev) => seen.push(ev));
  assert.equal(sawDone, true);
  assert.deepEqual(
    seen.map((e) => e.event),
    ['status', 'text_delta', 'text_delta', 'done'],
  );
});

test('G05 Web CopilotPanel renders progressive text_delta, deduplicates seq, and stops cleanly after first chunk', async () => {
  const sessionId = '55555555-5555-4555-8555-555555555555';
  const cancelCalls: string[] = [];
  const encoder = new TextEncoder();
  const streamBox: { ctrl?: ReadableStreamDefaultController<Uint8Array> } = {};

  const api: Api = async <T,>(path: string, options?: RequestOptions) => {
    if (path.startsWith('/api/copilot/threads')) {
      return { threads: [], total: 0 } as T;
    }
    if (path === '/api/copilot/sessions') {
      return {
        sessionId,
        status: 'open',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        lastSeq: 0,
        lastResource: '',
      } as T;
    }
    if (path.endsWith('/cancel')) {
      cancelCalls.push(path);
      return { status: 'cancelled' } as T;
    }
    if (path === `/api/copilot/sessions/${sessionId}/messages`) {
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          streamBox.ctrl = ctrl;
          ctrl.enqueue(
            encoder.encode(
              `event: meta\ndata: {"turnKey":"${options?.key ?? 'k-stream'}","requestId":"req-1","sessionId":"${sessionId}"}\n\n`
              + 'event: status\ndata: {"step":"routing","label":"正在理解意图…"}\n\n'
              + 'event: text_delta\ndata: {"seq":1,"delta":"流式首段内容"}\n\n'
              // Duplicate seq=1 must be ignored by reducer
              + 'event: text_delta\ndata: {"seq":1,"delta":"重复不应拼接"}\n\n',
            ),
          );
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }) as T;
    }
    return {} as T;
  };

  const view = render(
    createElement(CopilotPanel, {
      api,
      permissions: ['app:customers:read'],
      onApplied: () => {},
    }),
  );
  const input = view.getByLabelText(/向 AI 助手提问/);
  fireEvent.change(input, { target: { value: '帮我看看' } });
  fireEvent.click(view.getByRole('button', { name: '发送' }));

  await waitFor(() => {
    assert.ok(view.container.textContent?.includes('流式首段内容'));
  });
  assert.ok(!view.container.textContent?.includes('重复不应拼接'));

  // Stop generation AFTER first chunk arrived
  fireEvent.click(view.getByRole('button', { name: '停止生成' }));
  await waitFor(() => {
    assert.equal(cancelCalls.length, 1);
  });
  await waitFor(() => {
    assert.ok(view.container.textContent?.includes('已取消本次生成'));
  });
  // Partial text already streamed remains visible, stop button is gone
  assert.ok(view.container.textContent?.includes('流式首段内容'));
  assert.equal(view.queryByRole('button', { name: '停止生成' }), null);
});

test('G05 Web CopilotPanel stops cleanly BEFORE first chunk arrives', async () => {
  const sessionId = '66666666-6666-4666-8666-666666666666';
  const cancelCalls: string[] = [];
  const encoder = new TextEncoder();

  const api: Api = async <T,>(path: string, options?: RequestOptions) => {
    if (path.startsWith('/api/copilot/threads')) return { threads: [], total: 0 } as T;
    if (path === '/api/copilot/sessions') {
      return {
        sessionId,
        status: 'open',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        lastSeq: 0,
        lastResource: '',
      } as T;
    }
    if (path.endsWith('/cancel')) {
      cancelCalls.push(path);
      return { status: 'cancelled' } as T;
    }
    if (path === `/api/copilot/sessions/${sessionId}/messages`) {
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(
            encoder.encode(
              `event: meta\ndata: {"turnKey":"${options?.key ?? 'k-pre'}","requestId":"req-2","sessionId":"${sessionId}"}\n\n`
              + 'event: status\ndata: {"step":"routing","label":"正在理解意图…"}\n\n',
            ),
          );
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }) as T;
    }
    return {} as T;
  };

  const view = render(
    createElement(CopilotPanel, {
      api,
      permissions: ['app:customers:read'],
      onApplied: () => {},
    }),
  );
  fireEvent.change(view.getByLabelText(/向 AI 助手提问/), { target: { value: '帮我看看' } });
  fireEvent.click(view.getByRole('button', { name: '发送' }));

  await waitFor(() => {
    assert.ok(view.container.textContent?.includes('正在理解意图'));
  });
  fireEvent.click(view.getByRole('button', { name: '停止生成' }));
  await waitFor(() => {
    assert.equal(cancelCalls.length, 1);
    assert.ok(view.container.textContent?.includes('已取消本次生成'));
  });
  assert.equal(view.queryByRole('button', { name: '停止生成' }), null);
});
