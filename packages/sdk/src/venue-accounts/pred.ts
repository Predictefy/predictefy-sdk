// PRED Safe enablement helper. The venue asks for a raw secp256k1 signature over a returned Safe
// transaction hash, so this module independently rebuilds the exact Safe EIP-712 digest first.
import {
  getAddress,
  getBytes,
  hexlify,
  Interface,
  isHexString,
  toBigInt,
  TypedDataEncoder,
  Wallet,
} from 'ethers';
import { ValidationError } from '../errors.js';

export const PRED_BASE_CHAIN_ID = 8453;
export const PRED_BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const PRED_BASE_EXCHANGES: readonly string[] = [
  '0x1938Af63B717B80ea62ccB4CCBf799F8a28dEFB0',
  '0x90B036c618196634200F0323c420C50CdBBCf07C',
  '0x03C6c6fbdc0c719Dc878fCe24deBaBC31B2B4a27',
];
export const PRED_BASE_MULTISEND_CALL_ONLY_CONTRACTS: readonly string[] = [
  '0x998739BFdAAdde7C933B942a68053933098f9EDa',
  '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D',
  '0x9641d764fc13c8B624c04430C7356C1C7C8102e2',
];
export const PRED_SAFE_TX_TYPE =
  'SafeTx(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 nonce)';
export const PRED_SAFE_TX_TYPEHASH =
  '0xbb8310d486368db6bd6f849402fdd73ad53d316b5a4b2644ad6efe0f941286d8';
export const PRED_SAFE_TX_TYPES = {
  SafeTx: [
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'data', type: 'bytes' },
    { name: 'operation', type: 'uint8' },
    { name: 'safeTxGas', type: 'uint256' },
    { name: 'baseGas', type: 'uint256' },
    { name: 'gasPrice', type: 'uint256' },
    { name: 'gasToken', type: 'address' },
    { name: 'refundReceiver', type: 'address' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

type PredSafeUint = string | number | bigint;

/** Exact fields returned by PRED's Safe-enablement transaction builder. */
export interface PredSafeEnablementTransaction {
  approvalAmount?: PredSafeUint;
  baseGas: PredSafeUint;
  chainId: PredSafeUint;
  /** Optional explicit CTF (ERC-1155) contract declared for MultiSend setApprovalForAll. */
  ctfAddress?: string;
  data: string;
  gasPrice: PredSafeUint;
  gasToken: string;
  nonce: PredSafeUint;
  operation: number;
  refundReceiver: string;
  safeAddress: string;
  safeTxGas: PredSafeUint;
  spenderAddress?: string;
  to: string;
  tokenAddress?: string;
  /** Optional explicit multi-token approval targets declared for a MultiSend batch. */
  tokenAddresses?: readonly string[];
  transactionHash: string;
  value: PredSafeUint;
}

/** Optional caller-supplied allowlists for verified Base MultiSendCallOnly enablement batches. */
export interface PredSafeSigningOptions {
  /** Additional verified Base token or CTF contracts permitted as MultiSend inner targets. */
  allowedContracts?: readonly string[];
  /** Additional verified Base spender or exchange contracts permitted in MultiSend approvals. */
  allowedSpenders?: readonly string[];
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const APPROVE_SELECTOR = '0x095ea7b3';
const SET_APPROVAL_FOR_ALL_SELECTOR = '0xa22cb465';
const MULTISEND_SELECTOR = '0x8d80ff0a';
const MULTISEND_HEADER_BYTES = 1 + 20 + 32 + 32;
const APPROVE = new Interface(['function approve(address spender,uint256 amount)']);
const SET_APPROVAL_FOR_ALL = new Interface([
  'function setApprovalForAll(address operator,bool approved)',
]);
const MULTISEND = new Interface(['function multiSend(bytes transactions)']);
const MULTISEND_CONTRACTS = new Set(PRED_BASE_MULTISEND_CALL_ONLY_CONTRACTS);

function invalid(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message,
    retryable: false,
    exchange: 'pred',
  });
}

function address(value: unknown, field: string): string {
  if (typeof value !== 'string') throw invalid(`${field} must be an EVM address`);
  try {
    return getAddress(value);
  } catch {
    throw invalid(`${field} must be an EVM address`);
  }
}

function nonZeroAddress(value: unknown, field: string): string {
  const parsed = address(value, field);
  if (parsed === ZERO_ADDRESS) {
    throw invalid(`${field} must not be the zero address`);
  }
  return parsed;
}

function buildAllowlist(
  defaults: readonly string[],
  extra: readonly string[] | undefined,
  field: string,
): Set<string> {
  const allowed = new Set<string>(defaults);
  if (extra === undefined) return allowed;
  if (!Array.isArray(extra)) {
    throw invalid(`${field} must be an array of EVM addresses`);
  }
  for (let i = 0; i < extra.length; i += 1) {
    if (!(i in extra)) {
      throw invalid(`${field} must not contain sparse holes`);
    }
    allowed.add(nonZeroAddress(extra[i], field));
  }
  return allowed;
}

function uint(value: unknown, field: string): bigint {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) {
    throw invalid(`${field} must be a non-negative safe integer or uint string`);
  }
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    throw invalid(`${field} must be a uint value`);
  }
  try {
    const parsed = BigInt(value);
    if (parsed < 0n) throw new Error('negative');
    return parsed;
  } catch {
    throw invalid(`${field} must be a uint value`);
  }
}

