// agents-ta3.ts: preview backtests of unsaved drafts, and copies of public templates. Both routes use a
// signed-in portal session, so `client` is the portal origin and its authenticated fetch.
import { randomUUID } from 'node:crypto';
import { keyed } from './agents.js';
import type {
  ClonePublicTemplateOptions,
  ClonePublicTemplateResponse,
  PreviewBacktestRequest,
  PreviewBacktestResponse,
} from './agents-api-types.js';
import type { AgentsAssistantClientOptions } from './agents-assistant.js';
import type { AgentStrategyDetail } from './agents-types.js';
import {
  bool,
  count,
  dictionary,
  hash,
  int,
  list,
  nullable,
  oneOf,
  record,
  refuse,
  revision,
  safeJson,
  str,
  text,
  type Guard,
  type Parsed,
} from './agents-v2-validation.js';
import { NetworkError } from './errors.js';
import { HttpClient, type BareBodyClassifier } from './http.js';

const AGENTS_BASE = '/api/platform/v1/agents';

type Fields = Record<string, Guard<unknown>>;

/** Checks the known fields and allows others, so a new server field does not break an older SDK. */
function fields<R extends Fields, O extends Fields = Record<never, never>>(
  required: R,
  optional?: O,
): Guard<{ [K in keyof R]: Parsed<R[K]> } & { [K in keyof O]?: Parsed<O[K]> }> {
  return (v): v is { [K in keyof R]: Parsed<R[K]> } & { [K in keyof O]?: Parsed<O[K]> } =>
    record(v) &&
    Object.entries(required).every(([key, test]) => Object.hasOwn(v, key) && test(v[key])) &&
    Object.entries(optional ?? {}).every(([key, test]) => v[key] === undefined || test(v[key]));
}

const signed = int();
const fill = fields(
  {
    fillId: text,
    tsMs: count,
    venue: text,
    marketId: text,
    outcomeId: text,
    side: oneOf('buy', 'sell'),
    priceMicros: count,
    sizeMicros: count,
    feeMicros: count,
    realizedPnlMicros: nullable(signed),
  },
  { feeEvidence: oneOf('verified', 'estimated'), liquidity: oneOf('maker', 'taker') },
);
const metrics = {
  netPnlMicros: signed,
  returnBps: nullable(signed),
  winRateBps: nullable(int(0, 10_000)),
  maxDrawdownBps: nullable(count),
  totalFeesMicros: count,
  tradeCount: count,
};
const split = fields(metrics, { sampleFills: list(fill) });
const summary = fields(metrics, {
  schemaVersion: count,
  definitionHash: text,
  engineVersion: text,
  window: fields({ startMs: count, endMs: count }),
  oosPct: count,
  initialCashMicros: count,
  truncationReason: nullable(text),
  marksCarried: bool,
});
const previewResponse: Guard<PreviewBacktestResponse> = fields({
  previewId: text,
  oosMode: oneOf('continuous'),
  splitTsMs: count,
  processedThroughTsMs: nullable(count),
  truncated: bool,
  warmupTruncated: bool,
  coveragePctBps: int(0, 10_000),
  gapCount: count,
  denialCounts: dictionary(count),
  resultHash: hash,
  summary,
  inSample: split,
  outOfSample: split,
  equityCurve: list(fields({ tsMs: count, equityMicros: signed })),
  sampleFills: list(fill),
});

// Only the parts that a caller needs to open the copy. The other fields pass through as sent.
const strategy = (v: unknown): v is AgentStrategyDetail =>
  record(v) && text(v.id) && record(v.head) && record(v.head.definition);
const cloneResponse: Guard<ClonePublicTemplateResponse> = fields({
  strategy,
  editableDraft: fields({
    callerAccountId: text,
    name: str,
    description: str,
    definitionHash: text,
    currentDraft: fields({ definition: record }, { templateSlug: text }),
    provenance: fields({
      clonedFromSlug: nullable(text),
      clonedFromRevision: revision,
      sourceKind: oneOf('public_template', 'shared_snapshot'),
    }),
  }),
});

// The portal wraps responses in { ok: true, data }.
const portalEnvelope: BareBodyClassifier = (body, status) => {
  if (status === 503) return 'unavailable';
  return record(body) && body.ok === true && record(body.data) ? 'ok' : 'invalid';
};

async function post<T>(
  client: AgentsAssistantClientOptions,
  path: string,
  body: object,
  test: Guard<T>,
  headers?: Record<string, string>,
): Promise<T> {
  const http = new HttpClient({ baseUrl: client.baseUrl, fetchFn: client.fetch });
  const response = await http.request<{ data: unknown }>('POST', AGENTS_BASE + path, {
    headers,
    body,
    bareBody: portalEnvelope,
  });
  const { data } = response.data;
  if (!test(data)) {
    throw new NetworkError({
      status: 0,
      code: 'INVALID_RESPONSE',
      message: `Invalid response from ${path}`,
      retryable: false,
    });
  }
  return data;
}

function checkRange(value: unknown, name: string, min: number, max: number): void {
  if (value !== undefined && !int(min, max)(value)) {
    refuse(`previewBacktest: ${name} must be an integer from ${min} to ${max}`);
  }
}

/** Backtest an unsaved draft on recent history. Nothing is saved, and no order is placed. */
export async function previewBacktest(
  client: AgentsAssistantClientOptions,
  req: PreviewBacktestRequest,
): Promise<PreviewBacktestResponse> {
  if (!record(req)) refuse('previewBacktest: the request must be an object');
  const { definition, windowHours, oosPct, oosMode } = req;
  if (!record(definition) || !safeJson(definition)) {
    refuse('previewBacktest: definition must be a plain JSON object');
  }
  checkRange(windowHours, 'windowHours', 1, 168);
  checkRange(oosPct, 'oosPct', 10, 50);
  if (oosMode !== undefined && oosMode !== 'continuous') {
    refuse('previewBacktest: oosMode must be "continuous"');
  }
  // JSON drops an undefined field, so the server applies its own default.
  const body = { definition, windowHours, oosPct, oosMode };
  return post(client, '/preview-backtest', body, previewResponse);
}

function slugSegment(slug: unknown): string {
  if (
    !text(slug) ||
    slug.trim() !== slug ||
    /^\.{1,2}$|[/\\\p{Cc}\p{Cs}]|%(?:25|2e|2f|5c|[01][a-f0-9]|7f)/iu.test(slug)
  ) {
    refuse(
      'clonePublicTemplate: slug must be one non-empty, unpadded path segment',
      'INVALID_PATH_SEGMENT',
    );
  }
  return encodeURIComponent(slug);
}

/**
 * Copy a public template into a private strategy of the caller. Each call without an `idempotencyKey`
 * gets a new key, so pass your own key and reuse it when you retry. Otherwise a retry can make a
 * second copy.
 */
export async function clonePublicTemplate(
  client: AgentsAssistantClientOptions,
  slug: string,
  options: ClonePublicTemplateOptions = {},
): Promise<ClonePublicTemplateResponse> {
  const path = `/public/templates/${slugSegment(slug)}/clone`;
  // A separate name, because the check would turn the typed options into unknown values.
  const given: unknown = options;
  if (!record(given)) refuse('clonePublicTemplate: options must be an object');
  const { idempotencyKey = randomUUID(), name } = options;
  if (name !== undefined && !str(name)) refuse('clonePublicTemplate: name must be a string');
  const { headers } = keyed({ idempotencyKey }, 'clonePublicTemplate');
  return post(client, path, { name }, cloneResponse, headers);
}
