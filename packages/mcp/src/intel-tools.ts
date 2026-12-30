// intel-tools.ts — the CROSS-MARKET intelligence surface: the router match/cluster verbs plus
// the canonical /v1/clusters and /v1/discrepancies projections. Every tool is a thin mapping onto
// a @predictefy/sdk method (no hand-rolled HTTP), grouped and PARAMETERIZED so one tool covers a
// family of related REST ops instead of one tool per route.
//
// HONESTY (hard rule 4): scores are `similarity`, never "confidence"; cross-venue price gaps are
// INDICATIVE price discrepancies. Only get_arbitrage's executable-gated rows may be called
// arbitrage, and only for the rows that passed every gate.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Predictefy } from '@predictefy/sdk';
import {
  MAX_LIST_LIMIT,
  MAX_RESPONSE_BYTES,
  capPayload,
  clampLimit,
  clampOffset,
  fetchPageWithinBudget,
  type PageResult,
} from './guardrails.js';
import { assertVenue } from './venues.js';
import {
  OFFSET_SENTENCE,
  READ_ONLY,
  TOP_CURSOR_SENTENCE,
  type ToolRunner,
  csvList,
  cursorArg,
  listLimit,
  offsetArg,
  pagePayload,
  rejectUnsupported,
  requireAnchor,
  requirePathSegment,
} from './tool-shared.js';

export interface IntelToolDeps {
  /** The shared per-call rails (time budget, typed-error mapping, key redaction). */
  run: ToolRunner;
  /** The hosted-API SDK client — the ONLY transport these tools use. */
  api: Predictefy;
  /** The API's direct-offset cap (PREDICTEFY_API_MAX_OFFSET). */
  apiMaxOffset: number;
}

const minSimilarity = z
  .number()
  .optional()
  .describe('Minimum raw cosine similarity 0..1 (a matcher score, never a calibrated confidence).');

const anchorMarketId = z
  .string()
  .optional()
  .describe('Anchor market id. Cluster verbs want the canonical "{venue}:{marketId}" form.');

const anchorSlug = z.string().optional().describe('Anchor slug (alternative to the id).');

const categoryArg = z.string().optional().describe('Canonical category filter.');

// Live discrepancy lists recompute real order books, so they have a tighter resource cap.
const DISCREPANCIES_LIVE_LIMIT = 10;
const ARBITRAGE_LIMIT = 500;
// Each fetchArbitrage page bills credits, so a sparse filter (venue, executableOnly) stops after
// this many pages and hands back nextCursor instead of walking until the tool timeout. Same
// page ceiling as the server.ts local-filter walk.
const MAX_ARBITRAGE_WALK_PAGES = 10;

// 2026-10-05: keep all pair tools aligned with execution's judgment bar and label degradation.
const MATCH_QUALITY_DESCRIPTION =
  '`matchQuality` reports the latest recorded resolution verdict. ' +
  'This is not live verification. ' +
  // 2026-10-05 (review R3): the label is exactly as strict as execution's band, date veto included.
  '`insufficient_evidence` comes first: it applies whenever equivalence evidence is insufficient, ' +
  'even when the verdict also lists a polarity difference. ' +
  '`judged_equivalent` indicates resolutionEquivalence verified and matchBand ' +
  'verified: equivalent, high confidence, sufficient evidence, rules available, no polarity difference, ' +
  'and close dates no more than 21 days apart. ' +
  '`likely_equivalent` is equivalent with sufficient evidence but below the verified bar: lower confidence ' +
  'or unavailable rules; never a vetoed pair. ' +
  '`judged_not_equivalent` is a negative verdict with sufficient evidence, a verdict listing a polarity ' +
  'difference, or an equivalent verdict that cannot qualify as equivalent because of differing close dates (close ' +
  'dates more than 21 days apart; `vetoes` lists `close_dates`, and `differenceKinds` lists resolution differences); ' +
  'the pair stays visible. ' +
  '`not_judged` means no resolution verdict is available and makes no equivalence claim. ' +
  '`unavailable` means the label is unavailable. ' +
  'An unavailable label preserves the page and never causes a 503. ' +
  '`judgedAt` is the recorded ISO date-time; `confidence` is high, medium, or low, separate from similarity. ' +
  // 2026-10-06 (review R4): confidence and differenceKinds stay the judge's; vetoes are execution's.
  '`confidence` is confidence in the recorded verdict, not a confidence in the label. ' +
  'Both are null for `not_judged` and `unavailable`, which have empty `differenceKinds` and `vetoes`. ' +
  '`differenceKinds` holds recorded resolution differences, de-duplicated in first-seen order. ' +
  '`vetoes` lists reasons the pair does not qualify as equivalent: `close_dates` when ' +
  'close dates prevent equivalent status, otherwise empty. ' +
  'Event pairs always return `not_judged`; market judgments never transfer to events or whole clusters. ';

// 2026-10-05: scope this metadata text to tool modes whose routes attach market judgments.
const MATCH_QUALITY_META_DESCRIPTION =
  '`meta.matchQualityTruncated` is present and true only when the page contains more than 1,000 pairs to label. ' +
  'Pairs beyond the cap receive `unavailable`; the field is absent otherwise. ' +
  // 2026-12-24: tell agents a partial page can fill in later instead of reading it as complete.
  '`meta.matchQualityDegraded` is true when verdicts could not be loaded for some pairs: they receive ' +
  '`unavailable`, or are withheld from discrepancies that require a verdict, and a later request can fill them. ' +
  'It is absent otherwise.';

