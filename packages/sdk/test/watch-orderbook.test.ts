// watchOrderBook / watchAllOrderBooks — the hosted order-book streaming helpers.
// Zero network: an injected WebSocket fake fires 'open' synchronously and records
// sent frames. Both authenticate over the SAFE first-frame handshake (never a
// ?apiKey= URL) and filter the shared-socket message stream to the wanted books.
import { describe, it, expect } from '@jest/globals';
import { Predictefy } from '../src/client.js';
import { PredictefyError } from '../src/errors.js';
import type { OrderBook, OrderBookUpdate, StreamErrorFrame, WebSocketCtor } from '../src/types.js';

/** Event shape the SDK's listeners accept: data frames plus the close/error fields. */
type FakeEvent = { data?: unknown; code?: number; reason?: string; message?: unknown };

/** Fake WHATWG WebSocket: fires 'open' synchronously on listener registration so the
 *  helper's auth+subscribe frames are sent by the time the call returns. */
class FakeWebSocket {
  static last: FakeWebSocket | undefined;
  /** Counts constructions so a throw BEFORE the socket exists is provable. */
  static constructed = 0;
  readyState = 0;
  sent: string[] = [];
  closed = false;
  private messageListeners: Array<(e: FakeEvent) => void> = [];
  private closeListeners: Array<(e: FakeEvent) => void> = [];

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
}

const Ctor = FakeWebSocket as unknown as WebSocketCtor;
const STREAM_URL = 'wss://stream.predictefy.com/v1/stream';
const book = (bid: number): OrderBook => ({
  bids: [{ price: bid, size: 100 }],
  asks: [{ price: bid + 0.02, size: 50 }],
  timestamp: 1,
});
const bookFrame = (type: 'snapshot' | 'update', venue: string, marketId: string, bid: number) => ({
  type,
  venue,
  marketId,
  data: book(bid),
  ts: 1,
});

describe('watchOrderBook', () => {
  it('authenticates then sends the per-market subscribe frame (default hosted origin)', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    client.watchOrderBook({ venue: 'polymarket', marketId: '0xabc', id: 'poly-book' });
    const fake = FakeWebSocket.last!;
    expect(fake.url).toBe(STREAM_URL); // hosted stream origin, NOT the reads REST origin
    expect(fake.sent[0]).toEqual(JSON.stringify({ op: 'auth', apiKey: 'pk_test' }));
    expect(fake.sent[1]).toEqual(
      JSON.stringify({
        op: 'subscribe',
        channel: 'orderbook',
        venue: 'polymarket',
        marketId: '0xabc',
      }),
    );
  });

  it('streams matching snapshot/update book frames and ignores others', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: OrderBookUpdate[] = [];
    client.watchOrderBook({ venue: 'hyperliquid', marketId: 'BTC' }, (u) => received.push(u));
    const fake = FakeWebSocket.last!;
    fake.emit(bookFrame('snapshot', 'hyperliquid', 'BTC', 0.4));
    fake.emit(bookFrame('update', 'hyperliquid', 'BTC', 0.41));
    fake.emit(bookFrame('update', 'hyperliquid', 'ETH', 0.9)); // other market on the shared socket
    fake.emit({ type: 'subscribed', channel: 'orderbook', venue: 'hyperliquid', marketId: 'BTC' }); // ack
    fake.emit({ type: 'error', code: 'NOT_SUPPORTED', message: 'x' }); // error, not a book
    expect(received.map((u) => [u.type, u.marketId, u.book.bids[0]!.price])).toEqual([
      ['snapshot', 'BTC', 0.4],
      ['update', 'BTC', 0.41],
    ]);
  });

  it('surfaces a server error frame instead of discarding it', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: OrderBookUpdate[] = [];
    const errors: StreamErrorFrame[] = [];
    client.watchOrderBook({ venue: 'smarkets', marketId: 'M1' }, (u) => received.push(u), {
      onError: (e) => errors.push(e),
    });
    const fake = FakeWebSocket.last!;
    const denial = {
      type: 'error',
      code: 'NOT_SUPPORTED',
      message: 'smarkets does not serve an order-book stream',
      channel: 'orderbook',
    };
    fake.emit(denial);
    // The socket stays open and silent after a denial: without the callback this is
    // indistinguishable from a market with no book updates.
    fake.emit(bookFrame('update', 'smarkets', 'M1', 0.5)); // …and real frames still arrive
    expect(errors).toEqual([denial]);
    expect(received).toHaveLength(1);
  });

  it('reports a dropped socket to onClose, but a deliberate close() is not a drop', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const closes: Array<{ code?: number; reason?: string }> = [];
    const close = client.watchOrderBook({ venue: 'polymarket', marketId: '0xabc' }, undefined, {
      onClose: (e) => closes.push(e),
    });
    const fake = FakeWebSocket.last!;
    fake.emitClose({ code: 1006, reason: 'abnormal closure' });
    expect(closes).toEqual([{ code: 1006, reason: 'abnormal closure' }]);

    close();
    fake.emitClose({ code: 1000, reason: 'normal' }); // the caller's own teardown
    expect(closes).toHaveLength(1);
  });

  it('refuses to open a doomed anonymous socket when no API key is set', () => {
    const client = new Predictefy({ webSocket: Ctor });
    const before = FakeWebSocket.constructed;
    // The stream closes an unauthenticated socket with 4001 and the caller hears
    // nothing at all, so the SDK has to refuse BEFORE the socket exists.
    let thrown: unknown;
    try {
      client.watchOrderBook({ venue: 'polymarket', marketId: '0xabc' });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PredictefyError);
    expect((thrown as PredictefyError).code).toBe('STREAM_AUTH_REQUIRED');
    expect((thrown as PredictefyError).message).toMatch(/PREDICTEFY_API_KEY/);
    expect(FakeWebSocket.constructed).toBe(before); // no socket was ever constructed
  });

  it('refuses a blank API key the same way', () => {
    const client = new Predictefy({ apiKey: '   ', webSocket: Ctor });
    const before = FakeWebSocket.constructed;
    expect(() => client.watchOrderBook({ venue: 'polymarket', marketId: '0xabc' })).toThrow(
      /requires an API key/,
    );
    expect(FakeWebSocket.constructed).toBe(before);
  });

  it('the returned close() sends unsubscribe and closes the socket', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const close = client.watchOrderBook({ venue: 'polymarket', marketId: '0xabc' });
    const fake = FakeWebSocket.last!;
    close();
    expect(fake.sent[2]).toEqual(
      JSON.stringify({
        op: 'unsubscribe',
        channel: 'orderbook',
        venue: 'polymarket',
        marketId: '0xabc',
      }),
    );
    expect(fake.closed).toBe(true);
  });
});

