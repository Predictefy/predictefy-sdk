import { getAddress, Interface } from 'ethers';
import { readBoundedText } from '../bounded-body.js';
import {
  FundingUnavailableError,
  mapApiError,
  NetworkError,
  NotSupportedError,
  PredictefyError,
  ValidationError,
} from '../errors.js';
import {
  POLYMARKET_APPROVAL_CONTRACTS,
  PolymarketMaxPusdApprovalRequiredError,
  buildPolymarketMaxPusdApprovalPrompt,
  isPolymarketMaxPusdAmountRequest,
  type PolymarketApprovalExchange,
} from '../venue-accounts/polymarket.js';
import { HttpClient } from '../http.js';
import { resolveFetch } from '../venue-accounts/shared.js';
import { sxbetApiVersion } from '../venue-accounts/sxbet-version.js';
import {
  fundingRegistryEntry,
  POLYMARKET_NEX_FINITE_APPROVAL_WARNING,
  selectableSpenders,
} from './registry.js';
import type {
  BridgeQuote,
  BridgeQuoteParams,
  BridgeSession,
  BridgeStatus,
  BridgeStatusParams,
  BuildApprovalTxParams,
  BuildCollateralWrapTxsParams,
  BuildDepositTxParams,
  BuildDepositWalletFundingTxParams,
  BuildFundingStepsParams,
  BuildFundingStepsResponse,
  BuildHyperliquidFundingStepsParams,
  BuildPermitRequestParams,
  BuildSxOrbitDepositTxsParams,
  BuildWithdrawRequestParams,
  CreateBridgeSessionParams,
  CreatePolymarketWithdrawalRequestParams,
  FundingVenueParams,
  HyperliquidFundingStepsParams,
  HyperliquidFundingStepsResponse,
  HyperliquidWithdrawRequest,
  PolymarketFundingSteps,
  PolymarketFundingStepsParams,
  PolymarketWithdrawalAddresses,
  PolymarketWithdrawalHttpRequest,
  SxBetPermitRequest,
  TransferPlan,
  TransferPlanParams,
  UnsignedApprovalTx,
  UnsignedFundingTx,
  UpdateBridgeSessionPaymentParams,
  UpdateBridgeSessionPaymentResult,
  VenueFunding,
} from './types.js';

export * from './types.js';
export {
  FUNDING_REGISTRY,
  fundingRegistryEntry,
  POLYMARKET_NEX_FINITE_APPROVAL_WARNING,
} from './registry.js';
export {
  POLYMARKET_APPROVAL_CONTRACTS,
  POLYMARKET_MAX_PUSD_APPROVAL_ERROR_CODE,
  buildPolymarketMaxPusdApprovalPrompt,
  detectPolymarketMaxPusdApprovalRequirement,
  isPolymarketMaxPusdAmountRequest,
  polymarketApprovalSpenders,
  PolymarketMaxPusdApprovalRequiredError,
  type PolymarketApprovalExchange,
  type PolymarketMaxPusdApprovalPrompt,
  type PolymarketMaxPusdApprovalRequiredErrorInit,
} from '../venue-accounts/polymarket.js';
// SELL orders need a conditional-token (ERC-1155) operator approval instead of pUSD.
export {
  POLYMARKET_CONDITIONAL_TOKENS,
  POLYMARKET_CTF_APPROVAL_ERROR_CODE,
  PolymarketCtfApprovalRequiredError,
  buildPolymarketCtfApprovalPrompt,
  detectPolymarketCtfApprovalRequirement,
  evaluatePolymarketSellCtfApproval,
  readPolymarketSellCtfApproval,
  type PolymarketCtfApprovalPrompt,
  type PolymarketCtfApprovalRequiredErrorInit,
  type PolymarketSellCtfApprovalReadiness,
} from '../venue-accounts/polymarket.js';
export {
  IS_APPROVED_FOR_ALL_SELECTOR,
  decodeIsApprovedForAllResult,
  encodeErc1155IsApprovedForAllCall,
} from '../venue-accounts/erc1155-approval.js';

const APPROVE_SELECTOR = '095ea7b3';
const TRANSFER_SELECTOR = 'a9059cbb';
const WRAP_SELECTOR = '62355638';
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const PLAIN_DECIMAL_RE = /^(0|[1-9]\d*)(?:\.(\d+))?$/;
const UINT_STR_RE = /^(0|[1-9]\d*)$/;
const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})+$/;
const ZERO_ADDRESS_RE = /^0x0{40}$/;
const TRAILING_ZEROS_RE = /0+$/;
const NON_PRINTABLE_ASCII_RE = /[^\x21-\x7e]/;
const MAX_WHOLE_TOKENS = 10n ** 12n;
const UINT256_MAX = 2n ** 256n - 1n;
const UINT256_MAX_DIGITS = 78;
const SCALE_6 = 1_000_000n;
const SCALE_18 = 1_000_000_000_000_000_000n;
const HYPERLIQUID_FUNDING_CAPABILITY_CODES = new Set([
  'ROUTE_NOT_FOUND',
  'NOT_FOUND',
  'NOT_SUPPORTED',
  'FUNDING_UNSUPPORTED',
  'VENUE_NOT_SUPPORTED',
  'EXCHANGE_NOT_AVAILABLE',
]);

