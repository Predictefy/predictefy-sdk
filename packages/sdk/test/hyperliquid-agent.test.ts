import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { TypedDataEncoder, Wallet } from 'ethers';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import {
  HyperliquidAccountClient,
  buildApproveAgent,
  generateAgentWallet,
  submitApproveAgent,
} from '../src/index.js';
import { fakeFetch, jsonResponse } from './helpers.js';

const AGENT_ADDRESS = '0x1234567890123456789012345678901234567890';
const NONCE = 1_234_567_890;

const approval = () =>
  buildApproveAgent({
    hyperliquidChain: 'Mainnet',
    signatureChainId: '0x66eee',
    agentAddress: AGENT_ADDRESS,
    agentName: 'Agent',
    nonce: NONCE,
  });

describe('Hyperliquid account redirects', () => {
  const servers: Server[] = [];

  async function listen(server: Server): Promise<string> {
    servers.push(server);
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No local address');
    return `http://127.0.0.1:${address.port}`;
  }

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      if (!server.listening) continue;
      const closed = new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      server.closeAllConnections();
      await closed;
    }
  });

  it('rejects a 302 from a Hyperliquid info request', async () => {
    let sourceHits = 0;
    let targetHits = 0;
    const targetUrl = await listen(
      createServer((_request, response) => {
        targetHits++;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"assetPositions":[]}');
      }),
    );
    const baseUrl = await listen(
      createServer((_request, response) => {
        sourceHits++;
        response.writeHead(302, { location: `${targetUrl}/target` });
        response.end();
      }),
    );
    const fetchImpl = jest.fn<typeof fetch>(globalThis.fetch);
    const client = new HyperliquidAccountClient({ baseUrl, fetchImpl });

    await expect(client.fetchPositions(AGENT_ADDRESS)).rejects.toMatchObject({
      code: 'VENUE_NETWORK_ERROR',
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      `${baseUrl}/info`,
      expect.objectContaining({ method: 'POST', redirect: 'error' }),
    );
    expect(sourceHits).toBe(1);
    expect(targetHits).toBe(0);
  });
});

describe('Hyperliquid agent wallets', () => {
  it('builds the exact user-signed approveAgent action and EIP-712 payload', () => {
    expect(approval()).toEqual({
      typedData: {
        domain: {
          name: 'HyperliquidSignTransaction',
          version: '1',
          chainId: 421_614,
          verifyingContract: '0x0000000000000000000000000000000000000000',
        },
        types: {
          'HyperliquidTransaction:ApproveAgent': [
            { name: 'hyperliquidChain', type: 'string' },
            { name: 'agentAddress', type: 'address' },
            { name: 'agentName', type: 'string' },
            { name: 'nonce', type: 'uint64' },
          ],
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' },
          ],
        },
        primaryType: 'HyperliquidTransaction:ApproveAgent',
        message: {
          hyperliquidChain: 'Mainnet',
          agentAddress: AGENT_ADDRESS,
          agentName: 'Agent',
          nonce: NONCE,
        },
      },
      action: {
        type: 'approveAgent',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0x66eee',
        agentAddress: AGENT_ADDRESS,
        agentName: 'Agent',
        nonce: NONCE,
      },
      nonce: NONCE,
    });
  });

  it('keeps the approveAgent EIP-712 hash stable for the official-shape vector', () => {
    const { typedData } = approval();
    const { EIP712Domain: _domain, ...types } = typedData.types;

    expect(TypedDataEncoder.hash(typedData.domain, types, typedData.message)).toBe(
      '0xc575849413a55857b223dc759324b1834d56be742225681d2906cfd8161c9097',
    );
  });

  it('generates a private key whose derived address matches the returned address', () => {
    const agent = generateAgentWallet();

    expect(agent.privateKey).toMatch(/^0x[0-9a-f]{64}$/);
    expect(agent.address).toBe(new Wallet(agent.privateKey).address);
  });

  it('submits the signed approval directly to the configured Hyperliquid exchange endpoint', async () => {
    const built = approval();
    const signature = {
      r: `0x${'11'.repeat(32)}` as const,
      s: `0x${'22'.repeat(32)}` as const,
      v: 27 as const,
    };
    const venueResponse = { status: 'ok', response: { type: 'default' } } as const;
    const { fn, calls } = fakeFetch(jsonResponse(venueResponse));

    await expect(
      submitApproveAgent(
        { action: built.action, signature, nonce: built.nonce },
        { fetchImpl: fn, baseUrl: 'https://hyperliquid.example.test/' },
      ),
    ).resolves.toEqual(venueResponse);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: 'https://hyperliquid.example.test/exchange',
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
    });
    expect(JSON.parse(calls[0]!.body ?? '{}')).toEqual({
      action: built.action,
      signature,
      nonce: built.nonce,
    });
  });
});
