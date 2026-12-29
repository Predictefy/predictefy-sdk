// rain-venue-account.test.ts — fixed Rain calldata/signing vectors and origin isolation.
import { runInNewContext } from 'node:vm';
import { describe, expect, it, jest } from '@jest/globals';
import { AbiCoder, Interface, Transaction, keccak256 } from 'ethers';
import {
  NetworkError,
  NotSupportedError,
  Predictefy,
  PredictefyError,
  DEFAULT_RAIN_API_URL,
  buildRainApprovalTransaction,
  buildRainCancelTransaction,
  buildRainOrderTransaction,
  createVenueAccountsClient,
  resolveRainApiUrl,
  signRainTransaction,
} from '../src/index.js';
import type { RainCreateOrderParams } from '../src/index.js';
import { ok } from './helpers.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const MARKET_CONTRACT = '0x1111111111111111111111111111111111111111';
const USDT = '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9';
const READS = 'https://reads.example.test';
const RAIN_API = 'https://rain.example.test';
const RPC = 'https://rpc.example.test';
const coder = AbiCoder.defaultAbiCoder();
const tradeInterface = new Interface([
  'function baseToken() view returns (address)',
  'function baseTokenDecimals() view returns (uint256)',
]);
const erc20Interface = new Interface([
  'function allowance(address,address) view returns (uint256)',
]);

// 2100-01-01T00:00:00Z — an absolute Unix-seconds deadline that keeps the vectors byte-exact.
const FUTURE_DEADLINE = 4_102_444_800;
const MARKET_PROTECTION = { minOut: 9_000_000n, deadline: FUTURE_DEADLINE };
// v2: client-side trading encodes the source-verified V2 interface, and refuses v1 markets
// because their execution selectors differ.
const MARKET_BUY: RainCreateOrderParams = {
  marketId: 'rain:v2:market-123',
  outcomeId: 'rain:v2:market-123:2',
  side: 'buy',
  type: 'market',
  amount: 12.5,
  optionSide: 1,
  protection: MARKET_PROTECTION,
};
/** The protected market build the client signs, reused by the calldata and signing vectors. */
const MARKET_BUY_BUILD = {
  contractAddress: MARKET_CONTRACT,
  choiceIndex: 2,
  side: 'buy',
  type: 'market',
  amount: 12.5,
  decimals: 6,
  optionSide: 1,
  protection: MARKET_PROTECTION,
} as const;

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Rain API origin', () => {
  const savedRainApiUrl = process.env.RAIN_API_URL;

  afterEach(() => {
    if (savedRainApiUrl === undefined) delete process.env.RAIN_API_URL;
    else process.env.RAIN_API_URL = savedRainApiUrl;
  });

  it('defaults published consumers to prod2 and supports the RAIN_API_URL escape hatch', () => {
    delete process.env.RAIN_API_URL;
    expect(DEFAULT_RAIN_API_URL).toBe('https://prod2-api.rain.one');
    expect(resolveRainApiUrl()).toBe(DEFAULT_RAIN_API_URL);
    expect(resolveRainApiUrl('v1')).toBe('https://prod-api.rain.one');

    process.env.RAIN_API_URL = 'https://rain-rollback.example.test/';
    expect(resolveRainApiUrl()).toBe('https://rain-rollback.example.test');
  });
});

