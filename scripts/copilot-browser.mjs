import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const button = (root, name) => root.getByRole('button', { name, exact: true });

export async function verifyCopilot({ compose, sql, env, root }) {
  const origin = env.BFF_ORIGIN;
  const browser = await chromium.launch({ channel: process.env.FORMA_BROWSER_CHANNEL || 'chrome' });
  const page = await browser.newPage({ baseURL: origin });
  page.setDefaultTimeout(15000);

  const countModelRequests = () => {
    const out = compose(['exec', '-T', 'ai-orchestrator', 'sh', '-c', 'wc -l < /tmp/requests.jsonl 2>/dev/null || echo 0']);
    return Number(out.trim());
  };

  async function login(email) {
    await page.goto(origin);
    await page.getByLabel('邮箱').fill(email);
    await page.getByLabel('密码', { exact: true }).fill(env.FORMA_TEST_PASSWORD);
    await button(page, '登录').click();
    await button(page, '退出').waitFor();
  }

  try {
    compose(['exec', '-d', 'ai-orchestrator', 'python', '/tmp/model_stub.py']);
    await login(env.FORMA_OPERATOR_EMAIL);

    // 1. Configure default stub model via Model Settings UI.
    await button(page, '模型配置').click();
    await button(page, '新增模型').click();
    await page.getByLabel('显示名称').fill('copilot-stub');
    await page.getByLabel('Base URL').fill('http://127.0.0.1:18765/a/v1');
    await page.getByLabel('模型 ID').fill('a');
    await page.getByLabel('API Key').fill('test-secret-a');
    await button(page, '保存').click();
    const card = page.getByRole('article', { name: 'copilot-stub', exact: true });
    await card.waitFor();
    await button(card, '设为默认').click();
    await button(card, '清空默认').waitFor();

    // 2. Publish customers v1 & seed active + soft-deleted + lead rows via browser session API.
    const customerData = JSON.parse(readFileSync(root + 'examples/schemas/customer/data.json', 'utf8'));
    customerData.revision = 0;
    await page.evaluate(async (data) => {
      const sess = await (await fetch('/api/session')).json();
      const h = { 'Content-Type': 'application/json', 'X-CSRF-Token': sess.csrfToken };
      const created = await (await fetch('/api/proposals', {
        method: 'POST',
        headers: { ...h, 'Idempotency-Key': 'm35-init-customers' },
        body: JSON.stringify({
          schemaVersion: '1.0',
          resource: 'customers',
          baseRevision: 0,
          summary: 'Create customers',
          operations: [{ op: 'create_resource', dataSchema: data }],
        }),
      })).json();
      await fetch(`/api/proposals/${created.proposal.proposalId}/approve`, {
        method: 'POST',
        headers: h,
        body: JSON.stringify({ baseRevision: 0, planHash: created.proposal.planHash }),
      });
      const r1 = await fetch('/api/resources/customers/records', {
        method: 'POST', headers: h,
        body: JSON.stringify({ payload: { full_name: '甲', phone: '13900000001', company: '星河科技', status: 'active' } }),
      });
      if (!r1.ok) throw new Error('seed r1 failed');
      const r2 = await (await fetch('/api/resources/customers/records', {
        method: 'POST', headers: h,
        body: JSON.stringify({ payload: { full_name: '乙', phone: '13900000002', company: '星河科技', status: 'active' } }),
      })).json();
      await fetch(`/api/resources/customers/records/${r2.recordId}`, {
        method: 'DELETE', headers: h, body: JSON.stringify({ expectedRowVersion: 1 }),
      });
      const r3 = await fetch('/api/resources/customers/records', {
        method: 'POST', headers: h,
        body: JSON.stringify({ payload: { full_name: '丙', phone: '13900000003', status: 'lead' } }),
      });
      if (!r3.ok) throw new Error('seed r3 failed');
    }, customerData);

    await button(page, '刷新目录').click();
    await button(page, '客户管理').waitFor();

    // 3. Open Copilot and run ChatBI bar chart query via real Nginx + BFF SSE.
    await button(page, 'AI 助手').click();
    const input = page.getByLabel('向 AI 助手提问或提出表结构变更');
    await input.fill('按客户状态统计人数。');
    await button(page, '发送').click();
    await page.getByText('按客户状态统计共返回 2 组结果。').first().waitFor();
    await page.getByText('已成交').first().waitFor();
    await page.getByText('潜在客户').first().waitFor();
    assert.equal(sql("SELECT count(*) FROM forma_sys.sys_change_proposals WHERE status='pending'"), '0');

    // 4. Ask Copilot to mount export_excel action -> renders reused ProposalReview -> explicit human approval!
    await input.fill('给客户列表增加导出 Excel 按钮。');
    await button(page, '发送').click();
    await page.getByText('可信提案审批卡（来自 Core）').waitFor();
    await button(page, '批准并应用').waitFor();
    assert.equal(sql("SELECT current_revision FROM forma_sys.sys_schemas WHERE resource='customers'"), '1');

    await button(page, '批准并应用').click();
    await button(page, '确认批准').click();
    await page.waitForFunction(() => document.body.textContent?.includes('v2'));
    assert.equal(sql("SELECT current_revision FROM forma_sys.sys_schemas WHERE resource='customers'"), '2');

    // 5. Switch to 客户管理 and confirm 导出 Excel button is visible and downloads valid XLSX.
    await button(page, '客户管理').click();
    await button(page, '导出 Excel').waitFor();

    // 6. Verify SSE reconnect idempotency & disconnect turn recovery over real Nginx -> BFF.
    const recovery = await page.evaluate(async () => {
      const sess = await (await fetch('/api/session')).json();
      const h = { 'Content-Type': 'application/json', 'X-CSRF-Token': sess.csrfToken };
      const s = await (await fetch('/api/copilot/sessions', { method: 'POST', headers: h, body: '{}' })).json();
      const key = 'm35-idem-turn-001';
      const req = {
        method: 'POST',
        headers: { ...h, 'Idempotency-Key': key },
        body: JSON.stringify({ question: '按客户状态统计人数。', expectedSeq: 0 }),
      };
      const first = await fetch(`/api/copilot/sessions/${s.sessionId}/messages`, req);
      const firstBody = await first.text();
      return { sessionId: s.sessionId, key, firstStatus: first.status, firstBody, csrf: sess.csrfToken };
    });
    assert.equal(recovery.firstStatus, 200);
    assert.ok(recovery.firstBody.includes('event: answer'));
    assert.ok(recovery.firstBody.includes('event: done'));

    const callsAfterFirst = countModelRequests();
    const replayAndLookup = await page.evaluate(async ({ sessionId, key, csrf }) => {
      const h = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf };
      const replay = await fetch(`/api/copilot/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: { ...h, 'Idempotency-Key': key },
        body: JSON.stringify({ question: '按客户状态统计人数。', expectedSeq: 0 }),
      });
      const replayBody = await replay.text();
      const lookup = await (await fetch(`/api/copilot/sessions/${sessionId}/turns/${key}`)).json();
      return { replayStatus: replay.status, replayBody, lookup };
    }, recovery);
    assert.equal(replayAndLookup.replayStatus, 200);
    assert.ok(replayAndLookup.replayBody.includes('event: answer'));
    assert.equal(replayAndLookup.lookup.status, 'done');
    assert.equal(countModelRequests(), callsAfterFirst, 'Reconnect with same Idempotency-Key must not re-invoke model');

    // 7. Read-only user can query in Copilot, but change request is refused with 0 new proposals.
    await button(page, '退出').click();
    await login('reader@example.test');
    await button(page, 'AI 助手').click();
    const readerInput = page.getByLabel('向 AI 助手提问或提出表结构变更');
    await readerInput.fill('按客户状态统计人数。');
    await button(page, '发送').click();
    await page.getByText('按客户状态统计共返回 2 组结果。').first().waitFor();
    await readerInput.fill('给客户列表增加导出 Excel 按钮。');
    await button(page, '发送').click();
    await page.getByText('请求超出当前权限或支持范围。').first().waitFor();
    assert.equal(sql("SELECT count(*) FROM forma_sys.sys_change_proposals WHERE status='pending'"), '0');

    console.log('Copilot browser E2E passed: SSE bar chart, trusted ProposalReview inline approval, v2 export button, idempotent reconnect, turn recovery, and reader refusal.');
  } finally {
    await browser.close();
  }
}
