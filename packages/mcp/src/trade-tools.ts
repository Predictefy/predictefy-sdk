// trade-tools.ts — the guardrailed MCP trade-tool surface (Wave D slice D7). ON by default
// since: MCP_ENABLE_TRADE=false is the explicit opt-out; when off it is NOT registered
// and the server stays purely read-only (exactly like the execution service's own dark flag).
//
// The split (CLAUDE.md hard rule 9 / rail #9) — search / quote / prepare / submit, with NO
// one-shot spend (no tool both builds AND submits; you cannot search-and-buy in one call):
//   exec_quote   — PURE READ preview: VWAP fill price + notional against the live book. No
//                  state, no signing, no exec-service call.
//   exec_prepare — BUILD an UNSIGNED, venue-shaped order via the isolated execution service.
//                  Returns the unsigned artifact + executionId + notional + fee. The server
//                  holds NO signing key — the client signs the artifact itself.
//   exec_submit  — RELAY a CLIENT-signed order. DRY-RUN BY DEFAULT (confirm:true required to
//                  actually submit). Requires the `trade` scope + an Idempotency-Key.
//
// Every guardrail the execution service enforces (trade scope, per-order/daily spend caps,
// idempotency, artifact bounds, signature validation) is surfaced HONESTLY here and never
// bypassed. This module NEVER exposes a generic signing/relay endpoint (hard rule 7): it
// prepares an unsigned order and submits a client-signed artifact — mirroring the paths'
// non-custodial model.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { ExchangeClient, Predictefy } from '@predictefy/sdk';
import { PRODUCT_VENUES, assertOrderAmounts, assertVenue } from './venues.js';
import {
  MAX_LIST_LIMIT,
  MAX_RESPONSE_BYTES,
  capPayload,
  clampLimit,
  fetchPageWithinBudget,
  type PageResult,
} from './guardrails.js';
import {
  ExecHttpError,
  requireExecutionId,
  type ExecClient,
  type ExecListEnvelope,
} from './exec-client.js';
import {
  MUTATING,
  READ_ONLY,
  TOP_CURSOR_SENTENCE,
  rejectUnsupported,
  requireNonBlank,
  requireNonNegativeDecimalString,
  requirePathSegment,
  requirePositiveBaseUnitString,
  requirePositiveDecimalString,
} from './tool-shared.js';
import {
  assertNoCredentialFields,
  isCredentialField,
  secretRedactor,
  venueCredentialPrefix,
  venueCredentials,
} from './venue-credentials.js';
import { prepareExtras, submitExtras, submitLocally, type LocalSigning } from './local-signer.js';
import {
  extractBookEvidence,
  parsePositiveFiniteSize,
  parseQuoteFill,
  quoteNotionalUsd,
  quotePreviewNote,
} from './quote-preview.js';

const VENUE_LIST = PRODUCT_VENUES.join(', ');

/** Serialize one exec envelope as before (the non-paged positions read keeps today's cap). */
function execEnvelopePayload(envelope: ExecListEnvelope): string {
  const extra: Record<string, unknown> = {};
  if (envelope.meta !== undefined) extra.meta = envelope.meta;
  if (envelope.page !== undefined) extra.page = envelope.page;
  if (envelope.nextCursor !== undefined) extra.nextCursor = envelope.nextCursor;
  return capPayload(envelope.data, extra);
}

/** 2026-10-29: normalize an exec list envelope. Key order matches the
 *  old inline serializer, so a fitting page stays byte-identical. */
