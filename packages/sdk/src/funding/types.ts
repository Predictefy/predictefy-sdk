// Duplicated from @predictefy/venues funding-capabilities (SDK has no workspace deps).
// The compile-only parity guard pins drift.
export type FundingClass =
  | 'needs_deposit'
  | 'trade_from_wallet'
  | 'fiat_custodied'
  | 'not_applicable';

export type BridgeProvider = 'lifi' | 'glide' | 'none';

export interface VenueFunding {
  fundingClass: FundingClass;
  bridgeProvider: BridgeProvider;
  chainId: number | null;
  chainKey: string | null;
  collateral: { symbol: string; address: string | null; decimals: number } | null;
  approval: {
    spender: string;
    kind: 'erc20_approve' | 'eip2612_permit';
    note?: string;
  } | null;
  depositStep: string | null;
  notes: string;
}

export interface FundingVenueParams {
  venue: string;
}

export interface HyperliquidFundingStepsParams {
  /** Master account whose public spot USDC balance is read. */
  owner: string;
  /** Desired first-party HIP-4 spot USDC balance. */
  targetAmount?: string;
}

export interface HyperliquidFundingReadiness {
  spotUsdcBalance: string;
  targetAmount?: string;
  shortfall?: string;
}

export interface HyperliquidFundingStep {
  index: 1;
  id: 'transfer_spot_usdc_to_named_dex';
  kind: 'hyperliquid_transfer';
  description: string;
  action: import('../venue-accounts/hyperliquid.js').HyperliquidSendAssetAction;
  nonce: number;
  typedData: import('../venue-accounts/hyperliquid.js').HyperliquidSendAssetTypedData;
  agentAlternative: {
    signableByApprovedAgent: true;
    action: import('../venue-accounts/hyperliquid.js').HyperliquidAgentSendAssetAction;
    nonce: number;
  };
}

export interface HyperliquidFundingStepsResponse {
  venue: 'hyperliquid';
  owner: string;
  readiness: HyperliquidFundingReadiness;
  reason: 'readiness_only' | 'collateral_already_in_place' | 'insufficient_spot_usdc';
  steps: HyperliquidFundingStep[];
}

export type PolymarketFundingSource = 'pusd' | 'usdce';
export type PolymarketFundingExchange = 'ctf' | 'neg_risk';

interface PolymarketFundingStepsParamsBase {
  venue: 'polymarket';
  /** Positive human decimal amount with at most six decimal places. */
  amount: string;
  exchange: PolymarketFundingExchange;
}

/** Hosted Polymarket funding-step request. USDC.e wrapping requires its pUSD recipient. */
export type PolymarketFundingStepsParams = PolymarketFundingStepsParamsBase &
  ({ sourceAsset: 'pusd'; recipient?: string } | { sourceAsset: 'usdce'; recipient: string });

export type BuildHyperliquidFundingStepsParams = HyperliquidFundingStepsParams & {
  venue: 'hyperliquid';
};

export type BuildFundingStepsParams =
  | PolymarketFundingStepsParams
  | BuildHyperliquidFundingStepsParams;

/** Complete unsigned Polygon transaction returned for caller-side review and signing. */
export interface UnsignedFundingTransaction {
  to: string;
  data: string;
  value: '0x0';
  chainId: 137;
}

export interface ExecutableFundingStep {
  index: 1 | 2 | 3 | 4;
  id:
    | 'approve_usdce_to_onramp'
    | 'wrap_usdce_to_pusd'
    | 'approve_pusd_to_exchange'
    | 'approve_pusd_to_neg_risk_adapter';
  kind: 'erc20_approve' | 'collateral_wrap';
  description: string;
  /**
   * Present (always true) only on finite Polymarket pUSD approvals. Before signing, read the
   * on-chain allowance for this step's spender and skip the step when it is already uint256.max:
   * approve() would replace the max approval that Polymarket NEX requires.
   */
  skipIfMaxApproved?: true;
  unsignedTransaction: UnsignedFundingTransaction;
}

export interface PolymarketFundingSteps {
  venue: 'polymarket';
  amount: string;
  sourceAsset: PolymarketFundingSource;
  exchange: PolymarketFundingExchange;
  steps: ExecutableFundingStep[];
}

export type BuildFundingStepsResponse = PolymarketFundingSteps | HyperliquidFundingStepsResponse;

