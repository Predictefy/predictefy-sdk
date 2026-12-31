// server.ts — the guardrailed Predictefy MCP server. A thin client over the HOSTED
// reads API via @predictefy/sdk — it never touches Postgres.
//
// The original launch-plan D2 surface (13 read/data tools) lives in this file. The REST-parity
// families added since live in intel-tools / sports-tools / data-tools / platform-tools, and the execution
// surface in trade-tools; every one of them reuses the SAME rails declared here (time budget,
// typed-error mapping, key redaction, list clamps, response byte budget). Tools that mutate are
// annotated as mutating — never hidden behind a read-only hint (CLAUDE.md hard rules 7/8/9).
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  DEFAULT_BASE_URL,
  Predictefy,
  PredictefyError,
  filterMarkets,
  type ExchangeClient,
  type MarketFilterCriteria,
  type MarketSort,
  type PageOf,
  type TradePage,
} from '@predictefy/sdk';
import { PRODUCT_VENUES, VENUES, assertVenue } from './venues.js';
import {
  DEFAULT_TIMEOUT_MS,
  MAX_LIST_LIMIT,
  MAX_OHLCV_LIMIT,
  MAX_RESPONSE_BYTES,
  abortableSleep,
  capPayload,
  clampLimit,
  clampOffset,
  fetchPageWithinBudget,
  redactSecret,
  refetchSignal,
  runWithToolDeadline,
  withTimeout,
  type PageResult,
} from './guardrails.js';
import { createHttpExecClient, type ExecClient } from './exec-client.js';
import { registerTradeTools } from './trade-tools.js';
import { createLocalSigning, redactingRun } from './local-signer.js';
import { secretRedactor, secretValues, venueCredentialEnv } from './venue-credentials.js';
import { parseBaseUrl } from './remote-env.js';
import { registerIntelTools } from './intel-tools.js';
import { registerSportsTools } from './sports-tools.js';
import { registerPmScannerTools } from './pm-scanner-tools.js';
import { registerPmScannerPhase3Tools } from './pm-scanner-phase3-tools.js';
import {
  CLOSE_DATE_ECHO_RULES,
  closeDateFilterSchema,
  registerDataTools,
  incentivesSchema,
  incentivesFilter,
  REWARDS_MARKET_DESCRIPTION,
} from './data-tools.js';
import {
  registerPlatformTools,
  tradingEnvPresence,
  type TradingEnvPresence,
} from './platform-tools.js';
import { registerPaperTools } from './paper-tools.js';
import type { AgentToolDeps } from './agents-contract.js';
import { registerAgentsTools } from './agents-tools.js';
import {
  assertModesCompatible,
  describeMode,
  parseCliArgs,
  parseReadOnlyEnv,
} from './read-only-mode.js';
import {
  DEFAULT_API_MAX_OFFSET,
  LOCAL_FILTER_SENTENCE,
  NO_CURSOR_SENTENCE,
  PAGE_CURSOR_SENTENCE,
  TOP_CURSOR_SENTENCE,
  capCompleteSet,
  cursorArg,
  eventsPayload,
  guardToolSchemas,
  marketSortValues,
  offsetArg,
  rejectUnsupported,
  restrictToolRegistrations,
} from './tool-shared.js';
import {
  assertMoversListCompatible,
  canPrefilterPriceChange24hOnMovers,
  detectPageGenerationMismatch,
  extractPageGeneration,
  formatToolError,
  type PageGenerationIdentity,
} from './screening-semantics.js';

/** Read from package.json so the handshake can never drift from the published version. */
export const VERSION = (createRequire(import.meta.url)('../package.json') as { version: string })
  .version;

/** Names this server on every request it makes to Predictefy (reads through the SDK, the
 *  trader reads beside it, and the exec client), so the API can count adoption by client. */
const USER_AGENT = `predictefy-mcp/${VERSION}`;

/** Canonical isolated execution origin, used only when trade tools are explicitly enabled.
 *  It remains separate from the reads API (hard rule 7). */
export const DEFAULT_EXEC_BASE_URL = 'https://exec.predictefy.com';

export interface PredictefyMcpOptions {
  /** API key for the hosted API. Falls back to PREDICTEFY_API_KEY. */
  apiKey?: string;
  /** Hosted API origin. Falls back to PREDICTEFY_API_URL, then production. */
  baseUrl?: string;
  /** Injectable fetch (tests). */
  fetch?: typeof fetch;
  /** Per-tool-call time budget in ms (default 15s). A hung upstream surfaces a
   *  clean MCP error, never a hang. */
  timeoutMs?: number;
  /** 2026-10-09 (round 8): the API's direct-offset cap (its maximum offset setting), which event resume
   *  offsets stay within. Falls back to PREDICTEFY_API_MAX_OFFSET, then 10,000. An integer in
   *  [1000, 1000000]; any other value refuses to start. */
  apiMaxOffset?: number;
  /** 2026-09-14 launch hardening: trade tools default off. Explicit true enables them;
   *  otherwise MCP_ENABLE_TRADE=true/1 can opt in when this option is omitted. */
  enableTrade?: boolean;
  /** 2026-12-15 (P1-2): opt-in read-only mode. True registers the 49 read tools plus agent
   *  reads and preview only if portal is supplied. When omitted, MCP_READ_ONLY=true/1 can opt in.
   *  Read-only mode with trade mode enabled refuses to start (read-only-mode.ts). */
  readOnly?: boolean;
  /** Signed-in Portal transport for unsaved backtests and draft clones. Set portal.readOnly
   *  to disable all agent writes. Server read-only mode always takes precedence. */
  portal?: Pick<AgentToolDeps, 'request' | 'secrets'> & { readOnly?: boolean };
  /** 2026-12-15 (P2 #129 hosted remote): optional registration filter. A tool whose name it
   *  rejects is never registered. The hosted remote server uses it for its fixed allowlist
   *  (remote-tools.ts). Omitted, every tool of the selected mode registers as before. */
  toolFilter?: (name: string) => boolean;
  /** Base URL of the ISOLATED execution service (MCP_EXEC_BASE_URL) — a SEPARATE origin from
   *  the reads API. Used by exec_prepare/exec_submit; exec_quote is a pure read and needs
   *  only the reads API. Defaults to the canonical hosted origin DEFAULT_EXEC_BASE_URL only while
   *  the reads origin is hosted; a custom baseUrl gets no default. The legacy
   *  retired Railway execution origin was deleted 2026-08-28; use https://exec.predictefy.com.
   *  Validated fail-closed (well-formed http(s), never cloud-metadata). */
  execBaseUrl?: string;
  /** Optional operator host allowlist for execBaseUrl (MCP_EXEC_ALLOWED_HOSTS). Unset = any
   *  well-formed, non-metadata http(s) host. */
  execAllowedHosts?: string[];
  /** Injectable execution-service client (tests). Overrides execBaseUrl when provided. */
  execClient?: ExecClient;
  /** Board #94: opt-in local signing key (PREDICTEFY_EVM_PRIVATE_KEY); trade tools only. */
  evmPrivateKey?: string;
  /** PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD> entries sent with that venue's submits, refreshes and
   *  credentialed account reads. Trade tools only; never a tool argument. */
  venueCredentialEnv?: Record<string, string>;
  /** Which trading variables are set, for trade_doctor: names and a boolean, never values.
   *  Ignored when evmPrivateKey or venueCredentialEnv is supplied: those are reported instead. */
  tradingEnv?: TradingEnvPresence;
}

/** Build options from the documented env vars (the `predictefy-mcp` bin path).
 *  A malformed timeout is ignored — the 15s default applies, never a broken boot. */
export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): PredictefyMcpOptions {
  const options: PredictefyMcpOptions = {};
  if (env.PREDICTEFY_API_KEY !== undefined) options.apiKey = env.PREDICTEFY_API_KEY;
  if (env.PREDICTEFY_API_URL !== undefined) options.baseUrl = env.PREDICTEFY_API_URL;
  const timeoutMs = Number(env.PREDICTEFY_MCP_TIMEOUT_MS);
  if (env.PREDICTEFY_MCP_TIMEOUT_MS !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    options.timeoutMs = timeoutMs;
  }
  // 2026-10-09 (round 8): Number() as the API reads its maximum offset setting, so one string means one cap
  // on both sides; createMcpServer validates it and refuses to start on a bad value.
  if (env.PREDICTEFY_API_MAX_OFFSET !== undefined) {
    options.apiMaxOffset = Number(env.PREDICTEFY_API_MAX_OFFSET);
  }
  // 2026-09-14: unknown or unset values must not opt an agent into trading.
  options.enableTrade = env.MCP_ENABLE_TRADE === 'true' || env.MCP_ENABLE_TRADE === '1';
  // 2026-12-15 (P1-2): strict parse; an unrecognized value throws so the server refuses to start.
  if (env.MCP_READ_ONLY !== undefined) options.readOnly = parseReadOnlyEnv(env.MCP_READ_ONLY);
  if (env.MCP_EXEC_BASE_URL !== undefined) options.execBaseUrl = env.MCP_EXEC_BASE_URL;
  // Optional operator host allowlist (comma-separated). Unset = any well-formed non-metadata host.
  if (env.MCP_EXEC_ALLOWED_HOSTS !== undefined) {
    const rawHosts = env.MCP_EXEC_ALLOWED_HOSTS;
    const hosts: string[] = [];
    let start = 0;
    while (start <= rawHosts.length) {
      const comma = rawHosts.indexOf(',', start);
      const end = comma === -1 ? rawHosts.length : comma;
      const item = rawHosts.slice(start, end).trim().toLowerCase();
      if (item.length > 0) hosts.push(item);
      if (comma === -1) break;
      start = comma + 1;
    }
    if (hosts.length > 0) options.execAllowedHosts = hosts;
  }
  if (options.enableTrade) {
    // Board #94: local signing needs BOTH the trade opt-in and a non-empty key in this env.
    const evmPrivateKey = env.PREDICTEFY_EVM_PRIVATE_KEY?.trim();
    if (evmPrivateKey) options.evmPrivateKey = evmPrivateKey;
    // MCP-07: venue credentials need only the trade opt-in, because an externally signed submit, a
    // refresh and an account read use them too, and no tool accepts them as an argument.
    const venueCreds = venueCredentialEnv(env);
    for (const key in venueCreds) {
      if (Object.hasOwn(venueCreds, key)) {
        options.venueCredentialEnv = venueCreds;
        break;
      }
    }
  }
  options.tradingEnv = tradingEnvPresence(env);
  return options;
}

