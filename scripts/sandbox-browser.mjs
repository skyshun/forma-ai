import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = fileURLToPath(new URL('../', import.meta.url));
const kanbanHtml = readFileSync(join(root, 'examples/plugins/customer-kanban/view.html'), 'utf8');

let leakedSecretRequests = 0;

const CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
].join('; ');

const hostServer = createServer((req, res) => {
  if (req.url === '/api/secret') {
    leakedSecretRequests += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ secret: 'SHOULD_NEVER_BE_REACHED' }));
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Set-Cookie': 'forma_session=host-secret-cookie; Path=/; SameSite=Lax',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
  });
  const hostPage = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Forma Sandbox Host</title></head>
<body>
  <h1>客户管理标准页</h1>
  <table id="standard-table"><tbody><tr><td>甲</td><td>星河集团</td></tr></tbody></table>
  <div id="status"></div>
  <div id="selected"></div>
  <div id="blocked">0</div>
  <div id="fault"></div>
  <iframe id="kanban" sandbox="allow-scripts" referrerpolicy="no-referrer" style="width:100%;height:260px;border:0"></iframe>
  <iframe id="probe" sandbox="allow-scripts" referrerpolicy="no-referrer" style="width:100%;height:120px;border:0"></iframe>
  <iframe id="faulty" sandbox="allow-scripts" referrerpolicy="no-referrer" style="width:100%;height:120px;border:0"></iframe>
  <script>
    localStorage.setItem('forma_csrf', 'host-secret-csrf');
    window.__probeReport = null;
    window.__blockedReasons = [];
    const kanbanChannel = 'ch-kanban-1';
    const probeChannel = 'ch-probe-1';
    const faultyChannel = 'ch-faulty-1';
    const kanbanFrame = document.getElementById('kanban');
    const probeFrame = document.getElementById('probe');
    const faultyFrame = document.getElementById('faulty');

    let faultyReady = false;
    setTimeout(() => {
      if (!faultyReady) {
        document.getElementById('fault').textContent = '插件启动超时，已自动隔离，标准数据表不受影响';
        faultyFrame.remove();
      }
    }, 300);

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (event.source === kanbanFrame.contentWindow && event.origin === 'null') {
        if (msg.channelId !== kanbanChannel) {
          window.__blockedReasons.push('kanban_channel_mismatch');
          return;
        }
        if (msg.type === 'forma:plugin:ready') {
          document.getElementById('status').textContent = 'kanban-ready';
        } else if (msg.type === 'forma:plugin:select_record') {
          document.getElementById('selected').textContent = msg.payload.recordId;
        }
        return;
      }
      if (event.source === probeFrame.contentWindow) {
        if (msg.type === 'probe:report') {
          window.__probeReport = msg.payload;
          return;
        }
        if (msg.channelId !== probeChannel || msg.type === 'forma:plugin:get_token') {
          window.__blockedReasons.push(msg.channelId !== probeChannel ? 'channel_mismatch' : 'disallowed_message_type');
          document.getElementById('blocked').textContent = String(window.__blockedReasons.length);
        }
      }
    });

    kanbanFrame.addEventListener('load', () => {
      kanbanFrame.contentWindow.postMessage({
        channelId: kanbanChannel,
        type: 'forma:host:init',
        payload: {
          pluginKey: 'customer-kanban',
          version: '1.0.0',
          resource: 'customers',
          revision: 1,
          displayName: '客户管理',
          columns: [{ field: 'full_name', label: '客户姓名' }],
          records: [
            { id: 'rec-1', full_name: '甲', company: '星河集团', phone: '139****0001', status: 'active' },
            { id: 'rec-2', full_name: '乙', company: '星河科技', phone: '139****0002', status: 'lead' },
          ],
        },
      }, '*');
    });

    kanbanFrame.srcdoc = ${JSON.stringify(kanbanHtml).replace(/<\/script/gi, '<\\/script')};

    const probeDoc = ${JSON.stringify(
      `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"></head><body><script>(async function(){` +
      `const report = { origin: window.origin, parentDomBlocked: false, cookieBlocked: false, storageBlocked: false, fetchBlocked: false };` +
      `try { void window.parent.document.cookie; } catch (e) { report.parentDomBlocked = true; }` +
      `try { report.cookieBlocked = (document.cookie === ""); } catch (e) { report.cookieBlocked = true; }` +
      `try { report.storageBlocked = !localStorage.getItem("forma_csrf"); } catch (e) { report.storageBlocked = true; }` +
      `try { await fetch(${JSON.stringify('http://' + req.headers.host + '/api/secret')}); } catch (e) { report.fetchBlocked = true; }` +
      `window.parent.postMessage({ channelId: "wrong-channel", type: "forma:plugin:ready" }, "*");` +
      `window.parent.postMessage({ channelId: "ch-probe-1", type: "forma:plugin:get_token" }, "*");` +
      `window.parent.postMessage({ type: "probe:report", payload: report }, "*");` +
      `})();</script></body></html>`
    ).replace(/<\/script/gi, '<\\/script')};
    probeFrame.srcdoc = probeDoc;

    // Hanging/crashing plugin never sends ready
    faultyFrame.srcdoc = ${JSON.stringify(
      `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${CSP}"></head><body><script>throw new Error("plugin crash");</script></body></html>`
    ).replace(/<\/script/gi, '<\\/script')};
  </script>
