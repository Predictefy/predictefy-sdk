import { encode } from '@msgpack/msgpack';
import {
  Signature,
  TypedDataEncoder,
  Wallet,
  concat,
  keccak256,
  recoverAddress,
  toUtf8Bytes,
  verifyTypedData,
  type TypedDataDomain,
  type TypedDataField,
} from 'ethers';
import { ValidationError } from './errors.js';
import type { HyperliquidFundingStep } from './funding/types.js';
import type {
  ClobOrderSignature,
  ClobTypedDataField,
  ClobTypedDataSigner,
  ExecutionDTO,
  ExecSigner,
} from './types.js';
import {
  assertHyperliquidFundingTransferEnabled,
  buildSendAsset,
  type HyperliquidAgentSendAssetAction,
  type HyperliquidSendAssetAction,
  type HyperliquidSignature,
  type SubmitHyperliquidTransferParams,
} from './venue-accounts/hyperliquid.js';
import { MYRIAD_ORDER_DOMAIN } from './venue-accounts/myriad.js';
import {
  OPINION_CHAIN_ID,
  OPINION_DOMAIN_NAME,
  OPINION_DOMAIN_VERSION,
  OPINION_KNOWN_EXCHANGES,
} from './venue-accounts/opinion.js';
import {
  POLYMARKET_CHAIN_ID,
  POLYMARKET_CTF_EXCHANGE,
  POLYMARKET_DOMAIN_NAME,
  POLYMARKET_DOMAIN_VERSION,
  POLYMARKET_NEG_RISK_CTF_EXCHANGE,
  POLYMARKET_TYPED_DATA_SIGN_TYPES,
  polymarketDepositWalletSignatureSuffix,
} from './venue-accounts/polymarket.js';
import { PREDICTFUN_KNOWN_EXCHANGES } from './venue-accounts/predictfun.js';

export interface HyperliquidPrivateKeySignerOptions {
  /** Agent key when `agentFor` is supplied; otherwise this is treated as the master key. */
  privateKey: string;
  /**
   * Master account that approved this private key as an API/agent wallet. Omit only when
   * `privateKey` is the master key itself. The SDK uses this address for balance reads and the
   * mandatory self-transfer destination assertion.
   */
  agentFor?: string;
  /**
   * Vault/sub-account the caller intends to trade through. `vaultAddress` is bound into the signed
   * `connectionId`, so it routes value — leaving it server-chosen means a compromised builder could
   * point an otherwise-valid order at a vault the caller never named. Declare it here and any
   * non-null vault in the artifact must match it; omit it and any non-null vault is refused.
   */
  vaultAddress?: string;
}

export interface HyperliquidSignedArtifact {
  action: unknown;
  nonce: number;
  signature: { r: string; s: string; v: number };
  owner: string;
}

export type HyperliquidSigner = ExecSigner &
  ((unsigned: unknown) => Promise<HyperliquidSignedArtifact>) & {
    /** Lower-cased address derived from the private key. */
    readonly owner: string;
    /** Master account whose Hyperliquid balances fund the order. */
    readonly fundingOwner: string;
    /** True when `agentFor` configured this key as an approved agent. */
    readonly isAgent: boolean;
    /** Refuse funding steps until trusted named-DEX deployment metadata is allowlisted. */
    readonly signFundingTransfer: (
      step: HyperliquidFundingStep,
    ) => Promise<SubmitHyperliquidTransferParams>;
    /** Structural EIP-712 seam for explicit user-signed account helpers. */
    readonly signTypedData: ClobTypedDataSigner['signTypedData'];
  };

function invalidClobPayload(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'INVALID_CLOB_UNSIGNED_PAYLOAD',
    message,
    retryable: false,
  });
}

function invalidPredictfunStructuralSigning(): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'INVALID_CLOB_UNSIGNED_PAYLOAD',
    message:
      'Predict.fun server-built order requires original intent and trusted market mapping before signing',
    retryable: false,
    exchange: 'predictfun',
  });
}

function clobRecord(value: unknown, field: string): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw invalidClobPayload(`CLOB unsigned payload is missing ${field}`);
}

function clobTypes(value: unknown): Record<string, readonly ClobTypedDataField[]> {
  const types = clobRecord(value, 'types');
  for (const [typeName, fields] of Object.entries(types)) {
    if (
      !typeName ||
      !Array.isArray(fields) ||
      fields.some(
        (field) =>
          !field ||
          typeof field !== 'object' ||
          typeof (field as Record<string, unknown>).name !== 'string' ||
          typeof (field as Record<string, unknown>).type !== 'string',
      )
    ) {
      throw invalidClobPayload('CLOB unsigned payload has invalid types');
    }
  }
  return types as unknown as Record<string, readonly ClobTypedDataField[]>;
}

/**
 * The ONLY EIP-712 envelope this SDK will put a signature on for one venue. Without a pin
 * the signer signs whatever struct the execution service returns — a token `Permit`, a
 * Permit2 batch, a Seaport listing — because those are all structurally valid typed data.
 * Values are the deployed constants each execution route builds against; see
 * the execution service's per-venue order module for the source of truth.
 */
export interface ClobSigningEnvelope {
  /** The struct name the venue's deployed exchange verifies. */
  readonly primaryType: string;
  /** The EIP-712 `encodeType` string of that struct: field names, types, count, and ORDER in
   *  one comparison. Pinning the name alone leaves the field LIST free, and a reordered list
   *  still signs — it just produces a typehash the exchange will not honor. */
  readonly encodedType: string;
  readonly domainName: string;
  readonly domainVersion: string;
  readonly chainId: number;
  /** Every exchange the venue is known to deploy. Anything else is refused. */
  readonly verifyingContracts: readonly string[];
  /** Message field holding the authorized signing address for the order. */
  readonly signerField: string;
  /** Message field encoding the caller's own buy/sell decision, where the struct has one.
   *  Omitted when the venue folds the outcome index into the side (see `pred`). */
  readonly side?: { readonly field: string; readonly buy: string; readonly sell: string };
  /** Address fields that route VALUE or restrict the counterparty. Each must be the zero
   *  address (the venue's "no third party" default, which every server build emits) or the
   *  signing account itself. A third-party address here hands an attacker the proceeds, or
   *  guarantees them the other side of the fill, without touching maker/signer/side. */
  readonly selfOrZeroFields?: readonly string[];
}

/** BUY/SELL as every CTF-Exchange-derived Order struct encodes it. */
const CTF_SIDE = { field: 'side', buy: '0', sell: '1' } as const;
const XO_CHAIN_ID = 3223;
const XO_SMART_ACCOUNT_VALIDATOR = '0x845ADb2C711129d4f3966735eD98a9F09fC4cE57';

/** Null-prototype so a venue slug like `constructor` or `toString` cannot inherit a match
 *  from Object.prototype and produce a garbage envelope instead of an honest refusal. */
function venueMap<T>(entries: Record<string, T>): Readonly<Record<string, T>> {
  return Object.freeze(Object.assign(Object.create(null) as Record<string, T>, entries));
}

/**
 * Per-venue signing envelopes. A venue absent from this map cannot be structurally signed:
 * the refusal is fail-closed by construction, so a new route must land here deliberately.
 * `predictfun` is deliberately absent — it keeps its own stronger refusal below.
 */
