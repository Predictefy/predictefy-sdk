// billing-webhooks.test.ts — billing.subscribe (mirrors billing.checkout) and the
// webhooks namespace (CRUD + delivery polling). Request shaping (path,
// method, body, Bearer auth) + envelope/error mapping. Zero network (injected fetch).
import { describe, it, expect } from '@jest/globals';
import { Predictefy, type WebhookEndpointRotated } from '../src/index.js';
import { NotFoundError, PlatformUnavailableError } from '../src/errors.js';
import { fakeFetch, ok, apiError, parseUrl } from './helpers.js';

const KEY = 'pk_test_12345';
function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: KEY, fetch: fn });
}

describe('billing.subscribe', () => {
  it('POSTs { planId } to /v1/billing/subscribe with the Bearer key', async () => {
    const { fn, calls } = fakeFetch(ok({ url: 'https://checkout.stripe.com/s/sub_1' }));
    const session = await client(fn).billing.subscribe({ planId: 'growth' });
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(parseUrl(call.url).path).toBe('/v1/billing/subscribe');
    expect(JSON.parse(call.body!)).toEqual({ planId: 'growth' });
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(session.url).toBe('https://checkout.stripe.com/s/sub_1');
  });

  it('maps PLAN_NOT_FOUND to NotFoundError', async () => {
    const { fn } = fakeFetch(
      apiError(404, 'PLAN_NOT_FOUND', 'unknown, inactive, or unpriced plan'),
    );
    await expect(client(fn).billing.subscribe({ planId: 'ghost' })).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe('webhooks CRUD', () => {
  it('create POSTs { url, events } and returns the endpoint incl. the one-time secret', async () => {
    const created = {
      id: 'wh-1',
      url: 'https://hooks.example.com/predictefy',
      events: ['ingest.run.completed'],
      active: true,
      createdAt: '2026-07-07T00:00:00.000Z',
      secret: 'whsec_abc123',
    };
    const { fn, calls } = fakeFetch(ok(created));
    const body = { url: 'https://hooks.example.com/predictefy', events: ['ingest.run.completed'] };
    const endpoint = await client(fn).webhooks.create(body);
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(parseUrl(call.url).path).toBe('/v1/webhooks');
    expect(JSON.parse(call.body!)).toEqual(body);
    expect(endpoint.secret).toBe('whsec_abc123'); // returned ONCE
    expect(endpoint.id).toBe('wh-1');
  });

  it('list GETs /v1/webhooks and returns its data array', async () => {
    const rows = [
      {
        id: 'wh-1',
        url: 'https://hooks.example.com/a',
        events: ['matcher.run.completed'],
        active: true,
        createdAt: '2026-07-07T00:00:00.000Z',
      },
    ];
    const { fn, calls } = fakeFetch(ok(rows));
    const endpoints = await client(fn).webhooks.list();
    expect(calls[0]!.method).toBe('GET');
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/webhooks');
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0]!.id).toBe('wh-1');
    // secrets are never present on a list read
    expect((endpoints[0] as { secret?: string }).secret).toBeUndefined();
  });

  it('delete issues DELETE /v1/webhooks/:id (id url-encoded)', async () => {
    const { fn, calls } = fakeFetch(ok({ deleted: true }));
    await client(fn).webhooks.delete('wh-1');
    const call = calls[0]!;
    expect(call.method).toBe('DELETE');
    expect(parseUrl(call.url).path).toBe('/v1/webhooks/wh-1');
    // DELETE carries no body.
    expect(call.body).toBeUndefined();
  });

  it('delete maps WEBHOOK_NOT_FOUND to NotFoundError', async () => {
    const { fn } = fakeFetch(apiError(404, 'WEBHOOK_NOT_FOUND', 'webhook endpoint not found'));
    await expect(client(fn).webhooks.delete('wh-x')).rejects.toBeInstanceOf(NotFoundError);
  });

  it.each([
    ['wh-1', 'wh-1'],
    ['wh/1?#', 'wh%2F1%3F%23'],
  ])(
    'rotate POSTs the encoded endpoint %s and returns the one-time secret',
    async (id, encoded) => {
      const rotated: WebhookEndpointRotated = {
        id,
        url: 'https://hooks.example.com/predictefy',
        events: ['ingest.run.completed'],
        active: true,
        createdAt: '2026-07-07T00:00:00.000Z',
        secret: 'whsec_rotated123',
        rotatedAt: '2026-09-15T00:00:00.000Z',
      };
      const { fn, calls } = fakeFetch(ok(rotated));
      const endpoint: WebhookEndpointRotated = await client(fn).webhooks.rotate(id);
      const call = calls[0]!;
      expect(call.method).toBe('POST');
      expect(parseUrl(call.url).path).toBe(`/v1/webhooks/${encoded}/rotate`);
      expect(call.body).toBeUndefined();
      expect(endpoint).toEqual(rotated);
      expect(endpoint.secret).toBe('whsec_rotated123'); // returned ONCE
      expect(endpoint.rotatedAt).toBe('2026-09-15T00:00:00.000Z');
    },
  );

  it('rotate maps WEBHOOK_NOT_FOUND to NotFoundError', async () => {
    const { fn } = fakeFetch(apiError(404, 'WEBHOOK_NOT_FOUND', 'webhook endpoint not found'));
    await expect(client(fn).webhooks.rotate('wh-x')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('deliveries GETs the encoded endpoint path with the stable cursor params', async () => {
    const page = {
      deliveries: [
        {
          id: '42',
          event: 'execution.status.changed',
          payload: { executionId: 'exec-1' },
          status: 'delivered',
          createdAt: '2026-08-02T01:02:03.000Z',
          deliveredAt: '2026-08-02T01:02:04.000Z',
        },
      ],
      nextCursor: '42',
    };
    const { fn, calls } = fakeFetch(ok(page));

    const result = await client(fn).webhooks.deliveries('wh/1', { after: '41', limit: 2 });

    const call = calls[0]!;
    expect(call.method).toBe('GET');
    expect(parseUrl(call.url).path).toBe('/v1/webhooks/wh%2F1/deliveries');
    expect(Object.fromEntries(parseUrl(call.url).params)).toEqual({ after: '41', limit: '2' });
    expect(result).toEqual(page);
  });

  it('surfaces a 503 PLATFORM_UNAVAILABLE from the platform-off path', async () => {
    const { fn } = fakeFetch(
      apiError(503, 'PLATFORM_UNAVAILABLE', 'platform unavailable', { retryable: true }),
    );
    await expect(client(fn).webhooks.list()).rejects.toBeInstanceOf(PlatformUnavailableError);
  });
});
