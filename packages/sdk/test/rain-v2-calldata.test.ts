// rain-v2-calldata.test.ts — the SDK's Rain limit and cancel calldata must match the Sourcify-
// verified V2 interface the hosted execution route encodes. The shorter forms this SDK used to
// build omit Rain's YES/NO `optionSide` entirely and hash to different selectors, so they could
// never route on a V2 diamond. Selector constants below are copied from the verified table in
// packages/execution/src/paths/rain/calldata.ts (RAIN_WRITE_SELECTORS).
import { describe, expect, it } from '@jest/globals';
import { Interface } from 'ethers';
import {
  NotSupportedError,
  ValidationError,
  buildRainCancelTransaction,
  buildRainOrderTransaction,
  createVenueAccountsClient,
} from '../src/index.js';

const MARKET_CONTRACT = '0x1111111111111111111111111111111111111111';
const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

const VERIFIED_SELECTORS = {
  enterOption: '0xa2489000',
  sellOption: '0x25f44ecb',
  placeBuyOrder: '0xf3e41a90',
  placeSellOrder: '0x7fed5233',
  cancelBuyOrders: '0x74be5a8e',
  cancelSellOrders: '0xaa27e5b1',
} as const;

/** The pre-fix SDK shapes. Present only so the tests can prove they are gone. */
const SUPERSEDED_SELECTORS = {
  placeBuyOrder: '0x83c25887',
  placeSellOrder: '0xff1e086c',
  cancelBuyOrders: '0x846a59f5',
  cancelSellOrders: '0xf19ae6a9',
} as const;

const verifiedInterface = new Interface([
  'function placeBuyOrder(uint256 option,uint8 optionSide,uint256 price,uint256 amount,bool postOnly)',
  'function placeSellOrder(uint256 option,uint8 optionSide,uint256 price,uint256 shares,bool postOnly)',
  'function cancelBuyOrders(uint256 option,uint8[] optionSide,uint256[] price,uint256[] orderID)',
  'function cancelSellOrders(uint256 option,uint8[] optionSide,uint256[] price,uint256[] orderID)',
]);

function limitOrder(side: 'buy' | 'sell', postOnly?: boolean) {
  return {
    contractAddress: MARKET_CONTRACT,
    choiceIndex: 2,
    side,
    type: 'limit' as const,
    amount: 12.5,
    price: 0.42,
    decimals: 6,
    optionSide: 1 as const,
    ...(postOnly === undefined ? {} : { postOnly }),
  };
}

