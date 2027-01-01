// venues.ts — the venue registry behind list_venues and input validation.
// The 17 IMPLEMENTED product venues only: kalshi-demo (sandbox) and metaculus
// (license-deferred, D-W4-Metaculus) are NEVER listed. Typed against the SDK's
// Exchange union so venue drift is a compile error; notes mirror
// docs/venue-capabilities.md. A `dark` row stays here with honest notes but is
// absent from PRODUCT_VENUES, so list_venues advertises the 16 SERVED venues.
import {
  NOVIG_CALLER_SIGNED_HEADER_NAMES,
  buildApproveAgent,
  makeHyperliquidSigner,
  signNovigCallerRequest,
  type Exchange,
} from '@predictefy/sdk';

export interface VenueInfo {
  /**
   * 'real-clob' = executable price-level depth; 'emulated' = reconstructed top-of-book.
   * Venue-level, like `GET /api/{exchange}/has`: where the trading model varies per market
   * (limitless, myriad) 'real-clob' means SOME markets serve a real book — the note says which,
   * and each book response carries its own `synthetic` flag.
   */
  book: 'real-clob' | 'emulated';
  /** Whether a verified public recent-trades tape is served (get_trades works). */
  publicTrades: boolean;
  /** Short capability note surfaced to agents via list_venues. */
  notes: string;
  /** True when the venue is implemented but NOT served on this deployment. Served venues omit
   *  the field, so list_venues rows keep their shape. Mirrors DARK_VENUES in
   *  the hosted venue registry — this package is published and cannot depend on
   *  that private workspace registry. */
  dark?: boolean;
}