describe('Rain fixed transaction vectors', () => {
  it('encodes market-buy, limit-buy, limit-sell, and approval calldata', () => {
    // Protected market buy: enterOption(option,optionSide,amount,minSharesOut,deadline).
    expect(buildRainOrderTransaction(MARKET_BUY_BUILD).data).toBe(
      '0xa24890000000000000000000000000000000000000000000000000000000000000000002' +
        '0000000000000000000000000000000000000000000000000000000000000001' +
        '0000000000000000000000000000000000000000000000000000000000bebc20' +
        '0000000000000000000000000000000000000000000000000000000000895440' +
        '00000000000000000000000000000000000000000000000000000000f4865700',
    );
    // Verified V2 limit: placeBuyOrder(option,optionSide,price,amount,postOnly).
    expect(
      buildRainOrderTransaction({
        contractAddress: MARKET_CONTRACT,
        choiceIndex: 2,
        side: 'buy',
        type: 'limit',
        amount: 12.5,
        price: 0.42,
        decimals: 6,
        optionSide: 1,
      }).data,
    ).toBe(
      '0xf3e41a9000000000000000000000000000000000000000000000000000000000000000' +
        '020000000000000000000000000000000000000000000000000000000000000001000000' +
        '00000000000000000000000000000000000000000005d423c655aa000000000000000000' +
        '00000000000000000000000000000000000000000000bebc200000000000000000000000' +
        '000000000000000000000000000000000000000000',
    );
    expect(
      buildRainOrderTransaction({
        contractAddress: MARKET_CONTRACT,
        choiceIndex: 2,
        side: 'sell',
        type: 'limit',
        amount: 12.5,
        price: 0.42,
        decimals: 6,
        optionSide: 1,
      }).data,
    ).toBe(
      '0x7fed523300000000000000000000000000000000000000000000000000000000000000' +
        '020000000000000000000000000000000000000000000000000000000000000001000000' +
        '00000000000000000000000000000000000000000005d423c655aa000000000000000000' +
        '00000000000000000000000000000000000000000000bebc200000000000000000000000' +
        '000000000000000000000000000000000000000000',
    );
    expect(buildRainApprovalTransaction(USDT, MARKET_CONTRACT, 12_500_000n).data).toBe(
      '0x095ea7b30000000000000000000000001111111111111111111111111111111111111111' +
        '0000000000000000000000000000000000000000000000000000000000bebc20',
    );
    expect(() => buildRainApprovalTransaction(USDT, MARKET_CONTRACT, 0n)).toThrow(
      'Rain approval amount must be finite',
    );
    expect(() => buildRainApprovalTransaction(USDT, MARKET_CONTRACT, 10n ** 18n + 1n)).toThrow(
      'Rain approval amount must be finite',
    );
    // Verified V2 cancel: one scalar option plus three parallel one-element arrays.
    expect(
      buildRainCancelTransaction({
        contractAddress: MARKET_CONTRACT,
        side: 'buy',
        choiceIndex: 2,
        optionSide: 1,
        price1e18: 420_000_000_000_000_000n,
        rainOrderId: 99n,
      }).data,
    ).toBe(
      '0x74be5a8e00000000000000000000000000000000000000000000000000000000000000' +
        '020000000000000000000000000000000000000000000000000000000000000080000000' +
        '00000000000000000000000000000000000000000000000000000000c000000000000000' +
        '000000000000000000000000000000000000000000000001000000000000000000000000' +
        '000000000000000000000000000000000000000001000000000000000000000000000000' +
        '000000000000000000000000000000000100000000000000000000000000000000000000' +
        '000000000000000000000000010000000000000000000000000000000000000000000000' +
        '0005d423c655aa0000000000000000000000000000000000000000000000000000000000' +
        '000000000100000000000000000000000000000000000000000000000000000000000000' +
        '63',
    );
  });

  it('signs a deterministic Arbitrum raw transaction', async () => {
    const tx = buildRainOrderTransaction(MARKET_BUY_BUILD);

    await expect(
      signRainTransaction(PRIVATE_KEY, {
        ...tx,
        nonce: 7,
        gasPrice: 100_000_000n,
        gasLimit: 210_000n,
      }),
    ).resolves.toBe(
      '0xf9010c078405f5e1008303345094111111111111111111111111111111111111111180' +
        'b8a4a2489000000000000000000000000000000000000000000000000000000000000000' +
        '000200000000000000000000000000000000000000000000000000000000000000010000' +
        '000000000000000000000000000000000000000000000000000000bebc20000000000000' +
        '000000000000000000000000000000000000000000000089544000000000000000000000' +
        '000000000000000000000000000000000000f486570083014985a0b998b1ecffd7db15e8' +
        'e2c1a8e07bc8f997524f519238be300dc28808c73ac2d3a02b6d1c45bca711f49c6aef43' +
        '3b29b6b59ca5fbb23bef3ef5023cd63932274ee4',
    );
  });
});

