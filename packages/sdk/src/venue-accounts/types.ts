// Account types for venue-native reads and trading. These are SDK-local: credentials
// stay in the caller process and are never part of Predictefy API calls.
import type {
  ExecAckOrderParams,
  ExecClobBuildOrderParams,
  ExecReservationDTO,
  ExecReserveOrderParams,
  ExecutionDTO,
} from '../types.js';
import type { SdkVolumeReporter } from '../volume-reporter.js';
import type { PascalDirectCancelParams, PascalDirectCreateOrderParams } from './pascal.js';

export interface HyperliquidVenueCredentials {
  /** Public wallet/account address for Hyperliquid account reads. No secret. */
  address?: string;
}

export interface PolymarketVenueCredentials {
  /** Public wallet/proxy address for Polymarket data-api reads. No secret. */
  address?: string;
  /** Pre-derived CLOB L2 API key. Sent only to clob.polymarket.com. */
  apiKey?: string;
  /** Base64 CLOB L2 HMAC secret. It signs CLOB requests in-process only. */
  secret?: string;
  /** CLOB L2 passphrase. Sent only to clob.polymarket.com. */
  passphrase?: string;
}

export interface KalshiVenueCredentials {
  /** Kalshi API key id supplied by the SDK user. Never sent to Predictefy. */
  apiKeyId: string;
  /** Kalshi Ed25519 or RSA private key PEM supplied by the SDK user. Never leaves this process. */
  privateKeyPem: string;
}

export interface OpinionVenueCredentials {
  /** Opinion user API key. Sent only to Opinion's fixed OpenAPI origin, never to Predictefy. */
  apiKey: string;
  /** Optional owner-order chain filter. Defaults to BNB Chain mainnet (56). */
  chainId?: string | number;
}

export interface PredictfunVenueCredentials {
  /** Mainnet x-api-key. Sent only to api.predict.fun and never to Predictefy. */
  apiKey: string;
  /** EOA key used only to sign the dynamic JWT challenge in-process. Never leaves this process. */
  privateKey: string;
}

export interface RainVenueCredentials {
  /** User-owned Arbitrum EVM key. It signs raw Rain transactions only in this process. */
  privateKey: string;
  /** User-selected Arbitrum RPC. Signed transactions are broadcast only here. */
  rpcUrl?: string;
}

export interface PascalVenueCredentials {
  /** Pascal owner wallet public key (base58). No private key is sent to Predictefy. */
  owner: string;
  /** Registered signing key (base58). Direct create/cancel requires it; it may equal owner. */
  signer?: string;
}

export interface VenueCredentials {
  /** Hyperliquid public-address reads. No credential material is sent to Predictefy. */
  hyperliquid?: HyperliquidVenueCredentials;
  /** Polymarket public reads and local CLOB L2 auth. Credentials never reach Predictefy. */
  polymarket?: PolymarketVenueCredentials;
  /** Kalshi user-key reads and trading. The key signs direct Kalshi requests only, in-process. */
  kalshi?: KalshiVenueCredentials;
  /** Opinion owner orders and direct submit. The API key reaches only Opinion's fixed OpenAPI host. */
  opinion?: OpinionVenueCredentials;
  /** predict.fun owner reads and direct submit. API-key/JWT auth stays in-process and venue-direct. */
  predictfun?: PredictfunVenueCredentials;
  /** Rain EVM trading. The key never leaves this process or reaches Predictefy. */
  rain?: RainVenueCredentials;
  /** Gemini Titan credentials sign venue-direct trading requests in-process. */
  gemini?: GeminiTitanVenueCredentials;
  /** Smarkets full-account login. Used only for direct Smarkets requests in-process. */
  smarkets?: SmarketsVenueCredentials;
  /** Myriad Order Book credentials stay local; only signed orders reach Myriad. */
  myriad?: MyriadVenueCredentials;
  /** SX Bet credentials stay local; its API key is used only for the heartbeat dead-man switch. */
  sxbet?: SxbetVenueCredentials;
  /** Polymarket US credentials stay local; the secret only signs venue requests in-process. */
  polymarketUs?: PolymarketUsVenueCredentials;
  /** Limitless owner reads and Base CTF trading. HMAC/EIP-712 signing stays in-process. */
  limitless?: LimitlessVenueCredentials;
  /** Pascal owner reads and binary permit submit. Signing key stays in-process. */
  pascal?: PascalVenueCredentials;
}

