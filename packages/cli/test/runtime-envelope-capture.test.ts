import { describe, expect, it, jest } from '@jest/globals';
import { EnvelopeCapture } from '../src/runtime.js';

const url = 'https://example.com';

describe('EnvelopeCapture.fetch', () => {
  it.each([
    [204, 'No Content'],
    [205, 'Reset Content'],
    [304, 'Not Modified'],
  ])('preserves the null body and metadata for HTTP %i', async (status, statusText) => {
    const original = new Response(null, { status, statusText, headers: { etag: '"v1"' } });
    const capture = new EnvelopeCapture(async () => original);

    const response = await capture.fetch(url);

    expect(response.status).toBe(status);
    expect(response.statusText).toBe(statusText);
    expect([...response.headers]).toEqual([['etag', '"v1"']]);
    expect(response.body).toBeNull();
    expect(await response.text()).toBe('');
    expect(capture.latest()).toStrictEqual({ body: '', status });
  });

  it('passes through an HTTP 101 response and captures its empty body', async () => {
    const original = new Response(null, {
      statusText: 'Switching Protocols',
      headers: { upgrade: 'websocket' },
    });
    // The public Response constructor only accepts status codes from 200 to 599.
    Object.defineProperty(original, 'status', { value: 101 });
    const capture = new EnvelopeCapture(async () => original);

    const response = await capture.fetch(url);

    expect(response.status).toBe(101);
    expect(response.statusText).toBe('Switching Protocols');
    expect([...response.headers]).toEqual([['upgrade', 'websocket']]);
    expect(response.body).toBeNull();
    expect(capture.latest()).toStrictEqual({ body: '', status: 101 });
  });

  it.each([
    [200, 'application/json', '{"success": true,\n"data":[]}'],
    [200, 'application/json', null],
    [400, 'text/plain', 'Bad request\n'],
    [503, 'application/json', '{"error":"TRADING_HALTED"}'],
  ])('replays HTTP %i (%s) with the original body %j', async (status, contentType, body) => {
    const original = new Response(body, { status, headers: { 'content-type': contentType } });
    const capture = new EnvelopeCapture(async () => original);

    const response = await capture.fetch(url);

    expect(response.status).toBe(status);
    expect([...response.headers]).toEqual([['content-type', contentType]]);
    expect(await response.text()).toBe(body ?? '');
    expect(capture.latest()).toStrictEqual({ body: body ?? '', status });
  });
});

describe('bounded envelope capture', () => {
  it('forgets a previous HTTP error if a retry fails before headers', async () => {
    let attempt = 0;
    const capture = new EnvelopeCapture(async () => {
      if (attempt++ === 0) return new Response('{"retry":true}', { status: 429 });
      throw new Error('offline');
    });
    await capture.fetch(url);
    await expect(capture.fetch(url)).rejects.toThrow('offline');
    expect(capture.latest()).toBeUndefined();
  });

  it('cancels oversized 429 bodies and preserves the status for SDK retry handling', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(new Uint8Array(256 * 1024 + 1));
        },
        pull(controller) {
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const capture = new EnvelopeCapture(async () => new Response(body, { status: 429 }));
    const response = await capture.fetch(url);
    expect(cancelled).toBe(true);
    expect(response.status).toBe(429);
    expect(await response.text()).toBe('');
    expect(capture.latest()).toEqual({ body: '', status: 429 });
  });

  it('counts actual bytes even when a stream understates its length', async () => {
    let cancelled = false;
    let chunks = 0;
    const chunk = new Uint8Array(1024 * 1024);
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (++chunks > 33) controller.close();
          else controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const capture = new EnvelopeCapture(
      async () => new Response(body, { headers: { 'content-length': '1' } }),
    );
    await expect(capture.fetch(url).then(() => undefined)).rejects.toThrow(/too large/);
    expect(cancelled).toBe(true);
    expect(capture.latest()).toBeUndefined();
  });
});

it('releases a stalled rate limit body at the SDK deadline', async () => {
  jest.useFakeTimers();
  try {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => controller.close(), 5000);
      },
      cancel() {
        cancelled = true;
      },
    });
    const capture = new EnvelopeCapture(async () => new Response(stream, { status: 429 }));
    const pending = capture.fetch(url);
    await jest.advanceTimersByTimeAsync(2000);
    expect(cancelled).toBe(true);
    expect((await pending).status).toBe(429);
  } finally {
    jest.useRealTimers();
  }
});
