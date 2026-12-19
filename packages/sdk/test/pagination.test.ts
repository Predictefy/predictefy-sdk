// pagination.test.ts — iterateMarkets follows nextCursor page by page, preserves
// the caller's params, and stops cleanly (final page / empty page / early break).
// 2026-10-05: It also holds the close-bound refusal (CLOSE_BOUNDS_IGNORED) for
// fetchMarkets, fetchEvents, their aliases and the iterateMarkets walk.
import { describe, it, expect } from '@jest/globals';
import { Predictefy, PredictefyError } from '../src/index.js';
import type { FetchEventsParams, FetchMarketsParams } from '../src/types.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

// 2026-10-10: Literal response echoes for the accepted bounds used by these fixtures.
function fixtureCloseMeta(
  bounds: Pick<FetchMarketsParams, 'closeAfter' | 'closeBefore'>,
): Record<string, string> | undefined {
  const instants: Record<string, string> = {
    '2026-10-05': '2026-10-05T00:00:00.000Z',
    '2026-10-05T00:00:00Z': '2026-10-05T00:00:00.000Z',
    '2026-10-05T00:00:00.000Z': '2026-10-05T00:00:00.000Z',
    '2026-10-05T01:00:00+01:00': '2026-10-05T00:00:00.000Z',
    '2026-10-05T00:00:00.0019Z': '2026-10-05T00:00:00.001Z',
    '2026-10-06T00:00:00Z': '2026-10-06T00:00:00.000Z',
    '2026-10-06T00:00:00.000Z': '2026-10-06T00:00:00.000Z',
    '2026-10-06T01:00:00+01:00': '2026-10-06T00:00:00.000Z',
    '2026-10-06T00:00:00.0019Z': '2026-10-06T00:00:00.001Z',
    '1600000000000': '2020-09-13T12:26:40.000Z',
    '1700000000123': '2023-11-14T22:13:20.123Z',
    '1791158400000': '2026-10-05T00:00:00.000Z',
    '1791244800000': '2026-10-06T00:00:00.000Z',
  };
  const entries = (['closeAfter', 'closeBefore'] as const).flatMap((name) => {
    const value = bounds[name];
    const key = value instanceof Date ? value.toISOString() : String(value);
    const echo = instants[key];
    return echo === undefined ? [] : [[name, echo]];
  });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

// 2026-10-05: `resolutionDate` is optional so the refusal tests can model a missing field.
function market(id: string, resolutionDate?: string | null): Record<string, unknown> {
  return resolutionDate === undefined
    ? { marketId: id, title: id }
    : { marketId: id, title: id, resolutionDate };
}

function pageResponse(
  ids: string[],
  nextCursor?: string,
  resolutionDate?: string | null,
  meta?: Record<string, string>,
): Response {
  return ok(
    ids.map((id) => market(id, resolutionDate)),
    {
      ...(nextCursor === undefined
        ? { page: { limit: 2, offset: 0, total: 5, hasMore: false } }
        : { page: { limit: 2, offset: 0, total: 5, hasMore: true, nextCursor }, nextCursor }),
      ...(meta === undefined ? {} : { meta }),
    },
  );
}

describe('iterateMarkets', () => {
  // 2026-10-05: Cursor requests must retain the original close window. Each page's markets
  // carry a resolutionDate inside that window (the last column), as a bounds-aware server's do.
  it.each<
    [
      string,
      string | number | Date | undefined,
      string | number | Date | undefined,
      string | undefined,
      string | undefined,
      string | null,
    ]
  >([
    [
      'after only',
      '2026-10-05T00:00:00Z',
      undefined,
      '2026-10-05T00:00:00Z',
      undefined,
      '2026-10-05T12:00:00.000Z',
    ],
    [
      'before only',
      undefined,
      '2026-10-06T00:00:00Z',
      undefined,
      '2026-10-06T00:00:00Z',
      '2026-10-05T12:00:00.000Z',
    ],
    // 2026-10-05: closeAfter=0 is a value the server refuses (epoch seconds guard), so a 200 page
    // under it now always refuses; both bounds here are real epoch milliseconds.
    [
      'epoch milliseconds',
      1600000000000,
      1700000000123,
      '1600000000000',
      '1700000000123',
      '2023-11-14T22:13:20.122Z',
    ],
    [
      'Dates',
      new Date('2026-10-05T01:00:00+01:00'),
      new Date('2026-10-06T00:00:00Z'),
      '2026-10-05T00:00:00.000Z',
      '2026-10-06T00:00:00.000Z',
      '2026-10-05T12:00:00.000Z',
    ],
    ['omitted bounds', undefined, undefined, undefined, undefined, null],
  ])(
    'preserves close-date filters across pages: %s',
    async (_name, closeAfter, closeBefore, after, before, served) => {
      const { fn, calls } = fakeFetch(
        pageResponse(['m1'], 'c1', served, fixtureCloseMeta({ closeAfter, closeBefore })),
        pageResponse(['m2'], undefined, served, fixtureCloseMeta({ closeAfter, closeBefore })),
      );
      const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
      const params: FetchMarketsParams = { closeAfter, closeBefore, limit: 2 };
      const seen: string[] = [];
      for await (const market of client.router.iterateMarkets(params)) seen.push(market.marketId);
      expect(seen).toEqual(['m1', 'm2']);
      expect(calls).toHaveLength(2);
      calls.forEach((call, index) => {
        expect(parseUrl(call.url).path).toBe('/api/router/fetchMarkets');
        expect(Object.fromEntries(parseUrl(call.url).params)).toEqual({
          limit: '2',
          snapshotTTL: '0',
          ...(after === undefined ? {} : { closeAfter: after }),
          ...(before === undefined ? {} : { closeBefore: before }),
          ...(index === 0 ? {} : { cursor: 'c1' }),
        });
      });
      expect(params).toEqual({ closeAfter, closeBefore, limit: 2 });
    },
  );

  it('walks every page via nextCursor and yields items in order', async () => {
    const { fn, calls } = fakeFetch(
      pageResponse(['m1', 'm2'], 'c1'),
      pageResponse(['m3', 'm4'], 'c2'),
      pageResponse(['m5']),
    );
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    const seen: string[] = [];
    for await (const m of client.polymarket.iterateMarkets({ limit: 2, status: 'all' })) {
      seen.push(m.marketId);
    }
    expect(seen).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    expect(calls).toHaveLength(3);
    // First call: no cursor; later calls: the cursor from the previous page.
    expect(parseUrl(calls[0]!.url).params.get('cursor')).toBeNull();
    expect(parseUrl(calls[1]!.url).params.get('cursor')).toBe('c1');
    expect(parseUrl(calls[2]!.url).params.get('cursor')).toBe('c2');
    // The original params ride along on every page.
    for (const call of calls) {
      const { params } = parseUrl(call.url);
      expect(params.get('limit')).toBe('2');
      expect(params.get('status')).toBe('all');
    }
  });

  it('yields nothing and stops after one call on an empty cursorless page', async () => {
    const { fn, calls } = fakeFetch(pageResponse([]));
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    const seen: unknown[] = [];
    for await (const m of client.router.iterateMarkets()) seen.push(m);
    expect(seen).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('stops fetching when the consumer breaks early', async () => {
    const { fn, calls } = fakeFetch(pageResponse(['m1', 'm2'], 'c1'), pageResponse(['m3']));
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    for await (const m of client.polymarket.iterateMarkets()) {
      expect(m.marketId).toBe('m1');
      break; // consumer bails after the first item
    }
    expect(calls).toHaveLength(1);
  });

  it('defaults snapshotTTL=0 so long walks outlive the server 60s cursor TTL', async () => {
    const { fn, calls } = fakeFetch(pageResponse(['m1'], 'c1'), pageResponse(['m2']));
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    const seen: string[] = [];
    for await (const m of client.polymarket.iterateMarkets({ limit: 2 })) seen.push(m.marketId);
    expect(seen).toEqual(['m1', 'm2']);
    // EVERY page request pins the no-expiry snapshot chain (0 = never expires).
    for (const call of calls) {
      expect(parseUrl(call.url).params.get('snapshotTTL')).toBe('0');
    }
  });

  it('respects an explicit snapshotTTL override on every page', async () => {
    const { fn, calls } = fakeFetch(pageResponse(['m1'], 'c1'), pageResponse(['m2']));
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    for await (const m of client.polymarket.iterateMarkets({ snapshotTTL: 5000 })) void m;
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(parseUrl(call.url).params.get('snapshotTTL')).toBe('5000');
    }
  });

  it('throws CURSOR_LOOP (never loops forever) when the server echoes the same cursor', async () => {
    // A buggy server/proxy replaying the same non-empty page + cursor must abort
    // LOUDLY — silent truncation would hide the regression.
    const { fn, calls } = fakeFetch(pageResponse(['m1'], 'c1'), pageResponse(['m2'], 'c1'));
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    const seen: string[] = [];
    let thrown: unknown;
    try {
      for await (const m of client.polymarket.iterateMarkets()) seen.push(m.marketId);
    } catch (err) {
      thrown = err;
    }
    expect(seen).toEqual(['m1', 'm2']); // both pages yielded before the loop is detected
    expect(thrown).toBeInstanceOf(PredictefyError);
    expect((thrown as PredictefyError).code).toBe('CURSOR_LOOP');
    expect(calls).toHaveLength(2); // never re-fetches the repeated cursor
  });

  it('never revisits the starting market cursor after a multi-page cycle', async () => {
    const { fn, calls } = fakeFetch(
      pageResponse(['m1'], 'b'),
      pageResponse(['m2'], 'a'),
      pageResponse(['m1']),
    );
    const iterator = new Predictefy({ fetch: fn }).router.iterateMarkets({ cursor: 'a' });
    await iterator.next();
    await iterator.next();
    await expect(iterator.next()).rejects.toMatchObject({ code: 'CURSOR_LOOP' });
    expect(calls).toHaveLength(2);
  });

  it('bounds a single next call across cycling empty arbitrage pages', async () => {
    const { fn, calls } = fakeFetch(
      ok([], { nextCursor: 'a' }),
      ok([], { nextCursor: 'b' }),
      ok([], { nextCursor: 'a' }),
      ok([]),
    );
    const iterator = new Predictefy({ fetch: fn }).router.iterateArbitrage();
    await expect(iterator.next()).rejects.toMatchObject({ code: 'CURSOR_LOOP' });
    expect(calls).toHaveLength(3);
  });

  it('resumes from an explicit starting cursor in params', async () => {
    const { fn, calls } = fakeFetch(pageResponse(['m3', 'm4']));
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    const seen: string[] = [];
    for await (const m of client.polymarket.iterateMarkets({ cursor: 'c1' })) {
      seen.push(m.marketId);
    }
    expect(seen).toEqual(['m3', 'm4']);
    expect(parseUrl(calls[0]!.url).params.get('cursor')).toBe('c1');
  });
});

// 2026-10-05: An older reads image ignores closeAfter/closeBefore and answers 200 with an
// unfiltered page. Under bounds a current server never serves a market (or event member) with
// no resolutionDate, or one outside the exclusive window, so one such market proves the bounds
// were ignored and the SDK refuses the page with CLOSE_BOUNDS_IGNORED.
describe('close-bound refusal (CLOSE_BOUNDS_IGNORED)', () => {
  const AFTER = '2026-10-05T00:00:00Z';
  const BEFORE = '2026-10-06T00:00:00Z';
  const INSIDE = '2026-10-05T12:00:00.000Z';

  function sdk(...responses: Response[]): Predictefy {
    return new Predictefy({ apiKey: 'pk_test', fetch: fakeFetch(...responses).fn });
  }

  function event(id: string, ...dates: Array<string | null>): Record<string, unknown> {
    return { id, title: id, markets: dates.map((date, i) => market(`${id}-m${i}`, date)) };
  }

  async function expectRefused(work: Promise<unknown>): Promise<void> {
    const thrown = await work.then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(thrown).toBeInstanceOf(PredictefyError);
    expect(thrown).toMatchObject({ status: 0, code: 'CLOSE_BOUNDS_IGNORED', retryable: false });
  }

  it.each<[string, FetchMarketsParams, string | null | undefined]>([
    ['a null resolutionDate', { closeAfter: AFTER }, null],
    ['a missing resolutionDate', { closeBefore: BEFORE }, undefined],
    ['a date equal to closeAfter (exclusive)', { closeAfter: AFTER }, '2026-10-05T00:00:00.000Z'],
    [
      'a date equal to closeBefore (exclusive)',
      { closeBefore: BEFORE },
      '2026-10-06T00:00:00.000Z',
    ],
    [
      'a date before closeAfter',
      { closeAfter: AFTER, closeBefore: BEFORE },
      '2026-10-04T23:59:59.999Z',
    ],
    [
      'a date after closeBefore',
      { closeAfter: AFTER, closeBefore: BEFORE },
      '2026-10-06T00:00:00.001Z',
    ],
    [
      'a YYYY-MM-DD bound read as UTC midnight',
      { closeAfter: '2026-10-05' },
      '2026-10-05T00:00:00.000Z',
    ],
    [
      'an RFC 3339 offset bound',
      { closeBefore: '2026-10-06T01:00:00+01:00' },
      '2026-10-06T00:00:00.000Z',
    ],
    ['an epoch-millisecond bound', { closeAfter: 1791158400000 }, '2026-10-05T00:00:00.000Z'],
    ['a Date bound', { closeBefore: new Date(BEFORE) }, '2026-10-06T00:00:00.000Z'],
    // The server truncates extra fraction digits, so its bound here is .001 exactly.
    [
      'a bound with extra fraction digits',
      { closeBefore: '2026-10-06T00:00:00.0019Z' },
      '2026-10-06T00:00:00.001Z',
    ],
    // 2026-10-05: A current server answers 400 to a bound the client cannot read, so a 200
    // page under it can only come from a server that did not apply it, whatever its rows hold.
    ['a null date under a bound the server refuses', { closeAfter: 'not-a-date' }, null],
    [
      'a dated market under a bound the server refuses',
      { closeAfter: 'not-a-date' },
      '2020-01-01T00:00:00.000Z',
    ],
    ['an epoch-seconds bound', { closeAfter: '1759622400' }, INSIDE],
  ])('fetchMarkets refuses a page holding %s', async (_name, bounds, served) => {
    const page = ok([market('m0', INSIDE), market('m1', served)], {
      meta: fixtureCloseMeta(bounds),
    });
    await expectRefused(sdk(page).polymarket.fetchMarkets(bounds));
  });

  it.each(['fetchMarkets', 'fetchMarketsPaginated'] as const)(
    'router %s refuses the page too',
    async (method) => {
      const page = ok([market('m0', INSIDE), market('m1', '2026-10-06T00:00:00.000Z')], {
        meta: fixtureCloseMeta({ closeAfter: AFTER, closeBefore: BEFORE }),
      });
      await expectRefused(sdk(page).router[method]({ closeAfter: AFTER, closeBefore: BEFORE }));
    },
  );

  it.each<[string, FetchMarketsParams, string]>([
    ['1 ms after closeAfter', { closeAfter: AFTER }, '2026-10-05T00:00:00.001Z'],
    ['1 ms before closeBefore', { closeBefore: BEFORE }, '2026-10-05T23:59:59.999Z'],
    ['inside both bounds', { closeAfter: AFTER, closeBefore: BEFORE }, INSIDE],
    [
      'an RFC 3339 offset bound',
      { closeAfter: '2026-10-05T01:00:00+01:00' },
      '2026-10-05T00:00:00.001Z',
    ],
    ['an epoch-millisecond bound', { closeBefore: 1791244800000 }, '2026-10-05T23:59:59.999Z'],
    ['a Date bound', { closeAfter: new Date(AFTER) }, '2026-10-05T00:00:00.001Z'],
    [
      'a bound with extra fraction digits',
      { closeAfter: '2026-10-05T00:00:00.0019Z' },
      '2026-10-05T00:00:00.002Z',
    ],
    // Never refuse on a served date the client cannot read: an unknown date form passes.
    [
      'a resolutionDate the client cannot read',
      { closeAfter: AFTER },
      '+010000-01-01T00:00:00.000Z',
    ],
  ])('fetchMarkets returns a page whose markets all pass: %s', async (_name, bounds, served) => {
    const data = [market('m0', INSIDE), market('m1', served)];
    const page = await sdk(
      ok(data, { nextCursor: 'c1', meta: fixtureCloseMeta(bounds) }),
    ).polymarket.fetchMarkets(bounds);
    expect([...page]).toEqual(data);
    expect(page.nextCursor).toBe('c1');
  });

  // 2026-10-05: An unreadable sent bound refuses before any row is read, so even an empty page.
  it('fetchMarkets refuses an empty page under a bound the client cannot read', async () => {
    const thrown = await sdk(ok([]))
      .polymarket.fetchMarkets({ closeBefore: '2026-10-05T00:00:00' })
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(thrown).toBeInstanceOf(PredictefyError);
    expect(thrown).toMatchObject({
      status: 0,
      code: 'CLOSE_BOUNDS_IGNORED',
      retryable: false,
      message:
        'the server ignored closeAfter/closeBefore: a current server answers 400 to ' +
        'closeBefore=2026-10-05T00:00:00, so a 200 page can only come from a server that did ' +
        "not apply it (or this client is older than the server's accepted forms; update the " +
        'client); refusing the page',
    });
  });

  it('fetchEvents refuses a dated page under a bound the client cannot read', async () => {
    const page = ok([event('e0', INSIDE)]);
    await expectRefused(sdk(page).polymarket.fetchEvents({ closeBefore: 'not-a-date' }));
  });

  it.each(['fetchEvents', 'fetchEventsPaginated'] as const)(
    '%s refuses an event whose member market is outside the window or undated',
    async (method) => {
      const bounds: FetchEventsParams = { closeAfter: AFTER, closeBefore: BEFORE };
      const outside = ok([event('e0', INSIDE), event('e1', INSIDE, '2026-10-06T00:00:00.000Z')], {
        meta: fixtureCloseMeta(bounds),
      });
      await expectRefused(sdk(outside).router[method](bounds));
      const undated = ok([event('e0', INSIDE, null)], { meta: fixtureCloseMeta(bounds) });
      await expectRefused(sdk(undated).polymarket[method](bounds));
    },
  );

  it.each(['fetchEvents', 'fetchEventsPaginated'] as const)(
    '%s returns a page whose members are all inside the window',
    async (method) => {
      const data = [event('e0', INSIDE), event('e1', '2026-10-05T00:00:00.001Z', INSIDE)];
      const page = await sdk(
        ok(data, {
          nextCursor: 'c1',
          meta: fixtureCloseMeta({ closeAfter: AFTER, closeBefore: BEFORE }),
        }),
      ).router[method]({
        closeAfter: AFTER,
        closeBefore: BEFORE,
      });
      expect([...page]).toEqual(data);
      expect(page.nextCursor).toBe('c1');
    },
  );

  // 2026-10-06 (review round 9): The check judges the page by the bounds that went on the wire,
  // not by what the caller holds when the response lands. Either in-flight change below alone
  // (the reused Date moved past the served date, or the unreadable reassigned bound) would make
  // a check that rereads params refuse this correctly filtered page.
  it.each<['fetchMarkets' | 'fetchEvents', Array<Record<string, unknown>>]>([
    ['fetchMarkets', [market('m0', INSIDE)]],
    ['fetchEvents', [event('e0', INSIDE)]],
  ])('%s checks the bounds it sent, not params changed in flight', async (method, data) => {
    let respond!: (response: Response) => void;
    let sent!: () => void;
    const inFlight = new Promise<void>((resolve) => (sent = resolve));
    const urls: string[] = [];
    const fetchFn: typeof fetch = (input) => {
      urls.push(String(input));
      sent();
      return new Promise<Response>((resolve) => (respond = resolve));
    };
    const before = new Date(BEFORE);
    const params: FetchMarketsParams & FetchEventsParams = {
      closeAfter: new Date(AFTER),
      closeBefore: before,
    };
    const pending = new Predictefy({ apiKey: 'pk_test', fetch: fetchFn }).router[method](params);
    await inFlight;
    before.setUTCDate(before.getUTCDate() - 30);
    params.closeAfter = 'not-a-date';
    respond(ok(data, { meta: fixtureCloseMeta({ closeAfter: AFTER, closeBefore: BEFORE }) }));
    expect([...(await pending)]).toEqual(data);
    expect(Object.fromEntries(parseUrl(urls[0]!).params)).toEqual({
      closeAfter: '2026-10-05T00:00:00.000Z',
      closeBefore: '2026-10-06T00:00:00.000Z',
    });
  });

  it('iterateMarkets yields good pages, then refuses the first bad page', async () => {
    const { fn, calls } = fakeFetch(
      pageResponse(['m1'], 'c1', INSIDE, fixtureCloseMeta({ closeAfter: AFTER })),
      pageResponse(['m2'], 'c2', null, fixtureCloseMeta({ closeAfter: AFTER })),
      pageResponse(['m3'], undefined, INSIDE, fixtureCloseMeta({ closeAfter: AFTER })),
    );
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    const seen: string[] = [];
    let thrown: unknown;
    try {
      for await (const m of client.router.iterateMarkets({ closeAfter: AFTER })) {
        seen.push(m.marketId);
      }
    } catch (err) {
      thrown = err;
    }
    // The bad page's rows never reach the caller, and the walk stops there.
    expect(seen).toEqual(['m1']);
    expect(thrown).toMatchObject({ status: 0, code: 'CLOSE_BOUNDS_IGNORED', retryable: false });
    expect(calls).toHaveLength(2);
  });

  it('iterateMarkets refuses a bad first page before yielding anything', async () => {
    const { fn, calls } = fakeFetch(
      pageResponse(
        ['m1'],
        'c1',
        '2026-10-06T00:00:00.000Z',
        fixtureCloseMeta({ closeBefore: BEFORE }),
      ),
    );
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    const seen: string[] = [];
    const walk = (async () => {
      for await (const m of client.polymarket.iterateMarkets({ closeBefore: BEFORE })) {
        seen.push(m.marketId);
      }
    })();
    await expectRefused(walk);
    expect(seen).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('without bounds, undated markets and members pass as before', async () => {
    const markets = [market('m0', null), market('m1')];
    const events = [event('e0', null)];
    const client = sdk(ok(markets), ok(markets), ok(events), pageResponse(['m2'], undefined, null));
    expect([...(await client.polymarket.fetchMarkets())]).toEqual(markets);
    // An explicitly undefined bound is not sent, so it does not arm the check either.
    expect([...(await client.router.fetchMarkets({ closeAfter: undefined }))]).toEqual(markets);
    expect([...(await client.router.fetchEvents({ status: 'all' }))]).toEqual(events);
    const seen: string[] = [];
    for await (const m of client.router.iterateMarkets()) seen.push(m.marketId);
    expect(seen).toEqual(['m2']);
  });
});
