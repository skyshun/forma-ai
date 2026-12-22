// Disposable local stack only. No .env, existing database URLs or user-supplied project names.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { verifyWorkspace } from './dual-browser.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const secret = () => randomBytes(32).toString('hex');
const project = 'forma-m24-' + randomBytes(8).toString('hex');
const admin = { email: 'admin@example.test', password: secret() };
const reader = { email: 'reader@example.test', password: secret() };

const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const port = String(socket.address().port);
socket.close();
const origin = 'http://127.0.0.1:' + port;
const env = {
  ...process.env, COMPOSE_DISABLE_ENV_FILE: '1', COMPOSE_PROFILES: '',
  WEB_PORT: port, BFF_ORIGIN: origin, BFF_PORT: '0', POSTGRES_PORT: '0', REDIS_PORT: '0', PREVIEW_PORT: '0',
  POSTGRES_USER: 'forma_admin', POSTGRES_DB: 'forma', POSTGRES_PASSWORD: secret(),
  POSTGRES_CORE_PASSWORD: secret(), POSTGRES_READONLY_PASSWORD: secret(),
  PREVIEW_ADMIN_PASSWORD: secret(), PREVIEW_PASSWORD: secret(),
  CORE_BFF_KEY: secret(), JWT_ED25519_SEED: secret(), CORE_AI_KEY: '',
  JWT_ISSUER: 'forma-core', JWT_ACCESS_TTL_SECONDS: '900',
};

function compose(args, input) {
  return execFileSync('docker', [
    'compose', '-p', project, '-f', 'deploy/docker-compose.yml', '--profile', 'full', ...args,
  ], { cwd: root, windowsHide: true, env, input, stdio: 'pipe', encoding: 'utf8', maxBuffer: 8 << 20 }).trim();
}

function sql(query) {
  return compose(['exec', '-T', 'postgres', 'psql', '-X', '-v', 'ON_ERROR_STOP=1',
    '-U', env.POSTGRES_USER, '-d', env.POSTGRES_DB, '-qAt'], query);
}

const browser = await chromium.launch({ channel: process.env.FORMA_BROWSER_CHANNEL || 'chrome', headless: true });
try {
  console.log('Starting isolated Web + BFF + Core project', project);
  compose(['up', '--build', '-d', '--wait', '--wait-timeout', '150', 'web']);
  const services = compose(['ps', '--services', '--status', 'running']).split(/\r?\n/);
  assert(!services.includes('ai-orchestrator'), 'AI service must be offline');
  console.log('Running services:', services.sort().join(', '));
  compose(['exec', '-T', '-e', 'FORMA_OPERATOR_EMAIL=' + admin.email,
    '-e', 'FORMA_ADMIN_FIELD_KEYS=customers.phone', 'core-engine', '/core-engine', 'bootstrap-admin'], admin.password + '\n');

  // The reader is a real human login, separate from PostgreSQL's runtime roles.
  sql(`WITH reader AS (
      INSERT INTO forma_sys.sys_users(workspace_id, email, password_hash, display_name)
      VALUES ('default', '${reader.email}', crypt('${reader.password}', gen_salt('bf', 10)), 'Reader')
      RETURNING id
    ), grants AS (
      INSERT INTO forma_sys.sys_roles(workspace_id, code, name, permissions)
      VALUES ('default', 'reader', 'Reader', ARRAY['app:customers:read', 'app:orders:read'])
      RETURNING id
    )
    INSERT INTO forma_sys.sys_user_roles(workspace_id, user_id, role_id)
    SELECT 'default', reader.id, grants.id FROM reader CROSS JOIN grants;`);

  await verifyWorkspace(browser, origin, admin, reader, root);
  const denied = sql(`SELECT count(DISTINCT request_id)
    FROM forma_sys.sys_audit_logs a JOIN forma_sys.sys_users u ON u.id::text = a.actor_id
    WHERE u.email = '${reader.email}' AND a.metadata->>'result' = 'PermissionDenied'
      AND a.request_id LIKE 'm24-denied-%';`);
  assert.equal(denied, '6', 'all six denied writes must be audited for the reader');
  console.log('Dual-resource verification passed. Audited denied writes:', denied);
} finally {
  try {
    await browser.close();
  } finally {
    compose(['down', '--volumes', '--rmi', 'local']);
    console.log('Removed', project);
  }
}
