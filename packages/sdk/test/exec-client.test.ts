// exec-client.test.ts — request shaping for the public isolated execution service.
// The SDK sends the same API key as Bearer, but uses execBaseUrl: reads never proxies exec.
import { describe, it, expect } from '@jest/globals';
import { PREDICTEFY_EXEC_BASE_URL, Predictefy } from '../src/index.js';
import {
  NetworkError,
  NotSupportedError,
  PlatformUnavailableError,
  PredictefyError,
  ValidationError,
} from '../src/errors.js';
import type { ExecDryRunBuild, ExecRefreshOrderStatusParams, ExecutionDTO } from '../src/types.js';
import { apiError, fakeFetch, ok, parseUrl } from './helpers.js';

const KEY = 'pk_test_exec_123';
const READS = 'https://reads.example.test';
const EXEC = 'https://exec.example.test/root/';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const BUILT = {
  executionId: '11111111-1111-1111-1111-111111111111',
  venue: 'polymarket',
  intent: 'order',
  status: 'built',
  unsigned: { kind: 'unsigned-order', order: { maker: '0xabc' } },
  submittedArtifact: null,
  venueRef: null,
  notionalUsd: 40,
  feeEstimate: { bps: 200 },
  error: null,
};

function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: KEY, baseUrl: READS, execBaseUrl: EXEC, fetch: fn });
}

describe('exec client configuration', () => {
  it('exports the hosted execution origin', () => {
    expect(PREDICTEFY_EXEC_BASE_URL).toBe('https://exec.predictefy.com');
  });

  it('requires execBaseUrl instead of falling back to the reads base URL', () => {
    const c = new Predictefy({ apiKey: KEY, baseUrl: READS, fetch: fakeFetch().fn });
    expect(() => c.exec).toThrow(PredictefyError);
    try {
      void c.exec;
    } catch (err) {
      expect((err as PredictefyError).code).toBe('EXEC_BASE_URL_REQUIRED');
    }
  });
});

