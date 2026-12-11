// pm-scanner-tools.ts: six read-only tools over the /v1/pm-scanner/* feeds (Board #79/#80).
// WHY: A row is labeled "arbitrage" only when the API says every live gate passed; everything else
// is an indicative price discrepancy. The plus-ev feed has no void-model switch, so no tool here
// takes includeLfmpVoidModel or voidAssumption.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type {
  Predictefy,
  PmScannerArbitrageParams,
  PmScannerBestOddsParams,
  PmScannerLineMovementsParams,
  PmScannerLowHoldParams,
  PmScannerMiddlesParams,
  PmScannerPage,
  PmScannerPlusEvParams,
} from '@predictefy/sdk';
import { assertVenue } from './venues.js';
import { READ_ONLY, type ToolRunner, capCompleteSet } from './tool-shared.js';

export interface PmScannerToolDeps {
  run: ToolRunner;
  api: Predictefy;
}

export const PAGE_HINT =
  ' Rows are an offset page: if hasMore, repeat with offset+limit. If truncated, lower limit and ' +
  'repeat from offset+returned.';

const MAX_PHASE2_OFFSET = 10_000;

const paging = {
  limit: z.number().int().min(1).max(200).optional().describe('Max rows, 1..200 (default 50).'),
  offset: z.number().int().min(0).max(10_000).optional().describe('Row offset, 0..10000.'),
};
const feedFilters = {
  ...paging,
  fixtureId: z.string().optional().describe('Fixture id.'),
  marketType: z.string().optional().describe('Market type, such as total or spread.'),
  period: z.string().optional().describe('Market period, such as full.'),
  venue: z.string().optional().describe('Venue id; matches any leg or quote.'),
};
const ladderFilters = {
  ...feedFilters,
  stat: z.string().optional().describe('Ladder stat.'),
  participantId: z.string().optional().describe('Ladder participant id.'),
};

/** Drop undefined entries and validate the venue, so an omitted arg never becomes `?x=undefined`. */
export function clean<T extends { venue?: string | undefined }>(args: T): T {
  if (args.venue !== undefined) assertVenue(args.venue);
  return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined)) as T;
}

/**
 * Serialize one scanner page: rows are budgeted whole, paging fields stay beside them. On an
 * offset-capped feed, a next offset past the cap is never suggested; callers must narrow filters
 * (`narrowWith` names the feed's own filters).
 */
export function pagePayload(
  page: PmScannerPage<unknown>,
  capped: boolean,
  narrowWith = 'fixtureId, marketType, period or venue filters',
): string {
  const { items, ...rest } = page;
  const next = page.offset + items.length;
  const extra: Record<string, unknown> =
    capped && page.hasMore && (next > MAX_PHASE2_OFFSET || page.offset >= MAX_PHASE2_OFFSET)
      ? {
          ...rest,
          nextOffset: null,
          pagingNote: `Offset cap ${MAX_PHASE2_OFFSET} reached: do not page further; narrow with ${narrowWith} instead.`,
        }
      : rest;
  return capCompleteSet([...items], extra, 'Lower `limit` or add filters, then repeat.');
}

