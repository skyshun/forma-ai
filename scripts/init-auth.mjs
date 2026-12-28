// Local setup only. Generate missing keys once without printing or rotating existing secrets.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const existing = existsSync('.env');
const template = readFileSync('.env.example', 'utf8');
let body = existing ? readFileSync('.env', 'utf8') : template;
let changed = false;
// Add the local sandbox defaults only to files without a custom preview setup.
const previewSetting = /^(CORE_PREVIEW_DATABASE_URL|PREVIEW_\w+)=/m;
if (existing && !previewSetting.test(body)) {
  const preview = template.split(/\r?\n/).filter(line => previewSetting.test(line));
  body = body.trimEnd() + '\n' + preview.join('\n') + '\n';
  changed = true;
}
for (const name of ['JWT_ED25519_SEED', 'CORE_BFF_KEY', 'CORE_AI_KEY', 'CORE_AI_GATEWAY_KEY', 'CORE_MODEL_KEY']) {
  const pattern = new RegExp('^' + name + '=([^\\r\\n]*)', 'm');
  const match = body.match(pattern);
  if (match?.[1]) continue;
  const line = name + '=' + randomBytes(32).toString('hex');
  body = match ? body.replace(pattern, line) : body.trimEnd() + '\n' + line + '\n';
  changed = true;
}
if (changed) writeFileSync('.env', body, { mode: 0o600, flag: existing ? 'w' : 'wx' });
console.log('Local auth configuration ready');