describe('exec client request shaping', () => {
  it('buildOrder POSTs to the isolated exec origin with Bearer auth and Idempotency-Key', async () => {
    const { fn, calls } = fakeFetch(ok(BUILT));
    await client(fn).exec.buildOrder({
      venue: 'polymarket',
      idempotencyKey: 'idem-build-1',
      order: { maker: '0xabc' },
      side: 'buy',
    });
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(call.url).toBe('https://exec.example.test/root/v1/exec/polymarket/orders/build');
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(call.headers['idempotency-key']).toBe('idem-build-1');
    expect(JSON.parse(call.body!)).toEqual({ order: { maker: '0xabc' }, side: 'buy' });
  });

  it('auto-generates a UUID Idempotency-Key when buildOrder does not get one', async () => {
    const { fn, calls } = fakeFetch(ok(BUILT));
    await client(fn).exec.buildOrder({ venue: 'kalshi', order: { ticker: 'KX' } });
    expect(calls[0]!.headers['idempotency-key']).toMatch(UUID_RE);
  });

  it('buildOrder preserves top-level pre-signing warnings', async () => {
    const warnings = ['Hosted relay is unavailable from this region.'];
    const { fn } = fakeFetch(ok(BUILT, { warnings }));

    const result = await client(fn).exec.buildOrder({
      venue: 'polymarket',
      order: { maker: '0xabc' },
    });

    expect(result).toEqual({ ...BUILT, warnings });
  });

  it('buildOrder parses a dryRun preview without persisted execution fields', async () => {
    const preview = {
      dryRun: true as const,
      venue: 'hyperliquid',
      intent: 'order' as const,
      unsigned: { action: { type: 'order' } },
      collateral: { ledger: 'spot' as const, destinationDex: null },
      notionalUsd: 25,
      feeEstimate: null,
    };
    const warnings = ['Spendable spot USDC is below the order notional.'];
    const { fn } = fakeFetch(ok(preview, { warnings }));

    const result = await client(fn).exec.buildOrder({
      venue: 'hyperliquid',
      dryRun: true,
      order: { asset: 100_010_820 },
    });
    const typedPreview: ExecDryRunBuild = result;
    if (false) {
      // @ts-expect-error A dry-run preview is not a persisted execution.
      void result.executionId;
    }

    expect(result).toEqual({ ...preview, warnings });
    expect(typedPreview.dryRun).toBe(true);
    expect(typedPreview).not.toHaveProperty('executionId');
    expect(typedPreview).not.toHaveProperty('status');
  });

  it('precheckOrder returns a passing dryRun build without changing its result', async () => {
    const preview = {
      dryRun: true as const,
      venue: 'predictstreet',
      intent: 'order' as const,
      unsigned: { order: { signer: '0xabc' } },
      notionalUsd: 12,
      feeEstimate: null,
    };
    const warnings = ['Check venue eligibility before submitting.'];
    const { fn, calls } = fakeFetch(ok(preview, { warnings }));

    const result = await client(fn).exec.precheckOrder({
      venue: 'predictstreet',
      asset: '123',
      isBuy: true,
      price: 0.4,
      size: 30,
      owner: '0xabc',
    });

    expect(result).toEqual({ ok: true, result: { ...preview, warnings } });
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      asset: '123',
      isBuy: true,
      price: 0.4,
      size: 30,
      owner: '0xabc',
      dryRun: true,
    });
  });

  it('precheckOrder maps a typed build refusal without throwing', async () => {
    const { fn } = fakeFetch(
      apiError(
        503,
        'RAIN_POOL_SAFETY_CHECK_FAILED',
        'Rain pool failed its source-verified authenticity or facet check',
        { retryable: false, requestId: 'rain-precheck-request' },
      ),
    );

    const result = await client(fn).exec.precheckOrder({
      venue: 'rain',
      marketId: 'rain-market',
      owner: '0xabc',
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected a typed precheck refusal');
    expect(result.refusal).toBeInstanceOf(PlatformUnavailableError);
    expect(result.refusal).toMatchObject({
      status: 503,
      code: 'RAIN_POOL_SAFETY_CHECK_FAILED',
      retryable: false,
      requestId: 'rain-precheck-request',
    });
  });

  it('precheckOrder still throws when transport fails before the server can decide', async () => {
    const { fn } = fakeFetch(new Error('connection reset'));

    await expect(
      client(fn).exec.precheckOrder({ venue: 'hyperliquid', asset: 100_010_820 }),
    ).rejects.toBeInstanceOf(NetworkError);
  });

  it('submitOrder POSTs the signed artifact body and never retries POSTs by default', async () => {
    const { fn, calls } = fakeFetch(ok({ ...BUILT, status: 'submitted' }));
    await client(fn).exec.submitOrder({
      venue: 'polymarket',
      idempotencyKey: 'idem-submit-1',
      executionId: BUILT.executionId,
      signature: '0xsig',
      owner: '0xabc',
    });
    expect(calls).toHaveLength(1);
    expect(parseUrl(calls[0]!.url).path).toBe('/root/v1/exec/polymarket/orders/submit');
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers['idempotency-key']).toBe('idem-submit-1');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      executionId: BUILT.executionId,
      signature: '0xsig',
      owner: '0xabc',
    });
  });

  it('createOrder builds, asks the user signer to sign the unsigned payload, then submits', async () => {
    const submitted = { ...BUILT, status: 'submitted', submittedArtifact: { signature: '0xsig' } };
    const warnings = ['Hosted relay is unavailable from this region.'];
    const { fn, calls } = fakeFetch(ok(BUILT, { warnings }), ok(submitted));
    const seenUnsigned: unknown[] = [];
    const result = await client(fn).exec.createOrder(
      { venue: 'polymarket', idempotencyKey: 'idem-create', order: { maker: '0xabc' } },
      async (unsigned) => {
        seenUnsigned.push(unsigned);
        return { signature: '0xsig', owner: '0xabc' };
      },
    );
    expect(result).toEqual({ ...submitted, warnings });
    expect(seenUnsigned).toEqual([BUILT.unsigned]);
    expect(parseUrl(calls[0]!.url).path).toBe('/root/v1/exec/polymarket/orders/build');
    expect(parseUrl(calls[1]!.url).path).toBe('/root/v1/exec/polymarket/orders/submit');
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      executionId: BUILT.executionId,
      signature: '0xsig',
      owner: '0xabc',
    });
  });

  it('cancelOrder builds an unsigned cancel intent, signs it client-side, then submits it', async () => {
    const cancelBuilt = {
      ...BUILT,
      executionId: '22222222-2222-2222-2222-222222222222',
      intent: 'cancel',
    };
    const canceled = {
      ...cancelBuilt,
      status: 'submitted',
      submittedArtifact: { signature: '0xcancel' },
    };
    const { fn, calls } = fakeFetch(ok(cancelBuilt), ok(canceled));
    const result = await client(fn).exec.cancelOrder(
      {
        venue: 'polymarket',
        executionId: BUILT.executionId,
        idempotencyKey: 'idem-cancel',
        body: { reason: 'user' },
      },
      async (unsigned) => ({ signature: '0xcancel', unsigned }),
    );
    expect(result).toEqual(canceled);
    expect(parseUrl(calls[0]!.url).path).toBe(
      `/root/v1/exec/polymarket/orders/${BUILT.executionId}/cancel`,
    );
    expect(JSON.parse(calls[0]!.body!)).toEqual({ reason: 'user' });
    expect(parseUrl(calls[1]!.url).path).toBe('/root/v1/exec/polymarket/orders/submit');
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      executionId: cancelBuilt.executionId,
      signature: '0xcancel',
      unsigned: cancelBuilt.unsigned,
    });
  });

  it('buildBatchCancel POSTs the owned execution ids to the batch-cancel route', async () => {
    const batchBuilt = {
      ...BUILT,
      executionId: '33333333-3333-3333-3333-333333333333',
      venue: 'gemini',
      intent: 'cancel',
    };
    const { fn, calls } = fakeFetch(ok(batchBuilt));
    const result = await client(fn).exec.buildBatchCancel({
      venue: 'gemini',
      executionIds: ['execution-1', 'execution-2'],
      idempotencyKey: 'idem-batch-cancel',
    });
    expect(result).toEqual(batchBuilt);
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(call.url).toBe('https://exec.example.test/root/v1/exec/gemini/orders/batch-cancel');
    expect(call.headers['idempotency-key']).toBe('idem-batch-cancel');
    expect(JSON.parse(call.body!)).toEqual({
      executionIds: ['execution-1', 'execution-2'],
    });
  });

  it('cancelAllOrders pages open Limitless executions, builds one intent per 20, and submits each', async () => {
    const first = {
      ...BUILT,
      executionId: '11111111-1111-1111-1111-111111111111',
      intent: 'order',
      status: 'acked',
      unsigned: { marketSlug: 'will-x-happen' },
    };
    const second = {
      ...BUILT,
      executionId: '22222222-2222-2222-2222-222222222222',
      intent: 'order',
      status: 'submitted',
      unsigned: { marketSlug: 'will-x-happen' },
    };
    const otherMarket = {
      ...BUILT,
      executionId: '33333333-3333-3333-3333-333333333333',
      intent: 'order',
      status: 'acked',
      unsigned: { marketSlug: 'another-market' },
    };
    const built = {
      ...BUILT,
      executionId: '44444444-4444-4444-4444-444444444444',
      venue: 'limitless',
      intent: 'cancel',
      status: 'built',
      unsigned: { kind: 'batch-cancel' },
    };
    const canceled = { ...built, status: 'canceled' };
    const { fn, calls } = fakeFetch(ok([first, second, otherMarket]), ok(built), ok(canceled));
    const response = await client(fn).exec.cancelAllOrders({
      venue: 'limitless',
      marketSlug: 'will-x-happen',
    });
    expect(response).toEqual([canceled]);

    const list = parseUrl(calls[0]!.url);
    expect(list.path).toBe('/root/v1/exec/limitless/orders');
    expect(list.params.get('status')).toBe('open');
    expect(calls[1]!.url).toBe(
      'https://exec.example.test/root/v1/exec/limitless/orders/batch-cancel',
    );
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      executionIds: [first.executionId, second.executionId],
    });
    const buildKey = calls[1]!.headers['idempotency-key'];
    expect(buildKey).toMatch(/^cancel-all:will-x-happen:[0-9a-f]{32}$/);
    expect(calls[2]!.url).toBe('https://exec.example.test/root/v1/exec/limitless/orders/submit');
    expect(JSON.parse(calls[2]!.body!)).toEqual({ executionId: built.executionId });
    expect(calls[2]!.headers['idempotency-key']).toBe(`${buildKey}:submit`);
  });

  it('cancelAllOrders groups mixed-wallet targets into one batch per owner', async () => {
    const order = (executionId: string, owner: string, status = 'acked') => ({
      ...BUILT,
      executionId,
      intent: 'order',
      status,
      unsigned: { marketSlug: 'will-x-happen', owner },
    });
    const firstA = order('11111111-1111-1111-1111-111111111111', '0xaaa');
    const firstB = order('22222222-2222-2222-2222-222222222222', '0xbbb', 'submitted');
    const secondA = order('33333333-3333-3333-3333-333333333333', '0xaaa');
    const builtA = {
      ...BUILT,
      executionId: '44444444-4444-4444-4444-444444444444',
      venue: 'limitless',
      intent: 'cancel',
      status: 'built',
      unsigned: { kind: 'batch-cancel' },
    };
    const builtB = {
      ...builtA,
      executionId: '55555555-5555-5555-5555-555555555555',
    };
    const canceledA = { ...builtA, status: 'canceled' };
    const canceledB = { ...builtB, status: 'canceled' };
    const { fn, calls } = fakeFetch(
      ok([firstA, firstB, secondA]),
      ok(builtA),
      ok(canceledA),
      ok(builtB),
      ok(canceledB),
    );
    const response = await client(fn).exec.cancelAllOrders({
      venue: 'limitless',
      marketSlug: 'will-x-happen',
    });
    // One intent per wallet, never one mixed-wallet intent the server must refuse.
    expect(response).toEqual([canceledA, canceledB]);
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      executionIds: [firstA.executionId, secondA.executionId],
    });
    expect(calls[1]!.headers['idempotency-key']).toMatch(/^cancel-all:will-x-happen:[0-9a-f]{32}$/);
    expect(JSON.parse(calls[3]!.body!)).toEqual({ executionIds: [firstB.executionId] });
    expect(calls[3]!.headers['idempotency-key']).toMatch(/^cancel-all:will-x-happen:[0-9a-f]{32}$/);
    expect(calls[3]!.headers['idempotency-key']).not.toBe(calls[1]!.headers['idempotency-key']);
  });

  it('cancelAllOrders cancels partly_filled resting remainders and skips terminal statuses', async () => {
    const order = (executionId: string, status: string) => ({
      ...BUILT,
      executionId,
      intent: 'order',
      status,
      unsigned: { marketSlug: 'will-x-happen' },
    });
    const live = [
      order('11111111-1111-1111-1111-111111111111', 'submitted'),
      order('22222222-2222-2222-2222-222222222222', 'acked'),
      order('33333333-3333-3333-3333-333333333333', 'partly_filled'),
    ];
    const terminal = ['filled', 'canceled', 'failed', 'expired'].map((status, index) =>
      order(`9999999${index}-9999-9999-9999-999999999999`, status),
    );
    const built = {
      ...BUILT,
      executionId: '44444444-4444-4444-4444-444444444444',
      venue: 'limitless',
      intent: 'cancel',
      status: 'built',
      unsigned: { kind: 'batch-cancel' },
    };
    const canceled = { ...built, status: 'canceled' };
    const { fn, calls } = fakeFetch(ok([...live, ...terminal]), ok(built), ok(canceled));
    const response = await client(fn).exec.cancelAllOrders({
      venue: 'limitless',
      marketSlug: 'will-x-happen',
    });
    expect(response).toEqual([canceled]);
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      executionIds: live.map((o) => o.executionId),
    });
  });

  it('cancelAllOrders rejects a blank market slug before any request', async () => {
    const { fn, calls } = fakeFetch();
    await expect(
      client(fn).exec.cancelAllOrders({ venue: 'limitless', marketSlug: '  ' }),
    ).rejects.toMatchObject({ code: 'INVALID_MARKET_SLUG' });
    expect(calls).toHaveLength(0);
  });

  it('modifyOrder POSTs the Hyperliquid changes, signs the built action, and submits with the same idempotency key', async () => {
    const modifyBuilt = {
      ...BUILT,
      venue: 'hyperliquid',
      executionId: '33333333-3333-3333-3333-333333333333',
      intent: 'modify',
      unsigned: { kind: 'unsigned-modify', action: { type: 'modify' } },
    };
    const modified = {
      ...modifyBuilt,
      status: 'acked',
      submittedArtifact: { signature: '0xmodify' },
    };
    const { fn, calls } = fakeFetch(ok(modifyBuilt), ok(modified));
    const result = await client(fn).exec.modifyOrder(
      {
        venue: 'hyperliquid',
        executionId: BUILT.executionId,
        idempotencyKey: 'idem-modify',
        price: 0.55,
        size: 12,
        trigger: { triggerPx: 0.45, tpsl: 'sl' },
      },
      async (unsigned) => ({ signature: '0xmodify', action: unsigned }),
    );
    expect(result).toEqual(modified);
    expect(calls[0]!.method).toBe('POST');
    expect(parseUrl(calls[0]!.url).path).toBe(
      `/root/v1/exec/hyperliquid/orders/${BUILT.executionId}/modify`,
    );
    expect(calls[0]!.headers['idempotency-key']).toBe('idem-modify');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      price: 0.55,
      size: 12,
      trigger: { triggerPx: 0.45, tpsl: 'sl' },
    });
    expect(parseUrl(calls[1]!.url).path).toBe('/root/v1/exec/hyperliquid/orders/submit');
    expect(calls[1]!.headers['idempotency-key']).toBe('idem-modify');
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      executionId: modifyBuilt.executionId,
      signature: '0xmodify',
      action: modifyBuilt.unsigned,
    });
  });

  it('fetchOrder and order-list helpers shape the GET URLs and status filters', async () => {
    const { fn, calls } = fakeFetch(ok(BUILT), ok([], { nextCursor: 'c1' }), ok([]), ok([]));
    const c = client(fn).exec;
    await c.fetchOrder({ venue: 'polymarket', executionId: BUILT.executionId });
    await c.fetchOpenOrders({ venue: 'polymarket', limit: 2, cursor: 'c0' });
    await c.fetchClosedOrders({ venue: 'polymarket' });
    await c.fetchAllOrders({ venue: 'polymarket' });
    expect(parseUrl(calls[0]!.url).path).toBe(
      `/root/v1/exec/polymarket/orders/${BUILT.executionId}`,
    );
    const open = parseUrl(calls[1]!.url);
    expect(open.path).toBe('/root/v1/exec/polymarket/orders');
    expect(open.params.get('status')).toBe('open');
    expect(open.params.get('limit')).toBe('2');
    expect(open.params.get('cursor')).toBe('c0');
    expect(parseUrl(calls[2]!.url).params.get('status')).toBe('closed');
    expect(parseUrl(calls[3]!.url).params.get('status')).toBe('all');
  });

  it('refreshOrderStatus POSTs each venue credential transiently without an idempotency key', async () => {
    const { fn, calls } = fakeFetch(ok(BUILT), ok(BUILT), ok(BUILT));
    const c = client(fn).exec;
    await c.refreshOrderStatus({
      venue: 'polymarket',
      executionId: BUILT.executionId,
      apiKey: 'poly-key',
      apiSecret: 'poly-secret',
      apiPassphrase: 'poly-passphrase',
    });
    await c.refreshOrderStatus({
      venue: 'opinion',
      executionId: BUILT.executionId,
      userApiKey: 'opinion-key',
    });
    await c.refreshOrderStatus({
      venue: 'predictfun',
      executionId: BUILT.executionId,
      authToken: 'predictfun-bearer',
    });

    expect(calls.map((call) => parseUrl(call.url).path)).toEqual([
      `/root/v1/exec/polymarket/orders/${BUILT.executionId}/refresh`,
      `/root/v1/exec/opinion/orders/${BUILT.executionId}/refresh`,
      `/root/v1/exec/predictfun/orders/${BUILT.executionId}/refresh`,
    ]);
    expect(calls.map((call) => call.method)).toEqual(['POST', 'POST', 'POST']);
    expect(calls.map((call) => call.headers['idempotency-key'])).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(calls.map((call) => JSON.parse(call.body!))).toEqual([
      {
        apiKey: 'poly-key',
        apiSecret: 'poly-secret',
        apiPassphrase: 'poly-passphrase',
      },
      { userApiKey: 'opinion-key' },
      { authToken: 'predictfun-bearer' },
    ]);
  });

  it.each(['fetchPositions', 'fetchBalance'] as const)(
    '%s sends credentials only in a POST body and returns to GET on the next call',
    async (verb) => {
      const { fn, calls } = fakeFetch(ok([]), ok([]), ok([]));
      const c = client(fn).exec;
      const credentials = Object.freeze({
        owner: '0xowner',
        signer: '0xsigner',
        accessToken: 'caller-jwt',
        ...(verb === 'fetchBalance' ? { marketId: 'child', parentMarketId: 'parent' } : {}),
      });
      await c[verb]({ venue: 'pred', credentials });
      await c[verb]({ venue: 'pred', credentials: {} });
      await c[verb]({ venue: 'pred' });
      const path = verb === 'fetchPositions' ? 'positions' : 'balance';
      expect(calls.map((call) => call.url)).toEqual(Array(3).fill(`${EXEC}v1/exec/pred/${path}`));
      expect(calls.map((call) => call.method)).toEqual(['POST', 'POST', 'GET']);
      expect(calls.map((call) => call.headers['idempotency-key'])).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(JSON.parse(calls[0]!.body!)).toEqual(credentials);
      expect(JSON.parse(calls[1]!.body!)).toEqual({});
      expect(calls[2]!.body).toBeUndefined();
    },
  );

  it('refresh preserves typed observations for PRED and SX Bet with transient credentials', async () => {
    const observation: ExecutionDTO['observation'] = {
      status: 'unknown',
      reason: 'absent from open orders',
    };
    const { fn, calls } = fakeFetch(ok({ ...BUILT, observation }), ok({ ...BUILT, observation }));
    const params: ExecRefreshOrderStatusParams[] = [
      {
        venue: 'pred',
        executionId: BUILT.executionId,
        owner: '0xowner',
        signer: '0xsigner',
        accessToken: 'caller-jwt',
      },
      { venue: 'sxbet', executionId: BUILT.executionId, apiKey: 'caller-sxbet-key' },
    ];
    for (const input of params) {
      const result = await client(fn).exec.refreshOrderStatus(input);
      expect(result.observation).toEqual(observation);
    }
    expect(calls.map((call) => JSON.parse(call.body!))).toEqual([
      { owner: '0xowner', signer: '0xsigner', accessToken: 'caller-jwt' },
      { apiKey: 'caller-sxbet-key' },
    ]);
    expect(calls.map((call) => call.headers['idempotency-key'])).toEqual([undefined, undefined]);
  });

  it('fetchMyTrades, fetchPositions, and fetchBalance shape GET URLs; balance maps 501', async () => {
    const { fn, calls } = fakeFetch(
      ok([], { nextCursor: 't2' }),
      ok([], { meta: { derivation: 'fills' } }),
      apiError(501, 'NOT_SUPPORTED', 'balance is not supported for this venue'),
    );
    const c = client(fn).exec;
    await c.fetchMyTrades({ venue: 'polymarket', limit: 1, cursor: '1' });
    await c.fetchPositions({ venue: 'polymarket' });
    await expect(c.fetchBalance({ venue: 'polymarket' })).rejects.toBeInstanceOf(NotSupportedError);
    const trades = parseUrl(calls[0]!.url);
    expect(trades.path).toBe('/root/v1/exec/polymarket/trades');
    expect(trades.params.get('limit')).toBe('1');
    expect(trades.params.get('cursor')).toBe('1');
    expect(parseUrl(calls[1]!.url).path).toBe('/root/v1/exec/polymarket/positions');
    expect(parseUrl(calls[2]!.url).path).toBe('/root/v1/exec/polymarket/balance');
  });
});