const HYPERLIQUID_CHAIN_ID = 42161;
const HYPERLIQUID_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const HYPERLIQUID_BRIDGE2 = '0x2df1c51e09aecf9cacb7bc98cb1742757f163df7';
const HYPERLIQUID_MIN_DEPOSIT_UNITS = 5_000_000n;

const POLYGON_CHAIN_ID = 137;
const POLYMARKET_USDCE = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const POLYMARKET_ONRAMP = '0x93070a847efEf7F70739046A929D47a521F5B8ee';
const POLYMARKET_PUSD = '0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB';

const SXBET_CHAIN_ID = 4162;
const SXBET_USDC = '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B';
/** Retired V2 spender. Only buildPermitRequest uses it, and only under a V2 sandbox pin. */
const SXBET_TOKEN_TRANSFER_PROXY = '0x38aef22152BC8965bf0af7Cf53586e4b0C4E9936';

const ETHEREUM_CHAIN_ID = 1;
const ETHEREUM_USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const SX_ORBIT_PARENT_ERC20_GATEWAY = '0xB4968C66BECc8fb4f73b50354301c1aDb2Abaa91';
const SX_ORBIT_PARENT_GATEWAY_ROUTER = '0x5F00446D785421d65B50c192D7129e3C3906438A';
const POLYMARKET_WITHDRAW_URL = 'https://bridge.polymarket.com/withdraw' as const;
// #12: the answer is three addresses and a note, so anything past this is not that answer.
const WITHDRAW_RESPONSE_MAX_BYTES = 256 * 1024;

const POLYMARKET_CTF_EXCHANGE_LOWER = POLYMARKET_APPROVAL_CONTRACTS.ctfExchange.toLowerCase();
const POLYMARKET_NEG_RISK_EXCHANGE_LOWER =
  POLYMARKET_APPROVAL_CONTRACTS.negRiskExchange.toLowerCase();
const POLYMARKET_NEG_RISK_ADAPTER_LOWER =
  POLYMARKET_APPROVAL_CONTRACTS.negRiskAdapter.toLowerCase();

const HYPERLIQUID_BRIDGE2_TRANSFER_PREFIX = `0x${TRANSFER_SELECTOR}${HYPERLIQUID_BRIDGE2.slice(2).toLowerCase().padStart(64, '0')}`;
const POLYMARKET_ONRAMP_APPROVE_PREFIX = `0x${APPROVE_SELECTOR}${POLYMARKET_ONRAMP.slice(2).toLowerCase().padStart(64, '0')}`;
const POLYMARKET_WRAP_USDCE_PREFIX = `0x${WRAP_SELECTOR}${POLYMARKET_USDCE.slice(2).toLowerCase().padStart(64, '0')}`;
const SX_ORBIT_APPROVE_PREFIX = `0x${APPROVE_SELECTOR}${SX_ORBIT_PARENT_ERC20_GATEWAY.slice(2).toLowerCase().padStart(64, '0')}`;

const SELECTABLE_SPENDERS_BY_VENUE = new Map<string, ReadonlyMap<string, string> | null>();

function selectableSpenderLookup(venue: string): ReadonlyMap<string, string> | null {
  const cached = SELECTABLE_SPENDERS_BY_VENUE.get(venue);
  if (cached !== undefined) return cached;
  const list = selectableSpenders(venue);
  if (!list) {
    SELECTABLE_SPENDERS_BY_VENUE.set(venue, null);
    return null;
  }
  const map = new Map<string, string>();
  for (let i = 0; i < list.length; i += 1) {
    const addr = list[i]!;
    map.set(addr.toLowerCase(), addr);
  }
  SELECTABLE_SPENDERS_BY_VENUE.set(venue, map);
  return map;
}

/** This fallback stays experimental until a live-verified SX fee-data golden vector exists. */
export const SX_ORBIT_DEPOSIT_EXPERIMENTAL = true as const;

const sxOrbitRouterInterface = new Interface([
  'function outboundTransfer(address _token,address _to,uint256 _amount,uint256 _maxGas,uint256 _gasPriceBid,bytes _data)',
]);

function scaleForDecimals(decimals: number): bigint {
  if (decimals === 6) return SCALE_6;
  if (decimals === 18) return SCALE_18;
  return 10n ** BigInt(decimals);
}

