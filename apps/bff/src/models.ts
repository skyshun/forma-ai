import type { Hono } from 'hono';
import { z } from 'zod';
import { AuthServiceService as auth, ModelServiceService as models } from './gen/forma/v1/core.js';
import { ApiError, body, call, type Env, parse } from './http.js';
import { emitBffTrace, roundMs } from './telemetry.js';

const id = z.string().uuid();
const version = z.number().int().min(1).max(2_147_483_647);
const apiKey = z.string().min(1).max(512).regex(/^[!-~]+$/);
const create = z.object({
  name: z.string().trim().min(1).max(80),
  baseUrl: z.string().trim().max(512).url(),
  modelId: z.string().trim().min(1).max(128),
  apiKey,
  timeoutSeconds: z.number().int().min(1).max(120),
  maxRetries: z.number().int().min(0).max(3),
  enabled: z.boolean(),
}).strict();
const edit = create.extend({ version, apiKey: apiKey.or(z.literal('')).default('') });
const select = z.object({ id: id.or(z.literal('')) }).strict();
const remove = z.object({ version }).strict();
const empty = z.object({}).strict();
const connected = z.object({ ok: z.literal(true) });

export function registerModels(app: Hono<Env>, aiUrl: string) {
  app.get('/api/models', async (c) => c.json(await call(c, models.listModels, {})));

  app.post('/api/models', async (c) => {
    const input = parse(create, await body(c));
    return c.json(await call(c, models.saveModel, { ...input, id: '', version: 0 }));
  });

  app.patch('/api/models/:id', async (c) => {
    const modelId = parse(id, c.req.param('id'));
    const input = parse(edit, await body(c));
    return c.json(await call(c, models.saveModel, { ...input, id: modelId }));
  });

  app.post('/api/models/default', async (c) => {
    await call(c, models.setDefaultModel, parse(select, await body(c)));
    return c.json({ ok: true });
  });

  app.delete('/api/models/:id', async (c) => {
    const modelId = parse(id, c.req.param('id'));
    const input = parse(remove, await body(c));
    await call(c, models.deleteModel, { ...input, id: modelId });
    return c.json({ ok: true });
  });

  app.post('/api/models/:id/test', async (c) => {
    const modelId = parse(id, c.req.param('id'));
    parse(empty, await body(c));
    const started = performance.now();
    const requestId = c.get('requestId');
    let delegationMs: number | null = null;
    let aiCallMs: number | null = null;
    let httpStatus: number | null = null;
    let outcome: 'ok' | 'error' | 'cancelled' = 'error';
    let errorCode = 'AI_UNAVAILABLE';
    try {
      const delStart = performance.now();
      const { accessToken } = await call(c, auth.issueDelegation, {
        scope: 'model_test', resource: '', actionId: '', expectedRevision: 0, filterHash: '',
      });
      delegationMs = roundMs(performance.now() - delStart);
      // Only the dedicated delegation may cross the BFF-to-AI boundary.
      const aiStart = performance.now();
      try {
        const response = await fetch(new URL('/internal/ai/models/' + modelId + '/test', aiUrl), {
          method: 'POST', redirect: 'error', signal: c.get('signal'),
          headers: { authorization: 'Bearer ' + accessToken, 'x-request-id': requestId },
        });
        httpStatus = response.status;
        if (response.status !== 200) {
          await response.body?.cancel();
          errorCode = `AI_HTTP_${response.status}`;
        } else if (connected.safeParse(await response.json()).success) {
          aiCallMs = roundMs(performance.now() - aiStart);
          outcome = 'ok';
          errorCode = '';
          return c.json({ ok: true });
        } else {
          errorCode = 'INVALID_AI_RESPONSE';
        }
      } catch {
        // Transport errors and provider details may contain credentials.
        if (c.get('signal').aborted) {
          outcome = 'cancelled';
          errorCode = 'CANCELLED';
        } else {
          errorCode = 'AI_TRANSPORT_ERROR';
        }
      } finally {
        if (aiCallMs === null) {
          aiCallMs = roundMs(performance.now() - aiStart);
        }
      }
      throw new ApiError(503, 'AI_UNAVAILABLE', 'AI 不可用，请检查模型配置或稍后重试');
    } catch (err) {
      if (err instanceof ApiError && outcome === 'error' && !errorCode) {
        errorCode = err.code;
      }
      throw err;
    } finally {
      emitBffTrace('bff_model_test', {
        request_id: requestId,
        config_id: modelId,
        delegation_ms: delegationMs,
        ai_call_ms: aiCallMs,
        total_ms: roundMs(performance.now() - started),
        http_status: httpStatus,
        outcome,
        error_code: errorCode,
      });
    }
  });
}
