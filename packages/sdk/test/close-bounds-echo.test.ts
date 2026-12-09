import { describe, expect, it } from '@jest/globals';
import { Predictefy, PredictefyError } from '../src/index.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

const AFTER = '2026-10-05T00:00:00.000Z';
const BEFORE = '2026-10-07T00:00:00.000Z';
const WINDOW = { closeAfter: AFTER, closeBefore: BEFORE };
const MARKET = { marketId: 'inside', resolutionDate: '2026-10-06T00:00:00.000Z' };
const METHODS = [
  'fetchMarkets',
  'fetchMarketsPaginated',
  'fetchEvents',
  'fetchEventsPaginated',
] as const;

function dataFor(method: string) {
  return method.includes('Events') ? [{ id: 'event-inside', markets: [MARKET] }] : [MARKET];
}

async function expectEchoRefusal(request: Promise<unknown>, field: string) {
  await expect(request).rejects.toBeInstanceOf(PredictefyError);
  await expect(request).rejects.toMatchObject({
    code: 'CLOSE_BOUNDS_IGNORED',
    status: 0,
    retryable: false,
    message: expect.stringContaining(`meta.${field}`),
  });
  await expect(request).rejects.toThrow(/echo/i);
}

// 2026-10-10: Matching rows and empty pages cannot prove a filter was applied.
describe.each(['router', 'polymarket'] as const)('%s close-bound echoes', (venue) => {
  describe.each(METHODS)('%s', (method) => {
    // 2026-10-11 (API close-bound echo, round 5): Unrequested filters can silently truncate a page.
    it.each<[string, Record<string, string>, Record<string, unknown>, string]>([
      ['after only with both echoes', { closeAfter: AFTER }, WINDOW, 'closeBefore'],
      ['before only with both echoes', { closeBefore: BEFORE }, WINDOW, 'closeAfter'],
      ['unbounded with after echo', {}, { closeAfter: AFTER }, 'closeAfter'],
      ['unbounded with before echo', {}, { closeBefore: BEFORE }, 'closeBefore'],
      [
        'after only with null before echo',
        { closeAfter: AFTER },
        { closeAfter: AFTER, closeBefore: null },
        'closeBefore',
      ],
      ['unbounded with null after echo', {}, { closeAfter: null }, 'closeAfter'],
    ])('refuses unexpected echo: %s', async (_name, bounds, meta, field) => {
      const { fn, calls } = fakeFetch(ok(dataFor(method), { meta }));
      const request = new Predictefy({ fetch: fn })[venue][method](bounds);
      await expectEchoRefusal(request, field);
      await expect(request).rejects.toThrow(/unexpected.*echo/i);
      expect(calls).toHaveLength(1);
    });

    it.each<[string, Record<string, string>, string]>([
      ['after only', { closeAfter: AFTER }, 'closeAfter'],
      ['before only', { closeBefore: BEFORE }, 'closeBefore'],
      ['both bounds', WINDOW, 'closeAfter'],
    ])('refuses %s without an echo', async (_name, bounds, field) => {
      const { fn, calls } = fakeFetch(ok(dataFor(method)));
      const sdk = new Predictefy({ fetch: fn, baseUrl: 'https://api.test' });
      await expectEchoRefusal(sdk[venue][method](bounds), field);
      expect(calls).toHaveLength(1);
    });

    it.each<[string, Record<string, string>, string]>([
      ['after only', { closeAfter: AFTER }, 'closeAfter'],
      ['before only', { closeBefore: BEFORE }, 'closeBefore'],
      ['both bounds', WINDOW, 'closeAfter'],
    ])('refuses an empty page for %s without an echo', async (_name, bounds, field) => {
      const { fn } = fakeFetch(ok([], { meta: { asOf: null } }));
      const sdk = new Predictefy({ fetch: fn });
      await expectEchoRefusal(sdk[venue][method](bounds), field);
    });

    it.each<[string, Record<string, unknown>, string]>([
      ['partial echo', { meta: { closeAfter: AFTER } }, 'closeBefore'],
      ['missing after echo', { meta: { closeBefore: BEFORE } }, 'closeAfter'],
      ['wrong instant', { meta: { ...WINDOW, closeAfter: BEFORE } }, 'closeAfter'],
      ['wrong before instant', { meta: { ...WINDOW, closeBefore: AFTER } }, 'closeBefore'],
      ['null echo', { meta: { ...WINDOW, closeAfter: null } }, 'closeAfter'],
      ['null before echo', { meta: { ...WINDOW, closeBefore: null } }, 'closeBefore'],
      ['numeric echo', { meta: { ...WINDOW, closeAfter: 1791158400000 } }, 'closeAfter'],
      ['numeric before echo', { meta: { ...WINDOW, closeBefore: 1791331200000 } }, 'closeBefore'],
      ['wrong location', { page: WINDOW, ...WINDOW }, 'closeAfter'],
    ])('refuses a %s', async (_name, extra, field) => {
      const { fn } = fakeFetch(ok(dataFor(method), extra));
      const sdk = new Predictefy({ fetch: fn });
      await expectEchoRefusal(sdk[venue][method](WINDOW), field);
    });

    it.each([
      { closeAfter: '2026-10-05', closeBefore: '2026-10-07T01:00:00+01:00' },
      { closeAfter: 1791158400000, closeBefore: '2026-10-07T00:00:00.000999Z' },
      { closeAfter: new Date(AFTER), closeBefore: new Date(BEFORE) },
      WINDOW,
    ])('accepts normalized echoes and preserves metadata for %j', async (bounds) => {
      const meta = { ...WINDOW, provenance: { source: 'venue-rest' }, asOf: AFTER };
      const page = { limit: 1, offset: 2, total: 4, hasMore: true, nextCursor: 'next' };
      const { fn } = fakeFetch(ok(dataFor(method), { meta, page }));
      const result = await new Predictefy({ fetch: fn })[venue][method](bounds);
      expect([...result]).toEqual(dataFor(method));
      expect(result.meta).toEqual(meta);
      expect(result.page).toEqual(page);
      expect(result.nextCursor).toBe('next');
    });

    it.each([
      { closeAfter: AFTER },
      { closeBefore: BEFORE },
      { closeAfter: AFTER, closeBefore: AFTER },
    ])('accepts an empty page echoing exactly the sent bounds %j', async (bounds) => {
      const { fn } = fakeFetch(ok([], { meta: bounds }));
      const page = await new Predictefy({ fetch: fn })[venue][method](bounds);
      expect([...page]).toEqual([]);
      expect(page.meta).toEqual(bounds);
    });

    it('accepts an unbounded legacy page without an echo', async () => {
      const { fn } = fakeFetch(ok(dataFor(method)));
      const page = await new Predictefy({ fetch: fn })[venue][method]();
      expect([...page]).toEqual(dataFor(method));
      expect(page.meta).toBeUndefined();
    });

    it.each([null, AFTER, BEFORE, '2026-10-08T00:00:00.000Z'])(
      'still rejects resolutionDate=%s when the echo is correct',
      async (resolutionDate) => {
        const market = { marketId: 'outside', resolutionDate };
        const data = method.includes('Events') ? [{ id: 'event', markets: [market] }] : [market];
        const { fn } = fakeFetch(ok(data, { meta: WINDOW }));
        await expect(new Predictefy({ fetch: fn })[venue][method](WINDOW)).rejects.toMatchObject({
          code: 'CLOSE_BOUNDS_IGNORED',
          retryable: false,
        });
      },
    );
  });
});

