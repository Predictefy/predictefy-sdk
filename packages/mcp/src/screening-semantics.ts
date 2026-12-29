// screening-semantics.ts: pure evaluators and strict boundary parsers for MCP
// market-screening compatibility, cross-page snapshot generation consistency,
// and structured tool error formatting.
import { PredictefyError } from '@predictefy/sdk';

/** Sorts that force GET /api/:exchange/fetchMarkets onto the movers-list route. */
const MOVERS_ONLY_SORTS = new Set<string>([
  'priceChange24h',
  'priceChange7d',
  'priceChange30d',
  'price',
  'lifetimeVolume',
]);

/** Catalog-only sorts rejected by parseMoversListQuery when combined with priceChange24hMin. */
const MOVERS_CATALOG_ONLY_SORTS = new Set<string>(['updatedAt', 'totalVolume']);

/** Market-screening arguments rejected by packages/reads/src/movers-query.ts LIST_KEYS. */
const MOVERS_DISALLOWED_KEYS = [
  'volume24hMax',
  'liquidityMax',
  'closeAfter',
  'closeBefore',
  'undated',
  'ids',
  'updatedAfter',
  'query',
  'category',
  'categories',
  'tags',
  'searchIn',
  'searchMatch',
  'excludeCategories',
  'excludeTags',
  'marketId',
  'slug',
  'eventId',
  'incentives',
] as const;

export interface MoversCompatibilityArgs {
  sort?: string;
  status?: string;
  searchMode?: string;
  priceChange24hMin?: number;
  priceChange24h?: { outcome: string; min?: number; max?: number };
  volume24hMax?: number;
  liquidityMax?: number;
  closeAfter?: string;
  closeBefore?: string;
  undated?: string;
  ids?: string;
  updatedAfter?: string;
  query?: string;
  category?: string;
  categories?: string;
  tags?: string;
  searchIn?: string;
  searchMatch?: string;
  excludeCategories?: string;
  excludeTags?: string;
  marketId?: string;
  slug?: string;
  eventId?: string;
  incentives?: string;
}

export interface PageGenerationIdentity {
  readonly snapshotId?: string;
  readonly publicationId?: string;
  readonly generation?: string;
  readonly snapshotVersion?: string;
  readonly snapshotLoadedAt?: string;
  readonly snapshotAsOf?: string;
  readonly asOf?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOwnField(record: Record<string, unknown>, key: string): unknown {
  try {
    return record[key];
  } catch {
    return undefined;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

function invalidResponse(message: string): PredictefyError {
  return new PredictefyError({
    status: 502,
    code: 'INVALID_RESPONSE',
    retryable: false,
    message,
  });
}

function isValidIsoTimestamp(value: string): boolean {
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  // Reject calendar rollovers such as 2026-02-30T00:00:00Z by verifying date parts.
  const sign = match[7] === '-' ? -1 : 1;
  const offsetMinutes = match[7] ? sign * (Number(match[8]) * 60 + Number(match[9])) : 0;
  const local = new Date(ms + offsetMinutes * 60_000);
  return (
    local.getUTCFullYear() === Number(match[1]) &&
    local.getUTCMonth() + 1 === Number(match[2]) &&
    local.getUTCDate() === Number(match[3])
  );
}

function validIsoTimestampString(value: unknown): string | undefined {
  const raw = nonEmptyString(value);
  if (raw === undefined) return undefined;
  return isValidIsoTimestamp(raw) ? raw : undefined;
}

function snapshotTimestampString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw invalidResponse(`Invalid ${fieldName} timestamp: expected an ISO timestamp string.`);
  }
  const raw = nonEmptyString(value);
  if (raw === undefined) return undefined;
  if (!isValidIsoTimestamp(raw)) {
    throw invalidResponse(`Invalid ${fieldName} timestamp: ${raw}`);
  }
  return raw;
}

function idString(value: unknown, fieldName: string): string | undefined {
  if (typeof value === 'string') return nonEmptyString(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw invalidResponse(`Invalid numeric ${fieldName}: expected a safe integer.`);
    }
    return String(value);
  }
  return undefined;
}

function validStatusCode(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return undefined;
  return value;
}