/** Capability notes per product venue (source: docs/venue-capabilities.md). */
export const VENUES: Record<Exchange, VenueInfo> = {
  polymarket: {
    book: 'real-clob',
    publicTrades: true,
    notes: 'Real CLOB depth; public trades tape; deep OHLCV history backfill.',
  },
  kalshi: {
    book: 'real-clob',
    publicTrades: true,
    notes:
      'Real CLOB depth (order book needs server-side venue credentials); public trades tape; deep history backfill.',
  },
  // DARK 2026-09-02 (owner ruling): implemented end to end but not served without a commercial
  // API agreement, so it is absent from PRODUCT_VENUES and from list_venues. The row stays for
  // the record — an agent that names smarkets anyway reaches the deployment and gets its own
  // EXCHANGE_NOT_AVAILABLE, which is more honest than a local "unknown venue" and cannot go
  // stale if smarkets is served again.
  smarkets: {
    book: 'real-clob',
    publicTrades: true,
    dark: true,
    notes:
      'DARK — implemented but NOT served on this deployment (no commercial API agreement; owner ruling 2026-09-02), so every smarkets call answers EXCHANGE_NOT_AVAILABLE. Implemented capability, on the record: real CLOB depth with delayed quotes; public trades tape (contract-keyed, five most recent fills per outcome).',
  },
  opinion: {
    book: 'real-clob',
    publicTrades: false,
    notes: 'Real CLOB depth (venue key held server-side); no public trades tape.',
  },
  hyperliquid: {
    book: 'real-clob',
    publicTrades: true,
    notes: 'Real CLOB depth (l2Book); public trades tape.',
  },
  limitless: {
    book: 'real-clob',
    publicTrades: true,
    notes:
      'CLOB-scoped surface; depth is per-market (AMM/group markets have none); public trades tape.',
  },
  polymarket_us: {
    book: 'real-clob',
    publicTrades: false,
    notes:
      'Real CLOB depth behind a ~30s CDN cache (book data may lag asOf); no public trades tape.',
  },
  myriad: {
    book: 'real-clob',
    publicTrades: true,
    notes:
      'Dual model. Order Book markets (`myriad:ob:*`) serve native CLOB depth, AMM markets an emulated top-of-book level (indicative only); public trades tape.',
  },
  gemini: {
    book: 'real-clob',
    publicTrades: true,
    notes:
      'Real sized CLOB depth from the keyless book endpoint (NO is the exact binary complement, sizes carried). This depth went live on 2026-08-16, replacing the emulated catalog top-of-book; public trades tape (YES-denominated; NO is the exact complement).',
  },
  rain: {
    book: 'emulated',
    publicTrades: false,
    notes:
      'On-chain spot prices (Arbitrum) with a one-level synthetic book (indicative only); no public trades tape.',
  },
  predictfun: {
    book: 'real-clob',
    publicTrades: true,
    notes:
      'Dual-protocol CLOB on BNB Chain (BSC): LEGACY CTF Exchange contracts and PREDICT Exchange ' +
      '(0x00000000009b45227835cf7dFfe6385d4EE937CC) from 2027-01-04; read APIs use the server-side ' +
      'x-api-key, while trading requires x-api-key plus a venue-issued JWT (/v1/auth/message -> /v1/auth, ' +
      'passed via PREDICTEFY_VENUE_CRED_PREDICTFUN_AUTH_TOKEN for hosted submit, cancel, and refresh); ' +
      'binary complement book; public trades tape (order-match events); ' +
      'PREDICT markets route by category protocol, use positionId instead of tokenId, /v2 order and ' +
      'activity endpoints, and market-set unsigned fees (feeRateBps, makerFeeBps, feeExponent; ' +
      'buy fees are held in USDT on top of spend, and sell fees are deducted from USDT proceeds); ' +
      'LEGACY markets approve their per-market-type CTF Exchange, PREDICT buys need one shared ' +
      'USDT (0x55d398326f99059fF775485246999027B3197955) allowance for Exchange ' +
      '0x00000000009b45227835cf7dFfe6385d4EE937CC covering all open buys plus fees while PREDICT ' +
      'sells require no USDT allowance or position approval (hold the shares you sell), and ' +
      'optional migration of LEGACY positions uses setApprovalForAll for LegacyCtfMigrator ' +
      '(0x0000000000De75f7289c96C33009A79015e24fe1).',
  },
  sxbet: {
    book: 'real-clob',
    publicTrades: true,
    notes:
      'Real CLOB depth; public trades tape; Trader Intelligence and public account resources; client-side SDK trading live 2026-07-27 with a registered sx.bet account and one-time per-token/network betting enablement required; no server execution and no venue-official history claim.',
  },
  // pascal/xo/pred — phase-1 venues (#641/#644/#647, 2026-08-06). The tape flag follows the
  // reader's ACTUAL fetchTrades verb (pascal implements it, xo/pred deliberately omit it).
  // "Data-only" was corrected for PASCAL 2026-08-16: its hosted trading route was armed
  // 2026-08-12 (`PASCAL_TRADE_ENABLED=true`, docs/DEPLOYMENT.md §6.2.100), and for XO/PRED
  // 2026-08-17: XO was enabled 2026-08-11 and PRED was enabled 2026-08-12 then switched off
  // 2026-08-13, so neither was ever "data-only". No account path on XO or PRED; Pascal's public
  // account path (keyless, by owner address) was added 2026-09-19.
  // DATE FORM (settled 2026-08-18): a route's date is the arming date above; 2026-08-15 is the
  // separate fleet-wide "13 armed" verification (docs/CURRENT-STATE.md, live 14:08Z), never a
  // second arming. Say "enabled <date>; verified 2026-08-15" so the two stop drifting —
  // the SDK, README, and Python docs had collapsed both into a bare 2026-08-15.
  pascal: {
    book: 'real-clob',
    publicTrades: true,
    notes:
      'Real CLOB depth on Solana (per-market book; index-1 = exact binary complement view); public trades tape (the venue tape has no time params, so windows are applied locally). Hosted trading route enabled 2026-08-12; verified 2026-08-15 (build + submit + cancel); venue-official candles history PROVEN 2026-08-22 (bounded backfill receipts); public account resources by Solana owner address (balances = free collateral only, signed positions, open orders, fills; keyless, 2026-09-19). US-restricted at the venue.',
  },
  xo: {
    book: 'real-clob',
    publicTrades: false,
    notes:
      'Real per-token CLOB depth on the venue rollup (Polymarket-CLOB-compatible wire; partner-provided read access). No public trades tape: the venue tape is caller-scoped, so fetch_trades answers NOT_SUPPORTED. Hosted build, submit and cancel are available; /v1/exec/venues reports build:true, submit:true, cancel:true. Orders have no fee rate field; fees follow the documented conviction curve and GET /fee-rate. Order signatures require a smart account: signatureType 3 (XO smart account, ERC-1271, maker == signer). Direct EOA type 0 orders are unavailable since 2026-11-07. Builds return wrappedDigest, the Kernel EIP-712 wrap the owner EOA signs, and submit expects the 86-byte 0x01 + validator + ECDSA envelope. Client-credentialed status refresh and cancel remain available; a cancel can return already-filled. Hosted submit has not been verified with a live XO order. No account resources; no venue-official history.',
  },
  pred: {
    book: 'real-clob',
    publicTrades: false,
    notes:
      'Real two-sided CLOB depth on Base (P2P sports book, sub-cent 0.0001 tick); no public trades tape or candles, so fetch_trades answers NOT_SUPPORTED. Hosted trading route implemented (build + submit) and enabled 2026-08-12, then switched off on 2026-08-13 after PRED confirmed its API rejects platform-key submits for caller-owned Safe makers: its exchange allowlist was removed, so pred is absent from /v1/exec/venues while builds and client signing stay valid (corrected 2026-08-17; the earlier data-only description named the wrong reason). No account resources, no venue-official history. Geo-restricted at the venue.',
  },
  predictstreet: {
    book: 'real-clob',
    publicTrades: true,
    notes:
      'Keyless public catalog and real per-outcome CLOB depth on ADI Chain; hosted execution enabled (build+submit, live /v1/exec/venues 2026-08-16). Since 2026-08-17, the venue reader has used the keyless tape (`/trades`, real fills with side and maker/taker), so `publicTrades` is true. Both keyless history series are wired for venue-native OHLCV: `/ohlc` serves TRUE candles and is preferred, with the non-deprecated `/price-history` mid series as the point-derived fallback; note `/ohlc` is DEPRECATED upstream, so the true candles served today rest on a route the venue has announced it will retire. Every market sub-resource (`/trades`, `/ohlc`, `/price-history`, `/orderbook`) is keyed by SYMBOL. A slug returns `404 market_not_found` for these requests. Market detail prefers slugs. Predictefy-owned history coverage stays UNMEASURED until the path runs in production.',
  },
  novig: {
    book: 'real-clob',
    publicTrades: false,
    notes:
      'Real CLOB depth (bids-only ladder with offer side derived as exact 1-p complement; non-uniform tick table); US CFTC-regulated sports exchange; OAuth2 client-credentials Bearer read auth at api.novig.us; no public trades tape; hosted USD custody (fiat_custodied); Novig trading is available through hosted build, submit, client-credentialed status refresh and cancel (live /v1/exec/venues reverified 2026-10-31).',
  },
};

