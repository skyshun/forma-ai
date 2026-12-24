import { ChangeProposalSchema, type ChangeProposalType } from '@forma-ai/schema';
import { Badge, Button } from '@forma-ai/ui';
import { Plus, RefreshCw, Send, Sparkles, Square, XCircle } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { z } from 'zod';
import type { Api } from '../api.js';
import { ProposalReview } from '../proposals/ProposalReview.js';
import { AnswerCard } from './AnswerCard.js';
import {
  consumeSse,
  copilotSessionSchema,
  parseCopilotEvent,
  type CopilotAnswer,
  type CopilotEvent,
  type CopilotSession,
} from './sse.js';

interface Props {
  api: Api;
  permissions: readonly string[];
  onApplied: (resource: string) => void;
}

interface TurnView {
  turnKey: string;
  sessionId: string;
  question: string;
  expectedSeq: number;
  status: 'streaming' | 'done' | 'cancelled' | 'disconnected' | 'error';
  toolStatus?: string;
  intent?: 'query' | 'change' | 'clarify' | 'refuse';
  text?: string;
  answer?: CopilotAnswer;
  proposal?: ChangeProposalType;
  proposalId?: string;
  error?: string;
}

const turnLookupSchema = z.object({
  turnKey: z.string(),
  sessionId: z.string(),
  status: z.enum(['running', 'done', 'cancelled', 'error']),
  session: copilotSessionSchema.nullable(),
  proposalId: z.string().nullable(),
  proposal: ChangeProposalSchema.nullable(),
  events: z.array(z.object({ event: z.string(), data: z.unknown() })),
});

function newTurnKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return 'turn-' + crypto.randomUUID();
  }
  return 'turn-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function applyEvent(turn: TurnView, ev: CopilotEvent): TurnView {
  switch (ev.event) {
    case 'meta':
      return { ...turn, sessionId: ev.data.sessionId };
    case 'status':
      return { ...turn, toolStatus: ev.data.label };
    case 'session':
      return turn;
    case 'text':
      return { ...turn, intent: ev.data.intent, text: ev.data.message };
    case 'answer':
      return { ...turn, answer: ev.data };
    case 'proposal':
      return { ...turn, proposal: ev.data, proposalId: ev.data.proposalId };
    case 'error':
      return {
        ...turn,
        error: ev.data.message,
        proposalId: ev.data.proposalId ?? turn.proposalId,
      };
    case 'done':
      return {
        ...turn,
        toolStatus: undefined,
        status: ev.data.status === 'done' ? 'done' : ev.data.status === 'cancelled' ? 'cancelled' : 'error',
      };
  }
}

