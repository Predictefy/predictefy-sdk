import { describe, expect, it } from '@jest/globals';
import {
  AgentsLiveClient,
  type BindingInput,
  type LiveReadinessParams,
  type LiveStartRunParams,
} from '../src/agents-live.js';
import { ValidationError } from '../src/errors.js';
import { HttpClient } from '../src/http.js';
import { apiError, fakeFetch, ok, parseUrl } from './helpers.js';

const id = 'r?x# y';
const encoded = 'r%3Fx%23%20y';
const now = '2026-12-01T12:00:00.000Z';
const key = { idempotencyKey: 'retry-1/+:=' };
const terms = {
  termsVersion: '1',
  termsHash: 'b'.repeat(64),
  acknowledge: 'I_ACCEPT_LIVE_TRADING_RISK',
} satisfies Omit<Parameters<AgentsLiveClient['recordLiveConsent']>[0], 'idempotencyKey'>;
const core: BindingInput = { lane: 'core_execution', venue: 'first', credentialId: 'cred' };
const relay: BindingInput = {
  lane: 'delegated_wallet_relay',
  venue: 'second',
  relayId: 'relay',
  linkCode: 'code',
};
const binding = { id: 'binding', lane: core.lane, venue: core.venue };
const caps = {
  maxOrderUsd: '10.000001',
  maxOpenExposureUsd: '20',
  maxDailySpendUsd: '10.000001',
  maxDailyLossUsd: '0.000001',
  maxOrdersPerMinute: 600,
  maxOpenOrders: 1000,
};
const check: LiveReadinessParams = {
  ...key,
  strategyId: id,
  mode: 'live',
  revision: 2,
  live: { caps, legPolicy: { mode: 'single_venue' }, bindings: [binding.id] },
};
const start: LiveStartRunParams = {
  ...key,
  mode: 'live',
  revision: 2,
  readinessId: 'ready',
  confirm: true,
  live: { ...check.live, confirmLive: 'START_LIVE_TRADING' },
};
const multi = {
  mode: 'bounded_multi_leg',
  maxUnhedgedUsd: '20.0',
  hedgeTimeoutMs: 500,
  maxUnwindLossUsd: '0',
} satisfies LiveStartRunParams['live']['legPolicy'];
const readiness = {
  id: 'ready',
  passed: true,
  expiresAt: now,
  killEpoch: 1,
  definitionHash: 'hash',
  checks: [{ code: 'LIVE_BINDINGS', passed: true, detail: 'verified' }],
};
const run = {
  id,
  strategyId: id,
  revision: 2,
  definitionHash: 'hash',
  mode: 'live',
  status: 'running',
  statusReason: null,
  readinessId: 'ready',
  killEpoch: 1,
  lastSeq: 1,
  assumptions: [],
  summary: {
    asOfSeq: 1,
    cashMicros: 0,
    realizedPnlMicros: -1,
    unrealizedPnlMicros: null,
    feesMicros: 0,
    exposureMicros: 0,
    openOrders: 0,
    fillCount: 0,
    alertCount: 0,
    riskDenialCount: 0,
    gapCount: 0,
    unpairedExposureMicros: 0,
    lastInputAt: null,
  },
  createdAt: now,
  startedAt: now,
  endedAt: null,
};
const stop = { confirm: true, reason: 'owner' } satisfies Omit<
  Parameters<AgentsLiveClient['haltLiveRun']>[1],
  'idempotencyKey'
