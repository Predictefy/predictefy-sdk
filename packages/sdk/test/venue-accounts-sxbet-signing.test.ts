import { solidityPackedKeccak256, Wallet, ZeroAddress, ZeroHash } from 'ethers';
import {
  SXBET_DEPRECATED_EXPIRY,
  checkOddsLadderValid,
  roundDownOddsToNearestStep,
  makerOddsToTakerOdds,
  hashSxbetOrder,
  signSxbetOrder,
  buildSxbetFillMessage,
  signSxbetFill,
  signSxbetCancelOrders,
  signSxbetCancelEvent,
  signSxbetCancelAll,
} from '../src/venue-accounts/sxbet-signing.js';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const MAKER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const ORDER_HASH = '0xb79645c5f55bc9128588689414a3a8bad13b7fe5d0604003f6cc4fbcb502a121';
const ORDER_SIGNATURE =
  '0xf96f9edd8a0f70237521d1a26e8b5576c2cbe60a2ccfd383dab85803c0064dbe' +
  '6654a99a88d4342eddea84823d475545337008938d60eda231cf8809fe1841521c';
const CANCEL_SIGNATURE =
  '0x2e16e4691eb53fadb66713ffb663878bee2985f44482c0dece99a1d56bc38aa74' +
  '99bcbba316b1ab4d5a7e758951518d5d107f7eef8b65a668a5ddedf2712eccd1c';
const FILL_SIGNATURE =
  '0x1aabbcb003320921d8c257b5cdbb02a4854d41053dc3dfce21e604ccacd6a0b1' +
  '3c2702ace11beae8048b716183fd080d9479d47dde601c3f99133839caafb35e1c';
const CANCEL_EVENT_SIGNATURE =
  '0x2a80c0e8847abc1b9956f1ddcc048967e8fb2c96c8dbab844d4181843f835161' +
  '1e2aaa9477c16da5c5b566b01b7abf97e70c0e78b823d917f5b2761975489e651b';
const CANCEL_ALL_SIGNATURE =
  '0xab482b82bf8a2b22ff2023a2384e9ad455b87bb91b70c5b53603016db3d2b02d' +
  '59cb407bd4d6866c0dcc67a04a4ed64d0f2bd8e300f5c065c1ebfb67432bf4bf1c';
const FILL_HASHER = '0x845a2Da2D70fEDe8474b1C8518200798c60aC364';
const ORDER = {
  marketHash: '0x0eeace4a9bbf6235bc59695258a419ed3a05a2c8e3b6a58fb71a0d9e6b031c2b',
  maker: MAKER,
  baseToken: '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B',
  totalBetSize: '10000000',
  percentageOdds: '52500000000000000000',
  expiry: SXBET_DEPRECATED_EXPIRY,
  apiExpiry: 1735689600,
  executor: '0x52adf738AAD93c31f798a30b2C74D658e1E9a562',
  salt: '850000000000',
  isMakerBettingOutcomeOne: true,
};
const FILL = {
  marketHash: ORDER.marketHash,
  baseToken: ORDER.baseToken,
  stakeWei: '2500000',
  desiredOdds: '47500000000000000000',
  oddsSlippage: 3,
  isTakerBettingOutcomeOne: false,
  fillSalt: '850000000001',
};

it('pins the deprecated expiry constant', () => {
  expect(SXBET_DEPRECATED_EXPIRY).toBe(2209006800);
});

it('packs the maker digest in the venue field order, not the object field order', () => {
  const digest = hashSxbetOrder(ORDER);
  expect(digest).toBe(ORDER_HASH);
  // Regression guard: placing maker before salt must change the digest.
  const makerBeforeSalt = solidityPackedKeccak256(
    [
      'bytes32',
      'address',
      'uint256',
      'uint256',
      'uint256',
      'address',
      'uint256',
      'address',
      'bool',
    ],
    [
      ORDER.marketHash,
      ORDER.baseToken,
      ORDER.totalBetSize,
      ORDER.percentageOdds,
      ORDER.expiry,
      ORDER.maker,
      ORDER.salt,
      ORDER.executor,
      ORDER.isMakerBettingOutcomeOne,
    ],
  );
  expect(makerBeforeSalt).not.toEqual(digest);
});

it('signs a maker order with EIP-191 recovering to the maker', async () => {
  const signed = await signSxbetOrder(KEY, ORDER);
  expect(signed).toEqual({ orderHash: ORDER_HASH, signature: ORDER_SIGNATURE });
});