export interface VenueAccountsClientOptions {
  /**
   * Venue credentials. They are used only for direct venue requests and
   * local signing, never sent to Predictefy reads, stream, or exec origins.
   */
  venueCredentials?: VenueCredentials;
  /**
   * Trusted direct-venue transport. It may receive venue credentials and authentication headers;
   * never point it at an observability proxy or other untrusted wrapper. Defaults to global fetch.
   */
  venueFetch?: typeof fetch;
  /** @deprecated Use `venueFetch`. This lower-level alias is also treated as credential-trusted. */
  fetchImpl?: typeof fetch;
  /** Injectable ms clock for deterministic venue-auth tests. Defaults to Date.now. */
  clock?: () => number;
  /**
   * Optional best-effort volume reporting for accepted venue-direct orders. Reporting is
   * synchronous, never awaited, and never changes a trade request or result. It does nothing
   * when either this reporter or `volumeAccountAlias` is absent.
   */
  volumeReporter?: SdkVolumeReporter;
  /** Predictefy-issued account alias (`acct_` plus 32 hexadecimal characters). */
  volumeAccountAlias?: string;
  /**
   * Server-build seam for Polymarket venue-direct submit. Only plain build parameters cross it;
   * wallet keys, signatures, and CLOB credentials remain in this process.
   */
  polymarketBuildOrder?: (params: ExecClobBuildOrderParams) => Promise<ExecutionDTO>;
  /** Reserve spend capacity immediately before a caller-side Polymarket submission. */
  polymarketReserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  /** Persist one direct venue receipt after a successful caller-side submission on Polymarket. */
  polymarketAckOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
  /**
   * Server-build seam for Opinion venue-direct submit. Only allowlisted plain order parameters
   * cross it; the wallet signature and user API key remain in this process.
   */
  opinionBuildOrder?: (params: ExecClobBuildOrderParams) => Promise<ExecutionDTO>;
  /** Reserve spend capacity immediately before a caller-side Opinion submission. */
  opinionReserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  /** Persist one direct venue receipt after a successful caller-side submission on Opinion. */
  opinionAckOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
  /**
   * Server-build seam for predict.fun venue-direct submit. Credentials, JWTs, and signatures stay
   * in the caller process; only allowlisted plain order parameters cross this seam.
   */
  predictfunBuildOrder?: (params: ExecClobBuildOrderParams) => Promise<ExecutionDTO>;
  /** Reserve spend capacity immediately before a caller-side predict.fun submission. */
  predictfunReserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  /** Persist one direct venue receipt after a successful caller-side submit on predict.fun. */
  predictfunAckOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
  /**
   * Server-build seam for Pascal venue-direct submit. Only plain build parameters cross it;
   * trading keys and Ed25519 signatures remain in this process.
   */
  pascalBuildOrder?: (params: PascalDirectCreateOrderParams) => Promise<ExecutionDTO>;
  /** Reserve spend capacity immediately before a caller-side Pascal submission. */
  pascalReserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  /**
   * Server-build seam for Pascal venue-direct cancel.
   */
  pascalBuildCancel?: (params: PascalDirectCancelParams) => Promise<ExecutionDTO>;
  /** Persist one direct venue receipt after a successful caller-side submission. */
  pascalAckOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
  /** Advanced/testing override for Hyperliquid's public API origin. */
  hyperliquidBaseUrl?: string;
  /** Advanced/testing override for Polymarket's public data API origin. */
  polymarketDataApiUrl?: string;
  /**
   * Advanced/testing override for Kalshi's API origin. Reads and writes both use a custom origin as
   * given. Kalshi's own hosts are split: reads go to the read host, writes to the trading host.
   */
  kalshiBaseUrl?: string;
  /** Advanced/testing override for Rain's venue API origin. */
  rainApiUrl?: string;
  /** Injectable ms clock for deterministic Gemini nonce/signing tests. */
  geminiClock?: () => number;
  /** Advanced/testing override for Myriad's direct API origin. */
  myriadBaseUrl?: string;
  /** Advanced/testing override for SX Bet's direct API origin. */
  sxbetBaseUrl?: string;
  /** Advanced/testing override for Polymarket US's authenticated API origin. */
  polymarketUsBaseUrl?: string;
  /** Advanced/testing override for Limitless's direct API origin. */
  limitlessBaseUrl?: string;
  /** Injectable salt source for deterministic Limitless EIP-712 tests. */
  limitlessSalt?: () => number;
}

