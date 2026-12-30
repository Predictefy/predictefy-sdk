import { createHash } from 'node:crypto';
import { encode } from '@msgpack/msgpack';
import {
  SigningKey,
  TypedDataEncoder,
  Wallet,
  computeAddress,
  concat,
  getAddress,
  getBytes,
  keccak256,
  Signature,
  toUtf8Bytes,
  verifyTypedData,
} from 'ethers';
import type {
  DirectOrder,
  OrderResult,
  VenueDirectAdapter,
} from '../direct-transport/direct-session.js';
import type { Fill } from '../direct-transport/direct-wal.js';
import type { MarketExecutionSpec } from '../direct-transport/market-spec.js';
import type { VenueResponse } from '../direct-transport/warm-pool.js';
import { validId } from '../direct-transport/wal-state.js';
import {
  check as directCheck,
  nativeAddon as directNativeAddon,
  receipt as directReceipt,
  record as directRecord,
} from '../direct-transport/adapters/shared.js';
import { NetworkError, PredictefyError, ValidationError } from '../errors.js';
import type { ClobTypedDataSigner } from '../types.js';
import type { AccountBalance, AccountOpenOrder, AccountPosition } from './types.js';
import { subtractDecimal } from './lossless-decimal.js';
import { fetchVenueJson, finiteNumber, requireAddress, resolveFetch } from './shared.js';

const DEFAULT_HYPERLIQUID_BASE_URL = 'https://api.hyperliquid.xyz';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;
const OUTCOME_ASSET_BASE = 100_000_000;
const OUTCOME_MULTIPLIER = 10;
const SPOT_DECIMAL_PATTERN = /^(0|[1-9]\d*)(?:\.(\d+))?$/;
const SPOT_DECIMAL_SCALE = 18;
const SPOT_DECIMAL_FACTOR = 10n ** BigInt(SPOT_DECIMAL_SCALE);
const MAX_SPOT_WHOLE_TOKENS = 10n ** 12n;
const TRAILING_ZEROS_RE = /0+$/;
const HEX_CHAIN_ID_RE = /^0x[0-9a-fA-F]+$/;
const VALID_UNTIL_SUFFIX_RE = / valid_until \d+$/;
const ALL_ZERO_DECIMAL_RE = /^0+(?:\.0+)?$/;
const WIRE_FLOAT_FAST_RE = /^\d+(?:\.\d{1,8})?$/;
const TRAILING_DECIMAL_ZEROS_RE = /\.?0+$/;
const LEADING_ZERO_DOT_RE = /^0\.0*/;
const SURROGATE_RE = /\p{Cs}/u;
const ZERO_BYTE = new Uint8Array([0]);
const ONE_BYTE = new Uint8Array([1]);
const POW10_BIGINT: readonly bigint[] = [
  1n,
  10n,
  100n,
  1_000n,
  10_000n,
  100_000n,
  1_000_000n,
  10_000_000n,
  100_000_000n,
  1_000_000_000n,
  10_000_000_000n,
  100_000_000_000n,
  1_000_000_000_000n,
  10_000_000_000_000n,
  100_000_000_000_000n,
  1_000_000_000_000_000n,
  10_000_000_000_000_000n,
  100_000_000_000_000_000n,
  1_000_000_000_000_000_000n,
];

function pow10BigInt(exp: number): bigint {
  return exp >= 0 && exp < POW10_BIGINT.length ? POW10_BIGINT[exp]! : 10n ** BigInt(exp);
}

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
  const rawFraction = match[2];
  const fraction = rawFraction ? rawFraction.replace(TRAILING_ZEROS_RE, '') : '';
  if (fraction.length > SPOT_DECIMAL_SCALE) throw invalidSpotUsdcResponse();
  const whole = BigInt(match[1]!);
  if (whole > MAX_SPOT_WHOLE_TOKENS) throw invalidSpotUsdcResponse();
  return fraction.length === 0
    ? whole * SPOT_DECIMAL_FACTOR
    : whole * SPOT_DECIMAL_FACTOR + BigInt(fraction.padEnd(SPOT_DECIMAL_SCALE, '0'));
}

