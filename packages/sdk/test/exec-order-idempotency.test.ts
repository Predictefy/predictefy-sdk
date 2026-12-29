// Money-path rules for hosted order writes: a lost response is reported as an unknown outcome, a
// call without a caller key never invites a retry, and one caller key makes at most one execution.
import { createHash, webcrypto } from 'node:crypto';
import { describe, expect, it, jest } from '@jest/globals';
import {
  ExecutionOutcomeUnknownError,
  NetworkError,
  PlatformUnavailableError,
  Predictefy,
  PredictefyError,
  RateLimitedError,
  ValidationError,
} from '../src/index.js';
import { apiError, fakeFetch, ok, parseUrl } from './helpers.js';

const EXECUTION_ID = '11111111-1111-1111-1111-111111111111';
const BUILT = {
  executionId: EXECUTION_ID,
  venue: 'polymarket',
  intent: 'order',
  status: 'built',
  unsigned: { order: { maker: '0xabc' } },
  submittedArtifact: null,
  venueRef: null,
  notionalUsd: 40,
  feeEstimate: null,
  error: null,
};
const ORDER = { venue: 'polymarket', order: { maker: '0xabc' } };
const sign = async (): Promise<unknown> => ({ signature: '0xsig' });
const dropped = (): Error => new TypeError('fetch failed');
const caught = (error: unknown): unknown => error;

function exec(fn: typeof fetch) {
  return new Predictefy({
    apiKey: 'pk_test_exec_123',
    baseUrl: 'https://reads.example.test',
    execBaseUrl: 'https://exec.example.test',
    fetch: fn,
  }).exec;
}

/** A service that stores one execution per Idempotency-Key and relays only a `built` row, like the
 *  hosted routes. `lose` drops the response of the named steps once, AFTER they took effect. */
function statefulService(...lose: Array<'build' | 'submit'>) {
  const byKey = new Map<string, { executionId: string; status: string }>();
  const buildKeys: string[] = [];
  let relays = 0;
  const fn: typeof fetch = async (input, init) => {
    const step = String(input).endsWith('/orders/build') ? 'build' : 'submit';
    let row: { executionId: string; status: string } | undefined;
    if (step === 'build') {
      const key = (init!.headers as Record<string, string>)['idempotency-key']!;
      buildKeys.push(key);
      row = byKey.get(key) ?? { executionId: `exec-${byKey.size + 1}`, status: 'built' };
      byKey.set(key, row);
    } else {
      const { executionId } = JSON.parse(String(init!.body)) as { executionId: string };
      row = [...byKey.values()].find((entry) => entry.executionId === executionId)!;
      if (row.status === 'built') {
        relays += 1;
        row.status = 'acked';
      }
    }
    if (lose[0] === step) {
      lose.shift();
      throw dropped();
    }
    return ok({ ...BUILT, ...row });
  };
  return { fn, buildKeys, executions: byKey, relays: () => relays };
}

