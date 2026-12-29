// watchTrades — the hosted native-trade streaming helper. Zero network: an injected
// WebSocket fake fires 'open' synchronously and records sent frames. Authenticates
// over the SAFE first-frame handshake (never a ?apiKey= URL) and filters the shared
// socket's message stream down to the wanted market's trades.
import { describe, it, expect } from '@jest/globals';
import { Predictefy } from '../src/client.js';
import { NotSupportedError } from '../src/errors.js';
import type {
  StreamErrorFrame,
  StreamTrade,
  TradeUpdate,
  WatchTradesParams,
  WebSocketCtor,
} from '../src/types.js';

/** Fake WHATWG WebSocket: fires 'open' synchronously on listener registration so the
 *  helper's auth+subscribe frames are sent by the time the call returns. */
class FakeWebSocket {
  static last: FakeWebSocket | undefined;
  /** Counts constructions so a throw BEFORE the socket exists is provable. */
  static constructed = 0;
  readyState = 0;
  sent: string[] = [];
  closed = false;
  private messageListeners: Array<(e: { data: unknown }) => void> = [];

  constructor(readonly url: string) {
    FakeWebSocket.last = this;
    FakeWebSocket.constructed += 1;
  }
  addEventListener(type: string, listener: (event?: { data?: unknown }) => void): void {
    if (type === 'open') {
      this.readyState = 1;
      listener();
    } else if (type === 'message') {
      this.messageListeners.push(listener as (e: { data: unknown }) => void);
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
}

const Ctor = FakeWebSocket as unknown as WebSocketCtor;
const STREAM_URL = 'wss://stream.predictefy.com/v1/stream';

const trade = (id: string, price: number | null, usd: number | null = 10): StreamTrade => ({
  id,
  time: '2026-07-08T00:00:00Z',
  timestamp: 1_780_000_000_000,
  type: 'Buy',
  usd,
  outcome: 'Yes',
  shares: 25,
  price,
  maker: 'sxbet',
  transactionHash: '0xabc',
});
const tradeFrame = (
  venue: string,
  marketId: string,
  id: string,
  price: number | null,
  usd: number | null = 10,
) => ({
  type: 'trade',
  venue,
  marketId,
  data: trade(id, price, usd),
  ts: 1,
});

describe('watchTrades', () => {
  it.each([undefined, 'confirmed'] as const)('omits subscribe filters for status %s', (status) => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const close = client.watchTrades({
      venue: 'polymarket',
      marketId: 'tok-1',
      ...(status !== undefined ? { status } : {}),
    });
    const fake = FakeWebSocket.last!;
    expect(JSON.parse(fake.sent[1]!)).toStrictEqual({
      op: 'subscribe',
      channel: 'trades',
      venue: 'polymarket',
      marketId: 'tok-1',
    });
    close();
  });

  it.each(['pending', 'all'] as const)(
    'subscribes with status %s but unsubscribes without filters',
    (status) => {
      const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
      const close = client.watchTrades({ venue: 'polymarket', marketId: 'tok-1', status });
      const fake = FakeWebSocket.last!;
      expect(JSON.parse(fake.sent[1]!)).toStrictEqual({
        op: 'subscribe',
        channel: 'trades',
        venue: 'polymarket',
        marketId: 'tok-1',
        filters: { status },
      });
      close();
      expect(JSON.parse(fake.sent[2]!)).toStrictEqual({
        op: 'unsubscribe',
        channel: 'trades',
        venue: 'polymarket',
        marketId: 'tok-1',
      });
      expect(fake.closed).toBe(true);
    },
  );

  it.each([
    { status: 'pending', seenAt: '2026-09-15T00:00:00Z', provenance: 'mempool' },
    { status: 'dropped', dropReason: 'timeout', provenance: 'mempool' },
    { status: 'dropped', dropReason: 'reverted', provenance: 'mempool' },
    { status: 'confirmed', blockNumber: 78_000_000, provenance: 'mempool' },
  ] as const)('preserves mempool frame metadata: %j', (metadata) => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: TradeUpdate[] = [];
    const close = client.watchTrades(
      { venue: 'polymarket', marketId: 'tok-1', status: 'pending' },
      (u) => received.push(u),
    );
    const frame = tradeFrame('polymarket', 'tok-1', 't1', 0.4);
    FakeWebSocket.last!.emit({ ...frame, ...metadata });
    expect(received).toStrictEqual([
      { venue: 'polymarket', marketId: 'tok-1', trade: frame.data, ...metadata },
    ]);
    close();
  });

  it.each([
    { seenAt: 123, blockNumber: '78000000', dropReason: 42, provenance: 42 },
    {
      seenAt: null,
      blockNumber: null,
      dropReason: 'unknown',
      provenance: 'unknown',
    },
  ])('silently omits malformed optional metadata: %j', (metadata) => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: TradeUpdate[] = [];
    const close = client.watchTrades(
      { venue: 'polymarket', marketId: 'tok-1', status: 'all' },
      (u) => received.push(u),
    );
    const frame = tradeFrame('polymarket', 'tok-1', 't1', 0.4);
    FakeWebSocket.last!.emit({ ...frame, ...metadata });
    expect(received).toStrictEqual([{ venue: 'polymarket', marketId: 'tok-1', trade: frame.data }]);
    close();
  });

