const PLAIN_DECIMAL_RE = /^(?:0|[1-9]\d*)(?:\.(\d+))?$/;

export const INTENT_DECIMAL_SCALE = 1_000_000_000_000_000_000n;

export interface IntentDecimal {
  readonly text: string;
  readonly units: bigint | null;
  readonly numericValue: number | null;
}

function plainDecimalUnits(value: string): bigint | null {
  const match = PLAIN_DECIMAL_RE.exec(value);
  const fraction = match?.[1] ?? '';
  if (!match || fraction.length > 18) return null;
  const integer = value.split('.', 1)[0]!;
  return BigInt(integer) * INTENT_DECIMAL_SCALE + BigInt(fraction.padEnd(18, '0') || '0');
}

/** Preserve plain string decimals while retaining the existing finite-number path. */
export function parseIntentDecimal(value: unknown): IntentDecimal | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const text = String(value);
    return { text, units: plainDecimalUnits(text), numericValue: value };
  }
  if (typeof value !== 'string') return null;
  const units = plainDecimalUnits(value);
  return units === null ? null : { text: value, units, numericValue: null };
}