describe('a lost response on an order write', () => {
  it('createOrder without a key names the execution and the generated key', async () => {
    const { fn, calls } = fakeFetch(ok(BUILT), dropped());
    const error = await exec(fn).createOrder(ORDER, sign).catch(caught);
    const [buildKey, submitKey] = calls.map((call) => call.headers['idempotency-key']);
    expect(submitKey).toBe(buildKey);
    expect(error).toBeInstanceOf(ExecutionOutcomeUnknownError);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error).toMatchObject({
      code: 'EXECUTION_OUTCOME_UNKNOWN',
      retryable: false,
      outcomeUnknown: true,
      executionId: EXECUTION_ID,
      idempotencyKey: buildKey,
      exchange: 'polymarket',
      message: expect.stringContaining(EXECUTION_ID),
    });
  });

  it('createOrder with a key stays retryable, because the same call replays', async () => {
    const { fn } = fakeFetch(ok(BUILT), dropped());
    await expect(
      exec(fn).createOrder({ ...ORDER, idempotencyKey: 'bet-1' }, sign),
    ).rejects.toMatchObject({
      code: 'EXECUTION_OUTCOME_UNKNOWN',
      retryable: true,
      executionId: EXECUTION_ID,
      idempotencyKey: 'bet-1',
    });
  });

  const writes: Array<[string, string | null, (api: ReturnType<typeof exec>) => Promise<unknown>]> =
    [
      ['buildOrder', null, (api) => api.buildOrder(ORDER)],
      ['createOrder', null, (api) => api.createOrder(ORDER, sign)],
      [
        'submitOrder',
        'exec-9',
        (api) => api.submitOrder({ venue: 'polymarket', executionId: 'exec-9' }),
      ],
      [
        'cancelOrder',
        'exec-9',
        (api) => api.cancelOrder({ venue: 'polymarket', executionId: 'exec-9' }, sign),
      ],
      [
        'modifyOrder',
        'exec-9',
        (api) => api.modifyOrder({ venue: 'hyperliquid', executionId: 'exec-9', price: 0.5 }, sign),
      ],
      [
        'buildBatchCancel',
        null,
        (api) => api.buildBatchCancel({ venue: 'polymarket', executionIds: ['exec-9'] }),
      ],
    ];

  it.each(writes)('%s without a key is never retryable', async (_name, executionId, write) => {
    const { fn, calls } = fakeFetch(dropped());
    const error = await write(exec(fn)).catch(caught);
    expect(calls).toHaveLength(1);
    expect(error).toMatchObject({
      code: 'EXECUTION_OUTCOME_UNKNOWN',
      retryable: false,
      executionId,
      idempotencyKey: calls[0]!.headers['idempotency-key'],
    });
  });

  it.each([
    ['a gateway 502 page', () => new Response('<html>', { status: 502 })],
    ['a gateway 503 page', () => new Response('<html>', { status: 503 })],
    ['a 503 without a code', () => apiError(503, undefined as never, 'unavailable')],
    ['a gateway 504 page', () => new Response('<html>', { status: 504 })],
    ['an unreadable 200', () => new Response('<html>', { status: 200 })],
  ])('treats %s on submit as an unknown outcome', async (_label, reply) => {
    const { fn } = fakeFetch(ok(BUILT), reply());
    await expect(exec(fn).createOrder(ORDER, sign)).rejects.toMatchObject({
      code: 'EXECUTION_OUTCOME_UNKNOWN',
      retryable: false,
      executionId: EXECUTION_ID,
    });
  });
});

