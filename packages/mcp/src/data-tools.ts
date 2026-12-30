// data-tools.ts — the remaining READ surface that brings MCP to REST parity: catalog metadata,
// batch books, the stateless execution-price calculators, the pure catalog filters, wallet trade
// history, Data Feeds, hosted account resources, funding/bridge reads, the platform singletons,
// and enterprise SQL. Every tool is a thin mapping onto a @predictefy/sdk method — the SDK is the
// transport, exactly like the original read tools; nothing here hand-rolls HTTP.
//
// Grouping rule: one PARAMETERIZED tool per REST family (a `kind` enum selects the verb) rather
// than one tool per route, so the agent-facing tool list stays readable.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  FilterCriteriaError,
  filterEvents,
  filterMarkets,
  parseEventCriteria,
  parseMarketCriteria,
  type EventSort,
  type Predictefy,
  type RewardProgramType,
} from '@predictefy/sdk';
import { assertVenue } from './venues.js';
import {
  MAX_LIST_LIMIT,
  MAX_OHLCV_LIMIT,
  MAX_RESPONSE_BYTES,
  capPayload,
  clampLimit,
  clampOffset,
  fetchPageWithinBudget,
  type PageResult,
} from './guardrails.js';
import {
  PAGE_CURSOR_SENTENCE,
  READ_ONLY,
  TOP_CURSOR_SENTENCE,
  type ToolRunner,
  capInput,
  capCompleteSet,
  csvList,
  cursorArg,
  eventsPayload,
  listLimit,
  marketSortValues,
  pagePayload,
  rejectUnsupported,
  requireNonBlank,
  requirePathSegment,
  venueOptional,
  venueRequired,
} from './tool-shared.js';
import {
  formatDetailedExecutionPrice,
  formatPlainExecutionPrice,
  parsePositiveFiniteSize,
  parseSuppliedOrderBook,
} from './quote-preview.js';

export const incentivesSchema = z
  .string()
  .regex(
    /^(any|(liquidity|maker_rebate|volume|points|fee_share)(,(liquidity|maker_rebate|volume|points|fee_share))*)$/,
  )
  .optional()
  .describe(
    'Markets only: any active programme, or a comma-separated type list. Filters before counts and pagination; independent of rewardsOnly and USD daily rates. Programme coverage currently includes only Kalshi; other venues report unknown. Some requests require active status and at most 5,000 candidate markets; unsupported status or overflow returns a non-retryable 400, while a catalog that is not ready returns retryable 503.',
  );

/** The schema verifies every type before this conversion to the SDK array form. */
export function incentivesFilter(
  value: string | undefined,
): 'any' | RewardProgramType[] | undefined {
  return value === undefined
    ? undefined
    : value === 'any'
      ? 'any'
      : (value.split(',') as RewardProgramType[]);
}

export const REWARDS_MARKET_DESCRIPTION =
  ' Market rows include rewards with coverage verified, none or unknown and programs carrying ' +
  'poolId, scope, type, native budget or rate amount, period, constraints with basis, source URL ' +
  'and observedAt, and published or derived provenance. A programme before its period start or past its period end is not ' +
  'active. Programme coverage currently includes only Kalshi; other venues report unknown. Some requests require active status and at most 5,000 candidate markets; unsupported status or overflow returns a non-retryable 400, while a catalog that is not ready returns retryable 503. Points ' +
  'carry no currency and never enter a USD sort or filter. rewardsDailyRate and rewardsOnly ' +
  'retain their stored USD/day semantics.';

export interface DataToolDeps {
  /** The shared per-call rails (time budget, typed-error mapping, key redaction). */
  run: ToolRunner;
  /** The hosted-API SDK client — the ONLY transport these tools use. */
  api: Predictefy;
  /** 2026-10-09 (round 8): the API's direct-offset cap (PREDICTEFY_API_MAX_OFFSET) that event
   *  resume offsets stay within. */
  apiMaxOffset: number;
}

// 2026-10-10: Share the SDK echo contract across bounded tool descriptions.
export const CLOSE_DATE_ECHO_RULES =
  'meta.closeAfter and meta.closeBefore are each present exactly when the matching bound was ' +
  'supplied and accepted, including empty and continuation pages. Each echo is the normalized ' +
  'UTC ISO timestamp with millisecond precision used by the server. Older servers omit these echoes. ' +
  'The SDK refuses missing or mismatched requested echoes with CLOSE_BOUNDS_IGNORED ' +
  '(status 0, retryable false), naming the meta field. ' +
  'A page carrying an echo for a bound the request did not send is refused with ' +
  'non-retryable CLOSE_BOUNDS_IGNORED, naming meta.closeAfter or meta.closeBefore. ' +
  'This tool returns isError true without the page.';

// 2026-10-05: Keep close-window rules consistent across all catalog listing tools.
const CLOSE_DATE_RULES =
  'Accepts epoch milliseconds (not seconds), YYYY-MM-DD (UTC midnight), or an RFC 3339 (ISO-8601) ' +
  'date-time with Z or a +HH:MM/-HH:MM offset (colon required). ' +
  'Markets with no close date are excluded. Equal bounds give an empty result. ' +
  'Invalid values or closeAfter later than closeBefore return 400 VALIDATION_ERROR. ' +
  'For events, bounds filter member markets before grouping. ' +
  CLOSE_DATE_ECHO_RULES;

export const closeDateFilterSchema = {
  closeAfter: z
    .string()
    .optional()
    .describe(`Exclusive lower bound (strictly after). ${CLOSE_DATE_RULES}`),
  closeBefore: z
    .string()
    .optional()
    .describe(`Exclusive upper bound (strictly before). ${CLOSE_DATE_RULES}`),
};

/** An account list page: rows plus its pagination/provenance metadata. */
interface AccountPage {
  rows: unknown[];
  nextCursor: string | null;
  meta: unknown;
  totalCount?: number;
}

