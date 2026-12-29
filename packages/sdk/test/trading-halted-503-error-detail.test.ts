import { describe, expect, it } from '@jest/globals';
import { PlatformUnavailableError } from '../src/errors.js';
import { HttpClient } from '../src/http.js';
import { fakeFetch, jsonResponse } from './helpers.js';

function request(body: unknown, apiKey = 'sdk-test-key') {
  const { fn } = fakeFetch(
    jsonResponse(body, { status: 503, headers: { 'x-request-id': 'req-halt' } }),
  );
  const http = new HttpClient({ baseUrl: 'https://exec.test', apiKey, fetchFn: fn });
  return http.request('POST', '/v1/orders');
}

describe('flat HTTP 503 errors', () => {
  it('preserves the execution refusal, its reason, null timestamp and request ID', async () => {
    const reason = 'trading halt state unreadable';
    const result = request({ error: 'TRADING_HALTED', reason, since: null });
    await expect(result).rejects.toBeInstanceOf(PlatformUnavailableError);
    await expect(result).rejects.toMatchObject({
      status: 503,
      code: 'TRADING_HALTED',
      retryable: false,
      message: expect.stringContaining(reason),
      details: { reason, since: null },
      requestId: 'req-halt',
    });
  });

  it.each([null, '  '])(
    'keeps the timestamp and omits a %p reason from the message',
    async (reason) => {
      const since = '2026-12-29T10:45:00Z';
      await expect(request({ error: 'TRADING_HALTED', reason, since })).rejects.toMatchObject({
        message: 'trading is halted',
        details: { reason, since },
      });
    },
  );

  it('redacts the key in the halt message and structured fields', async () => {
    const key = 'sdk-test-key';
    const reason = `halted for ${key}`;
    await expect(
      request({ error: 'TRADING_HALTED', reason, since: key }, key),
    ).rejects.toMatchObject({
      message: 'trading is halted: halted for [redacted]',
      details: { reason: 'halted for [redacted]', since: '[redacted]' },
    });
  });

  it('uses the reason for another service code and ignores malformed metadata', async () => {
    const body = { error: 'EXEC_UNAVAILABLE', reason: 'pool busy', since: {}, exchange: 4 };
    const result = request(body);
    await expect(result).rejects.toMatchObject({
      code: 'EXEC_UNAVAILABLE',
      message: 'pool busy',
      retryable: true,
      exchange: null,
      details: { reason: 'pool busy' },
    });
    await expect(result).rejects.not.toHaveProperty('details.since');
  });

  it('recognizes a flat service error on a route that also accepts bare pages', async () => {
    const body = { error: 'SERVICE_UNAVAILABLE', message: 'maintenance' };
    const { fn } = fakeFetch(jsonResponse(body, { status: 503 }));
    const http = new HttpClient({ baseUrl: 'https://api.test', fetchFn: fn });
    const result = http.request('GET', '/page', { bareBody: () => 'invalid' });
    await expect(result).rejects.toMatchObject({ code: body.error, message: body.message });
  });

  it('drops a code containing the key and redacts the message, details and identifiers', async () => {
    const body = {
      error: 'SERVICE_PRIVATE_UNAVAILABLE',
      message: 'busy PRIVATE',
      reason: 'pool PRIVATE',
      requestId: 'req-PRIVATE',
      exchange: 'venue-PRIVATE',
      retryable: false,
    };
    await expect(request(body, 'PRIVATE')).rejects.toMatchObject({
      code: 'HTTP_503',
      message: 'busy [redacted]',
      details: { reason: 'pool [redacted]' },
      requestId: 'req-[redacted]',
      exchange: 'venue-[redacted]',
      retryable: false,
    });
  });
});
