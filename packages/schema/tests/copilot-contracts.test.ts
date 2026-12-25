import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CopilotRetentionPolicySchema,
  CopilotThreadSchema,
  CopilotTurnSchema,
  UpdateCopilotThreadInput,
} from '../src/index.js';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-12-25T10:00:00.000Z';

test('M6-01 CopilotThreadSchema accepts valid thread and rejects unknown keys', () => {
  const parsed = CopilotThreadSchema.parse({
    threadId: UUID_A,
    title: '客户表导出按钮',
    titleSource: 'auto',
    status: 'active',
    pinned: false,
    expiresAt: NOW,
    lastActiveAt: NOW,
    lastResource: 'customers',
    currentSessionId: UUID_B,
    version: 1,
    messageCount: 2,
    createdAt: NOW,
    updatedAt: NOW,
  });
  assert.equal(parsed.redacted, false);

  assert.throws(() =>
    CopilotThreadSchema.parse({
      threadId: UUID_A,
      title: 'x',
      titleSource: 'auto',
      status: 'active',
      pinned: false,
      expiresAt: NOW,
      lastActiveAt: NOW,
      lastResource: '',
      version: 1,
      messageCount: 0,
      createdAt: NOW,
      updatedAt: NOW,
      ownerId: 'spoofed',
    }),
  );
});

test('M6-01 CopilotTurnSchema enforces stable turnKey and structured querySpec', () => {
  const parsed = CopilotTurnSchema.parse({
    turnId: UUID_A,
    threadId: UUID_B,
    seq: 1,
    turnKey: 'turn-m6-0001',
    requestId: 'req-0001',
    status: 'done',
    intent: 'query',
    resource: 'customers',
    resourceRevision: 2,
    userContent: '按客户状态统计人数',
    assistantContent: '共返回 2 组统计结果',
    querySpec: {
      resource: 'customers',
      revision: 2,
      question: '按客户状态统计人数',
      visualization: 'bar',
      queriedAt: NOW,
      sensitiveFields: [],
    },
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: NOW,
  });
  assert.equal(parsed.redacted, false);
  assert.throws(() =>
    CopilotTurnSchema.parse({
      turnId: UUID_A,
      threadId: UUID_B,
      seq: 0,
      turnKey: 'short',
      requestId: 'req-1',
      status: 'done',
      intent: 'query',
      resource: '',
      resourceRevision: 0,
      userContent: 'x',
      assistantContent: '',
      createdAt: NOW,
      updatedAt: NOW,
    }),
  );
});

test('M6-01 UpdateCopilotThreadInput and RetentionPolicy enforce invariants', () => {
  assert.throws(() => UpdateCopilotThreadInput.parse({ expectedVersion: 1 }));
  assert.equal(
    UpdateCopilotThreadInput.parse({ expectedVersion: 2, title: '  我的会话  ' }).title,
    '我的会话',
  );

  const policy = CopilotRetentionPolicySchema.parse({});
  assert.equal(policy.normalRetentionDays, 90);
  assert.equal(policy.archiveRetentionDays, 180);
  assert.equal(policy.enterpriseMaxDays, 365);
  assert.equal(policy.executionSessionTtlHours, 24);

  assert.throws(() =>
    CopilotRetentionPolicySchema.parse({
      normalRetentionDays: 200,
      archiveRetentionDays: 180,
      enterpriseMaxDays: 100,
    }),
  );
});
