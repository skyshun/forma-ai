import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';

const app = new Hono();

app.use('/api/*', cors());

app.get('/healthz', (c) =>
  c.json({
    status: 'ok',
    service: 'forma-bff',
    runtime: 'node-hono',
    timestamp: new Date().toISOString(),
  })
);

const port = Number(process.env.BFF_PORT ?? 3001);

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`[forma-bff] listening on http://0.0.0.0:${info.port}`);
});
