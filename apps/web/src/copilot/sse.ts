import {
  ChangeProposalSchema,
  CopilotThreadSchema,
  CopilotTurnSchema,
  type ChangeProposalType,
  type CopilotThread,
  type CopilotTurn,
} from '@forma-ai/schema';
import { z } from 'zod';

export type { CopilotThread, CopilotTurn };
export { CopilotThreadSchema, CopilotTurnSchema };

export const copilotThreadTurnSchema = CopilotTurnSchema.extend({
  proposal: ChangeProposalSchema.nullable().optional(),
});
export type CopilotThreadTurn = z.infer<typeof copilotThreadTurnSchema>;

export const copilotSessionSchema = z.object({
  sessionId: z.string().uuid(),
  status: z.enum(['open', 'closed']),
  expiresAt: z.string().min(1),
  lastSeq: z.number().int().min(0),
  lastResource: z.string(),
});
export type CopilotSession = z.infer<typeof copilotSessionSchema>;

const queryColumnSchema = z.object({
  key: z.string(),
  label: z.string(),
  type: z.string(),
});

export const copilotAnswerSchema = z.object({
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
});
export type CopilotAnswer = z.infer<typeof copilotAnswerSchema>;

const metaSchema = z.object({
  turnKey: z.string(),
  requestId: z.string(),
  sessionId: z.string(),
  threadId: z.string().optional(),
});
const statusSchema = z.object({ step: z.string(), label: z.string() });
const textDeltaSchema = z.object({ seq: z.number().int().min(1), delta: z.string() });
const textSchema = z.object({
  intent: z.enum(['query', 'change', 'clarify', 'refuse']),
  message: z.string(),
  resource: z.string().optional(),
  revision: z.number().int().optional(),
});
const errorSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
  proposalId: z.string().optional(),
});
const doneSchema = z.object({
  turnKey: z.string(),
  status: z.enum(['done', 'cancelled', 'error']),
  session: copilotSessionSchema.optional().nullable(),
  thread: CopilotThreadSchema.optional().nullable(),
});

export type CopilotEvent =
  | { event: 'meta'; data: z.infer<typeof metaSchema> }
  | { event: 'status'; data: z.infer<typeof statusSchema> }
  | { event: 'session'; data: CopilotSession }
  | { event: 'thread'; data: CopilotThread }
  | { event: 'text_delta'; data: z.infer<typeof textDeltaSchema> }
  | { event: 'text'; data: z.infer<typeof textSchema> }
  | { event: 'answer'; data: CopilotAnswer }
  | { event: 'proposal'; data: ChangeProposalType }
  | { event: 'error'; data: z.infer<typeof errorSchema> }
  | { event: 'done'; data: z.infer<typeof doneSchema> };

export function parseCopilotEvent(event: string, raw: unknown): CopilotEvent | null {
  switch (event) {
    case 'meta': {
      const p = metaSchema.safeParse(raw);
      return p.success ? { event: 'meta', data: p.data } : null;
    }
    case 'status': {
      const p = statusSchema.safeParse(raw);
      return p.success ? { event: 'status', data: p.data } : null;
    }
    case 'session': {
      const p = copilotSessionSchema.safeParse(raw);
      return p.success ? { event: 'session', data: p.data } : null;
    }
    case 'thread': {
      const p = CopilotThreadSchema.safeParse(raw);
      return p.success ? { event: 'thread', data: p.data } : null;
    }
    case 'text_delta': {
      const p = textDeltaSchema.safeParse(raw);
      return p.success ? { event: 'text_delta', data: p.data } : null;
    }
    case 'text': {
      const p = textSchema.safeParse(raw);
      return p.success ? { event: 'text', data: p.data } : null;
    }
    case 'answer': {
      const p = copilotAnswerSchema.safeParse(raw);
      return p.success ? { event: 'answer', data: p.data } : null;
    }
    case 'proposal': {
      const p = ChangeProposalSchema.safeParse(raw);
      return p.success ? { event: 'proposal', data: p.data } : null;
    }
    case 'error': {
      const p = errorSchema.safeParse(raw);
      return p.success ? { event: 'error', data: p.data } : null;
    }
    case 'done': {
      const p = doneSchema.safeParse(raw);
      return p.success ? { event: 'done', data: p.data } : null;
    }
    default:
      return null;
  }
}

export async function consumeSse(
  body: ReadableStream<Uint8Array>,
  onEvent: (item: CopilotEvent) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let sawDone = false;

  const dispatchBlock = (block: string) => {
    let eventName = 'message';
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
    if (!dataLines.length) return;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }
    const ev = parseCopilotEvent(eventName, parsedJson);
    if (!ev) return;
    if (ev.event === 'done') sawDone = true;
    onEvent(ev);
  };

  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? '';
      for (const block of parts) {
        if (block.trim()) dispatchBlock(block);
      }
    }
    buffer += decoder.decode();
    if (!signal?.aborted && buffer.trim()) {
      dispatchBlock(buffer);
    }
    return sawDone;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}
