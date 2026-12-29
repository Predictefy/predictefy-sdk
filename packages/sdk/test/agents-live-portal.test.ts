import { describe, expect, it } from '@jest/globals';
import {
  AgentsLiveClient,
  type LiveBindingInput,
  type LiveConsentBody,
  type LiveOrderQuery,
  type LiveReadinessBody,
  type LiveRequestOptions,
  type LiveStopBody,
  type StartLiveRunBody,
} from '../src/agents-live-portal.js';
import { PlatformUnavailableError, ValidationError } from '../src/errors.js';
import { HttpClient } from '../src/http.js';
import { fakeFetch, jsonResponse, ok, parseUrl } from './helpers.js';

const baseUrl = 'https://portal.test';
const id = 'a?b#c %é';
const encoded = 'a%3Fb%23c%20%25%C3%A9';
const run = `/runs/${encoded}/live`;
const binding = `/live/bindings/${encoded}`;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ref = '4f0c1b9e-0000-4000-8000-000000000001';
const caps = {
  maxOrderUsd: '0.000001',
  maxOpenExposureUsd: '20',
  maxDailySpendUsd: '50',
  maxDailyLossUsd: '10',
  maxOrdersPerMinute: 5,
  maxOpenOrders: 3,
};
const consent: LiveConsentBody = {
  termsVersion: 'v1',
  termsHash: 'a'.repeat(64),
  acknowledge: 'I_ACCEPT_LIVE_TRADING_RISK',
};
const core: LiveBindingInput = { lane: 'core_execution', venue: 'example', credentialId: ref };
const relay = {
  name: 'relay',
  baseUrl: 'https://relay.test',
  keyId: 'k1',
  publicKey: 'a'.repeat(43),
};
const readiness: LiveReadinessBody = {
  strategyId: ref,
  revision: 3,
  mode: 'live',
  live: { caps, legPolicy: { mode: 'single_venue' }, bindings: [ref] },
};
const start: StartLiveRunBody = {
  revision: 3,
  mode: 'live',
  readinessId: ref,
  confirm: true,
  live: { ...readiness.live, confirmLive: 'START_LIVE_TRADING' },
};
const patch = { maxOrderUsd: '0.000001' };
const stop: LiveStopBody = { confirm: true, reason: 'manual' };
const page = { limit: 100, cursor: 'a+/=' };
const pageQuery = { limit: '100', cursor: 'a+/=' };
const orders: LiveOrderQuery = { ...page, state: 'working', receiptsState: 'pending' };

interface Route {
  method: 'GET' | 'POST' | 'DELETE' | 'PATCH';
  path: string;
  call: (client: AgentsLiveClient, opts?: LiveRequestOptions) => Promise<unknown>;
  body?: object;
  query?: Record<string, string>;
}

const routes: Route[] = [
  { method: 'GET', path: '/live/eligibility', call: (c, o) => c.getEligibility(o) },
  {
    method: 'POST',
    path: '/live/consents',
    call: (c, o) => c.recordConsent(consent, o),
    body: consent,
  },
  { method: 'DELETE', path: '/live/consents/current', call: (c, o) => c.revokeConsent(o) },
  { method: 'GET', path: '/live/limits', call: (c, o) => c.getLimits(o) },
  { method: 'PATCH', path: '/live/limits', call: (c, o) => c.updateLimits(caps, o), body: caps },
  {
    method: 'GET',
    path: '/live/bindings',
    call: (c, o) => c.listBindings(page, o),
    query: pageQuery,
  },
  { method: 'POST', path: '/live/bindings', call: (c, o) => c.createBinding(core, o), body: core },
  { method: 'GET', path: binding, call: (c, o) => c.getBinding(id, o) },
  { method: 'DELETE', path: binding, call: (c, o) => c.revokeBinding(id, o) },
  { method: 'GET', path: '/live/relays', call: (c, o) => c.listRelays(o) },
  { method: 'POST', path: '/live/relays', call: (c, o) => c.registerRelay(relay, o), body: relay },
  {
    method: 'POST',
    path: '/live/readiness',
    call: (c, o) => c.checkReadiness(readiness, o),
    body: readiness,
  },
  {
    method: 'POST',
    path: `/strategies/${encoded}/live/runs`,
    call: (c, o) => c.startLiveRun(id, start, o),
    body: start,
  },
  { method: 'GET', path: run, call: (c, o) => c.getLiveRun(id, o) },
  { method: 'PATCH', path: run, call: (c, o) => c.updateLiveRunCaps(id, patch, o), body: patch },
  { method: 'POST', path: run + '/halt', call: (c, o) => c.haltLiveRun(id, stop, o), body: stop },
  { method: 'POST', path: run + '/kill', call: (c, o) => c.killLiveRun(id, stop, o), body: stop },
  {
    method: 'GET',
    path: run + '/orders',
    call: (c, o) => c.listLiveOrders(id, orders, o),
    query: { ...pageQuery, state: 'working', receiptsState: 'pending' },
  },
  { method: 'GET', path: run + '/reconciliation', call: (c, o) => c.getLiveReconciliation(id, o) },
];

