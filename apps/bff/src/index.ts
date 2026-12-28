import { serve } from '@hono/node-server';
import { Client, credentials } from '@grpc/grpc-js';
import { createApp } from './app.js';
import { loadCanaryConfigFromEnv } from './canary.js';

const core = new Client(process.env.BFF_CORE_GRPC_ADDR ?? 'localhost:50051', credentials.createInsecure(), {
  'grpc.enable_retries': 0,
});
const app = createApp({
  core,
  serviceKey: process.env.CORE_BFF_KEY ?? '',
  origin: process.env.BFF_ORIGIN ?? 'http://localhost:3000',
  aiUrl: process.env.BFF_AI_HTTP_URL,
  aiCanary: loadCanaryConfigFromEnv(),
});

const port = Number(process.env.BFF_PORT ?? 3001);

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`[forma-bff] listening on http://0.0.0.0:${info.port}`);
});
