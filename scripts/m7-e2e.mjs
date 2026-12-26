// Single-user M7 baseline. New disposable database, synthetic data and loopback provider only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = fileURLToPath(new URL('../', import.meta.url));
const project = 'forma-m7-e2e-' + randomBytes(6).toString('hex');
const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const origin = 'http://127.0.0.1:' + socket.address().port;
const env = { ...process.env, COMPOSE_DISABLE_ENV_FILE: '1', COMPOSE_PROFILES: '',
  WEB_PORT: String(socket.address().port), BFF_ORIGIN: origin, BFF_PORT: '0',
  POSTGRES_PORT: '0', PREVIEW_PORT: '0', REDIS_PORT: '0', POSTGRES_USER: 'forma_admin',
  POSTGRES_DB: 'forma', FORMA_OPERATOR_EMAIL: 'admin@example.test', AI_ROUTER_MODE: 'openai',
  JWT_ACCESS_TTL_SECONDS: '900', JWT_ISSUER: 'forma-core', FORMA_ADMIN_WRITES_DISABLED: '' };
socket.close();
for (const key of ['POSTGRES_PASSWORD', 'POSTGRES_CORE_PASSWORD', 'POSTGRES_READONLY_PASSWORD',
  'PREVIEW_ADMIN_PASSWORD', 'PREVIEW_PASSWORD', 'CORE_BFF_KEY', 'CORE_AI_KEY',
  'JWT_ED25519_SEED', 'CORE_MODEL_KEY']) env[key] = randomBytes(32).toString('hex');
const password = randomBytes(24).toString('hex');
const cached = process.argv.includes('--local-images');
const images = ['migrate', 'core-engine', 'bff', 'web', 'ai-orchestrator'];
const overrides = Object.fromEntries(images.map(name => [name, { image: 'forma-' + name + ':latest' }]));
overrides['ai-orchestrator'].volumes = ['../services/ai-orchestrator/app:/app/app:ro',
  '../services/ai-orchestrator/forma:/app/forma:ro', '../contracts/json-schema:/app/contracts/json-schema:ro'];
