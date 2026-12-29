// The reconnect loop shared by the book, trade, price and ticker watchers (watchArbitrage has its
// own spec). The fake clock pins backoff, stability and deadline timing. Zero network.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Predictefy } from '../src/client.js';
import type { StreamErrorFrame, WebSocketCtor } from '../src/types.js';
import type { WatchReconnectOptions } from '../src/stream-reconnect.js';

type FakeEvent = { data?: unknown; code?: number; reason?: string; message?: unknown };
type Listener = (event?: FakeEvent) => void;

class FakeWebSocket {
  static all: FakeWebSocket[] = [];
  /** Set to make the next constructor calls throw. */
  static failures = 0;
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  private listeners: Array<[string, Listener]> = [];

  constructor(readonly url: string) {
    if (FakeWebSocket.failures > 0) {
      FakeWebSocket.failures -= 1;
      throw new Error('cannot construct');
    }
    FakeWebSocket.all.push(this);
  }
  addEventListener(type: string, listener: Listener): void {
    this.listeners.push([type, listener]);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.closed = true;
  }
  fire(type: string, event?: FakeEvent): void {
    for (const [name, listener] of [...this.listeners]) if (name === type) listener(event);
  }
  emit(message: unknown): void {
    this.fire('message', { data: JSON.stringify(message) });
  }
}

const Ctor = FakeWebSocket as unknown as WebSocketCtor;
const sockets = (): FakeWebSocket[] => FakeWebSocket.all;
const last = (): FakeWebSocket => sockets()[sockets().length - 1]!;
const client = (): Predictefy => new Predictefy({ apiKey: 'pk_test', webSocket: Ctor });
const book = { bids: [], asks: [], timestamp: 1 };
/** Accept every subscription a socket sent, in the server's lowercase spelling. */
const accept = (socket: FakeWebSocket): void => {
  for (const { op, venue, feed, marketId, symbol } of socket.sent) {
    if (!String(op).startsWith('subscribe')) continue;
    const lower = (value: unknown): unknown => (value as string | undefined)?.toLowerCase();
    socket.emit({ type: 'subscribed', venue: lower(venue), feed: lower(feed), marketId, symbol });
  }
};

type Watch = (
  sdk: Predictefy,
  onData: (update: unknown) => void,
  options?: WatchReconnectOptions,
) => () => void;

// Every watcher is called with a capitalized venue or feed; the server answers in lowercase.
const WATCHERS: Array<[string, Watch, Record<string, unknown>]> = [
  [
    'watchOrderBook',
    (sdk, cb, o) => sdk.watchOrderBook({ venue: 'Polymarket', marketId: 'M' }, cb, o),
    { type: 'update', venue: 'polymarket', marketId: 'M', data: book },
  ],
  [
    'watchOrderBooks',
    (sdk, cb, o) => sdk.watchOrderBooks({ venue: 'Polymarket', marketIds: ['M', 'N'] }, cb, o),
    { type: 'update', venue: 'polymarket', marketId: 'N', data: book },
  ],
  [
    'watchAllOrderBooks',
    (sdk, cb, o) => sdk.watchAllOrderBooks({ venues: ['Hyperliquid'] }, cb, o),
    { type: 'update', venue: 'hyperliquid', marketId: 'M', data: book },
  ],
  [
    'watchTrades',
    (sdk, cb, o) =>
      sdk.watchTrades({ venue: 'Polymarket', marketId: 'M', status: 'pending' }, cb, o),
    { type: 'trade', venue: 'polymarket', marketId: 'M', status: 'pending', data: { id: 't' } },
  ],
  [
    'watchPrices',
    (sdk, cb, o) => sdk.watchPrices({ venue: 'Rain', marketId: 'M', marketAddress: '0x1' }, cb, o),
    { type: 'price', venue: 'rain', marketId: 'M', marketAddress: '0x1', data: { prices: [] } },
  ],
  [
    'watchFeedTicker',
    (sdk, cb, o) =>
      sdk.watchFeedTicker({ feed: 'Binance' as 'binance', symbol: 'BTC/USDT' }, cb, o),
    { type: 'feedTicker', feed: 'binance', symbol: 'BTC/USDT', data: { last: 1 } },
  ],
];

const watchBook = (options?: WatchReconnectOptions, cb: (u: unknown) => void = () => {}) =>
  client().watchOrderBook({ venue: 'polymarket', marketId: 'M' }, cb, options);
