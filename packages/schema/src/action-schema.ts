import { z } from 'zod';
import { SafeIdentifierSchema } from './data-schema.js';

export const ActionIconWhitelist = z.enum([
  'plus',
  'pencil',
  'trash',
  'download',
  'upload',
  'refresh',
  'file-spreadsheet',
  'webhook',
  'sparkles',
  'eye',
]);

export const ActionHandlerSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('builtin_crud'),
      operation: z.enum(['create', 'edit', 'delete', 'batch_delete']),
    })
    .strict(),
  z
    .object({
      kind: z.literal('builtin_export'),
      format: z.enum(['xlsx', 'csv']).default('xlsx'),
      columns: z.array(SafeIdentifierSchema).optional(),
      asyncThresholdRows: z.number().int().positive().default(5000),
    })
    .strict(),
  z
    .object({
      kind: z.literal('plugin'),
      pluginId: z.string().regex(/^[a-z0-9][a-z0-9-_]{1,62}$/),
      entryPoint: z.string().min(1).max(128),
      config: z.record(z.unknown()).default({}),
    })
    .strict(),
  z
    .object({
      kind: z.literal('webhook'),
      endpointRef: z.string().regex(/^[a-z0-9][a-z0-9-_]{1,62}$/),
      method: z.enum(['POST', 'PUT']).default('POST'),
    })
    .strict(),
]);

export const ActionItemSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_-]{1,50}$/),
    label: z.string().min(1).max(64),
    scope: z.enum(['toolbar', 'row', 'batch']),
    variant: z.enum(['primary', 'secondary', 'outline', 'destructive']).default('outline'),
    icon: ActionIconWhitelist.optional(),
    permission: z.string().regex(/^[a-z0-9_]+:[a-z0-9_]+:[a-z0-9_]+$/),
    confirm: z
      .object({
        enabled: z.boolean(),
        title: z.string().min(1).max(128),
        description: z.string().max(256).optional(),
      })
      .strict()
      .optional(),
    handler: ActionHandlerSchema,
    enabled: z.boolean().default(true),
  })
  .strict();

export const ActionSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    resource: SafeIdentifierSchema,
    revision: z.number().int().nonnegative(),
    actions: z.array(ActionItemSchema),
  })
  .strict()
  .superRefine((schema, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < schema.actions.length; i++) {
      const a = schema.actions[i];
      if (!a) continue;
      if (seen.has(a.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['actions', i, 'id'],
          message: `Duplicate action id: ${a.id}`,
        });
      }
      seen.add(a.id);
    }
  });

export type ActionItem = z.infer<typeof ActionItemSchema>;
export type ActionSchemaType = z.infer<typeof ActionSchema>;
