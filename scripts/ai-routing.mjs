import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const secret = () => randomBytes(32).toString('hex');
const project = 'forma-m31-' + randomBytes(8).toString('hex');
const models = process.argv.includes('--models');
const live = process.argv.includes('--live');
const generation = process.argv.includes('--generation');
const chatbi = process.argv.includes('--chatbi');
const syncExport = process.argv.includes('--export');
const copilot = process.argv.includes('--copilot');
if ([models, generation, chatbi, syncExport, copilot].filter(Boolean).length > 1) throw new Error('Separate test modes required.');
if (live && (models || syncExport || copilot)) throw new Error('Live and stub evaluations must be separate.');
const env = {
  ...process.env, COMPOSE_DISABLE_ENV_FILE: '1', COMPOSE_PROFILES: '',
  POSTGRES_PORT: '0', PREVIEW_PORT: '0', REDIS_PORT: '0',
  POSTGRES_USER: 'forma_admin', POSTGRES_DB: 'forma', POSTGRES_PASSWORD: secret(),
  POSTGRES_CORE_PASSWORD: secret(), POSTGRES_READONLY_PASSWORD: secret(),
  PREVIEW_ADMIN_PASSWORD: secret(), PREVIEW_PASSWORD: secret(),
  CORE_BFF_KEY: secret(), CORE_AI_KEY: secret(), JWT_ED25519_SEED: secret(),
  JWT_ISSUER: 'forma-core', JWT_ACCESS_TTL_SECONDS: '900',
  FORMA_OPERATOR_EMAIL: 'admin@example.test', FORMA_TEST_PASSWORD: secret(),
  AI_ROUTER_MODE: 'rules', CORE_MODEL_KEY: secret(), PYTHONUTF8: '1',
};

delete env.FORMA_EVALUATION;
if (live) {
  delete env.CORE_MODEL_KEY;
  env.AI_MODEL_BASE_URLS = 'https://api.openai.com/v1,https://generativelanguage.googleapis.com/v1beta/openai';
  env.PYTEST_ADDOPTS = '';
}
if (models || syncExport || copilot) {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  env.WEB_PORT = String(socket.address().port);
  socket.close();
  env.BFF_PORT = '0';
  env.BFF_ORIGIN = 'http://127.0.0.1:' + env.WEB_PORT;
}

function compose(args, input) {
  return execFileSync('docker', [
    'compose', '-p', project, '-f', 'deploy/docker-compose.yml', '-f', 'deploy/compose.auth-test.yml',
    ...(live ? ['--env-file', '.env'] : []),
    ...(models || copilot ? ['-f', 'deploy/compose.models-test.yml'] : []),
    '--profile', 'full', ...args,
  ], { cwd: root, env, input, windowsHide: true, encoding: 'utf8',
    stdio: ['pipe', 'pipe', live && input ? 'pipe' : 'inherit'] }).trim();
}

function sql(query) {
  return compose(['exec', '-T', 'postgres', 'psql', '-X', '-v', 'ON_ERROR_STOP=1',
    '-U', 'forma_admin', '-d', 'forma', '-qAt'], query);
}