const ack = { type: 'subscribed', channel: 'orderbook', venue: 'polymarket', marketId: 'M' };

beforeEach(() => {
  FakeWebSocket.all = [];
  FakeWebSocket.failures = 0;
  jest.useFakeTimers();
  jest.spyOn(Math, 'random').mockReturnValue(0.5); // every delay is half its cap
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe.each(WATCHERS)('%s', (_name, watch, frame) => {
  it('delivers a capitalized subscription, and again after a deploy closes the socket', () => {
    const got: unknown[] = [];
    const resyncs: unknown[] = [];
    const close = watch(client(), (u) => got.push(u), { onResync: (e) => resyncs.push(e) });
    const first = last();
    first.fire('open');
    first.emit(frame);
    expect(got).toHaveLength(1);

    first.fire('close', { code: 1001, reason: 'going away' });
    expect(sockets()).toHaveLength(1);
    jest.advanceTimersByTime(250);
    expect(sockets()).toHaveLength(2);
    last().fire('open');
    expect(last().sent).toEqual(first.sent); // same auth and subscribe frames
    expect(first.sent[0]).toEqual({ op: 'auth', apiKey: 'pk_test' });
    expect(resyncs).toEqual([]); // sent, but not accepted yet
    accept(last());
    expect(resyncs).toEqual([{ reason: 'reconnect' }]);
    last().emit(frame);
    expect(resyncs).toHaveLength(1);
    first.emit(frame); // a late frame on the retired socket is not delivered
    expect(got).toHaveLength(2);

    close();
    expect(String(last().sent[last().sent.length - 1]!.op)).toMatch(/^unsubscribe/);
    expect(last().closed).toBe(true);
    last().fire('close', { code: 1000 });
    jest.advanceTimersByTime(600_000);
    expect(sockets()).toHaveLength(2);
  });
});

describe('reconnect policy', () => {
  it('backs off exponentially up to the cap, then reports exhaustion once', () => {
    const errors: StreamErrorFrame[] = [];
    watchBook({
      onError: (e) => errors.push(e),
      reconnect: { maxRetries: 4, initialBackoffMs: 100, maxBackoffMs: 300 },
    });
    for (const delay of [50, 100, 150, 150]) {
      const count = sockets().length;
      last().fire('open');
      last().emit(ack); // accepted, but dropped at once: a flapping link
      last().fire('close', { code: 1006 });
      jest.advanceTimersByTime(delay - 1);
      expect(sockets()).toHaveLength(count);
      jest.advanceTimersByTime(1);
      expect(sockets()).toHaveLength(count + 1);
    }
    last().fire('close', { code: 1006 });
    jest.advanceTimersByTime(600_000);
    expect(sockets()).toHaveLength(5);
    expect(errors.map((e) => e.code)).toEqual(['STREAM_RECONNECT_EXHAUSTED']);
  });

  it.each([
    ['an accepted connection', ack, true],
    ['a refused subscription', { type: 'error', code: 'NOT_SUPPORTED', message: 'x' }, false],
    ['an auth reply alone', { type: 'auth', status: 'ok' }, false],
    ['an unknown frame', { type: 'mystery' }, false],
    ['a malformed book', { type: 'update', venue: 'polymarket', marketId: 'M' }, false],
    ["another market's acceptance", { ...ack, marketId: 'other' }, false],
    ['data without an acceptance', { ...ack, type: 'update', data: book }, true],
  ])('after 60s, %s restores the retry budget: %p', (_label, frame, restored) => {
    watchBook({ reconnect: { maxRetries: 1 } });
    for (let i = 0; i < 2; i++) {
      last().fire('open');
      last().emit(frame);
      jest.advanceTimersByTime(60_000);
      last().fire('close', { code: 1001 });
      jest.advanceTimersByTime(1_000);
    }
    expect(sockets()).toHaveLength(restored ? 3 : 2);
  });

  it.each([4001, 4002, 4004])('never retries close code %i and says why', (code) => {
    const errors: StreamErrorFrame[] = [];
    watchBook({ onError: (e) => errors.push(e) });
    last().fire('close', { code });
    jest.advanceTimersByTime(600_000);
    expect(sockets()).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'STREAM_CLOSED' });
    expect(errors[0]!.message).toContain(String(code));
  });

  it('counts the 60s from the acceptance, not from the open', () => {
    watchBook({ reconnect: { maxRetries: 1 } });
    for (let i = 0; i < 2; i++) {
      last().fire('open');
      jest.advanceTimersByTime(59_000);
      last().emit(ack);
      jest.advanceTimersByTime(2_000);
      last().fire('close', { code: 1001 });
      jest.advanceTimersByTime(1_000);
    }
    expect(sockets()).toHaveLength(2);
  });

  it.each([
    [4001, ['STREAM_CLOSED']],
    [4002, ['STREAM_CLOSED']],
    [1001, []],
  ])('with reconnect: false, close code %i reports %j', (code, expected) => {
    const errors: string[] = [];
    watchBook({ reconnect: false, onError: (e) => errors.push(e.code) });
    last().fire('close', { code });
    jest.advanceTimersByTime(600_000);
    expect(sockets()).toHaveLength(1);
    expect(errors).toEqual(expected);
  });

  it('reconnects a consumer the server dropped for falling behind (1008)', () => {
    watchBook();
    last().fire('close', { code: 1008 });
    jest.advanceTimersByTime(250);
    expect(sockets()).toHaveLength(2);
  });

  it('waits out the auth rate limit (4008)', () => {
    watchBook();
    last().fire('close', { code: 4008 });
    jest.advanceTimersByTime(59_999);
    expect(sockets()).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(sockets()).toHaveLength(2);
  });

  it('caps a backoff that is longer than a timer can hold', () => {
    const setTimer = jest.spyOn(globalThis, 'setTimeout');
    const huge = Number.MAX_SAFE_INTEGER;
    const close = watchBook({ reconnect: { initialBackoffMs: huge, maxBackoffMs: huge } });
    last().fire('close', { code: 1006 });
    // Node turns a delay above 2^31 - 1 into 1 ms, which would reconnect in a tight loop.
    expect(setTimer.mock.calls.at(-1)?.[1]).toBeLessThanOrEqual(2_147_483_647);
    close();
  });

  it('replaces a socket that errors without closing, or never opens', () => {
    watchBook();
    last().fire('error', { message: 'boom' });
    jest.advanceTimersByTime(1_250);
    expect(sockets()).toHaveLength(2);
    expect(sockets()[0]!.closed).toBe(true);
    jest.advanceTimersByTime(15_500);
    expect(sockets()).toHaveLength(3);
  });

  it('counts error then close as one drop', () => {
    watchBook();
    last().fire('error', { message: 'boom' });
    last().fire('close', { code: 1006 });
    jest.advanceTimersByTime(5_000);
    expect(sockets()).toHaveLength(2);
  });

  it('spends an attempt when a replacement cannot be constructed', () => {
    watchBook();
    FakeWebSocket.failures = 1;
    last().fire('close', { code: 1001 });
    jest.advanceTimersByTime(250 + 500);
    expect(sockets()).toHaveLength(2);
  });

  it('close() during the backoff cancels the pending reconnect', () => {
    const close = watchBook();
    last().fire('close', { code: 1001 });
    close();
    jest.advanceTimersByTime(600_000);
    expect(sockets()).toHaveLength(1);
  });

  it.each([
    null,
    undefined,
    42,
    '',
    'not json',
    '[]',
    '{"type":null}',
    '{"type":"update"}',
    'null',
  ])('ignores the malformed frame %p', (data) => {
    const got: unknown[] = [];
    watchBook(undefined, (u) => got.push(u));
    last().fire('open');
    expect(() => last().fire('message', { data })).not.toThrow();
    expect(() => last().fire('message')).not.toThrow();
    expect(got).toEqual([]);
  });
});