function bytes(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isHexString(value)) {
    throw invalid(`${field} must be a byte-aligned hex string`);
  }
  return value;
}

function bytes32(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isHexString(value, 32)) {
    throw invalid(`${field} must be a 32-byte hex string`);
  }
  return value;
}

function decodeStrictApprove(data: string): { spender: string; amount: bigint } {
  if (data.length < 10 || data.slice(0, 10).toLowerCase() !== APPROVE_SELECTOR) {
    throw invalid('PRED approval calldata must call approve(address,uint256)');
  }
  try {
    const decoded = APPROVE.decodeFunctionData('approve', data);
    const spender = address(decoded[0], 'approve.spender');
    const amount = uint(decoded[1], 'approve.amount');
    if (
      APPROVE.encodeFunctionData('approve', [spender, amount]).toLowerCase() !== data.toLowerCase()
    ) {
      throw invalid('PRED approve calldata has non-canonical encoding or trailing bytes');
    }
    return { spender, amount };
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw invalid('PRED approval fields do not match the hashed approve calldata');
  }
}

function decodeStrictSetApprovalForAll(data: string): { operator: string; approved: boolean } {
  if (data.length < 10 || data.slice(0, 10).toLowerCase() !== SET_APPROVAL_FOR_ALL_SELECTOR) {
    throw invalid('PRED approval calldata must call setApprovalForAll(address,bool)');
  }
  try {
    const decoded = SET_APPROVAL_FOR_ALL.decodeFunctionData('setApprovalForAll', data);
    const operator = address(decoded[0], 'setApprovalForAll.operator');
    const approved = decoded[1];
    if (typeof approved !== 'boolean') {
      throw invalid('PRED setApprovalForAll approved flag must be boolean');
    }
    if (
      SET_APPROVAL_FOR_ALL.encodeFunctionData('setApprovalForAll', [
        operator,
        approved,
      ]).toLowerCase() !== data.toLowerCase()
    ) {
      throw invalid('PRED setApprovalForAll calldata has non-canonical encoding or trailing bytes');
    }
    return { operator, approved };
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw invalid('PRED setApprovalForAll calldata is invalid');
  }
}