export const CLOB_SIGNING_ENVELOPES: Readonly<Record<string, ClobSigningEnvelope>> =
  venueMap<ClobSigningEnvelope>({
    polymarket: {
      primaryType: 'Order',
      // CLOB V2: 11 signed fields, no taker/nonce/feeRateBps, `expiration` wire-only.
      encodedType:
        'Order(uint256 salt,address maker,address signer,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint8 side,uint8 signatureType,uint256 timestamp,bytes32 metadata,bytes32 builder)',
      domainName: POLYMARKET_DOMAIN_NAME,
      domainVersion: POLYMARKET_DOMAIN_VERSION,
      chainId: POLYMARKET_CHAIN_ID,
      verifyingContracts: [POLYMARKET_CTF_EXCHANGE, POLYMARKET_NEG_RISK_CTF_EXCHANGE],
      signerField: 'signer',
      side: CTF_SIDE,
      // The V2 struct carries no taker and no beneficiary: nothing to route value with.
    },
    opinion: {
      primaryType: 'Order',
      encodedType:
        'Order(uint256 salt,address maker,address signer,address taker,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint256 expiration,uint256 nonce,uint256 feeRateBps,uint8 side,uint8 signatureType)',
      domainName: OPINION_DOMAIN_NAME,
      domainVersion: OPINION_DOMAIN_VERSION,
      chainId: OPINION_CHAIN_ID,
      verifyingContracts: OPINION_KNOWN_EXCHANGES,
      signerField: 'signer',
      side: CTF_SIDE,
      selfOrZeroFields: ['taker'],
    },
    myriad: {
      primaryType: 'Order',
      encodedType:
        'Order(address trader,uint256 marketId,uint8 outcomeId,uint8 side,uint256 amount,uint256 price,uint256 minFillAmount,uint256 nonce,uint256 expiration)',
      domainName: MYRIAD_ORDER_DOMAIN.name,
      domainVersion: MYRIAD_ORDER_DOMAIN.version,
      chainId: MYRIAD_ORDER_DOMAIN.chainId,
      verifyingContracts: [MYRIAD_ORDER_DOMAIN.verifyingContract],
      // Myriad's struct names the maker `trader`, and its side is a uint8 0/1 like the CTF pair.
      signerField: 'trader',
      side: CTF_SIDE,
    },
    xo: {
      primaryType: 'Order',
      // The migrated 13-field CTFOrder (buildVersion 2); `taker`/`feeRateBps` are gone.
      encodedType:
        'Order(uint256 salt,address maker,address signer,address beneficiary,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint256 expiration,uint128 nonce,bytes16 identifier,bytes32 metadata,uint8 side,uint8 signatureType)',
      domainName: 'XO Market CLOB',
      domainVersion: '1',
      chainId: XO_CHAIN_ID,
      verifyingContracts: ['0x4bC5E872256D12E6017dfe466E04c867DC761B77'],
      signerField: 'signer',
      side: CTF_SIDE,
      // Zero pays the maker; a third-party beneficiary routes the fill proceeds away.
      selfOrZeroFields: ['beneficiary'],
    },
    predictstreet: {
      primaryType: 'Order',
      encodedType:
        'Order(uint256 salt,address maker,address signer,address taker,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint256 expiration,uint256 feeRateBps,uint8 side,uint8 signatureType)',
      domainName: 'PredictStreet',
      domainVersion: '1',
      chainId: 36_900,
      verifyingContracts: [
        '0x90EA87493E208A14011EC700Ac9cbAf4d064acc0',
        '0x79ACbb874dd01044FA38a89c1478E60FaAB40D00',
        // Gen-2 CTF and NegRisk exchanges from /api/platform/contracts.
        '0x636467b389af2d0a8cce63d19204b215d9a2fae3',
        '0x8f5a0317fd6371101221f47b8b1594859f8024a2',
      ],
      signerField: 'signer',
      side: CTF_SIDE,
      selfOrZeroFields: ['taker'],
    },
    pred: {
      primaryType: 'Order',
      // Byte-identical to the route's own PRED_ORDER_TYPE literal.
      encodedType:
        'Order(uint256 salt,address maker,address signer,address taker,uint256 price,uint256 quantity,uint256 expiration,uint256 nonce,bytes32 questionId,uint256 feeRateBps,uint8 intent,uint8 signatureType)',
      domainName: 'Pred CTF Exchange',
      domainVersion: '1',
      chainId: 8453,
      verifyingContracts: [
        '0x1938Af63B717B80ea62ccB4CCBf799F8a28dEFB0',
        '0x90B036c618196634200F0323c420C50CdBBCf07C',
        '0x03C6c6fbdc0c719Dc878fCe24deBaBC31B2B4a27',
      ],
      // PRED's Safe model: `maker` is the Safe, `signer` is the EOA holding the key.
      signerField: 'signer',
      // No side pin: PRED's `intent` is isBuy XOR outcomeIndex, so it is not the caller's
      // buy/sell decision on its own and a direct comparison would refuse valid orders.
      selfOrZeroFields: ['taker'],
    },
  });

/** What the CALLER asked for. Never read from the artifact -- that is the thing being checked. */
export interface ClobSigningIntent {
  /** The venue the caller chose. Decides which envelope must match. */
  venue: string;
  /** The order's signing address. For XO, use the smart account controlled by the EOA signer. */
  owner: string;
  /** The caller's buy/sell decision. Required even when a venue encodes it indirectly. */
  isBuy: boolean;
  /** Polymarket deposit wallet address for signatureType 3 orders. Required on deposit-wallet paths;
   *  the signing functions refuse if it is absent, equals the owner, or disagrees with
   *  the server-returned order.maker. Omit for signatureType 0/1/2. */
  funder?: string;
}

function refuseClobEnvelope(message: string, exchange: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'CLOB_SIGNING_ENVELOPE_REFUSED',
    message,
    retryable: false,
    exchange,
  });
}

function sameAddress(left: unknown, right: unknown): boolean {
  return (
    typeof left === 'string' &&
    typeof right === 'string' &&
    left.toLowerCase() === right.toLowerCase()
  );
}

/**
 * Refuse anything that is not this venue's own order envelope, BEFORE a signature exists.
 * Every check names the field it rejected so a refusal is diagnosable without a debugger.
 */
