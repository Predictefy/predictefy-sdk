import type {
  ExecAckOrderParams,
  ExecClobBuildOrderParams,
  ExecReservationDTO,
  ExecReserveOrderParams,
  ExecutionDTO,
} from '../types.js';
import type { SdkVolumeReporter } from '../volume-reporter.js';
import { HyperliquidAccountClient } from './hyperliquid.js';
import { KalshiAccountClient } from './kalshi.js';
import { OpinionAccountClient } from './opinion.js';
import { PredictfunAccountClient } from './predictfun.js';
import { PolymarketAccountClient } from './polymarket.js';
import { RainAccountClient } from './rain.js';
import { GeminiTitanAccountClient } from './gemini-titan.js';
import { SmarketsAccountClient } from './smarkets.js';
import { MyriadAccountClient } from './myriad.js';
import { PolymarketUsAccountClient } from './polymarket-us.js';
import { LimitlessAccountClient } from './limitless.js';
import { SxbetAccountClient } from './sxbet.js';
import {
  PascalAccountClient,
  type PascalDirectCancelParams,
  type PascalDirectCreateOrderParams,
} from './pascal.js';
import { NovigAccountClient, type NovigVenueCredentials } from './novig-caller-signed.js';
import type {
  GeminiTitanVenueCredentials,
  HyperliquidVenueCredentials,
  KalshiVenueCredentials,
  LimitlessVenueCredentials,
  MyriadVenueCredentials,
  OpinionVenueCredentials,
  PascalVenueCredentials,
  PolymarketUsVenueCredentials,
  PolymarketVenueCredentials,
  PredictfunVenueCredentials,
  RainVenueCredentials,
  SmarketsVenueCredentials,
  SxbetVenueCredentials,
} from './types.js';