function compose(args, input) {
  const overlay = cached && ['up', 'down'].includes(args[0]);
  if (overlay) input = JSON.stringify({ services: overrides });
  return execFileSync('docker', ['compose', '-p', project, '-f', 'deploy/docker-compose.yml',
    '-f', 'deploy/compose.models-test.yml', ...(overlay ? ['-f', '-'] : []), '--profile', 'full', ...args],
  { cwd: root, env, input, windowsHide: true, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] }).trim();
}
const report = { project, started: new Date().toISOString(),
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), samples: [] };
let browser;
try {
  console.log('Starting', project);
  compose(['up', ...(cached ? ['--no-build', '--pull', 'never'] : ['--build']), '-d', '--wait', '--wait-timeout', '160', 'web', 'ai-orchestrator']);
  report.images = JSON.parse(execFileSync('docker', ['image', 'inspect', ...images.map(name =>
    (cached ? 'forma' : project) + '-' + name + ':latest')], {encoding: 'utf8'})).map(({Id, Created}, i) => ({service:images[i], Id, Created}));
  report.mode = cached ? 'prebuilt with workspace Python mounted read-only' : 'built from workspace';
  compose(['exec', '-T', '-e', 'FORMA_OPERATOR_EMAIL', '-e', 'FORMA_ADMIN_FIELD_KEYS=customers.phone',
    'core-engine', '/core-engine', 'bootstrap-admin'], password + '\n');
  // The historical fixture predates the mandatory route resource and the current generation prompt.
  // Adapt its deterministic loopback responses in memory only. No source or real credentials are changed.
  const stub = readFileSync(root + 'services/ai-orchestrator/tests/model_stub.py', 'utf8')
    .replace('单表结构设计助手', '单表结构、视图与动作设计助手')
    .replace('reply = json.dumps({"intent": intent})', `question = json.loads(user_content)["question"]
                intent = {"帮我看看。":"clarify","按客户状态统计人数。":"query","给客户列表增加导出 Excel 按钮。":"change"}[question]
                reply = json.dumps({"intent":intent,"resource":"customers" if intent != "clarify" else "","reply":"请明确要查询的资源。" if intent == "clarify" else ""})`);
  assert(stub.includes('请明确要查询的资源。'));
  compose(['exec', '-d', 'ai-orchestrator', 'python', '-c', stub]);
  browser = await chromium.launch({ channel: process.env.FORMA_BROWSER_CHANNEL || 'chrome' });
  report.browser = browser.version();
  const page = await browser.newPage({ baseURL: origin });
  page.setDefaultTimeout(15000);
  const button = (name, root = page) => root.getByRole('button', { name, exact: true }).first();
  await page.goto(origin);
  await page.getByLabel('邮箱').fill(env.FORMA_OPERATOR_EMAIL);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await button('登录').click();
  await button('模型配置').click();
  await button('新增模型').click();
  for (const [label, value] of Object.entries({ 显示名称: 'm7-stub', 'Base URL': 'http://127.0.0.1:18765/a/v1',
    '模型 ID': 'a', 'API Key': 'test-secret-a' })) await page.getByLabel(label).fill(value);
  await button('保存').click();
  const card = page.getByRole('article', { name: 'm7-stub', exact: true });
  await button('设为默认', card).click();
  await button('清空默认', card).waitFor();
  // Capture elapsed browser time only. Never retain headers, identifiers in URLs, or actual response bodies.
  await page.evaluate(() => {
    const original = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const t = window.trace;
      if (!t || !/\/(test|sessions|messages)$/.test(String(args[0]))) return original(...args);
      const path = String(args[0]).split('/').pop();
      const mark = name => t.events.push([name, +(performance.now() - t.start).toFixed(2)]);
      mark(path + '.start');
      const res = await original(...args);
      mark(path + '.' + res.status);
      if (path === 'messages') {
        const reader = res.clone().body.pipeThrough(new TextDecoderStream()).getReader();
        (async () => {
          let text = '';
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            text += chunk.value;
            const parts = text.split(/\r?\n\r?\n/);
            text = parts.pop();
            for (const part of parts) {
              const event = /^event:\s*(\w+)/m.exec(part)?.[1];
              if (event) mark('sse.' + event);
            }
          }
          mark('stream.end');
        })();
      }
      return res;
    };
  });
  let calls = 0;
  async function measure(scenario, target, visible, expect) {
    await target.evaluate((el, visible) => {
      el.addEventListener('click', () => {
        const t = window.trace = { start: performance.now(), events: [] };
        if (visible) {
          const observer = new MutationObserver(() => {
            if (!document.body.textContent.includes(visible)) return;
            t.events.push(['dom.result', +(performance.now() - t.start).toFixed(2)]);
            observer.disconnect();
          });
          observer.observe(document.body, { subtree: true, childList: true, characterData: true });
        }
      }, { once: true });
    }, visible);
    await target.click();
    await page.waitForFunction(expected => window.trace.events.some(([k]) => k === expected),
      visible ? 'stream.end' : 'test.200');
    const events = await page.evaluate(() => window.trace.events);
    const requests = compose(['exec', '-T', 'ai-orchestrator', 'cat', '/tmp/requests.jsonl']).split('\n').map(line => JSON.parse(line));
    assert(requests.every(([, model, , valid]) => model === 'a' && valid));
    const record = { scenario, calls: requests.length - calls, events };
    calls = requests.length;
    console.log(JSON.stringify(record));
    assert(events.some(([event]) => event === expect));
    if (visible) {
      await page.waitForFunction(() => window.trace.events.some(([k]) => k === 'dom.result'));
      record.events = await page.evaluate(() => window.trace.events);
      assert(!events.some(([k]) => k === 'sse.error'));
    }
    report.samples.push(record);
    await page.evaluate(() => { window.trace = null; });
  }
  await measure('probe', button('测试连接', card), '', 'test.200');
  const data = JSON.parse(readFileSync(root + 'examples/schemas/customer/data.json', 'utf8'));
  data.revision = 0;
  await page.evaluate(async data => {
    const session = await (await fetch('/api/session')).json();
    async function post(url, body) {
      const res = await fetch(url, { method: 'POST', body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken, 'Idempotency-Key': crypto.randomUUID() } });
      if (!res.ok) throw new Error('seed ' + res.status);
      return res.json();
    }
    const { proposal } = await post('/api/proposals', { schemaVersion: '1.0', resource: 'customers', baseRevision: 0,
      summary: 'Create customers', operations: [{ op: 'create_resource', dataSchema: data }] });
    await post('/api/proposals/' + proposal.proposalId + '/approve', { baseRevision: 0, planHash: proposal.planHash });
    for (const [i, status] of ['active', 'lead'].entries()) {
      await post('/api/resources/customers/records', { payload: { full_name: '样例' + i, phone: '1390000000' + i, status } });
    }
  }, data);
  await button('刷新目录').click();
  await button('客户管理').waitFor();
  await button('AI 助手').click();
  for (const [scenario, question, visible, event] of [
    ['clarify', '帮我看看。', '请明确要查询的资源。', 'text'],
    ['query', '按客户状态统计人数。', '2 组结果', 'answer'],
    ['proposal', '给客户列表增加导出 Excel 按钮。', '可信提案审批卡', 'proposal'],
  ]) {
    if (scenario !== 'clarify') await button('新建对话').click();
    await page.getByLabel('向 AI 助手提问或提出表结构变更').fill(question);
    await measure(scenario, button('发送'), visible, 'sse.' + event);
  }
  await button('批准并应用').waitFor();
  report.finished = new Date().toISOString();
  const dir = root + 'examples/demos/m7-baseline/e2e/';
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + project + '.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
} finally {
  try { await browser?.close(); }
  finally { compose(['down', '--volumes', ...(cached ? [] : ['--rmi', 'local'])]); }
}
