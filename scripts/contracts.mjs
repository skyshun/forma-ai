import { execFileSync } from 'node:child_process';
import { differences, files } from './contract-files.mjs';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const check = process.argv.includes('--check');
const protoOnly = process.argv.includes('--proto');
const ai = 'services/ai-orchestrator';
const python = join(ai, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const run = (bin, args, options) => execFileSync(bin, args, { stdio: 'inherit', ...options });
for (const [tool, version] of Object.entries({
  buf: '1.47.2', 'protoc-gen-go': '1.36.6', 'protoc-gen-go-grpc': '1.5.1',
})) {
  const reported = execFileSync(tool, ['--version'], {encoding: 'utf8'}).trim().split(' ').pop();
  if (reported.replace(/^v/, '') !== version) throw new Error(tool + ' requires ' + version);
}


run('buf', ['lint', 'contracts/proto']);
const stage = mkdtempSync(join(tmpdir(), 'forma-contracts-'));
try {
  const roots = ['services/core-engine/gen', 'apps/bff/src/gen', ai + '/forma'];
  run('buf', ['generate', 'contracts/proto', '--template', 'contracts/proto/buf.gen.yaml', '--output', stage]);
  const out = join(stage, ai);
  mkdirSync(out, {recursive:true});
  run(python, ['-m','grpc_tools.protoc','-Icontracts/proto','--python_out=' + out,
    '--grpc_python_out=' + out, ...files('contracts/proto').filter(p=>p.endsWith('.proto')).map(p=>join('contracts/proto',p))]);
  if (!protoOnly) {
    const json = 'contracts/json-schema';
    roots.push(json);
    run(process.execPath, ['packages/schema/node_modules/tsx/dist/cli.mjs','packages/schema/scripts/gen-json-schema.ts'],
      {env:{...process.env, FORMA_SCHEMA_OUT:join(stage,json)}});
  }
  for (const root of roots) {
    const generated = join(stage, root);
    const expected = files(generated);
    if (!expected.length) throw new Error('Empty generation: ' + root);
    if (!check) cpSync(generated, root, {recursive:true});
    for (const [reason, file] of differences(generated, root)) {
      console.error(reason, join(root, file));
      process.exitCode = 1;
    }
  }
} finally {
  rmSync(stage, {recursive:true,force:true});
}
