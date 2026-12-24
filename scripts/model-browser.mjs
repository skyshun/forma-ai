import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const button = (root, name) => root.getByRole('button', { name, exact: true });
const base = code => 'http://127.0.0.1:18765/' + code + '/v1';
const synthetic = 'test-secret-';

export async function verifyModels({ compose, sql, env, python, root }) {
  const origin = env.BFF_ORIGIN;
  const browser = await chromium.launch({ channel: process.env.FORMA_BROWSER_CHANNEL || 'chrome' });
  const page = await browser.newPage({ baseURL: origin });
  page.setDefaultTimeout(12000);
  const card = name => page.getByRole('article', { name, exact: true });
  const action = (name, label) => button(card(name), label).click();
  const sent = [];
  const requests = () => compose(['exec', '-T', 'ai-orchestrator', 'cat', '/tmp/requests.jsonl'])
    .split(/\r?\n/).map(line => JSON.parse(line));

  function route(code) {
    execFileSync(python, ['-c', "import runpy; runpy.run_path('tests/model_route.py', run_name='__main__')"], {
      cwd: root + 'services/ai-orchestrator', windowsHide: true, stdio: 'inherit',
      env: {
        ...env, EXPECT_MODEL: code,
        FORMA_TEST_GRPC_ADDR: compose(['port', 'core-engine', '50051']),
        FORMA_TEST_AI_ADDR: compose(['port', 'ai-orchestrator', '8000']),
      },
    });
    if (code !== 'none') sent.push(['/' + code + '/v1/chat/completions', code, false, true]);
    assert.deepEqual(requests(), sent);
    console.log('Verified next route:', code);
  }

  async function login(email) {
    await page.getByLabel('邮箱').fill(email);
    await page.getByLabel('密码', { exact: true }).fill(env.FORMA_TEST_PASSWORD);
    await button(page, '登录').click();
    await button(page, '退出').waitFor();
  }
  async function create(code, valid) {
    await button(page, '新增模型').click();
    await page.getByLabel('显示名称').fill(code);
    await page.getByLabel('Base URL').fill(base(code));
    await page.getByLabel('模型 ID').fill(code);
    await page.getByLabel('API Key').fill(synthetic + (valid ? code : 'invalid'));
    await button(page, '保存').click();
    await card(code).waitFor();
  }
  async function probe(code, valid) {
    const response = page.waitForResponse(r => r.url().endsWith('/test'));
    await action(code, '测试连接');
    const result = await response;
    assert.equal(result.status(), valid ? 200 : 503);
    assert.ok(!(await result.text()).includes(synthetic));
    sent.push(['/' + code + '/v1/chat/completions', code, true, valid]);
    assert.deepEqual(requests(), sent);
  }
  async function select(code) {
    await action(code, '设为默认');
    await button(card(code), '清空默认').waitFor();
    route(code);
  }
  try {
    compose(['exec', '-d', '-T', 'ai-orchestrator', 'python', '/tmp/model_stub.py']);
    await page.goto('/');
    await login(env.FORMA_OPERATOR_EMAIL);
    await button(page, '模型配置').click();
    await create('a', true);
    await probe('a', true);
    await select('a');
    await create('b', false);
    await probe('b', false);
    await action('b', '编辑');
    assert.equal(await page.getByLabel('API Key').inputValue(), '');
    await page.getByLabel('API Key').fill(synthetic + 'b');
    await button(page, '保存').click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await probe('b', true);
    await select('b');
    const configs = await page.request.get('/api/models');
    assert.ok(!(await configs.text()).includes(synthetic));
    const { models } = await configs.json();
    assert.equal(models.length, 2);
    const selected = models.find(m => m.isDefault);
    assert.equal(selected.modelId, 'b');
    assert.equal(selected.version, 2);
    console.log('Active model', selected.id, selected.modelId, 'version', selected.version);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1280, height: 800 });
    compose(['restart', 'core-engine']);
    compose(['up', '-d', '--wait', '--no-deps', 'core-engine']);
    await page.reload();
    await button(page, '模型配置').click();
    await button(card('b'), '清空默认').waitFor();
    route('b');
    await action('b', '清空默认');
    await button(card('b'), '设为默认').waitFor();
    route('none');
    await action('b', '停用');
    await button(card('b'), '启用').waitFor();
    await action('b', '启用');
    await button(card('b'), '停用').waitFor();
    await action('b', '删除');
    await button(page, '确认删除').click();
    await card('b').waitFor({ state: 'hidden' });
    await button(page, '退出').click();
    await login('reader@example.test');
    assert.equal(await button(page, '模型配置').count(), 0);
    const session = await (await page.request.get('/api/session')).json();
    const headers = { 'X-CSRF-Token': session.csrfToken, Origin: origin };
    assert.equal((await page.request.get('/api/models')).status(), 403);
    assert.equal((await page.request.post('/api/models/default', { headers, data: { id: '' } })).status(), 403);
    assert.equal((await page.request.post('/api/models/' + selected.id + '/test', { headers, data: {} })).status(), 403);
    assert.equal(sql("SELECT count(*) FROM forma_sys.sys_audit_logs WHERE action LIKE '%/ReportModelTest' AND metadata->>'result'='ConnectionFailed'"), '1');
    assert.equal(sql("SELECT count(*) FROM forma_sys.sys_audit_logs WHERE action LIKE '%/ReportModelTest' AND metadata->>'result'='OK'"), '2');
    assert.equal(sql("SELECT count(*) FROM forma_sys.sys_audit_logs WHERE metadata::text LIKE '%test-secret-%'"), '0');
    assert.equal(sql("SELECT count(*) FROM forma_sys.sys_models WHERE position(convert_to('test-secret-', 'UTF8') in key_ciphertext) > 0"), '0');
    assert.ok(!compose(['logs', '--no-color', 'ai-orchestrator', 'core-engine', 'bff']).includes(synthetic));
    console.log('Model settings, restart, cleanup, RBAC, redaction and audit passed.');
  } finally {
    await browser.close();
  }
}