it.each(METHODS)(
  '%s accepts undated members with include while enforcing dated bounds',
  async (method) => {
    const undated = { marketId: 'undated', resolutionDate: null };
    const data = method.includes('Events')
      ? [{ id: 'event', markets: [MARKET, undated] }]
      : [MARKET, undated];
    const outside = { marketId: 'outside', resolutionDate: AFTER };
    const bad = method.includes('Events')
      ? [{ id: 'event', markets: [outside, undated] }]
      : [outside, undated];
    const { fn, calls } = fakeFetch(
      ok(data, { meta: { ...WINDOW, undated: 'include' } }),
      ok(data, { meta: WINDOW }),
      ok(bad, { meta: { ...WINDOW, undated: 'include' } }),
    );
    const sdk = new Predictefy({ fetch: fn });
    const page = await sdk.polymarket[method]({ ...WINDOW, undated: 'include' });
    expect([...page]).toEqual(data);
    expect(page.meta?.undated).toBe('include');
    expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toMatchObject({
      ...WINDOW,
      undated: 'include',
    });
    for (const mode of ['exclude', 'include'] as const) {
      await expect(sdk.polymarket[method]({ ...WINDOW, undated: mode })).rejects.toMatchObject({
        code: 'CLOSE_BOUNDS_IGNORED',
        retryable: false,
        message: expect.stringContaining('outside the requested exclusive window'),
      });
    }
  },
);

