import { describe, expect, it } from '@jest/globals';
import { Predictefy } from '../src/client.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

const detailProfile = 'polymarket-native-catalog-v1' as const;
describe.each(['fetchMarket', 'fetchEvent'] as const)('%s catalog profile', (method) => {
  const identity = method === 'fetchMarket' ? { marketId: '123' } : { eventId: 'event-1' };
  it('sends the exact profile and returns the acknowledged record', async () => {
    const data = { asOf: '2026-10-29T00:00:00Z' };
    const { fn, calls } = fakeFetch(ok(data, { meta: { detailProfile } }));
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    const result =
      method === 'fetchMarket'
        ? await client.polymarket.fetchMarket({ marketId: '123', detailProfile })
        : await client.polymarket.fetchEvent({ eventId: 'event-1', detailProfile });
    expect(result).toEqual(data);
    expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toEqual({
      ...identity,
      detailProfile,
    });
  });
  it.each([undefined, {}, { detailProfile: 'other' }])(
    'rejects an older/ignoring server without acknowledgement: %j',
    async (meta) => {
      const { fn, calls } = fakeFetch(ok({}, { meta }));
      const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
      const result =
        method === 'fetchMarket'
          ? client.polymarket.fetchMarket({ marketId: '123', detailProfile })
          : client.polymarket.fetchEvent({ eventId: 'event-1', detailProfile });
      await expect(result).rejects.toMatchObject({
        code: 'DETAIL_PROFILE_IGNORED',
        retryable: false,
      });
      expect(calls).toHaveLength(1);
    },
  );
  it('preserves the ordinary string lookup without requiring profile metadata', async () => {
    const { fn } = fakeFetch(ok({ asOf: null }));
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    expect(await client.polymarket[method]('id')).toEqual({ asOf: null });
  });
});

// 2026-10-29: the verified per-record observation passes through unchanged, null included.
describe('catalog observation on the native detail profile', () => {
  it.each([
    {
      version: 'polymarket-catalog-observation-v1',
      producer: 'catalog-keyset-walk',
      observedAt: '2026-10-29T04:00:00.000Z',
      gammaObservedAt: '2026-10-29T04:00:00.000Z',
      clobObservedAt: '2026-10-29T04:50:00.000Z',
    },
    null,
  ])('returns %j exactly as served', async (catalogObservation) => {
    const data = { marketId: '123', asOf: '2026-10-29T05:15:00.000Z', catalogObservation };
    const { fn } = fakeFetch(ok(data, { meta: { detailProfile } }));
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    const market = await client.polymarket.fetchMarket({ marketId: '123', detailProfile });
    expect(market.catalogObservation).toEqual(catalogObservation);
    expect(market.asOf).toBe('2026-10-29T05:15:00.000Z');
  });
});