export interface AccountBalance {
  venue: 'hyperliquid' | 'polymarket';
  currency: string;
  total: number;
  available: number;
  locked: number;
  /** Honest source label when a venue exposes value, not cash. */
  kind?: 'cash' | 'positions_value' | 'perp_margin';
  raw?: unknown;
}

export interface AccountPosition {
  venue: 'hyperliquid' | 'polymarket';
  marketId: string;
  outcomeId: string;
  outcomeLabel?: string;
  size: number;
  entryPrice?: number;
  currentPrice?: number;
  unrealizedPnl?: number;
  realizedPnl?: number;
  raw?: unknown;
}

export interface AccountOpenOrder {
  venue: 'hyperliquid';
  id: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell' | 'unknown';
  price: number;
  amount: number;
  filled: number;
  remaining: number;
  status: 'open' | 'pending';
  timestamp?: number;
  raw?: unknown;
}

export type KalshiQueryParams = Record<string, string | number | boolean | undefined>;
export type KalshiPortfolioResponse = Record<string, unknown>;

/** Normalized input for Kalshi's V2 YES-side order book. */
export interface KalshiCreateOrderParams {
  /** Kalshi market ticker. */
  marketId: string;
  /** Kalshi V2 quotes the YES book only; other outcomes are rejected. */
  outcomeId: 'yes';
  /** Buy maps to a YES bid; sell maps to a YES ask. */
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  /** Contract count. Sent to Kalshi as a two-decimal fixed-point string. */
  amount: number;
  /**
   * Required worst-acceptable dollar price. Market maps to immediate_or_cancel at
   * your stated price cap — Kalshi has no unpriced market order; a price is always required.
   */
  price: number;
  /** Idempotency identifier. Defaults to a locally generated UUID. */
  clientOrderId?: string;
  /** Unix seconds. Valid only for limit orders, which use good_till_canceled. */
  expiresAt?: number;
  selfTradePreventionType?: 'taker_at_cross' | 'maker';
  postOnly?: boolean;
  cancelOrderOnPause?: boolean;
  reduceOnly?: boolean;
  subaccount?: number;
}

/** Complete post-amend values required by Kalshi's V2 amend request. */
export interface KalshiAmendOrderParams {
  /** Kalshi market ticker. */
  marketId: string;
  /** Kalshi V2 quotes the YES book only; other outcomes are rejected. */
  outcomeId: 'yes';
  /** Buy maps to a YES bid; sell maps to a YES ask. */
  side: 'buy' | 'sell';
  /** Updated dollar price. Kalshi requires it even for a size-only amendment. */
  price: number;
  /** Already-filled count plus the desired resting remaining count. */
  count: number;
  /** Original client-specified order identifier, when one was used. */
  clientOrderId?: string;
  /** New client-specified order identifier after amendment. */
  updatedClientOrderId?: string;
}

/** Verified fields returned by Kalshi's V2 create and amend endpoints. */
export interface KalshiOrderV2 {
  orderId: string;
  clientOrderId?: string;
  fillCount?: number;
  remainingCount?: number;
  averageFillPrice?: number;
  averageFeePaid?: number;
  tsMs: number;
}

/** Kalshi V2 cancellation result. */
export interface KalshiCancelResult {
  orderId: string;
  clientOrderId?: string;
  /** Contracts canceled. Absent when the venue's count was blank or unreadable, never zeroed. */
  reducedBy?: number;
}

