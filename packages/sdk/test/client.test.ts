// watchFeedTicker — the hosted Data Feeds streaming helper. Zero network: an
// injected WebSocket fake fires 'open' synchronously and records sent frames. The
// helper authenticates over the SAFE first-frame handshake (never a ?apiKey= URL).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { describe, it, expect } from '@jest/globals';
import { Predictefy } from '../src/client.js';
import { fakeFetch, jsonResponse } from './helpers.js';
import { HttpClient } from '../src/http.js';
import type { FeedTicker, StreamErrorFrame, WebSocketCtor } from '../src/types.js';

/** Event shape the SDK's listeners accept: data frames plus the close/error fields. */
type FakeEvent = { data?: unknown; code?: number; reason?: string; message?: unknown };

/** Fake WHATWG WebSocket: fires 'open' synchronously on listener registration so the
 *  helper's auth+subscribe frames are sent by the time watchFeedTicker returns. */
class FakeWebSocket {
  static last: FakeWebSocket | undefined;
  /** Counts constructions so a throw BEFORE the socket exists is provable. */
  static constructed = 0;
  readyState = 0;
  sent: string[] = [];
  closed = false;
  private messageListeners: Array<(e: FakeEvent) => void> = [];
  private closeListeners: Array<(e: FakeEvent) => void> = [];
  private errorListeners: Array<(e: FakeEvent) => void> = [];

  constructor(readonly url: string) {
    FakeWebSocket.last = this;
    FakeWebSocket.constructed += 1;
  }
  addEventListener(type: string, listener: (event?: FakeEvent) => void): void {
    if (type === 'open') {
      this.readyState = 1;
      listener();
    } else if (type === 'message') {
      this.messageListeners.push(listener as (e: FakeEvent) => void);
    } else if (type === 'close') {
      this.closeListeners.push(listener as (e: FakeEvent) => void);
    } else if (type === 'error') {
      this.errorListeners.push(listener as (e: FakeEvent) => void);
    }
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  /** Test helper: deliver a server frame to the message listeners. */
  emit(msg: unknown): void {
    for (const l of this.messageListeners) l({ data: JSON.stringify(msg) });
  }
  /** Test helper: the socket dropped (what a real runtime reports on a dead stream). */
  emitClose(detail: FakeEvent): void {
    this.readyState = 3;
    for (const l of this.closeListeners) l(detail);
  }
  /** Test helper: a transport failure, which carries no server frame at all. */
  emitError(detail: FakeEvent): void {
    for (const l of this.errorListeners) l(detail);
  }
}

const Ctor = FakeWebSocket as unknown as WebSocketCtor;
const STREAM_URL = 'wss://stream.predictefy.com/v1/stream';
const tick = (last: number): FeedTicker => ({
  symbol: 'BTC/USDT',
  last,
  asOf: '2026-07-03T05:53:40.013Z',
  provenance: { source: 'binance-ws' }, // honest provenance: the WS stream, not REST
  sourceMetadata: { transport: 'websocket' },
});

describe('watchFeedTicker', () => {
  it('authenticates then sends the native subscribeFeedTicker frame (default hosted stream origin)', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    client.watchFeedTicker({ feed: 'binance', symbol: 'BTC/USDT', id: 'btc-stream' });
    const fake = FakeWebSocket.last!;
    expect(fake.url).toBe(STREAM_URL); // hosted stream origin, NOT the reads REST origin
    expect(fake.sent[0]).toEqual(JSON.stringify({ op: 'auth', apiKey: 'pk_test' }));
    expect(fake.sent[1]).toEqual(
      JSON.stringify({ op: 'subscribeFeedTicker', feed: 'binance', symbol: 'BTC/USDT' }),
    );
  });

  it('streams matching feedTicker frames to the callback and ignores others', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: FeedTicker[] = [];
    client.watchFeedTicker({ feed: 'binance', symbol: 'BTC/USDT' }, (t) => received.push(t));
    const fake = FakeWebSocket.last!;
    fake.emit({
      type: 'feedTicker',
      feed: 'binance',
      symbol: 'BTC/USDT',
      data: tick(61714.63),
      ts: 1,
    });
    fake.emit({ type: 'feedTicker', feed: 'binance', symbol: 'ETH/USDT', data: tick(3), ts: 2 }); // other symbol
    fake.emit({ type: 'subscribed', channel: 'feedTicker', feed: 'binance', symbol: 'BTC/USDT' }); // ack, not data
    expect(received).toHaveLength(1);
    expect(received[0]!.last).toBe(61714.63);
    expect(received[0]!.sourceMetadata).toMatchObject({ transport: 'websocket' });
  });

