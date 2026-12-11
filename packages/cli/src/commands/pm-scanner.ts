// `predictefy pm-scanner *` reads the six /v1/pm-scanner/* feeds (Board #79/#80), the three
// Phase 3 feeds neg-risk, logical and opposing-bids, and the futures-hedge calculator (Board #81).
// WHY: Only the API decides the "arbitrage" label, so the tables print the label column verbatim.
// The plus-ev feed has no void-model switch, so this command takes no such option.
import { InvalidArgumentError, Option, type Command } from 'commander';
import type {
  PmScannerArbitrageOpportunity,
  PmScannerBestOddsRow,
  PmScannerCurveRow,
  PmScannerLeg,
  PmScannerLineMovementRow,
  PmScannerLogicalRow,
  PmScannerNegRiskRow,
  PmScannerOpposingBidRow,
  PmScannerPage,
  PmScannerPhase3Leg,
  PmScannerPhase3RowBase,
  PmScannerPlusEvRow,
} from '@predictefy/sdk';
import { nonNegativeInteger, positiveInteger, unitInterval, UsageError } from '../args.js';
import { formatTable } from '../output.js';
import { defined, type CommandContext } from './context.js';
import { registerFuturesHedge } from './pm-scanner-hedge.js';

const ARBITRAGE_KINDS = [
  'two_way',
  'three_way_1x2',
  'same_line_spread',
  'same_line_total',
  'same_line_team_total',
  'same_line_player_prop',
  'same_market_yes_no',
  'multi_way_outright',
];
const MAX_LIMIT = 200;
const MAX_PHASE2_OFFSET = 10_000;
const MAX_PHASE3_LIMIT = 500;
const MAX_PROFIT_FILTER = 1_000_000_000;
const PHASE2_NARROW = '--fixture-id, --market-type, --period, --venue';
// neg-risk has no pair score (the API rejects minPairScore), so it narrows by --strategy instead.
const PHASE3_NARROW = '--venue, --executable-only, --min-worst-case-net-profit';
const PAIR_SCORE_NARROW = `${PHASE3_NARROW}, --min-pair-score`;
const NEG_RISK_NARROW = `${PHASE3_NARROW}, --strategy`;
const FINITE_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function finiteNumber(value: string): number {
  const parsed = Number(value);
  if (!FINITE_RE.test(value.trim()) || !Number.isFinite(parsed)) {
    throw new InvalidArgumentError('expected a finite number');
  }
  return parsed;
}

function limit(value: string): number {
  const parsed = positiveInteger(value);
  if (parsed > MAX_LIMIT) throw new InvalidArgumentError(`limit must be at most ${MAX_LIMIT}`);
  return parsed;
}

function phase3Limit(value: string): number {
  const parsed = positiveInteger(value);
  if (parsed > MAX_PHASE3_LIMIT) {
    throw new InvalidArgumentError(`limit must be at most ${MAX_PHASE3_LIMIT}`);
  }
  return parsed;
}

function profitFloor(value: string): number {
  const parsed = finiteNumber(value);
  if (Math.abs(parsed) > MAX_PROFIT_FILTER) {
    throw new InvalidArgumentError(
      `must be between -${MAX_PROFIT_FILTER} and ${MAX_PROFIT_FILTER}`,
    );
  }
  return parsed;
}

function pairScore(value: string): number {
  const parsed = finiteNumber(value);
  if (parsed < 80 || parsed > 100) throw new InvalidArgumentError('expected a number in [80, 100]');
  return parsed;
}

function boundedOffset(value: string): number {
  const parsed = nonNegativeInteger(value);
  if (parsed > MAX_PHASE2_OFFSET) {
    throw new InvalidArgumentError(`offset must be at most ${MAX_PHASE2_OFFSET}`);
  }
  return parsed;
}

function maxRank(value: string): number {
  const parsed = positiveInteger(value);
  if (parsed > MAX_PHASE2_OFFSET) {
    throw new InvalidArgumentError(`max-rank must be at most ${MAX_PHASE2_OFFSET}`);
  }
  return parsed;
}

