import { describe, expect, it } from '@jest/globals';
import { Predictefy } from '../src/index.js';
import type { MarketOutcome, PolymarketTokenProvenance } from '../src/types.js';
import { fakeFetch, ok } from './helpers.js';

describe('optional Polymarket outcome origin on the SDK wire', () => {
  it('preserves proof, explicit fallback and legacy absence without changing IDs', async () => {
    const proof: PolymarketTokenProvenance = { source: 'gamma-clobTokenIds', tokenId: '0' };
    const outcomes: MarketOutcome[] = [
      { outcomeId: '0', label: 'Yes', price: 0.6, metadata: { polymarketToken: proof } },
      {
        outcomeId: 'm1:1',
        label: 'No',
        price: 0.4,
        metadata: { polymarketToken: { source: 'ordinal-fallback' } },
      },
      { outcomeId: 'legacy', label: 'Legacy', price: null, metadata: { nativeOutcomeId: '123' } },
    ];
    const { fn } = fakeFetch(ok([{ marketId: 'm1', outcomes }]));
    const client = new Predictefy({ apiKey: 'pk_test_token_origin', fetch: fn });
    const result = await client.polymarket.fetchMarkets();
    expect(result[0]!.outcomes).toEqual(outcomes);
    const marker = result[0]!.outcomes[0]!.metadata!.polymarketToken;
    if (marker?.source === 'gamma-clobTokenIds') expect(marker.tokenId).toBe('0');
  });
});
