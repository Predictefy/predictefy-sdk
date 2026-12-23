// kalshi-batch-orders.test.ts — the Kalshi client-side batch create/cancel verbs.
//
// FIXTURE HONESTY: every shape below is documented — the batched endpoints, their request
// bodies, the RSA-PSS signing convention, and the per-item response entries all come from
// Kalshi's published spec (openapi.yaml, read 2026-08-17, keyless). The per-item `error`
// member is present in the spec's schemas (`BatchCreateOrdersV2Response`,
// `BatchCancelOrdersV2Response`) but is never illustrated in the rendered reference
// examples, which collapse child attributes; per-item semantics are therefore unverified
// pending a live round-trip. Nothing here is a live capture: no credentialed call was made
// to build any of it, so these fixtures encode the documented shapes plus the malformed
// payloads the path must survive — not observed venue traffic.
import { constants, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from '@jest/globals';
import { createVenueAccountsClient } from '../src/index.js';
import type { KalshiCreateOrderParams } from '../src/index.js';
import type { SdkVolumeObservation } from '../src/volume-observations.js';
import { SdkVolumeReporter } from '../src/volume-reporter.js';
import { fakeFetch, jsonResponse, parseUrl } from './helpers.js';
import type { FetchCall } from './helpers.js';

const BATCH_PATH = '/trade-api/v2/portfolio/events/orders/batched';
const KEY_ID = 'kalshi-key-id';
const CLOCK = () => 1_700_000_000_000;

interface UserKey {
  publicKey: ReturnType<typeof generateKeyPairSync>['publicKey'];
  privateKeyPem: string;
}

function userKey(): UserKey {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    publicKey,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function limitOrder(overrides: Partial<KalshiCreateOrderParams> = {}): KalshiCreateOrderParams {
  return {
    marketId: 'KXTEST',
    outcomeId: 'yes',
    side: 'buy',
    type: 'limit',
    amount: 10,
    price: 0.56,
    ...overrides,
  } as KalshiCreateOrderParams;
}

/** A client wired to an injected fetch plus a caller-held RSA key. */
function pathWith(key: UserKey, ...queue: Array<Response | Error>) {
  const { fn, calls } = fakeFetch(...queue);
  const accounts = createVenueAccountsClient({
    fetchImpl: fn,
    clock: CLOCK,
    venueCredentials: { kalshi: { apiKeyId: KEY_ID, privateKeyPem: key.privateKeyPem } },
  });
  return { accounts, calls, publicKey: key.publicKey, privateKeyPem: key.privateKeyPem };
}

function path(...queue: Array<Response | Error>) {
  return pathWith(userKey(), ...queue);
}

/** The path signs timestamp + METHOD + path (never the body), so a DELETE signs the same way. */
function signatureVerifies(
  call: FetchCall,
  method: string,
  publicKey: UserKey['publicKey'],
): boolean {
  return verify(
    'sha256',
    Buffer.from(`${call.headers['KALSHI-ACCESS-TIMESTAMP']}${method}${parseUrl(call.url).path}`),
    {
      key: publicKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    },
    Buffer.from(call.headers['KALSHI-ACCESS-SIGNATURE']!, 'base64'),
  );
}

/**
 * The signing key must appear nowhere on the wire — headers included, in raw or JSON-escaped
 * form. The key ID legitimately rides in a header, so it is only barred from the URL and body.
 */
function expectNoCredentialLeak(call: FetchCall, privateKeyPem: string): void {
  const wire = `${call.url}\n${call.body ?? ''}`;
  const headers = JSON.stringify(call.headers);
  expect(wire).not.toContain(KEY_ID);
  expect(wire).not.toContain(privateKeyPem);
  expect(headers).not.toContain(privateKeyPem);
  expect(headers).not.toContain(privateKeyPem.replace(/\n/g, '\\n'));
  expect(headers).not.toContain('BEGIN PRIVATE KEY');
}

describe('kalshi batch create', () => {
  it('signs one batched POST and sends items in the single-order body shape', async () => {
    const { accounts, calls, publicKey, privateKeyPem } = path(
      jsonResponse(
        {
          orders: [
            {
              order_id: 'batch-order-1',
              client_order_id: 'client-1',
              fill_count: '0.00',
              remaining_count: '10.00',
              ts_ms: 1_700_000_000_101,
            },
            {
              order_id: 'batch-order-2',
              client_order_id: 'client-2',
              fill_count: '2.50',
              remaining_count: '0.00',
              average_fill_price: '0.5700',
              average_fee_paid: '0.0100',
              ts_ms: 1_700_000_000_102,
            },
          ],
        },
        { status: 201 },
      ),
    );

    const { results, unmatched } = await accounts.kalshi.batchCreateOrders([
      limitOrder({ clientOrderId: 'client-1' }),
      limitOrder({
        clientOrderId: 'client-2',
        side: 'sell',
        type: 'market',
        amount: 2.5,
        price: 0.57,
        postOnly: true,
      }),
    ]);

    const call = calls[0]!;
    expect(calls).toHaveLength(1);
    expect(call.method).toBe('POST');
    expect(parseUrl(call.url).path).toBe(BATCH_PATH);
    expect(call.headers['KALSHI-ACCESS-KEY']).toBe(KEY_ID);
    expect(call.headers['KALSHI-ACCESS-TIMESTAMP']).toBe('1700000000000');
    expect(signatureVerifies(call, 'POST', publicKey)).toBe(true);
    expect(JSON.parse(call.body ?? '{}')).toEqual({
      orders: [
        {
          ticker: 'KXTEST',
          client_order_id: 'client-1',
          side: 'bid',
          count: '10.00',
          price: '0.5600',
          time_in_force: 'good_till_canceled',
          self_trade_prevention_type: 'taker_at_cross',
        },
        {
          ticker: 'KXTEST',
          client_order_id: 'client-2',
          side: 'ask',
          count: '2.50',
          price: '0.5700',
          time_in_force: 'immediate_or_cancel',
          self_trade_prevention_type: 'taker_at_cross',
          post_only: true,
        },
      ],
    });

    expect(unmatched).toEqual([]);
    expect(results).toEqual([
      {
        index: 0,
        clientOrderId: 'client-1',
        orderId: 'batch-order-1',
        correlation: 'echoed',
        status: 'placed',
        order: {
          orderId: 'batch-order-1',
          clientOrderId: 'client-1',
          fillCount: 0,
          remainingCount: 10,
          tsMs: 1_700_000_000_101,
        },
      },
      {
        index: 1,
        clientOrderId: 'client-2',
        orderId: 'batch-order-2',
        correlation: 'echoed',
        status: 'placed',
        order: {
          orderId: 'batch-order-2',
          clientOrderId: 'client-2',
          fillCount: 2.5,
          remainingCount: 0,
          averageFillPrice: 0.57,
          averageFeePaid: 0.01,
          tsMs: 1_700_000_000_102,
        },
      },
    ]);
    expectNoCredentialLeak(call, privateKeyPem);
  });

  it('generates a client order id per item and reports each outcome separately', async () => {
    const { accounts, calls } = path(
      jsonResponse(
        {
          orders: [
            { order_id: 'batch-order-3', ts_ms: 1_700_000_000_103 },
            { error: { code: 'insufficient_balance', message: 'not enough balance' } },
          ],
        },
        { status: 201 },
      ),
    );

    const { results } = await accounts.kalshi.batchCreateOrders([limitOrder(), limitOrder()]);
    const sent = JSON.parse(calls[0]!.body ?? '{}') as {
      orders: Array<{ client_order_id: string }>;
    };

    // Ids are generated locally, distinct, and echoed back on the mapped results.
    expect(sent.orders[0]!.client_order_id).toEqual(expect.any(String));
    expect(sent.orders[0]!.client_order_id).not.toBe(sent.orders[1]!.client_order_id);
    expect(results[0]).toEqual({
      index: 0,
      clientOrderId: sent.orders[0]!.client_order_id,
      orderId: 'batch-order-3',
      // The venue echoed no id, so this entry is tied to its position and says so — and the
      // mapped `order` carries only venue-stated fields, never our id stamped in.
      correlation: 'positional',
      status: 'placed',
      order: { orderId: 'batch-order-3', tsMs: 1_700_000_000_103 },
    });
    expect(results[1]).toEqual({
      index: 1,
      clientOrderId: sent.orders[1]!.client_order_id,
      correlation: 'positional',
      status: 'rejected',
      error: { code: 'insufficient_balance', message: 'not enough balance' },
    });
  });

  it('keeps a partial batch partial: placed, rejected, and unanswered stay distinct', async () => {
    const { accounts } = path(
      jsonResponse(
        {
          // The venue answered only two of the three requested items.
          orders: [
            {
              order_id: 'batch-order-4',
              client_order_id: 'client-a',
              remaining_count: '4.00',
              ts_ms: 1_700_000_000_104,
            },
            {
              client_order_id: 'client-b',
              error: { code: 'market_closed', message: 'market is closed', details: 'KXTEST' },
            },
          ],
        },
        { status: 201 },
      ),
    );

    const { results, unmatched } = await accounts.kalshi.batchCreateOrders([
      limitOrder({ clientOrderId: 'client-a' }),
      limitOrder({ clientOrderId: 'client-b' }),
      limitOrder({ clientOrderId: 'client-c' }),
    ]);

    expect(results.map((result) => result.status)).toEqual(['placed', 'rejected', 'unknown']);
    expect(results[1]!.error).toEqual({
      code: 'market_closed',
      message: 'market is closed',
      details: 'KXTEST',
    });
    // The unanswered item claims neither a placement nor a rejection, and has no correlation
    // to report because no entry was ever tied to it.
    expect(results[2]).toEqual({ index: 2, clientOrderId: 'client-c', status: 'unknown' });
    expect(unmatched).toEqual([]);
  });

  it('correlates strictly by the echoed client order id, not by arrival order', async () => {
    // Every entry is labeled and the labels are shuffled: positional mapping would give the
    // WRONG order id for both items, so this fixture fails loudly if id-correlation regresses.
    const { accounts } = path(
      jsonResponse(
        {
          orders: [
            { order_id: 'belongs-to-b', client_order_id: 'client-b', ts_ms: 2 },
            { order_id: 'belongs-to-a', client_order_id: 'client-a', ts_ms: 1 },
          ],
        },
        { status: 201 },
      ),
    );

    const { results } = await accounts.kalshi.batchCreateOrders([
      limitOrder({ clientOrderId: 'client-a' }),
      limitOrder({ clientOrderId: 'client-b' }),
    ]);

    expect(results.map((result) => result.orderId)).toEqual(['belongs-to-a', 'belongs-to-b']);
    expect(results.map((result) => result.correlation)).toEqual(['echoed', 'echoed']);
    expect(results.map((result) => result.order?.clientOrderId)).toEqual(['client-a', 'client-b']);
  });

  it('reports the weaker positional tie only for the entries the venue left unlabeled', async () => {
    const { accounts } = path(
      jsonResponse(
        {
          orders: [
            { order_id: 'unlabeled-first', ts_ms: 1 },
            { order_id: 'labeled-second', client_order_id: 'client-b', ts_ms: 2 },
          ],
        },
        { status: 201 },
      ),
    );

    const { results } = await accounts.kalshi.batchCreateOrders([
      limitOrder({ clientOrderId: 'client-a' }),
      limitOrder({ clientOrderId: 'client-b' }),
    ]);

    expect(results.map((result) => result.correlation)).toEqual(['positional', 'echoed']);
    expect(results.map((result) => result.orderId)).toEqual(['unlabeled-first', 'labeled-second']);
  });

  it('refuses to drop a live order id when the venue sends both an id and an error', async () => {
    const { accounts } = path(
      jsonResponse(
        {
          orders: [
            {
              order_id: 'maybe-live-1',
              client_order_id: 'client-a',
              error: { code: 'partial_failure', message: 'contradictory entry' },
            },
          ],
        },
        { status: 201 },
      ),
    );

    const { results } = await accounts.kalshi.batchCreateOrders([
      limitOrder({ clientOrderId: 'client-a' }),
    ]);

    // Calling this 'rejected' would discard the id and invite a double-place on retry.
    expect(results[0]).toEqual({
      index: 0,
      clientOrderId: 'client-a',
      orderId: 'maybe-live-1',
      correlation: 'echoed',
      status: 'unknown',
      error: { code: 'partial_failure', message: 'contradictory entry' },
    });
  });

  it('marks 1-order batch entry error order_in_progress as unknown without an order id', async () => {
    const { accounts } = path(
      jsonResponse(
        {
          orders: [
            {
              client_order_id: 'client-a',
              error: { code: 'order_in_progress', message: 'original request still pending' },
            },
          ],
        },
        { status: 201 },
      ),
      jsonResponse(
        {
          orders: [
            {
              client_order_id: 'client-b',
              error: { code: ' ORDER_IN_PROGRESS ' },
            },
          ],
        },
        { status: 201 },
      ),
    );

    const first = await accounts.kalshi.batchCreateOrders([
      limitOrder({ clientOrderId: 'client-a' }),
    ]);
    expect(first.results[0]).toEqual({
      index: 0,
      clientOrderId: 'client-a',
      correlation: 'echoed',
      status: 'unknown',
      error: { code: 'order_in_progress', message: 'original request still pending' },
    });

    const second = await accounts.kalshi.batchCreateOrders([
      limitOrder({ clientOrderId: 'client-b' }),
    ]);
    expect(second.results[0]).toEqual({
      index: 0,
      clientOrderId: 'client-b',
      correlation: 'echoed',
      status: 'unknown',
      error: {
        code: ' ORDER_IN_PROGRESS ',
        message: 'Kalshi reported order_in_progress; original client_order_id is still pending',
      },
    });
  });

  it('marks string-valued batch entry error order_in_progress as unknown', async () => {
    const { accounts } = path(
      jsonResponse(
        {
          orders: [
            {
              client_order_id: 'client-a',
              error: 'order_in_progress',
            },
          ],
        },
        { status: 201 },
      ),
      jsonResponse(
        {
          orders: [
            {
              client_order_id: 'client-b',
              error: ' ORDER_IN_PROGRESS ',
            },
          ],
        },
        { status: 201 },
      ),
      jsonResponse(
        {
          orders: [
            {
              client_order_id: 'client-c',
              error: `failed for ${KEY_ID}`,
            },
          ],
        },
        { status: 201 },
      ),
    );

    const first = await accounts.kalshi.batchCreateOrders([
      limitOrder({ clientOrderId: 'client-a' }),
    ]);
    expect(first.results[0]).toEqual({
      index: 0,
      clientOrderId: 'client-a',
      correlation: 'echoed',
      status: 'unknown',
      error: {
        code: 'order_in_progress',
        message: 'Kalshi reported order_in_progress; original client_order_id is still pending',
      },
    });

    const second = await accounts.kalshi.batchCreateOrders([
      limitOrder({ clientOrderId: 'client-b' }),
    ]);
    expect(second.results[0]).toEqual({
      index: 0,
      clientOrderId: 'client-b',
      correlation: 'echoed',
      status: 'unknown',
      error: {
        code: 'order_in_progress',
        message: 'Kalshi reported order_in_progress; original client_order_id is still pending',
      },
    });

    const third = await accounts.kalshi.batchCreateOrders([
      limitOrder({ clientOrderId: 'client-c' }),
    ]);
    expect(third.results[0]).toEqual({
      index: 0,
      clientOrderId: 'client-c',
      correlation: 'echoed',
      status: 'rejected',
      error: {
        code: 'VENUE_BATCH_ITEM_ERROR',
        message: 'failed for [redacted]',
      },
    });
  });

  it('preserves HTTP 409 order_in_progress with retryable false on single createOrder', async () => {
    const { accounts } = path(
      jsonResponse(
        {
          error: {
            code: 'order_in_progress',
            message: `pending for ${KEY_ID}`,
            retryable: true,
          },
        },
        { status: 409 },
      ),
      jsonResponse(
        { code: 'order_in_progress', message: 'flat conflict pending' },
        { status: 409 },
      ),
      jsonResponse({ error: 'order_in_progress' }, { status: 409 }),
      jsonResponse(
        { error: ' ORDER_IN_PROGRESS ', message: `still pending ${KEY_ID}` },
        { status: 409 },
      ),
    );

    await expect(
      accounts.kalshi.createOrder(limitOrder({ clientOrderId: 'client-a' })),
    ).rejects.toMatchObject({
      status: 409,
      code: 'order_in_progress',
      retryable: false,
      exchange: 'kalshi',
      message: 'pending for [redacted]',
    });

    await expect(accounts.kalshi.createOrder(limitOrder())).rejects.toMatchObject({
      status: 409,
      code: 'order_in_progress',
      retryable: false,
      exchange: 'kalshi',
      message: 'flat conflict pending',
    });

    await expect(accounts.kalshi.createOrder(limitOrder())).rejects.toMatchObject({
      status: 409,
      code: 'order_in_progress',
      retryable: false,
      exchange: 'kalshi',
      message: 'Kalshi reported order_in_progress; original client_order_id is still pending',
    });

    await expect(accounts.kalshi.createOrder(limitOrder())).rejects.toMatchObject({
      status: 409,
      code: 'order_in_progress',
      retryable: false,
      exchange: 'kalshi',
      message: 'still pending [redacted]',
    });
  });

  it('hands back unmatched venue entries with the caller credentials redacted', async () => {
    const key = userKey();
    const stray = {
      order_id: 'ghost',
      client_order_id: 'never-sent',
      note: `leaked ${KEY_ID} and ${key.privateKeyPem}`,
    };
    const { accounts } = pathWith(
      key,
      jsonResponse(
        { orders: [{ order_id: 'real', client_order_id: 'client-a', ts_ms: 1 }, stray] },
        { status: 201 },
      ),
    );

    const { results, unmatched } = await accounts.kalshi.batchCreateOrders([
      limitOrder({ clientOrderId: 'client-a' }),
    ]);

    expect(results).toHaveLength(1);
    expect(results[0]!.status).toBe('placed');
    expect(unmatched).toHaveLength(1);
    // Nothing is dropped, but nothing carries the caller's credentials back out either.
    const serialized = JSON.stringify(unmatched);
    expect(serialized).toContain('ghost');
    expect(serialized).not.toContain(KEY_ID);
    expect(serialized).not.toContain(key.privateKeyPem);
    expect(serialized).not.toContain(key.privateKeyPem.replace(/\n/g, '\\n'));
    expect(unmatched[0]).toMatchObject({ note: 'leaked [redacted] and [redacted]' });
  });

  it('redacts credentials echoed back as object keys, not just as values', async () => {
    const key = userKey();
    const { accounts } = pathWith(
      key,
      jsonResponse(
        {
          orders: [
            // A venue that echoes caller input can put it on either side of the colon.
            { order_id: 'ghost', client_order_id: 'never-sent', [KEY_ID]: 'echoed-as-a-key' },
          ],
        },
        { status: 201 },
      ),
    );

    const { unmatched } = await accounts.kalshi.batchCreateOrders([
      limitOrder({ clientOrderId: 'client-a' }),
    ]);

    expect(JSON.stringify(unmatched)).not.toContain(KEY_ID);
    expect(unmatched[0]).toMatchObject({ '[redacted]': 'echoed-as-a-key' });
  });

  it('survives a 2xx whose body is missing or not an entry array', async () => {
    const { accounts } = path(
      // Unparseable body: the route's JSON read fails and hands the mapper nothing.
      new Response('not json at all', {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
      jsonResponse(null, { status: 201 }),
      jsonResponse({ orders: {} }, { status: 201 }),
      jsonResponse({ orders: 'nope' }, { status: 201 }),
    );

    for (let attempt = 0; attempt < 4; attempt++) {
      // A malformed 2xx must never throw: N orders may be live, and the caller still needs
      // one honest 'unknown' per requested item to go and check.
      const { results, unmatched } = await accounts.kalshi.batchCreateOrders([
        limitOrder({ clientOrderId: `client-${attempt}-a` }),
        limitOrder({ clientOrderId: `client-${attempt}-b` }),
      ]);
      expect(results.map((result) => result.status)).toEqual(['unknown', 'unknown']);
      expect(results.map((result) => result.correlation)).toEqual([undefined, undefined]);
      expect(unmatched).toEqual([]);
    }
  });

  it('refuses the withheld NO side on a batch item before any venue call', async () => {
    const { accounts, calls } = path();

    await expect(
      accounts.kalshi.batchCreateOrders([
        limitOrder(),
        limitOrder({ outcomeId: 'no' } as unknown as Partial<KalshiCreateOrderParams>),
      ]),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Kalshi V2 outcomeId must be "yes" because the endpoint quotes the YES book',
    });
    expect(calls).toHaveLength(0);
  });

  it('rejects empty batches, duplicate ids, bad items, and untyped input before fetch', async () => {
    const { accounts, calls } = path();

    await expect(accounts.kalshi.batchCreateOrders([])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('at least one order'),
    });
    await expect(
      accounts.kalshi.batchCreateOrders([
        limitOrder({ clientOrderId: 'dupe' }),
        limitOrder({ clientOrderId: 'dupe' }),
      ]),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('distinct clientOrderId'),
    });
    await expect(
      accounts.kalshi.batchCreateOrders([limitOrder(), limitOrder({ amount: 0 })]),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    for (const override of [
      { price: 0.1234569 },
      { price: 1e-9 },
      { price: 1 },
      { amount: 1.009 },
      { amount: Number.MAX_VALUE },
    ]) {
      await expect(accounts.kalshi.batchCreateOrders([limitOrder(override)])).rejects.toMatchObject(
        { code: 'VALIDATION_ERROR' },
      );
    }
    // Untyped callers get validation errors, never a raw TypeError.
    await expect(
      accounts.kalshi.batchCreateOrders(limitOrder() as unknown as KalshiCreateOrderParams[]),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('at least one order'),
    });
    await expect(
      accounts.kalshi.batchCreateOrders([null] as unknown as KalshiCreateOrderParams[]),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('must each be an order object'),
    });
    expect(calls).toHaveLength(0);
  });

  it('throws on a whole-batch venue rejection so nothing is reported as placed', async () => {
    const { accounts } = path(
      jsonResponse({ code: 'too_many_requests', message: 'rate limit' }, { status: 429 }),
    );

    await expect(
      accounts.kalshi.batchCreateOrders([limitOrder({ clientOrderId: 'client-a' })]),
    ).rejects.toMatchObject({ status: 429, code: 'too_many_requests', message: 'rate limit' });
  });

  it('needs credentials before it will shape a batch write', async () => {
    const accounts = createVenueAccountsClient();

    await expect(accounts.kalshi.batchCreateOrders([limitOrder()])).rejects.toMatchObject({
      status: 0,
      code: 'VENUE_CREDENTIALS_REQUIRED',
    });
  });
});

