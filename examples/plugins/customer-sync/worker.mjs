import { runPluginWorker } from '../../../packages/plugin-sdk/dist/index.js';

await runPluginWorker(async (ctx, signal) => {
  const delay = Number(ctx.config.simulateDelayMs || 0);
  if (delay > 0) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, delay);
      signal.addEventListener?.('abort', () => {
        clearTimeout(timer);
        reject(new Error('aborted by timeout'));
      });
    });
  }

  const counts = {};
  const phones = [];
  for (const row of ctx.records) {
    const status = String(row.status ?? 'unknown');
    counts[status] = (counts[status] ?? 0) + 1;
    if (typeof row.phone === 'string') {
      phones.push(row.phone);
    }
  }

  // Verify the worker sandbox does not inherit host secrets.
  const leakedSecrets = ['POSTGRES_PASSWORD', 'CORE_BFF_KEY', 'CORE_AI_KEY', 'JWT_ED25519_SEED'].filter(
    key => Boolean(process.env[key]),
  );

  return {
    summary: `[${String(ctx.config.tagPrefix)}] 汇总 ${ctx.records.length} 条授权客户记录`,
    output: {
      tagPrefix: ctx.config.tagPrefix,
      apiTokenRef: ctx.config.apiTokenRef,
      total: ctx.records.length,
      statusCounts: counts,
      phones,
      envClean: leakedSecrets.length === 0,
    },
  };
});