describe('watchOrderBooks', () => {
  it('uses one connection and sends one subscribe frame per market id', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    client.watchOrderBooks({ venue: 'polymarket', marketIds: ['A', 'B'] });
    const fake = FakeWebSocket.last!;

    expect(fake.sent).toEqual([
      JSON.stringify({ op: 'auth', apiKey: 'pk_test' }),
      JSON.stringify({ op: 'subscribe', channel: 'orderbook', venue: 'polymarket', marketId: 'A' }),
      JSON.stringify({ op: 'subscribe', channel: 'orderbook', venue: 'polymarket', marketId: 'B' }),
    ]);
  });

  it('rejects requests above the server per-connection bound', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const marketIds = Array.from({ length: 51 }, (_, i) => `M${i}`);

    expect(() => client.watchOrderBooks({ venue: 'polymarket', marketIds })).toThrow(
      /STREAM_MAX_SUBS_PER_CONN=50/,
    );
  });

  it('streams matching books for every requested market and the disposer unsubscribes all', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: OrderBookUpdate[] = [];
    const close = client.watchOrderBooks({ venue: 'hyperliquid', marketIds: ['BTC', 'ETH'] }, (u) =>
      received.push(u),
    );
    const fake = FakeWebSocket.last!;

    fake.emit(bookFrame('snapshot', 'hyperliquid', 'BTC', 0.4));
    fake.emit(bookFrame('update', 'hyperliquid', 'ETH', 0.5));
    fake.emit(bookFrame('update', 'hyperliquid', 'SOL', 0.6));
    expect(received.map((u) => u.marketId)).toEqual(['BTC', 'ETH']);

    close();
    expect(fake.sent.slice(-2)).toEqual([
      JSON.stringify({
        op: 'unsubscribe',
        channel: 'orderbook',
        venue: 'hyperliquid',
        marketId: 'BTC',
      }),
      JSON.stringify({
        op: 'unsubscribe',
        channel: 'orderbook',
        venue: 'hyperliquid',
        marketId: 'ETH',
      }),
    ]);
    expect(fake.closed).toBe(true);
  });
});

