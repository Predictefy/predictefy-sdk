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

export function stringField(raw: Record<string, unknown>, key: string): string | null {
  const value = raw[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Parse venue fields documented as decimal strings or JSON numbers. */
export function decimalField(raw: Record<string, unknown>, key: string): number | null {
  const value = raw[key];
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Kalshi legacy integer money fields are cents. Fixed-point dollar fields use decimalField. */
export function centsField(raw: Record<string, unknown>, key: string): number | null {
  const value = raw[key];
  return typeof value === 'number' && Number.isInteger(value) ? value / 100 : null;
}

export function lowerStringField(raw: Record<string, unknown>, key: string): string | null {
  return stringField(raw, key)?.toLowerCase() ?? null;
}
