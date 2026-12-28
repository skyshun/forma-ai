import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const chartDir = resolve(root, 'deploy/helm/forma');
const pyVenv = resolve(
  root,
  process.platform === 'win32'
    ? 'services/ai-orchestrator/.venv/Scripts/python.exe'
    : 'services/ai-orchestrator/.venv/bin/python',
);
const pythonBin = existsSync(pyVenv) ? pyVenv : 'python';

function renderChart(overrides = {}) {
  const extraSetArgs = [];
  for (const [k, v] of Object.entries(overrides)) {
    extraSetArgs.push('--set', `${k}=${v}`);
  }
  try {
    const lintOut = execFileSync('helm', ['lint', chartDir, '--strict'], {
      cwd: root,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    assert.match(lintOut, /1 chart\(s\) linted, 0 chart\(s\) failed/, lintOut);
    const rendered = execFileSync(
      'helm',
      [
        'template',
        'forma',
        chartDir,
        '--namespace',
        'forma-prod',
        '--strict',
        '--set',
        'secrets.existingSecret=forma-prod-secrets',
        ...extraSetArgs,
      ],
      { cwd: root, encoding: 'utf8', stdio: 'pipe', maxBuffer: 8 << 20 },
    );
    return { mode: 'helm-cli', rendered };
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  // Fallback when `helm` binary is absent: parse Chart.yaml + values.yaml with PyYAML,
  // execute Go's real text/template engine via scripts/render-helm.go, then parse every
  // rendered YAML document strictly with PyYAML safe_load_all.
  const ctxJson = execFileSync(
    pythonBin,
    [
      '-c',
      `import json, pathlib, sys, yaml
d = pathlib.Path(sys.argv[1])
overrides = json.loads(sys.argv[2])
chart = yaml.safe_load((d / "Chart.yaml").read_text(encoding="utf-8"))
values = yaml.safe_load((d / "values.yaml").read_text(encoding="utf-8"))
values["secrets"]["existingSecret"] = "forma-prod-secrets"
for dotted, val in overrides.items():
  cur = values
  parts = dotted.split(".")
  for p in parts[:-1]:
    cur = cur[p]
  cur[parts[-1]] = val
ctx = {
  "Chart": {
    "Name": chart["name"],
    "Version": chart["version"],
    "AppVersion": chart["appVersion"],
  },
  "Values": values,
  "Release": {"Name": "forma", "Namespace": "forma-prod", "Service": "Helm", "Revision": 1},
}
print(json.dumps(ctx))`,
      chartDir,
      JSON.stringify(overrides),
    ],
    { cwd: root, encoding: 'utf8', stdio: 'pipe' },
  );

  const rendered = execFileSync('go', ['run', resolve(root, 'scripts/render-helm.go'), chartDir], {
    cwd: resolve(root, 'services/core-engine'),
    input: ctxJson,
    encoding: 'utf8',
    stdio: 'pipe',
    maxBuffer: 8 << 20,
  });
  return { mode: 'go-template+pyyaml', rendered };
}

function parseManifests(rendered) {
  const parsedJson = execFileSync(
    pythonBin,
    [
      '-c',
      `import json, sys, yaml
docs = [d for d in yaml.safe_load_all(sys.stdin.read()) if d is not None]
print(json.dumps(docs))`,
    ],
    { cwd: root, input: rendered, encoding: 'utf8', stdio: 'pipe', maxBuffer: 8 << 20 },
  );
  return JSON.parse(parsedJson);
}

const { mode, rendered } = renderChart();
const docs = parseManifests(rendered);

const byKind = new Map();
for (const doc of docs) {
  assert.ok(doc && typeof doc === 'object', 'Rendered manifest must be an object');
  assert.ok(doc.apiVersion && doc.kind && doc.metadata?.name, `Malformed manifest: ${JSON.stringify(doc).slice(0, 160)}`);
  if (!byKind.has(doc.kind)) byKind.set(doc.kind, []);
  byKind.get(doc.kind).push(doc);
}

assert.equal(byKind.get('ConfigMap')?.length, 1, 'Expected 1 ConfigMap');
const cmData = byKind.get('ConfigMap')[0].data ?? {};
for (const key of [
  'AI_MODEL_GATEWAY',
  'AI_ROUTE_FASTPATH',
  'AI_STREAM_TEXT',
  'CORE_DISABLE_LEGACY_MODEL_RESOLVE',
  'CORE_MODEL_QUOTA_MODE',
  'CORE_MODEL_QUOTA_REDIS_FAIL_MODE',
  'BFF_AI_CANARY_USER_IDS',
  'BFF_AI_CANARY_PERCENT',
]) {
  assert.ok(key in cmData, `ConfigMap missing M7 key ${key}`);
}
assert.equal(byKind.get('Job')?.length, 1, 'Expected 1 pre-upgrade migrate Job');
assert.equal(byKind.get('Deployment')?.length, 4, 'Expected 4 Deployments (core-engine, bff, ai-orchestrator, web)');
assert.equal(byKind.get('Service')?.length, 4, 'Expected 4 Services');
assert.equal(byKind.get('Ingress')?.length, 1, 'Expected 1 Ingress');
assert.equal(byKind.get('PodDisruptionBudget')?.length, 4, 'Expected 4 PodDisruptionBudgets');
assert.equal(byKind.get('NetworkPolicy')?.length, 2, 'Expected 2 NetworkPolicies');
assert.equal(byKind.get('PrometheusRule')?.length, 1, 'Expected 1 PrometheusRule');

const envSecretKeys = (podSpec) =>
  (podSpec.containers ?? []).flatMap((c) =>
    (c.env ?? []).filter((e) => e.valueFrom?.secretKeyRef).map((e) => e.valueFrom.secretKeyRef.key),
  );
const envNames = (podSpec) =>
  (podSpec.containers ?? []).flatMap((c) => (c.env ?? []).map((e) => e.name));

// 1. Pre-install/pre-upgrade migration Job boundary.
const migrateJob = byKind.get('Job')[0];
assert.equal(migrateJob.metadata.annotations?.['helm.sh/hook'], 'pre-install,pre-upgrade');
assert.deepEqual(envSecretKeys(migrateJob.spec.template.spec), ['CORE_MIGRATION_DATABASE_URL']);

// 2. Per-deployment credential & probe boundaries.
const deployments = new Map(byKind.get('Deployment').map((d) => [d.metadata.name, d]));
const coreDep = deployments.get('forma-core-engine');
const bffDep = deployments.get('forma-bff');
const aiDep = deployments.get('forma-ai-orchestrator');
const webDep = deployments.get('forma-web');
assert.ok(coreDep && bffDep && aiDep && webDep, 'Missing one of the four Deployments');

const coreSecrets = new Set(envSecretKeys(coreDep.spec.template.spec));
for (const key of [
  'JWT_ED25519_SEED',
  'CORE_BFF_KEY',
  'CORE_AI_KEY',
  'CORE_MODEL_KEY',
  'CORE_DATABASE_URL',
  'CORE_READONLY_DATABASE_URL',
  'CORE_PREVIEW_DATABASE_URL',
  'REDIS_URL',
]) {
  assert.ok(coreSecrets.has(key), `core-engine missing secret ${key}`);
}
assert.ok(!envNames(coreDep.spec.template.spec).includes('CORE_MIGRATION_DATABASE_URL'));
assert.ok(!envNames(coreDep.spec.template.spec).includes('LLM_API_KEY'));
assert.equal(coreDep.spec.template.spec.containers[0].livenessProbe?.httpGet?.path, '/healthz');
assert.equal(coreDep.spec.template.spec.containers[0].readinessProbe?.httpGet?.path, '/readyz');

// BFF boundary: ONLY CORE_BFF_KEY.
assert.deepEqual(envSecretKeys(bffDep.spec.template.spec), ['CORE_BFF_KEY']);
assert.equal(envNames(bffDep.spec.template.spec).some((k) => /POSTGRES|DATABASE_URL|LLM_API_KEY/.test(k)), false);

// AI Orchestrator boundary: ONLY CORE_AI_KEY + REDIS_URL, bounded emptyDir.
assert.deepEqual(envSecretKeys(aiDep.spec.template.spec).sort(), ['CORE_AI_KEY', 'REDIS_URL']);
assert.equal(envNames(aiDep.spec.template.spec).some((k) => /POSTGRES|DATABASE_URL|LLM_API_KEY/.test(k)), false);
assert.equal(aiDep.spec.template.spec.volumes?.[0]?.emptyDir?.sizeLimit, '256Mi');

// Web boundary: ZERO secrets.
assert.deepEqual(envSecretKeys(webDep.spec.template.spec), []);

// 3. Pod & container security hardening across all Deployments + Job.
for (const workload of [...byKind.get('Deployment'), migrateJob]) {
  const podSpec = workload.spec.template.spec;
  assert.equal(podSpec.securityContext?.runAsNonRoot, true, `${workload.metadata.name}: runAsNonRoot`);
  assert.equal(podSpec.securityContext?.seccompProfile?.type, 'RuntimeDefault', `${workload.metadata.name}: seccomp`);
  for (const c of podSpec.containers) {
    assert.equal(c.securityContext?.allowPrivilegeEscalation, false, `${workload.metadata.name}: allowPrivilegeEscalation`);
    assert.deepEqual(c.securityContext?.capabilities?.drop, ['ALL'], `${workload.metadata.name}: drop ALL`);
  }
}

// 4. Ingress disables proxy buffering for SSE.
const ingress = byKind.get('Ingress')[0];
assert.equal(ingress.metadata.annotations?.['nginx.ingress.kubernetes.io/proxy-buffering'], 'off');

// 5. PrometheusRule alerting coverage.
const rule = byKind.get('PrometheusRule')[0];
const alertNames = new Set(rule.spec.groups.flatMap((g) => g.rules.map((r) => r.alert)));
for (const name of [
  'FormaCoreNotReady',
  'FormaBffUnavailable',
  'FormaAiOrchestratorDegraded',
  'FormaMigrationJobFailed',
  'FormaHighHttp5xxRate',
]) {
  assert.ok(alertNames.has(name), `Missing Prometheus alert ${name}`);
}

// 6. Ensure values.yaml contains no hardcoded plaintext secrets.
const valuesRaw = readFileSync(resolve(chartDir, 'values.yaml'), 'utf8');
assert.doesNotMatch(valuesRaw, /password:|sk-[a-zA-Z0-9]{10,}|BEGIN PRIVATE KEY/);

// 7. Verify M7 phased canary rendering (aiOrchestratorCanary.enabled=true):
//    - Canary Deployment + Service rendered (20 manifests total)
//    - Canary pod forces AI_MODEL_GATEWAY=go and mounts ONLY CORE_AI_GATEWAY_KEY + REDIS_URL (never CORE_AI_KEY)
//    - Core mounts CORE_AI_GATEWAY_KEY alongside CORE_AI_KEY for dual-lane compatibility window
//    - BFF receives BFF_AI_CANARY_HTTP_URL, BFF_AI_CANARY_USER_IDS, BFF_AI_CANARY_PERCENT
const canaryRender = renderChart({
  'aiOrchestratorCanary.enabled': true,
  'config.bffAiCanaryUserIds': 'isolated-canary-user-1',
  'config.bffAiCanaryPercent': '10',
});
const canaryDocs = parseManifests(canaryRender.rendered);
assert.equal(canaryDocs.length, docs.length + 2, 'Canary mode must add exactly 1 Deployment + 1 Service');
const canaryDeploys = new Map(canaryDocs.filter((d) => d.kind === 'Deployment').map((d) => [d.metadata.name, d]));
const canaryAiDep = canaryDeploys.get('forma-ai-orchestrator-canary');
const canaryCoreDep = canaryDeploys.get('forma-core-engine');
const canaryBffDep = canaryDeploys.get('forma-bff');
assert.ok(canaryAiDep && canaryCoreDep && canaryBffDep, 'Missing canary deployments');
assert.deepEqual(envSecretKeys(canaryAiDep.spec.template.spec).sort(), ['CORE_AI_GATEWAY_KEY', 'REDIS_URL']);
const canaryGwEnv = canaryAiDep.spec.template.spec.containers[0].env.find((e) => e.name === 'AI_MODEL_GATEWAY');
assert.equal(canaryGwEnv?.value, 'go', 'Canary pod must force AI_MODEL_GATEWAY=go');
assert.ok(envSecretKeys(canaryCoreDep.spec.template.spec).includes('CORE_AI_GATEWAY_KEY'), 'Core must mount CORE_AI_GATEWAY_KEY during canary');
assert.ok(envSecretKeys(canaryCoreDep.spec.template.spec).includes('CORE_AI_KEY'), 'Core must retain CORE_AI_KEY while canary dual-lane is active');
assert.ok(envNames(canaryBffDep.spec.template.spec).includes('BFF_AI_CANARY_HTTP_URL'), 'BFF must receive BFF_AI_CANARY_HTTP_URL');

// 8. R02: Verify Go rolling transition (useAiGatewayKey=true, coreDisableLegacyModelResolve=0)
//    retains BOTH keys on Core so draining legacy pods do not fail mid-rollout.
const rollingRender = renderChart({
  'config.aiModelGateway': 'go',
  'secrets.useAiGatewayKey': true,
  'config.coreDisableLegacyModelResolve': '0',
  'aiOrchestratorCanary.enabled': false,
});
const rollingDeploys = new Map(
  parseManifests(rollingRender.rendered)
    .filter((d) => d.kind === 'Deployment')
    .map((d) => [d.metadata.name, d]),
);
const rollingCoreSecrets = envSecretKeys(rollingDeploys.get('forma-core-engine').spec.template.spec);
assert.ok(rollingCoreSecrets.includes('CORE_AI_KEY'), 'Core must keep CORE_AI_KEY until legacy resolve is disabled');
assert.ok(rollingCoreSecrets.includes('CORE_AI_GATEWAY_KEY'), 'Core must mount CORE_AI_GATEWAY_KEY during rolling cutover');

// 9. R02: Verify full Go cutover + legacy revocation (useAiGatewayKey=true, canary=false, coreDisableLegacyModelResolve=1)
//    removes CORE_AI_KEY from BOTH Core and AI Deployments so operators can delete the retired key from K8s Secret.
const fullCutoverRender = renderChart({
  'config.aiModelGateway': 'go',
  'secrets.useAiGatewayKey': true,
  'config.coreDisableLegacyModelResolve': '1',
  'aiOrchestratorCanary.enabled': false,
});
const fullCutoverDocs = parseManifests(fullCutoverRender.rendered);
assert.equal(fullCutoverDocs.length, docs.length, 'Full Go cutover without canary must match default manifest count');
const fullDeploys = new Map(fullCutoverDocs.filter((d) => d.kind === 'Deployment').map((d) => [d.metadata.name, d]));
const fullCoreSecrets = envSecretKeys(fullDeploys.get('forma-core-engine').spec.template.spec);
const fullAiSecrets = envSecretKeys(fullDeploys.get('forma-ai-orchestrator').spec.template.spec);
assert.ok(!fullCoreSecrets.includes('CORE_AI_KEY'), 'R02: Full Go cutover Core must NOT require retired CORE_AI_KEY');
assert.ok(fullCoreSecrets.includes('CORE_AI_GATEWAY_KEY'), 'R02: Full Go cutover Core must require CORE_AI_GATEWAY_KEY');
assert.deepEqual(fullAiSecrets.sort(), ['CORE_AI_GATEWAY_KEY', 'REDIS_URL'], 'R02: Full Go cutover AI must mount ONLY CORE_AI_GATEWAY_KEY + REDIS_URL');

console.log(`Helm chart validation PASSED [${mode}] (${docs.length} default + ${canaryDocs.length} canary + ${fullCutoverDocs.length} full-cutover K8s manifests parsed & verified).`);
