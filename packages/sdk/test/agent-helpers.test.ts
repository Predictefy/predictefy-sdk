// agent-helpers.test.ts: the hosted execution default and the paper, bet and auth helpers.
// Every request uses the injected fetch fake, so there is no network.
import { inspect } from 'node:util';
import { describe, expect, it } from '@jest/globals';
import {
  DEFAULT_BASE_URL,
  NetworkError,
  PREDICTEFY_EXEC_BASE_URL,
  Predictefy,
  PredictefyError,
  ValidationError,
} from '../src/index.js';
import type { ExecOrderInput, PlacePaperOrderParams, PredictefyOptions } from '../src/index.js';
import { apiError, fakeFetch, ok, parseUrl } from './helpers.js';

const KEY = 'pk_test_agent_helpers';
const EXEC = 'https://exec.example.test';
const READS = 'https://reads.example.test';
const PREVIEW = { dryRun: true, venue: 'kalshi', intent: 'order', unsigned: {}, notionalUsd: 4 };

/** A named interface with no index signature: the shape callers write for their own orders. */
interface MyOrder {
  venue: string;
  ticker: string;
  price: number;
  idempotencyKey?: string;
}
const ORDER: MyOrder = { venue: 'kalshi', ticker: 'KX', price: 0.4 };

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return (error as PredictefyError).code;
  }
  return undefined;
}

describe('execBaseUrl default', () => {
  it.each<[string, PredictefyOptions]>([
    ['omitted', {}],
    ['undefined', { execBaseUrl: undefined }],
    ['hosted baseUrl with a trailing slash', { baseUrl: `${DEFAULT_BASE_URL}/` }],
  ])('uses the hosted execution service: %s', async (_name, options) => {
    const { fn, calls } = fakeFetch(ok([]));
    await new Predictefy({ apiKey: KEY, fetch: fn, ...options }).exec.execListVenues();
    expect(calls[0]!.url).toBe(`${PREDICTEFY_EXEC_BASE_URL}/v1/exec/venues`);
  });

  it.each<[string, PredictefyOptions]>([
    ['null opts out', { execBaseUrl: null }],
    ['empty string', { execBaseUrl: '' }],
    ['custom baseUrl', { baseUrl: READS }],
    ['lookalike baseUrl', { baseUrl: `${DEFAULT_BASE_URL}.example.test` }],
    ['blank baseUrl', { baseUrl: '' }],
  ])('keeps execution off: %s', (_name, options) => {
    const { fn, calls } = fakeFetch();
    const client = new Predictefy({ apiKey: KEY, fetch: fn, ...options });
    expect(codeOf(() => client.exec)).toBe('EXEC_BASE_URL_REQUIRED');
    expect(calls).toHaveLength(0);
  });

  it('honors an explicit origin beside a custom baseUrl', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    const client = new Predictefy({ apiKey: KEY, baseUrl: READS, execBaseUrl: EXEC, fetch: fn });
    await client.exec.execListVenues();
    expect(parseUrl(calls[0]!.url).origin).toBe(EXEC);
  });
});

describe('order input types', () => {
  it('accepts a named order interface in build, precheck, create and prepare', async () => {
    const { fn, calls } = fakeFetch(ok(PREVIEW), ok(PREVIEW), ok(PREVIEW), ok(PREVIEW));
    const client = new Predictefy({ apiKey: KEY, baseUrl: READS, execBaseUrl: EXEC, fetch: fn });
    const signer = () => Promise.reject(new Error('a preview must never reach the signer'));

    const built = await client.exec.buildOrder({ ...ORDER, dryRun: true });
    const isPreview: true = built.dryRun; // the preview overload still narrows
    expect(isPreview).toBe(true);
    await client.exec.precheckOrder(ORDER);
    await client.exec.createOrder({ ...ORDER, dryRun: true }, signer);
    await client.bet.prepare(ORDER);

    for (const call of calls) {
      expect(JSON.parse(call.body!)).toEqual({ ticker: 'KX', price: 0.4, dryRun: true });
    }
    // Compile-only: a named interface also reaches the persisted overloads without a cast.
    const persisted = () => [
      client.exec.buildOrder(ORDER).then((row) => row.executionId),
      client.exec.createOrder(ORDER, signer).then((row) => row.executionId),
    ];
    expect(persisted).toBeInstanceOf(Function);
    const input: ExecOrderInput = ORDER;
    expect(input.venue).toBe('kalshi');
  });
});

