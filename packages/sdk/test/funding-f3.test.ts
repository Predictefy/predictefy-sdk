import { describe, expect, it } from '@jest/globals';
import { getAddress, Interface } from 'ethers';
import {
  PlatformUnavailableError,
  Predictefy,
  SX_ORBIT_DEPOSIT_EXPERIMENTAL,
  ValidationError,
} from '../src/index.js';
import { jsonResponse, ok } from './helpers.js';

const EVM_WALLET = '0x1234567890abcdef1234567890abcdef12345678';
const SVM_WALLET = '4vJ9JU1bJJE96FWSJKvHsmmFadcMjeYMiUUEowmZ7XzM';
const RECIPIENT = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';

function client(fetchImpl: typeof fetch = async () => ok({})): Predictefy {
  return new Predictefy({ apiKey: 'pk_test', fetch: fetchImpl });
}

describe('Polymarket relayer withdrawal wrapper', () => {
  const params = {
    address: EVM_WALLET,
    toChainId: 1,
    toTokenAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    recipientAddr: RECIPIENT,
  } as const;

  it('builds the caller-sent request with stringified chain id and no bearer auth', () => {
    expect(client().funding.createPolymarketWithdrawalRequest(params)).toEqual({
      method: 'POST',
      url: 'https://bridge.polymarket.com/withdraw',
      headers: { 'Content-Type': 'application/json' },
      body: { ...params, toChainId: '1' },
    });
  });

  it('adds only the optional X-Builder-Code header', () => {
    expect(
      client().funding.createPolymarketWithdrawalRequest({ ...params, builderCode: '0x1234' })
        .headers,
    ).toEqual({ 'Content-Type': 'application/json', 'X-Builder-Code': '0x1234' });
  });

  it('submits through the injected fetch and returns the typed 201 payload', async () => {
    const payload = {
      address: { evm: EVM_WALLET, svm: SVM_WALLET, btc: 'bc1qexample' },
      note: 'Send funds to these addresses to bridge to your destination chain and token.',
    };
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ input: String(input), init });
      return jsonResponse(payload, { status: 201 });
    };

    await expect(
      client(fetchImpl).funding.submitPolymarketWithdrawalRequest(params),
    ).resolves.toEqual(payload);
    expect(calls).toEqual([
      {
        input: 'https://bridge.polymarket.com/withdraw',
        init: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...params, toChainId: '1' }),
          redirect: 'error',
          signal: expect.any(AbortSignal),
        },
      },
    ]);
  });

  it('maps upstream 5xx responses to a typed retryable bridge error', async () => {
    const fetchImpl: typeof fetch = async () =>
      jsonResponse({ error: 'bridge unavailable' }, { status: 500 });

    await expect(
      client(fetchImpl).funding.submitPolymarketWithdrawalRequest(params),
    ).rejects.toEqual(
      expect.objectContaining({
        constructor: PlatformUnavailableError,
        code: 'BRIDGE_UPSTREAM',
        message: 'bridge unavailable',
        retryable: true,
      }),
    );
  });
});

describe('experimental SX Orbit fallback deposit builder', () => {
  const erc20 = new Interface(['function approve(address spender,uint256 amount) returns (bool)']);
  const router = new Interface([
    'function outboundTransfer(address _token,address _to,uint256 _amount,uint256 _maxGas,uint256 _gasPriceBid,bytes _data)',
  ]);

  it('surfaces the experimental flag and emits finite approve then outboundTransfer', () => {
    const txs = client().funding.buildSxOrbitDepositTxs({
      amount: '12.345678',
      recipient: RECIPIENT,
      maxGas: '1500000',
      gasPriceBid: '250000000',
      data: '0x0102',
    });

    expect(SX_ORBIT_DEPOSIT_EXPERIMENTAL).toBe(true);
    expect(txs.map(({ to }) => to)).toEqual([
      '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      '0x5F00446D785421d65B50c192D7129e3C3906438A',
    ]);
    expect(erc20.parseTransaction({ data: txs[0]!.data })?.args).toEqual(
      expect.arrayContaining(['0xB4968C66BECc8fb4f73b50354301c1aDb2Abaa91', 12_345_678n]),
    );
    expect(router.parseTransaction({ data: txs[1]!.data })?.args).toEqual(
      expect.arrayContaining([
        getAddress('0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'),
        getAddress(RECIPIENT),
        12_345_678n,
        1_500_000n,
        250_000_000n,
        '0x0102',
      ]),
    );
    expect(txs.every(({ chainId, value }) => chainId === 1 && value === '0x0')).toBe(true);
  });

  it.each([
    ['amount', { amount: '0' }],
    ['recipient', { recipient: '0xbad' }],
    ['maxGas', { maxGas: '0' }],
    ['gasPriceBid', { gasPriceBid: undefined }],
    ['data', { data: '0x' }],
  ])('validates required %s', (_field, override) => {
    expect(() =>
      client().funding.buildSxOrbitDepositTxs({
        amount: '1',
        recipient: RECIPIENT,
        maxGas: '1500000',
        gasPriceBid: '250000000',
        data: '0x0102',
        ...override,
      } as never),
    ).toThrow(ValidationError);
  });
});