try {
  console.log('Starting isolated routing test', project);
  compose(['up', '--build', '-d', '--wait', '--wait-timeout', '150',
    ...(models || copilot ? ['web', 'ai-orchestrator'] : syncExport ? ['bff', 'ai-orchestrator'] : ['core-engine'])]);
  const pg = compose(['port', 'postgres', '5432']);
  env.FORMA_TEST_ADMIN_URL = 'postgres://forma_admin:' + env.POSTGRES_PASSWORD + '@' + pg + '/forma?sslmode=disable';
  env.FORMA_TEST_REDIS_ADDR = compose(['port', 'redis', '6379']);
  if (!live) execFileSync('go', ['test', '-p', '2', '-mod=readonly', '-count=1', './...'], {
    cwd: root + 'services/core-engine', env, stdio: 'inherit', windowsHide: true,
  });
  compose(['exec', '-T', '-e', 'FORMA_OPERATOR_EMAIL', '-e', 'FORMA_ADMIN_FIELD_KEYS=customers.phone',
    'core-engine', '/core-engine', 'bootstrap-admin'], env.FORMA_TEST_PASSWORD + '\n');
  sql(`
    WITH reader AS (
      INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
      SELECT workspace_id,'reader@example.test',password_hash,'Reader' FROM forma_sys.sys_users
      WHERE email='admin@example.test' RETURNING id
    ), grants AS (
      INSERT INTO forma_sys.sys_roles(workspace_id,code,name,permissions)
      VALUES ('default','reader','Reader',ARRAY['app:customers:read','app:customers:ai_query','app:orders:read','app:orders:ai_query']) RETURNING id
    )
    INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id)
    SELECT 'default',reader.id,grants.id FROM reader CROSS JOIN grants;
  `);
  env.FORMA_TEST_GRPC_ADDR = compose(['port', 'core-engine', '50051']);
  env.AI_CORE_GRPC_ADDR = env.FORMA_TEST_GRPC_ADDR;
  const python = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';
  if (live) {
    const { restoreSelection } = await import('./live-routing.mjs');
    restoreSelection(root, env, sql);
  }
  if (copilot) {
    const { verifyCopilot } = await import('./copilot-browser.mjs');
    await verifyCopilot({ compose, sql, env, root });
  } else if (syncExport) {
    sql(`
      WITH u AS (
        INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
        SELECT workspace_id,'nophone@example.test',password_hash,'NoPhone' FROM forma_sys.sys_users
        WHERE email='admin@example.test' RETURNING id
      ), g AS (
        INSERT INTO forma_sys.sys_roles(workspace_id,code,name,permissions)
        VALUES ('default','nophone','NoPhone',ARRAY['app:customers:read','app:customers:export']) RETURNING id
      )
      INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id)
      SELECT 'default',u.id,g.id FROM u CROSS JOIN g;
    `);
    env.FORMA_TEST_BFF_URL = 'http://' + compose(['port', 'bff', '3001']);
    execFileSync(python, ['-m', 'pytest', '-p', 'no:cacheprovider', '-q', '-s', '--tb=short', 'tests/export_smoke.py', '-k', 'test_sync_xlsx_export_end_to_end'], {
      cwd: root + 'services/ai-orchestrator', env, stdio: 'inherit', windowsHide: true,
    });
    sql(`
      INSERT INTO app_data.orders (order_no, amount, status, order_date)
      SELECT 'ORD-' || lpad(g::text, 5, '0'), 10.50, 'paid', DATE '2026-12-20'
      FROM generate_series(1, 5000) AS g;
    `);
    execFileSync(python, ['-m', 'pytest', '-p', 'no:cacheprovider', '-q', '-s', '--tb=short', 'tests/export_smoke.py', '-k', 'test_sync_xlsx_export_boundaries_5000_and_5001'], {
      cwd: root + 'services/ai-orchestrator',
      env: { ...env, FORMA_EXPORT_BOUNDARY: '1', FORMA_EXPORT_PHASE: '5000' },
      stdio: 'inherit', windowsHide: true,
    });
    sql(`
      INSERT INTO app_data.orders (order_no, amount, status, order_date)
      VALUES ('ORD-05001', 10.50, 'paid', DATE '2026-12-20');
    `);
    execFileSync(python, ['-m', 'pytest', '-p', 'no:cacheprovider', '-q', '-s', '--tb=short', 'tests/export_smoke.py', '-k', 'test_sync_xlsx_export_boundaries_5000_and_5001'], {
      cwd: root + 'services/ai-orchestrator',
      env: { ...env, FORMA_EXPORT_BOUNDARY: '1', FORMA_EXPORT_PHASE: '5001' },
      stdio: 'inherit', windowsHide: true,
    });
    assert.equal(sql(`
      SELECT count(*) FROM forma_sys.sys_audit_logs WHERE request_id='m34-e2e-nophone-deny'
      AND action='/forma.v1.ExportService/StreamExport' AND metadata->>'result'='PermissionDenied';`), '1');
    const leftover = compose(['exec', '-T', 'ai-orchestrator', 'python', '-c',
      "import glob, tempfile; print(len(glob.glob(tempfile.gettempdir() + '/forma-export-*.xlsx')))"]);
    assert.equal(leftover, '0', 'Export temp files leaked in ai-orchestrator container');
    console.log('Sync XLSX export verified end-to-end: 0, filtered, 5000, 5001 limit, auth denials audited, 0 temp files left.');
  } else if (live || generation || chatbi) {
    const suite = chatbi ? 'tests/chatbi_smoke.py' : (generation ? 'tests/generation_smoke.py' : 'tests/live_routing.py');
    execFileSync(python, ['-m', 'pytest', '-p', 'no:cacheprovider', '-q', '-s', '--tb=short', suite], {
      cwd: root + 'services/ai-orchestrator', env, stdio: 'inherit', windowsHide: true,
    });
    if (generation) {
      assert.equal(sql("SELECT count(*) FROM forma_sys.sys_change_proposals WHERE status='pending'"), '2');
      assert.equal(sql("SELECT count(*) FROM forma_sys.sys_schemas WHERE current_revision<>1 OR resource='suppliers'"), '0');
      assert.equal(sql("SELECT to_regclass('app_data.suppliers') IS NULL"), 't');
      console.log('Two pending proposals only. No application schema or table changes.');
    }
    if (chatbi) {
      assert.equal(sql("SELECT count(*) FROM forma_sys.sys_change_proposals WHERE status='pending'"), '0');
      assert.equal(sql("SELECT count(*) FROM forma_sys.sys_schemas WHERE current_revision<>1"), '0');
      assert.equal(sql(`
        SELECT count(*) FROM forma_sys.sys_audit_logs WHERE metadata->>'service'='ai'
        AND metadata->>'result'='OK' AND action ~ '(ProposalService|CrudService)/';`), '0');
      if (!live) {
        assert.equal(sql(`
          SELECT count(*) FROM forma_sys.sys_audit_logs WHERE request_id='m33-denied-phone'
          AND action='/forma.v1.QueryService/ExecuteReadQuery' AND metadata->>'result'='PermissionDenied';`), '1');
      }
      console.log('ChatBI verified: read-only only, zero proposals or schema changes, denials audited.');
    }
  } else {
    execFileSync(python, ['-m', 'pytest', '-p', 'no:cacheprovider', '-q', '-x', '--tb=short', 'tests/routing_smoke.py'], {
      cwd: root + 'services/ai-orchestrator', env, stdio: 'inherit', windowsHide: true,
    });
    const cases = JSON.parse(readFileSync(root + 'examples/demos/ai-routing/cases.json', 'utf8'));
    const actual = JSON.parse(sql(`
      SELECT json_object_agg(substr(request_id, 9),content) FROM forma_sys.sys_ai_messages
      WHERE request_id LIKE 'routing-%' AND role='assistant';`));
    assert.deepEqual(actual, Object.fromEntries(cases.map(c => [c.id, c.expected])));
    assert.equal(sql("SELECT count(*) FROM forma_sys.sys_ai_messages WHERE role='user' AND content <> '{}'"), '0');
    assert.equal(sql(`
      SELECT count(DISTINCT request_id) FROM forma_sys.sys_audit_logs WHERE request_id LIKE 'm31-denied-%'
      AND metadata->>'service'='ai' AND metadata->>'result'='PermissionDenied';`), '4');
    assert.equal(sql(`
      SELECT count(*) FROM forma_sys.sys_audit_logs WHERE metadata->>'service'='ai'
      AND metadata->>'result'='OK' AND action ~ '(ProposalService|CrudService)/';`), '0');
    for (const { id } of cases) console.log(id, actual[id].intent, actual[id].resource || '-');
    console.log('Verified stored summaries and 4 audited denials. Successful AI proposal or CRUD calls: 0.');
    if (models) {
      const { verifyModels } = await import('./model-browser.mjs');
      await verifyModels({ compose, sql, env, python, root });
    }
  }
} finally {
  compose(['down', '--volumes', '--rmi', 'local']);
}
