import { AsyncLocalStorage } from 'node:async_hooks';

const MAX_CELL_WIDTH = 42;
const MAX_COLUMNS = 7;
const EM_DASH = '\u2014';
const ELLIPSIS = '\u2026';
const MIN_CREDENTIAL_KEY_LEN = 6;
const MAX_CREDENTIAL_KEY_LEN = 13;
const KEY_SEPARATOR_RE = /[-_ ]/g;
const INLINE_API_KEY_RE = /(?:pk_|pfy_)(?:live|test)_[a-z0-9_-]+/gi;
const WS_CHAR_RE = /\s/;
const CLUSTER_EXTRA_KEYS: readonly string[] = ['status', 'closedAt', 'volume24hUsd', 'createdAt'];

// Webhook rotation intentionally returns a one-time "secret". Keep that field
// and public token IDs distinct from authentication and signing credentials.
const CREDENTIAL_FIELD =
  /^(?:x?apiKey|apiSecret|(?:api)?passphrase|privateKey(?:Pem)?|signingKey|authorization|accessToken|authToken|bearerToken|refreshToken|sessionToken|clientSecret|password)$/i;

function normalizeKey(key: string): string {
  if (key.indexOf('-') === -1 && key.indexOf('_') === -1 && key.indexOf(' ') === -1) {
    return key;
  }
  return key.replace(KEY_SEPARATOR_RE, '');
}

function isCredentialFieldNormalized(normalized: string): boolean {
  const len = normalized.length;
  if (len < MIN_CREDENTIAL_KEY_LEN || len > MAX_CREDENTIAL_KEY_LEN) return false;
  return CREDENTIAL_FIELD.test(normalized);
}

export function isCredentialField(key: string): boolean {
  if (key.length < MIN_CREDENTIAL_KEY_LEN) return false;
  return isCredentialFieldNormalized(normalizeKey(key));
}

function redactInlineApiKey(value: string): string {
  if (value.length < 9 || value.indexOf('_') === -1) return value;
  return value.replace(INLINE_API_KEY_RE, '[redacted]');
}

// A CLI invocation can overlap another. Keep the configured secrets local to its formatters.
export const cellRedactor = new AsyncLocalStorage<(text: string) => string>();

function redactValue(key: string, value: unknown): unknown {
  if (key.length >= MIN_CREDENTIAL_KEY_LEN && isCredentialField(key)) return '[redacted]';
  // The final CLI writer matches whole secrets. A clipped API key would evade it.
  return typeof value === 'string' ? redactInlineApiKey(value) : value;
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
  let result = text;
  if (result.length >= 6) {
    if (result.indexOf('@') !== -1 && result.indexOf('://') !== -1) {
      result = result.replace(URL_USERINFO, '$1[redacted]@');
    }
    if (result.indexOf('=') !== -1) {
      result = result.replace(URL_CREDENTIAL_PARAM, '$1[redacted]');
    }
    result = result.replace(ERROR_CREDENTIAL_TEXT, '[redacted]');
    if (result.length >= 11 && result.indexOf('_') !== -1) {
      result = result.replace(PREFIXED_CREDENTIAL_TOKEN, '[REDACTED]');
    }
  }
  return result;
}

function isSpaceChar(source: string, index: number): boolean {
  const code = source.charCodeAt(index);
  if (code <= 0x20) {
    return (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x0b ||
      code === 0x0c
    );
  }
  return code >= 0x80 && WS_CHAR_RE.test(source[index] ?? '');
}

function isJsonDelimiter(source: string, index: number): boolean {
  const code = source.charCodeAt(index);
  if (
    code === 44 || // ','
    code === 58 || // ':'
    code === 34 || // '"'
    code === 91 || // '['
    code === 93 || // ']'
    code === 123 || // '{'
    code === 125 // '}'
  ) {
    return true;
  }
  return isSpaceChar(source, index);
}

/** Edit only sensitive spans. Reserializing a parsed envelope would round large IDs.
 *  The SDK validates success JSON. The caller validates raw HTTP errors before replay. */