export {
  HyperliquidAccountClient,
  HyperliquidDirectAdapter,
  buildApproveAgent,
  buildSendAsset,
  buildUserSetAbstraction,
  generateAgentWallet,
  submitApproveAgent,
  submitHyperliquidTransfer,
  submitSendAsset,
  type BuildApproveAgentParams,
  type BuildSendAssetParams,
  type BuildUserSetAbstractionParams,
  type HyperliquidAgentWallet,
  type HyperliquidAgentSendAssetAction,
  type HyperliquidApproveAgentAction,
  type HyperliquidApproveAgentRequest,
  type HyperliquidApproveAgentResponse,
  type HyperliquidChain,
  type HyperliquidDirectAdapterOptions,
  type HyperliquidDirectTif,
  type HyperliquidHex,
  type HyperliquidNativeSignOutput,
  type HyperliquidNativeSigner,
  type HyperliquidSendAssetAction,
  type HyperliquidSendAssetRequest,
  type HyperliquidSendAssetResponse,
  type HyperliquidSendAssetTypedData,
  type HyperliquidSignature,
  type HyperliquidExchangeResponse,
  type HyperliquidUserSetAbstractionAction,
  type HyperliquidUserSetAbstractionRequest,
  type SubmitApproveAgentOptions,
  type SubmitApproveAgentParams,
  type SubmitSendAssetOptions,
  type SubmitSendAssetParams,
  type SubmitHyperliquidTransferParams,
} from './hyperliquid.js';
export {
  KalshiAccountClient,
  KalshiDirectAdapter,
  buildKalshiRequestHeaders,
  type KalshiDirectAdapterOptions,
} from './kalshi.js';
export {
  KALSHI_CALLER_SIGNED_HEADER_NAMES,
  signKalshiCallerRequest,
  type KalshiCallerSignedRequest,
  type SignKalshiCallerRequestParams,
  type SignKalshiCallerRequestResult,
} from './kalshi-caller-signed.js';
export {
  DEFAULT_NOVIG_V3_API_URL,
  NOVIG_CALLER_SIGNED_HEADER_NAMES,
  NovigAccountClient,
  buildNovigCanonicalString,
  signNovigCallerRequest,
  type NovigBalanceReadOptions,
  type NovigCallerSignedRequest,
  type NovigFillsReadOptions,
  type NovigOpenOrdersReadOptions,
  type NovigPositionsReadOptions,
  type NovigReadOptions,
  type NovigVenueCredentials,
  type SignNovigCallerRequestParams,
  type SignNovigCallerRequestResult,
} from './novig-caller-signed.js';
export {
  DEFAULT_OPINION_OPENAPI_URL,
  OPINION_CTF_EXCHANGE,
  OPINION_EIP712_TYPES,
  OPINION_OPENAPI_URL,
  OPINION_ORDER_TYPES,
  OPINION_USDT_BSC,
  OpinionAccountClient,
  OpinionDirectAdapter,
  buildOpinionOrderPayload,
  signOpinionServerOrder,
  type OpinionAccountAuth,
  type OpinionBalanceReadOptions,
  type OpinionBuildOrder,
  type OpinionCtfDomain,
  type OpinionCtfNativeSigner,
  type OpinionCtfOrderInput,
  type OpinionCtfSignOutput,
  type OpinionDirectAdapterOptions,
  type OpinionDirectCancelResult,
  type OpinionDirectCreateOrderParams,
  type OpinionDirectOrderSubmission,
  type OpinionMarketTokenMapping,
  type OpinionMarketTokenMappingResolver,
  type OpinionOrderData,
  type OpinionWalletReadOptions,
} from './opinion.js';
export {
  PREDICTFUN_API_URL,
  PREDICTFUN_CHAIN_ID,
  PREDICTFUN_CTF_EXCHANGE,
  PREDICTFUN_EIP712_TYPES,
  PREDICTFUN_KNOWN_EXCHANGES,
  PREDICTFUN_NEG_RISK_CTF_EXCHANGE,
  PREDICTFUN_ORDER_TYPES,
  PREDICTFUN_USDT_BSC,
  PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
  PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE,
  PredictfunAccountClient,
  PredictfunDirectAdapter,
  buildPredictfunOrderPayload,
  signPredictfunServerOrder,
  type PredictfunBuildOrder,
  type PredictfunContractOrder,
  type PredictfunCtfOrderDomain,
  type PredictfunCtfOrderInput,
  type PredictfunCtfOrderSignOutput,
  type PredictfunCtfOrderSigner,
  type PredictfunCtfOrderSignerCtor,
  type PredictfunDirectAdapterOptions,
  type PredictfunDirectCreateOrderParams,
  type PredictfunDirectOrderSubmission,
  type PredictfunMarketOutcomeMapping,
  type PredictfunMarketTokenMapping,
  type PredictfunMarketTokenMappingResolver,
  type PredictfunOrderData,
} from './predictfun.js';
export {
  POLYMARKET_CLOB_AUTH_DOMAIN,
  POLYMARKET_CLOB_AUTH_TYPES,
  POLYMARKET_CLOB_URL,
  POLYMARKET_GAMMA_URL,
  POLYMARKET_TYPED_DATA_SIGN_TYPES,
  PolymarketAccountClient,
  buildPolymarketL1AuthTypedData,
  buildPolymarketHmacSignature,
  buildPolymarketL2Headers,
  buildPolymarketOrderPayload,
  polymarketDepositWalletSignatureSuffix,
  signPolymarketL1Auth,
  signPolymarketServerOrder,
  type PolymarketApiCredentials,
  type PolymarketAccountAuth,
  type PolymarketBuildOrder,
  type PolymarketDirectCancelResult,
  type PolymarketDirectCreateOrderParams,
  type PolymarketDirectOrderStatus,
  type PolymarketDirectOrderSubmission,
  type PolymarketOpenOrdersFilter,
  type PolymarketMarketTokenMapping,
  type PolymarketMarketTokenMappingResolver,
  PolymarketDirectAdapter,
  type PolymarketDirectAdapterOptions,
} from './polymarket.js';
export {
  DEFAULT_RAIN_API_URL,
  DEFAULT_RAIN_V1_API_URL,
  RainAccountClient,
  buildRainApprovalTransaction,
  buildRainCancelTransaction,
  buildRainOrderTransaction,
  resolveRainApiUrl,
  signRainTransaction,
  type RainGeneration,
} from './rain.js';
export {
  GeminiTitanAccountClient,
  GeminiDirectAdapter,
  buildGeminiRequestHeaders,
  type GeminiDirectAdapterOptions,
  type GeminiDirectTimeInForce,
  type GeminiNativeAuthHeaders,
  type GeminiNativeSigner,
  type GeminiRequestHeadersArgs,
  type GeminiOrderHistoryReadParams,
  type GeminiOrderReadParams,
  type GeminiOrdersResponse,
  type GeminiPositionReadParams,
  type GeminiPositionsResponse,
  type GeminiSettledPositionReadParams,
  type GeminiSettledPositionsResponse,
  type GeminiTitanAcceptTermsResponse,
  type GeminiTitanBatchCancelResponse,
  type GeminiTitanBatchCancelResult,
  type GeminiTitanBatchCreateResponse,
  type GeminiTitanBatchOrderResult,
  type GeminiTitanCreateOrderParams,
  type GeminiTitanOrder,
  type GeminiTitanTerms,
  type GeminiTitanTermsStatus,
} from './gemini-titan.js';
export { SmarketsAccountClient } from './smarkets.js';
export {
  MYRIAD_AUTH_CLOCK_WINDOW_SECONDS,
  MYRIAD_BNB_CHAIN_ID,
  MYRIAD_EXCHANGE_ADDRESS,
  MYRIAD_MANAGER_ADDRESS,
  MyriadAccountClient,
  buildMyriadCanonicalRequest,
  buildMyriadOrder,
  buildMyriadRequestHeaders,
  isMyriadTimestampWithinWindow,
  signMyriadOrder,
  type MyriadCanonicalRequestArgs,
  type MyriadReadOptions,
  type MyriadRequestHeadersArgs,
} from './myriad.js';
export {
  PolymarketUsAccountClient,
  PolymarketUsDirectAdapter,
  buildPolymarketUsAuthHeaders,
  type PolymarketUsDirectAdapterOptions,
  type PolymarketUsFillsOptions,
  type PolymarketUsOpenOrdersOptions,
  type PolymarketUsPositionsOptions,
  type PolymarketUsReadOptions,
} from './polymarket-us.js';
export {
  LIMITLESS_APPROVAL_CONTRACTS,
  LIMITLESS_BASE_CHAIN_ID,
  LIMITLESS_KNOWN_SPENDERS,
  LIMITLESS_V3_SIMPLE_EXCHANGE,
  LimitlessAccountClient,
  LimitlessDirectAdapter,
  buildLimitlessRequestHeaders,
  buildLimitlessOrder,
  signLimitlessOrder,
  type LimitlessCtfOrderDomain,
  type LimitlessCtfOrderInput,
  type LimitlessCtfOrderSignOutput,
  type LimitlessDirectAdapterOptions,
  type LimitlessNativeCtfOrderSigner,
} from './limitless.js';
export {
  SxbetAccountClient,
  SxbetDirectAdapter,
  SxbetKycRequiredError,
  type SxbetCancelResult,
  type SxbetCancelledOrder,
  type SxbetDirectAdapterOptions,
  type SxbetNativeSignOutput,
  type SxbetNativeSigner,
  type SxbetNotCancelledOrder,
  type SxbetPendingCancelFill,
  type SxbetPendingFill,
} from './sxbet.js';
export { signSxbetV3Order, type SxbetTimeInForce, type SxbetV3Domain } from './sxbet-signing-v3.js';
export {
  SXBET_PERMIT_MIN_TTL_SECONDS,
  SXBET_PERMIT_TYPES,
  type SxbetPendingProxyDeposits,
  type SxbetProxyBalance,
  type SxbetProxyBalanceRow,
  type SxbetProxyDeployment,
  type SxbetProxyDeposit,
  type SxbetProxyDepositPermit,
  type SxbetProxyDepositPermitParams,
  type SxbetProxyDepositStatus,
  type SxbetProxyWallet,
} from './sxbet-proxy.js';
export {
  derivePredSafeTransactionHash,
  signPredSafeTransaction,
  PRED_BASE_CHAIN_ID,
  PRED_SAFE_TX_TYPE,
  PRED_SAFE_TX_TYPEHASH,
  PRED_SAFE_TX_TYPES,
  type PredSafeEnablementTransaction,
} from './pred.js';
export {
  PASCAL_CANCEL_COMMAND,
  PASCAL_CANCEL_PERMIT_LENGTH,
  PASCAL_DATA_API_URL,
  PASCAL_DEFAULT_RECV_WINDOW_MS,
  PASCAL_HEADER_LENGTH,
  PASCAL_MAX_CLOCK_SKEW_MS,
  PASCAL_MAX_RECV_WINDOW_MS,
  PASCAL_OFFCHAIN_FIELDS_DIGEST_HEX,
  PASCAL_PERMIT_VERSION,
  PASCAL_PLACE_COMMAND,
  PASCAL_PLACE_PERMIT_LENGTH,
  PASCAL_PRODUCTION_DEPLOYMENT_ID,
  PASCAL_SERVER_BUILD_VERSION,
  PASCAL_TRADE_API_URL,
  PascalAccountClient,
  normalizePascalOrder,
  signPascalServerPermit,
  validatePascalServerPermit,
  type PascalBuildOrder,
  type PascalDirectCancelParams,
  type PascalDirectCancelResult,
  type PascalDirectCreateOrderParams,
  type PascalDirectOrderSubmission,
  type PascalPermitSigner,
} from './pascal.js';
export * from './types.js';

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
  /** Novig V3 caller-signed credentials (WebCrypto Ed25519 or P-256 key). Never leaves process. */
  novig?: NovigVenueCredentials;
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
  /** Server-build seam for Polymarket venue-direct submit. */
  polymarketBuildOrder?: (params: ExecClobBuildOrderParams) => Promise<ExecutionDTO>;
  /** Reserve spend capacity immediately before a caller-side Polymarket submission. */
  polymarketReserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  /** Persist one direct venue receipt after a successful caller-side submission on Polymarket. */
  polymarketAckOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
  /** Server-build seam for Opinion venue-direct submit. */
  opinionBuildOrder?: (params: ExecClobBuildOrderParams) => Promise<ExecutionDTO>;
  /** Reserve spend capacity immediately before a caller-side Opinion submission. */
  opinionReserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  /** Persist one direct venue receipt after a successful caller-side submission on Opinion. */
  opinionAckOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
  /** Server-build seam for predict.fun venue-direct submit. */
  predictfunBuildOrder?: (params: ExecClobBuildOrderParams) => Promise<ExecutionDTO>;
  /** Reserve spend capacity immediately before a caller-side predict.fun submission. */
  predictfunReserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  /** Persist one direct venue receipt after a successful caller-side submit on predict.fun. */
  predictfunAckOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
  /** Server-build seam for Pascal venue-direct submit. */
  pascalBuildOrder?: (params: PascalDirectCreateOrderParams) => Promise<ExecutionDTO>;
  /** Reserve spend capacity immediately before a caller-side Pascal submission. */
  pascalReserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  /** Server-build seam for Pascal venue-direct cancel. */
  pascalBuildCancel?: (params: PascalDirectCancelParams) => Promise<ExecutionDTO>;
  /** Persist one direct venue receipt after a successful caller-side submission. */
  pascalAckOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
  /** Advanced/testing override for Hyperliquid's public API origin. */
  hyperliquidBaseUrl?: string;
  /** Advanced/testing override for Polymarket's public data API origin. */
  polymarketDataApiUrl?: string;
  /** Advanced/testing override for Kalshi's API origin. */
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
  /** Advanced/testing override for Novig V3 direct API origin. */
  novigBaseUrl?: string;
}