function execPageResult(envelope: ExecListEnvelope): PageResult {
  // 2026-10-29: malformed data must never read as an empty list.
  if (!Array.isArray(envelope.data)) {
    throw new ExecHttpError({
      code: 'EXEC_INVALID_RESPONSE',
      message: 'exec_orders list data is not an array; refusing a fabricated empty list',
      status: 0,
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

const venueRequired = z.string().describe(`Venue id. One of: ${VENUE_LIST}.`);

/** exec_quote is a pure read; prepare/submit change/relay state (not read-only, and submit
 *  is destructive — it can move real money once confirmed). Hosts surface these honestly. */
const QUOTE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};
const PREPARE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false, // building an unsigned order neither signs nor spends
  idempotentHint: true, // deduped by the client-chosen idempotency key
  openWorldHint: true,
};
const SUBMIT_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true, // a confirmed submit relays a real order to the venue
  idempotentHint: true,
  openWorldHint: true,
};

export interface TradeToolDeps {
  /** The shared per-call rails (time budget, typed-error mapping, key redaction). */
  run(work: () => Promise<string>): Promise<CallToolResult>;
  /** Resolve + VALIDATE a required venue arg into a reads ExchangeClient (for exec_quote). */
  venueClient(venue: string): ExchangeClient;
  /** The isolated execution-service client. undefined when MCP_EXEC_BASE_URL is blank, or unset
   *  beside a custom reads origin. Every tool that needs it then fails closed with a clear
   *  "not configured" error. */
  exec: ExecClient | undefined;
  /** The hosted-API SDK client. Funding/bridge BUILDS live on the reads origin, not the exec
   *  origin, but they are trade-adjacent (they move collateral toward a venue) so they arm and
   *  disarm with the rest of this surface. */
  api: Predictefy;
  /** Board #94 opt-in local signer: set only with MCP_ENABLE_TRADE + PREDICTEFY_EVM_PRIVATE_KEY. */
  localSigning?: LocalSigning;
  /** PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD> entries, the only source of venue credentials here. */
  venueCredentialEnv?: Record<string, string>;
}

/** prepare/submit need the exec service; fail closed (never silently no-op) when unwired. */
function requireExec(exec: ExecClient | undefined): ExecClient {
  if (!exec) {
    throw new Error(
      'execution service is not configured: set MCP_EXEC_BASE_URL. It has no default when ' +
        'PREDICTEFY_API_URL is custom, so your API key is not sent to hosted execution.',
    );
  }
  return exec;
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const EMPTY_CRED_ENV: Record<string, string> = Object.freeze({});
const stringifyPageResult = (result: PageResult): string => JSON.stringify(result);

const CANCEL_INSTRUCTION_EXTRA: Record<string, unknown> = Object.freeze({
  instruction:
    'UNSIGNED cancel built \u2014 NOTHING has been cancelled yet. Sign the `unsigned` artifact ' +
    'with YOUR OWN wallet, then call exec_submit with { executionId, signature, \u2026 }. If the ' +
    'artifact has nothing to sign (only an order id or hash and an owner), call exec_submit ' +
    'with { executionId, owner } and omit `signature`: the venue credential in the MCP ' +
    'server env authorizes it.',
});
const MODIFY_INSTRUCTION_EXTRA: Record<string, unknown> = Object.freeze({
  instruction:
    'UNSIGNED modify built \u2014 NOTHING has changed yet. Sign the `unsigned` artifact with ' +
    'YOUR OWN wallet, then call exec_submit with { executionId, signature, \u2026 }.',
});
const TRANSFER_PLAN_EXTRA: Record<string, unknown> = Object.freeze({
  instruction:
    'Every leg is UNSIGNED and signed + submitted by YOU, in order. The withdraw leg ' +
    'binds its own timestamp \u2014 request a fresh plan rather than reusing an old one.',
});
const BRIDGE_QUOTE_EXTRA: Record<string, unknown> = Object.freeze({
  instruction: 'Quote only. Any transaction fields returned are UNSIGNED.',
});
const BRIDGE_SESSION_EXTRA: Record<string, unknown> = Object.freeze({
  instruction:
    'Branch on `paymentAction`: signAndSendTransaction means sign and broadcast ' +
    '`unsignedTransaction` yourself, then report the hash with kind=bridge-payment.',
});
const FUNDING_STEPS_EXTRA: Record<string, unknown> = Object.freeze({
  instruction:
    'These transactions are UNSIGNED. Sign and broadcast each one IN ORDER with your own ' +
    'wallet; the server holds no key and broadcasts nothing.',
});

function isPrintableAsciiNonSpace(code: number): boolean {
  return code >= 33 && code <= 126;
}

function fastTrim(value: string): string {
  const len = value.length;
  if (
    len > 0 &&
    isPrintableAsciiNonSpace(value.charCodeAt(0)) &&
    isPrintableAsciiNonSpace(value.charCodeAt(len - 1))
  ) {
    return value;
  }
  return value.trim();
}

function needFundingField(kind: string, value: string | undefined, field: string): string {
  return requireNonBlank(value, field, `kind=${kind} needs ${field}.`);
}

/** A credentialed account read fails here, before any request, when nothing is configured. */
function requireVenueCredentials(deps: TradeToolDeps, venue: string): Record<string, string> {
  const credentials = venueCredentials(deps.venueCredentialEnv ?? EMPTY_CRED_ENV, venue);
  let hasCred = false;
  for (const key in credentials) {
    if (Object.hasOwn(credentials, key) && isCredentialField(key)) {
      hasCred = true;
      break;
    }
  }
  if (!hasCred) {
    const name = `${venueCredentialPrefix(venue)}<FIELD>`;
    throw new Error(`owner needs venue credentials: set ${name} in the MCP server env.`);
  }
  return credentials;
}

/** True when the stored execution is a cancel. Some venues authorize a cancel with the caller's venue
 *  credential alone, so its artifact has nothing to sign. The execution service still refuses a
 *  cancel whose venue does need a signature. */
async function isStoredCancel(
  exec: ExecClient,
  input: { venue: string; executionId: string },
): Promise<boolean> {
  const stored = (await exec.getOrder(input)) as Record<string, unknown> | null | undefined;
  return (
    stored?.intent === 'cancel' &&
    stored.executionId === input.executionId &&
    stored.venue === input.venue
  );
}

/** Validate a client-chosen idempotency key before placing it in an HTTP header. */
function requireIdempotencyKey(
  value: string,
  blankMessage = 'idempotencyKey is required (a stable client-chosen key).',
): string {
  const key = fastTrim(value);
  if (!key) {
    throw new Error(blankMessage);
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new Error('idempotencyKey must not contain control characters.');
  }
  return key;
}

/** Signed material belongs to one request only. Sanitize the whole error, including metadata,
 *  without touching successful receipts or signing artifacts. */
async function runWithSigned(
  deps: TradeToolDeps,
  signedTransaction: string | undefined,
  signature: string | undefined,
  work: () => Promise<string>,
): Promise<CallToolResult> {
  const result = await deps.run(work);
  if (!result.isError) return result;
  const secrets: string[] = [];
  if (typeof signedTransaction === 'string' && fastTrim(signedTransaction).length > 0) {
    secrets.push(signedTransaction);
  }
  if (typeof signature === 'string' && fastTrim(signature).length > 0) {
    secrets.push(signature);
  }
  if (secrets.length === 0) return result;
  const redact = secretRedactor(secrets);
  let changed = false;
  const content = result.content.map((part) => {
    if (part.type !== 'text') return part;
    const redacted = redact(part.text);
    if (redacted === part.text) return part;
    changed = true;
    return { ...part, text: redacted };
  });
  return changed ? { ...result, content } : result;
}

/** Register the ten trade tools onto the server (default-on since; MCP_ENABLE_TRADE=false opts out). */
export function registerTradeTools(server: McpServer, deps: TradeToolDeps): void {
  // ── exec_quote ── PURE READ preview: nothing is built, signed, or submitted. ──────────
  server.registerTool(
    'exec_quote',
    {
      title: 'Quote an intended order (preview)',
      description:
        'PREVIEW the fill price + notional for an intended order against the LIVE order book ' +
        '— a pure read: nothing is built, signed, or submitted. Fetches the outcome book, then ' +
        'computes the volume-weighted execution price and fillable size for `side` × `size`. ' +
        'Indicative only; the authoritative notional + fee estimate + spend-cap check come from ' +
        'exec_prepare. This tool can never spend — to trade you must exec_prepare then exec_submit.',
      inputSchema: {
        venue: venueRequired,
        outcomeId: z
          .string()
          .regex(/\S/, 'outcomeId must not be blank')
          .describe('Unified outcome id to price (from market.outcomes[].outcomeId).'),
        side: z.enum(['buy', 'sell']).describe('Order side.'),
        size: z.number().describe('Contracts/shares to fill.'),
      },
      annotations: QUOTE_ANNOTATIONS,
    },
    async (args) =>
      deps.run(async () => {
        const size = parsePositiveFiniteSize(args.size);
        const exchange = deps.venueClient(args.venue); // validates the venue (unknown -> error)
        const book = await exchange.fetchOrderBook({
          outcomeId: args.outcomeId,
          limit: MAX_LIST_LIMIT,
        });
        const bookEvidence = extractBookEvidence(book);
        // Board #12: a malformed price response is an error, never a $0 or NaN notional.
        const quote = parseQuoteFill(
          await exchange.getExecutionPriceDetailed(book, args.side, size),
          size,
        );
        const notionalUsd = quoteNotionalUsd(quote);
        const payload: Record<string, unknown> = {
          venue: args.venue,
          outcomeId: args.outcomeId,
          side: args.side,
          requestedSize: size,
          executionPrice: quote.price,
          filledAmount: quote.filledAmount,
          fullyFilled: quote.fullyFilled,
          notionalUsd,
          indicative: true,
          bookAsOf: bookEvidence.bookAsOf,
          bookCached: bookEvidence.bookCached,
          bookSynthetic: bookEvidence.bookSynthetic,
        };
        if (bookEvidence.bookProvenance !== undefined) {
          payload.bookProvenance = bookEvidence.bookProvenance;
        }
        return capPayload(payload, {
          note: quotePreviewNote(bookEvidence),
        });
      }),
  );

  // ── exec_prepare ── BUILD an UNSIGNED order (the server holds NO signing key). ─────────
  server.registerTool(
    'exec_prepare',
    {
      title: 'Prepare (build) an UNSIGNED order',
      description:
        'BUILD an unsigned, venue-shaped order via the ISOLATED execution service. Returns the ' +
        'UNSIGNED artifact + executionId + notional + fee estimate. NOTHING is signed here — the ' +
        'server holds no key. Sign the returned `unsigned` artifact with YOUR OWN wallet, then ' +
        'call exec_submit. Requires the `trade` scope; the server enforces per-order + daily ' +
        'spend caps and rejects out-of-bounds artifacts.',
      inputSchema: {
        venue: venueRequired,
        idempotencyKey: z
          .string()
          .describe(
            'Stable client-chosen idempotency key. Reuse it so retries are idempotent — it is ' +
              'NEVER auto-generated (a fresh key per retry breaks idempotency).',
          ),
        order: z
          .record(z.string(), z.unknown())
          .describe(
            'Venue-shaped build input (e.g. the venue SDK build result). Forwarded verbatim to ' +
              'the execution BUILD endpoint. Never put a credential here; it is refused.',
          ),
      },
      annotations: PREPARE_ANNOTATIONS,
    },
    async (args) =>
      deps.run(async () => {
        assertVenue(args.venue);
        assertNoCredentialFields('order', args.order);
        assertOrderAmounts(args.venue, args.order);
        const idempotencyKey = requireIdempotencyKey(args.idempotencyKey);
        const exec = requireExec(deps.exec);
        const data = await exec.build({ venue: args.venue, idempotencyKey, body: args.order });
        // Digest + local-signer facts ride OUTSIDE `data`, so the built artifact stays unsigned.
        const extras = prepareExtras(data, deps.localSigning);
        return capPayload(data, {
          instruction:
            'UNSIGNED order built. Sign the `unsigned` artifact with YOUR OWN wallet/key, then ' +
            'call exec_submit with { executionId, signature, owner, … }. The execution service ' +
            'holds no signing key.' +
            (extras.localSignerAvailable
              ? ' Or omit `signature` and pass { executionId, artifactDigest, side } to sign ' +
                'locally with the key in this MCP server env (confirm:true required).'
              : ''),
          ...extras,
        });
      }),
  );

  // ── exec_submit ── RELAY a CLIENT-signed order. DRY-RUN BY DEFAULT. ────────────────────
  server.registerTool(
    'exec_submit',
    {
      title: 'Submit a CLIENT-SIGNED order',
      description:
        'RELAY a CLIENT-signed order to the venue via the ISOLATED execution service. DRY-RUN BY ' +
        'DEFAULT: without `confirm: true` this previews the submission and sends NOTHING. Set ' +
        '`confirm: true` to actually submit. Requires the `trade` scope + an Idempotency-Key; the ' +
        'server re-checks spend caps and validates that the signature matches the order built at ' +
        'exec_prepare (no bait-and-switch). The signature is produced by YOUR wallet over the ' +
        'exec_prepare `unsigned` artifact. The execution service never signs it. If the status ' +
        'is `signed`, this tool returns recorded:true and submitted:false. The client must ' +
        'broadcast the transaction. Venue API credentials are read from the MCP server env ' +
        '(PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>) and are never accepted as arguments.',
      inputSchema: {
        venue: venueRequired,
        idempotencyKey: z
          .string()
          .describe('Stable client-chosen idempotency key (never auto-generated).'),
        executionId: z.string().describe('The executionId returned by exec_prepare.'),
        signature: z
          .string()
          .optional()
          .describe(
            'YOUR wallet signature over the exec_prepare `unsigned` artifact. Omit it only when ' +
              'PREDICTEFY_EVM_PRIVATE_KEY is set in the MCP server env (local signing), when you ' +
              'pass `signedTransaction`, or for a cancel whose artifact has nothing to sign.',
          ),
        artifactDigest: z
          .string()
          .optional()
          .describe('Local signing: exec_prepare artifactDigest.'),
        side: z.enum(['buy', 'sell']).optional().describe('Local signing: your buy/sell intent.'),
        funder: z.string().optional().describe('Local signing: Polymarket deposit wallet.'),
        owner: z
          .string()
          .optional()
          .describe(
            'The signing EOA / owner address (venue-dependent). Local signing: the smart ' +
              'account or Safe owner; defaults to the env key EOA.',
          ),
        // Named one by one, so no free-form object can carry a venue secret (MCP-07).
        action: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('External signing, L1 action venues: the exact `unsigned.action` you signed.'),
        nonce: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('External signing, L1 action venues: the `unsigned.nonce` you signed.'),
        signedTransaction: z
          .string()
          .optional()
          .describe('External signing, on-chain venues: the signed raw transaction (0x hex).'),
        safeAddress: z
          .string()
          .optional()
          .describe('The Safe that makes the order, for venues that need it beside `owner`.'),
        confirm: z
          .boolean()
          .optional()
          .describe(
            'MUST be exactly true to actually submit. Omitted or false = DRY RUN (submits nothing).',
          ),
      },
      annotations: SUBMIT_ANNOTATIONS,
    },
    async (args) =>
      runWithSigned(deps, args.signedTransaction, args.signature, async () => {
        assertVenue(args.venue);
        assertNoCredentialFields('action', args.action);
        // An ORDER submit always requires the CLIENT-signed artifact (checked even for a dry run so
        // the preview reflects a real, signed submission). A signed raw transaction carries its own
        // signature, and a stored cancel can have nothing to sign.
        const executionId = requireExecutionId(args.executionId);
        const signature = args.signature === undefined ? undefined : fastTrim(args.signature);
        // Board #94: an omitted signature selects opt-in local signing when it is configured.
        const unsignedRelay =
          signature === undefined &&
          args.artifactDigest === undefined &&
          (args.signedTransaction !== undefined
            ? fastTrim(args.signedTransaction) !== ''
            : deps.exec !== undefined &&
              (await isStoredCancel(deps.exec, { venue: args.venue, executionId })));
        const local = signature === undefined && !unsignedRelay ? deps.localSigning : undefined;
        if (!local && !signature && !unsignedRelay) {
          throw new Error(
            'signature is required: sign the exec_prepare `unsigned` artifact with your own ' +
              'wallet, or set PREDICTEFY_EVM_PRIVATE_KEY in the MCP server env to sign locally.',
          );
        }
        const idempotencyKey = requireIdempotencyKey(args.idempotencyKey);
        const { action, nonce, signedTransaction } = args;
        if (local) {
          if (action !== undefined || nonce !== undefined || signedTransaction !== undefined) {
            const external: string[] = [];
            if (action !== undefined) external.push('action');
            if (nonce !== undefined) external.push('nonce');
            if (signedTransaction !== undefined) external.push('signedTransaction');
            throw new Error(`${external.join(', ')} need an external \`signature\`.`);
          }
          const artifactDigest =
            args.artifactDigest === undefined ? '' : fastTrim(args.artifactDigest);
          const input = { ...args, executionId, idempotencyKey, artifactDigest };
          return submitLocally(local, () => requireExec(deps.exec), input);
        }

        // DRY-RUN DEFAULT (rail #9): ONLY the literal boolean true submits; anything else
        // (omitted, false, a truthy string that zod already rejected) sends NOTHING.
        if (args.confirm !== true) {
          return capPayload(
            {
              dryRun: true,
              willSubmit: false,
              venue: args.venue,
              executionId,
              // never echo the signature itself in a preview
              signaturePresent: Boolean(signature ?? signedTransaction),
              idempotencyKey,
            },
            {
              note:
                'DRY RUN \u2014 nothing was submitted. Re-call exec_submit with confirm:true to relay ' +
                (unsignedRelay && !signedTransaction
                  ? 'this cancel to the venue.'
                  : 'this client-signed order to the venue.'),
            },
          );
        }

        // The signed artifact relayed to the exec service: the configured venue credentials go
        // FIRST, so the VALIDATED executionId/signature/owner always win.
        const body: Record<string, unknown> = {
          ...venueCredentials(deps.venueCredentialEnv ?? EMPTY_CRED_ENV, args.venue),
        };
        if (action !== undefined) body.action = action;
        if (nonce !== undefined) body.nonce = nonce;
        if (signedTransaction !== undefined) body.signedTransaction = signedTransaction;
        if (args.safeAddress !== undefined) body.safeAddress = args.safeAddress;
        if (args.owner !== undefined) body.owner = args.owner;
        body.executionId = executionId;
        // The environment must never supply the signature of an unsigned relay.
        delete body.signature;
        if (signature) body.signature = signature;

        const exec = requireExec(deps.exec);
        const data = await exec.submit({ venue: args.venue, idempotencyKey, body });
        return capPayload(data, submitExtras(data));
      }),
  );

  // ══ EXEC LIFECYCLE ══ the rest of the execution surface: capability discovery, account
  // reads, and the cancel/modify/refresh verbs. cancel and modify BUILD unsigned intents and
  // stop there — exactly like exec_prepare. Nothing here signs (hard rule 7).

  // ── exec_venues ── which paths are actually armed right now. ──────────────────────────
  server.registerTool(
    'exec_venues',
    {
      title: 'List armed execution venues',
      description:
        'List the venues whose EXECUTION paths are armed right now, with per-venue ' +
        'build/submit/cancel/modify/redeem flags and gating notes. Call this BEFORE exec_prepare: ' +
        'a venue can serve catalog and book data yet have no trading route, and paths are armed ' +
        'and switched off over time. This list (GET /v1/exec/venues) works with a `read` or `trade` ' +
        'API key; preparing and submitting real-money orders requires `trade`.',
      annotations: READ_ONLY,
    },
    async () => deps.run(async () => capPayload(await requireExec(deps.exec).listVenues())),
  );

  // ── exec_orders ── this account's executions, fills, positions, and balance. ─────────
  server.registerTool(
    'exec_orders',
    {
      title: 'Read execution orders and account state',
      description:
        "Read THIS account's execution state on one venue. `kind`: `order` (one execution plus " +
        'its fills, by executionId), `list` (executions filtered by `status` open/closed/all), ' +
        "`trades` (this account's fills), `positions` (native path positions, or the " +
        'fills-derived fallback), `balance` (paths without balance access answer an honest 501 ' +
        'NOT_SUPPORTED). Pure reads — nothing is built, signed, or submitted. `limit` and ' +
        '`cursor` apply to `list` and `trades` ONLY: positions and balance are unpaginated server-side, so passing them there is REFUSED rather than silently dropped. ' +
        'For positions or balance, `owner` selects a credentialed venue read that uses the venue ' +
        'credentials in the MCP server env; omit it for the plain read. Credentials are never ' +
        'accepted as arguments.' +
        // 2026-10-29: the execution route returns only a top-level
        // nextCursor, so name that key.
        TOP_CURSOR_SENTENCE,
      inputSchema: {
        venue: venueRequired,
        kind: z
          .enum(['order', 'list', 'trades', 'positions', 'balance'])
          .describe('Which execution read to run.'),
        executionId: z.string().optional().describe('kind=order: the executionId to fetch.'),
        status: z
          .enum(['open', 'closed', 'all'])
          .optional()
          .describe('kind=list: order status filter (default: open).'),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(`kind=list/trades only. Max rows (server-side cap: ${MAX_LIST_LIMIT}).`),
        cursor: z
          .string()
          .optional()
          .describe('kind=list/trades only. Opaque cursor from the prior page.'),
        owner: z
          .string()
          .optional()
          .describe('kind=positions/balance: wallet to read with the configured credentials.'),
        signer: z
          .string()
          .optional()
          .describe('kind=positions/balance, with owner: the EOA that signs for a Safe owner.'),
        marketId: z.string().optional().describe('kind=balance, with owner: venue market id.'),
        parentMarketId: z
          .string()
          .optional()
          .describe('kind=balance, with owner: venue parent market id.'),
        filter: z
          .string()
          .optional()
          .describe('kind=positions, with owner: venue position filter, e.g. open or all.'),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        assertVenue(args.venue);
        const exec = requireExec(deps.exec);
        // Only the two paged reads forward limit/cursor; the exec service ignores them on the
        // others, so accepting them there would advertise paging that does not exist.
        if (
          args.kind !== 'list' &&
          args.kind !== 'trades' &&
          (args.limit !== undefined || args.cursor !== undefined)
        ) {
          rejectUnsupported('exec_orders', args.kind, 'kind=list or kind=trades', {
            limit: args.limit,
            cursor: args.cursor,
          });
        }
        const { owner, signer, marketId, parentMarketId, filter } = args;
        if (
          args.kind !== 'positions' &&
          args.kind !== 'balance' &&
          (owner !== undefined || signer !== undefined)
        ) {
          rejectUnsupported('exec_orders', args.kind, 'kind=positions or kind=balance', {
            owner,
            signer,
          });
        }
        if (args.kind !== 'balance' && (marketId !== undefined || parentMarketId !== undefined)) {
          rejectUnsupported('exec_orders', args.kind, 'kind=balance', {
            marketId,
            parentMarketId,
          });
        }
        if (args.kind !== 'positions' && filter !== undefined) {
          rejectUnsupported('exec_orders', args.kind, 'kind=positions', { filter });
        }
        if (owner !== undefined && fastTrim(owner) === '') {
          throw new Error('owner must not be blank; omit it for an uncredentialed read.');
        }
        if (
          owner === undefined &&
          (signer !== undefined ||
            marketId !== undefined ||
            parentMarketId !== undefined ||
            filter !== undefined)
        ) {
          const needsOwner: string[] = [];
          if (signer !== undefined) needsOwner.push('signer');
          if (marketId !== undefined) needsOwner.push('marketId');
          if (parentMarketId !== undefined) needsOwner.push('parentMarketId');
          if (filter !== undefined) needsOwner.push('filter');
          throw new Error(`${needsOwner.join(', ')} need an owner.`);
        }
        if (args.kind === 'order') {
          if (args.executionId === undefined) throw new Error('kind=order needs an executionId.');
          const executionId = requireExecutionId(args.executionId);
          return capPayload(await exec.getOrder({ venue: args.venue, executionId }));
        }
        if (args.kind === 'balance' || args.kind === 'positions') {
          let accountRead: { venue: string; credentials?: Record<string, unknown> };
          if (owner === undefined) {
            accountRead = { venue: args.venue };
          } else {
            const credentials: Record<string, unknown> = {
              ...requireVenueCredentials(deps, args.venue),
              owner,
            };
            if (signer !== undefined) credentials.signer = signer;
            if (marketId !== undefined) credentials.marketId = marketId;
            if (parentMarketId !== undefined) credentials.parentMarketId = parentMarketId;
            if (filter !== undefined) credentials.filter = filter;
            accountRead = { venue: args.venue, credentials };
          }
          if (args.kind === 'balance') {
            return capPayload(await exec.getBalance(accountRead));
          }
          // Positions are a complete set with no cursor, so they keep today's cap.
          return execEnvelopePayload(await exec.listPositions(accountRead));
        }
        // 2026-10-29: the two paged kinds refetch at a fitting limit.
        const kind = args.kind;
        return fetchPageWithinBudget(
          async (limit) =>
            execPageResult(
              kind === 'list'
                ? await exec.listOrders({
                    venue: args.venue,
                    status: args.status ?? 'open',
                    cursor: args.cursor,
                    limit,
                  })
                : await exec.listTrades({ venue: args.venue, cursor: args.cursor, limit }),
            ),
          clampLimit(args.limit, MAX_LIST_LIMIT, 50),
          stringifyPageResult,
          MAX_RESPONSE_BYTES,
          'exec_orders',
        );
      }),
  );

  // ── exec_refresh ── re-read venue status with the credentials configured on this server. ─
  server.registerTool(
    'exec_refresh',
    {
      title: 'Refresh an execution from the venue',
      description:
        "Re-read one execution's status DIRECTLY from the venue and update the stored record. " +
        'The execution service stores no venue credential, so for venues that need one this tool ' +
        'sends the one in the MCP server env (PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>) for this ' +
        'call only. Credentials are never accepted as arguments. ' +
        'This changes no order — it only refreshes what we know about it. Use it when a submitted ' +
        'order looks stale.',
      inputSchema: {
        venue: venueRequired,
        executionId: z.string().describe('The executionId to refresh.'),
        idempotencyKey: z
          .string()
          .optional()
          .describe('Optional: a refresh is a read and needs no key. Forwarded when supplied.'),
        owner: z.string().optional().describe('Order owner address, for venues that need it.'),
        signer: z
          .string()
          .optional()
          .describe('Order signer address, for venues that need it beside owner.'),
      },
      annotations: PREPARE_ANNOTATIONS,
    },
    async (args) =>
      deps.run(async () => {
        assertVenue(args.venue);
        const executionId = requireExecutionId(args.executionId);
        const idempotencyKey =
          args.idempotencyKey === undefined
            ? undefined
            : requireIdempotencyKey(
                args.idempotencyKey,
                'idempotencyKey must not be blank; omit it instead.',
              );
        const exec = requireExec(deps.exec);
        const body: Record<string, unknown> = {
          ...venueCredentials(deps.venueCredentialEnv ?? EMPTY_CRED_ENV, args.venue),
        };
        if (args.owner !== undefined) body.owner = args.owner;
        if (args.signer !== undefined) body.signer = args.signer;
        return capPayload(
          await exec.refresh({
            venue: args.venue,
            executionId,
            idempotencyKey,
            body,
          }),
        );
      }),
  );

  // ── exec_cancel ── BUILD an unsigned cancel intent (it does NOT cancel). ─────────────
  server.registerTool(
    'exec_cancel',
    {
      title: 'Prepare (build) an UNSIGNED cancel',
      description:
        'BUILD an UNSIGNED cancel intent for an existing execution. This does NOT cancel ' +
        'anything by itself: it returns an unsigned artifact + executionId, exactly like ' +
        'exec_prepare. Sign the returned `unsigned` artifact with YOUR OWN wallet, then relay it ' +
        'with exec_submit. If the status is `signed`, broadcast the transaction yourself. ' +
        'The execution service holds no signing key. Check exec_orders afterwards because ' +
        'the order may have filled before cancellation.',
      inputSchema: {
        venue: venueRequired,
        executionId: z.string().describe('The executionId to cancel (from exec_prepare/submit).'),
        idempotencyKey: z
          .string()
          .describe('Stable client-chosen idempotency key (never auto-generated).'),
        order: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            'Optional venue-shaped cancel-build input, forwarded verbatim. Never put a credential ' +
              'here; it is refused.',
          ),
      },
      annotations: PREPARE_ANNOTATIONS,
    },
    async (args) =>
      deps.run(async () => {
        assertVenue(args.venue);
        assertNoCredentialFields('order', args.order);
        const executionId = requireExecutionId(args.executionId);
        const idempotencyKey = requireIdempotencyKey(args.idempotencyKey);
        const exec = requireExec(deps.exec);
        const data = await exec.cancel({
          venue: args.venue,
          executionId,
          idempotencyKey,
          body: args.order ?? {},
        });
        return capPayload(data, CANCEL_INSTRUCTION_EXTRA);
      }),
  );

  // ── exec_modify ── BUILD an unsigned modify intent (it does NOT modify). ─────────────
  server.registerTool(
    'exec_modify',
    {
      title: 'Prepare (build) an UNSIGNED modify',
      description:
        'BUILD an UNSIGNED modify intent for a RESTING execution (Hyperliquid path). Like ' +
        'exec_cancel this changes nothing on its own: it returns an unsigned artifact to sign ' +
        'with YOUR OWN wallet and relay through exec_submit. Venues without a modify route answer ' +
        'honestly — check exec_venues first.',
      inputSchema: {
        venue: venueRequired,
        executionId: z.string().describe('The resting executionId to modify.'),
        idempotencyKey: z
          .string()
          .describe('Stable client-chosen idempotency key (never auto-generated).'),
        order: z
          .record(z.string(), z.unknown())
          .describe(
            'Venue-shaped modify input (new price/size/order type), forwarded verbatim. Never put ' +
              'a credential here; it is refused.',
          ),
      },
      annotations: PREPARE_ANNOTATIONS,
    },
    async (args) =>
      deps.run(async () => {
        assertVenue(args.venue);
        assertNoCredentialFields('order', args.order);
        assertOrderAmounts(args.venue, args.order);
        const executionId = requireExecutionId(args.executionId);
        const idempotencyKey = requireIdempotencyKey(args.idempotencyKey);
        const exec = requireExec(deps.exec);
        const data = await exec.modify({
          venue: args.venue,
          executionId,
          idempotencyKey,
          body: args.order,
        });
        return capPayload(data, MODIFY_INSTRUCTION_EXTRA);
      }),
  );

  // ── get_funding_artifacts ── funding READS that hand back signable objects. ──────────
  // These are pure GETs, but each response carries a caller-signable / broadcastable transaction
  // (transfer-plan legs, a bridge quote's transactionRequest, a session's unsignedTransaction or
  // unsignedTypedData). Handing those to a server documented as unable to move collateral would
  // make that claim false, so they arm and disarm with the execution surface. The purely
  // informational funding reads stay ungated on get_funding.
  server.registerTool(
    'get_funding_artifacts',
    {
      title: 'Get signable funding artifacts',
      description:
        'Funding and bridge reads that RETURN CALLER-SIGNABLE artifacts. Nothing is signed or ' +
        'broadcast here — every transaction comes back unsigned for YOUR wallet. ' +
        '`kind=transfer-plan` returns the ordered legs to move collateral between two venues ' +
        '(venues are custody islands; nothing moves through Predictefy, and the withdraw leg ' +
        'binds its own timestamp, so request a fresh plan rather than reusing one). ' +
        '`kind=bridge-quote` returns a route quote including unsigned transaction fields. ' +
        '`kind=bridge-session` polls one session, whose payload includes the unsigned payment ' +
        'transaction. For requirements or plain transfer progress use get_funding instead.',
      inputSchema: {
        kind: z
          .enum(['transfer-plan', 'bridge-quote', 'bridge-session'])
          .describe('Which artifact-bearing funding read to run.'),
        fromVenue: z.string().optional().describe('kind=transfer-plan: source venue.'),
        toVenue: z.string().optional().describe('kind=transfer-plan/bridge-quote: destination.'),
        amount: z
          .string()
          .optional()
          .describe('kind=transfer-plan: human decimal amount withdrawn from fromVenue.'),
        owner: z
          .string()
          .optional()
          .describe("kind=transfer-plan: the caller's own address (destination, payer, approver)."),
        exchange: z
          .enum(['ctf', 'neg_risk'])
          .optional()
          .describe('kind=transfer-plan: destination exchange for the final finite approval.'),
        fromChain: z.string().optional().describe('kind=bridge-quote: source chain.'),
        toChain: z.string().optional().describe('kind=bridge-quote: target chain.'),
        fromToken: z.string().optional().describe('kind=bridge-quote: source token address.'),
        fromAmount: z.string().optional().describe('kind=bridge-quote: BASE-unit amount.'),
        fromAddress: z.string().optional().describe('kind=bridge-quote: the payer address.'),
        toToken: z.string().optional().describe('kind=bridge-quote: destination token.'),
        toAddress: z.string().optional().describe('kind=bridge-quote: destination recipient.'),
        slippage: z.string().optional().describe('kind=bridge-quote/transfer-plan: slippage.'),
        sessionId: z.string().optional().describe('kind=bridge-session: the session id to poll.'),
      },
      // A pure read, honestly annotated as one — the GATE, not the annotation, is what keeps a
      // disarmed server free of collateral-moving artifacts.
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        const funding = deps.api.funding;
        if (args.toVenue !== undefined) assertVenue(args.toVenue);
        if (args.kind === 'transfer-plan') {
          if (args.fromVenue !== undefined) assertVenue(args.fromVenue);
          const slippage =
            args.slippage === undefined
              ? undefined
              : requireNonNegativeDecimalString(args.slippage, 'slippage');
          return capPayload(
            await funding.getTransferPlan({
              fromVenue: needFundingField(args.kind, args.fromVenue, 'fromVenue'),
              toVenue: needFundingField(args.kind, args.toVenue, 'toVenue'),
              amount: requirePositiveDecimalString(
                args.amount,
                'amount',
                'kind=transfer-plan needs an amount.',
              ),
              owner: needFundingField(args.kind, args.owner, 'an owner address'),
              exchange: args.exchange,
              slippage,
            }),
            TRANSFER_PLAN_EXTRA,
          );
        }
        if (args.kind === 'bridge-quote') {
          const slippage =
            args.slippage === undefined
              ? undefined
              : requireNonNegativeDecimalString(args.slippage, 'slippage');
          return capPayload(
            await funding.getBridgeQuote({
              fromChain: needFundingField(args.kind, args.fromChain, 'fromChain'),
              fromToken: needFundingField(args.kind, args.fromToken, 'fromToken'),
              fromAmount: requirePositiveBaseUnitString(
                args.fromAmount,
                'fromAmount',
                'kind=bridge-quote needs fromAmount.',
              ),
              fromAddress: needFundingField(args.kind, args.fromAddress, 'fromAddress'),
              toChain: args.toChain,
              toToken: args.toToken,
              toVenue: args.toVenue,
              toAddress: args.toAddress,
              slippage,
            }),
            BRIDGE_QUOTE_EXTRA,
          );
        }
        const sessionId = requirePathSegment(args.sessionId, 'sessionId', {
          missingMessage: 'kind=bridge-session needs a sessionId.',
        });
        return capPayload(await funding.getBridgeSession(sessionId));
      }),
  );

  // ── prepare_funding ── BUILD unsigned funding steps / open a bridge session. ─────────
  server.registerTool(
    'prepare_funding',
    {
      title: 'Prepare unsigned funding steps',
      description:
        'BUILD the caller-signable steps that get collateral onto a venue. Nothing is signed or ' +
        'broadcast here — every transaction comes back UNSIGNED for YOUR wallet. `kind=steps` ' +
        'returns the ordered finite approval/transfer transactions for a venue (Polymarket ' +
        'returns Polygon transactions; Hyperliquid reports first-party spot readiness). ' +
        '`kind=bridge-session` opens a bridge session from a quote — branch on the returned ' +
        '`paymentAction`. `kind=bridge-payment` reports the hash AFTER you broadcast the ' +
        'caller-signed transaction so the provider can track it. Poll progress with get_funding.',
      inputSchema: {
        kind: z
          .enum(['steps', 'bridge-session', 'bridge-payment'])
          .describe('Which funding build to run.'),
        venue: z.string().optional().describe('kind=steps: the venue being funded.'),
        amount: z
          .string()
          .optional()
          .describe('kind=steps (polymarket): positive human decimal, at most six decimals.'),
        exchange: z
          .enum(['ctf', 'neg_risk'])
          .optional()
          .describe('kind=steps (polymarket): destination exchange for the finite approval.'),
        sourceAsset: z
          .enum(['pusd', 'usdce'])
          .optional()
          .describe('kind=steps (polymarket): funding source asset.'),
        recipient: z
          .string()
          .optional()
          .describe('kind=steps (polymarket, usdce): the recipient address.'),
        owner: z
          .string()
          .optional()
          .describe('kind=steps (hyperliquid): master account whose spot balance is read.'),
        targetAmount: z
          .string()
          .optional()
          .describe('kind=steps (hyperliquid): desired first-party spot USDC balance.'),
        fromChain: z.string().optional().describe('kind=bridge-session: source chain.'),
        fromToken: z.string().optional().describe('kind=bridge-session: source token.'),
        fromAmount: z.string().optional().describe('kind=bridge-session: BASE-unit amount.'),
        fromAddress: z.string().optional().describe('kind=bridge-session: the payer address.'),
        toVenue: z
          .enum(['sxbet', 'hyperliquid'])
          .optional()
          .describe('kind=bridge-session: destination venue selected during the quote.'),
        paymentCurrency: z
          .string()
          .optional()
          .describe('kind=bridge-session: CAIP-19 payment currency from the bridge quote.'),
        sessionId: z.string().optional().describe('kind=bridge-payment: the session id.'),
        paymentTransactionHash: z
          .string()
          .optional()
          .describe('kind=bridge-payment: hash of the transaction YOU broadcast.'),
      },
      annotations: MUTATING,
    },
    async (args) =>
      deps.run(async () => {
        const funding = deps.api.funding;
        if (args.kind === 'bridge-payment') {
          const sessionId = requirePathSegment(args.sessionId, 'sessionId', {
            missingMessage: 'kind=bridge-payment needs a sessionId.',
          });
          return capPayload(
            await funding.updateBridgeSessionPayment(sessionId, {
              paymentTransactionHash: needFundingField(
                args.kind,
                args.paymentTransactionHash,
                'a paymentTransactionHash',
              ),
            }),
          );
        }
        if (args.kind === 'bridge-session') {
          const toVenue = args.toVenue;
          if (toVenue === undefined) throw new Error('kind=bridge-session needs a toVenue.');
          return capPayload(
            await funding.createBridgeSession({
              fromChain: needFundingField(args.kind, args.fromChain, 'fromChain'),
              fromToken: needFundingField(args.kind, args.fromToken, 'fromToken'),
              fromAmount: requirePositiveBaseUnitString(
                args.fromAmount,
                'fromAmount',
                'kind=bridge-session needs fromAmount.',
              ),
              fromAddress: needFundingField(args.kind, args.fromAddress, 'fromAddress'),
              toVenue,
              paymentCurrency: needFundingField(args.kind, args.paymentCurrency, 'paymentCurrency'),
            }),
            BRIDGE_SESSION_EXTRA,
          );
        }
        const venue = needFundingField(args.kind, args.venue, 'a venue');
        assertVenue(venue);
        const amount =
          args.amount === undefined
            ? undefined
            : requirePositiveDecimalString(args.amount, 'amount');
        const targetAmount =
          args.targetAmount === undefined
            ? undefined
            : requirePositiveDecimalString(args.targetAmount, 'targetAmount');
        // The SDK types the steps body as a per-venue union; the server validates the real
        // shape and answers honestly, so forward what the caller supplied.
        const steps = await funding.buildFundingSteps({
          venue,
          amount,
          exchange: args.exchange,
          sourceAsset: args.sourceAsset,
          recipient: args.recipient,
          owner: args.owner,
          targetAmount,
        } as Parameters<typeof funding.buildFundingSteps>[0]);
        return capPayload(steps, FUNDING_STEPS_EXTRA);
      }),
  );
}
