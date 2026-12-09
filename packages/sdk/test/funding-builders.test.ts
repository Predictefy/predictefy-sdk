import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { Interface } from 'ethers';
import * as fundingExports from '../src/funding/index.js';
import { NotSupportedError, Predictefy, ValidationError } from '../src/index.js';
import { ok } from './helpers.js';

const OWNER = '0x1234567890abcdef1234567890abcdef12345678';
const DESTINATION = '0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD';
const DEPOSIT_WALLET = '0x1111111111111111111111111111111111111111';

const HYPERLIQUID_FIVE_USDC =
  '0xa9059cbb0000000000000000000000002df1c51e09aecf9cacb7bc98cb1742757f163df700000000000000000000000000000000000000000000000000000000004c4b40';
const HYPERLIQUID_123_456789_USDC =
  '0xa9059cbb0000000000000000000000002df1c51e09aecf9cacb7bc98cb1742757f163df700000000000000000000000000000000000000000000000000000000075bcd15';

const erc20 = new Interface([
  'function approve(address spender,uint256 amount) returns (bool)',
  'function transfer(address to,uint256 amount) returns (bool)',
]);
const onramp = new Interface(['function wrap(address asset,address to,uint256 amount)']);

function client(): Predictefy {
  return new Predictefy({
    apiKey: 'pk_test',
    baseUrl: 'https://reads.example.test',
    fetch: async () => ok({}),
  });
}

describe('Hyperliquid funding builders', () => {
  it.each([
    ['5', HYPERLIQUID_FIVE_USDC],
    ['123.456789', HYPERLIQUID_123_456789_USDC],
  ])('matches the pinned native-Arbitrum-USDC transfer vector at %s USDC', (amount, data) => {
    expect(client().funding.buildDepositTx({ venue: 'hyperliquid', amount })).toEqual({
      to: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      data,
      value: '0x0',
      chainId: 42161,
    });
  });

  it('rejects 4.999999 USDC and accepts exactly 5.0 USDC', () => {
    expect(() =>
      client().funding.buildDepositTx({ venue: 'hyperliquid', amount: '4.999999' }),
    ).toThrow(
      expect.objectContaining({
        constructor: ValidationError,
        message: expect.stringContaining('below the Bridge2 minimum is lost forever'),
      }),
    );
    expect(client().funding.buildDepositTx({ venue: 'hyperliquid', amount: '5.0' }).data).toBe(
      HYPERLIQUID_FIVE_USDC,
    );
  });

  it('rejects another venue with its actionable funding path', () => {
    expect(() => client().funding.buildDepositTx({ venue: 'polymarket', amount: '5' })).toThrow(
      expect.objectContaining({
        constructor: NotSupportedError,
        message: expect.stringContaining('buildCollateralWrapTxs/buildDepositWalletFundingTx'),
      }),
    );
  });

  it('requires the Hyperliquid venue discriminator at runtime', () => {
    expect(() =>
      client().funding.buildDepositTx({ venue: undefined, amount: '5' } as never),
    ).toThrow(NotSupportedError);
  });

  it('builds the deterministic withdraw3 typed data and caller-posted action envelope', () => {
    expect(
      client().funding.buildWithdrawRequest({
        venue: 'hyperliquid',
        destination: DESTINATION,
        amount: '12.340000',
        timeMs: 1_750_000_000_123,
      }),
    ).toEqual({
      typedData: {
        domain: {
          name: 'HyperliquidSignTransaction',
          version: '1',
          chainId: 0xa4b1,
          verifyingContract: '0x0000000000000000000000000000000000000000',
        },
        types: {
          'HyperliquidTransaction:Withdraw': [
            { name: 'hyperliquidChain', type: 'string' },
            { name: 'destination', type: 'string' },
            { name: 'amount', type: 'string' },
            { name: 'time', type: 'uint64' },
          ],
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' },
          ],
        },
        primaryType: 'HyperliquidTransaction:Withdraw',
        message: {
          hyperliquidChain: 'Mainnet',
          destination: DESTINATION.toLowerCase(),
          amount: '12.34',
          time: 1_750_000_000_123,
        },
      },
      action: {
        type: 'withdraw3',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0xa4b1',
        destination: DESTINATION.toLowerCase(),
        amount: '12.34',
        time: 1_750_000_000_123,
      },
      nonce: 1_750_000_000_123,
      endpointNote: 'POST https://api.hyperliquid.xyz/exchange with {action, nonce, signature}',
    });
  });

  it.each([
    ['destination', { destination: '0xbad', amount: '2', timeMs: 1 }],
    ['amount', { destination: DESTINATION, amount: '1', timeMs: 1 }],
    ['timeMs', { destination: DESTINATION, amount: '2', timeMs: Number.NaN }],
    ['missing timeMs', { destination: DESTINATION, amount: '2', timeMs: undefined }],
  ])('validates withdraw3 %s', (_label, params) => {
    expect(() =>
      client().funding.buildWithdrawRequest({ venue: 'hyperliquid', ...params } as never),
    ).toThrow(ValidationError);
  });

  it('explains why withdrawals of one dollar or less are rejected', () => {
    expect(() =>
      client().funding.buildWithdrawRequest({
        venue: 'hyperliquid',
        destination: DESTINATION,
        amount: '1',
        timeMs: 1,
      }),
    ).toThrow(expect.objectContaining({ message: expect.stringContaining('$1 flat fee') }));
  });
});

