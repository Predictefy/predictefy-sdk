// Resolves a scoped "cancel all" into explicit execution-id chunks for the existing
// batch-cancel path. It only ever returns ids of rows that match the caller's own account
// and the requested scope; it never produces an account-wide or venue-wide wildcard.

const EXECUTION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isExecutionId = (value: unknown): value is string =>
  typeof value === 'string' && EXECUTION_ID_RE.test(value);

/** Same 1..20 cap the batch-cancel route enforces. */
export const CANCEL_CHUNK_SIZE = 20;

export interface CancelScope {
  accountId: string;
  venue: string;
  marketId?: string;
  leaseId?: string;
}

export type ScopedCancelResult =
  | { ok: true; chunks: string[][]; matched: number; skipped: number }
  | { ok: false; code: 'bad_scope' | 'bad_rows' };

const text = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;

const SCOPE_KEYS: ReadonlySet<string> = new Set(['accountId', 'venue', 'marketId', 'leaseId']);

/**
 * Optional scope fields must be absent or non-blank: a blank value must never widen the scope.
 * Unknown keys (for example `market_id`) are rejected so a typo cannot silently drop a filter.
 */
function parseScope(raw: unknown): CancelScope | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (Reflect.ownKeys(raw).some((key) => typeof key !== 'string' || !SCOPE_KEYS.has(key))) {
    return undefined;
  }
  const { accountId, venue, marketId, leaseId } = raw as Record<string, unknown>;
  const scope: CancelScope = { accountId: text(accountId) ?? '', venue: text(venue) ?? '' };
  if (!scope.accountId || !scope.venue) return undefined;
  for (const [key, value] of [
    ['marketId', marketId],
    ['leaseId', leaseId],
  ] as const) {
    if (value === undefined) continue;
    const parsed = text(value);
    if (parsed === undefined) return undefined;
    scope[key] = parsed;
  }
  return scope;
}

/**
 * `rows` are live executions loaded for the caller. Rows from other accounts or venues, rows
 * outside the market or lease filter, and malformed rows are skipped (counted, never cancelled).
 * Output is deduplicated, sorted, and chunked so the same input always gives the same chunks.
 */
export function resolveScopedCancel(rows: unknown, rawScope: unknown): ScopedCancelResult {
  try {
    const scope = parseScope(rawScope);
    if (!scope) return { ok: false, code: 'bad_scope' };
    if (!Array.isArray(rows)) return { ok: false, code: 'bad_rows' };
    const ids = new Set<string>();
    let skipped = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const row: unknown = Object.hasOwn(rows, i) ? rows[i] : undefined;
      const r = row !== null && typeof row === 'object' ? (row as Record<string, unknown>) : {};
      const id = typeof r.executionId === 'string' ? r.executionId.trim().toLowerCase() : '';
      const inScope =
        isExecutionId(id) &&
        text(r.accountId) === scope.accountId &&
        text(r.venue) === scope.venue &&
        (scope.marketId === undefined || text(r.marketId) === scope.marketId) &&
        (scope.leaseId === undefined || text(r.leaseId) === scope.leaseId);
      if (inScope) ids.add(id);
      else skipped += 1;
    }
    const sorted = [...ids].sort();
    const chunks: string[][] = [];
    for (let i = 0; i < sorted.length; i += CANCEL_CHUNK_SIZE) {
      chunks.push(sorted.slice(i, i + CANCEL_CHUNK_SIZE));
    }
    return { ok: true, chunks, matched: sorted.length, skipped };
  } catch {
    return { ok: false, code: 'bad_rows' };
  }
}