function uint256Word(units: bigint): string {
  return units.toString(16).padStart(64, '0');
}

function validation(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message,
    retryable: false,
  });
}

function unsupported(message: string): NotSupportedError {
  return new NotSupportedError({
    // 501, matching venue-accounts' helper for the same NOT_SUPPORTED concept. A caller
    // following an error message from this surface to a venue-direct one should not see the
    // status change underneath a single idea.
    status: 501,
    code: 'NOT_SUPPORTED',
    message,
    retryable: false,
  });
}

function parseUnits(amount: string | number, decimals: number, label = 'amount'): bigint {
  if (typeof amount === 'number') {
    if (!Number.isSafeInteger(amount)) {
      throw validation(`${label} numbers must be safe integers; use a decimal string otherwise`);
    }
    amount = String(amount);
  }
  const match = PLAIN_DECIMAL_RE.exec(amount);
  if (!match) throw validation(`${label} must be a positive plain decimal string`);
  const whole = BigInt(match[1]!);
  const fraction = match[2] ?? '';
  if (fraction.length > decimals) {
    throw validation(`${label} has more than ${decimals} decimal places`);
  }
  const scale = scaleForDecimals(decimals);
  const units =
    fraction.length === 0 ? whole * scale : whole * scale + BigInt(fraction.padEnd(decimals, '0'));
  if (units <= 0n) throw validation(`${label} must be greater than zero`);
  if (units > MAX_WHOLE_TOKENS * scale) {
    throw validation(`${label} exceeds the 10^12 whole-token finite cap`);
  }
  return units;
}

function decimalAmount(units: bigint, decimals: number): string {
  const scale = scaleForDecimals(decimals);
  const whole = units / scale;
  const remainder = units % scale;
  if (remainder === 0n) return whole.toString();
  const fraction = remainder.toString().padStart(decimals, '0').replace(TRAILING_ZEROS_RE, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function uintString(value: string | number, name: string, positive = false): string {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw validation(`${name} numbers must be safe integers; use a decimal string otherwise`);
    }
    value = String(value);
  }
  if (!UINT_STR_RE.test(value)) {
    throw validation(`${name} must be an unsigned plain integer`);
  }
  if (positive && value === '0') {
    throw validation(`${name} is outside the supported uint256 range`);
  }
  if (value.length >= UINT256_MAX_DIGITS) {
    const parsed = BigInt(value);
    if (parsed > UINT256_MAX) {
      throw validation(`${name} is outside the supported uint256 range`);
    }
  }
  return value;
}

function requiredString(value: string, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw validation(`${name} is required and must be read from the token contract`);
  }
  return value;
}

function requiredBytes(value: string, name: string): string {
  if (!HEX_BYTES_RE.test(value)) {
    throw validation(`${name} must be non-empty 0x-prefixed ABI bytes`);
  }
  return value;
}

function isWithdrawalResponse(value: unknown): value is PolymarketWithdrawalAddresses {
  if (!value || typeof value !== 'object') return false;
  const response = value as Partial<PolymarketWithdrawalAddresses>;
  return (
    typeof response.note === 'string' &&
    !!response.address &&
    typeof response.address.evm === 'string' &&
    typeof response.address.svm === 'string' &&
    typeof response.address.btc === 'string'
  );
}

function checkedAddress(address: string, name: string): string {
  if (typeof address !== 'string' || !ADDRESS_PATTERN.test(address)) {
    throw validation(`${name} must be a 0x-prefixed address`);
  }
  return address;
}

/**
 * An address that receives funds or an allowance. A mistyped one cannot be recovered on-chain, so
 * mixed case must match its EIP-55 checksum. All-lowercase and all-uppercase carry no checksum.
 */
function recipientAddress(address: string, name: string): string {
  checkedAddress(address, name);
  if (ZERO_ADDRESS_RE.test(address)) throw validation(`${name} must not be the zero address`);
  try {
    getAddress(address);
  } catch {
    throw validation(`${name} has an invalid EIP-55 checksum; copy the address again`);
  }
  return address;
}

function requireVenue(
  actual: string | undefined,
  expected: string,
  builder: string,
  optional = false,
): void {
  if (actual === expected || (optional && actual == null)) return;
  const note =
    actual == null
      ? 'venue is required'
      : (fundingRegistryEntry(actual)?.notes ?? `unknown venue ${actual}`);
  throw unsupported(`${builder} is not supported for ${actual}: ${note}`);
}

/** Maps a known Polymarket spender to its exchange; any other address stays unverified. */
function polymarketExchangeForSpender(spender: string): PolymarketApprovalExchange | undefined {
  const lower = spender.toLowerCase();
  if (lower === POLYMARKET_CTF_EXCHANGE_LOWER) return 'ctf';
  return lower === POLYMARKET_NEG_RISK_EXCHANGE_LOWER || lower === POLYMARKET_NEG_RISK_ADAPTER_LOWER
    ? 'neg_risk'
    : undefined;
}