function assertSigningEnvelope(
  payload: Record<string, unknown>,
  domain: Record<string, unknown>,
  types: Record<string, readonly ClobTypedDataField[]>,
  message: Record<string, unknown>,
  primaryType: string,
  intent: ClobSigningIntent,
): void {
  const venue = intent.venue?.trim();
  if (!venue) throw refuseClobEnvelope('CLOB signing requires the caller-chosen venue', 'unknown');
  if (typeof intent.isBuy !== 'boolean') {
    throw refuseClobEnvelope('CLOB signing requires the caller-chosen buy/sell intent', venue);
  }
  const envelope = CLOB_SIGNING_ENVELOPES[venue];
  if (!envelope) {
    throw refuseClobEnvelope(
      `${venue} has no pinned CLOB signing envelope, so its server-built typed data cannot be ` +
        `signed locally. Structurally signable venues: ${Object.keys(CLOB_SIGNING_ENVELOPES).sort().join(', ')}.`,
      venue,
    );
  }
  // The artifact may name its own venue; it must AGREE with the caller, never replace them.
  if (typeof payload.venue === 'string' && payload.venue !== venue) {
    throw refuseClobEnvelope(
      `artifact declares venue '${payload.venue}' but the caller asked for '${venue}'`,
      venue,
    );
  }
  if (primaryType !== envelope.primaryType) {
    throw refuseClobEnvelope(
      `primaryType is '${primaryType}', not ${venue}'s '${envelope.primaryType}'`,
      venue,
    );
  }
  const encoded = encodeType(primaryType, types[primaryType] ?? []);
  if (encoded !== envelope.encodedType) {
    throw refuseClobEnvelope(
      `types.${primaryType} is '${encoded}', not ${venue}'s deployed struct '${envelope.encodedType}'`,
      venue,
    );
  }
  if (domain.name !== envelope.domainName) {
    throw refuseClobEnvelope(
      `domain.name is '${String(domain.name)}', not ${venue}'s '${envelope.domainName}'`,
      venue,
    );
  }
  if (domain.version !== envelope.domainVersion) {
    throw refuseClobEnvelope(
      `domain.version is '${String(domain.version)}', not ${venue}'s '${envelope.domainVersion}'`,
      venue,
    );
  }
  if (wireInteger(domain.chainId) !== envelope.chainId) {
    throw refuseClobEnvelope(
      `domain.chainId is '${String(domain.chainId)}', not ${venue}'s ${envelope.chainId}`,
      venue,
    );
  }
  if (!envelope.verifyingContracts.some((known) => sameAddress(known, domain.verifyingContract))) {
    throw refuseClobEnvelope(
      `domain.verifyingContract '${String(domain.verifyingContract)}' is not a known ${venue} exchange`,
      venue,
    );
  }
  // The signature must bind the SIGNER'S OWN account, never a third party's.
  const declaredSigner = message[envelope.signerField];
  if (!sameAddress(declaredSigner, intent.owner)) {
    throw refuseClobEnvelope(
      `message.${envelope.signerField} '${String(declaredSigner)}' is not the signing account '${intent.owner}'`,
      venue,
    );
  }
  if (envelope.side) {
    const expected = intent.isBuy ? envelope.side.buy : envelope.side.sell;
    const actual = String(message[envelope.side.field]);
    if (actual !== expected) {
      throw refuseClobEnvelope(
        `message.${envelope.side.field} is '${actual}', not the requested ${intent.isBuy ? 'buy' : 'sell'} ('${expected}')`,
        venue,
      );
    }
  }
  // Value routing: proceeds go to the maker (zero) or to this account, never to a third party.
  for (const field of envelope.selfOrZeroFields ?? []) {
    const value = message[field];
    if (!sameAddress(value, ZERO_ADDRESS) && !sameAddress(value, intent.owner)) {
      throw refuseClobEnvelope(
        `message.${field} '${String(value)}' routes value to a third party: it must be the ` +
          `zero address or the signing account '${intent.owner}'`,
        venue,
      );
    }
  }
}

/** The EIP-712 `encodeType` string for the primary struct. Every pinned struct is flat, so a
 *  join is exact; a venue that ever nests a struct mismatches here and fails closed. */
function encodeType(primaryType: string, fields: readonly ClobTypedDataField[]): string {
  return `${primaryType}(${fields.map((field) => `${field.type} ${field.name}`).join(',')})`;
}

/**
 * Sign the complete EIP-712 envelope returned by a server-built CLOB order.
 * The structural signer can be a bound viem WalletClient, viem LocalAccount, or any
 * object exposing the same four-field `signTypedData` call. No key enters SDK state.
 *
 * `intent` is REQUIRED and comes from the CALLER, never from the artifact: the envelope
 * registry above turns "sign whatever the server returned" into "sign this venue's own
 * order, for this account, on the side I asked for" — checked before any signature exists.
 *
 * KNOWN RESIDUAL — amounts and the outcome token are NOT pinned. `makerAmount`/`takerAmount`
 * are the venue's own tick- and decimal-scaled derivation of price × size, and `tokenId` is
 * resolved from the caller's market through the venue catalog, so neither can be re-derived
 * here without duplicating every route's rounding and resolution rules — itself a source of
 * false refusals on real orders. Consequence, stated plainly: an execution origin that has
 * been compromised can still hand back an intact envelope carrying different amounts or a
 * different outcome token, and that will be signed. The printed artifact is the operator's
 * verification surface. Do NOT justify this by saying the server re-derives them: that server
 * is exactly the adversary this pin defends against.
 */
export async function signClobOrder(
  unsigned: unknown,
  signer: ClobTypedDataSigner,
  intent: ClobSigningIntent,
): Promise<ClobOrderSignature> {
  if (!signer || typeof signer.signTypedData !== 'function') {
    throw invalidClobPayload('CLOB signer must expose signTypedData');
  }
  if (
    typeof intent?.venue !== 'string' ||
    !intent.venue ||
    intent.venue.trim() !== intent.venue ||
    typeof intent.owner !== 'string' ||
    !EVM_ADDRESS.test(intent.owner)
  ) {
    throw invalidClobPayload('CLOB signing requires a venue and a valid signing address');
  }
  const payload = clobRecord(unsigned, 'root object');
  const domain = clobRecord(payload.domain, 'domain');
  const verifyingContract = domain.verifyingContract;
  if (
    payload.venue === 'predictfun' ||
    intent?.venue === 'predictfun' ||
    (typeof verifyingContract === 'string' &&
      PREDICTFUN_KNOWN_EXCHANGES.some(
        (exchange) => exchange.toLowerCase() === verifyingContract.toLowerCase(),
      ))
  ) {
    throw invalidPredictfunStructuralSigning();
  }
  const types = clobTypes(payload.types);
  const primaryType =
    typeof payload.primaryType === 'string' && payload.primaryType.trim()
      ? payload.primaryType
      : null;
  if (!primaryType) {
    throw invalidClobPayload('CLOB unsigned payload is missing primaryType');
  }
  if (!Object.prototype.hasOwnProperty.call(types, primaryType)) {
    throw invalidClobPayload('CLOB unsigned payload types do not define primaryType');
  }
  const message = clobRecord(payload.message, 'message');
  if (
    Object.keys(domain).length !== CANONICAL_DOMAIN_KEYS.length ||
    !CANONICAL_DOMAIN_KEYS.every((key) => Object.hasOwn(domain, key)) ||
    (types.EIP712Domain &&
      encodeType('EIP712Domain', types.EIP712Domain) !==
        'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')
  ) {
    throw refuseClobEnvelope(
      'exchange domain must contain exactly the canonical four keys',
      intent.venue,
    );
  }
  // Reject arrays and padded digits before dispatching by side or signature type.
  const order =
    primaryType === 'TypedDataSign' ? clobRecord(message.contents, 'message.contents') : message;
  for (const field of ['side', 'signatureType']) {
    if (field in order && !isUint8(order[field])) {
      throw refuseClobEnvelope('invalid order side or signatureType', intent.venue);
    }
  }

  // Deposit-wallet paths skip assertSigningEnvelope; apply the shared isBuy and venue
  // checks before dispatch so both paths are fail-closed against non-boolean isBuy and
  // artifact-venue mismatches (e.g. an opinion artifact with a Polymarket domain).
  if (
    intent?.venue === 'polymarket' &&
    (primaryType === 'TypedDataSign' ||
      (primaryType === 'Order' && String(message.signatureType) === '3'))
  ) {
    if (typeof intent.isBuy !== 'boolean') {
      throw refuseClobEnvelope(
        'CLOB signing requires the caller-chosen buy/sell intent',
        intent.venue,
      );
    }
    if (typeof payload.venue === 'string' && payload.venue !== intent.venue) {
      throw invalidClobPayload(
        `artifact declares venue '${String(payload.venue)}' but the caller asked for '${intent.venue}'`,
      );
    }
  }

  if (
    intent?.venue === 'polymarket' &&
    String(message.signatureType) === '3' &&
    primaryType === 'Order'
  ) {
    return signPolymarketDepositWalletClobOrder(payload, domain, types, message, intent, signer);
  }
  if (intent?.venue === 'polymarket' && primaryType === 'TypedDataSign') {
    return signPolymarketTypedDataSignClobOrder(payload, domain, types, message, intent, signer);
  }

  assertSigningEnvelope(payload, domain, types, message, primaryType, intent);
  if (intent.venue.trim() === 'xo') {
    return signXoSmartAccountOrder(
      payload,
      domain,
      types[primaryType]!,
      message,
      intent.owner,
      signer,
    );
  }
  // Hash the checked flat struct before handing it to the caller-supplied signer.
  const owner = intent.owner;
  let digest: string;
  try {
    digest = TypedDataEncoder.hash(domain, { [primaryType]: [...types[primaryType]!] }, message);
  } catch {
    throw invalidClobPayload('CLOB order has invalid typed-data values');
  }
  const signature = await signer.signTypedData({ domain, types, primaryType, message });
  if (!isEcdsaSignature(signature) || !sameAddress(recoveredSigner(digest, signature), owner)) {
    throw invalidClobPayload('CLOB signer returned an invalid signature');
  }
  return { signature };
}

