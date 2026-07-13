/**
 * The response-byte cap is a defense, so a mis-set HA_TOOL_MAX_RESPONSE_BYTES
 * must never silently disable it: fall back to the default in dev, refuse to
 * boot in production. Each case re-imports config with a stubbed env.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const DEFAULT = 8 * 1024 * 1024;

describe('config — HA_TOOL_MAX_RESPONSE_BYTES validation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('uses the value when it is a positive integer', async () => {
    vi.stubEnv('HA_TOOL_MAX_RESPONSE_BYTES', '1048576');
    vi.resetModules();
    const { config } = await import('./config.js');
    expect(config.maxResponseBytes).toBe(1_048_576);
  });

  it('falls back to the default for a non-numeric value in development', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('HA_TOOL_MAX_RESPONSE_BYTES', '8mb');
    vi.resetModules();
    const { config } = await import('./config.js');
    expect(config.maxResponseBytes).toBe(DEFAULT);
  });

  it('refuses to boot on an invalid value in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('HA_TOOL_TOKEN', 'prod-token'); // satisfy the required() gate
    vi.stubEnv('HA_TOOL_MAX_RESPONSE_BYTES', 'Infinity');
    vi.resetModules();
    await expect(import('./config.js')).rejects.toThrow(/positive integer/);
  });
});