// A diagnostic can include a serialized header, query, or a full stack. Keep only
// the safe prefix of that field so the other typed details remain available. A label can sit inside
// a longer name (clientSecret, POLY_PASSPHRASE, privateKeyPem) or an escaped JSON string.
export function safeDiagnostic(text: string): string {
  const marker =
    /[\r\n]|\bBearer\s+|(?:authorization|api[-_]?key|access[-_]?key|private[-_]?key|(?:access|refresh|session|auth)[-_]?token|secret|passphrase|password|mnemonic|signature)[\w-]{0,24}\\*["']?\s*[:=]/i;
  const at = text.search(marker);
  return at < 0 ? text : text.slice(0, at) + '[redacted]';
}

/** Format any thrown tool error into visible MCP error text, preserving typed code,
 *  HTTP status, retryable flag, reason, exchange, and requestId when present. */
export function formatToolError(err: unknown): string {
  const record =
    typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : undefined;
  const code = record ? nonEmptyString(readOwnField(record, 'code')) : undefined;
  const status = record ? validStatusCode(readOwnField(record, 'status')) : undefined;
  const rawRetryable = record ? readOwnField(record, 'retryable') : undefined;
  const retryable = typeof rawRetryable === 'boolean' ? rawRetryable : undefined;
  const reason = record ? nonEmptyString(readOwnField(record, 'reason')) : undefined;
  const exchange = record ? nonEmptyString(readOwnField(record, 'exchange')) : undefined;
  const requestId = record ? nonEmptyString(readOwnField(record, 'requestId')) : undefined;

  let baseMessage: string;
  if (err instanceof PredictefyError) {
    baseMessage = `${err.code}: ${err.message}`;
  } else if (err instanceof Error) {
    baseMessage =
      code !== undefined && !err.message.startsWith(`${code}: `)
        ? `${code}: ${err.message}`
        : err.message;
  } else if (record !== undefined) {
    const rawMessage = readOwnField(record, 'message');
    if (typeof rawMessage === 'string' && rawMessage.length > 0) {
      baseMessage =
        code !== undefined && !rawMessage.startsWith(`${code}: `)
          ? `${code}: ${rawMessage}`
          : rawMessage;
    } else if (code !== undefined) {
      baseMessage = code;
    } else {
      baseMessage = String(err);
    }
  } else {
    baseMessage = String(err);
  }

  const details: string[] = [];
  if (status !== undefined) details.push(`status: ${status}`);
  if (retryable !== undefined) details.push(`retryable: ${retryable}`);
  if (reason !== undefined) details.push(`reason: ${safeDiagnostic(reason)}`);
  if (exchange !== undefined) details.push(`exchange: ${safeDiagnostic(exchange)}`);
  if (requestId !== undefined) details.push(`requestId: ${safeDiagnostic(requestId)}`);

  // A code such as INVALID_API_KEY is not a label for the message that follows it.
  const prefix =
    code !== undefined && /^[A-Z][A-Z0-9_]*$/.test(code) && baseMessage.startsWith(`${code}: `)
      ? `${code}: `
      : '';
  baseMessage = prefix + safeDiagnostic(baseMessage.slice(prefix.length));
  return details.length > 0 ? `${baseMessage} (${details.join(', ')})` : baseMessage;
}

/** True when the caller explicitly requested a movers-list query via a movers-only sort
 *  or an explicit priceChange24hMin bound (mirrors packages/reads/src/movers-query.ts). */
export function isExplicitMoversListQuery(
  args: MoversCompatibilityArgs | null | undefined,
): boolean {
  if (!isPlainRecord(args)) return false;
  if (args.priceChange24hMin !== undefined) return true;
  return typeof args.sort === 'string' && MOVERS_ONLY_SORTS.has(args.sort);
}

/** Return every caller parameter that packages/reads/src/movers-query.ts LIST_KEYS rejects. */
export function findMoversListIncompatibilities(
  args: MoversCompatibilityArgs | null | undefined,
): string[] {
  if (!isPlainRecord(args)) return [];
  const offending: string[] = [];
  for (const key of MOVERS_DISALLOWED_KEYS) {
    if (args[key] !== undefined) offending.push(key);
  }
  if (args.status !== undefined && args.status !== 'active') {
    offending.push(`status=${String(args.status)} (movers lists require status=active)`);
  }
  if (args.searchMode !== undefined && args.searchMode !== 'lexical') {
    offending.push(`searchMode=${String(args.searchMode)} (movers lists require lexical mode)`);
  }
  if (typeof args.sort === 'string' && MOVERS_CATALOG_ONLY_SORTS.has(args.sort)) {
    offending.push(`sort=${args.sort} (catalog-only sort)`);
  }
  return offending;
}

/** Fail closed before dispatch when an explicit movers-list query carries parameters the
 *  movers-list route does not accept (such as volume24hMax or liquidityMax). */
export function assertMoversListCompatible(
  args: MoversCompatibilityArgs | null | undefined,
  tool: string,
): void {
  if (!isExplicitMoversListQuery(args)) return;
  const offending = findMoversListIncompatibilities(args);
  if (offending.length === 0) return;

  const triggers: string[] = [];
  if (args?.sort !== undefined && MOVERS_ONLY_SORTS.has(args.sort)) {
    triggers.push(`sort=${args.sort}`);
  }
  if (args?.priceChange24hMin !== undefined) {
    triggers.push('priceChange24hMin');
  }
  const one = offending.length === 1;
  throw new PredictefyError({
    status: 400,
    code: 'NOT_SUPPORTED',
    retryable: false,
    message:
      `${tool} movers-list query (${triggers.join(' + ')}) does not support ` +
      `${offending.join(', ')}. Remove ${one ? 'that parameter' : 'those parameters'}, ` +
      'or use a catalog sort without priceChange24hMin.',
  });
}

/** True only when args.priceChange24h can safely send priceChange24hMin as a server
 *  pre-filter without triggering movers-list incompatibilities. Even when true, callers
 *  MUST still evaluate criteria.priceChange24h locally to require a literal YES outcome. */
export function canPrefilterPriceChange24hOnMovers(
  args: MoversCompatibilityArgs | null | undefined,
): boolean {
  if (!isPlainRecord(args)) return false;
  const filter = args.priceChange24h;
  if (!isPlainRecord(filter)) return false;
  if (filter.outcome !== 'yes') return false;
  if (filter.max !== undefined) return false;
  if (typeof filter.min !== 'number' || !Number.isFinite(filter.min)) return false;
  return findMoversListIncompatibilities(args).length === 0;
}

/** Parse publication/snapshot identity fields defensively from a fetchMarkets meta object. */
export function extractPageGeneration(meta: unknown): PageGenerationIdentity {
  if (!isPlainRecord(meta)) return {};
  const snapshotId = idString(readOwnField(meta, 'snapshotId'), 'snapshotId');
  const publicationId = idString(readOwnField(meta, 'publicationId'), 'publicationId');
  const generation = idString(readOwnField(meta, 'generation'), 'generation');
  const asOf = nonEmptyString(readOwnField(meta, 'asOf'));
  const rawSnapshot = readOwnField(meta, 'snapshot');
  const snapshot = isPlainRecord(rawSnapshot) ? rawSnapshot : undefined;
  const snapshotVersion = snapshot
    ? idString(readOwnField(snapshot, 'version'), 'snapshot.version')
    : undefined;
  const snapshotLoadedAt = snapshot
    ? snapshotTimestampString(readOwnField(snapshot, 'loadedAt'), 'snapshot.loadedAt')
    : undefined;
  const snapshotAsOf = snapshot
    ? snapshotTimestampString(readOwnField(snapshot, 'asOf'), 'snapshot.asOf')
    : undefined;

  return {
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    ...(publicationId !== undefined ? { publicationId } : {}),
    ...(generation !== undefined ? { generation } : {}),
    ...(snapshotVersion !== undefined ? { snapshotVersion } : {}),
    ...(snapshotLoadedAt !== undefined ? { snapshotLoadedAt } : {}),
    ...(snapshotAsOf !== undefined ? { snapshotAsOf } : {}),
    ...(asOf !== undefined ? { asOf } : {}),
  };
}

const STRONG_GENERATION_KEYS: ReadonlyArray<keyof Omit<PageGenerationIdentity, 'asOf'>> = [
  'snapshotId',
  'publicationId',
  'generation',
  'snapshotVersion',
  'snapshotLoadedAt',
  'snapshotAsOf',
];

/** Return a human-readable mismatch description when a subsequent page in walkLocalFilters
 *  comes from a different snapshot/publication generation than page 1, or null when consistent. */
export function detectPageGenerationMismatch(
  baseline: PageGenerationIdentity | null | undefined,
  current: PageGenerationIdentity | null | undefined,
  options: { currentRowCount?: number } = {},
): string | null {
  const base = isPlainRecord(baseline) ? (baseline as PageGenerationIdentity) : {};
  const next = isPlainRecord(current) ? (current as PageGenerationIdentity) : {};

  for (const key of STRONG_GENERATION_KEYS) {
    if (base[key] !== next[key]) {
      return `${key} changed from ${base[key] ?? 'absent'} to ${next[key] ?? 'absent'}`;
    }
  }

  // Hot-catalog pages carry an immutable meta.snapshot ({ version, loadedAt, asOf }) while
  // top-level meta.asOf is the per-page max row timestamp. Only treat meta.snapshot as pinned
  // when it carries a valid explicit identity (non-empty snapshotVersion) or a valid parseable
  // ISO timestamp (snapshotLoadedAt / snapshotAsOf), never malformed metadata.
  const hasPinnedCatalogSnapshot =
    nonEmptyString(base.snapshotVersion) !== undefined ||
    validIsoTimestampString(base.snapshotLoadedAt) !== undefined ||
    validIsoTimestampString(base.snapshotAsOf) !== undefined;
  if (hasPinnedCatalogSnapshot) return null;

  if (base.asOf !== next.asOf) {
    // listMeta([]) emits asOf: null on an empty trailing page; zero rows cannot mix snapshots.
    if (base.asOf !== undefined && next.asOf === undefined && options.currentRowCount === 0) {
      return null;
    }
    return `asOf changed from ${base.asOf ?? 'absent'} to ${next.asOf ?? 'absent'}`;
  }

  return null;
}
