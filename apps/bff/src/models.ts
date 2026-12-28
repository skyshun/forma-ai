import type { Hono } from 'hono';
import { z } from 'zod';
import {
  AuthServiceService as auth,
  ModelRoutingMode,
  ModelServiceService as models,
  type ModelRoutingPolicy,
} from './gen/forma/v1/core.js';
import { ApiError, body, call, type Env, parse } from './http.js';
import { type AiUpstreamRouter, createAiUpstreamRouter } from './canary.js';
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
const optionalId = id.or(z.literal('')).default('');
const routingModeSchema = z.enum(['default_only', 'task_role', 'weighted_pool']);
const routingPolicyInput = z.object({
  mode: routingModeSchema,
  routeModelId: optionalId,
  queryModelId: optionalId,
  generateModelId: optionalId,
  repairModelId: optionalId,
  pool: z.array(z.object({
    modelConfigId: id,
    weight: z.number().int().min(1).max(100),
  }).strict()).max(8).default([]),
  allowCrossProvider: z.boolean().default(false),
  version: z.number().int().min(0).max(2_147_483_647),
}).strict();
const empty = z.object({}).strict();
const connected = z.object({ ok: z.literal(true) });
const aiHealthGatewaySchema = z.object({
  model_gateway: z.enum(['python', 'go']).optional(),
});

export type GatewayRuntimeStatus = {
  primaryGateway: 'python' | 'go' | 'unknown';
  canaryEnabled: boolean;
  canaryPercent: number;
  canaryAllowlistCount: number;
  effectiveScope: 'go_full' | 'go_canary' | 'python_only' | 'unknown';
};

async function probePrimaryGatewayRuntime(aiRouter: AiUpstreamRouter): Promise<GatewayRuntimeStatus> {
  const canaryEnabled = aiRouter.hasCanary;
  const canaryPercent = aiRouter.canaryPercent;
  const canaryAllowlistCount = aiRouter.canaryAllowlistCount;
  let primaryGateway: 'python' | 'go' | 'unknown' = 'unknown';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const resp = await fetch(new URL('/healthz', aiRouter.primaryUrl), {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
      });
      if (resp.ok) {
        const parsed = aiHealthGatewaySchema.safeParse(await resp.json());
        if (parsed.success && parsed.data.model_gateway) {
          primaryGateway = parsed.data.model_gateway;
        }
      } else {
        await resp.body?.cancel();
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    primaryGateway = 'unknown';
  }
  const effectiveScope: GatewayRuntimeStatus['effectiveScope'] =
    primaryGateway === 'go'
      ? 'go_full'
      : primaryGateway === 'python'
        ? (canaryEnabled ? 'go_canary' : 'python_only')
        : (canaryEnabled ? 'go_canary' : 'unknown');
  return { primaryGateway, canaryEnabled, canaryPercent, canaryAllowlistCount, effectiveScope };
}

function modeFromProto(mode: ModelRoutingMode): z.infer<typeof routingModeSchema> {
  if (mode === ModelRoutingMode.MODEL_ROUTING_MODE_TASK_ROLE) return 'task_role';
  if (mode === ModelRoutingMode.MODEL_ROUTING_MODE_WEIGHTED_POOL) return 'weighted_pool';
  return 'default_only';
}

function modeToProto(mode: z.infer<typeof routingModeSchema>): ModelRoutingMode {
  if (mode === 'task_role') return ModelRoutingMode.MODEL_ROUTING_MODE_TASK_ROLE;
  if (mode === 'weighted_pool') return ModelRoutingMode.MODEL_ROUTING_MODE_WEIGHTED_POOL;
  return ModelRoutingMode.MODEL_ROUTING_MODE_DEFAULT_ONLY;
}

function serializePolicy(policy?: ModelRoutingPolicy) {
  return {
    mode: modeFromProto(policy?.mode ?? ModelRoutingMode.MODEL_ROUTING_MODE_DEFAULT_ONLY),
    routeModelId: policy?.routeModelId ?? '',
    queryModelId: policy?.queryModelId ?? '',
    generateModelId: policy?.generateModelId ?? '',
    repairModelId: policy?.repairModelId ?? '',
    pool: (policy?.pool ?? []).map(item => ({
      modelConfigId: item.modelConfigId,
      weight: item.weight,
    })),
    allowCrossProvider: Boolean(policy?.allowCrossProvider),
    version: policy?.version ?? 0,
  };
}

export function registerModels(app: Hono<Env>, aiUpstream: string | AiUpstreamRouter) {
  const aiRouter = typeof aiUpstream === 'string' ? createAiUpstreamRouter(aiUpstream) : aiUpstream;
  app.get('/api/models', async (c) => c.json(await call(c, models.listModels, {})));

  app.get('/api/models/routing-policy', async (c) => {
    const [res, runtime] = await Promise.all([
      call(c, models.getModelRoutingPolicy, {}),
      probePrimaryGatewayRuntime(aiRouter),
    ]);
    return c.json({ policy: serializePolicy(res.policy), runtime });
  });

  app.put('/api/models/routing-policy', async (c) => {
    const input = parse(routingPolicyInput, await body(c));
    const res = await call(c, models.saveModelRoutingPolicy, {
      policy: {
        mode: modeToProto(input.mode),
        routeModelId: input.routeModelId,
        queryModelId: input.queryModelId,
        generateModelId: input.generateModelId,
        repairModelId: input.repairModelId,
        pool: input.pool,
        allowCrossProvider: input.allowCrossProvider,
        version: input.version,
      },
    });
    const runtime = await probePrimaryGatewayRuntime(aiRouter);
    return c.json({ policy: serializePolicy(res.policy), runtime });
  });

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
    let aiLane: 'primary' | 'canary' = 'primary';
    try {
      let targetAiUrl = aiRouter.primaryUrl;
      if (aiRouter.hasCanary) {
        const verified = await call(c, auth.verifyToken, { accessToken: c.get('token') });
        if (!verified.valid || !verified.userId) {
          throw new ApiError(401, 'UNAUTHENTICATED', '请先登录');
        }
        const resolvedTarget = aiRouter.resolve(verified.userId);
        targetAiUrl = resolvedTarget.url;
        aiLane = resolvedTarget.lane;
      }
      const delStart = performance.now();
      const { accessToken } = await call(c, auth.issueDelegation, {
        scope: 'model_test', resource: '', actionId: '', expectedRevision: 0, filterHash: '',
      });
      delegationMs = roundMs(performance.now() - delStart);
      // Only the dedicated delegation may cross the BFF-to-AI boundary.
      const aiStart = performance.now();
      try {
        const response = await fetch(new URL('/internal/ai/models/' + modelId + '/test', targetAiUrl), {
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
        ai_lane: aiLane,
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
