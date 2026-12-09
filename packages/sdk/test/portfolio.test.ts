import { describe, expect, it } from '@jest/globals';
import { Predictefy } from '../src/index.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

describe('portfolio client', () => {
  it('fetchPortfolio sends the address and csv venue filter and unwraps the response', async () => {
    const portfolio = {
      address: '0xabc',
      venues: {},
      totals: { markValueUsd: null, byVenue: {} },
      asOf: '2026-08-02T12:00:00.000Z',
    };
    const { fn, calls } = fakeFetch(ok(portfolio));
    const client = new Predictefy({ apiKey: 'pk_test', baseUrl: 'https://api.test', fetch: fn });

    const result = await client.fetchPortfolio({
      address: '0xabc',
      venues: ['hyperliquid', 'polymarket'],
    });

    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/portfolio');
    expect(Object.fromEntries(params)).toEqual({
      address: '0xabc',
      venues: 'hyperliquid,polymarket',
    });
    expect(result).toEqual(portfolio);
  });
});