>;
const summary = {
  total: 6,
  neverPlaced: 1,
  cancelRequested: 2,
  venueConfirmed: 0,
  filled: 0,
  unresolved: 3,
};
const stopped = {
  run: { ...run, status: 'halted', endedAt: now },
  cancelSummary: { requested: 0, acknowledged: 0, failed: 0 },
  positionsLeftOpen: [
    { venue: 'first', marketId: 'm', outcomeId: 'o', sizeMicros: 1, avgCostMicros: 5 },
  ],
};
const halted = { ...stopped, liveCancelSummary: summary, positionsFinal: false };
const killed = {
  ...halted,
  run: { ...stopped.run, status: 'killed' },
  fence: 'postgres_only',
  killSwitch: {
    active: true,
    epoch: 2,
    reason: 'owner',
    engagedAt: now,
    clearedAt: null,
    activeRuns: 0,
  },
};
const order = {
  id: 'order',
  intentKey: 'intent',
  venue: 'first',
  marketId: 'm',
  outcomeId: 'o',
  side: 'buy',
  priceMicros: 5,
  sizeMicros: 10,
  filledMicros: 1,
  status: 'partially_filled',
  reason: null,
  createdAt: now,
  updatedAt: now,
  live: {
    state: 'partially_filled',
    heldUsd: '0.5',
    cancelState: 'requested',
    receiptsState: 'pending',
    sendStartedAt: now,
    idempotencyKey: 'order-key',
    lane: core.lane,
    venueOrderId: 'v1',
    executionId: null,
    legRole: 'single',
    pairId: null,
    feeMicros: 1,
    expiresAt: null,
  },
};
const page = { limit: 10, nextCursor: null };
const live = {
  runId: id,
  tradingState: 'stopping',
  haltReason: 'OWNER_HALT',
  caps,
  legPolicy: check.live.legPolicy,
  bindings: [binding],
  usage: {
    exposureUsd: '5',
    spend24hUsd: '2',
    loss24hUsd: '0',
    unvaluedPositions: 0,
    openOrders: 1,
    ordersLastMinute: 1,
  },
  orders: {
    reserved: 0,
    dispatching: 0,
    working: 1,
    unknown: 1,
    cancelPending: 1,
    receiptsPending: 0,
  },
  liveCancelSummary: {
    ...summary,
    cancelRequested: 1,
    venueConfirmed: 1,
    filled: 1,
    unresolved: 2,
  },
  positionsLeftOpen: stopped.positionsLeftOpen,
  positionsFinal: false,
  finalityVersion: 0,
  positionCheck: 'at_least',
  lastReconciledAt: now,
  stoppedAt: now,
  settledAt: null,
};

function setup(...queue: Array<Response | Error>) {
  const { fn, calls } = fakeFetch(...queue);
  const client = new AgentsLiveClient(
    new HttpClient({ baseUrl: 'https://sdk.invalid', fetchFn: fn }),
  );
  return { client, calls };
}

// Model untyped callers without weakening the method signatures.
function invoke(
  client: AgentsLiveClient,
  method: keyof AgentsLiveClient,
  ...args: unknown[]
): Promise<unknown> {
  return Reflect.apply(client[method], client, args);
}

interface Route {
  name: keyof AgentsLiveClient;
  method: 'POST' | 'GET' | 'DELETE';
  path: string;
  args: unknown[];
  data: unknown;
  body?: object;
  query?: object;
}

const routes: Route[] = [
  {
    name: 'recordLiveConsent',
    method: 'POST',
    path: '/live/consents',
    args: [{ ...key, ...terms }],
    body: terms,
    data: { consent: { id: 'accepted', acceptedAt: now } },
  },
  {
    name: 'createLiveBinding',
    method: 'POST',
    path: '/live/bindings',
    args: [{ ...key, ...core }],
    body: core,
    data: { binding },
  },
  {
    name: 'createLiveBinding',
    method: 'POST',
    path: '/live/bindings',
    args: [{ ...key, ...relay }],
    body: relay,
    data: { binding: { id: 'linked', venue: relay.venue, lane: relay.lane } },
  },
  {
    name: 'revokeLiveBinding',
    method: 'DELETE',
    path: '/live/bindings/' + encoded,
    args: [id, key],
    data: { revoked: true },
  },
  {
    name: 'checkLiveReadiness',
    method: 'POST',
    path: '/readiness',
    args: [check],
    body: { strategyId: id, mode: 'live', revision: 2, live: check.live },
    data: { readiness },
  },
  {
    name: 'startLiveRun',
    method: 'POST',
    path: '/strategies/' + encoded + '/runs',
    args: [id, start],
    body: { revision: 2, mode: 'live', confirm: true, readinessId: 'ready', live: start.live },
    data: { run },
  },
  {
    name: 'haltLiveRun',
    method: 'POST',
    path: '/runs/' + encoded + '/halt',
    args: [id, { ...key, ...stop }],
    body: stop,
    data: halted,
  },
  {
    name: 'killLiveRun',
    method: 'POST',
    path: '/runs/' + encoded + '/kill',
    args: [id, { ...key, ...stop }],
    body: stop,
    data: killed,
  },
  {
    name: 'listLiveOrders',
    method: 'GET',
    path: '/runs/' + encoded + '/orders',
    args: [id, { limit: 10, cursor: 'a+/=', status: 'partially_filled' }],
    query: { limit: '10', cursor: 'a+/=', status: 'partially_filled' },
    data: { orders: [order], page },
  },
  {
    name: 'getLiveReconciliation',
    method: 'GET',
    path: '/runs/' + encoded + '/live',
    args: [id],
    data: { live },
  },
];

