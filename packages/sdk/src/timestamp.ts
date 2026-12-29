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
  /^\d{4}-\d{2}-\d{2}(?:[Tt](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.(\d+))?)?([Zz]|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/;

/** 400 Gregorian years are always 146,097 days, so shifting by them keeps the calendar aligned. */
const MS_PER_400_YEARS = 146_097 * 86_400_000;

function daysInUtcMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** Read two ASCII digits that ISO_TIME has already validated. */
function twoDigits(value: string, at: number): number {
  return value.charCodeAt(at) * 10 + value.charCodeAt(at + 1) - 528;
}

/** Whole milliseconds of a fraction; digits past the third are dropped, never rounded. */
function fractionMs(fraction: string): number {
  // Date.parse misreads leading zeros in fractions over nine digits. Callers already see that
  // result, so ask the engine for it instead of changing it here.
  if (fraction.length > 9) return Date.parse(`1970-01-01T00:00:00.${fraction}Z`);
  return Number(fraction.slice(0, 3).padEnd(3, '0'));
}

/** Query dates and unzoned times use UTC. Account timestamps must identify an instant. */
export function isoTimeMs(value: string, requireZone: boolean): number | null {
  const match = ISO_TIME.exec(value);
  if (!match) return null;
  const fraction = match[1];
  const zone = match[2];
  if (requireZone && !zone) return null;

  const year = twoDigits(value, 0) * 100 + twoDigits(value, 2);
  const month = twoDigits(value, 5);
  const day = twoDigits(value, 8);
  if (year === 0 || month < 1 || month > 12) return null;
  // Date.UTC rolls invalid days such as February 30 into the following month.
  if (day < 1 || day > daysInUtcMonth(year, month)) return null;

  const hasTime = value.length > 10;
  const hour = hasTime ? twoDigits(value, 11) : 0;
  const minute = hasTime ? twoDigits(value, 14) : 0;
  const second = value[16] === ':' ? twoDigits(value, 17) : 0;
  const millis = fraction ? fractionMs(fraction) : 0;
  // Date.UTC reads years 0..99 as 1900..1999, so compute 400 years later and shift back.
  let ms = Date.UTC(year + 400, month - 1, day, hour, minute, second, millis) - MS_PER_400_YEARS;
  if (zone && zone.length > 1) {
    const offsetMs = (twoDigits(zone, 1) * 60 + twoDigits(zone, zone.length - 2)) * 60_000;
    ms += zone[0] === '-' ? offsetMs : -offsetMs;
  }

  if (!isEpochMs(ms)) return null;
  // A nonzero digit past the last millisecond of year 9999 is already outside the range.
  if (ms === 253_402_300_799_999 && fraction && /[1-9]/.test(fraction.slice(3))) return null;
  return ms;
}
