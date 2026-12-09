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