describe('kalshi batch cancel', () => {
  it('cancels through one signed DELETE that carries its required body', async () => {
    const { accounts, calls, publicKey, privateKeyPem } = path(
      jsonResponse({
        orders: [
          {
            order_id: 'order-1',
            client_order_id: 'client-1',
            reduced_by: '4.25',
            ts_ms: 1_700_000_000_201,
          },
          { order_id: 'order-2', reduced_by: '0.00', ts_ms: 1_700_000_000_202 },
        ],
      }),
    );

    const { results, unmatched } = await accounts.kalshi.batchCancelOrders(['order-1', 'order-2']);

    const call = calls[0]!;
    expect(call.method).toBe('DELETE');
    expect(parseUrl(call.url).path).toBe(BATCH_PATH);
    expect(signatureVerifies(call, 'DELETE', publicKey)).toBe(true);
    expect(JSON.parse(call.body ?? '{}')).toEqual({
      orders: [{ order_id: 'order-1' }, { order_id: 'order-2' }],
    });

    expect(unmatched).toEqual([]);
    expect(results).toEqual([
      {
        index: 0,
        orderId: 'order-1',
        correlation: 'echoed',
        clientOrderId: 'client-1',
        reducedBy: 4.25,
        tsMs: 1_700_000_000_201,
        status: 'canceled',
      },
      // A zero reduction with no error is a real cancellation of a fully-filled order.
      {
        index: 1,
        orderId: 'order-2',
        correlation: 'echoed',
        reducedBy: 0,
        tsMs: 1_700_000_000_202,
        status: 'canceled',
      },
    ]);
    expectNoCredentialLeak(call, privateKeyPem);
  });

  it('separates a failed cancel from a zero-count cancel and an unanswered one', async () => {
    const { accounts } = path(
      jsonResponse({
        orders: [
          {
            order_id: 'order-1',
            reduced_by: '0.00',
            error: { code: 'order_not_found', message: 'order not found' },
          },
          { order_id: 'order-2', reduced_by: '0.00', ts_ms: 5 },
        ],
      }),
    );

    const { results } = await accounts.kalshi.batchCancelOrders(['order-1', 'order-2', 'order-3']);

    expect(results.map((result) => result.status)).toEqual(['rejected', 'canceled', 'unknown']);
    expect(results[0]).toEqual({
      index: 0,
      orderId: 'order-1',
      correlation: 'echoed',
      reducedBy: 0,
      status: 'rejected',
      error: { code: 'order_not_found', message: 'order not found' },
    });
    expect(results[2]).toEqual({ index: 2, orderId: 'order-3', status: 'unknown' });
  });

  it('will not call a cancel clean-failed when contracts were actually reduced', async () => {
    const { accounts } = path(
      jsonResponse({
        orders: [
          {
            order_id: 'order-1',
            reduced_by: '3.00',
            error: { code: 'partial_failure', message: 'contradictory entry' },
          },
        ],
      }),
    );

    const { results } = await accounts.kalshi.batchCancelOrders(['order-1']);

    // Contracts came off the book, so 'rejected' would hide a cancellation that happened.
    expect(results[0]).toEqual({
      index: 0,
      orderId: 'order-1',
      correlation: 'echoed',
      reducedBy: 3,
      status: 'unknown',
      error: { code: 'partial_failure', message: 'contradictory entry' },
    });
  });

  it('never reads a blank, whitespace, negative, or unparseable count as a real cancellation', async () => {
    const { accounts } = path(
      jsonResponse({
        orders: [
          { order_id: 'order-1', reduced_by: '' },
          { order_id: 'order-2', reduced_by: 'not-a-number' },
          { order_id: 'order-3' },
          // Whitespace-only would coerce to 0 without a trim, and a negative contract count
          // is nonsense no caller should read as a quantity.
          { order_id: 'order-4', reduced_by: '   ' },
          { order_id: 'order-5', reduced_by: '-3.00' },
        ],
      }),
    );

    const { results } = await accounts.kalshi.batchCancelOrders([
      'order-1',
      'order-2',
      'order-3',
      'order-4',
      'order-5',
    ]);

    // An unreadable count is absent, not zero — reporting 'canceled, reducedBy 0' off a
    // blank string would assert a venue fact that was never stated.
    expect(results.map((result) => result.status)).toEqual([
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'unknown',
    ]);
    expect(results.every((result) => result.reducedBy === undefined)).toBe(true);
  });

  it('survives a 2xx whose body is missing or not an entry array', async () => {
    const { accounts } = path(
      new Response('not json at all', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      jsonResponse(null),
      jsonResponse({ orders: {} }),
      jsonResponse({ orders: 'nope' }),
    );

    for (let attempt = 0; attempt < 4; attempt++) {
      const { results, unmatched } = await accounts.kalshi.batchCancelOrders([
        'order-1',
        'order-2',
      ]);
      expect(results.map((result) => result.status)).toEqual(['unknown', 'unknown']);
      expect(unmatched).toEqual([]);
    }
  });

  it('rejects empty, blank, non-string, and duplicated cancel ids before any venue call', async () => {
    const { accounts, calls } = path();

    await expect(accounts.kalshi.batchCancelOrders([])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('at least one orderId'),
    });
    await expect(accounts.kalshi.batchCancelOrders(['order-1', ''])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Kalshi orderId is required',
    });
    await expect(
      accounts.kalshi.batchCancelOrders(['order-1', 42] as unknown as string[]),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Kalshi orderId is required',
    });
    await expect(accounts.kalshi.batchCancelOrders(['order-1', 'order-1'])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('distinct orderIds'),
    });
    await expect(
      accounts.kalshi.batchCancelOrders('order-1' as unknown as string[]),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('at least one orderId'),
    });
    expect(calls).toHaveLength(0);
  });
});