describe('client.bet.prepare', () => {
  it('always sends a dry run, even when untyped code asks for a real build', async () => {
    const { fn, calls } = fakeFetch(ok(PREVIEW));
    const client = new Predictefy({ apiKey: KEY, baseUrl: READS, execBaseUrl: EXEC, fetch: fn });
    const result = await client.bet.prepare({ ...ORDER, dryRun: false } as never);
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${EXEC}/v1/exec/kalshi/orders/build`);
    expect(JSON.parse(calls[0]!.body!).dryRun).toBe(true);
  });

  it('returns a refusal, throws a transport failure, and keeps parallel answers apart', async () => {
    const { fn } = fakeFetch(
      apiError(422, 'MARKET_CLOSED', 'closed'),
      ok(PREVIEW),
      new Error('socket hang up'),
    );
    const client = new Predictefy({ apiKey: KEY, baseUrl: READS, execBaseUrl: EXEC, fetch: fn });
    const [refused, accepted] = await Promise.all([
      client.bet.prepare(ORDER),
      client.bet.prepare(ORDER),
    ]);
    expect(refused).toMatchObject({ ok: false, refusal: { code: 'MARKET_CLOSED' } });
    expect(accepted.ok).toBe(true);
    await expect(client.bet.prepare(ORDER)).rejects.toBeInstanceOf(NetworkError);
  });

  it('constructs without an execution origin and rejects only when called', async () => {
    const { fn, calls } = fakeFetch();
    const client = new Predictefy({ apiKey: KEY, baseUrl: READS, fetch: fn });
    await expect(client.bet.prepare(ORDER)).rejects.toMatchObject({
      code: 'EXEC_BASE_URL_REQUIRED',
    });
    expect(calls).toHaveLength(0);
  });

  it('exposes no build, sign or submit helper', () => {
    const { bet } = new Predictefy({ apiKey: KEY });
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(bet)).sort()).toEqual([
      'constructor',
      'prepare',
    ]);
  });
});

describe('client.paper', () => {
  const place = {
    venue: 'kalshi',
    marketId: 'M',
    outcomeId: 'O',
    side: 'buy',
    price: 0.5,
    size: 1,
  };

  it('sends the same requests as the paper methods it names', async () => {
    const { fn, calls } = fakeFetch(...Array.from({ length: 9 }, () => ok([])));
    const { paper } = new Predictefy({ apiKey: KEY, baseUrl: READS, fetch: fn });
    await paper.account();
    await paper.reset({ initialCash: 50 });
    await paper.place({ ...place, idempotencyKey: 'mine-1' } as PlacePaperOrderParams);
    await paper.orders({ status: 'open' });
    await paper.order('a/b');
    await paper.cancel('a/b');
    await paper.fills({ limit: 2 });
    await paper.positions();
    await paper.portfolio();
    expect(calls.map((call) => `${call.method} ${call.url.slice(READS.length)}`)).toEqual([
      'GET /v1/paper/account',
      'POST /v1/paper/account/reset',
      'POST /v1/paper/orders',
      'GET /v1/paper/orders?status=open',
      'GET /v1/paper/orders/a%2Fb',
      'POST /v1/paper/orders/a%2Fb/cancel',
      'GET /v1/paper/fills?limit=2',
      'GET /v1/paper/positions',
      'GET /v1/paper/portfolio',
    ]);
    expect(JSON.parse(calls[1]!.body!)).toEqual({ initialCash: 50 });
    expect(calls[2]!.headers['idempotency-key']).toBe('mine-1');
  });

  it.each([undefined, null, '', '  ', 'undefined'])(
    'place refuses the idempotency key %p before any request',
    async (idempotencyKey) => {
      const { fn, calls } = fakeFetch();
      const { paper } = new Predictefy({ apiKey: KEY, baseUrl: READS, fetch: fn });
      await expect(paper.place({ ...place, idempotencyKey } as never)).rejects.toBeInstanceOf(
        ValidationError,
      );
      expect(calls).toHaveLength(0);
    },
  );
});

describe('client.auth.scopes', () => {
  it('reads the scopes of the calling key from the reads origin', async () => {
    const { fn, calls } = fakeFetch(ok({ scopes: ['read', 'trade'] }));
    const client = new Predictefy({ apiKey: KEY, baseUrl: READS, execBaseUrl: EXEC, fetch: fn });
    await expect(client.auth.scopes()).resolves.toEqual({ scopes: ['read', 'trade'] });
    expect(calls[0]).toMatchObject({ method: 'GET', url: `${READS}/v1/auth/scopes` });
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('keeps an unauthorized answer typed', async () => {
    const { fn } = fakeFetch(apiError(401, 'UNAUTHORIZED', 'bad key'));
    const client = new Predictefy({ apiKey: KEY, baseUrl: READS, fetch: fn });
    await expect(client.auth.scopes()).rejects.toMatchObject({ status: 401 });
  });
});

it('helpers keep the client serializable and the key private', () => {
  const client = new Predictefy({ apiKey: KEY });
  expect(JSON.parse(JSON.stringify(client))).toMatchObject({ auth: {}, bet: {}, paper: {} });
  expect(inspect(client, { depth: 10 })).not.toContain(KEY);
});