function addressWord(address: string, name: string): string {
  if (!ADDRESS_PATTERN.test(address)) throw validation(`${name} must be a 0x-prefixed address`);
  return address.slice(2).toLowerCase().padStart(64, '0');
}

/**
 * Hosted funding and local approval facade. All transactions are unsigned; the caller
 * reviews and signs locally. Only finite approvals are emitted. Infinite allowances are
 * refused by design after the 2024 LI.FI incident class demonstrated their blast radius.
 */
export class FundingClient {
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly http: HttpClient,
    fetchImpl?: typeof fetch,
  ) {
    this.fetchImpl = resolveFetch(fetchImpl);
  }

  /** GET /v1/funding/{venue}/requirements. */
  async getRequirements(params: FundingVenueParams): Promise<VenueFunding> {
    return (
      await this.http.request<VenueFunding>(
        'GET',
        `/v1/funding/${encodeURIComponent(params.venue)}/requirements`,
      )
    ).data;
  }

  /**
   * POST /v1/funding/{venue}/steps. Polymarket returns ordered, finite caller-signable
   * Polygon transactions; Hyperliquid reports public spot readiness for first-party HIP-4.
   */
  async buildFundingSteps(params: PolymarketFundingStepsParams): Promise<PolymarketFundingSteps>;
  async buildFundingSteps(
    params: BuildHyperliquidFundingStepsParams,
  ): Promise<HyperliquidFundingStepsResponse>;
  async buildFundingSteps(params: BuildFundingStepsParams): Promise<BuildFundingStepsResponse>;
  async buildFundingSteps(params: BuildFundingStepsParams): Promise<BuildFundingStepsResponse> {
    const { venue, ...body } = params;
    try {
      return (
        await this.http.request<BuildFundingStepsResponse>(
          'POST',
          `/v1/funding/${encodeURIComponent(venue)}/steps`,
          { body },
        )
      ).data;
    } catch (error) {
      if (
        venue === 'hyperliquid' &&
        error instanceof PredictefyError &&
        (error.status === 404 || HYPERLIQUID_FUNDING_CAPABILITY_CODES.has(error.code))
      ) {
        throw new FundingUnavailableError({
          status: error.status,
          code: 'FUNDING_UNAVAILABLE',
          message:
            'Hyperliquid auto-funding requires server capability POST /v1/funding/hyperliquid/steps',
          retryable: false,
          requestId: error.requestId,
          exchange: 'hyperliquid',
          details: error.details,
        });
      }
      throw error;
    }
  }

  /** Backward-compatible Hyperliquid helper over the full buildFundingSteps operation. */
  async getHyperliquidFundingSteps(
    params: HyperliquidFundingStepsParams,
  ): Promise<HyperliquidFundingStepsResponse> {
    return this.buildFundingSteps({ venue: 'hyperliquid', ...params });
  }

  /**
   * GET /v1/bridge/quote. LI.FI transactionRequest fields are unsigned; Glide returns
   * payment options without creating a session. Predictefy never receives the key.
   */
  async getBridgeQuote(params: BridgeQuoteParams): Promise<BridgeQuote> {
    return (await this.http.request<BridgeQuote>('GET', '/v1/bridge/quote', { query: params }))
      .data;
  }

  /**
   * GET /v1/funding/transfer-plan. Venues are custody islands: nothing moves between them
   * through Predictefy. This returns an ordered list of the caller-signed legs that get
   * collateral from one venue to another — a withdraw request, a bridge-quote reference, and
   * the destination approval. Every leg is signed and submitted by the caller. The withdraw
   * leg's signature binds its own timestamp, so request a fresh plan rather than reusing one.
   */
  async getTransferPlan(params: TransferPlanParams): Promise<TransferPlan> {
    return (
      await this.http.request<TransferPlan>('GET', '/v1/funding/transfer-plan', { query: params })
    ).data;
  }

  /** GET /v1/bridge/status. Poll with backoff; completion webhooks are not available. */
  async getBridgeStatus(params: BridgeStatusParams): Promise<BridgeStatus> {
    return (await this.http.request<BridgeStatus>('GET', '/v1/bridge/status', { query: params }))
      .data;
  }

  /**
   * POST /v1/bridge/session. Quote first, then branch on paymentAction. For
   * signAndSendTransaction, sign and submit unsignedTransaction using `input` as calldata.
   * signTypedData denotes Glide's gasless typed-data payment variant.
   */
  async createBridgeSession(params: CreateBridgeSessionParams): Promise<BridgeSession> {
    return (await this.http.request<BridgeSession>('POST', '/v1/bridge/session', { body: params }))
      .data;
  }

  /**
   * POST /v1/bridge/session/{sessionId}/payment. Call immediately after broadcasting the
   * caller-signed unsignedTransaction so Glide can track the source-chain payment.
   */
  async updateBridgeSessionPayment(
    sessionId: string,
    params: UpdateBridgeSessionPaymentParams,
  ): Promise<UpdateBridgeSessionPaymentResult> {
    return (
      await this.http.request<UpdateBridgeSessionPaymentResult>(
        'POST',
        `/v1/bridge/session/${encodeURIComponent(sessionId)}/payment`,
        { body: params },
      )
    ).data;
  }

  /**
   * GET /v1/bridge/session/{sessionId}. After reporting the payment hash, poll until
   * paymentStatus progresses and sponsoredTransactionHash lands. First-party Hyperliquid HIP-4
   * collateral remains in Hypercore spot and needs no internal transfer.
   */
  async getBridgeSession(sessionId: string): Promise<BridgeSession> {
    return (
      await this.http.request<BridgeSession>(
        'GET',
        `/v1/bridge/session/${encodeURIComponent(sessionId)}`,
      )
    ).data;
  }

  /**
   * Build a finite unsigned ERC-20 approve transaction for local wallet signing. Never unlimited.
   * WARNING: Polymarket NEX rejects finite pUSD approvals from 2026-12-29 15:00 UTC, and signing
   * one overwrites an existing max approval for the same spender. Polymarket results carry
   * `warning` (POLYMARKET_NEX_FINITE_APPROVAL_WARNING); show it before asking for a signature.
   */
  buildApprovalTx(params: BuildApprovalTxParams): UnsignedApprovalTx {
    const funding = fundingRegistryEntry(params.venue);
    if (!funding) throw unsupported(`funding is not supported for unknown venue ${params.venue}`);
    if (funding.fundingClass === 'fiat_custodied' || funding.fundingClass === 'not_applicable') {
      throw unsupported(funding.notes);
    }
    if (funding.approval?.kind === 'eip2612_permit') {
      throw unsupported(
        sxbetApiVersion() === 'v2'
          ? 'use buildPermitRequest for the EIP-2612 permit flow'
          : 'SX Bet V3 has no approval transaction; fund the proxy wallet with SxbetAccountClient.depositToProxy',
      );
    }
    if (!funding.approval || !funding.collateral?.address || funding.chainId === null) {
      throw unsupported(funding.notes);
    }
    const dynamic =
      funding.approval.spender === 'per-market' || funding.approval.spender === 'market-derived';
    if (dynamic && !params.marketSpender) {
      throw validation(`${funding.approval.spender} approval requires marketSpender`);
    }
    let spender = dynamic
      ? recipientAddress(params.marketSpender!, 'marketSpender')
      : funding.approval.spender;
    // A caller-chosen spender must be on the verified list, so a phished address is never approved.
    const selectable = selectableSpenderLookup(params.venue);
    if (selectable && params.marketSpender !== undefined) {
      const wanted = checkedAddress(params.marketSpender, 'marketSpender').toLowerCase();
      const verified = selectable.get(wanted);
      if (!verified) {
        throw validation(`marketSpender is not a verified spender for ${params.venue}`);
      }
      spender = verified;
    } else if (!dynamic && params.marketSpender !== undefined) {
      // Refuse a different spender, so the caller never signs an approval they did not ask for.
      const wanted = checkedAddress(params.marketSpender, 'marketSpender').toLowerCase();
      if (wanted !== spender.toLowerCase()) {
        throw validation(
          `marketSpender must match the fixed ${params.venue} spender ${spender}, or be omitted`,
        );
      }
    }
    if (params.venue === 'polymarket' && isPolymarketMaxPusdAmountRequest(params.amount)) {
      // Derive the exchange from the spender this approval was built for, so the prompt names
      // only verified contracts; an unknown spender gets a prompt that recommends none.
      const prompt = buildPolymarketMaxPusdApprovalPrompt({
        exchange: polymarketExchangeForSpender(spender),
      });
      throw new PolymarketMaxPusdApprovalRequiredError({
        status: 409,
        code: prompt.code,
        message: prompt.prompt,
        retryable: false,
        exchange: 'polymarket',
        prompt,
      });
    }
    const units = parseUnits(params.amount, funding.collateral.decimals);
    const tx: UnsignedApprovalTx = {
      to: funding.collateral.address,
      data: `0x${APPROVE_SELECTOR}${addressWord(spender, 'spender')}${uint256Word(units)}`,
      value: '0x0',
      chainId: funding.chainId,
    };
    if (params.venue !== 'polymarket') return tx;
    // Non-enumerable: the serialized transaction stays identical to the server builder's, and
    // the text is never forwarded to a wallet as an unknown transaction field.
    return Object.defineProperty(tx, 'warning', { value: POLYMARKET_NEX_FINITE_APPROVAL_WARNING });
  }

  /**
   * Build Hyperliquid's unsigned native-Arbitrum-USDC Bridge2 transfer. ONLY native
   * Arbitrum USDC is accepted; deposits are normally credited in under one minute.
   */
  buildDepositTx(params: BuildDepositTxParams): UnsignedFundingTx {
    if (params.venue !== 'hyperliquid') {
      if (params.venue === 'polymarket') {
        throw unsupported(
          'polymarket deposits use buildCollateralWrapTxs/buildDepositWalletFundingTx by design: pUSD wraps USDC.e, not native USDC',
        );
      }
      requireVenue(params.venue, 'hyperliquid', 'buildDepositTx');
    }
    const units = parseUnits(params.amount, 6);
    if (units < HYPERLIQUID_MIN_DEPOSIT_UNITS) {
      throw validation('amount below the Bridge2 minimum is lost forever; send at least 5 USDC');
    }
    return {
      to: HYPERLIQUID_USDC,
      data: `${HYPERLIQUID_BRIDGE2_TRANSFER_PREFIX}${uint256Word(units)}`,
      value: '0x0',
      chainId: HYPERLIQUID_CHAIN_ID,
    };
  }

  /**
   * Build Hyperliquid's deterministic withdraw3 typed data. The caller must sign and
   * POST it themselves. `timeMs` is required because Hyperliquid requires nonce === time.
   * The $1 flat fee makes amounts at or below $1 pointless. Funds normally arrive on
   * Arbitrum in 3–4 minutes and the dispute window applies.
   */
  buildWithdrawRequest(params: BuildWithdrawRequestParams): HyperliquidWithdrawRequest {
    requireVenue(params.venue, 'hyperliquid', 'buildWithdrawRequest');
    const destination = recipientAddress(params.destination, 'destination').toLowerCase();
    const units = parseUnits(params.amount, 6);
    if (units <= 1_000_000n) {
      throw validation('withdrawal amount must exceed the $1 flat fee');
    }
    if (!Number.isSafeInteger(params.timeMs) || params.timeMs <= 0) {
      throw validation('timeMs is required and must be a safe positive integer');
    }
    const amount = decimalAmount(units, 6);
    const action = {
      type: 'withdraw3',
      hyperliquidChain: 'Mainnet',
      signatureChainId: '0xa4b1',
      destination,
      amount,
      time: params.timeMs,
    } as const;
    return {
      typedData: {
        domain: {
          name: 'HyperliquidSignTransaction',
          version: '1',
          chainId: 0xa4b1,
          verifyingContract: '0x0000000000000000000000000000000000000000',
        },
        types: {
          'HyperliquidTransaction:Withdraw': [
            { name: 'hyperliquidChain', type: 'string' },
            { name: 'destination', type: 'string' },
            { name: 'amount', type: 'string' },
            { name: 'time', type: 'uint64' },
          ],
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' },
          ],
        },
        primaryType: 'HyperliquidTransaction:Withdraw',
        message: { hyperliquidChain: 'Mainnet', destination, amount, time: params.timeMs },
      },
      action,
      nonce: params.timeMs,
      endpointNote: 'POST https://api.hyperliquid.xyz/exchange with {action, nonce, signature}',
    };
  }

  /**
   * Build Polymarket's finite USDC.e approval followed by its pUSD wrap transaction.
   * pUSD 0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB wraps USDC.e NOT native USDC — callers whose bridge lands native USDC (0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359) must swap to USDC.e first (flagged docs-vs-contract discrepancy 2026-07-13); wrapped pUSD sent to a DEPOSIT WALLET counts as buying power, pUSD in a bare EOA does not.
   */
  buildCollateralWrapTxs(params: BuildCollateralWrapTxsParams): UnsignedFundingTx[] {
    requireVenue(params.venue, 'polymarket', 'buildCollateralWrapTxs', true);
    const to = recipientAddress(params.to, 'to');
    const units = parseUnits(params.amount, 6);
    const amountWord = uint256Word(units);
    const toWord = to.slice(2).toLowerCase().padStart(64, '0');
    return [
      {
        to: POLYMARKET_USDCE,
        data: `${POLYMARKET_ONRAMP_APPROVE_PREFIX}${amountWord}`,
        value: '0x0',
        chainId: POLYGON_CHAIN_ID,
      },
      {
        to: POLYMARKET_ONRAMP,
        data: `${POLYMARKET_WRAP_USDCE_PREFIX}${toWord}${amountWord}`,
        value: '0x0',
        chainId: POLYGON_CHAIN_ID,
      },
    ];
  }

  /**
   * Build a pUSD transfer to an explicitly supplied Polymarket deposit wallet. Obtain
   * that address from the user's Polymarket account page or the official SDK helper.
   * CREATE2 derivation lands only after a live-verified golden vector in F3.
   */
  buildDepositWalletFundingTx(params: BuildDepositWalletFundingTxParams): UnsignedFundingTx {
    requireVenue(params.venue, 'polymarket', 'buildDepositWalletFundingTx', true);
    const depositWallet = recipientAddress(params.depositWallet, 'depositWallet');
    const units = parseUnits(params.amount, 6);
    const depositWord = depositWallet.slice(2).toLowerCase().padStart(64, '0');
    return {
      to: POLYMARKET_PUSD,
      data: `0x${TRANSFER_SELECTOR}${depositWord}${uint256Word(units)}`,
      value: '0x0',
      chainId: POLYGON_CHAIN_ID,
    };
  }

  /**
   * Build Polymarket's unauthenticated withdrawal-address request without sending it.
   * This is step one only: after receiving the addresses, the user must transfer funds
   * from their source Polymarket wallet on Polygon to the matching bridge address.
   */
  createPolymarketWithdrawalRequest(
    params: CreatePolymarketWithdrawalRequestParams,
  ): PolymarketWithdrawalHttpRequest {
    const address = checkedAddress(params.address, 'address');
    const toChainId = uintString(params.toChainId, 'toChainId', true);
    const toTokenAddress = requiredString(params.toTokenAddress, 'toTokenAddress');
    const recipientAddr = requiredString(params.recipientAddr, 'recipientAddr');
    // No address format has spaces or control characters, and padding would skip the check below.
    if (NON_PRINTABLE_ASCII_RE.test(recipientAddr)) {
      throw validation('recipientAddr must not contain spaces or control characters');
    }
    // Solana and Bitcoin recipients have their own formats, which the bridge checks. Neither can
    // start with 0x, so a malformed EVM address is refused here.
    if (
      recipientAddr.charCodeAt(0) === 48 &&
      (recipientAddr.charCodeAt(1) === 120 || recipientAddr.charCodeAt(1) === 88)
    ) {
      recipientAddress(recipientAddr, 'recipientAddr');
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (params.builderCode !== undefined) {
      headers['X-Builder-Code'] = requiredString(params.builderCode, 'builderCode');
    }
    return {
      method: 'POST',
      url: POLYMARKET_WITHDRAW_URL,
      headers,
      body: { address, toChainId, toTokenAddress, recipientAddr },
    };
  }

  /**
   * Submit step one of Polymarket's two-step withdrawal flow. The user must then send
   * funds from their Polymarket wallet on Polygon to the returned chain-specific address.
   */
  async submitPolymarketWithdrawalRequest(
    params: CreatePolymarketWithdrawalRequestParams,
  ): Promise<PolymarketWithdrawalAddresses> {
    const request = this.createPolymarketWithdrawalRequest(params);
    let response: Response;
    try {
      response = await this.fetchImpl(request.url, {
        method: request.method,
        headers: request.headers,
        body: JSON.stringify(request.body),
        // Never follow a redirect that could swap the returned withdrawal addresses.
        redirect: 'error',
      });
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new NetworkError({
        status: 0,
        code: 'BRIDGE_NETWORK_ERROR',
        message: `Polymarket bridge request failed: ${cause}`,
        retryable: true,
      });
    }
    const text = await readBoundedText(response, WITHDRAW_RESPONSE_MAX_BYTES);
    let body: unknown;
    try {
      body = JSON.parse(text ?? '');
    } catch {
      body = undefined;
    }
    if (response.status === 201 && isWithdrawalResponse(body)) return body;
    if (response.ok) {
      throw new NetworkError({
        status: response.status,
        code: 'INVALID_RESPONSE',
        message: 'unexpected response body from Polymarket bridge',
        retryable: false,
      });
    }
    const upstreamMessage =
      body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `Polymarket bridge returned HTTP ${response.status}`;
    throw mapApiError(response.status, {
      code: 'BRIDGE_UPSTREAM',
      message: upstreamMessage,
      retryable: response.status >= 500,
    });
  }

  /**
   * EXPERIMENTAL: Build the Ethereum-mainnet approve + SX Orbit outboundTransfer
   * fallback. SX is a custom-gas-token Orbit chain: retryable fees are paid in SX
   * (0xbe9F61555F50DD6167f2772e9CF7519790d96624). `maxGas`, `gasPriceBid`, and
   * `_data` must come from a live reference deposit. Do not promote this builder until
   * a live-verified golden vector exists.
   */
  buildSxOrbitDepositTxs(params: BuildSxOrbitDepositTxsParams): UnsignedFundingTx[] {
    const units = parseUnits(params.amount, 6);
    const recipient = recipientAddress(params.recipient, 'recipient');
    const maxGas = uintString(params.maxGas, 'maxGas', true);
    const gasPriceBid = uintString(params.gasPriceBid, 'gasPriceBid', true);
    const data = requiredBytes(params.data, 'data');
    return [
      {
        to: ETHEREUM_USDC,
        data: `${SX_ORBIT_APPROVE_PREFIX}${uint256Word(units)}`,
        value: '0x0',
        chainId: ETHEREUM_CHAIN_ID,
      },
      {
        to: SX_ORBIT_PARENT_GATEWAY_ROUTER,
        data: sxOrbitRouterInterface.encodeFunctionData('outboundTransfer', [
          ETHEREUM_USDC,
          recipient,
          units,
          maxGas,
          gasPriceBid,
          data,
        ]),
        value: '0x0',
        chainId: ETHEREUM_CHAIN_ID,
      },
    ];
  }

  /**
   * Build SX Bet's EIP-2612 permit without signing. `name` and `nonce` are read on-chain
   * from name() and nonces(owner). `version` is "1" for SX Network USDC — version() does
   * not exist on that contract; the value was proven on 2026-07-27 by matching
   * DOMAIN_SEPARATOR() (0xd5f9c155…3c732df2) on chain 4162. No defaults are guessed.
   *
   * **V2 sandbox only. SX Bet retired V2 on 2026-08-26 14:00 UTC.** This emits the "enable betting" permit:
   * a TokenTransferProxy allowance submitted to `POST /orders/approve`. V3 removes BOTH —
   * the endpoint is gone and the approval model is replaced by a proxy wallet that holds
   * the funds outright, so under V3 this permit would approve a dead spender against a
   * dead route. It is therefore **refused** rather than emitted once the SX Bet version
   * resolves to v3, and never silently repointed at the successor: the V3 path is keyed and
   * lives on the venue-direct client, so it cannot be served from this hosted surface.
   * The successor is `SxbetAccountClient.buildProxyDepositPermit` / `depositToProxy`
   * (`POST /user/transfer-to-proxy`).
   */
  buildPermitRequest(params: BuildPermitRequestParams): SxBetPermitRequest {
    requireVenue(params.venue, 'sxbet', 'buildPermitRequest', true);
    // Never emit a permit for a known-dead spender under a V3-resolved config.
    // For anyone reaching this through `client.funding`, SXBET_API_VERSION is the single
    // source of truth: the main client does not plumb an apiVersion into SxbetAccountClient,
    // so the env resolves to exactly what `client.accounts.sxbet` resolves. A caller who
    // constructs venue clients DIRECTLY with `apiVersion` is outside that guarantee, so the
    // param lets them TIGHTEN to v3 here.
    //
    // Tighten-only, and deliberately an OR rather than a `??` default. The env is the
    // operator's cutover declaration and application code must never be able to outrank it:
    // with `??`, any non-nullish value — 'V3', 'v3 ', '', 0, false — would replace the env
    // and, failing the equality test, silently switch the gate off. Under an OR, junk simply
    // fails to tighten. The default is v3, so only an explicit SXBET_API_VERSION=v2 gets past here.
    if (params.sxbetApiVersion === 'v3' || sxbetApiVersion() === 'v3') {
      throw unsupported(
        'SX Bet buildPermitRequest is V2-only: V3 removed POST /orders/approve and the TokenTransferProxy approval. Fund the proxy wallet with SxbetAccountClient.depositToProxy (POST /user/transfer-to-proxy) instead',
      );
    }
    const owner = checkedAddress(params.owner, 'owner');
    const name = requiredString(params.name, 'name');
    const version = requiredString(params.version, 'version');
    const nonce = uintString(params.nonce, 'nonce');
    const deadline = uintString(params.deadline, 'deadline', true);
    const value = parseUnits(params.value, 6, 'value').toString();
    const message = {
      owner,
      spender: SXBET_TOKEN_TRANSFER_PROXY,
      value,
      nonce,
      deadline,
    } as const;
    return {
      typedData: {
        domain: {
          name,
          version,
          chainId: SXBET_CHAIN_ID,
          verifyingContract: SXBET_USDC,
        },
        types: {
          Permit: [
            { name: 'owner', type: 'address' },
            { name: 'spender', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'nonce', type: 'uint256' },
            { name: 'deadline', type: 'uint256' },
          ],
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' },
          ],
        },
        primaryType: 'Permit',
        message,
      },
      submission: {
        method: 'POST',
        url: 'https://api.sx.bet/orders/approve',
        body: {
          owner,
          spender: SXBET_TOKEN_TRANSFER_PROXY,
          tokenAddress: SXBET_USDC,
          value,
          deadline,
          signature: '<caller-signed>',
        },
      },
    };
  }
}