describe('onResync', () => {
  const refuse = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    type: 'error',
    code: 'NOT_SUPPORTED',
    message: 'x',
    ...extra,
  });
  const onM = { venue: 'polymarket', marketId: 'M' };
  const onN = { venue: 'polymarket', marketId: 'N' };
  const accepted = (market: Record<string, unknown>) => ({ ...ack, ...market });

  // Two markets on one replacement socket; the last frame of each case settles it.
  it.each([
    ['both accepted', [accepted(onM), accepted(onN)], true],
    ['one accepted, one refused', [accepted(onM), refuse(onN)], true],
    ['one accepted, one refused without a name', [refuse(), accepted(onN)], true],
    [
      'data in place of an acceptance',
      [accepted(onM), { type: 'update', ...onN, data: book }],
      true,
    ],
    ['one still unanswered', [accepted(onM), accepted(onM)], false],
    ['an accepted market failing later', [accepted(onM), refuse(onM)], false],
    ['both refused', [refuse(onM), refuse(onN)], false],
    ['a rejected key', [refuse({ code: 'UNAUTHORIZED' })], false],
    ['an auth reply', [{ type: 'auth', status: 'ok' }], false],
  ])('%s', (_label, frames, fires) => {
    const resyncs: unknown[] = [];
    client().watchOrderBooks({ venue: 'polymarket', marketIds: ['M', 'N'] }, () => {}, {
      onResync: (e) => resyncs.push(e),
    });
    last().fire('open');
    accept(last());
    expect(resyncs).toEqual([]); // the first connection has no gap to report
    last().fire('close', { code: 1001 });
    jest.advanceTimersByTime(250);
    last().fire('open');
    frames.forEach((frame, i) => {
      expect(resyncs).toHaveLength(0);
      last().emit(frame);
      if (i === frames.length - 1) expect(resyncs).toHaveLength(fires ? 1 : 0);
    });
  });

  it('waits for every venue when an accepted venue reports a venue-only error', () => {
    const resyncs: unknown[] = [];
    client().watchAllOrderBooks({ venues: ['Polymarket', 'Kalshi'] }, () => {}, {
      onResync: (e) => resyncs.push(e),
    });
    last().fire('close', { code: 1001 });
    jest.advanceTimersByTime(250);
    last().fire('open');
    last().emit({ type: 'subscribed', channel: 'orderbook:all', venue: 'polymarket' });
    last().emit(refuse({ venue: 'polymarket', channel: 'orderbook' }));
    expect(resyncs).toEqual([]); // Kalshi has not answered yet
    last().emit({ type: 'subscribed', channel: 'orderbook:all', venue: 'kalshi' });
    expect(resyncs).toEqual([{ reason: 'reconnect' }]);
  });

  it('does not run when onError closes the watcher', () => {
    const resyncs: unknown[] = [];
    const close: () => void = client().watchOrderBooks(
      { venue: 'polymarket', marketIds: ['M', 'N'] },
      () => {},
      { onResync: (e) => resyncs.push(e), onError: () => close() },
    );
    last().fire('close', { code: 1001 });
    jest.advanceTimersByTime(250);
    last().fire('open');
    last().emit(accepted(onM));
    last().emit(refuse(onN));
    expect(resyncs).toEqual([]);
  });
});

