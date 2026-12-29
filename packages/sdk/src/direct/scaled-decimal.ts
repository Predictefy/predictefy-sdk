// Exact decimal arithmetic for finite non-negative JS numbers. Each number is read from its
// shortest round-trip string (so 0.1 means one tenth, not the binary approximation) and held as
// bigint units over a power-of-ten scale. Pure math, no I/O, no rounding.

export interface ScaledDecimal {
  units: bigint;
  scale: number;
}

/** 10^0 through 10^32: covers the scales real prices and sizes use. */
const POW10_TABLE: readonly bigint[] = Array.from({ length: 33 }, (_, i) => 10n ** BigInt(i));

/** Exact 10^n. A negative, fractional or NaN `n` misses the table and throws RangeError. */
function pow10(n: number): bigint {
  return POW10_TABLE[n] ?? 10n ** BigInt(n);
}

/** Decimal parts to units and scale; a negative scale (1e21) folds into the units. */
function fromParts(whole: string, fraction: string, exponent: string): ScaledDecimal {
  const scale = fraction.length - Number(exponent);
  const units = BigInt(whole + fraction);
  return scale < 0 ? { units: units * pow10(-scale), scale: 0 } : { units, scale };
}

/** Tolerant path for input outside the contract (NaN, Infinity, a string from untyped JS). */
function parseOutOfContract(n: number): ScaledDecimal {
  const [mantissa = '0', exponent = '0'] = n.toString().toLowerCase().split('e');
  const [whole = '0', fraction = ''] = mantissa.split('.');
  return fromParts(whole, fraction, exponent);
}

/** Caller guarantees `n` is finite and >= 0. */
export function toScaledDecimal(n: number): ScaledDecimal {
  if (!Number.isFinite(n)) return parseOutOfContract(n);
  // A finite number prints at most one '.' and one lowercase 'e', so indexOf is enough.
  const s = n.toString();
  const e = s.indexOf('e');
  const dot = s.indexOf('.');
  if (e === -1 && dot === -1) return { units: BigInt(s), scale: 0 };
  const mantissaEnd = e === -1 ? s.length : e;
  return fromParts(
    s.slice(0, dot === -1 ? mantissaEnd : dot),
    dot === -1 ? '' : s.slice(dot + 1, mantissaEnd),
    e === -1 ? '0' : s.slice(e + 1),
  );
}

export function mulScaled(a: ScaledDecimal, b: ScaledDecimal): ScaledDecimal {
  return { units: a.units * b.units, scale: a.scale + b.scale };
}

/** Units moved `by` more decimal places. Equal scales need no multiplication; non-bigint units
 *  still reach it, so they throw TypeError instead of being compared as plain numbers. */
function rescale(units: bigint, by: number): bigint {
  return by === 0 && typeof units === 'bigint' ? units : units * pow10(by);
}

export function addScaled(a: ScaledDecimal, b: ScaledDecimal): ScaledDecimal {
  const scale = Math.max(a.scale, b.scale);
  return { units: rescale(a.units, scale - a.scale) + rescale(b.units, scale - b.scale), scale };
}

/** Positive when a > b, zero when equal, negative when a < b. */
export function compareScaled(a: ScaledDecimal, b: ScaledDecimal): number {
  const scale = Math.max(a.scale, b.scale);
  const x = rescale(a.units, scale - a.scale);
  const y = rescale(b.units, scale - b.scale);
  return x === y ? 0 : x > y ? 1 : -1;
}

/** Nearest double. Only for reporting; never use the result for cap decisions. */
export function scaledToNumber(a: ScaledDecimal): number {
  return Number(`${a.units}e-${a.scale}`);
}