/**
 * Optional local bound for a Kalshi batch write. Kalshi publishes no fixed batch size — its
 * batched operation descriptions state "The maximum batch size scales with your tier's write
 * budget" — so nothing is enforced unless the caller supplies its own capacity, which it can
 * read from the venue's account limits endpoint (`write.bucket_capacity`).
 */
export interface KalshiBatchOptions {
  /** Write-bucket capacity in tokens. Supplying it bounds the batch before the venue call. */
  writeBucketCapacity?: number;
}

/** A venue-authored rejection attached to one Kalshi batch item. */
export interface KalshiBatchItemError {
  code: string;
  message: string;
  details?: string;
}

/** Placed-order values for one batch item. `tsMs` is absent when the venue omitted it. */
export type KalshiBatchOrderV2 = Omit<KalshiOrderV2, 'tsMs'> & { tsMs?: number };

/** How a venue entry was tied to a request item; absent when the venue answered nothing. */
export type KalshiBatchCorrelation = 'echoed' | 'positional';

/**
 * Outcome of one requested batch order. `unknown` means the venue gave no usable outcome
 * for this item — no entry at all, or an entry that contradicts itself — and is never
 * reported as either a placement or a rejection. When `unknown` still carries an `orderId`,
 * an order may be live at the venue: confirm before retrying.
 */
export interface KalshiBatchCreateResult {
  /** Index of the request item this outcome belongs to. */
  index: number;
  /** Client order id sent for this item; generated locally when the caller omitted one. */
  clientOrderId: string;
  /** Venue order id, whenever the venue named one — including on a contradictory entry. */
  orderId?: string;
  /** `positional` means the venue did not echo our id, so the tie is weaker. */
  correlation?: KalshiBatchCorrelation;
  status: 'placed' | 'rejected' | 'unknown';
  order?: KalshiBatchOrderV2;
  error?: KalshiBatchItemError;
}

/** Outcome of one requested batch cancellation. */
export interface KalshiBatchCancelResult {
  /** Index of the request item this outcome belongs to. */
  index: number;
  orderId: string;
  clientOrderId?: string;
  /** `positional` means the venue did not echo the order id, so the tie is weaker. */
  correlation?: KalshiBatchCorrelation;
  status: 'canceled' | 'rejected' | 'unknown';
  /** Contracts actually canceled. A successful cancel can legitimately reduce by zero. */
  reducedBy?: number;
  tsMs?: number;
  error?: KalshiBatchItemError;
}

/** Batch create outcome. Partial batches stay partial: one result per request item. */
export interface KalshiBatchCreateResponse {
  results: KalshiBatchCreateResult[];
  /** Venue entries that matched no request item. Surfaced rather than dropped. */
  unmatched: unknown[];
}

/** Batch cancel outcome. Partial batches stay partial: one result per request item. */
export interface KalshiBatchCancelResponse {
  results: KalshiBatchCancelResult[];
  /** Venue entries that matched no request item. Surfaced rather than dropped. */
  unmatched: unknown[];
}

/**
 * Rain's YES/NO axis, independent of the buy/sell order direction. Verified V2 Solidity
 * maps 1 = YES and 2 = NO; the source reverts `InvalidSide()` on 0. Rain's own public
 * documentation is wrong about this, so the SDK never infers it from `side`.
 */
export type RainOptionSide = 1 | 2;

/**
 * Mandatory slippage floor and deadline for a Rain market order. A Rain market order is an
 * AMM swap, so an unprotected one can be sandwiched. The SDK signs inside the caller's own
 * process and has no quoting RPC of its own, so the floor is caller-supplied: either an
 * absolute `minOut`, or a live `quotedOut` the SDK discounts by `slippageBps`. Supply exactly
 * one of those two forms — never both, and never neither.
 *
 * The floor's unit follows the direction: a market BUY (`enterOption`) floors the shares
 * received, and a market SELL (`sellOption`) floors the base-token proceeds received.
 */
export interface RainMarketProtection {
  /** Absolute Unix-SECONDS timestamp, strictly in the future. Never a duration. */
  deadline: number;
  /** Explicit floor in output atoms. Mutually exclusive with the quote form below. */
  minOut?: bigint;
  /** Live `getEntryShares`/`getSellProceeds` quote in output atoms. Requires `slippageBps`. */
  quotedOut?: bigint;
  /** Integer 1..9999 applied to `quotedOut`. Zero disables protection and is refused. */
  slippageBps?: number;
}

