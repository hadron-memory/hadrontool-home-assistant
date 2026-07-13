/**
 * Response bounding is a stated defense (haApi.ts header): a huge upstream
 * body must not be buffered whole. These pin readBoundedText against both the
 * declared-Content-Length shortcut and a chunked body that only reveals its
 * size as it streams.
 */
import { describe, expect, it } from 'vitest';
import type { LookupAddress } from 'node:dns';
import { pinnedLookup, readBoundedText } from './haApi.js';
import { HaApiError } from './errors.js';

describe('readBoundedText — upstream response bounding', () => {
  it('reads a body under the cap whole', async () => {
    const res = new Response('hello world');
    expect(await readBoundedText(res, 1024)).toBe('hello world');
  });

  it('rejects up front when Content-Length exceeds the cap', async () => {
    const res = new Response(new ReadableStream({ start: (c) => c.close() }), {
      headers: { 'content-length': '2000' },
    });
    await expect(readBoundedText(res, 100)).rejects.toBeInstanceOf(HaApiError);
  });

  it('rejects a chunked body with no Content-Length once it crosses the cap', async () => {
    let chunks = 0;
    const stream = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(64));
        if (++chunks >= 10) controller.close();
      },
    });
    const res = new Response(stream);
    await expect(readBoundedText(res, 100)).rejects.toBeInstanceOf(HaApiError);
  });
});

describe('pinnedLookup — DNS-rebinding pin', () => {
  const call = (
    addrs: LookupAddress[],
    options: { all?: boolean; family?: number },
  ): Promise<{ address: unknown; family?: number }> =>
    new Promise((resolve, reject) => {
      pinnedLookup(addrs)('rebind.example', options, (err, address, family) =>
        err ? reject(err) : resolve({ address, family }),
      );
    });

  it('hands back the whole validated set for an all=true query (no re-resolution)', async () => {
    const addrs: LookupAddress[] = [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ];
    const res = await call(addrs, { all: true });
    expect(res.address).toEqual(addrs);
  });

  it('hands back the first address+family for a single query', async () => {
    const res = await call([{ address: '93.184.216.34', family: 4 }], { all: false });
    expect(res).toEqual({ address: '93.184.216.34', family: 4 });
  });

  it('refuses to return a private address even if one slips into the pin set', async () => {
    await expect(call([{ address: '127.0.0.1', family: 4 }], { all: false })).rejects.toThrow(/re-validation/);
  });

  it('errors on an empty pin set instead of indexing undefined', async () => {
    await expect(call([], { all: true })).rejects.toThrow(/no pinned addresses/);
  });

  it('honors an explicitly requested family for a single query', async () => {
    const addrs: LookupAddress[] = [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ];
    const res = await call(addrs, { all: false, family: 6 });
    expect(res).toEqual({ address: '2606:4700:4700::1111', family: 6 });
  });

  it('errors when no pinned address matches the requested family', async () => {
    await expect(call([{ address: '93.184.216.34', family: 4 }], { all: false, family: 6 })).rejects.toThrow(
      /family 6/,
    );
  });
});
