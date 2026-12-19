// Match the reads service's four-digit UTC years, including after timezone conversion.
export function isEpochMs(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= -62_135_596_800_000 &&
    value <= 253_402_300_799_999
  );
}

const ISO_TIME =
  /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.(\d+))?)?([Zz]|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/;

/** Query dates and unzoned times use UTC. Account timestamps must identify an instant. */
export function isoTimeMs(value: string, requireZone: boolean): number | null {
  const match = ISO_TIME.exec(value);
  if (!match || value.startsWith('0000') || (requireZone && !match[3])) return null;
  // Date.parse rolls invalid days such as February 30 into the following month.
  const day = new Date(match[1] + 'T00:00:00Z');
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== match[1]) return null;
  const ms = Date.parse(match[3] || value.length === 10 ? value : value + 'Z');
  if (!isEpochMs(ms)) return null;
  if (ms === 253_402_300_799_999 && /[1-9]/.test(match[2]?.slice(3) ?? '')) return null;
  return ms;
}
