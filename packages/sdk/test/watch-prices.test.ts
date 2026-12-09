// watchPrices — the hosted venue option-PRICE streaming helper (Rain today). Zero
// network: an injected WebSocket fake fires 'open' synchronously and records sent
// frames. Authenticates over the SAFE first-frame handshake (never a ?apiKey= URL)
// and filters the shared socket down to the wanted market's price frames.
import { describe, it, expect } from '@jest/globals';
import { Predictefy } from '../src/client.js';
import type {
  StreamErrorFrame,
  StreamPriceFrame,
  PriceUpdate,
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

const priceData = (marketId: string, marketAddress: string, price01: number): StreamPriceFrame => ({
  provider: 'rain',
  marketId,
  marketAddress,
  prices: [{ choiceIndex: 0, label: 'Yes', price01, rawPrice: '1000000000000000000' }],
  triggeredBy: null,
  asOfISO: '2026-07-08T00:00:00.000Z',
});
const priceFrame = (venue: string, marketId: string, marketAddress: string, price01: number) => ({
  type: 'price',
  venue,
  marketId,
  marketAddress,
  data: priceData(marketId, marketAddress, price01),
  ts: 1,
});

describe('watchPrices', () => {
  it('authenticates then sends the per-market subscribePrice frame (default hosted origin)', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    client.watchPrices({ venue: 'rain', marketId: 'mkt-9', marketAddress: '0xabc', id: 'rain-px' });
    const fake = FakeWebSocket.last!;
    expect(fake.url).toBe(STREAM_URL); // hosted stream origin, NOT the reads REST origin
    expect(fake.sent[0]).toEqual(JSON.stringify({ op: 'auth', apiKey: 'pk_test' }));
    expect(fake.sent[1]).toEqual(
      JSON.stringify({
        op: 'subscribePrice',
        venue: 'rain',
        marketId: 'mkt-9',
        marketAddress: '0xabc',
      }),
    );
  });

  it('streams matching price frames and ignores acks/errors and other markets', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: PriceUpdate[] = [];
    client.watchPrices({ venue: 'rain', marketId: 'mkt-9', marketAddress: '0xabc' }, (u) =>
      received.push(u),
    );
    const fake = FakeWebSocket.last!;
    fake.emit(priceFrame('rain', 'mkt-9', '0xabc', 0.63));
    fake.emit(priceFrame('rain', 'other', '0xdead', 0.9)); // other market on the shared socket
    fake.emit({ type: 'subscribed', channel: 'price', venue: 'rain', marketId: 'mkt-9' }); // ack
    fake.emit({ type: 'error', code: 'NOT_SUPPORTED', message: 'x' }); // error, not a price
    fake.emit(priceFrame('rain', 'mkt-9', '0xabc', 0.64));
    expect(received.map((u) => [u.marketId, u.frame.prices[0]!.price01])).toEqual([
      ['mkt-9', 0.63],
      ['mkt-9', 0.64],
    ]);
    expect(received.every((u) => u.venue === 'rain' && u.marketAddress === '0xabc')).toBe(true);
  });

  it('surfaces a server error frame instead of discarding it', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const received: PriceUpdate[] = [];
    const errors: StreamErrorFrame[] = [];
    client.watchPrices(
      { venue: 'polymarket', marketId: 'mkt-9', marketAddress: '0xabc' },
      (u) => received.push(u),
      { onError: (e) => errors.push(e) },
    );
    const fake = FakeWebSocket.last!;
    const denial = {
      type: 'error',
      code: 'NOT_SUPPORTED',
      message: 'polymarket does not serve an option-price stream',
      channel: 'price',
    };
    fake.emit(denial);
    // The socket stays open and silent after a denial: without the callback this is
    // indistinguishable from a market whose prices never move.
    expect(errors).toEqual([denial]);
    expect(received).toHaveLength(0);
  });

  it('refuses to open a doomed anonymous socket when no API key is set', () => {
    const client = new Predictefy({ webSocket: Ctor });
    const before = FakeWebSocket.constructed;
    // The stream closes an unauthenticated socket with 4001 and the caller hears
    // nothing at all, so the SDK has to refuse BEFORE the socket exists.
    expect(() =>
      client.watchPrices({ venue: 'rain', marketId: 'mkt-9', marketAddress: '0xabc' }),
    ).toThrow(/requires an API key/);
    expect(FakeWebSocket.constructed).toBe(before);
  });

  it('the returned close() sends unsubscribePrice and closes the socket', () => {
    const client = new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
    const close = client.watchPrices({ venue: 'rain', marketId: 'mkt-9', marketAddress: '0xabc' });
    const fake = FakeWebSocket.last!;
    close();
    expect(fake.sent[2]).toEqual(
      JSON.stringify({
        op: 'unsubscribePrice',
        venue: 'rain',
        marketId: 'mkt-9',
        marketAddress: '0xabc',
      }),
    );
    expect(fake.closed).toBe(true);
  });
});
