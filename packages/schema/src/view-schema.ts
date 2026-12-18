import { z } from 'zod';
import { SafeIdentifierSchema } from './data-schema.js';

/**
 * Locked Shadcn/ui widget whitelist.
 * Arbitrary CSS classes, Tailwind strings, or inline scripts are strictly forbidden via `.strict()`.
 */
export const WidgetTypeEnum = z.enum([
  'input',
  'textarea',
  'number_input',
  'switch',
  'select',
  'badge',
  'date_picker',
  'datetime_picker',
  'phone_mask',
]);

export const TableColumnSchema = z
  .object({
    field: SafeIdentifierSchema,
    label: z.string().min(1).max(64).optional(),
    width: z.enum(['xs', 'sm', 'md', 'lg', 'auto']).default('auto'),
    sortable: z.boolean().default(false),
    formatter: z.enum(['plain', 'badge', 'date', 'datetime', 'currency', 'boolean_tag']).default('plain'),
    visible: z.boolean().default(true),
  })
  .strict();

export const FilterItemSchema = z
  .object({
    field: SafeIdentifierSchema,
    label: z.string().min(1).max(64).optional(),
    operator: z.enum(['eq', 'ilike', 'in', 'gte_lte', 'date_range']),
    widget: WidgetTypeEnum,
    placeholder: z.string().max(128).optional(),
  })
  .strict();

export const FormFieldLayoutSchema = z
  .object({
    field: SafeIdentifierSchema,
    widget: WidgetTypeEnum,
    colSpan: z.union([z.literal(1), z.literal(2)]).default(1),
    readonlyOnEdit: z.boolean().default(false),
    hiddenInCreate: z.boolean().default(false),
  })
  .strict();

export const FormSectionSchema = z
  .object({
    title: z.string().min(1).max(64),
    fields: z.array(FormFieldLayoutSchema).min(1),
  })
  .strict();

export const ViewSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    resource: SafeIdentifierSchema,
    revision: z.number().int().nonnegative(),
    layout: z.literal('standard_crud_table'),
    defaultSort: z
      .object({
        field: SafeIdentifierSchema,
        direction: z.enum(['asc', 'desc']),
      })
      .strict()
      .optional(),
    pageSize: z.union([z.literal(10), z.literal(20), z.literal(50), z.literal(100)]).default(20),
    filters: z.array(FilterItemSchema).default([]),
    columns: z.array(TableColumnSchema).min(1),
    form: z
      .object({
        mode: z.enum(['drawer', 'dialog']).default('drawer'),
        sections: z.array(FormSectionSchema).min(1),
      })
      .strict(),
  })
  .strict();

export type ViewSchemaType = z.infer<typeof ViewSchema>;
