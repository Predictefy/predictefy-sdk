import type { RouterClient, FetchMatchedMarketsParams } from '../src/index.js';

type IsExact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

async function check(client: RouterClient, flag: boolean, params: FetchMatchedMarketsParams) {
  const _defaults = await client.fetchMatchedMarkets();
  const _disabled = await client.fetchMatchedPrices({ includeUnpricedPairs: false });
  const _enabled = await client.fetchMatchedMarkets({ includeUnpricedPairs: true });
  const _alias = await client.fetchMatchedPrices({ includeUnpricedPairs: true });
  const _dynamic = await client.fetchMatchedMarkets({ includeUnpricedPairs: flag });
  const _broad = await client.fetchMatchedMarkets(params);
  type Prices<T> = T extends { priceA: infer A; priceB: infer B; priceDifference: infer D }
    ? [A, B, D]
    : never;
  type Numeric = [number, number, number];
  type Nullable = [number | null, number | null, number | null];
  const guards: [
    Assert<IsExact<Prices<(typeof _defaults)[number]>, Numeric>>,
    Assert<IsExact<Prices<(typeof _disabled)[number]>, Numeric>>,
    Assert<IsExact<Prices<(typeof _enabled)[number]>, Nullable>>,
    Assert<IsExact<Prices<(typeof _alias)[number]>, Nullable>>,
    Assert<IsExact<Prices<(typeof _dynamic)[number]>, Nullable>>,
    Assert<IsExact<Prices<(typeof _broad)[number]>, Numeric>>,
  ] = [true, true, true, true, true, true];
  return guards;
}
void check;
