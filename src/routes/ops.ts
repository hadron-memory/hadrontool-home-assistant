/**
 * The operations plane: bearer-gated, internal-only endpoints, one per
 * supported Home Assistant operation.
 *
 *   POST /ops/call-service     { baseUrl, accessToken, domain, service, serviceData? }
 *   POST /ops/get-state        { baseUrl, accessToken, entityId }
 *   POST /ops/list-states      { baseUrl, accessToken, domain?, entityIds? }
 *   POST /ops/render-template  { baseUrl, accessToken, template }
 *   POST /ops/fire-event       { baseUrl, accessToken, eventType, eventData? }
 *   POST /ops/list-services    { baseUrl, accessToken, domain? }
 *
 * No authorization happens here — hadron-server has already walked the
 * policy chain and decrypted the registered access token before calling
 * (cor:int:030:01, the Hadron-blind capability-tool boundary). This tool
 * validates SHAPE and enforces the network policy, nothing tenant-aware.
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { HaConduitError, ValidationError } from '../errors.js';
import { logError } from '../logger.js';
import {
  callService,
  fireEvent,
  getState,
  listServices,
  listStates,
  renderTemplate,
  type HaTarget,
} from '../haApi.js';

const targetSchema = {
  baseUrl: z.string().min(1).max(2048),
  // HA long-lived access tokens are JWTs (~180 chars); leave headroom.
  accessToken: z.string().min(1).max(8192),
};

const callServiceSchema = z
  .object({
    ...targetSchema,
    domain: z.string().min(1).max(64),
    service: z.string().min(1).max(64),
    serviceData: z.record(z.unknown()).optional(),
  })
  .strict();

const getStateSchema = z.object({ ...targetSchema, entityId: z.string().min(1).max(256) }).strict();

const listStatesSchema = z
  .object({
    ...targetSchema,
    domain: z.string().min(1).max(64).optional(),
    entityIds: z.array(z.string().min(1).max(256)).max(100).optional(),
  })
  .strict();

const renderTemplateSchema = z
  .object({ ...targetSchema, template: z.string().min(1).max(8192) })
  .strict();

const fireEventSchema = z
  .object({
    ...targetSchema,
    eventType: z.string().min(1).max(64),
    eventData: z.record(z.unknown()).optional(),
  })
  .strict();

const listServicesSchema = z
  .object({ ...targetSchema, domain: z.string().min(1).max(64).optional() })
  .strict();

function sendError(res: Response, err: unknown): void {
  if (err instanceof HaConduitError) {
    res.status(err.httpStatus).json(err.toBody());
    return;
  }
  logError('unexpected ops failure:', err);
  res.status(500).json({ error: 'internal_error', message: 'Unexpected tool failure.' });
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new ValidationError(result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  }
  return result.data;
}

function target(input: { baseUrl: string; accessToken: string }): HaTarget {
  return { baseUrl: input.baseUrl, accessToken: input.accessToken };
}

/** Wrap one op handler with parse + error mapping. */
function op<T>(schema: z.ZodType<T>, handler: (input: T) => Promise<unknown>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const input = parse(schema, req.body);
      res.json(await handler(input));
    } catch (err) {
      sendError(res, err);
    }
  };
}

/** Build the /ops router. */
export function opsRouter(): Router {
  const router = Router();

  router.post(
    '/call-service',
    op(callServiceSchema, (i) => callService(target(i), i.domain, i.service, i.serviceData ?? {})),
  );
  router.post(
    '/get-state',
    op(getStateSchema, (i) => getState(target(i), i.entityId)),
  );
  router.post(
    '/list-states',
    op(listStatesSchema, (i) => listStates(target(i), { domain: i.domain, entityIds: i.entityIds })),
  );
  router.post(
    '/render-template',
    op(renderTemplateSchema, (i) => renderTemplate(target(i), i.template)),
  );
  router.post(
    '/fire-event',
    op(fireEventSchema, (i) => fireEvent(target(i), i.eventType, i.eventData ?? {})),
  );
  router.post(
    '/list-services',
    op(listServicesSchema, (i) => listServices(target(i), i.domain)),
  );

  return router;
}
