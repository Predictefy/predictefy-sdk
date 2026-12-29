import { describe, expect, it } from '@jest/globals';
import {
  AgentsClient,
  AgentsLiveClient,
  Predictefy,
  PredictefyError,
  type AgentStopRunParams,
  type LiveBindingInput,
  type LiveCaps,
  type LiveConsentBody,
  type LiveReadinessBody,
  type LiveRelayInput,
  type LiveRequestOptions,
  type StartLiveRunBody,
} from '../src/index.js';
import { sanitizeErrorDetail } from '../src/errors.js';
import { fakeFetch, jsonResponse, ok } from './helpers.js';

const baseUrl = 'https://portal.test';
const apiKey = 'fixture-portal-key';
const linkCode = 'fixture-single-use-link';
const relaySecret = 'fixture-relay-secret';
const upstreamToken = 'fixture-upstream-token';
const privateKey = '0x' + 'aB'.repeat(32);
const publicId = '0x' + 'cD'.repeat(32);
const prefixedSecrets = ['pfy_test-123', 'sk_test_456', 'relay_link_once', 'pfy_relay_x'];
const sensitiveFields = {
  relayCode: linkCode,
  relay_code: linkCode,
  linkCode,
  link_code: linkCode,
  relaySecret,
  pairing_secret: relaySecret,
  token: upstreamToken,
  secret: relaySecret,
  privateKey,
  private_key: privateKey,
  key: privateKey,
  authorization: `Basic ${upstreamToken}`,
  'proxy-authorization': `Basic ${upstreamToken}`,
  apiKey: upstreamToken,
  api_key: upstreamToken,
  'x-api-key': upstreamToken,
  sessionToken: upstreamToken,
  session_token: upstreamToken,
  password: upstreamToken,
  passphrase: upstreamToken,
  signature: { bytes: [relaySecret] },
};
const errorStatuses = [400, 401, 403, 409, 422, 429, 500];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const retryKey = 'eeffac21-6523-45a9-9635-dba31351b7d0';
const caps: LiveCaps = {
  maxOrderUsd: '1',
  maxOpenExposureUsd: '5',
  maxDailySpendUsd: '10',
  maxDailyLossUsd: '2',
  maxOrdersPerMinute: 5,
  maxOpenOrders: 2,
};
const consent: LiveConsentBody = {
  termsVersion: 'v1',
  termsHash: 'a'.repeat(64),
  acknowledge: 'I_ACCEPT_LIVE_TRADING_RISK',
};
const binding: LiveBindingInput = {
  lane: 'delegated_wallet_relay',
  venue: 'polymarket',
  relayId: 'relay-1',
  linkCode,
};
const relay: LiveRelayInput = {
  name: 'test relay',
  baseUrl: 'https://relay.test',
  keyId: 'public-1',
  publicKey: 'a'.repeat(43),
};
const readiness: LiveReadinessBody = {
  strategyId: 'strategy-1',
  revision: 1,
  mode: 'live',
  live: { caps, legPolicy: { mode: 'single_venue' }, bindings: ['binding-1'] },
};
const start: StartLiveRunBody = {
  revision: 1,
  mode: 'live',
  readinessId: 'ready-1',
  confirm: true,
  live: { ...readiness.live, confirmLive: 'START_LIVE_TRADING' },
};

type Route = [
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  call: (client: AgentsLiveClient, options?: LiveRequestOptions) => Promise<unknown>,
  expectedBody?: object,
];

// Keep the Portal contract exhaustive when the public client gains a method.
const routes: Record<keyof AgentsLiveClient, Route> = {
  getEligibility: ['GET', '/live/eligibility', (c) => c.getEligibility()],
  recordConsent: ['POST', '/live/consents', (c, opts) => c.recordConsent(consent, opts), consent],
  revokeConsent: ['DELETE', '/live/consents/current', (c, opts) => c.revokeConsent(opts)],
  getLimits: ['GET', '/live/limits', (c) => c.getLimits()],
  updateLimits: ['PATCH', '/live/limits', (c, opts) => c.updateLimits(caps, opts), caps],
  listBindings: ['GET', '/live/bindings', (c) => c.listBindings()],
  createBinding: ['POST', '/live/bindings', (c, opts) => c.createBinding(binding, opts), binding],
  getBinding: ['GET', '/live/bindings/binding%231', (c) => c.getBinding('binding#1')],
  revokeBinding: [
    'DELETE',
    '/live/bindings/binding%231',
    (c, opts) => c.revokeBinding('binding#1', opts),
  ],
  listRelays: ['GET', '/live/relays', (c) => c.listRelays()],
  registerRelay: ['POST', '/live/relays', (c, opts) => c.registerRelay(relay, opts), relay],
  checkReadiness: [
    'POST',
    '/live/readiness',
    (c, opts) => c.checkReadiness(readiness, opts),
    readiness,
  ],
  startLiveRun: [
    'POST',
    '/strategies/strategy-1/live/runs',
    (c, opts) => c.startLiveRun('strategy-1', start, opts),
    start,
  ],
  getLiveRun: ['GET', '/runs/run-1/live', (c) => c.getLiveRun('run-1')],
  updateLiveRunCaps: [
    'PATCH',
    '/runs/run-1/live',
    (c, opts) => c.updateLiveRunCaps('run-1', { maxOpenOrders: 1 }, opts),
    { maxOpenOrders: 1 },
  ],
  haltLiveRun: [
    'POST',
    '/runs/run-1/live/halt',
    (c, opts) => c.haltLiveRun('run-1', undefined, opts),
    { confirm: true },
  ],
  killLiveRun: [
    'POST',
    '/runs/run-1/live/kill',
    (c, opts) => c.killLiveRun('run-1', undefined, opts),
    { confirm: true },
  ],
  listLiveOrders: ['GET', '/runs/run-1/live/orders', (c) => c.listLiveOrders('run-1')],
  getLiveReconciliation: [
    'GET',
    '/runs/run-1/live/reconciliation',
    (c) => c.getLiveReconciliation('run-1'),
  ],
};
const writes = Object.values(routes).filter(([method]) => method !== 'GET');

