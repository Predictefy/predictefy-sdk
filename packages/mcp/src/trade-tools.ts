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
import { PRODUCT_VENUES, assertVenue } from './venues.js';
import {
  MAX_LIST_LIMIT,
  MAX_RESPONSE_BYTES,
  capPayload,
  clampLimit,
  fetchPageWithinBudget,
  type PageResult,
} from './guardrails.js';
import { ExecHttpError, type ExecClient, type ExecListEnvelope } from './exec-client.js';
import { MUTATING, READ_ONLY, TOP_CURSOR_SENTENCE, rejectUnsupported } from './tool-shared.js';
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
  /** The isolated execution-service client. undefined when MCP_EXEC_BASE_URL is unset —
   *  prepare/submit then fail closed with a clear "not configured" error. */
  exec: ExecClient | undefined;
  /** The hosted-API SDK client. Funding/bridge BUILDS live on the reads origin, not the exec
   *  origin, but they are trade-adjacent (they move collateral toward a venue) so they arm and
   *  disarm with the rest of this surface. */
  api: Predictefy;
  /** Board #94 opt-in local signer: set only with MCP_ENABLE_TRADE + PREDICTEFY_EVM_PRIVATE_KEY. */
  localSigning?: LocalSigning;
}

/** prepare/submit need the exec service; fail closed (never silently no-op) when unwired. */
function requireExec(exec: ExecClient | undefined): ExecClient {
  if (!exec) {
    throw new Error(
      'execution service is not configured — set MCP_EXEC_BASE_URL to enable exec_prepare/exec_submit.',
    );
  }
  return exec;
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
        return capPayload(
          {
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
            ...(bookEvidence.bookProvenance !== undefined
              ? { bookProvenance: bookEvidence.bookProvenance }
              : {}),
          },
          {
            note: quotePreviewNote(bookEvidence),
          },
        );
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
              'the execution BUILD endpoint.',
          ),
      },
      annotations: PREPARE_ANNOTATIONS,
    },
    async (args) =>
      deps.run(async () => {
        assertVenue(args.venue);
        const idempotencyKey = args.idempotencyKey.trim();
        if (!idempotencyKey) {
          throw new Error('idempotencyKey is required (a stable client-chosen key).');
        }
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
        'broadcast the transaction.',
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
              'PREDICTEFY_EVM_PRIVATE_KEY is set in the MCP server env (local signing).',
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
        credentials: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            'Venue-specific submit fields (e.g. Polymarket CLOB apiKey/apiSecret/apiPassphrase). ' +
              'Forwarded to the venue relay, never persisted by the server.',
          ),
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
      deps.run(async () => {
        assertVenue(args.venue);
        // Submit ALWAYS requires the CLIENT-signed artifact — a prepare-only intent has no
        // signature, so a submit without one is meaningless (checked even for a dry run so the
        // preview reflects a real, signed submission).
        const executionId = args.executionId.trim();
        const signature = args.signature?.trim();
        if (!executionId) throw new Error('executionId is required (from exec_prepare).');
        // Board #94: an omitted signature selects opt-in local signing when it is configured.
        const local = signature === undefined ? deps.localSigning : undefined;
        if (!local && !signature) {
          throw new Error(
            'signature is required: sign the exec_prepare `unsigned` artifact with your own ' +
              'wallet, or set PREDICTEFY_EVM_PRIVATE_KEY in the MCP server env to sign locally.',
          );
        }
        const idempotencyKey = args.idempotencyKey.trim();
        if (!idempotencyKey) {
          throw new Error('idempotencyKey is required (a stable client-chosen key).');
        }
        if (local) {
          const artifactDigest = args.artifactDigest?.trim() ?? '';
          const input = { ...args, executionId, idempotencyKey, artifactDigest };
          return submitLocally(local, () => requireExec(deps.exec), input);
        }

        // DRY-RUN DEFAULT (rail #9): ONLY the literal boolean true submits — anything else
        // (omitted, false, a truthy string that zod already rejected) sends NOTHING.
        if (args.confirm !== true) {
          return capPayload(
            {
              dryRun: true,
              willSubmit: false,
              venue: args.venue,
              executionId,
              signaturePresent: true, // never echo the signature itself in a preview
              idempotencyKey,
            },
            {
              note:
                'DRY RUN — nothing was submitted. Re-call exec_submit with confirm:true to relay ' +
                'this client-signed order to the venue.',
            },
          );
        }

        // The signed artifact relayed to the exec service: venue creds FIRST so the
        // VALIDATED executionId/signature/owner always win — a caller can never shadow them
        // by smuggling those keys inside `credentials`.
        const body: Record<string, unknown> = {
          ...(args.credentials ?? {}),
          executionId,
          signature,
        };
        if (args.owner !== undefined) body.owner = args.owner;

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
        'For positions or balance, optional `credentials` select a transient POST read without an idempotency key; omitting them keeps GET.' +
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
          .optional()
          .describe(`kind=list/trades only. Max rows (server-side cap: ${MAX_LIST_LIMIT}).`),
        cursor: z
          .string()
          .optional()
          .describe('kind=list/trades only. Opaque cursor from the prior page.'),
        credentials: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            'kind=positions/balance only: caller venue credentials, used once and never stored. PRED needs owner, signer, accessToken; balance also accepts marketId and parentMarketId.',
          ),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      deps.run(async () => {
        assertVenue(args.venue);
        const exec = requireExec(deps.exec);
        // Only the two paged reads forward limit/cursor; the exec service ignores them on the
        // others, so accepting them there would advertise paging that does not exist.
        if (args.kind !== 'list' && args.kind !== 'trades') {
          rejectUnsupported('exec_orders', args.kind, 'kind=list or kind=trades', {
            limit: args.limit,
            cursor: args.cursor,
          });
        }
        if (args.kind !== 'positions' && args.kind !== 'balance') {
          rejectUnsupported('exec_orders', args.kind, 'kind=positions or kind=balance', {
            credentials: args.credentials,
          });
        }
        const accountRead = {
          venue: args.venue,
          ...(args.credentials === undefined ? {} : { credentials: args.credentials }),
        };
        if (args.kind === 'order') {
          const executionId = args.executionId?.trim();
          if (!executionId) throw new Error('kind=order needs an executionId.');
          return capPayload(await exec.getOrder({ venue: args.venue, executionId }));
        }
        if (args.kind === 'balance') {
          return capPayload(await exec.getBalance(accountRead));
        }
        // Positions are a complete set with no cursor, so they keep today's cap.
        if (args.kind === 'positions') {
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
          (result) => JSON.stringify(result),
          MAX_RESPONSE_BYTES,
          'exec_orders',
        );
      }),
  );

  // ── exec_refresh ── re-read venue status with the caller's TRANSIENT credential. ─────
  server.registerTool(
    'exec_refresh',
    {
      title: 'Refresh an execution from the venue',
      description:
        "Re-read one execution's status DIRECTLY from the venue and update the stored record. " +
        'The execution service stores no venue credential, so venues that need one take it here ' +
        'as a transient `credentials` object that is used for this call and never persisted. ' +
        'This changes no order — it only refreshes what we know about it. Use it when a submitted ' +
        'order looks stale.',
      inputSchema: {
        venue: venueRequired,
        executionId: z.string().describe('The executionId to refresh.'),
        idempotencyKey: z
          .string()
          .describe('Stable client-chosen idempotency key (never auto-generated).'),
        credentials: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            'Venue-specific read credentials (e.g. Polymarket CLOB apiKey/apiSecret/' +
              'apiPassphrase). Forwarded for this call only, never stored.',
          ),
      },
      annotations: PREPARE_ANNOTATIONS,
    },
    async (args) =>
      deps.run(async () => {
        assertVenue(args.venue);
        const executionId = args.executionId.trim();
        const idempotencyKey = args.idempotencyKey.trim();
        if (!executionId) throw new Error('executionId is required.');
        if (!idempotencyKey) {
          throw new Error('idempotencyKey is required (a stable client-chosen key).');
        }
        const exec = requireExec(deps.exec);
        return capPayload(
          await exec.refresh({
            venue: args.venue,
            executionId,
            idempotencyKey,
            body: args.credentials ?? {},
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
          .describe('Optional venue-shaped cancel-build input, forwarded verbatim.'),
      },
      annotations: PREPARE_ANNOTATIONS,
    },
    async (args) =>
      deps.run(async () => {
        assertVenue(args.venue);
        const executionId = args.executionId.trim();
        const idempotencyKey = args.idempotencyKey.trim();
        if (!executionId) throw new Error('executionId is required.');
        if (!idempotencyKey) {
          throw new Error('idempotencyKey is required (a stable client-chosen key).');
        }
        const exec = requireExec(deps.exec);
        const data = await exec.cancel({
          venue: args.venue,
          executionId,
          idempotencyKey,
          body: args.order ?? {},
        });
        return capPayload(data, {
          instruction:
            'UNSIGNED cancel built — NOTHING has been cancelled yet. Sign the `unsigned` artifact ' +
            'with YOUR OWN wallet, then call exec_submit with { executionId, signature, … }.',
        });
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
          .describe('Venue-shaped modify input (new price/size/order type), forwarded verbatim.'),
      },
      annotations: PREPARE_ANNOTATIONS,
    },
    async (args) =>
      deps.run(async () => {
        assertVenue(args.venue);
        const executionId = args.executionId.trim();
        const idempotencyKey = args.idempotencyKey.trim();
        if (!executionId) throw new Error('executionId is required.');
        if (!idempotencyKey) {
          throw new Error('idempotencyKey is required (a stable client-chosen key).');
        }
        const exec = requireExec(deps.exec);
        const data = await exec.modify({
          venue: args.venue,
          executionId,
          idempotencyKey,
          body: args.order,
        });
        return capPayload(data, {
          instruction:
            'UNSIGNED modify built — NOTHING has changed yet. Sign the `unsigned` artifact with ' +
            'YOUR OWN wallet, then call exec_submit with { executionId, signature, … }.',
        });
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
        const need = (value: string | undefined, field: string): string => {
          if (value === undefined) throw new Error(`kind=${args.kind} needs ${field}.`);
          return value;
        };
        if (args.kind === 'transfer-plan') {
          return capPayload(
            await funding.getTransferPlan({
              fromVenue: need(args.fromVenue, 'fromVenue'),
              toVenue: need(args.toVenue, 'toVenue'),
              amount: need(args.amount, 'an amount'),
              owner: need(args.owner, 'an owner address'),
              exchange: args.exchange,
              slippage: args.slippage,
            }),
            {
              instruction:
                'Every leg is UNSIGNED and signed + submitted by YOU, in order. The withdraw leg ' +
                'binds its own timestamp — request a fresh plan rather than reusing an old one.',
            },
          );
        }
        if (args.kind === 'bridge-quote') {
          return capPayload(
            await funding.getBridgeQuote({
              fromChain: need(args.fromChain, 'fromChain'),
              fromToken: need(args.fromToken, 'fromToken'),
              fromAmount: need(args.fromAmount, 'fromAmount'),
              fromAddress: need(args.fromAddress, 'fromAddress'),
              toChain: args.toChain,
              toToken: args.toToken,
              toVenue: args.toVenue,
              toAddress: args.toAddress,
              slippage: args.slippage,
            }),
            { instruction: 'Quote only. Any transaction fields returned are UNSIGNED.' },
          );
        }
        return capPayload(await funding.getBridgeSession(need(args.sessionId, 'a sessionId')));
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
        const need = (value: string | undefined, field: string): string => {
          if (value === undefined) throw new Error(`kind=${args.kind} needs ${field}.`);
          return value;
        };
        if (args.kind === 'bridge-payment') {
          return capPayload(
            await funding.updateBridgeSessionPayment(need(args.sessionId, 'a sessionId'), {
              paymentTransactionHash: need(args.paymentTransactionHash, 'a paymentTransactionHash'),
            }),
          );
        }
        if (args.kind === 'bridge-session') {
          const toVenue = args.toVenue;
          if (toVenue === undefined) throw new Error('kind=bridge-session needs a toVenue.');
          return capPayload(
            await funding.createBridgeSession({
              fromChain: need(args.fromChain, 'fromChain'),
              fromToken: need(args.fromToken, 'fromToken'),
              fromAmount: need(args.fromAmount, 'fromAmount'),
              fromAddress: need(args.fromAddress, 'fromAddress'),
              toVenue,
              paymentCurrency: need(args.paymentCurrency, 'paymentCurrency'),
            }),
            {
              instruction:
                'Branch on `paymentAction`: signAndSendTransaction means sign and broadcast ' +
                '`unsignedTransaction` yourself, then report the hash with kind=bridge-payment.',
            },
          );
        }
        const venue = need(args.venue, 'a venue');
        assertVenue(venue);
        // The SDK types the steps body as a per-venue union; the server validates the real
        // shape and answers honestly, so forward what the caller supplied.
        const steps = await funding.buildFundingSteps({
          venue,
          amount: args.amount,
          exchange: args.exchange,
          sourceAsset: args.sourceAsset,
          recipient: args.recipient,
          owner: args.owner,
          targetAmount: args.targetAmount,
        } as Parameters<typeof funding.buildFundingSteps>[0]);
        return capPayload(steps, {
          instruction:
            'These transactions are UNSIGNED. Sign and broadcast each one IN ORDER with your own ' +
            'wallet; the server holds no key and broadcasts nothing.',
        });
      }),
  );
}