describe('Rain limit calldata matches the verified V2 interface', () => {
  it.each([{ side: null }, { type: 'MARKET' }])(
    'rejects an ambiguous order before encoding (%j)',
    (override) => {
      expect(() =>
        buildRainOrderTransaction({
          ...limitOrder('buy'),
          ...override,
        } as Parameters<typeof buildRainOrderTransaction>[0]),
      ).toThrow(ValidationError);
    },
  );

  it('rejects a positive sell price that would encode as zero', () => {
    expect(() =>
      buildRainOrderTransaction({ ...limitOrder('sell'), price: Number.MIN_VALUE }),
    ).toThrow(ValidationError);
  });

  it.each([Number.MIN_VALUE, 1.234567890123456e-8])(
    'rejects sub-atom price precision %p',
    (price) => {
      expect(() => buildRainOrderTransaction({ ...limitOrder('sell'), price })).toThrow();
    },
  );

  it('encodes placeBuyOrder with optionSide and postOnly', () => {
    const data = buildRainOrderTransaction(limitOrder('buy')).data;

    expect(data.slice(0, 10)).toBe(VERIFIED_SELECTORS.placeBuyOrder);
    expect(data.startsWith(SUPERSEDED_SELECTORS.placeBuyOrder)).toBe(false);
    expect(data).toBe(
      verifiedInterface.encodeFunctionData('placeBuyOrder', [
        2n,
        1,
        420_000_000_000_000_000n,
        12_500_000n,
        false,
      ]),
    );

    const decoded = verifiedInterface.decodeFunctionData('placeBuyOrder', data);
    expect(decoded.option).toBe(2n);
    expect(decoded.optionSide).toBe(1n);
    expect(decoded.price).toBe(420_000_000_000_000_000n);
    // BUY's fourth argument is base-token amount, not shares.
    expect(decoded.amount).toBe(12_500_000n);
    expect(decoded.postOnly).toBe(false);
  });

  it('encodes placeSellOrder with shares in the same ABI position', () => {
    const data = buildRainOrderTransaction(limitOrder('sell')).data;

    expect(data.slice(0, 10)).toBe(VERIFIED_SELECTORS.placeSellOrder);
    expect(data.startsWith(SUPERSEDED_SELECTORS.placeSellOrder)).toBe(false);

    const decoded = verifiedInterface.decodeFunctionData('placeSellOrder', data);
    expect(decoded.option).toBe(2n);
    expect(decoded.optionSide).toBe(1n);
    expect(decoded.shares).toBe(12_500_000n);
    expect(decoded.postOnly).toBe(false);
  });

  it('defaults postOnly to false and carries an explicit true through', () => {
    const implicit = verifiedInterface.decodeFunctionData(
      'placeBuyOrder',
      buildRainOrderTransaction(limitOrder('buy')).data,
    );
    const explicitFalse = verifiedInterface.decodeFunctionData(
      'placeBuyOrder',
      buildRainOrderTransaction(limitOrder('buy', false)).data,
    );
    const explicitTrue = verifiedInterface.decodeFunctionData(
      'placeBuyOrder',
      buildRainOrderTransaction(limitOrder('buy', true)).data,
    );

    expect(implicit.postOnly).toBe(false);
    expect(explicitFalse.postOnly).toBe(false);
    expect(explicitTrue.postOnly).toBe(true);
  });

  it('refuses a non-boolean postOnly rather than coercing it', () => {
    expect(() =>
      buildRainOrderTransaction({
        ...limitOrder('buy'),
        postOnly: 'true',
      } as unknown as Parameters<typeof buildRainOrderTransaction>[0]),
    ).toThrow(/postOnly must be a boolean/);
  });

  it('requires optionSide on the limit path too', () => {
    const { optionSide: _dropped, ...noOptionSide } = limitOrder('buy');
    expect(() =>
      buildRainOrderTransaction(
        noOptionSide as unknown as Parameters<typeof buildRainOrderTransaction>[0],
      ),
    ).toThrow(/optionSide must be explicitly set to 1 \(YES\) or 2 \(NO\)/);
  });

  it('refuses option 0 on the limit path, since V2 options are 1-indexed', () => {
    expect(() => buildRainOrderTransaction({ ...limitOrder('buy'), choiceIndex: 0 })).toThrow(
      /positive 1-indexed integer/,
    );
  });
});

