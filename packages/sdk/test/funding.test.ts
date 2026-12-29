import { describe, expect, it } from '@jest/globals';
import {
  FUNDING_REGISTRY,
  FundingClient,
  LIMITLESS_APPROVAL_CONTRACTS,
  LIMITLESS_KNOWN_SPENDERS,
  NotSupportedError,
  Predictefy,
  ValidationError,
} from '../src/index.js';
import type { BridgeSession, GlidePaymentOption } from '../src/funding/types.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

const GOLDEN_LIMITLESS_ONE_USDC =
  '0x095ea7b300000000000000000000000005c748e2f4dcde0ec9fa8ddc40de6b867f923fa500000000000000000000000000000000000000000000000000000000000f4240';

function client(fn: typeof fetch = async () => ok({})): Predictefy {
  return new Predictefy({ apiKey: 'pk_test', baseUrl: 'https://reads.example.test', fetch: fn });
}

function amountWord(tx: { data: string }): string {
  return tx.data.slice(-64);
}

describe('hosted funding facade', () => {
  it('getRequirements encodes the venue and unwraps the registry entry', async () => {
    const requirements = {
      fundingClass: 'trade_from_wallet',
      bridgeProvider: 'lifi',
      chainId: 8453,
      chainKey: null,
      collateral: { symbol: 'USDC', address: '0xtoken', decimals: 6 },
      approval: null,
      depositStep: null,
      notes: 'wallet path',
    } as const;
    const { fn, calls } = fakeFetch(ok(requirements));

    await expect(client(fn).funding.getRequirements({ venue: 'venue/a' })).resolves.toEqual(
      requirements,
    );
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/funding/venue%2Fa/requirements');
  });

  it('getBridgeQuote sends every hosted quote parameter and preserves transactionRequest', async () => {
    const quote = { id: 'q1', transactionRequest: { to: '0xabc', data: '0x123', value: '0x0' } };
    const { fn, calls } = fakeFetch(ok(quote));

    await expect(
      client(fn).funding.getBridgeQuote({
        fromChain: 1,
        toVenue: 'limitless',
        fromToken: '0xfrom',
        fromAmount: '1000000',
        fromAddress: '0xowner',
        slippage: '0.01',
      }),
    ).resolves.toEqual(quote);
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/bridge/quote');
    expect(Object.fromEntries(params)).toEqual({
      fromChain: '1',
      toVenue: 'limitless',
      fromToken: '0xfrom',
      fromAmount: '1000000',
      fromAddress: '0xowner',
      slippage: '0.01',
    });
  });

  it('preserves provider-native Glide payment-option arrays', async () => {
    const options: GlidePaymentOption[] = [
      {
        payerAccount: '0xowner',
        paymentCurrency: 'eip155:1/erc20:0xfrom',
        paymentAmount: '25.18',
        paymentAmountUSD: '25.18',
        balance: '100',
        balanceUSD: '100',
        currencyName: 'USD Coin',
        currencySymbol: 'USDC',
        currencyLogoUrl: 'https://assets.buildwithglide.com/currencies/usdc.svg',
        chainId: 'eip155:1',
        chainName: 'Ethereum',
        chainLogoUrl: 'https://assets.buildwithglide.com/chains/ethereum.svg',
        transactionAmount: '25',
        transactionCurrency: 'hypercore:mainnet/erc20:0x2000000000000000000000000000000000000000',
        transactionAmountUSD: '25',
        transactionCurrencyName: 'USD Coin',
        transactionCurrencySymbol: 'USDC',
        transactionCurrencyLogoUrl: 'https://assets.buildwithglide.com/currencies/usdc.svg',
        totalFeeUSD: '0.18',
        hasSufficientBalance: true,
      },
    ];
    const { fn } = fakeFetch(ok(options));

    await expect(
      client(fn).funding.getBridgeQuote({
        fromChain: 1,
        toVenue: 'hyperliquid',
        fromToken: '0xfrom',
        fromAmount: '25000000',
        fromAddress: '0xowner',
      }),
    ).resolves.toEqual(options);
  });

  it('getBridgeStatus sends optional routing hints and preserves substates', async () => {
    const status = { status: 'PENDING', substatus: 'WAIT_DESTINATION_TRANSACTION' };
    const { fn, calls } = fakeFetch(ok(status));

    await expect(
      client(fn).funding.getBridgeStatus({
        txHash: '0xhash',
        fromChain: 1,
        toChain: 8453,
        bridge: 'hop',
      }),
    ).resolves.toEqual(status);
    expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toEqual({
      txHash: '0xhash',
      fromChain: '1',
      toChain: '8453',
      bridge: 'hop',
    });
  });

  it('getTransferPlan reads the ordered legs without sending a body', async () => {
    const plan = { fromVenue: 'hyperliquid', toVenue: 'polymarket', legs: [] };
    const { fn, calls } = fakeFetch(ok(plan));

    await expect(
      client(fn).funding.getTransferPlan({
        fromVenue: 'hyperliquid',
        toVenue: 'polymarket',
        amount: 250,
        owner: '0xowner',
        exchange: 'neg_risk',
      }),
    ).resolves.toEqual(plan);
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.body).toBeUndefined();
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/funding/transfer-plan');
    expect(Object.fromEntries(params)).toEqual({
      fromVenue: 'hyperliquid',
      toVenue: 'polymarket',
      amount: '250',
      owner: '0xowner',
      exchange: 'neg_risk',
    });
  });

  it('createBridgeSession posts the caller-selected Glide payment option', async () => {
    const session: BridgeSession = {
      sessionId: '54f7c63b-6055-438a-a5bb-c517fc3f7d2b',
      unsignedTransaction: {
        to: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
        input: '0xa9059cbb',
        value: '0x0',
        chainId: 'eip155:42161',
      },
      paymentAction: 'signAndSendTransaction',
      expiresAt: '2026-08-12T18:35:21.843456874Z',
      paymentAmount: '5',
      totalFeeUSD: '0.624057052101100089',
    };
    const params = {
      fromChain: 1,
      fromToken: '0xfrom',
      fromAmount: '25000000',
      fromAddress: '0xowner',
      toVenue: 'sxbet',
      paymentCurrency: 'eip155:1/erc20:0xfrom',
    } as const;
    const { fn, calls } = fakeFetch(ok(session));

    await expect(client(fn).funding.createBridgeSession(params)).resolves.toEqual(session);
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/bridge/session');
    expect(calls[0]!.method).toBe('POST');
    expect(JSON.parse(calls[0]!.body!)).toEqual(params);
  });

  it('getBridgeSession encodes the id and preserves Glide status fields', async () => {
    const status: BridgeSession = {
      sessionId: 'session/one',
      unsignedTransaction: null,
      paymentStatus: 'paid',
      sponsoredTransactionStatus: 'success',
    };
    const { fn, calls } = fakeFetch(ok(status));

    await expect(client(fn).funding.getBridgeSession('session/one')).resolves.toEqual(status);
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/bridge/session/session%2Fone');
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.body).toBeUndefined();
  });

  it('updateBridgeSessionPayment reports the caller-broadcast transaction hash', async () => {
    const update = { success: true };
    const params = {
      paymentTransactionHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
    };
    const { fn, calls } = fakeFetch(ok(update));

    await expect(
      client(fn).funding.updateBridgeSessionPayment('session/one', params),
    ).resolves.toEqual(update);
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/bridge/session/session%2Fone/payment');
    expect(calls[0]!.method).toBe('POST');
    expect(JSON.parse(calls[0]!.body!)).toEqual(params);
  });

  it('adds the funding namespace without changing the account namespace', () => {
    const sdk = client();
    expect(sdk.funding).toBeInstanceOf(FundingClient);
    expect(sdk.account).toBeDefined();
  });
});

