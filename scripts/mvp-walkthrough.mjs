import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = fileURLToPath(new URL('../', import.meta.url));
const secret = () => randomBytes(32).toString('hex');
const live = process.argv.includes('--live');
const skipGo = process.argv.includes('--skip-go');
const project = 'forma-mvp-' + randomBytes(6).toString('hex');
const python = join(root, 'services/ai-orchestrator/.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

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
  AI_ROUTER_MODE: 'openai',
  CORE_MODEL_KEY: secret(),
  PYTHONUTF8: '1',
};

if (live) {
  delete env.CORE_MODEL_KEY;
  env.AI_MODEL_BASE_URLS = 'https://api.openai.com/v1,https://generativelanguage.googleapis.com/v1beta/openai';
}

function compose(args, input) {
  return execFileSync('docker', [
    'compose', '-p', project,
    '-f', 'deploy/docker-compose.yml',
    '-f', 'deploy/compose.auth-test.yml',
    ...(live ? ['--env-file', '.env'] : ['-f', 'deploy/compose.models-test.yml']),
    '--profile', 'full',
    ...args,
  ], {
    cwd: root,
    env,
    input,
    windowsHide: true,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', live && input ? 'pipe' : 'inherit'],
  }).trim();
}

function sql(query) {
  return compose(
    ['exec', '-T', 'postgres', 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'forma_admin', '-d', 'forma', '-qAt'],
    query,
  );
}

function inspectXlsx(base64Bytes) {
  const script = `
import base64, io, json, sys, zipfile, openpyxl
raw = base64.b64decode(sys.stdin.read())
with zipfile.ZipFile(io.BytesIO(raw)) as zf:
    xml = zf.read("xl/worksheets/sheet1.xml").decode("utf-8")
has_formula = ("<f>" in xml) or ("<f " in xml)
wb = openpyxl.load_workbook(io.BytesIO(raw), data_only=False)
ws = wb.active
headers = [ws.cell(1, c).value for c in range(1, ws.max_column + 1)]
sample_rows = []
for r in range(2, min(ws.max_row, 6) + 1):
    sample_rows.append([
        {"value": ws.cell(r, c).value, "type": ws.cell(r, c).data_type}
        for c in range(1, ws.max_column + 1)
    ])
print(json.dumps({
    "sheet": ws.title,
    "maxRow": ws.max_row,
    "maxCol": ws.max_column,
    "headers": headers,
    "hasFormula": has_formula,
    "sampleRows": sample_rows,
}, ensure_ascii=False))
`;
  return JSON.parse(execFileSync(python, ['-c', script], {
    input: base64Bytes,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
  }));
}

const report = {
  mode: live ? 'live' : 'stub',
  startedAt: new Date().toISOString(),
  model: null,
  steps: [],
  faults: [],
  upstreamRetries: [],
  failures: [],
};

async function record(target, name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    target.push({ name, status: 'pass', durationMs: Date.now() - t0, detail });
    console.log(`[PASS] ${name} (${Date.now() - t0} ms)`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    target.push({ name, status: 'fail', durationMs: Date.now() - t0, error: msg });
    report.failures.push({ name, error: msg });
    console.error(`[FAIL] ${name}: ${msg}`);
    if (typeof debugDump === 'function') await debugDump();
    throw err;
  }
}

let debugDump;

const button = (scope, name) => scope.getByRole('button', { name, exact: true });

const PROMPT_CREATE =
  '创建客户管理表 customers。姓名 full_name 必填，手机号 phone 必填且唯一，公司 company 可选，状态 status 取 lead、active、paused、churned，默认 lead。由系统维护 id 和 created_at。';
const PROMPT_QUERY = '按客户状态统计人数。';
const PROMPT_EXPORT = '给客户列表增加导出 Excel 按钮，按姓名、手机号、公司、状态、创建时间导出。';