describe('Rain cancel calldata matches the verified V2 interface', () => {
  const cancelRef = {
    contractAddress: MARKET_CONTRACT,
    side: 'buy' as const,
    choiceIndex: 2,
    optionSide: 1 as const,
    price1e18: 420_000_000_000_000_000n,
    rainOrderId: 99n,
  };

  it('encodes one scalar option plus three parallel arrays', () => {
    const data = buildRainCancelTransaction(cancelRef).data;

    expect(data.slice(0, 10)).toBe(VERIFIED_SELECTORS.cancelBuyOrders);
    expect(data.startsWith(SUPERSEDED_SELECTORS.cancelBuyOrders)).toBe(false);
    expect(data).toBe(
      verifiedInterface.encodeFunctionData('cancelBuyOrders', [
        2n,
        [1],
        [420_000_000_000_000_000n],
        [99n],
      ]),
    );

    const decoded = verifiedInterface.decodeFunctionData('cancelBuyOrders', data);
    // The option is a SCALAR in V2, not the array the superseded shape passed.
    expect(decoded.option).toBe(2n);
    expect([...decoded.optionSide]).toEqual([1n]);
    expect([...decoded.price]).toEqual([420_000_000_000_000_000n]);
    expect([...decoded.orderID]).toEqual([99n]);
  });

  it('never converts a missing cancellation side into a sell cancellation', () => {
    expect(() => buildRainCancelTransaction({ ...cancelRef, side: undefined as never })).toThrow(
      ValidationError,
    );
  });

  it('routes a sell cancel to cancelSellOrders', () => {
    const data = buildRainCancelTransaction({ ...cancelRef, side: 'sell' }).data;

    expect(data.slice(0, 10)).toBe(VERIFIED_SELECTORS.cancelSellOrders);
    expect(data.startsWith(SUPERSEDED_SELECTORS.cancelSellOrders)).toBe(false);
    expect([...verifiedInterface.decodeFunctionData('cancelSellOrders', data).optionSide]).toEqual([
      1n,
    ]);
  });

  it('carries the NO side into the cancel arrays', () => {
    const data = buildRainCancelTransaction({ ...cancelRef, optionSide: 2 }).data;

    expect([...verifiedInterface.decodeFunctionData('cancelBuyOrders', data).optionSide]).toEqual([
      2n,
    ]);
  });

  it('refuses a cancel whose optionSide is missing or out of range', () => {
    for (const optionSide of [undefined, 0, 3]) {
      expect(() =>
        buildRainCancelTransaction({
          ...cancelRef,
          optionSide,
        } as unknown as Parameters<typeof buildRainCancelTransaction>[0]),
      ).toThrow(/optionSide must be explicitly set to 1 \(YES\) or 2 \(NO\)/);
    }
  });

  it('still refuses a cancel with no on-chain order id', () => {
    expect(() => buildRainCancelTransaction({ ...cancelRef, rainOrderId: 0n })).toThrow(
      /requires an on-chain order ID/,
    );
  });
});

describe('Rain order ids round-trip optionSide', () => {
  const accounts = createVenueAccountsClient({
    venueCredentials: { rain: { privateKey: PRIVATE_KEY, rpcUrl: 'https://rpc.example.test' } },
  });

  it('refuses a legacy 7-part id that names no optionSide rather than guessing one', async () => {
    const legacyId = `rain:${MARKET_CONTRACT}:buy:2:420000000000000000:99:0x${'22'.repeat(32)}`;

    await expect(accounts.rain.cancelOrder(legacyId)).rejects.toMatchObject({
      constructor: ValidationError,
      code: 'RAIN_INVALID_SIDE',
      message: expect.stringMatching(/predates optionSide/),
    });
  });

  it('refuses an 8-part id whose optionSide is not 1 or 2', async () => {
    const badId = `rain:${MARKET_CONTRACT}:buy:2:7:420000000000000000:99:0x${'22'.repeat(32)}`;

    await expect(accounts.rain.cancelOrder(badId)).rejects.toMatchObject({
      code: 'RAIN_INVALID_SIDE',
    });
  });

  it('rejects a malformed id with the documented 8-part shape', async () => {
    await expect(accounts.rain.cancelOrder('rain:nope')).rejects.toThrow(
      /expected rain:\{contract\}:\{side\}:\{option\}:\{optionSide\}:\{price\}:\{orderId\}:\{txHash\}/,
    );
  });
});

describe('Rain client-side trading is V2 only', () => {
  it('refuses a v1 market rather than encoding V2 calldata a v1 diamond cannot route', async () => {
    const accounts = createVenueAccountsClient({
      venueCredentials: { rain: { privateKey: PRIVATE_KEY, rpcUrl: 'https://rpc.example.test' } },
      // No fetch/RPC call should be reached: the generation gate fires before any network use.
      fetchImpl: (async () => {
        throw new Error('no network call should be made for a v1 market');
      }) as unknown as typeof fetch,
    });

    await expect(
      accounts.rain.createOrder({
        marketId: 'rain:v1:market-123',
        outcomeId: 'rain:v1:market-123:2',
        side: 'buy',
        type: 'market',
        amount: 12.5,
        optionSide: 1,
        protection: { minOut: 9_000_000n, deadline: 4_102_444_800 },
      }),
    ).rejects.toMatchObject({
      constructor: NotSupportedError,
      code: 'NOT_SUPPORTED',
      message: expect.stringMatching(/generation v1.*selectors differ/s),
    });
  });
});