interface RainCreateOrderParamsBase {
  marketId: string;
  outcomeId: string;
  /** Order direction. Base-token `amount` when buying; share `amount` when selling. */
  side: 'buy' | 'sell';
  amount: number;
  /**
   * Rain's YES/NO side, required on every order. It is a separate axis from `side`: `side` is
   * the buy/sell direction, `optionSide` is which side of the outcome you hold.
   */
  optionSide: RainOptionSide;
}

/** A Rain market order is an AMM swap, so protection is required rather than optional. */
export interface RainCreateMarketOrderParams extends RainCreateOrderParamsBase {
  type: 'market';
  protection: RainMarketProtection;
}

/** Rain limit orders rest on a priced on-chain book, where the limit price is the protection. */
export interface RainCreateLimitOrderParams extends RainCreateOrderParamsBase {
  type: 'limit';
  /** Required for limit orders and constrained to 0 < price < 1. */
  price?: number;
  /** Maker-only placement. Defaults to false: an ordinary limit order that may cross. */
  postOnly?: boolean;
}

/** Normalized Rain order request. Buy amounts are base-token units; sells are shares. */
export type RainCreateOrderParams = RainCreateMarketOrderParams | RainCreateLimitOrderParams;

/** Normalized order returned after a Rain transaction confirms on Arbitrum. */
export interface RainOrder {
  id: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  price?: number;
  amount: number;
  status: 'open' | 'filled' | 'canceled';
  filled: number;
  remaining: number;
  timestamp: number;
  txHash: string;
  chain: 'arbitrum';
}

/**
 * The nonce check that you chose when you created the Gemini API key. Gemini refuses the wrong one.
 * - `incremental`: every request needs a higher number, so the SDK sends rising milliseconds.
 * - `timestamp`: Gemini's "time based nonce". The SDK sends the current Unix time in seconds, which
 *   must be within 30 seconds of Gemini's clock.
 *
 * https://developer.gemini.com/authentication/api-key
 */
export type GeminiNonceMode = 'incremental' | 'timestamp';

export interface GeminiTitanVenueCredentials {
  /** Gemini API key supplied by the SDK user. Sent only to api.gemini.com. */
  apiKey: string;
  /** Gemini API secret used only for in-process HMAC-SHA384 signing. */
  apiSecret: string;
  /** Gemini account name — REQUIRED by the venue for master API keys, omitted for
   *  account-scoped keys. Signed into every private payload when present. */
  account?: string;
  /** Must match the nonce setting of the API key. Defaults to `incremental`. */
  nonceMode?: GeminiNonceMode;
}

export interface SmarketsVenueCredentials {
  /** Smarkets account email. Sent venue-direct to Smarkets, never to Predictefy. */
  email: string;
  /** Full account password. Sent venue-direct to Smarkets, never to Predictefy. */
  password: string;
}

export interface SmarketsCreateOrderParams {
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  /** Currency at risk: back stake for buy, lay liability for sell. */
  amount: number;
  /** Normalized probability price; limit orders require 0.0001 through 0.9999. */
  price?: number;
}

export interface SmarketsOrder {
  id: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  price?: number;
  /** Caller-risk currency units: back stake for buy, lay liability for sell. */
  amount: number;
  status: 'pending' | 'open' | 'filled' | 'canceled' | 'rejected';
  /** Executed quantity expressed in the same caller-risk currency units. */
  filled: number;
  /** Open quantity expressed in the same caller-risk currency units. */
  remaining: number;
  timestamp: number;
}

/** Normalized order input used by client-side venue trading clients. */
export interface VenueCreateOrderParams {
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  amount: number;
  price?: number;
  denom?: 'usdc' | 'shares';
  slippage_pct?: number;
  fee?: number;
  tickSize?: number;
  negRisk?: boolean;
  onBehalfOf?: number;
}

