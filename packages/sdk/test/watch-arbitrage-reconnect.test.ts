// Executable spec for the reconnect state machine watchArbitrage owns.
// The fake clock pins retry, heartbeat, exhaustion, disposal, and REST-resync timing.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Predictefy } from '../src/client.js';
import type {
  ArbitrageStalenessStatus,
  StreamArbitrageFrame,
  StreamErrorFrame,
  WebSocketCtor,
} from '../src/types.js';

type FakeSocketEvent = {
  data?: unknown;
  code?: number;
  reason?: string;
  message?: unknown;
};

type FakeSocketListener = (event?: FakeSocketEvent) => void;

/** The existing watchArbitrage fake, extended to retain every replacement socket. */
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  private messageListeners: FakeSocketListener[] = [];
  private closeListeners: FakeSocketListener[] = [];

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  static reset(): void {
    FakeWebSocket.instances = [];
  }

  addEventListener(type: string, listener: FakeSocketListener): void {
    if (type === 'open') {
      this.readyState = 1;
      listener();
    } else if (type === 'message') {
      this.messageListeners.push(listener);
    } else if (type === 'close') {
      this.closeListeners.push(listener);
    }
  }

  removeEventListener(type: string, listener: FakeSocketListener): void {
    if (type !== 'message') return;
    const index = this.messageListeners.indexOf(listener);
    if (index >= 0) this.messageListeners.splice(index, 1);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  /** Test helper: report a transport drop without calling close() first. */
  emitClose(detail: { code?: number; reason?: string }): void {
    this.closed = true;
    this.readyState = 3;
    for (const listener of this.closeListeners) listener(detail);
  }

  /** Test helper: deliver a complete server frame to the active subscription. */
  emit(message: unknown): void {
    for (const listener of this.messageListeners) {
      listener({ data: JSON.stringify(message) });
    }
  }
}

const Ctor = FakeWebSocket as unknown as WebSocketCtor;
const AUTH_FRAME = JSON.stringify({ op: 'auth', apiKey: 'pk_live_x' });
const SUBSCRIBE_FRAME = JSON.stringify({ op: 'subscribeArbitrage' });

const arbitrageFrame = (publishedAt: string) => ({
  type: 'arbitrage',
  data: {
    exchange: 'router',
    computedAt: publishedAt,
    publishedAt,
    intervalMs: 30_000,
    heartbeatMs: 30_000,
    contracts: 100,
    limit: 10,
    rows: [],
  } satisfies StreamArbitrageFrame,
  ts: Date.parse(publishedAt),
});

function snapshotPart(i: number) {
  const frame = arbitrageFrame('2026-12-17T00:00:00Z');
  return {
    ...frame,
    data: {
      ...frame.data,
      kind: 'snapshot',
      seq: 1,
      limit: 3,
      part: { i, n: 3 },
      rows: [{ clusterId: String(i) }],
    },
  };
}

function socketAt(index: number): FakeWebSocket {
  const socket = FakeWebSocket.instances[index];
  if (!socket) throw new Error(`expected socket ${index} to exist`);
  return socket;
}

function expectAuthenticatedAndSubscribed(socket: FakeWebSocket): void {
  expect(socket.sent.slice(0, 2)).toEqual([AUTH_FRAME, SUBSCRIBE_FRAME]);
}

