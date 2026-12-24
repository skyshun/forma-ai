import { SafeIdentifierSchema } from '@forma-ai/schema';
import type { Hono } from 'hono';
import { z } from 'zod';
import { CrudServiceService as CrudService } from './gen/forma/v1/core.js';
import { body, call, decodeJson, type Env, invalid, parse, readJson, resourceSchema } from './http.js';

const records = '/api/resources/:resource/records';
const record = `${records}/:id` as const;
const recordPath = z.object({ resource: resourceSchema, id: z.string().uuid() }).strict();
const systemFields = new Set(['id', 'created_at', 'updated_at', 'deleted_at', 'row_version']);
const payload = z.record(SafeIdentifierSchema.refine((key) => !systemFields.has(key)), z.unknown());
const expectedRowVersion = z.number().int().positive().safe().transform(String);
const createBody = z.object({ payload }).strict();
const deleteBody = z.object({ expectedRowVersion }).strict();
const updateBody = deleteBody.extend({
  payload: payload.refine((values) => Object.keys(values).length > 0),
});

const scalar = z.union([z.string(), z.number().finite(), z.boolean()]);
const range = z.tuple([scalar.nullable(), scalar.nullable()]).refine(([a, b]) => a !== null || b !== null);
const filter = z.object({ field: SafeIdentifierSchema }).strict();
const filters = z.array(z.discriminatedUnion('operator', [
  filter.extend({ operator: z.literal('eq'), value: scalar }),
  filter.extend({ operator: z.literal('ilike'), value: z.string() }),
  filter.extend({ operator: z.literal('in'), value: z.array(scalar).min(1).max(100) }),
  filter.extend({ operator: z.literal('gte_lte'), value: range }),
  filter.extend({ operator: z.literal('date_range'), value: range }),
])).max(20);

const positiveInt = z.string().regex(/^[1-9]\d*$/).transform(Number);
const listQuery = z.object({
  page: positiveInt.pipe(z.number().max(2147483647)).default('1'),
  pageSize: positiveInt.pipe(z.number().max(100)).default('20'),
  sortField: SafeIdentifierSchema.optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  filters: z.string().default('[]'),
}).strict().refine((q) => !q.sortDir || q.sortField, { path: ['sortDir'] });

export function encodeFilters(raw: string): Uint8Array {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return invalid('filters');
  }
  parse(z.object({ filters }), { filters: value });
  // Keep the original JSON so Core can detect duplicate keys, including escaped aliases.
  return Buffer.from(raw);
}

export function registerRecords(app: Hono<Env>) {
  app.get(records, async (c) => {
    const resource = parse(resourceSchema, c.req.param('resource'));
    const params = new URL(c.req.url).searchParams;
    const query = Object.fromEntries(params);
    if (params.size !== Object.keys(query).length) invalid('query');
    const { page, pageSize, sortField, sortDir, filters } = parse(listQuery, query);
    const result = await call(c, CrudService.listRecords, {
      workspaceId: '', resource, page, pageSize, sortField: sortField ?? '', sortDir: sortDir ?? '',
      filtersJson: encodeFilters(filters),
    });
    const total = Number(result.total);
    if (!Number.isSafeInteger(total) || total < 0) throw new Error('Invalid record count');
    return c.json({ items: decodeJson(result.itemsJson), total });
  });

  app.post(records, async (c) => {
    const resource = parse(resourceSchema, c.req.param('resource'));
    const { input, rawPayload } = await readJson(c);
    parse(createBody, input);
    if (!rawPayload) invalid('payload');
    const result = await call(c, CrudService.createRecord, {
      workspaceId: '', resource, payloadJson: Buffer.from(rawPayload),
    });
    return c.json({ recordId: result.recordId, record: decodeJson(result.recordJson) }, 201);
  });

  app.patch(record, async (c) => {
    const { resource, id } = parse(recordPath, c.req.param());
    const { input, rawPayload } = await readJson(c);
    const { expectedRowVersion } = parse(updateBody, input);
    if (!rawPayload) invalid('payload');
    const result = await call(c, CrudService.updateRecord, {
      workspaceId: '', resource, recordId: id, expectedRowVersion, payloadJson: Buffer.from(rawPayload),
    });
    return c.json({ recordId: result.recordId, record: decodeJson(result.recordJson) });
  });

  app.delete(record, async (c) => {
    const { resource, id } = parse(recordPath, c.req.param());
    const { expectedRowVersion } = parse(deleteBody, await body(c));
    const result = await call(c, CrudService.deleteRecord, {
      workspaceId: '', resource, recordId: id, expectedRowVersion,
    });
    return c.json({ deleted: result.deleted });
  });
}
