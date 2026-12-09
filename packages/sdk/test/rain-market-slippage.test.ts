// rain-market-slippage.test.ts — a Rain market order is an AMM swap, so it MUST carry a slippage
// floor and an absolute deadline. These tests pin that an unprotected market build is impossible:
// every market path either encodes a verified protected 5-argument selector with a positive
// minimum and a future deadline, or throws a typed refusal.
import { describe, expect, it } from '@jest/globals';
import { Interface } from 'ethers';
import { ValidationError, buildRainOrderTransaction } from '../src/index.js';
import type { RainMarketProtection, RainOptionSide } from '../src/index.js';

type BuildParams = Parameters<typeof buildRainOrderTransaction>[0];

const MARKET_CONTRACT = '0x1111111111111111111111111111111111111111';
// Verified Sourcify ABI for chain 42161 — identical to the hosted execution route's encoder.
const PROTECTED_ABI = [
  'function enterOption(uint256 option,uint8 optionSide,uint256 amount,uint256 minSharesOut,uint256 deadline)',
  'function sellOption(uint256 option,uint8 optionSide,uint256 amount,uint256 minAmountOut,uint256 deadline)',
];
const ENTER_OPTION_SELECTOR = '0xa2489000';
const SELL_OPTION_SELECTOR = '0x25f44ecb';
// The unprotected 2-argument form this SDK used to encode. It must never reappear.
const LEGACY_UNPROTECTED_SELECTOR = '0x0a51c1ad';
const protectedInterface = new Interface(PROTECTED_ABI);
// 2100-01-01T00:00:00Z. A fixed absolute Unix-seconds deadline keeps the vectors byte-exact.
const FUTURE_DEADLINE = 4_102_444_800;
const PAST_DEADLINE = 1_700_000_000;

function marketOrder(
  protection: Partial<RainMarketProtection>,
  side: 'buy' | 'sell' = 'buy',
  optionSide: RainOptionSide = 1,
) {
  return {
    contractAddress: MARKET_CONTRACT,
    choiceIndex: 2,
    side,
    type: 'market',
    amount: 12.5,
    decimals: 6,
    optionSide,
    protection,
  } as unknown as BuildParams;
}

/** Every refusal is a typed ValidationError carrying the hosted path's error code. */
function expectRefusal(params: BuildParams, code: string, message: RegExp): void {
  expect(() => buildRainOrderTransaction(params)).toThrow(ValidationError);
  expect(() => buildRainOrderTransaction(params)).toThrow(message);
  try {
    buildRainOrderTransaction(params);
    throw new Error('build unexpectedly succeeded');
  } catch (error) {
    expect((error as ValidationError).code).toBe(code);
  }
}

describe('Rain market orders refuse to build without protection', () => {
  it('refuses a market build that supplies no protection at all', () => {
    const { protection: _dropped, ...noProtection } = marketOrder({}) as unknown as Record<
      string,
      unknown
    >;
    expectRefusal(
      noProtection as unknown as BuildParams,
      'RAIN_SLIPPAGE_REQUIRED',
      /require minOut, or quotedOut with slippageBps/,
    );
  });

  it('refuses a deadline-only build that names no floor', () => {
    expectRefusal(
      marketOrder({ deadline: FUTURE_DEADLINE }),
      'RAIN_SLIPPAGE_REQUIRED',
      /require minOut, or quotedOut with slippageBps/,
    );
  });

  it('refuses a floor-only build that names no deadline', () => {
    expectRefusal(
      marketOrder({ minOut: 9_000_000n }),
      'RAIN_INVALID_DEADLINE',
      /absolute Unix-seconds integer/,
    );
  });

  it('refuses a zero or negative minOut, which disables the on-chain check', () => {
    for (const floor of [0n, -1n]) {
      expectRefusal(
        marketOrder({ minOut: floor, deadline: FUTURE_DEADLINE }),
        'RAIN_SLIPPAGE_REQUIRED',
        /positive bigint of output atoms/,
      );
    }
  });

  it('refuses both protection forms at once rather than silently picking one', () => {
    expectRefusal(
      marketOrder({
        minOut: 9_000_000n,
        quotedOut: 10_000_000n,
        slippageBps: 100,
        deadline: FUTURE_DEADLINE,
      }),
      'RAIN_SLIPPAGE_REQUIRED',
      /never both/,
    );
  });

  it('refuses an optionSide that was not explicitly set to 1 (YES) or 2 (NO)', () => {
    for (const optionSide of [undefined, 0, 3, '1']) {
      // Spread-then-override so an omitted optionSide really reaches the builder as undefined.
      const params = {
        ...(marketOrder({ minOut: 9_000_000n, deadline: FUTURE_DEADLINE }) as object),
        optionSide,
      } as unknown as BuildParams;
      expectRefusal(
        params,
        'RAIN_INVALID_SIDE',
        /optionSide must be explicitly set to 1 \(YES\) or 2 \(NO\)/,
      );
    }
  });

  it('refuses option 0 because Rain option ids are 1-indexed on-chain', () => {
    const params = {
      ...(marketOrder({ minOut: 9_000_000n, deadline: FUTURE_DEADLINE }) as object),
      choiceIndex: 0,
    } as unknown as BuildParams;
    expectRefusal(params, 'RAIN_INVALID_OPTION', /positive 1-indexed integer/);
  });
});