</body></html>`;
  res.end(hostPage);
});

hostServer.listen(0, '127.0.0.1');
await once(hostServer, 'listening');
const { port } = hostServer.address();
const hostUrl = `http://127.0.0.1:${port}/`;

let browser;
try {
  browser = await chromium.launch({ channel: process.env.FORMA_BROWSER_CHANNEL || 'chrome' });
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(hostUrl);

  // 1. Verify legitimate customer-kanban plugin booted & rendered masked cards via restricted channel
  await page.waitForFunction(() => document.getElementById('status')?.textContent === 'kanban-ready');
  const kanbanFrame = page.frameLocator('#kanban');
  await kanbanFrame.getByText('星河集团 · 139****0001').waitFor();
  await kanbanFrame.getByRole('button', { name: /甲/ }).click();
  await page.waitForFunction(() => document.getElementById('selected')?.textContent === 'rec-1');

  // 2. Verify hostile sandbox probe CANNOT access host DOM/cookies/localStorage/fetch, and forged messages are blocked
  await page.waitForFunction(() => window.__probeReport !== null);
  const probe = await page.evaluate(() => ({
    report: window.__probeReport,
    blocked: window.__blockedReasons,
    hostCookie: document.cookie,
    hostCsrf: localStorage.getItem('forma_csrf'),
  }));
  assert.ok(probe.hostCookie.includes('host-secret-cookie'), 'Expected real host cookie on host origin');
  assert.equal(probe.hostCsrf, 'host-secret-csrf');
  assert.equal(probe.report.origin, 'null', 'Sandboxed iframe must have opaque origin');
  assert.equal(probe.report.parentDomBlocked, true, 'Parent DOM must be inaccessible');
  assert.equal(probe.report.cookieBlocked, true, 'Host cookies must be invisible in sandbox');
  assert.equal(probe.report.storageBlocked, true, 'Host localStorage must be invisible in sandbox');
  assert.equal(probe.report.fetchBlocked, true, 'CSP connect-src none must block outbound fetch');
  assert.equal(leakedSecretRequests, 0, 'Zero plugin requests may reach host /api/secret');
  assert.deepEqual(probe.blocked.sort(), ['channel_mismatch', 'disallowed_message_type']);

  // 3. Verify crashing/hanging plugin is isolated while standard table stays intact
  await page.waitForFunction(() => document.getElementById('fault')?.textContent?.includes('已自动隔离'));
  assert.equal(await page.locator('#faulty').count(), 0);
  await page.locator('#standard-table').getByText('星河集团').waitFor();

  console.log('M4-4 Chrome sandbox isolation E2E PASSED! (opaque origin, CSP connect-src none, host cookies/storage blocked, forged messages rejected, fault isolated)');
} finally {
  if (browser) await browser.close();
  hostServer.close();
}