export interface BridgeQuoteParams {
  fromChain: string | number;
  fromToken: string;
  /** Base-unit amount; Hyperliquid interprets it as a six-decimal USDC funding amount. */
  fromAmount: string;
  fromAddress: string;
  toChain?: string | number;
  toToken?: string;
  toVenue?: string;
  /** Destination-chain recipient. LI.FI requires it for cross-VM routes such as EVM to Solana. */
  toAddress?: string;
  slippage?: string | number;
}

export interface BridgeStatusParams {
  txHash: string;
  fromChain?: string | number;
  toChain?: string | number;
  bridge?: string;
}

export interface TransferPlanParams {
  fromVenue: string;
  toVenue: string;
  /** Human decimal amount withdrawn from fromVenue, before its flat withdrawal fee. */
  amount: string | number;
  /** The caller's own address: withdrawal destination, bridge payer, and approver. */
  owner: string;
  /** Destination exchange for the final finite approval. Defaults to the standard CLOB. */
  exchange?: PolymarketFundingExchange;
  slippage?: string | number;
}

/** Server-built withdraw3 request. The caller signs it and POSTs it to the venue itself. */
export interface TransferPlanWithdrawRequest {
  action: {
    type: 'withdraw3';
    hyperliquidChain: 'Mainnet';
    signatureChainId: '0xa4b1';
    destination: string;
    amount: string;
    time: number;
  };
  nonce: number;
  typedData: {
    domain: {
      name: 'HyperliquidSignTransaction';
      version: '1';
      chainId: 42161;
      verifyingContract: '0x0000000000000000000000000000000000000000';
    };
    types: Record<string, TypedDataField[]>;
    primaryType: 'HyperliquidTransaction:Withdraw';
    message: { hyperliquidChain: 'Mainnet'; destination: string; amount: string; time: number };
  };
  feeUsdc: '1';
  /** What actually arrives: the requested amount minus the venue's flat fee. */
  netAmount: string;
  submission: {
    method: 'POST';
    url: 'https://api.hyperliquid.xyz/exchange';
    body: { action: TransferPlanWithdrawRequest['action']; nonce: number; signature: string };
  };
}

interface TransferPlanLegBase {
  index: number;
  /** Always 'caller'; Predictefy signs and submits nothing on this surface. */
  signer: 'caller';
  summary: string;
  /** What to watch for before starting the next leg. */
  await: string;
}

export interface TransferPlanWithdrawLeg extends TransferPlanLegBase {
  kind: 'venue_withdraw';
  venue: string;
  withdraw: TransferPlanWithdrawRequest;
}

export interface TransferPlanBridgeLeg extends TransferPlanLegBase {
  kind: 'bridge_quote';
  /** A parameterized reference, not an embedded quote: quotes expire before leg 1 lands. */
  request: { method: 'GET'; path: '/v1/bridge/quote'; query: Record<string, string> };
  destination: { chain: string; token: string };
}

export interface TransferPlanApproveLeg extends TransferPlanLegBase {
  kind: 'collateral_approve';
  venue: string;
  steps: ExecutableFundingStep[];
}

export type TransferPlanLeg =
  | TransferPlanWithdrawLeg
  | TransferPlanBridgeLeg
  | TransferPlanApproveLeg;

export interface TransferPlan {
  fromVenue: string;
  toVenue: string;
  owner: string;
  amount: string;
  /** The amount the bridge and approval legs move, after the withdrawal fee. */
  bridgeAmount: string;
  custody: string;
  legs: TransferPlanLeg[];
}

export interface CreateBridgeSessionParams {
  fromChain: string | number;
  fromToken: string;
  /** Base-unit amount using the same destination semantics as getBridgeQuote. */
  fromAmount: string;
  fromAddress: string;
  /** Glide-backed destination venue selected during the quote step. */
  toVenue: 'sxbet' | 'hyperliquid';
  /** CAIP-19 payment currency returned by getBridgeQuote. */
  paymentCurrency: string;
}

export interface UpdateBridgeSessionPaymentParams {
  /** Hash returned after the caller broadcasts unsignedTransaction. */
  paymentTransactionHash: string;
}

/** Glide acknowledgement after Predictefy reports the caller's payment transaction hash. */
export interface UpdateBridgeSessionPaymentResult {
  success: boolean;
  [field: string]: unknown;
}

/** Caller-signed EVM payment transaction. Unknown Glide fields are preserved. */
export interface BridgeSessionUnsignedTransaction {
  to: string;
  /** Primary wallet calldata field returned by Glide's REST API. */
  input?: string;
  /** Compatibility fallback for Glide/provider transaction variants that use data. */
  data?: string;
  value?: string;
  chainId?: string | number;
  [field: string]: unknown;
}