const stringifyPageResult = (result: PageResult): string => JSON.stringify(result);

const arbitrageRequestsOf = (result: PageResult): number =>
  typeof result.pagesScanned === 'number' ? result.pagesScanned : 1;

const ARBITRAGE_NOTES_DETAIL =
  'MCP uses paged REST snapshots, so WebSocket seq is unavailable; asOf is the ' +
  'oldest non-null row.asOf in this result. ' +
  'legs.buyYes.asOf and legs.buyNo.asOf are the input book observation times; ' +
  'null or absent timestamps mean unknown observations.';

const ARBITRAGE_SCAN_CAP = Object.freeze({ maxPages: MAX_ARBITRAGE_WALK_PAGES });

/** Verify the server echoed the exact requested venue set without redundant Set allocations. */
function isValidPairVenuesEcho(
  appliedPairVenues: unknown,
  pairVenueSet: ReadonlySet<string>,
): boolean {
  if (!Array.isArray(appliedPairVenues) || appliedPairVenues.length < pairVenueSet.size) {
    return false;
  }
  if (pairVenueSet.size === 2 && appliedPairVenues.length === 2) {
    const first: unknown = appliedPairVenues[0];
    const second: unknown = appliedPairVenues[1];
    return (
      typeof first === 'string' &&
      typeof second === 'string' &&
      first !== second &&
      pairVenueSet.has(first) &&
      pairVenueSet.has(second)
    );
  }
  const seen = new Set<string>();
  for (let i = 0; i < appliedPairVenues.length; i += 1) {
    const venue: unknown = appliedPairVenues[i];
    if (typeof venue !== 'string' || !pairVenueSet.has(venue)) return false;
    seen.add(venue);
  }
  return seen.size === pairVenueSet.size;
}

/** Single-pass filter and oldest-asOf tracker: trims and parses row.asOf at most once per
 *  kept row and stops immediately when walkLimit is reached. */
function appendValidArbitrageRows<T extends { asOf?: string | null }>(
  page: readonly T[],
  rows: T[],
  walkLimit: number,
  oldestAsOf: string | null,
): string | null {
  let oldest = oldestAsOf;
  for (let i = 0; i < page.length && rows.length < walkLimit; i += 1) {
    const row = page[i]!;
    const rawAsOf = row.asOf;
    if (typeof rawAsOf === 'string') {
      const trimmed = rawAsOf.trim();
      if (trimmed.length === 0 || !Number.isFinite(Date.parse(trimmed))) continue;
      if (oldest === null || trimmed < oldest) oldest = trimmed;
    }
    rows.push(row);
  }
  return oldest;
}

