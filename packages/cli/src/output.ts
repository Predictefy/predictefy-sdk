const MAX_CELL_WIDTH = 42;
const MAX_COLUMNS = 7;

// Webhook rotation intentionally returns a one-time "secret". Keep that field
// and public token IDs distinct from authentication and signing credentials.
const CREDENTIAL_FIELD =
  /^(?:apiKey|apiSecret|privateKey|signingKey|authorization|accessToken|refreshToken|password)$/i;

function redactValue(key: string, value: unknown): unknown {
  if (CREDENTIAL_FIELD.test(key.replace(/[-_ ]/g, ''))) return '[redacted]';
  // The final CLI writer matches whole secrets. A clipped API key would evade it.
  return typeof value === 'string'
    ? value.replace(/(?:pk_|pfy_)(?:live|test)_[a-z0-9_-]+/gi, '[redacted]')
    : value;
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
  return `${full.slice(0, MAX_CELL_WIDTH - 1)}…`;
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
