import { describe, expect, it, jest } from '@jest/globals';
import { AbiCoder, Transaction, Wallet, getAddress, id, keccak256, zeroPadValue } from 'ethers';
import { RainAccountClient, ValidationError } from '../src/index.js';
import type { RainCreateOrderParams } from '../src/index.js';

const CONTRACT = '0x769949C6b3Ecb459E6EF3d001b1E728855cEBd7A';
const USDT = '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9';
const API = 'https://rain.example.test';
const NATIVE = `v2:${CONTRACT}`;
const MARKET = `rain:${NATIVE}`;
const WALLET = new Wallet(`0x${'11'.repeat(32)}`);
const PRICE = 420_000_000_000_000_000n;
const AMOUNT = 12_500_000n;
const ORDER_ID = 9_007_199_254_740_993n;
const BUY_V2 = '0x65f9a170ab97c48c287327294fb689b96d3d78b2ab19ec5ad8c7cab71c313e5b';
const SELL_V2 = '0x2a11c5a0473788ff02dcf843294e33b015fafa2d7f763880201886b18f96b673';
const BUY_V1 = id('PlaceBuyOrder(uint256,uint256,uint256,uint256,address)');
const SELL_V1 = id('PlaceSellOrder(uint256,uint256,uint256,uint256,address)');
const coder = AbiCoder.defaultAbiCoder();

const LIMIT: RainCreateOrderParams = {
  marketId: MARKET,
  outcomeId: `${MARKET}:3`,
  side: 'buy',
  type: 'limit',
  optionSide: 2,
  amount: 12.5,
  price: 0.42,
};

// Encode the receipt words independently of the client's event declarations.
function placement(
  topic: string,
  {
    maker = WALLET.address,
    option = 3n,
    optionSide = 2n,
    price = PRICE,
    amount = AMOUNT,
    orderId = ORDER_ID,
  } = {},
) {
  const words =
    topic === BUY_V1 || topic === SELL_V1
      ? [option, price, amount, orderId]
      : [option, optionSide, price, amount, orderId];
  return {
    address: CONTRACT.toLowerCase(),
    topics: [topic, zeroPadValue(maker, 32)],
    data: coder.encode(
      words.map(() => 'uint256'),
      words,
    ),
  };
}

function fixture(logs: ReturnType<typeof placement>[]) {
  const signed: Transaction[] = [];
  const fetchImpl = jest.fn<typeof fetch>(async (url, init) => {
    if (String(url) === `${API}/pools/pool/${CONTRACT}`) {
      return Response.json({ data: { details: { contractAddress: CONTRACT } } });
    }
    const request: { method: string; params: (string | { data: string })[] } = JSON.parse(
      String(init?.body),
    );
    const first = request.params[0];
    const reply = (result: unknown) => Response.json({ result });
    switch (request.method) {
      case 'eth_call': {
        if (!first || typeof first === 'string') throw new Error('Missing call data');
        if (first.data === id('baseToken()').slice(0, 10)) {
          return reply(coder.encode(['address'], [USDT]));
        }
        if (first.data === id('baseTokenDecimals()').slice(0, 10)) {
          return reply(coder.encode(['uint256'], [6n]));
        }
        return reply(coder.encode(['uint256'], [AMOUNT]));
      }
      case 'eth_chainId':
        return reply('0xa4b1');
      case 'eth_getTransactionCount':
        return reply('0x7');
      case 'eth_gasPrice':
        return reply('0x65');
      case 'eth_estimateGas':
        return reply('0x33451');
      case 'eth_sendRawTransaction':
        if (typeof first !== 'string') throw new Error('Missing signed transaction');
        signed.push(Transaction.from(first));
        return reply(keccak256(first));
      case 'eth_getTransactionReceipt':
        return reply({ status: '0x1', logs });
      default:
        throw new Error(`Unexpected RPC method ${request.method}`);
    }
  });
  const client = new RainAccountClient({
    credentials: { privateKey: WALLET.privateKey, rpcUrl: 'https://rpc.example.test' },
    apiUrl: API,
    fetchImpl,
  });
  return { client, signed, fetchImpl };
}

