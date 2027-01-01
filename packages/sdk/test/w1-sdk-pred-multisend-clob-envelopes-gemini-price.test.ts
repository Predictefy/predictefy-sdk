import { describe, expect, it, jest } from '@jest/globals';
import {
  AbiCoder,
  concat,
  getBytes,
  hashMessage,
  Interface,
  keccak256,
  MaxUint256,
  recoverAddress,
  Signature,
  solidityPacked,
  toUtf8Bytes,
  TypedDataEncoder,
  verifyTypedData,
  Wallet,
  type TypedDataField,
} from 'ethers';
import {
  CLOB_SIGNING_ENVELOPES,
  createVenueAccountsClient,
  derivePredSafeTransactionHash,
  PRED_SAFE_TX_TYPEHASH,
  signClobOrder,
  signPredictfunServerOrder,
  signPredSafeTransaction,
  type ClobTypedDataSigner,
  type GeminiTitanCreateOrderParams,
  type PredSafeEnablementTransaction,
} from '../src/index.js';
import {
  PRED_BASE_EXCHANGES,
  PRED_BASE_MULTISEND_CALL_ONLY_CONTRACTS,
  PRED_BASE_USDC,
  type PredSafeSigningOptions,
} from '../src/venue-accounts/pred.js';
import {
  LIMITLESS_APPROVAL_CONTRACTS,
  LIMITLESS_V3_SIMPLE_EXCHANGE,
} from '../src/venue-accounts/limitless.js';
import { EXCHANGE as PREDICT_V2_EXCHANGE } from '../src/venue-accounts/predictfun-protocol.js';
import { PREDICTFUN_KNOWN_EXCHANGES } from '../src/venue-accounts/predictfun.js';
import { ValidationError } from '../src/errors.js';
import { fakeFetch, jsonResponse } from './helpers.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const WALLET = new Wallet(PRIVATE_KEY);
const SAFE = '0x2222222222222222222222222222222222222222';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const ZERO_BYTES32 = `0x${'00'.repeat(32)}`;
const ATTACKER = '0x3333333333333333333333333333333333333333';
const PRED_CTF = '0x4444444444444444444444444444444444444444';
const OTHER_TOKEN = '0x5555555555555555555555555555555555555555';
const PRED_EXCHANGE = PRED_BASE_EXCHANGES[0]!;
const PRED_MULTISEND_LIVE = '0x998739BFdAAdde7C933B942a68053933098f9EDa';
const SXBET_USDC = '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B';
const SXBET_MARKET_HASH = `0x${'ab'.repeat(32)}`;
const SXBET_OTHER_HASH = `0x${'cd'.repeat(32)}`;

const MULTISEND_IFACE = new Interface(['function multiSend(bytes transactions)']);
const ERC20_IFACE = new Interface([
  'function approve(address spender,uint256 amount)',
  'function transfer(address to,uint256 amount)',
]);
const ERC1155_IFACE = new Interface(['function setApprovalForAll(address operator,bool approved)']);

interface PackedInnerTx {
  operation: number;
  to: string;
  value: bigint;
  data: string;
}

function packMultiSendTransactions(txs: readonly PackedInnerTx[]): string {
  const chunks = txs.map((tx) => {
    const dataBytes = getBytes(tx.data);
    return solidityPacked(
      ['uint8', 'address', 'uint256', 'uint256', 'bytes'],
      [tx.operation, tx.to, tx.value, BigInt(dataBytes.length), tx.data],
    );
  });
  return chunks.length === 0 ? '0x' : concat(chunks);
}

function encodeMultiSend(txs: readonly PackedInnerTx[], trailingPackedHex = ''): string {
  const packed = packMultiSendTransactions(txs);
  const fullPacked = trailingPackedHex
    ? `${packed}${trailingPackedHex.replace(/^0x/, '')}`
    : packed;
  return MULTISEND_IFACE.encodeFunctionData('multiSend', [fullPacked]);
}

function independentSafeHash(tx: Omit<PredSafeEnablementTransaction, 'transactionHash'>): string {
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

function makeMultiSendTx(
  data: string,
  overrides: Partial<Omit<PredSafeEnablementTransaction, 'transactionHash'>> = {},
): PredSafeEnablementTransaction {
  const base: Omit<PredSafeEnablementTransaction, 'transactionHash'> = {
    baseGas: '0',
    chainId: 8453,
    data,
    gasPrice: '0',
    gasToken: ZERO_ADDRESS,
    nonce: '4',
    operation: 1,
    refundReceiver: ZERO_ADDRESS,
    safeAddress: SAFE,
    safeTxGas: '0',
    to: PRED_MULTISEND_LIVE,
    value: '0',
    ...overrides,
  };
  return { ...base, transactionHash: independentSafeHash(base) };
}

function makeEthersClobSigner(wallet: Wallet): ClobTypedDataSigner {
  return {
    signTypedData: async ({ domain, types, message }) => {
      const signingTypes: Record<string, TypedDataField[]> = {};
      for (const [key, fields] of Object.entries(types)) {
        if (key === 'EIP712Domain') continue;
        signingTypes[key] = fields.map((field) => ({ name: field.name, type: field.type }));
      }
      return wallet.signTypedData(domain, signingTypes, message);
    },
  };
}

const EIP712_DOMAIN_FIELDS = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];