  it('the returned close() sends unsubscribeFeedTicker and closes the socket', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const close = client.watchFeedTicker({ feed: 'binance', symbol: 'BTC/USDT' });
    const fake = FakeWebSocket.last!;
    close();
    expect(fake.sent[2]).toEqual(
      JSON.stringify({ op: 'unsubscribeFeedTicker', feed: 'binance', symbol: 'BTC/USDT' }),
    );
    expect(fake.closed).toBe(true);
  });

  it('surfaces a server error frame instead of discarding it', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: FeedTicker[] = [];
    const errors: StreamErrorFrame[] = [];
    client.watchFeedTicker({ feed: 'binance', symbol: 'DOGE/XYZ' }, (t) => received.push(t), {
      onError: (e) => errors.push(e),
    });
    const fake = FakeWebSocket.last!;
    const denial = {
      type: 'error',
      code: 'NOT_SUPPORTED',
      message: 'unknown symbol DOGE/XYZ',
      channel: 'feedTicker',
    };
    fake.emit(denial);
    // The socket stays open and the ticker silent: without the callback an unknown
    // symbol looks exactly like a feed that has not ticked yet.
    expect(errors).toEqual([denial]);
    expect(received).toHaveLength(0);
  });

  it('reports a transport error and a dropped socket, but not a deliberate close()', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const errors: StreamErrorFrame[] = [];
    const closes: Array<{ code?: number; reason?: string }> = [];
    const close = client.watchFeedTicker({ feed: 'binance', symbol: 'BTC/USDT' }, undefined, {
      onError: (e) => errors.push(e),
      onClose: (e) => closes.push(e),
    });
    const fake = FakeWebSocket.last!;

    fake.emitError({ message: 'ECONNRESET' });
    expect(errors).toEqual([
      { type: 'error', code: 'STREAM_TRANSPORT_ERROR', message: 'ECONNRESET' },
    ]);

    fake.emitClose({ code: 1006, reason: 'abnormal closure' });
    expect(closes).toEqual([{ code: 1006, reason: 'abnormal closure' }]);

    close();
    fake.emitClose({ code: 1000 }); // the caller's own teardown, not a drop
    expect(closes).toHaveLength(1);
  });

  it('honors a custom streamUrl', () => {
    const client = new Predictefy({
      apiKey: 'pk_test',
      webSocket: Ctor,
      streamUrl: 'wss://stream.example.test/v1/stream',
    });
    client.watchFeedTicker({ feed: 'chainlink', symbol: 'BTC/USD' });
    const fake = FakeWebSocket.last!;
    expect(fake.url).toBe('wss://stream.example.test/v1/stream');
    expect(fake.sent[1]).toEqual(
      JSON.stringify({ op: 'subscribeFeedTicker', feed: 'chainlink', symbol: 'BTC/USD' }),
    );
  });

  it('refuses to open a doomed anonymous socket when no API key is set', () => {
    const client = new Predictefy({
      webSocket: Ctor,
      streamUrl: 'wss://stream.example.test/v1/stream',
    });
    const before = FakeWebSocket.constructed;
    // The stream closes an unauthenticated socket with 4001 and the caller hears
    // nothing at all, so the SDK has to refuse BEFORE the socket exists.
    expect(() => client.watchFeedTicker({ feed: 'chainlink', symbol: 'BTC/USD' })).toThrow(
      /requires an API key/,
    );
    expect(FakeWebSocket.constructed).toBe(before);
  });
});