  // Dropping only the bad status would make the frame look like a native confirmed trade.
  it.each(
    [undefined, 'confirmed', 'pending', 'all'].flatMap((requested) =>
      ['bogus', 'pending_unknown', 'Confirmed', '', null, 42, ['confirmed'], {}].map(
        (status) => [requested, status] as [WatchTradesParams['status'], unknown],
      ),
    ),
  )('with status %j requested, rejects a trade whose status is %j', (requested, status) => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: string[] = [];
    const close = client.watchTrades(
      { venue: 'polymarket', marketId: 'tok-1', status: requested },
      (u) => received.push(u.trade.id),
    );
    const fake = FakeWebSocket.last!;
    fake.emit({ ...tradeFrame('polymarket', 'tok-1', 'bad', 0.4), status });
    fake.emit({ ...tradeFrame('polymarket', 'tok-1', 'good', 0.4), status: 'confirmed' });
    expect(received).toEqual(['good']);
    close();
  });

  it('keeps native frames unchanged and ignores pending subscription acks', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: TradeUpdate[] = [];
    const close = client.watchTrades(
      { venue: 'polymarket', marketId: 'tok-1', status: 'all' },
      (u) => received.push(u),
    );
    const fake = FakeWebSocket.last!;
    fake.emit({
      type: 'subscribed',
      channel: 'trades',
      venue: 'polymarket',
      marketId: 'tok-1',
      status: 'all',
      disclosure: 'mempool',
    });
    const frame = tradeFrame('polymarket', 'tok-1', 't1', 0.4);
    fake.emit(frame);
    expect(received).toStrictEqual([{ venue: 'polymarket', marketId: 'tok-1', trade: frame.data }]);
    close();
  });

  it.each(['kalshi', 'Kalshi', 'sxbet', 'polymarket_us'])(
    'refuses pending trades for %s before opening a socket',
    (venue) => {
      const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
      FakeWebSocket.last = undefined;
      const watch = (): unknown => client.watchTrades({ venue, marketId: 'K', status: 'pending' });
      expect(watch).toThrow(NotSupportedError);
      expect(watch).toThrow(expect.objectContaining({ code: 'NOT_SUPPORTED' }));
      expect(FakeWebSocket.last).toBeUndefined();
    },
  );

  // The mempool lifecycle ends in a 'confirmed' or 'dropped' frame, so 'pending' keeps both.
  it.each<[WatchTradesParams['status'], string[]]>([
    [undefined, ['native', 'confirmed']],
    ['confirmed', ['native', 'confirmed']],
    ['pending', ['pending', 'confirmed', 'dropped']],
    ['all', ['native', 'pending', 'confirmed', 'dropped']],
  ])('status %s delivers only %j', (status, expected) => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: string[] = [];
    client.watchTrades({ venue: 'Polymarket', marketId: 'M', status }, (u) =>
      received.push(u.trade.id),
    );
    FakeWebSocket.last!.emit(tradeFrame('polymarket', 'M', 'native', 0.4));
    for (const s of ['pending', 'confirmed', 'dropped']) {
      FakeWebSocket.last!.emit({ ...tradeFrame('polymarket', 'M', s, 0.4), status: s });
    }
    expect(received).toEqual(expected);
  });

  it('authenticates then sends the per-market trades subscribe frame (default hosted origin)', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    client.watchTrades({ venue: 'sxbet', marketId: 'M1', id: 'sx-tape' });
    const fake = FakeWebSocket.last!;
    expect(fake.url).toBe(STREAM_URL); // hosted stream origin, NOT the reads REST origin
    expect(fake.sent[0]).toEqual(JSON.stringify({ op: 'auth', apiKey: 'pk_test' }));
    expect(fake.sent[1]).toEqual(
      JSON.stringify({ op: 'subscribe', channel: 'trades', venue: 'sxbet', marketId: 'M1' }),
    );
  });

  it('streams matching trade frames and ignores acks/errors and other markets', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: TradeUpdate[] = [];
    client.watchTrades({ venue: 'sxbet', marketId: 'M1' }, (u) => received.push(u));
    const fake = FakeWebSocket.last!;
    fake.emit(tradeFrame('sxbet', 'M1', 't1', 0.4));
    fake.emit(tradeFrame('sxbet', 'M2', 't2', 0.9)); // other market on the shared socket
    fake.emit({ type: 'subscribed', channel: 'trades', venue: 'sxbet', marketId: 'M1' }); // ack
    fake.emit({ type: 'error', code: 'NOT_SUPPORTED', message: 'x' }); // error, not a trade
    fake.emit(tradeFrame('sxbet', 'M1', 't3', 0.41));
    expect(received.map((u) => [u.marketId, u.trade.id, u.trade.price])).toEqual([
      ['M1', 't1', 0.4],
      ['M1', 't3', 0.41],
    ]);
    expect(received.every((u) => u.venue === 'sxbet')).toBe(true);
  });

  it('preserves chain-scan provenance on every tape trade update', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: TradeUpdate[] = [];
    client.watchTrades({ venue: 'rain', marketId: 'rain-market' }, (u) => received.push(u));
    const fake = FakeWebSocket.last!;
    fake.emit({
      ...tradeFrame('rain', 'rain-market', '0xabc:0x2', 0.4),
      provenance: 'chain-scan',
    });

    expect(received).toHaveLength(1);
    expect(received[0]?.provenance).toBe('chain-scan');
  });

  it('the returned close() sends unsubscribe and closes the socket', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const close = client.watchTrades({ venue: 'sxbet', marketId: 'M1' });
    const fake = FakeWebSocket.last!;
    close();
    expect(fake.sent[2]).toEqual(
      JSON.stringify({ op: 'unsubscribe', channel: 'trades', venue: 'sxbet', marketId: 'M1' }),
    );
    expect(fake.closed).toBe(true);
  });

  it('surfaces a server error frame instead of discarding it', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: TradeUpdate[] = [];
    const errors: StreamErrorFrame[] = [];
    client.watchTrades({ venue: 'smarkets', marketId: 'M1' }, (u) => received.push(u), {
      onError: (e) => errors.push(e),
    });
    const fake = FakeWebSocket.last!;
    const denial = {
      type: 'error',
      code: 'NOT_SUPPORTED',
      message: 'smarkets does not serve a trade tape',
      channel: 'trades',
    };
    fake.emit(denial);
    fake.emit(tradeFrame('smarkets', 'M1', 't1', 0.4)); // …and real trades still arrive
    expect(errors).toEqual([denial]);
    expect(received).toHaveLength(1);
  });

  it('honors a custom streamUrl', () => {
    const client = new Predictefy({
      apiKey: 'pk_test',
      webSocket: Ctor,
      streamUrl: 'wss://stream.example.test/v1/stream',
    });
    client.watchTrades({ venue: 'hyperliquid', marketId: 'BTC' });
    const fake = FakeWebSocket.last!;
    expect(fake.url).toBe('wss://stream.example.test/v1/stream');
    expect(fake.sent[1]).toEqual(
      JSON.stringify({ op: 'subscribe', channel: 'trades', venue: 'hyperliquid', marketId: 'BTC' }),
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
    expect(() => client.watchTrades({ venue: 'hyperliquid', marketId: 'BTC' })).toThrow(
      /requires an API key/,
    );
    expect(FakeWebSocket.constructed).toBe(before);
  });
});
