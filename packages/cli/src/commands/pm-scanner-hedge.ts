// `predictefy pm-scanner futures-hedge` (Board #81): the stateless POST /v1/pm-scanner/futures-hedge
// calculator. WHY: It places no order, signs nothing and persists nothing, so it is a plain read.
// The caller's position is private: usage errors name the flag, never the value typed into it, so
// --ask-levels is checked inside the action (a commander parser error would echo the JSON).
import { InvalidArgumentError, Option, type Command } from 'commander';
import type {
  PmScannerFuturesHedgeAskLevel,
  PmScannerFuturesHedgeRequest,
  PmScannerFuturesHedgeResult,
} from '@predictefy/sdk';
import {
  jsonArgument,
  nonNegativeInteger,
  positiveNumber,
  unitInterval,
  UsageError,
} from '../args.js';
import { formatTable } from '../output.js';
import { defined, type CommandContext } from './context.js';

const MAX_ASK_LEVELS = 500;
const MAX_FEE_CATEGORY = 64;
const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function decimal(value: string, message: string): number {
  const parsed = Number(value);
  if (!DECIMAL_RE.test(value.trim()) || !Number.isFinite(parsed)) {
    throw new InvalidArgumentError(message);
  }
  return parsed;
}

function openUnit(value: string): number {
  const parsed = decimal(value, 'expected a number in (0, 1)');
  if (parsed <= 0 || parsed >= 1) throw new InvalidArgumentError('expected a number in (0, 1)');
  return parsed;
}

function nonNegativeNumber(value: string): number {
  const parsed = decimal(value, 'expected a non-negative number');
  if (parsed < 0) throw new InvalidArgumentError('expected a non-negative number');
  return parsed;
}

function venueName(name: string): (value: string) => string {
  return (value) => {
    if (!value.trim()) throw new InvalidArgumentError(`${name} must not be blank`);
    return value;
  };
}

const isOpenUnit = (v: unknown): boolean => typeof v === 'number' && v > 0 && v < 1;
const isPositive = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** Strict --ask-levels parse: a dense JSON array of at most 500 exact {price, size} objects. */
function askLevels(raw: string): PmScannerFuturesHedgeAskLevel[] {
  const parsed = jsonArgument(raw, '--ask-levels');
  if (!Array.isArray(parsed) || parsed.length !== Object.keys(parsed).length) {
    throw new UsageError('--ask-levels must be a JSON array of {"price", "size"} objects');
  }
  if (parsed.length > MAX_ASK_LEVELS) {
    throw new UsageError(`--ask-levels accepts at most ${MAX_ASK_LEVELS} levels`);
  }
  for (const level of parsed as unknown[]) {
    const ok =
      typeof level === 'object' &&
      level !== null &&
      !Array.isArray(level) &&
      Object.keys(level).sort().join(',') === 'price,size' &&
      isOpenUnit((level as Record<string, unknown>).price) &&
      isPositive((level as Record<string, unknown>).size);
    if (!ok) {
      throw new UsageError(
        '--ask-levels entries must be {"price": number in (0, 1), "size": positive number}',
      );
    }
  }
  return parsed as PmScannerFuturesHedgeAskLevel[];
}

/** --fee-category matches the API bound (1..64 characters) and must not be blank. Checked in the
 *  action so the usage error never echoes the typed value. */
function feeCategory(raw: string | undefined): string | undefined {
  if (raw !== undefined && (!raw.trim() || raw.length > MAX_FEE_CATEGORY)) {
    throw new UsageError(`--fee-category must be 1..${MAX_FEE_CATEGORY} non-blank characters`);
  }
  return raw;
}

interface HedgeOptions {
  positionVenue: string;
  contracts: number;
  entryPrice: number;
  feesPaidUsd?: number;
  costBasisIncludesFees?: boolean;
  hedgeVenue: string;
  quotePrice?: number;
  askLevels?: string;
  liveBook?: boolean;
  synthetic?: boolean;
  bookAgeMs?: number;
  maxBookAgeMs?: number;
  maxContracts?: number;
  feeCategory?: string;
  perMarketRate?: number;
  bookKind?: 'clob' | 'amm';
  identityVerified?: boolean;
  mode: PmScannerFuturesHedgeRequest['mode'];
  customContracts?: number;
}