describe('Rain limit receipts', () => {
  it('matches the live V2 buy topic and the verified sell signature', () => {
    expect(id('PlaceBuyOrder(uint256,uint8,uint256,uint256,uint256,address)')).toBe(BUY_V2);
    expect(id('PlaceSellOrder(uint256,uint8,uint256,uint256,uint256,address)')).toBe(SELL_V2);
  });

  it('decodes the exact order ID and requires option side 1 from the Arbitrum V2 buy log', () => {
    // Replay the raw log with its actual maker, independently of the test signing wallet.
    const log = {
      address: '0x769949c6b3ecb459e6ef3d001b1e728855cebd7a',
      topics: [
        '0x65f9a170ab97c48c287327294fb689b96d3d78b2ab19ec5ad8c7cab71c313e5b',
        '0x000000000000000000000000db326bd083333cca772d27e829b2d3fc9a73dc53',
      ],
      data:
        '0x0000000000000000000000000000000000000000000000000000000000000001' +
        '0000000000000000000000000000000000000000000000000000000000000001' +
        '00000000000000000000000000000000000000000000000000470de4df820000' +
        '00000000000000000000000000000000000000000000000000000000000f4240' +
        '03244c0848d8509922c9574e74c5401020bcf94c8c34ad527377a04a189d6b96',
    };
    const client = new RainAccountClient();
    const maker = getAddress('0xdb326bd083333cca772d27e829b2d3fc9a73dc53');
    const decode = (optionSide: 1 | 2) =>
      client['placementOrderId'](
        { logs: [log] },
        {
          contractAddress: CONTRACT,
          side: 'buy',
          choiceIndex: 1,
          optionSide,
          price1e18: 20_000_000_000_000_000n,
          txHash: '0x38d24aef0bfb13cdc35aa99aaf2da0487862050a8f558b8b475936665d604443',
        },
        maker,
        1_000_000n,
        true,
      );
    expect(decode(1)).toBe(
      1421069796155222183562465605981034160046565119152044307002385585265889340310n,
    );
    expect(() => decode(2)).toThrow(/No matching Rain PlaceBuyOrder/);
  });

  it.each<['buy' | 'sell', string, string]>([
    ['buy', 'V2', BUY_V2],
    ['sell', 'V2', SELL_V2],
    ['buy', 'V1', BUY_V1],
    ['sell', 'V1', SELL_V1],
  ])('returns the exact %s id from %s and skips another maker', async (side, _version, topic) => {
    const { client, signed } = fixture([
      placement(topic, { maker: USDT, orderId: 7n }),
      placement(topic),
    ]);
    const order = await client.createOrder({ ...LIMIT, side });
    expect(order.id).toBe(`rain:${CONTRACT}:${side}:3:2:${PRICE}:${ORDER_ID}:${signed[0]?.hash}`);
  });

  it('selects the matching V2 option side and skips unrelated or invalid placements', async () => {
    const { client } = fixture([
      { ...placement(BUY_V2), address: USDT },
      placement(SELL_V2),
      placement(BUY_V2, { option: 4n }),
      placement(BUY_V2, { optionSide: 2n }),
      placement(BUY_V2, { optionSide: 1n, price: PRICE + 1n }),
      placement(BUY_V2, { optionSide: 1n, amount: AMOUNT + 1n }),
      placement(BUY_V2, { optionSide: 1n, orderId: 0n }),
      placement(BUY_V2, { optionSide: 1n, orderId: 42n }),
    ]);
    const order = await client.createOrder({ ...LIMIT, optionSide: 1 });
    expect(order.id).toBe(`rain:${CONTRACT}:buy:3:1:${PRICE}:42:${order.txHash}`);
  });

  it('recognizes a smaller resting amount after a partial fill', async () => {
    const { client } = fixture([placement(SELL_V2, { amount: AMOUNT / 2n })]);
    const order = await client.createOrder({ ...LIMIT, side: 'sell' });
    expect(order.id).toBe(`rain:${CONTRACT}:sell:3:2:${PRICE}:${ORDER_ID}:${order.txHash}`);
  });

  it('retains the order ID when a fully crossed limit order leaves zero resting amount', async () => {
    const { client } = fixture([placement(BUY_V2, { amount: 0n })]);
    const order = await client.createOrder(LIMIT);
    expect(order.id).toBe(`rain:${CONTRACT}:buy:3:2:${PRICE}:${ORDER_ID}:${order.txHash}`);
  });

  it('refuses unmatched receipts without encouraging a duplicate order', async () => {
    const { client } = fixture([
      placement(BUY_V2, { maker: USDT }),
      placement(BUY_V1, { maker: USDT }),
      placement(BUY_V2, { amount: 0n }),
      placement(BUY_V2, { amount: AMOUNT - 1n }),
    ]);
    await expect(client.createOrder({ ...LIMIT, postOnly: true })).rejects.toMatchObject({
      code: 'VENUE_ORDER_ID_MISSING',
      retryable: false,
    });
  });
});

