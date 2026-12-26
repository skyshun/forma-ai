import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CompleteRequest,
  CompleteResponse,
  ModelErrorCode,
  ModelFinishReason,
  ModelGatewayServiceService,
  ModelMessageRole,
  ModelResponseFormat,
  ModelStreamTerminalStatus,
  ModelTaskType,
  ModelUsageStatus,
  ProbeModelRequest,
  ProbeModelResponse,
  StreamCompleteRequest,
  StreamCompleteResponse,
} from '../src/gen/forma/v1/core.js';

const FORBIDDEN = ['apikey', 'api_key', 'secret', 'password', 'ciphertext', 'authorization', 'accesstoken', 'credential'];

function assertNoCredentialKeys(obj: unknown, path = 'root'): void {
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const lk = k.toLowerCase();
    for (const bad of FORBIDDEN) {
      assert.ok(!lk.includes(bad), `Forbidden credential key ${path}.${k}`);
    }
    assertNoCredentialKeys(v, `${path}.${k}`);
  }
}

test('M7-05 TS generated ModelGatewayService contract exposes Complete, StreamComplete, ProbeModel with zero API keys', () => {
  assert.deepEqual(Object.keys(ModelGatewayServiceService).sort(), ['complete', 'probeModel', 'streamComplete']);
  assert.equal(ModelGatewayServiceService.streamComplete.responseStream, true);
  assert.equal(ModelGatewayServiceService.complete.responseStream, false);
  assert.equal(ModelGatewayServiceService.probeModel.responseStream, false);

  const req = CompleteRequest.fromPartial({
    taskType: ModelTaskType.MODEL_TASK_TYPE_ROUTE,
    messages: [{ role: ModelMessageRole.MODEL_MESSAGE_ROLE_USER, content: '查看客户总数' }],
    responseFormat: ModelResponseFormat.MODEL_RESPONSE_FORMAT_JSON_OBJECT,
    maxOutputTokens: 512,
    correlation: { requestId: 'req-ts-1', stage: 'route', attemptBudgetRemaining: 2, deadlineMs: 12000 },
  });
  const reqDecoded = CompleteRequest.decode(CompleteRequest.encode(req).finish());
  assert.equal(reqDecoded.taskType, ModelTaskType.MODEL_TASK_TYPE_ROUTE);
  assert.equal(reqDecoded.correlation?.requestId, 'req-ts-1');

  const resp = CompleteResponse.fromPartial({
    text: '{"intent":"query","resource":"customers"}',
    finishReason: ModelFinishReason.MODEL_FINISH_REASON_STOP,
    usage: { status: ModelUsageStatus.MODEL_USAGE_STATUS_UNKNOWN },
    meta: { configId: '11111111-1111-4111-8111-111111111111', configVersion: 3, modelId: 'gpt-4o-mini', protocol: 'chat_completions', attemptsUsed: 1 },
  });
  const respDecoded = CompleteResponse.decode(CompleteResponse.encode(resp).finish());
  assert.equal(respDecoded.usage?.status, ModelUsageStatus.MODEL_USAGE_STATUS_UNKNOWN);
  assert.equal(respDecoded.meta?.configVersion, 3);

  const streamReq = StreamCompleteRequest.fromPartial({
    taskType: ModelTaskType.MODEL_TASK_TYPE_ROUTE,
    messages: [{ role: ModelMessageRole.MODEL_MESSAGE_ROLE_USER, content: '你好' }],
    responseFormat: ModelResponseFormat.MODEL_RESPONSE_FORMAT_TEXT,
    emitTextDeltas: true,
  });
  assert.equal(StreamCompleteRequest.decode(StreamCompleteRequest.encode(streamReq).finish()).emitTextDeltas, true);

  const streamEv = StreamCompleteResponse.fromPartial({
    seq: '1',
    terminal: {
      status: ModelStreamTerminalStatus.MODEL_STREAM_TERMINAL_STATUS_CANCELLED,
      finishReason: ModelFinishReason.MODEL_FINISH_REASON_CANCELLED,
      usage: { status: ModelUsageStatus.MODEL_USAGE_STATUS_UNKNOWN },
      error: { code: ModelErrorCode.MODEL_ERROR_CODE_CANCELLED, message: 'model request cancelled', retryable: false },
    },
  });
  const streamDecoded = StreamCompleteResponse.decode(StreamCompleteResponse.encode(streamEv).finish());
  assert.equal(streamDecoded.seq, '1');
  assert.equal(streamDecoded.terminal?.status, ModelStreamTerminalStatus.MODEL_STREAM_TERMINAL_STATUS_CANCELLED);

  const probeReq = ProbeModelRequest.fromPartial({ modelConfigId: '11111111-1111-4111-8111-111111111111' });
  const probeResp = ProbeModelResponse.fromPartial({
    reachable: true,
    meta: { configId: '11111111-1111-4111-8111-111111111111', configVersion: 1, modelId: 'stub', protocol: 'chat_completions', attemptsUsed: 1 },
    usage: { status: ModelUsageStatus.MODEL_USAGE_STATUS_KNOWN, promptTokens: 4, completionTokens: 2, totalTokens: 6 },
  });
  assert.equal(ProbeModelRequest.decode(ProbeModelRequest.encode(probeReq).finish()).modelConfigId, '11111111-1111-4111-8111-111111111111');
  assert.equal(ProbeModelResponse.decode(ProbeModelResponse.encode(probeResp).finish()).reachable, true);

  assertNoCredentialKeys(CompleteRequest.create());
  assertNoCredentialKeys(CompleteResponse.create());
  assertNoCredentialKeys(StreamCompleteRequest.create());
  assertNoCredentialKeys(StreamCompleteResponse.create());
  assertNoCredentialKeys(ProbeModelRequest.create());
  assertNoCredentialKeys(ProbeModelResponse.create());
});
