import { createHash } from 'node:crypto';
import {
  ChangeProposalSchema,
  CopilotRetentionPolicySchema,
  SafeIdentifierSchema,
  UpdateCopilotThreadInput,
  type ChangeProposalType,
  type CopilotThread,
  type CopilotTurn,
} from '@forma-ai/schema';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import {
  AuthServiceService as auth,
  CopilotThreadServiceService as copilotThreads,
  ProposalServiceService as proposals,
  type CopilotThread as ProtoCopilotThread,
  type CopilotTurn as ProtoCopilotTurn,
} from './gen/forma/v1/core.js';
import { ApiError, body, call, decodeJson, type Env, invalid, parse } from './http.js';
import { type AiUpstreamRouter, createAiUpstreamRouter } from './canary.js';
import { emitBffTrace, roundMs } from './telemetry.js';

const sessionIdSchema = z.string().uuid();
const turnKeySchema = z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);
const sessionPath = z.object({ sessionId: sessionIdSchema }).strict();
const threadPath = z.object({ threadId: sessionIdSchema }).strict();
const threadTurnPath = z.object({ threadId: sessionIdSchema, turnKey: turnKeySchema }).strict();
const turnPath = z.object({ sessionId: sessionIdSchema, turnKey: turnKeySchema }).strict();
const emptyBody = z.object({}).strict();
const clearThreadsBody = z.object({
  confirm: z.literal(true),
  status: z.enum(['active', 'archived', '']).optional().default(''),
}).strict();
const listThreadsQuery = z.object({
  status: z.enum(['active', 'archived']).optional().default('active'),
  cursor: z.string().max(256).optional().default(''),
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
  q: z.string().trim().max(120).optional().default(''),
}).strict();
const listTurnsQuery = z.object({
  beforeSeq: z.coerce.number().int().min(0).optional().default(0),
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
}).strict();

type HistoryItem = {
  role: 'user' | 'assistant';
  content: string;
  intent?: 'query' | 'change' | 'clarify' | 'refuse' | '';
  resource?: string;
};

// M6-04: Client-supplied history is strictly rejected by .strict() — server rebuilds context from Core only.
const messageBody = z.object({
  question: z.string().trim().min(1).max(2000),
  expectedSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  targetResource: SafeIdentifierSchema.or(z.literal('')).optional().default(''),
  threadId: sessionIdSchema.or(z.literal('')).optional(),
  ephemeral: z.boolean().optional().default(false),
}).strict();

const aiSessionSchema = z.object({
  session_id: z.string().uuid(),
  status: z.enum(['open', 'closed']),
  expires_at: z.string().min(1),
  last_seq: z.number().int().min(0),
  last_resource: z.string(),
});

const aiRouteSchema = z.object({
  session: aiSessionSchema,
  intent: z.enum(['query', 'change', 'clarify', 'refuse']),
  resource: z.string(),
  revision: z.number().int().min(0),
  message: z.string(),
});

const aiGenerateSchema = z.discriminatedUnion('intent', [
  z.object({
    intent: z.literal('change'),
    attempts: z.number().int().min(1),
    failures: z.array(z.string()),
    proposal_id: z.string().uuid(),
    resource: z.string().min(1),
    status: z.string().min(1),
    message: z.string(),
  }),
  z.object({
    intent: z.literal('clarify'),
    attempts: z.number().int().min(1),
    failures: z.array(z.string()),
    message: z.string(),
  }),
]);

const queryColumnSchema = z.object({
  key: z.string(),
  label: z.string(),
  type: z.string(),
});

const aiQuerySchema = z.discriminatedUnion('intent', [
  z.object({
    intent: z.literal('query'),
    resource: z.string().min(1),
    revision: z.number().int().min(1),
    attempts: z.number().int().min(1),
    failures: z.array(z.string()),
    visualization: z.enum(['table', 'metric', 'bar']),
    summary: z.string(),
    table: z.object({
      columns: z.array(queryColumnSchema),
      rows: z.array(z.record(z.unknown())),
      row_count: z.number().int().min(0),
      truncated: z.boolean(),
    }),
    metrics: z.array(z.object({
      key: z.string(),
      label: z.string(),
      value: z.unknown(),
      type: z.string(),
    })).nullable(),
    chart: z.object({
      type: z.literal('bar'),
      x_key: z.string(),
      x_label: z.string(),
      series: z.array(queryColumnSchema),
      data: z.array(z.object({
        category: z.unknown(),
        category_label: z.string(),
        values: z.record(z.unknown()),
      })),
    }).nullable(),
  }),
  z.object({
    intent: z.literal('clarify'),
    resource: z.string(),
    revision: z.number().int().min(0),
    attempts: z.number().int().min(1),
    failures: z.array(z.string()),
    message: z.string(),
  }),
]);

export type CopilotSessionSummary = {
  sessionId: string;
  status: 'open' | 'closed';
  expiresAt: string;
  lastSeq: number;
  lastResource: string;
};

type SseEvent = {
  event: 'meta' | 'status' | 'session' | 'thread' | 'text_delta' | 'text' | 'answer' | 'proposal' | 'error' | 'done';
  data: unknown;
};

type TurnRecord = {
  turnKey: string;
  userId: string;
  sessionId: string;
  threadId?: string;
  fingerprint: string;
  status: 'running' | 'done' | 'cancelled' | 'error';
  createdAt: number;
  events: SseEvent[];
  session?: CopilotSessionSummary;
  thread?: CopilotThread;
  proposalId?: string;
  proposal?: ChangeProposalType;
  controller: AbortController;
  listeners: Set<(event: SseEvent) => void>;
};

const MAX_TURNS = 256;
const TURN_TTL_MS = 15 * 60_000;
const encoder = new TextEncoder();

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function toThread(raw: ProtoCopilotThread): CopilotThread {
  return {
    threadId: raw.threadId,
    title: raw.title,
    titleSource: raw.titleSource === 'manual' ? 'manual' : 'auto',
    status: raw.status === 'archived' ? 'archived' : raw.status === 'deleted' ? 'deleted' : 'active',
    pinned: raw.pinned,
    pinnedAt: raw.pinnedAt || null,
    archivedAt: raw.archivedAt || null,
    expiresAt: raw.expiresAt,
    lastActiveAt: raw.lastActiveAt,
    lastResource: raw.lastResource,
    currentSessionId: raw.currentSessionId || '',
    version: raw.version,
    messageCount: raw.messageCount,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    redacted: raw.redacted,
  };
}

