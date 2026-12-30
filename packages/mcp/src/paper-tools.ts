// paper-tools.ts — the PAPER-TRADING family (/v1/paper/*): a per-account simulation that takes
// the SAME order parameters as live execution, fills against the real books Predictefy already
// streams, and settles NO money. Nine tools, one per SDK verb, so an agent can run a strategy
// end to end — place, watch fills, read positions, reset — with no venue account, no wallet,
// and no signature anywhere in the loop.
//
// ALWAYS ON (registered beside the platform tools, never behind MCP_ENABLE_TRADE): a paper tool
// cannot reach a venue or move a cent, so that flag would gate nothing. The API decides who may
// use them per call: every route needs a personal key with the `read` or `trade` scope
// (organization keys are refused), and the plan gate carries the per-plan cap on simultaneously
// open orders. A refusal is re-thrown with a note NAMING the key, the plan, or the next call
// (PAPER_ERROR_HINTS) instead of an opaque 401/403/404.
//
// GUARD — why this is LIGHTER than trade-tools' exec_submit (deliberate, not an oversight):
// exec_submit previews unless `confirm: true` because a confirmed call relays a real signed
// order and spends real money. A paper order spends nothing and reaches no venue, so the same
// ceremony would cost an agent a round trip and buy the user nothing. What IS kept:
//   • paper_place_order requires a CALLER-CHOSEN `idempotencyKey` and never mints one (the SDK
//     and the route both demand it). Reusing the key replays the stored order instead of
//     placing a second one — precisely the accident a confirm step would have guarded against.
//   • paper_cancel_order only releases a hold and is undone by placing the order again.
//   • paper_reset_account KEEPS the confirm step: it is the one irreversible call here —
//     working orders are canceled and positions flattened, and nothing brings them back.
// Annotations stay honest either way (writes are never hidden behind a read-only hint), so a
// host that runs its own approval prompt still fires on all three writes.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PredictefyError, type PaperPage, type Predictefy } from '@predictefy/sdk';
import {
  HEADER_UNSAFE_HELP,
  MAX_LIST_LIMIT,
  MAX_RESPONSE_BYTES,
  capPayload,
  clampLimit,
  fetchPageWithinBudget,
  isHeaderSafe,
  type PageResult,
} from './guardrails.js';
import { assertVenue } from './venues.js';
import {
  DESTRUCTIVE,
  MUTATING,
  READ_ONLY,
  TOP_CURSOR_SENTENCE,
  type ToolRunner,
  cursorArg,
  listLimit,
  venueOptional,
  venueRequired,
} from './tool-shared.js';

export interface PaperToolDeps {
  /** The shared per-call rails (time budget, typed-error mapping, key redaction). */
  run: ToolRunner;
  /** The hosted-API SDK client — the ONLY transport these tools use. */
  api: Predictefy;
}

// Match the order route without trimming or rounding values into a different order.
const paperId = z
  .string()
  .regex(/\S/)
  .refine((id) => id.length <= 256, 'At most 256 characters');
const MAX_PAPER_ORDER_SIZE = 999_999_999;
const PAPER_SIZE_GRID_RE = /^-?\d+(?:\.\d{1,6})?$/;
const stringifyPageResult = (result: PageResult): string => JSON.stringify(result);
const SIMULATED_EXTRA: Record<string, unknown> = Object.freeze({ simulated: true });
const RESET_EXTRA: Record<string, unknown> = Object.freeze({ reset: true });
const EMPTY_RESET_PARAMS: { initialCash?: number } = Object.freeze({});

function isOnPaperSizeGrid(size: number): boolean {
  return Number.isSafeInteger(size) || PAPER_SIZE_GRID_RE.test(String(size));
}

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

/** The order statuses the route filters on, kept in the order the lifecycle walks them. */
const ORDER_STATUSES = [
  'open',
  'partially_filled',
  'filled',
  'canceled',
  'expired',
  'rejected',
] as const;

/** The key rule the API enforces on every /v1/paper route. One string, so the tool descriptions
 *  and the refusal notes cannot drift apart or push a user to mint a real-money `trade` key. */
const PAPER_KEY_RULE =
  'Paper trading needs a personal API key with the `read` or `trade` scope; organization keys ' +
  'are refused. Only real-money orders need the `trade` scope.';

/** What an agent can DO about the refusals this family returns. The shared runner already
 *  prints `CODE: message (requestId: …)`; each note adds the fact the wire envelope leaves
 *  implicit: which key works, which plan gate, or which tool to call next. */