const CTF_V1_ORDER_FIELDS: TypedDataField[] = [
  { name: 'salt', type: 'uint256' },
  { name: 'maker', type: 'address' },
  { name: 'signer', type: 'address' },
  { name: 'taker', type: 'address' },
  { name: 'tokenId', type: 'uint256' },
  { name: 'makerAmount', type: 'uint256' },
  { name: 'takerAmount', type: 'uint256' },
  { name: 'expiration', type: 'uint256' },
  { name: 'nonce', type: 'uint256' },
  { name: 'feeRateBps', type: 'uint256' },
  { name: 'side', type: 'uint8' },
  { name: 'signatureType', type: 'uint8' },
];

const PREDICT_V2_ORDER_FIELDS: TypedDataField[] = [
  { name: 'salt', type: 'uint256' },
  { name: 'maker', type: 'address' },
  { name: 'positionId', type: 'uint256' },
  { name: 'makerAmount', type: 'uint256' },
  { name: 'takerAmount', type: 'uint256' },
  { name: 'side', type: 'uint8' },
  { name: 'expiration', type: 'uint256' },
  { name: 'builder', type: 'bytes32' },
];

const SXBET_V3_ORDER_FIELDS: TypedDataField[] = [
  { name: 'marketHash', type: 'bytes32' },
  { name: 'baseToken', type: 'address' },
  { name: 'totalBetSize', type: 'uint256' },
  { name: 'percentageOdds', type: 'uint256' },
  { name: 'salt', type: 'uint256' },
  { name: 'expiry', type: 'uint256' },
  { name: 'maker', type: 'address' },
  { name: 'isMakerBettingOutcomeOne', type: 'bool' },
];

function makeSxbetOrder(
  overrides: {
    side?: unknown;
    outcomeId?: unknown;
    marketId?: unknown;
    baseToken?: unknown;
    marketHash?: unknown;
    isMakerBettingOutcomeOne?: unknown;
    verifyingContract?: string;
    maker?: string;
  } = {},
) {
  const domain = {
    name: 'OBv3 Escrow',
    version: '1',
    chainId: 4162,
    verifyingContract: overrides.verifyingContract ?? '0x890482680C3a0116aBB003B17e7D694D13a6c1eB',
  };
  const message = {
    marketHash: overrides.marketHash ?? SXBET_MARKET_HASH,
    baseToken: overrides.baseToken ?? SXBET_USDC,
    totalBetSize: '10000000',
    percentageOdds: '50000000000000000000',
    salt: `0x${'12'.repeat(32)}`,
    expiry: 1893456000,
    maker: overrides.maker ?? WALLET.address,
    isMakerBettingOutcomeOne:
      overrides.isMakerBettingOutcomeOne !== undefined ? overrides.isMakerBettingOutcomeOne : true,
  };
  return {
    domain,
    message,
    unsigned: {
      venue: 'sxbet',
      marketId: 'marketId' in overrides ? overrides.marketId : SXBET_MARKET_HASH,
      outcomeId: 'outcomeId' in overrides ? overrides.outcomeId : `${SXBET_MARKET_HASH}#0`,
      side: 'side' in overrides ? overrides.side : 'buy',
      domain,
      types: { Order: SXBET_V3_ORDER_FIELDS },
      primaryType: 'Order',
      message,
    },
  };
}

