// sdk-event-venue-volume.test.ts: verifies UnifiedEvent.venueVolume type parity
// and runtime preservation on fetchEvents / fetchEventsPaginated / fetchEvent.
import { describe, it, expect } from '@jest/globals';
import { Predictefy } from '../src/index.js';
import type { UnifiedEvent } from '../src/types.js';
import { fakeFetch, ok } from './helpers.js';

type IsExact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

export type UnifiedEventVenueVolumeTypeGuard = [
  Assert<IsExact<UnifiedEvent['venueVolume'], number | null>>,
  Assert<IsExact<UnifiedEvent['venueVolume'], UnifiedEvent['venueVolume24h']>>,
];

function createClient(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: 'pk_test', fetch: fn });
}

function makeEvent(overrides: Partial<UnifiedEvent> = {}): UnifiedEvent {
  return {
    id: 'evt-1',
    title: 'Presidential Election Winner 2028',
    description: 'Parent event description',
    slug: 'presidential-election-winner-2028',
    markets: [],
    marketCount: 12,
    marketsTruncated: true,
    volume24h: 1250000,
    venueVolume24h: 1300000,
    venueVolume: 763870000,
    createdAt: '2026-01-15T00:00:00.000Z',
    url: 'https://polymarket.com/event/presidential-election-winner-2028',
    sourceExchange: 'polymarket',
    asOf: '2026-12-30T12:00:00.000Z',
    provenance: { source: 'venue-rest' },
    ...overrides,
  };
}

describe('UnifiedEvent venueVolume preservation', () => {
  it('preserves numeric, zero, fractional, and null venueVolume values on fetchEvents', async () => {
    const withLargeVolume = makeEvent({
      id: 'evt-large',
      slug: 'evt-large',
      venueVolume: 763870000,
      venueVolume24h: 4250000,
    });
    const withFractionalVolume = makeEvent({
      id: 'evt-fractional',
      slug: 'evt-fractional',
      venueVolume: 18423.45,
      venueVolume24h: 912.25,
    });
    const withZeroVolume = makeEvent({
      id: 'evt-zero',
      slug: 'evt-zero',
      venueVolume: 0,
      venueVolume24h: 0,
    });
    const withNullVolume = makeEvent({
      id: 'evt-null',
      slug: 'evt-null',
      venueVolume: null,
      venueVolume24h: null,
      sourceExchange: 'kalshi',
    });

    const { fn } = fakeFetch(
      ok([withLargeVolume, withFractionalVolume, withZeroVolume, withNullVolume], {
        meta: { asOf: '2026-12-30T12:00:00.000Z', provenance: { source: 'venue-rest' } },
        page: { limit: 10, offset: 0, total: 4, hasMore: false },
      }),
    );

    const events = await createClient(fn).router.fetchEvents({ limit: 10 });
    expect(events).toHaveLength(4);
    expect(events[0]?.venueVolume).toBe(763870000);
    expect(events[0]?.venueVolume24h).toBe(4250000);
    expect(events[1]?.venueVolume).toBe(18423.45);
    expect(events[2]?.venueVolume).toBe(0);
    expect(events[3]?.venueVolume).toBeNull();
    expect(Object.hasOwn(events[3]!, 'venueVolume')).toBe(true);
    expect(events.page?.total).toBe(4);
  });

  it('preserves venueVolume on fetchEventsPaginated', async () => {
    const first = makeEvent({ id: 'evt-page-1', venueVolume: 763870000 });
    const second = makeEvent({ id: 'evt-page-2', venueVolume: null });
    const { fn } = fakeFetch(
      ok([first, second], {
        page: { limit: 2, offset: 0, total: 2, hasMore: false },
      }),
    );

    const events = await createClient(fn).polymarket.fetchEventsPaginated({ limit: 2 });
    expect(events.map((event) => event.venueVolume)).toEqual([763870000, null]);
  });

  it('preserves numeric and null venueVolume on fetchEvent responses', async () => {
    const numericEvent = makeEvent({
      id: 'evt-numeric',
      slug: 'evt-numeric',
      venueVolume: 763870000,
    });
    const nullEvent = makeEvent({
      id: 'evt-missing-venue-volume',
      slug: 'evt-missing-venue-volume',
      venueVolume: null,
    });

    const { fn } = fakeFetch(ok(numericEvent), ok(nullEvent));
    const sdk = createClient(fn);

    const singleNumeric = await sdk.polymarket.fetchEvent('evt-numeric');
    expect(singleNumeric.venueVolume).toBe(763870000);
    expect(singleNumeric.venueVolume24h).toBe(1300000);

    const singleNull = await sdk.polymarket.fetchEvent({ slug: 'evt-missing-venue-volume' });
    expect(singleNull.venueVolume).toBeNull();
    expect(Object.hasOwn(singleNull, 'venueVolume')).toBe(true);
  });
});