describe('callers that already handle onClose', () => {
  it('keeps one socket when onClose opens a new watcher, the pattern the docs used to show', () => {
    const errors: StreamErrorFrame[] = [];
    const open = (): void =>
      void watchBook({ onClose: () => open(), onError: (e) => errors.push(e) });
    open();
    for (let drops = 1; drops <= 3; drops++) {
      last().fire('close', { code: drops === 3 ? 4001 : 1001 });
      jest.advanceTimersByTime(600_000);
      expect(sockets()).toHaveLength(drops + 1); // one replacement per drop, never two
    }
    expect(errors.map((e) => e.code)).toEqual(['STREAM_CLOSED']);
  });

  it.each([4001, 4002, 4004])(
    'reports STREAM_CLOSED through onError on fatal close %i when onClose is passed without reconnect',
    (code) => {
      const closes: Array<{ code?: number; reason?: string }> = [];
      const errors: StreamErrorFrame[] = [];
      watchBook({ onClose: (e) => closes.push(e), onError: (e) => errors.push(e) });
      last().fire('close', { code });
      jest.advanceTimersByTime(600_000);
      expect(sockets()).toHaveLength(1);
      expect(closes).toEqual([{ code }]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ code: 'STREAM_CLOSED' });
      expect(errors[0]!.message).toContain(String(code));
    },
  );

  it('gets both with an explicit reconnect policy, and neither with reconnect: false', () => {
    const closes: unknown[] = [];
    watchBook({ onClose: (e) => closes.push(e), reconnect: {} });
    last().fire('close', { code: 1001, reason: 'going away' });
    jest.advanceTimersByTime(1_000);
    expect(closes).toEqual([{ code: 1001, reason: 'going away' }]);
    expect(sockets()).toHaveLength(2);
    last().fire('open');

    watchBook({ reconnect: false });
    last().fire('close', { code: 1001 });
    jest.advanceTimersByTime(600_000);
    expect(sockets()).toHaveLength(3); // the dropped third socket is not replaced
  });
});
