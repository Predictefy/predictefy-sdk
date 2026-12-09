import { describe, expect, it } from '@jest/globals';
import { Predictefy } from '../src/index.js';
import { fakeFetch, ok } from './helpers.js';

describe('Kalshi raw subtitle wire values', () => {
  it.each([
    {},
    { yesSubTitle: '', noSubTitle: null },
    { yesSubTitle: '  Alpha  ', noSubTitle: 'Other' },
  ])('preserves missing, string and null independently: %j', async (sourceMetadata) => {
    const { fn } = fakeFetch(ok({ marketId: 'KX-A', sourceMetadata }));
    const client = new Predictefy({ apiKey: 'pk_test_raw_subtitles', fetch: fn });
    const market = await client.kalshi.fetchMarket({ marketId: 'KX-A' });
    expect(market.sourceMetadata).toEqual(sourceMetadata);
  });
});
