import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { runCli } from '../src/index.js';
import { harness, mockSdk } from './helpers.js';

const delivery = (id: string) => ({
  id,
  event: 'matcher.run.completed',
  payload: { runId: `match-${id}` },
  status: 'delivered',
  createdAt: '2026-08-02T00:00:00.000Z',
  deliveredAt: '2026-08-02T00:00:01.000Z',
});

const listenArgs = (url: string) => [
  'webhooks',
  'listen',
  '--endpoint',
  'wh-existing',
  '--forward',
  url,
];
const forwardUrl = 'http://localhost:4321/hook';

afterEach(() => {
  jest.useRealTimers();
});

describe('webhooks listen --forward', () => {
  it('gives up on a stuck local server after 10 seconds and forwards the next delivery', async () => {
    jest.useFakeTimers();
    const controller = new AbortController();
    const { client, webhooks } = mockSdk();
    webhooks.deliveries.mockResolvedValueOnce({
      deliveries: [delivery('11'), delivery('12')],
      nextCursor: '12',
    });
    let reached!: () => void;
    const firstRequest = new Promise<void>((resolve) => (reached = resolve));
    const forward = jest.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    // The first request is accepted and never answered.
    forward.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
          reached();
        }),
    );
    const { deps, stderr } = harness(client, {
      fetch: forward,
      signal: controller.signal,
      sleep: async () => controller.abort(),
    });

    const run = runCli(listenArgs(forwardUrl), deps);
    await firstRequest; // Config is read with real I/O, which fake timers do not wait for.
    await jest.advanceTimersByTimeAsync(9_999);
    const warningsBeforeDeadline = stderr.join('');
    await jest.advanceTimersByTimeAsync(1);
    const callsAfterDeadline = forward.mock.calls.length;
    const pendingTimers = jest.getTimerCount();
    controller.abort(); // Ends the run on the old code too, so a failure is an assertion.

    expect(await run).toBe(0);
    expect(warningsBeforeDeadline).toBe('');
    expect(callsAfterDeadline).toBe(2);
    expect(pendingTimers).toBe(0);
    expect(stderr.join('')).toBe(
      'warning: forward failed for delivery 11: no response within 10 seconds\n',
    );
  });

  it('stops forwarding the rest of the page once the listener is interrupted', async () => {
    const controller = new AbortController();
    const { client, webhooks } = mockSdk();
    webhooks.deliveries.mockResolvedValueOnce({
      deliveries: [delivery('11'), delivery('12'), delivery('13')],
      nextCursor: '13',
    });
    const forward = jest.fn<typeof fetch>(async () => {
      controller.abort();
      throw new Error('interrupted');
    });
    const { deps, stderr } = harness(client, { fetch: forward, signal: controller.signal });

    expect(await runCli(listenArgs(forwardUrl), deps)).toBe(0);
    expect(forward).toHaveBeenCalledTimes(1);
    expect(stderr.join('')).toBe('warning: forward failed for delivery 11: interrupted\n');
  });

  it.each(['http://user:hunter2pw@localhost:4321/hook', 'http://user@127.0.0.1:4321/hook'])(
    'refuses a forward URL with credentials before any request (%#)',
    async (url) => {
      const controller = new AbortController();
      const { client, webhooks } = mockSdk();
      webhooks.deliveries.mockImplementation(async () => {
        controller.abort();
        return { deliveries: [], nextCursor: null };
      });
      const { deps, stderr } = harness(client, { signal: controller.signal });

      expect(await runCli(listenArgs(url), deps)).toBe(2);
      expect(webhooks.deliveries).not.toHaveBeenCalled();
      expect(stderr.join('')).toContain('--forward must not contain a username or password');
      expect(stderr.join('')).not.toContain('user:');
      expect(stderr.join('')).not.toContain('hunter2pw');
    },
  );
});

describe('webhooks listen shutdown', () => {
  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
    'deletes the temporary endpoint and removes its listeners on %s',
    async (name) => {
      const before = process.listenerCount(name);
      const { client, webhooks } = mockSdk();
      webhooks.deliveries.mockResolvedValue({ deliveries: [], nextCursor: null });
      let polls = 0;
      const { deps } = harness(client, {
        sleep: async () => {
          // The second poll ends a run that ignored the signal.
          if (++polls > 1) throw new Error(`${name} was ignored`);
          process.emit(name, name);
        },
      });

      expect(await runCli(['webhooks', 'listen'], deps)).toBe(0);
      expect(webhooks.delete).toHaveBeenCalledTimes(1);
      expect(process.listenerCount(name)).toBe(before);
    },
  );
});
