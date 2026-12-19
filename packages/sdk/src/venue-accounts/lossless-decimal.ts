const PLAIN_DECIMAL_RE = /^(?:0|[1-9]\d*)(?:\.(\d+))?$/;

export const INTENT_DECIMAL_SCALE = 1_000_000_000_000_000_000n;

export interface IntentDecimal {
  readonly text: string;
  readonly units: bigint | null;
  readonly numericValue: number | null;
}

/**
 * Exact plain decimal of a number's shortest round-trip digits. `String()` already gives
 * those digits; only its scientific form (below 1e-6 or at 1e21 and above) is expanded.
 */
export function plainDecimal(value: number): string {
  const text = String(value);
  const match = /^(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!match) return text;
  const digits = `${match[1]}${match[2] ?? ''}`;
  const exponent = Number(match[3]);
  return exponent < 0
    ? `0.${'0'.repeat(-exponent - 1)}${digits}`
    : digits.padEnd(exponent + 1, '0');
}

function plainDecimalUnits(value: string): bigint | null {
  const match = PLAIN_DECIMAL_RE.exec(value);
  const fraction = match?.[1] ?? '';
  if (!match || fraction.length > 18) return null;
  const integer = value.split('.', 1)[0]!;
  return BigInt(integer) * INTENT_DECIMAL_SCALE + BigInt(fraction.padEnd(18, '0') || '0');
}

// Compare the signed collateral/share ratio with the original limit without floating-point division.
export function respectsLimit(
  isBuy: boolean,
  price: bigint | null,
  order: { makerAmount: string; takerAmount: string },
): boolean {
  if (price === null || price <= 0n || price >= INTENT_DECIMAL_SCALE) return false;
  const shares = BigInt(isBuy ? order.takerAmount : order.makerAmount);
  const collateral = BigInt(isBuy ? order.makerAmount : order.takerAmount);
  if (shares <= 0n || collateral <= 0n) return false;
  const difference = collateral * INTENT_DECIMAL_SCALE - price * shares;
  return isBuy ? difference <= 0n : difference >= 0n;
}

/** Preserve plain string decimals while retaining the existing finite-number path. */
export function parseIntentDecimal(value: unknown): IntentDecimal | null {
  if (typeof value === 'number') {
    // #12/#18: a negative number is refused, as the plain-decimal string path already does.
    if (!Number.isFinite(value) || value < 0) return null;
    const text = String(value);
    return { text, units: plainDecimalUnits(text), numericValue: value };
  }
  if (typeof value !== 'string') return null;
  const units = plainDecimalUnits(value);
  return units === null ? null : { text: value, units, numericValue: null };
}
