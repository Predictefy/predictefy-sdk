import { Signature, Wallet, verifyTypedData } from 'ethers';
import { NetworkError, PredictefyError, ValidationError } from '../errors.js';
import type { ClobTypedDataSigner } from '../types.js';
import type { AccountBalance, AccountOpenOrder, AccountPosition } from './types.js';
import { fetchVenueJson, finiteNumber, requireAddress, resolveFetch } from './shared.js';

const DEFAULT_HYPERLIQUID_BASE_URL = 'https://api.hyperliquid.xyz';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;
const OUTCOME_ASSET_BASE = 100_000_000;
const OUTCOME_MULTIPLIER = 10;
const SPOT_DECIMAL_PATTERN = /^(0|[1-9]\d*)(?:\.(\d+))?$/;
const SPOT_DECIMAL_SCALE = 18;
const MAX_SPOT_WHOLE_TOKENS = 10n ** 12n;

export type HyperliquidChain = 'Mainnet' | 'Testnet';
export type HyperliquidHex = `0x${string}`;

export interface HyperliquidAgentWallet {
  address: string;
  privateKey: HyperliquidHex;
}

export interface BuildApproveAgentParams {
  hyperliquidChain: HyperliquidChain;
  /** Hex chain id currently granted to the user's EVM wallet, such as Arbitrum `0xa4b1`. */
  signatureChainId: HyperliquidHex;
  agentAddress: string;
  /** Optional API-wallet name. Empty creates the single unnamed agent. */
  agentName?: string;
  /** Caller-selected millisecond timestamp used as both action and request nonce. */
  nonce: number;
}

export interface HyperliquidApproveAgentAction {
  type: 'approveAgent';
  hyperliquidChain: HyperliquidChain;
  signatureChainId: HyperliquidHex;
  agentAddress: string;
  agentName: string;
  nonce: number;
}

export interface HyperliquidApproveAgentRequest {
  typedData: {
    domain: {
      name: 'HyperliquidSignTransaction';
      version: '1';
      chainId: number;
      verifyingContract: typeof ZERO_ADDRESS;
    };
    types: Record<string, Array<{ name: string; type: string }>>;
    primaryType: 'HyperliquidTransaction:ApproveAgent';
    message: {
      hyperliquidChain: HyperliquidChain;
      agentAddress: string;
      agentName: string;
      nonce: number;
    };
  };
  action: HyperliquidApproveAgentAction;
  nonce: number;
}

export interface HyperliquidSignature {
  r: HyperliquidHex;
  s: HyperliquidHex;
  v: 27 | 28;
}

export interface SubmitApproveAgentParams {
  action: HyperliquidApproveAgentAction;
  signature: HyperliquidSignature;
  nonce: number;
}

export interface SubmitApproveAgentOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

export type HyperliquidApproveAgentResponse =
  | { status: 'ok'; response: { type: 'default' } }
  | { status: 'err'; response: string };

export interface BuildSendAssetParams {
  hyperliquidChain: HyperliquidChain;
  /** Hex chain id currently granted to the user's EVM wallet. */
  signatureChainId: HyperliquidHex;
  /** Recipient account. Use the same master address for an internal balance move. */
  destination: string;
  /** Empty string is the default perp DEX; `spot` selects the spot balance. */
  sourceDex: string;
  /** Market-derived destination DEX name; do not assume one global outcome DEX. */
  destinationDex: string;
  /** Destination DEX collateral as `tokenName:tokenId`. */
  token: string;
  /** Human-readable positive decimal amount, not base units. */
  amount: string;
  /** Empty or omitted for the master account; otherwise the source sub-account address. */
  fromSubAccount?: string;
  /** Caller-selected millisecond timestamp used as both action and request nonce. */
  nonce: number;
}

export interface HyperliquidSendAssetAction {
  type: 'sendAsset';
  hyperliquidChain: HyperliquidChain;
  signatureChainId: HyperliquidHex;
  destination: string;
  sourceDex: string;
  destinationDex: string;
  token: string;
  amount: string;
  fromSubAccount: string;
  nonce: number;
}

