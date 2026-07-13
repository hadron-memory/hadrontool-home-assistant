/**
 * Response bounding is a stated defense (haApi.ts header): a huge upstream
 * body must not be buffered whole. These pin readBoundedText against both the
 * declared-Content-Length shortcut and a chunked body that only reveals its
 * size as it streams.
 */
import { describe, expect, it } from 'vitest';
import { readBoundedText } from './haApi.js';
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
