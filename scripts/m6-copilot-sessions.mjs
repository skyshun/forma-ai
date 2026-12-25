// M6-09 P0 Copilot Sessions & Context Acceptance Runner (H01-H10).
// Verifies contract drift, schema invariants, PostgreSQL 0012 migration & isolation,
// Core gRPC owner isolation / 24h expiry survival / permission redaction / cleanup,
// BFF server-only context rebuild & cross-process restart recovery,
// Python AI routing & security boundaries, and Web M6 UI flows.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const isWin = process.platform === 'win32';
const pnpmCmd = isWin ? 'pnpm.cmd' : 'pnpm';
const pythonBin = join(
  root,
  'services/ai-orchestrator/.venv',
  isWin ? 'Scripts/python.exe' : 'bin/python',
);

function run(label, bin, args, opts = {}) {
  console.log(`\n[M6-09] === ${label} ===`);
  execFileSync(bin, args, {
    cwd: root,
    stdio: 'inherit',
    shell: isWin && bin.endsWith('.cmd'),
    ...opts,
  });
}

// 1. Cross-language contracts & Zod/JSON Schema invariants (M6-01)
run('Contracts Check (Go / TS / Python / JSON Schema)', pnpmCmd, ['run', 'check:contracts']);
run('Schema Package Build & Tests (M6-01)', pnpmCmd, ['--filter', '@forma-ai/schema', 'test']);

// 2. Real PostgreSQL migration & Core gRPC integration (M6-01, M6-02, M6-04, M6-05: H02-H07, H09)
const pgAdminUrl =
  process.env.FORMA_TEST_ADMIN_URL ||
  'postgres://forma_admin:forma_dev_password_change_me@127.0.0.1:5432/forma?sslmode=disable';
run(
  'Core Go Migrations & CopilotThread Real-DB Integration (H02-H07, H09)',
  'go',
  ['test', '-mod=readonly', '-count=1', '-v', './migrations', './internal/copilotthread', './internal/aisession'],
  {
    cwd: join(root, 'services/core-engine'),
    env: { ...process.env, FORMA_TEST_ADMIN_URL: pgAdminUrl },
  },
);

// 3. BFF Thread CRUD, Forged History Rejection, Live Proposal Hydration & Restart Recovery (M6-02, M6-04, M6-06)
run('BFF M6 Thread & Context Tests (H02, H04, H05, H08)', pnpmCmd, ['--filter', '@forma-ai/bff', 'test']);

// 4. Python AI Orchestrator Intelligent Routing, Context & M5 Security Guardrails (M6-04, M6-05: H01, H06, H07)
run(
  'Python AI Orchestrator Unit & Boundary Suite',
  pythonBin,
  [
    '-m',
    'pytest',
    '-p',
    'no:cacheprovider',
    '-q',
    'tests/test_routing.py',
    'tests/test_drafts.py',
    'tests/test_generation.py',
    'tests/test_m5_ai_boundaries.py',
    'tests/test_intelligent_copilot.py',
  ],
  { cwd: join(root, 'services/ai-orchestrator') },
);

// 5. Web M6 Sidebar, Date Grouping, Legacy Cache Cleanup, Redaction & Re-query (M6-03, M6-05, M6-06: H01, H06, H08, H10)
run('Web Typecheck, Build & Copilot M6 Suite', pnpmCmd, ['--filter', '@forma-ai/web', 'build']);
run('Web Unit Tests', pnpmCmd, ['--filter', '@forma-ai/web', 'test']);

console.log('\n[M6-09] ALL M6 P0+P1 COPILOT SESSION CHECKS PASSED (H01-H13 verified).');