describe('finite ERC-20 approval builder', () => {
  it('matches the pinned limitless one-USDC calldata golden vector', () => {
    expect(client().funding.buildApprovalTx({ venue: 'limitless', amount: '1' })).toEqual({
      to: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      data: GOLDEN_LIMITLESS_ONE_USDC,
      value: '0x0',
      chainId: 8453,
    });
  });

  it('uses limitless 6 decimals exactly', () => {
    const limitless = client().funding.buildApprovalTx({ venue: 'limitless', amount: '1.25' });

    expect(amountWord(limitless)).toBe(1_250_000n.toString(16).padStart(64, '0'));
    expect(limitless.chainId).toBe(8453);
  });

  it('approves six-decimal pUSD to the standard Polymarket V2 exchange', () => {
    const polymarket = client().funding.buildApprovalTx({ venue: 'polymarket', amount: '1.25' });

    expect(polymarket.to).toBe('0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB');
    expect(polymarket.data.slice(10, 74)).toBe(
      'e111180000d2663c0091e4f400237545b87b996b'.padStart(64, '0'),
    );
    expect(amountWord(polymarket)).toBe(1_250_000n.toString(16).padStart(64, '0'));
    expect(polymarket.chainId).toBe(137);
  });

  it.each([
    ['rain', 'per-market'],
    ['opinion', 'market-derived'],
  ])('requires marketSpender for %s (%s)', (venue, placeholder) => {
    expect(() => client().funding.buildApprovalTx({ venue, amount: '1' })).toThrow(
      expect.objectContaining({
        constructor: ValidationError,
        message: `${placeholder} approval requires marketSpender`,
      }),
    );
  });

  it('validates and encodes an explicit dynamic market spender', () => {
    const spender = '0x1111111111111111111111111111111111111111';
    const tx = client().funding.buildApprovalTx({
      venue: 'rain',
      amount: '2',
      marketSpender: spender,
    });
    expect(tx.data.slice(10, 74)).toBe(spender.slice(2).padStart(64, '0'));
    expect(() =>
      client().funding.buildApprovalTx({ venue: 'rain', amount: '2', marketSpender: '0xbad' }),
    ).toThrow(ValidationError);
  });

  it.each<[string, string | undefined, string]>([
    ['default', undefined, '0x8BC070BEdAB741406F4B1Eb65A72bee27894B689'],
    ...[
      '0x8BC070BEdAB741406F4B1Eb65A72bee27894B689',
      '0x365fb81bd4A24D6303cd2F19c349dE6894D8d58A',
      '0x6bEb5a40C032AFc305961162d8204CDA16DECFa5',
      '0x8A289d458f5a134bA40015085A8F50Ffb681B41d',
    ].flatMap((spender): [string, string, string][] => [
      ['checksummed', spender, spender],
      ['upper-cased', `0x${spender.slice(2).toUpperCase()}`, spender],
    ]),
  ])('approves the %s Predict.fun exchange (%s)', (_name, marketSpender, expected) => {
    const tx = client().funding.buildApprovalTx({
      venue: 'predictfun',
      amount: '1',
      marketSpender,
    });
    expect(tx.to).toBe('0x55d398326f99059fF775485246999027B3197955');
    expect(tx.data.slice(10, 74)).toBe(expected.slice(2).toLowerCase().padStart(64, '0'));
    expect(amountWord(tx)).toBe((10n ** 18n).toString(16).padStart(64, '0'));
    expect(tx.chainId).toBe(56);
  });

  it.each([
    ['unverified address', '0x1111111111111111111111111111111111111111'],
    ['one-nibble lookalike', '0x8BC070BEdAB741406F4B1Eb65A72bee27894B688'],
    ['short address', '0xbad'],
    ['padded exchange', ' 0x8BC070BEdAB741406F4B1Eb65A72bee27894B689'],
    ['empty string', ''],
    ['null', null],
  ])('refuses a Predict.fun marketSpender that is an %s', (_name, marketSpender) => {
    expect(() =>
      client().funding.buildApprovalTx({
        venue: 'predictfun',
        amount: '1',
        marketSpender: marketSpender as string,
      }),
    ).toThrow(ValidationError);
  });

  describe('Limitless selectable spenders (APPR-03 and APPR-04)', () => {
    const LIMITLESS_STANDARD_EXCHANGE = '0x05c748E2f4DcDe0ec9Fa8DDc40DE6b867f923fa5';
    const LIMITLESS_NEGRISK_EXCHANGE = '0xe3E00BA3a9888d1DE4834269f62ac008b4BB5C47';
    const LIMITLESS_STANDARD_FEE_MODULE = '0x7B6ffe5bA8B5ec7afB0AaBaE629D12dA5bC62565';
    const LIMITLESS_NEGRISK_FEE_MODULE = '0x01b7dF643247B377D5c39FcC40b9c28B4A827524';

    const build = (marketSpender?: unknown, amount = '1') =>
      client().funding.buildApprovalTx({
        venue: 'limitless',
        amount,
        marketSpender: marketSpender as string | undefined,
      });

    it.each<[string, string | undefined, string]>([
      ['default standard exchange (omitted)', undefined, LIMITLESS_STANDARD_EXCHANGE],
      ...(
        [
          ['standard exchange', LIMITLESS_STANDARD_EXCHANGE],
          ['NegRisk exchange', LIMITLESS_NEGRISK_EXCHANGE],
          ['standard collateral fee module', LIMITLESS_STANDARD_FEE_MODULE],
          ['NegRisk collateral fee module', LIMITLESS_NEGRISK_FEE_MODULE],
        ] as const
      ).flatMap(([label, spender]): [string, string, string][] => [
        [`${label} (checksummed)`, spender, spender],
        [`${label} (lowercase)`, spender.toLowerCase(), spender],
        [`${label} (uppercase)`, `0x${spender.slice(2).toUpperCase()}`, spender],
      ]),
    ])('approves the verified Limitless %s', (_label, marketSpender, expected) => {
      const tx = build(marketSpender, '1');
      expect(tx).toEqual({
        to: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        data: `0x095ea7b3${expected.slice(2).toLowerCase().padStart(64, '0')}${1_000_000n.toString(16).padStart(64, '0')}`,
        value: '0x0',
        chainId: 8453,
      });
      expect('warning' in tx).toBe(false);
    });

    it('exports the verified Base Limitless approval contracts and spender allowlist', () => {
      expect(LIMITLESS_APPROVAL_CONTRACTS).toEqual({
        chainId: 8453,
        usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        exchange: LIMITLESS_STANDARD_EXCHANGE,
        negRiskExchange: LIMITLESS_NEGRISK_EXCHANGE,
        feeModule: LIMITLESS_STANDARD_FEE_MODULE,
        negRiskFeeModule: LIMITLESS_NEGRISK_FEE_MODULE,
      });
      expect(LIMITLESS_KNOWN_SPENDERS).toEqual([
        LIMITLESS_STANDARD_EXCHANGE,
        LIMITLESS_NEGRISK_EXCHANGE,
        LIMITLESS_STANDARD_FEE_MODULE,
        LIMITLESS_NEGRISK_FEE_MODULE,
      ]);
      expect(FUNDING_REGISTRY.limitless?.approval?.note).toContain(LIMITLESS_NEGRISK_EXCHANGE);
      expect(FUNDING_REGISTRY.limitless?.approval?.note).toContain(LIMITLESS_STANDARD_FEE_MODULE);
      expect(FUNDING_REGISTRY.limitless?.approval?.note).toContain(LIMITLESS_NEGRISK_FEE_MODULE);
    });

    it.each<[string, string]>([
      ['unknown address', '0x1111111111111111111111111111111111111111'],
      ['zero address', '0x0000000000000000000000000000000000000000'],
      ['standard exchange one-nibble lookalike', '0x05c748E2f4DcDe0ec9Fa8DDc40DE6b867f923fa4'],
      ['NegRisk exchange one-nibble lookalike', '0xe3E00BA3a9888d1DE4834269f62ac008b4BB5C46'],
      ['standard fee module one-nibble lookalike', '0x7B6ffe5bA8B5ec7afB0AaBaE629D12dA5bC62564'],
      ['NegRisk fee module one-nibble lookalike', '0x01b7dF643247B377D5c39FcC40b9c28B4A827523'],
      ['Polymarket spender on Limitless', '0xE111180000d2663C0091e4f400237545B87B996B'],
    ])(
      'refuses an unverified Limitless marketSpender (%s) without suggesting the fixed standard exchange',
      (_label, marketSpender) => {
        for (const amount of ['1', 'max']) {
          let caught: unknown;
          try {
            build(marketSpender, amount);
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(ValidationError);
          expect((caught as ValidationError).message).toBe(
            'marketSpender is not a verified spender for limitless',
          );
          expect((caught as ValidationError).message).not.toContain(LIMITLESS_STANDARD_EXCHANGE);
        }
      },
    );

    it.each<[string, unknown]>([
      ['short address', '0xbad'],
      ['leading space', ` ${LIMITLESS_NEGRISK_EXCHANGE}`],
      ['trailing space', `${LIMITLESS_STANDARD_FEE_MODULE} `],
      ['empty string', ''],
      ['null', null],
      ['number', 123],
      ['sparse array', Array(1)],
      ['toString-spoofed object', { toString: () => LIMITLESS_NEGRISK_EXCHANGE }],
    ])('refuses a malformed Limitless marketSpender (%s)', (_label, marketSpender) => {
      expect(() => build(marketSpender)).toThrow(
        expect.objectContaining({
          constructor: ValidationError,
          message: 'marketSpender must be a 0x-prefixed address',
        }),
      );
    });
  });

  describe.each([['polymarket', '0xE111180000d2663C0091e4f400237545B87B996B']])(
    'fixed spender venue %s',
    (venue, fixed) => {
      const build = (marketSpender?: string, amount = '1') =>
        client().funding.buildApprovalTx({ venue, amount, marketSpender });

      it('approves the fixed spender when marketSpender is omitted or matches in any case', () => {
        const expected = client().funding.buildApprovalTx({ venue, amount: '1' });
        expect(expected.data.slice(10, 74)).toBe(fixed.slice(2).toLowerCase().padStart(64, '0'));
        for (const spender of [
          undefined,
          fixed,
          fixed.toLowerCase(),
          `0x${fixed.slice(2).toUpperCase()}`,
        ]) {
          expect(build(spender)).toEqual(expected);
        }
      });

      it.each(['1', 'max'])('refuses a different marketSpender for amount %s', (amount) => {
        expect(() => build('0x1111111111111111111111111111111111111111', amount)).toThrow(
          expect.objectContaining({
            constructor: ValidationError,
            message: `marketSpender must match the fixed ${venue} spender ${fixed}, or be omitted`,
          }),
        );
      });

      it.each([
        ['short address', '0xbad'],
        ['padded address', ` ${fixed}`],
        ['empty string', ''],
        ['null', null],
      ])('refuses a malformed marketSpender (%s)', (_name, marketSpender) => {
        expect(() => build(marketSpender as string)).toThrow(
          expect.objectContaining({
            constructor: ValidationError,
            message: 'marketSpender must be a 0x-prefixed address',
          }),
        );
      });
    },
  );

  it.each(['kalshi', 'gemini', 'smarkets', 'polymarket_us', 'myriad'])(
    'rejects the excluded venue %s with its registry note',
    (venue) => {
      expect(() => client().funding.buildApprovalTx({ venue, amount: '1' })).toThrow(
        NotSupportedError,
      );
    },
  );

  it('rejects the permit path with an actionable message', () => {
    expect(() => client().funding.buildApprovalTx({ venue: 'sxbet', amount: '10' })).toThrow(
      expect.objectContaining({
        constructor: NotSupportedError,
        message: expect.stringContaining('SxbetAccountClient.depositToProxy'),
      }),
    );
  });

  it.each([
    ['zero', '0'],
    ['negative', '-1'],
    ['over-cap', '1000000000000.000001'],
    ['MAX_UINT', (2n ** 256n - 1n).toString()],
    ['unsafe number', Number.MAX_SAFE_INTEGER + 1],
  ])('rejects %s amounts and never emits an infinite allowance', (_name, amount) => {
    expect(() => client().funding.buildApprovalTx({ venue: 'limitless', amount })).toThrow(
      ValidationError,
    );
  });
});