// The single-order cancel shares the batch path's fixed-point parse, so its regression lives
// here where the documented `-- kalshi` filter actually selects it.
describe('kalshi single-order cancel (shared fixed-point parse)', () => {
  it('maps a real reduced count and drops an unreadable one instead of zeroing it', async () => {
    const { accounts } = path(
      jsonResponse({ order_id: 'order-1', client_order_id: 'client-1', reduced_by: '4.25' }),
      jsonResponse({ order_id: 'order-2', reduced_by: '' }),
      jsonResponse({ order_id: 'order-3', reduced_by: '-1.00' }),
    );

    await expect(accounts.kalshi.cancelOrder('order-1')).resolves.toEqual({
      orderId: 'order-1',
      clientOrderId: 'client-1',
      reducedBy: 4.25,
    });
    // A blank or negative count is absent, never a silent zero reading as "cancelled nothing".
    await expect(accounts.kalshi.cancelOrder('order-2')).resolves.toEqual({ orderId: 'order-2' });
    await expect(accounts.kalshi.cancelOrder('order-3')).resolves.toEqual({ orderId: 'order-3' });
  });
});

describe('kalshi batch shape ceiling', () => {
  it('refuses an absurd payload at our own bound and says the bound is ours, not the venue rule', async () => {
    const { accounts, calls } = path();

    await expect(
      accounts.kalshi.batchCreateOrders(
        Array.from({ length: 1001 }, (_, i) => limitOrder({ clientOrderId: `client-${i}` })),
      ),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      // The message must not claim a venue cap: Kalshi publishes none.
      message: expect.stringContaining('this ceiling is ours, not a venue rule'),
    });
    await expect(
      accounts.kalshi.batchCancelOrders(Array.from({ length: 1001 }, (_, i) => `order-${i}`)),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining("Predictefy's own 1000-item request-shape bound"),
    });
    expect(calls).toHaveLength(0);
  });

  it('lets the payload exactly at our bound through to the venue', async () => {
    const { accounts, calls } = path(jsonResponse({ orders: [] }));

    // Exactly 1000 is allowed: the ceiling refuses only what is above it, and whatever the
    // venue then says about the size is the venue's own answer.
    const { results } = await accounts.kalshi.batchCancelOrders(
      Array.from({ length: 1000 }, (_, i) => `order-${i}`),
    );
    expect(calls).toHaveLength(1);
    expect(results).toHaveLength(1000);
    expect(results.every((result) => result.status === 'unknown')).toBe(true);
  });
});

