import { z } from 'zod';

/**
 * Safe PostgreSQL identifier (lowercase snake_case, max 63 chars).
 * Blocks SQL injection and reserved prefixes like `pg_` or `sys_`.
 */
export const SafeIdentifierSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{1,62}$/, 'Must be lowercase snake_case starting with a letter (2-63 chars)')
  .refine((v) => !v.startsWith('pg_') && !v.startsWith('sys_'), {
    message: 'Identifier cannot start with reserved prefix pg_ or sys_',
  });

export const FieldTypeEnum = z.enum([
  'text',
  'longtext',
  'integer',
  'decimal',
  'boolean',
  'date',
  'datetime',
  'enum',
  'json',
]);

export const EnumOptionSchema = z
  .object({
    value: z.string().min(1).max(64),
    label: z.string().min(1).max(64),
    tone: z.enum(['default', 'secondary', 'success', 'warning', 'destructive']).default('default'),
  })
  .strict();

export const FieldValidationSchema = z
  .object({
    required: z.boolean().default(false),
    unique: z.boolean().default(false),
    minLength: z.number().int().nonnegative().optional(),
    maxLength: z.number().int().positive().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    pattern: z.string().max(256).optional(),
    enumOptions: z.array(EnumOptionSchema).min(1).optional(),
  })
  .strict();

export const DataFieldSchema = z
  .object({
    name: SafeIdentifierSchema,
    label: z.string().min(1).max(64),
    type: FieldTypeEnum,
    defaultValue: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    validation: FieldValidationSchema.default({}),
    index: z.boolean().default(false),
    systemManaged: z.boolean().default(false),
    deprecatedAt: z.string().datetime().nullable().optional(),
    permissionKey: z.string().regex(/^[a-z0-9_.:-]+$/).optional(),
  })
  .strict()
  .superRefine((field, ctx) => {
    if (field.type === 'enum' && (!field.validation.enumOptions || field.validation.enumOptions.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['validation', 'enumOptions'],
        message: 'Enum field must define at least one enumOption',
      });
    }
  });

export const DataIndexSchema = z
  .object({
    name: SafeIdentifierSchema,
    columns: z.array(SafeIdentifierSchema).min(1),
    unique: z.boolean().default(false),
  })
  .strict();

export const DataRelationSchema = z
  .object({
    name: SafeIdentifierSchema,
    type: z.enum(['one_to_one', 'one_to_many']),
    targetResource: SafeIdentifierSchema,
    foreignKey: SafeIdentifierSchema,
  })
  .strict();

export const DataSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    resource: SafeIdentifierSchema,
    displayName: z.string().min(1).max(64),
    description: z.string().max(256).optional(),
    revision: z.number().int().nonnegative(),
    primaryKey: SafeIdentifierSchema.default('id'),
    softDelete: z.boolean().default(true),
    fields: z.array(DataFieldSchema).min(1),
    indexes: z.array(DataIndexSchema).default([]),
    relations: z.array(DataRelationSchema).default([]),
  })
  .strict()
  .superRefine((schema, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < schema.fields.length; i++) {
      const f = schema.fields[i];
      if (!f) continue;
      if (seen.has(f.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['fields', i, 'name'],
          message: `Duplicate field name: ${f.name}`,
        });
      }
      seen.add(f.name);
    }
  });

export type DataField = z.infer<typeof DataFieldSchema>;
export type DataSchemaType = z.infer<typeof DataSchema>;