it.each(['fetchEvents', 'fetchEventsPaginated'] as const)(
  '%s serializes each undated mode and preserves its empty-page echo',
  async (method) => {
    for (const undated of ['exclude', 'include', 'only'] as const) {
      const { fn, calls } = fakeFetch(ok([], { meta: { undated } }));
      const page = await new Predictefy({ fetch: fn }).router[method]({ undated });
      expect(page).toHaveLength(0);
      expect(page.meta?.undated).toBe(undated);
      expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toMatchObject({ undated });
    }
  },
);

it('refuses a later iterator page without an echo before yielding its matching row', async () => {
  const { fn, calls } = fakeFetch(
    ok([MARKET], { meta: WINDOW, nextCursor: 'next' }),
    ok([{ ...MARKET, marketId: 'unverified' }]),
  );
  const iterator = new Predictefy({ fetch: fn }).router.iterateMarkets(WINDOW);
  expect(await iterator.next()).toMatchObject({ value: MARKET, done: false });
  await expectEchoRefusal(iterator.next(), 'closeAfter');
  expect(calls).toHaveLength(2);
  expect(Object.fromEntries(parseUrl(calls[1]!.url).params)).toMatchObject({
    ...WINDOW,
    cursor: 'next',
  });
});

it('compares the echo against the bound sent before caller mutation', async () => {
  const bound = new Date(AFTER);
  const params = { closeAfter: bound };
  const fetch: typeof globalThis.fetch = async () => {
    bound.setUTCDate(6);
    params.closeAfter = new Date(BEFORE);
    return ok([MARKET], { meta: { closeAfter: AFTER } });
  };
  const page = await new Predictefy({ fetch }).router.fetchMarkets(params);
  expect([...page]).toEqual([MARKET]);
});

// 2026-10-11 (API close-bound echo, round 5): Guard every page before yielding any of its rows.
it.each([{ closeAfter: AFTER }, {}])(
  'refuses an unexpected echo on the second iterator page for %j',
  async (bounds) => {
    const { fn, calls } = fakeFetch(
      ok([MARKET], { meta: bounds, nextCursor: 'next' }),
      ok([{ ...MARKET, marketId: 'unverified' }], { meta: { ...bounds, closeBefore: BEFORE } }),
    );
    const iterator = new Predictefy({ fetch: fn }).router.iterateMarkets(bounds);
    expect(await iterator.next()).toMatchObject({ value: MARKET, done: false });
    const next = iterator.next();
    await expectEchoRefusal(next, 'closeBefore');
    await expect(next).rejects.toThrow(/unexpected.*echo/i);
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
    expect(calls).toHaveLength(2);
    expect(parseUrl(calls[1]!.url).params.get('closeBefore')).toBeNull();
  },
);