describe('exec client open-order batch cancellation', () => {
  function openOrder(
    executionId: string,
    venueRef: string | null,
    marketId: string,
    submittedArtifact: unknown = {},
  ): ExecutionDTO {
    return {
      executionId,
      venue: 'polymarket',
      intent: 'order',
      status: 'acked',
      unsigned: {},
      submittedArtifact,
      venueRef,
      notionalUsd: 4,
      feeEstimate: null,
      marketId,
      error: null,
    };
  }

  /** A batch-cancel build as the service returns it. */
  const BATCH = { ...BUILT, intent: 'cancel', status: 'built' as const };
  const SUBMIT = {
    owner: '0xowner',
    apiKey: 'key',
    apiSecret: 'secret',
    apiPassphrase: 'pass',
  };

  it('pages, filters the market, skips client-direct and no-ref rows, and batches at 20', async () => {
    const eligible = Array.from({ length: 21 }, (_, index) =>
      openOrder(`e${index + 1}`, `pm-${index + 1}`, '42'),
    );
    const page = [
      ...eligible,
      openOrder('foreign-market', 'pm-other', '43'),
      openOrder('client-direct', 'pm-alias', '42', { source: 'client-direct', owner: '0xowner' }),
      openOrder('no-venue-ref', null, '42'),
    ];
    const firstBuilt = { ...BATCH, executionId: 'b1' };
    const secondBuilt = { ...BATCH, executionId: 'b2' };
    const { fn, calls } = fakeFetch(
      ok(page),
      ok(firstBuilt),
      ok({ ...firstBuilt, status: 'canceled' }),
      ok(secondBuilt),
      ok({ ...secondBuilt, status: 'canceled' }),
    );
    const result = await client(fn).exec.cancelOrdersByMarket({
      venue: 'polymarket',
      marketId: '42',
      submit: SUBMIT,
      idempotencyKey: 'sweep',
      limit: 50,
    });

    expect(calls.map((call) => `${call.method} ${parseUrl(call.url).path}`)).toEqual([
      'GET /root/v1/exec/polymarket/orders',
      'POST /root/v1/exec/polymarket/orders/batch-cancel',
      'POST /root/v1/exec/polymarket/orders/submit',
      'POST /root/v1/exec/polymarket/orders/batch-cancel',
      'POST /root/v1/exec/polymarket/orders/submit',
    ]);
    expect(parseUrl(calls[0]!.url).params.get('status')).toBe('open');
    expect(parseUrl(calls[0]!.url).params.get('limit')).toBe('50');

    const firstBatch = JSON.parse(calls[1]!.body!) as { executionIds: string[] };
    const secondBatch = JSON.parse(calls[3]!.body!) as { executionIds: string[] };
    expect(firstBatch.executionIds).toHaveLength(20);
    expect(secondBatch.executionIds).toEqual(['e21']);
    expect(firstBatch.executionIds).not.toContain('pm-alias');
    expect(firstBatch.executionIds).not.toContain('foreign-market');
    expect(calls[1]!.headers['idempotency-key']).toMatch(/^sweep:1:[0-9a-f]{32}$/);
    expect(calls[3]!.headers['idempotency-key']).toMatch(/^sweep:2:[0-9a-f]{32}$/);
    expect(JSON.parse(calls[2]!.body!)).toEqual({ executionId: 'b1', ...SUBMIT });
    expect(JSON.parse(calls[4]!.body!)).toEqual({ executionId: 'b2', ...SUBMIT });
    expect(result.batches.map((batch) => batch.executionId)).toEqual(['b1', 'b2']);
    expect(result.skipped.sort()).toEqual(['client-direct', 'no-venue-ref']);
  });

  it.each(['limitless', 'polymarket'] as const)(
    'cancels the fetched %s orders before rejecting an echoed cursor',
    async (venue) => {
      const order = { ...openOrder('e1', 'ref', '42'), unsigned: { marketSlug: 'slug' } };
      const { fn, calls } = fakeFetch(
        ok([], { nextCursor: 'a' }),
        ok([order], { nextCursor: 'a' }),
        ok({ ...BATCH, venue }),
        ok({ ...BATCH, venue, status: 'canceled' }),
      );
      const exec = client(fn).exec;
      const result =
        venue === 'limitless'
          ? exec.cancelAllOrders({ venue, marketSlug: 'slug' })
          : exec.cancelOpenOrders({ venue, submit: SUBMIT });
      await expect(result).rejects.toMatchObject({ code: 'CURSOR_LOOP' });
      expect(calls.map((call) => call.method)).toEqual(['GET', 'GET', 'POST', 'POST']);
      expect(JSON.parse(calls[2]!.body!)).toMatchObject({ executionIds: ['e1'] });
      expect(JSON.parse(calls[3]!.body!)).toMatchObject({ executionId: BUILT.executionId });
    },
  );

  it('cancelOpenOrders follows every next cursor and covers every market', async () => {
    const firstPage = [openOrder('e1', 'pm-1', '42'), openOrder('e2', 'pm-2', '43')];
    const secondPage = [openOrder('e3', 'pm-3', '44')];
    const built = { ...BATCH, executionId: 'b1' };
    const { fn, calls } = fakeFetch(
      ok(firstPage, { nextCursor: 'c2' }),
      ok(built),
      ok({ ...built, status: 'canceled' }),
      ok(secondPage),
      ok({ ...built, executionId: 'b2', status: 'built' as const }),
      ok({ ...built, executionId: 'b2', status: 'canceled' }),
    );
    const result = await client(fn).exec.cancelOpenOrders({
      venue: 'polymarket',
      submit: SUBMIT,
      idempotencyKey: 'all',
    });

    const orderGets = calls.filter((call) => call.method === 'GET');
    expect(orderGets.map((call) => parseUrl(call.url).params.get('cursor'))).toEqual([null, 'c2']);
    const batchBodies = calls
      .filter((call) => parseUrl(call.url).path.endsWith('/orders/batch-cancel'))
      .map((call) => (JSON.parse(call.body!) as { executionIds: string[] }).executionIds);
    expect(batchBodies).toEqual([['e1', 'e2'], ['e3']]);
    expect(result.batches).toHaveLength(2);
    expect(result.skipped).toEqual([]);
  });

  it('skips redeem and modify rows a batch build would refuse', async () => {
    // A redeem row is acked with a transaction hash, and a modify row carries a venue id, so the
    // venue-ref filter alone passed them to buildBatchCancel, which refuses a non-order artifact.
    // One such row aborted the whole sweep after earlier batches were already built and charged.
    const page = [
      openOrder('e1', 'pm-1', '42'),
      { ...openOrder('redeem-1', '0xredeemtx', '42'), intent: 'redeem' },
      { ...openOrder('modify-1', 'pm-mod', '42'), intent: 'modify' },
    ];
    const built = { ...BATCH, executionId: 'b1' };
    const { fn, calls } = fakeFetch(ok(page), ok(built), ok({ ...built, status: 'canceled' }));
    const result = await client(fn).exec.cancelOpenOrders({
      venue: 'polymarket',
      submit: SUBMIT,
      idempotencyKey: 'kinds',
    });

    const batchBodies = calls
      .filter((call) => parseUrl(call.url).path.endsWith('/orders/batch-cancel'))
      .map((call) => (JSON.parse(call.body!) as { executionIds: string[] }).executionIds);
    expect(batchBodies).toEqual([['e1']]);
    expect(result.skipped.sort()).toEqual(['modify-1', 'redeem-1']);
  });

  it('pins the per-batch execution id and idempotency key over submit fields', async () => {
    const page = [openOrder('e1', 'pm-1', '42')];
    const built = { ...BATCH, executionId: 'b1' };
    const { fn, calls } = fakeFetch(ok(page), ok(built), ok({ ...built, status: 'canceled' }));
    await client(fn).exec.cancelOpenOrders({
      venue: 'polymarket',
      // A submit object cannot redirect the submit or replace the derived per-batch key.
      submit: { ...SUBMIT, executionId: 'some-other-execution', idempotencyKey: 'some-other-key' },
      idempotencyKey: 'pinned',
    });

    expect(calls[1]!.headers['idempotency-key']).toMatch(/^pinned:1:[0-9a-f]{32}$/);
    expect(calls[2]!.headers['idempotency-key']).toBe(calls[1]!.headers['idempotency-key']);
    expect(JSON.parse(calls[2]!.body!)).toEqual({ executionId: 'b1', ...SUBMIT });
  });

  // Audit #7 (2026-12-12): an omitted market id used to widen the sweep to every market.
  it.each([
    ['omitted', undefined],
    ['empty', ''],
    ['whitespace', '  \t '],
    ['non-string', 42],
    ['null', null],
  ])('cancelOrdersByMarket refuses a %s marketId before any request', async (_label, marketId) => {
    const { fn, calls } = fakeFetch();
    const exec = client(fn).exec;
    // Reflect.apply models an untyped JavaScript caller without a type cast.
    const error: unknown = await Reflect.apply(exec.cancelOrdersByMarket, exec, [
      { venue: 'polymarket', submit: SUBMIT, marketId },
    ]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error).toMatchObject({ code: 'INVALID_MARKET_ID', status: 400 });
    expect(calls).toHaveLength(0);
  });

  // Audit #7: batches [A] and [A, B] shared `<base>:1:A`, so the server replayed [A] and left B open.
  it('derives distinct default keys from the complete ordered batch and its scope', async () => {
    const built = { ...BATCH, executionId: 'b1' };
    const sweep = async (ids: string[], marketId?: string) => {
      const page = ids.map((id) => openOrder(id, `pm-${id}`, '42'));
      const { fn, calls } = fakeFetch(ok(page), ok(built), ok({ ...built, status: 'canceled' }));
      await client(fn).exec.cancelOpenOrders({
        venue: 'polymarket',
        submit: SUBMIT,
        ...(marketId === undefined ? {} : { marketId }),
      });
      const body: { executionIds: string[] } = JSON.parse(calls[1]!.body!);
      return { key: calls[1]!.headers['idempotency-key'], ids: body.executionIds };
    };
    const single = await sweep(['A']);
    const pair = await sweep(['A', 'B']);
    expect(pair.ids).toEqual(['A', 'B']);
    expect(pair.key).not.toBe(single.key);
    expect((await sweep(['B', 'A'])).key).not.toBe(pair.key);
    expect((await sweep(['A', 'B'], '42')).key).not.toBe(pair.key);
    // Stable for a retry of the same list, so replays stay safe.
    expect((await sweep(['A', 'B'])).key).toBe(pair.key);
  });
});