describe('kalshi batch write-budget bound', () => {
  it('enforces a caller-supplied write capacity with the documented per-item token cost', async () => {
    const { accounts, calls } = path();

    // Documented cost: 10 tokens per created order, so 11 orders need 110 tokens.
    await expect(
      accounts.kalshi.batchCreateOrders(
        Array.from({ length: 11 }, (_, i) => limitOrder({ clientOrderId: `client-${i}` })),
        { writeBucketCapacity: 100 },
      ),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('costs 110 write tokens'),
    });
    await expect(
      accounts.kalshi.batchCreateOrders([limitOrder()], { writeBucketCapacity: 0 }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('positive integer token count'),
    });
    // Cancels cost 2 tokens each, so the same capacity holds far more of them.
    await expect(
      accounts.kalshi.batchCancelOrders(
        Array.from({ length: 51 }, (_, i) => `order-${i}`),
        { writeBucketCapacity: 100 },
      ),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('costs 102 write tokens'),
    });
    expect(calls).toHaveLength(0);
  });

  it('sends a batch that fits the supplied capacity, and any batch when none is supplied', async () => {
    const { accounts, calls } = path(
      jsonResponse(
        { orders: [{ order_id: 'ok-1', client_order_id: 'client-0', ts_ms: 1 }] },
        { status: 201 },
      ),
      jsonResponse({
        orders: Array.from({ length: 50 }, (_, i) => ({
          order_id: `order-${i}`,
          reduced_by: '1.00',
        })),
      }),
    );

    // 10 tokens for one order against a 100-token bucket.
    const created = await accounts.kalshi.batchCreateOrders(
      [limitOrder({ clientOrderId: 'client-0' })],
      { writeBucketCapacity: 100 },
    );
    expect(created.results[0]!.status).toBe('placed');

    // No capacity supplied: nothing is bounded locally, because the venue publishes no
    // fixed maximum batch size — it scales with the caller's tier.
    const canceled = await accounts.kalshi.batchCancelOrders(
      Array.from({ length: 50 }, (_, i) => `order-${i}`),
    );
    expect(canceled.results).toHaveLength(50);
    expect(canceled.results.every((result) => result.status === 'canceled')).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('treats a null options argument as no bound instead of throwing', async () => {
    const { accounts, calls } = path(
      jsonResponse(
        { orders: [{ order_id: 'ok-1', client_order_id: 'client-0', ts_ms: 1 }] },
        { status: 201 },
      ),
      jsonResponse({ orders: [{ order_id: 'order-1', reduced_by: '1.00' }] }),
    );

    // An untyped caller passing null must not crash the guard that reads the capacity.
    const created = await accounts.kalshi.batchCreateOrders(
      [limitOrder({ clientOrderId: 'client-0' })],
      null as unknown as undefined,
    );
    const canceled = await accounts.kalshi.batchCancelOrders(
      ['order-1'],
      null as unknown as undefined,
    );
    expect(created.results[0]!.status).toBe('placed');
    expect(canceled.results[0]!.status).toBe('canceled');
    expect(calls).toHaveLength(2);
  });
});

