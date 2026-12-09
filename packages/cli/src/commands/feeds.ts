// `predictefy feeds *` — the nine Data Feeds reads (Binance spot, Chainlink oracle).
// Feeds are reference-price sources, not prediction-market venues, so they take a feed id
// and a symbol rather than --venue.
import { Option } from 'commander';
import { commaSeparated, positiveInteger } from '../args.js';
import { defined, type CommandContext } from './context.js';

export function registerFeeds(context: CommandContext): void {
  const { program, client, remote } = context;
  const feeds = program
    .command('feeds')
    .description('read Data Feeds reference prices, candles, and oracle rounds');

  const list = feeds.command('list').description('list available feeds');
  list.action(() => remote(list, () => client().then((sdk) => sdk.feeds.list())));

  const markets = feeds.command('markets <feed>').description('load one feed symbol directory');
  markets.action((feed: string) =>
    remote(markets, () => client().then((sdk) => sdk.feeds.loadMarkets(feed))),
  );

  const ticker = feeds.command('ticker <feed> <symbol>').description('fetch one reference ticker');
  ticker.action((feed: string, symbol: string) =>
    remote(ticker, () => client().then((sdk) => sdk.feeds.fetchTicker({ feed, symbol }))),
  );

  const tickers = feeds.command('tickers <feed>').description('fetch many reference tickers');
  tickers.option('--symbols <list>', 'comma-separated symbols', commaSeparated);
  tickers.action((feed: string) => {
    const local = tickers.opts<{ symbols?: string[] }>();
    return remote(tickers, () =>
      client().then((sdk) =>
        sdk.feeds.fetchTickers({ feed, ...defined({ symbols: local.symbols }) }),
      ),
    );
  });

  const candles = feeds.command('candles <feed> <symbol>').description('fetch feed OHLCV candles');
  candles.option('--timeframe <timeframe>', 'candle timeframe, e.g. 1h');
  candles.option('--since <epochMs>', 'epoch-ms lower bound', positiveInteger);
  candles.option('--limit <n>', 'maximum candles', positiveInteger);
  candles.action((feed: string, symbol: string) => {
    const local = candles.opts<{ timeframe?: string; since?: number; limit?: number }>();
    return remote(candles, () =>
      client().then((sdk) =>
        sdk.feeds.fetchOHLCV({
          feed,
          symbol,
          ...defined({ timeframe: local.timeframe, since: local.since, limit: local.limit }),
        }),
      ),
    );
  });

  // The hosted API answers this one with an honest refusal: reference feeds publish no book.
  // The command exists so that refusal is discoverable rather than a missing verb.
  const orderbook = feeds
    .command('orderbook <feed>')
    .description('fetch a feed order book (reference feeds answer NOT_SUPPORTED)');
  orderbook.option('--symbol <symbol>', 'feed symbol');
  orderbook.action((feed: string) => {
    const local = orderbook.opts<{ symbol?: string }>();
    return remote(orderbook, () =>
      client().then((sdk) =>
        sdk.feeds.feedFetchOrderBook({ feed, ...defined({ symbol: local.symbol }) }),
      ),
    );
  });

  const oracleRound = feeds
    .command('oracle-round <feed> <pair>')
    .description('fetch the latest oracle round');
  oracleRound.action((feed: string, pair: string) =>
    remote(oracleRound, () => client().then((sdk) => sdk.feeds.fetchOracleRound({ feed, pair }))),
  );

  const oracleHistory = feeds
    .command('oracle-history <feed> <pair>')
    .description('fetch recent oracle rounds');
  oracleHistory.option('--limit <n>', 'maximum rounds', positiveInteger);
  oracleHistory.action((feed: string, pair: string) => {
    const local = oracleHistory.opts<{ limit?: number }>();
    return remote(oracleHistory, () =>
      client().then((sdk) =>
        sdk.feeds.fetchOracleHistory({ feed, pair, ...defined({ limit: local.limit }) }),
      ),
    );
  });

  // Bounds are epoch SECONDS here (the feed sources' own unit), unlike `candles --since`.
  const history = feeds
    .command('history <feed> <symbol>')
    .description('fetch historical feed prices');
  history.option('--from <epochSeconds>', 'inclusive lower bound', positiveInteger);
  history.option('--until <epochSeconds>', 'inclusive upper bound', positiveInteger);
  history.option('--max-size <n>', 'maximum records', positiveInteger);
  history.addOption(new Option('--order <order>', 'sort by event time').choices(['asc', 'desc']));
  history.action((feed: string, symbol: string) => {
    const local = history.opts<{
      from?: number;
      until?: number;
      maxSize?: number;
      order?: 'asc' | 'desc';
    }>();
    return remote(history, () =>
      client().then((sdk) =>
        sdk.feeds.fetchHistoricalPrices({
          feed,
          symbol,
          ...defined({
            fromTimestamp: local.from,
            untilTimestamp: local.until,
            maxSize: local.maxSize,
            order: local.order,
          }),
        }),
      ),
    );
  });
}
