// rest-ws-account-resilience.test.ts: safety rules for the core client and the account readers.
// A Smarkets login never follows a redirect, a revoked Smarkets session is replaced, a snapshot
// never reports one page as the whole count, a watcher matches the lower-case venue and feed
// names the stream server echoes, and a body cut off mid-read is a network failure.
import { afterEach, describe, expect, it } from '@jest/globals';
import { generateKeyPairSync } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpClient } from '../src/http.js';
import { NetworkError, Predictefy, createVenueAccountsClient } from '../src/index.js';
import type { WebSocketCtor } from '../src/types.js';
import { apiError, fakeFetch, jsonResponse } from './helpers.js';

const SMARKETS = { email: 'owner@example.test', password: 'local-only-password' };
const KALSHI = {
  apiKeyId: 'kalshi-local-key',
  privateKeyPem: generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString(),
};

const session = (token: string): Response =>
  jsonResponse({ factor: 'complete', token, stop: null }, { status: 201 });

describe('Smarkets account session', () => {
  it('refuses redirects on the password login and on session reads', async () => {
    const { fn } = fakeFetch(session('t1'), jsonResponse({ orders: [] }));
    const redirects: unknown[] = [];
    const { smarkets } = createVenueAccountsClient({
      fetchImpl: (input, init) => {
        redirects.push(init?.redirect);
        return fn(input, init);
      },
      venueCredentials: { smarkets: SMARKETS },
    });

    await smarkets.fetchOpenOrders();

    expect(redirects).toEqual(['error', 'error']);
  });

  it('signs in again after the venue rejects the cached session', async () => {
    const { fn, calls } = fakeFetch(
      session('t1'),
      jsonResponse({ error_type: 'AUTHENTICATION_REQUIRED' }, { status: 401 }),
      session('t2'),
      jsonResponse({ orders: [] }),
    );
    const { smarkets } = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { smarkets: SMARKETS },
    });

    await expect(smarkets.fetchOpenOrders()).rejects.toMatchObject({ status: 401 });
    await expect(smarkets.fetchOpenOrders()).resolves.toEqual({ orders: [] });

    expect(calls.map((call) => call.headers.Authorization)).toEqual([
      undefined,
      'Session-Token t1',
      undefined,
      'Session-Token t2',
    ]);
  });

  it('does not let a delayed 401 on an old token clear a newer refreshed session', async () => {
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const read1Resp = deferred<Response>();
    const read2Resp = deferred<Response>();
    const read2Started = deferred<void>();
    const deleteResp = deferred<Response>();
    const deleteStarted = deferred<void>();
    const seen: Array<{ method: string; path: string; auth: string | undefined }> = [];

    const cancelledOrder = {
      id: 'ord-1',
      market_id: 'mkt-1',
      contract_id: 'ctr-1',
      side: 'buy',
      state: 'cancelled',
      type: 'good_til_halted',
      price: 5000,
      quantity: 100_000,
      quantity_filled: 0,
      quantity_unfilled: 0,
      created_datetime: '2026-12-25T00:00:00Z',
    };

    let loginCount = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ method, path: url.pathname, auth: headers.Authorization });

      if (url.pathname === '/v3/sessions/') {
        loginCount += 1;
        return session(`t${loginCount}`);
      }
      if (
        method === 'GET' &&
        url.pathname === '/v3/orders/' &&
        headers.Authorization === 'Session-Token t1'
      ) {
        return read1Resp.promise;
      }
      if (method === 'GET' && url.pathname === '/v3/accounts/') {
        read2Started.resolve();
        return read2Resp.promise;
      }
      if (method === 'DELETE' && url.pathname === '/v3/orders/ord-1/') {
        deleteStarted.resolve();
        return deleteResp.promise;
      }
      if (
        method === 'GET' &&
        url.pathname === '/v3/orders/' &&
        url.searchParams.get('id') === 'ord-1'
      ) {
        return jsonResponse({ orders: [cancelledOrder] });
      }
      if (method === 'GET' && url.pathname === '/v3/orders/') {
        return jsonResponse({ orders: [] });
      }
      throw new Error(`Unexpected request: ${method} ${url.pathname}${url.search}`);
    };

    const { smarkets } = createVenueAccountsClient({
      fetchImpl,
      venueCredentials: { smarkets: SMARKETS },
    });

    // Start two concurrent reads that both share session token t1.
    const read1 = smarkets.fetchOpenOrders();
    const read2 = smarkets.fetchBalance();
    await read2Started.promise;

    // First read fails with 401 and invalidates t1.
    read1Resp.resolve(jsonResponse({ error_type: 'AUTHENTICATION_REQUIRED' }, { status: 401 }));
    await expect(read1).rejects.toMatchObject({ status: 401 });

    // An overlapping cancelOrder refreshes the session to t2 and sends DELETE.
    const cancelPromise = smarkets.cancelOrder('ord-1');
    await deleteStarted.promise;

    // The delayed second read (which used t1) now returns 401 and must NOT clear t2.
    read2Resp.resolve(jsonResponse({ error_type: 'AUTHENTICATION_REQUIRED' }, { status: 401 }));
    await expect(read2).rejects.toMatchObject({ status: 401 });

    // cancelOrder readback and a follow-up read both succeed using t2 with no third login.
    deleteResp.resolve(jsonResponse({}));
    await expect(cancelPromise).resolves.toMatchObject({ id: 'ord-1' });
    await expect(smarkets.fetchOpenOrders()).resolves.toEqual({ orders: [] });

    expect(seen).toEqual([
      { method: 'POST', path: '/v3/sessions/', auth: undefined },
      { method: 'GET', path: '/v3/orders/', auth: 'Session-Token t1' },
      { method: 'GET', path: '/v3/accounts/', auth: 'Session-Token t1' },
      { method: 'POST', path: '/v3/sessions/', auth: undefined },
      { method: 'DELETE', path: '/v3/orders/ord-1/', auth: 'Session-Token t2' },
      { method: 'GET', path: '/v3/orders/', auth: 'Session-Token t2' },
      { method: 'GET', path: '/v3/orders/', auth: 'Session-Token t2' },
    ]);
  });
});

