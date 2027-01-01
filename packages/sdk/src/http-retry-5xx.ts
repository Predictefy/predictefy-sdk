// http-retry-5xx.ts: transient 5xx classification and RFC 9110 Retry-After date/delay parsing.

export const TRANSIENT_5XX_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);
export const DEFAULT_5XX_RETRY_DELAY_MS = 250; // short bounded wait for transient 502/503/504 retries
export const MAX_5XX_RETRY_DELAY_MS = 2_000; // stay inside tight p99 budgets for 5xx retries

const MONTH_MAP: ReadonlyMap<string, number> = new Map([
  ['jan', 0],
  ['feb', 1],
  ['mar', 2],
  ['apr', 3],
  ['may', 4],
  ['jun', 5],
  ['jul', 6],
  ['aug', 7],
  ['sep', 8],
  ['oct', 9],
  ['nov', 10],
  ['dec', 11],
]);
const WEEKDAY_MAP: ReadonlyMap<string, number> = new Map([
  ['sun', 0],
  ['mon', 1],
  ['tue', 2],
  ['wed', 3],
  ['thu', 4],
  ['fri', 5],
  ['sat', 6],
]);
const WEEKDAY_SHORT = '(?<wd>Mon|Tue|Wed|Thu|Fri|Sat|Sun)';
const WEEKDAY_LONG = '(?<wd>Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)';
const MONTH = '(?<mon>[A-Za-z]{3})';
const TIME = '(?<h>\\d{2}):(?<mi>\\d{2}):(?<s>\\d{2})';
/** The three HTTP-date formats of RFC 9110 section 5.6.7, each with named parts: IMF-fixdate,
 *  obsolete RFC 850 (two-digit year) and asctime (no zone, so GMT is implied). Anything else is
 *  junk: V8's Date.parse reads 'abc 5' as the year 2001, which would mean "retry right now", so
 *  the parts are read here and checked against the calendar instead. */
const HTTP_DATE_FORMATS: readonly RegExp[] = [
  new RegExp(`^${WEEKDAY_SHORT}, (?<day>\\d{2}) ${MONTH} (?<yr>\\d{4}) ${TIME} GMT$`, 'i'),
  new RegExp(`^${WEEKDAY_LONG}, (?<day>\\d{2})-${MONTH}-(?<yr>\\d{2}) ${TIME} GMT$`, 'i'),
  new RegExp(`^${WEEKDAY_SHORT} ${MONTH} (?<day>[ \\d]\\d) ${TIME} (?<yr>\\d{4})$`, 'i'),
];

/** Epoch ms of an HTTP-date, or NaN when it is not one or names an impossible moment.
 *  `now` anchors RFC 850's two-digit year: per RFC 9110 section 5.6.7 a timestamp that appears
 *  more than 50 years ahead means the most recent year in the past with those last two digits. */
export function parseHttpDate(value: string, now: number): number {
  let parts: Record<string, string> | undefined;
  for (const pattern of HTTP_DATE_FORMATS) {
    const match = pattern.exec(value);
    if (match?.groups) {
      parts = match.groups;
      break;
    }
  }
  if (!parts) return NaN;
  const weekday = WEEKDAY_MAP.get((parts['wd'] ?? '').slice(0, 3).toLowerCase()) ?? -1;
  const month = MONTH_MAP.get((parts['mon'] ?? '').toLowerCase()) ?? -1;
  const day = Number(parts['day']);
  const hour = Number(parts['h']);
  const minute = Number(parts['mi']);
  const second = Number(parts['s']);
  if (weekday < 0 || month < 0 || day < 1 || hour > 23 || minute > 59 || second > 60) return NaN;
  const yr = parts['yr'] ?? '';
  let year = Number(yr);
  if (yr.length === 2) {
    const nowDate = new Date(now);
    const currentYear = nowDate.getUTCFullYear();
    year += Math.floor(currentYear / 100) * 100;
    if (year - currentYear > 50) year -= 100;
    else if (currentYear - year >= 50) year += 100;
    const cutoff = Date.UTC(
      currentYear + 50,
      nowDate.getUTCMonth(),
      nowDate.getUTCDate(),
      nowDate.getUTCHours(),
      nowDate.getUTCMinutes(),
      nowDate.getUTCSeconds(),
      nowDate.getUTCMilliseconds(),
    );
    if (Date.UTC(year, month, day, hour, minute, second) > cutoff) year -= 100;
  }
  const probe = new Date(Date.UTC(year, month, day));
  // Date.UTC rolls 31 Feb into March, so a date that does not round-trip never existed.
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month ||
    probe.getUTCDate() !== day ||
    probe.getUTCDay() !== weekday
  ) {
    return NaN;
  }
  // A UTC leap second (60) is only valid at 23:59:60 on the final day of a month.
  if (second === 60) {
    const nextDay = new Date(Date.UTC(year, month, day + 1));
    if (hour !== 23 || minute !== 59 || nextDay.getUTCDate() !== 1) return NaN;
  }
  return Date.UTC(year, month, day, hour, minute, second);
}

/** True for ASCII whitespace bytes accepted when trimming HTTP Retry-After headers. */
export function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

/** True for non-empty strings containing only ASCII decimal digits. */
export function isAsciiDigits(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

/** True when status is one of the transient gateway/availability 5xx responses (502/503/504). */
export function isTransient5xxStatus(status: number): boolean {
  return TRANSIENT_5XX_STATUSES.has(status);
}

/** Parse a Retry-After header for transient 5xx retries with a short bounded fallback.
 *  Honors explicit delta-seconds (including 0) and HTTP-dates, clamped to MAX_5XX_RETRY_DELAY_MS. */
export function parse5xxRetryDelay(header: string | null, now: number = Date.now()): number {
  if (typeof header !== 'string') return DEFAULT_5XX_RETRY_DELAY_MS;
  const trimmed = header.trim();
  if (trimmed.length === 0) return DEFAULT_5XX_RETRY_DELAY_MS;
  if (isAsciiDigits(trimmed)) {
    return Math.min(Math.max(Number(trimmed) * 1000, 0), MAX_5XX_RETRY_DELAY_MS);
  }
  const date = parseHttpDate(trimmed, now);
  if (Number.isFinite(date)) return Math.min(Math.max(date - now, 0), MAX_5XX_RETRY_DELAY_MS);
  return DEFAULT_5XX_RETRY_DELAY_MS;
}
