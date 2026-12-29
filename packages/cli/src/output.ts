import { AsyncLocalStorage } from 'node:async_hooks';

const MAX_CELL_WIDTH = 42;
const MAX_COLUMNS = 7;

// Webhook rotation intentionally returns a one-time "secret". Keep that field
// and public token IDs distinct from authentication and signing credentials.
const CREDENTIAL_FIELD =
  /^(?:x?apiKey|apiSecret|(?:api)?passphrase|privateKey(?:Pem)?|signingKey|authorization|accessToken|authToken|bearerToken|refreshToken|sessionToken|clientSecret|password)$/i;

export function isCredentialField(key: string): boolean {
  return CREDENTIAL_FIELD.test(key.replace(/[-_ ]/g, ''));
}

// A CLI invocation can overlap another. Keep the configured secrets local to its formatters.
export const cellRedactor = new AsyncLocalStorage<(text: string) => string>();

function redactValue(key: string, value: unknown): unknown {
  if (isCredentialField(key)) return '[redacted]';
  // The final CLI writer matches whole secrets. A clipped API key would evade it.
  return typeof value === 'string'
    ? value.replace(/(?:pk_|pfy_)(?:live|test)_[a-z0-9_-]+/gi, '[redacted]')
    : value;
}

// Error details have no one-time secret to keep, so they hide more field names than CREDENTIAL_FIELD.
const ERROR_CREDENTIAL_FIELD =
  /(?:secret|secretkey|password|passphrase|apikey|privatekey|signingkey|accesstoken|refreshtoken|authtoken|bearertoken|sessiontoken|idtoken|authorization|cookie|signature|mnemonic|seedphrase|relaycode|linkcode|pairingcode)s?$|^(?:token|jwt|bearer)$/i;
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)([^/?#\s"<>]+)@/gi;
const URL_CREDENTIAL_PARAM =
  /([?&#](?:(?:x[-_])?api[-_]?key|(?:access|refresh|auth|bearer|session|id)[-_]?token|token|(?:api[-_]?|client[-_]?|private[-_]?|signing[-_]?)?secret(?:[-_]?key)?|(?:private|signing)[-_]?key|auth(?:orization)?|key|sig(?:nature)?|pass(?:word|wd|phrase)?|pwd|jwt|bearer|credential|cookie|mnemonic|(?:relay|link|pairing)[-_]?code)=)[^&#\s"<>]+/gi;
const ERROR_CREDENTIAL_TEXT =
  /(?:pk_|pfy_)(?:live|test)_[a-z0-9_-]+|bearer\s+\S+|eyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?/gi;
// SDK parity. The strict left boundary keeps snake_case words such as `risk_limit_exceeded`,
// `task_12345678`, and `ask_price_cents` intact.
const PREFIXED_CREDENTIAL_TOKEN =
  /(?<![A-Za-z0-9_])(?:(?:pfy_|sk_)[A-Za-z0-9_-]{8,}|(?:relay_link_|pfy_relay_)[A-Za-z0-9_-]+)/g;

/** Two field names can redact to the same marker. A numbered suffix (`#2`, `#3`, ...) keeps
 *  every value, where a plain assignment would silently keep only the last one. */
export function distinctKey(name: string, used: Set<string>): string {
  let key = name;
  for (let n = 2; used.has(key); n += 1) key = `${name}#${n}`;
  used.add(key);
  return key;
}

/** Scrubs recognizable credentials from error text. Callers mask the configured secrets first,
 *  so a key such as `pfy_abcdefgh.tail` is replaced whole before a prefix rule can split it. */
export function redactErrorText(text: string): string {
  return text
    .replace(URL_USERINFO, '$1[redacted]@')
    .replace(URL_CREDENTIAL_PARAM, '$1[redacted]')
    .replace(ERROR_CREDENTIAL_TEXT, '[redacted]')
    .replace(PREFIXED_CREDENTIAL_TOKEN, '[REDACTED]');
}

/** Edit only sensitive spans. Reserializing a parsed envelope would round large IDs.
 *  The SDK validates success JSON. The caller validates raw HTTP errors before replay. */
export function redactJson(
  source: string,
  redact: (text: string) => string,
  error: boolean,
): string {
  // Match a complete JSON string (with its colon for a key), bracket, or scalar.
  const tokens = /"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?|[[\]{}]|[^\s,:"[\]{}]+/g;
  let output = '';
  let start = 0;
  let hideValue = false;
  let depth = 0;
  for (const match of source.matchAll(tokens)) {
    const [token, colon] = match;
    const index = match.index;
    if (hideValue) {
      if (depth === 0) output += source.slice(start, index) + '"[redacted]"';
      if (token === '{' || token === '[') depth++;
      if (token === '}' || token === ']') depth--;
      start = index + token.length;
      hideValue = depth > 0;
      continue;
    }
    if (!token.startsWith('"')) continue;
    const quoted = colon ? token.slice(0, -colon.length) : token;
    const text: string = quoted.includes('\\') ? JSON.parse(quoted) : quoted.slice(1, -1);
    if (colon) {
      hideValue =
        isCredentialField(text) ||
        (error && ERROR_CREDENTIAL_FIELD.test(text.replace(/[-_ ]/g, '')));
    }
    const masked = redact(text);
    const safe = error ? redactErrorText(masked) : masked;
    if (text !== safe) {
      output += source.slice(start, index) + JSON.stringify(safe);
      start = index + quoted.length;
    }
  }
  return output + source.slice(start);
}

/** A redacted copy of an error's structured `details`. Undefined when it is absent, not a plain
 *  object, or not serializable, so a bad value cannot replace the error being reported. */
export function errorDetails(error: unknown): Record<string, unknown> | undefined {
  try {
    if (!isRecord(error)) return undefined;
    const { details } = error;
    // The tag, not the prototype, also accepts plain objects from another realm.
    if (Object.prototype.toString.call(details) !== '[object Object]') return undefined;
    const json = JSON.stringify(details, (key, value: unknown) =>
      ERROR_CREDENTIAL_FIELD.test(key.replace(/[-_ ]/g, ''))
        ? '[redacted]'
        : redactValue(key, value),
    );
    const copy: unknown = JSON.parse(json);
    return isRecord(copy) ? copy : undefined;
  } catch {
    return undefined;
  }
}

const WINDOW_HEADERS = [
  'Outcome',
  'Price',
  '1m',
  '5m',
  '15m',
  '1h',
  '6h',
  '24h',
  '7d',
  '30d',
  'Coverage',
];

export function formatHuman(value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every(isMarketRecord)) {
      return value.map((m) => formatMarket(m)).join('\n---\n\n');
    }
    return formatArray(value);
  }
  if (isMarketRecord(value)) {
    return formatMarket(value);
  }
  if (isRecord(value)) {
    const rows = Object.entries(value).map(([key, item]) => [key, text(item, key)]);
    return rows.length === 0
      ? '(empty)\n'
      : rows.map(([key, item]) => `${key}: ${item}`).join('\n') + '\n';
  }
  return `${cell(value)}\n`;
}

function formatDelta(delta: unknown): string {
  if (delta === null || delta === undefined) return '—';
  if (typeof delta === 'number') {
    const sign = delta > 0 ? '+' : '';
    return `${sign}${delta.toFixed(3)}`;
  }
  return String(delta);
}

function formatPrice(price: unknown): string {
  if (price === null || price === undefined) return '—';
  if (typeof price === 'number') return price.toFixed(3);
  return String(price);
}

function formatCoverage(coverage: unknown): string {
  if (isRecord(coverage) && typeof coverage.mechanism === 'string') {
    return coverage.mechanism;
  }
  return '—';
}

export function formatOutcomesTable(outcomes: unknown[]): string {
  if (!Array.isArray(outcomes) || outcomes.length === 0) return '(no outcomes)\n';
  const rows = outcomes.map((item) => {
    if (!isRecord(item)) {
      return [String(item), '—', '—', '—', '—', '—', '—', '—', '—', '—', '—'];
    }
    const label = String(item.label ?? item.outcomeId ?? '—');
    const price = formatPrice(item.price);
    const c1m = formatDelta(item.priceChange1m);
    const c5m = formatDelta(item.priceChange5m);
    const c15m = formatDelta(item.priceChange15m);
    const c1h = formatDelta(item.priceChange1h);
    const c6h = formatDelta(item.priceChange6h);
    const c24h = formatDelta(item.priceChange24h);
    const c7d = formatDelta(item.priceChange7d);
    const c30d = formatDelta(item.priceChange30d);
    const coverage = formatCoverage(item.coverage);
    return [label, price, c1m, c5m, c15m, c1h, c6h, c24h, c7d, c30d, coverage];
  });
  return formatTable(WINDOW_HEADERS, rows);
}

export function formatMarket(market: Record<string, unknown>): string {
  const metaEntries = Object.entries(market).filter(([k]) => k !== 'outcomes');
  const metaLines = metaEntries.map(([k, v]) => `${k}: ${text(v, k)}`).join('\n');
  const outcomesHeader = '\nOutcomes:\n';
  const outcomesTable = Array.isArray(market.outcomes) ? formatOutcomesTable(market.outcomes) : '';
  return metaLines ? `${metaLines}\n${outcomesHeader}${outcomesTable}` : outcomesTable;
}

export function formatTable(headers: string[], rows: unknown[][]): string {
  if (rows.length === 0) return '(no results)\n';
  const body = rows.map((row) => row.map((value, index) => cell(value, headers[index])));
  const widths = headers.map((header, index) => {
    let width = header.length;
    for (let rowIndex = 0; rowIndex < body.length && width < MAX_CELL_WIDTH; rowIndex++) {
      width = Math.max(width, body[rowIndex]?.[index]?.length ?? 0);
    }
    return Math.min(width, MAX_CELL_WIDTH);
  });
  const line = (row: string[]) =>
    row
      .map((item, index) => item.padEnd(widths[index] ?? item.length))
      .join('  ')
      .trimEnd();
  const heading = line(headers);
  const separator = line(widths.map((width) => '-'.repeat(width)));
  return `${heading}\n${separator}\n${body.map(line).join('\n')}\n`;
}

function formatArray(values: unknown[]): string {
  if (values.length === 0) return '(no results)\n';
  if (!values.every(isRecord)) return values.map((value) => cell(value)).join('\n') + '\n';

  const records = values as Record<string, unknown>[];
  const keys = Object.keys(records[0] ?? {}).slice(0, MAX_COLUMNS);
  // Keep partial-cluster admission visible even when the first pair has no marker.
  if (
    records.some(
      (record) => 'marketA' in record && 'marketB' in record && 'servingClass' in record,
    ) &&
    !keys.includes('servingClass')
  ) {
    keys.push('servingClass');
  }
  // 2026-10-19 (cluster volume): Keep status and stored metrics visible after the usual columns.
  if ('clusterId' in records[0]! && 'markets' in records[0]!) {
    for (const key of ['status', 'closedAt', 'volume24hUsd', 'createdAt']) {
      if (key in records[0]! && !keys.includes(key)) keys.push(key);
    }
  }
  if (keys.length === 0) return '(no results)\n';
  return formatTable(
    keys,
    records.map((record) => keys.map((key) => record[key])),
  );
}

/** One full value. `key: value` lines never clip: a webhook `secret` is shown only once. */
function text(input: unknown, key = ''): string {
  const value = redactValue(key, input);
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'object') return JSON.stringify(value, redactValue);
  return String(value);
}

/** One table cell: a scalar is clipped so that columns stay aligned. */
function cell(input: unknown, key = ''): string {
  const full = text(input, key);
  if (typeof input === 'object' || full.length <= MAX_CELL_WIDTH) return full;
  const safe = cellRedactor.getStore()?.(full) ?? full;
  return safe.length <= MAX_CELL_WIDTH ? safe : `${safe.slice(0, MAX_CELL_WIDTH - 1)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMarketRecord(
  value: unknown,
): value is Record<string, unknown> & { outcomes: unknown[] } {
  return (
    isRecord(value) &&
    Array.isArray(value.outcomes) &&
    ('marketId' in value || 'title' in value || 'sourceExchange' in value)
  );
}