function makePredictfunLegacyServerOrder(
  verifyingContract: string,
  overrides: Partial<Record<string, string>> = {},
) {
  const domain = {
    name: 'predict.fun CTF Exchange',
    version: '1',
    chainId: 56,
    verifyingContract,
  };
  const order = {
    salt: '1234567890',
    maker: WALLET.address,
    signer: WALLET.address,
    taker: ZERO_ADDRESS,
    tokenId: '53727338341141758961983375514819431676140033602166521068469999613293808179494',
    makerAmount: '4200000000000000000',
    takerAmount: '10000000000000000000',
    expiration: '4102444800',
    nonce: '0',
    feeRateBps: '200',
    side: '0',
    signatureType: '0',
    ...overrides,
  };
  const message = {
    ...order,
    side: Number(order.side),
    signatureType: Number(order.signatureType),
  };
  const structHash = TypedDataEncoder.hash(domain, { Order: CTF_V1_ORDER_FIELDS }, message);
  return {
    venue: 'predictfun',
    buildVersion: 1,
    marketId: 42,
    strategy: 'LIMIT',
    pricePerShare: '420000000000000000',
    exchangeAddress: verifyingContract,
    currencyAddress: '0x55d398326f99059fF775485246999027B3197955',
    currencyDecimal: 18,
    domain,
    types: { EIP712Domain: EIP712_DOMAIN_FIELDS, Order: CTF_V1_ORDER_FIELDS },
    primaryType: 'Order',
    message,
    order,
    structHash,
  };
}