/**
 * Glide session passthrough. For signAndSendTransaction, submit unsignedTransaction with
 * `input` as calldata, report its hash, then poll. signTypedData denotes Glide's gasless
 * typed-data payment variant. First-party Hyperliquid HIP-4 collateral remains in spot.
 */
export interface BridgeSession {
  sessionId: string;
  unsignedTransaction: BridgeSessionUnsignedTransaction | null;
  /** signTypedData uses unsignedTypedData instead of an EVM transaction. */
  paymentAction?: 'signAndSendTransaction' | 'signTypedData' | 'redirectToUrl' | 'transfer';
  unsignedTypedData?: unknown;
  createdAt?: string;
  expiresAt?: string;
  expired?: boolean;
  paymentStatus?: string;
  paymentTransactionHash?: string | null;
  sponsoredTransactionStatus?: string;
  sponsoredTransactionHash?: string | null;
  paymentAmount?: string;
  paymentAmountUSD?: string;
  serviceFeeUSD?: string;
  gasFeeUSD?: string;
  paymentTransactionGasFeeUSD?: string;
  totalFeeUSD?: string;
  [field: string]: unknown;
}

/** Unsigned request returned by LI.FI. The caller's wallet must review and sign it. */
export interface BridgeTransactionRequest {
  to?: string;
  data?: string;
  value?: string;
  chainId?: number;
  [field: string]: unknown;
}

/** LI.FI quote passthrough. Unknown upstream fields are intentionally preserved. */
export interface LifiBridgeQuote {
  transactionRequest?: BridgeTransactionRequest;
  [field: string]: unknown;
}

/** Documented Glide payment option. Unknown upstream fields are intentionally preserved. */
export interface GlidePaymentOption {
  payerAccount: string | null;
  paymentCurrency: string;
  paymentAmount: string;
  paymentAmountUSD: string;
  balance: string;
  balanceUSD: string;
  currencyName: string;
  currencySymbol: string;
  currencyLogoUrl: string;
  chainId: string;
  chainName: string;
  chainLogoUrl: string;
  transactionAmount: string;
  transactionCurrency: string;
  transactionAmountUSD: string;
  transactionCurrencyName: string;
  transactionCurrencySymbol: string;
  transactionCurrencyLogoUrl: string;
  totalFeeUSD: string;
  hasSufficientBalance: boolean;
  [field: string]: unknown;
}

/** Provider-native LI.FI quote object or Glide payment-options array. */
export type BridgeQuote = LifiBridgeQuote | GlidePaymentOption[];

/** LI.FI status passthrough, including provider-specific statuses and substates. */
export interface BridgeStatus {
  status?: string;
  substatus?: string;
  [field: string]: unknown;
}

export interface BuildApprovalTxParams {
  venue: string;
  /** Human decimal token amount. Numbers are accepted only when safely representable. */
  amount: string | number;
  /**
   * Required for per-market and market-derived spender registries. Venues with multiple verified
   * spenders (such as Predict.fun and other multi-exchange or fee-module venues) also accept it
   * to select one of their verified spenders; omit it there for the default CTF exchange.
   * Predict.fun markets on the PREDICT protocol always need it: pass the PREDICT Exchange
   * 0x00000000009b45227835cf7dFfe6385d4EE937CC, because the default covers LEGACY markets only.
   * Fixed-spender venues such as Polymarket accept only their own spender; omit it there.
   */
  marketSpender?: string;
}

/** Unsigned ERC-20 approval transaction. The caller reviews and signs it locally. */
export interface UnsignedApprovalTx {
  to: string;
  data: string;
  value: '0x0';
  chainId: number;
  /**
   * Show this to the user before signing. Set on finite Polymarket pUSD approvals only. It is
   * non-enumerable, so JSON, spreads and wallet requests carry just the transaction fields.
   */
  readonly warning?: string;
}

/** Unsigned EVM transaction. The caller reviews and signs it locally. */
export interface UnsignedFundingTx {
  to: string;
  data: string;
  value: '0x0';
  chainId: number;
}

export interface BuildDepositTxParams {
  venue: string;
  /** Human decimal token amount. Hyperliquid accepts native Arbitrum USDC only. */
  amount: string | number;
}

export interface BuildWithdrawRequestParams {
  venue: string;
  destination: string;
  /** Human decimal USD amount. */
  amount: string | number;
  /** Caller-selected millisecond timestamp. It is also Hyperliquid's required nonce. */
  timeMs: number;
}