export interface VenueAccountsClient {
  hyperliquid: HyperliquidAccountClient;
  polymarket: PolymarketAccountClient;
  kalshi: KalshiAccountClient;
  opinion: OpinionAccountClient;
  predictfun: PredictfunAccountClient;
  rain: RainAccountClient;
  gemini: GeminiTitanAccountClient;
  smarkets: SmarketsAccountClient;
  myriad: MyriadAccountClient;
  polymarketUs: PolymarketUsAccountClient;
  limitless: LimitlessAccountClient;
  sxbet: SxbetAccountClient;
  pascal: PascalAccountClient;
  novig: NovigAccountClient;
}

/**
 * Create venue account readers and venue-direct traders. Credentials
 * stay in this process and are never sent to Predictefy reads, stream, or exec origins.
 */
export function createVenueAccountsClient(
  options: VenueAccountsClientOptions = {},
): VenueAccountsClient {
  const credentials = options.venueCredentials ?? {};
  // The direct-venue transport is a separate trust boundary from Predictefy's hosted fetch seam.
  const venueFetch = options.venueFetch ?? options.fetchImpl;
  return {
    hyperliquid: new HyperliquidAccountClient({
      address: credentials.hyperliquid?.address,
      fetchImpl: venueFetch,
      baseUrl: options.hyperliquidBaseUrl,
    }),
    polymarket: new PolymarketAccountClient({
      address: credentials.polymarket?.address,
      apiKey: credentials.polymarket?.apiKey,
      secret: credentials.polymarket?.secret,
      passphrase: credentials.polymarket?.passphrase,
      fetchImpl: venueFetch,
      dataApiUrl: options.polymarketDataApiUrl,
      clock: options.clock,
      buildOrder: options.polymarketBuildOrder,
      reserveOrder: options.polymarketReserveOrder,
      ackOrder: options.polymarketAckOrder,
      volumeReporter: options.volumeReporter,
      volumeAccountAlias: options.volumeAccountAlias,
    }),
    kalshi: new KalshiAccountClient({
      credentials: credentials.kalshi,
      fetchImpl: venueFetch,
      baseUrl: options.kalshiBaseUrl,
      clock: options.clock,
      volumeReporter: options.volumeReporter,
      volumeAccountAlias: options.volumeAccountAlias,
    }),
    opinion: new OpinionAccountClient({
      credentials: credentials.opinion,
      fetchImpl: venueFetch,
      clock: options.clock,
      buildOrder: options.opinionBuildOrder,
      reserveOrder: options.opinionReserveOrder,
      ackOrder: options.opinionAckOrder,
      volumeReporter: options.volumeReporter,
      volumeAccountAlias: options.volumeAccountAlias,
    }),
    predictfun: new PredictfunAccountClient({
      credentials: credentials.predictfun,
      fetchImpl: venueFetch,
      buildOrder: options.predictfunBuildOrder,
      reserveOrder: options.predictfunReserveOrder,
      ackOrder: options.predictfunAckOrder,
      volumeReporter: options.volumeReporter,
      volumeAccountAlias: options.volumeAccountAlias,
    }),
    rain: new RainAccountClient({
      credentials: credentials.rain,
      fetchImpl: venueFetch,
      apiUrl: options.rainApiUrl,
      clock: options.clock,
      volumeReporter: options.volumeReporter,
      volumeAccountAlias: options.volumeAccountAlias,
    }),
    gemini: new GeminiTitanAccountClient({
      credentials: credentials.gemini,
      fetchImpl: venueFetch,
      clock: options.geminiClock,
      volumeReporter: options.volumeReporter,
      volumeAccountAlias: options.volumeAccountAlias,
    }),
    smarkets: new SmarketsAccountClient({
      credentials: credentials.smarkets,
      fetchImpl: venueFetch,
      clock: options.clock,
      volumeReporter: options.volumeReporter,
      volumeAccountAlias: options.volumeAccountAlias,
    }),
    myriad: new MyriadAccountClient({
      credentials: credentials.myriad,
      fetchImpl: venueFetch,
      baseUrl: options.myriadBaseUrl,
      clock: options.clock,
      volumeReporter: options.volumeReporter,
      volumeAccountAlias: options.volumeAccountAlias,
    }),
    polymarketUs: new PolymarketUsAccountClient({
      credentials: credentials.polymarketUs,
      fetchImpl: venueFetch,
      baseUrl: options.polymarketUsBaseUrl,
      clock: options.clock,
      volumeReporter: options.volumeReporter,
      volumeAccountAlias: options.volumeAccountAlias,
    }),
    limitless: new LimitlessAccountClient({
      credentials: credentials.limitless,
      fetchImpl: venueFetch,
      baseUrl: options.limitlessBaseUrl,
      clock: options.clock,
      salt: options.limitlessSalt,
      volumeReporter: options.volumeReporter,
      volumeAccountAlias: options.volumeAccountAlias,
    }),
    sxbet: new SxbetAccountClient({
      credentials: credentials.sxbet,
      fetchImpl: venueFetch,
      baseUrl: options.sxbetBaseUrl,
      clock: options.clock,
      volumeReporter: options.volumeReporter,
      volumeAccountAlias: options.volumeAccountAlias,
    }),
    pascal: new PascalAccountClient({
      credentials: credentials.pascal,
      fetchImpl: venueFetch,
      clock: options.clock,
      buildOrder: options.pascalBuildOrder,
      buildCancel: options.pascalBuildCancel,
      reserveOrder: options.pascalReserveOrder,
      ackOrder: options.pascalAckOrder,
      volumeReporter: options.volumeReporter,
      volumeAccountAlias: options.volumeAccountAlias,
    }),
    novig: new NovigAccountClient({
      credentials: credentials.novig,
      fetchImpl: venueFetch,
      baseUrl: options.novigBaseUrl,
      clock: options.clock,
    }),
  };
}

import { LIMITLESS_BASE_CHAIN_ID, LIMITLESS_V3_SIMPLE_EXCHANGE } from './limitless.js';

export const BASE_CLOB_EXCHANGE_CONFIG = Object.freeze({
  venue: 'limitless',
  domainName: 'Limitless CTF Exchange',
  domainVersion: '1',
  chainId: LIMITLESS_BASE_CHAIN_ID,
  verifyingContracts: [LIMITLESS_V3_SIMPLE_EXCHANGE] as const,
});