/** Register the cross-market intelligence tools. Always on — they are pure reads. */
export function registerIntelTools(server: McpServer, deps: IntelToolDeps): void {
  const router = () => deps.api.router;

  // 2026-10-05: Pair-tool descriptions separate recorded judge trust from live verification.
  // ── get_matches ── cross-venue relationship discovery for one anchor (or a browse page).
  server.registerTool(
    'get_matches',
    {
      title: 'Get cross-venue market/event matches',
      description:
        'Find the SAME real-world market or event on other venues. `scope=market` returns ' +
        'cross-venue market matches for an anchor (marketId or slug) or a browse page when no ' +
        'anchor is given; `scope=event` returns EVENT-grain matches (discovery/navigation only — ' +
        'no prices at event grain); `scope=related` returns verified subset/superset outcome-' +
        'implication edges for one anchor. Scores are `similarity`, never confidence. Stored ' +
        'matcher output, not live books. Each scope forwards its OWN anchor and filters; passing ' +
        'one another scope owns is REFUSED rather than silently ignored. ' +
        'For market/event pairs, ' +
        MATCH_QUALITY_DESCRIPTION +
        'For scope=market (including the legacy alias), ' +
        MATCH_QUALITY_META_DESCRIPTION +
        OFFSET_SENTENCE,
      inputSchema: {
        scope: z
          .enum(['market', 'event', 'related'])
          .optional()
          .describe('Match grain (default: market).'),
        marketId: z
          .string()
          .optional()
          .describe('scope=market/related only: anchor market id (omit to browse on market).'),
        slug: z
          .string()
          .optional()
          .describe('scope=market/related only: anchor slug (alternative to marketId).'),
        eventId: z
          .string()
          .optional()
          .describe('scope=event only: canonical "{venue}:{eventId}" anchor (omit to browse).'),
        category: z
          .string()
          .optional()
          .describe('scope=market/event only: canonical category filter.'),
        minSimilarity: z
          .number()
          .optional()
          .describe('scope=market/event only: minimum raw cosine similarity 0..1.'),
        query: z
          .string()
          .optional()
          .describe('scope=market/event only: keyword filter over the match/cluster title.'),
        sort: z
          .enum(['priceDifference', 'similarity'])
          .optional()
          .describe('Ordering (scope=market only).'),
        relations: z
          .string()
          .optional()
          .describe('scope=related only: comma-separated relation filter (subset, superset).'),
        legacyAlias: z
          .boolean()
          .optional()
          .describe(
            'scope=market only: call the DEPRECATED /api/router/fetchMatches alias instead of ' +
              'fetchMarketMatches. Identical request/response — for compatibility checks only.',
          ),
        limit: listLimit,
        offset: offsetArg(deps.apiMaxOffset),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        const limit = clampLimit(args.limit, MAX_LIST_LIMIT, 20);
        const offset = clampOffset(args.offset, deps.apiMaxOffset);
        if (args.scope === 'event') {
          // Event matches take the event anchor only; the market anchor and the market-grain
          // knobs would be dropped, so an agent would read a browse page as an anchored one.
          if (
            args.marketId !== undefined ||
            args.slug !== undefined ||
            args.sort !== undefined ||
            args.relations !== undefined ||
            args.legacyAlias !== undefined
          ) {
            rejectUnsupported('get_matches', 'event', 'scope=market or scope=related', {
              marketId: args.marketId,
              slug: args.slug,
              sort: args.sort,
              relations: args.relations,
              legacyAlias: args.legacyAlias,
            });
          }
          // 2026-10-29: the same page, refetched at a fitting limit.
          const eventParams = {
            eventId: args.eventId,
            category: args.category,
            minSimilarity: args.minSimilarity,
            query: args.query,
            limit,
            offset,
          };
          return pagePayload(
            (pageLimit) =>
              deps.api.fetchEventMatches(
                pageLimit === limit ? eventParams : { ...eventParams, limit: pageLimit },
              ),
            limit,
            'get_matches',
          );
        }
        if (args.scope === 'related') {
          // fetchRelatedMarkets REQUIRES an anchor (the server 400s without one).
          requireAnchor('get_matches (scope=related)', {
            marketId: args.marketId,
            slug: args.slug,
          });
          // fetchRelatedMarkets forwards only the anchor + relations: a similarity or keyword
          // filter passed here would vanish and the caller would trust an UNFILTERED result.
          if (
            args.eventId !== undefined ||
            args.category !== undefined ||
            args.minSimilarity !== undefined ||
            args.query !== undefined ||
            args.sort !== undefined ||
            args.legacyAlias !== undefined
          ) {
            rejectUnsupported('get_matches', 'related', 'scope=market or scope=event', {
              eventId: args.eventId,
              category: args.category,
              minSimilarity: args.minSimilarity,
              query: args.query,
              sort: args.sort,
              legacyAlias: args.legacyAlias,
            });
          }
          // The SDK types the anchor as a marketId-OR-slug union; requireAnchor already
          // proved one is present, so the narrowing cast is safe.
          // 2026-10-29: the same page, refetched at a fitting limit.
          const apiRouter = router();
          return pagePayload(
            (pageLimit) =>
              apiRouter.fetchRelatedMarkets({
                marketId: args.marketId,
                slug: args.slug,
                relations: args.relations,
                limit: pageLimit,
                offset,
              } as Parameters<ReturnType<typeof router>['fetchRelatedMarkets']>[0]),
            limit,
            'get_matches',
          );
        }
        // scope=market (the default): the event anchor and the relation filter belong elsewhere.
        if (args.eventId !== undefined || args.relations !== undefined) {
          rejectUnsupported('get_matches', 'market', 'scope=event or scope=related', {
            eventId: args.eventId,
            relations: args.relations,
          });
        }
        const apiRouter = router();
        const params = {
          marketId: args.marketId,
          slug: args.slug,
          category: args.category,
          minSimilarity: args.minSimilarity,
          query: args.query,
          sort: args.sort,
          limit,
          offset,
        };
        // 2026-10-29: the same page, refetched at a fitting limit.
        return pagePayload(
          (pageLimit) => {
            const pageParams = pageLimit === limit ? params : { ...params, limit: pageLimit };
            return args.legacyAlias === true
              ? apiRouter.fetchMatches(pageParams)
              : apiRouter.fetchMarketMatches(pageParams);
          },
          limit,
          'get_matches',
        );
      }),
  );

  // ── get_matched_markets ── browse INDICATIVE cross-venue price-difference pairs. ──────
  server.registerTool(
    'get_matched_markets',
    {
      title: 'Browse indicative cross-venue price pairs',
      description:
        'Browse matched cross-venue market PAIRS with their INDICATIVE price difference — ' +
        'observed stored mid-price gaps, never an executable arbitrage claim. Filter by category, ' +
        'minimum similarity, or a minimum price difference. Use get_arbitrage for live, ' +
        'depth-and-fee-gated executability. ' +
        "Optional servingClass marks how a pair was admitted: 'partial-cluster outright pair' " +
        "for an admitted partial-cluster outright pair, or 'exact' for a pair served from its " +
        'outcome proposition under an enabled serving switch. Other pairs omit it. ' +
        'The marker proves only the two legs. ' +
        MATCH_QUALITY_DESCRIPTION +
        MATCH_QUALITY_META_DESCRIPTION +
        OFFSET_SENTENCE,
      inputSchema: {
        category: categoryArg,
        minSimilarity,
        minDifference: z
          .number()
          .optional()
          .describe('Drop pairs whose indicative priceDifference is below this (0..1).'),
        pairVenues: z
          .string()
          .optional()
          .describe(
            'Browse only: comma-separated venues containing both legs; at least two distinct venues.',
          ),
        query: z.string().optional().describe('Keyword filter over the pair title.'),
        sort: z.enum(['priceDifference', 'similarity']).optional().describe('Ordering.'),
        legacyAlias: z
          .boolean()
          .optional()
          .describe(
            'Call the DEPRECATED /api/router/fetchMatchedPrices alias instead of ' +
              'fetchMatchedMarkets. Identical request/response — compatibility checks only.',
          ),
        limit: listLimit,
        offset: offsetArg(deps.apiMaxOffset),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        // 2026-10-05: Validate and forward the same trimmed both-leg browse filter.
        let pairVenues: string[] | undefined;
        let pairVenueSet: Set<string> | undefined;
        if (args.pairVenues !== undefined) {
          pairVenues = csvList(args.pairVenues);
          pairVenueSet = new Set(pairVenues);
          if (pairVenueSet.size < 2) {
            throw new Error('pairVenues requires at least two distinct venues.');
          }
          // 2026-10-05 (lead, review round 2): dark venues pass, as venues.ts requires; the server decides.
          for (const venue of pairVenueSet) assertVenue(venue);
        }
        const initialLimit = clampLimit(args.limit, MAX_LIST_LIMIT, 20);
        const apiRouter = router();
        const params = {
          category: args.category,
          minSimilarity: args.minSimilarity,
          minDifference: args.minDifference,
          pairVenues,
          query: args.query,
          sort: args.sort,
          limit: initialLimit,
          offset: clampOffset(args.offset, deps.apiMaxOffset),
        };
        // 2026-10-29: the same page, refetched at a fitting limit. The
        // filter echo is re-checked on EVERY page, including a refetch.
        const fetchPage = async (pageLimit: number) => {
          const pageParams = pageLimit === initialLimit ? params : { ...params, limit: pageLimit };
          const page =
            args.legacyAlias === true
              ? await apiRouter.fetchMatchedPrices(pageParams)
              : await apiRouter.fetchMatchedMarkets(pageParams);
          if (pairVenueSet !== undefined) {
            // 2026-10-05: Require the full filter echo even when no rows can prove it was applied.
            if (!isValidPairVenuesEcho(page.meta?.pairVenues, pairVenueSet)) {
              throw new Error('server ignored or narrowed pairVenues');
            }
            // 2026-10-05: Never return unrelated pairs when the server ignores the filter.
            for (let i = 0; i < page.length; i += 1) {
              const pair = page[i]!;
              if (!pairVenueSet.has(pair.venueA) || !pairVenueSet.has(pair.venueB)) {
                throw new Error(
                  'the server ignored pairVenues: a returned pair contains an unrequested venue.',
                );
              }
            }
          }
          return page;
        };
        return pagePayload(fetchPage, initialLimit, 'get_matched_markets');
      }),
  );

  // ── compare_market_prices ── one anchor's cross-venue price view (prices or hedges). ──
  server.registerTool(
    'compare_market_prices',
    {
      title: 'Compare one market across venues',
      description:
        'Cross-venue INDICATIVE price view for ONE anchor market. `kind=venues` returns the ' +
        "anchor's per-venue snapshot prices; `kind=hedges` returns indicative hedge CANDIDATES " +
        '(the opposite No side on matched venues). Requires marketId or slug. Indicative only — ' +
        'not executable quotes. ' +
        MATCH_QUALITY_DESCRIPTION +
        MATCH_QUALITY_META_DESCRIPTION +
        OFFSET_SENTENCE,
      inputSchema: {
        kind: z
          .enum(['venues', 'hedges'])
          .optional()
          .describe('venues = per-venue prices (default); hedges = opposite-side candidates.'),
        marketId: anchorMarketId,
        slug: anchorSlug,
        live: z
          .boolean()
          .optional()
          .describe('kind=venues only: recompute from live order-book mids where enabled.'),
        limit: listLimit,
        offset: offsetArg(deps.apiMaxOffset),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        requireAnchor('compare_market_prices', { marketId: args.marketId, slug: args.slug });
        const limit = clampLimit(args.limit, MAX_LIST_LIMIT, 20);
        const offset = clampOffset(args.offset, deps.apiMaxOffset);
        // The SDK types these params as a marketId-OR-slug union; the runtime accepts either
        // and requireAnchor already proved one is present.
        const anchor = { marketId: args.marketId, slug: args.slug } as { marketId: string };
        // 2026-10-29: the same page, refetched at a fitting limit.
        return pagePayload(
          (pageLimit) =>
            args.kind === 'hedges'
              ? router().fetchHedges({ ...anchor, limit: pageLimit, offset })
              : router().compareMarketPrices({
                  ...anchor,
                  live: args.live,
                  limit: pageLimit,
                  offset,
                }),
          limit,
          'compare_market_prices',
        );
      }),
  );

  // ── get_clusters ── the canonical cluster projection + the router cluster views. ──────
  server.registerTool(
    'get_clusters',
    {
      title: 'Get cross-venue clusters',
      description:
        'Cross-venue matched CLUSTERS (the same market/event grouped across venues, with a ' +
        'stable clusterId). `kind=canonical` reads the /v1/clusters projection, which supports ' +
        'ONLY category, hasDiscrepancy, sort, limit, and offset — pass clusterId for one cluster ' +
        'with its per-venue members. `kind=market` / `kind=event` read the router cluster views, ' +
        'which additionally accept the anchor and relation/venue filters. Passing a filter the ' +
        'chosen kind cannot honor is REFUSED rather than silently ignored. Scores are `similarity`. ' +
        'Raw pairs carry the following label. ' +
        MATCH_QUALITY_DESCRIPTION +
        'For kind=market with includeRawMatches, counting rawMatches across the page, ' +
        MATCH_QUALITY_META_DESCRIPTION +
        OFFSET_SENTENCE,
      inputSchema: {
        kind: z
          .enum(['canonical', 'market', 'event'])
          .optional()
          .describe('Projection to read (default: canonical).'),
        status: z
          .enum(['open', 'closed', 'all'])
          .optional()
          .describe('kind=market only: open, closed or combined clusters; defaults to open.'),
        clusterId: z
          .string()
          .optional()
          .describe(
            'kind=canonical only: fetch ONE cluster with its members. Takes no list filters or ' +
              'paging — pass it alone.',
          ),
        marketId: z
          .string()
          .optional()
          .describe('kind=market only: canonical "{venue}:{marketId}" anchor.'),
        eventId: z
          .string()
          .optional()
          .describe('kind=event only: canonical "{venue}:{eventId}" anchor.'),
        slug: z.string().optional().describe('kind=market/event only: anchor slug.'),
        query: z
          .string()
          .optional()
          .describe('kind=market/event only: keyword filter over the cluster title.'),
        category: categoryArg,
        relations: z
          .string()
          .optional()
          .describe(
            'kind=market/event only: comma-separated relation filter (identity, subset, superset).',
          ),
        minSimilarity: z
          .number()
          .optional()
          .describe('kind=market/event only: minimum raw cosine similarity 0..1.'),
        venues: z
          .string()
          .optional()
          .describe('kind=market/event only: comma-separated venue allowlist.'),
        excludeVenues: z
          .string()
          .optional()
          .describe('kind=market/event only: comma-separated venue denylist.'),
        minVenues: z
          .number()
          .optional()
          .describe('kind=market/event only: clusters spanning at least N venues.'),
        // 2026-10-06 (review R4): the labelled raw pairs described above need a way to be requested.
        includeRawMatches: z
          .boolean()
          .optional()
          .describe(
            'kind=market/event only: include up to 100 labelled pairwise rawMatches per cluster.',
          ),
        hasDiscrepancy: z
          .boolean()
          .optional()
          .describe('Only clusters carrying an indicative price discrepancy.'),
        sort: z
          .enum(['spread', 'similarity', 'venues', 'newest', 'volume'])
          .optional()
          .describe(
            'Ordering; volume (kind=market only) uses the full 24h USD volume when every leg reports USD, else a USD estimate; clusters with neither last. volume24hUsd stays null when any leg lacks a full USD figure.',
          ),
        limit: listLimit,
        offset: offsetArg(deps.apiMaxOffset),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        const limit = clampLimit(args.limit, MAX_LIST_LIMIT, 20);
        const offset = clampOffset(args.offset, deps.apiMaxOffset);
        if (args.kind === 'market' || args.kind === 'event') {
          // Each router view takes exactly ONE anchor grain; the other would be dropped.
          if (
            args.clusterId !== undefined ||
            (args.kind === 'market' ? args.eventId !== undefined : args.marketId !== undefined)
          ) {
            rejectUnsupported(
              'get_clusters',
              args.kind,
              'kind=canonical (clusterId) or the router view matching that anchor grain',
              args.kind === 'market'
                ? { clusterId: args.clusterId, eventId: args.eventId }
                : { clusterId: args.clusterId, marketId: args.marketId },
            );
          }
          const apiRouter = router();
          if (args.kind === 'event') {
            // 2026-10-19 (cluster volume): Refuse market-only ranking before any router call.
            if (args.sort === 'volume') {
              throw new Error('get_clusters: sort=volume is supported only with kind="market"');
            }
            if (args.status !== undefined) {
              rejectUnsupported('get_clusters', 'event', 'kind=market', { status: args.status });
            }
            // 2026-10-29: capture the narrowed sort for the closure.
            const eventSort = args.sort === 'spread' ? undefined : args.sort;
            const eventParams = {
              query: args.query,
              category: args.category,
              relations: args.relations,
              minSimilarity: args.minSimilarity,
              venues: csvList(args.venues),
              excludeVenues: csvList(args.excludeVenues),
              minVenues: args.minVenues,
              hasDiscrepancy: args.hasDiscrepancy,
              includeRawMatches: args.includeRawMatches,
              // 2026-10-19 (cluster volume): Preserve the event route's ignored spread alias.
              sort: eventSort,
              limit,
              offset,
              eventId: args.eventId,
              slug: args.slug,
            };
            return pagePayload(
              (pageLimit) =>
                apiRouter.fetchMatchedEventClusters(
                  pageLimit === limit ? eventParams : { ...eventParams, limit: pageLimit },
                ),
              limit,
              'get_clusters',
            );
          }
          const marketParams = {
            query: args.query,
            category: args.category,
            relations: args.relations,
            minSimilarity: args.minSimilarity,
            venues: csvList(args.venues),
            excludeVenues: csvList(args.excludeVenues),
            minVenues: args.minVenues,
            hasDiscrepancy: args.hasDiscrepancy,
            includeRawMatches: args.includeRawMatches,
            sort: args.sort,
            limit,
            offset,
            status: args.status,
            marketId: args.marketId,
            slug: args.slug,
          };
          return pagePayload(
            (pageLimit) =>
              apiRouter.fetchMatchedMarketClusters(
                pageLimit === limit ? marketParams : { ...marketParams, limit: pageLimit },
              ),
            limit,
            'get_clusters',
          );
        }
        // Canonical projection. /v1/clusters accepts ONLY sort/category/hasDiscrepancy/limit/
        // offset; every richer filter belongs to the router views, so refuse rather than serve
        // an UNFILTERED page an agent would read as filtered.
        if (
          args.status !== undefined ||
          args.marketId !== undefined ||
          args.eventId !== undefined ||
          args.slug !== undefined ||
          args.query !== undefined ||
          args.relations !== undefined ||
          args.minSimilarity !== undefined ||
          args.venues !== undefined ||
          args.excludeVenues !== undefined ||
          args.minVenues !== undefined ||
          args.includeRawMatches !== undefined
        ) {
          rejectUnsupported('get_clusters', 'canonical', 'kind=market or kind=event', {
            status: args.status,
            marketId: args.marketId,
            eventId: args.eventId,
            slug: args.slug,
            query: args.query,
            relations: args.relations,
            minSimilarity: args.minSimilarity,
            venues: args.venues,
            excludeVenues: args.excludeVenues,
            minVenues: args.minVenues,
            includeRawMatches: args.includeRawMatches,
          });
        }
        if (args.clusterId !== undefined) {
          const clusterId = requirePathSegment(args.clusterId, 'clusterId');
          // The single-cluster read takes the id alone; list filters and paging would be
          // dropped, so refuse them rather than return one cluster as if they had applied.
          if (
            args.sort !== undefined ||
            args.category !== undefined ||
            args.hasDiscrepancy !== undefined ||
            args.limit !== undefined ||
            args.offset !== undefined
          ) {
            rejectUnsupported('get_clusters', 'canonical + clusterId', 'the clusterId-free list', {
              sort: args.sort,
              category: args.category,
              hasDiscrepancy: args.hasDiscrepancy,
              limit: args.limit,
              offset: args.offset,
            });
          }
          return capPayload(await deps.api.fetchCluster(clusterId));
        }
        // 2026-10-19 (cluster volume): The canonical list has no stored USD volume ranking.
        if (args.sort === 'volume') {
          throw new Error(
            'get_clusters kind=canonical does not support sort=volume; use kind=market.',
          );
        }
        // 2026-10-29: capture the narrowed sort for the closure.
        const canonicalParams = {
          sort: args.sort,
          category: args.category,
          hasDiscrepancy: args.hasDiscrepancy,
          limit,
          offset,
        };
        // 2026-10-29: the same page, refetched at a fitting limit.
        return pagePayload(
          (pageLimit) =>
            deps.api.fetchClusters(
              pageLimit === limit ? canonicalParams : { ...canonicalParams, limit: pageLimit },
            ),
          limit,
          'get_clusters',
        );
      }),
  );

  // ── get_discrepancies ── indicative gaps + the fail-closed live qualification. ────────
  server.registerTool(
    'get_discrepancies',
    {
      title: 'Get indicative price discrepancies',
      description:
        'INDICATIVE cross-venue price discrepancies (never "arbitrage"): observed mid-price gaps ' +
        'per cluster. Pass `clusterId` AND `size` to run the fail-closed QUALIFICATION instead — ' +
        'live evidence walked across the paired YES/NO asks at that USDC size, which fails closed ' +
        'rather than guessing. `live=true` recomputes the list from live order-book mids. ' +
        'List pairs carry the following label. ' +
        MATCH_QUALITY_DESCRIPTION +
        'For stored and live lists, ' +
        MATCH_QUALITY_META_DESCRIPTION +
        OFFSET_SENTENCE,
      inputSchema: {
        clusterId: z
          .string()
          .optional()
          .describe('With `size`: qualify THIS cluster against live books instead of listing.'),
        size: z
          .number()
          .optional()
          .describe('Qualification only: total USDC size walked across the paired asks.'),
        venues: z
          .string()
          .optional()
          .describe('Qualification only: comma-separated served-venue allowlist.'),
        category: z
          .string()
          .optional()
          .describe('LIST only: canonical category filter (a qualification reads one cluster).'),
        // 2026-10-29: declared only to refuse it loudly. The
        // /v1/discrepancies route has no tag filter; category is the working alternative.
        tags: z
          .string()
          .optional()
          .describe(
            'Refused: /v1/discrepancies has no tag filter. Use category, or narrow with a cluster read.',
          ),
        live: z
          .boolean()
          .optional()
          .describe(
            'LIST only: recompute from live order-book mids. Omit it with clusterId: a qualification is always live.',
          ),
        // OP21: compatibility input, ignored for every caller.
        includeHeld: z
          .boolean()
          .optional()
          .describe('Deprecated. Ignored; held rows are never returned.')
          .meta({ deprecated: true }),
        expand_markets: z
          .boolean()
          .optional()
          .describe(
            'LIST only: adds catalog market metadata (title, venue, status, closeDate, image, ' +
              'imageResolved, imageSource, volume24h, liquidity) to every leg at no extra metering weight. ' +
              'The optional volume24hSource is included only when the market has a known volume source.',
          ),
        limit: z
          .number()
          .optional()
          .describe(
            `LIST only: max rows (stored cap: ${MAX_LIST_LIMIT}; live cap: ${DISCREPANCIES_LIVE_LIMIT}).`,
          ),
        offset: z
          .number()
          .optional()
          .describe(`LIST only: pagination offset (server-side cap: ${deps.apiMaxOffset}).`),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        // 2026-10-29: honest refusal at the top, never an
        // unfiltered page. category is the alternative the route can honor.
        if (args.tags !== undefined) {
          rejectUnsupported('get_discrepancies', 'list', 'category', { tags: args.tags });
        }
        if (args.clusterId !== undefined) {
          const clusterId = requirePathSegment(args.clusterId, 'clusterId');
          if (args.size === undefined || !(Number.isFinite(args.size) && args.size > 0)) {
            throw new Error(
              'qualification needs a positive `size` (USDC) alongside `clusterId`; omit clusterId to list.',
            );
          }
          // One qualification reads one cluster, so a list filter here would be dropped silently.
          if (
            args.category !== undefined ||
            args.live !== undefined ||
            args.expand_markets !== undefined ||
            args.limit !== undefined ||
            args.offset !== undefined
          ) {
            rejectUnsupported('get_discrepancies', 'qualification', 'the clusterId-free list', {
              category: args.category,
              live: args.live,
              expand_markets: args.expand_markets,
              limit: args.limit,
              offset: args.offset,
            });
          }
          return capPayload(
            await deps.api.qualifyDiscrepancy({
              clusterId,
              size: args.size,
              venues: csvList(args.venues),
            }),
          );
        }
        if (args.size !== undefined || args.venues !== undefined) {
          rejectUnsupported('get_discrepancies', 'list', 'a qualification (clusterId plus size)', {
            size: args.size,
            venues: args.venues,
          });
        }
        const limit = clampLimit(
          args.limit,
          args.live ? DISCREPANCIES_LIVE_LIMIT : MAX_LIST_LIMIT,
          20,
        );
        const offset = clampOffset(args.offset, deps.apiMaxOffset);
        const expand: Array<'markets'> | undefined = args.expand_markets ? ['markets'] : undefined;
        const listParams = {
          category: args.category,
          live: args.live,
          limit,
          offset,
          expand,
        };
        // 2026-10-29: the same page, refetched at a fitting limit.
        return pagePayload(
          (pageLimit) =>
            deps.api.fetchDiscrepancies(
              pageLimit === limit ? listParams : { ...listParams, limit: pageLimit },
            ),
          limit,
          'get_discrepancies',
        );
      }),
  );

  // ── get_arbitrage ── the ONLY verb allowed to say "arbitrage", and only for gated rows. ─
  server.registerTool(
    'get_arbitrage',
    {
      title: 'Check fully gated live-book execution',
      // 2026-10-12 (SM-4 Task 6, D14): the selection notes match the SDK leg type, the
      // arbitrage-scanner guide and section 10 of the matched-clusters contract.
      // 2026-10-13 (SM-4 Task 6, rounds 2 and 4 to 8): contract facts only. The dated production
      // rollout state lives in the contract's D14 paragraph (section 10), not in this string,
      // because a runtime string has no later step that retires it. SM-4 Task 7's Step 11 commit
      // retires that paragraph and the section's DARK markers (heading, status callout, file
      // header) together once Step 9's first verified health response stands with no Step 10
      // rollback; from then on the Task 7 record in docs/DEPLOYMENT.md is the rollout state. If
      // Step 10 ran, the markers stay and a dated rollback sentence joins that paragraph. Keep
      // the whole description under 1,024 characters, the OpenAI function-description limit.
      // 2026-12-24 (brief 1910): totalCost and netEdge include the verified networkFee
      // (packages/arbitrage/src/executable.ts), so agents must not deduct it again. Deposit,
      // withdrawal and bridge costs stay outside netEdge (packages/arbitrage/src/network-costs.ts).
      // WHY (2026-10-17): book observations can predate the assessment and response.
      description:
        'Assess discrepancy clusters from book observations at a given size, the snapshot ' +
        'equivalent of the WebSocket arbitrage stream (MCP does not stream). ' +
        'Rows are assessed using observed asks, open markets, depth, venue and settlement fees, ' +
        'verified network costs (`networkFee`, already in `totalCost` and `netEdge`), and resolution ' +
        'equivalence; unverified network costs keep a row indicative (`network_cost_unverified`). ' +
        'Set `executableOnly` to return only executable rows; rows that ' +
        'did not pass remain INDICATIVE price discrepancies, not arbitrage. ' +
        '`legs.*.selection` names the real-world outcome the leg buys (for example "home", ' +
        '"away", "over", "under") and does not imply executability. Catalog-mapped legs carry it ' +
        'where sports is enabled; leg-paired ones only where leg pairing is enabled; ' +
        'absent otherwise. Optional `stake` projects a USD budget, when available; rows gain `stake` with no added credits.' +
        TOP_CURSOR_SENTENCE,
      inputSchema: {
        contracts: z
          .number()
          .optional()
          .describe('Position size to assess; depth and fees are judged at this size.'),
        stake: z
          .number()
          .optional()
          .describe(
            'Optional positive USD budget with at most 2 decimal places, up to 1,000,000. ' +
              'Where stake sizing is available, rows gain stake with no added credits.',
          ),
        category: categoryArg,
        executableOnly: z.boolean().optional().describe('Return only executable arbitrage rows.'),
        venue: z
          .string()
          .min(1)
          .optional()
          .describe('Keep rows whose YES or NO leg touches this product venue.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(ARBITRAGE_LIMIT)
          .optional()
          .describe(`Maximum returned rows (1..${ARBITRAGE_LIMIT}; default: 20).`),
        offset: offsetArg(deps.apiMaxOffset),
        // 2026-10-29: the response already returns nextCursor, so accept it
        // back to continue the walk exactly after the last row shown.
        cursor: cursorArg,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        if (args.venue !== undefined) assertVenue(args.venue);
        if (
          args.contracts !== undefined &&
          (!Number.isFinite(args.contracts) || args.contracts <= 0)
        ) {
          throw new Error('contracts must be a positive finite number.');
        }
        // WHY (2026-09-29, SPORTS-3.1): Round-trip cents so valid floats such as 0.29 pass.
        if (
          args.stake !== undefined &&
          (!Number.isFinite(args.stake) ||
            args.stake <= 0 ||
            args.stake > 1_000_000 ||
            Math.round(args.stake * 100) / 100 !== args.stake)
        ) {
          throw new Error(
            'stake must be positive, at most 1,000,000 USD and have at most 2 decimal places.',
          );
        }
        const limit = args.limit ?? 20;
        const offset = clampOffset(args.offset, deps.apiMaxOffset);
        const apiRouter = router();
        // 2026-10-29: one walk per fetch, so a budget refetch repeats the
        // same request with only `limit` changed (Rev 2, 01 (a)).
        const collect = async (walkLimit: number): Promise<PageResult> => {
          const rows: Awaited<ReturnType<ReturnType<typeof router>['fetchArbitrage']>> = [];
          let seenCursors: Set<string> | undefined;
          let cursor: string | undefined = args.cursor;
          let nextCursor: string | undefined;
          let pagesScanned = 0;
          let oldestAsOf: string | null = null;

          // Filtering happens after candidate pagination, so an empty page can still
          // carry the cursor that leads to matching rows. The page cap ends a sparse walk.
          while (rows.length < walkLimit && pagesScanned < MAX_ARBITRAGE_WALK_PAGES) {
            const remaining = walkLimit - rows.length;
            const page = await apiRouter.fetchArbitrage({
              contracts: args.contracts,
              stake: args.stake,
              category: args.category,
              executableOnly: args.executableOnly,
              venue: args.venue,
              // WHY (2026-09-29, SPORTS-3.1): The API caps stake pages at 100, not the total walk.
              limit: args.stake === undefined ? remaining : Math.min(remaining, 100),
              offset: cursor === undefined ? offset : undefined,
              cursor,
              snapshotTTL: 0,
            });
            pagesScanned += 1;
            oldestAsOf = appendValidArbitrageRows(page, rows, walkLimit, oldestAsOf);
            nextCursor = page.nextCursor;
            if (nextCursor === undefined || rows.length >= walkLimit) break;
            if (seenCursors === undefined) {
              seenCursors = args.cursor === undefined ? new Set<string>() : new Set([args.cursor]);
            }
            if (seenCursors.has(nextCursor)) {
              throw new Error('get_arbitrage cursor repeated; aborting the walk');
            }
            seenCursors.add(nextCursor);
            cursor = nextCursor;
          }

          // Key order matches the old serializer, so a fitting page stays byte-identical.
          const result: Record<string, unknown> = {
            nextCursor,
            pagesScanned,
          };
          // Only a walk the page cap cut short carries scanCap; continue with nextCursor.
          if (rows.length < walkLimit && nextCursor !== undefined) {
            result.scanCap = ARBITRAGE_SCAN_CAP;
          }
          result.notes = {
            seq: null,
            asOf: oldestAsOf,
            detail: ARBITRAGE_NOTES_DETAIL,
          };
          result.data = rows;
          return result as PageResult;
        };
        return fetchPageWithinBudget(
          collect,
          limit,
          stringifyPageResult,
          MAX_RESPONSE_BYTES,
          'get_arbitrage',
          {
            // 2026-10-29: a walk is too expensive to repeat.
            maxRefetches: 0,
            requestsOf: arbitrageRequestsOf,
          },
        );
      }),
  );
}
