// conditional.test.ts — one test per conditional (take-profit / stop-loss) method: path, verb,
// query, idempotency header, body, and envelope unwrapping, plus the client-fire loop. Every
// request uses the injected fetch fake, so there is no network. The family lives on the ISOLATED
// execution origin, so each assertion also pins that it never reaches the reads API.
import { describe, expect, it } from '@jest/globals';
import { Predictefy, ValidationError } from '../src/index.js';
import type { ConditionalOrder, ExecArmConditionalParams } from '../src/types.js';
import { apiError, fakeFetch, ok, parseUrl } from './helpers.js';

const KEY = 'pk_test_conditional';
const READS = 'https://reads.example.test';
const EXEC = 'https://exec.example.test';
const EXECUTION_ID = '11111111-1111-4111-8111-111111111111';
const CONDITIONAL_ID = '22222222-2222-4222-8222-222222222222';
const SECOND_CONDITIONAL_ID = '44444444-4444-4444-8444-444444444444';

function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: KEY, baseUrl: READS, execBaseUrl: EXEC, fetch: fn });
}

const trigger = {
  when: 'at_or_below' as const,
  price: 0.4,
  reference: 'mark' as const,
  confirmations: 2,
  dwellMs: 2000,
  maxSpread: 0.1,
  minSize: 1,
  tpsl: 'sl' as const,
};

const armed: ConditionalOrder = {
  armCountry: 'US',
  createdAt: '2026-09-05T00:00:00.000Z',
  executionId: EXECUTION_ID,
  expiresAt: '2026-11-01T00:00:00.000Z',
  fireAttempts: 0,
  fireMode: 'client',
  id: CONDITIONAL_ID,
  lastError: null,
  marketId: 'PRES-2028-DEM',
  ocoGroupId: null,
  outcomeId: 'kalshi:PRES-2028-DEM:yes',
  status: 'armed',
  trigger,
  triggerEvidence: null,
  triggeredAt: null,
  updatedAt: '2026-09-05T00:00:00.000Z',
  venue: 'kalshi',
};

const triggered: ConditionalOrder = {
  ...armed,
  status: 'triggered',
  triggeredAt: '2026-09-05T00:05:00.000Z',
  triggerEvidence: { mark: 0.39, samples: 2, spread: 0.02 },
};

