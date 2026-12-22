// Explicit integration run only. This publishes three revisions in an isolated, empty Core database.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const base = process.env.BFF_URL ?? 'http://localhost:3001';
const origin = process.env.BFF_ORIGIN ?? 'http://localhost:3000';
const { ADMIN_EMAIL: email, ADMIN_PASSWORD: password } = process.env;
assert(email && password, 'Set ADMIN_EMAIL and ADMIN_PASSWORD for the isolated test instance');

function fixture(path: string) {
  return JSON.parse(readFileSync(new URL(`../../../examples/${path}`, import.meta.url), 'utf8'));
}
const data = fixture('schemas/customer/data.json');
const sample = fixture('demos/customer-core/requests.json');
const resource = '/api/resources/customers';
const records = `${resource}/records`;
const sorted = `${records}?page=1&pageSize=10&sortField=phone&sortDir=asc`;
const filtered = `${records}?filters=${encodeURIComponent(JSON.stringify(sample.companyFilter))}`;

let cookie = '';
let csrfToken = '';
async function request(method: string, path: string, body?: unknown, status = 200, key?: string) {
  const headers = new Headers({ Origin: origin });
  if (cookie) headers.set('Cookie', cookie);
  if (key) headers.set('Idempotency-Key', key);
  if (body !== undefined) {
    headers.set('Content-Type', 'application/json');
    if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
  }
  const response = await fetch(new URL(path, base), {
    method, headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(60_000),
  });
  const id = response.headers.get('x-request-id');
  assert.equal(response.status, status, `${method} ${path} returned ${response.status}, requestId=${id}`);
  assert(id, 'Missing X-Request-Id');
  const result = JSON.parse(await response.text());
  if (status >= 400) {
    assert.equal(result.requestId, id);
    assert(result.code && result.message);
    assert.equal(typeof result.retryable, 'boolean');
  }
  if (path === '/api/login') {
    const session = response.headers.get('set-cookie');
    assert(session && /;\s*HttpOnly/i.test(session));
    cookie = session.split(';', 1)[0]!;
    assert(result.csrfToken && !('accessToken' in result));
    csrfToken = result.csrfToken;
  }
  return result;
}

async function review(input: unknown, key: string, revision: number, path = '/api/proposals') {
  const submitted = await request('POST', path, input, 200, key);
  const url = `/api/proposals/${submitted.proposal.proposalId}`;
  const { proposal } = await request('GET', url);
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.baseRevision, revision);
  assert.match(proposal.planHash, /^[a-f0-9]{64}$/);
  if (revision === 0) assert(proposal.dryRunSqlPreview.length > 0);
  const confirmation = { baseRevision: proposal.baseRevision, planHash: proposal.planHash };
  return { url, confirmation };
}

async function approve({ url, confirmation }: Awaited<ReturnType<typeof review>>) {
  const { result } = await request('POST', `${url}/approve`, confirmation);
  const revision = confirmation.baseRevision + 1;
  assert.equal(result.newRevision, revision);
  assert.equal(result.status, 'applied');
  const schema = await request('GET', resource);
  assert.equal(schema.revision, revision);
  assert.equal(schema.data.fields.some((f: { name: string }) => f.name === 'company'), revision !== 2);
  assert.equal(schema.view.columns.some((c: { field: string }) => c.field === 'company'), revision !== 2);
  assert(schema.action);
  console.log(`customers v${revision} applied, registry verified`);
}

await request('POST', '/api/login', { email, password });
const session = await request('GET', '/api/session');
assert.equal(session.csrfToken, csrfToken);
assert(session.permissions.includes('field:customers.phone:write') &&
  session.permissions.includes('field:customers.phone:read'), 'Bootstrap with FORMA_ADMIN_FIELD_KEYS=customers.phone');
assert.deepEqual((await request('GET', '/api/resources')).resources, [], 'Requires an empty test catalog');
const create = await review({
  schemaVersion: '1.0', resource: 'customers', baseRevision: 0, summary: '创建客户表',
  operations: [{ op: 'create_resource', dataSchema: { ...data, revision: 0 } }],
}, 'm21-create', 0);
assert.deepEqual((await request('GET', '/api/resources')).resources, []);
await approve(create);
assert.equal((await request('GET', '/api/resources')).resources[0].resource, 'customers');

const insert = (payload: unknown) => request('POST', records, { payload }, 201);
const edit = (id: string, payload: unknown, expectedRowVersion: number, status = 200) =>
  request('PATCH', `${records}/${id}`, { expectedRowVersion, payload }, status);
const alpha = (await insert(sample.createAlpha)).recordId;
const beta = (await insert(sample.createBeta)).recordId;
assert.equal((await edit(alpha, sample.editAlpha, 1)).record.row_version, 2);
await edit(alpha, sample.editGamma, 1, 409);
await request('POST', records, { payload: sample.createAlpha }, 409);
assert.equal((await request('DELETE', `${records}/${beta}`, { expectedRowVersion: 1 })).deleted, true);
const first = await request('GET', sorted);
assert.equal(first.total, 1);
assert.equal(first.items[0].id, alpha);
assert.equal(first.items[0].company, sample.editAlpha.company);

const declined = await review(sample.deprecate, 'm21-decline', 1);
const decision = await request('POST', `${declined.url}/reject`, { ...declined.confirmation, reason: '演示驳回' });
assert.equal(decision.proposal.status, 'rejected');
assert.equal((await request('GET', resource)).revision, 1);
await approve(await review(sample.deprecate, 'm21-deprecate', 1));
await edit(alpha, sample.editGamma, 2, 422);
await request('GET', filtered, undefined, 422);
const gamma = (await insert(sample.createGamma)).recordId;
const hidden = await request('GET', sorted);
assert.equal(hidden.items.length, 2);
for (const item of hidden.items) assert(!('company' in item));

const { base_revision, target_revision, idempotency_key } = sample.rollback;
await approve(await review({
  baseRevision: base_revision, targetRevision: target_revision,
}, idempotency_key, 2, `${resource}/rollback-proposals`));
const restored = await request('GET', sorted);
assert.equal(restored.total, 2);
assert.equal(restored.items[0].id, alpha);
assert.equal(restored.items[0].company, sample.editAlpha.company);
assert.equal(restored.items[1].id, gamma);
assert.equal(restored.items[1].company, null);
await edit(gamma, sample.editGamma, 1);
const match = await request('GET', filtered);
assert.equal(match.total, 1);
assert.equal(match.items[0].id, gamma);
assert.equal(match.items[0].row_version, 2);
console.log('Customer REST lifecycle passed');