describe('API key confinement', () => {
  const KEY = 'pk_secret_never_printed';

  it('keeps venue credentials and live session tokens out of client and account logs', async () => {
    const privateKey = '0x' + 'ab'.repeat(32);
    const rpcUrl = 'https://rpc.example.test/sdk-canary-provider';
    const { fn } = fakeFetch(
      jsonResponse(
        { factor: 'complete', token: 'sdk-canary-session', stop: null },
        { status: 201 },
      ),
      jsonResponse({ balance: 1 }),
    );
    const client = new Predictefy({
      apiKey: KEY,
      venueFetch: fn,
      venueCredentials: {
        kalshi: { apiKeyId: 'sdk-canary-id', privateKeyPem: 'sdk-canary-pem' },
        polymarket: {
          apiKey: 'sdk-canary-key',
          secret: 'sdk-canary-secret',
          passphrase: 'sdk-canary-passphrase',
        },
        smarkets: { email: 'sdk-canary@example.test', password: 'sdk-canary-password' },
        gemini: { apiKey: 'sdk-canary-gemini', apiSecret: 'sdk-canary-hmac' },
        myriad: { privateKey, accessToken: 'sdk-canary-token', rpcUrl },
        rain: { privateKey, rpcUrl },
        sxbet: { privateKey, apiKey: 'sdk-canary-sxbet' },
        limitless: {
          privateKey,
          scopedApiKey: 'sdk-canary-scoped',
          scopedApiSecret: 'sdk-canary-scoped-secret',
        },
        predictfun: { privateKey, apiKey: 'sdk-canary-predictfun' },
        opinion: { apiKey: 'sdk-canary-opinion' },
        polymarketUs: { keyId: 'sdk-canary-us', secretKey: 'sdk-canary-us-secret' },
      },
    });
    await client.accounts.smarkets.fetchBalance();
    for (const target of [
      client,
      client.account,
      client.accounts,
      ...Object.values(client.accounts),
    ]) {
      for (const output of [
        JSON.stringify(target),
        inspect(target, { depth: null, showHidden: true }),
      ]) {
        expect([KEY, privateKey, 'sdk-canary'].some((secret) => output.includes(secret))).toBe(
          false,
        );
      }
    }
  });

  it('keeps credentials in configured URLs out of client logs', () => {
    const baseUrl = 'https://api.example.test/?key=sdk-canary';
    const client = new Predictefy({
      baseUrl,
      execBaseUrl: baseUrl,
      streamUrl: 'wss://stream.example.test/?key=sdk-canary',
      hyperliquidBaseUrl: baseUrl,
      rainApiUrl: baseUrl,
    });
    expect(JSON.stringify(client).includes('sdk-canary')).toBe(false);
    expect(inspect(client, { depth: null }).includes('sdk-canary')).toBe(false);
  });

  it('keeps the key out of util.inspect and JSON.stringify on both clients', () => {
    // console.log(client) / inspect(client) are the first thing anyone does when a call
    // misbehaves, and the output routinely lands in an issue, a log sink or an agent
    // transcript. An ES private field is unreachable to both, so the key cannot ride along.
    const client = new Predictefy({ apiKey: KEY, webSocket: Ctor });
    expect(inspect(client, { depth: 10 })).not.toContain(KEY);
    expect(JSON.stringify(client)).not.toContain(KEY);

    const http = new HttpClient({ baseUrl: 'https://api.test', apiKey: KEY });
    expect(inspect(http, { depth: 10 })).not.toContain(KEY);
    expect(JSON.stringify(http)).not.toContain(KEY);
  });
});

describe('publish metadata', () => {
  it('package.json carries the npm discoverability keywords', () => {
    const manifest = JSON.parse(
      readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
    ) as {
      keywords?: string[];
      homepage?: string;
      repository?: { type?: string; url?: string; directory?: string };
    };
    expect(manifest.keywords).toEqual([
      'prediction-markets',
      'polymarket',
      'kalshi',
      'api',
      'sdk',
      'typescript',
    ]);
    expect(manifest.homepage).toBe('https://predictefy.com');
    expect(manifest.repository).toEqual({
      type: 'git',
      url: 'git+https://github.com/Predictefy/predictefy-sdk.git',
      directory: 'packages/sdk',
    });
  });
});