/** 2026-12-15 (P1-2): the `predictefy-mcp` bin's options: the env vars plus the CLI argv.
 *  --read-only can only turn read-only mode on; it never turns an env opt-in off. */
export function cliOptions(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): PredictefyMcpOptions {
  const options = optionsFromEnv(env);
  if (parseCliArgs(argv).readOnly) options.readOnly = true;
  return options;
}

/** 2026-10-09 (round 8): validate the API's direct-offset cap by the API's own rule (reads
 *  config.ts, its maximum offset setting). The error never echoes the value. */
function resolveApiMaxOffset(value: number | string | undefined): number {
  if (value === undefined) return DEFAULT_API_MAX_OFFSET;
  const cap = Number(value);
  if (!Number.isInteger(cap) || cap < 1_000 || cap > 1_000_000) {
    throw new Error('PREDICTEFY_API_MAX_OFFSET must be an integer in [1000, 1000000]');
  }
  return cap;
}

/** The longest delay setTimeout holds. A larger one fires after 1 ms and times out every call. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Every tool is read/data-only — annotated so hosts can trust the surface. */
const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true, // answers come from the hosted API
};

const VENUE_LIST = PRODUCT_VENUES.join(', ');
const DEFAULT_BASE_URL_HREF = new URL(DEFAULT_BASE_URL).href;
const URL_CREDENTIALS_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/\s@"'`<>]+)@/gi;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const RETRYABLE_TRADER_STATUSES = new Set([425, 429, 502, 503, 504]);
const LIST_VENUES_PAYLOAD = capPayload(
  PRODUCT_VENUES.map((venue) => ({ venue, ...VENUES[venue] })),
);
const IDENTITY_REDACT = (text: string): string => text;

/** 2026-10-29: the page walk's three rails, fixed by the
 *  authority's rev 2 ruling. The first of 10 pages, 1,000 rows or 8,000 ms ends the scan. */
const LOCAL_FILTER_SCAN_CAP = { maxPages: 10, maxRows: 1_000, maxElapsedMs: 8_000 } as const;

/** Upstream rows asked of each walk page: ten full pages reach the row cap exactly. */
const WALK_PAGE_SIZE = MAX_LIST_LIMIT;

/** 2026-10-29: the walk's de-duplication key. Unified rows name
 *  their venue in sourceExchange; a venue-prefixed or fixture row may carry venue instead. */
function marketIdentityKey(row: unknown): string | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const record = row as { marketId?: unknown; sourceExchange?: unknown; venue?: unknown };
  if (typeof record.marketId !== 'string') return undefined;
  const venue =
    typeof record.sourceExchange === 'string'
      ? record.sourceExchange
      : typeof record.venue === 'string'
        ? record.venue
        : '';
  return `${venue}:${record.marketId}`;
}

// Shared input fields (zod v4 raw shapes — the SDK validates args against them).
const venueRequired = z.string().describe(`Venue id. One of: ${VENUE_LIST}.`);
const venueOptional = z
  .string()
  .optional()
  .describe(`Venue id (omit to search ALL venues). One of: ${VENUE_LIST}.`);
const listLimit = z
  .number()
  .optional()
  .describe(`Max rows to return (server-side cap: ${MAX_LIST_LIMIT}).`);
const statusFilter = z
  .enum(['active', 'inactive', 'closed', 'resolved', 'all'])
  .optional()
  .describe('Market status filter (default: active).');
const traderWindow = z
  .enum(['day', 'week', 'month', 'all'])
  .optional()
  .describe('Ranking/feed time window (default: all).');
const DEFAULT_OFFSET_ARG = offsetArg(DEFAULT_API_MAX_OFFSET);

const priceFilterArg = z
  .object({
    outcome: z.enum(['yes', 'no', 'up', 'down']).describe('Which outcome side to measure.'),
    min: z.number().optional().describe('Minimum absolute probability delta (0..1).'),
    max: z.number().optional().describe('Maximum absolute probability delta (0..1).'),
  })
  .optional();

const MARKET_SCREENING_SCHEMA_BEFORE_VENUE = {
  ...closeDateFilterSchema,
  // 2026-10-19 (terminal catalog): Market-only read controls beside the close bounds.
  undated: z
    .enum(['exclude', 'include', 'only'])
    .optional()
    .describe(
      'exclude (default) drops undated markets under a close bound; include keeps them; ' +
        'only returns undated markets and rejects close bounds.',
    ),
  ids: z
    .string()
    .optional()
    .describe(
      'Comma-separated venue-prefixed market ids, at most 80; the response keeps the ' +
        'requested order and meta.count reports the returned match count.',
    ),
  updatedAfter: z
    .string()
    .optional()
    .describe(
      'Exclusive lower bound on the row write time; requires an ISO timestamp with seconds ' +
        'and a timezone.',
    ),
};

const MARKET_SCREENING_SCHEMA_AFTER_VENUE_BEFORE_OFFSET = {
  query: z.string().optional().describe('Full-text search over market titles.'),
  category: z.string().optional().describe('Category filter.'),
  categories: z.string().optional().describe('Comma-separated canonical category slugs.'),
  tags: z.string().optional().describe('Comma-separated canonical tag slugs.'),
  status: statusFilter,
  sort: z
    .enum(marketSortValues)
    .optional()
    .describe('Ordering; updatedAt walks row write time ascending and requires lexical search.'),
  searchIn: z.enum(['title', 'description', 'both']).optional().describe('Field search target.'),
  searchMode: z.enum(['lexical', 'semantic', 'hybrid']).optional().describe('Search mode.'),
  // 2026-10-29: REST-supported filters this tool used to drop.
  searchMatch: z
    .enum(['word', 'prefix'])
    .optional()
    .describe(
      'word matches whole tokens; prefix matches token prefixes and requires ' +
        'searchMode=lexical and searchIn=title or absent.',
    ),
  sortDir: z
    .enum(['asc', 'desc'])
    .optional()
    .describe(
      'Lexical catalog sort direction; unresolved filters cannot resume a cursor walk ' +
        'under a changed direction.',
    ),
  excludeCategories: z
    .string()
    .optional()
    .describe('Comma-separated canonical category slugs to drop.'),
  excludeTags: z.string().optional().describe('Comma-separated canonical tag slugs to drop.'),
  venues: z
    .string()
    .optional()
    .describe(
      'Comma-separated served venues; a concrete exchange path accepts only itself, so ' +
        'use the all-venues router for more than one.',
    ),
  marketId: z
    .string()
    .optional()
    .describe('Venue raw id, or canonical {venue}:{marketId} when its venue matches.'),
  slug: z.string().optional().describe('Market slug filter.'),
  eventId: z.string().optional().describe('Keep markets that belong to this event id.'),
  rewardsOnly: z
    .boolean()
    .optional()
    .describe('true keeps only markets whose venue currently pays liquidity rewards.'),
  incentives: incentivesSchema,
  volume24hMin: z
    .number()
    .optional()
    .describe('Inclusive minimum native 24-hour volume; unavailable volume does not match.'),
  // 2026-10-31: maximum bounds, mirrored from the minimums beside them.
  volume24hMax: z
    .number()
    .optional()
    .describe('Inclusive maximum native 24-hour volume; unavailable volume does not match.'),
  liquidityMin: z
    .number()
    .optional()
    .describe('Inclusive minimum native liquidity; unavailable liquidity does not match.'),
  liquidityMax: z
    .number()
    .optional()
    .describe('Inclusive maximum native liquidity; unavailable liquidity does not match.'),
  priceMin: z
    .number()
    .optional()
    .describe('Inclusive minimum stored yes price before the live overlay (0..1).'),
  priceMax: z
    .number()
    .optional()
    .describe(
      'Inclusive maximum stored yes price before the live overlay (0..1); must be at least priceMin.',
    ),
  priceChange24hMin: z
    .number()
    .optional()
    .describe(
      'Inclusive signed minimum representative 24-hour probability delta (-1..1); ' +
        'requires the open-market movers index.',
    ),
  limit: listLimit,
};

const MARKET_SCREENING_SCHEMA_AFTER_OFFSET = {
  price: priceFilterArg.describe('Filter by outcome price (0..1).'),
  priceChange1m: priceFilterArg.describe(
    'Filter by outcome probability delta over past 1m (order-book tape).',
  ),
  priceChange5m: priceFilterArg.describe(
    'Filter by outcome probability delta over past 5m (order-book tape).',
  ),
  priceChange15m: priceFilterArg.describe(
    'Filter by outcome probability delta over past 15m (order-book tape).',
  ),
  priceChange1h: priceFilterArg.describe(
    'Filter by outcome probability delta over past 1h (candle history).',
  ),
  priceChange6h: priceFilterArg.describe(
    'Filter by outcome probability delta over past 6h (candle history).',
  ),
  priceChange24h: priceFilterArg.describe(
    'Filter by outcome probability delta over past 24h (candle history). Always verified ' +
      'locally on the requested outcome; with outcome=yes, no max, and movers-compatible ' +
      'filters it also pre-filters with priceChange24hMin on the API movers list.',
  ),
  priceChange7d: priceFilterArg.describe(
    'Filter by outcome probability delta over past 7d (candle/official history).',
  ),
  priceChange30d: priceFilterArg.describe(
    'Filter by outcome probability delta over past 30d (candle/official history).',
  ),
};

const DEFAULT_MARKET_SCREENING_SCHEMA = {
  ...MARKET_SCREENING_SCHEMA_BEFORE_VENUE,
  venue: venueOptional,
  ...MARKET_SCREENING_SCHEMA_AFTER_VENUE_BEFORE_OFFSET,
  offset: DEFAULT_OFFSET_ARG,
  ...MARKET_SCREENING_SCHEMA_AFTER_OFFSET,
};