export interface MyriadVenueCredentials {
  /** User-owned BNB Chain EVM key. It signs Myriad EIP-712 orders only in-process. */
  privateKey: string;
  /** Myriad API key. Pair with `apiSecret`, or with `accessToken` for client-order ids. */
  apiKey?: string;
  /** HMAC secret for venue-direct requests. It is used only in-process and never sent. */
  apiSecret?: string;
  /** Already-issued SIWE session access token. It is sent only to Myriad's direct API. */
  accessToken?: string;
  /** User-selected BNB Chain RPC used only for chain/market token reads. */
  rpcUrl?: string;
}

/** Normalized order input plus optional Myriad idempotency controls. */
export interface MyriadCreateOrderParams {
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  amount: number;
  price?: number;
  /** Reuse the same uint nonce to reproduce the same signed order hash. */
  nonce?: string;
  /** Myriad API idempotency key. Requires `venueCredentials.myriad.apiKey`. */
  clientOrderId?: string;
}

/** Exact EIP-712 `Order` struct accepted by Myriad's Order Book API. */
export interface MyriadRawOrder {
  trader: string;
  marketId: string;
  outcomeId: 0 | 1;
  side: 0 | 1;
  amount: string;
  price: string;
  minFillAmount: string;
  nonce: string;
  expiration: string;
}

/** Normalized Myriad order returned by venue-direct create/cancel operations. */
export interface MyriadOrder {
  id: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'limit';
  price: number;
  amount: number;
  status: 'pending' | 'open' | 'filled' | 'canceled' | 'rejected';
  filled: number;
  remaining: number;
  timestamp: number;
  txHash: null;
  chain: 'bsc';
}

export interface SxbetVenueCredentials {
  /** User-owned SX Network EVM key. Signs SX Bet orders, fills, and cancels in-process only. */
  privateKey: string;
  /**
   * SX Bet API key.
   * - **V2:** required ONLY for the heartbeat dead-man switch; trading is signature-only.
   * - **V3:** required on EVERY authenticated request, order placement included, and sent as
   *   `x-sx-api-key`. A V2 key does not work — generate a new one. Treat it as more sensitive
   *   than before: on V3 the key ALONE can cancel every one of your open orders.
   */
  apiKey?: string;
  /** SX Network RPC, used only by the EIP-2612 permit flow to read name()/nonces(owner). */
  rpcUrl?: string;
}

/** Normalized order input. `type:'limit'` posts a maker order; `type:'market'` takes the book. */
export interface SxbetCreateOrderParams {
  /** Catalog id `sxbet:{marketHash}` or the bare marketHash. */
  marketId: string;
  /** Outcome id `{marketHash}#{0|1}`. */
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  /** Human decimal base-token amount. Maker: max risk. Taker: stake. */
  amount: number;
  /**
   * Worst acceptable price for the selected outcome, strictly between 0 and 1.
   * A buy sets a ceiling and a sell sets a floor. The SDK converts a sell to the
   * opposite bet at the complementary probability for both makers and takers.
   */
  price: number;
  /**
   * Taker only. Integer 0-100 applied to the WEIGHTED AVERAGE across matched orders.
   * **V2 only — removed in V3**, where `price` alone is the worst price you will accept.
   * Passing it under V3 is rejected rather than silently ignored.
   */
  slippage?: number;
  /** Reuse to reproduce a deterministic signed order. */
  salt?: string;
  /**
   * Unix seconds order TTL.
   * - **V2:** maker orders only, sent alongside the deprecated `expiry` constant.
   * - **V3:** this becomes the single SIGNED `expiry` and applies to every order type.
   *   Omit it and a resting order gets one hour (matching V2's posture) while a taker order
   *   gets 60 seconds. `0` means never, and is accepted ONLY on a resting (`type:'limit'`)
   *   order: `timeInForce` is NOT part of the V3 signature, so if an immediate order were
   *   given an unbounded expiry and its time-in-force were altered in transit, the result
   *   would be a permanent standing offer carrying your valid signature. The signed expiry
   *   is the only bound that survives that, so it is never left open on a taker order.
   */
  apiExpiry?: number;
}

