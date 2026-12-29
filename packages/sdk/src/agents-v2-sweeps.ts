import {
  type Parsed,
  bool,
  count,
  dictionary,
  either,
  finite,
  hash,
  int,
  list,
  nullable,
  oneOf,
  page,
  percent,
  refine,
  revision,
  shape,
  str,
  text,
  timestamp,
  uuid,
} from './agents-v2-validation.js';
import { axisGuard } from './agents-v2-strategies.js';

export const index = int(0, 499);
const window = refine(
  shape({ since: timestamp, until: timestamp }),
  (v) => Date.parse(v.since) < Math.floor(Date.parse(v.until) / 60000) * 60000,
);
const rankBy = oneOf('returnBps', 'realizedPnlMicros', 'maxDrawdownMicros', 'feesMicros');
const path = refine(text, (v) => v.length <= 120 && axisGuard(v) !== undefined);
const values = refine(shape({ path, values: list(int(), 1, 20) }), (v) => {
  const accepts = axisGuard(v.path);
  return !!accepts && new Set(v.values).size === v.values.length && v.values.every(accepts);
});
const range = refine(shape({ path, from: int(), to: int(), step: int(1) }), (v) => {
  const accepts = axisGuard(v.path);
  const span = v.to - v.from;
  // Bound the length before visiting even one value of a caller-supplied range.
  if (
    !accepts ||
    !Number.isSafeInteger(span) ||
    span < 0 ||
    span % v.step !== 0 ||
    span / v.step >= 20
  )
    return false;
  for (let i = 0; i <= span / v.step; i++) {
    if (!accepts(v.from + i * v.step)) return false;
  }
  return true;
});
const axis = either(values, range);
type Axis = Parsed<typeof axis>;
function combinations(axes: Axis[]) {
  if (new Set(axes.map((a) => a.path)).size !== axes.length) return 0;
  return axes.reduce(
    (n, a) => n * ('values' in a ? a.values.length : 1 + (a.to - a.from) / a.step),
    1,
  );
}
const axes = refine(list(axis, 1, 4), (v) => int(1, 500)(combinations(v)));
const minFills = int(0, 20000);
const maxDrawdownCents = int(1, 100000000);
const initialCashCents = int(100, 100000000);
const options = {
  initialCashCents,
  seed: count,
  rankBy,
  constraints: shape({}, { minFills, minCoveragePct: int(0, 100), maxDrawdownCents }),
};
export const sweepRequest = either(
  shape({ revision, window, axes }, options),
  shape({ revision, window, proposalId: uuid }, options),
);
export type AgentSweepRequest = Parsed<typeof sweepRequest>;

const inputRequirements = shape({
  kind: oneOf('sweep-inputs/1'),
  window,
  outcomes: list(list(text, 3, 3), 0, 200),
  kinds: list(oneOf('book', 'trades')),
  feeds: list(list(str, 2, 2)),
  evidence: list(oneOf('market', 'meta', 'pair')),
  reader: text,
});
const side = shape({
  schemaVersion: oneOf(1, 2),
  definitionHash: hash,
  engine: text,
  reader: text,
  participationCapPpm: int(1, 250000),
  bookAgeLimitMs: int(1, 30000),
  ruleLanguage: nullable(text),
});
const versions = shape({
  fillModel: text,
  depthPolicy: text,
  feeCode: list(shape({ version: text, from: timestamp })),
  sides: list(side, 1, 2),
});
const work = shape({
  foldedRows: int(0, 100000000),
  signalEvaluations: int(0, 400000000),
  codeNodes: int(0, 2000000000),
});
const config = shape({
  initialCashCents,
  seed: count,
  rankBy,
  axes: list(values, 0, 4),
  constraints: shape({
    minFills: nullable(minFills),
    minCoverageCentiPct: nullable(int(0, 10000)),
    maxDrawdownCents: nullable(maxDrawdownCents),
  }),
});
export const sweep = refine(
  shape({
    id: uuid,
    strategyId: uuid,
    revision,
    definitionHash: hash,
    proposal: nullable(shape({ id: uuid, proposalHash: hash })),
    status: oneOf('queued', 'running', 'completed', 'failed', 'canceled'),
    window,
    config,
    combinationCount: int(1, 500),
    completedCount: count,
    sweepConfigHash: hash,
    inputRequirements,
    inputRequirementsHash: hash,
    dataHash: nullable(hash),
    sweepResultHash: nullable(hash),
    versions,
    work,
    feeScheduleHash: hash,
    assumptions: refine(list(text), (v) => v.includes('in_sample_selection')),
    error: nullable(shape({ code: text, message: str })),
    createdAt: timestamp,
    startedAt: nullable(timestamp),
    deadlineAt: nullable(timestamp),
    endedAt: nullable(timestamp),
  }),
  (v) => {
    if (v.completedCount > v.combinationCount) return false;
    if (v.proposal) {
      if (v.config.axes.length !== 0 || v.combinationCount !== 2 || v.versions.sides.length !== 2)
        return false;
    } else if (
      !v.config.axes.length ||
      combinations(v.config.axes) !== v.combinationCount ||
      v.versions.sides.length !== 1
    )
      return false;
    return v.status === 'completed'
      ? v.completedCount === v.combinationCount &&
          v.sweepResultHash !== null &&
          v.dataHash !== null &&
          v.error === null
      : v.sweepResultHash === null;
  },
);
export type AgentSweep = Parsed<typeof sweep>;

const summary = shape({
  realizedPnlMicros: int(),
  unrealizedPnlMicros: int(),
  feesMicros: int(),
  returnBps: nullable(int()),
  maxDrawdownMicros: count,
  maxDrawdownBps: nullable(count),
  fillCount: count,
  orderCount: count,
  alertCount: count,
  riskDenialCount: count,
  exposurePeakMicros: count,
  settledContracts: finite,
  unsettledContracts: finite,
  coveragePct: percent,
  depthSource: dictionary(oneOf('l2_events', 'tob_single_level')),
});
const fees = shape({
  totalMicros: count,
  scheduleHash: hash,
  verifiedFills: count,
  estimatedFills: count,
  feeKnownFrom: nullable(timestamp),
});
const gaps = shape({
  count,
  coveragePct: percent,
  eligibleMs: count,
  coveredMs: count,
  confirmedGapMs: count,
  unknownMs: count,
  windowsHash: hash,
});
const feedCoverage = list(
  shape({
    feed: text,
    scopeKey: str,
    windowMs: count,
    coveredMs: count,
    coveragePct: percent,
    gapCount: count,
  }),
);
const result = refine(
  shape({
    index,
    rank: nullable(int(1, 500)),
    eligible: bool,
    ineligibleReason: nullable(
      oneOf('NO_COVERAGE', 'METRIC_UNKNOWN', 'MIN_COVERAGE', 'MIN_FILLS', 'MAX_DRAWDOWN'),
    ),
    overrides: list(
      refine(shape({ path, value: int() }), (v) => axisGuard(v.path)?.(v.value) === true),
      0,
      4,
    ),
    definitionHash: hash,
    configHash: hash,
    consumedDataHash: hash,
    scheduleHash: hash,
    resultHash: hash,
    economicsHash: hash,
    summary,
    fees,
    gaps,
    feedCoverage,
    work,
  }),
  (v) => v.eligible === (v.rank !== null) && v.eligible === (v.ineligibleReason === null),
);
export const results = shape({
  sweepId: uuid,
  sweepResultHash: hash,
  results: list(result, 0, 100),
  page,
});
export type AgentSweepResults = Parsed<typeof results>;