function nonBlank(name: string): (value: string) => string {
  return (value) => {
    if (!value.trim()) throw new InvalidArgumentError(`${name} must not be blank`);
    return value;
  };
}

function addPaging(command: Command, offset: (value: string) => number): void {
  command.option('--limit <n>', `maximum rows, 1..${MAX_LIMIT}`, limit);
  command.option('--offset <n>', 'row offset', offset);
}

function addFeedFilters(command: Command): void {
  command.option('--fixture-id <id>', 'fixture id', nonBlank('fixture-id'));
  command.option('--market-type <type>', 'market type, such as total or spread');
  command.option('--period <p>', 'market period, such as full');
  addPaging(command, boundedOffset);
}

function addLadderFilters(command: Command): void {
  addFeedFilters(command);
  command.option('--stat <stat>', 'ladder stat');
  command.option('--participant-id <id>', 'ladder participant id');
}

const cell = (value: number | null | undefined, digits = 4): string =>
  value === null || value === undefined ? '-' : String(Number(value.toFixed(digits)));

function legText(leg: PmScannerLeg): string {
  return `${leg.venue} ${leg.rule.kind} ${leg.rule.line} ${leg.purchasedSide}@${cell(leg.price)}`;
}

/** Shared page footer: rows shown against the live total, paging and snapshot expiry. `narrow`
 *  names the feed's own filters to suggest at the offset cap. */
function footer(page: PmScannerPage<unknown>, capped: boolean, narrow: string): string {
  const next = page.offset + page.limit;
  // Offset-capped feeds reject offsets above the cap, so past it the only way on is narrower filters.
  const more = !page.hasMore
    ? ''
    : capped && (next > MAX_PHASE2_OFFSET || page.offset >= MAX_PHASE2_OFFSET)
      ? `; offset cap ${MAX_PHASE2_OFFSET} reached: narrow filters (${narrow}) instead of paging further`
      : `; more rows: repeat with --offset ${next}`;
  const expires =
    page.snapshotExpiresAtMs === null
      ? ''
      : `; snapshot expires ${new Date(page.snapshotExpiresAtMs).toISOString()}`;
  return `${page.items.length} of ${page.total} rows (offset ${page.offset})${more}${expires}\n`;
}

function render<T>(
  headers: string[],
  row: (item: T) => unknown[],
  capped = true,
  narrow = PHASE2_NARROW,
): (value: unknown) => string {
  return (value) => {
    const page = value as PmScannerPage<T>;
    return formatTable(headers, page.items.map(row)) + footer(page, capped, narrow);
  };
}

const formatArbitrage = render<PmScannerArbitrageOpportunity>(
  ['Label', 'Kind', 'Fixture', 'Venues', 'Net edge', 'ROI', 'Match', 'As of', 'Reasons'],
  (r) => [
    r.label,
    r.kind,
    r.fixtureId,
    r.venues.join(','),
    cell(r.netEdge),
    cell(r.roi),
    cell(r.matchScore),
    r.asOf,
    r.reasons.join(','),
  ],
  false,
);

const formatCurve = render<PmScannerCurveRow<string>>(
  ['Row', 'Class', 'Label', 'Fixture', 'Market', 'Hold', 'Double win', 'At risk', 'As of', 'Legs'],
  (r) => [
    r.rowKey,
    r.classification,
    r.label,
    r.fixtureId,
    `${r.marketType}/${r.period}`,
    cell(r.effectiveHold),
    cell(r.doubleWinProfit),
    cell(r.totalCapitalAtRisk),
    r.asOf,
    r.legs.map(legText).join('; '),
  ],
);

const formatPlusEv = render<PmScannerPlusEvRow>(
  [
    'Row',
    'Label',
    'Fixture',
    'Market',
    'Target',
    'Fair',
    'Fair prob/payoff',
    'EV/contract',
    'EV ROI',
    'Conf',
    'As of',
  ],
  (r) => [
    r.rowKey,
    r.label,
    r.fixtureId,
    `${r.marketType}/${r.period}`,
    legText(r.target),
    cell(r.fairProbability),
    cell(r.winProbability),
    cell(r.evPerContract),
    cell(r.evRoi),
    cell(r.confidence),
    r.asOf,
  ],
);

