// pm-scanner-phase3-tools.ts: four read-only tools over the Phase 3 /v1/pm-scanner/* routes
// (Board #81): the neg-risk, logical and opposing-bids feeds plus the stateless futures-hedge
// calculator. WHY: A feed row is labeled "arbitrage" only when the API says every live gate passed
// (the SDK rejects a row that claims it otherwise); every other row is an indicative price
// discrepancy. The calculator places no order, signs nothing and persists nothing.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type {
  PmScannerFuturesHedgeRequest,
  PmScannerLogicalParams,
  PmScannerNegRiskParams,
  PmScannerOpposingBidsParams,
  PmScannerPage,
} from '@predictefy/sdk';
import { PAGE_HINT, clean, pagePayload, type PmScannerToolDeps } from './pm-scanner-tools.js';
import { READ_ONLY } from './tool-shared.js';
import { assertVenue } from './venues.js';

// neg-risk has no pair score (the API rejects minPairScore), so it narrows by strategy instead.
const NARROW_PAIR_SCORE = 'venue, executableOnly, minWorstCaseNetProfit or minPairScore filters';
const NARROW_NEG_RISK = 'venue, executableOnly, minWorstCaseNetProfit or strategy filters';
const GATE_NOTE =
  ' A row is labeled "arbitrage" only when it is executable, non-indicative and has a positive ' +
  'worstCaseNetProfit; otherwise it is an "indicative price discrepancy" with reasons. Needs the ' +
  'arbitrage plan feature. A 503 means no live snapshot yet.';

const phase3Filters = {
  limit: z.number().int().min(1).max(500).optional().describe('Max rows, 1..500 (default 50).'),
  offset: z.number().int().min(0).max(10_000).optional().describe('Row offset, 0..10000.'),
  venue: z.string().optional().describe('Served prediction-market venue id; matches any leg.'),
  executableOnly: z.boolean().optional().describe('true keeps only executable rows.'),
  minWorstCaseNetProfit: z
    .number()
    .min(-1e9)
    .max(1e9)
    .optional()
    .describe('Minimum worst-case net profit in USD; null-profit rows never pass.'),
};
const pairScoreFilters = {
  ...phase3Filters,
  minPairScore: z.number().min(80).max(100).optional().describe('Minimum pair score, 80..100.'),
};

const openUnit = z.number().gt(0).lt(1);
const positive = z.number().positive();
const nonNegative = z.number().min(0);
const hedgeShape = {
  position: z
    .strictObject({
      venue: z.string().describe('Venue of the existing position.'),
      contracts: positive.describe('Contracts held, positive.'),
      entryPrice: openUnit.describe('Entry price, strictly in (0, 1).'),
      feesPaidUsd: nonNegative.optional(),
      costBasisIncludesFees: z.boolean().optional(),
    })
    .describe('The existing position to hedge.'),
  hedge: z
    .strictObject({
      venue: z.string().describe('Venue of the hedge.'),
      quotePrice: openUnit.optional().describe('Hypothetical hedge ask, strictly in (0, 1).'),
      askLevels: z
        .array(z.strictObject({ price: openUnit, size: positive }))
        .max(500)
        .optional()
        .describe('Walked ask levels (live_orderbook only when liveBook and fresh).'),
      liveBook: z.boolean().optional(),
      synthetic: z.boolean().optional(),
      bookAgeMs: nonNegative.optional(),
      maxBookAgeMs: positive.optional().describe('Freshness ceiling in ms (default 60000).'),
      maxContracts: nonNegative.optional(),
      feeMeta: z
        .strictObject({
          category: z.string().min(1).max(64).optional(),
          perMarketRate: z.number().min(0).max(1).nullable().optional(),
          bookKind: z.enum(['clob', 'amm']).optional(),
        })
        .optional(),
    })
    .describe('The hedge quote: quotePrice or askLevels.'),
  complementaryIdentityVerified: z
    .boolean()
    .describe('true only when the hedge is the verified complement of the position.'),
  mode: z.enum(['equal_profit', 'breakeven_hedge', 'custom']),
  customContracts: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Hedge contracts; required when mode is custom, rejected otherwise.'),
};