export function registerPmScannerTools(server: McpServer, deps: PmScannerToolDeps): void {
  const { run, api } = deps;
  /** Tool config: the paging sentence is appended so every description tells agents how to page. */
  const config = (title: string, description: string, inputSchema: z.ZodRawShape) => ({
    title,
    description: description + PAGE_HINT,
    inputSchema,
    annotations: READ_ONLY,
  });
  /** Handler: validate the venue, drop undefined args, fetch one page and budget its rows. */
  const handler =
    <P extends { venue?: string }>(
      fetch: (params: P) => Promise<PmScannerPage<unknown>>,
      capped = true,
    ) =>
    (args: P) =>
      run(async () => pagePayload(await fetch(clean(args)), capped));

  server.registerTool(
    'pm_scanner_arbitrage',
    config(
      'Scan live prediction-market arbitrage baskets',
      'GET /v1/pm-scanner/arbitrage: live evaluated baskets across venues. A row is labeled ' +
        '"arbitrage" only when every executable gate passes (live asks, full depth, fees, ' +
        'resolution match, positive net edge); otherwise it is an "indicative price discrepancy" ' +
        'with reasons. Needs the arbitrage plan feature. A 503 means no live snapshot yet.',
      {
        limit: paging.limit,
        // The arbitrage feed accepts any non-negative offset; the Phase 2 feeds cap at 10000.
        offset: z.number().int().min(0).optional().describe('Row offset, 0 or more.'),
        kind: z
          .enum([
            'two_way',
            'three_way_1x2',
            'same_line_spread',
            'same_line_total',
            'same_line_team_total',
            'same_line_player_prop',
            'same_market_yes_no',
            'multi_way_outright',
          ])
          .optional(),
        venue: z.string().optional().describe('Venue id.'),
        fixtureId: z.string().optional().describe('Fixture id.'),
        executableOnly: z.boolean().optional().describe('true keeps only rows labeled arbitrage.'),
        minNetEdge: z.number().optional().describe('Minimum net edge.'),
        minRoi: z.number().optional().describe('Minimum ROI.'),
      },
    ),
    handler((p: PmScannerArbitrageParams) => api.fetchPmScannerArbitrage(p), false),
  );

  server.registerTool(
    'pm_scanner_middles',
    config(
      'Scan alternate-line middles',
      'GET /v1/pm-scanner/middles: alternate-line middles and guaranteed middles on one ladder. ' +
        'Each row lists legs, payoffs, hold and doubleWinProfit. Needs the arbitrage plan feature.',
      {
        ...ladderFilters,
        guaranteedOnly: z.boolean().optional().describe('true keeps only guaranteed middles.'),
        classification: z.enum(['guaranteed_middle', 'middle']).optional(),
        minDoubleWinProfit: z.number().optional().describe('Minimum double-win profit.'),
      },
    ),
    handler((p: PmScannerMiddlesParams) => api.fetchPmScannerMiddles(p)),
  );

  server.registerTool(
    'pm_scanner_plus_ev',
    config(
      'Scan positive expected-value asks',
      'GET /v1/pm-scanner/plus-ev: asks priced below a cross-venue fair probability. Rows are ' +
        'indicative price discrepancies, never arbitrage. winProbability is the consensus win ' +
        'probability on strict markets and the expected settlement payout on LFMP markets. ' +
        'Needs the price_gap plan feature.',
      {
        ...ladderFilters,
        minEvRoi: z.number().optional().describe('Minimum EV ROI.'),
        minConfidence: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe('0..1; a row with null confidence never passes.'),
      },
    ),
    handler((p: PmScannerPlusEvParams) => api.fetchPmScannerPlusEv(p)),
  );

  server.registerTool(
    'pm_scanner_low_hold',
    config(
      'Scan zero and low hold alternate-line curves',
      'GET /v1/pm-scanner/low-hold: zero-hold and low-hold alternate-line curves, each with its ' +
        'legs, capital at risk and effectiveHold. Needs the price_gap plan feature.',
      {
        ...ladderFilters,
        maxEffectiveHold: z.number().optional().describe('Maximum effective hold.'),
        classification: z.enum(['zero_hold', 'low_hold']).optional(),
      },
    ),
    handler((p: PmScannerLowHoldParams) => api.fetchPmScannerLowHold(p)),
  );

  server.registerTool(
    'pm_scanner_best_odds',
    config(
      'Rank the best prices per selection',
      'GET /v1/pm-scanner/best-odds: every admitted ask per selection, ranked best price first. ' +
        'Open to every plan. maxRank=1 keeps only the best quote per selection.',
      {
        ...ladderFilters,
        selectionKey: z.string().optional().describe('Selection key from a prior row.'),
        maxRank: z.number().int().min(1).max(10_000).optional().describe('1..10000.'),
      },
    ),
    handler((p: PmScannerBestOddsParams) => api.fetchPmScannerBestOdds(p)),
  );

  server.registerTool(
    'pm_scanner_line_movements',
    config(
      'Read recent line and venue price movements',
      'GET /v1/pm-scanner/line-movements: recent main-line moves (units are lines) and venue ' +
        'price moves (units are basis points). Open to every plan.',
      { ...feedFilters, kind: z.enum(['mainLine', 'venuePrice']).optional() },
    ),
    handler((p: PmScannerLineMovementsParams) => api.fetchPmScannerLineMovements(p)),
  );
}