describe('W1 P0 #2: PRED Safe MultiSendCallOnly DELEGATECALL signing', () => {
  const approveData = ERC20_IFACE.encodeFunctionData('approve', [PRED_EXCHANGE, MaxUint256]);
  const setApprovalData = ERC1155_IFACE.encodeFunctionData('setApprovalForAll', [
    PRED_EXCHANGE,
    true,
  ]);
  const revokeApprovalData = ERC1155_IFACE.encodeFunctionData('setApprovalForAll', [
    PRED_EXCHANGE,
    false,
  ]);
  const validMultiSendData = encodeMultiSend([
    { operation: 0, to: PRED_BASE_USDC, value: 0n, data: approveData },
    { operation: 0, to: PRED_CTF, value: 0n, data: setApprovalData },
  ]);
  const ctfOptions: PredSafeSigningOptions = { allowedContracts: [PRED_CTF, OTHER_TOKEN] };

  it.each(PRED_BASE_MULTISEND_CALL_ONLY_CONTRACTS)(
    'accepts verified Base MultiSendCallOnly %s with valid approve + setApprovalForAll and signs exact Safe EIP-712 digest',
    (multiSendAddress) => {
      const tx = makeMultiSendTx(validMultiSendData, { to: multiSendAddress });
      const derived = derivePredSafeTransactionHash(tx, ctfOptions);
      expect(derived).toBe(tx.transactionHash);

      const signature = signPredSafeTransaction(PRIVATE_KEY, tx, ctfOptions);
      const parsed = Signature.from(signature);
      expect(recoverAddress(derived, signature)).toBe(WALLET.address);
      expect(recoverAddress(hashMessage(getBytes(derived)), signature)).not.toBe(WALLET.address);
      expect([27, 28]).toContain(parsed.v);
    },
  );

  it('signs Base USDC MultiSend approve when tokenAddress matches and binds explicit multi-token targets', () => {
    const usdcOnlyData = encodeMultiSend([
      { operation: 0, to: PRED_BASE_USDC, value: 0n, data: approveData },
    ]);
    const usdcTx = makeMultiSendTx(usdcOnlyData, {
      tokenAddress: PRED_BASE_USDC,
      spenderAddress: PRED_EXCHANGE,
      approvalAmount: MaxUint256,
    });
    expect(
      recoverAddress(usdcTx.transactionHash, signPredSafeTransaction(PRIVATE_KEY, usdcTx)),
    ).toBe(WALLET.address);

    const explicitPairTx = makeMultiSendTx(validMultiSendData, {
      tokenAddress: PRED_BASE_USDC,
      ctfAddress: PRED_CTF,
      spenderAddress: PRED_EXCHANGE,
      approvalAmount: MaxUint256,
    });
    expect(
      recoverAddress(
        explicitPairTx.transactionHash,
        signPredSafeTransaction(PRIVATE_KEY, explicitPairTx, ctfOptions),
      ),
    ).toBe(WALLET.address);

    const explicitListTx = makeMultiSendTx(validMultiSendData, {
      tokenAddresses: [PRED_BASE_USDC, PRED_CTF],
      spenderAddress: PRED_EXCHANGE,
      approvalAmount: MaxUint256,
    });
    expect(
      recoverAddress(
        explicitListTx.transactionHash,
        signPredSafeTransaction(PRIVATE_KEY, explicitListTx, ctfOptions),
      ),
    ).toBe(WALLET.address);
  });

  it('binds MultiSend inner token contracts to declared tokenAddress and rejects setApprovalForAll(false)', () => {
    const otherTokenApprove = encodeMultiSend([
      { operation: 0, to: OTHER_TOKEN, value: 0n, data: approveData },
    ]);
    const revokeBatch = encodeMultiSend([
      { operation: 0, to: PRED_BASE_USDC, value: 0n, data: approveData },
      { operation: 0, to: PRED_CTF, value: 0n, data: revokeApprovalData },
    ]);

    const securityCases: Array<[string, PredSafeEnablementTransaction, RegExp]> = [
      [
        'approve targeting allowlisted token that differs from declared tokenAddress',
        makeMultiSendTx(otherTokenApprove, { tokenAddress: PRED_BASE_USDC }),
        /approve target.*does not match declared tokenAddress/i,
      ],
      [
        'undisclosed CTF setApprovalForAll when payload only declared USDC tokenAddress',
        makeMultiSendTx(validMultiSendData, { tokenAddress: PRED_BASE_USDC }),
        /setApprovalForAll target.*does not match declared approval targets/i,
      ],
      [
        'approve targeting allowlisted token omitted from declared tokenAddresses',
        makeMultiSendTx(otherTokenApprove, { tokenAddresses: [PRED_BASE_USDC, PRED_CTF] }),
        /approve target.*does not match declared tokenAddress/i,
      ],
      [
        'setApprovalForAll(allowedExchange, false) silently revoking permissions',
        makeMultiSendTx(revokeBatch, {
          tokenAddress: PRED_BASE_USDC,
          ctfAddress: PRED_CTF,
        }),
        /setApprovalForAll must enable approval \(approved=true\)/i,
      ],
    ];

    for (const [label, tx, pattern] of securityCases) {
      expect(() => signPredSafeTransaction('not-a-private-key', tx, ctfOptions)).toThrow(pattern);
      try {
        signPredSafeTransaction('not-a-private-key', tx, ctfOptions);
      } catch (error) {
        expect({ label, message: error instanceof Error ? error.message : '' }).not.toMatchObject({
          message: expect.stringMatching(/privateKey is invalid/i),
        });
      }
    }
  });

  it('rejects malicious MultiSend inner transactions before parsing privateKey', () => {
    const transferData = ERC20_IFACE.encodeFunctionData('transfer', [ATTACKER, 1_000_000n]);
    const attackerApprove = ERC20_IFACE.encodeFunctionData('approve', [ATTACKER, MaxUint256]);
    const attackerSetApproval = ERC1155_IFACE.encodeFunctionData('setApprovalForAll', [
      ATTACKER,
      true,
    ]);
    const nonCanonicalBoolSetApproval = `${setApprovalData.slice(0, -2)}02`;

    const badCases: Array<[string, PredSafeEnablementTransaction, RegExp]> = [
      [
        'nested DELEGATECALL',
        makeMultiSendTx(
          encodeMultiSend([{ operation: 1, to: PRED_BASE_USDC, value: 0n, data: approveData }]),
        ),
        /inner transaction operation must be CALL/i,
      ],
      [
        'non-zero inner value',
        makeMultiSendTx(
          encodeMultiSend([{ operation: 0, to: PRED_BASE_USDC, value: 1n, data: approveData }]),
        ),
        /inner transaction value must be zero/i,
      ],
      [
        'unknown selector (transfer)',
        makeMultiSendTx(
          encodeMultiSend([{ operation: 0, to: PRED_BASE_USDC, value: 0n, data: transferData }]),
        ),
        /selector.*not allowed/i,
      ],
      [
        'unverified inner target contract',
        makeMultiSendTx(
          encodeMultiSend([{ operation: 0, to: ATTACKER, value: 0n, data: approveData }]),
        ),
        /inner target.*not a verified/i,
      ],
      [
        'unverified approve spender',
        makeMultiSendTx(
          encodeMultiSend([{ operation: 0, to: PRED_BASE_USDC, value: 0n, data: attackerApprove }]),
        ),
        /approve spender.*not a verified/i,
      ],
      [
        'unverified setApprovalForAll operator',
        makeMultiSendTx(
          encodeMultiSend([{ operation: 0, to: PRED_CTF, value: 0n, data: attackerSetApproval }]),
        ),
        /setApprovalForAll operator.*not a verified/i,
      ],
      [
        'trailing byte in packed MultiSend bytes',
        makeMultiSendTx(
          encodeMultiSend(
            [{ operation: 0, to: PRED_BASE_USDC, value: 0n, data: approveData }],
            '00',
          ),
        ),
        /truncated or has trailing bytes/i,
      ],
      [
        'trailing bytes on outer multiSend calldata',
        makeMultiSendTx(`${validMultiSendData}deadbeef`),
        /non-canonical encoding or trailing bytes/i,
      ],
      [
        'trailing byte on inner approve calldata',
        makeMultiSendTx(
          encodeMultiSend([
            { operation: 0, to: PRED_BASE_USDC, value: 0n, data: `${approveData}00` },
          ]),
        ),
        /non-canonical encoding or trailing bytes/i,
      ],
      [
        'non-canonical bool on inner setApprovalForAll calldata',
        makeMultiSendTx(
          encodeMultiSend([
            { operation: 0, to: PRED_CTF, value: 0n, data: nonCanonicalBoolSetApproval },
          ]),
        ),
        /non-canonical encoding or trailing bytes/i,
      ],
      [
        'empty MultiSend payload',
        makeMultiSendTx(encodeMultiSend([])),
        /at least one inner transaction/i,
      ],
      [
        'truncated inner calldata length',
        makeMultiSendTx(
          MULTISEND_IFACE.encodeFunctionData('multiSend', [
            solidityPacked(
              ['uint8', 'address', 'uint256', 'uint256', 'bytes'],
              [0, PRED_BASE_USDC, 0n, 100n, approveData],
            ),
          ]),
        ),
        /calldata is truncated/i,
      ],
      [
        'DELEGATECALL to non-MultiSend contract',
        makeMultiSendTx(validMultiSendData, { to: ATTACKER }),
        /operation.*CALL/i,
      ],
      [
        'non-zero gasPrice on MultiSend',
        makeMultiSendTx(validMultiSendData, { gasPrice: '1' }),
        /gasPrice must be zero/i,
      ],
    ];

    for (const [label, tx, pattern] of badCases) {
      expect(() => signPredSafeTransaction('not-a-private-key', tx, ctfOptions)).toThrow(pattern);
      try {
        signPredSafeTransaction('not-a-private-key', tx, ctfOptions);
      } catch (error) {
        expect({ label, message: error instanceof Error ? error.message : '' }).not.toMatchObject({
          message: expect.stringMatching(/privateKey is invalid/i),
        });
      }
    }
  });

  it('rejects adversarial boundary inputs (null, sparse arrays, zero addresses, invalid tokenAddresses)', () => {
    const sparse: string[] = new Array(2);
    sparse[1] = PRED_CTF;
    const tx = makeMultiSendTx(validMultiSendData);

    expect(() => derivePredSafeTransactionHash(tx, { allowedContracts: sparse })).toThrow(
      /sparse holes/i,
    );
    expect(() => derivePredSafeTransactionHash(tx, { allowedContracts: [ZERO_ADDRESS] })).toThrow(
      /zero address/i,
    );
    expect(() => derivePredSafeTransactionHash(tx, { allowedSpenders: [ZERO_ADDRESS] })).toThrow(
      /zero address/i,
    );
    expect(() =>
      derivePredSafeTransactionHash(
        makeMultiSendTx(validMultiSendData, { tokenAddresses: [] }),
        ctfOptions,
      ),
    ).toThrow(/non-empty array/i);
    expect(() =>
      derivePredSafeTransactionHash(
        makeMultiSendTx(validMultiSendData, { tokenAddresses: sparse }),
        ctfOptions,
      ),
    ).toThrow(/sparse holes/i);
    expect(() =>
      derivePredSafeTransactionHash(
        makeMultiSendTx(validMultiSendData, {
          tokenAddress: PRED_BASE_USDC,
          tokenAddresses: [PRED_CTF],
        }),
        ctfOptions,
      ),
    ).toThrow(/tokenAddress must be included in tokenAddresses/i);
    expect(() => Reflect.apply(derivePredSafeTransactionHash, undefined, [null])).toThrow(
      ValidationError,
    );
  });
});

