// PRED Safe enablement helper. The venue asks for a raw secp256k1 signature over a returned Safe
// transaction hash, so this module independently rebuilds the exact Safe EIP-712 digest first.
import { getAddress, Interface, isHexString, TypedDataEncoder, Wallet } from 'ethers';
import { ValidationError } from '../errors.js';

export const PRED_BASE_CHAIN_ID = 8453;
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
  approvalAmount: PredSafeUint;
  baseGas: PredSafeUint;
  chainId: PredSafeUint;
  data: string;
  gasPrice: PredSafeUint;
  gasToken: string;
  nonce: PredSafeUint;
  operation: number;
  refundReceiver: string;
  safeAddress: string;
  safeTxGas: PredSafeUint;
  spenderAddress: string;
  to: string;
  tokenAddress: string;
  transactionHash: string;
  value: PredSafeUint;
}

const APPROVE = new Interface(['function approve(address spender,uint256 amount)']);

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
): NormalizedPredSafeTransaction {
  const chainId = uint(transaction.chainId, 'chainId');
  if (chainId !== BigInt(PRED_BASE_CHAIN_ID)) {
    throw invalid(`PRED Safe transaction chainId must be Base ${PRED_BASE_CHAIN_ID}`);
  }
  const safeAddress = address(transaction.safeAddress, 'safeAddress');
  const to = address(transaction.to, 'to');
  const tokenAddress = address(transaction.tokenAddress, 'tokenAddress');
  if (to !== tokenAddress) {
    throw invalid('PRED Safe transaction to must match tokenAddress');
  }
  const value = uint(transaction.value, 'value');
  if (value !== 0n) throw invalid('PRED Safe approval value must be zero');
  if (transaction.operation !== 0) {
    throw invalid('PRED Safe approval operation must be CALL (0), never DELEGATECALL');
  }
  // A nonzero gasPrice makes the Safe pay refundReceiver from its own balance when this executes.
  // The hash check cannot catch that, because the venue chooses both the fields and the hash.
  const gasPrice = uint(transaction.gasPrice, 'gasPrice');
  if (gasPrice !== 0n) throw invalid('PRED Safe approval gasPrice must be zero (no gas refund)');
  const data = bytes(transaction.data, 'data');
  const expectedSpender = address(transaction.spenderAddress, 'spenderAddress');
  const expectedAmount = uint(transaction.approvalAmount, 'approvalAmount');
  try {
    const decoded = APPROVE.decodeFunctionData('approve', data);
    const calldataSpender = address(decoded[0], 'approve.spender');
    const calldataAmount = uint(decoded[1], 'approve.amount');
    if (calldataSpender !== expectedSpender || calldataAmount !== expectedAmount) {
      throw invalid('PRED approval fields do not match the hashed approve calldata');
    }
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw invalid('PRED approval fields do not match the hashed approve calldata');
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
export function derivePredSafeTransactionHash(transaction: PredSafeEnablementTransaction): string {
  const normalized = normalizeSafeTransaction(transaction);
  return TypedDataEncoder.hash(
    normalized.domain,
    PRED_SAFE_TX_TYPES as unknown as Record<string, Array<{ name: string; type: string }>>,
    normalized.message,
  );
}

/** Sign only after exact local hash equality. SigningKey.sign is raw digest signing: no EIP-191. */
export function signPredSafeTransaction(
  privateKey: string,
  transaction: PredSafeEnablementTransaction,
): string {
  const derivedHash = derivePredSafeTransactionHash(transaction);
  const returnedHash = bytes32(transaction.transactionHash, 'transactionHash');
  if (derivedHash.toLowerCase() !== returnedHash.toLowerCase()) {
    throw invalid('PRED transactionHash does not match the locally derived Safe transaction hash');
  }
  let wallet: Wallet;
  try {
    wallet = new Wallet(privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`);
  } catch {
    throw invalid('PRED privateKey is invalid');
  }
  return wallet.signingKey.sign(derivedHash).serialized;
}