describe('Rain market slippageBps and deadline bounds', () => {
  it('refuses an out-of-range or non-integer slippageBps', () => {
    for (const slippageBps of [0, -1, 10_000, 10_001, 1.5, Number.NaN]) {
      expectRefusal(
        marketOrder({ quotedOut: 10_000_000n, slippageBps, deadline: FUTURE_DEADLINE }),
        'RAIN_SLIPPAGE_REQUIRED',
        /slippageBps must be explicitly set to 1\.\.9999; zero disables protection/,
      );
    }
  });

  it('refuses a deadline that has already passed', () => {
    expectRefusal(
      marketOrder({ minOut: 9_000_000n, deadline: PAST_DEADLINE }),
      'RAIN_INVALID_DEADLINE',
      /must be in the future/,
    );
  });

  it('refuses a deadline expressed as a duration rather than an absolute timestamp', () => {
    // 600 reads as "ten minutes" but is a 1970 timestamp, so it is refused as already past.
    expectRefusal(
      marketOrder({ minOut: 9_000_000n, deadline: 600 }),
      'RAIN_INVALID_DEADLINE',
      /must be in the future/,
    );
  });

  it('refuses a quote and slippage pair that cannot produce a nonzero floor', () => {
    expectRefusal(
      marketOrder({ quotedOut: 1n, slippageBps: 9_999, deadline: FUTURE_DEADLINE }),
      'RAIN_SLIPPAGE_REQUIRED',
      /cannot produce a nonzero floor/,
    );
  });
});

describe('Rain protected market calldata', () => {
  it('encodes a market BUY as enterOption carrying minSharesOut and deadline', () => {
    const data = buildRainOrderTransaction(
      marketOrder({ minOut: 9_000_000n, deadline: FUTURE_DEADLINE }),
    ).data;

    expect(data.slice(0, 10)).toBe(ENTER_OPTION_SELECTOR);
    expect(data.startsWith(LEGACY_UNPROTECTED_SELECTOR)).toBe(false);
    // Independently re-encoded from the verified ABI string, not copied from the source.
    expect(data).toBe(
      protectedInterface.encodeFunctionData('enterOption', [
        2n,
        1,
        12_500_000n,
        9_000_000n,
        BigInt(FUTURE_DEADLINE),
      ]),
    );

    const decoded = protectedInterface.decodeFunctionData('enterOption', data);
    expect(decoded.option).toBe(2n);
    expect(decoded.optionSide).toBe(1n);
    expect(decoded.amount).toBe(12_500_000n);
    expect(decoded.minSharesOut).toBe(9_000_000n);
    expect(decoded.deadline).toBe(BigInt(FUTURE_DEADLINE));
  });

  it('encodes a market SELL as sellOption carrying minAmountOut and deadline', () => {
    const data = buildRainOrderTransaction(
      marketOrder({ minOut: 9_000_000n, deadline: FUTURE_DEADLINE }, 'sell'),
    ).data;

    expect(data.slice(0, 10)).toBe(SELL_OPTION_SELECTOR);
    const decoded = protectedInterface.decodeFunctionData('sellOption', data);
    expect(decoded.option).toBe(2n);
    expect(decoded.optionSide).toBe(1n);
    expect(decoded.amount).toBe(12_500_000n);
    expect(decoded.minAmountOut).toBe(9_000_000n);
    expect(decoded.deadline).toBe(BigInt(FUTURE_DEADLINE));
  });

  it('holds a market SELL to the same protection rules as a market BUY', () => {
    expectRefusal(
      marketOrder({ deadline: FUTURE_DEADLINE }, 'sell'),
      'RAIN_SLIPPAGE_REQUIRED',
      /require minOut, or quotedOut with slippageBps/,
    );
    expectRefusal(
      marketOrder({ minOut: 9_000_000n, deadline: PAST_DEADLINE }, 'sell'),
      'RAIN_INVALID_DEADLINE',
      /must be in the future/,
    );
  });

  it('derives the floor from a caller quote discounted by slippageBps', () => {
    const data = buildRainOrderTransaction(
      marketOrder({ quotedOut: 10_000_000n, slippageBps: 250, deadline: FUTURE_DEADLINE }),
    ).data;

    // 10_000_000 * (10000 - 250) / 10000 = 9_750_000 output atoms.
    expect(protectedInterface.decodeFunctionData('enterOption', data).minSharesOut).toBe(
      9_750_000n,
    );
  });

  it('carries the NO side through untouched when the caller selects it', () => {
    const data = buildRainOrderTransaction(
      marketOrder({ minOut: 9_000_000n, deadline: FUTURE_DEADLINE }, 'buy', 2),
    ).data;

    expect(protectedInterface.decodeFunctionData('enterOption', data).optionSide).toBe(2n);
  });
});

