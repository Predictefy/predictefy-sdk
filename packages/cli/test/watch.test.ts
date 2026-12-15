// The streaming family. A watch command subscribes, prints frames until the signal aborts,
// then unsubscribes and closes — and it never invents an API envelope for --json.
import { getEventListeners } from 'node:events';
import { describe, expect, it, jest } from '@jest/globals';
import { runCli } from '../src/index.js';
import { harness, mockSdk } from './helpers.js';

const KEY = { PREDICTEFY_API_KEY: 'pk_test' };

const BOOK_FRAME = {
  venue: 'polymarket',
  marketId: 'tok-1',
  type: 'snapshot',
  book: { bids: [{ price: 0.4, size: 10 }], asks: [{ price: 0.6, size: 5 }] },
};

/** Drive one watch verb: deliver frames on subscribe, then abort so the command returns. */
function session(controller: AbortController, frames: unknown[]) {
  const close = jest.fn();
  return {
    close,
    open: jest.fn((...args: unknown[]) => {
      const callback = args.find((arg) => typeof arg === 'function') as
        | ((frame: unknown) => void)
        | undefined;
      for (const frame of frames) callback?.(frame);
      controller.abort();
      return close;
    }),
  };
}

describe('watch', () => {
  it('removes the SIGINT listener when client creation fails', async () => {
    const { client } = mockSdk();
    const { deps, stderr } = harness(client, {
      env: KEY,
      createClient: () => {
        throw new Error('client creation failed');
      },
    });
    const before = process.listeners('SIGINT');

    try {
      expect(await runCli(['watch', 'orderbook', 'tok-1', '--venue', 'polymarket'], deps)).toBe(1);
      expect(stderr.join('')).toContain('client creation failed');
      expect(process.listeners('SIGINT')).toEqual(before);
    } finally {
      for (const listener of process.listeners('SIGINT')) {
        if (!before.includes(listener)) process.removeListener('SIGINT', listener);
      }
    }
  });

  it('subscribes, prints a human summary, and closes on abort', async () => {
    const controller = new AbortController();
    const { client, watch } = mockSdk();
    const { close, open } = session(controller, [BOOK_FRAME]);
    watch.watchOrderBook.mockImplementation(open);
    const { deps, stdout } = harness(client, { env: KEY, signal: controller.signal });

    expect(await runCli(['watch', 'orderbook', 'tok-1', '--venue', 'polymarket'], deps)).toBe(0);

    expect(watch.watchOrderBook).toHaveBeenCalledWith(
      { venue: 'polymarket', marketId: 'tok-1' },
      expect.any(Function),
      expect.objectContaining({ onError: expect.any(Function), onClose: expect.any(Function) }),
    );
    expect(stdout.join('')).toBe('polymarket tok-1 snapshot bids=1 asks=1\n');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('--raw emits one JSON frame per line', async () => {
    const controller = new AbortController();
    const { client, watch } = mockSdk();
    watch.watchOrderBook.mockImplementation(session(controller, [BOOK_FRAME]).open);
    const { deps, stdout } = harness(client, { env: KEY, signal: controller.signal });

    expect(
      await runCli(['watch', 'orderbook', 'tok-1', '--venue', 'polymarket', '--raw'], deps),
    ).toBe(0);
    expect(stdout.join('')).toBe(`${JSON.stringify(BOOK_FRAME)}\n`);
  });

  it('streams trades, prices, and feed tickers with their own params', async () => {
    const { client, watch } = mockSdk();

    const trades = new AbortController();
    watch.watchTrades.mockImplementation(session(trades, []).open);
    expect(
      await runCli(
        ['watch', 'trades', 'tok-1', '--venue', 'polymarket'],
        harness(client, { env: KEY, signal: trades.signal }).deps,
      ),
    ).toBe(0);
    expect(watch.watchTrades).toHaveBeenCalledWith(
      { venue: 'polymarket', marketId: 'tok-1' },
      expect.any(Function),
      expect.objectContaining({ onError: expect.any(Function), onClose: expect.any(Function) }),
    );

    expect(watch.watchTrades.mock.calls[0]?.[0]).not.toHaveProperty('status');

    const prices = new AbortController();
    watch.watchPrices.mockImplementation(session(prices, []).open);
    expect(
      await runCli(
        ['watch', 'price', 'm1', '--venue', 'rain', '--market-address', '0xfeed'],
        harness(client, { env: KEY, signal: prices.signal }).deps,
      ),
    ).toBe(0);
    expect(watch.watchPrices).toHaveBeenCalledWith(
      { venue: 'rain', marketId: 'm1', marketAddress: '0xfeed' },
      expect.any(Function),
      expect.objectContaining({ onError: expect.any(Function), onClose: expect.any(Function) }),
    );

    const ticker = new AbortController();
    watch.watchFeedTicker.mockImplementation(session(ticker, []).open);
    expect(
      await runCli(
        ['watch', 'feed-ticker', 'binance', 'BTC/USDT'],
        harness(client, { env: KEY, signal: ticker.signal }).deps,
      ),
    ).toBe(0);
    expect(watch.watchFeedTicker).toHaveBeenCalledWith(
      { feed: 'binance', symbol: 'BTC/USDT' },
      expect.any(Function),
      expect.objectContaining({ onError: expect.any(Function), onClose: expect.any(Function) }),
    );
  });

  it.each(['pending', 'all', 'confirmed'])(
    'passes explicit trade status %s and preserves --raw output',
    async (status) => {
      const controller = new AbortController();
      const { client, watch } = mockSdk();
      const frames = [
        {
          venue: 'polymarket',
          marketId: 'tok-1',
          trade: { id: 't1' },
          status: 'pending',
          provenance: 'mempool',
          seenAt: '2026-09-15T00:00:00Z',
        },
        {
          venue: 'polymarket',
          marketId: 'tok-1',
          trade: { id: 't1' },
          status: 'dropped',
          dropReason: 'reverted',
          provenance: 'mempool',
        },
        {
          venue: 'polymarket',
          marketId: 'tok-1',
          trade: { id: 't1' },
          status: 'confirmed',
          blockNumber: 78_000_000,
          provenance: 'mempool',
        },
      ];
      const { close, open } = session(controller, frames);
      watch.watchTrades.mockImplementation(open);
      const { deps, stdout } = harness(client, { env: KEY, signal: controller.signal });

      expect(
        await runCli(
          ['watch', 'trades', 'tok-1', '--venue', 'polymarket', '--status', status, '--raw'],
          deps,
        ),
      ).toBe(0);
      expect(watch.watchTrades).toHaveBeenCalledWith(
        { venue: 'polymarket', marketId: 'tok-1', status },
        expect.any(Function),
        expect.objectContaining({ onError: expect.any(Function), onClose: expect.any(Function) }),
      );
      expect(stdout.join('')).toBe(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''));
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it('renders distinct human lines for pending, dropped, confirmed, and native trades', async () => {
    const controller = new AbortController();
    const { client, watch } = mockSdk();
    const trade = { id: 't1', price: 0.4, shares: 10, type: 'Buy' };
    const frames = [
      {
        venue: 'polymarket',
        marketId: 'tok-1',
        status: 'pending',
        provenance: 'mempool',
        seenAt: '2026-09-15T00:00:00Z',
        trade,
      },
      {
        venue: 'polymarket',
        marketId: 'tok-1',
        status: 'dropped',
        dropReason: 'reverted',
        provenance: 'mempool',
        trade,
      },
      {
        venue: 'polymarket',
        marketId: 'tok-1',
        status: 'dropped',
        dropReason: 'timeout',
        provenance: 'mempool',
        trade,
      },
      {
        venue: 'polymarket',
        marketId: 'tok-1',
        status: 'confirmed',
        blockNumber: 78_000_000,
        provenance: 'mempool',
        trade,
      },
      {
        venue: 'polymarket',
        marketId: 'tok-1',
        trade,
      },
    ];
    const { close, open } = session(controller, frames);
    watch.watchTrades.mockImplementation(open);
    const { deps, stdout } = harness(client, { env: KEY, signal: controller.signal });

    expect(
      await runCli(['watch', 'trades', 'tok-1', '--venue', 'polymarket', '--status', 'all'], deps),
    ).toBe(0);
    expect(close).toHaveBeenCalledTimes(1);

    const payload = JSON.stringify(trade);
    const lines = stdout.join('').trimEnd().split('\n');
    expect(lines).toEqual([
      `polymarket tok-1 trade status=pending provenance=mempool seenAt=2026-09-15T00:00:00Z ${payload}`,
      `polymarket tok-1 trade status=dropped dropReason=reverted provenance=mempool ${payload}`,
      `polymarket tok-1 trade status=dropped dropReason=timeout provenance=mempool ${payload}`,
      `polymarket tok-1 trade status=confirmed blockNumber=78000000 provenance=mempool ${payload}`,
      `polymarket tok-1 trade ${payload}`,
    ]);
    expect(new Set(lines).size).toBe(lines.length);
  });

  it('sanitizes malformed or adversarial trade lifecycle metadata without breaking line framing', async () => {
    const controller = new AbortController();
    const { client, watch } = mockSdk();
    const trade = { id: 't-edge' };
    const frames = [
      {
        venue: 'polymarket',
        marketId: 'tok-1',
        status: '   ',
        dropReason: null,
        blockNumber: Number.POSITIVE_INFINITY,
        provenance: 42,
        seenAt: '',
        trade,
      },
      {
        venue: 'polymarket',
        marketId: 'tok-1',
        status: 'dropped',
        dropReason: 'reverted\nforged line',
        blockNumber: -5,
        trade,
      },
      {
        venue: 'polymarket',
        marketId: 'tok-1',
        status: 'confirmed',
        blockNumber: 0,
        trade,
      },
      null,
    ];
    watch.watchTrades.mockImplementation(session(controller, frames).open);
    const { deps, stdout } = harness(client, { env: KEY, signal: controller.signal });

    expect(await runCli(['watch', 'trades', 'tok-1', '--venue', 'polymarket'], deps)).toBe(0);
    const payload = JSON.stringify(trade);
    const lines = stdout.join('').trimEnd().split('\n');
    expect(lines).toEqual([
      `polymarket tok-1 trade ${payload}`,
      `polymarket tok-1 trade status=dropped dropReason="reverted\\nforged line" ${payload}`,
      `polymarket tok-1 trade status=confirmed blockNumber=0 ${payload}`,
      'null',
    ]);
  });

  it('rejects an invalid trade status with Commander choices before subscribing', async () => {
    const { client, watch } = mockSdk();
    const { deps, stderr } = harness(client, { env: KEY });

    expect(
      await runCli(
        ['watch', 'trades', 'tok-1', '--venue', 'polymarket', '--status', 'invalid'],
        deps,
      ),
    ).not.toBe(0);
    expect(stderr.join('')).toContain("argument 'invalid' is invalid");
    expect(stderr.join('')).toContain('Allowed choices are confirmed, all, pending');
    expect(watch.watchTrades).not.toHaveBeenCalled();
  });

  // The entitlement is re-checked while the socket is open, so a denial arrives as an error
  // FRAME on a socket that stays open. Printing it is what keeps that from looking like a
  // quiet market.
  it('prints arbitrage stream error frames instead of failing silently', async () => {
    const controller = new AbortController();
    const { client, watch } = mockSdk();
    const close = jest.fn();
    watch.watchArbitrage.mockImplementation((...args: unknown[]) => {
      const options = args[1] as { onError?: (error: unknown) => void };
      options?.onError?.({
        type: 'error',
        code: 'PLAN_UPGRADE_REQUIRED',
        message: 'arbitrage requires an entitling plan',
      });
      controller.abort();
      return close;
    });
    const { deps, stderr } = harness(client, { env: KEY, signal: controller.signal });

    expect(await runCli(['watch', 'arbitrage'], deps)).toBe(0);
    expect(stderr.join('')).toContain('PLAN_UPGRADE_REQUIRED');
    expect(stderr.join('')).toContain('entitling plan');
    expect(close).toHaveBeenCalledTimes(1);
  });

  // A dropped socket used to leave the process alive, silent, and exiting 0 on Ctrl-C —
  // indistinguishable from a market that simply went quiet.
  it('exits non-zero and names the close when the stream ends without Ctrl-C', async () => {
    const controller = new AbortController();
    const { client, watch } = mockSdk();
    const close = jest.fn();
    watch.watchOrderBook.mockImplementation((...args: unknown[]) => {
      const options = args[2] as { onClose?: (event: unknown) => void };
      options?.onClose?.({ code: 4001, reason: 'unauthorized' });
      return close;
    });
    const { deps, stderr } = harness(client, { env: KEY, signal: controller.signal });

    expect(await runCli(['watch', 'orderbook', 'tok-1', '--venue', 'polymarket'], deps)).toBe(1);
    expect(stderr.join('')).toContain('closed before Ctrl-C');
    expect(stderr.join('')).toContain('4001');
    expect(close).toHaveBeenCalledTimes(1);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('prints a stream error frame on every verb, not only arbitrage', async () => {
    const controller = new AbortController();
    const { client, watch } = mockSdk();
    watch.watchTrades.mockImplementation((...args: unknown[]) => {
      const options = args[2] as { onError?: (error: unknown) => void };
      options?.onError?.({ type: 'error', code: 'NOT_SUPPORTED', message: 'venue has no tape' });
      controller.abort();
      return jest.fn();
    });
    const { deps, stderr } = harness(client, { env: KEY, signal: controller.signal });

    expect(await runCli(['watch', 'trades', 'tok-1', '--venue', 'smarkets'], deps)).toBe(0);
    expect(stderr.join('')).toContain('NOT_SUPPORTED');
    expect(stderr.join('')).toContain('venue has no tape');
  });

  it('rejects --json because a stream has no single envelope', async () => {
    const controller = new AbortController();
    controller.abort();
    const { client } = mockSdk();
    const { deps, stderr } = harness(client, { env: KEY, signal: controller.signal });

    expect(
      await runCli(['watch', 'orderbook', 'tok-1', '--venue', 'polymarket', '--json'], deps),
    ).toBe(2);
    expect(stderr.join('')).toContain('does not have one API envelope');
  });
});

// The suite above mocks the SDK verb. This one goes through the REAL SDK client with only the
// socket faked, so it also proves the CLI wires `webSocket` through to Predictefy and that a
// hosted frame reaches stdout.
describe('watch over a real SDK client', () => {
  class FakeSocket {
    static last: FakeSocket | undefined;
    readonly sent: string[] = [];
    readyState = 1;
    closed = false;
    private listeners: Record<string, ((event?: { data?: unknown }) => void)[]> = {};

    constructor(readonly url: string) {
      FakeSocket.last = this;
    }
    addEventListener(type: string, handler: (event?: { data?: unknown }) => void): void {
      (this.listeners[type] ??= []).push(handler);
    }
    removeEventListener(type: string, handler: (event?: { data?: unknown }) => void): void {
      this.listeners[type] = (this.listeners[type] ?? []).filter((entry) => entry !== handler);
    }
    send(payload: string): void {
      this.sent.push(payload);
    }
    close(): void {
      this.closed = true;
    }
    emit(type: string, event: { data?: unknown } = {}): void {
      for (const handler of this.listeners[type] ?? []) handler(event);
    }
  }

  it('authenticates, subscribes, prints a frame, then unsubscribes and closes', async () => {
    const controller = new AbortController();
    const frame = {
      type: 'snapshot',
      venue: 'polymarket',
      marketId: 'tok-1',
      data: { bids: [{ price: 0.4, size: 10 }], asks: [], timestamp: 1 },
    };
    const stdout: string[] = [];
    const run = runCli(['watch', 'orderbook', 'tok-1', '--venue', 'polymarket'], {
      env: { PREDICTEFY_API_KEY: 'pk_test' },
      webSocket: FakeSocket as unknown as never,
      signal: controller.signal,
      stdout: (text) => stdout.push(text),
      stderr: () => undefined,
    });

    // Let the command open the socket before driving it.
    await new Promise((resolve) => setImmediate(resolve));
    const socket = FakeSocket.last!;
    socket.emit('open');
    socket.emit('message', { data: JSON.stringify(frame) });
    controller.abort();

    expect(await run).toBe(0);
    const frames = socket.sent.map((entry) => JSON.parse(entry) as Record<string, unknown>);
    // The key rides the SAFE first-frame handshake, never the URL.
    expect(socket.url).not.toContain('pk_test');
    expect(frames[0]).toEqual({ op: 'auth', apiKey: 'pk_test' });
    expect(frames[1]).toEqual({
      op: 'subscribe',
      channel: 'orderbook',
      venue: 'polymarket',
      marketId: 'tok-1',
    });
    expect(stdout.join('')).toBe('polymarket tok-1 snapshot bids=1 asks=0\n');
    expect(frames.at(-1)).toEqual({
      op: 'unsubscribe',
      channel: 'orderbook',
      venue: 'polymarket',
      marketId: 'tok-1',
    });
    expect(socket.closed).toBe(true);
  });

  it('renders distinct human lines for pending, reverted, and confirmed trade frames from the real SDK', async () => {
    const controller = new AbortController();
    const tradeData = {
      id: 't1',
      time: '2026-09-15T00:00:00Z',
      timestamp: 1_789_430_400_000,
      type: 'Buy',
      usd: 4,
      outcome: 'Yes',
      shares: 10,
      price: 0.4,
      maker: 'polymarket',
      transactionHash: '0xabc',
    };
    const stdout: string[] = [];
    const run = runCli(['watch', 'trades', 'tok-1', '--venue', 'polymarket', '--status', 'all'], {
      env: { PREDICTEFY_API_KEY: 'pk_test' },
      webSocket: FakeSocket,
      signal: controller.signal,
      stdout: (text) => stdout.push(text),
      stderr: () => undefined,
    });

    await new Promise((resolve) => setImmediate(resolve));
    const socket = FakeSocket.last!;
    socket.emit('open');
    socket.emit('message', {
      data: JSON.stringify({
        type: 'trade',
        venue: 'polymarket',
        marketId: 'tok-1',
        status: 'pending',
        provenance: 'mempool',
        seenAt: '2026-09-15T00:00:00Z',
        data: tradeData,
      }),
    });
    socket.emit('message', {
      data: JSON.stringify({
        type: 'trade',
        venue: 'polymarket',
        marketId: 'tok-1',
        status: 'dropped',
        dropReason: 'reverted',
        provenance: 'mempool',
        data: tradeData,
      }),
    });
    socket.emit('message', {
      data: JSON.stringify({
        type: 'trade',
        venue: 'polymarket',
        marketId: 'tok-1',
        status: 'confirmed',
        blockNumber: 78_000_000,
        provenance: 'mempool',
        data: tradeData,
      }),
    });
    controller.abort();

    expect(await run).toBe(0);
    const payload = JSON.stringify(tradeData);
    const lines = stdout.join('').trimEnd().split('\n');
    expect(lines).toEqual([
      `polymarket tok-1 trade status=pending provenance=mempool seenAt=2026-09-15T00:00:00Z ${payload}`,
      `polymarket tok-1 trade status=dropped dropReason=reverted provenance=mempool ${payload}`,
      `polymarket tok-1 trade status=confirmed blockNumber=78000000 provenance=mempool ${payload}`,
    ]);
    expect(lines[0]).not.toBe(lines[1]);
    expect(lines[1]).not.toBe(lines[2]);
  });

  // The hosted stream requires the key. Without one the server closed 4001 and the command
  // hung with zero output; it must fail fast instead, before a socket exists.
  it('fails fast with a named error when no API key is configured', async () => {
    const controller = new AbortController();
    FakeSocket.last = undefined;
    const stderr: string[] = [];
    const code = await runCli(['watch', 'orderbook', 'tok-1', '--venue', 'polymarket'], {
      env: {},
      webSocket: FakeSocket as unknown as never,
      signal: controller.signal,
      stdout: () => undefined,
      stderr: (text) => stderr.push(text),
    });

    expect(code).toBe(1);
    expect(stderr.join('')).toContain('API key');
    expect(FakeSocket.last).toBeUndefined();
  });
});
