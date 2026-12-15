// Exact decimal arithmetic for finite non-negative JS numbers. Each number is read from its
// shortest round-trip string (so 0.1 means one tenth, not the binary approximation) and held as
// bigint units over a power-of-ten scale. Pure math, no I/O, no rounding.

export interface ScaledDecimal {
  units: bigint;
  scale: number;
}

/** Caller guarantees `n` is finite and >= 0. */
export function toScaledDecimal(n: number): ScaledDecimal {
  const [mantissa = '0', exponent = '0'] = n.toString().toLowerCase().split('e');
  const [whole = '0', fraction = ''] = mantissa.split('.');
  const scale = fraction.length - Number(exponent);
  const units = BigInt(whole + fraction);
  return scale < 0 ? { units: units * 10n ** BigInt(-scale), scale: 0 } : { units, scale };
}

export function mulScaled(a: ScaledDecimal, b: ScaledDecimal): ScaledDecimal {
  return { units: a.units * b.units, scale: a.scale + b.scale };
}

function align(a: ScaledDecimal, b: ScaledDecimal): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [
    a.units * 10n ** BigInt(scale - a.scale),
    b.units * 10n ** BigInt(scale - b.scale),
    scale,
  ];
}

export function addScaled(a: ScaledDecimal, b: ScaledDecimal): ScaledDecimal {
  const [x, y, scale] = align(a, b);
  return { units: x + y, scale };
}

/** Positive when a > b, zero when equal, negative when a < b. */
export function compareScaled(a: ScaledDecimal, b: ScaledDecimal): number {
  const [x, y] = align(a, b);
  return x === y ? 0 : x > y ? 1 : -1;
}

/** Nearest double. Only for reporting; never use the result for cap decisions. */
export function scaledToNumber(a: ScaledDecimal): number {
  return Number(`${a.units}e-${a.scale}`);
}
