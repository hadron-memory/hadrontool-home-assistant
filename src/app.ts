/**
 * Express app factory (no injected dependencies — the tool is stateless;
 * tests run the real HTTP surface against a real in-process fixture HA).
 *
 * Route map:
 *   GET  /healthz                 liveness (public-safe, no secrets)
 *   GET  /info                    capabilities (bearer-gated)
 *   POST /ops/call-service        operations plane (bearer-gated, internal)
 *   POST /ops/get-state
 *   POST /ops/list-states
 *   POST /ops/render-template
 *   POST /ops/fire-event
 *   POST /ops/list-services
 *
 * NOTHING here needs public ingress — the tool initiates all upstream
 * connections itself (the hadrontool-pdf/mcp deployment shape, not
 * ms-exchange's).
 */
import express, { type Express } from 'express';
import { config } from './config.js';
import { requireToolToken } from './middleware/auth.js';
import { opsRouter } from './routes/ops.js';

/** Package version, surfaced on /info. */
const VERSION = process.env.npm_package_version ?? '0.1.0';

/** Build the app. */
export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: config.maxBodySize }));

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/info', requireToolToken, (_req, res) => {
    res.json({
      name: 'hadrontool-home-assistant',
      version: VERSION,
      operations: [
        'call-service',
        'get-state',
        'list-states',
        'render-template',
        'fire-event',
        'list-services',
      ],
      stateless: true,
    });
  });

  app.use('/ops', requireToolToken, opsRouter());

  return app;
}
