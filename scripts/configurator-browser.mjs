import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = fileURLToPath(new URL('../', import.meta.url));
const secret = () => randomBytes(32).toString('hex');
const project = 'forma-cfg-' + randomBytes(6).toString('hex');

const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const webPort = String(socket.address().port);
socket.close();

const env = {
  ...process.env,
  COMPOSE_DISABLE_ENV_FILE: '1',
  COMPOSE_PROFILES: '',
  POSTGRES_PORT: '0',
  PREVIEW_PORT: '0',
  REDIS_PORT: '0',
  BFF_PORT: '0',
  WEB_PORT: webPort,
  BFF_ORIGIN: 'http://127.0.0.1:' + webPort,
  POSTGRES_USER: 'forma_admin',
  POSTGRES_DB: 'forma',
  POSTGRES_PASSWORD: secret(),
  POSTGRES_CORE_PASSWORD: secret(),
  POSTGRES_READONLY_PASSWORD: secret(),
  PREVIEW_ADMIN_PASSWORD: secret(),
  PREVIEW_PASSWORD: secret(),
  CORE_BFF_KEY: secret(),
  CORE_AI_KEY: secret(),
  JWT_ED25519_SEED: secret(),
  JWT_ISSUER: 'forma-core',
  JWT_ACCESS_TTL_SECONDS: '900',
  FORMA_OPERATOR_EMAIL: 'admin@example.test',
  FORMA_TEST_PASSWORD: secret(),
  CORE_MODEL_KEY: secret(),
};

function compose(args, input) {
  return execFileSync('docker', ['compose', '-p', project, '-f', 'deploy/docker-compose.yml', ...args], {
    cwd: root,
    env,
    input,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  }).trim();
}