describe('AgentsLiveClient', () => {
  it.each(routes)('$method $path', async ({ method, path, call, body, query }) => {
    const data = { path, page: { limit: 100, nextCursor: null } };
    const { fn, calls } = fakeFetch(jsonResponse({ ok: true, data }), ok(data), ok(data));
    const client = new AgentsLiveClient({ baseUrl, apiKey: 'testkey', fetchFn: fn });
    await expect(call(client)).resolves.toEqual(data);
    const opts = { idempotencyKey: 'retry-1' };
    await call(client, opts);
    await call(client, opts);
    expect(calls).toHaveLength(3);
    for (const [index, sent] of calls.entries()) {
      const url = parseUrl(sent.url);
      expect(sent.method).toBe(method);
      expect(url.origin).toBe(baseUrl);
      expect(url.path).toBe('/api/platform/v1/agents' + path);
      expect(Object.fromEntries(url.params)).toEqual(query ?? {});
      expect(sent.body).toBe(JSON.stringify(body));
      expect(sent.headers['authorization']).toBe('Bearer testkey');
      expect(sent.headers['x-predictefy-agents-contract']).toBe('agents-v1.3');
      const key = sent.headers['idempotency-key'];
      if (index > 0) expect(key).toBe('retry-1');
      else if (method === 'GET') expect(key).toBeUndefined();
      else expect(key).toMatch(uuid);
    }
  });

  it('uses independent UUIDs and supplies the required confirmation for bodyless stops', async () => {
    const { fn, calls } = fakeFetch(ok({}), ok({}), ok({}));
    const client = new AgentsLiveClient(new HttpClient({ baseUrl, fetchFn: fn }));
    await client.haltLiveRun(id);
    await client.haltLiveRun(id);
    await client.killLiveRun(id);
    expect(new Set(calls.map((c) => c.headers['idempotency-key'])).size).toBe(3);
    for (const call of calls) expect(call.body).toBe('{"confirm":true}');
  });

  it.each([
    '',
    ' ',
    ' padded',
    '.',
    '..',
    'a/b',
    'a%2fb',
    '%252f',
    '%00',
    'a\\b',
    'a\nb',
    'a\0b',
    'a\x7fb',
    'a\x85b',
    '\ud800',
  ])('rejects unsafe path id %j before sending', async (bad) => {
    const { fn, calls } = fakeFetch();
    const client = new AgentsLiveClient({ baseUrl, fetchFn: fn });
    await expect(client.getBinding(bad)).rejects.toBeInstanceOf(ValidationError);
    await expect(client.revokeBinding(bad)).rejects.toBeInstanceOf(ValidationError);
    await expect(client.startLiveRun(bad, start)).rejects.toBeInstanceOf(ValidationError);
    await expect(client.killLiveRun(bad)).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  });

  it('refuses non-string ids from untyped callers and invalid limits', async () => {
    const { fn, calls } = fakeFetch();
    const client = new AgentsLiveClient({ baseUrl, fetchFn: fn });
    for (const bad of [undefined, null, false, 123, {}, Array(2)]) {
      await expect(Reflect.apply(client.getLiveRun, client, [bad])).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    for (const limit of [0, 101, 1.5, NaN, Infinity, Number.MAX_VALUE]) {
      await expect(client.listLiveOrders(id, { limit })).rejects.toBeInstanceOf(ValidationError);
    }
    expect(calls).toHaveLength(0);
  });

  it.each(['', ' bad', 'a,b', 'a\nb', 'null', 'undefined', 'x'.repeat(201)])(
    'rejects invalid retry key %j without substituting a UUID',
    async (idempotencyKey) => {
      const { fn, calls } = fakeFetch();
      const client = new AgentsLiveClient({ baseUrl, fetchFn: fn });
      await expect(client.revokeConsent({ idempotencyKey })).rejects.toMatchObject({
        code: 'INVALID_IDEMPOTENCY_KEY',
      });
      expect(calls).toHaveLength(0);
    },
  );

  it('requires both start confirmations and refuses malformed success data', async () => {
    const { fn, calls } = fakeFetch(jsonResponse({ ok: true, data: null }));
    const client = new AgentsLiveClient({ baseUrl, fetchFn: fn });
    for (const body of [
      { ...start, confirm: false },
      { ...start, live: readiness.live },
    ]) {
      await expect(Reflect.apply(client.startLiveRun, client, [id, body])).rejects.toMatchObject({
        code: 'LIVE_CONFIRMATION_REQUIRED',
      });
    }
    expect(calls).toHaveLength(0);
    await expect(client.getLimits()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('preserves the typed control timeout and never replays a write on its own', async () => {
    const error = {
      code: 'CONTROL_TIMEOUT',
      message: 'unconfirmed',
      retryable: true,
      details: { outcome: 'unknown' },
    };
    const { fn, calls } = fakeFetch(
      jsonResponse({ ok: false, error }, { status: 503, headers: { 'x-request-id': 'req1' } }),
    );
    const client = new AgentsLiveClient({ baseUrl, fetchFn: fn });
    const result = client.killLiveRun(id);
    await expect(result).rejects.toBeInstanceOf(PlatformUnavailableError);
    await expect(result).rejects.toMatchObject({ ...error, status: 503, requestId: 'req1' });
    expect(calls).toHaveLength(1);
  });
});