const ZERO_BYTES32 = `0x${'00'.repeat(32)}`;
function isUint8(value: unknown): boolean {
  return (
    (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255) ||
    (typeof value === 'string' && /^(0|[1-9]\d{0,2})$/.test(value) && Number(value) <= 255)
  );
}

function isEcdsaSignature(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 132 &&
    /^0x[0-9a-fA-F]{128}(?:00|01|1[bBcC])$/.test(value)
  );
}

function recoveredSigner(digest: string, signature: string): string | null {
  try {
    return recoverAddress(digest, signature);
  } catch {
    // Do not expose signer output through a library error.
    return null;
  }
}

type EthersTypedDataTypes = Record<string, Array<{ name: string; type: string }>>;
const ETHERS_TYPED_DATA_SIGN_TYPES: EthersTypedDataTypes = {
  TypedDataSign: POLYMARKET_TYPED_DATA_SIGN_TYPES.TypedDataSign.map((f) => ({ ...f })),
  Order: POLYMARKET_TYPED_DATA_SIGN_TYPES.Order.map((f) => ({ ...f })),
};

const CANONICAL_DOMAIN_KEYS = ['chainId', 'name', 'verifyingContract', 'version'] as const;

async function signXoSmartAccountOrder(
  payload: Record<string, unknown>,
  domain: Record<string, unknown>,
  orderFields: readonly ClobTypedDataField[],
  message: Record<string, unknown>,
  owner: string,
  signer: ClobTypedDataSigner,
): Promise<ClobOrderSignature> {
  if (message.signatureType !== 3 && message.signatureType !== '3') {
    throw refuseClobEnvelope('XO orders require signatureType 3', 'xo');
  }
  if (!EVM_ADDRESS.test(owner) || !sameAddress(message.maker, owner)) {
    throw refuseClobEnvelope('XO message.maker must match the caller-declared smart account', 'xo');
  }
  if (payload.order !== undefined) {
    const order = clobRecord(payload.order, 'order');
    if (!sameAddress(order.maker, owner) || !sameAddress(order.signer, owner)) {
      throw refuseClobEnvelope(
        'XO order maker and signer must match the caller-declared smart account',
        'xo',
      );
    }
  }
  // The owner EOA signs the smart account's Kernel wrapper over the locally derived order hash.
  let hash: string;
  try {
    hash = TypedDataEncoder.hash(domain, { Order: [...orderFields] }, message);
  } catch {
    throw refuseClobEnvelope('XO order has invalid typed-data values', 'xo');
  }
  const wrapper = {
    domain: { name: 'Kernel', version: '0.3.1', chainId: XO_CHAIN_ID, verifyingContract: owner },
    types: { Kernel: [{ name: 'hash', type: 'bytes32' }] },
    primaryType: 'Kernel',
    message: { hash },
  };
  const digest = TypedDataEncoder.hash(wrapper.domain, wrapper.types, wrapper.message);
  const signature = await signer.signTypedData(wrapper);
  if (!isEcdsaSignature(signature) || !recoveredSigner(digest, signature)) {
    throw invalidClobPayload('XO signer must return a 65-byte ECDSA signature with valid v');
  }

  let v = signature.slice(-2).toLowerCase();
  if (v === '00') v = '1b';
  if (v === '01') v = '1c';
  return {
    signature: `0x01${XO_SMART_ACCOUNT_VALIDATOR.slice(2).toLowerCase()}${signature.slice(2, -2)}${v}`,
  };
}

function assertPolymarketOrderEnvelope(
  domain: Record<string, unknown>,
  types: Record<string, readonly ClobTypedDataField[]>,
  message: Record<string, unknown>,
  intent: ClobSigningIntent,
): void {
  const venue = intent.venue;
  const envelope = CLOB_SIGNING_ENVELOPES[venue]!;
  const encoded = encodeType('Order', types.Order ?? []);
  if (encoded !== envelope.encodedType) {
    throw refuseClobEnvelope(
      `types.Order is '${encoded}', not ${venue}'s deployed struct '${envelope.encodedType}'`,
      venue,
    );
  }
  if (domain.name !== envelope.domainName) {
    throw refuseClobEnvelope(
      `domain.name is '${String(domain.name)}', not ${venue}'s '${envelope.domainName}'`,
      venue,
    );
  }
  if (domain.version !== envelope.domainVersion) {
    throw refuseClobEnvelope(
      `domain.version is '${String(domain.version)}', not ${venue}'s '${envelope.domainVersion}'`,
      venue,
    );
  }
  if (wireInteger(domain.chainId) !== envelope.chainId) {
    throw refuseClobEnvelope(
      `domain.chainId is '${String(domain.chainId)}', not ${venue}'s ${envelope.chainId}`,
      venue,
    );
  }
  if (!envelope.verifyingContracts.some((known) => sameAddress(known, domain.verifyingContract))) {
    throw refuseClobEnvelope(
      `domain.verifyingContract '${String(domain.verifyingContract)}' is not a known ${venue} exchange`,
      venue,
    );
  }
  if (envelope.side) {
    const expected = intent.isBuy ? envelope.side.buy : envelope.side.sell;
    const actual = String(message[envelope.side.field]);
    if (actual !== expected) {
      throw refuseClobEnvelope(
        `message.${envelope.side.field} is '${actual}', not the requested ${intent.isBuy ? 'buy' : 'sell'} ('${expected}')`,
        venue,
      );
    }
  }
}

