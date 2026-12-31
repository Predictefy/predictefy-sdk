// The automatic preview of an assistant answer, and the number formats that it shares with
// `agents preview-backtest`. It is a separate file because agents-ta1b.ts prints it in every
// assistant answer and agents-ta3.ts imports agents-ta1b.ts, so one file would be a circular import.
import { record, type Fields } from './agents-contract.js';
import { formatHuman, formatTable } from './output.js';

const MAX_DATE_MS = 8_640_000_000_000_000;

// Human output. A missing value prints as "unknown" and never as zero.

export const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
export const percent = (bps: unknown) => (finite(bps) ? `${(bps / 100).toFixed(2)}%` : 'unknown');
export const usd = (micros: unknown) => (finite(micros) ? String(micros / 1_000_000) : 'unknown');
export const count = (value: unknown) => (finite(value) ? String(value) : 'unknown');
export const time = (ms: unknown) =>
  finite(ms) && Math.abs(ms) <= MAX_DATE_MS ? new Date(ms).toISOString() : 'unknown';
export const fields = (value: unknown): Fields => (record(value) ? value : {});

const METRICS: ReadonlyArray<[string, string, (value: unknown) => string]> = [
  ['return', 'returnBps', percent],
  ['net P&L (USD)', 'netPnlMicros', usd],
  ['win rate', 'winRateBps', percent],
  ['max drawdown', 'maxDrawdownBps', percent],
  ['fees (USD)', 'totalFeesMicros', usd],
  ['trades', 'tradeCount', count],
];

/** The two parts of a simulation side by side. `heldOut` is the held-out percent, when known. */
export function metricsTable(inSample: Fields, outOfSample: Fields, heldOut?: unknown): string {
  const share = (value: unknown) => (finite(value) ? ` (${value}%)` : '');
  return formatTable(
    [
      'metric',
      `in-sample${share(finite(heldOut) ? 100 - heldOut : undefined)}`,
      `held-out${share(heldOut)}`,
    ],
    METRICS.map(([label, key, format]) => [label, format(inSample[key]), format(outOfSample[key])]),
  );
}

// The preview that the assistant runs by itself after it drafts a strategy.

/** Every status of an automatic preview. Only `attached` carries results. */
export const AUTO_PREVIEW_STATUSES = [
  'attached',
  'skipped',
  'invalid_draft',
  'budget_exhausted',
  'failed',
] as const;

export interface AutoPreview {
  /** `unknown` stands for a status that this CLI version does not know. */
  status: (typeof AUTO_PREVIEW_STATUSES)[number] | 'unknown';
  reason: string | null;
  /** Null for every status except `attached`. */
  preview: Fields | null;
}

/** Read `reply.autoPreview` of an assistant answer, or undefined when the answer has none. */
export function parseAutoPreview(data: unknown): AutoPreview | undefined {
  const raw = fields(fields(data).reply).autoPreview;
  if (raw === undefined || raw === null) return undefined;
  const { status: sent, reason, preview } = fields(raw);
  const status = AUTO_PREVIEW_STATUSES.find((known) => known === sent) ?? 'unknown';
  return {
    status,
    reason: typeof reason === 'string' && reason.trim() !== '' ? reason : null,
    preview: status === 'attached' && record(preview) ? preview : null,
  };
}

const AUTO_PREVIEW_TEXT: Record<AutoPreview['status'], string> = {
  attached: 'done',
  skipped: 'skipped',
  invalid_draft: 'not run, because the draft is not valid',
  budget_exhausted: 'not run, because this message used up its preview budget',
  failed: 'failed',
  unknown: 'unknown (the server sent a status that this CLI does not know)',
};

/** The automatic preview of an assistant answer, or an empty text when the answer has none. */
export function formatAutoPreview(data: unknown): string {
  const auto = parseAutoPreview(data);
  if (auto === undefined) return '';
  const { status, reason, preview } = auto;
  const head = `\nAutomatic preview: ${AUTO_PREVIEW_TEXT[status]}\n${
    reason === null ? '' : formatHuman({ reason })
  }`;
  if (preview === null) {
    if (status === 'attached') return `${head}WARNING: the server sent no results.\n`;
    return status === 'invalid_draft'
      ? head
      : `${head}Run one yourself: predictefy agents preview-backtest --definition <json-or-file>\n`;
  }
  return (
    head +
    formatHuman({
      previewId: preview.previewId,
      'window (hours)': count(preview.windowHours),
      'held-out part starts': time(preview.splitTsMs),
    }) +
    metricsTable(fields(preview.inSample), fields(preview.outOfSample)) +
    formatHuman({ 'data coverage': percent(preview.coveragePctBps) }) +
    (preview.truncated === false
      ? ''
      : 'WARNING: the results may cover only part of the window.\n') +
    'These are simulated results, not real returns.\n'
  );
}
