// quote-preview.ts: strict boundary parsers and pure formatters for exec_quote and
// get_execution_price (board #12 / P1.13). Execution-price responses and caller-supplied
// order books arrive as untyped JSON. These helpers refuse malformed inputs fail-closed,
// label unfillable $0 results explicitly, and preserve real book freshness/provenance
// evidence so cached or rate-limit fallback books are never disguised as live depth.

/** The three scalars exec_quote reports, after the strict parse. */
export interface QuoteFill {
  /** VWAP of the filled portion. 0 with filledAmount 0 is the honest unfillable answer. */
  price: number;
  /** Contracts/shares filled. */
  filledAmount: number;
  fullyFilled: boolean;
}

/** Validated caller-supplied order book with dense bids/asks level arrays. */
export interface ParsedSuppliedOrderBook {
  raw: Record<string, unknown>;
  bids: Record<string, unknown>[];
  asks: Record<string, unknown>[];
}

/** Explicit fillability output for non-detailed get_execution_price. */
export interface PlainExecutionPriceResult {
  price: number;
  requestedSize: number;
  fillable: boolean;
  fullyFilled: boolean;
  filledAmount?: number;
  reason?: 'INSUFFICIENT_DEPTH';
}

/** Book freshness, cache, synthetic, and provenance evidence surfaced on exec_quote. */
export interface QuoteBookEvidence {
  bookAsOf: string | null;
  bookCached: boolean;
  bookSynthetic: boolean;
  bookProvenance?: unknown;
}

/** True for plain JSON-like objects (across JS realms), false for arrays/null/class instances. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function malformed(toolName: string, detail: string, suffix: string): Error {
  return new Error(`${toolName}: the execution-price response is malformed (${detail}); ${suffix}`);
}

function finiteUnitPrice(value: unknown, field: string, toolName: string, suffix: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw malformed(toolName, `${field} must be a finite number in [0, 1]`, suffix);
  }
  return value === 0 ? 0 : value;
}

function finiteNonNegative(
  value: unknown,
  field: string,
  toolName: string,
  suffix: string,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw malformed(toolName, `${field} must be a finite number >= 0`, suffix);
  }
  return value === 0 ? 0 : value;
}

function parseExecutionFill(
  raw: unknown,
  requestedSize: number,
  toolName: string,
  suffix: string,
): QuoteFill {
  const size = parsePositiveFiniteSize(requestedSize);
  if (!isPlainObject(raw)) {
    throw malformed(toolName, 'expected an object', suffix);
  }
  const price = finiteUnitPrice(raw.price, 'price', toolName, suffix);
  const filledAmount = finiteNonNegative(raw.filledAmount, 'filledAmount', toolName, suffix);
  if (typeof raw.fullyFilled !== 'boolean') {
    throw malformed(toolName, 'fullyFilled must be a boolean', suffix);
  }
  // A positive fill at price 0 would report a fake $0 notional; only 0 x 0 is honest.
  if (filledAmount > 0 && price === 0) {
    throw malformed(toolName, 'price must be in (0, 1] for a positive fill', suffix);
  }
  // A zero fill cannot carry a positive execution price.
  if (filledAmount === 0 && price > 0) {
    throw malformed(toolName, 'price must be 0 when filledAmount is 0', suffix);
  }
  if (filledAmount > size) {
    throw malformed(toolName, 'filledAmount cannot exceed requestedSize', suffix);
  }
  if (raw.fullyFilled && filledAmount !== size) {
    throw malformed(
      toolName,
      'fullyFilled cannot be true when filledAmount does not equal requestedSize',
      suffix,
    );
  }
  if (!raw.fullyFilled && filledAmount >= size) {
    throw malformed(
      toolName,
      'fullyFilled cannot be false when filledAmount reaches requestedSize',
      suffix,
    );
  }
  return { price, filledAmount, fullyFilled: raw.fullyFilled };
}

/** Strict parse of one execution-price result for exec_quote. Throws on anything malformed. */
export function parseQuoteFill(raw: unknown, requestedSize: number): QuoteFill {
  return parseExecutionFill(
    raw,
    requestedSize,
    'exec_quote',
    'refusing to report an invented notional.',
  );
}

/** Indicative notional in USD: VWAP times the filled size. Pure math over a parsed fill. */
export function quoteNotionalUsd(fill: Pick<QuoteFill, 'price' | 'filledAmount'>): number {
  const notional = fill.price * fill.filledAmount;
  // Two finite inputs can still overflow to Infinity, which JSON serializes as null.
  if (!Number.isFinite(notional)) {
    throw malformed(
      'exec_quote',
      'price x filledAmount is not finite',
      'refusing to report an invented notional.',
    );
  }
  return notional;
}

/** Validate that requested contract/share size is a positive finite number. */
export function parsePositiveFiniteSize(size: unknown): number {
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) {
    throw new Error('size must be a positive finite number of contracts/shares.');
  }
  return size;
}