/** The 16 SERVED product venue ids (stable order for docs/errors). Dark venues are excluded,
 *  so list_venues, every tool description, and UnknownVenueError name only what is served. */
export const PRODUCT_VENUES = (Object.keys(VENUES) as Exchange[]).filter(
  (venue) => VENUES[venue].dark !== true,
);

const PRODUCT_VENUE_LIST = PRODUCT_VENUES.join(', ');
const VALID_VENUES: ReadonlySet<string> = new Set(Object.keys(VENUES));
const RAIN_PRICE_RE = /^0*[1-9]\d?0{16}$/;
const DECIMAL_AMOUNT_RE = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
const UNIT_PRICE_STRING_RE = /^0*(?:1(?:\.0*)?|\.\d+)$/;

/** Thrown on a venue the hosted API does not serve. */
export class UnknownVenueError extends Error {
  constructor(venue: string) {
    super(`Unknown venue "${venue}". Valid venues: ${PRODUCT_VENUE_LIST}.`);
    this.name = 'UnknownVenueError';
  }
}

/** Validate a venue id against the product registry (sandbox/deferred rejected). */
export function assertVenue(venue: string): asserts venue is Exchange {
  if (!VALID_VENUES.has(venue)) {
    throw new UnknownVenueError(venue);
  }
}

function assertPositiveFiniteAmount(value: unknown, field: 'price' | 'size'): number {
  const amount = typeof value === 'string' && DECIMAL_AMOUNT_RE.test(value) ? Number(value) : value;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    throw new Error(`${field} must be a positive finite decimal.`);
  }
  return amount;
}

/** Build and modify accept venue-specific bodies. Check common fields without
 *  rewriting decimal strings or inspecting the venue's opaque build artifact. */
export function assertOrderAmounts(venue: Exchange, order: Record<string, unknown>): void {
  if (Object.hasOwn(order, 'price')) {
    const value = order.price;
    if (value !== undefined) {
      // Rain quotes probabilities in 10^18 units, in ticks of 10^16.
      if (venue === 'rain') {
        if (typeof value !== 'string' || !RAIN_PRICE_RE.test(value)) {
          throw new Error('price must be a scaled integer string on the 0.01 probability grid.');
        }
      } else {
        const amount = assertPositiveFiniteAmount(value, 'price');
        // Compare strings exactly when rounding could hide excess above 1 (e.g. 1.000000000000000001).
        if (
          amount > 1 ||
          (amount === 1 && typeof value === 'string' && !UNIT_PRICE_STRING_RE.test(value))
        ) {
          throw new Error('price must not exceed 1.');
        }
      }
    }
  }
  if (Object.hasOwn(order, 'size')) {
    const value = order.size;
    if (value !== undefined) {
      assertPositiveFiniteAmount(value, 'size');
    }
  }
}

/** Local L1 EVM signer venue slug and SDK signer helpers (centralized here for venue-spread hygiene). */
export const L1_EVM_SIGNER_VENUE: Exchange = 'hyperliquid';
export const createL1EvmSigner = makeHyperliquidSigner;
export const buildL1ApproveAgent = buildApproveAgent;

/** Caller-signed V3 venue slug and SDK header-signing helpers (centralized here for venue-spread hygiene). */
export const CALLER_SIGNED_V3_VENUE: Exchange = 'novig';
export const CALLER_SIGNED_V3_HEADER_NAMES = NOVIG_CALLER_SIGNED_HEADER_NAMES;
export const signCallerSignedV3Request = signNovigCallerRequest;

/** The only supported venue for each live agent binding lane. */
export const LIVE_BINDING_VENUES = {
  core_execution: 'kalshi',
  delegated_wallet_relay: 'polymarket',
} satisfies Record<string, Exchange>;
