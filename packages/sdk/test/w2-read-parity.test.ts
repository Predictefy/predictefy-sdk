import { readFileSync } from 'node:fs';
import { describe, expect, it } from '@jest/globals';
import {
  Predictefy,
  type HistoryMeta,
  type OrderBook,
  type PriceCandle,
  type SuccessEnvelope,
  type UnifiedMarket,
} from '../src/index.js';
import { fakeFetch, jsonResponse, ok, parseUrl } from './helpers.js';

// Python reads this same file. Compare the decoded values directly to the wire fields.
const { markets, reads } = JSON.parse(
  readFileSync(new URL('./fixtures/w2-ts-python-read-parity.json', import.meta.url), 'utf8'),
) as {
  markets: SuccessEnvelope<UnifiedMarket[]>;
  reads: Array<{
    venue: string;
    outcomeId: string;
    orderBook: SuccessEnvelope<OrderBook>;
    ohlcv: SuccessEnvelope<PriceCandle[], HistoryMeta>;
  }>;
};

function setup(...responses: Response[]) {
  const { fn, calls } = fakeFetch(...responses);
  const sdk = new Predictefy({ apiKey: 'testkey', baseUrl: 'https://api.test', fetch: fn });
  return { sdk, calls };
}

describe('W2 check 8: read parity with Python', () => {
  it('keeps all five router markets, their order, nulls and page metadata', async () => {
    const { sdk } = setup(jsonResponse(markets));
    const page = await sdk.router.fetchMarkets({ limit: 5, status: 'all' });

    const venues = ['polymarket', 'kalshi', 'limitless', 'myriad', 'hyperliquid'];
    expect(page.map((market) => market.sourceExchange)).toEqual(venues);
    expect(reads.map((row) => row.venue)).toEqual(venues);
    expect({ data: [...page], page: page.page, meta: page.meta }).toEqual({
      data: markets.data,
      page: markets.page,
      meta: markets.meta,
    });
  });

  it.each(reads)(
    '$venue preserves market detail, depth and hourly coverage',
    async ({ venue, outcomeId, orderBook, ohlcv }) => {
      const market = markets.data.find((row) => row.sourceExchange === venue)!;
      const { sdk, calls } = setup(ok(market), jsonResponse(orderBook), jsonResponse(ohlcv));
      const exchange = sdk.exchange(venue);
      const detail = await exchange.fetchMarket(market.marketId);
      expect(detail).toEqual(market);

      // Live books identify their outcome in the request. Use the parsed market's ID.
      const id = detail.outcomes[0]!.outcomeId;
      const book = await exchange.fetchOrderBook(id);
      const series = await exchange.fetchOHLCV({ outcomeId: id, resolution: '1h' });
      expect(book).toEqual(orderBook.data);
      // TS attaches history metadata to the array. Python returns it beside the rows.
      expect({ data: [...series], meta: series.meta }).toEqual({
        data: ohlcv.data,
        meta: ohlcv.meta,
      });
      expect(
        calls.map(({ url }) => {
          const { path, params } = parseUrl(url);
          return [path, Object.fromEntries(params)];
        }),
      ).toEqual([
        [`/api/${venue}/fetchMarket`, { marketId: market.marketId }],
        [`/api/${venue}/fetchOrderBook`, { outcomeId }],
        [`/api/${venue}/fetchOHLCV`, { outcomeId, resolution: '1h' }],
      ]);
    },
  );
});