describe('Polymarket deposit-wallet funding builders', () => {
  it('returns finite approve then wrap transactions in order', () => {
    const txs = client().funding.buildCollateralWrapTxs({ amount: '25.5', to: OWNER });
    const units = 25_500_000n;

    expect(txs).toEqual([
      {
        to: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',
        data: erc20.encodeFunctionData('approve', [
          '0x93070a847efEf7F70739046A929D47a521F5B8ee',
          units,
        ]),
        value: '0x0',
        chainId: 137,
      },
      {
        to: '0x93070a847efEf7F70739046A929D47a521F5B8ee',
        data: onramp.encodeFunctionData('wrap', [
          '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',
          OWNER,
          units,
        ]),
        value: '0x0',
        chainId: 137,
      },
    ]);
  });

  it('transfers pUSD only to an explicitly supplied valid deposit wallet', () => {
    expect(
      client().funding.buildDepositWalletFundingTx({ depositWallet: DEPOSIT_WALLET, amount: '10' }),
    ).toEqual({
      to: '0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB',
      data: erc20.encodeFunctionData('transfer', [DEPOSIT_WALLET, 10_000_000n]),
      value: '0x0',
      chainId: 137,
    });
    expect(() =>
      client().funding.buildDepositWalletFundingTx({ depositWallet: '0xbad', amount: '10' }),
    ).toThrow(ValidationError);
  });

  it('does not export unverified CREATE2 deposit-wallet derivation', () => {
    expect(fundingExports).not.toHaveProperty('derivePolymarketDepositWallet');
  });

  it('rejects a mismatched venue with that venue registry note', () => {
    expect(() =>
      client().funding.buildCollateralWrapTxs({ venue: 'limitless', amount: '10', to: OWNER }),
    ).toThrow(
      expect.objectContaining({
        constructor: NotSupportedError,
        message: expect.stringContaining('Base native USDC trades from the user wallet'),
      }),
    );
  });
});

