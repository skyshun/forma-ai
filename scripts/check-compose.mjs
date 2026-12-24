import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

// Synthetic values verify interpolation without echoing any local credentials.
const env = {
  ...process.env,
  JWT_ED25519_SEED: '01'.repeat(32),
  CORE_BFF_KEY: '02'.repeat(32),
  CORE_AI_KEY: '03'.repeat(32),
  CORE_MODEL_KEY: '04'.repeat(32),
  AI_MODEL_BASE_URLS: 'https://model.example.test/v1',
  POSTGRES_USER: 'forma_init_test',
  POSTGRES_DB: 'forma_check',
  POSTGRES_PASSWORD: 'bootstrap_test',
  POSTGRES_CORE_PASSWORD: 'core_test',
  POSTGRES_READONLY_PASSWORD: 'query_test',
  PREVIEW_PASSWORD: 'preview_test',
};
function services(flags) {
  const output = execFileSync('docker', [
    'compose', '-f', 'deploy/docker-compose.yml', ...flags, 'config', '--format', 'json',
  ], { env, encoding: 'utf8' });
  return JSON.parse(output).services;
}

assert.deepEqual(Object.keys(services([])).sort(), ['postgres','redis']);
const full = services(['--profile', 'full']);
const core = full['core-engine'].environment;
assert.equal(core.JWT_ED25519_SEED, env.JWT_ED25519_SEED);
assert.equal(full.bff.environment.CORE_BFF_KEY, core.CORE_BFF_KEY);
assert.equal(full['ai-orchestrator'].environment.CORE_AI_KEY, core.CORE_AI_KEY);
assert.equal(core.CORE_MODEL_KEY, env.CORE_MODEL_KEY);
assert.equal(core.AI_MODEL_BASE_URLS, env.AI_MODEL_BASE_URLS);
assert.equal(full['ai-orchestrator'].environment.AI_MODEL_BASE_URLS, env.AI_MODEL_BASE_URLS);
for (const [service, spec] of Object.entries(full)) {
  const keys = Object.keys(spec.environment ?? {});
  if (service !== 'core-engine') assert.ok(!keys.includes('CORE_MODEL_KEY'));
  assert.ok(!keys.includes('LLM_API_KEY'));
  if (service !== 'core-engine') assert.ok(!keys.includes('JWT_ED25519_SEED'));
  if (!['core-engine', 'bff'].includes(service)) assert.ok(!keys.includes('CORE_BFF_KEY'));
  if (!['core-engine', 'ai-orchestrator'].includes(service)) assert.ok(!keys.includes('CORE_AI_KEY'));
}
assert.equal(full.migrate.environment.CORE_MIGRATION_DATABASE_URL,
  'postgres://forma_init_test:bootstrap_test@postgres:5432/forma_check?sslmode=disable');
assert.ok(!('CORE_MIGRATION_DATABASE_URL' in core));
assert.equal(core.CORE_PREVIEW_DATABASE_URL, 'postgres://forma_preview:preview_test@preview-postgres:5432/forma_preview?sslmode=disable');
assert.equal(full['core-engine'].depends_on['preview-postgres'].condition, 'service_healthy');
assert.equal(full['core-engine'].depends_on.migrate.condition, 'service_completed_successfully');
assert.ok(!full.bff.depends_on?.['ai-orchestrator'], 'CRUD must start without the AI service');
for (const key of ['POSTGRES_USER', 'POSTGRES_DB', 'POSTGRES_PASSWORD',
  'POSTGRES_CORE_PASSWORD', 'POSTGRES_READONLY_PASSWORD']) {
  assert.equal(full.postgres.environment[key], env[key]);
}
assert.equal(core.CORE_DATABASE_URL, 'postgres://forma_core:core_test@postgres:5432/forma_check?sslmode=disable');
assert.equal(core.CORE_READONLY_DATABASE_URL, 'postgres://forma_readonly:query_test@postgres:5432/forma_check?sslmode=disable');
for (const name of ['ai-orchestrator', 'web', 'bff']) {
  const keys = Object.keys(full[name].environment ?? {});
  assert.equal(keys.some(key => /POSTGRES|DATABASE_URL/.test(key)), false, name);
}
console.log('Compose profiles and database credential boundaries OK');