export interface TypedDataField {
  name: string;
  type: string;
}

export interface HyperliquidWithdrawRequest {
  typedData: {
    domain: {
      name: 'HyperliquidSignTransaction';
      version: '1';
      chainId: 42161;
      verifyingContract: '0x0000000000000000000000000000000000000000';
    };
    types: Record<string, TypedDataField[]>;
    primaryType: 'HyperliquidTransaction:Withdraw';
    message: {
      hyperliquidChain: 'Mainnet';
      destination: string;
      amount: string;
      time: number;
    };
  };
  action: {
    type: 'withdraw3';
    hyperliquidChain: 'Mainnet';
    signatureChainId: '0xa4b1';
    destination: string;
    amount: string;
    time: number;
  };
  nonce: number;
  endpointNote: 'POST https://api.hyperliquid.xyz/exchange with {action, nonce, signature}';
}

export interface BuildCollateralWrapTxsParams {
  /** Optional runtime capability assertion for callers using a venue variable. */
  venue?: string;
  /** Human decimal USDC.e amount. Only a finite allowance for this amount is emitted. */
  amount: string | number;
  /** Recipient of the wrapped pUSD. */
  to: string;
}

export interface BuildDepositWalletFundingTxParams {
  /** Optional runtime capability assertion for callers using a venue variable. */
  venue?: string;
  depositWallet: string;
  /** Human decimal pUSD amount. */
  amount: string | number;
}

export interface BuildPermitRequestParams {
  /** Optional runtime capability assertion for callers using a venue variable. */
  venue?: string;
  owner: string;
  /** Human decimal USDC value. It is converted to 6-decimal base units. */
  value: string | number;
  deadline: string | number;
  /** Read from USDC.name() on SX Network. */
  name: string;
  /**
   * "1" for SX Network USDC. version() is not implemented; proven on 2026-07-27
   * by matching DOMAIN_SEPARATOR() on chain 4162.
   */
  version: string;
  /** Read from USDC.nonces(owner) on SX Network. */
  nonce: string | number;
  /**
   * Pin the SX Bet API generation this permit is for. Pass `'v3'` when you construct venue
   * clients directly with `apiVersion`, so a V3 client beside a funding client pinned to a V2
   * sandbox is never handed a V2 permit for a spender and route that V3 removed.
   *
   * **Tighten-only.** This can turn the V3 refusal ON, never off: `SXBET_API_VERSION=v3` is
   * the operator's cutover declaration and application code must not be able to outrank it.
   * A `'v2'` here does not re-enable the builder under a v3 environment, and any unrecognised
   * value simply fails to tighten rather than disabling the gate.
   */
  sxbetApiVersion?: 'v2' | 'v3';
}

export interface SxBetPermitRequest {
  typedData: {
    domain: {
      name: string;
      version: string;
      chainId: 4162;
      verifyingContract: '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B';
    };
    types: Record<string, TypedDataField[]>;
    primaryType: 'Permit';
    message: {
      owner: string;
      spender: '0x38aef22152BC8965bf0af7Cf53586e4b0C4E9936';
      value: string;
      nonce: string;
      deadline: string;
    };
  };
  submission: {
    method: 'POST';
    url: 'https://api.sx.bet/orders/approve';
    body: {
      owner: string;
      spender: '0x38aef22152BC8965bf0af7Cf53586e4b0C4E9936';
      tokenAddress: '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B';
      value: string;
      deadline: string;
      signature: '<caller-signed>';
    };
  };
}

export interface CreatePolymarketWithdrawalRequestParams {
  /** The user's source Polymarket wallet on Polygon. */
  address: string;
  toChainId: string | number;
  toTokenAddress: string;
  recipientAddr: string;
  builderCode?: string;
}

export interface PolymarketWithdrawalHttpRequest {
  method: 'POST';
  url: 'https://bridge.polymarket.com/withdraw';
  headers: Record<string, string>;
  body: {
    address: string;
    toChainId: string;
    toTokenAddress: string;
    recipientAddr: string;
  };
}

export interface PolymarketWithdrawalAddresses {
  address: { evm: string; svm: string; btc: string };
  note: string;
}

export interface BuildSxOrbitDepositTxsParams {
  /** Human decimal Ethereum USDC amount. Only a finite approval is emitted. */
  amount: string | number;
  recipient: string;
  maxGas: string | number;
  gasPriceBid: string | number;
  /** Live-reference ABI bytes for SX custom-gas-token retryable fees. */
  data: string;
}
