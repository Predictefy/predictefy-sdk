import {
  bool,
  count,
  either,
  hash,
  int,
  list,
  nullable,
  oneOf,
  page,
  refine,
  shape,
  text,
  timestamp,
  uuid,
} from './agents-v2-validation.js';
import { compare, conditionId } from './agents-v2-strategies.js';

const reason = oneOf(
  'WARM_UP',
  'NO_BOOK',
  'BOOK_STALE',
  'LEG_SKEW',
  'GAP',
  'CARRY_EXPIRED',
  'NOT_COVERED',
  'NO_BASELINE',
  'TRADE_SIZE_UNKNOWN',
  'NO_CHANGE_RECORDED',
  'NOT_IN_PUBLICATION',
  'PUBLICATION_STALE',
  'FIELD_MISSING',
);
const reading = either(
  shape({ type: oneOf('number'), value: int() }),
  shape({ type: oneOf('category'), value: refine(text, (v) => v.length <= 64) }),
  shape({ type: oneOf('unknown'), reason }),
);
const sample = refine(
  shape({
    seq: count,
    t: timestamp,
    conditionId,
    subject: shape({ venue: text, marketId: text, outcomeId: nullable(text) }),
    feed: oneOf('spread@1', 'mover@1', 'volume_spike@1', 'event_meta@1', 'core_movers@1'),
    field: text,
    test: either(
      shape({ op: compare, value: int() }),
      shape({ op: oneOf('in'), values: list(text, 1, 10) }),
    ),
    state: oneOf('met', 'not_met', 'unknown'),
    reading,
    asOf: nullable(timestamp),
    observedAt: nullable(timestamp),
    source: oneOf('book_tape', 'trade_tape', 'evidence_version', 'signal_observation'),
  }),
  (v) => (v.state === 'unknown') === (v.reading.type === 'unknown'),
);
const signals = list(sample, 0, 100);
export const backtestSignals = shape({
  backtestId: uuid,
  evidenceMode: oneOf('historical_research'),
  resultHash: hash,
  signalsHash: hash,
  truncated: bool,
  signals,
  page,
});
export const runSignals = shape({ runId: uuid, asOfSeq: count, signals, page });
const hashes = { decisions: hash, signals: hash };
const segment = shape({
  segmentNo: count,
  engineVersion: text,
  firstStep: timestamp,
  lastStep: timestamp,
  stepCount: int(1),
  recorded: shape({ inputs: hash, ...hashes }),
  replayed: nullable(shape(hashes)),
  verdict: nullable(oneOf('equal', 'different', 'engine_changed', 'not_recorded')),
  verifiedAt: nullable(timestamp),
});
export const parity = shape({
  runId: uuid,
  status: oneOf('recording', 'checking', 'equal', 'different', 'incomplete'),
  segments: list(segment, 0, 100),
  page,
});
