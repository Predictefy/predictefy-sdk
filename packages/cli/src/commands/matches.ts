// `predictefy matches *` — the cross-market intelligence family. These read the matcher's
// raw cosine-like similarity, never a calibrated confidence, and price differences here are
// INDICATIVE: only `arbitrage` and `discrepancies qualify` apply the executable gates.
import { Option, type Command } from 'commander';
import type { MatchSort } from '@predictefy/sdk';
import { addPageOptions, unitInterval, UsageError } from '../args.js';
import { defined, type CommandContext } from './context.js';

interface MatchOptions {
  marketId?: string;
  slug?: string;
  category?: string;
  minSimilarity?: number;
  minDifference?: number;
  pairVenues?: string;
  query?: string;
  sort?: MatchSort;
  limit?: number;
  offset?: number;
  live?: boolean;
}

const MATCH_SORTS = ['priceDifference', 'similarity'];

function addMatchFilters(command: Command): void {
  command.option('--category <slug>', 'canonical category');
  command.option('--query <text>', 'keyword filter over the match title');
  command.option('--min-similarity <n>', 'minimum raw similarity in [0, 1]', unitInterval);
  command.addOption(new Option('--sort <sort>').choices(MATCH_SORTS));
  addPageOptions(command);
}

/** compareMarketPrices / fetchHedges / fetchRelatedMarkets need marketId OR slug. */
function anchor(local: MatchOptions, name: string): { marketId: string } | { slug: string } {
  if (local.marketId) return { marketId: local.marketId };
  if (local.slug) return { slug: local.slug };
  throw new UsageError(`${name} requires --market-id or --slug`);
}