function safeParseJsonBytes(bytes?: Uint8Array): unknown {
  if (!bytes || bytes.length === 0) return null;
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    return null;
  }
}

function toTurn(raw: ProtoCopilotTurn): CopilotTurn {
  const querySpec = safeParseJsonBytes(raw.querySpecJson);
  return {
    turnId: raw.turnId,
    threadId: raw.threadId,
    seq: Number(raw.seq),
    turnKey: raw.turnKey,
    requestId: raw.requestId,
    sessionId: raw.sessionId || '',
    status: (raw.status as CopilotTurn['status']) || 'done',
    intent: (raw.intent as CopilotTurn['intent']) || '',
    resource: raw.resource,
    resourceRevision: raw.resourceRevision,
    userContent: raw.userContent,
    assistantContent: raw.assistantContent,
    querySpec: querySpec && typeof querySpec === 'object' ? (querySpec as CopilotTurn['querySpec']) : null,
    proposalId: raw.proposalId || '',
    errorCode: raw.errorCode || '',
    errorMessage: raw.errorMessage || '',
    redacted: raw.redacted,
    redactionMessage: raw.redactionMessage || '',
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    completedAt: raw.completedAt || null,
  };
}

function toSession(raw: z.output<typeof aiSessionSchema>): CopilotSessionSummary {
  return {
    sessionId: raw.session_id,
    status: raw.status,
    expiresAt: raw.expires_at,
    lastSeq: raw.last_seq,
    lastResource: raw.last_resource,
  };
}

function formatSse(item: SseEvent): Uint8Array {
  return encoder.encode(`event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`);
}

function pruneTurns(store: Map<string, TurnRecord>) {
  const cutoff = Date.now() - TURN_TTL_MS;
  for (const [key, item] of store) {
    if (item.status !== 'running' && item.createdAt < cutoff) {
      store.delete(key);
    }
  }
  while (store.size > MAX_TURNS) {
    const oldest = store.keys().next().value;
    if (!oldest) break;
    store.delete(oldest);
  }
}

function emit(turn: TurnRecord, item: SseEvent) {
  turn.events.push(item);
  for (const listener of turn.listeners) {
    listener(item);
  }
}

async function issueScope(c: Context<Env>, scope: 'route' | 'query' | 'generate'): Promise<string> {
  const { accessToken } = await call(c, auth.issueDelegation, {
    scope, resource: '', actionId: '', expectedRevision: 0, filterHash: '',
  });
  return accessToken;
}

async function callAiJson<T>(
  aiUrl: string,
  path: string,
  token: string,
  requestId: string,
  signal: AbortSignal,
  schema: z.ZodType<T>,
  payload?: unknown,
  method: 'GET' | 'POST' = 'POST',
  extraHeaders?: { deadlineMs?: number; turnKey?: string },
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(new URL(path, aiUrl), {
      method,
      redirect: 'error',
      signal,
      headers: {
        authorization: 'Bearer ' + token,
        'x-request-id': requestId,
        ...(extraHeaders?.deadlineMs && extraHeaders.deadlineMs > 0
          ? { 'x-turn-deadline-ms': String(Math.max(100, Math.floor(extraHeaders.deadlineMs))) }
          : {}),
        ...(extraHeaders?.turnKey ? { 'x-turn-key': extraHeaders.turnKey } : {}),
        ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    });
  } catch (err) {
    if (signal.aborted) throw err;
    throw new ApiError(503, 'AI_UNAVAILABLE', 'AI 服务暂不可用，请稍后重试', '', true);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw mapAiHttpStatus(response.status);
  }
  const raw: unknown = await response.json().catch(() => null);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(502, 'INVALID_AI_RESPONSE', 'AI 返回了无效的结果');
  }
  return parsed.data;
}

async function resolveUser(c: Context<Env>): Promise<string> {
  const session = await call(c, auth.verifyToken, { accessToken: c.get('token') });
  if (!session.valid || !session.userId) {
    throw new ApiError(401, 'UNAUTHENTICATED', '会话已失效，请重新登录');
  }
  return session.userId;
}

function mapStreamError(err: unknown): { code: string; message: string; retryable: boolean } {
  if (err instanceof ApiError) {
    return { code: err.code, message: err.message, retryable: err.retryable };
  }
  return { code: 'AI_UNAVAILABLE', message: '请求未完成，请稍后查询结果或重试', retryable: true };
}

const aiRouteDeltaSchema = z.object({
  seq: z.number().int().min(1),
  delta: z.string(),
});

function mapAiHttpStatus(httpStatus: number): ApiError {
  switch (httpStatus) {
    case 401:
      return new ApiError(401, 'UNAUTHENTICATED', '会话已失效，请重新登录');
    case 403:
      return new ApiError(403, 'PERMISSION_DENIED', '没有执行该请求的权限');
    case 404:
      return new ApiError(404, 'NOT_FOUND', '会话或目标资源不存在');
    case 409:
      return new ApiError(409, 'ABORTED', '会话或资源版本已变化，请刷新后再试');
    case 422:
    case 400:
      return new ApiError(422, 'INVALID_ARGUMENT', '输入参数不符合要求');
    case 429:
      return new ApiError(429, 'RATE_LIMITED', '当前 AI 请求较多，请稍后再试', '', true);
    case 504:
      return new ApiError(504, 'DEADLINE_EXCEEDED', '请求超时，请稍后查询结果', '', true);
    default:
      return new ApiError(503, 'AI_UNAVAILABLE', 'AI 不可用，请检查模型配置或稍后重试', '', true);
  }
}