export interface HyperliquidAgentSendAssetAction {
  type: 'agentSendAsset';
  destination: string;
  sourceDex: string;
  destinationDex: string;
  token: string;
  amount: string;
  fromSubAccount: string;
  nonce: number;
}

export interface HyperliquidSendAssetTypedData {
  domain: {
    name: 'HyperliquidSignTransaction';
    version: '1';
    chainId: number;
    verifyingContract: typeof ZERO_ADDRESS;
  };
  types: Record<string, Array<{ name: string; type: string }>>;
  primaryType: 'HyperliquidTransaction:SendAsset';
  message: {
    hyperliquidChain: HyperliquidChain;
    destination: string;
    sourceDex: string;
    destinationDex: string;
    token: string;
    amount: string;
    fromSubAccount: string;
    nonce: number;
  };
}

export interface HyperliquidSendAssetRequest {
  typedData: HyperliquidSendAssetTypedData;
  action: HyperliquidSendAssetAction;
  nonce: number;
}

export interface SubmitSendAssetParams {
  action: HyperliquidSendAssetAction;
  signature: HyperliquidSignature;
  nonce: number;
}

export interface SubmitSendAssetOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

export type HyperliquidSendAssetResponse =
  | { status: 'ok'; response: { type: 'default' } }
  | { status: 'err'; response: string };

export interface BuildUserSetAbstractionParams {
  hyperliquidChain: HyperliquidChain;
  /** Hex id of the EVM chain granted to the signing wallet, such as Arbitrum `0xa4b1`. */
  signatureChainId: HyperliquidHex;
  /** Master user or sub-account whose abstraction is changed. */
  user: string;
  abstraction: 'unifiedAccount' | 'disabled';
  /** Caller-selected millisecond timestamp used as both action and request nonce. */
  nonce: number;
}

export interface HyperliquidUserSetAbstractionAction {
  type: 'userSetAbstraction';
  hyperliquidChain: HyperliquidChain;
  signatureChainId: HyperliquidHex;
  user: string;
  abstraction: 'unifiedAccount' | 'disabled';
  nonce: number;
}

export interface HyperliquidUserSetAbstractionRequest {
  typedData: {
    domain: {
      name: 'HyperliquidSignTransaction';
      version: '1';
      chainId: number;
      verifyingContract: typeof ZERO_ADDRESS;
    };
    types: Record<string, Array<{ name: string; type: string }>>;
    primaryType: 'HyperliquidTransaction:UserSetAbstraction';
    message: {
      hyperliquidChain: HyperliquidChain;
      user: string;
      abstraction: 'unifiedAccount' | 'disabled';
      nonce: number;
    };
  };
  action: HyperliquidUserSetAbstractionAction;
  nonce: number;
}

export type HyperliquidExchangeResponse =
  | { status: 'ok'; response: { type: 'default' } }
  | { status: 'err'; response: string };

export interface SubmitHyperliquidTransferParams {
  action: HyperliquidSendAssetAction | HyperliquidAgentSendAssetAction;
  signature: HyperliquidSignature;
  nonce: number;
}

interface VerifiedFundingDestination {
  destinationDex: string;
  token: string;
  mainnetDeployer: HyperliquidHex;
}

// Empty until a mainnet deployer and its collateral token are venue-verified together.
const VERIFIED_FUNDING_DESTINATIONS: readonly VerifiedFundingDestination[] = [];

function validation(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message,
    retryable: false,
  });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function invalidFundingTransfer(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'INVALID_HYPERLIQUID_FUNDING_STEP',
    message,
    retryable: false,
    exchange: 'hyperliquid',
  });
}

function invalidSpotUsdcResponse(): PredictefyError {
  return new PredictefyError({
    status: 0,
    code: 'VENUE_INVALID_RESPONSE',
    message: 'Hyperliquid spot USDC balance response was invalid',
    retryable: true,
    exchange: 'hyperliquid',
  });
}