/** Cross-field rules the raw schema cannot state: venues, and customContracts only in custom mode. */
function checkHedge(args: PmScannerFuturesHedgeRequest): void {
  assertVenue(args.position.venue);
  assertVenue(args.hedge.venue);
  const custom = args.mode === 'custom';
  if (custom && args.customContracts === undefined) {
    throw new Error('customContracts is required when mode is custom.');
  }
  if (!custom && args.customContracts !== undefined) {
    throw new Error('customContracts is only accepted when mode is custom.');
  }
}

export function registerPmScannerPhase3Tools(server: McpServer, deps: PmScannerToolDeps): void {
  const { run, api } = deps;
  const feed =
    <P extends { venue?: string }>(
      fetch: (params: P) => Promise<PmScannerPage<unknown>>,
      narrow = NARROW_PAIR_SCORE,
    ) =>
    (args: P) =>
      run(async () => pagePayload(await fetch(clean(args)), true, narrow));
  const config = (title: string, description: string, inputSchema: z.ZodRawShape) => ({
    title,
    description: description + GATE_NOTE + PAGE_HINT,
    inputSchema,
    annotations: READ_ONLY,
  });

  server.registerTool(
    'pm_scanner_neg_risk',
    config(
      'Scan negative-risk multi-outcome baskets',
      'GET /v1/pm-scanner/neg-risk: live negative-risk baskets across the served ' +
        'prediction-market venues (all_yes_complete_set, all_no_complete_set, convert_no_to_yes).',
      {
        ...phase3Filters,
        strategy: z
          .enum(['all_yes_complete_set', 'all_no_complete_set', 'convert_no_to_yes'])
          .optional(),
      },
    ),
    feed((p: PmScannerNegRiskParams) => api.fetchPmScannerNegRisk(p), NARROW_NEG_RISK),
  );

  server.registerTool(
    'pm_scanner_logical',
    config(
      'Scan cross-market logical implication baskets',
      'GET /v1/pm-scanner/logical: live baskets over directional implication edges with ' +
        'verified pair scores (>= 80), across the served prediction-market venues.',
      pairScoreFilters,
    ),
    feed((p: PmScannerLogicalParams) => api.fetchPmScannerLogical(p)),
  );

  server.registerTool(
    'pm_scanner_opposing_bids',
    config(
      'Scan cross-venue ask versus opposing bid pairs',
      'GET /v1/pm-scanner/opposing-bids: buy at the ask on one venue while a higher opposing ' +
        'bid sits on a matched venue (pair score >= 80). spread is bid minus ask per contract.',
      pairScoreFilters,
    ),
    feed((p: PmScannerOpposingBidsParams) => api.fetchPmScannerOpposingBids(p)),
  );

  server.registerTool(
    'pm_scanner_futures_hedge',
    {
      title: 'Size a futures hedge for an existing position',
      description:
        'POST /v1/pm-scanner/futures-hedge: stateless hedge sizing across the served ' +
        'prediction-market venues for equal_profit, breakeven_hedge or custom contracts, with ' +
        'per-venue taker, settlement and network costs. quoteSource is live_orderbook only for a ' +
        'fresh, non-synthetic, non-AMM walked book; otherwise the result is an indicative ' +
        'caller_hypothetical. lockedProfitUsd is non-null only when identity is verified, the ' +
        'cost basis is complete and the worst case is positive. No order, signing or ' +
        'persistence; open to every plan.',
      inputSchema: hedgeShape,
      annotations: READ_ONLY,
    },
    (args: PmScannerFuturesHedgeRequest) =>
      run(async () => {
        checkHedge(args);
        return JSON.stringify(await api.evaluatePmScannerFuturesHedge(args));
      }),
  );
}