const PAPER_ERROR_HINTS: Record<string, string> = {
  UNAUTHORIZED: `check that PREDICTEFY_API_KEY holds a current key. ${PAPER_KEY_RULE}`,
  SCOPE_MISSING:
    `${PAPER_KEY_RULE} Create a new personal key in the console (every new key can read). ` +
    'GET /v1/auth/scopes lists the scopes this key has.',
  ORG_KEY_NOT_ALLOWED: `switch PREDICTEFY_API_KEY to a personal key. ${PAPER_KEY_RULE}`,
  PLAN_REQUIRED:
    "this account's plan does not currently grant paper trading; the message above names the " +
    'minimum plan. Plans differ only in how many paper orders may be open at once.',
  ROUTE_NOT_FOUND:
    'the /v1/paper family is not mounted on this API origin (or this key cannot reach it). ' +
    'Check PREDICTEFY_API_URL points at the hosted API.',
  PAPER_WORKING_ORDER_CAP:
    'the plan cap counts only orders that are open or partially filled — free one with ' +
    'paper_list_orders (status=open) then paper_cancel_order, or move to a plan with a bigger cap.',
  PAPER_NO_LIVE_BOOK:
    'no live book is captured for that outcome, so nothing could ever fill the order. This is a ' +
    'refusal, not a verdict on your order: check get_orderbook and pick an outcome with depth.',
  PAPER_INSUFFICIENT_CASH:
    'free cash is `cash - reserved` on paper_account — cancel a working order to release its ' +
    'hold, or restart the simulation with paper_reset_account.',
  PAPER_ORDER_NOT_FOUND:
    'paper orders are per-account: an id belonging to another account (or minted under another ' +
    'key) never resolves here.',
};

const PAPER_ERROR_HINT_MAP: ReadonlyMap<string, string> = new Map(
  Object.entries(PAPER_ERROR_HINTS),
);

function enrichPaperError(err: unknown): never {
  if (!(err instanceof PredictefyError)) throw err;
  const hint = PAPER_ERROR_HINT_MAP.get(err.code);
  if (hint === undefined) throw err;
  throw new PredictefyError({
    status: err.status,
    code: err.code,
    message: `${err.message} \u2014 ${hint}`,
    retryable: err.retryable,
    requestId: err.requestId,
    exchange: err.exchange,
  });
}

/** Run one paper API call, re-throwing a KNOWN refusal with its actionable note appended.
 *  Rebuilt as a PredictefyError so the shared runner still prints the code and the requestId;
 *  anything unrecognized is re-thrown untouched rather than dressed up. */
function withPaperHints<T>(work: () => Promise<T>): Promise<T> {
  try {
    return work().catch(enrichPaperError);
  } catch (err) {
    enrichPaperError(err);
  }
}

/** 2026-10-29: normalize a paper page. Key order matches the old
 *  serializer, so a fitting page stays byte-identical. */
function paperPageResult<T>(page: PaperPage<T>): PageResult {
  const result: Record<string, unknown> = {};
  if (page.total !== undefined) result.total = page.total;
  if (page.nextCursor !== undefined) result.nextCursor = page.nextCursor;
  result.data = page.data;
  return result as PageResult;
}

/** 2026-10-29: serialize a paper list page through the byte-budget helper.
 *  An oversized page is fetched AGAIN at the largest fitting limit, so its own cursor
 *  continues exactly after the last row shown. */
function paperPagePayload<T>(
  fetchPage: (limit: number) => Promise<PaperPage<T>>,
  requestedLimit: number,
  tool: string,
): Promise<string> {
  return fetchPageWithinBudget(
    async (limit) => paperPageResult(await fetchPage(limit)),
    requestedLimit,
    stringifyPageResult,
    MAX_RESPONSE_BYTES,
    tool,
  );
}

/** Reject an empty order id before the wire: `/v1/paper/orders//cancel` is not this route. */
function requireOrderId(orderId: string, tool: string): string {
  const len = orderId.length;
  if (len === 0) throw new Error(`${tool} needs the orderId of one of YOUR paper orders.`);
  if (
    isPrintableAsciiNonSpace(orderId.charCodeAt(0)) &&
    isPrintableAsciiNonSpace(orderId.charCodeAt(len - 1))
  ) {
    return orderId;
  }
  const trimmed = orderId.trim();
  if (!trimmed) throw new Error(`${tool} needs the orderId of one of YOUR paper orders.`);
  if (trimmed !== orderId) throw new Error('orderId must not be whitespace-padded.');
  return orderId;
}

