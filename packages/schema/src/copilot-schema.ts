import { z } from 'zod';
import { SafeIdentifierSchema } from './data-schema.js';

export const CopilotThreadStatusSchema = z.enum(['active', 'archived', 'deleted']);
export type CopilotThreadStatus = z.infer<typeof CopilotThreadStatusSchema>;

export const CopilotTitleSourceSchema = z.enum(['auto', 'manual']);
export type CopilotTitleSource = z.infer<typeof CopilotTitleSourceSchema>;

export const CopilotTurnStatusSchema = z.enum(['running', 'done', 'cancelled', 'error']);
export type CopilotTurnStatus = z.infer<typeof CopilotTurnStatusSchema>;

export const CopilotIntentSchema = z.enum(['', 'query', 'change', 'clarify', 'refuse']);
export type CopilotIntent = z.infer<typeof CopilotIntentSchema>;

export const CopilotQuerySpecSchema = z.object({
  resource: SafeIdentifierSchema,
  revision: z.number().int().min(1),
  question: z.string().min(1).max(2000),
  visualization: z.enum(['table', 'metric', 'bar']).optional(),
  queriedAt: z.string().datetime(),
  sensitiveFields: z.array(SafeIdentifierSchema).max(64).default([]),
}).strict();
export type CopilotQuerySpec = z.infer<typeof CopilotQuerySpecSchema>;

export const CopilotSensitivityFlagsSchema = z.object({
  resource: SafeIdentifierSchema.or(z.literal('')).default(''),
  fields: z.array(SafeIdentifierSchema).max(64).default([]),
  containsSensitiveQuery: z.boolean().default(false),
  redacted: z.boolean().default(false),
  redactionReason: z.string().max(128).optional(),
}).strict();
export type CopilotSensitivityFlags = z.infer<typeof CopilotSensitivityFlagsSchema>;

export const CopilotThreadSchema = z.object({
  threadId: z.string().uuid(),
  title: z.string().min(1).max(120),
  titleSource: CopilotTitleSourceSchema,
  status: CopilotThreadStatusSchema,
  pinned: z.boolean(),
  pinnedAt: z.string().datetime().nullable().optional(),
  archivedAt: z.string().datetime().nullable().optional(),
  expiresAt: z.string().datetime(),
  lastActiveAt: z.string().datetime(),
  lastResource: SafeIdentifierSchema.or(z.literal('')),
  currentSessionId: z.string().uuid().or(z.literal('')).optional(),
  version: z.number().int().min(1),
  messageCount: z.number().int().min(0),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  redacted: z.boolean().default(false),
}).strict();
export type CopilotThread = z.infer<typeof CopilotThreadSchema>;

export const CopilotTurnSchema = z.object({
  turnId: z.string().uuid(),
  threadId: z.string().uuid(),
  seq: z.number().int().min(1),
  turnKey: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().uuid().or(z.literal('')).optional(),
  status: CopilotTurnStatusSchema,
  intent: CopilotIntentSchema,
  resource: SafeIdentifierSchema.or(z.literal('')),
  resourceRevision: z.number().int().min(0),
  userContent: z.string().min(1).max(4000),
  assistantContent: z.string().max(8000),
  querySpec: CopilotQuerySpecSchema.nullable().optional(),
  proposalId: z.string().uuid().or(z.literal('')).optional(),
  errorCode: z.string().max(64).default(''),
  errorMessage: z.string().max(512).default(''),
  redacted: z.boolean().default(false),
  redactionMessage: z.string().max(256).default(''),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable().optional(),
}).strict();
export type CopilotTurn = z.infer<typeof CopilotTurnSchema>;

export const UpdateCopilotThreadInput = z.object({
  expectedVersion: z.number().int().min(1),
  title: z.string().trim().min(1).max(120).optional(),
  pinned: z.boolean().optional(),
  status: z.enum(['active', 'archived']).optional(),
}).strict().refine(
  (data) => data.title !== undefined || data.pinned !== undefined || data.status !== undefined,
  { message: 'At least one mutable thread field (title, pinned, status) must be provided.' },
);
export type UpdateCopilotThreadInputType = z.infer<typeof UpdateCopilotThreadInput>;

export const CopilotRetentionPolicySchema = z.object({
  normalRetentionDays: z.number().int().min(1).max(3650).default(90),
  archiveRetentionDays: z.number().int().min(1).max(3650).default(180),
  enterpriseMaxDays: z.number().int().min(1).max(3650).default(365),
  executionSessionTtlHours: z.number().int().min(1).max(168).default(24),
}).strict().refine(
  (data) => data.normalRetentionDays <= data.enterpriseMaxDays
    && data.archiveRetentionDays <= data.enterpriseMaxDays,
  { message: 'Normal and archive retention days must not exceed enterpriseMaxDays.' },
);
export type CopilotRetentionPolicy = z.infer<typeof CopilotRetentionPolicySchema>;