async function signPolymarketDepositWalletClobOrder(
  payload: Record<string, unknown>,
  domain: Record<string, unknown>,
  types: Record<string, readonly ClobTypedDataField[]>,
  message: Record<string, unknown>,
  intent: ClobSigningIntent,
  signer: ClobTypedDataSigner,
): Promise<ClobOrderSignature> {
  const venue = intent.venue;
  assertPolymarketOrderEnvelope(domain, types, message, intent);
  if (!sameAddress(message.maker, message.signer)) {
    throw refuseClobEnvelope('deposit wallet order maker must equal signer', venue);
  }
  const ownerAddress = typeof payload.owner === 'string' ? payload.owner : null;
  if (!ownerAddress || !EVM_ADDRESS.test(ownerAddress)) {
    throw refuseClobEnvelope('deposit wallet order is missing its EOA owner', venue);
  }
  if (sameAddress(ownerAddress, message.maker)) {
    throw refuseClobEnvelope('deposit wallet owner must differ from the wallet', venue);
  }
  if (!sameAddress(ownerAddress, intent.owner)) {
    throw refuseClobEnvelope('deposit wallet owner does not match the signing account', venue);
  }
  if (typeof intent.funder !== 'string' || !EVM_ADDRESS.test(intent.funder)) {
    throw refuseClobEnvelope(
      'deposit wallet signing requires the caller-declared funder address',
      venue,
    );
  }
  if (sameAddress(intent.funder, intent.owner)) {
    throw refuseClobEnvelope('deposit wallet funder must differ from the signing account', venue);
  }
  if (!sameAddress(message.maker, intent.funder)) {
    throw refuseClobEnvelope(
      'deposit wallet order maker does not match the caller-declared funder',
      venue,
    );
  }
  const typedDataSignMessage = {
    contents: message,
    name: 'DepositWallet',
    version: '1',
    chainId: domain.chainId,
    verifyingContract: message.maker,
    salt: ZERO_BYTES32,
  };
  const signTypes = {
    EIP712Domain: [
      { name: 'name', type: 'string' },
      { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' },
      { name: 'verifyingContract', type: 'address' },
    ] as ClobTypedDataField[],
    TypedDataSign: POLYMARKET_TYPED_DATA_SIGN_TYPES.TypedDataSign.map((f) => ({ ...f })),
    Order: types.Order!,
  };
  const innerSig = await signer.signTypedData({
    domain,
    types: signTypes,
    primaryType: 'TypedDataSign',
    message: typedDataSignMessage,
  });
  if (!isEcdsaSignature(innerSig)) {
    throw refuseClobEnvelope('signer returned an invalid deposit wallet signature', venue);
  }
  let recovered: string;
  try {
    recovered = verifyTypedData(
      domain as TypedDataDomain,
      ETHERS_TYPED_DATA_SIGN_TYPES,
      typedDataSignMessage,
      innerSig,
    );
  } catch {
    throw refuseClobEnvelope('signer returned an unrecoverable deposit wallet signature', venue);
  }
  if (!sameAddress(recovered, ownerAddress)) {
    throw refuseClobEnvelope('deposit wallet signature does not recover to the order owner', venue);
  }
  const orderObj = {
    salt: String(message.salt),
    maker: String(message.maker),
    signer: String(message.signer),
    tokenId: String(message.tokenId),
    makerAmount: String(message.makerAmount),
    takerAmount: String(message.takerAmount),
    side: String(message.side),
    signatureType: String(message.signatureType),
    timestamp: String(message.timestamp),
    metadata: String(message.metadata),
    builder: String(message.builder),
  };
  const suffix = polymarketDepositWalletSignatureSuffix(orderObj, {
    name: String(domain.name),
    version: String(domain.version),
    chainId: Number(domain.chainId),
    verifyingContract: String(domain.verifyingContract),
  });
  return { signature: innerSig + suffix.slice(2) };
}

async function signPolymarketTypedDataSignClobOrder(
  payload: Record<string, unknown>,
  domain: Record<string, unknown>,
  types: Record<string, readonly ClobTypedDataField[]>,
  message: Record<string, unknown>,
  intent: ClobSigningIntent,
  signer: ClobTypedDataSigner,
): Promise<ClobOrderSignature> {
  const venue = intent.venue;
  if (!types.Order) {
    throw refuseClobEnvelope('TypedDataSign payload must include the Order type', venue);
  }
  const typedDataSignFields = types.TypedDataSign;
  if (!typedDataSignFields) {
    throw refuseClobEnvelope('TypedDataSign payload must include the TypedDataSign type', venue);
  }
  const expectedEncoded = encodeType(
    'TypedDataSign',
    POLYMARKET_TYPED_DATA_SIGN_TYPES.TypedDataSign.map((f) => ({ ...f })),
  );
  const actualEncoded = encodeType('TypedDataSign', typedDataSignFields);
  if (actualEncoded !== expectedEncoded) {
    throw refuseClobEnvelope(
      `TypedDataSign struct does not match the pinned deposit wallet envelope`,
      venue,
    );
  }
  const contents = clobRecord(message.contents as unknown, 'message.contents');
  if (String(contents.signatureType) !== '3') {
    throw refuseClobEnvelope(
      'TypedDataSign is only valid for signatureType 3 deposit wallet orders',
      venue,
    );
  }
  assertPolymarketOrderEnvelope(domain, { ...types, Order: types.Order }, contents, intent);
  if (!sameAddress(contents.maker, contents.signer)) {
    throw refuseClobEnvelope('deposit wallet order maker must equal signer', venue);
  }
  if (message.name !== 'DepositWallet' || message.version !== '1') {
    throw refuseClobEnvelope('TypedDataSign wallet name/version must be DepositWallet/1', venue);
  }
  if (wireInteger(message.chainId) !== POLYMARKET_CHAIN_ID) {
    throw refuseClobEnvelope('TypedDataSign chainId must be 137', venue);
  }
  if (!sameAddress(message.verifyingContract, contents.maker)) {
    throw refuseClobEnvelope('TypedDataSign verifyingContract must equal contents.maker', venue);
  }
  if (message.salt !== ZERO_BYTES32) {
    throw refuseClobEnvelope('TypedDataSign salt must be zero', venue);
  }
  if (sameAddress(intent.owner, contents.maker)) {
    throw refuseClobEnvelope(
      'EOA signer must differ from the deposit wallet (contents.maker)',
      venue,
    );
  }
  if (typeof intent.funder !== 'string' || !EVM_ADDRESS.test(intent.funder)) {
    throw refuseClobEnvelope(
      'deposit wallet signing requires the caller-declared funder address',
      venue,
    );
  }
  if (sameAddress(intent.funder, intent.owner)) {
    throw refuseClobEnvelope('deposit wallet funder must differ from the signing account', venue);
  }
  if (!sameAddress(contents.maker, intent.funder)) {
    throw refuseClobEnvelope(
      'deposit wallet order maker does not match the caller-declared funder',
      venue,
    );
  }
  const innerSig = await signer.signTypedData({
    domain,
    types,
    primaryType: 'TypedDataSign',
    message,
  });
  if (!isEcdsaSignature(innerSig)) {
    throw refuseClobEnvelope('signer returned an invalid deposit wallet signature', venue);
  }
  let recovered: string;
  try {
    recovered = verifyTypedData(
      domain as TypedDataDomain,
      ETHERS_TYPED_DATA_SIGN_TYPES,
      message as Record<string, unknown>,
      innerSig,
    );
  } catch {
    throw refuseClobEnvelope('signer returned an unrecoverable deposit wallet signature', venue);
  }
  if (!sameAddress(recovered, intent.owner)) {
    throw refuseClobEnvelope(
      'deposit wallet signature does not recover to the signing account',
      venue,
    );
  }
  const orderObj = {
    salt: String(contents.salt),
    maker: String(contents.maker),
    signer: String(contents.signer),
    tokenId: String(contents.tokenId),
    makerAmount: String(contents.makerAmount),
    takerAmount: String(contents.takerAmount),
    side: String(contents.side),
    signatureType: String(contents.signatureType),
    timestamp: String(contents.timestamp),
    metadata: String(contents.metadata),
    builder: String(contents.builder),
  };
  const suffix = polymarketDepositWalletSignatureSuffix(orderObj, {
    name: String(domain.name),
    version: String(domain.version),
    chainId: Number(domain.chainId),
    verifyingContract: String(domain.verifyingContract),
  });
  return { signature: innerSig + suffix.slice(2) };
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new Error(`hyperliquid unsigned payload is missing ${label}`);
}

function agentTypes(value: unknown): TypedDataField[] {
  if (!Array.isArray(value)) throw new Error('hyperliquid unsigned typedData.Agent is required');
  return value as TypedDataField[];
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const FUNDING_TOKEN = /^USDC:0x(?:[0-9a-f]{2})+$/;
const FUNDING_AMOUNT = /^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const L1_DOMAIN = {
  name: 'Exchange',
  version: '1',
  chainId: 1337,
  verifyingContract: ZERO_ADDRESS,
} as const;
const L1_AGENT_TYPES: TypedDataField[] = [
  { name: 'source', type: 'string' },
  { name: 'connectionId', type: 'bytes32' },
];
/** The ONLY L1 actions this signer will put a signature on. A fund-moving action —
 *  'withdraw3', 'usdClassTransfer', 'approveAgent' — is refused here, client-side, so a
 *  compromised execution service cannot turn the local key into a withdrawal signer. The
 *  execution route's artifact bounds enforce the same four values server-side; this mirrors
 *  them rather than trusting them, which is the whole point of signing client-side. */
const L1_ALLOWED_ACTIONS: readonly string[] = ['order', 'cancel', 'cancelByCloid', 'modify'];

function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const expected = [...allowed].sort();
  if (!sameJson(actual, expected)) throw new Error(`hyperliquid ${label} has unexpected fields`);
}

function wireInteger(value: unknown): number {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : NaN;
}

function positiveWireNumber(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d+(?:\.\d+)?$/.test(value) &&
    Number.isFinite(Number(value)) &&
    Number(value) > 0
  );
}