describe('watchAllOrderBooks', () => {
  it('authenticates then sends the venue-wide subscribeAll frame', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    client.watchAllOrderBooks({ venue: 'polymarket-mux' });
    const fake = FakeWebSocket.last!;
    expect(fake.sent[0]).toEqual(JSON.stringify({ op: 'auth', apiKey: 'pk_test' }));
    expect(fake.sent[1]).toEqual(
      JSON.stringify({ op: 'subscribeAll', channel: 'orderbook', venue: 'polymarket-mux' }),
    );
  });

  it('streams every market for the venue and ignores frames for other venues', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: OrderBookUpdate[] = [];
    client.watchAllOrderBooks({ venue: 'polymarket-mux' }, (u) => received.push(u));
    const fake = FakeWebSocket.last!;
    fake.emit(bookFrame('update', 'polymarket-mux', 'A', 0.4));
    fake.emit(bookFrame('update', 'polymarket-mux', 'B', 0.6));
    fake.emit(bookFrame('update', 'hyperliquid', 'BTC', 0.5)); // different venue — ignored
    expect(received.map((u) => u.marketId)).toEqual(['A', 'B']);
    expect(received.every((u) => u.venue === 'polymarket-mux')).toBe(true);
  });

  it('the returned close() sends unsubscribeAll and closes the socket', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const close = client.watchAllOrderBooks({ venue: 'polymarket-mux' });
    const fake = FakeWebSocket.last!;
    close();
    expect(fake.sent[2]).toEqual(
      JSON.stringify({ op: 'unsubscribeAll', channel: 'orderbook', venue: 'polymarket-mux' }),
    );
    expect(fake.closed).toBe(true);
  });

  it('honors a custom streamUrl', () => {
    const client = new Predictefy({
      apiKey: 'pk_test',
      webSocket: Ctor,
      streamUrl: 'wss://stream.example.test/v1/stream',
    });
    client.watchAllOrderBooks({ venue: 'polymarket-mux' });
    const fake = FakeWebSocket.last!;
    expect(fake.url).toBe('wss://stream.example.test/v1/stream');
    expect(fake.sent[1]).toEqual(
      JSON.stringify({ op: 'subscribeAll', channel: 'orderbook', venue: 'polymarket-mux' }),
    );
  });

  it('refuses to open a doomed anonymous socket when no API key is set', () => {
    const client = new Predictefy({
      webSocket: Ctor,
      streamUrl: 'wss://stream.example.test/v1/stream',
    });
    const before = FakeWebSocket.constructed;
    expect(() => client.watchAllOrderBooks({ venue: 'polymarket-mux' })).toThrow(
      /requires an API key/,
    );
    expect(FakeWebSocket.constructed).toBe(before);
  });

  it('accepts multiple venues over one connection and filters frames to those venues', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: OrderBookUpdate[] = [];
    const close = client.watchAllOrderBooks({ venues: ['polymarket-mux', 'hyperliquid'] }, (u) =>
      received.push(u),
    );
    const fake = FakeWebSocket.last!;

    expect(fake.sent).toEqual([
      JSON.stringify({ op: 'auth', apiKey: 'pk_test' }),
      JSON.stringify({ op: 'subscribeAll', channel: 'orderbook', venue: 'polymarket-mux' }),
      JSON.stringify({ op: 'subscribeAll', channel: 'orderbook', venue: 'hyperliquid' }),
    ]);

    fake.emit(bookFrame('update', 'polymarket-mux', 'A', 0.4));
    fake.emit(bookFrame('update', 'hyperliquid', 'BTC', 0.6));
    fake.emit(bookFrame('update', 'rain', 'ignored', 0.8));
    expect(received.map((u) => `${u.venue}:${u.marketId}`)).toEqual([
      'polymarket-mux:A',
      'hyperliquid:BTC',
    ]);

    close();
    expect(fake.sent.slice(-2)).toEqual([
      JSON.stringify({ op: 'unsubscribeAll', channel: 'orderbook', venue: 'polymarket-mux' }),
      JSON.stringify({ op: 'unsubscribeAll', channel: 'orderbook', venue: 'hyperliquid' }),
    ]);
    expect(fake.closed).toBe(true);
  });
});