export function CopilotPanel({ api, permissions, onApplied }: Props) {
  const inputId = useId();
  const [session, setSession] = useState<CopilotSession | null>(null);
  const [turns, setTurns] = useState<TurnView[]>([]);
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [recoveringKey, setRecoveringKey] = useState('');
  const [sessionError, setSessionError] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const activeAbort = useRef<{ controller: AbortController; sessionId: string; turnKey: string } | null>(null);
  const canApprove = permissions.includes('sys:schema:approve');

  useEffect(() => () => activeAbort.current?.controller.abort(), []);

  function updateTurn(turnKey: string, updater: (prev: TurnView) => TurnView) {
    setTurns((list) => list.map((item) => (item.turnKey === turnKey ? updater(item) : item)));
  }

  async function ensureOpenSession(): Promise<CopilotSession> {
    if (session && session.status === 'open') return session;
    const raw = await api('/api/copilot/sessions', { method: 'POST', body: {} });
    const created = copilotSessionSchema.parse(raw);
    setSession(created);
    return created;
  }

  async function streamTurn(target: TurnView) {
    const controller = new AbortController();
    activeAbort.current = { controller, sessionId: target.sessionId, turnKey: target.turnKey };
    setBusy(true);
    setSessionError('');
    updateTurn(target.turnKey, (prev) => ({
      ...prev,
      status: 'streaming',
      error: undefined,
      toolStatus: '正在连接 AI 助手…',
    }));

    try {
      const response = await api<Response>(
        '/api/copilot/sessions/' + encodeURIComponent(target.sessionId) + '/messages',
        {
          method: 'POST',
          responseType: 'stream',
          key: target.turnKey,
          signal: controller.signal,
          body: {
            question: target.question,
            expectedSeq: target.expectedSeq,
          },
        },
      );
      if (!response.body) {
        throw new Error('响应流不可用');
      }
      const sawDone = await consumeSse(
        response.body,
        (ev) => {
          if (ev.event === 'session') setSession(ev.data);
          if (ev.event === 'done' && ev.data.session) setSession(ev.data.session);
          if (ev.event === 'text') setAnnouncement(ev.data.message);
          updateTurn(target.turnKey, (prev) => applyEvent(prev, ev));
        },
        controller.signal,
      );
      if (!sawDone && !controller.signal.aborted) {
        updateTurn(target.turnKey, (prev) => ({
          ...prev,
          status: 'disconnected',
          toolStatus: undefined,
          error: '连接已中断，可点击“查询结果”获取本轮状态，或重连而不重复提交。',
        }));
      }
    } catch (err) {
      if (controller.signal.aborted) {
        updateTurn(target.turnKey, (prev) => ({
          ...prev,
          status: 'cancelled',
          toolStatus: undefined,
          error: '已取消本次生成。',
        }));
      } else {
        const message = err instanceof Error ? err.message : '连接中断，请查询结果或重连。';
        updateTurn(target.turnKey, (prev) => ({
          ...prev,
          status: 'disconnected',
          toolStatus: undefined,
          error: message,
        }));
      }
    } finally {
      if (activeAbort.current?.controller === controller) activeAbort.current = null;
      setBusy(false);
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const text = question.trim();
    if (!text || busy) return;
    setSessionError('');
    try {
      const current = await ensureOpenSession();
      const turn: TurnView = {
        turnKey: newTurnKey(),
        sessionId: current.sessionId,
        question: text,
        expectedSeq: current.lastSeq,
        status: 'streaming',
        toolStatus: '正在连接 AI 助手…',
      };
      setQuestion('');
      setTurns((list) => [...list, turn]);
      await streamTurn(turn);
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : '无法启动对话，请稍后重试。');
    }
  }

  async function cancelActive() {
    const running = activeAbort.current;
    if (!running) return;
    running.controller.abort();
    try {
      await api(
        `/api/copilot/sessions/${encodeURIComponent(running.sessionId)}/turns/${encodeURIComponent(running.turnKey)}/cancel`,
        { method: 'POST', body: {} },
      );
    } catch {
      // Abort already closed the stream; ignore secondary cancel errors.
    }
  }

  async function queryTurnResult(turn: TurnView) {
    if (busy || recoveringKey) return;
    setRecoveringKey(turn.turnKey);
    try {
      const raw = await api(
        `/api/copilot/sessions/${encodeURIComponent(turn.sessionId)}/turns/${encodeURIComponent(turn.turnKey)}`,
      );
      const result = turnLookupSchema.parse(raw);
      if (result.session) setSession(result.session);
      updateTurn(turn.turnKey, (prev) => {
        let next: TurnView = {
          ...prev,
          toolStatus: undefined,
          error: undefined,
          proposalId: result.proposalId ?? prev.proposalId,
          proposal: result.proposal ?? prev.proposal,
        };
        for (const item of result.events) {
          const parsed = parseCopilotEvent(item.event, item.data);
          if (parsed) next = applyEvent(next, parsed);
        }
        if (result.proposal) next.proposal = result.proposal;
        if (result.status === 'running') {
          next.status = 'disconnected';
          next.toolStatus = '仍在后台处理中，可点击“重连继续”接收结果';
        }
        return next;
      });
    } catch (err) {
      updateTurn(turn.turnKey, (prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : '查询本轮结果失败，请稍后重试。',
      }));
    } finally {
      setRecoveringKey('');
    }
  }

  async function closeSession() {
    if (!session || session.status !== 'open' || busy) return;
    setSessionError('');
    try {
      const closed = copilotSessionSchema.parse(
        await api('/api/copilot/sessions/' + encodeURIComponent(session.sessionId) + '/close', {
          method: 'POST',
          body: {},
        }),
      );
      setSession(closed);
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : '关闭会话失败。');
    }
  }

  function startNewSession() {
    if (busy) return;
    setSession(null);
    setTurns([]);
    setSessionError('');
  }

  return (
    <section className="mx-auto max-w-4xl space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Sparkles size={20} className="text-blue-600" aria-hidden="true" />
          <h1 className="text-2xl font-semibold text-slate-950">AI 助手</h1>
          {session && (
            <Badge tone={session.status === 'open' ? 'success' : 'secondary'}>
              {session.status === 'open' ? '会话进行中' : '会话已关闭'}
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" disabled={busy} onClick={startNewSession}>
            <Plus size={15} aria-hidden="true" />新建对话
          </Button>
          {session?.status === 'open' && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={closeSession}>
              <XCircle size={15} aria-hidden="true" />关闭会话
            </Button>
          )}
        </div>
      </div>

      <p className="text-sm text-slate-600">
        支持只读业务统计（表格、指标卡与柱状图）以及建表、加字段、挂载导出按钮等受控变更提案。所有变更均需人工在可信审批卡中确认后才会生效。
      </p>

      {sessionError && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
          {sessionError}
        </div>
      )}

      <div role="status" aria-live="polite" className="sr-only">
        {announcement}
      </div>

      <ol aria-label="对话记录" className="space-y-4">
        {turns.length === 0 && (
          <li className="rounded-2xl border border-dashed border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
            输入你的需求开始对话，例如：“按客户状态统计人数。” 或 “给客户列表增加导出 Excel 按钮。”
          </li>
        )}
        {turns.map((turn) => (
          <li key={turn.turnKey} className="space-y-3">
            <div className="flex justify-end">
              <div className="max-w-[85%] rounded-2xl rounded-tr-sm bg-blue-600 px-4 py-2.5 text-sm leading-6 text-white">
                {turn.question}
              </div>
            </div>
            <article className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs sm:p-5">
              {turn.toolStatus && (
                <div className="flex items-center gap-2 text-xs font-medium text-blue-700">
                  <RefreshCw size={14} aria-hidden="true" className="motion-safe:animate-spin" />
                  <span>{turn.toolStatus}</span>
                </div>
              )}

              {turn.text && (
                <p className="text-sm leading-6 text-slate-800">{turn.text}</p>
              )}

              {turn.answer && <AnswerCard answer={turn.answer} />}

              {turn.proposal && (
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                  <ProposalReview
                    api={api}
                    initial={turn.proposal}
                    canApprove={canApprove}
                    onApplied={onApplied}
                  />
                </div>
              )}

              {turn.error && (
                <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                  <span>{turn.error}</span>
                  {(turn.status === 'disconnected' || turn.status === 'error') && (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || recoveringKey === turn.turnKey}
                        onClick={() => void queryTurnResult(turn)}
                      >
                        <RefreshCw size={14} aria-hidden="true" />查询结果
                      </Button>
                      {turn.status === 'disconnected' && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy || recoveringKey === turn.turnKey}
                          onClick={() => void streamTurn(turn)}
                        >
                          重连继续
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </article>
          </li>
        ))}
      </ol>

      <form onSubmit={submit} className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
        <label htmlFor={inputId} className="block text-sm font-medium text-slate-700">
          向 AI 助手提问或提出表结构变更
        </label>
        <textarea
          id={inputId}
          rows={3}
          maxLength={2000}
          disabled={busy || session?.status === 'closed'}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (question.trim() && !busy) {
                e.currentTarget.form?.requestSubmit();
              }
            }
          }}
          placeholder="例如：按客户状态统计人数，或给客户表增加可空文本字段 channel"
          className="block w-full resize-y rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-900 outline-blue-600 disabled:bg-slate-50"
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-slate-500">
            Enter 发送，Shift + Enter 换行。审批操作仅在人工点击“批准并应用”后生效。
          </span>
          <div className="flex items-center gap-2">
            {busy ? (
              <Button type="button" variant="destructive" onClick={() => void cancelActive()}>
                <Square size={14} aria-hidden="true" />停止生成
              </Button>
            ) : (
              <Button type="submit" disabled={!question.trim() || session?.status === 'closed'}>
                <Send size={14} aria-hidden="true" />发送
              </Button>
            )}
          </div>
        </div>
      </form>
    </section>
  );
}

export default CopilotPanel;
