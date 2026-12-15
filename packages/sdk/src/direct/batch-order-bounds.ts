// Pure boundary validator for a multi-order batch. It never throws: any malformed input
// returns { ok: false } so callers fail closed. No I/O, no venue knowledge. Notional math is
// exact decimal (scaled-decimal.ts), so size 3 at price 0.1 meets a cap of 0.3.
import {
  addScaled,
  compareScaled,
  mulScaled,
  scaledToNumber,
  toScaledDecimal,
  type ScaledDecimal,
} from './scaled-decimal.js';

/** Hard venue ceiling for one signed batch. Bounds may lower it, never raise it. */
export const MAX_BATCH_ORDERS = 15;

export interface BatchOrderBounds {
  /** Integer 1..15. Defaults to 15. */
  maxBatch?: number;
  /** Finite positive cap on the sum of size * price across the batch. Required. */
  maxGrossNotional: number;
}

export type BatchRejectCode =
  | 'bad_bounds'
  | 'not_array'
  | 'empty'
  | 'too_many'
  | 'malformed_order'
  | 'blank_id'
  | 'duplicate_id'
  | 'bad_size'
  | 'bad_price'
  | 'notional_exceeds_cap';

export type BatchCheck =
  | { ok: true; ids: string[]; grossNotional: number }
  | { ok: false; code: BatchRejectCode; index?: number };

const reject = (code: BatchRejectCode, index?: number): BatchCheck =>
  index === undefined ? { ok: false, code } : { ok: false, code, index };

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** Each order needs a unique non-blank `id` (salt or client id), plus positive finite `size` and `price`. */
export function validateOrderBatch(raw: unknown, bounds: BatchOrderBounds): BatchCheck {
  try {
    if (bounds === null || typeof bounds !== 'object') return reject('bad_bounds');
    const maxBatch = bounds.maxBatch ?? MAX_BATCH_ORDERS;
    if (!Number.isInteger(maxBatch) || maxBatch < 1 || maxBatch > MAX_BATCH_ORDERS) {
      return reject('bad_bounds');
    }
    if (!positive(bounds.maxGrossNotional)) return reject('bad_bounds');
    if (!Array.isArray(raw)) return reject('not_array');
    if (raw.length === 0) return reject('empty');
    if (raw.length > maxBatch) return reject('too_many');

    const cap = toScaledDecimal(bounds.maxGrossNotional);
    const ids = new Set<string>();
    let gross: ScaledDecimal = { units: 0n, scale: 0 };
    for (let i = 0; i < raw.length; i += 1) {
      // Sparse holes and non-object entries are malformed, not skipped.
      const order: unknown = Object.hasOwn(raw, i) ? raw[i] : undefined;
      if (order === null || typeof order !== 'object' || Array.isArray(order)) {
        return reject('malformed_order', i);
      }
      const { id, size, price } = order as Record<string, unknown>;
      const key = typeof id === 'string' ? id.trim() : '';
      if (key === '') return reject('blank_id', i);
      if (ids.has(key)) return reject('duplicate_id', i);
      if (!positive(size)) return reject('bad_size', i);
      if (!positive(price)) return reject('bad_price', i);
      ids.add(key);
      gross = addScaled(gross, mulScaled(toScaledDecimal(size), toScaledDecimal(price)));
      // Exact comparison: no float rounding, and huge products cannot overflow.
      if (compareScaled(gross, cap) > 0) return reject('notional_exceeds_cap', i);
    }
    return { ok: true, ids: [...ids], grossNotional: scaledToNumber(gross) };
  } catch {
    // A throwing getter or proxy cannot be trusted; treat it as a malformed batch.
    return reject('malformed_order');
  }
}
