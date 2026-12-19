import { isoTimeMs } from '../timestamp.js';

/** Narrow unknown venue JSON without assuming optional fields exist. */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Return only object entries from an evidenced response array. */
export function recordArray(raw: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const value = raw[key];
  return Array.isArray(value)
    ? value.flatMap((entry) => {
        const record = asRecord(entry);
        return record ? [record] : [];
      })
    : [];
}

/** A non-blank string, kept verbatim. A whitespace-only id names nothing, so it reads as absent. */
export function stringField(raw: Record<string, unknown>, key: string): string | null {
  const value = raw[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/** #12/#18: a plain base-10 decimal with optional sign and exponent. Number() alone also reads
 *  '0x10' as 16 and '0b1' or '0o7' as binary or octal, which no venue documents for money. */
export const DECIMAL_TEXT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Parse venue fields documented as decimal strings or JSON numbers. */
export function decimalField(raw: Record<string, unknown>, key: string): number | null {
  const value = raw[key];
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !DECIMAL_TEXT_RE.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Kalshi legacy integer money fields are cents. Fixed-point dollar fields use decimalField. */
export function centsField(raw: Record<string, unknown>, key: string): number | null {
  const value = raw[key];
  return typeof value === 'number' && Number.isSafeInteger(value) ? value / 100 : null;
}

export function lowerStringField(raw: Record<string, unknown>, key: string): string | null {
  return stringField(raw, key)?.toLowerCase() ?? null;
}

export function timestampField(raw: Record<string, unknown>, key: string): string | null {
  const value = raw[key];
  return typeof value === 'string' && isoTimeMs(value, true) !== null ? value : null;
}

export function identifier(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) return value;
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null;
}

export function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
