/**
 * A fixture Home Assistant REST API the tests run in-process — the same
 * endpoints and response shapes a real HA instance serves, so the tool's
 * tests exercise the genuine HTTP contract end to end.
 */
import express from 'express';
import type { Server } from 'node:http';

export interface FixtureHa {
  url: string;
  /** Service calls seen, for passthrough assertions. */
  serviceCalls: Array<{ domain: string; service: string; body: unknown }>;
  /** Events seen. */
  events: Array<{ eventType: string; body: unknown }>;
  close: () => Promise<void>;
}

const TOKEN = 'fixture-ha-token';
export const FIXTURE_HA_TOKEN = TOKEN;

const STATES = [
  {
    entity_id: 'light.desk_warning',
    state: 'off',
    attributes: { friendly_name: 'Desk warning light', supported_color_modes: ['hs'] },
    last_changed: '2026-07-12T10:00:00+00:00',
    last_updated: '2026-07-12T10:00:00+00:00',
  },
  {
    entity_id: 'binary_sensor.office_occupancy',
    state: 'on',
    attributes: { friendly_name: 'Office occupancy', device_class: 'occupancy' },
  },
  {
    entity_id: 'sensor.outside_temperature',
    state: '21.4',
    attributes: { unit_of_measurement: '°C' },
  },
];

/** Start the fixture; every /api route demands the fixture bearer. */
export async function startFixtureHa(): Promise<FixtureHa> {
  const serviceCalls: FixtureHa['serviceCalls'] = [];
  const events: FixtureHa['events'] = [];
  const app = express();
  app.use(express.json());
  app.use('/api', (req, res, next) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.status(401).json({ message: 'Unauthorized' });
      return;
    }
    next();
  });

  app.get('/api/states', (_req, res) => {
    res.json(STATES);
  });
  app.get('/api/states/:entityId', (req, res) => {
    const hit = STATES.find((s) => s.entity_id === req.params.entityId);
    if (!hit) {
      res.status(404).json({ message: 'Entity not found.' });
      return;
    }
    res.json(hit);
  });
  app.post('/api/services/:domain/:service', (req, res) => {
    const { domain, service } = req.params;
    if (domain === 'nope') {
      res.status(400).json({ message: 'Service nope.missing not found.' });
      return;
    }
    serviceCalls.push({ domain, service, body: req.body });
    res.json([{ ...STATES[0], state: 'on' }]);
  });
  app.post('/api/template', (req, res) => {
    const template = (req.body as { template?: string }).template ?? '';
    if (template.includes('{% bad')) {
      res.status(400).json({ message: 'TemplateSyntaxError: unexpected end of template' });
      return;
    }
    // Enough templating for the tests: substitute one known state.
    res
      .type('text/plain')
      .send(template.replace("{{ states('sensor.outside_temperature') }}", '21.4'));
  });
  app.post('/api/events/:eventType', (req, res) => {
    events.push({ eventType: req.params.eventType, body: req.body });
    res.json({ message: `Event ${req.params.eventType} fired.` });
  });
  app.get('/api/services', (_req, res) => {
    res.json([
      {
        domain: 'light',
        services: {
          turn_on: { name: 'Turn on', description: 'Turn on one or more lights.', fields: {} },
          turn_off: { name: 'Turn off', description: 'Turn off one or more lights.', fields: {} },
        },
      },
      {
        domain: 'automation',
        services: { trigger: { name: 'Trigger', description: 'Trigger an automation.', fields: {} } },
      },
    ]);
  });

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    serviceCalls,
    events,
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
