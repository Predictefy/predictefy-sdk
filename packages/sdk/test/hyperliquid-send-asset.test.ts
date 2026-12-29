import { describe, expect, it } from '@jest/globals';
import { TypedDataEncoder } from 'ethers';
// Viem is a test-only independent oracle for the wallet-signable EIP-712 digest.
// eslint-disable-next-line no-restricted-imports
import { hashTypedData } from 'viem';
import { HyperliquidAccountClient, buildSendAsset, submitSendAsset } from '../src/index.js';
import { fakeFetch, jsonResponse } from './helpers.js';

const DESTINATION = '0x1234567890123456789012345678901234567890';
const NONCE = 1_234_567_890;

const params = {
  hyperliquidChain: 'Mainnet' as const,
  signatureChainId: '0xa4b1' as const,
  destination: DESTINATION,
  sourceDex: '',
  destinationDex: 'test',
  token: 'USDC:0xeb62eee3685fc4c43992febcd9e75443',
  amount: '10',
  nonce: NONCE,
};

const transfer = () => buildSendAsset(params);

describe('Hyperliquid sendAsset', () => {
  it('builds the exact user-signed sendAsset action and EIP-712 payload', () => {
    expect(transfer()).toEqual({
      typedData: {
        domain: {
          name: 'HyperliquidSignTransaction',
          version: '1',
          chainId: 42_161,
          verifyingContract: '0x0000000000000000000000000000000000000000',
        },
        types: {
          'HyperliquidTransaction:SendAsset': [
            { name: 'hyperliquidChain', type: 'string' },
            { name: 'destination', type: 'string' },
            { name: 'sourceDex', type: 'string' },
            { name: 'destinationDex', type: 'string' },
            { name: 'token', type: 'string' },
            { name: 'amount', type: 'string' },
            { name: 'fromSubAccount', type: 'string' },
            { name: 'nonce', type: 'uint64' },
          ],
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' },
          ],
        },
        primaryType: 'HyperliquidTransaction:SendAsset',
        message: {
          hyperliquidChain: 'Mainnet',
          destination: DESTINATION,
          sourceDex: '',
          destinationDex: 'test',
          token: 'USDC:0xeb62eee3685fc4c43992febcd9e75443',
          amount: '10',
          fromSubAccount: '',
          nonce: NONCE,
        },
      },
      action: {
        type: 'sendAsset',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0xa4b1',
        destination: DESTINATION,
        sourceDex: '',
        destinationDex: 'test',
        token: 'USDC:0xeb62eee3685fc4c43992febcd9e75443',
        amount: '10',
        fromSubAccount: '',
        nonce: NONCE,
      },
      nonce: NONCE,
    });
  });

  it('keeps the official-shape digest stable across ethers and viem', () => {
    const { typedData } = transfer();
    const { EIP712Domain: _domain, ...types } = typedData.types;
    const expected = '0x9466e15515b0875055de7129351507145158d2b303883292076aac005f30573c';

    expect(TypedDataEncoder.hash(typedData.domain, types, typedData.message)).toBe(expected);
    expect(
      hashTypedData({
        domain: typedData.domain,
        types,
        primaryType: typedData.primaryType,
        message: typedData.message,
      }),
    ).toBe(expected);
  });

  it('submits the signed move directly and exposes the same lifecycle on the account client', async () => {
    const built = transfer();
    const signature = {
      r: `0x${'11'.repeat(32)}` as const,
      s: `0x${'22'.repeat(32)}` as const,
      v: 27 as const,
    };
    const venueResponse = { status: 'ok', response: { type: 'default' } } as const;
    const first = fakeFetch(jsonResponse(venueResponse));

    await expect(
      submitSendAsset(
        { action: built.action, signature, nonce: built.nonce },
        { fetchImpl: first.fn, baseUrl: 'https://hyperliquid.example.test/' },
      ),
    ).resolves.toEqual(venueResponse);

    const second = fakeFetch(jsonResponse(venueResponse));
    const client = new HyperliquidAccountClient({
      fetchImpl: second.fn,
      baseUrl: 'https://hyperliquid.example.test/',
    });
    expect(client.buildSendAsset(params)).toEqual(built);
    await expect(
      client.submitSendAsset({ action: built.action, signature, nonce: built.nonce }),
    ).resolves.toEqual(venueResponse);

    for (const call of [first.calls[0], second.calls[0]]) {
      expect(call).toMatchObject({
        url: 'https://hyperliquid.example.test/exchange',
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
      });
      expect(JSON.parse(call!.body ?? '{}')).toEqual({
        action: built.action,
        signature,
        nonce: built.nonce,
      });
    }
  });

  it('refuses a destination that would lose the transferred funds', () => {
    // One letter of a valid checksummed address changed case.
    const checksummed = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
    const broken = checksummed.replace('cC22', 'cc22');
    expect(() => buildSendAsset({ ...params, destination: checksummed })).not.toThrow();
    expect(() => buildSendAsset({ ...params, destination: broken })).toThrow(/checksum/);
    expect(() => buildSendAsset({ ...params, destination: `0x${'0'.repeat(40)}` })).toThrow(
      /zero address/,
    );
  });
});
