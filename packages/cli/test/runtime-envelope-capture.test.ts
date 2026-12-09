import { describe, expect, it } from '@jest/globals';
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
