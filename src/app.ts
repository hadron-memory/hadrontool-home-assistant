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
import express, { type ErrorRequestHandler, type Express } from 'express';
import { config } from './config.js';
import { ValidationError } from './errors.js';
import { logError } from './logger.js';
import { requireToolToken } from './middleware/auth.js';
import { opsRouter } from './routes/ops.js';

/** Package version, surfaced on /info. */
const VERSION = process.env.npm_package_version ?? '0.1.0';

/**
 * Terminal error middleware. `express.json()` throws on a malformed or
 * oversized body BEFORE any route runs, so without this those failures would
 * escape as Express's default HTML 400/413 instead of the tool's stable
 * `{ error, message }` contract that core's haToolClient passes through.
 */
const bodyParseErrorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const type = (err as { type?: string }).type;
  if (err instanceof SyntaxError || type === 'entity.parse.failed') {
    const e = new ValidationError('request body is not valid JSON');
    res.status(e.httpStatus).json(e.toBody());
    return;
  }
  if (type === 'entity.too.large') {
    const e = new ValidationError('request body exceeds the size limit');
    res.status(e.httpStatus).json(e.toBody());
    return;
  }
  logError('unhandled middleware error:', err);
  res.status(500).json({ error: 'internal_error', message: 'Unexpected tool failure.' });
};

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

  app.use(bodyParseErrorHandler); // must be last — maps body-parse failures to the error contract

  return app;
}