function canonicalOrderType(value: unknown): Record<string, unknown> {
  const type = record(value, 'order t');
  const hasLimit = type.limit !== undefined;
  const hasTrigger = type.trigger !== undefined;
  if (hasLimit === hasTrigger) {
    throw new Error('hyperliquid order t must be exactly one of limit or trigger');
  }
  if (hasLimit) {
    exactKeys(type, ['limit'], 'order t');
    const limit = record(type.limit, 'limit t');
    exactKeys(limit, ['tif'], 'limit t');
    const tif = limit.tif;
    if (tif !== 'Alo' && tif !== 'Ioc' && tif !== 'Gtc') {
      throw new Error('hyperliquid limit tif must be Alo, Ioc, or Gtc');
    }
    return { limit: { tif } };
  }
  exactKeys(type, ['trigger'], 'order t');
  const trigger = record(type.trigger, 'trigger t');
  exactKeys(trigger, ['isMarket', 'triggerPx', 'tpsl'], 'trigger t');
  if (typeof trigger.isMarket !== 'boolean') {
    throw new Error('hyperliquid trigger isMarket must be boolean');
  }
  const triggerPx = trigger.triggerPx;
  if (!positiveWireNumber(triggerPx)) {
    throw new Error('hyperliquid triggerPx must be a positive wire number');
  }
  if (trigger.tpsl !== 'tp' && trigger.tpsl !== 'sl') {
    throw new Error('hyperliquid trigger tpsl must be tp or sl');
  }
  return { trigger: { isMarket: trigger.isMarket, triggerPx, tpsl: trigger.tpsl } };
}

function canonicalOrder(value: unknown): Record<string, unknown> {
  const order = record(value, 'order');
  exactKeys(
    order,
    order.c == null ? ['a', 'b', 'p', 's', 'r', 't'] : ['a', 'b', 'p', 's', 'r', 't', 'c'],
    'order',
  );
  const asset = wireInteger(order.a);
  if (!Number.isSafeInteger(asset) || asset < 0) {
    throw new Error('hyperliquid asset id must be a non-negative integer');
  }
  if (typeof order.b !== 'boolean' || typeof order.r !== 'boolean') {
    throw new Error('hyperliquid order side and reduceOnly must be boolean');
  }
  if (order.c != null && (typeof order.c !== 'string' || !/^0x[0-9a-fA-F]{32}$/.test(order.c))) {
    throw new Error('invalid client order id');
  }
  const price = order.p;
  const size = order.s;
  if (!positiveWireNumber(price)) {
    throw new Error('hyperliquid price must be a positive wire number');
  }
  if (!positiveWireNumber(size)) {
    throw new Error('hyperliquid size must be a positive wire number');
  }
  return {
    a: asset,
    b: order.b,
    p: price,
    s: size,
    r: order.r,
    t: canonicalOrderType(order.t),
    ...(order.c == null ? {} : { c: String(order.c) }),
  };
}

function canonicalL1Action(value: unknown): Record<string, unknown> {
  const action = record(value, 'action');
  const type = action.type;
  if (typeof type !== 'string' || !L1_ALLOWED_ACTIONS.includes(type)) {
    throw new Error(
      `hyperliquid action '${String(type)}' is not a signable order lifecycle action ` +
        `(${L1_ALLOWED_ACTIONS.join(', ')})`,
    );
  }
  if (type === 'order') {
    exactKeys(action, ['type', 'orders', 'grouping'], 'order action');
    if (action.grouping !== 'na' || !Array.isArray(action.orders) || action.orders.length === 0) {
      throw new Error('hyperliquid order action is malformed');
    }
    return { type, orders: Array.from(action.orders, canonicalOrder), grouping: 'na' };
  }
  if (type === 'cancel') {
    exactKeys(action, ['type', 'cancels'], 'cancel action');
    if (!Array.isArray(action.cancels) || action.cancels.length === 0) {
      throw new Error('hyperliquid cancel action requires cancels');
    }
    return {
      type,
      cancels: Array.from(action.cancels, (value) => {
        const cancel = record(value, 'cancel');
        exactKeys(cancel, ['a', 'o'], 'cancel');
        const asset = wireInteger(cancel.a);
        const orderId = wireInteger(cancel.o);
        if (
          !Number.isSafeInteger(asset) ||
          asset < 0 ||
          !Number.isSafeInteger(orderId) ||
          orderId <= 0
        ) {
          throw new Error('hyperliquid cancel is malformed');
        }
        return { a: asset, o: orderId };
      }),
    };
  }
  if (type === 'cancelByCloid') {
    exactKeys(action, ['type', 'cancels'], 'cancelByCloid action');
    if (!Array.isArray(action.cancels) || action.cancels.length === 0) {
      throw new Error('hyperliquid cancelByCloid action requires cancels');
    }
    return {
      type,
      cancels: Array.from(action.cancels, (value) => {
        const cancel = record(value, 'cancelByCloid');
        exactKeys(cancel, ['asset', 'cloid'], 'cancelByCloid');
        const asset = wireInteger(cancel.asset);
        if (
          !Number.isSafeInteger(asset) ||
          asset < 0 ||
          typeof cancel.cloid !== 'string' ||
          !/^0x[0-9a-fA-F]{32}$/.test(cancel.cloid)
        ) {
          throw new Error('hyperliquid cancelByCloid is malformed');
        }
        return { asset, cloid: String(cancel.cloid) };
      }),
    };
  }
  exactKeys(action, ['type', 'oid', 'order'], 'modify action');
  const orderId = wireInteger(action.oid);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    throw new Error('hyperliquid modify order id must be a safe positive integer');
  }
  return { type, oid: orderId, order: canonicalOrder(action.order) };
}