/** 2026-10-29: normalize an account page to the helper envelope.
 *  Key order matches the old serializer, so a fitting page stays byte-identical. */
function accountResult(page: AccountPage): PageResult {
  // Plain record so `data` stays LAST in insertion order (byte-identical output).
  const result: Record<string, unknown> = { nextCursor: page.nextCursor };
  if (page.meta !== undefined) result.meta = page.meta;
  if (page.totalCount !== undefined) result.totalCount = page.totalCount;
  result.data = page.rows;
  return result as PageResult;
}

const EMPTY_EXTRA: Record<string, unknown> = Object.freeze({});

const stringifyPageResult = (result: PageResult): string => JSON.stringify(result);

function needFeedSymbol(kind: string, symbol: string | undefined): string {
  return requireNonBlank(symbol, 'symbol', `kind=${kind} needs a symbol.`);
}

function needFeedPair(kind: string, pair: string | undefined): string {
  return requireNonBlank(pair, 'pair', `kind=${kind} needs an oracle pair.`);
}

/** Serialize an account list page under the shared response byte budget. An oversized page is
 *  fetched AGAIN at the largest fitting limit, so its cursor never skips rows. */
function accountPayload(
  fetchPage: (limit: number) => Promise<AccountPage>,
  requestedLimit: number,
  tool: string,
): Promise<string> {
  return fetchPageWithinBudget(
    async (limit) => accountResult(await fetchPage(limit)),
    requestedLimit,
    stringifyPageResult,
    MAX_RESPONSE_BYTES,
    tool,
  );
}