async function callAiRouteStream(
  aiUrl: string,
  path: string,
  token: string,
  requestId: string,
  signal: AbortSignal,
  payload: unknown,
  onDelta: (item: { seq: number; delta: string }) => void,
  extraHeaders?: { deadlineMs?: number; turnKey?: string },
): Promise<z.infer<typeof aiRouteSchema>> {
  let response: Response;
  try {
    response = await fetch(new URL(path, aiUrl), {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        authorization: 'Bearer ' + token,
        'x-request-id': requestId,
        ...(extraHeaders?.deadlineMs && extraHeaders.deadlineMs > 0
          ? { 'x-turn-deadline-ms': String(Math.max(100, Math.floor(extraHeaders.deadlineMs))) }
          : {}),
        ...(extraHeaders?.turnKey ? { 'x-turn-key': extraHeaders.turnKey } : {}),
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    if (signal.aborted) throw err;
    throw new ApiError(503, 'AI_UNAVAILABLE', 'AI 服务暂不可用，请稍后重试', '', true);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw mapAiHttpStatus(response.status);
  }
  if (!response.body) {
    throw new ApiError(502, 'INVALID_AI_RESPONSE', 'AI 返回了无效的结果');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let result: z.infer<typeof aiRouteSchema> | null = null;
  let streamErr: ApiError | null = null;

  const handleBlock = (block: string) => {
    let eventName = '';
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (!rawLine || rawLine.startsWith(':')) continue;
      const idx = rawLine.indexOf(':');
      const field = idx === -1 ? rawLine : rawLine.slice(0, idx);
      let value = idx === -1 ? '' : rawLine.slice(idx + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') eventName = value;
      else if (field === 'data') dataLines.push(value);
    }
    if (!eventName || !dataLines.length) return;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }
    if (eventName === 'text_delta') {
      const p = aiRouteDeltaSchema.safeParse(parsedJson);
      if (p.success) onDelta(p.data);
    } else if (eventName === 'result') {
      const p = aiRouteSchema.safeParse(parsedJson);
      if (p.success) result = p.data;
    } else if (eventName === 'error') {
      const statusVal =
        typeof parsedJson === 'object' && parsedJson !== null && 'status' in parsedJson
          ? Number((parsedJson as { status?: unknown }).status)
          : 503;
      streamErr = mapAiHttpStatus(Number.isFinite(statusVal) ? statusVal : 503);
    }
  };

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      if (signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        if (part.trim()) handleBlock(part);
      }
    }
    if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    buffer += decoder.decode();
    if (buffer.trim()) handleBlock(buffer);
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }

  if (streamErr) throw streamErr;
  if (!result) throw new ApiError(502, 'INVALID_AI_RESPONSE', 'AI 返回了无效的结果');
  return result;
}