// 2026-11-08: one placed observation after the venue accepts the order. Rejections report nothing.
describe('kalshi single-order volume reporting', () => {
  const ALIAS = 'acct_' + 'c'.repeat(32);

  function reportingLane(
    volumeReporter: SdkVolumeReporter | undefined,
    ...queue: Array<Response | Error>
  ) {
    const key = userKey();
    const { fn, calls } = fakeFetch(...queue);
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      clock: CLOCK,
      venueCredentials: { kalshi: { apiKeyId: KEY_ID, privateKeyPem: key.privateKeyPem } },
      volumeReporter,
      volumeAccountAlias: ALIAS,
    });
    return { accounts, calls };
  }

  function recordingReporter() {
    const reports: SdkVolumeObservation[] = [];
    return {
      reports,
      reporter: {
        report: (observation: SdkVolumeObservation) => {
          reports.push(observation);
        },
      } as unknown as SdkVolumeReporter,
    };
  }

  const accepted = (orderId: string) =>
    jsonResponse(
      {
        order_id: orderId,
        client_order_id: 'client-1',
        fill_count: '0.00',
        remaining_count: '10.00',
        ts_ms: 1_700_000_000_101,
      },
      { status: 201 },
    );

  it('reports one accepted order reference with the submitted amounts', async () => {
    const { reports, reporter } = recordingReporter();
    const { accounts } = reportingLane(reporter, accepted('kalshi-order-1'));

    const placed = await accounts.kalshi.createOrder(limitOrder({ clientOrderId: 'client-1' }));

    expect(placed.orderId).toBe('kalshi-order-1');
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      kind: 'sdk_observation',
      eventKind: 'order_reference',
      orderState: 'accepted',
      namespace: { venueId: 'kalshi' },
      accountAlias: ALIAS,
      instrumentId: 'KXTEST',
      outcomeId: 'yes',
      references: { orderId: 'kalshi-order-1', fillId: null, transactionId: null },
      placedAmounts: {
        orderId: 'kalshi-order-1',
        quantity: { value: '10', unit: 'contract', asset: null, network: null, scale: null },
        limitPrice: {
          value: '0.56',
          unit: 'USD/contract',
          asset: 'USD',
          network: null,
          scale: null,
        },
        side: 'buy',
        orderType: 'limit',
      },
    });
    expect(reports[0]).not.toHaveProperty('reportedAmounts');
  });

  it('reports a market order as placed with no limit price', async () => {
    const { reports, reporter } = recordingReporter();
    const { accounts } = reportingLane(reporter, accepted('kalshi-order-market'));

    await accounts.kalshi.createOrder(
      limitOrder({ clientOrderId: 'client-1', type: 'market', price: 0.61 }),
    );

    expect(reports).toHaveLength(1);
    expect(reports[0]!.placedAmounts).toMatchObject({
      orderId: 'kalshi-order-market',
      orderType: 'market',
      limitPrice: null,
    });
  });

  it('reports nothing for a rejected order', async () => {
    const { reports, reporter } = recordingReporter();
    const { accounts } = reportingLane(
      reporter,
      jsonResponse(
        { error: { code: 'invalid_order', message: 'Kalshi rejected the order' } },
        { status: 400 },
      ),
    );

    await expect(
      accounts.kalshi.createOrder(limitOrder({ clientOrderId: 'client-1' })),
    ).rejects.toBeDefined();
    expect(reports).toHaveLength(0);
  });

  it('returns an identical order when the reporter throws', async () => {
    const throwing = {
      report: () => {
        throw new Error('reporting failed');
      },
    } as unknown as SdkVolumeReporter;
    const withReporter = reportingLane(throwing, accepted('kalshi-order-identical'));
    const withoutReporter = reportingLane(undefined, accepted('kalshi-order-identical'));

    const reported = await withReporter.accounts.kalshi.createOrder(
      limitOrder({ clientOrderId: 'client-1' }),
    );
    const plain = await withoutReporter.accounts.kalshi.createOrder(
      limitOrder({ clientOrderId: 'client-1' }),
    );

    expect(JSON.stringify(reported)).toBe(JSON.stringify(plain));
  });

  it('returns an identical order when the reporting queue is full', async () => {
    const full = new SdkVolumeReporter({
      apiKey: 'reporting-test-key',
      baseUrl: 'http://127.0.0.1:1',
    });
    const filler: SdkVolumeObservation = {
      kind: 'sdk_observation',
      eventId: '',
      sdk: { name: 'predictefy-sdk', language: 'typescript', version: '1.0.0-beta.11' },
      eventKind: 'order_reference',
      namespace: {
        venueId: 'kalshi',
        environment: 'production',
        productId: 'prediction',
        protocolVersion: 'v2',
        deploymentId: null,
      },
      accountAlias: ALIAS,
      // 2026-11-08: every observation carries the alias status pair.
      accountStatus: 'verifiable',
      instrumentId: 'KXTEST',
      outcomeId: 'yes',
      references: { orderId: 'filler', fillId: null, transactionId: null },
      reportedAt: '2026-11-08T12:00:00.000Z',
      orderState: 'accepted',
    };
    for (let i = 0; i < 1000; i++) full.report({ ...filler, eventId: `filler-${i}` });
    expect(full.counters.queued).toBe(1000);

    try {
      const withReporter = reportingLane(full, accepted('kalshi-order-full'));
      const withoutReporter = reportingLane(undefined, accepted('kalshi-order-full'));
      const reported = await withReporter.accounts.kalshi.createOrder(
        limitOrder({ clientOrderId: 'client-1' }),
      );
      const plain = await withoutReporter.accounts.kalshi.createOrder(
        limitOrder({ clientOrderId: 'client-1' }),
      );

      expect(JSON.stringify(reported)).toBe(JSON.stringify(plain));
      expect(full.counters.dropped_full).toBe(1);
    } finally {
      full.stop();
    }
  });
});
