// PRED Safe enablement deliberately uses a raw secp256k1 signature. These vectors prove the SDK
// derives the Safe EIP-712 hash locally and never blind-signs a server-returned transactionHash.
import { describe, expect, it } from '@jest/globals';
import {
  AbiCoder,
  concat,
  getBytes,
  hashMessage,
  keccak256,
  recoverAddress,
  Signature,
  toUtf8Bytes,
  Wallet,
} from 'ethers';
import {
  derivePredSafeTransactionHash,
  PRED_SAFE_TX_TYPE,
  PRED_SAFE_TX_TYPEHASH,
  signPredSafeTransaction,
  type PredSafeEnablementTransaction,
} from '../src/index.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SAFE = '0x2222222222222222222222222222222222222222';
const TOKEN = '0x1111111111111111111111111111111111111111';
const SPENDER = '0x3333333333333333333333333333333333333333';
const ZERO = '0x0000000000000000000000000000000000000000';
const APPROVE_DATA =
  '0x095ea7b3000000000000000000000000333333333333333333333333333333333333333300000000000000000000000000000000000000000000000000000000075bcd15';
const HASH = '0x1b2aa2fd14510e03975d031c27bfe475179b399f35a6f22f741d1b1fac839f94';

const VECTOR: PredSafeEnablementTransaction = {
  approvalAmount: '123456789',
  baseGas: '0',
  chainId: 8453,
  data: APPROVE_DATA,
  gasPrice: '0',
  gasToken: ZERO,
  nonce: '7',
  operation: 0,
  refundReceiver: ZERO,
  safeAddress: SAFE,
  safeTxGas: '0',
  spenderAddress: SPENDER,
  to: TOKEN,
  tokenAddress: TOKEN,
  transactionHash: HASH,
  value: '0',
};

function independentSafeHash(tx: PredSafeEnablementTransaction): string {
  const coder = AbiCoder.defaultAbiCoder();
  const domainTypehash = keccak256(
    toUtf8Bytes('EIP712Domain(uint256 chainId,address verifyingContract)'),
  );
  const domainSeparator = keccak256(
    coder.encode(['bytes32', 'uint256', 'address'], [domainTypehash, tx.chainId, tx.safeAddress]),
  );
  const structHash = keccak256(
    coder.encode(
      [
        'bytes32',
        'address',
        'uint256',
        'bytes32',
        'uint8',
        'uint256',
        'uint256',
        'uint256',
        'address',
        'address',
        'uint256',
      ],
      [
        PRED_SAFE_TX_TYPEHASH,
        tx.to,
        tx.value,
        keccak256(tx.data),
        tx.operation,
        tx.safeTxGas,
        tx.baseGas,
        tx.gasPrice,
        tx.gasToken,
        tx.refundReceiver,
        tx.nonce,
      ],
    ),
  );
  return keccak256(concat(['0x1901', domainSeparator, structHash]));
}

describe('PRED Safe enablement signing guard', () => {
  it('pins the canonical SafeTx type and independently re-derives the known hash', () => {
    expect(keccak256(toUtf8Bytes(PRED_SAFE_TX_TYPE))).toBe(PRED_SAFE_TX_TYPEHASH);
    expect(PRED_SAFE_TX_TYPEHASH).toBe(
      '0xbb8310d486368db6bd6f849402fdd73ad53d316b5a4b2644ad6efe0f941286d8',
    );
    expect(independentSafeHash(VECTOR)).toBe(HASH);
    expect(derivePredSafeTransactionHash(VECTOR)).toBe(HASH);
  });

  it('signs the locally verified hash raw, with canonical low-s and v=27/28', () => {
    const signature = signPredSafeTransaction(PRIVATE_KEY, VECTOR);
    const signer = new Wallet(PRIVATE_KEY).address;
    const parsed = Signature.from(signature);

    expect(recoverAddress(HASH, signature)).toBe(signer);
    expect(recoverAddress(hashMessage(getBytes(HASH)), signature)).not.toBe(signer);
    expect([27, 28]).toContain(parsed.v);
    expect(BigInt(parsed.s)).toBeLessThanOrEqual(
      0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n,
    );
  });

  it('refuses a mismatched returned hash before parsing or signing with the private key', () => {
    expect(() =>
      signPredSafeTransaction('not-a-private-key', {
        ...VECTOR,
        transactionHash: `0x${'44'.repeat(32)}`,
      }),
    ).toThrow(/transactionHash.*locally derived/i);
  });

  it('binds the displayed token, spender, and amount to the hashed approve calldata', () => {
    expect(() =>
      derivePredSafeTransactionHash({
        ...VECTOR,
        approvalAmount: '123456788',
      }),
    ).toThrow(/approval.*calldata/i);
    expect(() => derivePredSafeTransactionHash({ ...VECTOR, operation: 1 })).toThrow(
      /operation.*CALL/i,
    );
  });

  // The Safe pays (gas used + baseGas) * gasPrice in gasToken to refundReceiver on execution. The
  // hash is recomputed here, as a compromised venue would, so only the refund rule can refuse it.
  it('refuses a self-consistent hash that would pay a gas refund out of the Safe', () => {
    const drain: PredSafeEnablementTransaction = {
      ...VECTOR,
      baseGas: '1000000000',
      gasPrice: '1',
      gasToken: TOKEN,
      refundReceiver: '0x7777777777777777777777777777777777777777',
    };
    const tx = { ...drain, transactionHash: independentSafeHash(drain) };
    expect(() => derivePredSafeTransactionHash(tx)).toThrow(/gasPrice must be zero/);
    expect(() => signPredSafeTransaction(PRIVATE_KEY, tx)).toThrow(/gasPrice must be zero/);
  });

  it.each([
    ['chainId', { chainId: 1 }],
    ['safeAddress', { safeAddress: '0x4444444444444444444444444444444444444444' }],
    [
      'to',
      {
        to: '0x5555555555555555555555555555555555555555',
        tokenAddress: '0x5555555555555555555555555555555555555555',
      },
    ],
    ['value', { value: '1' }],
    ['data', { data: `${APPROVE_DATA.slice(0, -2)}16` }],
    ['operation', { operation: 1 }],
    ['safeTxGas', { safeTxGas: '1' }],
    ['baseGas', { baseGas: '1' }],
    ['gasPrice', { gasPrice: '1' }],
    ['gasToken', { gasToken: '0x6666666666666666666666666666666666666666' }],
    ['refundReceiver', { refundReceiver: '0x7777777777777777777777777777777777777777' }],
    ['nonce', { nonce: '8' }],
  ] satisfies Array<[string, Partial<PredSafeEnablementTransaction>]>)(
    'refuses a changed hashed %s field before parsing the private key',
    (_field, mutation) => {
      expect(() =>
        signPredSafeTransaction('not-a-private-key', { ...VECTOR, ...mutation }),
      ).toThrow();
      try {
        signPredSafeTransaction('not-a-private-key', { ...VECTOR, ...mutation });
      } catch (error) {
        expect((error as Error).message).not.toMatch(/privateKey is invalid/i);
      }
    },
  );
});
