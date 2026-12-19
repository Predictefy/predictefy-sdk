// quote-preview.ts: the exec_quote boundary (board #12, 2026-12-16). The execution-price
// response arrives as untyped JSON, and the old inline math trusted it: a null price made
// `null * filledAmount` read as a $0 notional, and a missing field read as NaN, which
// serializes as null. The strict parse below refuses any such response, and the pure math
// after it only ever sees finite, non-negative numbers.

/** The three scalars exec_quote reports, after the strict parse. */
export interface QuoteFill {
  /** VWAP of the filled portion. 0 with filledAmount 0 is the honest unfillable answer. */
  price: number;
  /** Contracts/shares filled. */
  filledAmount: number;
  fullyFilled: boolean;
}

function malformed(detail: string): Error {
  return new Error(
    `exec_quote: the execution-price response is malformed (${detail}); ` +
      'refusing to report an invented notional.',
  );
}

function finiteNonNegative(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw malformed(`${field} must be a finite number >= 0`);
  }
  return value;
}

/** Strict parse of one execution-price result. Throws on anything but a well-formed fill. */
export function parseQuoteFill(raw: unknown): QuoteFill {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw malformed('expected an object');
  }
  const quote = raw as Record<string, unknown>;
  const price = finiteNonNegative(quote.price, 'price');
  const filledAmount = finiteNonNegative(quote.filledAmount, 'filledAmount');
  if (typeof quote.fullyFilled !== 'boolean') throw malformed('fullyFilled must be a boolean');
  // A positive fill at price 0 would report a fake $0 notional; only 0 x 0 is honest.
  if (filledAmount > 0 && price === 0) throw malformed('price must be > 0 for a positive fill');
  return { price, filledAmount, fullyFilled: quote.fullyFilled };
}

/** Indicative notional in USD: VWAP times the filled size. Pure math over a parsed fill. */
export function quoteNotionalUsd(fill: Pick<QuoteFill, 'price' | 'filledAmount'>): number {
  const notional = fill.price * fill.filledAmount;
  // Two finite inputs can still overflow to Infinity, which JSON serializes as null.
  if (!Number.isFinite(notional)) throw malformed('price x filledAmount is not finite');
  return notional;
}