it('rejects a maker order whose declared maker is not the signing key', async () => {
  await expect(
    signSxbetOrder(KEY, { ...ORDER, maker: '0x0000000000000000000000000000000000000001' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

it('validates and rounds odds on the 0.125% ladder', () => {
  expect(checkOddsLadderValid(50_250_000_000_000_000_000n, 125n)).toBe(true);
  expect(checkOddsLadderValid(50_200_000_000_000_000_000n, 125n)).toBe(false);
  expect(roundDownOddsToNearestStep(50_200_000_000_000_000_000n, 125n)).toBe(
    50_125_000_000_000_000_000n,
  );
});

it('derives taker odds as the complement of maker odds', () => {
  expect(makerOddsToTakerOdds(52_500_000_000_000_000_000n)).toBe(47_500_000_000_000_000_000n);
});

it('builds the complete fill message including every venue-signed placeholder field', () => {
  // Display and signature-only fields are all part of the venue digest.
  expect(buildSxbetFillMessage(FILL)).toEqual({
    action: 'N/A',
    market: FILL.marketHash,
    betting: 'N/A',
    stake: 'N/A',
    worstOdds: 'N/A',
    worstReturning: 'N/A',
    fills: {
      stakeWei: FILL.stakeWei,
      marketHash: FILL.marketHash,
      baseToken: FILL.baseToken,
      desiredOdds: FILL.desiredOdds,
      oddsSlippage: FILL.oddsSlippage,
      isTakerBettingOutcomeOne: FILL.isTakerBettingOutcomeOne,
      fillSalt: FILL.fillSalt,
      beneficiary: ZeroAddress,
      beneficiaryType: 0,
      cashOutTarget: ZeroHash,
    },
  });
});

it('signs a fill with the live SX Bet EIP-712 domain and venue field order', async () => {
  const signed = await signSxbetFill(KEY, {
    ...FILL,
    chainId: 4162,
    domainVersion: '6.0',
    eip712FillHasher: FILL_HASHER,
  });
  const domain = {
    name: 'SX Bet',
    version: '6.0',
    chainId: 4162,
    verifyingContract: FILL_HASHER,
  };
  expect(signed.domain).toEqual(domain);
  expect(signed.signature).toBe(FILL_SIGNATURE);

  // FillObject order changes the EIP-712 type hash used by the venue.
  const reorderedFillTypes = {
    Details: [
      { name: 'action', type: 'string' },
      { name: 'market', type: 'string' },
      { name: 'betting', type: 'string' },
      { name: 'stake', type: 'string' },
      { name: 'worstOdds', type: 'string' },
      { name: 'worstReturning', type: 'string' },
      { name: 'fills', type: 'FillObject' },
    ],
    FillObject: [
      { name: 'marketHash', type: 'string' },
      { name: 'stakeWei', type: 'string' },
      { name: 'baseToken', type: 'string' },
      { name: 'desiredOdds', type: 'string' },
      { name: 'oddsSlippage', type: 'uint256' },
      { name: 'isTakerBettingOutcomeOne', type: 'bool' },
      { name: 'fillSalt', type: 'uint256' },
      { name: 'beneficiary', type: 'address' },
      { name: 'beneficiaryType', type: 'uint8' },
      { name: 'cashOutTarget', type: 'bytes32' },
    ],
  };
  const reorderedSignature = await new Wallet(KEY).signTypedData(
    domain,
    reorderedFillTypes,
    buildSxbetFillMessage(FILL),
  );
  expect(reorderedSignature).not.toBe(signed.signature);
});

it.each([1.5, -1, 101])('rejects invalid fill oddsSlippage %p', async (oddsSlippage) => {
  await expect(
    signSxbetFill(KEY, {
      ...FILL,
      oddsSlippage,
      chainId: 4162,
      domainVersion: '6.0',
      eip712FillHasher: FILL_HASHER,
    }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

it('signs cancel with the CancelOrderV2SportX domain carrying salt and no verifyingContract', async () => {
  const salt = '0x' + '11'.repeat(32);
  const res = await signSxbetCancelOrders(KEY, {
    orderHashes: ['0x550128e997978495eeae503c13e2e30243d747e969c65e1a0b565c609e097506'],
    timestamp: 1_700_000_000,
    chainId: 4162,
    salt,
  });
  expect(res.domain).toEqual({
    name: 'CancelOrderV2SportX',
    version: '1.0',
    chainId: 4162,
    salt,
  });
  expect(res.domain).not.toHaveProperty('verifyingContract');
  expect(res.signature).toBe(CANCEL_SIGNATURE);
});

it('rejects an empty cancel-orders batch', async () => {
  // The venue cannot verify a cancel batch without an order hash.
  await expect(
    (async () =>
      signSxbetCancelOrders(KEY, {
        orderHashes: [],
        timestamp: 1_700_000_000,
        chainId: 4162,
        salt: '0x' + '11'.repeat(32),
      }))(),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

it('signs event cancellation with its salt-only domain', async () => {
  const salt = '0x' + '22'.repeat(32);
  const res = await signSxbetCancelEvent(KEY, {
    sportXeventId: '12345',
    timestamp: 1_700_000_001,
    chainId: 4162,
    salt,
  });
  // Event cancellation has its own domain and no verifying contract.
  expect(res.domain).toEqual({
    name: 'CancelOrderEventsSportX',
    version: '1.0',
    chainId: 4162,
    salt,
  });
  expect(res.domain).not.toHaveProperty('verifyingContract');
  expect(res.signature).toBe(CANCEL_EVENT_SIGNATURE);
});

it('signs cancel-all with its salt-only domain', async () => {
  const salt = '0x' + '33'.repeat(32);
  const res = await signSxbetCancelAll(KEY, {
    timestamp: 1_700_000_002,
    chainId: 4162,
    salt,
  });
  // Cancel-all also omits verifyingContract from its endpoint-specific domain.
  expect(res.domain).toEqual({
    name: 'CancelAllOrdersSportX',
    version: '1.0',
    chainId: 4162,
    salt,
  });
  expect(res.domain).not.toHaveProperty('verifyingContract');
  expect(res.signature).toBe(CANCEL_ALL_SIGNATURE);
});