describe('SX Bet EIP-2612 permit builder', () => {
  const previous = process.env.SXBET_API_VERSION;
  beforeEach(() => {
    // Every permit below exercises the retained V2 sandbox contract unless it overrides this.
    process.env.SXBET_API_VERSION = 'v2';
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.SXBET_API_VERSION;
    else process.env.SXBET_API_VERSION = previous;
  });

  // V3 removes POST /orders/approve and the TokenTransferProxy approval outright, so this
  // builder must refuse rather than hand back a permit for a dead spender and a dead route.
  describe('v3 refusal', () => {
    const permitParams = {
      owner: OWNER,
      value: '10',
      deadline: '1750000000',
      name: 'USD Coin',
      version: '1',
      nonce: '7',
    } as const;
    it('refuses under SXBET_API_VERSION=v3 and names the successor', () => {
      process.env.SXBET_API_VERSION = 'v3';
      expect(() => client().funding.buildPermitRequest(permitParams)).toThrow(NotSupportedError);
      expect(() => client().funding.buildPermitRequest(permitParams)).toThrow(/depositToProxy/);
    });

    it('still builds when explicitly pinned to a v2 sandbox', () => {
      process.env.SXBET_API_VERSION = 'v2';
      expect(client().funding.buildPermitRequest(permitParams).submission.url).toBe(
        'https://api.sx.bet/orders/approve',
      );
    });

    it('honors an explicit v3 override when the env is pinned to v2', () => {
      // Closes the direct-construction split-brain: someone who builds venue clients with
      // `apiVersion: 'v3'` can tighten an explicit V2 sandbox pin, so the env-only gate never
      // hands them a permit for a spender and route V3 removed.
      process.env.SXBET_API_VERSION = 'v2';
      expect(() =>
        client().funding.buildPermitRequest({ ...permitParams, sxbetApiVersion: 'v3' }),
      ).toThrow(NotSupportedError);
    });

    it('is tighten-only: no param value can switch the gate off under a v3 env', () => {
      // The env is the operator's cutover declaration; application code must not outrank it.
      // With a `??` default any non-nullish value replaced the env and, failing the equality
      // test, disabled the gate — so a caller TIGHTENING with the wrong case ('V3') would
      // have silently re-enabled a dead-spender permit. Each of these must still refuse.
      process.env.SXBET_API_VERSION = 'v3';
      for (const junk of ['V3', 'v3 ', '', 0, false, null, 'v2']) {
        expect(() =>
          client().funding.buildPermitRequest({
            ...permitParams,
            sxbetApiVersion: junk as 'v2' | 'v3',
          }),
        ).toThrow(NotSupportedError);
      }
    });

    it('reports NOT_SUPPORTED as 501, matching the venue-direct surface', () => {
      process.env.SXBET_API_VERSION = 'v3';
      let caught: NotSupportedError | undefined;
      try {
        client().funding.buildPermitRequest(permitParams);
      } catch (error) {
        caught = error as NotSupportedError;
      }
      // One concept, one status: venue-accounts raises 501 for NOT_SUPPORTED too.
      expect(caught).toBeInstanceOf(NotSupportedError);
      expect(caught?.status).toBe(501);
      expect(caught?.code).toBe('NOT_SUPPORTED');
    });
  });

  it('includes tokenAddress in the approve submission body', () => {
    const req = client().funding.buildPermitRequest({
      owner: OWNER,
      value: '10',
      deadline: '1750000000',
      name: 'USD Coin',
      version: '1',
      nonce: '7',
    });
    // POST /orders/approve requires tokenAddress; omitting it 400s at the venue.
    expect(req.submission.body).toMatchObject({
      tokenAddress: '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B',
    });
  });

  it('returns typed data and the caller-submitted approval envelope', () => {
    expect(
      client().funding.buildPermitRequest({
        owner: OWNER,
        value: '10',
        deadline: '1750000000',
        name: 'USD Coin',
        // SX USDC DOMAIN_SEPARATOR() matches version "1"; version() is not implemented.
        version: '1',
        nonce: '7',
      }),
    ).toEqual({
      typedData: {
        domain: {
          name: 'USD Coin',
          version: '1',
          chainId: 4162,
          verifyingContract: '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B',
        },
        types: {
          Permit: [
            { name: 'owner', type: 'address' },
            { name: 'spender', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'nonce', type: 'uint256' },
            { name: 'deadline', type: 'uint256' },
          ],
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' },
          ],
        },
        primaryType: 'Permit',
        message: {
          owner: OWNER,
          spender: '0x38aef22152BC8965bf0af7Cf53586e4b0C4E9936',
          value: '10000000',
          nonce: '7',
          deadline: '1750000000',
        },
      },
      submission: {
        method: 'POST',
        url: 'https://api.sx.bet/orders/approve',
        body: {
          owner: OWNER,
          spender: '0x38aef22152BC8965bf0af7Cf53586e4b0C4E9936',
          tokenAddress: '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B',
          value: '10000000',
          deadline: '1750000000',
          signature: '<caller-signed>',
        },
      },
    });
  });

  it.each(['name', 'version', 'nonce'] as const)(
    'requires the on-chain %s input instead of guessing',
    (field) => {
      const params: Record<string, unknown> = {
        owner: OWNER,
        value: '10',
        deadline: '1750000000',
        name: 'USD Coin',
        version: '1',
        nonce: '7',
      };
      delete params[field];
      expect(() => client().funding.buildPermitRequest(params as never)).toThrow(ValidationError);
    },
  );

  it.each(['0', '-1', '1000000000000.000001', (2n ** 256n - 1n).toString()])(
    'rejects non-finite permit value %s',
    (value) => {
      expect(() =>
        client().funding.buildPermitRequest({
          owner: OWNER,
          value,
          deadline: '1750000000',
          name: 'USD Coin',
          version: '1',
          nonce: '7',
        }),
      ).toThrow(ValidationError);
    },
  );
});