describe('account facade', () => {
  it('reports a null snapshot count while the venue still has more pages', async () => {
    const fill = { fill_id: 'f1', market_ticker: 'KXTEST', count_fp: '1.00' };
    const { fn } = fakeFetch(
      jsonResponse({ balance: 500 }),
      jsonResponse({ market_positions: [], event_positions: [], cursor: '' }),
      jsonResponse({ orders: [], cursor: '' }),
      jsonResponse({ fills: [fill], cursor: 'more-fills' }),
    );
    const sdk = new Predictefy({ venueFetch: fn, venueCredentials: { kalshi: KALSHI } });

    const snapshot = await sdk.account.fetchSnapshot({ venue: 'kalshi', accountId: 'owner' });

    expect(snapshot.fills.data).toHaveLength(1);
    expect(snapshot.fills.totalCount).toBeNull();
    expect(snapshot.openOrders.totalCount).toBe(0);
    expect(snapshot.balances.totalCount).toBe(1);
  });

  it('keeps the server request id when it adds the credential hint', async () => {
    const { fn } = fakeFetch(
      apiError(501, 'ACCOUNTS_UNSUPPORTED', 'owner only', { requestId: 'req_42' }),
    );
    const sdk = new Predictefy({ apiKey: 'pk_test', baseUrl: 'https://api.test', fetch: fn });

    await expect(sdk.account.fetchFills({ venue: 'kalshi', accountId: 'x' })).rejects.toMatchObject(
      { requestId: 'req_42', message: expect.stringContaining('venueCredentials.kalshi') },
    );
  });
});

/** Fires 'open' as soon as it is listened for, records sent frames and replays server frames. */
class FakeWebSocket {
  static last: FakeWebSocket;
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly listeners: Array<(event: { data: string }) => void> = [];