describe('watchArbitrage reconnect state machine', () => {
  beforeEach(() => {
    FakeWebSocket.reset();
    jest.useFakeTimers();
    // The declared full-jitter formula becomes deterministic at half its cap.
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('backs off with bounded exponential jitter, reconnects, and resubscribes', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    client.watchArbitrage(undefined, {
      reconnect: {
        maxRetries: 3,
        initialBackoffMs: 100,
        maxBackoffMs: 150,
        heartbeatTimeoutMs: 10_000,
      },
    });

    const first = socketAt(0);
    expectAuthenticatedAndSubscribed(first);
    first.emitClose({ code: 1006, reason: 'first drop' });

    // Retry 1 cap is 100 ms; Math.random() = 0.5 makes the delay 50 ms.
    jest.advanceTimersByTime(49);
    expect(FakeWebSocket.instances).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const second = socketAt(1);
    expect(second).not.toBe(first);
    expectAuthenticatedAndSubscribed(second);

    second.emitClose({ code: 1006, reason: 'second drop' });
    // Retry 2's exponential cap would be 200 ms, but maxBackoffMs bounds it at 150.
    jest.advanceTimersByTime(74);
    expect(FakeWebSocket.instances).toHaveLength(2);
    jest.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(3);
    expectAuthenticatedAndSubscribed(socketAt(2));
  });

  it('treats heartbeat silence as a drop and reconnects without a transport close event', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    client.watchArbitrage(undefined, {
      reconnect: {
        maxRetries: 2,
        initialBackoffMs: 100,
        maxBackoffMs: 100,
        heartbeatTimeoutMs: 1_000,
      },
    });

    const first = socketAt(0);
    jest.advanceTimersByTime(999);
    expect(first.closed).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(1);

    // The SDK must own this transition; the fake transport never emits 'close'.
    jest.advanceTimersByTime(1);
    expect(first.closed).toBe(true);
    jest.advanceTimersByTime(49);
    expect(FakeWebSocket.instances).toHaveLength(1);
    jest.advanceTimersByTime(1);

    expect(FakeWebSocket.instances).toHaveLength(2);
    expectAuthenticatedAndSubscribed(socketAt(1));
  });

  it('exhausts retries when every replacement authenticates but never delivers data', () => {
    const errors: StreamErrorFrame[] = [];
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const close = client.watchArbitrage(undefined, {
      onError: (error) => errors.push(error),
      reconnect: { maxRetries: 1, initialBackoffMs: 20, heartbeatTimeoutMs: 100 },
    });
    socketAt(0).emitClose({ code: 1006 });
    jest.advanceTimersByTime(10);
    const replacement = socketAt(1);
    jest.advanceTimersByTime(80);
    replacement.emit({ type: 'auth', status: 'ok' });
    replacement.emit({ type: 'subscribed', channel: 'arbitrage' });
    jest.advanceTimersByTime(20);
    expect(errors.map((error) => error.code)).toEqual(['STREAM_RECONNECT_EXHAUSTED']);
    expect(FakeWebSocket.instances).toHaveLength(2);
    close();
  });

  it('keeps a slow snapshot alive and restores retries after assembly', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const onUpdate = jest.fn();
    const close = client.watchArbitrage(onUpdate, {
      reconnect: { maxRetries: 1, initialBackoffMs: 20, heartbeatTimeoutMs: 100 },
    });
    socketAt(0).emitClose({ code: 1006 });
    jest.advanceTimersByTime(10);
    const replacement = socketAt(1);
    for (const i of [1, 3, 2]) {
      jest.advanceTimersByTime(80);
      expect(replacement.closed).toBe(false);
      expect(onUpdate).not.toHaveBeenCalled();
      replacement.emit(snapshotPart(i));
    }
    expect(onUpdate).toHaveBeenCalledTimes(1);
    replacement.emitClose({ code: 1006 });
    jest.advanceTimersByTime(10);
    expectAuthenticatedAndSubscribed(socketAt(2));
    close();
  });

  it('times out duplicate parts without restoring retries for partial progress', () => {
    const errors: StreamErrorFrame[] = [];
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const close = client.watchArbitrage(undefined, {
      onError: (error) => errors.push(error),
      reconnect: { maxRetries: 1, initialBackoffMs: 20, heartbeatTimeoutMs: 100 },
    });
    socketAt(0).emitClose({ code: 1006 });
    jest.advanceTimersByTime(10);
    const replacement = socketAt(1);
    replacement.emit(snapshotPart(1));
    jest.advanceTimersByTime(80);
    replacement.emit(snapshotPart(2));
    for (let i = 0; i < 2; i++) {
      jest.advanceTimersByTime(40);
      replacement.emit(snapshotPart(2));
    }
    expect(replacement.closed).toBe(false);
    jest.advanceTimersByTime(20);
    expect(replacement.closed).toBe(true);
    expect(errors.map((error) => error.code)).toEqual(['STREAM_RECONNECT_EXHAUSTED']);
    close();
  });

  it('restores the retry budget once a replacement delivers a snapshot', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const close = client.watchArbitrage(undefined, {
      reconnect: { maxRetries: 1, initialBackoffMs: 20 },
    });
    socketAt(0).emitClose({ code: 1006 });
    jest.advanceTimersByTime(10);
    socketAt(1).emit(arbitrageFrame(new Date().toISOString()));
    socketAt(1).emitClose({ code: 1006 });
    jest.advanceTimersByTime(10);
    expectAuthenticatedAndSubscribed(socketAt(2));
    close();
  });

  it('ignores JSON null on every stream without throwing from the socket listener', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const closes = [
      client.watchFeedTicker({ feed: 'binance', symbol: 'BTC/USDT' }),
      client.watchOrderBook({ venue: 'polymarket', marketId: 'abc' }),
      client.watchTrades({ venue: 'sxbet', marketId: 'abc' }),
      client.watchPrices({ venue: 'rain', marketId: 'abc', marketAddress: '0xabc' }),
      client.watchArbitrage(),
    ];
    for (const socket of FakeWebSocket.instances) expect(() => socket.emit(null)).not.toThrow();
    for (const close of closes) close();
  });

  it('stops after maxRetries and reports one terminal reconnect error', () => {
    const errors: StreamErrorFrame[] = [];
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    client.watchArbitrage(undefined, {
      onError: (error) => errors.push(error),
      reconnect: {
        maxRetries: 2,
        initialBackoffMs: 100,
        maxBackoffMs: 100,
        heartbeatTimeoutMs: 10_000,
      },
    });

    socketAt(0).emitClose({ code: 1006, reason: 'initial socket failed' });
    jest.advanceTimersByTime(50);
    socketAt(1).emitClose({ code: 1006, reason: 'retry 1 failed' });
    jest.advanceTimersByTime(50);
    socketAt(2).emitClose({ code: 1006, reason: 'retry 2 failed' });

    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toEqual(
      expect.objectContaining({
        type: 'error',
        code: 'STREAM_RECONNECT_EXHAUSTED',
        message: expect.any(String),
        channel: 'arbitrage',
      }),
    );
    expect(jest.getTimerCount()).toBe(0);

    jest.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(errors).toHaveLength(1);
  });

  it.each([4001, 4002, 4004])('never retries close code %i and says why', (code) => {
    const errors: StreamErrorFrame[] = [];
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    client.watchArbitrage(undefined, { onError: (error) => errors.push(error) });
    socketAt(0).emitClose({ code });
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(600_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'STREAM_CLOSED', channel: 'arbitrage' });
    expect(errors[0]!.message).toContain(String(code));
  });

  it('waits out the auth rate limit (4008) instead of spending the budget inside it', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const close = client.watchArbitrage();
    socketAt(0).emitClose({ code: 4008 });
    jest.advanceTimersByTime(59_999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    close();
  });

  it('keeps the process alive during the backoff', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const setTimer = jest.spyOn(globalThis, 'setTimeout');
    const close = client.watchArbitrage();
    socketAt(0).emitClose({ code: 1006 });
    // The dropped socket no longer holds the event loop open, so this timer has to.
    const backoff = setTimer.mock.results.at(-1)?.value as NodeJS.Timeout;
    expect(backoff.hasRef()).toBe(true);
    close();
  });

  it('honors windows longer than a timer can hold instead of firing at once', () => {
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const setTimer = jest.spyOn(globalThis, 'setTimeout');
    const statuses: ArbitrageStalenessStatus[] = [];
    const close = client.watchArbitrage(undefined, {
      onStalenessChange: (status) => statuses.push(status),
      reconnect: {
        initialBackoffMs: Number.MAX_SAFE_INTEGER,
        maxBackoffMs: Number.MAX_SAFE_INTEGER,
        heartbeatTimeoutMs: Number.MAX_SAFE_INTEGER,
      },
      staleness: { staleAfterMs: Number.MAX_SAFE_INTEGER },
    });
    socketAt(0).emit(arbitrageFrame(new Date().toISOString()));
    socketAt(0).emitClose({ code: 1006 });
    // Node turns a delay above 2^31 - 1 into 1 ms; the fake clock does not, so check the delays.
    const delays = setTimer.mock.calls.map(([, ms]) => ms ?? 0);
    expect(delays.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
    expect(statuses).toEqual([]);
    close();
  });

  it('close() cancels a pending reconnect and prevents another socket', () => {
    const errors: StreamErrorFrame[] = [];
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    const close = client.watchArbitrage(undefined, {
      onError: (error) => errors.push(error),
      reconnect: {
        maxRetries: 3,
        initialBackoffMs: 100,
        maxBackoffMs: 100,
        heartbeatTimeoutMs: 10_000,
      },
    });

    socketAt(0).emitClose({ code: 1006, reason: 'drop before disposal' });
    expect(jest.getTimerCount()).toBeGreaterThan(0);

    close();
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(10_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(errors).toHaveLength(0);
  });

  it('calls onResync only after each default-policy replacement is resubscribed', () => {
    const framesSeenByResync: string[][] = [];
    const onResync = jest.fn(() => {
      const replacement = socketAt(FakeWebSocket.instances.length - 1);
      framesSeenByResync.push([...replacement.sent]);
    });
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    client.watchArbitrage(undefined, { onResync });

    expect(onResync).not.toHaveBeenCalled();
    socketAt(0).emitClose({ code: 1006, reason: 'first drop' });
    expect(onResync).not.toHaveBeenCalled();
    jest.advanceTimersByTime(249);
    expect(onResync).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);

    expect(onResync).toHaveBeenCalledTimes(1);
    expect(framesSeenByResync[0]).toEqual([AUTH_FRAME, SUBSCRIBE_FRAME]);

    socketAt(1).emitClose({ code: 1006, reason: 'second drop' });
    expect(onResync).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(499);
    expect(onResync).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);

    expect(onResync).toHaveBeenCalledTimes(2);
    expect(framesSeenByResync[1]).toEqual([AUTH_FRAME, SUBSCRIBE_FRAME]);
  });

  it('reports frozen publishedAt content as stale, then reports recovery without reconnecting', () => {
    const publishedAt = '2026-08-26T00:00:00.000Z';
    const recoveredAt = '2026-08-26T00:01:30.000Z';
    jest.setSystemTime(new Date(publishedAt));
    const statuses: ArbitrageStalenessStatus[] = [];
    const client = new Predictefy({ apiKey: 'pk_live_x', webSocket: Ctor });
    client.watchArbitrage(undefined, {
      onStalenessChange: (status) => statuses.push(status),
      reconnect: { heartbeatTimeoutMs: 300_000 },
      staleness: { staleAfterMs: 90_000 },
    });

    const socket = socketAt(0);
    socket.emit(arbitrageFrame(publishedAt));
    // Replayed frames keep socket liveness fresh but do not advance content time.
    jest.advanceTimersByTime(30_000);
    socket.emit(arbitrageFrame(publishedAt));
    jest.advanceTimersByTime(30_000);
    socket.emit(arbitrageFrame(publishedAt));
    jest.advanceTimersByTime(29_999);
    expect(statuses).toEqual([]);

    jest.advanceTimersByTime(1);
    expect(statuses).toEqual([{ status: 'stale', publishedAt, ageMs: 90_000 }]);
    expect(socket.closed).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(1);

    socket.emit(arbitrageFrame(recoveredAt));
    expect(statuses).toEqual([
      { status: 'stale', publishedAt, ageMs: 90_000 },
      { status: 'recovered', publishedAt: recoveredAt },
    ]);
    expect(socket.closed).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});