function spotDecimalUnits(value: unknown): bigint {
  const raw = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  if (typeof raw !== 'string') throw invalidSpotUsdcResponse();
  const match = SPOT_DECIMAL_PATTERN.exec(raw);
  if (!match) throw invalidSpotUsdcResponse();
  const fraction = (match[2] ?? '').replace(/0+$/, '');
  if (fraction.length > SPOT_DECIMAL_SCALE) throw invalidSpotUsdcResponse();
  const whole = BigInt(match[1]!);
  if (whole > MAX_SPOT_WHOLE_TOKENS) throw invalidSpotUsdcResponse();
  return (
    whole * 10n ** BigInt(SPOT_DECIMAL_SCALE) +
    BigInt(fraction.padEnd(SPOT_DECIMAL_SCALE, '0') || '0')
  );
}

function spotDecimalString(units: bigint): string {
  const scale = 10n ** BigInt(SPOT_DECIMAL_SCALE);
  const whole = units / scale;
  const fraction = (units % scale).toString().padStart(SPOT_DECIMAL_SCALE, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

/** Keep server-derived funding transfers dark until deployment metadata is explicitly trusted. */
export function assertHyperliquidFundingTransferEnabled(action: unknown): void {
  const candidate = record(action);
  if (
    !candidate ||
    (candidate.type !== 'sendAsset' && candidate.type !== 'agentSendAsset') ||
    typeof candidate.destinationDex !== 'string' ||
    typeof candidate.token !== 'string'
  ) {
    throw invalidFundingTransfer('Hyperliquid funding transfer action is invalid');
  }
  if (candidate.destinationDex === '') {
    throw invalidFundingTransfer(
      'Transfers are disabled for first-party HIP-4 spot collateral; no internal transfer is required',
    );
  }
  const trusted = VERIFIED_FUNDING_DESTINATIONS.some(
    ({ destinationDex, token }) =>
      candidate.destinationDex === destinationDex && candidate.token === token,
  );
  if (!trusted) {
    throw invalidFundingTransfer(
      'Named-DEX funding transfers are disabled until an explicit venue-verified destination allowlist entry exists',
    );
  }
}

/** Signed Hyperliquid requests use a fixed-origin, redacted error funnel. */
async function exchangeJson<T>(
  fetchImpl: typeof fetch,
  baseUrl: string,
  body: unknown,
): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/exchange`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
    });
  } catch {
    throw new NetworkError({
      status: 0,
      code: 'VENUE_NETWORK_ERROR',
      message: 'Hyperliquid exchange request failed',
      retryable: true,
      exchange: 'hyperliquid',
    });
  }

  let raw: unknown;
  try {
    const text = await response.text();
    raw = text ? JSON.parse(text) : null;
  } catch {
    throw new NetworkError({
      status: response.status,
      code: 'VENUE_INVALID_RESPONSE',
      message: 'Hyperliquid exchange returned an unreadable response',
      retryable: response.status >= 500,
      exchange: 'hyperliquid',
    });
  }
  if (!response.ok) {
    throw new NetworkError({
      status: response.status,
      code: 'VENUE_HTTP_ERROR',
      message: `Hyperliquid exchange request failed with HTTP ${response.status}`,
      retryable: response.status === 429 || response.status >= 500,
      exchange: 'hyperliquid',
    });
  }
  const envelope = record(raw);
  if (envelope?.status === 'err') {
    throw new PredictefyError({
      status: response.status,
      code: 'VENUE_EXCHANGE_REJECTED',
      message: 'Hyperliquid rejected the signed request',
      retryable: false,
      exchange: 'hyperliquid',
    });
  }
  if (envelope?.status !== 'ok') {
    throw new NetworkError({
      status: response.status,
      code: 'VENUE_INVALID_RESPONSE',
      message: 'Hyperliquid exchange returned an invalid response',
      retryable: false,
      exchange: 'hyperliquid',
    });
  }
  return raw as T;
}

function parseSignatureChainId(value: string): {
  hex: HyperliquidHex;
  number: number;
} {
  if (!/^0x[0-9a-fA-F]+$/.test(value)) {
    throw validation('signatureChainId must be a 0x-prefixed hexadecimal chain id');
  }
  const number = Number(BigInt(value));
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw validation('signatureChainId must fit a safe positive integer');
  }
  return { hex: value.toLowerCase() as HyperliquidHex, number };
}

/** Generate a fresh Hyperliquid agent wallet entirely in the caller process. */
export function generateAgentWallet(): HyperliquidAgentWallet {
  const wallet = Wallet.createRandom();
  return { address: wallet.address, privateKey: wallet.privateKey as HyperliquidHex };
}

/** Build the user-signed action that authorizes a generated agent wallet. */
export function buildApproveAgent(params: BuildApproveAgentParams): HyperliquidApproveAgentRequest {
  if (params.hyperliquidChain !== 'Mainnet' && params.hyperliquidChain !== 'Testnet') {
    throw validation('hyperliquidChain must be Mainnet or Testnet');
  }
  if (!Number.isSafeInteger(params.nonce) || params.nonce <= 0) {
    throw validation('nonce must be a safe positive integer');
  }
  const agentAddress = requireAddress(params.agentAddress, 'hyperliquid agent').toLowerCase();
  const agentName = params.agentName ?? '';
  if (agentName.replace(/ valid_until \d+$/, '').length > 16) {
    throw validation('agentName must be at most 16 characters before any valid_until suffix');
  }
  const signatureChainId = parseSignatureChainId(params.signatureChainId);
  const action: HyperliquidApproveAgentAction = {
    type: 'approveAgent',
    hyperliquidChain: params.hyperliquidChain,
    signatureChainId: signatureChainId.hex,
    agentAddress,
    agentName,
    nonce: params.nonce,
  };

  // approveAgent uses the wallet's real chain; only later agent-signed L1 actions use phantom chain 1337.
  return {
    typedData: {
      domain: {
        name: 'HyperliquidSignTransaction',
        version: '1',
        chainId: signatureChainId.number,
        verifyingContract: ZERO_ADDRESS,
      },
      types: {
        'HyperliquidTransaction:ApproveAgent': [
          { name: 'hyperliquidChain', type: 'string' },
          { name: 'agentAddress', type: 'address' },
          { name: 'agentName', type: 'string' },
          { name: 'nonce', type: 'uint64' },
        ],
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
      },
      primaryType: 'HyperliquidTransaction:ApproveAgent',
      message: {
        hyperliquidChain: action.hyperliquidChain,
        agentAddress: action.agentAddress,
        agentName: action.agentName,
        nonce: action.nonce,
      },
    },
    action,
    nonce: action.nonce,
  };
}

/** Relay a wallet-signed approval directly to Hyperliquid. */
export async function submitApproveAgent(
  params: SubmitApproveAgentParams,
  options: SubmitApproveAgentOptions = {},
): Promise<HyperliquidApproveAgentResponse> {
  if (params.nonce !== params.action.nonce) {
    throw validation('approveAgent request nonce must match action.nonce');
  }
  const baseUrl = (options.baseUrl ?? DEFAULT_HYPERLIQUID_BASE_URL).replace(/\/+$/, '');
  return exchangeJson<HyperliquidApproveAgentResponse>(
    resolveFetch(options.fetchImpl),
    baseUrl,
    params,
  );
}

/** Build Hyperliquid's principal-signed transfer between account/DEX balance buckets. */
export function buildSendAsset(params: BuildSendAssetParams): HyperliquidSendAssetRequest {
  if (params.hyperliquidChain !== 'Mainnet' && params.hyperliquidChain !== 'Testnet') {
    throw validation('hyperliquidChain must be Mainnet or Testnet');
  }
  if (!Number.isSafeInteger(params.nonce) || params.nonce <= 0) {
    throw validation('nonce must be a safe positive integer');
  }
  if (!params.token || params.token.trim() !== params.token) {
    throw validation('token must be a non-empty collateral token identifier');
  }
  if (!/^\d+(?:\.\d+)?$/.test(params.amount) || /^0+(?:\.0+)?$/.test(params.amount)) {
    throw validation('amount must be a positive unsigned decimal string');
  }
  const signatureChainId = parseSignatureChainId(params.signatureChainId);
  const destination = requireAddress(params.destination, 'hyperliquid destination').toLowerCase();
  const fromSubAccount = params.fromSubAccount
    ? requireAddress(params.fromSubAccount, 'hyperliquid source sub-account').toLowerCase()
    : '';
  const action: HyperliquidSendAssetAction = {
    type: 'sendAsset',
    hyperliquidChain: params.hyperliquidChain,
    signatureChainId: signatureChainId.hex,
    destination,
    sourceDex: params.sourceDex,
    destinationDex: params.destinationDex,
    token: params.token,
    amount: params.amount,
    fromSubAccount,
    nonce: params.nonce,
  };

  // sendAsset is principal-signed on the wallet's granted chain, like approveAgent.
  return {
    typedData: {
      domain: {
        name: 'HyperliquidSignTransaction',
        version: '1',
        chainId: signatureChainId.number,
        verifyingContract: ZERO_ADDRESS,
      },
      types: {
        'HyperliquidTransaction:SendAsset': [
          { name: 'hyperliquidChain', type: 'string' },
          { name: 'destination', type: 'string' },
          { name: 'sourceDex', type: 'string' },
          { name: 'destinationDex', type: 'string' },
          { name: 'token', type: 'string' },
          { name: 'amount', type: 'string' },
          { name: 'fromSubAccount', type: 'string' },
          { name: 'nonce', type: 'uint64' },
        ],
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
      },
      primaryType: 'HyperliquidTransaction:SendAsset',
      message: {
        hyperliquidChain: action.hyperliquidChain,
        destination: action.destination,
        sourceDex: action.sourceDex,
        destinationDex: action.destinationDex,
        token: action.token,
        amount: action.amount,
        fromSubAccount: action.fromSubAccount,
        nonce: action.nonce,
      },
    },
    action,
    nonce: action.nonce,
  };
}

/** Relay a wallet-signed balance move directly to Hyperliquid. */
export async function submitSendAsset(
  params: SubmitSendAssetParams,
  options: SubmitSendAssetOptions = {},
): Promise<HyperliquidSendAssetResponse> {
  if (params.nonce !== params.action.nonce) {
    throw validation('sendAsset request nonce must match action.nonce');
  }
  const baseUrl = (options.baseUrl ?? DEFAULT_HYPERLIQUID_BASE_URL).replace(/\/+$/, '');
  return exchangeJson<HyperliquidSendAssetResponse>(
    resolveFetch(options.fetchImpl),
    baseUrl,
    params,
  );
}

/** Refuse server-derived funding moves until trusted deployment metadata is allowlisted. */
export async function submitHyperliquidTransfer(
  params: SubmitHyperliquidTransferParams,
  options: SubmitSendAssetOptions = {},
): Promise<HyperliquidExchangeResponse> {
  assertHyperliquidFundingTransferEnabled(params.action);
  if (params.nonce !== params.action.nonce) {
    throw validation('Hyperliquid transfer request nonce must match action.nonce');
  }
  const baseUrl = (options.baseUrl ?? DEFAULT_HYPERLIQUID_BASE_URL).replace(/\/+$/, '');
  return exchangeJson<HyperliquidExchangeResponse>(
    resolveFetch(options.fetchImpl),
    baseUrl,
    params,
  );
}

/**
 * Build Hyperliquid's user-signed `userSetAbstraction` envelope. This helper is explicit and is
 * never invoked by order or funding flows.
 */
export function buildUserSetAbstraction(
  params: BuildUserSetAbstractionParams,
): HyperliquidUserSetAbstractionRequest {
  if (params.hyperliquidChain !== 'Mainnet' && params.hyperliquidChain !== 'Testnet') {
    throw validation('hyperliquidChain must be Mainnet or Testnet');
  }
  if (params.abstraction !== 'unifiedAccount' && params.abstraction !== 'disabled') {
    throw validation('abstraction must be unifiedAccount or disabled');
  }
  if (!Number.isSafeInteger(params.nonce) || params.nonce <= 0) {
    throw validation('nonce must be a safe positive integer');
  }
  const signatureChainId = parseSignatureChainId(params.signatureChainId);
  const user = requireAddress(params.user, 'hyperliquid abstraction user').toLowerCase();
  const action: HyperliquidUserSetAbstractionAction = {
    type: 'userSetAbstraction',
    hyperliquidChain: params.hyperliquidChain,
    signatureChainId: signatureChainId.hex,
    user,
    abstraction: params.abstraction,
    nonce: params.nonce,
  };

  return {
    typedData: {
      domain: {
        name: 'HyperliquidSignTransaction',
        version: '1',
        chainId: signatureChainId.number,
        verifyingContract: ZERO_ADDRESS,
      },
      types: {
        'HyperliquidTransaction:UserSetAbstraction': [
          { name: 'hyperliquidChain', type: 'string' },
          { name: 'user', type: 'address' },
          { name: 'abstraction', type: 'string' },
          { name: 'nonce', type: 'uint64' },
        ],
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
      },
      primaryType: 'HyperliquidTransaction:UserSetAbstraction',
      message: {
        hyperliquidChain: action.hyperliquidChain,
        user: action.user,
        abstraction: action.abstraction,
        nonce: action.nonce,
      },
    },
    action,
    nonce: action.nonce,
  };
}

async function signUserSetAbstraction(
  built: HyperliquidUserSetAbstractionRequest,
  signer: ClobTypedDataSigner,
): Promise<HyperliquidSignature> {
  if (!signer || typeof signer.signTypedData !== 'function') {
    throw validation('userSetAbstraction signer must expose signTypedData');
  }
  const { EIP712Domain: _domain, ...types } = built.typedData.types;
  let parsed: Signature;
  try {
    parsed = Signature.from(
      await signer.signTypedData({
        domain: built.typedData.domain,
        types,
        primaryType: built.typedData.primaryType,
        message: built.typedData.message,
      }),
    );
  } catch {
    throw validation('userSetAbstraction signer returned an invalid signature');
  }
  let recovered: string;
  try {
    recovered = verifyTypedData(
      built.typedData.domain,
      types,
      built.typedData.message,
      parsed,
    ).toLowerCase();
  } catch {
    throw validation('userSetAbstraction signature could not be verified');
  }
  if (recovered !== built.action.user) {
    throw validation('userSetAbstraction signer does not match action.user');
  }
  return { r: parsed.r as HyperliquidHex, s: parsed.s as HyperliquidHex, v: parsed.v as 27 | 28 };
}

interface HyperliquidRawSpotBalance {
  coin?: string;
  total?: string | number;
  hold?: string | number;
}

interface HyperliquidRawSpotState {
  balances?: HyperliquidRawSpotBalance[];
}

interface HyperliquidRawUserState {
  withdrawable?: string;
  marginSummary?: {
    accountValue?: string;
    totalMarginUsed?: string;
  };
  crossMarginSummary?: {
    accountValue?: string;
    totalMarginUsed?: string;
  };
  assetPositions?: Array<{ position?: HyperliquidRawPosition }>;
}

interface HyperliquidRawPosition {
  coin?: string;
  szi?: string;
  entryPx?: string;
  unrealizedPnl?: string;
}

interface HyperliquidRawOpenOrder {
  oid?: number | string;
  coin?: string;
  side?: string;
  limitPx?: string;
  sz?: string;
  origSz?: string;
  timestamp?: number;
}

function decodeCoin(coin: string | undefined): { marketId: string; outcomeId: string } {
  if (!coin?.startsWith('#')) return { marketId: coin ?? '', outcomeId: coin ?? '' };
  const encoding = Number(coin.slice(1));
  if (!Number.isInteger(encoding)) return { marketId: coin, outcomeId: coin };
  const side = encoding % OUTCOME_MULTIPLIER;
  const outcome = (encoding - side) / OUTCOME_MULTIPLIER;
  return {
    marketId: `hl-outcome-${outcome}`,
    outcomeId: String(OUTCOME_ASSET_BASE + encoding),
  };
}

function side(raw: string | undefined): 'buy' | 'sell' | 'unknown' {
  if (raw === 'B') return 'buy';
  if (raw === 'A') return 'sell';
  return 'unknown';
}

/**
 * Hyperliquid public-address account reader. Credentials never transit Predictefy
 * servers: this client sends direct public `POST /info` requests from this process.
 */
export class HyperliquidAccountClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly infoUrl: string;
  private readonly configuredAddress?: string;

  constructor(opts: { address?: string; fetchImpl?: typeof fetch; baseUrl?: string } = {}) {
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.baseUrl = (opts.baseUrl ?? DEFAULT_HYPERLIQUID_BASE_URL).replace(/\/+$/, '');
    this.infoUrl = `${this.baseUrl}/info`;
    this.configuredAddress = opts.address;
  }

  generateAgentWallet(): HyperliquidAgentWallet {
    return generateAgentWallet();
  }

  buildApproveAgent(params: BuildApproveAgentParams): HyperliquidApproveAgentRequest {
    return buildApproveAgent(params);
  }

  submitApproveAgent(params: SubmitApproveAgentParams): Promise<HyperliquidApproveAgentResponse> {
    return submitApproveAgent(params, { fetchImpl: this.fetchImpl, baseUrl: this.baseUrl });
  }

  buildSendAsset(params: BuildSendAssetParams): HyperliquidSendAssetRequest {
    return buildSendAsset(params);
  }

  submitSendAsset(params: SubmitSendAssetParams): Promise<HyperliquidSendAssetResponse> {
    return submitSendAsset(params, { fetchImpl: this.fetchImpl, baseUrl: this.baseUrl });
  }

  /** Refuse SDK funding actions until trusted named-DEX deployment metadata is allowlisted. */
  submitFundingTransfer(
    params: SubmitHyperliquidTransferParams,
  ): Promise<HyperliquidExchangeResponse> {
    return submitHyperliquidTransfer(params, {
      fetchImpl: this.fetchImpl,
      baseUrl: this.baseUrl,
    });
  }

  buildUserSetAbstraction(
    params: BuildUserSetAbstractionParams,
  ): HyperliquidUserSetAbstractionRequest {
    return buildUserSetAbstraction(params);
  }

  /**
   * Explicitly sign and submit the one-time user abstraction action. This is never auto-invoked.
   */
  async userSetAbstraction(
    params: BuildUserSetAbstractionParams,
    signer: ClobTypedDataSigner,
  ): Promise<HyperliquidExchangeResponse> {
    const built = buildUserSetAbstraction(params);
    const signature = await signUserSetAbstraction(built, signer);
    return exchangeJson<HyperliquidExchangeResponse>(this.fetchImpl, this.baseUrl, {
      action: built.action,
      nonce: built.nonce,
      signature,
    });
  }

  private async postInfo<T>(body: Record<string, unknown>): Promise<T> {
    return fetchVenueJson<T>(this.fetchImpl, this.infoUrl, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
    });
  }

  /**
   * Fetch balances for a public Hyperliquid address. If `address` is omitted,
   * the configured address is used. Credentials never transit Predictefy servers.
   */
  async fetchBalance(address?: string): Promise<AccountBalance[]> {
    const user = requireAddress(address ?? this.configuredAddress, 'hyperliquid');
    const state = await this.postInfo<HyperliquidRawUserState>({
      type: 'clearinghouseState',
      user,
    });
    const spot = await this.postInfo<HyperliquidRawSpotState>({
      type: 'spotClearinghouseState',
      user,
    });
    return [...this.spotBalances(spot), ...this.perpBalance(state)];
  }

  /** Read default-perp USDC for callers that explicitly need that separate ledger. */
  async fetchDefaultPerpWithdrawable(address?: string): Promise<number> {
    const user = requireAddress(address ?? this.configuredAddress, 'hyperliquid');
    const state = await this.postInfo<HyperliquidRawUserState>({
      type: 'clearinghouseState',
      user,
    });
    // `withdrawable` is authoritative; accountValue is the documented compatibility fallback.
    const value =
      finiteNumber(state.withdrawable) ??
      finiteNumber(state.marginSummary?.accountValue) ??
      finiteNumber(state.crossMarginSummary?.accountValue);
    if (value == null || value < 0) {
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_INVALID_RESPONSE',
        message: 'Hyperliquid default-perp balance response was invalid',
        retryable: true,
        exchange: 'hyperliquid',
      });
    }
    return value;
  }

  /** Read spendable first-party HIP-4 collateral from the spot USDC ledger. */
  async fetchSpotUsdcAvailable(address?: string): Promise<number> {
    const user = requireAddress(address ?? this.configuredAddress, 'hyperliquid');
    const state = await this.postInfo<unknown>({
      type: 'spotClearinghouseState',
      user,
    });
    const response = record(state);
    if (!response || !Array.isArray(response.balances)) throw invalidSpotUsdcResponse();
    const balances: Array<Record<string, unknown>> = [];
    for (const raw of response.balances) {
      const balance = record(raw);
      if (!balance || typeof balance.coin !== 'string') throw invalidSpotUsdcResponse();
      balances.push(balance);
    }
    const usdc = balances.find((balance) => balance.coin === 'USDC');
    if (!usdc) return 0;
    const total = spotDecimalUnits(usdc.total);
    const hold = spotDecimalUnits(usdc.hold);
    if (hold > total) throw invalidSpotUsdcResponse();
    return Number(spotDecimalString(total - hold));
  }

  /**
   * Fetch open positions for a public Hyperliquid address. If `address` is omitted,
   * the configured address is used. Credentials never transit Predictefy servers.
   */
  async fetchPositions(address?: string): Promise<AccountPosition[]> {
    const user = requireAddress(address ?? this.configuredAddress, 'hyperliquid');
    const state = await this.postInfo<HyperliquidRawUserState>({
      type: 'clearinghouseState',
      user,
    });
    return (state.assetPositions ?? [])
      .map((entry) => this.position(entry.position))
      .filter((position): position is AccountPosition => position !== null);
  }

  /**
   * Fetch open orders for a public Hyperliquid address. If `address` is omitted,
   * the configured address is used. Credentials never transit Predictefy servers.
   */
  async fetchOpenOrders(address?: string): Promise<AccountOpenOrder[]> {
    const user = requireAddress(address ?? this.configuredAddress, 'hyperliquid');
    const raw = await this.postInfo<HyperliquidRawOpenOrder[]>({ type: 'openOrders', user });
    return (Array.isArray(raw) ? raw : [])
      .map((order) => this.order(order))
      .filter((order): order is AccountOpenOrder => order !== null);
  }

  private spotBalances(state: HyperliquidRawSpotState): AccountBalance[] {
    return (state.balances ?? []).flatMap((raw) => {
      const total = finiteNumber(raw.total);
      const locked = finiteNumber(raw.hold) ?? 0;
      if (total == null || total === 0) return [];
      return [
        {
          venue: 'hyperliquid',
          currency: raw.coin ?? 'UNKNOWN',
          total,
          available: total - locked,
          locked,
          kind: 'cash',
          raw,
        },
      ];
    });
  }

  private perpBalance(state: HyperliquidRawUserState): AccountBalance[] {
    const summary = state.crossMarginSummary ?? state.marginSummary;
    const total = finiteNumber(summary?.accountValue);
    const locked = finiteNumber(summary?.totalMarginUsed) ?? 0;
    if (total == null || total === 0) return [];
    return [
      {
        venue: 'hyperliquid',
        currency: 'USDC_PERP',
        total,
        available: total - locked,
        locked,
        kind: 'perp_margin',
        raw: summary,
      },
    ];
  }

  private position(raw: HyperliquidRawPosition | undefined): AccountPosition | null {
    const size = finiteNumber(raw?.szi);
    if (!raw || size == null || size === 0) return null;
    const ids = decodeCoin(raw.coin);
    return {
      venue: 'hyperliquid',
      ...ids,
      outcomeLabel: raw.coin,
      size,
      entryPrice: finiteNumber(raw.entryPx) ?? undefined,
      currentPrice: undefined,
      unrealizedPnl: finiteNumber(raw.unrealizedPnl) ?? undefined,
      raw,
    };
  }

  private order(raw: HyperliquidRawOpenOrder): AccountOpenOrder | null {
    const remaining = finiteNumber(raw.sz);
    const price = finiteNumber(raw.limitPx);
    if (remaining == null || price == null || raw.oid == null) return null;
    const amount = finiteNumber(raw.origSz) ?? remaining;
    const ids = decodeCoin(raw.coin);
    return {
      venue: 'hyperliquid',
      id: String(raw.oid),
      ...ids,
      side: side(raw.side),
      price,
      amount,
      filled: amount - remaining,
      remaining,
      status: remaining < amount ? 'open' : 'pending',
      timestamp: raw.timestamp,
      raw,
    };
  }
}