describe('agents-v1.3 transport', () => {
  it.each(routes)('$method $path', async ({ name, method, path, args, body, data, query }) => {
    const { client, calls } = setup(ok(data));
    await expect(invoke(client, name, ...args)).resolves.toEqual(data);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    if (!call) throw new Error('missing request');
    expect(call.method).toBe(method);
    const url = parseUrl(call.url);
    expect(url.path).toBe('/v1/agents' + path);
    expect(Object.fromEntries(url.params)).toEqual(query ?? {});
    expect(call.headers['x-predictefy-agents-contract']).toBe('agents-v1.3');
    expect(call.headers['idempotency-key']).toBe(method === 'GET' ? undefined : key.idempotencyKey);
    expect(call.body && JSON.parse(call.body)).toEqual(body);
  });

  it.each(routes)('$name rejects a malformed success', async ({ name, args }) => {
    const { client } = setup(ok({}));
    await expect(invoke(client, name, ...args)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
      retryable: false,
    });
  });

  it.each(routes.filter((r) => r.method !== 'GET'))(
    '$name requires a safe key',
    async ({ name, args }) => {
      const { client, calls } = setup();
      for (const idempotencyKey of [
        undefined,
        null,
        1,
        '',
        ' ',
        ' padded',
        'a,b',
        'nUll',
        'undefined',
        'x\n',
        'é',
        'k'.repeat(201),
      ]) {
        const params = Object.assign({}, args.at(-1), { idempotencyKey });
        await expect(invoke(client, name, ...args.slice(0, -1), params)).rejects.toMatchObject({
          code: 'INVALID_IDEMPOTENCY_KEY',
        });
      }
      expect(calls).toHaveLength(0);
    },
  );

  it.each(routes.filter((r) => r.args[0] === id))(
    '$name refuses unsafe segments',
    async ({ name, args }) => {
      const { client, calls } = setup();
      for (const bad of [
        undefined,
        null,
        0,
        '',
        ' ',
        ' x',
        '.',
        '..',
        'a/b',
        '..\\x',
        '%2E.',
        '%2f',
        '%255c',
        '\0',
        '\ud800',
      ]) {
        await expect(invoke(client, name, bad, ...args.slice(1))).rejects.toMatchObject({
          code: 'INVALID_PATH_SEGMENT',
        });
      }
      expect(calls).toHaveLength(0);
    },
  );

  it.each(routes.filter((r) => ['startLiveRun', 'createLiveBinding'].includes(r.name)))(
    '$name leaves ambiguous retries to the caller',
    async ({ name, args, data }) => {
      const { client, calls } = setup(new TypeError('fetch failed'), ok(data));
      await expect(invoke(client, name, ...args)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
      expect(calls).toHaveLength(1);
      await invoke(client, name, ...args);
      expect(calls[1]).toEqual(calls[0]);
    },
  );

  it.each(routes.filter((r) => r.method !== 'GET'))(
    '$name never retries a rate limit',
    async ({ name, args }) => {
      const { client, calls } = setup(
        apiError(429, 'RATE_LIMITED', 'slow down', { retryable: true }),
      );
      await expect(invoke(client, name, ...args)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      expect(calls).toHaveLength(1);
    },
  );

  it('keeps API error codes, retryability and the same key after a control timeout', async () => {
    const { client, calls } = setup(
      apiError(503, 'CONTROL_TIMEOUT', 'pending', { retryable: true }),
      ok(killed),
    );
    await expect(client.killLiveRun(id, { ...key, ...stop })).rejects.toMatchObject({
      status: 503,
      code: 'CONTROL_TIMEOUT',
      retryable: true,
    });
    await client.killLiveRun(id, { ...key, ...stop });
    expect(calls[1]).toEqual(calls[0]);
  });
});

describe('live requests fail closed', () => {
  it('accepts exact decimal comparisons and both hedge timeout bounds', async () => {
    const { client, calls } = setup(ok({ run }), ok({ run }));
    for (const hedgeTimeoutMs of [500, 10000]) {
      const live = {
        ...start.live,
        bindings: ['one', 'two'],
        legPolicy: { ...multi, hedgeTimeoutMs },
      };
      await client.startLiveRun(id, { ...start, live });
      expect(JSON.parse(calls.at(-1)?.body ?? '{}').live).toEqual(live);
    }
  });

  it('validates each cap on both calls, including exact order coverage', async () => {
    const { client, calls } = setup();
    for (const field of Object.keys(caps)) {
      const invalid = field.endsWith('Usd')
        ? [1, '0', '0.000000', '-1', '+1', '1.', '01', '1e1', ' 1', '1.0000001', '1000000000']
        : ['1', 0, 1.5, field === 'maxOpenOrders' ? 1001 : 601];
      if (['maxOpenExposureUsd', 'maxDailySpendUsd'].includes(field)) invalid.push('10');
      for (const bad of [undefined, null, NaN, Infinity, Number.MAX_VALUE, ...invalid]) {
        const broken = { ...caps, [field]: bad };
        for (const params of [start, check]) {
          const body = { ...params, live: { ...params.live, caps: broken } };
          const result =
            params === start
              ? invoke(client, 'startLiveRun', id, body)
              : invoke(client, 'checkLiveReadiness', body);
          await expect(result).rejects.toMatchObject({ code: 'LIVE_CAPS_REQUIRED' });
        }
      }
    }
    expect(calls).toHaveLength(0);
  });

  it('requires explicit confirmation, a closed policy and dense unique bindings', async () => {
    const { client, calls } = setup();
    const sparse = new Array<string>(2);
    sparse[1] = 'two';
    const badLive = [
      ...[undefined, null, true, '', 'start_live_trading', 'START_LIVE_TRADING '].map(
        (confirmLive) => ({ confirmLive }),
      ),
      ...[[], [' '], ['one', 'one'], ['a', 'b', 'c'], [null], sparse].map((bindings) => ({
        bindings,
      })),
      ...[
        null,
        { mode: 'other' },
        { mode: 'single_venue', hedgeTimeoutMs: 500 },
        { ...multi, maxUnhedgedUsd: '20.000001' },
        { ...multi, maxUnhedgedUsd: '0' },
        { ...multi, maxUnwindLossUsd: '-1' },
        ...[499, 10001, 500.5, Infinity, NaN].map((hedgeTimeoutMs) => ({
          ...multi,
          hedgeTimeoutMs,
        })),
      ].map((legPolicy) => ({ legPolicy })),
    ];
    for (const change of badLive) {
      await expect(
        invoke(client, 'startLiveRun', id, { ...start, live: { ...start.live, ...change } }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    await expect(
      invoke(client, 'checkLiveReadiness', { ...check, live: start.live }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  });

  it('refuses untrusted properties, invalid flags, secret material and malformed options', async () => {
    const { client, calls } = setup();
    const accessor = Object.defineProperty({ ...core, ...key }, 'credentialId', {
      get: () => 'cred',
    });
    const polluted = JSON.parse('{"__proto__":{"confirm":true}}');
    const bad: [keyof AgentsLiveClient, ...unknown[]][] = [
      ['createLiveBinding', null],
      ['createLiveBinding', accessor],
      ['createLiveBinding', { ...key, ...core, privateKey: 'sensitive' }],
      ['createLiveBinding', { ...key, ...core, credentialId: '0x' + 'a'.repeat(64) }],
      ['createLiveBinding', { ...key, ...relay, linkCode: ['BEGIN', 'PRIVATE', 'KEY'].join(' ') }],
      ['createLiveBinding', { ...key, ...relay, credentialId: 'cred' }],
      ['recordLiveConsent', { ...key, ...terms, acknowledge: true }],
      ['recordLiveConsent', { ...key, ...terms, termsHash: 'bad' }],
      ['startLiveRun', id, Object.create(start)],
      ['startLiveRun', id, { ...start, ...polluted }],
      ['startLiveRun', id, { ...start, live: { ...start.live, caps: Object.create(caps) } }],
      ['startLiveRun', id, { ...start, live: { ...start.live, toJSON: () => null } }],
      ['startLiveRun', id, { ...start, confirm: false }],
      ['startLiveRun', id, { ...start, mode: 'paper' }],
      ['checkLiveReadiness', { ...check, revision: NaN }],
      ['killLiveRun', id, { ...key, confirm: 1 }],
      ['haltLiveRun', id, { ...key, ...stop, reason: 'x'.repeat(201) }],
      ['listLiveOrders', id, key],
      ['listLiveOrders', id, { limit: 101 }],
      ['listLiveOrders', id, { status: 'unknown' }],
    ];
    for (const [name, ...args] of bad)
      await expect(invoke(client, name, ...args)).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  });
});

describe('stop and reconciliation responses', () => {
  it('keeps a fallback stop distinct from a confirmed count of zero', async () => {
    const { client } = setup(ok(stopped), ok({ live: { ...live, liveCancelSummary: null } }));
    await expect(client.haltLiveRun(id, { ...key, ...stop })).resolves.toEqual(stopped);
    expect((await client.getLiveReconciliation(id)).live.liveCancelSummary).toBeNull();
  });

  it.each(['haltLiveRun', 'killLiveRun'])(
    '%s rejects inconsistent or fabricated counts',
    async (method) => {
      const valid = method === 'haltLiveRun' ? halted : killed;
      const bad = [
        { ...summary, constructor: 'unsafe' },
        { ...summary, unresolved: undefined },
        null,
        Object.create(summary),
        { ...summary, total: 5 },
        { ...summary, positionsFinal: false },
        { ...summary, venueConfirmed: 1, total: 7 },
        { ...summary, filled: 1, total: 7 },
        ...[null, '1', NaN, Infinity, -1, 1.5, 2 ** 53].map((neverPlaced) => ({
          ...summary,
          neverPlaced,
          total: Number(neverPlaced) + 5,
        })),
      ];
      for (const data of [
        { ...stopped, positionsFinal: false },
        { ...stopped, liveCancelSummary: summary },
        { ...valid, positionsFinal: 'false' },
        ...bad.map((liveCancelSummary) => ({ ...valid, liveCancelSummary })),
      ]) {
        const client = new AgentsLiveClient({ request: async () => ({ data }) });
        const params = { ...key, ...stop };
        const result =
          method === 'haltLiveRun'
            ? client.haltLiveRun(id, params)
            : client.killLiveRun(id, params);
        await expect(result).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
      }
    },
  );

  it('checks nested live state and all five reconciliation counts', async () => {
    const { client } = setup(
      ok({ orders: [{ ...order, live: { ...order.live, feeMicros: -1 } }], page }),
      ok({ live: { ...live, liveCancelSummary: { ...live.liveCancelSummary, total: 7 } } }),
      ok({ live: { ...live, haltReason: 'invented' } }),
    );
    await expect(client.listLiveOrders(id)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    for (let i = 0; i < 2; i++)
      await expect(client.getLiveReconciliation(id)).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
  });
});