function verifyMultiSendCalldata(
  transaction: PredSafeEnablementTransaction,
  data: string,
  options?: PredSafeSigningOptions,
): void {
  const allowedContracts = buildAllowlist(
    [PRED_BASE_USDC],
    options?.allowedContracts,
    'allowedContracts',
  );
  const allowedSpenders = buildAllowlist(
    PRED_BASE_EXCHANGES,
    options?.allowedSpenders,
    'allowedSpenders',
  );
  const displayedToken =
    transaction.tokenAddress !== undefined
      ? nonZeroAddress(transaction.tokenAddress, 'tokenAddress')
      : undefined;
  if (displayedToken !== undefined && !allowedContracts.has(displayedToken)) {
    throw invalid('PRED MultiSend tokenAddress is not a verified PRED token or CTF contract');
  }
  const displayedCtf =
    transaction.ctfAddress !== undefined
      ? nonZeroAddress(transaction.ctfAddress, 'ctfAddress')
      : undefined;
  if (displayedCtf !== undefined && !allowedContracts.has(displayedCtf)) {
    throw invalid('PRED MultiSend ctfAddress is not a verified PRED token or CTF contract');
  }
  let declaredTargets: Set<string> | undefined;
  if (transaction.tokenAddresses !== undefined) {
    if (!Array.isArray(transaction.tokenAddresses) || transaction.tokenAddresses.length === 0) {
      throw invalid('PRED MultiSend tokenAddresses must be a non-empty array of EVM addresses');
    }
    declaredTargets = new Set<string>();
    for (let i = 0; i < transaction.tokenAddresses.length; i += 1) {
      if (!(i in transaction.tokenAddresses)) {
        throw invalid('PRED MultiSend tokenAddresses must not contain sparse holes');
      }
      const declared = nonZeroAddress(transaction.tokenAddresses[i], 'tokenAddresses');
      if (!allowedContracts.has(declared)) {
        throw invalid(`PRED MultiSend declared target ${declared} is not a verified PRED contract`);
      }
      declaredTargets.add(declared);
    }
    if (displayedToken !== undefined && !declaredTargets.has(displayedToken)) {
      throw invalid('PRED MultiSend tokenAddress must be included in tokenAddresses');
    }
    if (displayedCtf !== undefined && !declaredTargets.has(displayedCtf)) {
      throw invalid('PRED MultiSend ctfAddress must be included in tokenAddresses');
    }
  }
  const hasDeclaredTargets =
    displayedToken !== undefined || displayedCtf !== undefined || declaredTargets !== undefined;
  const declaredApproveTargets = hasDeclaredTargets
    ? displayedToken !== undefined
      ? new Set<string>([displayedToken])
      : (declaredTargets ?? new Set<string>())
    : undefined;
  const declaredSetApprovalTargets = hasDeclaredTargets
    ? displayedCtf !== undefined
      ? new Set<string>([displayedCtf])
      : (declaredTargets ??
        (displayedToken !== undefined ? new Set<string>([displayedToken]) : new Set<string>()))
    : undefined;
  const displayedSpender =
    transaction.spenderAddress !== undefined
      ? nonZeroAddress(transaction.spenderAddress, 'spenderAddress')
      : undefined;
  if (displayedSpender !== undefined && !allowedSpenders.has(displayedSpender)) {
    throw invalid('PRED MultiSend spenderAddress is not a verified PRED spender');
  }
  const expectedAmount =
    transaction.approvalAmount !== undefined
      ? uint(transaction.approvalAmount, 'approvalAmount')
      : undefined;

  if (data.length < 10 || data.slice(0, 10).toLowerCase() !== MULTISEND_SELECTOR) {
    throw invalid('PRED MultiSend calldata must call multiSend(bytes)');
  }
  let packedHex: string;
  try {
    const decoded = MULTISEND.decodeFunctionData('multiSend', data);
    if (typeof decoded[0] !== 'string' || !isHexString(decoded[0])) {
      throw invalid('PRED MultiSend transactions payload must be byte-aligned hex');
    }
    packedHex = decoded[0];
    if (
      MULTISEND.encodeFunctionData('multiSend', [packedHex]).toLowerCase() !== data.toLowerCase()
    ) {
      throw invalid('PRED MultiSend calldata has non-canonical encoding or trailing bytes');
    }
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw invalid('PRED MultiSend calldata is invalid');
  }

  const packed = getBytes(packedHex);
  if (packed.length === 0) {
    throw invalid('PRED MultiSend must contain at least one inner transaction');
  }
  let offset = 0;
  let count = 0;
  while (offset < packed.length) {
    if (packed.length - offset < MULTISEND_HEADER_BYTES) {
      throw invalid('PRED MultiSend packed transaction is truncated or has trailing bytes');
    }
    const innerOperation = packed[offset]!;
    offset += 1;
    if (innerOperation !== 0) {
      throw invalid(
        'PRED MultiSend inner transaction operation must be CALL (0), never DELEGATECALL',
      );
    }
    const innerTo = getAddress(hexlify(packed.subarray(offset, offset + 20)));
    offset += 20;
    if (!allowedContracts.has(innerTo)) {
      throw invalid(`PRED MultiSend inner target ${innerTo} is not a verified PRED contract`);
    }
    const innerValue = toBigInt(packed.subarray(offset, offset + 32));
    offset += 32;
    if (innerValue !== 0n) {
      throw invalid('PRED MultiSend inner transaction value must be zero');
    }
    const dataLength = toBigInt(packed.subarray(offset, offset + 32));
    offset += 32;
    if (dataLength > BigInt(packed.length - offset)) {
      throw invalid('PRED MultiSend inner transaction calldata is truncated');
    }
    const innerLength = Number(dataLength);
    const innerData = hexlify(packed.subarray(offset, offset + innerLength));
    offset += innerLength;
    if (innerLength < 4) {
      throw invalid('PRED MultiSend inner transaction calldata is missing a function selector');
    }
    const selector = innerData.slice(0, 10).toLowerCase();
    if (selector === APPROVE_SELECTOR) {
      if (declaredApproveTargets !== undefined && !declaredApproveTargets.has(innerTo)) {
        throw invalid(
          `PRED MultiSend approve target ${innerTo} does not match declared tokenAddress`,
        );
      }
      const { spender, amount } = decodeStrictApprove(innerData);
      if (!allowedSpenders.has(spender)) {
        throw invalid(`PRED MultiSend approve spender ${spender} is not a verified PRED spender`);
      }
      if (displayedSpender !== undefined && spender !== displayedSpender) {
        throw invalid('PRED MultiSend approve spender does not match spenderAddress');
      }
      if (expectedAmount !== undefined && amount !== expectedAmount) {
        throw invalid('PRED MultiSend approve amount does not match approvalAmount');
      }
    } else if (selector === SET_APPROVAL_FOR_ALL_SELECTOR) {
      if (declaredSetApprovalTargets !== undefined && !declaredSetApprovalTargets.has(innerTo)) {
        throw invalid(
          `PRED MultiSend setApprovalForAll target ${innerTo} does not match declared approval targets`,
        );
      }
      const { operator, approved } = decodeStrictSetApprovalForAll(innerData);
      if (approved !== true) {
        throw invalid('PRED MultiSend setApprovalForAll must enable approval (approved=true)');
      }
      if (!allowedSpenders.has(operator)) {
        throw invalid(
          `PRED MultiSend setApprovalForAll operator ${operator} is not a verified PRED spender`,
        );
      }
      if (displayedSpender !== undefined && operator !== displayedSpender) {
        throw invalid('PRED MultiSend setApprovalForAll operator does not match spenderAddress');
      }
    } else {
      throw invalid(`PRED MultiSend inner calldata selector ${selector} is not allowed`);
    }
    count += 1;
  }
  if (count === 0) {
    throw invalid('PRED MultiSend must contain at least one inner transaction');
  }
}