export function registerCopilot(
  app: Hono<Env>,
  aiUpstream: string | AiUpstreamRouter,
  timeoutMs: number,
  streamText = false,
) {
  const aiRouter = typeof aiUpstream === 'string' ? createAiUpstreamRouter(aiUpstream) : aiUpstream;
  const aiUrl = aiRouter.primaryUrl;
  const turns = new Map<string, TurnRecord>();
  const sseTimeout = timeoutMs < 30_000 ? timeoutMs : 105_000;

  function abortThreadTurns(userId: string, threadId?: string) {
    for (const item of turns.values()) {
      if (item.userId !== userId) continue;
      if (threadId && item.threadId !== threadId) continue;
      if (item.status === 'running') {
        item.controller.abort();
      }
    }
  }

  async function fetchAuthoritativeProposal(c: Context<Env>, proposalId: string): Promise<ChangeProposalType | null> {
    if (!proposalId) return null;
    try {
      const latest = await call(c, proposals.getProposal, { proposalId });
      if (!latest.proposal) return null;
      return ChangeProposalSchema.parse(decodeJson(latest.proposal.proposalJson));
    } catch {
      return null;
    }
  }

  // --- M6 Owner-scoped long-term thread management (human BFF session only, no-store) ---
  app.get('/api/copilot/threads', async (c) => {
    const q = parse(listThreadsQuery, c.req.query());
    const res = await call(c, copilotThreads.listCopilotThreads, {
      status: q.status,
      cursor: q.cursor,
      limit: q.limit,
      query: q.q,
    });
    c.header('Cache-Control', 'no-store');
    return c.json({
      threads: (res.threads ?? []).map(toThread),
      nextCursor: res.nextCursor || '',
    });
  });

  app.get('/api/copilot/threads/:threadId', async (c) => {
    const { threadId } = parse(threadPath, c.req.param());
    const res = await call(c, copilotThreads.getCopilotThread, { threadId });
    if (!res.thread) throw new ApiError(404, 'NOT_FOUND', '会话不存在或已删除');
    c.header('Cache-Control', 'no-store');
    return c.json({ thread: toThread(res.thread) });
  });

  app.patch('/api/copilot/threads/:threadId', async (c) => {
    const { threadId } = parse(threadPath, c.req.param());
    const input = parse(UpdateCopilotThreadInput, await body(c));
    const res = await call(c, copilotThreads.updateCopilotThread, {
      threadId,
      expectedVersion: input.expectedVersion,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
    });
    if (!res.thread) throw new ApiError(404, 'NOT_FOUND', '会话不存在或已删除');
    c.header('Cache-Control', 'no-store');
    return c.json({ thread: toThread(res.thread) });
  });

  app.delete('/api/copilot/threads/:threadId', async (c) => {
    const { threadId } = parse(threadPath, c.req.param());
    const userId = await resolveUser(c);
    const res = await call(c, copilotThreads.deleteCopilotThread, { threadId });
    abortThreadTurns(userId, threadId);
    c.header('Cache-Control', 'no-store');
    return c.json({ deleted: res.deleted, closedSessionId: res.closedSessionId || '' });
  });

  app.delete('/api/copilot/threads', async (c) => {
    const input = parse(clearThreadsBody, await body(c));
    const userId = await resolveUser(c);
    const res = await call(c, copilotThreads.clearCopilotThreads, { status: input.status });
    abortThreadTurns(userId);
    c.header('Cache-Control', 'no-store');
    return c.json({ deletedCount: res.deletedCount });
  });

  app.get('/api/copilot/threads/:threadId/messages', async (c) => {
    const { threadId } = parse(threadPath, c.req.param());
    const q = parse(listTurnsQuery, c.req.query());
    const res = await call(c, copilotThreads.listCopilotTurns, {
      threadId,
      beforeSeq: String(q.beforeSeq),
      limit: q.limit,
    });
    if (!res.thread) throw new ApiError(404, 'NOT_FOUND', '会话不存在或已删除');
    const mappedTurns = await Promise.all(
      (res.turns ?? []).map(async (rawTurn) => {
        const turn = toTurn(rawTurn);
        const proposal = !turn.redacted && turn.proposalId
          ? await fetchAuthoritativeProposal(c, turn.proposalId)
          : null;
        return { ...turn, proposal };
      }),
    );
    c.header('Cache-Control', 'no-store');
    return c.json({
      thread: toThread(res.thread),
      turns: mappedTurns,
      hasMore: res.hasMore,
      oldestSeq: Number(res.oldestSeq),
    });
  });

  app.post('/api/copilot/threads/:threadId/sessions', async (c) => {
    const { threadId } = parse(threadPath, c.req.param());
    parse(emptyBody, await body(c));
    // Verify thread exists & belongs to caller before creating a fresh 24h execution session.
    const existing = await call(c, copilotThreads.getCopilotThread, { threadId });
    if (!existing.thread || existing.thread.status !== 'active') {
      throw new ApiError(404, 'NOT_FOUND', '会话不存在或不可续聊');
    }
    const token = await issueScope(c, 'route');
    const created = await callAiJson(
      aiUrl, '/internal/ai/sessions', token, c.get('requestId'), c.get('signal'), aiSessionSchema,
    );
    const bound = await call(c, copilotThreads.bindCopilotSession, {
      threadId,
      sessionId: created.session_id,
    });
    c.header('Cache-Control', 'no-store');
    return c.json({
      session: toSession(created),
      thread: bound.thread ? toThread(bound.thread) : toThread(existing.thread),
    }, 201);
  });

  app.get('/api/copilot/threads/:threadId/turns/:turnKey', async (c) => {
    const { threadId, turnKey } = parse(threadTurnPath, c.req.param());
    const userId = await resolveUser(c);
    // Prefer live in-memory record if still running in this process, otherwise recover from Core DB.
    for (const item of turns.values()) {
      if (item.userId === userId && item.threadId === threadId && item.turnKey === turnKey) {
        const proposal = item.proposalId
          ? (await fetchAuthoritativeProposal(c, item.proposalId)) ?? item.proposal ?? null
          : item.proposal ?? null;
        c.header('Cache-Control', 'no-store');
        return c.json({
          turnKey: item.turnKey,
          sessionId: item.sessionId,
          threadId,
          status: item.status,
          session: item.session ?? null,
          thread: item.thread ?? null,
          proposalId: item.proposalId ?? null,
          proposal,
          events: item.events,
        });
      }
    }
    const stored = await call(c, copilotThreads.getCopilotTurn, { threadId, turnKey });
    if (!stored.turn) throw new ApiError(404, 'NOT_FOUND', '未找到该轮对话记录');
    const turn = toTurn(stored.turn);
    const proposal = !turn.redacted && turn.proposalId
      ? await fetchAuthoritativeProposal(c, turn.proposalId)
      : null;
    const rawEvents = safeParseJsonBytes(stored.turn.eventsJson);
    const events = !turn.redacted && Array.isArray(rawEvents) ? rawEvents : [];
    c.header('Cache-Control', 'no-store');
    return c.json({
      turnKey: turn.turnKey,
      sessionId: turn.sessionId || '',
      threadId: turn.threadId,
      status: turn.status,
      session: null,
      thread: stored.thread ? toThread(stored.thread) : null,
      proposalId: turn.proposalId || null,
      proposal,
      events,
      turn,
    });
  });

  app.get('/api/copilot/retention-policy', async (c) => {
    const res = await call(c, copilotThreads.getCopilotRetentionPolicy, {});
    c.header('Cache-Control', 'no-store');
    return c.json({
      policy: res.policy
        ? {
            normalRetentionDays: res.policy.normalRetentionDays,
            archiveRetentionDays: res.policy.archiveRetentionDays,
            enterpriseMaxDays: res.policy.enterpriseMaxDays,
            executionSessionTtlHours: res.policy.executionSessionTtlHours,
            updatedAt: res.policy.updatedAt || null,
          }
        : { normalRetentionDays: 90, archiveRetentionDays: 180, enterpriseMaxDays: 365, executionSessionTtlHours: 24, updatedAt: null },
    });
  });

  app.put('/api/copilot/retention-policy', async (c) => {
    const input = parse(CopilotRetentionPolicySchema, await body(c));
    const res = await call(c, copilotThreads.updateCopilotRetentionPolicy, {
      normalRetentionDays: input.normalRetentionDays,
      archiveRetentionDays: input.archiveRetentionDays,
      enterpriseMaxDays: input.enterpriseMaxDays,
    });
    c.header('Cache-Control', 'no-store');
    return c.json({
      policy: res.policy
        ? {
            normalRetentionDays: res.policy.normalRetentionDays,
            archiveRetentionDays: res.policy.archiveRetentionDays,
            enterpriseMaxDays: res.policy.enterpriseMaxDays,
            executionSessionTtlHours: res.policy.executionSessionTtlHours,
            updatedAt: res.policy.updatedAt || null,
          }
        : input,
    });
  });

  app.post('/api/copilot/sessions', async (c) => {
    parse(emptyBody, await body(c));
    const token = await issueScope(c, 'route');
    const created = await callAiJson(
      aiUrl, '/internal/ai/sessions', token, c.get('requestId'), c.get('signal'), aiSessionSchema,
    );
    return c.json(toSession(created), 201);
  });

  app.get('/api/copilot/sessions/:sessionId', async (c) => {
    const { sessionId } = parse(sessionPath, c.req.param());
    const token = await issueScope(c, 'route');
    const session = await callAiJson(
      aiUrl, '/internal/ai/sessions/' + sessionId, token, c.get('requestId'), c.get('signal'),
      aiSessionSchema, undefined, 'GET',
    );
    return c.json(toSession(session));
  });

  app.post('/api/copilot/sessions/:sessionId/close', async (c) => {
    const { sessionId } = parse(sessionPath, c.req.param());
    parse(emptyBody, await body(c));
    const token = await issueScope(c, 'route');
    const closed = await callAiJson(
      aiUrl, '/internal/ai/sessions/' + sessionId + '/close', token, c.get('requestId'), c.get('signal'),
      aiSessionSchema,
    );
    return c.json(toSession(closed));
  });

  app.get('/api/copilot/sessions/:sessionId/turns/:turnKey', async (c) => {
    const { sessionId, turnKey } = parse(turnPath, c.req.param());
    const userId = await resolveUser(c);
    const key = `${userId}:${sessionId}:${turnKey}`;
    const turn = turns.get(key);
    if (!turn) {
      const threadIdParam = c.req.query('threadId');
      if (threadIdParam && sessionIdSchema.safeParse(threadIdParam).success) {
        const stored = await call(c, copilotThreads.getCopilotTurn, { threadId: threadIdParam, turnKey });
        if (stored.turn) {
          const mapped = toTurn(stored.turn);
          const proposal = !mapped.redacted && mapped.proposalId
            ? await fetchAuthoritativeProposal(c, mapped.proposalId)
            : null;
          const rawEvents = safeParseJsonBytes(stored.turn.eventsJson);
          c.header('Cache-Control', 'no-store');
          return c.json({
            turnKey: mapped.turnKey,
            sessionId: mapped.sessionId || sessionId,
            threadId: mapped.threadId,
            status: mapped.status,
            session: null,
            thread: stored.thread ? toThread(stored.thread) : null,
            proposalId: mapped.proposalId || null,
            proposal,
            events: !mapped.redacted && Array.isArray(rawEvents) ? rawEvents : [],
            turn: mapped,
          });
        }
      }
      throw new ApiError(404, 'NOT_FOUND', '未找到该轮对话记录');
    }
    let proposal = turn.proposal;
    if (turn.proposalId) {
      const latest = await fetchAuthoritativeProposal(c, turn.proposalId);
      if (latest) {
        proposal = latest;
        turn.proposal = proposal;
      }
    }
    c.header('Cache-Control', 'no-store');
    return c.json({
      turnKey: turn.turnKey,
      sessionId: turn.sessionId,
      threadId: turn.threadId ?? null,
      status: turn.status,
      session: turn.session ?? null,
      thread: turn.thread ?? null,
      proposalId: turn.proposalId ?? null,
      proposal: proposal ?? null,
      events: turn.events,
    });
  });

  app.post('/api/copilot/sessions/:sessionId/turns/:turnKey/cancel', async (c) => {
    const { sessionId, turnKey } = parse(turnPath, c.req.param());
    parse(emptyBody, await body(c));
    const userId = await resolveUser(c);
    const key = `${userId}:${sessionId}:${turnKey}`;
    const turn = turns.get(key);
    if (!turn) {
      throw new ApiError(404, 'NOT_FOUND', '未找到该轮对话记录');
    }
    if (turn.status === 'running') {
      turn.controller.abort();
    }
    return c.json({ turnKey: turn.turnKey, status: turn.status });
  });

  app.post('/api/copilot/sessions/:sessionId/messages', async (c) => {
    const { sessionId } = parse(sessionPath, c.req.param());
    const rawKey = c.req.header('Idempotency-Key') ?? '';
    if (!turnKeySchema.safeParse(rawKey).success) invalid('Idempotency-Key');
    const input = parse(messageBody, await body(c));
    const userId = await resolveUser(c);
    const requestId = c.get('requestId');

    pruneTurns(turns);
    const key = `${userId}:${sessionId}:${rawKey}`;
    const fingerprint = JSON.stringify([input.question, input.expectedSeq, input.targetResource, input.threadId ?? '']);
    const fingerprintHash = sha256Hex(fingerprint);
    const persistThread = input.threadId !== undefined && !input.ephemeral;
    let turn = turns.get(key);
    let started = false;
    let persistedThread: CopilotThread | undefined;
    let persistedReplayTurn: ProtoCopilotTurn | undefined;

    if (turn) {
      if (turn.fingerprint !== fingerprint) {
        throw new ApiError(409, 'ALREADY_EXISTS', '重复的请求幂等键对应了不同的对话内容');
      }
    } else {
      if (persistThread) {
        const begun = await call(c, copilotThreads.beginCopilotTurn, {
          threadId: input.threadId ?? '',
          turnKey: rawKey,
          fingerprint: fingerprintHash,
          userContent: input.question,
          sessionId,
          initialTitle: '',
        });
        if (begun.thread) persistedThread = toThread(begun.thread);
        if (begun.deduplicated && begun.turn) {
          persistedReplayTurn = begun.turn;
        }
      }
      const controller = new AbortController();
      turn = {
        turnKey: rawKey,
        userId,
        sessionId,
        threadId: persistedThread?.threadId,
        fingerprint,
        status: persistedReplayTurn
          ? (persistedReplayTurn.status as TurnRecord['status'])
          : 'running',
        createdAt: Date.now(),
        events: [],
        thread: persistedThread,
        proposalId: persistedReplayTurn?.proposalId || undefined,
        controller,
        listeners: new Set(),
      };
      if (persistedReplayTurn) {
        const mapped = toTurn(persistedReplayTurn);
        if (persistedThread) {
          turn.events.push({ event: 'thread', data: persistedThread });
        }
        if (mapped.status === 'running') {
          // Cross-process restart with in-flight unknown outcome: do NOT re-invoke LLM (H05).
          turn.status = 'error';
          turn.events.push({
            event: 'error',
            data: {
              code: 'RESULT_UNKNOWN',
              message: '服务重启导致该轮状态待确认，请核对历史记录或刷新提案状态，系统未重复提交。',
              retryable: false,
              ...(mapped.proposalId ? { proposalId: mapped.proposalId } : {}),
            },
          });
          turn.events.push({ event: 'done', data: { turnKey: rawKey, status: 'error', session: null, thread: persistedThread ?? null } });
        } else {
          const savedEvents = !mapped.redacted ? safeParseJsonBytes(persistedReplayTurn.eventsJson) : null;
          if (Array.isArray(savedEvents) && savedEvents.length > 0) {
            for (const ev of savedEvents) {
              if (ev && typeof ev === 'object' && 'event' in ev && 'data' in ev) {
                turn.events.push(ev as SseEvent);
              }
            }
          } else {
            turn.events.push({
              event: 'text',
              data: {
                intent: mapped.intent || 'clarify',
                message: mapped.redacted ? mapped.redactionMessage : mapped.assistantContent,
                resource: mapped.resource,
                revision: mapped.resourceRevision,
              },
            });
            turn.events.push({ event: 'done', data: { turnKey: rawKey, status: mapped.status, session: null, thread: persistedThread ?? null } });
          }
          if (!mapped.redacted && mapped.proposalId) {
            const liveProposal = await fetchAuthoritativeProposal(c, mapped.proposalId);
            if (liveProposal) {
              turn.proposal = liveProposal;
            }
          }
        }
      } else {
        started = true;
      }
      turns.set(key, turn);
    }

    const activeTurn = turn;
    const clientSignal = c.req.raw.signal;

    // Run upstream pipeline once per idempotency key. Reconnects replay recorded events
    // and never trigger duplicate route, query or proposal generation requests.
    if (started) {
      const pipelineSignal = AbortSignal.any([activeTurn.controller.signal, AbortSignal.timeout(sseTimeout)]);
      const prevDeadline = c.get('deadline');
      c.set('deadline', Math.max(prevDeadline, Date.now() + sseTimeout));
      c.set('signal', pipelineSignal);

      let turnIntent = '';
      let turnResource = '';
      let turnRevision = 0;
      let turnOutcome: 'done' | 'cancelled' | 'timeout' | 'error' = 'error';
      let turnErrorCode = '';
      let contextMs: number | null = null;
      let routeMs: number | null = null;
      let executeStage: 'query' | 'generate' | '' = '';
      let executeMs: number | null = null;
      let proposalFetchMs: number | null = null;
      let persistMs: number | null = null;
      let firstMeaningfulSseMs: number | null = null;
      let firstMeaningfulEvent: 'text_delta' | 'text' | 'answer' | 'proposal' | '' = '';
      const aiTarget = aiRouter.resolve(userId);
      const turnAiUrl = aiTarget.url;
      const aiLane = aiTarget.lane;
      const turnStarted = performance.now();

      const emitMeasured = (item: SseEvent) => {
        if (
          firstMeaningfulSseMs === null
          && (item.event === 'text_delta' || item.event === 'text' || item.event === 'answer' || item.event === 'proposal')
        ) {
          firstMeaningfulSseMs = roundMs(performance.now() - turnStarted);
          firstMeaningfulEvent = item.event;
        }
        emit(activeTurn, item);
      };

      const emitStage = (stage: string, startedPerf: number, outcome: string, errorCode = '') => {
        const elapsed = roundMs(performance.now() - startedPerf);
        emitBffTrace('bff_stage', {
          request_id: requestId,
          turn_key: rawKey,
          session_id: sessionId,
          thread_id: activeTurn.threadId ?? '',
          stage,
          elapsed_ms: elapsed,
          outcome,
          error_code: errorCode,
        });
        return elapsed;
      };

      const persistCompletion = async (payload: {
        status: 'done' | 'cancelled' | 'error';
        intent?: string;
        resource?: string;
        resourceRevision?: number;
        assistantContent?: string;
        querySpec?: unknown;
        proposalId?: string;
        errorCode?: string;
        errorMessage?: string;
        sensitivityFlags?: unknown;
        autoTitle?: string;
      }) => {
        if (!persistThread || !activeTurn.threadId) return;
        const persistStarted = performance.now();
        try {
          // Persist sanitized events (omit raw ChatBI data rows and transient text_delta chunks).
          const safeEvents = activeTurn.events.filter((ev) => ev.event !== 'answer' && ev.event !== 'text_delta');
          const res = await call(c, copilotThreads.completeCopilotTurn, {
            threadId: activeTurn.threadId,
            turnKey: rawKey,
            status: payload.status,
            intent: payload.intent ?? '',
            resource: payload.resource ?? '',
            resourceRevision: payload.resourceRevision ?? 0,
            assistantContent: payload.assistantContent ?? '',
            querySpecJson: payload.querySpec ? Buffer.from(JSON.stringify(payload.querySpec)) : new Uint8Array(),
            proposalId: payload.proposalId ?? '',
            errorCode: payload.errorCode ?? '',
            errorMessage: payload.errorMessage ?? '',
            sensitivityFlagsJson: payload.sensitivityFlags
              ? Buffer.from(JSON.stringify(payload.sensitivityFlags))
              : new Uint8Array(),
            eventsJson: Buffer.from(JSON.stringify(safeEvents)),
            autoTitle: payload.autoTitle ?? '',
          });
          if (res.thread) {
            activeTurn.thread = toThread(res.thread);
            emitMeasured({ event: 'thread', data: activeTurn.thread });
          }
          persistMs = emitStage('persist', persistStarted, 'ok');
        } catch {
          persistMs = emitStage('persist', persistStarted, 'error', 'PERSIST_FAILED');
          // Thread may have been deleted while generating; do not resurrect deleted content.
        }
      };

      void (async () => {
        try {
          emitMeasured({
            event: 'meta',
            data: { turnKey: rawKey, requestId, sessionId, ...(activeTurn.threadId ? { threadId: activeTurn.threadId } : {}) },
          });
          if (activeTurn.thread) {
            emitMeasured({ event: 'thread', data: activeTurn.thread });
          }

          // M6-04 / M6-05 / M6-08: Rebuild conversation context + grounded summary strictly from Core.
          let priorHistory: HistoryItem[] = [];
          let contextSummary = '';
          if (persistThread && activeTurn.threadId) {
            const ctxStarted = performance.now();
            try {
              const ctxRes = await call(c, copilotThreads.getCopilotContext, {
                threadId: activeTurn.threadId,
                maxMessages: 12,
              });
              priorHistory = (ctxRes.messages ?? []).map((m) => ({
                role: m.role === 'assistant' ? 'assistant' : 'user',
                content: m.content,
                intent: (m.intent as HistoryItem['intent']) || '',
                resource: m.resource || '',
              }));
              contextSummary = (ctxRes.summaryText ?? '').trim();
              contextMs = emitStage('context', ctxStarted, 'ok');
            } catch {
              priorHistory = [];
              contextSummary = '';
              contextMs = emitStage('context', ctxStarted, 'error', 'CONTEXT_FAILED');
            }
          }

          emitMeasured({ event: 'status', data: { step: 'routing', label: '正在结合系统全局信息与上下文理解意图…' } });
          const routeStarted = performance.now();
          let routed: z.infer<typeof aiRouteSchema>;
          const routePayload = {
            question: input.question,
            expected_seq: input.expectedSeq,
            ...(priorHistory.length > 0 ? { history: priorHistory } : {}),
            ...(contextSummary ? { context_summary: contextSummary } : {}),
          };
          try {
            const routeToken = await issueScope(c, 'route');
            const routeBudget = { deadlineMs: Math.max(1000, c.get('deadline') - Date.now()), turnKey: rawKey };
            routed = streamText
              ? await callAiRouteStream(
                  turnAiUrl,
                  `/internal/ai/sessions/${sessionId}/route/stream`,
                  routeToken,
                  requestId,
                  pipelineSignal,
                  routePayload,
                  (delta) => emitMeasured({ event: 'text_delta', data: delta }),
                  routeBudget,
                )
              : await callAiJson(
                  turnAiUrl,
                  `/internal/ai/sessions/${sessionId}/route`,
                  routeToken,
                  requestId,
                  pipelineSignal,
                  aiRouteSchema,
                  routePayload,
                  'POST',
                  routeBudget,
                );
            routeMs = emitStage('route', routeStarted, 'ok');
          } catch (routeErr) {
            const code = activeTurn.controller.signal.aborted
              ? 'CANCELLED'
              : pipelineSignal.aborted
                ? 'DEADLINE_EXCEEDED'
                : mapStreamError(routeErr).code;
            routeMs = emitStage('route', routeStarted, activeTurn.controller.signal.aborted ? 'cancelled' : 'error', code);
            throw routeErr;
          }
          turnIntent = routed.intent;
          turnResource = routed.resource;
          turnRevision = routed.revision;
          activeTurn.session = toSession(routed.session);
          emitMeasured({ event: 'session', data: activeTurn.session });

          if (routed.intent === 'clarify' || routed.intent === 'refuse') {
            emitMeasured({
              event: 'text',
              data: { intent: routed.intent, message: routed.message, resource: routed.resource, revision: routed.revision },
            });
            activeTurn.status = 'done';
            turnOutcome = 'done';
            await persistCompletion({
              status: 'done',
              intent: routed.intent,
              resource: routed.resource,
              resourceRevision: routed.revision,
              assistantContent: routed.message,
              sensitivityFlags: { resource: routed.resource, fields: [], containsSensitiveQuery: false },
              autoTitle: routed.intent === 'refuse' ? '' : input.question,
            });
            emitMeasured({ event: 'done', data: { turnKey: rawKey, status: 'done', session: activeTurn.session, thread: activeTurn.thread ?? null } });
            return;
          }

          if (routed.intent === 'query') {
            emitMeasured({ event: 'status', data: { step: 'querying', label: '正在执行受控只读统计…' } });
            executeStage = 'query';
            const queryStarted = performance.now();
            let answered: z.infer<typeof aiQuerySchema>;
            try {
              const queryToken = await issueScope(c, 'query');
              answered = await callAiJson(
                turnAiUrl,
                `/internal/ai/sessions/${sessionId}/query`,
                queryToken,
                requestId,
                pipelineSignal,
                aiQuerySchema,
                {
                  question: input.question,
                  resource: routed.resource,
                  expected_revision: routed.revision,
                  expected_seq: activeTurn.session.lastSeq,
                  ...(priorHistory.length > 0 ? { history: priorHistory } : {}),
                  ...(contextSummary ? { context_summary: contextSummary } : {}),
                },
                'POST',
                { deadlineMs: Math.max(1000, c.get('deadline') - Date.now()), turnKey: rawKey },
              );
              executeMs = emitStage('query', queryStarted, 'ok');
            } catch (queryErr) {
              const code = activeTurn.controller.signal.aborted
                ? 'CANCELLED'
                : pipelineSignal.aborted
                  ? 'DEADLINE_EXCEEDED'
                  : mapStreamError(queryErr).code;
              executeMs = emitStage('query', queryStarted, activeTurn.controller.signal.aborted ? 'cancelled' : 'error', code);
              throw queryErr;
            }
            if (answered.intent === 'clarify') {
              turnIntent = 'clarify';
              emitMeasured({
                event: 'text',
                data: { intent: 'clarify', message: answered.message, resource: answered.resource, revision: answered.revision },
              });
              activeTurn.status = 'done';
              turnOutcome = 'done';
              await persistCompletion({
                status: 'done',
                intent: 'clarify',
                resource: answered.resource,
                resourceRevision: answered.revision,
                assistantContent: answered.message,
                sensitivityFlags: { resource: answered.resource, fields: [], containsSensitiveQuery: false },
                autoTitle: input.question,
              });
            } else {
              const queriedFields = answered.table.columns
                .map((col) => col.key)
                .filter((k) => /^[a-z][a-z0-9_]{1,62}$/.test(k));
              emitMeasured({
                event: 'text',
                data: { intent: 'query', message: answered.summary, resource: answered.resource, revision: answered.revision },
              });
              emitMeasured({ event: 'answer', data: answered });
              activeTurn.status = 'done';
              turnOutcome = 'done';
              // M6 Section 3.2 #3: persist controlled query spec & timestamp instead of raw rows.
              await persistCompletion({
                status: 'done',
                intent: 'query',
                resource: answered.resource,
                resourceRevision: answered.revision,
                assistantContent: answered.summary,
                querySpec: {
                  resource: answered.resource,
                  revision: answered.revision,
                  question: input.question,
                  visualization: answered.visualization,
                  queriedAt: new Date().toISOString(),
                  sensitiveFields: queriedFields,
                },
                sensitivityFlags: {
                  resource: answered.resource,
                  fields: queriedFields,
                  containsSensitiveQuery: true,
                },
                autoTitle: input.question,
              });
            }
            emitMeasured({ event: 'done', data: { turnKey: rawKey, status: 'done', session: activeTurn.session, thread: activeTurn.thread ?? null } });
            return;
          }

          // routed.intent === 'change'
          emitMeasured({ event: 'status', data: { step: 'generating', label: '正在生成结构变更并送交 Core 隔离预演…' } });
          executeStage = 'generate';
          const genStarted = performance.now();
          let generated: z.infer<typeof aiGenerateSchema>;
          try {
            const genToken = await issueScope(c, 'generate');
            generated = await callAiJson(
              turnAiUrl,
              `/internal/ai/sessions/${sessionId}/generate`,
              genToken,
              requestId,
              pipelineSignal,
              aiGenerateSchema,
              {
                question: input.question,
                resource: routed.resource || input.targetResource,
                base_revision: routed.revision,
                expected_seq: activeTurn.session.lastSeq,
                ...(priorHistory.length > 0 ? { history: priorHistory } : {}),
                ...(contextSummary ? { context_summary: contextSummary } : {}),
              },
              'POST',
              { deadlineMs: Math.max(1000, c.get('deadline') - Date.now()), turnKey: rawKey },
            );
            executeMs = emitStage('generate', genStarted, 'ok');
          } catch (genErr) {
            const code = activeTurn.controller.signal.aborted
              ? 'CANCELLED'
              : pipelineSignal.aborted
                ? 'DEADLINE_EXCEEDED'
                : mapStreamError(genErr).code;
            executeMs = emitStage('generate', genStarted, activeTurn.controller.signal.aborted ? 'cancelled' : 'error', code);
            throw genErr;
          }
          if (generated.intent === 'clarify') {
            turnIntent = 'clarify';
            emitMeasured({
              event: 'text',
              data: { intent: 'clarify', message: generated.message, resource: routed.resource, revision: routed.revision },
            });
            activeTurn.status = 'done';
            turnOutcome = 'done';
            await persistCompletion({
              status: 'done',
              intent: 'clarify',
              resource: routed.resource,
              resourceRevision: routed.revision,
              assistantContent: generated.message,
              sensitivityFlags: { resource: routed.resource, fields: [], containsSensitiveQuery: false },
              autoTitle: input.question,
            });
            emitMeasured({ event: 'done', data: { turnKey: rawKey, status: 'done', session: activeTurn.session, thread: activeTurn.thread ?? null } });
            return;
          }

          activeTurn.proposalId = generated.proposal_id;
          emitMeasured({ event: 'status', data: { step: 'loading_proposal', label: '正在从 Core 读取可信审批计划…' } });
          // ADR-008: always fetch the authoritative proposal with the human BFF session.
          // Never trust model-authored SQL/diff text and never auto-approve from SSE.
          const fetchStarted = performance.now();
          let trusted: ChangeProposalType;
          try {
            const fetched = await call(c, proposals.getProposal, { proposalId: generated.proposal_id });
            if (!fetched.proposal) {
              throw new ApiError(502, 'MISSING_PROPOSAL', '未能从 Core 读取提案摘要');
            }
            trusted = ChangeProposalSchema.parse(decodeJson(fetched.proposal.proposalJson));
            proposalFetchMs = emitStage('proposal_fetch', fetchStarted, 'ok');
          } catch (fetchErr) {
            proposalFetchMs = emitStage('proposal_fetch', fetchStarted, 'error', mapStreamError(fetchErr).code);
            throw fetchErr;
          }
          turnResource = trusted.resource;
          turnRevision = trusted.baseRevision;
          activeTurn.proposal = trusted;
          emitMeasured({
            event: 'text',
            data: { intent: 'change', message: generated.message, resource: trusted.resource, revision: trusted.baseRevision },
          });
          emitMeasured({ event: 'proposal', data: trusted });
          activeTurn.status = 'done';
          turnOutcome = 'done';
          await persistCompletion({
            status: 'done',
            intent: 'change',
            resource: trusted.resource,
            resourceRevision: trusted.baseRevision,
            assistantContent: `${generated.message}（${trusted.impact}）`,
            proposalId: trusted.proposalId,
            sensitivityFlags: { resource: trusted.resource, fields: [], containsSensitiveQuery: false },
            autoTitle: input.question,
          });
          emitMeasured({ event: 'done', data: { turnKey: rawKey, status: 'done', session: activeTurn.session, thread: activeTurn.thread ?? null } });
        } catch (err) {
          if (activeTurn.controller.signal.aborted) {
            activeTurn.status = 'cancelled';
            turnOutcome = 'cancelled';
            turnErrorCode = 'CANCELLED';
            emitMeasured({
              event: 'error',
              data: { code: 'CANCELLED', message: '请求已取消', retryable: false, proposalId: activeTurn.proposalId },
            });
            await persistCompletion({
              status: 'cancelled',
              errorCode: 'CANCELLED',
              errorMessage: '请求已取消',
              proposalId: activeTurn.proposalId,
            });
            emitMeasured({ event: 'done', data: { turnKey: rawKey, status: 'cancelled', session: activeTurn.session, thread: activeTurn.thread ?? null } });
            return;
          }
          const mapped = pipelineSignal.aborted
            ? { code: 'DEADLINE_EXCEEDED', message: '请求超时，请查询本次结果', retryable: true }
            : mapStreamError(err);
          activeTurn.status = 'error';
          turnOutcome = pipelineSignal.aborted ? 'timeout' : 'error';
          turnErrorCode = mapped.code;
          emitMeasured({
            event: 'error',
            data: { ...mapped, ...(activeTurn.proposalId ? { proposalId: activeTurn.proposalId } : {}) },
          });
          await persistCompletion({
            status: 'error',
            errorCode: mapped.code,
            errorMessage: mapped.message,
            proposalId: activeTurn.proposalId,
          });
          emitMeasured({ event: 'done', data: { turnKey: rawKey, status: 'error', session: activeTurn.session, thread: activeTurn.thread ?? null } });
        } finally {
          emitBffTrace('bff_turn', {
            request_id: requestId,
            turn_key: rawKey,
            ai_lane: aiLane,
            session_id: sessionId,
            thread_id: activeTurn.threadId ?? '',
            intent: turnIntent,
            resource: turnResource,
            revision: turnRevision,
            proposal_id: activeTurn.proposalId ?? '',
            outcome: turnOutcome,
            error_code: turnErrorCode,
            context_ms: contextMs,
            route_ms: routeMs,
            execute_stage: executeStage,
            execute_ms: executeMs,
            proposal_fetch_ms: proposalFetchMs,
            persist_ms: persistMs,
            first_meaningful_sse_ms: firstMeaningfulSseMs,
            first_meaningful_event: firstMeaningfulEvent,
            total_ms: roundMs(performance.now() - turnStarted),
          });
        }
      })();
    }

    let listener: ((item: SseEvent) => void) | undefined;
    const onClientAbort = () => {
      if (listener) activeTurn.listeners.delete(listener);
      // Release upstream resources when the sole active subscriber disconnects while still running.
      if (activeTurn.status === 'running' && activeTurn.listeners.size === 0) {
        activeTurn.controller.abort();
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const past of activeTurn.events) {
          controller.enqueue(formatSse(past));
        }
        if (activeTurn.status !== 'running') {
          controller.close();
          return;
        }
        listener = (item: SseEvent) => {
          try {
            controller.enqueue(formatSse(item));
            if (item.event === 'done') {
              activeTurn.listeners.delete(listener!);
              clientSignal.removeEventListener('abort', onClientAbort);
              controller.close();
            }
          } catch {
            activeTurn.listeners.delete(listener!);
          }
        };
        activeTurn.listeners.add(listener);
        clientSignal.addEventListener('abort', onClientAbort, { once: true });
      },
      cancel() {
        clientSignal.removeEventListener('abort', onClientAbort);
        onClientAbort();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        'X-Accel-Buffering': 'no',
        'X-Request-Id': requestId,
        Vary: 'Origin',
      },
    });
  });
}