const GET_MARKET_FIELDS = {
  marketId: z.string().optional().describe('Venue market id.'),
  slug: z.string().optional().describe('Market slug (alternative to marketId).'),
  // 2026-10-29: mode selectors the route already supports.
  detailProfile: z
    .enum(['polymarket-native-catalog-v1'])
    .optional()
    .describe(
      'Opt-in Polymarket native-catalog detail profile; the server must acknowledge it ' +
        'in meta.detailProfile or the call fails.',
    ),
  nativeLookupKind: z
    .enum(['tokenId', 'conditionId'])
    .optional()
    .describe('Native Polymarket identity kind; requires detailProfile and nativeLookupValue.'),
  nativeLookupValue: z
    .string()
    .optional()
    .describe('Native Polymarket token id or condition id; requires nativeLookupKind.'),
};

const GET_EVENTS_FIELDS_AFTER_VENUE = {
  query: z.string().optional().describe('Full-text search over event titles.'),
  // 2026-10-29: the route documents q as an alias for query.
  q: z.string().optional().describe('Alias for query; query takes precedence when both are sent.'),
  category: z.string().optional().describe('Category filter.'),
  categories: z.string().optional().describe('Comma-separated canonical category slugs.'),
  tags: z.string().optional().describe('Comma-separated canonical tag slugs.'),
  excludeCategories: z
    .string()
    .optional()
    .describe('Comma-separated canonical category slugs to drop.'),
  excludeTags: z.string().optional().describe('Comma-separated canonical tag slugs to drop.'),
  series: z.string().optional().describe('Series filter.'),
  venues: z
    .string()
    .optional()
    .describe('Comma-separated served venues; use the all-venues router for more than one.'),
  undated: z
    .enum(['exclude', 'include', 'only'])
    .optional()
    .describe('Market close-date mode applied to member markets before grouping.'),
  status: statusFilter,
  sort: z
    .enum(['volume', 'totalVolume', 'newest', 'liquidity', 'closeDate'])
    .optional()
    .describe(
      'Ordering; volume ranks the summed native 24-hour member volume, totalVolume the ' +
        'all-USD lifetime sum over members with a known value (unknown members are ' +
        'skipped, null only when no member is known), where the deployment enables ' +
        'event aggregates.',
    ),
  sortDir: z.enum(['asc', 'desc']).optional().describe('Event sort direction.'),
  // 2026-10-31: event aggregate controls.
  volume24hMin: z
    .number()
    .optional()
    .describe(
      'Inclusive lower bound on the known-member native event 24h sum; unknown members ' +
        'are skipped, so a partial event can match, and an event with no known member ' +
        'never matches. Enabled per deployment.',
    ),
  volume24hMax: z
    .number()
    .optional()
    .describe(
      'Inclusive upper bound on the complete native event 24h volume; it needs every ' +
        'member value, so an event with any unknown member never matches. Enabled per ' +
        'deployment by event aggregates.',
    ),
  eventAggregates: z
    .boolean()
    .optional()
    .describe(
      'Attach aggregates to each event without another marker. Honored only where the ' +
        'deployment enables event aggregates; ignored elsewhere.',
    ),
  marketsLimit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('Child markets per event, 1 to 100; the server default is 20.'),
  // 2026-10-29: declared only to refuse them loudly.
  searchProfile: z
    .enum(['event-keyword-full-v1'])
    .optional()
    .describe('Refused: the bounded event keyword profile is not exposed by this server.'),
  topicProfile: z
    .enum(['event-native-topic-v1'])
    .optional()
    .describe('Refused: the bounded native-topic profile is not exposed by this server.'),
  topic: z
    .enum(['iran', 'geopolitics'])
    .optional()
    .describe('Refused: native topics require topicProfile, which this server does not expose.'),
  searchMatch: z
    .enum(['word'])
    .optional()
    .describe('Refused: profile-only matching control, not exposed on the plain event list.'),
  searchMode: z
    .enum(['lexical'])
    .optional()
    .describe('Refused: profile-only search mode, not exposed on the plain event list.'),
  limit: listLimit,
};

const GET_EVENT_FIELDS = {
  eventId: z.string().optional().describe('Venue event id.'),
  slug: z.string().optional().describe('Event slug (alternative to eventId).'),
  // 2026-10-29: the route's opt-in native detail profile.
  detailProfile: z
    .enum(['polymarket-native-catalog-v1'])
    .optional()
    .describe(
      'Opt-in Polymarket native-catalog detail profile; the server must acknowledge it ' +
        'in meta.detailProfile or the call fails.',
    ),
};

const GET_ORDERBOOK_FIELDS = {
  outcomeId: z.string().describe('Unified outcome id (from market.outcomes[].outcomeId).'),
  // 2026-10-29: the archive selectors the route supports.
  at: z
    .string()
    .optional()
    .describe('Latest persisted snapshot at or before this ISO timestamp; exclusive with since.'),
  since: z
    .string()
    .optional()
    .describe('First persisted snapshot at or after this ISO timestamp; enables a range.'),
  until: z.string().optional().describe('Inclusive end of the snapshot range; requires since.'),
  side: z
    .enum(['bids', 'asks'])
    .optional()
    .describe('Keep only this book side; requires at or since/until.'),
  marketId: z
    .string()
    .optional()
    .describe(
      'Market that lists the outcome; needed when outcomeId is only an index inside one ' +
        'market. Requires at or since/until.',
    ),
  limit: listLimit,
};

const GET_OHLCV_FIELDS = {
  outcomeId: z.string().describe('Unified outcome id the candle series belongs to.'),
  marketId: z.string().optional().describe('Optional narrowing to one market.'),
  start: z.string().optional().describe('Range start (ISO timestamp).'),
  end: z.string().optional().describe('Range end (ISO timestamp).'),
  limit: z
    .number()
    .optional()
    .describe(`Max candles to return (server-side cap: ${MAX_OHLCV_LIMIT}).`),
};

const GET_TRADES_FIELDS = {
  outcomeId: z.string().describe('Unified outcome id.'),
  // 2026-10-29: the tape's own time window.
  start: z
    .string()
    .optional()
    .describe('ISO timestamp, epoch ms, or Date lower bound on the recent tape.'),
  end: z
    .string()
    .optional()
    .describe('ISO timestamp, epoch ms, or Date upper bound on the recent tape.'),
  marketId: z
    .string()
    .optional()
    .describe('Market that lists the outcome, when the outcome id is ambiguous.'),
  limit: listLimit,
  cursor: z
    .string()
    .optional()
    .describe('Archive cursor from the prior page. Repeat the same start and end.'),
};

const GET_MARKET_TRADERS_FIELDS = {
  marketId: z.string().describe('Venue market id.'),
  limit: listLimit,
  cursor: z.string().optional().describe('Opaque keyset cursor from the prior page.'),
};

const GET_MARKET_HOLDERS_FIELDS = {
  marketId: z.string().describe('Venue market id.'),
  limit: listLimit,
};

const GET_LEADERBOARD_FIELDS = {
  by: z.enum(['profit', 'volume', 'score']).describe('Leaderboard ranking metric.'),
  window: traderWindow,
  limit: listLimit,
};

const GET_WALLET_PROFILE_FIELDS = {
  address: z.string().describe('Venue wallet address or trader account identifier.'),
};

const GET_SMART_MONEY_FIELDS = {
  minScore: z
    .number()
    .int()
    .min(0)
    .max(100)
    .optional()
    .describe(
      'Minimum trade score (integer from 0 to 100); filters trade score, not wallet score.',
    ),
  market: z.string().optional().describe('Market id filter.'),
  wallet: z.string().optional().describe('Wallet address filter.'),
  category: z.string().optional().describe('Trader category filter, such as whale.'),
  // 2026-10-29: declared only to refuse it loudly.
  tags: z
    .string()
    .optional()
    .describe(
      'Refused: /v1/traders/smart-money has no tag filter. Use category, or narrow with market.',
    ),
  window: traderWindow,
  limit: listLimit,
  cursor: z.string().optional().describe('Opaque keyset cursor from the prior page.'),
};

interface TraderEnvelope<T> {
  success: true;
  data: T;
  meta?: unknown;
  page?: unknown;
  nextCursor?: string;
}

/** Wrap fetch so each request honors BOTH the ambient tool/refetch signal and the caller's
 *  own init.signal: whichever fires first aborts it. The old `ambient ?? caller` dropped the
 *  caller's signal whenever a tool call was active. */
export function withAmbientSignal(
  baseFetch: typeof fetch,
  ambientSignal: () => AbortSignal | undefined,
): typeof fetch {
  return (input, init) => {
    const ambient = ambientSignal();
    const caller = init?.signal ?? undefined;
    // AbortSignal.any is built in since Node 20.3; the same signal twice needs no composite.
    const signal =
      ambient && caller && ambient !== caller
        ? AbortSignal.any([ambient, caller])
        : (ambient ?? caller ?? null);
    return baseFetch(input, { ...init, signal });
  };
}

/** True when the reads URL is the hosted API. Parsing makes host case and a default port irrelevant,
 *  while any other path, query, hash, credential, port or origin still counts as custom. */
function isHostedReadsUrl(readsUrl: string): boolean {
  try {
    return new URL(readsUrl).href === DEFAULT_BASE_URL_HREF;
  } catch {
    return false;
  }
}

/** Redact embedded URL userinfo credentials (e.g. https://user:pass@host) while keeping host/path. */
export function redactUrlCredentials(text: string): string {
  if (!text.includes('@') || !text.includes('://')) return text;
  return text.replace(URL_CREDENTIALS_RE, '$1[redacted]@');
}

/** Format a CLI startup failure for stderr without leaking API keys, private keys, venue
 *  credentials, Bearer tokens, or URL credentials. */
export function formatStartupError(err: unknown, env: NodeJS.ProcessEnv = {}): string {
  const formatted = redactUrlCredentials(formatToolError(err));
  const secrets: string[] = [];
  const apiKey = env.PREDICTEFY_API_KEY?.trim();
  if (apiKey) secrets.push(apiKey);
  const evmKey = env.PREDICTEFY_EVM_PRIVATE_KEY?.trim();
  if (evmKey) secrets.push(evmKey);
  for (const value of secretValues(venueCredentialEnv(env))) {
    if (value.length > 0) secrets.push(value);
  }
  if (secrets.length === 0) return formatted;
  return secretRedactor(secrets)(formatted);
}

