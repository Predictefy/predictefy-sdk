import { describe, expect, it } from '@jest/globals';
import { Predictefy } from '../src/client.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';
const detailProfile = 'polymarket-native-catalog-v1' as const;
const data = { marketId: '123', sourceExchange: 'polymarket', asOf: '2026-07-11T00:00:00Z' };
describe.each(['tokenId', 'conditionId'] as const)('%s exact native lookup', (kind) => {
  const value = kind === 'tokenId' ? '1001' : '0x' + 'A'.repeat(64);
  const params = { detailProfile, nativeLookupKind: kind, nativeLookupValue: value };
  it('sends only explicit controls and checks the canonical acknowledgement', async () => {
    const { fn, calls } = fakeFetch(
      ok(data, {
        meta: {
          detailProfile,
          nativeLookup: { kind, value: value.toLowerCase(), marketId: '123' },
        },
      }),
    );
    const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
    expect(await client.polymarket.fetchMarket(params)).toEqual(data);
    expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toEqual(params);
  });
  it.each(['absent', 'kind', 'value', 'market', 'venue', 'empty-market', 'missing-market'])(
    'refuses %s acknowledgement without retries',
    async (bad) => {
      const ack = { kind, value: value.toLowerCase(), marketId: '123' };
      const meta = {
        detailProfile,
        nativeLookup:
          bad === 'absent'
            ? undefined
            : {
                ...ack,
                ...(bad === 'kind' ? { kind: 'other' } : {}),
                ...(bad === 'value' ? { value: '999' } : {}),
                ...(bad === 'market' ? { marketId: '999' } : {}),
              },
      };
      const { fn, calls } = fakeFetch(
        ok(
          {
            ...data,
            ...(bad === 'venue' ? { sourceExchange: 'kalshi' } : {}),
            ...(bad === 'empty-market' ? { marketId: '' } : {}),
            ...(bad === 'missing-market' ? { marketId: undefined } : {}),
          },
          { meta },
        ),
      );
      const client = new Predictefy({ apiKey: 'pk_test', fetch: fn });
      await expect(client.polymarket.fetchMarket(params)).rejects.toMatchObject({
        code: 'NATIVE_IDENTITY_LOOKUP_IGNORED',
        retryable: false,
      });
      expect(calls).toHaveLength(1);
    },
  );
});