function sql(query) {
  return compose(
    ['exec', '-T', 'postgres', 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', env.POSTGRES_USER, '-d', env.POSTGRES_DB],
    query,
  );
}

const button = (scope, name) => scope.getByRole('button', { name, exact: true });

let browser;
try {
  console.log(`Starting M4-1 visual configurator E2E in ${project}`);
  compose(['up', '--build', '-d', '--wait', '--wait-timeout', '180', 'web']);

  const pg = compose(['port', 'postgres', '5432']);
  env.FORMA_TEST_ADMIN_URL = 'postgres://forma_admin:' + env.POSTGRES_PASSWORD + '@' + pg + '/forma?sslmode=disable';
  env.FORMA_TEST_REDIS_ADDR = compose(['port', 'redis', '6379']);

  console.log('Running Go proposal & registry integration tests...');
  execFileSync('go', ['test', '-p', '2', '-mod=readonly', '-count=1', './internal/contracts', './internal/registry', './internal/proposal'], {
    cwd: join(root, 'services/core-engine'),
    env,
    stdio: 'inherit',
    windowsHide: true,
  });

  compose(
    ['exec', '-T', '-e', 'FORMA_OPERATOR_EMAIL', '-e', 'FORMA_ADMIN_FIELD_KEYS=customers.phone',
      'core-engine', '/core-engine', 'bootstrap-admin'],
    env.FORMA_TEST_PASSWORD + '\n',
  );
  sql(`
    WITH reader AS (
      INSERT INTO forma_sys.sys_users(workspace_id,email,password_hash,display_name)
      SELECT workspace_id,'reader@example.test',password_hash,'Reader'
      FROM forma_sys.sys_users WHERE email='admin@example.test' RETURNING id
    ), grants AS (
      INSERT INTO forma_sys.sys_roles(workspace_id,code,name,permissions)
      VALUES ('default','reader','Reader',ARRAY['app:customers:read']) RETURNING id
    )
    INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id)
    SELECT 'default',reader.id,grants.id FROM reader CROSS JOIN grants;
  `);

  browser = await chromium.launch({ channel: process.env.FORMA_BROWSER_CHANNEL || 'chrome' });
  const page = await browser.newPage({ baseURL: env.BFF_ORIGIN });
  page.setDefaultTimeout(20000);

  async function login(email) {
    await page.goto(env.BFF_ORIGIN);
    await page.getByLabel('邮箱').fill(email);
    await page.getByLabel('密码', { exact: true }).fill(env.FORMA_TEST_PASSWORD);
    await button(page, '登录').click();
    await button(page, '退出').waitFor();
  }

  await login(env.FORMA_OPERATOR_EMAIL);

  // Publish customers v1 via standard proposal API using static Data schema with revision=0
  const customerData = JSON.parse(readFileSync(join(root, 'examples/schemas/customer/data.json'), 'utf8'));
  customerData.revision = 0;
  await page.evaluate(async (dataSchema) => {
    const sess = await (await fetch('/api/session')).json();
    const h = { 'Content-Type': 'application/json', 'X-CSRF-Token': sess.csrfToken };
    const created = await (await fetch('/api/proposals', {
      method: 'POST',
      headers: { ...h, 'Idempotency-Key': 'm41-create-customers-v1' },
      body: JSON.stringify({
        schemaVersion: '1.0',
        resource: 'customers',
        baseRevision: 0,
        summary: 'Create customers for M4-1 visual configurator E2E',
        operations: [{ op: 'create_resource', dataSchema }],
      }),
    })).json();
    const p = created.proposal;
    const app = await fetch(`/api/proposals/${p.proposalId}/approve`, {
      method: 'POST',
      headers: h,
      body: JSON.stringify({ baseRevision: p.baseRevision, planHash: p.planHash }),
    });
    if (app.status !== 200) throw new Error('approve v1 failed: ' + app.status);
    const rec = await fetch('/api/resources/customers/records', {
      method: 'POST',
      headers: h,
      body: JSON.stringify({ payload: { full_name: '甲', phone: '13900000001', company: '星河科技', status: 'active' } }),
    });
    if (rec.status !== 201) throw new Error('seed record failed: ' + rec.status);
  }, customerData);

  await button(page, '刷新目录').click();
  await button(page, '客户管理').click();
  await page.getByText('v1').first().waitFor();
  await page.getByText('星河科技').first().waitFor();

  const headersV1 = await page.locator('table thead th').allInnerTexts();
  assert.ok(headersV1.some(h => h.includes('创建时间')), 'Expected 创建时间 column in v1');
  assert.ok(!headersV1[0].includes('所属公司'), 'Expected 所属公司 not first in v1');

  // Verify company is initially an <input> in create form
  await page.getByRole('button', { name: /^新增/ }).first().click();
  const companyTagV1 = await page.getByRole('dialog').getByLabel('所属公司').evaluate(el => el.tagName.toLowerCase());
  assert.equal(companyTagV1, 'input');
  await button(page, '取消').click();

  // Open visual configurator
  await button(page, '配置视图').click();
  await page.getByText('视图配置 · 客户管理').waitFor();

  // Move 所属公司 to position 1
  for (let i = 0; i < 4; i += 1) {
    const btn = page.getByRole('button', { name: '上移 所属公司 列', exact: true });
    if (await btn.isDisabled()) break;
    await btn.click();
  }

  // Hide 创建时间 column
  const createdVisible = page.locator('li', { hasText: 'created_at' }).getByLabel('显示列');
  await createdVisible.uncheck();

  // Switch company widget from input to textarea and colSpan=2
  const companyWidget = page.locator('select[id$="-form-company-widget"]');
  await companyWidget.selectOption('textarea');
  const companySpan = page.locator('select[id$="-form-company-span"]');
  await companySpan.selectOption('2');

  // Save -> preview -> approve v2
  await button(page, '保存并预览审批').click();
  await page.getByText('批准并应用').waitFor();
  await page.getByText('本次变更无需执行 SQL。').waitFor();
  await page.locator('details', { hasText: '调整顺序' }).locator('summary').click();
  await page.getByText(/调整顺序/).first().waitFor();
  await button(page, '批准并应用').click();
  await button(page, '确认批准').click();

  // Verify v2 rendered with new order, hidden created_at, and textarea widget
  await page.getByText('v2').first().waitFor();
  await page.getByText('星河科技').first().waitFor();
  const headersV2 = await page.locator('table thead th').allInnerTexts();
  assert.ok(headersV2[0].includes('所属公司'), `Expected 所属公司 first in v2, got ${JSON.stringify(headersV2)}`);
  assert.ok(!headersV2.some(h => h.includes('创建时间')), `Expected 创建时间 hidden in v2, got ${JSON.stringify(headersV2)}`);

  await page.getByRole('button', { name: /^新增/ }).first().click();
  const companyTagV2 = await page.getByRole('dialog').getByLabel('所属公司').evaluate(el => el.tagName.toLowerCase());
  assert.equal(companyTagV2, 'textarea');
  await button(page, '取消').click();

  // Rollback v2 -> v1 (publishes v3) directly from visual configurator
  await button(page, '配置视图').click();
  await page.getByLabel('回退历史版本').selectOption('1');
  await button(page, '生成回退提案').click();
  await button(page, '批准并应用').click();
  await button(page, '确认批准').click();

  // Verify v3 restored original order, created_at visibility, and <input> widget while preserving data
  await page.getByText('v3').first().waitFor();
  await page.getByText('星河科技').first().waitFor();
  const headersV3 = await page.locator('table thead th').allInnerTexts();
  assert.ok(!headersV3[0].includes('所属公司'), `Expected original order restored in v3, got ${JSON.stringify(headersV3)}`);
  assert.ok(headersV3.some(h => h.includes('创建时间')), `Expected 创建时间 restored in v3, got ${JSON.stringify(headersV3)}`);

  await page.getByRole('button', { name: /^新增/ }).first().click();
  const companyTagV3 = await page.getByRole('dialog').getByLabel('所属公司').evaluate(el => el.tagName.toLowerCase());
  assert.equal(companyTagV3, 'input');
  await button(page, '取消').click();

  // Verify read-only user cannot see 配置视图 and direct reorder patch returns 403
  await button(page, '退出').click();
  await login('reader@example.test');
  await button(page, '客户管理').click();
  await page.getByText('v3').first().waitFor();
  assert.equal(await page.getByRole('button', { name: '配置视图', exact: true }).count(), 0);
  const deniedStatus = await page.evaluate(async () => {
    const sess = await (await fetch('/api/session')).json();
    const res = await fetch('/api/proposals', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': sess.csrfToken,
        'Idempotency-Key': 'm41-reader-deny',
      },
      body: JSON.stringify({
        schemaVersion: '1.0',
        resource: 'customers',
        baseRevision: 3,
        summary: 'Unauthorized reorder',
        operations: [{ op: 'reorder_view_columns', fields: ['company', 'full_name', 'phone', 'status', 'created_at'] }],
      }),
    });
    return res.status;
  });
  assert.equal(deniedStatus, 403);
  assert.equal(sql("SELECT current_revision FROM forma_sys.sys_schemas WHERE resource='customers'"), '3');

  console.log('M4-1 visual configurator E2E PASSED! (v1 -> v2 reorder/hide/textarea -> v3 rollback + reader 403)');
} finally {
  if (browser) await browser.close();
  compose(['--profile', 'full', 'down', '--volumes', '--rmi', 'local']);
}