export function registerMatches(context: CommandContext): void {
  const { program, client, remote } = context;
  const matches = program
    .command('matches')
    .description('browse cross-venue market matches, hedges, and indicative price differences');
  // No match endpoint takes a venue, so an ignored --venue would pass off unfiltered rows.
  matches.hook('preAction', (_matches, command) =>
    context.noVenueFilter(command, `matches ${command.name()}`),
  );

  // Lookup mode (with --market-id/--slug) or browse mode (without).
  const list = matches.command('list').description('list matches for one market, or browse all');
  list.option('--market-id <id>', 'canonical "{venue}:{marketId}" anchor');
  list.option('--slug <slug>', 'market slug anchor');
  addMatchFilters(list);
  // 2026-10-05: Match discovery accepts the both-leg filter in browse mode.
  list.option(
    '--pair-venues <list>',
    'browse only: both legs on these comma-separated venues (at least two distinct)',
  );
  list.action(() => {
    const local = list.opts<MatchOptions>();
    return remote(list, () =>
      client().then((sdk) => sdk.router.fetchMarketMatches(matchParams(local))),
    );
  });

  const browse = matches.command('browse').description('browse the matches alias endpoint');
  browse.option('--market-id <id>', 'canonical "{venue}:{marketId}" anchor');
  browse.option('--slug <slug>', 'market slug anchor');
  addMatchFilters(browse);
  // 2026-10-05: The browse alias supports the same both-leg filter as matches list.
  browse.option(
    '--pair-venues <list>',
    'browse only: both legs on these comma-separated venues (at least two distinct)',
  );
  browse.action(() => {
    const local = browse.opts<MatchOptions>();
    return remote(browse, () =>
      client().then((sdk) => sdk.router.fetchMatches(matchParams(local))),
    );
  });

  const matchedMarkets = matches.command('markets').description('browse matched market pairs');
  addMatchFilters(matchedMarkets);
  matchedMarkets.option('--min-difference <n>', 'minimum indicative difference', unitInterval);
  // 2026-10-05: Expose the both-leg filter on matched-pair browsing.
  matchedMarkets.option(
    '--pair-venues <list>',
    'browse only: both legs on these comma-separated venues (at least two distinct)',
  );
  matchedMarkets.action(() => {
    const local = matchedMarkets.opts<MatchOptions>();
    return remote(matchedMarkets, () =>
      client().then((sdk) => sdk.router.fetchMatchedMarkets(matchedParams(local))),
    );
  });

  const matchedPrices = matches
    .command('prices')
    .description('browse matched pairs with their indicative prices');
  addMatchFilters(matchedPrices);
  matchedPrices.option('--min-difference <n>', 'minimum indicative difference', unitInterval);
  // 2026-10-05: Keep the price alias's browse filters aligned with matched markets.
  matchedPrices.option(
    '--pair-venues <list>',
    'browse only: both legs on these comma-separated venues (at least two distinct)',
  );
  matchedPrices.action(() => {
    const local = matchedPrices.opts<MatchOptions>();
    return remote(matchedPrices, () =>
      client().then((sdk) => sdk.router.fetchMatchedPrices(matchedParams(local))),
    );
  });

  const compare = matches
    .command('compare')
    .description('compare one market against its matches across venues');
  compare.option('--market-id <id>', 'canonical "{venue}:{marketId}" anchor');
  compare.option('--slug <slug>', 'market slug anchor');
  compare.option('--live', 'request a live price overlay');
  addPageOptions(compare);
  compare.action(() => {
    const local = compare.opts<MatchOptions>();
    return remote(compare, () =>
      client().then((sdk) =>
        sdk.router.compareMarketPrices({
          ...anchor(local, 'matches compare'),
          ...defined({ live: local.live, limit: local.limit, offset: local.offset }),
        }),
      ),
    );
  });

  const hedges = matches.command('hedges').description('list hedge candidates for one market');
  hedges.option('--market-id <id>', 'canonical "{venue}:{marketId}" anchor');
  hedges.option('--slug <slug>', 'market slug anchor');
  addPageOptions(hedges);
  hedges.action(() => {
    const local = hedges.opts<MatchOptions>();
    return remote(hedges, () =>
      client().then((sdk) =>
        sdk.router.fetchHedges({
          ...anchor(local, 'matches hedges'),
          ...defined({ limit: local.limit, offset: local.offset }),
        }),
      ),
    );
  });

  const related = matches.command('related').description('list markets related to one market');
  related.option('--market-id <id>', 'canonical "{venue}:{marketId}" anchor');
  related.option('--slug <slug>', 'market slug anchor');
  addPageOptions(related);
  related.action(() => {
    const local = related.opts<MatchOptions>();
    return remote(related, () =>
      client().then((sdk) =>
        sdk.router.fetchRelatedMarkets({
          ...anchor(local, 'matches related'),
          ...defined({ limit: local.limit, offset: local.offset }),
        }),
      ),
    );
  });

  // Event matches are the SAME real-world event across venues, not the same market.
  const events = matches.command('events').description('list cross-venue event matches');
  events.option('--event-id <id>', 'canonical "{venue}:{eventId}" anchor');
  events.option('--category <slug>', 'canonical category');
  events.option('--query <text>', 'keyword filter over the event cluster title');
  events.option('--min-similarity <n>', 'minimum cluster match score in [0, 1]', unitInterval);
  addPageOptions(events);
  events.action(() => {
    const local = events.opts<MatchOptions & { eventId?: string }>();
    return remote(events, () =>
      client().then((sdk) =>
        sdk.fetchEventMatches(
          defined({
            eventId: local.eventId,
            category: local.category,
            query: local.query,
            minSimilarity: local.minSimilarity,
            limit: local.limit,
            offset: local.offset,
          }),
        ),
      ),
    );
  });
}

function matchParams(local: MatchOptions) {
  return defined({
    marketId: local.marketId,
    slug: local.slug,
    category: local.category,
    query: local.query,
    minSimilarity: local.minSimilarity,
    pairVenues: local.pairVenues,
    sort: local.sort,
    limit: local.limit,
    offset: local.offset,
  });
}

function matchedParams(local: MatchOptions) {
  return defined({
    category: local.category,
    query: local.query,
    minSimilarity: local.minSimilarity,
    minDifference: local.minDifference,
    pairVenues: local.pairVenues,
    sort: local.sort,
    limit: local.limit,
    offset: local.offset,
  });
}