interface NormalizedPredSafeTransaction {
  domain: { chainId: bigint; verifyingContract: string };
  message: {
    to: string;
    value: bigint;
    data: string;
    operation: number;
    safeTxGas: bigint;
    baseGas: bigint;
    gasPrice: bigint;
    gasToken: string;
    refundReceiver: string;
    nonce: bigint;
  };
}

function normalizeSafeTransaction(
  transaction: PredSafeEnablementTransaction,
  options?: PredSafeSigningOptions,
): NormalizedPredSafeTransaction {
  if (!transaction || typeof transaction !== 'object' || Array.isArray(transaction)) {
    throw invalid('PRED Safe transaction must be an object');
  }
  const chainId = uint(transaction.chainId, 'chainId');
  if (chainId !== BigInt(PRED_BASE_CHAIN_ID)) {
    throw invalid(`PRED Safe transaction chainId must be Base ${PRED_BASE_CHAIN_ID}`);
  }
  const safeAddress = address(transaction.safeAddress, 'safeAddress');
  const to = address(transaction.to, 'to');
  const value = uint(transaction.value, 'value');
  if (value !== 0n) throw invalid('PRED Safe approval value must be zero');
  // A nonzero gasPrice makes the Safe pay refundReceiver from its own balance when this executes.
  // The hash check cannot catch that, because the venue chooses both the fields and the hash.
  const gasPrice = uint(transaction.gasPrice, 'gasPrice');
  if (gasPrice !== 0n) throw invalid('PRED Safe approval gasPrice must be zero (no gas refund)');
  const data = bytes(transaction.data, 'data');

  if (transaction.operation === 0) {
    const tokenAddress = address(transaction.tokenAddress, 'tokenAddress');
    if (to !== tokenAddress) {
      throw invalid('PRED Safe transaction to must match tokenAddress');
    }
    const expectedSpender = address(transaction.spenderAddress, 'spenderAddress');
    const expectedAmount = uint(transaction.approvalAmount, 'approvalAmount');
    const { spender: calldataSpender, amount: calldataAmount } = decodeStrictApprove(data);
    if (calldataSpender !== expectedSpender || calldataAmount !== expectedAmount) {
      throw invalid('PRED approval fields do not match the hashed approve calldata');
    }
  } else if (transaction.operation === 1 && MULTISEND_CONTRACTS.has(to)) {
    verifyMultiSendCalldata(transaction, data, options);
  } else {
    throw invalid(
      'PRED Safe approval operation must be CALL (0), or DELEGATECALL (1) only to a verified Base MultiSendCallOnly contract',
    );
  }
  return {
    domain: { chainId, verifyingContract: safeAddress },
    message: {
      to,
      value,
      data,
      operation: transaction.operation,
      safeTxGas: uint(transaction.safeTxGas, 'safeTxGas'),
      baseGas: uint(transaction.baseGas, 'baseGas'),
      gasPrice,
      gasToken: address(transaction.gasToken, 'gasToken'),
      refundReceiver: address(transaction.refundReceiver, 'refundReceiver'),
      nonce: uint(transaction.nonce, 'nonce'),
    },
  };
}