/** Register the nine paper-trading tools. Always on — see the guard note at the top. */
export function registerPaperTools(server: McpServer, deps: PaperToolDeps): void {
  /** deps.run with the paper error notes layered in. Every tool below goes through this. */
  const run: ToolRunner = (work) => deps.run(() => withPaperHints(work));

  // ── paper_account ── the virtual cash account, created on first touch. ────────────────
  server.registerTool(
    'paper_account',
    {
      title: 'Read the paper trading account',
      description:
        "Read THIS account's simulated USD balance. The account is created on first touch, so " +
        'this never 404s for an entitled caller. `reserved` is a HOLD inside `cash` (open buy ' +
        'orders plus their fees), so FREE cash is `cash - reserved`. `equity` is cash plus the ' +
        'marked value of open positions, and is null when any position cannot be marked — an ' +
        `honest null, never a guessed number. ${PAPER_KEY_RULE}`,
      annotations: READ_ONLY,
    },
    async () => run(async () => capPayload(await deps.api.paperAccount())),
  );

  // ── paper_reset_account ── the one IRREVERSIBLE call: previews unless confirmed. ──────
  server.registerTool(
    'paper_reset_account',
    {
      title: 'Reset the paper trading account',
      description:
        'Restart the simulation: every working order is CANCELED and every position is ' +
        'FLATTENED, then cash returns to the baseline. Fills and realized PnL are KEPT as ' +
        'history. DRY RUN BY DEFAULT — without `confirm: true` nothing is reset. This is the ' +
        'only paper call that cannot be undone: no re-call restores the orders and positions it ' +
        'discarded. Pass `initialCash` to change the baseline, or omit it to reuse the current one.',
      inputSchema: {
        initialCash: z
          .number()
          .optional()
          .describe(
            'New starting balance in USD (must be > 0). Omit to reuse the current baseline.',
          ),
        confirm: z
          .boolean()
          .optional()
          .describe(
            'MUST be exactly true to actually reset. Omitted or false = PREVIEW (nothing is reset).',
          ),
      },
      annotations: DESTRUCTIVE,
    },
    async (args) =>
      run(async () => {
        // Rejected here so a typo never costs a round trip; the route enforces it too.
        if (args.initialCash !== undefined && !(args.initialCash > 0)) {
          throw new Error('initialCash must be greater than 0.');
        }
        // ONLY the literal boolean true resets — omitted, false, or anything else previews.
        if (args.confirm !== true) {
          return capPayload(
            { dryRun: true, willReset: false, initialCash: args.initialCash ?? null },
            {
              note:
                'DRY RUN — nothing was reset. Re-call paper_reset_account with confirm:true to ' +
                'cancel every working order, flatten every position, and restore the cash ' +
                'baseline. Fills stay as history.',
            },
          );
        }
        const params =
          args.initialCash === undefined ? EMPTY_RESET_PARAMS : { initialCash: args.initialCash };
        return capPayload(await deps.api.resetPaperAccount(params), RESET_EXTRA);
      }),
  );

  // ── paper_place_order ── place a SIMULATED order. No money, no venue, no signature. ───
  server.registerTool(
    'paper_place_order',
    {
      title: 'Place a simulated (paper) order',
      description:
        'Place a SIMULATED order — no money moves, nothing reaches the venue, and no signature ' +
        'is ever produced. It takes the same parameters as a live order and is filled by the ' +
        'paper engine against the real book. `idempotencyKey` is REQUIRED and is never generated ' +
        'for you: REUSE the same key when you retry (a fresh key places a SECOND order; the ' +
        'stored one replays instead). A buy holds price × size plus its fee out of free cash; a ' +
        'sell may not exceed the size you hold and have not already offered (no shorting). ' +
        'Refusals name themselves: PAPER_WORKING_ORDER_CAP (plan cap on simultaneously open ' +
        'orders), PAPER_INSUFFICIENT_CASH, PAPER_MARKET_CLOSED, and PAPER_NO_LIVE_BOOK when no ' +
        `live book is captured for the outcome. ${PAPER_KEY_RULE}`,
      inputSchema: {
        venue: venueRequired,
        marketId: paperId.describe('Unified market id (from search_markets / get_market).'),
        outcomeId: paperId.describe(
          'Unified outcome id to trade (from market.outcomes[].outcomeId).',
        ),
        side: z
          .enum(['buy', 'sell'])
          .describe('buy opens or adds; sell may never exceed the size held (no shorting in v1).'),
        price: z
          .number()
          .describe(
            'Limit price as a PROBABILITY in (0, 1], on the market tick grid (0.01 when the ' +
              'market publishes no tickSize). Off-grid prices are rejected, never rounded.',
          ),
        size: z
          .number()
          .max(MAX_PAPER_ORDER_SIZE)
          .refine(isOnPaperSizeGrid, 'size must be on the 0.000001 share grid')
          .describe(
            'Contracts/shares to order, on the 0.000001 share grid. Rejected, never rounded.',
          ),
        tif: z.enum(['GTC', 'IOC', 'FOK']).optional().describe('Time in force (default GTC).'),
        expiresAt: z.iso
          .datetime({ offset: true })
          .refine((value) => Date.parse(value) > Date.now(), 'expiresAt must be in the future')
          .optional()
          .describe('ISO-8601 timestamp in the FUTURE at which the order expires.'),
        clientOrderId: paperId
          .optional()
          .describe('Your own label for the order; echoed back on every read of it.'),
        idempotencyKey: z
          .string()
          .describe(
            'REQUIRED stable client-chosen key (never auto-generated). Reuse the SAME key on a ' +
              'retry — a new key places a SECOND order.',
          ),
      },
      annotations: MUTATING,
    },
    async (args) =>
      run(async () => {
        assertVenue(args.venue); // unknown venue → rejected BEFORE any upstream call
        // Cheap sanity on the two values that carry the order's whole meaning. The route owns
        // the price grid check because only it knows the market's tickSize.
        if (!(args.price > 0 && args.price <= 1)) {
          throw new Error('price must be a probability in (0, 1].');
        }
        if (!(args.size > 0))
          throw new Error('size must be a positive number of contracts/shares.');
        const idempotencyKey = fastTrim(args.idempotencyKey);
        if (!idempotencyKey) {
          throw new Error(
            'idempotencyKey is required (a stable client-chosen key) \u2014 reuse it when you retry.',
          );
        }
        // The key travels as a header; one fetch cannot send would read as a retryable outage.
        if (!isHeaderSafe(idempotencyKey)) throw new Error(`idempotencyKey ${HEADER_UNSAFE_HELP}.`);
        const orderParams: Parameters<Predictefy['placePaperOrder']>[0] = {
          venue: args.venue,
          marketId: args.marketId,
          outcomeId: args.outcomeId,
          side: args.side,
          price: args.price,
          size: args.size,
          idempotencyKey,
        };
        if (args.tif !== undefined) orderParams.tif = args.tif;
        if (args.expiresAt !== undefined) orderParams.expiresAt = args.expiresAt;
        if (args.clientOrderId !== undefined) orderParams.clientOrderId = args.clientOrderId;
        const order = await deps.api.placePaperOrder(orderParams);
        return capPayload(order, SIMULATED_EXTRA);
      }),
  );

  // ── paper_list_orders ── this account's own orders, newest first. ─────────────────────
  server.registerTool(
    'paper_list_orders',
    {
      title: 'List paper orders',
      description:
        "List THIS account's simulated orders, newest first, filtered by `status` and/or " +
        '`venue`. Cursor-paged: pass the returned `nextCursor` back as `cursor` for the next ' +
        'page (the cursor pins the filters it was issued for, so do not change them mid-walk). ' +
        'Use `status=open` to find what is holding cash or filling the plan cap; `fills` are ' +
        'NOT included here — read one order with paper_get_order for those.' +
        TOP_CURSOR_SENTENCE,
      inputSchema: {
        status: z
          .enum(ORDER_STATUSES)
          .optional()
          .describe('Order status filter. open + partially_filled are the WORKING ones.'),
        venue: venueOptional,
        cursor: cursorArg,
        limit: listLimit,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        if (args.venue !== undefined) assertVenue(args.venue);
        const requestedLimit = clampLimit(args.limit, MAX_LIST_LIMIT, 50);
        const baseParams: Parameters<Predictefy['listPaperOrders']>[0] = {
          limit: requestedLimit,
        };
        if (args.status !== undefined) baseParams.status = args.status;
        if (args.venue !== undefined) baseParams.venue = args.venue;
        if (args.cursor !== undefined) baseParams.cursor = args.cursor;
        // 2026-10-29: refetch the same page at a fitting limit.
        return paperPagePayload(
          (limit) =>
            deps.api.listPaperOrders(
              limit === requestedLimit ? baseParams : { ...baseParams, limit },
            ),
          requestedLimit,
          'paper_list_orders',
        );
      }),
  );

  // ── paper_get_order ── one owned order, WITH its fills. ───────────────────────────────
  server.registerTool(
    'paper_get_order',
    {
      title: 'Read one paper order with its fills',
      description:
        'Read ONE of your simulated orders together with its `fills` — the only read that ' +
        'carries them per order. Each fill states its price, size, fee, the `liquidity` it took ' +
        "or made, and the `rule` that produced it. An id that is not this account's answers " +
        "PAPER_ORDER_NOT_FOUND (404) rather than leaking another account's order.",
      inputSchema: {
        orderId: z.string().describe('The paper order id (from paper_place_order or the list).'),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () =>
        capPayload(await deps.api.getPaperOrder(requireOrderId(args.orderId, 'paper_get_order'))),
      ),
  );

  // ── paper_cancel_order ── cancel a WORKING order and release its hold. ────────────────
  server.registerTool(
    'paper_cancel_order',
    {
      title: 'Cancel a working paper order',
      description:
        'Cancel one WORKING simulated order and release the unspent hold back to free cash. ' +
        'Already-filled size stays filled — a cancel never unwinds a fill. An order that has ' +
        'already reached a terminal status answers PAPER_ORDER_NOT_OPEN (409), and an id that ' +
        "is not this account's answers PAPER_ORDER_NOT_FOUND (404). No `confirm` step: nothing " +
        'is at risk and the order can simply be placed again.',
      inputSchema: {
        orderId: z.string().describe('The paper order id to cancel.'),
      },
      // Removes caller-owned working state, so it is annotated destructive even though a paper
      // cancel costs nothing — an honest over-warning beats a host trusting a softer hint.
      annotations: DESTRUCTIVE,
    },
    async (args) =>
      run(async () =>
        capPayload(
          await deps.api.cancelPaperOrder(requireOrderId(args.orderId, 'paper_cancel_order')),
        ),
      ),
  );

  // ── paper_list_fills ── every simulated fill for the account. ─────────────────────────
  server.registerTool(
    'paper_list_fills',
    {
      title: 'List paper fills',
      description:
        'Every simulated fill on THIS account, newest first, across all orders — the tape a ' +
        'backtest reads. Cursor-paged via `nextCursor` → `cursor`. Each row carries the price, ' +
        'size, and fee actually charged, plus `feeModel`: `verified` and `per_market` are ' +
        'priced fees, while `unverified` is a LABELLED zero, never a silent one.' +
        TOP_CURSOR_SENTENCE,
      inputSchema: {
        cursor: cursorArg,
        limit: listLimit,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      run(async () => {
        const requestedLimit = clampLimit(args.limit, MAX_LIST_LIMIT, 50);
        const baseParams: Parameters<Predictefy['listPaperFills']>[0] =
          args.cursor === undefined
            ? { limit: requestedLimit }
            : { limit: requestedLimit, cursor: args.cursor };
        // 2026-10-29: refetch the same page at a fitting limit.
        return paperPagePayload(
          (limit) =>
            deps.api.listPaperFills(
              limit === requestedLimit ? baseParams : { ...baseParams, limit },
            ),
          requestedLimit,
          'paper_list_fills',
        );
      }),
  );

  // ── paper_positions ── per-outcome size, cost, and a catalog mark. ────────────────────
  server.registerTool(
    'paper_positions',
    {
      title: 'Read paper positions',
      description:
        'Per-outcome simulated positions: size, average cost, realized PnL, and a `mark` taken ' +
        'from the catalog (`markSource`). `mark` and `unrealizedPnl` are null when the outcome ' +
        'cannot be marked right now — an honest null rather than a stale or invented price. ' +
        'Not paged: this is the full position set.',
      annotations: READ_ONLY,
    },
    async () => run(async () => capPayload(await deps.api.paperPositions())),
  );

  // ── paper_portfolio ── account + positions + totals, from ONE consistent snapshot. ────
  server.registerTool(
    'paper_portfolio',
    {
      title: 'Read the paper portfolio',
      description:
        'The whole simulated book in ONE call: the cash account, every position, and the ' +
        'totals (equity, realized and unrealized PnL) — all from a single consistent snapshot ' +
        '(`asOf`), so cash and marks can never come from two different moments. Prefer this ' +
        'over calling paper_account and paper_positions separately. Totals that depend on an ' +
        'unmarkable position are null, never guessed.',
      annotations: READ_ONLY,
    },
    async () => run(async () => capPayload(await deps.api.paperPortfolio())),
  );
}