export function redactJson(
  source: string,
  redact: (text: string) => string,
  error: boolean,
): string {
  const len = source.length;
  let output = '';
  let start = 0;
  let hideValue = false;
  let depth = 0;
  let i = 0;

  while (i < len) {
    if (hideValue) {
      while (i < len) {
        const code = source.charCodeAt(i);
        if (code === 44 || code === 58 || isSpaceChar(source, i)) {
          i += 1;
          continue;
        }
        break;
      }
      if (i >= len) break;

      const tokenStart = i;
      const code = source.charCodeAt(i);
      let tokenEnd: number;

      if (code === 123 || code === 91) {
        if (depth === 0) output += source.slice(start, tokenStart) + '"[redacted]"';
        depth += 1;
        tokenEnd = tokenStart + 1;
      } else if (code === 125 || code === 93) {
        if (depth === 0) output += source.slice(start, tokenStart) + '"[redacted]"';
        depth -= 1;
        tokenEnd = tokenStart + 1;
      } else if (code === 34) {
        let pos = tokenStart + 1;
        while (pos < len) {
          const ch = source.charCodeAt(pos);
          if (ch === 34) break;
          if (ch === 92) {
            pos += 2;
            continue;
          }
          pos += 1;
        }
        if (pos >= len) {
          i = tokenStart + 1;
          continue;
        }
        let after = pos + 1;
        while (after < len && isSpaceChar(source, after)) after += 1;
        tokenEnd = after < len && source.charCodeAt(after) === 58 ? after + 1 : pos + 1;
        if (depth === 0) output += source.slice(start, tokenStart) + '"[redacted]"';
      } else {
        let pos = tokenStart + 1;
        while (pos < len && !isJsonDelimiter(source, pos)) pos += 1;
        tokenEnd = pos;
        if (depth === 0) output += source.slice(start, tokenStart) + '"[redacted]"';
      }

      i = tokenEnd;
      start = tokenEnd;
      hideValue = depth > 0;
      continue;
    }

    const quoteStart = source.indexOf('"', i);
    if (quoteStart === -1) break;

    let pos = quoteStart + 1;
    let hasEscape = false;
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 34) break;
      if (ch === 92) {
        hasEscape = true;
        pos += 2;
        continue;
      }
      pos += 1;
    }
    if (pos >= len) {
      i = quoteStart + 1;
      continue;
    }

    let after = pos + 1;
    while (after < len && isSpaceChar(source, after)) after += 1;
    const isKey = after < len && source.charCodeAt(after) === 58;
    i = isKey ? after + 1 : pos + 1;

    let text: string;
    if (hasEscape) {
      const decoded: unknown = JSON.parse(source.slice(quoteStart, pos + 1));
      text = typeof decoded === 'string' ? decoded : source.slice(quoteStart + 1, pos);
    } else {
      text = source.slice(quoteStart + 1, pos);
    }

    if (isKey) {
      if (text.length >= 3) {
        const normalized = normalizeKey(text);
        hideValue =
          isCredentialFieldNormalized(normalized) ||
          (error && ERROR_CREDENTIAL_FIELD.test(normalized));
      } else {
        hideValue = false;
      }
    }

    const masked = redact(text);
    const safe = error ? redactErrorText(masked) : masked;
    if (text !== safe) {
      output += source.slice(start, quoteStart) + JSON.stringify(safe);
      start = pos + 1;
    }
  }

  return start === 0 ? source : output + source.slice(start);
}

function errorDetailsReplacer(key: string, value: unknown): unknown {
  if (key.length >= 3) {
    const normalized = normalizeKey(key);
    if (ERROR_CREDENTIAL_FIELD.test(normalized) || isCredentialFieldNormalized(normalized)) {
      return '[redacted]';
    }
  }
  return typeof value === 'string' ? redactInlineApiKey(value) : value;
}

/** A redacted copy of an error's structured `details`. Undefined when it is absent, not a plain
 *  object, or not serializable, so a bad value cannot replace the error being reported. */
