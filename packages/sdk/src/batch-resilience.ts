// batch-resilience.ts: pure boundary validation helpers for SDK batch market lookups.
import { NetworkError, ValidationError } from './errors.js';
import type { SuccessEnvelope } from './http.js';

/** Maximum market ids accepted in one GET /api/{exchange}/fetchMarkets?ids= request. */
export const MAX_FETCH_MARKETS_IDS = 80;

/** Validate and trim fetchMarkets batch ids before sending a request, without mutating input. */
export function normalizeBatchMarketIds(ids: unknown): string[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new ValidationError({
      status: 400,
      code: 'INVALID_QUERY_PARAM',
      message: 'query parameter ids must be a non-empty array of market id strings',
      retryable: false,
    });
  }
  if (ids.length > MAX_FETCH_MARKETS_IDS) {
    throw new ValidationError({
      status: 400,
      code: 'INVALID_QUERY_PARAM',
      message: `query parameter ids exceeds the ${MAX_FETCH_MARKETS_IDS}-item limit`,
      retryable: false,
    });
  }
  const normalized: string[] = [];
  for (let i = 0; i < ids.length; i += 1) {
    if (!(i in ids)) {
      throw new ValidationError({
        status: 400,
        code: 'INVALID_QUERY_PARAM',
        message: 'query parameter ids must not contain sparse holes',
        retryable: false,
      });
    }
    const raw: unknown = ids[i];
    if (typeof raw !== 'string') {
      throw new ValidationError({
        status: 400,
        code: 'INVALID_QUERY_PARAM',
        message: 'query parameter ids must contain only non-empty strings',
        retryable: false,
      });
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      throw new ValidationError({
        status: 400,
        code: 'INVALID_QUERY_PARAM',
        message: 'query parameter ids must not contain blank items',
        retryable: false,
      });
    }
    if (trimmed.includes(',')) {
      throw new ValidationError({
        status: 400,
        code: 'INVALID_QUERY_PARAM',
        message: 'query parameter ids must not contain commas',
        retryable: false,
      });
    }
    normalized.push(trimmed);
  }
  return normalized;
}

/** Return a shallow query copy with validated batch ids when query.ids is defined. */
export function withNormalizedBatchIds<T extends { ids?: unknown }>(
  query: T | undefined,
): T | undefined {
  if (query === undefined || query.ids === undefined) return query;
  return { ...query, ids: normalizeBatchMarketIds(query.ids) };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate a single-object success envelope (plain object data, optional plain object meta). */
export function unwrapObjectEnvelope<T>(env: SuccessEnvelope<T>, label: string): T {
  if (!isPlainRecord(env.data)) {
    throw new NetworkError({
      status: 200,
      code: 'INVALID_RESPONSE',
      message: `unexpected ${label} response body from API`,
      retryable: false,
    });
  }
  if (env.meta !== undefined && !isPlainRecord(env.meta)) {
    throw new NetworkError({
      status: 200,
      code: 'INVALID_RESPONSE',
      message: `unexpected ${label} response meta from API`,
      retryable: false,
    });
  }
  return env.data;
}