const formatBestOdds = render<PmScannerBestOddsRow>(
  ['Row', 'Rank', 'Selection', 'Fixture', 'Market', 'Quote', 'Depth'],
  (r) => [
    r.rowKey,
    r.rank,
    r.selectionKey,
    r.fixtureId,
    `${r.marketType}/${r.period}`,
    legText(r.quote),
    cell(r.quote.depth),
  ],
);

const formatMovements = render<PmScannerLineMovementRow>(
  ['Row', 'Kind', 'Fixture', 'Market', 'Venue', 'From', 'To', 'At'],
  (r) => [
    r.rowKey,
    r.kind,
    r.fixtureId,
    `${r.marketType}/${r.period}`,
    r.venue,
    r.from,
    r.to,
    r.toTs,
  ],
);

function phase3LegText(leg: PmScannerPhase3Leg): string {
  return `${leg.venue} ${leg.action} ${leg.side}@${cell(leg.price)}`;
}

/** A Phase 3 table: the row's own columns between the shared label and money columns. `narrow`
 *  names the feed's own filters to suggest at the offset cap. */
function renderPhase3<T extends PmScannerPhase3RowBase>(
  headers: string[],
  columns: (row: T) => unknown[],
  narrow: string,
): (value: unknown) => string {
  return render<T>(
    ['Row', 'Label', ...headers, 'Worst case', 'Best case', 'Cost', 'As of', 'Legs', 'Reasons'],
    (r) => [
      r.rowKey,
      r.label,
      ...columns(r),
      cell(r.worstCaseNetProfit),
      cell(r.bestCaseNetProfit),
      cell(r.totalCost),
      r.asOf,
      r.legs.map(phase3LegText).join('; '),
      r.reasons.join(','),
    ],
    true,
    narrow,
  );
}

const formatNegRisk = renderPhase3<PmScannerNegRiskRow>(
  ['Strategy', 'Siblings'],
  (r) => [r.strategy, r.siblingCount],
  NEG_RISK_NARROW,
);

const formatLogical = renderPhase3<PmScannerLogicalRow>(
  ['Relation', 'Min score'],
  (r) => [r.relationId, cell(Math.min(...r.pairScores.map((p) => p.score)))],
  PAIR_SCORE_NARROW,
);

const formatOpposingBids = renderPhase3<PmScannerOpposingBidRow>(
  ['Pair', 'Score', 'Spread'],
  (r) => [r.pairKey, cell(r.pairScore), cell(r.spread)],
  PAIR_SCORE_NARROW,
);

/** Filters shared by the three Phase 3 feeds (the global --venue is the venue filter). */
function addPhase3Filters(command: Command, pairScoreFilter: boolean): void {
  command.option('--executable-only', 'keep only executable rows');
  command.option(
    '--min-worst-case-net-profit <usd>',
    'minimum worst-case net profit, USD',
    profitFloor,
  );
  if (pairScoreFilter) {
    command.option('--min-pair-score <n>', 'minimum match pair score, 80..100', pairScore);
  }
  command.option('--limit <n>', `maximum rows, 1..${MAX_PHASE3_LIMIT}`, phase3Limit);
  command.option('--offset <n>', `row offset, 0..${MAX_PHASE2_OFFSET}`, boundedOffset);
}