async function expectSafeError(request: Promise<unknown>, status: number) {
  const error = await request.catch((cause: unknown) => cause);
  if (!(error instanceof PredictefyError)) throw new Error('Expected a typed SDK rejection');
  expect(error.status).toBe(status);
  const serialized = JSON.stringify(error);
  for (const secret of [
    apiKey,
    upstreamToken,
    relaySecret,
    linkCode,
    privateKey,
    ...prefixedSecrets,
  ]) {
    expect(error.message).not.toContain(secret);
    expect(serialized).not.toContain(secret);
  }
  return error;
}

describe('TA1L live execution through the SDK root', () => {
  it.each(Object.values(routes))('%s %s uses the Portal contract', async (...route) => {
    const [method, path, call, body] = route;
    const expectedBody = JSON.stringify(body);
    const { fn, calls } = fakeFetch(jsonResponse({ ok: true, data: {} }));
    await call(new AgentsLiveClient({ baseUrl, apiKey, fetchFn: fn }));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toBe(expectedBody);
    expect(calls[0]).toMatchObject({
      method,
      url: baseUrl + '/api/platform/v1/agents' + path,
      headers: {
        authorization: `Bearer ${apiKey}`,
        'x-predictefy-agents-contract': 'agents-v1.3',
      },
    });
    const key = calls[0]?.headers['idempotency-key'];
    if (method === 'GET') expect(key).toBeUndefined();
    else expect(key).toMatch(uuid);
  });

  it('generates distinct UUIDs across writes, including repeated calls on one client', async () => {
    const { fn, calls } = fakeFetch(...writes.flatMap(() => [ok({}), ok({})]));
    const client = new AgentsLiveClient({ baseUrl, fetchFn: fn });
    for (const [, , call] of writes) {
      await call(client);
      await call(client);
    }
    const keys = calls.map(({ headers }) => headers['idempotency-key']);
    expect(keys).toHaveLength(writes.length * 2);
    for (const key of keys) expect(key).toMatch(uuid);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it.each(writes)('%s %s reuses a UUID only on explicit retry', async (method, path, call) => {
    const { fn, calls } = fakeFetch(ok({}), ok({}), ok({}));
    const client = new AgentsLiveClient({ baseUrl, fetchFn: fn });
    await call(client, { idempotencyKey: retryKey });
    await call(client, { idempotencyKey: retryKey });
    await call(client);
    expect(calls).toHaveLength(3);
    for (const sent of calls) {
      expect(sent.method).toBe(method);
      expect(sent.url).toBe(baseUrl + '/api/platform/v1/agents' + path);
    }
    const keys = calls.map(({ headers }) => headers['idempotency-key']);
    expect(keys).toEqual([retryKey, retryKey, expect.stringMatching(uuid)]);
    expect(keys[2]).not.toBe(retryKey);
    expect(calls[0]?.body).toBe(calls[1]?.body);
    expect(calls[0]?.body ?? '').not.toContain(retryKey);
  });

  it.each(errorStatuses)(
    'HTTP %i redacts credentials in messages and nested details while retaining public IDs',
    async (status) => {
      const bearer = `Bearer ${apiKey}`;
      const diagnostics = `Bearer ${upstreamToken} linkCode=${linkCode} privateKey: ${privateKey} ${prefixedSecrets.join(' ')}`;
      const response = jsonResponse(
        {
          ok: false,
          error: {
            code: `REFUSED_${apiKey}`,
            message: `Binding rejected for ${apiKey} with ${bearer}: ${diagnostics} tx=${publicId}`,
            exchange: `venue-${apiKey}-${prefixedSecrets[0]}`,
            details: {
              attempts: [{ [apiKey]: bearer, diagnostics, credentials: sensitiveFields }],
              operation: 'binding',
              marketId: publicId,
              orderId: publicId,
              txHash: publicId,
            },
            authorization: `Bearer ${upstreamToken}`,
            relaySecret,
            linkCode,
          },
        },
        {
          status,
          headers: { 'x-request-id': `req-${apiKey}-${prefixedSecrets[1]}`, 'retry-after': '0' },
        },
      );
      const { fn, calls } = fakeFetch(response);
      const client = new AgentsLiveClient({ baseUrl, apiKey, fetchFn: fn });
      const error = await expectSafeError(client.createBinding(binding), status);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.headers.authorization).toBe(bearer);
      expect(calls[0]?.body).toContain(linkCode);
      expect(error).toMatchObject({
        code: `HTTP_${status}`,
        details: {
          operation: 'binding',
          marketId: publicId,
          orderId: publicId,
          txHash: publicId,
          attempts: [
            {
              diagnostics: expect.stringContaining('[REDACTED]'),
              credentials: Object.fromEntries(
                Object.keys(sensitiveFields).map((key) => [key, '[REDACTED]']),
              ),
            },
          ],
        },
      });
      expect(error.message).toContain('Binding rejected');
      expect(error.message).toContain('[REDACTED]');
      expect(error.message).toContain(`tx=${publicId}`);
    },
  );

  it.each(errorStatuses)(
    'HTTP %i never copies raw proxy diagnostics into SDK errors',
    async (status) => {
      const diagnostics = `Bearer ${upstreamToken} relaySecret=${relaySecret} linkCode=${linkCode}`;
      const { fn, calls } = fakeFetch(new Response(diagnostics, { status }));
      const client = new AgentsLiveClient({ baseUrl, apiKey, fetchFn: fn });
      const error = await expectSafeError(client.registerRelay(relay), status);
      expect(error.message).toBe(`HTTP ${status}`);
      expect(calls).toHaveLength(1);
    },
  );

  it('redacts transport diagnostics without a configured API key', async () => {
    const { fn } = fakeFetch(
      new Error(
        `Authorization: Basic ${upstreamToken}, bEaReR ${upstreamToken}.part+/=, "relay_code":"${linkCode}", relaySecret=${relaySecret}, private key ${privateKey}, ${prefixedSecrets.join(' ')}`,
      ),
    );
    const client = new AgentsLiveClient({ baseUrl, fetchFn: fn });
    const error = await expectSafeError(client.registerRelay(relay), 0);
    expect(error.message).toContain('[REDACTED]');
    expect(error.message).not.toContain('.part+/=');
  });

  it.each([
    'risk_limit_exceeded',
    'task_12345678',
    'ask_price_cents',
    'field_pfy_abcdefgh',
    'field_relay_link_once',
    'field_pfy_relay_x',
  ])('preserves %s in messages, codes and detail keys', (code) => {
    const error = { message: `Rejected: ${code}`, code, details: { [code]: 1 } };
    expect(sanitizeErrorDetail(error, undefined, 400)).toEqual(error);
  });

  it('redacts the entire configured key before matching credential prefixes', () => {
    const key = 'pfy_abcdefgh.tail';
    const error = { message: `Rejected ${key} with Bearer ${key}` };
    expect(sanitizeErrorDetail(error, key, 400)?.message).toBe(
      'Rejected [redacted] with Bearer [redacted]',
    );
  });

  it('truncates cyclic details while preserving safe siblings', () => {
    const details: Record<string, unknown> = { orderId: publicId, token: upstreamToken };
    details['loop'] = [details];
    expect(sanitizeErrorDetail({ details }, undefined, 400)?.details).toEqual({
      orderId: publicId,
      token: '[REDACTED]',
      loop: ['[truncated]'],
    });
  });

  it('exports the Portal client separately and preserves the TA1 Part 1 kill contract', async () => {
    const portal = await import('../src/agents-live-portal.js');
    const part1 = await import('../src/agents.js');
    expect(AgentsLiveClient).toBe(portal.AgentsLiveClient);
    expect(AgentsClient).toBe(part1.AgentsClient);
    expect(AgentsClient).not.toBe(AgentsLiveClient);

    const { fn, calls } = fakeFetch(ok({}));
    const { agents } = new Predictefy({ baseUrl, apiKey, fetch: fn });
    expect(agents).toBeInstanceOf(AgentsClient);
    const params: AgentStopRunParams = { confirm: true, idempotencyKey: 'paper-stop-1' };
    await agents.killRun('run-1', params);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: baseUrl + '/v1/agents/runs/run-1/kill',
      headers: { 'idempotency-key': params.idempotencyKey },
      body: '{"confirm":true}',
    });
    expect(calls[0]?.headers['x-predictefy-agents-contract']).toBeUndefined();
  });
});