describe('Rain client-side trading', () => {
  it('approves USDT and submits the locally signed order only to the configured RPC', async () => {
    const calls: Array<{ url: string; body?: string; redirect?: RequestInit['redirect'] }> = [];
    let nonce = 0;
    const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, body, redirect: init?.redirect });
      if (url.startsWith(RAIN_API)) {
        return json({ data: { details: { contractAddress: MARKET_CONTRACT } } });
      }
      const request = JSON.parse(body ?? '{}') as { id: number; method: string; params: unknown[] };
      if (request.method === 'eth_chainId') return json({ id: request.id, result: '0xa4b1' });
      if (request.method === 'eth_call') {
        const call = request.params[0] as { data: string };
        if (call.data === tradeInterface.encodeFunctionData('baseToken')) {
          return json({ id: request.id, result: coder.encode(['address'], [USDT]) });
        }
        if (call.data === tradeInterface.encodeFunctionData('baseTokenDecimals')) {
          return json({ id: request.id, result: coder.encode(['uint256'], [1_000_000n]) });
        }
        expect(call.data.startsWith(erc20Interface.getFunction('allowance')!.selector)).toBe(true);
        return json({ id: request.id, result: coder.encode(['uint256'], [0n]) });
      }
      if (request.method === 'eth_getTransactionCount') {
        return json({ id: request.id, result: `0x${(nonce++).toString(16)}` });
      }
      if (request.method === 'eth_gasPrice') return json({ id: request.id, result: '0x5f5e100' });
      if (request.method === 'eth_estimateGas') return json({ id: request.id, result: '0x33450' });
      if (request.method === 'eth_sendRawTransaction') {
        return json({ id: request.id, result: keccak256(request.params[0] as string) });
      }
      if (request.method === 'eth_getTransactionReceipt') {
        return json({ id: request.id, result: { status: '0x1', logs: [] } });
      }
      throw new Error(`unexpected RPC method ${request.method}`);
    });
    const accounts = createVenueAccountsClient({
      fetchImpl,
      rainApiUrl: RAIN_API,
      venueCredentials: { rain: { privateKey: PRIVATE_KEY, rpcUrl: RPC } },
      clock: () => 1_700_000_000_000,
    });

    await expect(
      accounts.rain.createOrder({
        ...MARKET_BUY,
        protection: { ...MARKET_PROTECTION, minOut: 0n },
      }),
    ).rejects.toMatchObject({ code: 'RAIN_SLIPPAGE_REQUIRED' });
    expect(calls.some((call) => call.body?.includes('eth_sendRawTransaction'))).toBe(false);

    const order = await accounts.rain.createOrder(MARKET_BUY);

    expect(calls.some((call) => call.url === `${RAIN_API}/pools/pool/market-123`)).toBe(true);
    // The market lookup and every JSON-RPC call refuse redirects so a signed raw transaction
    // can never be replayed to another origin.
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.map((call) => call.redirect)).toEqual(calls.map(() => 'error'));
    const rpcCalls = calls.filter((call) => call.url === RPC);
    const sends = rpcCalls
      .map((call) => JSON.parse(call.body ?? '{}') as { method: string; params: string[] })
      .filter((call) => call.method === 'eth_sendRawTransaction');
    expect(sends).toHaveLength(2);
    expect(Transaction.from(sends[0]!.params[0]).data).toBe(
      buildRainApprovalTransaction(USDT, MARKET_CONTRACT, 12_500_000n).data,
    );
    expect(Transaction.from(sends[1]!.params[0]).data).toBe(
      buildRainOrderTransaction(MARKET_BUY_BUILD).data,
    );
    expect(order).toMatchObject({
      marketId: MARKET_BUY.marketId,
      outcomeId: MARKET_BUY.outcomeId,
      side: 'buy',
      type: 'market',
      status: 'filled',
      filled: 12.5,
      remaining: 0,
      timestamp: 1_700_000_000_000,
      chain: 'arbitrum',
    });
  });

  it('encodes a market sell as the protected sellOption, not a refusal', () => {
    // The old "Rain has no AMM market-sell" refusal was contradicted by the verified source:
    // sellOption exists and takes the same protected shape as enterOption.
    expect(buildRainOrderTransaction({ ...MARKET_BUY_BUILD, side: 'sell' }).data.slice(0, 10)).toBe(
      '0x25f44ecb',
    );
  });

  it('still refuses to cancel an atomic market order', async () => {
    const accounts = createVenueAccountsClient({
      venueCredentials: { rain: { privateKey: PRIVATE_KEY, rpcUrl: RPC } },
    });
    const marketOrderId = `rain:${MARKET_CONTRACT}:buy:2:1:0:0:0x${'22'.repeat(32)}`;

    await expect(accounts.rain.cancelOrder(marketOrderId)).rejects.toMatchObject({
      constructor: NotSupportedError,
      code: 'NOT_SUPPORTED',
      message: expect.stringMatching(/atomic and cannot be canceled/i),
    });
  });

  it('cancels a resting limit order directly on Rain', async () => {
    const signed: string[] = [];
    const fetchImpl = jest.fn<typeof fetch>(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as {
        id: number;
        method: string;
        params: unknown[];
      };
      if (request.method === 'eth_chainId') return json({ id: request.id, result: '0xa4b1' });
      if (request.method === 'eth_getTransactionCount') {
        return json({ id: request.id, result: '0x7' });
      }
      if (request.method === 'eth_gasPrice') return json({ id: request.id, result: '0x5f5e100' });
      if (request.method === 'eth_estimateGas') return json({ id: request.id, result: '0x33450' });
      if (request.method === 'eth_sendRawTransaction') {
        signed.push(request.params[0] as string);
        return json({ id: request.id, result: keccak256(request.params[0] as string) });
      }
      if (request.method === 'eth_getTransactionReceipt') {
        return json({ id: request.id, result: { status: '0x1', logs: [] } });
      }
      throw new Error(`unexpected RPC method ${request.method}`);
    });
    const accounts = createVenueAccountsClient({
      fetchImpl,
      venueCredentials: { rain: { privateKey: PRIVATE_KEY, rpcUrl: RPC } },
      clock: () => 1_700_000_000_000,
    });
    // 8-part id: the optionSide segment (here 2 = NO) is what makes a V2 cancel encodable.
    const orderId =
      `rain:${MARKET_CONTRACT}:buy:2:2:420000000000000000:99:` + `0x${'22'.repeat(32)}`;

    const canceled = await accounts.rain.cancelOrder(orderId);

    expect(signed).toHaveLength(1);
    expect(Transaction.from(signed[0]).data).toBe(
      buildRainCancelTransaction({
        contractAddress: MARKET_CONTRACT,
        side: 'buy',
        choiceIndex: 2,
        optionSide: 2,
        price1e18: 420_000_000_000_000_000n,
        rainOrderId: 99n,
      }).data,
    );
    expect(canceled).toMatchObject({
      id: orderId,
      side: 'buy',
      type: 'limit',
      price: 0.42,
      status: 'canceled',
      chain: 'arbitrum',
    });
  });

  it('never sends the Rain key or signed artifacts to a Predictefy origin', async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    const signedArtifacts: string[] = [];
    let nonce = 0;
    const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, body });
      if (url.startsWith(READS)) return ok([]);
      if (url.startsWith(RAIN_API)) {
        return json({ data: { details: { contractAddress: MARKET_CONTRACT } } });
      }
      const request = JSON.parse(body ?? '{}') as { id: number; method: string; params: unknown[] };
      if (request.method === 'eth_chainId') return json({ id: request.id, result: '0xa4b1' });
      if (request.method === 'eth_call') {
        const call = request.params[0] as { data: string };
        if (call.data === tradeInterface.encodeFunctionData('baseToken')) {
          return json({ id: request.id, result: coder.encode(['address'], [USDT]) });
        }
        if (call.data === tradeInterface.encodeFunctionData('baseTokenDecimals')) {
          return json({ id: request.id, result: coder.encode(['uint256'], [6n]) });
        }
        return json({ id: request.id, result: coder.encode(['uint256'], [(1n << 256n) - 1n]) });
      }
      if (request.method === 'eth_getTransactionCount') {
        return json({ id: request.id, result: `0x${(nonce++).toString(16)}` });
      }
      if (request.method === 'eth_gasPrice') return json({ id: request.id, result: '0x5f5e100' });
      if (request.method === 'eth_estimateGas') return json({ id: request.id, result: '0x33450' });
      if (request.method === 'eth_sendRawTransaction') {
        signedArtifacts.push(request.params[0] as string);
        return json({ id: request.id, result: keccak256(request.params[0] as string) });
      }
      if (request.method === 'eth_getTransactionReceipt') {
        return json({ id: request.id, result: { status: '0x1', logs: [] } });
      }
      throw new Error(`unexpected RPC method ${request.method}`);
    });
    const sdk = new Predictefy({
      apiKey: 'pk_reads',
      baseUrl: READS,
      rainApiUrl: RAIN_API,
      fetch: fetchImpl,
      venueFetch: fetchImpl,
      venueCredentials: { rain: { privateKey: PRIVATE_KEY, rpcUrl: RPC } },
    });

    await sdk.accounts.rain.createOrder(MARKET_BUY);
    await sdk.rain.fetchMarkets({ limit: 1 });

    expect(signedArtifacts).toHaveLength(1);
    const predictefyWire = JSON.stringify(calls.filter((call) => call.url.startsWith(READS)));
    expect(predictefyWire).not.toContain(PRIVATE_KEY);
    expect(predictefyWire).not.toContain(signedArtifacts[0]!);
    expect(calls.filter((call) => call.url.startsWith(READS))).toHaveLength(1);
  });

  it('maps a non-JSON 200 market lookup to a typed NetworkError instead of a SyntaxError', async () => {
    const fetchImpl = jest.fn<typeof fetch>(
      async () =>
        new Response('<html>maintenance</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl,
      rainApiUrl: RAIN_API,
      venueCredentials: { rain: { privateKey: PRIVATE_KEY, rpcUrl: RPC } },
      clock: () => 1_700_000_000_000,
    });

    const failure: unknown = await accounts.rain.createOrder(MARKET_BUY).catch((error) => error);

    expect(failure).toBeInstanceOf(NetworkError);
    expect(failure).toMatchObject({
      code: 'VENUE_INVALID_RESPONSE',
      retryable: false,
      exchange: 'Rain',
    });
    expect(failure).not.toBeInstanceOf(SyntaxError);
    expect(fetchImpl.mock.calls[0]![1]).toMatchObject({ redirect: 'error' });
  });

  it.each<[string, () => Promise<void>]>([
    ['resolves', () => Promise.resolve()],
    [
      'throws synchronously',
      () => {
        throw new Error('cancel failed');
      },
    ],
    [
      'rejects in another realm',
      () => runInNewContext('Promise.reject(new Error("cancel failed"))') as Promise<void>,
    ],
    [
      'returns a thenable with a throwing getter',
      () =>
        ({
          get then(): never {
            throw new Error('cancel failed');
          },
        }) as unknown as Promise<void>,
    ],
    ['stays pending', () => new Promise<void>(() => {})],
  ])(
    'cancels an unread market lookup error body and preserves the HTTP error when cancel %s',
    async (_name, cancelBody) => {
      const response = new Response('unread', { status: 503 });
      const cancel = jest.spyOn(response.body!, 'cancel').mockImplementation(cancelBody);
      const fetchImpl = jest.fn<typeof fetch>().mockResolvedValue(response);
      const accounts = createVenueAccountsClient({
        fetchImpl,
        rainApiUrl: RAIN_API,
        venueCredentials: { rain: { privateKey: PRIVATE_KEY, rpcUrl: RPC } },
      });

      await expect(accounts.rain.createOrder(MARKET_BUY)).rejects.toMatchObject({
        constructor: PredictefyError,
        status: 503,
        code: 'VENUE_HTTP_ERROR',
        message: 'Rain venue request failed with HTTP 503',
        retryable: true,
        exchange: 'Rain',
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(response.bodyUsed).toBe(false);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl).toHaveBeenCalledWith(
        `${RAIN_API}/pools/pool/market-123`,
        expect.objectContaining({ method: 'GET', redirect: 'error' }),
      );
    },
  );

  it('rejects RPC redirects and reads the JSON error on a non-2xx response', async () => {
    const response = Response.json({ error: { message: 'RPC unavailable' } }, { status: 503 });
    const fetchImpl = jest.fn<typeof fetch>().mockResolvedValue(response);
    const rpcUrl = `${RPC}/?api_key=test-key`;
    const accounts = createVenueAccountsClient({
      fetchImpl,
      venueCredentials: { rain: { privateKey: PRIVATE_KEY, rpcUrl } },
    });
    const orderId = `rain:${MARKET_CONTRACT}:buy:2:2:420000000000000000:99:0x${'22'.repeat(32)}`;

    await expect(accounts.rain.cancelOrder(orderId)).rejects.toMatchObject({
      status: 503,
      code: 'VENUE_RPC_ERROR',
      message: 'Rain RPC eth_chainId failed: RPC unavailable',
    });
    expect(response.bodyUsed).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      rpcUrl,
      expect.objectContaining({ method: 'POST', redirect: 'error' }),
    );
  });

  it('keeps an interrupted market lookup body as a retryable transport error', async () => {
    const interrupted = new TypeError('terminated');
    const fetchImpl = jest.fn<typeof fetch>(
      async () =>
        new Response(new ReadableStream({ start: (controller) => controller.error(interrupted) })),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl,
      rainApiUrl: RAIN_API,
      venueCredentials: { rain: { privateKey: PRIVATE_KEY, rpcUrl: RPC } },
      clock: () => 1_700_000_000_000,
    });

    const failure: unknown = await accounts.rain.createOrder(MARKET_BUY).catch((error) => error);

    expect(failure).not.toMatchObject({ code: 'VENUE_INVALID_RESPONSE' });
    expect(failure).toBe(interrupted);
  });

  it('keeps the RPC key out of an RPC-authored error message', async () => {
    const rpcUrl = `${RPC}/v2/rain-rpc-key`;
    const fetchImpl = jest.fn<typeof fetch>(async () =>
      Response.json({ error: { message: `quota exceeded for ${rpcUrl}` } }, { status: 429 }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl,
      venueCredentials: { rain: { privateKey: PRIVATE_KEY, rpcUrl } },
    });
    const orderId = `rain:${MARKET_CONTRACT}:buy:2:2:420000000000000000:99:0x${'22'.repeat(32)}`;

    await expect(accounts.rain.cancelOrder(orderId)).rejects.toMatchObject({
      code: 'VENUE_RPC_ERROR',
      message: 'Rain RPC eth_chainId failed: quota exceeded for (redacted)',
    });
  });
});
