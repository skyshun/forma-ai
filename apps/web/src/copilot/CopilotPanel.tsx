import { ChangeProposalSchema, type ChangeProposalType, type CopilotQuerySpec } from '@forma-ai/schema';
import { Badge, Button, FormDialog } from '@forma-ai/ui';
import {
  Archive,
  ArchiveRestore,
  Clock,
  EyeOff,
  Menu,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import type { Api } from '../api.js';
import { ProposalReview } from '../proposals/ProposalReview.js';
import { AnswerCard } from './AnswerCard.js';
import {
  consumeSse,
  copilotSessionSchema,
  copilotThreadTurnSchema,
  CopilotThreadSchema,
  parseCopilotEvent,
  type CopilotAnswer,
  type CopilotEvent,
  type CopilotSession,
  type CopilotThread,
  type CopilotThreadTurn,
} from './sse.js';
import { clearLegacyCopilotStorage, groupThreadsByDate } from './threads.js';

interface Props {
  api: Api;
  permissions: readonly string[];
  storageKey?: string;
  onApplied: (resource: string) => void;
}

interface TurnView {
  turnKey: string;
  sessionId: string;
  threadId?: string;
  seq?: number;
  question: string;
  expectedSeq: number;
  status: 'streaming' | 'done' | 'cancelled' | 'disconnected' | 'error';
  toolStatus?: string;
  intent?: 'query' | 'change' | 'clarify' | 'refuse';
  resource?: string;
  text?: string;
  lastDeltaSeq?: number;
  answer?: CopilotAnswer;
  answerQueriedAt?: string;
  querySpec?: CopilotQuerySpec | null;
  proposal?: ChangeProposalType;
  proposalId?: string;
  redacted?: boolean;
  redactionMessage?: string;
  error?: string;
}

const listThreadsResponseSchema = z.object({
  threads: z.array(CopilotThreadSchema),
  nextCursor: z.string().optional().default(''),
});

const listTurnsResponseSchema = z.object({
  thread: CopilotThreadSchema,
  turns: z.array(copilotThreadTurnSchema),
  hasMore: z.boolean(),
  oldestSeq: z.number().int().min(0),
});

const bindSessionResponseSchema = z.object({
  session: copilotSessionSchema,
  thread: CopilotThreadSchema,
});

const updateThreadResponseSchema = z.object({
  thread: CopilotThreadSchema,
});

const turnLookupSchema = z.object({
  turnKey: z.string(),
  sessionId: z.string(),
  threadId: z.string().nullable().optional(),
  status: z.enum(['running', 'done', 'cancelled', 'error']),
  session: copilotSessionSchema.nullable().optional(),
  thread: CopilotThreadSchema.nullable().optional(),
  proposalId: z.string().nullable().optional(),
  proposal: ChangeProposalSchema.nullable().optional(),
  events: z.array(z.object({ event: z.string(), data: z.unknown() })),
  turn: copilotThreadTurnSchema.nullable().optional(),
});

function newTurnKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return 'turn-' + crypto.randomUUID();
  }
  return 'turn-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function fromStoredTurn(item: CopilotThreadTurn): TurnView {
  return {
    turnKey: item.turnKey,
    sessionId: item.sessionId || '',
    threadId: item.threadId,
    seq: item.seq,
    question: item.userContent,
    expectedSeq: 0,
    status: item.status === 'running' ? 'disconnected' : item.status,
    intent: item.intent || undefined,
    resource: item.resource || undefined,
    text: item.redacted ? (item.redactionMessage || '权限已变化，部分历史内容已隐藏') : (item.assistantContent || undefined),
    querySpec: item.redacted ? null : (item.querySpec ?? null),
    proposal: item.redacted ? undefined : (item.proposal ?? undefined),
    proposalId: item.redacted ? undefined : (item.proposalId || undefined),
    redacted: item.redacted,
    redactionMessage: item.redactionMessage || undefined,
    error: item.status === 'error' ? (item.errorMessage || '该轮请求未完成') : undefined,
  };
}