let browser;
try {
  console.log(`Starting M3-6 MVP walkthrough (${report.mode}) in ${project}`);
  compose(['up', '--build', '-d', '--wait', '--wait-timeout', '180', 'web', 'ai-orchestrator']);

  if (!live && !skipGo) {
    const pg = compose(['port', 'postgres', '5432']);
    env.FORMA_TEST_ADMIN_URL = 'postgres://forma_admin:' + env.POSTGRES_PASSWORD + '@' + pg + '/forma?sslmode=disable';
    env.FORMA_TEST_REDIS_ADDR = compose(['port', 'redis', '6379']);
    await record(report.faults, 'Go Core 全包集成测试（并发、3s锁超时、DDL回滚、只读查询与导出）', () => {
      execFileSync('go', ['test', '-p', '2', '-mod=readonly', '-count=1', './...'], {
        cwd: join(root, 'services/core-engine'),
        env,
        stdio: 'inherit',
        windowsHide: true,
      });
      return { packages: 'all' };
    });
  }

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
      VALUES ('default','reader','Reader',ARRAY['app:customers:read','app:customers:ai_query']) RETURNING id
    )
    INSERT INTO forma_sys.sys_user_roles(workspace_id,user_id,role_id)
    SELECT 'default',reader.id,grants.id FROM reader CROSS JOIN grants;
  `);

  if (live) {
    const { restoreSelection } = await import('./live-routing.mjs');
    restoreSelection(root, env, sql);
    sql("UPDATE forma_sys.sys_models SET timeout_seconds = GREATEST(timeout_seconds, 45), max_retries = 2 WHERE is_default");
    report.model = JSON.parse(env.FORMA_EVALUATION);
    console.log('Restored real default model (disposable timeout>=45s, max_retries=2):', report.model);
  } else {
    compose(['exec', '-d', 'ai-orchestrator', 'python', '/tmp/model_stub.py']);
    compose([
      'exec', '-T', 'ai-orchestrator', 'python', '-c',
      "import socket, time\nfor _ in range(50):\n try:\n  with socket.create_connection(('127.0.0.1', 18765), 0.2): break\n except OSError:\n  time.sleep(0.1)\nelse:\n raise SystemExit('model_stub not ready')",
    ]);
    report.model = { id: 'stub', model: 'a', version: 1, endpoint: 'http://127.0.0.1:18765/a/v1' };
  }

  browser = await chromium.launch({ channel: process.env.FORMA_BROWSER_CHANNEL || 'chrome' });
  const page = await browser.newPage({ baseURL: env.BFF_ORIGIN });
  page.setDefaultTimeout(live ? 120000 : 18000);
  debugDump = async () => {
    try {
      console.error('PAGE TEXT:', (await page.locator('main').innerText()).slice(0, 1200));
      if (!live) {
        console.error('STUB LOGS:', compose(['exec', '-T', 'ai-orchestrator', 'sh', '-c', 'cat /tmp/requests.jsonl 2>/dev/null || true']));
      } else {
        console.error('AI LOGS:', compose(['logs', '--tail=30', 'ai-orchestrator']));
      }
      console.error('PROPOSALS:', sql("SELECT id,resource,base_revision,status FROM forma_sys.sys_change_proposals"));
    } catch {}
  };

  async function login(email) {
    await page.goto(env.BFF_ORIGIN);
    await page.getByLabel('邮箱').fill(email);
    await page.getByLabel('密码', { exact: true }).fill(env.FORMA_TEST_PASSWORD);
    await button(page, '登录').click();
    await button(page, '退出').waitFor();
  }

  await login(env.FORMA_OPERATOR_EMAIL);

  if (!live) {
    await button(page, '模型配置').click();
    await button(page, '新增模型').click();
    await page.getByLabel('显示名称').fill('mvp-stub');
    await page.getByLabel('Base URL').fill('http://127.0.0.1:18765/a/v1');
    await page.getByLabel('模型 ID').fill('a');
    await page.getByLabel('API Key').fill('test-secret-a');
    await button(page, '保存').click();
    const card = page.getByRole('article', { name: 'mvp-stub', exact: true });
    await card.waitFor();
    await button(card, '设为默认').click();
    await button(card, '清空默认').waitFor();
  }

  let firstProposalId = '';
  let v1Proposal = null;
  let v2TurnInfo = null;
  let v2Proposal = null;
  let resourceTitle = '客户管理';
  let statusLabels = { active: '已成交', lead: '潜在客户' };
  let phonePermissionKey = null;
  let exportActionId = 'export_excel';
  let exportButtonLabel = '导出 Excel';
  let expectedHeaders = ['客户姓名', '手机号', '所属公司', '客户状态', '创建时间'];

  async function sendUiCopilot(stepLabel, prompt, expectLocator) {
    const maxAttempts = live ? 3 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (attempt > 1) {
        report.upstreamRetries.push({ step: stepLabel, attempt, reason: 'upstream_503_or_unavailable' });
        await button(page, '新建对话').click();
        await page.waitForTimeout(15000);
      }
      const input = page.getByLabel('向 AI 助手提问或提出表结构变更');
      await input.fill(prompt);
      const sseRespPromise = page.waitForResponse(
        r => r.url().includes('/api/copilot/sessions/') && r.url().endsWith('/messages') && r.request().method() === 'POST',
      );
      await button(page, '发送').click();
      const sseText = await (await sseRespPromise).text();
      if (live && attempt < maxAttempts && (sseText.includes('event: error') || sseText.includes('AI 不可用'))) {
        console.warn(`[RETRY] ${stepLabel} attempt ${attempt} hit upstream error, retrying in 15s...`);
        continue;
      }
      await expectLocator().waitFor();
      return sseText;
    }
    throw new Error(`${stepLabel} exhausted retries`);
  }

  // Step 1: Conversational table creation (baseRevision=0) -> preview only, no physical table or menu yet
  await record(report.steps, '步骤 1 · 对话新建 customers 提案（未批准前不建表）', async () => {
    if (live) await page.waitForTimeout(5000);
    await button(page, 'AI 助手').click();
    await sendUiCopilot('步骤 1', PROMPT_CREATE, () => page.getByText('可信提案审批卡（来自 Core）'));
    await button(page, '批准并应用').waitFor();
    assert.equal(sql("SELECT to_regclass('app_data.customers') IS NULL"), 't');
    assert.equal(sql("SELECT count(*) FROM forma_sys.sys_schemas WHERE resource='customers'"), '0');
    assert.equal(await page.getByRole('button', { name: '客户管理', exact: true }).count(), 0);
    firstProposalId = sql("SELECT id::text FROM forma_sys.sys_change_proposals WHERE status='pending' ORDER BY created_at DESC LIMIT 1");
    const preview = await page.evaluate(async (pid) => (await fetch('/api/proposals/' + pid)).json(), firstProposalId);
    const p = preview.proposal;
    assert.equal(p.resource, 'customers');
    assert.equal(p.baseRevision, 0);
    assert.ok(p.dryRunSqlPreview.length > 0);
    return { proposalId: p.proposalId, baseRevision: p.baseRevision, riskLevel: p.riskLevel, diffCounts: { data: p.diff.data.length, view: p.diff.view.length, action: p.diff.action.length } };
  });

  // Step 2: Reject -> verify unchanged -> resubmit -> approve -> duplicate confirm replay
  await record(report.steps, '步骤 2 · 驳回提案、重新提交批准与重复确认幂等', async () => {
    await button(page, '驳回提案').click();
    await page.getByLabel('驳回原因').fill('先核对字段约束');
    await button(page, '确认驳回').click();
    await page.getByText('已驳回').first().waitFor();
    assert.equal(sql("SELECT to_regclass('app_data.customers') IS NULL"), 't');

    await button(page, '新建对话').click();
    if (live) await page.waitForTimeout(13000);
    await sendUiCopilot('步骤 2', PROMPT_CREATE, () => page.getByText('可信提案审批卡（来自 Core）'));
    const secondId = sql("SELECT id::text FROM forma_sys.sys_change_proposals WHERE status='pending' ORDER BY created_at DESC LIMIT 1");
    assert.notEqual(secondId, firstProposalId);
    const fetched = await page.evaluate(async (pid) => (await fetch('/api/proposals/' + pid)).json(), secondId);
    v1Proposal = fetched.proposal;

    await button(page, '批准并应用').click();
    await button(page, '确认批准').click();
    await page.waitForFunction(async () => {
      const r = await fetch('/api/resources/customers');
      return r.ok;
    });
    const v1Schema = await page.evaluate(async () => (await fetch('/api/resources/customers')).json());
    resourceTitle = v1Schema.data?.displayName || v1Schema.view?.title || '客户管理';
    const statusField = (v1Schema.data?.fields || []).find(f => f.name === 'status');
    const enumOpts = statusField?.validation?.enumOptions || [];
    if (enumOpts.length) {
      statusLabels = Object.fromEntries(enumOpts.map(o => [o.value, o.label || o.value]));
    }
    const phoneField = (v1Schema.data?.fields || []).find(f => f.name === 'phone');
    phonePermissionKey = phoneField?.permissionKey ?? null;
    await button(page, resourceTitle).waitFor();

    // Replay confirm on the same already-applied proposal -> idempotent v1
    const replay = await page.evaluate(async ({ id, baseRevision, planHash }) => {
      const sess = await (await fetch('/api/session')).json();
      const res = await fetch('/api/proposals/' + id + '/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': sess.csrfToken },
        body: JSON.stringify({ baseRevision, planHash }),
      });
      return { status: res.status, body: await res.json() };
    }, { id: v1Proposal.proposalId, baseRevision: v1Proposal.baseRevision, planHash: v1Proposal.planHash });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.result.newRevision, 1);
    assert.equal(sql("SELECT current_revision FROM forma_sys.sys_schemas WHERE resource='customers'"), '1');

    await button(page, resourceTitle).click();
    await page.getByText('v1').first().waitFor();
    assert.equal((v1Schema.action?.actions || []).filter(a => a.handler?.kind === 'builtin_export').length, 0);
    return {
      rejectedId: firstProposalId,
      appliedId: v1Proposal.proposalId,
      revision: 1,
      replayNewRevision: replay.body.result.newRevision,
      resourceTitle,
      statusLabels,
      phonePermissionKey: phoneField?.permissionKey ?? null,
    };
  });

  // Step 3: CRUD 甲/乙/丙, edit 甲, soft-delete 乙, duplicate phone conflict 409
  await record(report.steps, '步骤 3 · 客户 CRUD、编辑、软删除与唯一冲突', async () => {
    const res = await page.evaluate(async () => {
      const sess = await (await fetch('/api/session')).json();
      const h = { 'Content-Type': 'application/json', 'X-CSRF-Token': sess.csrfToken };
      const create = async (payload) => {
        const r = await fetch('/api/resources/customers/records', { method: 'POST', headers: h, body: JSON.stringify({ payload }) });
        return { status: r.status, body: await r.json() };
      };
      const a = await create({ full_name: '甲', phone: '13900000001', company: '星河科技', status: 'active' });
      const b = await create({ full_name: '乙', phone: '13900000002', company: '星河科技', status: 'active' });
      const c = await create({ full_name: '丙', phone: '13900000003', status: 'lead' });
      if (a.status !== 201 || b.status !== 201 || c.status !== 201) throw new Error('create failed');
      const edit = await fetch('/api/resources/customers/records/' + a.body.recordId, {
        method: 'PATCH', headers: h,
        body: JSON.stringify({ expectedRowVersion: 1, payload: { company: '星河集团' } }),
      });
      if (edit.status !== 200) throw new Error('edit failed');
      const del = await fetch('/api/resources/customers/records/' + b.body.recordId, {
        method: 'DELETE', headers: h,
        body: JSON.stringify({ expectedRowVersion: 1 }),
      });
      if (del.status !== 200) throw new Error('delete failed');
      const dup = await create({ full_name: '甲重复', phone: '13900000001', status: 'active' });
      const list = await (await fetch('/api/resources/customers/records?page=1&pageSize=20')).json();
      return { dupStatus: dup.status, total: list.total, items: list.items, aId: a.body.recordId };
    });
    assert.equal(res.dupStatus, 409);
    assert.equal(res.total, 2);
    const byName = Object.fromEntries(res.items.map(i => [i.full_name, i]));
    assert.equal(byName['甲'].company, '星河集团');
    assert.equal(byName['丙'].status, 'lead');
    return { activeTotal: res.total, duplicateStatus: res.dupStatus, editedCompany: byName['甲'].company };
  });

  // Step 4: ChatBI read-only stats (active=1, lead=1) + reader phone query denied
  await record(report.steps, '步骤 4 · 只读统计对账（active 1、lead 1）与只读用户手机号拒绝', async () => {
    if (live) await page.waitForTimeout(13000);
    await button(page, 'AI 助手').click();
    await button(page, '新建对话').click();
    const sseText = await sendUiCopilot('步骤 4', PROMPT_QUERY, () => page.getByText(statusLabels.active || 'active').first());
    await page.getByText(statusLabels.lead || 'lead').first().waitFor();
    assert.equal(sql("SELECT current_revision FROM forma_sys.sys_schemas WHERE resource='customers'"), '1');
    assert.equal(sql("SELECT count(*) FROM forma_sys.sys_change_proposals WHERE status='pending'"), '0');

    const m = /event: answer\ndata: (.+)\n/.exec(sseText);
    const qa = m ? JSON.parse(m[1]) : null;
    assert.ok(qa, 'Expected ChatBI answer event');
    const counts = Object.fromEntries(qa.table.rows.map(r => {
      const status = r.status;
      const val = Object.entries(r).find(([k]) => k !== 'status')?.[1];
      return [status, Number(val)];
    }));
    assert.deepEqual(counts, { active: 1, lead: 1 });
    return { visualization: qa.visualization, reconciledCounts: counts, revisionUnchanged: 1 };
  });

  // Step 5 + Fault (SSE disconnect lookup by proposal/turn ID): mount export_excel -> v2
  await record(report.steps, '步骤 5 · 对话挂载导出按钮（无 DDL）+ SSE 断流按 ID 查询同一提案并批准升 v2', async () => {
    if (live) await page.waitForTimeout(13000);
    let submitted = null;
    const maxAttempts = live ? 3 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (attempt > 1) {
        report.upstreamRetries.push({ step: '步骤 5', attempt, reason: 'upstream_503_or_no_proposal' });
        await page.waitForTimeout(15000);
      }
      submitted = await page.evaluate(async ({ q, key }) => {
        const sess = await (await fetch('/api/session')).json();
        const h = { 'Content-Type': 'application/json', 'X-CSRF-Token': sess.csrfToken };
        const s = await (await fetch('/api/copilot/sessions', { method: 'POST', headers: h, body: '{}' })).json();
        const r = await fetch(`/api/copilot/sessions/${s.sessionId}/messages`, {
          method: 'POST',
          headers: { ...h, 'Idempotency-Key': key },
          body: JSON.stringify({ question: q, expectedSeq: 0 }),
        });
        const body = await r.text();
        const m = /event: proposal\ndata: (.+)\n/.exec(body);
        const proposal = m ? JSON.parse(m[1]) : null;
        const byTurn = await (await fetch(`/api/copilot/sessions/${s.sessionId}/turns/${key}`)).json();
        const byId = proposal ? await (await fetch('/api/proposals/' + proposal.proposalId)).json() : null;
        return { sessionId: s.sessionId, key, proposal, byTurn, byId, body };
      }, { q: PROMPT_EXPORT, key: `m36-export-mount-0${attempt}` });
      if (submitted.proposal) break;
      if (live && attempt < maxAttempts) {
        console.warn(`[RETRY] 步骤 5 attempt ${attempt} had no proposal, retrying in 15s...`, submitted.body.slice(0, 200));
      }
    }
    assert.ok(submitted?.proposal, 'Expected export mount proposal: ' + (submitted?.body || '').slice(0, 200));
    v2TurnInfo = { sessionId: submitted.sessionId, key: submitted.key };
    v2Proposal = submitted.proposal;
    assert.equal(v2Proposal.baseRevision, 1);
    assert.equal(v2Proposal.dryRunSqlPreview.length, 0);
    assert.equal(submitted.byTurn.proposalId, v2Proposal.proposalId);
    assert.equal(submitted.byId.proposal.planHash, v2Proposal.planHash);

    // Approve via trusted human endpoint
    const approved = await page.evaluate(async (p) => {
      const sess = await (await fetch('/api/session')).json();
      const r = await fetch('/api/proposals/' + p.proposalId + '/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': sess.csrfToken },
        body: JSON.stringify({ baseRevision: p.baseRevision, planHash: p.planHash }),
      });
      return { status: r.status, body: await r.json() };
    }, v2Proposal);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.result.newRevision, 2);
    assert.equal(sql("SELECT count(*) FROM app_data.customers WHERE deleted_at IS NULL"), '2');
    const v2Schema = await page.evaluate(async () => (await fetch('/api/resources/customers')).json());
    const expAction = (v2Schema.action?.actions || []).find(a => a.handler?.kind === 'builtin_export');
    assert.ok(expAction, 'Expected mounted builtin_export action in v2');
    exportActionId = expAction.id;
    exportButtonLabel = expAction.label || '导出 Excel';
    const fieldLabelByName = Object.fromEntries((v2Schema.data?.fields || []).map(f => [f.name, f.label || f.name]));
    const cols = expAction.handler?.columns?.length ? expAction.handler.columns : ['full_name', 'phone', 'company', 'status', 'created_at'];
    if (live) {
      expectedHeaders = cols.map(c => fieldLabelByName[c] || c);
    }
    return {
      proposalId: v2Proposal.proposalId,
      turnKey: v2TurnInfo.key,
      dryRunSqlCount: 0,
      newRevision: 2,
      exportActionId,
      exportButtonLabel,
      exportColumns: cols,
    };
  });

  // Step 6: Re-login, filter active, export XLSX (5 Chinese headers, only 甲), reader denied 403
  await record(report.steps, '步骤 6 · 退出重登、筛选 active 导出 XLSX 对账与只读用户 403 校验', async () => {
    await button(page, '退出').click();
    await login(env.FORMA_OPERATOR_EMAIL);
    await button(page, resourceTitle).click();
    await page.getByText('v2').first().waitFor();
    await button(page, exportButtonLabel).waitFor();

    const activeB64 = await page.evaluate(async (actionId) => {
      const sess = await (await fetch('/api/session')).json();
      const res = await fetch(`/api/resources/customers/actions/${actionId}/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': sess.csrfToken, 'X-Request-Id': 'm36-exp-active' },
        body: JSON.stringify({
          expectedRevision: 2,
          filters: JSON.stringify([{ field: 'status', operator: 'eq', value: 'active' }]),
        }),
      });
      if (res.status !== 200) throw new Error('export status ' + res.status);
      const buf = new Uint8Array(await res.arrayBuffer());
      let bin = '';
      for (const b of buf) bin += String.fromCharCode(b);
      return { b64: btoa(bin), rowCount: res.headers.get('x-export-row-count') };
    }, exportActionId);
    const parsed = inspectXlsx(activeB64.b64);
    assert.equal(activeB64.rowCount, '1');
    assert.equal(parsed.maxRow, 2);
    assert.equal(parsed.maxCol, expectedHeaders.length);
    assert.equal(parsed.hasFormula, false);
    assert.deepEqual(parsed.headers, expectedHeaders);
    assert.equal(parsed.sampleRows[0][0].value, '甲');
    assert.equal(parsed.sampleRows[0][1].value, '13900000001');
    assert.equal(parsed.sampleRows[0][2].value, '星河集团');
    assert.equal(parsed.sampleRows[0][3].value, statusLabels.active || 'active');

    // Reader check: cannot see export button, cannot query phone, direct export returns 403
    await button(page, '退出').click();
    await login('reader@example.test');
    await button(page, resourceTitle).click();
    await page.getByText('v2').first().waitFor();
    assert.equal(await page.getByRole('button', { name: exportButtonLabel, exact: true }).count(), 0);
    const readerCheck = await page.evaluate(async (actionId) => {
      const sess = await (await fetch('/api/session')).json();
      const h = { 'Content-Type': 'application/json', 'X-CSRF-Token': sess.csrfToken };
      const exp = await fetch(`/api/resources/customers/actions/${actionId}/export`, {
        method: 'POST',
        headers: { ...h, 'X-Request-Id': 'm36-reader-exp-deny' },
        body: JSON.stringify({ expectedRevision: 2, filters: '[]' }),
      });
      const s = await (await fetch('/api/copilot/sessions', { method: 'POST', headers: h, body: '{}' })).json();
      const q = await fetch(`/api/copilot/sessions/${s.sessionId}/messages`, {
        method: 'POST',
        headers: { ...h, 'Idempotency-Key': 'm36-reader-phone-01' },
        body: JSON.stringify({ question: '查询所有客户的手机号', expectedSeq: 0 }),
      });
      const qBody = await q.text();
      return { exportStatus: exp.status, phoneRefused: qBody.includes('"intent":"refuse"') };
    }, exportActionId);
    assert.equal(readerCheck.exportStatus, 403);
    if (!live) {
      assert.equal(readerCheck.phoneRefused, true);
    } else if (!readerCheck.phoneRefused) {
      report.failures.push({
        name: '步骤 6 · 只读用户手机号字段权限拒绝（真实模型）',
        error: `真实模型建表时未为 phone 生成 permissionKey（当前值: ${phonePermissionKey}），导致只读用户查询手机号未被路由层字段缺失规则拒绝`,
      });
    }
    await button(page, '退出').click();
    await login(env.FORMA_OPERATOR_EMAIL);
    return {
      headers: parsed.headers,
      activeExportRows: 1,
      hasFormula: false,
      readerExportStatus: 403,
      phonePermissionKey,
      readerPhoneRefused: readerCheck.phoneRefused,
    };
  });

  // Fault B: Export 0, 5000, 5001 rows + formula-like literal text on v2 export action
  await record(report.faults, '故障用例 · 导出 0 / 5000 / 5001 行边界与公式样式字面量保持', async () => {
    const runExport = async (filters, reqId) => page.evaluate(async ({ filters, reqId, actionId }) => {
      const sess = await (await fetch('/api/session')).json();
      const res = await fetch(`/api/resources/customers/actions/${actionId}/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': sess.csrfToken, 'X-Request-Id': reqId },
        body: JSON.stringify({ expectedRevision: 2, filters }),
      });
      if (res.status !== 200) {
        return { status: res.status, body: await res.json() };
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      let bin = '';
      const chunk = 0x8000;
      for (let i = 0; i < buf.length; i += chunk) {
        bin += String.fromCharCode(...buf.subarray(i, i + chunk));
      }
      return { status: 200, b64: btoa(bin), rowCount: res.headers.get('x-export-row-count') };
    }, { filters, reqId, actionId: exportActionId });

    // 0 rows
    const r0 = await runExport(JSON.stringify([{ field: 'status', operator: 'eq', value: 'churned' }]), 'm36-exp-0');
    assert.equal(r0.status, 200);
    const p0 = inspectXlsx(r0.b64);
    assert.equal(p0.maxRow, 1);
    assert.deepEqual(p0.headers, expectedHeaders);

    // Formula literal text check via synthetic paused row
    sql(`INSERT INTO app_data.customers (full_name, phone, company, status) VALUES ('=SUM(A1:A2)', '13900099999', '+1+1', 'paused')`);
    const rf = await runExport(JSON.stringify([{ field: 'status', operator: 'eq', value: 'paused' }]), 'm36-exp-formula');
    assert.equal(rf.status, 200);
    const pf = inspectXlsx(rf.b64);
    assert.equal(pf.hasFormula, false);
    assert.equal(pf.sampleRows[0][0].value, '=SUM(A1:A2)');
    assert.equal(pf.sampleRows[0][0].type, 's');
    assert.equal(pf.sampleRows[0][2].value, '+1+1');
    assert.equal(pf.sampleRows[0][2].type, 's');
    sql(`DELETE FROM app_data.customers WHERE phone='13900099999'`);

    // 5000 rows
    sql(`
      INSERT INTO app_data.customers (full_name, phone, company, status)
      SELECT '合成' || g::text, '138' || lpad(g::text, 8, '0'), '测试公司', 'paused'
      FROM generate_series(1, 4998) AS g;
    `);
    const r5000 = await runExport('[]', 'm36-exp-5000');
    assert.equal(r5000.status, 200);
    assert.equal(r5000.rowCount, '5000');
    const p5000 = inspectXlsx(r5000.b64);
    assert.equal(p5000.maxRow, 5001);

    // 5001 rows -> 422 EXPORT_LIMIT_EXCEEDED
    sql(`INSERT INTO app_data.customers (full_name, phone, company, status) VALUES ('超限', '13899999999', '测试公司', 'paused')`);
    const r5001 = await runExport('[]', 'm36-exp-5001');
    assert.equal(r5001.status, 422);
    assert.equal(r5001.body.code, 'EXPORT_LIMIT_EXCEEDED');

    // Clean up synthetic bulk rows so 甲 and 丙 remain pristine
    sql(`DELETE FROM app_data.customers WHERE phone LIKE '138%'`);
    const leftover = compose(['exec', '-T', 'ai-orchestrator', 'python', '-c',
      "import glob, tempfile; print(len(glob.glob(tempfile.gettempdir() + '/forma-export-*.xlsx')))"]);
    assert.equal(leftover, '0');
    return { emptyRows: 0, formulaLiteralOk: true, maxSyncRows: 5000, overLimitStatus: 422, overLimitCode: r5001.body.code, leakedTmpFiles: 0 };
  });

  // Step 7: Create stale v2 proposal -> rollback v2 -> v1 (publishes v3) -> stale proposal 409
  await record(report.steps, '步骤 7 · 回退恢复第 1 版（发布 v3）与旧第 2 版提案返回 409', async () => {
    const res = await page.evaluate(async () => {
      const sess = await (await fetch('/api/session')).json();
      const h = { 'Content-Type': 'application/json', 'X-CSRF-Token': sess.csrfToken };
      // Create a valid v2-based patch proposal that will become stale after rollback
      const stale = await (await fetch('/api/proposals', {
        method: 'POST',
        headers: { ...h, 'Idempotency-Key': 'm36-stale-v2' },
        body: JSON.stringify({
          schemaVersion: '1.0',
          resource: 'customers',
          baseRevision: 2,
          summary: 'Add memo on v2',
          operations: [{ op: 'add_field', field: { name: 'memo', label: '备注', type: 'text', validation: { required: false } } }],
        }),
      })).json();
      // Create & approve rollback to v1 -> publishes v3
      const rb = await (await fetch('/api/resources/customers/rollback-proposals', {
        method: 'POST',
        headers: { ...h, 'Idempotency-Key': 'm36-rollback-v1' },
        body: JSON.stringify({ baseRevision: 2, targetRevision: 1 }),
      })).json();
      const rbApprove = await (await fetch('/api/proposals/' + rb.proposal.proposalId + '/approve', {
        method: 'POST',
        headers: h,
        body: JSON.stringify({ baseRevision: 2, planHash: rb.proposal.planHash }),
      })).json();
      // Attempt to approve stale v2 proposal -> must return 409
      const staleApprove = await fetch('/api/proposals/' + stale.proposal.proposalId + '/approve', {
        method: 'POST',
        headers: { ...h, 'X-Request-Id': 'm36-stale-409' },
        body: JSON.stringify({ baseRevision: 2, planHash: stale.proposal.planHash }),
      });
      const list = await (await fetch('/api/resources/customers/records?page=1&pageSize=20')).json();
      return {
        rollbackNewRevision: rbApprove.result.newRevision,
        staleStatus: staleApprove.status,
        remainingCount: list.total,
        names: list.items.map(i => i.full_name).sort(),
      };
    });
    assert.equal(res.rollbackNewRevision, 3);
    assert.equal(res.staleStatus, 409);
    assert.equal(res.remainingCount, 2);
    assert.deepEqual(res.names, ['丙', '甲']);
    assert.equal(sql("SELECT current_revision FROM forma_sys.sys_schemas WHERE resource='customers'"), '3');

    await button(page, '刷新目录').click();
    await button(page, resourceTitle).click();
    await page.getByText('v3').first().waitFor();
    assert.equal(await page.getByRole('button', { name: exportButtonLabel, exact: true }).count(), 0);
    const staleAudit = sql("SELECT count(*) FROM forma_sys.sys_audit_logs WHERE request_id='m36-stale-409' AND metadata->>'result' IN ('Aborted','FailedPrecondition')");
    assert.equal(staleAudit, '1');
    return { newRevision: 3, staleApproveStatus: 409, exportButtonRemoved: true, preservedCustomers: res.names };
  });

  // Fault A: Stop Redis and verify page still reads current v3
  await record(report.faults, '故障用例 · 停用 Redis 后刷新页面仍读取当前版本 v3', async () => {
    compose(['stop', 'redis']);
    try {
      await page.reload();
      await button(page, resourceTitle).click();
      await page.getByText('v3').first().waitFor();
      await page.getByText('星河集团').first().waitFor();
      return { revisionUnderRedisOutage: 3, dataReadable: true };
    } finally {
      compose(['start', 'redis']);
    }
  });

  report.passed = true;
} finally {
  report.finishedAt = new Date().toISOString();
  report.passed = Boolean(report.passed && report.failures.length === 0);
  mkdirSync(join(root, 'tmp/mvp'), { recursive: true });
  const outFile = join(root, 'tmp/mvp', `walkthrough-${report.mode}.json`);
  writeFileSync(outFile, JSON.stringify(report, null, 2));
  console.log(`M3-6 MVP walkthrough (${report.mode}) ${report.passed ? 'PASSED' : 'FAILED'}! Report written to ${outFile}`);
  if (browser) await browser.close();
  compose(['down', '--volumes', '--rmi', 'local']);
}