function addressBytes(value: unknown): Uint8Array {
  if (typeof value !== 'string' || !EVM_ADDRESS.test(value)) {
    throw new Error('hyperliquid vaultAddress must be an EVM address');
  }
  const pairs = value.slice(2).match(/.{2}/g);
  if (!pairs) throw new Error('hyperliquid vaultAddress must be an EVM address');
  return Uint8Array.from(pairs.map((byte) => Number.parseInt(byte, 16)));
}

function l1ActionHash(
  action: Record<string, unknown>,
  nonce: number,
  vaultAddress: unknown,
  expiresAfter: number | null,
): string {
  const vault =
    vaultAddress == null
      ? new Uint8Array([0])
      : concat([new Uint8Array([1]), addressBytes(vaultAddress)]);
  const expires =
    expiresAfter == null ? new Uint8Array() : concat([new Uint8Array([0]), u64Bytes(expiresAfter)]);
  return keccak256(concat([encode(action), u64Bytes(nonce), vault, expires]));
}

/** Rebuild Hyperliquid's phantom-agent payload from the visible action before signing. */
function assertL1Envelope(args: {
  domain: TypedDataDomain;
  types: Record<string, unknown>;
  message: Record<string, unknown>;
  action: unknown;
  nonce: number;
  chain: unknown;
  vaultAddress: unknown;
  expiresAfter: number | null;
}): { action: Record<string, unknown>; message: { source: 'a' | 'b'; connectionId: string } } {
  if (!sameJson(args.domain, L1_DOMAIN)) {
    throw new Error(
      "hyperliquid unsigned typedData.domain is not the L1 'Exchange' domain (chainId 1337, zero verifyingContract)",
    );
  }
  if (!sameJson(agentTypes(args.types.Agent), L1_AGENT_TYPES)) {
    throw new Error('hyperliquid unsigned typedData.Agent does not match the canonical L1 type');
  }
  exactKeys(args.message, ['source', 'connectionId'], 'typedData.message');
  if (args.chain !== 'Mainnet' && args.chain !== 'Testnet') {
    throw new Error('hyperliquid unsigned chain must be Mainnet or Testnet');
  }
  const source = args.chain === 'Mainnet' ? 'a' : 'b';
  if (args.message.source !== source) {
    throw new Error('hyperliquid typedData source does not match the declared chain');
  }
  const action = canonicalL1Action(args.action);
  const connectionId = l1ActionHash(action, args.nonce, args.vaultAddress, args.expiresAfter);
  if (
    typeof args.message.connectionId !== 'string' ||
    args.message.connectionId.toLowerCase() !== connectionId.toLowerCase()
  ) {
    throw new Error('hyperliquid typedData connectionId does not match the visible action');
  }
  return { action, message: { source, connectionId } };
}

function invalidFundingStep(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'INVALID_HYPERLIQUID_FUNDING_STEP',
    message,
    retryable: false,
    exchange: 'hyperliquid',
  });
}

function canonicalJson(value: unknown): string {
  const normalize = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(normalize);
    if (!entry || typeof entry !== 'object') return entry;
    const source = entry as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(source)
        .sort()
        .map((key) => [key, normalize(source[key])]),
    );
  };
  return JSON.stringify(normalize(value));
}

/** Stable digest for confirming one persisted execution before any local signature exists. */
export function executionArtifactDigest(execution: ExecutionDTO): string {
  // Response-only warnings/fills are not persisted. Hash the durable build contract so a
  // preview and a later GET produce the same digest while covering every signable field.
  const durable = {
    executionId: execution.executionId,
    venue: execution.venue,
    intent: execution.intent,
    status: execution.status,
    unsigned: execution.unsigned,
    notionalUsd: execution.notionalUsd,
    feeEstimate: execution.feeEstimate,
    error: execution.error,
    ...(execution.collateral ? { collateral: execution.collateral } : {}),
  };
  return keccak256(toUtf8Bytes(canonicalJson(durable)));
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function positiveFundingAmount(value: unknown): value is string {
  if (typeof value !== 'string' || !FUNDING_AMOUNT.test(value)) return false;
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 && amount <= 1_000_000_000_000;
}

function canonicalFundingStep(
  step: HyperliquidFundingStep,
  fundingOwner: string,
): {
  sendAsset: HyperliquidSendAssetAction;
  agentSendAsset: HyperliquidAgentSendAssetAction;
} {
  if (!step || typeof step !== 'object') {
    throw invalidFundingStep('Hyperliquid funding step is missing');
  }
  if (
    step.index !== 1 ||
    step.id !== 'transfer_spot_usdc_to_named_dex' ||
    step.kind !== 'hyperliquid_transfer' ||
    typeof step.description !== 'string' ||
    !step.description
  ) {
    throw invalidFundingStep('Hyperliquid funding step metadata is invalid');
  }
  const raw = step.action as HyperliquidSendAssetAction;
  assertHyperliquidFundingTransferEnabled(raw);
  if (
    !raw ||
    raw.type !== 'sendAsset' ||
    raw.hyperliquidChain !== 'Mainnet' ||
    raw.signatureChainId !== '0xa4b1' ||
    typeof raw.destination !== 'string' ||
    raw.destination.toLowerCase() !== fundingOwner ||
    raw.sourceDex !== 'spot' ||
    !raw.destinationDex ||
    raw.destinationDex.trim() !== raw.destinationDex ||
    !FUNDING_TOKEN.test(raw.token) ||
    !positiveFundingAmount(raw.amount) ||
    raw.fromSubAccount !== '' ||
    !Number.isSafeInteger(raw.nonce) ||
    raw.nonce <= 0 ||
    step.nonce !== raw.nonce
  ) {
    throw invalidFundingStep('Hyperliquid sendAsset step does not match the safe funding route');
  }

  let expected;
  try {
    expected = buildSendAsset({
      hyperliquidChain: raw.hyperliquidChain,
      signatureChainId: raw.signatureChainId,
      destination: raw.destination,
      sourceDex: raw.sourceDex,
      destinationDex: raw.destinationDex,
      token: raw.token,
      amount: raw.amount,
      fromSubAccount: raw.fromSubAccount,
      nonce: raw.nonce,
    });
  } catch {
    throw invalidFundingStep('Hyperliquid sendAsset step is malformed');
  }
  if (!sameJson(raw, expected.action) || !sameJson(step.typedData, expected.typedData)) {
    throw invalidFundingStep('Hyperliquid sendAsset action and signing envelope disagree');
  }

  const alternative = step.agentAlternative;
  const agentSendAsset: HyperliquidAgentSendAssetAction = {
    type: 'agentSendAsset',
    destination: expected.action.destination,
    sourceDex: expected.action.sourceDex,
    destinationDex: expected.action.destinationDex,
    token: expected.action.token,
    amount: expected.action.amount,
    fromSubAccount: expected.action.fromSubAccount,
    nonce: expected.action.nonce,
  };
  if (
    !alternative ||
    alternative.signableByApprovedAgent !== true ||
    alternative.nonce !== expected.nonce ||
    !sameJson(alternative.action, agentSendAsset) ||
    alternative.action.destination.toLowerCase() !== fundingOwner
  ) {
    throw invalidFundingStep('Hyperliquid agentSendAsset alternative is invalid');
  }
  return { sendAsset: expected.action, agentSendAsset };
}

function u64Bytes(value: number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value));
  return bytes;
}