/** Normalized SX Bet order returned by venue-direct create/cancel operations. */
export interface SxbetOrder {
  id: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  price: number;
  amount: number;
  status: 'pending' | 'open' | 'filled' | 'canceled' | 'rejected';
  filled: number;
  remaining: number;
  timestamp: number;
  txHash: null;
  chain: 'sx-network';
}

export interface PolymarketUsVenueCredentials {
  /** Polymarket US API access key id (keyId). Sent only to Polymarket US origins. */
  keyId: string;
  /** Base64 Ed25519 secret key. Used only for in-process request signing; never sent. */
  secretKey: string;
}

/** Normalized order input for the client-side Polymarket US limit path. */
export interface PolymarketUsCreateOrderParams {
  /** Bare Polymarket US market slug. */
  marketId: string;
  /** `${marketId}:long` or `${marketId}:short`; the suffix selects the order intent. */
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  /** Contract quantity. Sent as `quantity`, never as the venue's cash field. */
  amount: number;
  /** Required for limit orders; tick-rounded and bounds-checked before submission. */
  price?: number;
  /** Optional per-market tick size override; defaults to the venue's 0.001 tick. */
  tickSize?: number;
}

/** Normalized Polymarket US order returned by venue-direct create/cancel operations. */
export interface PolymarketUsOrder {
  id: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  price?: number;
  amount: number;
  status: 'pending' | 'open' | 'filled' | 'canceled' | 'rejected';
  filled: number;
  remaining: number;
  timestamp: number;
}

/** Normalized order result returned by client-side venue trading clients. */
export interface VenueOrder {
  id: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  price?: number;
  amount: number;
  status: 'pending' | 'open' | 'filled' | 'canceled' | 'rejected';
  filled: number;
  filledShares?: number;
  remaining: number;
  timestamp: number;
  fee?: number;
  feeRateBps?: number;
  txHash?: string | null;
  chain?: string | null;
  blockNumber?: number | null;
}

export interface LimitlessVenueCredentials {
  /** Order creation only: Base EVM key that signs Limitless CTF EIP-712 orders in-process. */
  privateKey?: string;
  /** Trading fallback: deprecated legacy Limitless API key sent venue-direct as `x-api-key`. */
  apiKey?: string;
  /** Owner reads and trading: scoped token id sent venue-direct as `lmts-api-key`. */
  scopedApiKey?: string;
  /** Owner reads and trading: base64 scoped-token secret used for in-process HMAC-SHA256 signing. */
  scopedApiSecret?: string;
  /** Optional EOA cross-check. When present it must equal the privateKey's address. */
  walletAddress?: string;
}

/** Normalized order input for the Limitless path. `marketId` is the slug; `outcomeId` is the CTF token id. */
export interface LimitlessCreateOrderParams {
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  amount: number;
  price?: number;
  /** Reuse the same salt to reproduce the same signed order hash. */
  salt?: number;
  /** Unix-seconds GTC expiry. Defaults to 0 (good-till-cancel), matching the venue default. */
  expiration?: number;
}

/** Exact EIP-712 `Order` struct the Limitless CTF Exchange verifies (EOA: maker == signer, signatureType 0). */
export interface LimitlessRawOrder {
  salt: number;
  maker: string;
  signer: string;
  taker: string;
  tokenId: string;
  makerAmount: number;
  takerAmount: number;
  expiration: string;
  nonce: number;
  feeRateBps: number;
  side: 0 | 1;
  signatureType: 0;
}

/** Normalized Limitless order returned by venue-direct create/cancel operations. */
export interface LimitlessOrder {
  id: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'limit';
  price: number;
  amount: number;
  status: 'pending' | 'open' | 'filled' | 'canceled' | 'rejected';
  filled: number;
  remaining: number;
  timestamp: number;
  txHash: null;
  chain: 'base';
}

/** Normalized order result returned by client-side venue trading clients. */
export interface VenueOrder {
  id: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  price?: number;
  amount: number;
  status: 'pending' | 'open' | 'filled' | 'canceled' | 'rejected';
  filled: number;
  filledShares?: number;
  remaining: number;
  timestamp: number;
  fee?: number;
  feeRateBps?: number;
  txHash?: string | null;
  chain?: string | null;
  blockNumber?: number | null;
}