function spotDecimalString(units: bigint): string {
  const whole = units / SPOT_DECIMAL_FACTOR;
  const remainder = units % SPOT_DECIMAL_FACTOR;
  if (remainder === 0n) return String(whole);
  const fraction = remainder
    .toString()
    .padStart(SPOT_DECIMAL_SCALE, '0')
    .replace(TRAILING_ZEROS_RE, '');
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
  if (!HEX_CHAIN_ID_RE.test(value)) {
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
  if (agentName.replace(VALID_UNTIL_SUFFIX_RE, '').length > 16) {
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

/** The account that receives a transfer. Lowercasing would hide a mistyped address, and funds sent
 *  to it cannot be recovered, so mixed case must match its EIP-55 checksum first. */
function transferDestination(address: string): string {
  const destination = requireAddress(address, 'hyperliquid destination');
  if (destination === ZERO_ADDRESS) throw validation('destination must not be the zero address');
  try {
    return getAddress(destination).toLowerCase();
  } catch {
    throw validation('destination has an invalid EIP-55 checksum; copy the address again');
  }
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
  if (!HYPERLIQUID_DECIMAL_RE.test(params.amount) || ALL_ZERO_DECIMAL_RE.test(params.amount)) {
    throw validation('amount must be a positive unsigned decimal string');
  }
  const signatureChainId = parseSignatureChainId(params.signatureChainId);
  const destination = transferDestination(params.destination);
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
  readonly #baseUrl: string;
  readonly #infoUrl: string;
  private readonly configuredAddress?: string;

  constructor(opts: { address?: string; fetchImpl?: typeof fetch; baseUrl?: string } = {}) {
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.#baseUrl = (opts.baseUrl ?? DEFAULT_HYPERLIQUID_BASE_URL).replace(/\/+$/, '');
    this.#infoUrl = `${this.#baseUrl}/info`;
    this.configuredAddress = opts.address;
  }

  generateAgentWallet(): HyperliquidAgentWallet {
    return generateAgentWallet();
  }

  buildApproveAgent(params: BuildApproveAgentParams): HyperliquidApproveAgentRequest {
    return buildApproveAgent(params);
  }

  submitApproveAgent(params: SubmitApproveAgentParams): Promise<HyperliquidApproveAgentResponse> {
    return submitApproveAgent(params, { fetchImpl: this.fetchImpl, baseUrl: this.#baseUrl });
  }

  buildSendAsset(params: BuildSendAssetParams): HyperliquidSendAssetRequest {
    return buildSendAsset(params);
  }

  submitSendAsset(params: SubmitSendAssetParams): Promise<HyperliquidSendAssetResponse> {
    return submitSendAsset(params, { fetchImpl: this.fetchImpl, baseUrl: this.#baseUrl });
  }

  /** Refuse SDK funding actions until trusted named-DEX deployment metadata is allowlisted. */
  submitFundingTransfer(
    params: SubmitHyperliquidTransferParams,
  ): Promise<HyperliquidExchangeResponse> {
    return submitHyperliquidTransfer(params, {
      fetchImpl: this.fetchImpl,
      baseUrl: this.#baseUrl,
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
    return exchangeJson<HyperliquidExchangeResponse>(this.fetchImpl, this.#baseUrl, {
      action: built.action,
      nonce: built.nonce,
      signature,
    });
  }

  private async postInfo<T>(body: Record<string, unknown>): Promise<T> {
    return fetchVenueJson<T>(this.fetchImpl, this.#infoUrl, {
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
    const out: AccountBalance[] = [];
    this.appendSpotBalances(spot, out);
    this.appendPerpBalance(state, out);
    return out;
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
    let usdc: Record<string, unknown> | undefined;
    for (let i = 0; i < response.balances.length; i += 1) {
      const balance = record(response.balances[i]);
      if (!balance || typeof balance.coin !== 'string') throw invalidSpotUsdcResponse();
      if (usdc === undefined && balance.coin === 'USDC') usdc = balance;
    }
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
    const rawPositions = state.assetPositions;
    if (!rawPositions || rawPositions.length === 0) return [];
    const out: AccountPosition[] = [];
    for (let i = 0; i < rawPositions.length; i += 1) {
      const pos = this.position(rawPositions[i]!.position);
      if (pos !== null) out.push(pos);
    }
    return out;
  }

  /**
   * Fetch open orders for a public Hyperliquid address. If `address` is omitted,
   * the configured address is used. Credentials never transit Predictefy servers.
   */
  async fetchOpenOrders(address?: string): Promise<AccountOpenOrder[]> {
    const user = requireAddress(address ?? this.configuredAddress, 'hyperliquid');
    const raw = await this.postInfo<HyperliquidRawOpenOrder[]>({ type: 'openOrders', user });
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out: AccountOpenOrder[] = [];
    for (let i = 0; i < raw.length; i += 1) {
      const ord = this.order(raw[i]!);
      if (ord !== null) out.push(ord);
    }
    return out;
  }

  private appendSpotBalances(state: HyperliquidRawSpotState, out: AccountBalance[]): void {
    const balances = state.balances;
    if (!balances) return;
    for (let i = 0; i < balances.length; i += 1) {
      const raw = balances[i]!;
      const total = finiteNumber(raw.total);
      if (total == null || total === 0) continue;
      const locked = finiteNumber(raw.hold) ?? 0;
      out.push({
        venue: 'hyperliquid',
        currency: raw.coin ?? 'UNKNOWN',
        total,
        available: subtractDecimal(total, locked),
        locked,
        kind: 'cash',
        raw,
      });
    }
  }

  private appendPerpBalance(state: HyperliquidRawUserState, out: AccountBalance[]): void {
    const summary = state.crossMarginSummary ?? state.marginSummary;
    const total = finiteNumber(summary?.accountValue);
    if (total == null || total === 0) return;
    const locked = finiteNumber(summary?.totalMarginUsed) ?? 0;
    out.push({
      venue: 'hyperliquid',
      currency: 'USDC_PERP',
      total,
      available: subtractDecimal(total, locked),
      locked,
      kind: 'perp_margin',
      raw: summary,
    });
  }

  private position(raw: HyperliquidRawPosition | undefined): AccountPosition | null {
    const size = finiteNumber(raw?.szi);
    if (!raw || size == null || size === 0) return null;
    const ids = decodeCoin(raw.coin);
    return {
      venue: 'hyperliquid',
      marketId: ids.marketId,
      outcomeId: ids.outcomeId,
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
      marketId: ids.marketId,
      outcomeId: ids.outcomeId,
      side: side(raw.side),
      price,
      amount,
      filled: subtractDecimal(amount, remaining),
      remaining,
      status: remaining < amount ? 'open' : 'pending',
      timestamp: raw.timestamp,
      raw,
    };
  }
}

// --- Wave 3 Direct zero-hop adapter ---

const DEFAULT_HYPERLIQUID_TESTNET_BASE_URL = 'https://api.hyperliquid-testnet.xyz';
const HYPERLIQUID_L1_DOMAIN = {
  name: 'Exchange',
  version: '1',
  chainId: 1337,
  verifyingContract: ZERO_ADDRESS,
} as const;
const HYPERLIQUID_L1_DOMAIN_HASH = TypedDataEncoder.hashDomain(HYPERLIQUID_L1_DOMAIN);
const HYPERLIQUID_L1_AGENT_TYPEHASH = keccak256(
  toUtf8Bytes('Agent(string source,bytes32 connectionId)'),
);
const HYPERLIQUID_L1_SOURCE_MAINNET_HASH = keccak256(toUtf8Bytes('a'));
const HYPERLIQUID_L1_SOURCE_TESTNET_HASH = keccak256(toUtf8Bytes('b'));
const HYPERLIQUID_MAX_CACHED_ORDERS = 4_096;
const HYPERLIQUID_CLOID_RE = /^0x[0-9a-fA-F]{32}$/;
const HYPERLIQUID_EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HYPERLIQUID_PRIV_KEY_HEX_RE = /^(?:0x)?[0-9a-fA-F]{64}$/;
const HYPERLIQUID_SIG_HEX32_RE = /^0x[0-9a-f]{64}$/;
const HYPERLIQUID_ORDER_ID_RE = /^[1-9]\d*$/;
const HYPERLIQUID_UINT_RE = /^(?:0|[1-9]\d*)$/;
const HYPERLIQUID_WIRE_DECIMAL_RE = /^\d{1,16}(?:\.\d{1,8})?$/;
const HYPERLIQUID_WIRE_DECIMAL_SCALE = 8;
const HYPERLIQUID_DECIMAL_RE = /^\d+(?:\.\d+)?$/;
// Definitive non-executed Hyperliquid order rejections (anchored, case-insensitive).
// Any unrecognized message fails closed as an ambiguous outcome so WAL reservations
// are never released without proof of non-execution.
const HYPERLIQUID_DEFINITIVE_ORDER_REJECTION_PATTERNS: readonly RegExp[] = [
  /^invalid nonce\.?$/i,
  /^nonce (?:too large|too small|expired|is too old|is in the future)\.?$/i,
  /^expired nonce\.?$/i,
  /^invalid signature\.?$/i,
  /^invalid vault(?: address)?\.?$/i,
  /^invalid (?:asset|cloid|oid|order|price|size|tick size|tif|time in force|grouping)\.?$/i,
  /^invalid order (?:price|size|tick size|type)\.?$/i,
  /^bad aloid\.?$/i,
  /^insufficient (?:balance|margin|spot balance|perp margin)(?: to place order)?\.?(?:\s+asset=\d+)?$/i,
  /^order has zero size\.?$/i,
  // The next eight are the venue's own list of order errors:
  // https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/error-responses
  /^price must be divisible by tick size\.?(?:\s+asset=\d+)?$/i,
  /^order must have minimum value of (?:\$\d+(?:\.\d+)?|\d+(?:\.\d+)? [a-z0-9]{1,16})\.?(?:\s+asset=\d+)?$/i,
  /^no liquidity available for market order\.?(?:\s+asset=\d+)?$/i,
  /^order would increase open interest (?:while open interest is capped|too quickly)\.?(?:\s+asset=\d+)?$/i,
  /^order rejected due to price more aggressive than oracle while at open interest cap\.?(?:\s+asset=\d+)?$/i,
  /^order has insufficient spot balance to trade\.?(?:\s+asset=\d+)?$/i,
  /^order price too far from oracle\.?(?:\s+asset=\d+)?$/i,
  /^order would cause position to exceed margin tier limit at current leverage\.?(?:\s+asset=\d+)?$/i,
  /^order could not immediately match against any resting orders\.?(?:\s+asset=\d+)?$/i,
  /^post only order would have immediately matched(?:,\s*bbo was [\d.@]+)?\.?(?:\s+asset=\d+)?$/i,
  /^reduce only order would increase position\.?(?:\s+asset=\d+)?$/i,
  /^order price cannot be more than \d+(?:\.\d+)?% away from the reference price\.?(?:\s+asset=\d+)?$/i,
  /^too many open orders\.?$/i,
  /^max open orders reached\.?$/i,
  /^market (?:is )?(?:closed|paused|halted|not open)\.?$/i,
  /^trading (?:is )?(?:disabled|halted|paused)\.?$/i,
  /^user or api wallet 0x[0-9a-f]{40} does not exist\.?$/i,
  /^account is (?:liquidated|frozen|disabled|restricted)\.?$/i,
  /^self[- ]?trade prevention\.?$/i,
  /^order rejected\.?$/i,
];
// Definitive Hyperliquid cancel rejections (anchored, case-insensitive).
const HYPERLIQUID_DEFINITIVE_CANCEL_REJECTION_PATTERNS: readonly RegExp[] = [
  /^invalid nonce\.?$/i,
  /^nonce (?:too large|too small|expired|is too old|is in the future)\.?$/i,
  /^expired nonce\.?$/i,
  /^invalid signature\.?$/i,
  /^invalid vault(?: address)?\.?$/i,
  /^invalid (?:asset|cloid|oid|cancel)\.?$/i,
  /^order (?:was )?(?:already canceled|already cancelled|already filled|never placed|not found)\.?$/i,
  /^order was never placed, already canceled, or filled\.?(?:\s+asset=\d+)?$/i,
  /^order does not exist\.?$/i,
  /^user or api wallet 0x[0-9a-f]{40} does not exist\.?$/i,
];
const HYPERLIQUID_ORDER_EVIDENCE_KEYS = [
  'resting',
  'filled',
  'fills',
  'oid',
  'orderId',
  'tid',
  'fillId',
  'totalSz',
  'avgPx',
] as const;
const HYPERLIQUID_CANCEL_EXECUTION_EVIDENCE_KEYS = [
  'resting',
  'filled',
  'fills',
  'tid',
  'fillId',
  'totalSz',
  'avgPx',
] as const;
const HYPERLIQUID_STATUS_ROW_FORBIDDEN_KEYS = [
  'oid',
  'orderId',
  'fills',
  'tid',
  'fillId',
  'totalSz',
  'avgPx',
  'success',
] as const;
const HYPERLIQUID_RESTING_FORBIDDEN_KEYS = [
  'filled',
  'fills',
  'totalSz',
  'avgPx',
  'tid',
  'fillId',
  'orderId',
] as const;
const HYPERLIQUID_CLOID_DOMAIN = 'predictefy.hyperliquid.cloid.v1\0';
const HYPERLIQUID_SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HYPERLIQUID_SECP256K1_HALF_N =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

export type HyperliquidDirectTif = 'Alo' | 'Ioc' | 'Gtc';

export interface HyperliquidNativeSignOutput {
  connectionId: string;
  digest: string;
  r: string;
  s: string;
  v: number;
}

export interface HyperliquidNativeSigner {
  readonly isClosed?: boolean;
  readonly address: string;
  signOrderAction(
    action: Record<string, unknown>,
    chain: HyperliquidChain,
    nonce: number,
    vaultAddress?: string | null,
    expiresAfter?: number | null,
  ): HyperliquidNativeSignOutput;
  signCancelAction(
    action: Record<string, unknown>,
    chain: HyperliquidChain,
    nonce: number,
    vaultAddress?: string | null,
    expiresAfter?: number | null,
  ): HyperliquidNativeSignOutput;
  signCancelByCloidAction(
    action: Record<string, unknown>,
    chain: HyperliquidChain,
    nonce: number,
    vaultAddress?: string | null,
    expiresAfter?: number | null,
  ): HyperliquidNativeSignOutput;
  close(): void;
}

interface HyperliquidNativeAddonSurface {
  ABI_VERSION: number;
  RECORD_LEN: number;
  HyperliquidSigner?: new (secretKey: Uint8Array | string) => HyperliquidNativeSigner;
}

export interface HyperliquidDirectAdapterOptions {
  /** Agent or master secp256k1 private key (32-byte Uint8Array or hex string). */
  privateKey?: string | Uint8Array;
  /** Optional master/owner EVM address for deterministic cloid derivation. Defaults to signer address. */
  owner?: string;
  /** True for Mainnet (source 'a'), false for Testnet (source 'b'). Defaults to true. */
  isMainnet?: boolean;
  /** Optional chain alias; if both chain and isMainnet are provided, they must match. */
  chain?: HyperliquidChain;
  /** Authenticated /exchange origin override (https, or http on loopback only). */
  origin?: string;
  /** Optional vault or sub-account address bound into the signed action hash. */
  vaultAddress?: string;
  /** Optional positive millisecond TTL added to nonce as expiresAfter. */
  expiresAfterMs?: number;
  /** Default limit-order time in force. Defaults to 'Gtc'. */
  tif?: HyperliquidDirectTif;
  /** Default reduceOnly flag. Defaults to false. */
  reduceOnly?: boolean;
  /** Stamp deterministic 128-bit cloid derived from (owner, order.id). Defaults to true. */
  deriveCloid?: boolean;
  /**
   * Native signer injection:
   * - instance: borrowed for the lifetime of the adapter (not closed on adapter.close()).
   * - false: force pure-JS ethers fallback even when the native addon is installed.
   * - undefined: auto-detect native HyperliquidSigner, falling back to ethers when absent.
   */
  signer?: HyperliquidNativeSigner | false;
  nowMs?: () => number;
}

function directHyperliquidId(value: unknown): value is string {
  return validId(value) && value !== '.' && value !== '..' && !SURROGATE_RE.test(value);
}

function directHyperliquidOrigin(raw: string): string {
  directCheck(typeof raw === 'string');
  const url = new URL(raw);
  const host = url.hostname;
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  directCheck(url.protocol === 'https:' || (loopback && url.protocol === 'http:'));
  directCheck(raw === url.origin || raw === url.origin + '/');
  return url.origin;
}

function parseNonNegDecimal(raw: unknown): { units: bigint; scale: number } {
  directCheck(typeof raw === 'string' && raw.length <= 64 && HYPERLIQUID_DECIMAL_RE.test(raw));
  const dot = raw.indexOf('.');
  const scale = dot < 0 ? 0 : raw.length - dot - 1;
  const units = BigInt(dot < 0 ? raw : raw.slice(0, dot) + raw.slice(dot + 1));
  return { units, scale };
}

function compareNonNegDecimal(a: string, b: string): number {
  const x = parseNonNegDecimal(a);
  const y = parseNonNegDecimal(b);
  const scale = Math.max(x.scale, y.scale);
  const xu = x.units * pow10BigInt(scale - x.scale);
  const yu = y.units * pow10BigInt(scale - y.scale);
  return xu < yu ? -1 : xu > yu ? 1 : 0;
}

function toScaledWireUnits(value: string): bigint {
  const parsed = parseNonNegDecimal(value);
  directCheck(parsed.scale <= HYPERLIQUID_WIRE_DECIMAL_SCALE);
  return parsed.units * pow10BigInt(HYPERLIQUID_WIRE_DECIMAL_SCALE - parsed.scale);
}

function isDefinitiveHyperliquidRejection(
  raw: unknown,
  patterns: readonly RegExp[],
): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return false;
  for (let i = 0; i < patterns.length; i += 1) {
    if (patterns[i]!.test(trimmed)) return true;
  }
  return false;
}

function hasAnyKey(level: Record<string, unknown>, keys: readonly string[]): boolean {
  for (let i = 0; i < keys.length; i += 1) {
    if (level[keys[i]!] !== undefined) return true;
  }
  return false;
}

function isDecimalMultiple(value: string, step: string): boolean {
  const v = parseNonNegDecimal(value);
  const s = parseNonNegDecimal(step);
  directCheck(s.units > 0n);
  const scale = Math.max(v.scale, s.scale);
  return (v.units * pow10BigInt(scale - v.scale)) % (s.units * pow10BigInt(scale - s.scale)) === 0n;
}

function hyperliquidFloatToWire(value: number): string {
  directCheck(
    typeof value === 'number' &&
      Number.isFinite(value) &&
      value > 0 &&
      value <= Number.MAX_SAFE_INTEGER,
  );
  const text = String(value);
  if (WIRE_FLOAT_FAST_RE.test(text)) return text;
  const rounded = value.toFixed(8);
  directCheck(Number(rounded) === value);
  const trimmed = rounded.replace(TRAILING_DECIMAL_ZEROS_RE, '');
  directCheck(HYPERLIQUID_WIRE_DECIMAL_RE.test(trimmed) && Number(trimmed) > 0);
  return trimmed;
}

function hyperliquidPriceWire(value: number): string {
  const price = hyperliquidFloatToWire(value);
  directCheck(value <= 1 && price.replace(LEADING_ZERO_DOT_RE, '').length <= 5);
  return price;
}

function hyperliquidSizeWire(value: number): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const rounded = Number(value.toFixed(8));
    if (rounded < value && value - rounded < 1e-12) return hyperliquidFloatToWire(rounded);
  }
  return hyperliquidFloatToWire(value);
}

function parseHyperliquidAssetId(raw: unknown): number {
  if (typeof raw === 'number') {
    directCheck(Number.isSafeInteger(raw) && raw >= 0);
    return raw;
  }
  directCheck(typeof raw === 'string' && HYPERLIQUID_UINT_RE.test(raw));
  const value = Number(raw);
  directCheck(Number.isSafeInteger(value) && value >= 0);
  return value;
}

function parseHyperliquidOrderId(raw: unknown): string {
  if (typeof raw === 'number') {
    directCheck(Number.isSafeInteger(raw) && raw > 0);
    return String(raw);
  }
  directCheck(typeof raw === 'string' && HYPERLIQUID_ORDER_ID_RE.test(raw));
  const value = Number(raw);
  directCheck(Number.isSafeInteger(value) && value > 0);
  return String(value);
}

function parseWireDecimalValue(raw: unknown, maxOne: boolean): string {
  let text: string;
  if (typeof raw === 'string') {
    text = raw;
  } else if (typeof raw === 'number') {
    text = hyperliquidFloatToWire(raw);
  } else {
    throw Error('Invalid venue response');
  }
  directCheck(HYPERLIQUID_WIRE_DECIMAL_RE.test(text));
  const num = Number(text);
  directCheck(Number.isFinite(num) && num > 0 && num <= (maxOne ? 1 : Number.MAX_SAFE_INTEGER));
  return text;
}

function deriveDirectCloid(owner: string, idempotencyKey: string): string {
  directCheck(HYPERLIQUID_EVM_ADDRESS_RE.test(owner));
  directCheck(directHyperliquidId(idempotencyKey));
  const digest = createHash('sha256')
    .update(HYPERLIQUID_CLOID_DOMAIN)
    .update(owner.toLowerCase())
    .update('\0')
    .update(idempotencyKey)
    .digest();
  return `0x${digest.subarray(0, 16).toString('hex')}`;
}

function hyperliquidU64Be(value: number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), false);
  return bytes;
}

function hyperliquidActionHash(
  action: Record<string, unknown>,
  nonce: number,
  vaultAddressBytes: Uint8Array | undefined,
  expiresAfter: number | undefined,
): string {
  const parts: Uint8Array[] = [encode(action), hyperliquidU64Be(nonce)];
  if (vaultAddressBytes !== undefined) {
    parts.push(ONE_BYTE, vaultAddressBytes);
  } else {
    parts.push(ZERO_BYTE);
  }
  if (expiresAfter !== undefined) {
    parts.push(ZERO_BYTE, hyperliquidU64Be(expiresAfter));
  }
  return keccak256(concat(parts));
}

function validateHyperliquidSignature(sig: unknown): HyperliquidSignature {
  directCheck(directRecord(sig));
  const { r, s, v } = sig;
  directCheck(
    typeof r === 'string' &&
      HYPERLIQUID_SIG_HEX32_RE.test(r) &&
      typeof s === 'string' &&
      HYPERLIQUID_SIG_HEX32_RE.test(s) &&
      (v === 27 || v === 28),
  );
  const rVal = BigInt(r);
  const sVal = BigInt(s);
  directCheck(rVal > 0n && rVal < HYPERLIQUID_SECP256K1_N);
  directCheck(sVal > 0n && sVal <= HYPERLIQUID_SECP256K1_HALF_N);
  return { r: r as HyperliquidHex, s: s as HyperliquidHex, v };
}

function isValidNativeHyperliquidSigner(value: unknown): value is HyperliquidNativeSigner {
  return (
    directRecord(value) &&
    value.isClosed !== true &&
    typeof value.address === 'string' &&
    HYPERLIQUID_EVM_ADDRESS_RE.test(value.address) &&
    typeof value.signOrderAction === 'function' &&
    typeof value.signCancelAction === 'function' &&
    typeof value.signCancelByCloidAction === 'function' &&
    typeof value.close === 'function'
  );
}

function copySecretKeyBytes(privateKey: unknown): Uint8Array {
  if (typeof privateKey === 'string') {
    directCheck(HYPERLIQUID_PRIV_KEY_HEX_RE.test(privateKey));
    const hex = privateKey.startsWith('0x') ? privateKey.slice(2) : privateKey;
    const out = new Uint8Array(32);
    out.set(Buffer.from(hex, 'hex'));
    return out;
  }
  if (privateKey instanceof Uint8Array) {
    directCheck(privateKey.byteLength === 32);
    if (typeof SharedArrayBuffer !== 'undefined') {
      directCheck(!(privateKey.buffer instanceof SharedArrayBuffer));
    }
    const out = new Uint8Array(32);
    out.set(privateKey);
    return out;
  }
  throw Error('Invalid Hyperliquid secret key');
}

function hasRefusalSignal(level: unknown): boolean {
  if (!directRecord(level)) return false;
  return (
    level.error !== undefined ||
    level.err !== undefined ||
    level.success === false ||
    level.ok === false ||
    (level.status !== undefined && level.status !== 'ok')
  );
}

function checkReceiptCloid(
  observed: unknown,
  expectedCloid: string | undefined,
  requireAbsentWhenUnset: boolean,
): void {
  if (observed === undefined) return;
  directCheck(typeof observed === 'string' && HYPERLIQUID_CLOID_RE.test(observed));
  if (expectedCloid !== undefined) {
    directCheck(observed.toLowerCase() === expectedCloid.toLowerCase());
  } else if (requireAbsentWhenUnset) {
    throw Error('Invalid venue response');
  }
}

function parseDirectOrderSnapshot(order: Readonly<DirectOrder>): {
  id: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  price: number;
  size: number;
  asset: number;
  priceStr: string;
  sizeStr: string;
} {
  directCheck(directRecord(order));
  const { id, marketId, outcomeId, side: orderSide, price, size } = order;
  directCheck(
    directHyperliquidId(id) &&
      directHyperliquidId(marketId) &&
      directHyperliquidId(outcomeId) &&
      (orderSide === 'buy' || orderSide === 'sell'),
  );
  const asset = parseHyperliquidAssetId(outcomeId);
  const priceStr = hyperliquidPriceWire(price);
  const sizeStr = hyperliquidSizeWire(size);
  return { id, marketId, outcomeId, side: orderSide, price, size, asset, priceStr, sizeStr };
}

function parseDirectSpecForOrder(
  spec: MarketExecutionSpec,
  snap: ReturnType<typeof parseDirectOrderSnapshot>,
  salt: number,
): void {
  directCheck(
    directRecord(spec) &&
      Number.isSafeInteger(salt) &&
      salt >= 0 &&
      spec.version === 1 &&
      spec.venue === 'hyperliquid' &&
      spec.marketId === snap.marketId &&
      spec.outcomeId === snap.outcomeId,
  );
  const tick = parseNonNegDecimal(spec.tickSize);
  directCheck(tick.units > 0n && compareNonNegDecimal(spec.tickSize, '1') < 0);
  const minSize = parseNonNegDecimal(spec.minOrderSize);
  directCheck(minSize.units > 0n);
  directCheck(
    isDecimalMultiple(snap.priceStr, spec.tickSize) &&
      compareNonNegDecimal(snap.sizeStr, spec.minOrderSize) >= 0,
  );
  if (spec.extra !== undefined) {
    directCheck(directRecord(spec.extra));
    if (spec.extra.asset !== undefined) {
      directCheck(parseHyperliquidAssetId(spec.extra.asset) === snap.asset);
    }
    if (spec.extra.assetId !== undefined) {
      directCheck(parseHyperliquidAssetId(spec.extra.assetId) === snap.asset);
    }
  }
}

function parseFillId(raw: unknown): string {
  if (typeof raw === 'number') {
    directCheck(Number.isSafeInteger(raw) && raw > 0);
    return String(raw);
  }
  directCheck(directHyperliquidId(raw));
  return raw;
}

function checkLimitPriceSanity(
  avgPxStr: string,
  expectedSide: 'buy' | 'sell',
  expectedPriceStr: string,
): void {
  const cmp = compareNonNegDecimal(avgPxStr, expectedPriceStr);
  directCheck(expectedSide === 'buy' ? cmp <= 0 : cmp >= 0);
}

function checkCloidConsistency(...candidates: unknown[]): string | undefined {
  let seen: string | undefined;
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    directCheck(typeof candidate === 'string' && HYPERLIQUID_CLOID_RE.test(candidate));
    const lower = candidate.toLowerCase();
    if (seen !== undefined) directCheck(seen === lower);
    seen = lower;
  }
  return seen;
}

function parseDirectHyperliquidOrderReceipt(
  body: Record<string, unknown>,
  expected: {
    cloid?: string;
    requireCloidAbsent: boolean;
    side?: 'buy' | 'sell';
    priceStr?: string;
    sizeStr?: string;
  },
): {
  result: OrderResult;
  cloid?: string;
  outcome: 'resting' | 'filled' | 'rejected';
  isPartialFill: boolean;
} {
  const { cloid: expectedCloid, requireCloidAbsent, side: expSide, priceStr, sizeStr } = expected;

  if (body.status === 'err') {
    // Correlate cloid and reject any live order evidence BEFORE returning rejected.
    directCheck(
      body.data === undefined &&
        body.statuses === undefined &&
        body.success !== true &&
        body.ok !== true &&
        !hasAnyKey(body, HYPERLIQUID_ORDER_EVIDENCE_KEYS),
    );
    checkReceiptCloid(body.cloid, expectedCloid, requireCloidAbsent);
    directCheck(
      isDefinitiveHyperliquidRejection(
        body.response,
        HYPERLIQUID_DEFINITIVE_ORDER_REJECTION_PATTERNS,
      ),
    );
    return { result: { accepted: false }, outcome: 'rejected', isPartialFill: false };
  }

  directCheck(
    body.status === 'ok' &&
      !hasRefusalSignal(body) &&
      body.statuses === undefined &&
      !hasAnyKey(body, HYPERLIQUID_ORDER_EVIDENCE_KEYS),
  );
  const response = body.response;
  directCheck(
    directRecord(response) &&
      response.type === 'order' &&
      !hasRefusalSignal(response) &&
      response.statuses === undefined &&
      !hasAnyKey(response, HYPERLIQUID_ORDER_EVIDENCE_KEYS),
  );
  const data = response.data;
  directCheck(
    directRecord(data) &&
      !hasRefusalSignal(data) &&
      !hasAnyKey(data, HYPERLIQUID_ORDER_EVIDENCE_KEYS),
  );
  const envelopeCloid = checkCloidConsistency(body.cloid, response.cloid, data.cloid);
  checkReceiptCloid(envelopeCloid, expectedCloid, requireCloidAbsent);

  const statuses = data.statuses;
  directCheck(Array.isArray(statuses) && statuses.length === 1);
  // Guard against sparse array holes (e.g. `new Array(1)`).
  directCheck(Object.prototype.hasOwnProperty.call(statuses, 0));
  const row = statuses[0];
  directCheck(directRecord(row));
  directCheck(!hasAnyKey(row, HYPERLIQUID_STATUS_ROW_FORBIDDEN_KEYS));

  const hasResting = row.resting !== undefined;
  const hasFilled = row.filled !== undefined;
  const hasError = row.error !== undefined;
  // Exactly one outcome claim per status row; reject contradictory combinations.
  directCheck(Number(hasResting) + Number(hasFilled) + Number(hasError) === 1);

  if (hasError) {
    // Reject contradictory positive outcome flags at any envelope level.
    directCheck(body.success !== true && response.success !== true && data.success !== true);
    // Validate cloid correlation and consistency BEFORE returning rejected.
    const observedCloid = checkCloidConsistency(envelopeCloid, row.cloid);
    checkReceiptCloid(observedCloid, expectedCloid, requireCloidAbsent);
    directCheck(
      isDefinitiveHyperliquidRejection(row.error, HYPERLIQUID_DEFINITIVE_ORDER_REJECTION_PATTERNS),
    );
    return { result: { accepted: false }, outcome: 'rejected', isPartialFill: false };
  }

  directCheck(!hasRefusalSignal(row));

  if (hasResting) {
    const resting = row.resting;
    directCheck(
      directRecord(resting) &&
        !hasRefusalSignal(resting) &&
        !hasAnyKey(resting, HYPERLIQUID_RESTING_FORBIDDEN_KEYS),
    );
    const venueOrderId = parseHyperliquidOrderId(resting.oid);
    const observedCloid = checkCloidConsistency(envelopeCloid, row.cloid, resting.cloid);
    checkReceiptCloid(observedCloid, expectedCloid, requireCloidAbsent);
    return {
      result: { accepted: true, venueOrderId },
      cloid: observedCloid,
      outcome: 'resting',
      isPartialFill: false,
    };
  }

  const filled = row.filled;
  directCheck(
    directRecord(filled) &&
      !hasRefusalSignal(filled) &&
      filled.resting === undefined &&
      filled.orderId === undefined,
  );
  const venueOrderId = parseHyperliquidOrderId(filled.oid);
  const observedCloid = checkCloidConsistency(envelopeCloid, row.cloid, filled.cloid);
  // Validate cloid correlation BEFORE returning filled.
  checkReceiptCloid(observedCloid, expectedCloid, requireCloidAbsent);

  const totalSzStr = parseWireDecimalValue(filled.totalSz, false);
  const totalSzNum = Number(totalSzStr);
  directCheck(Number.isFinite(totalSzNum) && totalSzNum > 0);
  const isPartialFill = sizeStr !== undefined && compareNonNegDecimal(totalSzStr, sizeStr) < 0;
  if (sizeStr !== undefined) {
    directCheck(compareNonNegDecimal(totalSzStr, sizeStr) <= 0);
  }
  // Never fabricate fill price from the order's limit price: require explicit venue avgPx.
  const avgPxStr = parseWireDecimalValue(filled.avgPx, true);
  const avgPxNum = Number(avgPxStr);
  directCheck(Number.isFinite(avgPxNum) && avgPxNum > 0 && avgPxNum <= 1);
  if (expSide !== undefined && priceStr !== undefined) {
    checkLimitPriceSanity(avgPxStr, expSide, priceStr);
  }

  const totalSzScaled = toScaledWireUnits(totalSzStr);
  const avgPxScaled = toScaledWireUnits(avgPxStr);

  const fills: Fill[] = [];
  if (filled.fills !== undefined) {
    directCheck(Array.isArray(filled.fills) && filled.fills.length > 0);
    const seenFillIds = new Set<string>();
    let sumSzScaled = 0n;
    let sumNotionalScaled = 0n;
    for (let i = 0; i < filled.fills.length; i++) {
      directCheck(Object.prototype.hasOwnProperty.call(filled.fills, i));
      const entry = filled.fills[i];
      directCheck(directRecord(entry) && !hasRefusalSignal(entry));
      directCheck(
        (entry.fillId === undefined || entry.tid === undefined) &&
          (entry.size === undefined || entry.sz === undefined) &&
          (entry.price === undefined || entry.px === undefined),
      );
      const fillId = parseFillId(entry.fillId ?? entry.tid);
      directCheck(!seenFillIds.has(fillId));
      seenFillIds.add(fillId);
      const entrySzStr = parseWireDecimalValue(entry.size ?? entry.sz, false);
      const entryPxStr = parseWireDecimalValue(entry.price ?? entry.px, true);
      if (expSide !== undefined && priceStr !== undefined) {
        checkLimitPriceSanity(entryPxStr, expSide, priceStr);
      }
      const entrySzScaled = toScaledWireUnits(entrySzStr);
      const entryPxScaled = toScaledWireUnits(entryPxStr);
      sumSzScaled += entrySzScaled;
      sumNotionalScaled += entrySzScaled * entryPxScaled;
      fills.push({ fillId, size: Number(entrySzStr), price: Number(entryPxStr) });
    }
    directCheck(sumSzScaled === totalSzScaled);
    // Reconcile weighted fill price sum(sz * px) / sum(sz) against avgPx in exact scaled BigInt
    // math: |sum(sz * px) - avgPx * totalSz| <= totalSz * 1e-8 (1 ULP at 8-decimal wire scale).
    const expectedNotionalScaled = avgPxScaled * totalSzScaled;
    const notionalDiff =
      sumNotionalScaled >= expectedNotionalScaled
        ? sumNotionalScaled - expectedNotionalScaled
        : expectedNotionalScaled - sumNotionalScaled;
    directCheck(notionalDiff <= totalSzScaled);
  } else {
    const fillId = filled.tid !== undefined ? parseFillId(filled.tid) : venueOrderId;
    fills.push({ fillId, size: totalSzNum, price: avgPxNum });
  }

  return {
    result: { accepted: true, venueOrderId, fills },
    cloid: observedCloid,
    outcome: 'filled',
    isPartialFill,
  };
}

/**
 * Zero-hop Hyperliquid adapter for DirectSession. Uses native `@predictefy/exec-core-node`
 * `HyperliquidSigner` when available (with ABI verification), falling back to synchronous
 * ethers EIP-712 phantom-agent signing when absent.
 */
export class HyperliquidDirectAdapter implements VenueDirectAdapter {
  readonly venue = 'hyperliquid';
  readonly origin: string;
  readonly #chain: HyperliquidChain;
  readonly #now: () => number;
  readonly #tif: HyperliquidDirectTif;
  readonly #reduceOnly: boolean;
  readonly #deriveCloid: boolean;
  readonly #expiresAfterMs?: number;
  // Confirmed live resting orders are never evicted by pending or terminal churn.
  readonly #restingAssetsByOrderId = new Map<string, number>();
  readonly #restingAssetsByCloid = new Map<string, number>();
  readonly #cloidByOrderId = new Map<string, string>();
  readonly #orderIdByCloid = new Map<string, string>();
  // Bounded caches for in-flight orders and explicitAsset/partial-fill fallback lookups.
  readonly #pendingAssetsByCloid = new Map<string, number>();
  readonly #fallbackAssetsByOrderId = new Map<string, number>();
  #owner: string;
  #vaultAddress?: string;
  #vaultAddressBytes?: Uint8Array;
  readonly #sourceHash: string;
  #native?: HyperliquidNativeSigner;
  #signingKey?: SigningKey;
  #owned = false;
  #lastNonce = 0;
  #closed = false;

  constructor(options: HyperliquidDirectAdapterOptions) {
    let keyBytes: Uint8Array | undefined;
    try {
      directCheck(directRecord(options));
      const {
        privateKey,
        owner,
        isMainnet,
        chain,
        origin,
        vaultAddress,
        expiresAfterMs,
        tif = 'Gtc',
        reduceOnly = false,
        deriveCloid = true,
        signer,
        nowMs = Date.now,
      } = options;

      directCheck(typeof nowMs === 'function');
      this.#now = nowMs as () => number;
      directCheck(isMainnet === undefined || typeof isMainnet === 'boolean');
      directCheck(chain === undefined || chain === 'Mainnet' || chain === 'Testnet');
      if (isMainnet !== undefined && chain !== undefined) {
        directCheck(isMainnet === (chain === 'Mainnet'));
      }
      this.#chain = (isMainnet ?? chain !== 'Testnet') ? 'Mainnet' : 'Testnet';
      this.#sourceHash =
        this.#chain === 'Mainnet'
          ? HYPERLIQUID_L1_SOURCE_MAINNET_HASH
          : HYPERLIQUID_L1_SOURCE_TESTNET_HASH;
      directCheck(origin === undefined || typeof origin === 'string');
      this.origin = directHyperliquidOrigin(
        origin ??
          (this.#chain === 'Mainnet'
            ? DEFAULT_HYPERLIQUID_BASE_URL
            : DEFAULT_HYPERLIQUID_TESTNET_BASE_URL),
      );
      directCheck(tif === 'Alo' || tif === 'Ioc' || tif === 'Gtc');
      this.#tif = tif;
      directCheck(typeof reduceOnly === 'boolean');
      this.#reduceOnly = reduceOnly;
      directCheck(typeof deriveCloid === 'boolean');
      this.#deriveCloid = deriveCloid;

      if (expiresAfterMs !== undefined) {
        directCheck(
          typeof expiresAfterMs === 'number' &&
            Number.isSafeInteger(expiresAfterMs) &&
            expiresAfterMs > 0,
        );
        this.#expiresAfterMs = expiresAfterMs;
      }
      if (vaultAddress !== undefined) {
        directCheck(
          typeof vaultAddress === 'string' && HYPERLIQUID_EVM_ADDRESS_RE.test(vaultAddress),
        );
        this.#vaultAddress = vaultAddress.toLowerCase();
        this.#vaultAddressBytes = getBytes(this.#vaultAddress);
      }
      if (owner !== undefined) {
        directCheck(typeof owner === 'string' && HYPERLIQUID_EVM_ADDRESS_RE.test(owner));
      }

      let signerAddress: string;
      if (signer !== undefined && signer !== false) {
        directCheck(isValidNativeHyperliquidSigner(signer));
        this.#native = signer;
        signerAddress = signer.address.toLowerCase();
      } else {
        keyBytes = copySecretKeyBytes(privateKey);
        if (signer === false) {
          this.#signingKey = new SigningKey(keyBytes);
          signerAddress = computeAddress(this.#signingKey.publicKey).toLowerCase();
        } else {
          const addon = directNativeAddon() as HyperliquidNativeAddonSurface | undefined;
          if (typeof addon?.HyperliquidSigner === 'function') {
            const instance = new addon.HyperliquidSigner(keyBytes);
            this.#native = instance;
            this.#owned = true;
            directCheck(isValidNativeHyperliquidSigner(instance));
            signerAddress = instance.address.toLowerCase();
          } else {
            this.#signingKey = new SigningKey(keyBytes);
            signerAddress = computeAddress(this.#signingKey.publicKey).toLowerCase();
          }
        }
      }

      this.#owner = owner ? owner.toLowerCase() : signerAddress;
    } catch {
      try {
        this.close();
      } catch {
        // Keep the redacted constructor error when cleaning up a partial native signer.
      }
      throw Error('Invalid Hyperliquid credentials or options');
    } finally {
      keyBytes?.fill(0);
    }
  }

  #nextNonce(): { nonce: number; expiresAfter?: number } {
    const now = this.#now();
    directCheck(Number.isSafeInteger(now) && now > 0);
    const nonce = Math.max(now, this.#lastNonce + 1);
    directCheck(Number.isSafeInteger(nonce) && nonce > this.#lastNonce);
    let expiresAfter: number | undefined;
    if (this.#expiresAfterMs !== undefined) {
      expiresAfter = nonce + this.#expiresAfterMs;
      directCheck(Number.isSafeInteger(expiresAfter) && expiresAfter > nonce);
    }
    this.#lastNonce = nonce;
    return { nonce, expiresAfter };
  }

  #rememberBounded(map: Map<string, number>, key: string, asset: number): void {
    map.delete(key);
    map.set(key, asset);
    if (map.size > HYPERLIQUID_MAX_CACHED_ORDERS) {
      map.delete(map.keys().next().value!);
    }
  }

  #recordRestingOrder(oid: string, asset: number, cloid: string | undefined): void {
    const previousCloid = this.#cloidByOrderId.get(oid);
    if (previousCloid !== undefined && previousCloid !== cloid) {
      this.#restingAssetsByCloid.delete(previousCloid);
      this.#orderIdByCloid.delete(previousCloid);
    }
    this.#fallbackAssetsByOrderId.delete(oid);
    this.#restingAssetsByOrderId.set(oid, asset);
    if (cloid !== undefined) {
      const previousOid = this.#orderIdByCloid.get(cloid);
      if (previousOid !== undefined && previousOid !== oid) {
        this.#restingAssetsByOrderId.delete(previousOid);
        this.#cloidByOrderId.delete(previousOid);
      }
      this.#pendingAssetsByCloid.delete(cloid);
      this.#restingAssetsByCloid.set(cloid, asset);
      this.#cloidByOrderId.set(oid, cloid);
      this.#orderIdByCloid.set(cloid, oid);
    }
  }

  #removeRestingByOrderId(oid: string): void {
    this.#restingAssetsByOrderId.delete(oid);
    this.#fallbackAssetsByOrderId.delete(oid);
    const cloid = this.#cloidByOrderId.get(oid);
    if (cloid !== undefined) {
      this.#cloidByOrderId.delete(oid);
      this.#orderIdByCloid.delete(cloid);
      this.#restingAssetsByCloid.delete(cloid);
      this.#pendingAssetsByCloid.delete(cloid);
    }
  }

  #removeRestingByCloid(cloid: string): void {
    const lower = cloid.toLowerCase();
    this.#restingAssetsByCloid.delete(lower);
    this.#pendingAssetsByCloid.delete(lower);
    const oid = this.#orderIdByCloid.get(lower);
    if (oid !== undefined) {
      this.#orderIdByCloid.delete(lower);
      this.#cloidByOrderId.delete(oid);
      this.#restingAssetsByOrderId.delete(oid);
      this.#fallbackAssetsByOrderId.delete(oid);
    }
  }

  #assertCancelIdPairConsistent(oid: string | undefined, cloid: string | undefined): void {
    if (oid === undefined || cloid === undefined) return;
    const mappedCloid = this.#cloidByOrderId.get(oid);
    if (mappedCloid !== undefined) {
      directCheck(mappedCloid === cloid);
    }
    const mappedOid = this.#orderIdByCloid.get(cloid);
    if (mappedOid !== undefined) {
      directCheck(mappedOid === oid);
    }
    // An unlinked resting oid and a pending cloid cannot belong to the same order.
    if (this.#restingAssetsByOrderId.has(oid) && mappedCloid === undefined) {
      directCheck(!this.#pendingAssetsByCloid.has(cloid));
    }
  }

  #removeOrderMapping(
    venueOrderId: string | undefined,
    seenOid: string | undefined,
    seenCloid: string | undefined,
  ): void {
    if (venueOrderId !== undefined) {
      if (HYPERLIQUID_CLOID_RE.test(venueOrderId)) {
        this.#removeRestingByCloid(venueOrderId);
      } else {
        this.#removeRestingByOrderId(parseHyperliquidOrderId(venueOrderId));
      }
    }
    if (seenOid !== undefined) this.#removeRestingByOrderId(seenOid);
    if (seenCloid !== undefined) this.#removeRestingByCloid(seenCloid);
  }

  #signAction(
    method: 'signOrderAction' | 'signCancelAction' | 'signCancelByCloidAction',
    action: Record<string, unknown>,
    nonce: number,
    expiresAfter: number | undefined,
  ): HyperliquidSignature {
    if (this.#closed) throw Error('Hyperliquid adapter closed');
    if (this.#native) {
      const out = this.#native[method](
        action,
        this.#chain,
        nonce,
        this.#vaultAddress ?? null,
        expiresAfter ?? null,
      );
      if (this.#closed) throw Error('Hyperliquid adapter closed');
      directCheck(
        directRecord(out) &&
          typeof out.connectionId === 'string' &&
          HYPERLIQUID_SIG_HEX32_RE.test(out.connectionId) &&
          typeof out.digest === 'string' &&
          HYPERLIQUID_SIG_HEX32_RE.test(out.digest),
      );
      return validateHyperliquidSignature(out);
    }
    const signingKey = this.#signingKey;
    directCheck(signingKey !== undefined);
    const connectionId = hyperliquidActionHash(
      action,
      nonce,
      this.#vaultAddressBytes,
      expiresAfter,
    );
    const structHash = keccak256(
      concat([HYPERLIQUID_L1_AGENT_TYPEHASH, this.#sourceHash, connectionId]),
    );
    const digest = keccak256(concat(['0x1901', HYPERLIQUID_L1_DOMAIN_HASH, structHash]));
    const sig = signingKey.sign(digest);
    if (this.#closed) throw Error('Hyperliquid adapter closed');
    return validateHyperliquidSignature({ r: sig.r, s: sig.s, v: sig.v });
  }

  #envelope(
    action: Record<string, unknown>,
    nonce: number,
    signature: HyperliquidSignature,
    expiresAfter: number | undefined,
  ) {
    const body: Record<string, unknown> = { action, nonce, signature };
    if (this.#vaultAddress !== undefined) body.vaultAddress = this.#vaultAddress;
    if (expiresAfter !== undefined) body.expiresAfter = expiresAfter;
    // WarmVenuePool forbids Content-Length headers.
    return {
      method: 'POST' as const,
      path: '/exchange',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    };
  }

  signOrder(order: Readonly<DirectOrder>, spec: MarketExecutionSpec, salt: number) {
    if (this.#closed) throw Error('Hyperliquid adapter closed');
    try {
      const snap = parseDirectOrderSnapshot(order);
      parseDirectSpecForOrder(spec, snap, salt);
      const cloid = this.#deriveCloid ? deriveDirectCloid(this.#owner, snap.id) : undefined;
      const orderWire: Record<string, unknown> = {
        a: snap.asset,
        b: snap.side === 'buy',
        p: snap.priceStr,
        s: snap.sizeStr,
        r: this.#reduceOnly,
        t: { limit: { tif: this.#tif } },
      };
      if (cloid !== undefined) orderWire.c = cloid;
      // Canonical msgpack key order: type -> orders -> grouping.
      const action: Record<string, unknown> = {
        type: 'order',
        orders: [orderWire],
        grouping: 'na',
      };
      const { nonce, expiresAfter } = this.#nextNonce();
      if (this.#closed) throw Error('Hyperliquid adapter closed');
      const signature = this.#signAction('signOrderAction', action, nonce, expiresAfter);
      if (this.#closed) throw Error('Hyperliquid adapter closed');
      if (cloid !== undefined) {
        if (!this.#restingAssetsByCloid.has(cloid)) {
          this.#rememberBounded(this.#pendingAssetsByCloid, cloid, snap.asset);
        }
      }
      return this.#envelope(action, nonce, signature, expiresAfter);
    } catch (error) {
      if (this.#closed) throw Error('Hyperliquid adapter closed');
      if (error instanceof Error && error.message === 'Hyperliquid adapter closed') throw error;
      throw Error('Hyperliquid order signing failed');
    }
  }

  /**
   * Parse a Hyperliquid /exchange placement receipt strictly and fail closed on any ambiguity,
   * missing avgPx, cloid mismatch, contradictory resting+filled state, or duplicate fill ID.
   */
  parseOrder(response: VenueResponse, order?: Readonly<DirectOrder>): OrderResult {
    const body = directReceipt(response);
    if (this.#closed) throw Error('Hyperliquid adapter closed');
    try {
      let expectedCloid: string | undefined;
      let expectedAsset: number | undefined;
      let expSide: 'buy' | 'sell' | undefined;
      let priceStr: string | undefined;
      let sizeStr: string | undefined;
      if (order !== undefined) {
        const snap = parseDirectOrderSnapshot(order);
        expectedAsset = snap.asset;
        expSide = snap.side;
        priceStr = snap.priceStr;
        sizeStr = snap.sizeStr;
        if (this.#deriveCloid) {
          expectedCloid = deriveDirectCloid(this.#owner, snap.id);
        }
      }
      const parsed = parseDirectHyperliquidOrderReceipt(body, {
        cloid: expectedCloid,
        requireCloidAbsent: order !== undefined && !this.#deriveCloid,
        side: expSide,
        priceStr,
        sizeStr,
      });
      if (this.#closed) throw Error('Hyperliquid adapter closed');
      const resolvedCloid = parsed.cloid ?? expectedCloid;
      const asset =
        expectedAsset ??
        (resolvedCloid !== undefined
          ? (this.#pendingAssetsByCloid.get(resolvedCloid) ??
            this.#restingAssetsByCloid.get(resolvedCloid))
          : undefined);
      if (parsed.outcome === 'resting') {
        if (resolvedCloid !== undefined) this.#pendingAssetsByCloid.delete(resolvedCloid);
        if (parsed.result.venueOrderId && asset !== undefined) {
          this.#recordRestingOrder(parsed.result.venueOrderId, asset, resolvedCloid);
        }
      } else if (parsed.outcome === 'filled') {
        if (resolvedCloid !== undefined) this.#pendingAssetsByCloid.delete(resolvedCloid);
        if (parsed.isPartialFill && this.#tif !== 'Ioc') {
          if (parsed.result.venueOrderId && asset !== undefined) {
            this.#recordRestingOrder(parsed.result.venueOrderId, asset, resolvedCloid);
          }
        } else {
          if (parsed.result.venueOrderId) {
            this.#removeRestingByOrderId(parsed.result.venueOrderId);
          }
          if (resolvedCloid !== undefined) this.#removeRestingByCloid(resolvedCloid);
        }
      } else if (expectedCloid !== undefined) {
        this.#pendingAssetsByCloid.delete(expectedCloid);
      }
      return parsed.result;
    } catch (error) {
      if (this.#closed) throw Error('Hyperliquid adapter closed');
      if (error instanceof Error && error.message === 'Hyperliquid adapter closed') throw error;
      throw Error('Invalid venue response');
    }
  }

  /** Cancel by numeric venue oid or cached/derived 128-bit cloid. */
  signCancel(venueOrderId: string, explicitAsset?: number) {
    if (this.#closed) throw Error('Hyperliquid adapter closed');
    try {
      directCheck(directHyperliquidId(venueOrderId));
      const isCloid = HYPERLIQUID_CLOID_RE.test(venueOrderId);
      let asset: number | undefined;
      let action: Record<string, unknown>;
      let method: 'signCancelAction' | 'signCancelByCloidAction';
      let lowerCloid: string | undefined;
      let oid: string | undefined;

      if (isCloid) {
        lowerCloid = venueOrderId.toLowerCase();
        asset =
          explicitAsset !== undefined
            ? parseHyperliquidAssetId(explicitAsset)
            : (this.#restingAssetsByCloid.get(lowerCloid) ??
              this.#pendingAssetsByCloid.get(lowerCloid));
        directCheck(asset !== undefined);
        method = 'signCancelByCloidAction';
        action = { type: 'cancelByCloid', cancels: [{ asset, cloid: venueOrderId }] };
      } else {
        oid = parseHyperliquidOrderId(venueOrderId);
        asset =
          explicitAsset !== undefined
            ? parseHyperliquidAssetId(explicitAsset)
            : (this.#restingAssetsByOrderId.get(oid) ?? this.#fallbackAssetsByOrderId.get(oid));
        directCheck(asset !== undefined);
        method = 'signCancelAction';
        action = { type: 'cancel', cancels: [{ a: asset, o: Number(oid) }] };
      }

      const { nonce, expiresAfter } = this.#nextNonce();
      if (this.#closed) throw Error('Hyperliquid adapter closed');
      const signature = this.#signAction(method, action, nonce, expiresAfter);
      if (this.#closed) throw Error('Hyperliquid adapter closed');
      if (lowerCloid !== undefined) {
        if (!this.#restingAssetsByCloid.has(lowerCloid)) {
          this.#rememberBounded(this.#pendingAssetsByCloid, lowerCloid, asset);
        }
      } else if (oid !== undefined) {
        if (!this.#restingAssetsByOrderId.has(oid)) {
          this.#rememberBounded(this.#fallbackAssetsByOrderId, oid, asset);
        }
      }
      return this.#envelope(action, nonce, signature, expiresAfter);
    } catch (error) {
      if (this.#closed) throw Error('Hyperliquid adapter closed');
      if (error instanceof Error && error.message === 'Hyperliquid adapter closed') throw error;
      throw Error('Hyperliquid cancel signing failed');
    }
  }

  /**
   * Parse a Hyperliquid /exchange cancel receipt strictly. Never swallows malformed JSON,
   * non-2xx status, ambiguous timeout errors, or mismatched oid/cloid correlation.
   */
  parseCancel(response: VenueResponse, venueOrderId?: string): boolean {
    const body = directReceipt(response);
    if (this.#closed) throw Error('Hyperliquid adapter closed');
    try {
      let seenOid: string | undefined;
      let seenCloid: string | undefined;
      let expectedIsCloid: boolean | undefined;
      let expectedOid: string | undefined;
      let expectedCloid: string | undefined;
      if (venueOrderId !== undefined) {
        directCheck(directHyperliquidId(venueOrderId));
        expectedIsCloid = HYPERLIQUID_CLOID_RE.test(venueOrderId);
        if (expectedIsCloid) {
          expectedCloid = venueOrderId.toLowerCase();
        } else {
          expectedOid = parseHyperliquidOrderId(venueOrderId);
        }
      }

      const checkCancelId = (level: Record<string, unknown>) => {
        if (level.oid !== undefined) {
          directCheck(expectedIsCloid !== true);
          const oid = parseHyperliquidOrderId(level.oid);
          if (expectedOid !== undefined) directCheck(oid === expectedOid);
          if (seenOid !== undefined) directCheck(seenOid === oid);
          seenOid = oid;
        }
        if (level.orderId !== undefined) {
          directCheck(expectedIsCloid !== true);
          const orderId = parseHyperliquidOrderId(level.orderId);
          if (expectedOid !== undefined) directCheck(orderId === expectedOid);
          if (seenOid !== undefined) directCheck(seenOid === orderId);
          seenOid = orderId;
        }
        if (level.cloid !== undefined) {
          directCheck(expectedIsCloid !== false);
          directCheck(typeof level.cloid === 'string' && HYPERLIQUID_CLOID_RE.test(level.cloid));
          const cloid = level.cloid.toLowerCase();
          if (expectedCloid !== undefined) directCheck(cloid === expectedCloid);
          if (seenCloid !== undefined) directCheck(seenCloid === cloid);
          seenCloid = cloid;
        }
      };

      if (body.status === 'err') {
        directCheck(
          body.data === undefined &&
            body.statuses === undefined &&
            body.success !== true &&
            body.ok !== true &&
            !hasAnyKey(body, HYPERLIQUID_CANCEL_EXECUTION_EVIDENCE_KEYS),
        );
        checkCancelId(body);
        this.#assertCancelIdPairConsistent(seenOid, seenCloid);
        directCheck(
          isDefinitiveHyperliquidRejection(
            body.response,
            HYPERLIQUID_DEFINITIVE_CANCEL_REJECTION_PATTERNS,
          ),
        );
        return false;
      }

      directCheck(
        body.status === 'ok' &&
          !hasRefusalSignal(body) &&
          body.statuses === undefined &&
          !hasAnyKey(body, HYPERLIQUID_CANCEL_EXECUTION_EVIDENCE_KEYS),
      );
      checkCancelId(body);
      const responseObj = body.response;
      directCheck(
        directRecord(responseObj) &&
          responseObj.type === 'cancel' &&
          !hasRefusalSignal(responseObj) &&
          responseObj.statuses === undefined &&
          !hasAnyKey(responseObj, HYPERLIQUID_CANCEL_EXECUTION_EVIDENCE_KEYS),
      );
      checkCancelId(responseObj);
      const data = responseObj.data;
      directCheck(
        directRecord(data) &&
          !hasRefusalSignal(data) &&
          !hasAnyKey(data, HYPERLIQUID_CANCEL_EXECUTION_EVIDENCE_KEYS),
      );
      checkCancelId(data);

      const statuses = data.statuses;
      directCheck(Array.isArray(statuses) && statuses.length === 1);
      directCheck(Object.prototype.hasOwnProperty.call(statuses, 0));
      const entry = statuses[0];
      if (entry === 'success') {
        this.#assertCancelIdPairConsistent(seenOid, seenCloid);
        this.#removeOrderMapping(venueOrderId, seenOid, seenCloid);
        return true;
      }
      directCheck(directRecord(entry));
      directCheck(
        !hasAnyKey(entry, HYPERLIQUID_CANCEL_EXECUTION_EVIDENCE_KEYS) &&
          entry.success === undefined &&
          entry.error !== undefined,
      );
      directCheck(body.success !== true && responseObj.success !== true && data.success !== true);
      checkCancelId(entry);
      this.#assertCancelIdPairConsistent(seenOid, seenCloid);
      directCheck(
        isDefinitiveHyperliquidRejection(
          entry.error,
          HYPERLIQUID_DEFINITIVE_CANCEL_REJECTION_PATTERNS,
        ),
      );
      return false;
    } catch {
      throw Error('Invalid venue response');
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#restingAssetsByOrderId.clear();
    this.#restingAssetsByCloid.clear();
    this.#cloidByOrderId.clear();
    this.#orderIdByCloid.clear();
    this.#pendingAssetsByCloid.clear();
    this.#fallbackAssetsByOrderId.clear();
    this.#owner = '';
    this.#vaultAddress = undefined;
    this.#vaultAddressBytes = undefined;
    this.#signingKey = undefined;
    const signer = this.#native;
    this.#native = undefined;
    const owned = this.#owned;
    this.#owned = false;
    try {
      if (owned && typeof signer?.close === 'function') signer.close();
    } catch {
      throw Error('Hyperliquid signer close failed');
    }
  }
}
