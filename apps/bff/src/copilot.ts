import { ChangeProposalSchema, SafeIdentifierSchema, type ChangeProposalType } from '@forma-ai/schema';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import {
  AuthServiceService as auth,
  ProposalServiceService as proposals,
} from './gen/forma/v1/core.js';
import { ApiError, body, call, decodeJson, type Env, invalid, parse } from './http.js';

const sessionIdSchema = z.string().uuid();
const turnKeySchema = z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);
const sessionPath = z.object({ sessionId: sessionIdSchema }).strict();
const turnPath = z.object({ sessionId: sessionIdSchema, turnKey: turnKeySchema }).strict();
const emptyBody = z.object({}).strict();

const messageBody = z.object({
  question: z.string().trim().min(1).max(2000),
  expectedSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  targetResource: SafeIdentifierSchema.or(z.literal('')).optional().default(''),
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
  event: 'meta' | 'status' | 'session' | 'text' | 'answer' | 'proposal' | 'error' | 'done';
  data: unknown;
};

type TurnRecord = {
  turnKey: string;
  userId: string;
  sessionId: string;
  fingerprint: string;
  status: 'running' | 'done' | 'cancelled' | 'error';
  createdAt: number;
  events: SseEvent[];
  session?: CopilotSessionSummary;
  proposalId?: string;
  proposal?: ChangeProposalType;
  controller: AbortController;
  listeners: Set<(event: SseEvent) => void>;
};

const MAX_TURNS = 256;
const TURN_TTL_MS = 15 * 60_000;
const encoder = new TextEncoder();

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
    switch (response.status) {
      case 401:
        throw new ApiError(401, 'UNAUTHENTICATED', '会话已失效，请重新登录');
      case 403:
        throw new ApiError(403, 'PERMISSION_DENIED', '没有执行该请求的权限');
      case 404:
        throw new ApiError(404, 'NOT_FOUND', '会话或目标资源不存在');
      case 409:
        throw new ApiError(409, 'ABORTED', '会话或资源版本已变化，请刷新后再试');
      case 422:
      case 400:
        throw new ApiError(422, 'INVALID_ARGUMENT', '输入参数不符合要求');
      case 504:
        throw new ApiError(504, 'DEADLINE_EXCEEDED', '请求超时，请稍后查询结果', '', true);
      default:
        throw new ApiError(503, 'AI_UNAVAILABLE', 'AI 不可用，请检查模型配置或稍后重试', '', true);
    }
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

export function registerCopilot(app: Hono<Env>, aiUrl: string, timeoutMs: number) {
  const turns = new Map<string, TurnRecord>();
  const sseTimeout = timeoutMs < 30_000 ? timeoutMs : 65_000;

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
      throw new ApiError(404, 'NOT_FOUND', '未找到该轮对话记录');
    }
    let proposal = turn.proposal;
    if (turn.proposalId) {
      try {
        const latest = await call(c, proposals.getProposal, { proposalId: turn.proposalId });
        if (latest.proposal) {
          proposal = ChangeProposalSchema.parse(decodeJson(latest.proposal.proposalJson));
          turn.proposal = proposal;
        }
      } catch {
        // Return the last verified proposal snapshot if Core is transiently unavailable.
      }
    }
    return c.json({
      turnKey: turn.turnKey,
      sessionId: turn.sessionId,
      status: turn.status,
      session: turn.session ?? null,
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
    const fingerprint = JSON.stringify([input.question, input.expectedSeq, input.targetResource]);
    let turn = turns.get(key);
    let started = false;

    if (turn) {
      if (turn.fingerprint !== fingerprint) {
        throw new ApiError(409, 'ALREADY_EXISTS', '重复的请求幂等键对应了不同的对话内容');
      }
    } else {
      const controller = new AbortController();
      turn = {
        turnKey: rawKey,
        userId,
        sessionId,
        fingerprint,
        status: 'running',
        createdAt: Date.now(),
        events: [],
        controller,
        listeners: new Set(),
      };
      turns.set(key, turn);
      started = true;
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

      void (async () => {
        emit(activeTurn, { event: 'meta', data: { turnKey: rawKey, requestId, sessionId } });
        try {
          emit(activeTurn, { event: 'status', data: { step: 'routing', label: '正在识别意图与授权目录…' } });
          const routeToken = await issueScope(c, 'route');
          const routed = await callAiJson(
            aiUrl,
            `/internal/ai/sessions/${sessionId}/route`,
            routeToken,
            requestId,
            pipelineSignal,
            aiRouteSchema,
            { question: input.question, expected_seq: input.expectedSeq },
          );
          activeTurn.session = toSession(routed.session);
          emit(activeTurn, { event: 'session', data: activeTurn.session });

          if (routed.intent === 'clarify' || routed.intent === 'refuse') {
            emit(activeTurn, {
              event: 'text',
              data: { intent: routed.intent, message: routed.message, resource: routed.resource, revision: routed.revision },
            });
            activeTurn.status = 'done';
            emit(activeTurn, { event: 'done', data: { turnKey: rawKey, status: 'done', session: activeTurn.session } });
            return;
          }

          if (routed.intent === 'query') {
            emit(activeTurn, { event: 'status', data: { step: 'querying', label: '正在执行受控只读统计…' } });
            const queryToken = await issueScope(c, 'query');
            const answered = await callAiJson(
              aiUrl,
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
              },
            );
            if (answered.intent === 'clarify') {
              emit(activeTurn, {
                event: 'text',
                data: { intent: 'clarify', message: answered.message, resource: answered.resource, revision: answered.revision },
              });
            } else {
              emit(activeTurn, {
                event: 'text',
                data: { intent: 'query', message: answered.summary, resource: answered.resource, revision: answered.revision },
              });
              emit(activeTurn, { event: 'answer', data: answered });
            }
            activeTurn.status = 'done';
            emit(activeTurn, { event: 'done', data: { turnKey: rawKey, status: 'done', session: activeTurn.session } });
            return;
          }

          // routed.intent === 'change'
          emit(activeTurn, { event: 'status', data: { step: 'generating', label: '正在生成结构变更并送交 Core 隔离预演…' } });
          const genToken = await issueScope(c, 'generate');
          const generated = await callAiJson(
            aiUrl,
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
            },
          );
          if (generated.intent === 'clarify') {
            emit(activeTurn, {
              event: 'text',
              data: { intent: 'clarify', message: generated.message, resource: routed.resource, revision: routed.revision },
            });
            activeTurn.status = 'done';
            emit(activeTurn, { event: 'done', data: { turnKey: rawKey, status: 'done', session: activeTurn.session } });
            return;
          }

          activeTurn.proposalId = generated.proposal_id;
          emit(activeTurn, { event: 'status', data: { step: 'loading_proposal', label: '正在从 Core 读取可信审批计划…' } });
          // ADR-008: always fetch the authoritative proposal with the human BFF session.
          // Never trust model-authored SQL/diff text and never auto-approve from SSE.
          const fetched = await call(c, proposals.getProposal, { proposalId: generated.proposal_id });
          if (!fetched.proposal) {
            throw new ApiError(502, 'MISSING_PROPOSAL', '未能从 Core 读取提案摘要');
          }
          const trusted = ChangeProposalSchema.parse(decodeJson(fetched.proposal.proposalJson));
          activeTurn.proposal = trusted;
          emit(activeTurn, {
            event: 'text',
            data: { intent: 'change', message: generated.message, resource: trusted.resource, revision: trusted.baseRevision },
          });
          emit(activeTurn, { event: 'proposal', data: trusted });
          activeTurn.status = 'done';
          emit(activeTurn, { event: 'done', data: { turnKey: rawKey, status: 'done', session: activeTurn.session } });
        } catch (err) {
          if (activeTurn.controller.signal.aborted) {
            activeTurn.status = 'cancelled';
            emit(activeTurn, {
              event: 'error',
              data: { code: 'CANCELLED', message: '请求已取消', retryable: false, proposalId: activeTurn.proposalId },
            });
            emit(activeTurn, { event: 'done', data: { turnKey: rawKey, status: 'cancelled', session: activeTurn.session } });
            return;
          }
          const mapped = pipelineSignal.aborted
            ? { code: 'DEADLINE_EXCEEDED', message: '请求超时，请查询本次结果', retryable: true }
            : mapStreamError(err);
          activeTurn.status = 'error';
          emit(activeTurn, {
            event: 'error',
            data: { ...mapped, ...(activeTurn.proposalId ? { proposalId: activeTurn.proposalId } : {}) },
          });
          emit(activeTurn, { event: 'done', data: { turnKey: rawKey, status: 'error', session: activeTurn.session } });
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