describe('a server answer on an order write', () => {
  const relayFailed = () =>
    apiError(502, 'VENUE_RELAY_FAILED', 'relay failed', { retryable: true });

  it('keeps the server code but withdraws retryable when there is no caller key', async () => {
    const { fn } = fakeFetch(ok(BUILT), relayFailed());
    await expect(exec(fn).createOrder(ORDER, sign)).rejects.toMatchObject({
      status: 502,
      code: 'VENUE_RELAY_FAILED',
      retryable: false,
      requestId: 'sdk-test-request-id',
      message: expect.stringContaining(EXECUTION_ID),
    });
  });

  it('leaves the server answer alone when the caller supplied the key', async () => {
    const { fn } = fakeFetch(ok(BUILT), relayFailed());
    await expect(
      exec(fn).createOrder({ ...ORDER, idempotencyKey: 'bet-1' }, sign),
    ).rejects.toMatchObject({
      code: 'VENUE_RELAY_FAILED',
      message: 'relay failed',
      retryable: true,
    });
  });

  it.each([
    [425, 'TOO_EARLY', PredictefyError],
    [429, 'RATE_LIMITED', RateLimitedError],
    [503, 'EXEC_UNAVAILABLE', PlatformUnavailableError],
    [409, 'CONFLICT', PredictefyError],
  ])('a %i keeps its class and is retryable only with a caller key', async (status, code, type) => {
    const refusal = () => apiError(status, code, 'later', { retryable: true });
    const keyless = await exec(fakeFetch(refusal()).fn).buildOrder(ORDER).catch(caught);
    expect(keyless).toBeInstanceOf(type);
    expect(keyless).toMatchObject({ status, code, retryable: false });

    const keyed = await exec(fakeFetch(refusal()).fn)
      .buildOrder({ ...ORDER, idempotencyKey: 'bet-1' })
      .catch(caught);
    expect(keyed).toBeInstanceOf(type);
    expect(keyed).toMatchObject({ status, code, message: 'later', retryable: true });
  });

  it.each([425, 429])('a bare %i on a keyless submit is not retryable', async (status) => {
    const reply = new Response('', { status, headers: { 'retry-after': '2' } });
    const error = await exec(fakeFetch(ok(BUILT), reply).fn)
      .createOrder(ORDER, sign)
      .catch(caught);
    expect(error).toMatchObject({ code: `HTTP_${status}`, retryable: false });
    expect((error as Error).message).not.toContain('may still have taken effect');
    if (status === 429) expect(error).toMatchObject({ retryAfterMs: 2000 });
  });

  it('keeps the code of a bare 501, which is a refusal', async () => {
    const { fn } = fakeFetch(new Response('', { status: 501 }));
    await expect(exec(fn).buildOrder(ORDER)).rejects.toMatchObject({
      code: 'HTTP_501',
      retryable: false,
    });
  });

  const submit = { venue: 'polymarket', executionId: EXECUTION_ID, idempotencyKey: 'bet-1' };
  const halted = () =>
    new Response(JSON.stringify({ error: 'TRADING_HALTED', reason: 'maintenance', since: null }), {
      status: 503,
    });

  it.each([
    ['a bare 503', () => new Response('', { status: 503 })],
    ['EXEC_UNAVAILABLE, which can follow the relay', () => apiError(503, 'EXEC_UNAVAILABLE', 'x')],
    ['an unrecognized 503 code', () => apiError(503, 'SERVICE_UNAVAILABLE', 'x')],
  ])('reports %s on submit as unknown, with the key and execution', async (_label, reply) => {
    const error = await exec(fakeFetch(reply()).fn).submitOrder(submit).catch(caught);
    expect(error).toBeInstanceOf(ExecutionOutcomeUnknownError);
    expect(error).toMatchObject({
      status: 503,
      code: 'EXECUTION_OUTCOME_UNKNOWN',
      executionId: EXECUTION_ID,
      idempotencyKey: 'bet-1',
    });
  });

  it.each([true, false])(
    'keeps the retryable: %p a server sent with a 503 REQUEST_TIMEOUT',
    async (retryable) => {
      const reply = apiError(503, 'REQUEST_TIMEOUT', 'x', { retryable });
      const error = await exec(fakeFetch(reply).fn).submitOrder(submit).catch(caught);
      expect(error).toBeInstanceOf(ExecutionOutcomeUnknownError);
      expect(error).toMatchObject({ status: 503, idempotencyKey: 'bet-1', retryable });
    },
  );

  it.each([
    ['TRADING_HALTED', halted],
    ['VENUE_REGION_BLOCKED', () => apiError(503, 'VENUE_REGION_BLOCKED', 'x')],
    ['CALLER_VERIFICATION_BUSY', () => apiError(503, 'CALLER_VERIFICATION_BUSY', 'x')],
    ['RAIN_POOL_SAFETY_CHECK_FAILED', () => apiError(503, 'RAIN_POOL_SAFETY_CHECK_FAILED', 'x')],
  ])('keeps the 503 refusal %s, which proves nothing was forwarded', async (code, reply) => {
    for (const params of [submit, { ...submit, idempotencyKey: undefined }]) {
      const error = await exec(fakeFetch(reply()).fn).submitOrder(params).catch(caught);
      expect(error).toBeInstanceOf(PlatformUnavailableError);
      expect(error).toMatchObject({ status: 503, code });
      expect((error as Error).message).not.toContain('may still have taken effect');
    }
  });

  it('leaves a dry-run preview retryable, because it stores nothing', async () => {
    const { fn } = fakeFetch(dropped());
    await expect(exec(fn).buildOrder({ ...ORDER, dryRun: true })).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      retryable: true,
    });
  });
});