  constructor(readonly url: string) {
    FakeWebSocket.last = this;
  }
  addEventListener(type: string, listener: (event?: { data?: unknown }) => void): void {
    if (type === 'open') listener();
    if (type === 'message') this.listeners.push(listener);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {}
  emit(frame: unknown): void {
    for (const listener of this.listeners) listener({ data: JSON.stringify(frame) });
  }
}

describe('stream watchers with a mixed-case venue or feed', () => {
  // The server lower-cases both names and echoes them that way on every frame.
  const client = () =>
    new Predictefy({ apiKey: 'pk', webSocket: FakeWebSocket as unknown as WebSocketCtor });
  const book = { type: 'update', venue: 'polymarket', marketId: 'M', data: { bids: [], asks: [] } };

  it.each<[string, (sdk: Predictefy, hit: () => void) => () => void, Record<string, unknown>]>([
    [
      'watchOrderBook',
      (sdk, hit) => sdk.watchOrderBook({ venue: 'Polymarket', marketId: 'M' }, hit),
      book,
    ],
    [
      'watchOrderBooks',
      (sdk, hit) => sdk.watchOrderBooks({ venue: 'Polymarket', marketIds: ['M'] }, hit),
      book,
    ],
    [
      'watchAllOrderBooks',
      (sdk, hit) => sdk.watchAllOrderBooks({ venue: 'Polymarket' }, hit),
      book,
    ],
    [
      'watchTrades',
      (sdk, hit) => sdk.watchTrades({ venue: 'SXBet', marketId: 'M' }, hit),
      { type: 'trade', venue: 'sxbet', marketId: 'M', data: { id: 't' } },
    ],
    [
      'watchPrices',
      (sdk, hit) => sdk.watchPrices({ venue: 'Rain', marketId: 'M', marketAddress: '0xA' }, hit),
      { type: 'price', venue: 'rain', marketId: 'M', marketAddress: '0xA', data: { prices: [] } },
    ],
    [
      'watchFeedTicker',
      (sdk, hit) => sdk.watchFeedTicker({ feed: 'Binance', symbol: 'BTC/USDT' } as never, hit),
      { type: 'feedTicker', feed: 'binance', symbol: 'BTC/USDT', data: { last: 1 } },
    ],
  ])('%s delivers frames', (_name, watch, frame) => {
    let hits = 0;
    const close = watch(client(), () => {
      hits += 1;
    });
    FakeWebSocket.last.emit(frame);
    // Market ids and symbols are venue-native, so their case still has to match exactly.
    FakeWebSocket.last.emit({ ...frame, marketId: 'm', symbol: 'btc/usdt' });
    close();

    expect(hits).toBe(_name === 'watchAllOrderBooks' ? 2 : 1);
  });
});

describe('a response body cut off mid-read', () => {
  const servers: Server[] = [];
  afterEach(() => servers.splice(0).forEach((server) => server.close()));

  /** A client on a real loopback server, so undici raises its own error. */
  async function clientFor(answer: (res: ServerResponse) => void): Promise<HttpClient> {
    const server = createServer((_req, res) => answer(res));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return new HttpClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: 'pk_secret' });
  }

  const cutOff = (res: ServerResponse): void => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '5000' });
    res.write('{"success":true,"data":[');
    setTimeout(() => res.destroy(), 20);
  };

  it('is a retryable NETWORK_ERROR on a read', async () => {
    const http = await clientFor(cutOff);
    const error = await http.request('GET', '/x').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error).toMatchObject({ code: 'NETWORK_ERROR', status: 0, retryable: true });
  });

  it('is never retryable on a write, because the server already accepted it', async () => {
    const http = await clientFor(cutOff);
    await expect(http.request('POST', '/x', { body: {} })).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      retryable: false,
    });
  });

  it('leaves a complete body that is not JSON as INVALID_RESPONSE', async () => {
    const http = await clientFor((res) => res.end('<html>proxy page</html>'));
    await expect(http.request('GET', '/x')).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
      retryable: false,
    });
  });
});
