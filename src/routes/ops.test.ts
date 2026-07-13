/**
 * End-to-end tests over the real HTTP surface: supertest against the app,
 * which dials a real in-process fixture HA (src/test/fixtureHa.ts). The
 * vitest env sets HA_TOOL_ALLOW_PRIVATE_NETWORKS=true so the fixture's
 * 127.0.0.1 address passes the SSRF guard (the guard's own test covers
 * the refusal side).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { startFixtureHa, FIXTURE_HA_TOKEN, type FixtureHa } from '../test/fixtureHa.js';

const app = createApp();
const AUTH = { Authorization: 'Bearer test-tool-token' };

let ha: FixtureHa;
beforeAll(async () => {
  ha = await startFixtureHa();
});
afterAll(async () => {
  await ha.close();
});

function targetBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { baseUrl: ha.url, accessToken: FIXTURE_HA_TOKEN, ...extra };
}

describe('bearer gate', () => {
  it('rejects /ops without the tool token', async () => {
    const res = await request(app).post('/ops/get-state').send(targetBody({ entityId: 'light.desk_warning' }));
    expect(res.status).toBe(401);
  });

  it('serves /healthz without a token', async () => {
    const res = await request(app).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('lists the six operations on /info', async () => {
    const res = await request(app).get('/info').set(AUTH);
    expect(res.status).toBe(200);
    expect(res.body.operations).toHaveLength(6);
    expect(res.body.stateless).toBe(true);
  });
});

describe('call-service', () => {
  it('calls the service and echoes changed states', async () => {
    const res = await request(app)
      .post('/ops/call-service')
      .set(AUTH)
      .send(
        targetBody({
          domain: 'light',
          service: 'turn_on',
          serviceData: { entity_id: 'light.desk_warning', color_name: 'red' },
        }),
      );
    expect(res.status).toBe(200);
    expect(res.body.changedStates[0].entity_id).toBe('light.desk_warning');
    expect(res.body.changedStates[0].state).toBe('on');
    expect(ha.serviceCalls.at(-1)).toEqual({
      domain: 'light',
      service: 'turn_on',
      body: { entity_id: 'light.desk_warning', color_name: 'red' },
    });
  });

  it('maps an HA 400 (unknown service) to ha_error with the message', async () => {
    const res = await request(app)
      .post('/ops/call-service')
      .set(AUTH)
      .send(targetBody({ domain: 'nope', service: 'missing' }));
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('ha_error');
    expect(res.body.message).toContain('not found');
  });

  it('refuses a non-snake-case domain before dialing HA', async () => {
    const res = await request(app)
      .post('/ops/call-service')
      .set(AUTH)
      .send(targetBody({ domain: 'Light!', service: 'turn_on' }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_error');
  });
});

describe('get-state / list-states', () => {
  it('returns one entity state', async () => {
    const res = await request(app)
      .post('/ops/get-state')
      .set(AUTH)
      .send(targetBody({ entityId: 'binary_sensor.office_occupancy' }));
    expect(res.status).toBe(200);
    expect(res.body.state.state).toBe('on');
    expect(res.body.state.attributes.device_class).toBe('occupancy');
  });

  it('maps an unknown entity to ha_not_found', async () => {
    const res = await request(app)
      .post('/ops/get-state')
      .set(AUTH)
      .send(targetBody({ entityId: 'light.gone' }));
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('ha_not_found');
  });

  it('filters list-states by domain', async () => {
    const res = await request(app).post('/ops/list-states').set(AUTH).send(targetBody({ domain: 'light' }));
    expect(res.status).toBe(200);
    expect(res.body.states).toHaveLength(1);
    expect(res.body.states[0].entity_id).toBe('light.desk_warning');
    expect(res.body.truncated).toBe(false);
  });

  it('filters list-states by explicit entityIds', async () => {
    const res = await request(app)
      .post('/ops/list-states')
      .set(AUTH)
      .send(targetBody({ entityIds: ['sensor.outside_temperature'] }));
    expect(res.body.states.map((s: { entity_id: string }) => s.entity_id)).toEqual([
      'sensor.outside_temperature',
    ]);
  });

  it('maps a rejected token to ha_auth_failed', async () => {
    const res = await request(app)
      .post('/ops/get-state')
      .set(AUTH)
      .send({ baseUrl: ha.url, accessToken: 'wrong', entityId: 'light.desk_warning' });
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('ha_auth_failed');
  });
});

describe('render-template', () => {
  it('returns the rendered text', async () => {
    const res = await request(app)
      .post('/ops/render-template')
      .set(AUTH)
      .send(targetBody({ template: "Outside: {{ states('sensor.outside_temperature') }} °C" }));
    expect(res.status).toBe(200);
    expect(res.body.result).toBe('Outside: 21.4 °C');
  });

  it('passes a template syntax error through as ha_error', async () => {
    const res = await request(app)
      .post('/ops/render-template')
      .set(AUTH)
      .send(targetBody({ template: '{% bad' }));
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('ha_error');
    expect(res.body.message).toContain('TemplateSyntaxError');
  });
});

describe('fire-event', () => {
  it('fires the event with its data', async () => {
    const res = await request(app)
      .post('/ops/fire-event')
      .set(AUTH)
      .send(targetBody({ eventType: 'hadron_attention', eventData: { pending_questions: 3 } }));
    expect(res.status).toBe(200);
    expect(res.body.message).toContain('hadron_attention');
    expect(ha.events.at(-1)).toEqual({ eventType: 'hadron_attention', body: { pending_questions: 3 } });
  });
});

describe('list-services', () => {
  it('slims the catalog to domain/service/description', async () => {
    const res = await request(app).post('/ops/list-services').set(AUTH).send(targetBody());
    expect(res.status).toBe(200);
    expect(res.body.services).toContainEqual({
      domain: 'automation',
      service: 'trigger',
      description: 'Trigger an automation.',
    });
  });

  it('filters by domain', async () => {
    const res = await request(app).post('/ops/list-services').set(AUTH).send(targetBody({ domain: 'light' }));
    expect(res.body.services).toHaveLength(2);
  });
});

describe('input shape', () => {
  it('rejects unknown body keys (strict schemas)', async () => {
    const res = await request(app)
      .post('/ops/get-state')
      .set(AUTH)
      .send(targetBody({ entityId: 'light.desk_warning', extra: true }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_error');
  });

  it('maps a malformed JSON body to the validation_error contract', async () => {
    const res = await request(app)
      .post('/ops/get-state')
      .set(AUTH)
      .set('content-type', 'application/json')
      .send('{ not valid json');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_error');
  });
});