/** Register the parity READ tools. Always on — they only spend the caller's own key. */
export function registerDataTools(server: McpServer, deps: DataToolDeps): void {
  /** Resolve an OPTIONAL venue arg: validate when given, else the all-venues router. */
  const exchangeFor = (venue: string | undefined) => {
    if (venue === undefined) return deps.api.exchange('router');
    assertVenue(venue);
    return deps.api.exchange(venue);
  };

  /** Resolve a REQUIRED venue arg (venue-scoped verbs — no router). */
  const venueClient = (venue: string) => {
    assertVenue(venue);
    return deps.api.exchange(venue);
  };

  // ── get_catalog_metadata ── the catalog verbs that are not markets/events lookups. ────
  server.registerTool(
    'get_catalog_metadata',
    {
      title: 'Get catalog metadata',
      description:
        'Catalog metadata beyond market/event lookup. `kind`: `categories` and `tags` return the ' +
        'Predictefy canonical taxonomy; `series` lists venue series (empty where a venue has ' +
        'none); `event-metadata` returns venue-native event metadata (Kalshi today — other venues ' +
        'answer NOT_SUPPORTED honestly); `capabilities` returns the venue capability map ' +
        "(`has`), where each verb is true, false, or 'emulated'; `markets` and `events` are the " +
        'cursor-paginated catalog pages (pass `cursor` to walk them). `capabilities` and ' +
        '`event-metadata` require a venue; the rest default to the ALL-venues router. ' +
        'For markets and events: ' +
        REWARDS_MARKET_DESCRIPTION +
        CLOSE_DATE_ECHO_RULES +
        PAGE_CURSOR_SENTENCE,
      inputSchema: {
        kind: z
          .enum([
            'categories',
            'tags',
            'series',
            'event-metadata',
            'capabilities',
            'markets',
            'events',
          ])
          .describe('Which catalog verb to call.'),
        venue: venueOptional,
        eventId: z.string().optional().describe('kind=event-metadata: the venue event id.'),
        category: z
          .string()
          .optional()
          .describe('kind=tags: narrow to one category. kind=series/markets/events: filter.'),
        query: z.string().optional().describe('kind=series/markets/events: full-text filter.'),
        // 2026-10-29: the REST-supported filters the catalog
        // tool used to drop. Kind guards below refuse each one where its route cannot honor it.
        q: z
          .string()
          .optional()
          .describe(
            'kind=series/markets/events: alias for query; query takes precedence when both are sent.',
          ),
        series: z.string().optional().describe('kind=series/events: series filter.'),
        categories: z
          .string()
          .optional()
          .describe('kind=series/markets/events: comma-separated canonical category slugs.'),
        excludeCategories: z
          .string()
          .optional()
          .describe(
            'kind=series/markets/events: comma-separated canonical category slugs to drop.',
          ),
        tags: z
          .string()
          .optional()
          .describe('kind=series/markets/events: comma-separated canonical tag slugs.'),
        excludeTags: z
          .string()
          .optional()
          .describe('kind=series/markets/events: comma-separated canonical tag slugs to drop.'),
        venues: z
          .string()
          .optional()
          .describe(
            'kind=markets/events: comma-separated served venues; use the all-venues router ' +
              'for more than one.',
          ),
        marketId: z
          .string()
          .optional()
          .describe('kind=markets: venue raw id, or canonical {venue}:{marketId} when it matches.'),
        slug: z.string().optional().describe('kind=markets: market slug filter.'),
        searchIn: z
          .enum(['title', 'description', 'both'])
          .optional()
          .describe('kind=markets: field search target.'),
        searchMode: z
          .enum(['lexical', 'semantic', 'hybrid'])
          .optional()
          .describe('kind=markets: search mode.'),
        searchMatch: z
          .enum(['word', 'prefix'])
          .optional()
          .describe(
            'kind=markets: word matches whole tokens; prefix requires searchMode=lexical and ' +
              'searchIn=title or absent.',
          ),
        sort: z
          .enum(marketSortValues)
          .optional()
          .describe(
            'kind=series/markets/events: ordering; the series and event routes validate their ' +
              'narrower sort subset. kind=events: totalVolume ranks the all-USD lifetime sum ' +
              'over members with a known value (unknown members are skipped, null only when no ' +
              'member is known) where event aggregates are enabled.',
          ),
        sortDir: z
          .enum(['asc', 'desc'])
          .optional()
          .describe('kind=markets/events: sort direction.'),
        rewardsOnly: z
          .boolean()
          .optional()
          .describe('kind=markets: true keeps only markets whose venue pays liquidity rewards.'),
        incentives: incentivesSchema,
        volume24hMin: z
          .number()
          .optional()
          .describe(
            'kind=markets/events: inclusive minimum native 24-hour volume; unavailable volume ' +
              'does not match. kind=events: the bound reads the known-member 24h sum, so a ' +
              'partial event can match; honored only where event aggregates are enabled; elsewhere it ' +
              'answers 400.',
          ),
        // 2026-10-31: maximum bounds, mirrored from the minimums beside them.
        volume24hMax: z
          .number()
          .optional()
          .describe(
            'kind=markets/events: inclusive maximum native 24-hour volume; unavailable volume ' +
              'does not match. kind=events: the bound needs every member 24h value, so any ' +
              'unknown member never matches; honored only where event aggregates are enabled; ' +
              'elsewhere it answers 400.',
          ),
        // 2026-10-31: the aggregate marker is event-list only.
        eventAggregates: z
          .boolean()
          .optional()
          .describe(
            'kind=events: attach aggregates to each event without another marker. Honored only ' +
              'where event aggregates are enabled; ignored elsewhere.',
          ),
        liquidityMin: z
          .number()
          .optional()
          .describe(
            'kind=markets: inclusive minimum native liquidity; unavailable liquidity does not match.',
          ),
        liquidityMax: z
          .number()
          .optional()
          .describe(
            'kind=markets: inclusive maximum native liquidity; unavailable liquidity does not match.',
          ),
        priceMin: z
          .number()
          .optional()
          .describe(
            'kind=markets: inclusive minimum stored yes price before the live overlay (0..1).',
          ),
        priceMax: z
          .number()
          .optional()
          .describe(
            'kind=markets: inclusive maximum stored yes price before the live overlay (0..1); ' +
              'must be at least priceMin.',
          ),
        priceChange24hMin: z
          .number()
          .optional()
          .describe(
            'kind=markets: inclusive signed minimum representative 24-hour probability delta ' +
              '(-1..1); requires the open-market movers index.',
          ),
        closeAfter: closeDateFilterSchema.closeAfter.describe(
          `kind=markets/events only: exclusive lower bound (strictly after). ${CLOSE_DATE_RULES}`,
        ),
        closeBefore: closeDateFilterSchema.closeBefore.describe(
          `kind=markets/events only: exclusive upper bound (strictly before). ${CLOSE_DATE_RULES}`,
        ),
        // 2026-10-19 (terminal catalog): Market-only read controls beside the close bounds.
        undated: z
          .enum(['exclude', 'include', 'only'])
          .optional()
          .describe(
            'kind=markets only: exclude (default) drops undated markets under a close bound; ' +
              'include keeps them; only returns undated markets and rejects close bounds.',
          ),
        ids: z
          .string()
          .optional()
          .describe(
            'kind=markets only: comma-separated venue-prefixed market ids, at most 80; the ' +
              'response keeps the requested order and meta.count reports the returned match count.',
          ),
        updatedAfter: z
          .string()
          .optional()
          .describe(
            'kind=markets only: exclusive lower bound on the row write time; requires an ISO ' +
              'timestamp with seconds and a timezone.',
          ),
        status: z
          .enum(['active', 'inactive', 'closed', 'resolved', 'all'])
          .optional()
          .describe('kind=series/markets/events: status filter (default: active).'),
        cursor: z
          .string()
          .optional()
          .describe('kind=series/markets/events only: opaque cursor from the prior page.'),
        limit: z
          .number()
          .optional()
          .describe(
            'kind=series/markets/events only — categories, tags, capabilities, and ' +
              `event-metadata are unpaginated. Max rows (server-side cap: ${MAX_LIST_LIMIT}).`,
          ),
        offset: z
          .number()
          .optional()
          .describe(
            `kind=series/markets/events only: pagination offset (server-side cap: ${deps.apiMaxOffset}).`,
          ),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        if (
          args.kind !== 'markets' &&
          args.kind !== 'events' &&
          (args.closeAfter !== undefined || args.closeBefore !== undefined)
        ) {
          throw new Error('closeAfter and closeBefore require kind=markets or kind=events.');
        }
        // 2026-10-19 (terminal catalog): These controls exist on market lists only.
        if (
          args.kind !== 'markets' &&
          (args.undated !== undefined || args.ids !== undefined || args.updatedAfter !== undefined)
        ) {
          throw new Error('undated, ids and updatedAfter require kind=markets.');
        }
        // 2026-10-29: each new filter is refused where its route
        // cannot honor it, never dropped in silence.
        // 2026-10-31: the 24h bounds are market or event controls.
        // Every other kind refuses them, and eventAggregates is event-list only.
        if (
          args.kind !== 'markets' &&
          args.kind !== 'events' &&
          (args.volume24hMin !== undefined || args.volume24hMax !== undefined)
        ) {
          rejectUnsupported('get_catalog_metadata', args.kind, 'kind=markets or kind=events', {
            volume24hMin: args.volume24hMin,
            volume24hMax: args.volume24hMax,
          });
        }
        if (args.kind !== 'events' && args.eventAggregates !== undefined) {
          rejectUnsupported('get_catalog_metadata', args.kind, 'kind=events', {
            eventAggregates: args.eventAggregates,
          });
        }
        if (args.kind !== 'markets') {
          if (args.incentives !== undefined) {
            rejectUnsupported('get_catalog_metadata', args.kind, 'kind=markets', {
              incentives: args.incentives,
            });
          }
          if (
            args.marketId !== undefined ||
            args.slug !== undefined ||
            args.searchIn !== undefined ||
            args.searchMode !== undefined ||
            args.searchMatch !== undefined ||
            args.rewardsOnly !== undefined ||
            args.liquidityMin !== undefined ||
            args.liquidityMax !== undefined ||
            args.priceMin !== undefined ||
            args.priceMax !== undefined ||
            args.priceChange24hMin !== undefined
          ) {
            rejectUnsupported('get_catalog_metadata', args.kind, 'kind=markets or kind=events', {
              marketId: args.marketId,
              slug: args.slug,
              searchIn: args.searchIn,
              searchMode: args.searchMode,
              searchMatch: args.searchMatch,
              rewardsOnly: args.rewardsOnly,
              liquidityMin: args.liquidityMin,
              liquidityMax: args.liquidityMax,
              priceMin: args.priceMin,
              priceMax: args.priceMax,
              priceChange24hMin: args.priceChange24hMin,
            });
          }
        }
        if (args.kind === 'series' && (args.sortDir !== undefined || args.venues !== undefined)) {
          rejectUnsupported('get_catalog_metadata', 'series', 'kind=markets or kind=events', {
            sortDir: args.sortDir,
            venues: args.venues,
          });
        }
        if (args.kind === 'markets' && args.series !== undefined) {
          rejectUnsupported('get_catalog_metadata', 'markets', 'kind=series or kind=events', {
            series: args.series,
          });
        }
        if (args.kind === 'capabilities') {
          if (args.venue === undefined) {
            throw new Error('kind=capabilities needs a venue (the router has no capability map).');
          }
          return capPayload(await venueClient(args.venue).has());
        }
        if (args.kind === 'event-metadata') {
          if (args.venue === undefined) {
            throw new Error('kind=event-metadata needs both a venue and an eventId.');
          }
          const eventId = requirePathSegment(args.eventId, 'eventId', {
            missingMessage: 'kind=event-metadata needs both a venue and an eventId.',
          });
          return capPayload(await venueClient(args.venue).fetchEventMetadata({ eventId }));
        }
        const exchange = exchangeFor(args.venue);
        if (args.kind === 'categories') return capPayload(await exchange.fetchCategories());
        if (args.kind === 'tags') {
          return capPayload(await exchange.fetchTags({ category: args.category }));
        }
        // 2026-10-29: one param set per kind, so a declared filter
        // reaches the route the selected kind actually calls.
        const offset = clampOffset(args.offset, deps.apiMaxOffset);
        const categories = args.categories?.split(',');
        const excludeCategories = args.excludeCategories?.split(',');
        const tags = args.tags?.split(',');
        const excludeTags = args.excludeTags?.split(',');
        // 2026-10-29: the same page, refetched at a fitting limit.
        if (args.kind === 'series') {
          const seriesLimit = clampLimit(args.limit, MAX_LIST_LIMIT, 20);
          const seriesParams = {
            query: args.query,
            category: args.category,
            status: args.status,
            cursor: args.cursor,
            limit: seriesLimit,
            offset,
            categories,
            excludeCategories,
            tags,
            excludeTags,
            q: args.q,
            series: args.series,
            // The series route validates its narrower EventSort subset.
            sort: args.sort as EventSort | undefined,
          };
          return pagePayload(
            (pageLimit) =>
              exchange.fetchSeries(
                pageLimit === seriesLimit ? seriesParams : { ...seriesParams, limit: pageLimit },
              ),
            seriesLimit,
            'get_catalog_metadata',
          );
        }
        // The *Paginated aliases the REST surface documents; they preserve the page envelope.
        if (args.kind === 'events') {
          const limit = clampLimit(args.limit, MAX_LIST_LIMIT, 20);
          const page = await exchange.fetchEventsPaginated({
            query: args.query,
            category: args.category,
            status: args.status,
            cursor: args.cursor,
            limit,
            offset,
            categories,
            excludeCategories,
            tags,
            excludeTags,
            q: args.q,
            series: args.series,
            venues: args.venues?.split(','),
            sort: args.sort as EventSort | undefined,
            sortDir: args.sortDir,
            // 2026-10-31: event aggregate controls pass through.
            volume24hMin: args.volume24hMin,
            volume24hMax: args.volume24hMax,
            eventAggregates: args.eventAggregates,
            closeAfter: args.closeAfter,
            closeBefore: args.closeBefore,
            // 2026-10-09: Start walks without time-based cursor expiry.
            snapshotTTL: args.cursor === undefined ? 0 : undefined,
          });
          return eventsPayload(page, offset, true, {
            cursor: args.cursor,
            maxOffset: deps.apiMaxOffset,
          });
        }
        // 2026-10-19 (terminal catalog): An ids batch defaults to one row per id on the server,
        // so an omitted limit stays omitted instead of falling back to the 20-row page default.
        const ids = args.ids?.split(',');
        const limit =
          args.limit === undefined && ids !== undefined
            ? undefined
            : clampLimit(args.limit, MAX_LIST_LIMIT, 20);
        // Hoist parsed list/incentive params once so budget refetches do not re-split or re-spread.
        const marketParams = {
          query: args.query ?? args.q,
          category: args.category,
          status: args.status,
          cursor: args.cursor,
          limit,
          offset,
          categories,
          excludeCategories,
          tags,
          excludeTags,
          venues: args.venues?.split(','),
          marketId: args.marketId,
          slug: args.slug,
          searchIn: args.searchIn,
          searchMode: args.searchMode,
          searchMatch: args.searchMatch,
          sort: args.sort,
          sortDir: args.sortDir,
          rewardsOnly: args.rewardsOnly,
          incentives: incentivesFilter(args.incentives),
          volume24hMin: args.volume24hMin,
          // 2026-10-31: the REST maximum bounds are forwarded unchanged too.
          volume24hMax: args.volume24hMax,
          liquidityMin: args.liquidityMin,
          liquidityMax: args.liquidityMax,
          priceMin: args.priceMin,
          priceMax: args.priceMax,
          priceChange24hMin: args.priceChange24hMin,
          closeAfter: args.closeAfter,
          closeBefore: args.closeBefore,
          // 2026-10-19 (terminal catalog): Market-only controls, serialized by the SDK.
          undated: args.undated,
          ids,
          updatedAfter: args.updatedAfter,
        };
        // 2026-10-29: the same page, refetched at a fitting limit. An
        // ids batch with no limit keeps that omitted limit on the FIRST call only.
        let fetches = 0;
        return pagePayload(
          (pageLimit) => {
            fetches += 1;
            return exchange.fetchMarketsPaginated(
              fetches === 1 ? marketParams : { ...marketParams, limit: pageLimit },
            );
          },
          limit ?? ids?.length ?? 0,
          'get_catalog_metadata',
        );
      }),
  );

  // ── get_orderbooks ── one round trip for MANY outcomes. ──────────────────────────────
  server.registerTool(
    'get_orderbooks',
    {
      title: 'Get many order books at once',
      description:
        'Fetch live order books for MANY outcomes on one venue in a single call, returned as an ' +
        'outcomeId → book map. Use this instead of looping get_orderbook. Emulated-book venues ' +
        'return a reconstructed top-of-book level — indicative, not executable.',
      inputSchema: {
        venue: venueRequired,
        outcomeIds: z
          .string()
          .describe(
            `Comma-separated unified outcome ids (server-side cap: ${MAX_LIST_LIMIT} ids).`,
          ),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        const ids = csvList(args.outcomeIds);
        if (ids === undefined) throw new Error('outcomeIds must list at least one outcome id.');
        // Cap the fan-out like every other list tool: the model's ask is a suggestion.
        const capped = ids.length > MAX_LIST_LIMIT ? ids.slice(0, MAX_LIST_LIMIT) : ids;
        const books = await venueClient(args.venue).fetchOrderBooks(capped);
        return capPayload(
          books,
          capped.length < ids.length
            ? {
                requested: ids.length,
                fetched: capped.length,
                note: `outcomeIds was capped to the first ${MAX_LIST_LIMIT} ids.`,
              }
            : { requested: ids.length, fetched: capped.length },
        );
      }),
  );

  // ── get_execution_price ── the stateless VWAP calculators over a book you supply. ─────
  server.registerTool(
    'get_execution_price',
    {
      title: 'Compute a fill price from a book',
      description:
        'STATELESS calculator: compute the volume-weighted execution price to fill `size` on a ' +
        'book you pass in (typically straight from get_orderbook). `detailed` adds the ' +
        'partial-fill breakdown (filledAmount, fullyFilled). Nothing is built, signed, or ' +
        'submitted — use exec_quote when you want the book fetched for you.',
      inputSchema: {
        venue: venueRequired,
        orderBook: z
          .record(z.string(), z.unknown())
          .describe(
            'An order book object as returned by get_orderbook (bids/asks levels). Each side is ' +
              `bounded to the deepest ${MAX_LIST_LIMIT} levels, matching the get_orderbook depth ` +
              'clamp; a longer side is trimmed and the trim is reported.',
          ),
        side: z.enum(['buy', 'sell']).describe('Order side.'),
        size: z.number().describe('Contracts/shares to fill.'),
        detailed: z
          .boolean()
          .optional()
          .describe('true = VWAP plus the partial-fill breakdown; false = the bare price.'),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        const size = parsePositiveFiniteSize(args.size);
        const validated = parseSuppliedOrderBook(args.orderBook);
        const exchange = venueClient(args.venue);
        // Bound the supplied depth to the same 100 levels get_orderbook clamps to, so an
        // oversized hand-built book cannot bypass that rail. Trims are disclosed, never silent.
        const bids = capInput(validated.bids, 'bids');
        const asks = capInput(validated.asks, 'asks');
        const book = {
          ...validated.raw,
          bids: bids.items,
          asks: asks.items,
        } as unknown as Parameters<typeof exchange.getExecutionPrice>[0];
        const result =
          args.detailed === true
            ? formatDetailedExecutionPrice(
                await exchange.getExecutionPriceDetailed(book, args.side, size),
                size,
              )
            : formatPlainExecutionPrice(
                await exchange.getExecutionPrice(book, args.side, size),
                size,
              );
        return capPayload(result, { indicative: true, ...bids.disclosure, ...asks.disclosure });
      }),
  );

  // ── filter_catalog ── the PURE cross-venue filters (no fetch, no state). ─────────────
  server.registerTool(
    'filter_catalog',
    {
      title: 'Filter markets or events you already have',
      description:
        'PURE stateless filter over rows YOU pass in (typically from search_markets or ' +
        'get_events): returns the matching subset. `criteria` is either a plain string (title ' +
        'substring) or a structured object — markets accept text/searchIn/volume/liquidity/' +
        'openInterest/resolutionDate/category/tags/price and priceChange ranges for all eight ' +
        'windows (1m, 5m, 15m, 1h, 6h, 24h, 7d, 30d); events accept text/searchIn/' +
        'category/tags/marketCount/totalVolume. Nothing is fetched.',
      inputSchema: {
        kind: z.enum(['markets', 'events']).describe('Which row shape you are filtering.'),
        items: z
          .array(z.record(z.string(), z.unknown()))
          .describe(
            `The market or event rows to filter (cap: ${MAX_LIST_LIMIT} rows; ` +
              'an oversized list is trimmed and the trim is reported).',
          ),
        criteria: z
          .union([z.string(), z.record(z.string(), z.unknown())])
          .describe(
            'A title substring, or a structured filter object (supporting price and priceChange1m..priceChange30d ranges).',
          ),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        // 2026-10-16: rows and criteria are filtered LOCALLY. The hosted filter route is a
        // "bulk" entitlement a Free key 403s on, and this tool is stateless over rows the
        // caller already holds, so no network call belongs here at all.
        // Bound the input like every sibling list rail; truncation is disclosed, never silent.
        const capped = capInput(args.items, 'items');
        let result: unknown[];
        try {
          result =
            args.kind === 'events'
              ? filterEvents(capped.items, parseEventCriteria(args.criteria))
              : filterMarkets(capped.items, parseMarketCriteria(args.criteria));
        } catch (err) {
          // Malformed criteria report like every other argument error in this file.
          if (err instanceof FilterCriteriaError) {
            throw new Error(`invalid filter criteria: ${err.message}`);
          }
          throw err;
        }
        return capCompleteSet(
          result,
          { filteredFrom: capped.items.length, ...capped.disclosure },
          'Narrow `items` or tighten `criteria`, then repeat.',
        );
      }),
  );

  // ── get_wallet_trades ── the last uncovered Trader Intelligence route. ───────────────
  server.registerTool(
    'get_wallet_trades',
    {
      title: 'Get one wallet trade history',
      description:
        "Fetch ONE wallet's venue-scoped trade history with keyset pagination. Complements " +
        'get_wallet_profile (statistics/score) with the underlying tape. Returns the venue ' +
        "honest TRADERS_UNSUPPORTED error where trader identity isn't available." +
        TOP_CURSOR_SENTENCE,
      inputSchema: {
        venue: venueRequired,
        address: z.string().describe('Venue wallet address or trader account identifier.'),
        limit: listLimit,
        cursor: cursorArg,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        const address = requirePathSegment(args.address, 'address');
        // 2026-10-29: refetch the same page at a fitting limit.
        return pagePayload(
          (limit) =>
            venueClient(args.venue).fetchWalletTrades(address, {
              limit,
              cursor: args.cursor,
            }),
          clampLimit(args.limit, MAX_LIST_LIMIT, 50),
          'get_wallet_trades',
        );
      }),
  );

  // ── get_feed_data ── the Data Feeds REST namespace (REFERENCE prices, not venues). ───
  server.registerTool(
    'get_feed_data',
    {
      title: 'Get reference-price feed data',
      description:
        'Data Feeds are REFERENCE price sources (Binance spot, Chainlink oracles) — NOT ' +
        'prediction-market venues; use the venue tools for markets. `kind`: `list` (feed ' +
        'directory + honest capability maps), `markets` (static reference-market metadata), ' +
        '`ticker` / `tickers` (one or many symbols), `ohlcv` (candles), `oracle-round` / ' +
        '`oracle-history` (decoded Chainlink rounds), `historical-prices` (timestamp-ranged ' +
        'prices), `orderbook` (a PERMANENT capability gap — reference feeds publish prices, not ' +
        'depth, so it always answers 501 NOT_SUPPORTED).',
      inputSchema: {
        kind: z
          .enum([
            'list',
            'markets',
            'ticker',
            'tickers',
            'ohlcv',
            'orderbook',
            'oracle-round',
            'oracle-history',
            'historical-prices',
          ])
          .describe('Which feeds verb to call.'),
        feed: z
          .string()
          .optional()
          .describe("Feed id: 'binance' or 'chainlink'. Required for every kind except `list`."),
        symbol: z
          .string()
          .optional()
          .describe("Symbol, e.g. 'BTC/USDT' (binance) or 'BTC/USD' (chainlink)."),
        symbols: z
          .string()
          .optional()
          .describe('kind=tickers: comma-separated symbols (omit for the curated set).'),
        pair: z
          .string()
          .optional()
          .describe("kind=oracle-round/oracle-history: the oracle pair, e.g. 'BTC/USD'."),
        timeframe: z.string().optional().describe("kind=ohlcv: timeframe, e.g. '1h'."),
        since: z.number().optional().describe('kind=ohlcv: epoch-ms lower bound.'),
        fromTimestamp: z
          .number()
          .optional()
          .describe('kind=historical-prices: inclusive lower bound, epoch SECONDS.'),
        untilTimestamp: z
          .number()
          .optional()
          .describe('kind=historical-prices: inclusive upper bound, epoch SECONDS.'),
        order: z
          .enum(['asc', 'desc'])
          .optional()
          .describe('kind=historical-prices: sort by upstream event time (default desc).'),
        limit: z
          .number()
          .optional()
          .describe(
            'kind=ohlcv/oracle-history/historical-prices ONLY — the other feeds verbs are ' +
              `unpaginated upstream. Max rows (candles cap ${MAX_OHLCV_LIMIT}; other lists cap ` +
              `${MAX_LIST_LIMIT}).`,
          ),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        const feeds = deps.api.feeds;
        // Only three feeds verbs forward a limit; the rest have no upstream paging, so a
        // silently dropped limit would read as an applied cap that never existed.
        if (
          args.limit !== undefined &&
          args.kind !== 'ohlcv' &&
          args.kind !== 'oracle-history' &&
          args.kind !== 'historical-prices'
        ) {
          rejectUnsupported(
            'get_feed_data',
            args.kind,
            'kind=ohlcv, oracle-history, or historical-prices',
            { limit: args.limit },
          );
        }
        if (args.kind === 'list')
          return capCompleteSet(
            await feeds.list(),
            EMPTY_EXTRA,
            'Pick a narrower `kind` or read one feed at a time.',
          );
        const feed = requirePathSegment(args.feed, 'feed', {
          forbidSlash: true,
          missingMessage: `kind=${args.kind} needs a feed id.`,
        });
        switch (args.kind) {
          case 'markets':
            return capPayload(await feeds.loadMarkets(feed));
          case 'ticker':
            return capPayload(
              await feeds.fetchTicker({ feed, symbol: needFeedSymbol(args.kind, args.symbol) }),
            );
          case 'tickers':
            return capPayload(await feeds.fetchTickers({ feed, symbols: csvList(args.symbols) }));
          case 'ohlcv':
            if (args.since !== undefined && (!Number.isFinite(args.since) || args.since < 0)) {
              throw new Error('since must be a non-negative finite epoch-ms timestamp.');
            }
            return capCompleteSet(
              await feeds.fetchOHLCV({
                feed,
                symbol: needFeedSymbol(args.kind, args.symbol),
                timeframe: args.timeframe,
                since: args.since,
                limit: clampLimit(args.limit, MAX_OHLCV_LIMIT, 500),
              }),
              EMPTY_EXTRA,
              'Narrow `symbol` or `timeframe`, or lower `limit`, then repeat.',
            );
          case 'orderbook':
            // Always a typed 501 from the server; the tool surfaces it rather than pretending.
            return capPayload(await feeds.feedFetchOrderBook({ feed, symbol: args.symbol }));
          case 'oracle-round':
            return capPayload(
              await feeds.fetchOracleRound({ feed, pair: needFeedPair(args.kind, args.pair) }),
            );
          case 'oracle-history':
            return capCompleteSet(
              await feeds.fetchOracleHistory({
                feed,
                pair: needFeedPair(args.kind, args.pair),
                limit: clampLimit(args.limit, MAX_LIST_LIMIT, 50),
              }),
              EMPTY_EXTRA,
              'Narrow `pair` or lower `limit`, then repeat.',
            );
          default:
            if (
              args.fromTimestamp !== undefined &&
              (!Number.isFinite(args.fromTimestamp) || args.fromTimestamp < 0)
            ) {
              throw new Error('fromTimestamp must be a non-negative finite epoch-second value.');
            }
            if (
              args.untilTimestamp !== undefined &&
              (!Number.isFinite(args.untilTimestamp) || args.untilTimestamp < 0)
            ) {
              throw new Error('untilTimestamp must be a non-negative finite epoch-second value.');
            }
            if (
              args.fromTimestamp !== undefined &&
              args.untilTimestamp !== undefined &&
              args.fromTimestamp > args.untilTimestamp
            ) {
              throw new Error('fromTimestamp must not exceed untilTimestamp.');
            }
            return capCompleteSet(
              await feeds.fetchHistoricalPrices({
                feed,
                symbol: needFeedSymbol(args.kind, args.symbol),
                fromTimestamp: args.fromTimestamp,
                untilTimestamp: args.untilTimestamp,
                maxSize: clampLimit(args.limit, MAX_LIST_LIMIT, 50),
                order: args.order,
              }),
              EMPTY_EXTRA,
              'Narrow `symbol`, `fromTimestamp` or `untilTimestamp`, or lower `limit`, then repeat.',
            );
        }
      }),
  );

  // ── get_account ── the hosted Unified Account Intelligence resources. ────────────────
  server.registerTool(
    'get_account',
    {
      title: 'Get venue account resources',
      description:
        'Read one VENUE account resource: a wallet or trading account on a venue. ' +
        'This is not the Predictefy API account; for credits and usage, use get_usage. ' +
        '`kind`: `capabilities` (what this venue exposes and whether it needs owner auth; ' +
        'call it first, it needs no accountId), `snapshot` (all resources at once), or the ' +
        'paged `balances` / `positions` / `open-orders` / `fills`. Everything except ' +
        '`capabilities` needs an `accountId` that is a public address. Owner-authenticated ' +
        'reads are unavailable through this hosted server because it holds no venue credentials. ' +
        'For owner-authenticated resources, `balances` / `positions` / `open-orders` / `fills` ' +
        'return 400 ACCOUNTS_UNSUPPORTED from the hosted API with the resource state and registry reason. ' +
        'Where the SDK account client supports the resource locally with credentials, ' +
        'the error also names the `venueCredentials.<venue>` configuration to supply. ' +
        '`snapshot` reports per-resource availability.' +
        TOP_CURSOR_SENTENCE,
      inputSchema: {
        venue: venueRequired,
        kind: z
          .enum(['capabilities', 'snapshot', 'balances', 'positions', 'open-orders', 'fills'])
          .describe('Which account resource to read.'),
        accountId: z
          .string()
          .optional()
          .describe(
            'Venue account public address (required for every kind except `capabilities`). ' +
              'For Predictefy API credits and usage, use get_usage. ' +
              'This hosted server holds no venue credentials, so owner-authenticated reads are unavailable. ' +
              'Dedicated reads of owner-authenticated resources return 400 ACCOUNTS_UNSUPPORTED ' +
              'from the hosted API with the resource state and registry reason. ' +
              'Where the SDK account client supports the resource locally with credentials, ' +
              'the error also names the `venueCredentials.<venue>` configuration to supply.',
          ),
        limit: z
          .number()
          .optional()
          .describe(
            'kind=balances/positions/open-orders/fills only — capabilities and snapshot are ' +
              `unpaginated. Max rows (server-side cap: ${MAX_LIST_LIMIT}).`,
          ),
        cursor: z
          .string()
          .optional()
          .describe(
            'kind=balances/positions/open-orders/fills only: opaque cursor from the prior page.',
          ),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        assertVenue(args.venue);
        const account = deps.api.account;
        if (args.kind === 'capabilities') {
          return capPayload(await account.fetchCapabilities({ venue: args.venue }));
        }
        const accountId = requirePathSegment(args.accountId, 'accountId', {
          missingMessage: `kind=${args.kind} needs an accountId.`,
        });
        if (args.kind === 'snapshot') {
          return capPayload(await account.fetchSnapshot({ venue: args.venue, accountId }));
        }
        const initialLimit = clampLimit(args.limit, MAX_LIST_LIMIT, 50);
        const params = {
          venue: args.venue,
          accountId,
          limit: initialLimit,
          cursor: args.cursor,
        };
        // 2026-10-29: the same page, refetched at a fitting limit.
        switch (args.kind) {
          case 'balances':
            return accountPayload(
              (limit) =>
                account.fetchBalances(limit === initialLimit ? params : { ...params, limit }),
              initialLimit,
              'get_account',
            );
          case 'positions':
            return accountPayload(
              (limit) =>
                account.fetchPositions(limit === initialLimit ? params : { ...params, limit }),
              initialLimit,
              'get_account',
            );
          case 'open-orders':
            return accountPayload(
              (limit) =>
                account.fetchOpenOrders(limit === initialLimit ? params : { ...params, limit }),
              initialLimit,
              'get_account',
            );
          default:
            return accountPayload(
              (limit) => account.fetchFills(limit === initialLimit ? params : { ...params, limit }),
              initialLimit,
              'get_account',
            );
        }
      }),
  );

  // ── get_funding ── the INFORMATIONAL half of funding + bridge. ───────────────────────
  // Deliberately excludes every artifact-bearing read (transfer-plan, bridge-quote, and the
  // bridge-session poll all return signable/broadcastable transaction objects). Those live on
  // the GATED get_funding_artifacts so that "disarmed = nothing that can trade or move
  // collateral" is literally true, not merely nearly true.
  server.registerTool(
    'get_funding',
    {
      title: 'Get funding requirements and bridge status',
      description:
        'INFORMATIONAL funding and bridge lookups — these return descriptions and progress, never ' +
        'a transaction to sign. `kind=requirements` reports what a venue needs before it can ' +
        'trade (chain, collateral token, approval spender and kind, deposit step). ' +
        '`kind=bridge-status` polls a transfer you already broadcast, by hash — note it relays ' +
        "the bridge provider's status payload VERBATIM, so its artifact-freedom is " +
        'provider-shaped rather than structurally enforced by Predictefy. The reads that return ' +
        'CALLER-SIGNABLE artifacts — transfer plans, bridge quotes, and bridge sessions — are on ' +
        'get_funding_artifacts, which is armed with the execution surface.',
      inputSchema: {
        kind: z
          .enum(['requirements', 'bridge-status'])
          .describe('Which informational funding/bridge read to run.'),
        venue: z.string().optional().describe('kind=requirements: the venue to describe.'),
        txHash: z
          .string()
          .optional()
          .describe('kind=bridge-status: the broadcast transaction hash.'),
        fromChain: z.string().optional().describe('kind=bridge-status: source chain.'),
        toChain: z.string().optional().describe('kind=bridge-status: target chain.'),
        bridge: z.string().optional().describe('kind=bridge-status: bridge name filter.'),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        const funding = deps.api.funding;
        if (args.kind === 'requirements') {
          if (args.venue === undefined) throw new Error('kind=requirements needs a venue.');
          assertVenue(args.venue);
          if (
            args.txHash !== undefined ||
            args.fromChain !== undefined ||
            args.toChain !== undefined ||
            args.bridge !== undefined
          ) {
            rejectUnsupported('get_funding', 'requirements', 'kind=bridge-status', {
              txHash: args.txHash,
              fromChain: args.fromChain,
              toChain: args.toChain,
              bridge: args.bridge,
            });
          }
          return capPayload(await funding.getRequirements({ venue: args.venue }));
        }
        const txHash = requireNonBlank(args.txHash, 'txHash', 'kind=bridge-status needs a txHash.');
        if (args.venue !== undefined) {
          rejectUnsupported('get_funding', 'bridge-status', 'kind=requirements', {
            venue: args.venue,
          });
        }
        return capPayload(
          await funding.getBridgeStatus({
            txHash,
            fromChain: args.fromChain,
            toChain: args.toChain,
            bridge: args.bridge,
          }),
        );
      }),
  );

  // ── get_platform_metadata ── the top-level singletons. ───────────────────────────────
  server.registerTool(
    'get_platform_metadata',
    {
      title: 'Get platform-level metadata',
      description:
        'Platform-wide singletons. `kind`: `portfolio` (one bounded cross-venue valuation for a ' +
        'PUBLIC address), `mappings` (bulk venue+marketId → canonical marketPk/clusterId/status, ' +
        'for correlating WebSocket frames with catalog identity — unknown pairs resolve to null), ' +
        '`venue-metrics` (latest source-qualified venue size metrics).',
      inputSchema: {
        kind: z
          .enum(['portfolio', 'mappings', 'venue-metrics'])
          .describe('Which platform singleton to read.'),
        address: z.string().optional().describe('kind=portfolio: the public address to value.'),
        venues: z.string().optional().describe('kind=portfolio: comma-separated venue allowlist.'),
        venue: z.string().optional().describe('kind=venue-metrics: narrow to one venue.'),
        pairs: z
          .array(z.object({ venue: z.string(), marketId: z.string() }))
          .optional()
          .describe('kind=mappings: the (venue, marketId) pairs to resolve.'),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        if (args.kind === 'portfolio') {
          const address = requireNonBlank(
            args.address,
            'address',
            'kind=portfolio needs an address.',
          );
          return capPayload(
            await deps.api.fetchPortfolio({
              address,
              venues: csvList(args.venues),
            }),
          );
        }
        if (args.kind === 'mappings') {
          if (args.pairs === undefined || args.pairs.length === 0) {
            throw new Error('kind=mappings needs at least one {venue, marketId} pair.');
          }
          const capped = capInput(args.pairs, 'pairs');
          return capPayload(await deps.api.fetchMappings(capped.items), capped.disclosure);
        }
        return capPayload(await deps.api.fetchVenueMetrics({ venue: args.venue }));
      }),
  );

  // ── run_sql ── enterprise read-only SQL. Scope-gated SERVER-side. ────────────────────
  server.registerTool(
    'run_sql',
    {
      title: 'Run a read-only SQL query',
      description:
        'Run ONE read-only SQL statement against the Predictefy warehouse. Requires an API key ' +
        'carrying the `sql` scope — the SERVER enforces that plus read-only access; a key without ' +
        'the scope gets an honest authorization error here. Use it for aggregate analysis the ' +
        'typed tools cannot express; prefer the typed tools when one fits.',
      inputSchema: {
        query: z.string().describe('One read-only SQL statement.'),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        const query = requireNonBlank(args.query, 'query', 'query must not be blank.');
        return capPayload(await deps.api.executeSql({ query }));
      }),
  );
}