/** Bounded UTF-8 JSON reader for traderGet, preventing unbounded response buffering. */
const MAX_TRADER_RESPONSE_BYTES = 1024 * 1024;

async function readBoundedJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    let bytes = 0;
    let firstChunk: Uint8Array | undefined;
    let decoder: typeof UTF8_DECODER | undefined;
    let text = '';
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        if (decoder !== undefined) return JSON.parse(text + decoder.decode());
        if (firstChunk !== undefined) return JSON.parse(UTF8_DECODER.decode(firstChunk));
        return undefined;
      }
      bytes += value.byteLength;
      if (bytes > MAX_TRADER_RESPONSE_BYTES) break;
      if (firstChunk === undefined && decoder === undefined) {
        firstChunk = value;
      } else {
        if (decoder === undefined) {
          decoder = new TextDecoder('utf-8', { fatal: true });
          text = decoder.decode(firstChunk, { stream: true });
          firstChunk = undefined;
        }
        text += decoder.decode(value, { stream: true });
      }
    }
    cancel();
  } catch {
    cancel();
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  return undefined;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    // Exact Unicode General_Category=Control (\p{Cc}): C0 (0x00..0x1F), DEL (0x7F), C1 (0x80..0x9F).
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function isTrimmed(value: string): boolean {
  const len = value.length;
  if (len === 0) return true;
  const first = value.charCodeAt(0);
  const last = value.charCodeAt(len - 1);
  if (first > 0x20 && first < 0x7f && last > 0x20 && last < 0x7f) return true;
  return value === value.trim();
}

/** One id in a trader route. encodeURIComponent keeps `.` and `..`, so the URL parser would send the
 *  Bearer key to a sibling route, and an empty id would hit a list route. The SDK applies the same
 *  rule to its own paths, but traderGet does not go through the SDK. */
function traderPathId(value: string, field: string): string {
  if (
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    !isTrimmed(value) ||
    hasControlChar(value)
  ) {
    throw new PredictefyError({
      status: 400,
      code: 'INVALID_PATH_SEGMENT',
      message: `${field} must not be blank, padded, a dot segment (. or ..) or hold a control character`,
      retryable: false,
    });
  }
  return encodeURIComponent(value);
}

export function createMcpServer(options: PredictefyMcpOptions = {}): McpServer {
  // Trimmed because fetch trims the header: an untrimmed copy would not match the key that an
  // upstream error echoes, so redaction would miss it.
  const apiKey = (options.apiKey ?? process.env.PREDICTEFY_API_KEY)?.trim();
  // DEFAULT_BASE_URL is canonical; the retired Railway reads host (deleted 2026-08-28)
  // remains a valid explicit override through baseUrl or PREDICTEFY_API_URL.
  // A blank value means unset. Any other bad value refuses to start: this address gets the API key.
  const readsBaseUrl = parseBaseUrl(
    (options.baseUrl ?? process.env.PREDICTEFY_API_URL)?.trim() || undefined,
  );
  // setTimeout turns NaN, 0 and negatives into 1 ms, which would time out every call.
  const requestedTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeoutMs = Math.min(
    requestedTimeoutMs > 0 ? requestedTimeoutMs : DEFAULT_TIMEOUT_MS,
    MAX_TIMER_MS,
  );
  const apiMaxOffset = resolveApiMaxOffset(
    options.apiMaxOffset ?? process.env.PREDICTEFY_API_MAX_OFFSET,
  );
  // 2026-09-14 launch hardening: trade and collateral-artifact tools are opt-in.
  const enableTrade =
    options.enableTrade === undefined
      ? process.env.MCP_ENABLE_TRADE === 'true' || process.env.MCP_ENABLE_TRADE === '1'
      : options.enableTrade === true;
  // 2026-12-15 (P1-2): resolved the same way as enableTrade, then checked before any tool
  // registers, so a conflicting configuration never boots a partial server.
  const readOnly =
    options.readOnly === undefined
      ? parseReadOnlyEnv(process.env.MCP_READ_ONLY)
      : options.readOnly === true;
  assertModesCompatible({ readOnly, enableTrade });
  // Signing material and venue credentials must also be removed from diagnostics on read tools.
  let localSigning: ReturnType<typeof createLocalSigning> | undefined;
  if (enableTrade && options.evmPrivateKey) {
    try {
      localSigning = createLocalSigning(options.evmPrivateKey, options.venueCredentialEnv);
    } catch (err) {
      const redactInit = secretRedactor([
        options.evmPrivateKey,
        ...secretValues(options.venueCredentialEnv),
      ]);
      throw new Error(redactInit(redactUrlCredentials(formatToolError(err))));
    }
  }
  const configuredSecretValues = enableTrade ? secretValues(options.venueCredentialEnv) : [];
  const redactConfigured =
    localSigning?.redact ??
    (configuredSecretValues.length > 0 ? secretRedactor(configuredSecretValues) : IDENTITY_REDACT);
  const redactApiKey = apiKey ? secretRedactor([apiKey]) : IDENTITY_REDACT;
  // Ambient abort signal for the ACTIVE tool call (AsyncLocalStorage flows
  // through the SDK's awaits): a timed-out call must tear down its in-flight
  // fetch and any pending 429 retry sleep, never leave work running behind an
  // already-returned response. The SDK's public surface stays untouched — the
  // signal rides the fetch/sleep hooks the client already accepts.
  const toolSignal = new AsyncLocalStorage<AbortSignal>();
  // 2026-10-29: a refetch carries its own abort bound. The transport
  // honors whichever signal fires first, the tool deadline or the refetch bound.
  const requestSignal = (): AbortSignal | undefined => {
    const tool = toolSignal.getStore();
    const refetch = refetchSignal();
    if (refetch === undefined) return tool;
    return tool === undefined ? refetch : AbortSignal.any([tool, refetch]);
  };
  const baseFetch = options.fetch ?? fetch;
  const signalFetch = withAmbientSignal(baseFetch, requestSignal);
  const api = new Predictefy({
    apiKey,
    baseUrl: readsBaseUrl,
    // The trade tools use their own validated execution client, so this one never gets an origin.
    execBaseUrl: null,
    fetch: signalFetch,
    sleep: (ms) => abortableSleep(ms, requestSignal()),
    userAgent: USER_AGENT,
  });

  const server = new McpServer({
    name: 'predictefy',
    title: `Predictefy ${describeMode({ readOnly, enableTrade })}`,
    version: VERSION,
  });
  const sanitizeError = (err: unknown): string => {
    let text = redactUrlCredentials(formatToolError(err));
    if (apiKey) text = redactApiKey(redactSecret(text, apiKey));
    return redactConfigured(text);
  };
  // 2026-10-29: the class guard lives here, before any tool
  // registers. A write must never run after silently discarding an instruction.
  guardToolSchemas(server, sanitizeError);
  // 2026-12-15 (P2 #129 hosted remote): applied before any tool registers, so a filtered tool
  // never exists on this server.
  if (options.toolFilter) restrictToolRegistrations(server, options.toolFilter);

  /** Resolve a REQUIRED venue arg (venue-scoped verbs — no router). */
  function venueClient(venue: string): ExchangeClient {
    assertVenue(venue);
    return api.exchange(venue);
  }

  /** Resolve an OPTIONAL venue arg: validate when given, else the all-venues router. */
  function exchangeFor(venue: string | undefined) {
    return venue === undefined ? api.exchange('router') : venueClient(venue);
  }

  /** Run one tool call under the shared rails: time budget, typed error mapping,
   *  and key redaction (the SDK redacts too — this covers OUR error paths). */
  async function run(work: () => Promise<string>): Promise<CallToolResult> {
    const controller = new AbortController();
    // 2026-10-29: the helper reads this deadline to bound a refetch.
    const deadline = Date.now() + timeoutMs;
    try {
      const text = await withTimeout(
        toolSignal.run(controller.signal, () => runWithToolDeadline(deadline, () => work())),
        timeoutMs,
        controller,
      );
      return { content: [{ type: 'text', text }] };
    } catch (err) {
      // MCP has no response headers, so keep typed error metadata in the visible error text.
      const text = sanitizeError(err);
      return { isError: true, content: [{ type: 'text', text }] };
    }
  }

  /** 2026-10-29: normalize a list page to the budget helper.
   *  Key order matches the old serializer, so a fitting page stays byte-identical.
   *  2026-10-29: TradePage joins the accepted shapes because its
   *  TradePageMeta types archive coverage as { from, to } | null. The meta is copied
   *  unchanged; only the parameter type widened. */
  function listPageResult<T>(page: PageOf<T> | TradePage): PageResult {
    // Plain record so `data` stays LAST in insertion order (byte-identical output).
    const result: Record<string, unknown> = {};
    if (page.meta !== undefined) result.meta = page.meta;
    if (page.page !== undefined) result.page = page.page;
    result.data = [...page];
    return result as PageResult;
  }

  /** A trades page. The archive nests its cursor in `meta`, so lift it to the top-level `nextCursor`:
   *  the budget helper withholds that key when it drops rows, but it never edits `meta`. */
  function tradePageResult(page: TradePage): PageResult {
    const { nextCursor } = page;
    if (nextCursor === undefined) return listPageResult(page);
    const { data, ...envelope } = listPageResult(page);
    const { nextCursor: _nested, ...meta } = page.meta ?? {};
    return { ...envelope, ...(page.meta === undefined ? {} : { meta }), nextCursor, data };
  }

  /** 2026-10-29: serialize a list page without skipping rows. The
   *  fetch form is the ONLY form, so no caller can fall back to the cursor-keeping serializer.
   *  PR 2497 widens the fetch result to `PageOf<T> | TradePage`. */
  function listPayload<T>(
    fetchPage: (limit: number) => Promise<PageOf<T> | TradePage>,
    requestedLimit: number,
    tool: string,
  ): Promise<string> {
    return fetchPageWithinBudget(
      async (limit) => listPageResult(await fetchPage(limit)),
      requestedLimit,
      (result) => JSON.stringify(result),
      MAX_RESPONSE_BYTES,
      tool,
    );
  }

  const traderHeaders: Record<string, string> = {
    accept: 'application/json',
    'user-agent': USER_AGENT,
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };

  /** GET the trader routes until the parallel SDK verbs land. The response and
   *  error envelopes match the SDK funnel used by every existing tool. */
  async function traderGet<T>(
    path: string,
    query?: Record<string, string | number | undefined>,
  ): Promise<TraderEnvelope<T>> {
    let suffix = '';
    if (query !== undefined) {
      let search: URLSearchParams | undefined;
      for (const key in query) {
        if (!Object.hasOwn(query, key)) continue;
        const value = query[key];
        if (value === undefined) continue;
        if (search === undefined) search = new URLSearchParams();
        search.set(key, String(value));
      }
      if (search !== undefined) suffix = `?${search.toString()}`;
    }

    let response: Response;
    try {
      response = await signalFetch(`${readsBaseUrl}${path}${suffix}`, {
        method: 'GET',
        headers: { ...traderHeaders },
        redirect: 'error',
      });
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new PredictefyError({
        status: 0,
        code: 'NETWORK_ERROR',
        message: `request failed: ${cause}`,
        retryable: true,
      });
    }

    const body = await readBoundedJson(response, requestSignal());
    const envelope = body as
      | {
          success?: unknown;
          data?: unknown;
          meta?: unknown;
          page?: unknown;
          nextCursor?: unknown;
          error?: {
            code?: unknown;
            message?: unknown;
            retryable?: unknown;
            reason?: unknown;
            requestId?: unknown;
            exchange?: unknown;
          };
        }
      | undefined;
    if (response.ok && envelope?.success === true) return envelope as TraderEnvelope<T>;

    const detail = envelope?.error;
    const error = new PredictefyError({
      status: response.status,
      code: typeof detail?.code === 'string' ? detail.code : `HTTP_${response.status}`,
      message:
        typeof detail?.message === 'string'
          ? detail.message
          : response.ok
            ? 'unexpected response body from API'
            : response.status === 425
              ? 'HTTP 425 Too Early: the venue is paused or close-only (maintenance window). Retry after the window.'
              : `HTTP ${response.status}`,
      retryable:
        typeof detail?.retryable === 'boolean'
          ? detail.retryable
          : RETRYABLE_TRADER_STATUSES.has(response.status),
      requestId: typeof detail?.requestId === 'string' ? detail.requestId : null,
      exchange: typeof detail?.exchange === 'string' ? detail.exchange : null,
    });
    if (typeof detail?.reason === 'string') {
      const trimmedReason = detail.reason.trim();
      if (trimmedReason !== '') {
        (error as PredictefyError & { reason?: string }).reason = trimmedReason;
      }
    }
    throw error;
  }

  /** 2026-10-29: normalize a paged trader envelope.
   *  Key order matches the old serializer, so a fitting page stays byte-identical. */
  function traderPageResult(envelope: TraderEnvelope<unknown[]>): PageResult {
    if (!Array.isArray(envelope.data)) {
      throw new PredictefyError({
        status: 502,
        code: 'INVALID_RESPONSE',
        message: 'trader list data is not an array; refusing a fabricated empty list',
        retryable: false,
      });
    }
    const result: Record<string, unknown> = {};
    if (envelope.meta !== undefined) result.meta = envelope.meta;
    if (envelope.page !== undefined) result.page = envelope.page;
    if (envelope.nextCursor !== undefined) result.nextCursor = envelope.nextCursor;
    result.data = envelope.data;
    return result as PageResult;
  }

  /** Serialize one already-fetched trader envelope (also the single-object profile read). */
  function traderPayload<T>(envelope: TraderEnvelope<T>): string;
  /** Serialize a paged trader list without skipping rows: refetch at the largest fitted limit. */
  function traderPayload(
    fetchPage: (limit: number) => Promise<TraderEnvelope<unknown[]>>,
    requestedLimit: number,
    tool: string,
  ): Promise<string>;
  function traderPayload(
    envelopeOrFetch:
      | TraderEnvelope<unknown>
      | ((limit: number) => Promise<TraderEnvelope<unknown[]>>),
    requestedLimit?: number,
    tool?: string,
  ): string | Promise<string> {
    if (typeof envelopeOrFetch === 'function') {
      if (requestedLimit === undefined || tool === undefined) {
        throw new Error('traderPayload: the fetch form needs a requested limit and a tool name');
      }
      return fetchPageWithinBudget(
        async (limit) => traderPageResult(await envelopeOrFetch(limit)),
        requestedLimit,
        (result) => JSON.stringify(result),
        MAX_RESPONSE_BYTES,
        tool,
      );
    }
    const extra: Record<string, unknown> = {};
    if (envelopeOrFetch.meta !== undefined) extra.meta = envelopeOrFetch.meta;
    if (envelopeOrFetch.page !== undefined) extra.page = envelopeOrFetch.page;
    if (envelopeOrFetch.nextCursor !== undefined) extra.nextCursor = envelopeOrFetch.nextCursor;
    return capPayload(envelopeOrFetch.data, extra);
  }

  server.registerTool(
    'list_venues',
    {
      title: 'List venues',
      // The count comes from the SAME array the payload maps, so the description can never
      // again claim a number this deployment does not serve.
      description:
        `List the ${PRODUCT_VENUES.length} prediction-market venues this deployment serves, ` +
        'with per-venue capability notes (order-book tier, public trades tape availability). ' +
        'Some venues are data-only: read the notes before assuming a trading route exists. ' +
        'A venue that is implemented but dark is not served here, so it is absent from this ' +
        'list and any call naming it answers EXCHANGE_NOT_AVAILABLE.',
      annotations: READ_ONLY,
    },
    async () => run(async () => LIST_VENUES_PAYLOAD),
  );

  const customOffsetArg =
    apiMaxOffset === DEFAULT_API_MAX_OFFSET ? DEFAULT_OFFSET_ARG : offsetArg(apiMaxOffset);
  const marketScreeningSchema =
    apiMaxOffset === DEFAULT_API_MAX_OFFSET
      ? DEFAULT_MARKET_SCREENING_SCHEMA
      : {
          ...MARKET_SCREENING_SCHEMA_BEFORE_VENUE,
          venue: venueOptional,
          ...MARKET_SCREENING_SCHEMA_AFTER_VENUE_BEFORE_OFFSET,
          offset: customOffsetArg,
          ...MARKET_SCREENING_SCHEMA_AFTER_OFFSET,
        };

  const runMarketScreen = async (
    args: {
      closeAfter?: string;
      closeBefore?: string;
      undated?: 'exclude' | 'include' | 'only';
      ids?: string;
      updatedAfter?: string;
      venue?: string;
      query?: string;
      category?: string;
      categories?: string;
      tags?: string;
      status?: 'active' | 'inactive' | 'closed' | 'resolved' | 'all';
      sort?: MarketSort;
      searchIn?: 'title' | 'description' | 'both';
      searchMode?: 'lexical' | 'semantic' | 'hybrid';
      // 2026-10-29: REST-supported filters this tool used to drop.
      searchMatch?: 'word' | 'prefix';
      sortDir?: 'asc' | 'desc';
      excludeCategories?: string;
      excludeTags?: string;
      venues?: string;
      marketId?: string;
      slug?: string;
      eventId?: string;
      rewardsOnly?: boolean;
      incentives?: string;
      volume24hMin?: number;
      // 2026-10-31: maximum bounds, forwarded beside the minimums.
      volume24hMax?: number;
      liquidityMin?: number;
      liquidityMax?: number;
      priceMin?: number;
      priceMax?: number;
      priceChange24hMin?: number;
      limit?: number;
      offset?: number;
      price?: { outcome: 'yes' | 'no' | 'up' | 'down'; min?: number; max?: number };
      priceChange1m?: { outcome: 'yes' | 'no' | 'up' | 'down'; min?: number; max?: number };
      priceChange5m?: { outcome: 'yes' | 'no' | 'up' | 'down'; min?: number; max?: number };
      priceChange15m?: { outcome: 'yes' | 'no' | 'up' | 'down'; min?: number; max?: number };
      priceChange1h?: { outcome: 'yes' | 'no' | 'up' | 'down'; min?: number; max?: number };
      priceChange6h?: { outcome: 'yes' | 'no' | 'up' | 'down'; min?: number; max?: number };
      priceChange24h?: { outcome: 'yes' | 'no' | 'up' | 'down'; min?: number; max?: number };
      priceChange7d?: { outcome: 'yes' | 'no' | 'up' | 'down'; min?: number; max?: number };
      priceChange30d?: { outcome: 'yes' | 'no' | 'up' | 'down'; min?: number; max?: number };
    },
    tool: 'search_markets' | 'screen_markets',
  ) => {
    const exchange = exchangeFor(args.venue);
    assertMoversListCompatible(args, tool);
    // 2026-10-19 (terminal catalog): An ids batch defaults to one row per id on the server,
    // so an omitted limit stays omitted instead of falling back to the 20-row page default.
    const ids = args.ids?.split(',');
    const limit =
      args.limit === undefined && ids !== undefined
        ? undefined
        : clampLimit(args.limit, MAX_LIST_LIMIT, 20);
    // Forward priceMin/priceMax for stored YES price (binary yes_price on the server).
    // Server-side priceChange24hMin uses selectRepresentativeOutcome, which picks the
    // highest-priced leg on non-binary (>2 outcome) markets, so it may only act as a
    // movers-compatible pre-filter and NEVER substitutes for local criteria.priceChange24h.
    const yesPrice = args.price?.outcome === 'yes' ? args.price : undefined;
    const yesChange24h = canPrefilterPriceChange24hOnMovers(args) ? args.priceChange24h : undefined;
    // A caller may send both forms; both are inclusive bounds, so the tighter one applies.
    const tighterMin = (first?: number, second?: number): number | undefined =>
      first === undefined ? second : second === undefined ? first : Math.max(first, second);
    const tighterMax = (first?: number, second?: number): number | undefined =>
      first === undefined ? second : second === undefined ? first : Math.min(first, second);
    const priceMin = tighterMin(args.priceMin, yesPrice?.min);
    const priceMax = tighterMax(args.priceMax, yesPrice?.max);
    const priceChange24hMin = tighterMin(args.priceChange24hMin, yesChange24h?.min);
    // 2026-10-29: one request builder, so a budget refetch is
    // identical to the first call except for `limit`. The walk moves the offset per page.
    // Pre-split CSV filters and incentives once so multi-page walks and refetches do not redo them.
    const offset = clampOffset(args.offset, apiMaxOffset);
    const categories = args.categories?.split(',');
    const tags = args.tags?.split(',');
    const excludeCategories = args.excludeCategories?.split(',');
    const excludeTags = args.excludeTags?.split(',');
    const venues = args.venues?.split(',');
    const incentives = incentivesFilter(args.incentives);
    const fetchMarketsFor = (pageLimit: number | undefined, pageOffset = offset) =>
      exchange.fetchMarkets({
        closeAfter: args.closeAfter,
        closeBefore: args.closeBefore,
        // 2026-10-19 (terminal catalog): ids is one comma-separated value, not repeated keys.
        undated: args.undated,
        ids,
        updatedAfter: args.updatedAfter,
        query: args.query,
        category: args.category,
        categories,
        tags,
        status: args.status,
        sort: args.sort,
        searchIn: args.searchIn,
        searchMode: args.searchMode,
        // 2026-10-29: 5a filters, forwarded unchanged.
        searchMatch: args.searchMatch,
        sortDir: args.sortDir,
        excludeCategories,
        excludeTags,
        venues,
        marketId: args.marketId,
        slug: args.slug,
        eventId: args.eventId,
        rewardsOnly: args.rewardsOnly,
        incentives,
        volume24hMin: args.volume24hMin,
        // 2026-10-31: the REST maximum bounds are forwarded unchanged too.
        volume24hMax: args.volume24hMax,
        liquidityMin: args.liquidityMin,
        liquidityMax: args.liquidityMax,
        priceMin,
        priceMax,
        priceChange24hMin,
        limit: pageLimit,
        offset: pageOffset,
      });
    // 2026-10-16: the bounds the server cannot express run LOCALLY over rows the walk fetches.
    // The hosted POST /api/router/filterMarkets route is a "bulk" entitlement (a Free API key
    // gets a 403, which made these tools fail).
    // priceChange24h always stays in local criteria so outcome='yes' requires a literal YES
    // outcome and never admits non-binary representative outcomes.
    const criteria: MarketFilterCriteria = {};
    let hasLocalCriteria = false;
    if (args.price !== undefined && yesPrice === undefined) {
      criteria.price = args.price;
      hasLocalCriteria = true;
    }
    if (args.priceChange24h !== undefined) {
      criteria.priceChange24h = args.priceChange24h;
      hasLocalCriteria = true;
    }
    if (args.priceChange1m) {
      criteria.priceChange1m = args.priceChange1m;
      hasLocalCriteria = true;
    }
    if (args.priceChange5m) {
      criteria.priceChange5m = args.priceChange5m;
      hasLocalCriteria = true;
    }
    if (args.priceChange15m) {
      criteria.priceChange15m = args.priceChange15m;
      hasLocalCriteria = true;
    }
    if (args.priceChange1h) {
      criteria.priceChange1h = args.priceChange1h;
      hasLocalCriteria = true;
    }
    if (args.priceChange6h) {
      criteria.priceChange6h = args.priceChange6h;
      hasLocalCriteria = true;
    }
    if (args.priceChange7d) {
      criteria.priceChange7d = args.priceChange7d;
      hasLocalCriteria = true;
    }
    if (args.priceChange30d) {
      criteria.priceChange30d = args.priceChange30d;
      hasLocalCriteria = true;
    }

    /** 2026-10-29: the bounded page walk. It stops at the match
     *  target, the end of the catalog, 10 pages, 1,000 scanned rows or 8,000 ms, whichever
     *  comes first, and reports every count it used. Rows it stops before are never skipped:
     *  only the rows actually examined advance the scan offset. */
    const walkLocalFilters = async (matchLimit: number): Promise<PageResult> => {
      const startedAt = Date.now();
      const matched: unknown[] = [];
      const seen = new Set<string>();
      let nextOffset = offset ?? 0;
      let pagesScanned = 0;
      let rowsScanned = 0;
      let unfilteredTotal: number | null = null;
      let pageMeta: Record<string, unknown> | undefined;
      let baselineGeneration: PageGenerationIdentity | undefined;
      let exhausted = false;
      while (
        matched.length < matchLimit &&
        pagesScanned < LOCAL_FILTER_SCAN_CAP.maxPages &&
        rowsScanned < LOCAL_FILTER_SCAN_CAP.maxRows &&
        nextOffset <= apiMaxOffset
      ) {
        const pageSize = Math.min(WALK_PAGE_SIZE, LOCAL_FILTER_SCAN_CAP.maxRows - rowsScanned);
        // Same filters and order as the first page; only the offset and page size move.
        const page = await fetchMarketsFor(pageSize, nextOffset);
        pagesScanned += 1;
        const pageLen = page.length;
        const currentGeneration = extractPageGeneration(page.meta);
        if (pagesScanned === 1) {
          baselineGeneration = currentGeneration;
          if (page.meta !== undefined) {
            pageMeta = page.meta as Record<string, unknown>;
          }
        } else {
          const mismatch = detectPageGenerationMismatch(baselineGeneration, currentGeneration, {
            currentRowCount: pageLen,
          });
          if (mismatch !== null) {
            throw new PredictefyError({
              status: 409,
              code: 'SNAPSHOT_CHANGED',
              message:
                `Page ${pagesScanned} returned a different snapshot generation (${mismatch}) ` +
                'than page 1; retry the query from the beginning.',
              retryable: true,
            });
          }
        }
        // page.total is the API's UNFILTERED total; the match count is never reported as it.
        if (unfilteredTotal === null && typeof page.page?.total === 'number') {
          unfilteredTotal = page.page.total;
        }
        const room = LOCAL_FILTER_SCAN_CAP.maxRows - rowsScanned;
        const scanned = pageLen <= room ? page : page.slice(0, room);
        const filtered = filterMarkets(scanned, criteria);
        const matchCount = filtered.length;
        let examined = 0;
        if (matchCount === 0) {
          examined = scanned.length;
        } else {
          // filterMarkets returns an in-order subsequence of references from scanned.
          let matchIdx = 0;
          for (let i = 0; i < scanned.length; i += 1) {
            const row = scanned[i];
            examined += 1;
            if (row !== filtered[matchIdx]) continue;
            matchIdx += 1;
            const key = marketIdentityKey(row);
            if (key !== undefined) {
              if (seen.has(key)) {
                if (matchIdx === matchCount) {
                  examined = scanned.length;
                  break;
                }
                continue;
              }
              seen.add(key);
            }
            matched.push(row);
            if (matched.length >= matchLimit) break;
            if (matchIdx === matchCount) {
              examined = scanned.length;
              break;
            }
          }
        }
        rowsScanned += examined;
        nextOffset += examined;
        // Only an explicit hasMore can authorize another request.
        // 2026-10-29: a final page that was
        // cut short still has unexamined rows, so it is exhausted only when all rows were seen.
        if (examined === 0 || (page.page?.hasMore !== true && examined === pageLen)) {
          exhausted = true;
          break;
        }
        if (nextOffset > apiMaxOffset) break;
        if (Date.now() - startedAt >= LOCAL_FILTER_SCAN_CAP.maxElapsedMs) break;
      }
      const canResumeOffset = !exhausted && nextOffset <= apiMaxOffset;
      return {
        meta: {
          ...(pageMeta ?? {}),
          localFilter: {
            scope: 'page-walk',
            pagesScanned,
            rowsScanned,
            matched: matched.length,
            unfilteredTotal,
            exhausted,
            scanCap: LOCAL_FILTER_SCAN_CAP,
            elapsedMs: Date.now() - startedAt,
          },
        },
        page: {
          total: unfilteredTotal,
          returned: matched.length,
          hasMore: !exhausted,
          // The walk continues at this upstream offset; page.total stays the unfiltered total.
          ...(canResumeOffset ? { resumeOffset: nextOffset } : {}),
        },
        data: matched,
      };
    };

    if (hasLocalCriteria) {
      // 2026-10-29: the walk's answer passes through the class 01
      // byte-budget helper, so an oversized match set is refetched at a fitting match count.
      return fetchPageWithinBudget(
        (matchLimit) => walkLocalFilters(matchLimit),
        limit ?? ids?.length ?? 20,
        (result) => JSON.stringify(result),
        MAX_RESPONSE_BYTES,
        tool,
        {
          // Count the walk's own upstream pages, not one request per fetch.
          requestsOf: (result) => {
            const meta = result.meta as { localFilter?: { pagesScanned?: unknown } } | undefined;
            const pages = meta?.localFilter?.pagesScanned;
            return typeof pages === 'number' ? pages : 1;
          },
        },
      );
    }
    // An ids batch with no limit keeps that omitted limit on the FIRST call (the server's
    // default is one row per id); the budget refetch sends its fitted limit explicitly.
    let fetches = 0;
    return listPayload(
      (pageLimit) => {
        fetches += 1;
        return fetchMarketsFor(fetches === 1 ? limit : pageLimit);
      },
      limit ?? ids?.length ?? 0,
      tool,
    );
  };

  server.registerTool(
    'search_markets',
    {
      title: 'Search markets',
      description:
        'Search prediction markets by text query on one venue, or across ALL venues ' +
        'when venue is omitted. Returns unified market objects with outcome prices, all eight ' +
        'price-change windows (1m, 5m, 15m, 1h, 6h, 24h, 7d, 30d, always present as number or null), ' +
        'and tape coverage metadata. Each outcome carries displayLabel, the label to show, and ' +
        'displayShortLabel when a trusted team code exists. Accepts range filters for all eight windows.' +
        REWARDS_MARKET_DESCRIPTION +
        LOCAL_FILTER_SENTENCE +
        CLOSE_DATE_ECHO_RULES +
        PAGE_CURSOR_SENTENCE,
      inputSchema: marketScreeningSchema,
      annotations: READ_ONLY,
    },
    async (args) => run(async () => runMarketScreen(args, 'search_markets')),
  );

  server.registerTool(
    'screen_markets',
    {
      title: 'Screen markets across venues',
      description:
        'Screen and filter prediction markets across venues with text search, categories, status, ' +
        'and range filters for all eight price-change windows (1m, 5m, 15m, 1h, 6h, 24h, 7d, 30d). ' +
        'Returns unified market objects with outcomes exposing all eight windows and tape coverage metadata. ' +
        'Each outcome carries displayLabel, the label to show, and displayShortLabel when a trusted team code exists.' +
        REWARDS_MARKET_DESCRIPTION +
        LOCAL_FILTER_SENTENCE +
        CLOSE_DATE_ECHO_RULES +
        PAGE_CURSOR_SENTENCE,
      inputSchema: marketScreeningSchema,
      annotations: READ_ONLY,
    },
    async (args) => run(async () => runMarketScreen(args, 'screen_markets')),
  );

  server.registerTool(
    'get_market',
    {
      title: 'Get market',
      description:
        'Fetch one market by venue + marketId (or slug). Returns unified market object with outcomes ' +
        'exposing all eight price-change windows (1m, 5m, 15m, 1h, 6h, 24h, 7d, 30d, always present ' +
        'as number or null) and per-outcome tape coverage metadata. Each outcome carries ' +
        'displayLabel, the label to show, and displayShortLabel when a trusted team code exists. ' +
        'A Polymarket native identity lookup (tokenId or conditionId) requires ' +
        "detailProfile='polymarket-native-catalog-v1' and takes no marketId or slug.",
      inputSchema: {
        venue: venueRequired,
        ...GET_MARKET_FIELDS,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        const exchange = venueClient(args.venue);
        if (args.nativeLookupKind !== undefined || args.nativeLookupValue !== undefined) {
          if (args.nativeLookupKind === undefined || args.nativeLookupValue === undefined) {
            throw new Error('get_market needs nativeLookupKind and nativeLookupValue together.');
          }
          if (args.detailProfile !== 'polymarket-native-catalog-v1') {
            throw new Error(
              "get_market: a native identity lookup requires detailProfile='polymarket-native-catalog-v1'.",
            );
          }
          if (args.marketId !== undefined || args.slug !== undefined) {
            throw new Error('get_market: a native identity lookup takes no marketId or slug.');
          }
          return capPayload(
            await exchange.fetchMarket({
              detailProfile: args.detailProfile,
              nativeLookupKind: args.nativeLookupKind,
              nativeLookupValue: args.nativeLookupValue,
            }),
          );
        }
        if (args.marketId === undefined && args.slug === undefined) {
          throw new Error('get_market needs a marketId or a slug.');
        }
        const market =
          args.marketId !== undefined
            ? await exchange.fetchMarket({
                marketId: args.marketId,
                slug: args.slug,
                detailProfile: args.detailProfile,
              })
            : await exchange.fetchMarket({
                slug: args.slug!,
                detailProfile: args.detailProfile,
              });
        return capPayload(market);
      }),
  );

  server.registerTool(
    'get_events',
    {
      title: 'List events',
      description:
        'List event-shaped market groupings on one venue, or across ALL venues when ' +
        'venue is omitted. Accepts the plain event filters: query (or its q alias), ' +
        'categories, tags, series, venues, status, sort, sortDir, marketsLimit, volume24hMin, ' +
        'volume24hMax, eventAggregates and the close bounds. The bounded event profiles ' +
        '(searchProfile, topicProfile, topic) and their searchMatch/searchMode knobs are ' +
        'REFUSED, not silently dropped. TotalVolume ordering and the 24h bounds are honored ' +
        'only where the deployment enables event aggregates; elsewhere the server answers ' +
        '400, and eventAggregates alone is ignored. ' +
        CLOSE_DATE_ECHO_RULES,
      inputSchema: {
        ...closeDateFilterSchema,
        venue: venueOptional,
        ...GET_EVENTS_FIELDS_AFTER_VENUE,
        offset: customOffsetArg,
        cursor: cursorArg,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        // 2026-10-29: profile controls are refused at the top. The
        // plain list never forwards them, so accepting them would be a silent no-op.
        rejectUnsupported('get_events', 'list', 'query, q, categories, tags, series or venues', {
          searchProfile: args.searchProfile,
          topicProfile: args.topicProfile,
          topic: args.topic,
          searchMatch: args.searchMatch,
          searchMode: args.searchMode,
        });
        const exchange = exchangeFor(args.venue);
        const offset = clampOffset(args.offset, apiMaxOffset);
        const page = await exchange.fetchEvents({
          closeAfter: args.closeAfter,
          closeBefore: args.closeBefore,
          query: args.query,
          q: args.q,
          category: args.category,
          categories: args.categories?.split(','),
          excludeCategories: args.excludeCategories?.split(','),
          tags: args.tags?.split(','),
          excludeTags: args.excludeTags?.split(','),
          series: args.series,
          venues: args.venues?.split(','),
          undated: args.undated,
          status: args.status,
          sort: args.sort,
          sortDir: args.sortDir,
          // 2026-10-31: event aggregate controls pass through unchanged.
          volume24hMin: args.volume24hMin,
          volume24hMax: args.volume24hMax,
          eventAggregates: args.eventAggregates,
          marketsLimit: args.marketsLimit,
          limit: clampLimit(args.limit, MAX_LIST_LIMIT, 20),
          offset,
          cursor: args.cursor,
          // 2026-10-09: Start walks without time-based cursor expiry.
          snapshotTTL: args.cursor === undefined ? 0 : undefined,
        });
        return eventsPayload(page, offset, false, {
          cursor: args.cursor,
          maxOffset: apiMaxOffset,
        });
      }),
  );

  server.registerTool(
    'get_event',
    {
      title: 'Get event',
      description: 'Fetch one event (with its markets) by venue + eventId (or slug).',
      inputSchema: {
        venue: venueRequired,
        ...GET_EVENT_FIELDS,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        const exchange = venueClient(args.venue);
        if (args.eventId === undefined && args.slug === undefined) {
          throw new Error('get_event needs an eventId or a slug.');
        }
        const event =
          args.eventId !== undefined
            ? await exchange.fetchEvent({
                eventId: args.eventId,
                slug: args.slug,
                detailProfile: args.detailProfile,
              })
            : await exchange.fetchEvent({
                slug: args.slug!,
                detailProfile: args.detailProfile,
              });
        return eventsPayload(event);
      }),
  );

  server.registerTool(
    'get_orderbook',
    {
      title: 'Get order book',
      description:
        'Fetch the live order book for one outcome (venue + outcomeId). Emulated-book ' +
        'venues return a reconstructed top-of-book level: indicative, not executable. ' +
        'An archived read takes `at` for one persisted snapshot, or `since` with optional ' +
        '`until` for a snapshot range; `side` keeps one book side and requires an archive selector.',
      inputSchema: {
        venue: venueRequired,
        ...GET_ORDERBOOK_FIELDS,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        // 2026-10-29: the route parses these only for an archived
        // read, so a live-book call must refuse them instead of dropping them.
        if (args.at !== undefined && args.since !== undefined) {
          throw new Error('get_orderbook: at and since are mutually exclusive.');
        }
        if (args.until !== undefined && args.since === undefined) {
          throw new Error('get_orderbook: until requires since.');
        }
        if (args.side !== undefined && args.at === undefined && args.since === undefined) {
          throw new Error(
            'get_orderbook: side requires an archive selector (at, or since with optional until); ' +
              'a live book has no side filter.',
          );
        }
        if (args.marketId !== undefined && args.at === undefined && args.since === undefined) {
          throw new Error(
            'get_orderbook: marketId requires an archive selector (at, or since with optional until).',
          );
        }
        // ALWAYS send an explicit capped depth: reads only slices when a
        // limit is present, so omitting it would fetch up to the route max
        // (1000) and bypass the clamp this tool documents (a review finding).
        const limit = clampLimit(args.limit, MAX_LIST_LIMIT, MAX_LIST_LIMIT);
        const exchange = venueClient(args.venue);
        const book = await (args.at !== undefined
          ? exchange.fetchOrderBook({
              outcomeId: args.outcomeId,
              limit,
              at: args.at,
              side: args.side,
              marketId: args.marketId,
            })
          : args.since !== undefined
            ? exchange.fetchOrderBook({
                outcomeId: args.outcomeId,
                limit,
                since: args.since,
                until: args.until,
                side: args.side,
                marketId: args.marketId,
              })
            : exchange.fetchOrderBook({ outcomeId: args.outcomeId, limit }));
        return capPayload(book);
      }),
  );

  server.registerTool(
    'get_ohlcv',
    {
      title: 'Get OHLCV history',
      description:
        'Fetch historical OHLCV price candles for one outcome (venue + outcomeId) at ' +
        '1m/1h/1d resolution, optionally bounded by start/end.',
      inputSchema: {
        venue: venueRequired,
        outcomeId: GET_OHLCV_FIELDS.outcomeId,
        marketId: GET_OHLCV_FIELDS.marketId,
        resolution: z.enum(['1m', '1h', '1d']).describe('Candle resolution.'),
        start: GET_OHLCV_FIELDS.start,
        end: GET_OHLCV_FIELDS.end,
        limit: GET_OHLCV_FIELDS.limit,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        const candles = await venueClient(args.venue).fetchOHLCV({
          outcomeId: args.outcomeId,
          marketId: args.marketId,
          resolution: args.resolution,
          start: args.start,
          end: args.end,
          limit: clampLimit(args.limit, MAX_OHLCV_LIMIT, 500),
        });
        return capCompleteSet(
          candles,
          {},
          'Narrow `start`/`end` or coarsen `resolution`, then repeat.',
        );
      }),
  );

  server.registerTool(
    'get_trades',
    {
      title: 'Get recent trades',
      description:
        'Fetch the recent public trades tape for one outcome (venue + outcomeId), on ' +
        'venues that expose one (see list_venues publicTrades). An older `start` or `end` reads ' +
        'the trade archive, which pages with `cursor`.' +
        TOP_CURSOR_SENTENCE,
      inputSchema: {
        venue: venueRequired,
        ...GET_TRADES_FIELDS,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        // 2026-10-29: refetch the same page at a fitting limit.
        return fetchPageWithinBudget(
          async (limit) =>
            tradePageResult(
              await venueClient(args.venue).fetchTrades({
                outcomeId: args.outcomeId,
                marketId: args.marketId,
                start: args.start,
                end: args.end,
                cursor: args.cursor,
                limit,
              }),
            ),
          clampLimit(args.limit, MAX_LIST_LIMIT, 50),
          (result) => JSON.stringify(result),
          MAX_RESPONSE_BYTES,
          'get_trades',
        );
      }),
  );

  server.registerTool(
    'get_market_traders',
    {
      title: 'Get market traders',
      description:
        "Fetch recent wallet-attributed trades for one market. Returns the venue's honest " +
        'TRADERS_UNSUPPORTED error when trader identity is unavailable.' +
        TOP_CURSOR_SENTENCE,
      inputSchema: {
        venue: venueRequired,
        ...GET_MARKET_TRADERS_FIELDS,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        assertVenue(args.venue);
        // 2026-10-29: refetch the same page at a fitting limit.
        return traderPayload(
          (limit) =>
            traderGet<unknown[]>(
              `/v1/traders/${encodeURIComponent(args.venue)}/markets/${traderPathId(args.marketId, 'marketId')}/trades`,
              { limit, cursor: args.cursor },
            ),
          clampLimit(args.limit, MAX_LIST_LIMIT, 50),
          'get_market_traders',
        );
      }),
  );

  server.registerTool(
    'get_market_holders',
    {
      title: 'Get market holders',
      description:
        'Fetch the top holders per outcome for one market. Returns TRADERS_UNSUPPORTED when ' +
        'the venue does not expose holder data.' +
        NO_CURSOR_SENTENCE,
      inputSchema: {
        venue: venueRequired,
        ...GET_MARKET_HOLDERS_FIELDS,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        assertVenue(args.venue);
        // 2026-10-29: refetch the same page at a fitting limit.
        return traderPayload(
          (limit) =>
            traderGet<unknown[]>(
              `/v1/traders/${encodeURIComponent(args.venue)}/markets/${traderPathId(args.marketId, 'marketId')}/holders`,
              { limit },
            ),
          clampLimit(args.limit, MAX_LIST_LIMIT, 50),
          'get_market_holders',
        );
      }),
  );

  server.registerTool(
    'get_leaderboard',
    {
      title: 'Get trader leaderboard',
      description:
        'Fetch a venue leaderboard by profit, volume, or score. When venue is omitted, ' +
        'by=score maps to the cross-venue leaderboard; profit and volume require a venue.' +
        NO_CURSOR_SENTENCE,
      inputSchema: {
        venue: venueOptional,
        ...GET_LEADERBOARD_FIELDS,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        if (args.venue !== undefined) assertVenue(args.venue);
        if (args.venue === undefined && args.by !== 'score') {
          throw new Error(
            'Cross-venue leaderboards require by=score; provide venue for profit or volume.',
          );
        }
        const path =
          args.venue === undefined
            ? '/v1/traders/leaderboard'
            : `/v1/traders/${encodeURIComponent(args.venue)}/leaderboard`;
        // 2026-10-29: refetch the same page at a fitting limit.
        return traderPayload(
          (limit) => traderGet<unknown[]>(path, { by: args.by, window: args.window, limit }),
          clampLimit(args.limit, MAX_LIST_LIMIT, 50),
          'get_leaderboard',
        );
      }),
  );

  server.registerTool(
    'get_wallet_profile',
    {
      title: 'Get trader wallet profile',
      description:
        'Fetch one venue-scoped wallet profile with statistics, positions, score, factor ' +
        'breakdown, category, and provenance when available.',
      inputSchema: {
        venue: venueRequired,
        ...GET_WALLET_PROFILE_FIELDS,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        assertVenue(args.venue);
        const envelope = await traderGet<unknown>(
          `/v1/traders/${encodeURIComponent(args.venue)}/wallets/${traderPathId(args.address, 'address')}`,
        );
        return traderPayload(envelope);
      }),
  );

  server.registerTool(
    'get_smart_money',
    {
      title: 'Get smart-money feed',
      description:
        'Fetch notable scored trades across venues ordered newest-first (ts DESC, not ranked by ' +
        'score), filtered by venue, wallet, market, minimum trade score, category, or time ' +
        'window. Informational signals only.' +
        TOP_CURSOR_SENTENCE,
      inputSchema: {
        venue: venueOptional,
        ...GET_SMART_MONEY_FIELDS,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        // 2026-10-29: honest refusal, never an unfiltered page.
        rejectUnsupported('get_smart_money', 'list', 'category', { tags: args.tags });
        if (args.venue !== undefined) assertVenue(args.venue);
        // 2026-10-29: refetch the same page at a fitting limit.
        return traderPayload(
          (limit) =>
            traderGet<unknown[]>('/v1/traders/smart-money', {
              venue: args.venue,
              minScore: args.minScore,
              market: args.market,
              wallet: args.wallet,
              category: args.category,
              window: args.window,
              limit,
              cursor: args.cursor,
            }),
          clampLimit(args.limit, MAX_LIST_LIMIT, 50),
          'get_smart_money',
        );
      }),
  );

  // REST-parity tool families. These are PLAIN tools (never gated): every one is either a pure
  // read or a write that touches only the caller's OWN account through the caller's OWN key, so
  // an extra arming flag would gate nothing the key scopes do not already gate. Mutating members
  // (manage_webhook, create_billing_session) are annotated honestly rather than hidden.
  registerIntelTools(server, { run, api, apiMaxOffset });
  // WHY (2026-09-23, L12): Sports reads register while dark; each API call decides availability.
  registerSportsTools(server, { run, api });
  // Board #79/#80: the six read-only PM scanner feeds.
  registerPmScannerTools(server, { run, api });
  // Board #81: the Phase 3 feeds (neg-risk, logical, opposing-bids) and the futures-hedge calculator.
  registerPmScannerPhase3Tools(server, { run, api });
  registerDataTools(server, { run, api, apiMaxOffset });
  // trade_doctor's execution client. It is built on first use, so a bad MCP_EXEC_BASE_URL cannot
  // stop a server that has trading off, and it never falls back to the hosted execution service
  // when the reads origin is custom, because that would send the API key to another deployment.
  // The trade tools below share this origin rule: with a custom reads origin, only an explicit
  // MCP_EXEC_BASE_URL is used.
  const execOrigin = (
    options.execBaseUrl ??
    process.env.MCP_EXEC_BASE_URL ??
    (isHostedReadsUrl(readsBaseUrl) ? DEFAULT_EXEC_BASE_URL : undefined)
  )?.trim();
  let doctorExec = options.execClient;
  const getExec = (): ExecClient => {
    if (doctorExec) return doctorExec;
    if (!execOrigin) {
      throw Object.assign(new Error('MCP_EXEC_BASE_URL is required'), {
        code: 'EXEC_BASE_URL_REQUIRED',
      });
    }
    try {
      doctorExec = createHttpExecClient({
        baseUrl: execOrigin,
        apiKey,
        allowedHosts: options.execAllowedHosts && new Set(options.execAllowedHosts),
        fetch: signalFetch,
        userAgent: USER_AGENT,
      });
    } catch {
      throw Object.assign(new Error('MCP_EXEC_BASE_URL is invalid'), {
        code: 'EXEC_BASE_URL_INVALID',
      });
    }
    return doctorExec;
  };
  // Local signing reads only these two options, so when a caller supplies either one, trade_doctor
  // reports on them instead of the environment. Only names and a boolean are kept, never values.
  const suppliedSigning =
    options.evmPrivateKey !== undefined || options.venueCredentialEnv !== undefined;
  const tradingEnv = suppliedSigning
    ? tradingEnvPresence({
        ...options.venueCredentialEnv,
        PREDICTEFY_EVM_PRIVATE_KEY: options.evmPrivateKey,
      })
    : (options.tradingEnv ?? tradingEnvPresence(process.env));
  // 2026-12-15 (P1-2): read-only mode keeps get_usage and trade_doctor but drops the webhook and
  // billing tools.
  registerPlatformTools(server, {
    run,
    api,
    accountManagement: !readOnly,
    getExec,
    tradingEnv,
  });
  // Paper trading joins them rather than the trade gate: a simulated order reaches no venue and
  // moves no money, so MCP_ENABLE_TRADE would gate nothing. Availability is the API's call: a
  // personal key with the `read` or `trade` scope, plus the plan's open-order cap. A refusal
  // surfaces as a tool error naming the scope or the plan (paper-tools.ts). Read-only mode drops
  // all nine.
  if (!readOnly) registerPaperTools(server, { run, api });
  // Without a Portal session, preserve the standard tool list in both modes.
  const { portal } = options;
  if (portal) {
    registerAgentsTools(server, api, run, {
      ...portal,
      run,
      readOnly: readOnly || (portal.readOnly ?? false),
    });
  } else if (!readOnly) {
    registerAgentsTools(server, api, run);
  }

  // Execution still requires a trade-scoped key and uses the isolated HTTP service.
  // prepare_funding and get_funding_artifacts share this gate because they return
  // caller-signable collateral transactions, even though they use the reads API.
  // enableTrade is resolved at the top of this function; read-only mode already refused it.
  if (enableTrade) {
    const allowedHosts = options.execAllowedHosts && new Set(options.execAllowedHosts);
    // createHttpExecClient validates execBaseUrl fail-closed — a malformed or
    // cloud-metadata/link-local URL THROWS here, so a misconfigured trade deployment refuses
    // to boot rather than risk shipping the client's key + signed order to the wrong host.
    const exec =
      options.execClient ??
      (execOrigin
        ? createHttpExecClient({
            baseUrl: execOrigin,
            apiKey,
            allowedHosts,
            fetch: signalFetch,
            userAgent: USER_AGENT,
          })
        : undefined);
    registerTradeTools(server, {
      run: redactingRun(run, redactConfigured),
      venueClient,
      exec,
      api,
      localSigning,
      venueCredentialEnv: options.venueCredentialEnv,
    });
  }

  return server;
}