function validateBookSide(levels: unknown, side: 'bids' | 'asks'): Record<string, unknown>[] {
  if (!Array.isArray(levels)) {
    throw new Error(`orderBook.${side} must be an array of { price, size } levels.`);
  }
  for (let i = 0; i < levels.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(levels, i)) {
      throw new Error(`orderBook.${side}[${i}] is missing (sparse arrays are not allowed).`);
    }
    const level = levels[i];
    if (!isPlainObject(level)) {
      throw new Error(`orderBook.${side}[${i}] must be a plain object with finite price and size.`);
    }
    if (
      typeof level.price !== 'number' ||
      !Number.isFinite(level.price) ||
      level.price <= 0 ||
      level.price > 1
    ) {
      throw new Error(`orderBook.${side}[${i}].price must be a finite number in (0, 1].`);
    }
    if (typeof level.size !== 'number' || !Number.isFinite(level.size) || level.size < 0) {
      throw new Error(`orderBook.${side}[${i}].size must be a finite number >= 0.`);
    }
  }
  return levels as Record<string, unknown>[];
}

/** Strict parse of a caller-supplied order book for get_execution_price. Rejects missing,
 *  non-array, sparse, or malformed bids/asks levels fail-closed instead of substituting []. */
export function parseSuppliedOrderBook(raw: unknown): ParsedSuppliedOrderBook {
  if (!isPlainObject(raw)) {
    throw new Error('orderBook must be a plain object with bids and asks arrays.');
  }
  const bids = validateBookSide(raw.bids, 'bids');
  const asks = validateBookSide(raw.asks, 'asks');
  return { raw, bids, asks };
}

/** Normalize plain getExecutionPrice output so an unfillable 0 is always explicitly labeled. */
export function formatPlainExecutionPrice(
  rawPrice: unknown,
  requestedSize: number,
): PlainExecutionPriceResult {
  const size = parsePositiveFiniteSize(requestedSize);
  const price = finiteUnitPrice(
    rawPrice,
    'price',
    'get_execution_price',
    'refusing to report an invented fill.',
  );
  if (price === 0) {
    return {
      price: 0,
      requestedSize: size,
      fillable: false,
      fullyFilled: false,
      reason: 'INSUFFICIENT_DEPTH',
    };
  }
  return {
    price,
    requestedSize: size,
    fillable: true,
    fullyFilled: true,
    filledAmount: size,
  };
}

/** Normalize detailed getExecutionPriceDetailed output with explicit fillability metadata. */
export function formatDetailedExecutionPrice(
  rawDetailed: unknown,
  requestedSize: number,
): Record<string, unknown> {
  const size = parsePositiveFiniteSize(requestedSize);
  const parsed = parseExecutionFill(
    rawDetailed,
    size,
    'get_execution_price',
    'refusing to report an invented fill.',
  );
  const base = rawDetailed as Record<string, unknown>;
  return {
    ...base,
    price: parsed.price,
    filledAmount: parsed.filledAmount,
    fullyFilled: parsed.fullyFilled,
    requestedSize: size,
    fillable: parsed.fullyFilled,
    ...(!parsed.fullyFilled ? { reason: 'INSUFFICIENT_DEPTH' as const } : {}),
  };
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function epochMsToIso(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Extract real freshness, cache, synthetic, and provenance evidence from a fetched OrderBook
 *  without fabricating timestamps or hiding cached/synthetic books. */
export function extractBookEvidence(book: unknown): QuoteBookEvidence {
  if (!isPlainObject(book)) {
    return { bookAsOf: null, bookCached: false, bookSynthetic: false };
  }
  let bookAsOf: string | null;
  if (Object.prototype.hasOwnProperty.call(book, 'asOf') && book.asOf !== undefined) {
    bookAsOf = nonEmptyString(book.asOf);
  } else {
    bookAsOf = nonEmptyString(book.datetime) ?? epochMsToIso(book.timestamp);
  }
  const sourceMetadata = isPlainObject(book.sourceMetadata) ? book.sourceMetadata : null;
  const bookCached = book.cached === true || sourceMetadata?.cached === true;
  const bookSynthetic = book.synthetic === true || sourceMetadata?.synthetic === true;
  let bookProvenance: unknown;
  if (isPlainObject(book.provenance) && Object.keys(book.provenance).length > 0) {
    bookProvenance = book.provenance;
  } else {
    const provStr = nonEmptyString(book.provenance);
    if (provStr !== null) bookProvenance = provStr;
  }
  return {
    bookAsOf,
    bookCached,
    bookSynthetic,
    ...(bookProvenance !== undefined ? { bookProvenance } : {}),
  };
}

/** Build the exec_quote preview note so cached or synthetic books are never labeled as live
 *  executable order-book depth. */
export function quotePreviewNote(
  evidence: Pick<QuoteBookEvidence, 'bookCached' | 'bookSynthetic'>,
): string {
  const suffix =
    'Nothing was built, signed, or submitted. ' +
    'Fees + the authoritative spend-cap notional are computed by exec_prepare.';
  if (evidence.bookSynthetic && evidence.bookCached) {
    return (
      'Indicative preview from a cached synthetic/indicative order book snapshot rather than ' +
      `live executable order-book depth (check bookAsOf for freshness). ${suffix}`
    );
  }
  if (evidence.bookSynthetic) {
    return (
      'Indicative preview from a synthetic/indicative order book rather than ' +
      `live executable order-book depth. ${suffix}`
    );
  }
  if (evidence.bookCached) {
    return (
      'Indicative preview from a cached order book snapshot (check bookAsOf for freshness). ' +
      suffix
    );
  }
  return `Indicative preview from live book depth. ${suffix}`;
}
