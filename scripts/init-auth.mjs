// Local setup only. Generate missing keys once without printing or rotating existing secrets.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const existing = existsSync('.env');
let body = readFileSync(existing ? '.env' : '.env.example', 'utf8');
let changed = false;
for (const name of ['JWT_ED25519_SEED', 'CORE_BFF_KEY', 'CORE_AI_KEY']) {
  const pattern = new RegExp('^' + name + '=([^\\r\\n]*)', 'm');
  const match = body.match(pattern);
  if (match?.[1]) continue;
  const line = name + '=' + randomBytes(32).toString('hex');
  body = match ? body.replace(pattern, line) : body.trimEnd() + '\n' + line + '\n';
  changed = true;
}
if (changed) writeFileSync('.env', body, { mode: 0o600, flag: existing ? 'w' : 'wx' });
console.log('Local auth configuration ready');