describe('Rain limit orders need no slippage protection', () => {
  it('builds a limit order without any protection fields', () => {
    expect(() =>
      buildRainOrderTransaction({
        contractAddress: MARKET_CONTRACT,
        choiceIndex: 2,
        side: 'buy',
        type: 'limit',
        amount: 12.5,
        price: 0.42,
        decimals: 6,
        optionSide: 1,
      }),
    ).not.toThrow();
  });

  it('still refuses a limit order with no price', () => {
    expect(() =>
      buildRainOrderTransaction({
        contractAddress: MARKET_CONTRACT,
        choiceIndex: 2,
        side: 'buy',
        type: 'limit',
        amount: 12.5,
        decimals: 6,
        optionSide: 1,
      }),
    ).toThrow(/price satisfying 0 < price < 1/);
  });
});

describe('Rain market protection is required at COMPILE time, not just at runtime', () => {
  // Enforced by the root `pnpm typecheck` gate (tsc full-checks packages/*/test); ts-jest is
  // transpile-only, so these fixtures never execute.
  it('rejects unprotected market builds in the type system', () => {
    const compileOnly = (): void => {
      // @ts-expect-error a market build cannot omit protection
      const noProtection: BuildParams = {
        contractAddress: MARKET_CONTRACT,
        choiceIndex: 2,
        side: 'buy',
        type: 'market',
        amount: 12.5,
        decimals: 6,
        optionSide: 1,
      };
      const noDeadline: BuildParams = {
        contractAddress: MARKET_CONTRACT,
        choiceIndex: 2,
        side: 'buy',
        type: 'market',
        amount: 12.5,
        decimals: 6,
        optionSide: 1,
        // @ts-expect-error protection cannot omit its absolute deadline
        protection: { minOut: 9_000_000n },
      };
      const badOptionSide: BuildParams = {
        contractAddress: MARKET_CONTRACT,
        choiceIndex: 2,
        side: 'buy',
        type: 'market',
        amount: 12.5,
        decimals: 6,
        // @ts-expect-error optionSide is a closed 1 | 2 union, never an arbitrary number
        optionSide: 3,
        protection: { minOut: 9_000_000n, deadline: FUTURE_DEADLINE },
      };
      // @ts-expect-error a limit build cannot omit optionSide either
      const limitWithoutOptionSide: BuildParams = {
        contractAddress: MARKET_CONTRACT,
        choiceIndex: 2,
        side: 'buy',
        type: 'limit',
        amount: 12.5,
        price: 0.42,
        decimals: 6,
      };
      void noProtection;
      void noDeadline;
      void badOptionSide;
      void limitWithoutOptionSide;
    };

    expect(typeof compileOnly).toBe('function');
  });
});