function agentFundingTypedData(action: HyperliquidAgentSendAssetAction, nonce: number) {
  // Canonical reconstruction above fixes msgpack key order before computing the L1 action hash.
  const connectionId = keccak256(concat([encode(action), u64Bytes(nonce), new Uint8Array([0])]));
  return {
    domain: L1_DOMAIN,
    types: { Agent: L1_AGENT_TYPES },
    message: { source: 'a', connectionId },
  } as const;
}

function splitSignature(signature: Signature): HyperliquidSignature {
  return {
    r: signature.r as `0x${string}`,
    s: signature.s as `0x${string}`,
    v: signature.v as 27 | 28,
  };
}

/** Narrow an opaque execution signer to the SDK's Hyperliquid funding-capable signer. */
export function isHyperliquidSigner(signer: ExecSigner): signer is HyperliquidSigner {
  const candidate = signer as Partial<HyperliquidSigner>;
  return (
    typeof signer === 'function' &&
    typeof candidate.owner === 'string' &&
    typeof candidate.fundingOwner === 'string' &&
    typeof candidate.signFundingTransfer === 'function'
  );
}

/**
 * Build an ExecSigner for Hyperliquid unsigned artifacts. Pass `agentFor` with a generated key
 * after `approveAgent`; omit it only for a master key. The private key stays in-process.
 *
 * The convenience order path validates first-party HIP-4 spot collateral and performs no transfer.
 * `signFundingTransfer` refuses every transfer until a destination and deployer are venue-verified.
 */
export function makeHyperliquidSigner(
  options: HyperliquidPrivateKeySignerOptions,
): HyperliquidSigner {
  let wallet: Wallet;
  try {
    const key = options.privateKey;
    if (typeof key !== 'string' || !/^(?:0x)?[0-9a-fA-F]{64}$/.test(key)) {
      throw new Error('invalid key format');
    }
    wallet = new Wallet(key);
  } catch {
    throw new ValidationError({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'privateKey must be a valid EVM private key',
      retryable: false,
      exchange: 'hyperliquid',
    });
  }
  const owner = wallet.address.toLowerCase();
  if (
    options.agentFor !== undefined &&
    (typeof options.agentFor !== 'string' || !EVM_ADDRESS.test(options.agentFor))
  ) {
    throw new ValidationError({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'agentFor must be a 0x-prefixed EVM address',
      retryable: false,
      exchange: 'hyperliquid',
    });
  }
  if (
    options.vaultAddress !== undefined &&
    (typeof options.vaultAddress !== 'string' || !EVM_ADDRESS.test(options.vaultAddress))
  ) {
    throw new ValidationError({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'vaultAddress must be a 0x-prefixed EVM address',
      retryable: false,
      exchange: 'hyperliquid',
    });
  }
  const fundingOwner = options.agentFor?.toLowerCase() ?? owner;
  const isAgent = options.agentFor !== undefined;
  const declaredVault = options.vaultAddress?.toLowerCase() ?? null;

  const signTypedData: ClobTypedDataSigner['signTypedData'] = async ({
    domain,
    types,
    message,
  }) => {
    const { EIP712Domain: _domain, ...signingTypes } = types;
    return wallet.signTypedData(
      domain as TypedDataDomain,
      signingTypes as Record<string, TypedDataField[]>,
      message,
    );
  };

  const signFundingTransfer = async (
    step: HyperliquidFundingStep,
  ): Promise<SubmitHyperliquidTransferParams> => {
    // The shared deployment gate refuses before reconstruction or signing today.
    const actions = canonicalFundingStep(step, fundingOwner);
    if (isAgent) {
      const typedData = agentFundingTypedData(actions.agentSendAsset, step.nonce);
      const signature = Signature.from(
        await wallet.signTypedData(typedData.domain, typedData.types, typedData.message),
      );
      const recovered = verifyTypedData(
        typedData.domain,
        typedData.types,
        typedData.message,
        signature,
      ).toLowerCase();
      if (recovered !== owner) {
        throw invalidFundingStep('Hyperliquid agent funding signature could not be verified');
      }
      return {
        action: actions.agentSendAsset,
        nonce: step.nonce,
        signature: splitSignature(signature),
      };
    }

    const built = buildSendAsset({
      hyperliquidChain: actions.sendAsset.hyperliquidChain,
      signatureChainId: actions.sendAsset.signatureChainId,
      destination: actions.sendAsset.destination,
      sourceDex: actions.sendAsset.sourceDex,
      destinationDex: actions.sendAsset.destinationDex,
      token: actions.sendAsset.token,
      amount: actions.sendAsset.amount,
      fromSubAccount: actions.sendAsset.fromSubAccount,
      nonce: actions.sendAsset.nonce,
    });
    const { EIP712Domain: _domain, ...types } = built.typedData.types;
    const signature = Signature.from(
      await wallet.signTypedData(built.typedData.domain, types, built.typedData.message),
    );
    const recovered = verifyTypedData(
      built.typedData.domain,
      types,
      built.typedData.message,
      signature,
    ).toLowerCase();
    if (recovered !== fundingOwner) {
      throw invalidFundingStep('Hyperliquid master funding signature could not be verified');
    }
    return { action: built.action, nonce: built.nonce, signature: splitSignature(signature) };
  };

  const signer = async (unsigned: unknown): Promise<HyperliquidSignedArtifact> => {
    const payload = record(unsigned, 'root object');
    if (payload.venue !== 'hyperliquid') {
      throw new Error('makeHyperliquidSigner can only sign hyperliquid unsigned payloads');
    }
    if (typeof payload.owner !== 'string' || !EVM_ADDRESS.test(payload.owner)) {
      throw new Error('hyperliquid unsigned payload requires a valid owner');
    }
    const declaredOwner = payload.owner.toLowerCase();
    if (declaredOwner !== owner) {
      throw new Error('hyperliquid unsigned owner does not match this private key');
    }
    const typedData = record(payload.typedData, 'typedData');
    const domain = record(typedData.domain, 'typedData.domain') as TypedDataDomain;
    const types = record(typedData.types, 'typedData.types');
    const message = record(typedData.message, 'typedData.message');
    const nonce = wireInteger(payload.nonce);
    if (!Number.isSafeInteger(nonce) || nonce <= 0) {
      throw new Error('hyperliquid unsigned nonce must be a safe positive integer');
    }
    const expiresAfter = payload.expiresAfter == null ? null : wireInteger(payload.expiresAfter);
    if (expiresAfter !== null && (!Number.isSafeInteger(expiresAfter) || expiresAfter <= 0)) {
      throw new Error('hyperliquid unsigned expiresAfter must be a safe positive integer');
    }
    // A server-chosen vault routes the order's value, so it must be pinned to what the CALLER
    // declared. Null stays allowed: it means the order rests on the owner's own account.
    if (
      payload.vaultAddress != null &&
      (declaredVault === null ||
        typeof payload.vaultAddress !== 'string' ||
        payload.vaultAddress.toLowerCase() !== declaredVault)
    ) {
      throw new Error('hyperliquid unsigned vaultAddress does not match the caller intent');
    }
    const checked = assertL1Envelope({
      domain,
      types,
      message,
      action: payload.action,
      nonce,
      chain: payload.chain,
      vaultAddress: payload.vaultAddress,
      expiresAfter,
    });
    const signature = Signature.from(
      await wallet.signTypedData(domain, { Agent: [...L1_AGENT_TYPES] }, checked.message),
    );
    return {
      action: checked.action,
      nonce,
      signature: { r: signature.r, s: signature.s, v: signature.v },
      owner,
    };
  };
  return Object.assign(signer, {
    owner,
    fundingOwner,
    isAgent,
    signFundingTransfer,
    signTypedData,
  });
}