/** Build the typed request from flags; undefined flags never reach the body. */
export function hedgeRequest(o: HedgeOptions): PmScannerFuturesHedgeRequest {
  if (o.mode === 'custom' && o.customContracts === undefined) {
    throw new UsageError('--custom-contracts is required with --mode custom');
  }
  if (o.mode !== 'custom' && o.customContracts !== undefined) {
    throw new UsageError('--custom-contracts is allowed only with --mode custom');
  }
  const feeMeta = defined({
    category: feeCategory(o.feeCategory),
    perMarketRate: o.perMarketRate,
    bookKind: o.bookKind,
  });
  return defined({
    position: defined({
      venue: o.positionVenue,
      contracts: o.contracts,
      entryPrice: o.entryPrice,
      feesPaidUsd: o.feesPaidUsd,
      costBasisIncludesFees: o.costBasisIncludesFees,
    }),
    hedge: defined({
      venue: o.hedgeVenue,
      quotePrice: o.quotePrice,
      askLevels: o.askLevels === undefined ? undefined : askLevels(o.askLevels),
      liveBook: o.liveBook,
      synthetic: o.synthetic,
      bookAgeMs: o.bookAgeMs,
      maxBookAgeMs: o.maxBookAgeMs,
      maxContracts: o.maxContracts,
      feeMeta: Object.keys(feeMeta).length > 0 ? feeMeta : undefined,
    }),
    complementaryIdentityVerified: o.identityVerified === true,
    mode: o.mode,
    customContracts: o.customContracts,
  }) as PmScannerFuturesHedgeRequest;
}

const num = (value: number | null | undefined): string =>
  value === null || value === undefined ? '-' : String(Number(value.toFixed(6)));
const yesNo = (value: boolean): string => (value ? 'yes' : 'no');

/** Field/value table of one hedge result. A null lockedProfitUsd prints "-", never zero. */
export function formatHedge(value: unknown): string {
  const r = value as PmScannerFuturesHedgeResult;
  return formatTable(
    ['Field', 'Value'],
    [
      ['Mode', r.mode],
      ['Quote source', r.quoteSource],
      ['Live fillable', yesNo(r.liveFillable)],
      ['Identity verified', yesNo(r.complementaryIdentityVerified)],
      ['Cost basis complete', yesNo(r.costBasisComplete)],
      ['Hedge contracts', num(r.hedgeContracts)],
      ['Max search contracts', num(r.maxSearchContracts)],
      ['Hedge ask USD', num(r.hedgeCost?.askUsd)],
      ['Taker fee USD', num(r.hedgeCost?.takerFeeUsd)],
      ['Upfront gas USD', num(r.hedgeCost?.upfrontGasUsd)],
      ['Position wins USD', num(r.scenarios?.positionWinsUsd)],
      ['Hedge wins USD', num(r.scenarios?.hedgeWinsUsd)],
      ['Worst case PnL', num(r.scenarios?.worstCasePnlUsd)],
      ['Best case PnL', num(r.scenarios?.bestCasePnlUsd)],
      ['Locked profit', num(r.lockedProfitUsd)],
      ['Reasons', r.reasons.length > 0 ? r.reasons.join(',') : '-'],
      ['Assessed at', r.assessedAt],
    ],
  );
}

export function registerFuturesHedge(context: CommandContext, scanner: Command): void {
  const { client, remote } = context;
  const command = scanner
    .command('futures-hedge')
    .description('size a hedge for an existing position (stateless calculator, every plan)');
  command
    .requiredOption(
      '--position-venue <venue>',
      'venue of the held position',
      venueName('position-venue'),
    )
    .requiredOption('--contracts <n>', 'contracts held, positive', positiveNumber)
    .requiredOption('--entry-price <p>', 'entry price, in (0, 1)', openUnit)
    .option('--fees-paid-usd <n>', 'fees already paid, USD', nonNegativeNumber)
    .option('--cost-basis-includes-fees', 'the entry price already includes fees')
    .requiredOption('--hedge-venue <venue>', 'venue of the hedge', venueName('hedge-venue'))
    .option('--quote-price <p>', 'hypothetical hedge ask, in (0, 1)', openUnit)
    .option('--ask-levels <json>', 'walked asks: JSON array of {"price","size"}, at most 500')
    .option('--live-book', 'the ask levels come from a live order book')
    .option('--synthetic', 'the ask levels are synthetic')
    .option('--book-age-ms <n>', 'age of the ask levels in ms', nonNegativeNumber)
    .option('--max-book-age-ms <n>', 'freshness ceiling in ms (default 60000)', positiveNumber)
    .option('--max-contracts <n>', 'search ceiling for hedge contracts', nonNegativeNumber)
    .option('--fee-category <c>', `venue fee category, 1..${MAX_FEE_CATEGORY} characters`)
    .option('--per-market-rate <r>', 'per-market fee rate, 0..1', unitInterval)
    .addOption(new Option('--book-kind <kind>').choices(['clob', 'amm']))
    .option('--identity-verified', 'the hedge is the verified complement of the position')
    .addOption(
      new Option('--mode <mode>')
        .choices(['equal_profit', 'breakeven_hedge', 'custom'])
        .makeOptionMandatory(),
    )
    .option('--custom-contracts <n>', 'hedge contracts for --mode custom', nonNegativeInteger);
  command.action(() => {
    if (context.venue(command) !== 'router') {
      throw new UsageError(
        'futures-hedge does not support --venue; use --position-venue and --hedge-venue',
      );
    }
    const request = hedgeRequest(command.opts<HedgeOptions>());
    return remote(
      command,
      () => client().then((sdk) => sdk.evaluatePmScannerFuturesHedge(request)),
      formatHedge,
    );
  });
}