export function errorDetails(error: unknown): Record<string, unknown> | undefined {
  try {
    if (!isRecord(error)) return undefined;
    const { details } = error;
    // The tag, not the prototype, also accepts plain objects from another realm.
    if (Object.prototype.toString.call(details) !== '[object Object]') return undefined;
    const json = JSON.stringify(details, errorDetailsReplacer);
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
    const lines: string[] = [];
    for (const key in value) {
      if (Object.hasOwn(value, key)) {
        lines.push(`${key}: ${text(value[key], key)}`);
      }
    }
    return lines.length === 0 ? '(empty)\n' : `${lines.join('\n')}\n`;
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
  const meta: string[] = [];
  for (const key in market) {
    if (key !== 'outcomes' && Object.hasOwn(market, key)) {
      meta.push(`${key}: ${text(market[key], key)}`);
    }
  }
  const outcomesTable = Array.isArray(market.outcomes) ? formatOutcomesTable(market.outcomes) : '';
  return meta.length > 0 ? `${meta.join('\n')}\n\nOutcomes:\n${outcomesTable}` : outcomesTable;
}

function formatTableLine(row: readonly string[], widths: readonly number[]): string {
  const len = row.length;
  if (len === 0) return '';
  const colCount = widths.length;
  let out = '';
  for (let col = 0; col < len; col += 1) {
    const item = row[col] ?? '';
    if (col > 0) out += '  ';
    if (col < len - 1) {
      const target = col < colCount ? widths[col]! : item.length;
      out += item.padEnd(target);
    } else {
      out += item;
    }
  }
  return out.trimEnd();
}

function formatTableSeparator(widths: readonly number[]): string {
  let out = '';
  for (let col = 0; col < widths.length; col += 1) {
    if (col > 0) out += '  ';
    out += '-'.repeat(widths[col]!);
  }
  return out.trimEnd();
}

function renderFormattedTable(
  headers: readonly string[],
  widths: readonly number[],
  body: readonly (readonly string[])[],
): string {
  const rowCount = body.length;
  const lines = new Array<string>(rowCount + 2);
  lines[0] = formatTableLine(headers, widths);
  lines[1] = formatTableSeparator(widths);
  for (let r = 0; r < rowCount; r += 1) {
    lines[r + 2] = formatTableLine(body[r]!, widths);
  }
  return `${lines.join('\n')}\n`;
}

export function formatTable(headers: string[], rows: unknown[][]): string {
  const rowCount = rows.length;
  if (rowCount === 0) return '(no results)\n';
  const colCount = headers.length;
  const credentialCols = new Array<boolean>(colCount);
  const widths = new Array<number>(colCount);
  for (let c = 0; c < colCount; c += 1) {
    const header = headers[c]!;
    credentialCols[c] = isCredentialField(header);
    widths[c] = header.length < MAX_CELL_WIDTH ? header.length : MAX_CELL_WIDTH;
  }
  const redactor = cellRedactor.getStore();
  const body = new Array<string[]>(rowCount);
  for (let r = 0; r < rowCount; r += 1) {
    const row = rows[r]!;
    const len = row.length;
    const formatted = new Array<string>(len);
    for (let c = 0; c < len; c += 1) {
      const cellText = formatCell(row[c], c < colCount && credentialCols[c]!, redactor);
      formatted[c] = cellText;
      if (c < colCount) {
        const w = cellText.length;
        if (w > widths[c]!) {
          widths[c] = w < MAX_CELL_WIDTH ? w : MAX_CELL_WIDTH;
        }
      }
    }
    body[r] = formatted;
  }
  return renderFormattedTable(headers, widths, body);
}

function areAllRecords(values: unknown[]): values is Record<string, unknown>[] {
  for (let i = 0; i < values.length; i += 1) {
    if (!isRecord(values[i])) return false;
  }
  return true;
}

function formatArray(values: unknown[]): string {
  if (values.length === 0) return '(no results)\n';
  if (!areAllRecords(values)) {
    const redactor = cellRedactor.getStore();
    const lines = new Array<string>(values.length);
    for (let i = 0; i < values.length; i += 1) {
      lines[i] = formatCell(values[i], false, redactor);
    }
    return `${lines.join('\n')}\n`;
  }

  const first = values[0]!;
  const keys = Object.keys(first).slice(0, MAX_COLUMNS);
  // Keep partial-cluster admission visible even when the first pair has no marker.
  if (
    !keys.includes('servingClass') &&
    values.some((record) => 'marketA' in record && 'marketB' in record && 'servingClass' in record)
  ) {
    keys.push('servingClass');
  }
  // 2026-10-19 (cluster volume): Keep status and stored metrics visible after the usual columns.
  if ('clusterId' in first && 'markets' in first) {
    for (const key of CLUSTER_EXTRA_KEYS) {
      if (key in first && !keys.includes(key)) keys.push(key);
    }
  }
  if (keys.length === 0) return '(no results)\n';

  const colCount = keys.length;
  const credentialCols = new Array<boolean>(colCount);
  const widths = new Array<number>(colCount);
  for (let c = 0; c < colCount; c += 1) {
    const key = keys[c]!;
    credentialCols[c] = isCredentialField(key);
    widths[c] = key.length < MAX_CELL_WIDTH ? key.length : MAX_CELL_WIDTH;
  }
  const redactor = cellRedactor.getStore();
  const rowCount = values.length;
  const body = new Array<string[]>(rowCount);
  for (let r = 0; r < rowCount; r += 1) {
    const record = values[r]!;
    const formatted = new Array<string>(colCount);
    for (let c = 0; c < colCount; c += 1) {
      const cellText = formatCell(record[keys[c]!], credentialCols[c]!, redactor);
      formatted[c] = cellText;
      const w = cellText.length;
      if (w > widths[c]!) {
        widths[c] = w < MAX_CELL_WIDTH ? w : MAX_CELL_WIDTH;
      }
    }
    body[r] = formatted;
  }
  return renderFormattedTable(keys, widths, body);
}

/** One full value. `key: value` lines never clip: a webhook `secret` is shown only once. */
function formatText(input: unknown, isCredential: boolean): string {
  const value = isCredential
    ? '[redacted]'
    : typeof input === 'string'
      ? redactInlineApiKey(input)
      : input;
  if (value === null || value === undefined) return EM_DASH;
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'object') return JSON.stringify(value, redactValue);
  return String(value);
}

function text(input: unknown, key = ''): string {
  return formatText(input, key.length >= MIN_CREDENTIAL_KEY_LEN && isCredentialField(key));
}

/** One table cell: a scalar is clipped so that columns stay aligned. */
function formatCell(
  input: unknown,
  isCredential: boolean,
  redactor: ((text: string) => string) | undefined,
): string {
  const full = formatText(input, isCredential);
  if (typeof input === 'object' || full.length <= MAX_CELL_WIDTH) return full;
  const safe = redactor ? redactor(full) : full;
  return safe.length <= MAX_CELL_WIDTH ? safe : `${safe.slice(0, MAX_CELL_WIDTH - 1)}${ELLIPSIS}`;
}

function cell(input: unknown, key = ''): string {
  return formatCell(
    input,
    key.length >= MIN_CREDENTIAL_KEY_LEN && isCredentialField(key),
    cellRedactor.getStore(),
  );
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