it('rounds Arbitrum gas price and limit up by 25% and 20% before signing', async () => {
  const { client, signed } = fixture([placement(BUY_V1)]);
  await client.createOrder(LIMIT);
  // 101 wei and 210001 gas both require rounding up.
  expect(signed[0]?.gasPrice).toBe(127n);
  expect(signed[0]?.gasLimit).toBe(252_002n);
});

describe('Rain venue and exchange IDs', () => {
  it('refuses bare v1 IDs with the generation-specific error before lookup', async () => {
    const { client, fetchImpl } = fixture([]);
    await expect(
      client.createOrder({ ...LIMIT, marketId: 'v1:market-123', outcomeId: 'v1:market-123:3' }),
    ).rejects.toMatchObject({
      code: 'NOT_SUPPORTED',
      message: expect.stringContaining('Rain market rain:v1:market-123 is generation v1'),
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [NATIVE, NATIVE],
    [MARKET, MARKET],
    [NATIVE, MARKET],
    [MARKET, NATIVE],
  ])('normalizes market %s and outcome under %s', async (marketId, parent) => {
    const { client } = fixture([placement(BUY_V2)]);
    const order = await client.createOrder({ ...LIMIT, marketId, outcomeId: `${parent}:3` });
    expect(order).toMatchObject({ marketId: MARKET, outcomeId: `${MARKET}:3` });
  });

  it.each([NATIVE, MARKET])('retains the one-based option check for %s:0', async (marketId) => {
    const { client, signed } = fixture([]);
    await expect(
      client.createOrder({ ...LIMIT, marketId, outcomeId: `${marketId}:0` }),
    ).rejects.toMatchObject({ code: 'RAIN_INVALID_OPTION' });
    expect(signed).toHaveLength(0);
  });

  it.each([
    ['', ''],
    ['v2:', 'v2::3'],
    ['rain:v2: ', 'rain:v2: :3'],
    ['v2:0x1234', 'v2:0x1234:3'],
    ['rain:v2:0xwrong', 'rain:v2:0xwrong:3'],
    ['polymarket:123', 'polymarket:123:3'],
    ['kalshi:123', 'kalshi:123:3'],
    ['rain:v3:123', 'rain:v3:123:3'],
    [MARKET, ''],
    [NATIVE, `kalshi:${CONTRACT}:3`],
    [NATIVE, `v2:${USDT}:3`],
    [MARKET, `${MARKET}:`],
    [MARKET, `${MARKET}:1e2`],
    [MARKET, `${MARKET}:3:4`],
  ])('rejects invalid or mismatched IDs %j and %j before lookup', async (marketId, outcomeId) => {
    const { client, fetchImpl } = fixture([]);
    await expect(client.createOrder({ ...LIMIT, marketId, outcomeId })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