describe('retrying createOrder with one caller key', () => {
  it.each([[['submit']], [['build']], [['build', 'submit']]] as Array<[Array<'build' | 'submit'>]>)(
    'makes exactly one execution after losing %j',
    async (lost) => {
      const service = statefulService(...lost);
      const api = exec(service.fn);
      const order = { ...ORDER, idempotencyKey: 'bet-1' };
      for (let attempt = 0; attempt < lost.length; attempt++) {
        await expect(api.createOrder(order, sign)).rejects.toMatchObject({ retryable: true });
      }
      await expect(api.createOrder(order, sign)).resolves.toMatchObject({
        executionId: 'exec-1',
        status: 'acked',
      });
      // The exact caller key reaches every build: the server derives the venue order id from it.
      expect(new Set(service.buildKeys)).toEqual(new Set(['bet-1']));
      expect(service.executions.size).toBe(1);
      expect(service.relays()).toBe(1);
    },
  );

  it('recovers a keyless order with the key the error reported', async () => {
    const service = statefulService('submit');
    const api = exec(service.fn);
    const error = (await api
      .createOrder(ORDER, sign)
      .catch(caught)) as ExecutionOutcomeUnknownError;
    await api.createOrder({ ...ORDER, idempotencyKey: error.idempotencyKey }, sign);
    expect(service.executions.size).toBe(1);
    expect(service.relays()).toBe(1);
  });

  it('uses clientOrderId as the key when idempotencyKey is absent', async () => {
    const { fn, calls } = fakeFetch(ok(BUILT), ok({ ...BUILT, status: 'acked' }));
    await exec(fn).createOrder({ ...ORDER, clientOrderId: 'mine-1' }, sign);
    expect(calls.map((call) => call.headers['idempotency-key'])).toEqual(['mine-1', 'mine-1']);
    expect(JSON.parse(calls[0]!.body!)).toMatchObject({ clientOrderId: 'mine-1' });
  });

  it('ignores a blank clientOrderId', async () => {
    const { fn, calls } = fakeFetch(ok(BUILT));
    await exec(fn).buildOrder({ ...ORDER, clientOrderId: ' ' });
    expect(calls[0]!.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each(['', '   ', 'undefined', 'null', 7])(
    'refuses the key %p before any request',
    async (idempotencyKey) => {
      const { fn, calls } = fakeFetch();
      await expect(
        exec(fn).createOrder({ ...ORDER, idempotencyKey } as never, sign),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(calls).toHaveLength(0);
    },
  );
});

describe('a replayed execution that already progressed', () => {
  const params = { venue: 'polymarket', executionId: 'exec-9', idempotencyKey: 'bet-1' };

  it.each(['submitted', 'acked', 'filled', 'canceled', 'failed'])(
    'is returned without signing or submitting when it is %s',
    async (status) => {
      const signer = jest.fn(sign);
      const confirm = jest.fn(async ({ digest }: { digest: string }) => digest);
      const signTypedData = jest.fn(async () => '0xsig');
      const clob = { ...ORDER, owner: '0xabc', isBuy: true, idempotencyKey: 'bet-1' };
      const flows: Array<[string, string, (api: ReturnType<typeof exec>) => Promise<unknown>]> = [
        [
          'order',
          'polymarket',
          (api) => api.buildSignSubmit(clob as never, { signTypedData } as never, confirm as never),
        ],
        ['cancel', 'polymarket', (api) => api.cancelOrder(params, signer)],
        [
          'modify',
          'hyperliquid',
          (api) => api.modifyOrder({ ...params, venue: 'hyperliquid', price: 0.5 }, signer),
        ],
      ];
      for (const [intent, venue, flow] of flows) {
        const { fn, calls } = fakeFetch(ok({ ...BUILT, intent, venue, status }));
        await expect(flow(exec(fn))).resolves.toMatchObject({ executionId: EXECUTION_ID, status });
        expect(calls).toHaveLength(1);
      }
      expect(signer).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(signTypedData).not.toHaveBeenCalled();
    },
  );
});

/** HTTP 200 payloads that do not prove an execution exists, so no write may be reported as done. */
const malformed = (intent: string, venue: string): Array<[string, unknown]> => {
  const good = { ...BUILT, intent, venue };
  return [
    ['a built execution of another venue', { ...good, venue: 'gemini' }],
    ['an acked execution of another venue', { ...good, venue: 'gemini', status: 'acked' }],
    ['a venue in another case', { ...good, venue: venue.toUpperCase() }],
    ['no venue', { ...good, venue: undefined }],
    ['a sparse venue', { ...good, venue: new Array(1) }],
    ['an empty object', {}],
    ['null', null],
    ['a sparse array', new Array(1)],
    ['no executionId', { ...good, executionId: undefined, status: 'acked' }],
    ['a blank executionId', { ...good, executionId: '  ', status: 'acked' }],
    ['a numeric executionId', { ...good, executionId: 7, status: 'acked' }],
    ['another intent', { ...good, intent: 'redeem', status: 'acked' }],
    ['a built order of another intent', { ...good, intent: 'order' }],
    ['no status', { ...good, status: undefined }],
    ['an unrecognized status', { ...good, status: 'done' }],
    ['an inherited status name', { ...good, status: 'constructor' }],
  ];
};

type SignedFlow = (api: ReturnType<typeof exec>, signer: typeof sign) => Promise<unknown>;
const signedFlows: Array<[string, string, string, SignedFlow]> = [
  [
    'cancelOrder',
    'cancel',
    'polymarket',
    (api, signer) => api.cancelOrder({ venue: 'polymarket', executionId: 'exec-9' }, signer),
  ],
  [
    'modifyOrder',
    'modify',
    'hyperliquid',
    (api, signer) =>
      api.modifyOrder({ venue: 'hyperliquid', executionId: 'exec-9', price: 0.5 }, signer),
  ],
];

describe.each(signedFlows)('%s with a malformed HTTP 200', (name, intent, venue, run) => {
  it.each(malformed(intent, venue))('throws on %s and signs nothing', async (_label, payload) => {
    const signer = jest.fn(sign);
    const { fn, calls } = fakeFetch(ok(payload));
    await expect(run(exec(fn), signer)).rejects.toMatchObject({
      code: 'INVALID_EXECUTION_BUILD',
      retryable: false,
      message: expect.stringContaining(name),
    });
    expect(calls).toHaveLength(1);
    expect(signer).not.toHaveBeenCalled();
  });
});

describe('cancel sweeps', () => {
  const open = {
    ...BUILT,
    venue: 'limitless',
    status: 'acked',
    venueRef: 'ref-1',
    unsigned: { marketSlug: 'm', owner: '0xabc' },
  };
  const BATCH = { ...BUILT, venue: 'limitless', intent: 'cancel', executionId: 'batch-1' };
  type Api = ReturnType<typeof exec>;
  const sweeps: Array<[string, (api: Api) => Promise<unknown>]> = [
    ['cancelAllOrders', (api) => api.cancelAllOrders({ venue: 'limitless', marketSlug: 'm' })],
    ['cancelOpenOrders', (api) => api.cancelOpenOrders({ venue: 'limitless', submit: {} })],
    [
      'cancelOpenOrders with a caller key',
      (api) => api.cancelOpenOrders({ venue: 'limitless', submit: {}, idempotencyKey: 'sweep-1' }),
    ],
    [
      'cancelOrdersByMarket with a caller key',
      (api) =>
        api.cancelOrdersByMarket({
          ...{ venue: 'limitless', marketId: '42', submit: {} },
          idempotencyKey: 'sweep-1',
        }),
    ],
  ];

  describe.each(sweeps)('%s', (_name, sweep) => {
    const page = () => ok([{ ...open, marketId: '42' }]);

    // Repeating a sweep reads the open orders again, so it could cancel an order placed since.
    it.each([
      ['a lost build', 2, null, () => [dropped()]],
      ['a lost submit', 3, 'batch-1', () => [ok(BATCH), dropped()]],
      [
        'an unproven 503 on submit',
        3,
        'batch-1',
        () => [ok(BATCH), apiError(503, 'EXEC_UNAVAILABLE', 'x', { retryable: true })],
      ],
    ] as Array<[string, number, string | null, () => Array<Response | Error>]>)(
      'is not retryable after %s',
      async (_label, requests, executionId, replies) => {
        const { fn, calls } = fakeFetch(page(), ...replies());
        const error = await sweep(exec(fn)).catch(caught);
        expect(calls).toHaveLength(requests);
        expect(error).toBeInstanceOf(ExecutionOutcomeUnknownError);
        expect(error).toMatchObject({
          retryable: false,
          executionId,
          idempotencyKey: calls.at(-1)!.headers['idempotency-key'],
          message: expect.stringContaining('Do not repeat this sweep'),
        });
        expect((error as Error).message).not.toContain('repeat the call with idempotencyKey');
      },
    );

    it('is not retryable after a refusal the server marks retryable', async () => {
      const refusal = apiError(425, 'TOO_EARLY', 'later', { retryable: true });
      const error = await sweep(exec(fakeFetch(page(), refusal).fn)).catch(caught);
      expect(error).toMatchObject({ code: 'TOO_EARLY', retryable: false });
    });

    it('is not retryable when reading the next page fails after a cancel', async () => {
      const first = ok([{ ...open, marketId: '42' }], { nextCursor: 'c2' });
      const done = ok({ ...BATCH, status: 'canceled' });
      // The transport retries a failed GET twice (3 total attempts).
      const { fn, calls } = fakeFetch(first, ok(BATCH), done, dropped(), dropped(), dropped());
      const error = await sweep(exec(fn)).catch(caught);
      expect(calls).toHaveLength(6);
      expect(error).toMatchObject({
        code: 'NETWORK_ERROR',
        retryable: false,
        message: expect.stringContaining('Do not repeat this sweep'),
      });
      expect((error as Error).message).toContain('fetch failed');
    });

    it('stays retryable when the first read fails, because nothing was canceled', async () => {
      const { fn, calls } = fakeFetch(dropped(), dropped(), dropped());
      await expect(sweep(exec(fn))).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
        retryable: true,
        message: expect.stringContaining('fetch failed'),
      });
      expect(calls).toHaveLength(3);
    });

    it('returns an acked batch replay without submitting it', async () => {
      const { fn, calls } = fakeFetch(page(), ok({ ...BATCH, status: 'acked' }));
      await sweep(exec(fn));
      expect(calls).toHaveLength(2);
    });

    it.each(malformed('cancel', 'limitless'))(
      'throws on %s and submits nothing',
      async (_l, bad) => {
        const { fn, calls } = fakeFetch(page(), ok(bad));
        await expect(sweep(exec(fn))).rejects.toMatchObject({
          code: 'INVALID_EXECUTION_BUILD',
          retryable: false,
        });
        expect(calls).toHaveLength(2);
      },
    );
  });

  describe.each([
    [
      'cancelOpenOrders',
      (api: Api, idempotencyKey: unknown) =>
        api.cancelOpenOrders({ venue: 'limitless', submit: {}, idempotencyKey } as never),
    ],
    [
      'cancelOrdersByMarket',
      (api: Api, idempotencyKey: unknown) =>
        api.cancelOrdersByMarket({
          venue: 'limitless',
          marketId: '42',
          submit: {},
          idempotencyKey,
        } as never),
    ],
    [
      'cancelAllOrders',
      (api: Api, idempotencyKey: unknown) =>
        api.cancelAllOrders({ venue: 'limitless', marketSlug: 'm', idempotencyKey } as never),
    ],
  ])('%s rejects an invalid idempotencyKey before fetching open orders', (_name, run) => {
    it.each(['', ' ', '   ', 'undefined', 'null', 7])(
      'refuses %p with zero fetch calls',
      async (badKey) => {
        const { fn, calls } = fakeFetch();
        await expect(run(exec(fn), badKey)).rejects.toMatchObject({
          code: 'INVALID_IDEMPOTENCY_KEY',
          retryable: false,
        });
        expect(calls).toHaveLength(0);
      },
    );
  });
});

describe('signer payload cannot override validated venue or executionId', () => {
  const hijackingSigner = async (): Promise<unknown> => ({
    executionId: 'B',
    venue: 'other',
    idempotencyKey: 'hijack-key',
    signature: '0xsig',
  });

  it.each([
    [
      'createOrder',
      'polymarket',
      'order',
      (api: ReturnType<typeof exec>) =>
        api.createOrder({ ...ORDER, idempotencyKey: 'bet-1' }, hijackingSigner),
    ],
    [
      'cancelOrder',
      'polymarket',
      'cancel',
      (api: ReturnType<typeof exec>) =>
        api.cancelOrder(
          { venue: 'polymarket', executionId: 'exec-9', idempotencyKey: 'cancel-1' },
          hijackingSigner,
        ),
    ],
    [
      'modifyOrder',
      'hyperliquid',
      'modify',
      (api: ReturnType<typeof exec>) =>
        api.modifyOrder(
          { venue: 'hyperliquid', executionId: 'exec-9', price: 0.5, idempotencyKey: 'modify-1' },
          hijackingSigner,
        ),
    ],
  ])(
    '%s pins built venue and executionId over signer output',
    async (_name, venue, intent, run) => {
      const built = { ...BUILT, venue, intent, executionId: EXECUTION_ID };
      const { fn, calls } = fakeFetch(ok(built), ok({ ...built, status: 'acked' }));
      await run(exec(fn));
      expect(calls).toHaveLength(2);
      const submitCall = calls[1]!;
      expect(parseUrl(submitCall.url).path).toBe(`/v1/exec/${venue}/orders/submit`);
      expect(JSON.parse(submitCall.body!)).toEqual({
        executionId: EXECUTION_ID,
        signature: '0xsig',
      });
      expect(submitCall.headers['idempotency-key']).toBe(calls[0]!.headers['idempotency-key']);
    },
  );
});

const { privateKey, publicKey } = (await webcrypto.subtle.generateKey({ name: 'Ed25519' }, false, [
  'sign',
  'verify',
])) as webcrypto.CryptoKeyPair;

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const signedText = (signature: string | undefined, text: string): Promise<boolean> =>
  webcrypto.subtle.verify(
    'Ed25519',
    publicKey,
    Buffer.from(signature ?? '', 'base64'),
    Buffer.from(text),
  );

describe('caller-signed cancels', () => {
  type Api = ReturnType<typeof exec>;
  type Key = { idempotencyKey?: string };
  type Headers = Record<string, string>;
  const ORDER_ID = '6ba7b811-9dad-41d1-80b4-00c04fd430c8';
  const novig = { venue: 'novig', keyId: '6ba7b810-9dad-41d1-80b4-00c04fd430c8', privateKey };
  const describeRequest = (venue: string, request: object) => ({
    ...{ venue, purpose: 'submit', intent: 'cancel', method: 'DELETE' },
    ...{ timestampUnit: 'milliseconds', timestampWindowMs: 60_000 },
    ...request,
  });

  // The signing requests the service returns: kalshi/official.ts and novig/lane.ts callerAuthRequest.
  const kalshiPath = `/trade-api/v2/portfolio/events/orders/${ORDER_ID}`;
  const kalshiAuth = describeRequest('kalshi', { path: `${kalshiPath}?market_ticker=KXTEST-26` });
  const novigAuth = describeRequest('novig', {
    path: `/v3/orders/${ORDER_ID}`,
    canonicalQuery: '',
    bodySha256: sha256(''),
  });
  const batchBody = { orderIds: [ORDER_ID, '6ba7b812-9dad-41d1-80b4-00c04fd430c8'] };
  const bodyString = JSON.stringify(batchBody);
  const novigBatchAuth = describeRequest('novig', {
    path: '/v3/orders/batch',
    canonicalQuery: '',
    body: batchBody,
    bodyString,
    bodySha256: sha256(bodyString),
  });

  const kalshiSigned = (headers: Headers) =>
    signedText(
      headers['KALSHI-ACCESS-SIGNATURE'],
      `${headers['KALSHI-ACCESS-TIMESTAMP']}DELETE${kalshiPath}`,
    );
  const novigSigned = (path: string, body: string) => (headers: Headers) =>
    signedText(
      headers['Novig-Signature'],
      ['NOVIG-V3', headers['Novig-Timestamp'], 'DELETE', path, '', sha256(body)].join('\n'),
    );

  interface CancelCase {
    venue: string;
    cancel: (api: Api, key: Key) => Promise<unknown>;
    /** The build request, then the signing request the service describes for it. */
    build: { path: string; body: unknown };
    auth: object;
    /** What the submit must carry: the exact JSON body and a signature over the venue request. */
    submitted: unknown;
    signed: (headers: Headers) => Promise<boolean>;
  }
  const cancels: Array<[string, CancelCase]> = [
    [
      'cancelKalshiCallerSigned',
      {
        venue: 'kalshi',
        cancel: (api, key) =>
          api.cancelKalshiCallerSigned({
            ...{ venue: 'kalshi', executionId: 'exec-9', apiKeyId: 'kid', privateKey },
            ...key,
          } as never),
        build: { path: '/v1/exec/kalshi/orders/exec-9/cancel', body: {} },
        auth: kalshiAuth,
        submitted: { executionId: EXECUTION_ID },
        signed: kalshiSigned,
      },
    ],
    [
      'cancelNovigCallerSigned',
      {
        venue: 'novig',
        cancel: (api, key) =>
          api.cancelNovigCallerSigned({ ...novig, executionId: 'exec-9', ...key } as never),
        build: { path: '/v1/exec/novig/orders/exec-9/cancel', body: {} },
        auth: novigAuth,
        submitted: { executionId: EXECUTION_ID },
        signed: novigSigned(`/v3/orders/${ORDER_ID}`, ''),
      },
    ],
    [
      'cancelNovigBatchCallerSigned',
      {
        venue: 'novig',
        cancel: (api, key) =>
          api.cancelNovigBatchCallerSigned({
            ...novig,
            executionIds: ['exec-9', 'exec-10'],
            ...key,
          } as never),
        build: {
          path: '/v1/exec/novig/orders/batch-cancel',
          body: { executionIds: ['exec-9', 'exec-10'] },
        },
        auth: novigBatchAuth,
        submitted: { executionId: EXECUTION_ID, bodyString },
        signed: novigSigned('/v3/orders/batch', bodyString),
      },
    ],
  ];

  describe.each(cancels)('%s', (_name, { venue, cancel, build, auth, submitted, signed }) => {
    const CANCEL = { ...BUILT, venue, intent: 'cancel' };

    it('signs the venue request the service described and submits its exact body', async () => {
      const { fn, calls } = fakeFetch(ok(CANCEL), ok(auth), ok({ ...CANCEL, status: 'acked' }));
      await expect(cancel(exec(fn), {})).resolves.toMatchObject({ status: 'acked' });
      const orders = `/v1/exec/${venue}/orders`;
      expect(calls.map(({ method, url }) => `${method} ${parseUrl(url).path}`)).toEqual([
        `POST ${build.path}`,
        `GET ${orders}/${EXECUTION_ID}/caller-auth-request`,
        `POST ${orders}/submit`,
      ]);
      expect(JSON.parse(calls[0]!.body!)).toEqual(build.body);
      expect(JSON.parse(calls[2]!.body!)).toEqual(submitted);
      expect(await signed(calls[2]!.headers)).toBe(true);
    });

    it.each([[{ idempotencyKey: 'cancel-1' }], [{}]] as Key[][])(
      'reports the build key when the submit response is lost (%j)',
      async (key) => {
        const { fn, calls } = fakeFetch(ok(CANCEL), ok(auth), dropped());
        const error = await cancel(exec(fn), key!).catch(caught);
        expect(calls).toHaveLength(3);
        const buildKey = calls[0]!.headers['idempotency-key'];
        if (key!.idempotencyKey) expect(buildKey).toBe('cancel-1');
        expect(calls[2]!.headers['idempotency-key']).toBe(buildKey);
        expect(error).toMatchObject({
          code: 'EXECUTION_OUTCOME_UNKNOWN',
          retryable: key!.idempotencyKey !== undefined,
          executionId: EXECUTION_ID,
          idempotencyKey: buildKey,
        });
      },
    );

    it('returns an acked replay without signing or submitting', async () => {
      const { fn, calls } = fakeFetch(ok({ ...CANCEL, status: 'acked' }));
      await expect(cancel(exec(fn), { idempotencyKey: 'cancel-1' })).resolves.toMatchObject({
        status: 'acked',
      });
      expect(calls).toHaveLength(1);
    });

    it.each(malformed('cancel', venue))(
      'throws on %s and submits nothing',
      async (_case, payload) => {
        const { fn, calls } = fakeFetch(ok(payload));
        await expect(cancel(exec(fn), { idempotencyKey: 'cancel-1' })).rejects.toMatchObject({
          code: 'INVALID_EXECUTION_BUILD',
          retryable: false,
        });
        expect(calls).toHaveLength(1);
      },
    );

    it('is not retryable without a key when the signing request cannot be read', async () => {
      const limited = () => apiError(503, 'EXEC_UNAVAILABLE', 'busy', { retryable: true });
      const { fn, calls } = fakeFetch(ok(CANCEL), limited(), limited(), limited());
      await expect(cancel(exec(fn), {})).rejects.toMatchObject({
        code: 'EXEC_UNAVAILABLE',
        retryable: false,
        message: expect.stringContaining(calls[0]?.headers['idempotency-key'] ?? ''),
      });
    });
  });
});