function applyEvent(turn: TurnView, ev: CopilotEvent): TurnView {
  switch (ev.event) {
    case 'meta':
      return {
        ...turn,
        sessionId: ev.data.sessionId,
        threadId: ev.data.threadId ?? turn.threadId,
      };
    case 'status':
      return { ...turn, toolStatus: ev.data.label };
    case 'session':
      return turn;
    case 'thread':
      return { ...turn, threadId: ev.data.threadId };
    case 'text_delta': {
      if (ev.data.seq <= (turn.lastDeltaSeq ?? 0)) return turn;
      return {
        ...turn,
        toolStatus: undefined,
        text: (turn.text ?? '') + ev.data.delta,
        lastDeltaSeq: ev.data.seq,
      };
    }
    case 'text':
      return {
        ...turn,
        intent: ev.data.intent,
        resource: ev.data.resource || turn.resource,
        text: ev.data.message,
      };
    case 'answer':
      return {
        ...turn,
        answer: ev.data,
        answerQueriedAt: new Date().toISOString(),
        resource: ev.data.resource || turn.resource,
      };
    case 'proposal':
      return {
        ...turn,
        proposal: ev.data,
        proposalId: ev.data.proposalId,
        resource: ev.data.resource || turn.resource,
      };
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

type PendingSwitch =
  | { kind: 'new' }
  | { kind: 'ephemeral' }
  | { kind: 'thread'; thread: CopilotThread };

export function CopilotPanel({ api, permissions, onApplied }: Props) {
  const inputId = useId();
  const [threads, setThreads] = useState<CopilotThread[]>([]);
  const [threadFilterStatus, setThreadFilterStatus] = useState<'active' | 'archived'>('active');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [ephemeralMode, setEphemeralMode] = useState(false);
  const [nextCursor, setNextCursor] = useState('');
  const [loadingThreads, setLoadingThreads] = useState(false);
  const [loadingTurns, setLoadingTurns] = useState(false);
  const [hasMoreTurns, setHasMoreTurns] = useState(false);
  const [oldestSeq, setOldestSeq] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

  const [activeThread, setActiveThread] = useState<CopilotThread | null>(null);
  const [session, setSession] = useState<CopilotSession | null>(null);
  const [turns, setTurns] = useState<TurnView[]>([]);
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [recoveringKey, setRecoveringKey] = useState('');
  const [sessionError, setSessionError] = useState('');
  const [statusNotice, setStatusNotice] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const [legacyNotice, setLegacyNotice] = useState(false);

  const [renamingThread, setRenamingThread] = useState<CopilotThread | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [unpinningThread, setUnpinningThread] = useState<CopilotThread | null>(null);
  const [deletingThread, setDeletingThread] = useState<CopilotThread | null>(null);
  const [clearingAll, setClearingAll] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch | null>(null);

  const activeAbort = useRef<{ controller: AbortController; sessionId: string; turnKey: string } | null>(null);
  const viewEpochRef = useRef(0);
  const threadsSupportedRef = useRef(true);
  const canApprove = permissions.includes('sys:schema:approve');

  const upsertThreadInList = useCallback((updated: CopilotThread) => {
    setThreads((prev) => {
      const rest = prev.filter((item) => item.threadId !== updated.threadId);
      if (updated.status !== threadFilterStatus) return rest;
      return [updated, ...rest];
    });
  }, [threadFilterStatus]);

  const loadThreads = useCallback(async (
    cursor = '',
    append = false,
    statusOverride: 'active' | 'archived' = threadFilterStatus,
    queryOverride: string = appliedSearch,
  ) => {
    setLoadingThreads(true);
    try {
      const qs = new URLSearchParams({ status: statusOverride, limit: '20' });
      if (cursor) qs.set('cursor', cursor);
      if (queryOverride.trim()) qs.set('q', queryOverride.trim());
      const raw = await api('/api/copilot/threads?' + qs.toString(), { suppressForbidden: true });
      const parsed = listThreadsResponseSchema.parse(raw);
      threadsSupportedRef.current = true;
      setThreads((prev) => {
        if (!append) return parsed.threads;
        const existingIds = new Set(prev.map((t) => t.threadId));
        return [...prev, ...parsed.threads.filter((t) => !existingIds.has(t.threadId))];
      });
      setNextCursor(parsed.nextCursor);
    } catch {
      // Gracefully degrade when running against mocks/endpoints without M6 thread API.
      if (!append) threadsSupportedRef.current = false;
    } finally {
      setLoadingThreads(false);
    }
  }, [api, appliedSearch, threadFilterStatus]);

  useEffect(() => {
    // M6 H10: clean legacy localStorage chat cache without uploading or replaying it.
    if (clearLegacyCopilotStorage() > 0) {
      setLegacyNotice(true);
    }
    return () => activeAbort.current?.controller.abort();
  }, []);

  useEffect(() => {
    void loadThreads('', false, threadFilterStatus, appliedSearch);
  }, [loadThreads, threadFilterStatus, appliedSearch]);

  const dateGroups = useMemo(() => groupThreadsByDate(threads), [threads]);

  function updateTurn(turnKey: string, updater: (prev: TurnView) => TurnView) {
    setTurns((list) => list.map((item) => (item.turnKey === turnKey ? updater(item) : item)));
  }

  async function ensureExecutionSession(thread: CopilotThread | null): Promise<CopilotSession> {
    if (session && session.status === 'open') {
      return session;
    }
    if (thread && threadsSupportedRef.current) {
      // Try existing bound execution session if present; if expired (>24h) or missing, bind a fresh one (H03).
      if (thread.currentSessionId) {
        try {
          const verified = copilotSessionSchema.parse(
            await api('/api/copilot/sessions/' + encodeURIComponent(thread.currentSessionId), {
              suppressForbidden: true,
            }),
          );
          if (verified.status === 'open') {
            setSession(verified);
            return verified;
          }
        } catch {
          // Expired >24h or closed; fall through to bind fresh execution session transparently.
        }
      }
      const boundRaw = await api('/api/copilot/threads/' + encodeURIComponent(thread.threadId) + '/sessions', {
        method: 'POST',
        body: {},
      });
      const bound = bindSessionResponseSchema.parse(boundRaw);
      setSession(bound.session);
      setActiveThread(bound.thread);
      upsertThreadInList(bound.thread);
      return bound.session;
    }
    const raw = await api('/api/copilot/sessions', { method: 'POST', body: {} });
    const created = copilotSessionSchema.parse(raw);
    setSession(created);
    return created;
  }

  async function streamTurn(
    target: TurnView,
    threadIdForRequest: string | undefined,
    isEphemeral = false,
  ) {
    const epoch = viewEpochRef.current;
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
            ...(isEphemeral
              ? { ephemeral: true }
              : threadIdForRequest !== undefined
                ? { threadId: threadIdForRequest }
                : {}),
          },
        },
      );
      if (!response.body) {
        throw new Error('响应流不可用');
      }
      const sawDone = await consumeSse(
        response.body,
        (ev) => {
          // Drop late events if user switched threads or started a new blank conversation (H05).
          if (viewEpochRef.current !== epoch) return;
          if (ev.event === 'session') setSession(ev.data);
          if (ev.event === 'thread') {
            setActiveThread(ev.data);
            upsertThreadInList(ev.data);
          }
          if (ev.event === 'done') {
            if (ev.data.session) setSession(ev.data.session);
            if (ev.data.thread) {
              setActiveThread(ev.data.thread);
              upsertThreadInList(ev.data.thread);
            }
          }
          if (ev.event === 'text') setAnnouncement(ev.data.message);
          updateTurn(target.turnKey, (prev) => applyEvent(prev, ev));
        },
        controller.signal,
      );
      if (viewEpochRef.current === epoch && !sawDone) {
        if (controller.signal.aborted) {
          updateTurn(target.turnKey, (prev) => ({
            ...prev,
            status: 'cancelled',
            toolStatus: undefined,
            error: '已取消本次生成。',
          }));
        } else {
          updateTurn(target.turnKey, (prev) => ({
            ...prev,
            status: 'disconnected',
            toolStatus: undefined,
            error: '连接已中断，可点击“查询结果”获取本轮状态，或重连而不重复提交。',
          }));
        }
      }
    } catch (err) {
      if (viewEpochRef.current !== epoch) return;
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
      if (viewEpochRef.current === epoch) setBusy(false);
    }
  }

  async function sendQuestion(rawText: string) {
    const text = rawText.trim();
    if (!text || busy) return;
    if (activeThread?.status === 'archived') {
      setSessionError('该会话已归档，请先恢复后再继续发送。');
      return;
    }
    setSessionError('');
    try {
      const current = await ensureExecutionSession(ephemeralMode ? null : activeThread);
      const threadIdParam = !ephemeralMode && threadsSupportedRef.current
        ? (activeThread?.threadId ?? '')
        : undefined;
      const turn: TurnView = {
        turnKey: newTurnKey(),
        sessionId: current.sessionId,
        threadId: ephemeralMode ? undefined : activeThread?.threadId,
        question: text,
        expectedSeq: current.lastSeq,
        status: 'streaming',
        toolStatus: '正在连接 AI 助手…',
      };
      setQuestion('');
      setTurns((list) => [...list, turn]);
      await streamTurn(turn, threadIdParam, ephemeralMode);
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : '无法启动对话，请稍后重试。');
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    await sendQuestion(question);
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

  async function openThreadNow(thread: CopilotThread) {
    const epoch = ++viewEpochRef.current;
    setMobileDrawerOpen(false);
    setEphemeralMode(false);
    setSessionError('');
    setStatusNotice('');
    setActiveThread(thread);
    setSession(null);
    setTurns([]);
    setHasMoreTurns(false);
    setOldestSeq(0);
    setLoadingTurns(true);
    try {
      const raw = await api(`/api/copilot/threads/${encodeURIComponent(thread.threadId)}/messages?limit=20`);
      if (viewEpochRef.current !== epoch) return;
      const parsed = listTurnsResponseSchema.parse(raw);
      setActiveThread(parsed.thread);
      upsertThreadInList(parsed.thread);
      setTurns(parsed.turns.map(fromStoredTurn));
      setHasMoreTurns(parsed.hasMore);
      setOldestSeq(parsed.oldestSeq);
    } catch (err) {
      if (viewEpochRef.current !== epoch) return;
      setSessionError(err instanceof Error ? err.message : '加载历史会话失败。');
    } finally {
      if (viewEpochRef.current === epoch) setLoadingTurns(false);
    }
  }

  async function loadOlderTurns() {
    if (!activeThread || !hasMoreTurns || loadingTurns || oldestSeq <= 1) return;
    const epoch = viewEpochRef.current;
    setLoadingTurns(true);
    try {
      const raw = await api(
        `/api/copilot/threads/${encodeURIComponent(activeThread.threadId)}/messages?beforeSeq=${oldestSeq}&limit=20`,
      );
      if (viewEpochRef.current !== epoch) return;
      const parsed = listTurnsResponseSchema.parse(raw);
      setTurns((prev) => {
        const existing = new Set(prev.map((t) => t.turnKey));
        const older = parsed.turns.map(fromStoredTurn).filter((t) => !existing.has(t.turnKey));
        return [...older, ...prev];
      });
      setHasMoreTurns(parsed.hasMore);
      setOldestSeq(parsed.oldestSeq);
    } catch (err) {
      if (viewEpochRef.current === epoch) {
        setSessionError(err instanceof Error ? err.message : '加载更早消息失败。');
      }
    } finally {
      if (viewEpochRef.current === epoch) setLoadingTurns(false);
    }
  }

  function enterBlankDraft(ephemeral = false) {
    viewEpochRef.current += 1;
    setMobileDrawerOpen(false);
    setEphemeralMode(ephemeral);
    setActiveThread(null);
    setSession(null);
    setTurns([]);
    setQuestion('');
    setHasMoreTurns(false);
    setOldestSeq(0);
    setSessionError('');
    setStatusNotice('');
    setBusy(false);
  }

  function requestNewSession() {
    if (busy) {
      setPendingSwitch({ kind: 'new' });
      return;
    }
    enterBlankDraft(false);
  }

  function requestEphemeralSession() {
    if (busy) {
      setPendingSwitch({ kind: 'ephemeral' });
      return;
    }
    enterBlankDraft(true);
  }

  function requestSelectThread(thread: CopilotThread) {
    if (activeThread?.threadId === thread.threadId && !mobileDrawerOpen) return;
    if (busy) {
      setPendingSwitch({ kind: 'thread', thread });
      return;
    }
    void openThreadNow(thread);
  }

  async function confirmStopAndSwitch() {
    const target = pendingSwitch;
    setPendingSwitch(null);
    await cancelActive();
    setBusy(false);
    if (!target) return;
    if (target.kind === 'new') {
      enterBlankDraft(false);
    } else if (target.kind === 'ephemeral') {
      enterBlankDraft(true);
    } else {
      await openThreadNow(target.thread);
    }
  }

  async function togglePinThread(item: CopilotThread, nextPinned: boolean) {
    setSessionError('');
    try {
      const raw = await api(`/api/copilot/threads/${encodeURIComponent(item.threadId)}`, {
        method: 'PATCH',
        body: { expectedVersion: item.version, pinned: nextPinned },
      });
      const parsed = updateThreadResponseSchema.parse(raw);
      upsertThreadInList(parsed.thread);
      if (activeThread?.threadId === parsed.thread.threadId) {
        setActiveThread(parsed.thread);
      }
      setStatusNotice(
        nextPinned
          ? `已置顶「${parsed.thread.title}」。`
          : `已取消置顶「${parsed.thread.title}」，到期时间：${new Date(parsed.thread.expiresAt).toLocaleDateString('zh-CN')}。`,
      );
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : '更新置顶状态失败。');
    }
  }

  async function setThreadArchiveStatus(item: CopilotThread, nextStatus: 'active' | 'archived') {
    setSessionError('');
    try {
      const raw = await api(`/api/copilot/threads/${encodeURIComponent(item.threadId)}`, {
        method: 'PATCH',
        body: { expectedVersion: item.version, status: nextStatus },
      });
      const parsed = updateThreadResponseSchema.parse(raw);
      upsertThreadInList(parsed.thread);
      if (activeThread?.threadId === parsed.thread.threadId) {
        setActiveThread(parsed.thread);
      }
      setStatusNotice(
        nextStatus === 'archived'
          ? `已归档「${parsed.thread.title}」，归档保留至 ${new Date(parsed.thread.expiresAt).toLocaleDateString('zh-CN')}。`
          : `已恢复「${parsed.thread.title}」，新的到期时间：${new Date(parsed.thread.expiresAt).toLocaleDateString('zh-CN')}。`,
      );
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : '更新归档状态失败。');
    }
  }

  async function submitRename(event: React.FormEvent) {
    event.preventDefault();
    if (!renamingThread) return;
    const title = renameTitle.trim();
    if (!title) return;
    setSessionError('');
    try {
      const raw = await api(`/api/copilot/threads/${encodeURIComponent(renamingThread.threadId)}`, {
        method: 'PATCH',
        body: { expectedVersion: renamingThread.version, title },
      });
      const parsed = updateThreadResponseSchema.parse(raw);
      upsertThreadInList(parsed.thread);
      if (activeThread?.threadId === parsed.thread.threadId) {
        setActiveThread(parsed.thread);
      }
      setRenamingThread(null);
      setRenameTitle('');
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : '重命名会话失败。');
    }
  }

  async function confirmDeleteThread() {
    if (!deletingThread) return;
    const target = deletingThread;
    setDeletingThread(null);
    setSessionError('');
    try {
      await api(`/api/copilot/threads/${encodeURIComponent(target.threadId)}`, { method: 'DELETE' });
      setThreads((prev) => prev.filter((item) => item.threadId !== target.threadId));
      if (activeThread?.threadId === target.threadId) {
        if (busy) await cancelActive();
        enterBlankDraft();
      }
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : '删除会话失败。');
    }
  }

  async function confirmClearAll() {
    setClearingAll(false);
    setSessionError('');
    try {
      await api('/api/copilot/threads', { method: 'DELETE', body: { confirm: true } });
      if (busy) await cancelActive();
      setThreads([]);
      setNextCursor('');
      enterBlankDraft();
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : '清空历史会话失败。');
    }
  }

  async function queryTurnResult(turn: TurnView) {
    if (busy || recoveringKey) return;
    setRecoveringKey(turn.turnKey);
    try {
      const url = turn.threadId && threadsSupportedRef.current
        ? `/api/copilot/threads/${encodeURIComponent(turn.threadId)}/turns/${encodeURIComponent(turn.turnKey)}`
        : `/api/copilot/sessions/${encodeURIComponent(turn.sessionId)}/turns/${encodeURIComponent(turn.turnKey)}`;
      const raw = await api(url);
      const result = turnLookupSchema.parse(raw);
      if (result.session) setSession(result.session);
      if (result.thread) {
        setActiveThread(result.thread);
        upsertThreadInList(result.thread);
      }
      updateTurn(turn.turnKey, (prev) => {
        let next: TurnView = {
          ...prev,
          toolStatus: undefined,
          error: undefined,
          proposalId: result.proposalId ?? prev.proposalId,
          proposal: result.proposal ?? prev.proposal,
        };
        if (result.turn) {
          next = { ...next, ...fromStoredTurn(result.turn), proposal: result.proposal ?? prev.proposal };
        }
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

  function handleProposalChange(turnKey: string, updated: ChangeProposalType) {
    updateTurn(turnKey, (prev) => ({
      ...prev,
      proposal: updated,
      proposalId: updated.proposalId,
      resource: updated.resource,
    }));
  }

  const sidebarContent = (
    <div className="flex h-full flex-col">
      <div className="space-y-2 border-b border-slate-200 px-3 py-3">
        <div className="flex items-center justify-between gap-1.5">
          <Button variant="outline" size="sm" className="flex-1 justify-start" onClick={requestNewSession}>
            <Plus size={15} aria-hidden="true" />新建对话
          </Button>
          <Button
            variant={ephemeralMode ? 'secondary' : 'ghost'}
            size="sm"
            title="开启临时会话（不保存历史与摘要）"
            aria-label="临时会话"
            onClick={requestEphemeralSession}
          >
            <EyeOff size={15} aria-hidden="true" />
          </Button>
          <button
            type="button"
            aria-label="收起会话列表"
            title="收起会话列表"
            onClick={() => {
              setSidebarOpen(false);
              setMobileDrawerOpen(false);
            }}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          >
            <PanelLeftClose size={16} aria-hidden="true" />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            setAppliedSearch(searchInput.trim());
          }}
          className="relative"
        >
          <Search size={13} aria-hidden="true" className="pointer-events-none absolute top-2.5 left-2.5 text-slate-400" />
          <input
            type="search"
            aria-label="搜索历史会话"
            placeholder="搜索标题或正文…"
            value={searchInput}
            onChange={(e) => {
              setSearchInput(e.target.value);
              if (!e.target.value.trim() && appliedSearch) setAppliedSearch('');
            }}
            className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pr-2 pl-8 text-xs text-slate-800 outline-blue-600 focus:bg-white"
          />
        </form>

        <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setThreadFilterStatus('active')}
            className={`rounded-md py-1 font-medium transition ${
              threadFilterStatus === 'active' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-500 hover:text-slate-800'
            }`}
          >
            活跃会话
          </button>
          <button
            type="button"
            onClick={() => setThreadFilterStatus('archived')}
            className={`rounded-md py-1 font-medium transition ${
              threadFilterStatus === 'archived' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-500 hover:text-slate-800'
            }`}
          >
            已归档
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-3">
        {loadingThreads && threads.length === 0 && (
          <p className="px-2 py-4 text-center text-xs text-slate-500">正在加载会话…</p>
        )}
        {!loadingThreads && threads.length === 0 && (
          <p className="px-2 py-4 text-center text-xs text-slate-500">
            {appliedSearch
              ? '未找到匹配当前权限的历史会话。'
              : threadFilterStatus === 'archived'
                ? '暂无已归档会话。'
                : '暂无历史会话。发送首条消息后将自动保存。'}
          </p>
        )}
        {dateGroups.map((group) => (
          <section key={group.key} aria-label={group.label} className="space-y-1">
            <h2 className="px-2 text-xs font-medium text-slate-400">{group.label}</h2>
            <ul className="space-y-1">
              {group.items.map((item) => {
                const isSelected = activeThread?.threadId === item.threadId;
                return (
                  <li
                    key={item.threadId}
                    className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 text-sm transition ${
                      isSelected ? 'bg-blue-50 text-blue-700' : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => requestSelectThread(item)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      title={item.title}
                    >
                      {item.pinned
                        ? <Pin size={13} aria-hidden="true" className="shrink-0 text-blue-600" />
                        : <MessageSquare size={14} aria-hidden="true" className="shrink-0 opacity-70" />}
                      <span className="truncate font-medium">{item.title}</span>
                    </button>
                    <div className="flex shrink-0 items-center gap-0.5 opacity-80 group-hover:opacity-100">
                      {item.status === 'active' && (
                        <button
                          type="button"
                          aria-label={item.pinned ? `取消置顶 ${item.title}` : `置顶 ${item.title}`}
                          title={item.pinned ? '取消置顶' : '置顶'}
                          onClick={() => {
                            if (item.pinned) {
                              setUnpinningThread(item);
                            } else {
                              void togglePinThread(item, true);
                            }
                          }}
                          className="rounded p-1 text-slate-400 hover:bg-white hover:text-blue-600"
                        >
                          {item.pinned ? <PinOff size={13} aria-hidden="true" /> : <Pin size={13} aria-hidden="true" />}
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={item.status === 'archived' ? `恢复 ${item.title}` : `归档 ${item.title}`}
                        title={item.status === 'archived' ? '恢复' : '归档'}
                        onClick={() => void setThreadArchiveStatus(item, item.status === 'archived' ? 'active' : 'archived')}
                        className="rounded p-1 text-slate-400 hover:bg-white hover:text-slate-700"
                      >
                        {item.status === 'archived'
                          ? <ArchiveRestore size={13} aria-hidden="true" />
                          : <Archive size={13} aria-hidden="true" />}
                      </button>
                      <button
                        type="button"
                        aria-label={`重命名 ${item.title}`}
                        title="重命名"
                        onClick={() => {
                          setRenamingThread(item);
                          setRenameTitle(item.title);
                        }}
                        className="rounded p-1 text-slate-400 hover:bg-white hover:text-slate-700"
                      >
                        <Pencil size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`删除 ${item.title}`}
                        title="删除"
                        onClick={() => setDeletingThread(item)}
                        className="rounded p-1 text-slate-400 hover:bg-white hover:text-red-600"
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}

        {nextCursor && (
          <Button
            variant="ghost"
            size="sm"
            className="w-full text-xs"
            disabled={loadingThreads}
            onClick={() => void loadThreads(nextCursor, true)}
          >
            {loadingThreads ? '加载中…' : '加载更多会话'}
          </Button>
        )}
      </div>

      {threads.length > 0 && (
        <div className="border-t border-slate-200 p-2.5">
          <button
            type="button"
            onClick={() => setClearingAll(true)}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs text-slate-500 hover:bg-red-50 hover:text-red-700"
          >
            <Trash2 size={13} aria-hidden="true" />清空全部历史
          </button>
        </div>
      )}
    </div>
  );

  return (
    <div className="relative flex min-h-[calc(100dvh-9rem)] gap-5">
      {/* Desktop collapsible thread sidebar */}
      {sidebarOpen && (
        <aside
          aria-label="历史会话"
          className="hidden w-64 shrink-0 flex-col rounded-2xl border border-slate-200 bg-white shadow-2xs lg:flex"
        >
          {sidebarContent}
        </aside>
      )}

      {/* Mobile slide-over drawer */}
      {mobileDrawerOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden" role="dialog" aria-label="历史会话抽屉">
          <div className="w-72 max-w-[85vw] bg-white shadow-xl">
            {sidebarContent}
          </div>
          <button
            type="button"
            aria-label="关闭抽屉"
            className="flex-1 bg-slate-900/30"
            onClick={() => setMobileDrawerOpen(false)}
          />
        </div>
      )}

      <section className="mx-auto flex min-w-0 flex-1 max-w-4xl flex-col space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            {!sidebarOpen && (
              <Button
                variant="outline"
                size="sm"
                className="hidden lg:inline-flex"
                aria-label="展开会话列表"
                onClick={() => setSidebarOpen(true)}
              >
                <PanelLeftOpen size={15} aria-hidden="true" />
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              className="lg:hidden"
              aria-label="打开历史会话"
              onClick={() => setMobileDrawerOpen(true)}
            >
              <Menu size={15} aria-hidden="true" />会话
            </Button>
            <Sparkles size={20} className="text-blue-600" aria-hidden="true" />
            <h1 className="truncate text-2xl font-semibold text-slate-950">
              {ephemeralMode ? '临时会话' : activeThread ? activeThread.title : 'AI 助手'}
            </h1>
            {ephemeralMode && <Badge tone="warning">临时模式</Badge>}
            {activeThread?.status === 'archived' && <Badge tone="secondary">已归档</Badge>}
            {!ephemeralMode && session && activeThread?.status !== 'archived' && (
              <Badge tone={session.status === 'open' ? 'success' : 'secondary'}>
                {session.status === 'open' ? '会话进行中' : '会话已关闭'}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!sidebarOpen && (
              <Button variant="outline" size="sm" onClick={requestNewSession}>
                <Plus size={15} aria-hidden="true" />新建对话
              </Button>
            )}
            {activeThread && activeThread.status === 'active' && (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void setThreadArchiveStatus(activeThread, 'archived')}
              >
                <Archive size={15} aria-hidden="true" />归档会话
              </Button>
            )}
            {activeThread && activeThread.status === 'archived' && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void setThreadArchiveStatus(activeThread, 'active')}
              >
                <ArchiveRestore size={15} aria-hidden="true" />恢复会话
              </Button>
            )}
            {!activeThread && session?.status === 'open' && (
              <Button variant="ghost" size="sm" disabled={busy} onClick={closeSession}>
                <XCircle size={15} aria-hidden="true" />关闭会话
              </Button>
            )}
          </div>
        </div>

        <p className="text-sm text-slate-600">
          实时掌握当前系统所有已授权的表结构、字段、页面布局与可用功能。历史会话保存在服务端并按当前权限实时复核，新建对话将从空白上下文开始。
        </p>

        {ephemeralMode && (
          <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            <span>临时会话模式：不保留可回放正文，结束后不出现在历史、搜索或摘要中；真实业务提案、变更与安全审计照常留存。</span>
            <Button size="sm" variant="outline" onClick={requestNewSession}>退出临时模式</Button>
          </div>
        )}

        {activeThread?.status === 'archived' && (
          <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
            <span>此会话已归档（仅可回看历史），恢复后才能继续发送新消息。</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void setThreadArchiveStatus(activeThread, 'active')}
            >
              <ArchiveRestore size={14} aria-hidden="true" />恢复并继续
            </Button>
          </div>
        )}

        {statusNotice && (
          <div role="status" className="flex items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">
            <span>{statusNotice}</span>
            <button
              type="button"
              aria-label="关闭通知"
              onClick={() => setStatusNotice('')}
              className="rounded p-1 text-emerald-700 hover:bg-emerald-100"
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        )}

        {legacyNotice && (
          <div role="status" className="flex items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
            <span>会话记录已升级至服务端安全存储，已自动清理本机旧浏览器缓存（旧本地记录不会自动上传）。</span>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => setLegacyNotice(false)}
              className="rounded p-1 text-blue-700 hover:bg-blue-100"
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        )}

        {sessionError && (
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
            {sessionError}
          </div>
        )}

        <div role="status" aria-live="polite" className="sr-only">
          {announcement}
        </div>

        {hasMoreTurns && (
          <div className="flex justify-center">
            <Button variant="outline" size="sm" disabled={loadingTurns} onClick={() => void loadOlderTurns()}>
              {loadingTurns ? '加载中…' : '加载更早消息'}
            </Button>
          </div>
        )}

        <ol aria-label="对话记录" className="space-y-4">
          {loadingTurns && turns.length === 0 && (
            <li className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
              正在恢复会话记录并按当前权限核验…
            </li>
          )}
          {!loadingTurns && turns.length === 0 && (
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

                {turn.redacted ? (
                  <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                    <ShieldAlert size={16} aria-hidden="true" className="shrink-0" />
                    <span>{turn.redactionMessage || '权限已变化，部分历史内容已隐藏'}</span>
                  </div>
                ) : (
                  <>
                    {turn.text && (
                      <p className="whitespace-pre-wrap text-sm leading-6 text-slate-800">{turn.text}</p>
                    )}

                    {turn.answer && (
                      <div className="space-y-2">
                        {turn.answerQueriedAt && (
                          <div className="flex items-center gap-1.5 text-xs text-slate-500">
                            <Clock size={12} aria-hidden="true" />
                            <span>实时查询时间：{new Date(turn.answerQueriedAt).toLocaleString('zh-CN')}</span>
                          </div>
                        )}
                        <AnswerCard answer={turn.answer} />
                      </div>
                    )}

                    {/* M6-06 / H08: Historical ChatBI turn stores querySpec, never stale raw rows */}
                    {!turn.answer && turn.querySpec && (
                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-600">
                        <div className="space-y-0.5">
                          <div className="font-medium text-slate-700">
                            历史统计记录（{turn.querySpec.resource} · v{turn.querySpec.revision}）
                          </div>
                          <div>
                            原查询时间：{new Date(turn.querySpec.queriedAt).toLocaleString('zh-CN')} · 为保障数据与权限时效，原始明细未长期缓存
                          </div>
                        </div>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void sendQuestion(turn.querySpec!.question)}
                        >
                          <RefreshCw size={13} aria-hidden="true" />按当前数据重新查询
                        </Button>
                      </div>
                    )}

                    {turn.proposal && (
                      <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                        <ProposalReview
                          api={api}
                          initial={turn.proposal}
                          canApprove={canApprove}
                          onApplied={onApplied}
                          onProposalChange={(updated) => handleProposalChange(turn.turnKey, updated)}
                        />
                      </div>
                    )}
                  </>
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
                            onClick={() =>
                              void streamTurn(
                                turn,
                                threadsSupportedRef.current ? (turn.threadId ?? activeThread?.threadId ?? '') : undefined,
                              )
                            }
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
            disabled={busy || session?.status === 'closed' || activeThread?.status === 'archived'}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (question.trim() && !busy && activeThread?.status !== 'archived') {
                  e.currentTarget.form?.requestSubmit();
                }
              }
            }}
            placeholder={
              activeThread?.status === 'archived'
                ? '此会话已归档，点击上方“恢复会话”后可继续提问'
                : '例如：按客户状态统计人数，或给客户表增加导出 Excel 按钮'
            }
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
                <Button type="submit" disabled={!question.trim() || session?.status === 'closed' || activeThread?.status === 'archived'}>
                  <Send size={14} aria-hidden="true" />发送
                </Button>
              )}
            </div>
          </div>
        </form>
      </section>

      {/* Rename thread dialog */}
      <FormDialog
        title="重命名会话"
        open={renamingThread !== null}
        onOpenChange={(open) => {
          if (!open) setRenamingThread(null);
        }}
      >
        <form onSubmit={submitRename} className="space-y-4">
          <label className="block text-sm font-medium text-slate-700">
            会话标题
            <input
              type="text"
              required
              maxLength={120}
              value={renameTitle}
              onChange={(e) => setRenameTitle(e.target.value)}
              className="mt-2 block w-full rounded-lg border border-slate-200 px-3 py-2 text-sm outline-blue-600"
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setRenamingThread(null)}>取消</Button>
            <Button type="submit" disabled={!renameTitle.trim()}>保存标题</Button>
          </div>
        </form>
      </FormDialog>

      {/* Unpin confirmation with expiry date notice (Section 3.3) */}
      <FormDialog
        title="取消置顶会话"
        open={unpinningThread !== null}
        onOpenChange={(open) => {
          if (!open) setUnpinningThread(null);
        }}
      >
        <div className="space-y-4">
          <p className="text-sm leading-6 text-slate-600">
            取消置顶「{unpinningThread?.title}」后将按普通留存策略管理，当前预计到期时间：
            {unpinningThread ? new Date(unpinningThread.expiresAt).toLocaleDateString('zh-CN') : ''}。
          </p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setUnpinningThread(null)}>取消</Button>
            <Button
              type="button"
              onClick={() => {
                const t = unpinningThread;
                setUnpinningThread(null);
                if (t) void togglePinThread(t, false);
              }}
            >
              确认取消置顶
            </Button>
          </div>
        </div>
      </FormDialog>

      {/* Delete single thread confirmation */}
      <FormDialog
        title="删除此会话"
        open={deletingThread !== null}
        onOpenChange={(open) => {
          if (!open) setDeletingThread(null);
        }}
      >
        <div className="space-y-4">
          <p className="text-sm leading-6 text-slate-600">
            确认删除「{deletingThread?.title}」？删除后聊天记录不可恢复；已发布的业务表、数据、变更提案与安全审计不受影响。
          </p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setDeletingThread(null)}>取消</Button>
            <Button type="button" variant="destructive" onClick={() => void confirmDeleteThread()}>确认删除</Button>
          </div>
        </div>
      </FormDialog>

      {/* Clear all threads confirmation */}
      <FormDialog
        title="清空全部历史会话"
        open={clearingAll}
        onOpenChange={(open) => {
          if (!open) setClearingAll(false);
        }}
      >
        <div className="space-y-4">
          <p className="text-sm leading-6 text-slate-600">
            确认清空你的所有历史会话？清空后所有聊天记录将不可恢复；已发布的业务数据、变更提案与安全审计不受影响。
          </p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setClearingAll(false)}>取消</Button>
            <Button type="button" variant="destructive" onClick={() => void confirmClearAll()}>确认清空</Button>
          </div>
        </div>
      </FormDialog>

      {/* Switch while generating confirmation */}
      <FormDialog
        title="正在生成回复"
        open={pendingSwitch !== null}
        onOpenChange={(open) => {
          if (!open) setPendingSwitch(null);
        }}
      >
        <div className="space-y-4">
          <p className="text-sm leading-6 text-slate-600">
            当前会话仍在生成中。停止生成并切换后，本轮尚未完成的输出将被终止（已提交的业务提案不会被撤销）。
          </p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setPendingSwitch(null)}>留在当前会话</Button>
            <Button type="button" variant="destructive" onClick={() => void confirmStopAndSwitch()}>停止生成并切换</Button>
          </div>
        </div>
      </FormDialog>
    </div>
  );
}

export default CopilotPanel;