export function registerPmScanner(context: CommandContext): void {
  const { program, client, remote } = context;
  const scanner = program
    .command('pm-scanner')
    .description(
      'live prediction-market scanner feeds (arbitrage, middles, +EV, hold, odds, neg-risk, ' +
        'logical, opposing bids) and the futures-hedge calculator',
    );

  /** Register one feed: build typed params from flags plus the global --venue, then print. */
  function feed(
    name: string,
    description: string,
    configure: (command: Command) => void,
    call: (sdk: Awaited<ReturnType<CommandContext['client']>>, params: never) => Promise<unknown>,
    formatter: (value: unknown) => string,
  ): void {
    const command = scanner.command(name).description(description);
    configure(command);
    command.action(() => {
      const venue = context.venue(command);
      const params = defined({
        ...command.opts(),
        venue: venue === 'router' ? undefined : venue,
      });
      if (Object.values(params).some((v) => typeof v === 'string' && !v.trim())) {
        throw new UsageError('filters must not be blank');
      }
      return remote(command, () => client().then((sdk) => call(sdk, params as never)), formatter);
    });
  }

  feed(
    'arbitrage',
    'live evaluated baskets; only rows labeled "arbitrage" passed every executable gate',
    (c) => {
      c.addOption(new Option('--kind <kind>').choices(ARBITRAGE_KINDS));
      c.option('--fixture-id <id>', 'fixture id', nonBlank('fixture-id'));
      c.option('--executable-only', 'keep only rows labeled arbitrage');
      c.option('--min-net-edge <n>', 'minimum net edge', finiteNumber);
      c.option('--min-roi <n>', 'minimum ROI', finiteNumber);
      addPaging(c, nonNegativeInteger);
    },
    (sdk, params) => sdk.fetchPmScannerArbitrage(params),
    formatArbitrage,
  );

  feed(
    'middles',
    'alternate-line middles and guaranteed middles',
    (c) => {
      addLadderFilters(c);
      c.option('--guaranteed-only', 'keep only guaranteed middles');
      c.addOption(new Option('--classification <c>').choices(['guaranteed_middle', 'middle']));
      c.option('--min-double-win-profit <n>', 'minimum double-win profit', finiteNumber);
    },
    (sdk, params) => sdk.fetchPmScannerMiddles(params),
    formatCurve as (value: unknown) => string,
  );

  feed(
    'plus-ev',
    'asks priced below a cross-venue fair probability (indicative, never arbitrage)',
    (c) => {
      addLadderFilters(c);
      c.option('--min-ev-roi <n>', 'minimum EV ROI', finiteNumber);
      c.option('--min-confidence <n>', 'minimum confidence, 0..1', unitInterval);
    },
    (sdk, params) => sdk.fetchPmScannerPlusEv(params),
    formatPlusEv,
  );

  feed(
    'low-hold',
    'zero and low hold alternate-line curves',
    (c) => {
      addLadderFilters(c);
      c.option('--max-effective-hold <n>', 'maximum effective hold', finiteNumber);
      c.addOption(new Option('--classification <c>').choices(['zero_hold', 'low_hold']));
    },
    (sdk, params) => sdk.fetchPmScannerLowHold(params),
    formatCurve as (value: unknown) => string,
  );

  feed(
    'best-odds',
    'every admitted ask per selection, best price first',
    (c) => {
      addLadderFilters(c);
      c.option('--selection-key <key>', 'selection key from a prior row');
      c.option('--max-rank <n>', 'keep quotes up to this rank, 1..10000', maxRank);
    },
    (sdk, params) => sdk.fetchPmScannerBestOdds(params),
    formatBestOdds,
  );

  feed(
    'line-movements',
    'recent main-line and venue price movements',
    (c) => {
      addFeedFilters(c);
      c.addOption(new Option('--kind <kind>').choices(['mainLine', 'venuePrice']));
    },
    (sdk, params) => sdk.fetchPmScannerLineMovements(params),
    formatMovements,
  );

  feed(
    'neg-risk',
    'negative-risk multi-outcome baskets; only rows labeled "arbitrage" passed every live gate',
    (c) => {
      c.addOption(
        new Option('--strategy <s>').choices([
          'all_yes_complete_set',
          'all_no_complete_set',
          'convert_no_to_yes',
        ]),
      );
      addPhase3Filters(c, false);
    },
    (sdk, params) => sdk.fetchPmScannerNegRisk(params),
    formatNegRisk,
  );

  feed(
    'logical',
    'cross-market logical implication baskets with verified pair scores (>= 80)',
    (c) => addPhase3Filters(c, true),
    (sdk, params) => sdk.fetchPmScannerLogical(params),
    formatLogical,
  );

  feed(
    'opposing-bids',
    'buy at the ask on one venue against a higher opposing bid on a matched venue',
    (c) => addPhase3Filters(c, true),
    (sdk, params) => sdk.fetchPmScannerOpposingBids(params),
    formatOpposingBids,
  );

  registerFuturesHedge(context, scanner);
}