describe('W1 P0 #4c: CLOB_SIGNING_ENVELOPES security invariants (limitless, sxbet, predictfun)', () => {
  const signer = makeEthersClobSigner(WALLET);

  it('registers limitless (simple exchange only) and sxbet, and keeps predictfun off generic structural signing', () => {
    expect(CLOB_SIGNING_ENVELOPES.limitless?.verifyingContracts).toEqual([
      LIMITLESS_V3_SIMPLE_EXCHANGE,
    ]);
    expect(CLOB_SIGNING_ENVELOPES.sxbet).toBeDefined();
    expect(CLOB_SIGNING_ENVELOPES.predictfun).toBeUndefined();
  });

  it.each([true, false])(
    'signs a verified simple Limitless order (isBuy=%s) and refuses NegRisk, mismatched maker, and non-zero signatureType',
    async (isBuy) => {
      const domain = {
        name: 'Limitless CTF Exchange',
        version: '1',
        chainId: 8453,
        verifyingContract: LIMITLESS_V3_SIMPLE_EXCHANGE,
      };
      const message = {
        salt: '123456789',
        maker: WALLET.address,
        signer: WALLET.address,
        taker: ZERO_ADDRESS,
        tokenId: '987654321',
        makerAmount: '5000000',
        takerAmount: '10000000',
        expiration: '0',
        nonce: '0',
        feeRateBps: '0',
        side: isBuy ? 0 : 1,
        signatureType: 0,
      };
      const unsigned = {
        venue: 'limitless',
        domain,
        types: { EIP712Domain: EIP712_DOMAIN_FIELDS, Order: CTF_V1_ORDER_FIELDS },
        primaryType: 'Order',
        message,
      };

      const { signature } = await signClobOrder(unsigned, signer, {
        venue: 'limitless',
        owner: WALLET.address,
        isBuy,
      });
      expect(verifyTypedData(domain, { Order: CTF_V1_ORDER_FIELDS }, message, signature)).toBe(
        WALLET.address,
      );

      const spy = { signTypedData: jest.fn(signer.signTypedData) };
      const refusedCases = [
        {
          ...unsigned,
          domain: { ...domain, verifyingContract: LIMITLESS_APPROVAL_CONTRACTS.negRiskExchange },
        },
        { ...unsigned, message: { ...message, taker: ATTACKER } },
        { ...unsigned, message: { ...message, maker: ATTACKER } },
        { ...unsigned, message: { ...message, signatureType: 1 } },
        { ...unsigned, message: { ...message, signatureType: '2' } },
        { ...unsigned, message: { ...message, signatureType: 3 } },
      ];
      for (const bad of refusedCases) {
        await expect(
          signClobOrder(bad, spy, { venue: 'limitless', owner: WALLET.address, isBuy }),
        ).rejects.toMatchObject({ code: 'CLOB_SIGNING_ENVELOPE_REFUSED', exchange: 'limitless' });
      }
      expect(spy.signTypedData).not.toHaveBeenCalled();
    },
  );

  it.each<[string, boolean, 'buy' | 'sell', '0' | '1', boolean]>([
    ['buy outcome #0', true, 'buy', '0', true],
    ['buy outcome #1', true, 'buy', '1', false],
    ['sell outcome #0', false, 'sell', '0', false],
    ['sell outcome #1', false, 'sell', '1', true],
  ])(
    'signs SX Bet V3 order (%s) when side, outcomeId, and isMakerBettingOutcomeOne agree',
    async (_label, isBuy, side, outcomeIdx, isOutcome1) => {
      const outcomeId = `${SXBET_MARKET_HASH}#${outcomeIdx}`;
      const { domain, message, unsigned } = makeSxbetOrder({
        side,
        outcomeId,
        isMakerBettingOutcomeOne: isOutcome1,
      });

      const { signature } = await signClobOrder(unsigned, signer, {
        venue: 'sxbet',
        owner: WALLET.address,
        isBuy,
        outcomeId,
      });
      expect(verifyTypedData(domain, { Order: SXBET_V3_ORDER_FIELDS }, message, signature)).toBe(
        WALLET.address,
      );
    },
  );

  it('refuses SX Bet direction/side/outcome mismatches so a sell artifact can never sign under buy intent', async () => {
    const spy = { signTypedData: jest.fn(signer.signTypedData) };
    const badCases: Array<
      [string, Record<string, unknown>, { isBuy: boolean; outcomeId?: string }]
    > = [
      [
        'sell artifact under buy intent',
        makeSxbetOrder({
          side: 'sell',
          outcomeId: `${SXBET_MARKET_HASH}#0`,
          isMakerBettingOutcomeOne: false,
        }).unsigned,
        { isBuy: true },
      ],
      [
        'buy artifact under sell intent',
        makeSxbetOrder({
          side: 'buy',
          outcomeId: `${SXBET_MARKET_HASH}#0`,
          isMakerBettingOutcomeOne: true,
        }).unsigned,
        { isBuy: false },
      ],
      [
        'flipped isMakerBettingOutcomeOne on buy #0',
        makeSxbetOrder({
          side: 'buy',
          outcomeId: `${SXBET_MARKET_HASH}#0`,
          isMakerBettingOutcomeOne: false,
        }).unsigned,
        { isBuy: true },
      ],
      [
        'flipped isMakerBettingOutcomeOne on sell #1',
        makeSxbetOrder({
          side: 'sell',
          outcomeId: `${SXBET_MARKET_HASH}#1`,
          isMakerBettingOutcomeOne: false,
        }).unsigned,
        { isBuy: false },
      ],
      [
        'missing side on SX Bet artifact',
        makeSxbetOrder({ side: undefined }).unsigned,
        { isBuy: true },
      ],
      [
        'missing outcomeId on SX Bet artifact',
        makeSxbetOrder({ outcomeId: undefined }).unsigned,
        { isBuy: true },
      ],
      [
        'outcomeId from another marketHash',
        makeSxbetOrder({ outcomeId: `${SXBET_OTHER_HASH}#0` }).unsigned,
        { isBuy: true },
      ],
      [
        'caller-pinned outcomeId mismatch',
        makeSxbetOrder({
          side: 'buy',
          outcomeId: `${SXBET_MARKET_HASH}#1`,
          isMakerBettingOutcomeOne: false,
        }).unsigned,
        { isBuy: true, outcomeId: `${SXBET_MARKET_HASH}#0` },
      ],
      ['wrong baseToken', makeSxbetOrder({ baseToken: ATTACKER }).unsigned, { isBuy: true }],
      [
        'marketId mismatch',
        makeSxbetOrder({ marketId: SXBET_OTHER_HASH }).unsigned,
        { isBuy: true },
      ],
      [
        'unverified verifyingContract',
        makeSxbetOrder({ verifyingContract: ATTACKER }).unsigned,
        { isBuy: true },
      ],
    ];

    for (const [_label, unsigned, intentExtra] of badCases) {
      await expect(
        signClobOrder(unsigned, spy, {
          venue: 'sxbet',
          owner: WALLET.address,
          ...intentExtra,
        }),
      ).rejects.toMatchObject({ code: 'CLOB_SIGNING_ENVELOPE_REFUSED', exchange: 'sxbet' });
    }
    expect(spy.signTypedData).not.toHaveBeenCalled();
  });

  it('preserves Predict.fun mandatory intent verification: refuses signClobOrder for LEGACY and PREDICT v2 and enforces maker/sigType/intent in signPredictfunServerOrder', async () => {
    const spy = { signTypedData: jest.fn(signer.signTypedData) };

    for (const exchange of PREDICTFUN_KNOWN_EXCHANGES) {
      const legacy = makePredictfunLegacyServerOrder(exchange);
      await expect(
        signClobOrder(legacy, spy, { venue: 'predictfun', owner: WALLET.address, isBuy: true }),
      ).rejects.toMatchObject({ code: 'INVALID_CLOB_UNSIGNED_PAYLOAD', exchange: 'predictfun' });
      // Spoofing another venue slug cannot bypass the Predict.fun refusal either.
      await expect(
        signClobOrder({ ...legacy, venue: 'opinion' }, spy, {
          venue: 'opinion',
          owner: WALLET.address,
          isBuy: true,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_CLOB_UNSIGNED_PAYLOAD', exchange: 'predictfun' });
    }

    const predictV2 = {
      venue: 'predictfun',
      protocol: 'PREDICT',
      domain: {
        name: 'predict.fun Exchange',
        version: '1',
        chainId: 56,
        verifyingContract: PREDICT_V2_EXCHANGE,
      },
      types: { EIP712Domain: EIP712_DOMAIN_FIELDS, Order: PREDICT_V2_ORDER_FIELDS },
      primaryType: 'Order',
      message: {
        salt: '987654321',
        maker: WALLET.address,
        positionId: '100000000000000000001',
        makerAmount: '4200000000000000000',
        takerAmount: '10000000000000000000',
        side: 0,
        expiration: 1893456000,
        builder: ZERO_BYTES32,
      },
    };
    await expect(
      signClobOrder(predictV2, spy, { venue: 'predictfun', owner: WALLET.address, isBuy: true }),
    ).rejects.toMatchObject({ code: 'INVALID_CLOB_UNSIGNED_PAYLOAD', exchange: 'predictfun' });
    await expect(
      signClobOrder({ ...predictV2, venue: 'opinion' }, spy, {
        venue: 'opinion',
        owner: WALLET.address,
        isBuy: true,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CLOB_UNSIGNED_PAYLOAD', exchange: 'predictfun' });
    expect(spy.signTypedData).not.toHaveBeenCalled();

    // Dedicated signPredictfunServerOrder enforces maker === signer === owner, signatureType === 0,
    // and full token/side/amount/market intent verification.
    const exchange = PREDICTFUN_KNOWN_EXCHANGES[0]!;
    const validLegacy = makePredictfunLegacyServerOrder(exchange);
    const intent = {
      outcome: 42,
      outcomeSide: 'YES' as const,
      isBuy: true,
      price: 0.42,
      size: 10,
      owner: WALLET.address,
      expiresAt: 4102444800,
    };
    const mapping = {
      marketId: 42,
      isNegRisk: false,
      isYieldBearing: false,
      feeRateBps: 200,
      outcomes: [
        { onChainId: validLegacy.order.tokenId, indexSet: 1, name: 'Yes' },
        { onChainId: '999999999999999999999', indexSet: 2, name: 'No' },
      ],
    };
    const signed = await signPredictfunServerOrder(validLegacy, signer, intent, mapping);
    expect(
      verifyTypedData(
        validLegacy.domain,
        { Order: CTF_V1_ORDER_FIELDS },
        validLegacy.message,
        signed.signature,
      ),
    ).toBe(WALLET.address);

    await expect(
      signPredictfunServerOrder(
        makePredictfunLegacyServerOrder(exchange, { maker: ATTACKER }),
        spy,
        intent,
        mapping,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_CLOB_UNSIGNED_PAYLOAD', exchange: 'predictfun' });
    await expect(
      signPredictfunServerOrder(
        makePredictfunLegacyServerOrder(exchange, { signatureType: '1' }),
        spy,
        intent,
        mapping,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_CLOB_UNSIGNED_PAYLOAD', exchange: 'predictfun' });
    await expect(
      signPredictfunServerOrder(
        makePredictfunLegacyServerOrder(exchange, { tokenId: '999999999999999999999' }),
        spy,
        intent,
        mapping,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_CLOB_UNSIGNED_PAYLOAD', exchange: 'predictfun' });
    expect(spy.signTypedData).not.toHaveBeenCalled();
  });
});

describe('W1 P0 #5a: GeminiTitanAccountClient.createOrder requires price in TypeScript and at runtime', () => {
  const client = (...queue: Parameters<typeof fakeFetch>) => {
    const { fn, calls } = fakeFetch(...queue);
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      geminiClock: () => 1_700_000_000_000,
      venueCredentials: { gemini: { apiKey: 'gemini-key', apiSecret: 'gemini-secret' } },
    });
    return { gemini: accounts.gemini, calls };
  };

  it('requires price in the GeminiTitanCreateOrderParams TypeScript interface', () => {
    // @ts-expect-error price is required on GeminiTitanCreateOrderParams
    const missingPriceOrder: GeminiTitanCreateOrderParams = {
      marketId: 'gemi-GEMI-TEST',
      outcomeId: 'GEMI:GEMI-TEST:yes',
      side: 'buy',
      type: 'market',
      amount: 5,
    };
    expect(missingPriceOrder.amount).toBe(5);
  });

  const orderTypes: readonly ('market' | 'limit' | 'stop-limit')[] = [
    'market',
    'limit',
    'stop-limit',
  ];

  it.each(orderTypes)(
    'refuses omitted price on %s order before any HTTP call instead of defaulting to 0.50',
    async (type) => {
      const { gemini, calls } = client();
      const untyped = {
        marketId: 'gemi-GEMI-TEST',
        outcomeId: 'GEMI:GEMI-TEST:yes',
        side: 'buy',
        type,
        amount: 5,
        ...(type === 'stop-limit' ? { stopPrice: 0.4 } : {}),
      } as unknown as GeminiTitanCreateOrderParams;
      await expect(gemini.createOrder(untyped)).rejects.toMatchObject({
        code: 'VENUE_ORDER_INVALID',
        exchange: 'gemini',
        message: expect.stringMatching(/price is required/i),
      });
      expect(calls).toHaveLength(0);
    },
  );

  it('refuses omitted price inside batchCreateOrders before any HTTP call', async () => {
    const { gemini, calls } = client();
    const untyped = {
      marketId: 'gemi-GEMI-TEST',
      outcomeId: 'GEMI:GEMI-TEST:yes',
      side: 'buy',
      type: 'market',
      amount: 5,
    } as unknown as GeminiTitanCreateOrderParams;
    await expect(gemini.batchCreateOrders([untyped])).rejects.toMatchObject({
      code: 'VENUE_ORDER_INVALID',
      exchange: 'gemini',
    });
    expect(calls).toHaveLength(0);
  });

  it('submits a market order when an explicit valid collar price is supplied', async () => {
    const { gemini, calls } = client(
      jsonResponse({
        orderId: 9001,
        status: 'filled',
        symbol: 'GEMI-TEST',
        side: 'buy',
        outcome: 'yes',
        orderType: 'limit',
        quantity: '5',
        filledQuantity: '5',
        price: '0.62',
        createdAt: '2026-12-31T00:00:00.000Z',
      }),
    );

    const order = await gemini.createOrder({
      marketId: 'gemi-GEMI-TEST',
      outcomeId: 'GEMI:GEMI-TEST:yes',
      side: 'buy',
      type: 'market',
      amount: 5,
      price: 0.62,
    });
    expect(order).toMatchObject({ id: '9001', price: 0.62, status: 'filled' });
    expect(calls).toHaveLength(1);
    const decoded: unknown = JSON.parse(
      Buffer.from(calls[0]!.headers['X-GEMINI-PAYLOAD']!, 'base64').toString('utf8'),
    );
    expect(decoded).toMatchObject({
      price: '0.62',
      timeInForce: 'immediate-or-cancel',
      orderType: 'limit',
    });
  });
});