describe('conditional order client', () => {
  it('armConditionalOrder posts the trigger to the venue path with the caller key', async () => {
    const { fn, calls } = fakeFetch(ok(armed));

    await expect(
      client(fn).exec.armConditionalOrder({
        venue: 'kalshi',
        executionId: EXECUTION_ID,
        fireMode: 'client',
        trigger: { when: 'at_or_below', price: 0.4, tpsl: 'sl' },
        expiresAt: '2026-11-01T00:00:00.000Z',
        idempotencyKey: 'arm-1',
      }),
    ).resolves.toEqual(armed);

    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(call.url).toBe(`${EXEC}/v1/exec/kalshi/orders/${EXECUTION_ID}/arm`);
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    // Never minted here: a fresh key per retry would arm a SECOND conditional.
    expect(call.headers['idempotency-key']).toBe('arm-1');
    // venue, executionId and the key are addressing, not body fields.
    expect(JSON.parse(call.body!)).toEqual({
      fireMode: 'client',
      trigger: { when: 'at_or_below', price: 0.4, tpsl: 'sl' },
      expiresAt: '2026-11-01T00:00:00.000Z',
    });
  });

  it('armConditionalOrder carries the hosted artifact and OCO group verbatim', async () => {
    const { fn, calls } = fakeFetch(ok({ ...armed, fireMode: 'hosted', venue: 'limitless' }));

    await client(fn).exec.armConditionalOrder({
      venue: 'limitless',
      executionId: EXECUTION_ID,
      fireMode: 'hosted',
      trigger: { when: 'at_or_above', price: 0.75 },
      expiresAt: '2026-11-01T00:00:00.000Z',
      ocoGroupId: '33333333-3333-4333-8333-333333333333',
      artifact: { executionId: EXECUTION_ID, signature: '0xabc', owner: '0xdef' },
      idempotencyKey: 'arm-hosted-1',
    });

    expect(JSON.parse(calls[0]!.body!)).toEqual({
      fireMode: 'hosted',
      trigger: { when: 'at_or_above', price: 0.75 },
      expiresAt: '2026-11-01T00:00:00.000Z',
      ocoGroupId: '33333333-3333-4333-8333-333333333333',
      artifact: { executionId: EXECUTION_ID, signature: '0xabc', owner: '0xdef' },
    });
  });

  it('armConditionalOrder refuses an omitted key instead of minting one', async () => {
    const { fn, calls } = fakeFetch(ok(armed));

    // A plain-JavaScript caller can omit the key the type demands. The shared post() helper
    // DEFAULTS a missing key, so without this guard a retry would arm a SECOND conditional.
    const arming = client(fn).exec.armConditionalOrder({
      venue: 'kalshi',
      executionId: EXECUTION_ID,
      fireMode: 'client',
      trigger: { when: 'at_or_below', price: 0.4, tpsl: 'sl' },
      expiresAt: '2026-11-01T00:00:00.000Z',
    } as unknown as ExecArmConditionalParams);

    await expect(arming).rejects.toThrow(ValidationError);
    await expect(arming).rejects.toThrow(
      'armConditionalOrder: idempotencyKey is required and must be a non-empty string; reuse the SAME key when you retry',
    );
    // Nothing is armed: the guard runs before any request is built.
    expect(calls).toHaveLength(0);
  });

  it('listConditionalOrders sends the filters and lifts the cursor out of meta', async () => {
    const { fn, calls } = fakeFetch(ok([armed], { meta: { nextCursor: CONDITIONAL_ID } }));

    const page = await client(fn).exec.listConditionalOrders({
      status: ['armed', 'triggered'],
      venue: 'kalshi',
      limit: 25,
    });

    const { origin, path, params } = parseUrl(calls[0]!.url);
    expect(calls[0]!.method).toBe('GET');
    expect(origin).toBe(EXEC);
    expect(path).toBe('/v1/exec/conditional');
    // The route reads one comma-separated `status`, so an array is joined, not repeated.
    expect(params.get('status')).toBe('armed,triggered');
    expect(params.get('venue')).toBe('kalshi');
    expect(params.get('limit')).toBe('25');
    expect([...page]).toEqual([armed]);
    expect(page.nextCursor).toBe(CONDITIONAL_ID);
  });

  it('listConditionalOrders narrows the page locally when a fireMode is asked for', async () => {
    const hosted: ConditionalOrder = { ...armed, id: SECOND_CONDITIONAL_ID, fireMode: 'hosted' };
    const { fn, calls } = fakeFetch(ok([hosted, armed], { meta: { nextCursor: CONDITIONAL_ID } }));

    const page = await client(fn).exec.listConditionalOrders({ fireMode: 'client' });

    expect(parseUrl(calls[0]!.url).params.get('fireMode')).toBe('client');
    // A server that does not filter yet returns every mode, so the page is narrowed here.
    expect([...page]).toEqual([armed]);
    // The cursor belongs to the UNFILTERED page and still pages the caller forward, and
    // rawCount says how many rows that page actually held.
    expect(page.nextCursor).toBe(CONDITIONAL_ID);
    expect(page.meta?.rawCount).toBe(2);
  });

  it('listConditionalOrders returns every mode when no fireMode is asked for', async () => {
    const hosted: ConditionalOrder = { ...armed, id: SECOND_CONDITIONAL_ID, fireMode: 'hosted' };
    const { fn, calls } = fakeFetch(ok([hosted, armed], { meta: { nextCursor: null } }));

    const page = await client(fn).exec.listConditionalOrders();

    expect(parseUrl(calls[0]!.url).params.get('fireMode')).toBeNull();
    expect([...page]).toEqual([hosted, armed]);
    expect(page.meta?.rawCount).toBe(2); // nothing was narrowed away
  });

  it('listConditionalOrders drops the null cursor the last page sends', async () => {
    const { fn, calls } = fakeFetch(ok([armed], { meta: { nextCursor: null } }));

    const page = await client(fn).exec.listConditionalOrders();

    expect(parseUrl(calls[0]!.url).params.toString()).toBe('');
    expect(page.nextCursor).toBeUndefined();
  });

  it('getConditionalOrder reads one order together with its event trail', async () => {
    const events = [
      {
        actor: 'api' as const,
        evidence: { fireMode: 'client' },
        fromStatus: null,
        id: 1,
        toStatus: 'armed',
        ts: '2026-09-05T00:00:00.000Z',
      },
    ];
    const { fn, calls } = fakeFetch(ok({ ...armed, events }));

    const order = await client(fn).exec.getConditionalOrder(CONDITIONAL_ID);

    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.url).toBe(`${EXEC}/v1/exec/conditional/${CONDITIONAL_ID}`);
    expect(order.events).toEqual(events);
  });

  it('cancelConditionalOrder posts an empty body under a stable per-order key', async () => {
    const { fn, calls } = fakeFetch(ok({ ...armed, status: 'canceled' }));

    const canceled = await client(fn).exec.cancelConditionalOrder(CONDITIONAL_ID);

    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe(`${EXEC}/v1/exec/conditional/${CONDITIONAL_ID}/cancel`);
    // Cancelling twice is a no-op success, so the default key is stable rather than a uuid.
    expect(calls[0]!.headers['idempotency-key']).toBe(`cancel-conditional:${CONDITIONAL_ID}`);
    expect(JSON.parse(calls[0]!.body!)).toEqual({});
    expect(canceled.status).toBe('canceled');
  });

  it('reportConditionalOrder posts the submitted execution and venue reference', async () => {
    const { fn, calls } = fakeFetch(ok({ ...triggered, status: 'fired' }));

    await client(fn).exec.reportConditionalOrder(CONDITIONAL_ID, {
      executionId: EXECUTION_ID,
      venueRef: 'kalshi-order-77',
      idempotencyKey: 'report-1',
    });

    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe(`${EXEC}/v1/exec/conditional/${CONDITIONAL_ID}/report`);
    expect(calls[0]!.headers['idempotency-key']).toBe('report-1');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      executionId: EXECUTION_ID,
      venueRef: 'kalshi-order-77',
    });
  });

  // The escape hatch from an order that can no longer be canceled: the venue never took it.
  it('reportConditionalOrder sends a not_submitted outcome on its own', async () => {
    const { fn, calls } = fakeFetch(ok({ ...triggered, status: 'fire_failed' }));

    const closed = await client(fn).exec.reportConditionalOrder(CONDITIONAL_ID, {
      outcome: 'not_submitted',
    });

    expect(calls[0]!.url).toBe(`${EXEC}/v1/exec/conditional/${CONDITIONAL_ID}/report`);
    // No executionId or venueRef: the route refuses a not_submitted report that carries either.
    expect(JSON.parse(calls[0]!.body!)).toEqual({ outcome: 'not_submitted' });
    expect(closed.status).toBe('fire_failed');
  });

  it('reportConditionalOrder passes an explicit fired outcome through', async () => {
    const { fn, calls } = fakeFetch(ok({ ...triggered, status: 'fired' }));

    await client(fn).exec.reportConditionalOrder(CONDITIONAL_ID, {
      outcome: 'fired',
      executionId: EXECUTION_ID,
    });

    expect(JSON.parse(calls[0]!.body!)).toEqual({
      outcome: 'fired',
      executionId: EXECUTION_ID,
    });
  });

  it('reportConditionalOrder omits absent fields and defaults to a stable key', async () => {
    const { fn, calls } = fakeFetch(ok({ ...triggered, status: 'fired' }));

    await client(fn).exec.reportConditionalOrder(CONDITIONAL_ID);

    expect(calls[0]!.headers['idempotency-key']).toBe(`report-conditional:${CONDITIONAL_ID}`);
    expect(JSON.parse(calls[0]!.body!)).toEqual({});
  });

  it('delivers triggers before reporting a cursor cycle across ticks and restarting', async () => {
    const controller = new AbortController();
    const events: unknown[] = [];
    const cursors: (string | null)[] = [];
    const fn: typeof fetch = async (input) => {
      cursors.push(parseUrl(String(input)).params.get('cursor'));
      if (cursors.length === 4) controller.abort();
      return ok(cursors.length === 3 ? [triggered] : [], {
        meta: { nextCursor: cursors.length === 2 ? 'b' : 'a' },
      });
    };
    await client(fn).exec.serveConditional({
      onTriggered: (order) => {
        events.push({ id: order.id });
      },
      onError: (error) => {
        events.push(error);
      },
      pollMs: 1,
      maxPages: 1,
      signal: controller.signal,
    });
    expect(cursors).toEqual([null, 'a', 'b', null]);
    expect(events).toMatchObject([{ id: CONDITIONAL_ID }, { code: 'CURSOR_LOOP' }]);
  });

  it('serveConditional polls triggered orders, fires each id once, and stops on abort', async () => {
    const controller = new AbortController();
    const second: ConditionalOrder = { ...triggered, id: SECOND_CONDITIONAL_ID };
    const seen: string[] = [];
    let polls = 0;
    // Poll two REPEATS the order already served and adds a new one, so the dedupe is what
    // decides: the repeat must be skipped and only the new order fired.
    const fn: typeof fetch = async (input) => {
      polls += 1;
      expect(parseUrl(String(input)).params.get('status')).toBe('triggered');
      return polls === 1
        ? ok([triggered], { meta: { nextCursor: null } })
        : ok([triggered, second], { meta: { nextCursor: null } });
    };

    await client(fn).exec.serveConditional({
      onTriggered: (order) => {
        seen.push(order.id);
        if (order.id === SECOND_CONDITIONAL_ID) controller.abort();
      },
      pollMs: 1,
      signal: controller.signal,
    });

    expect(polls).toBe(2);
    expect(seen).toEqual([CONDITIONAL_ID, SECOND_CONDITIONAL_ID]);
  });

  it('serveConditional asks for client mode and never hands a hosted order to the callback', async () => {
    const controller = new AbortController();
    // A hosted order is Predictefy's to fire, never the caller's. An older server without the
    // query filter still returns one, so the loop must also filter what it got back.
    const hosted: ConditionalOrder = {
      ...triggered,
      id: SECOND_CONDITIONAL_ID,
      fireMode: 'hosted',
    };
    const seen: string[] = [];
    let polls = 0;
    const fn: typeof fetch = async (input) => {
      polls += 1;
      const { params } = parseUrl(String(input));
      expect(params.get('status')).toBe('triggered');
      expect(params.get('fireMode')).toBe('client');
      if (polls === 2) controller.abort();
      return ok([hosted, triggered], { meta: { nextCursor: null } });
    };

    await client(fn).exec.serveConditional({
      onTriggered: (order) => {
        seen.push(order.id);
      },
      pollMs: 1,
      signal: controller.signal,
    });

    expect(seen).toEqual([CONDITIONAL_ID]);
  });

  it('serveConditional stops the batch the moment a callback aborts it', async () => {
    const controller = new AbortController();
    const second: ConditionalOrder = { ...triggered, id: SECOND_CONDITIONAL_ID };
    const seen: string[] = [];
    let polls = 0;
    // One page carrying TWO triggered orders: A's callback stops the loop.
    const fn: typeof fetch = async () => {
      polls += 1;
      return ok([triggered, second], { meta: { nextCursor: null } });
    };

    await client(fn).exec.serveConditional({
      onTriggered: (order) => {
        seen.push(order.id);
        controller.abort();
      },
      pollMs: 1,
      signal: controller.signal,
    });

    // Shutdown must not initiate another submission: B never reaches the callback.
    expect(seen).toEqual([CONDITIONAL_ID]);
    expect(polls).toBe(1);
  });

  it('serveConditional serves nothing when the abort lands while the list call is in flight', async () => {
    const controller = new AbortController();
    const seen: string[] = [];
    let polls = 0;
    const fn: typeof fetch = async () => {
      polls += 1;
      controller.abort(); // stopped while the page is still on the wire
      return ok([triggered, { ...triggered, id: SECOND_CONDITIONAL_ID }], {
        meta: { nextCursor: null },
      });
    };

    await client(fn).exec.serveConditional({
      onTriggered: (order) => {
        seen.push(order.id);
      },
      pollMs: 1,
      signal: controller.signal,
    });

    expect(polls).toBe(1);
    expect(seen).toEqual([]);
  });

  it('serveConditional walks every page so an older trigger is never starved', async () => {
    const controller = new AbortController();
    // The route serves the 50 NEWEST first. Without a cursor walk the 51st trigger would
    // sit behind a full page of already-served ids and never reach the callback.
    const pageOne = Array.from({ length: 50 }, (_, i) => ({ ...triggered, id: `page1-${i}` }));
    const pageTwo = { ...triggered, id: 'page2-0' };
    const cursors: (string | null)[] = [];
    const seen: string[] = [];
    let calls = 0;
    const fn: typeof fetch = async (input) => {
      calls += 1;
      cursors.push(parseUrl(String(input)).params.get('cursor'));
      if (calls === 3) controller.abort(); // the walk under test finished on the first poll
      return calls === 2
        ? ok([pageTwo], { meta: { nextCursor: null } })
        : ok(pageOne, { meta: { nextCursor: 'CUR1' } });
    };

    await client(fn).exec.serveConditional({
      onTriggered: (order) => {
        seen.push(order.id);
      },
      pollMs: 1,
      signal: controller.signal,
    });

    expect(seen).toHaveLength(51);
    expect(seen.at(-1)).toBe('page2-0');
    // Page two carries EXACTLY the cursor page one handed back; each poll restarts at page one.
    expect(cursors).toEqual([null, 'CUR1', null]);
  });

  it('serveConditional starts no further page request once a callback has stopped it', async () => {
    const controller = new AbortController();
    const errors: unknown[] = [];
    const seen: string[] = [];
    let calls = 0;
    // Every page carries a continuation cursor, so only the stop can end this walk. The one
    // order on the page is also its LAST, which is where the old check never looked again.
    const fn: typeof fetch = async () => {
      calls += 1;
      return ok([{ ...triggered, id: `o-${calls}` }], { meta: { nextCursor: `CUR${calls}` } });
    };

    await client(fn).exec.serveConditional({
      onTriggered: (order) => {
        seen.push(order.id);
        controller.abort();
      },
      onError: (error) => {
        errors.push(error);
      },
      pollMs: 1,
      signal: controller.signal,
    });

    expect(calls).toBe(1);
    expect(seen).toEqual(['o-1']);
    expect(errors).toEqual([]);
  });

  it('serveConditional resumes past maxPages so a deep trigger is never starved', async () => {
    const controller = new AbortController();
    // 1,001 triggers at 50 rows a page is 21 pages: one bounded walk cannot reach the last.
    const all: ConditionalOrder[] = Array.from({ length: 1001 }, (_, i) => ({
      ...triggered,
      id: `t-${String(i).padStart(4, '0')}`,
    }));
    const seen: string[] = [];
    let calls = 0;
    // Keyset paging over the whole set, exactly as the route does: the cursor is the last
    // id of the previous page.
    const fn: typeof fetch = async (input) => {
      calls += 1;
      if (calls > 100) controller.abort(); // a loop that never reaches the end must not hang
      const cursor = parseUrl(String(input)).params.get('cursor');
      const start = cursor === null ? 0 : all.findIndex((order) => order.id === cursor) + 1;
      const rows = all.slice(start, start + 50);
      const nextCursor = start + rows.length < all.length ? (rows.at(-1)?.id ?? null) : null;
      return ok(rows, { meta: { nextCursor } });
    };

    await client(fn).exec.serveConditional({
      onTriggered: (order) => {
        seen.push(order.id);
        if (seen.length === all.length) controller.abort();
      },
      pollMs: 1,
      maxPages: 20,
      signal: controller.signal,
    });

    expect(seen).toHaveLength(1001);
    expect(new Set(seen).size).toBe(1001);
    // 20 pages on the first poll, then the walk RESUMES at page 21 rather than restarting.
    expect(calls).toBe(21);
  });

  it('serveConditional keeps paging when local narrowing empties a page', async () => {
    const controller = new AbortController();
    // The route does not filter fireMode yet: page one is 50 hosted rows, so narrowing
    // empties it, and the only client trigger sits on page two behind them. An empty
    // NARROWED page is not the end of the window; only the server's cursor says that.
    const hostedPage: ConditionalOrder[] = Array.from({ length: 50 }, (_, i) => ({
      ...triggered,
      id: `hosted-${i}`,
      fireMode: 'hosted' as const,
    }));
    const seen: string[] = [];
    let calls = 0;
    const fn: typeof fetch = async (input) => {
      calls += 1;
      if (calls > 20) controller.abort(); // a loop that never reaches page two must not hang
      const cursor = parseUrl(String(input)).params.get('cursor');
      return cursor === null
        ? ok(hostedPage, { meta: { nextCursor: 'CUR1' } })
        : ok([triggered], { meta: { nextCursor: null } });
    };

    await client(fn).exec.serveConditional({
      onTriggered: (order) => {
        seen.push(order.id);
        controller.abort();
      },
      pollMs: 1,
      signal: controller.signal,
    });

    expect(seen).toEqual([CONDITIONAL_ID]);
    expect(calls).toBe(2); // both pages inside the FIRST poll
  });

  it('serveConditional stops walking pages at maxPages', async () => {
    const controller = new AbortController();
    const seen: string[] = [];
    const cursors: (string | null)[] = [];
    let calls = 0;
    // A server that always hands back a cursor must not pin the loop inside one poll.
    const fn: typeof fetch = async (input) => {
      calls += 1;
      cursors.push(parseUrl(String(input)).params.get('cursor'));
      if (calls === 3) controller.abort(); // the 3rd call is the SECOND poll's first page
      return ok([{ ...triggered, id: `o-${calls}` }], { meta: { nextCursor: `CUR${calls}` } });
    };

    await client(fn).exec.serveConditional({
      onTriggered: (order) => {
        seen.push(order.id);
      },
      pollMs: 1,
      maxPages: 2,
      signal: controller.signal,
    });

    expect(calls).toBe(3);
    expect(seen).toEqual(['o-1', 'o-2']);
    // Two pages inside ONE poll, then the next tick RESUMES at the third rather than
    // restarting: the bound paces the walk, it does not truncate the window.
    expect(cursors).toEqual([null, 'CUR1', 'CUR2']);
  });

  it('serveConditional keeps polling after a failed list call and reports it to onError', async () => {
    const controller = new AbortController();
    const errors: unknown[] = [];
    const seen: string[] = [];
    let calls = 0;
    const fn: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) throw new Error('connection reset');
      if (calls === 3) controller.abort();
      return ok([triggered], { meta: { nextCursor: null } });
    };

    await client(fn).exec.serveConditional({
      onTriggered: (order) => {
        seen.push(order.id);
      },
      onError: (error) => {
        errors.push(error);
      },
      pollMs: 1,
      signal: controller.signal,
    });

    // A lost poll is a retry on the next tick, not the end of the loop.
    expect(calls).toBe(3);
    expect(seen).toEqual([CONDITIONAL_ID]);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toContain('connection reset');
  });

  it('serveConditional swallows a failed poll when no onError is given', async () => {
    const controller = new AbortController();
    const seen: string[] = [];
    let calls = 0;
    const fn: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) throw new Error('connection reset');
      if (calls === 3) controller.abort();
      return ok([triggered], { meta: { nextCursor: null } });
    };

    await client(fn).exec.serveConditional({
      onTriggered: (order) => {
        seen.push(order.id);
      },
      pollMs: 1,
      signal: controller.signal,
    });

    expect(seen).toEqual([CONDITIONAL_ID]);
  });

  it('serveConditional still ends the loop when onTriggered throws', async () => {
    // A failed POLL is retried; a failed CALLBACK is the caller's own error and propagates.
    const fn: typeof fetch = async () => ok([triggered], { meta: { nextCursor: null } });

    await expect(
      client(fn).exec.serveConditional({
        onTriggered: () => {
          throw new Error('submit failed');
        },
        pollMs: 1,
      }),
    ).rejects.toThrow('submit failed');
  });

  it('serveConditional stops during a 429 backoff without polling again', async () => {
    const controller = new AbortController();
    const errors: unknown[] = [];
    const slept: number[] = [];
    let calls = 0;
    // The route asks for a 30s backoff. A caller who stops during it must not have another
    // GET issued on its behalf when the wait ends.
    const fn: typeof fetch = async () => {
      calls += 1;
      return apiError(429, 'RATE_LIMITED', 'slow down', {
        retryable: true,
        headers: { 'retry-after': '30' },
      });
    };
    const stopping = new Predictefy({
      apiKey: KEY,
      baseUrl: READS,
      execBaseUrl: EXEC,
      fetch: fn,
      sleep: async (ms) => {
        slept.push(ms);
        controller.abort(); // the caller stops WHILE the backoff is running
      },
    });

    await stopping.exec.serveConditional({
      onTriggered: () => {
        throw new Error('must not be called');
      },
      onError: (error) => {
        errors.push(error);
      },
      pollMs: 1,
      signal: controller.signal,
    });

    expect(slept).toEqual([30_000]);
    expect(calls).toBe(1);
    // A stop is the caller's own doing, so the loop leaves quietly rather than reporting.
    expect(errors).toEqual([]);
  });

  it('serveConditional returns immediately when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const { fn, calls } = fakeFetch();

    await client(fn).exec.serveConditional({
      onTriggered: () => {
        throw new Error('must not be called');
      },
      signal: controller.signal,
    });

    expect(calls).toHaveLength(0);
  });
});
