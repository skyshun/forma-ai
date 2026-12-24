import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const secret = () => randomBytes(32).toString('hex');
const project = 'forma-pol-' + randomBytes(6).toString('hex');

const env = {
  ...process.env,
  COMPOSE_DISABLE_ENV_FILE: '1',
  COMPOSE_PROFILES: '',
  POSTGRES_PORT: '0',
  REDIS_PORT: '0',
  POSTGRES_USER: 'forma_admin',
  POSTGRES_DB: 'forma',
  POSTGRES_PASSWORD: secret(),
  POSTGRES_CORE_PASSWORD: secret(),
  POSTGRES_READONLY_PASSWORD: secret(),
};

function compose(args) {
  return execFileSync('docker', ['compose', '-p', project, '-f', 'deploy/docker-compose.yml', ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  }).trim();
}

try {
  console.log(`Starting M4-2 Go policy & two-person approval integration suite in ${project}`);
  compose(['up', '-d', '--wait', '--wait-timeout', '120', 'postgres', 'redis']);
  const pg = compose(['port', 'postgres', '5432']);
  env.FORMA_TEST_ADMIN_URL = 'postgres://forma_admin:' + env.POSTGRES_PASSWORD + '@' + pg + '/forma?sslmode=disable';
  env.FORMA_TEST_REDIS_ADDR = compose(['port', 'redis', '6379']);

  execFileSync('go', ['test', '-p', '2', '-mod=readonly', '-count=1', './...'], {
    cwd: join(root, 'services/core-engine'),
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  console.log('M4-2 Go full-package integration tests PASSED!');
} finally {
  compose(['--profile', 'full', 'down', '--volumes', '--rmi', 'local']);
}