/** Rebuild Safe.getTransactionHash semantics from the complete server-returned transaction. */
export function derivePredSafeTransactionHash(
  transaction: PredSafeEnablementTransaction,
  options?: PredSafeSigningOptions,
): string {
  const normalized = normalizeSafeTransaction(transaction, options);
  return TypedDataEncoder.hash(
    normalized.domain,
    { SafeTx: PRED_SAFE_TX_TYPES.SafeTx.map((field) => ({ ...field })) },
    normalized.message,
  );
}

/** Sign only after exact local hash equality. SigningKey.sign is raw digest signing: no EIP-191. */
export function signPredSafeTransaction(
  privateKey: string,
  transaction: PredSafeEnablementTransaction,
  options?: PredSafeSigningOptions,
): string {
  const derivedHash = derivePredSafeTransactionHash(transaction, options);
  const returnedHash = bytes32(transaction.transactionHash, 'transactionHash');
  if (derivedHash.toLowerCase() !== returnedHash.toLowerCase()) {
    throw invalid('PRED transactionHash does not match the locally derived Safe transaction hash');
  }
  if (typeof privateKey !== 'string' || privateKey.length === 0) {
    throw invalid('PRED privateKey is invalid');
  }
  let wallet: Wallet;
  try {
    wallet = new Wallet(privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`);
  } catch {
    throw invalid('PRED privateKey is invalid');
  }
  return wallet.signingKey.sign(derivedHash).serialized;
}
