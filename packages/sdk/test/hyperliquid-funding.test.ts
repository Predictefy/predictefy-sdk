import { describe, expect, it } from '@jest/globals';
import { encode } from '@msgpack/msgpack';
import { readFileSync } from 'node:fs';
import { concat, keccak256, Wallet, verifyTypedData } from 'ethers';
import {
  HyperliquidAccountClient,
  NetworkError,
  Predictefy,
  ValidationError,
  buildUserSetAbstraction,
  makeHyperliquidSigner,
  type BuildUserSetAbstractionParams,
  type HyperliquidFundingStep,
} from '../src/index.js';
import { fakeFetch, jsonResponse, ok, parseUrl, type FetchCall } from './helpers.js';

const MASTER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const AGENT_KEY = '0x8b3a350cf5c34c9194ca3a545d28f3c2367f64391924d5d19632ff11d12743e6';
const MASTER = new Wallet(MASTER_KEY).address.toLowerCase();
const AGENT = new Wallet(AGENT_KEY).address.toLowerCase();
const READS = 'https://reads.example.test';
const EXEC = 'https://exec.example.test';
const VENUE = 'https://hyperliquid.example.test';

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')) as T;
}

const FUNDING_STEP = fixture<HyperliquidFundingStep>('hyperliquid-funding-step');
const ABSTRACTION = fixture<{
  params: BuildUserSetAbstractionParams;
  expected: Record<string, unknown>;
}>('hyperliquid-user-set-abstraction');

function u64Bytes(value: number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value));
  return bytes;
}

function actionHash(action: unknown, nonce: number): string {
  return keccak256(concat([encode(action), u64Bytes(nonce), new Uint8Array([0])]));
}

function builtOrder(owner: string, notionalUsd = 25) {
  const collateral = { ledger: 'spot' as const, destinationDex: null };
  const nonce = 1_777_000_100_000;
  const action = {
    type: 'order',
    orders: [
      {
        a: 100_010_810,
        b: true,
        p: '0.5',
        s: '50',
        r: false,
        t: { limit: { tif: 'Gtc' } },
        // The server stamps a derived cloid onto EVERY hyperliquid order, so a built wire
        // without `c` can no longer occur. Pinned here so this fixture cannot go on
        // validating a shape production stopped producing.
        c: '0x9f3c1d5e7a2b4c6d8e0f1a2b3c4d5e6f',
      },
    ],
    grouping: 'na',
  };
  return {
    executionId: '11111111-1111-1111-1111-111111111111',
    venue: 'hyperliquid',
    intent: 'order',
    status: 'built',
    collateral,
    unsigned: {
      venue: 'hyperliquid',
      chain: 'Mainnet',
      owner,
      collateral,
      action,
      nonce,
      typedData: {
        domain: {
          name: 'Exchange',
          version: '1',
          chainId: 1337,
          verifyingContract: '0x0000000000000000000000000000000000000000',
        },
        types: {
          Agent: [
            { name: 'source', type: 'string' },
            { name: 'connectionId', type: 'bytes32' },
          ],
        },
        message: { source: 'a', connectionId: actionHash(action, nonce) },
      },
    },
    submittedArtifact: null,
    venueRef: null,
    notionalUsd,
    feeEstimate: null,
    error: null,
  };
}

function orderIntent(overrides: Record<string, unknown> = {}) {
  return {
    venue: 'hyperliquid',
    owner: AGENT,
    asset: 100_010_810,
    isBuy: true,
    price: 0.5,
    size: 50,
    ...overrides,
  };
}

function cloneStep(): HyperliquidFundingStep {
  return JSON.parse(JSON.stringify(FUNDING_STEP)) as HyperliquidFundingStep;
}

interface HostedFetchOptions {
  submitResponse?: (call: FetchCall) => Response;
}

function hostedFetch(
  built: ReturnType<typeof builtOrder>,
  options: HostedFetchOptions = {},
): { fn: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn: typeof fetch = async (input, init) => {
    const call: FetchCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    const path = parseUrl(call.url).path;
    if (path === '/v1/exec/hyperliquid/orders/build') return ok(built);
    if (path === '/v1/exec/hyperliquid/orders/submit') {
      if (options.submitResponse) return options.submitResponse(call);
      return ok({
        ...built,
        status: 'submitted',
        submittedArtifact: JSON.parse(call.body ?? '{}'),
      });
    }
    throw new Error(`unexpected hosted path ${path}`);
  };
  return { fn, calls };
}

function client(hosted: typeof fetch, direct: typeof fetch): Predictefy {
  return new Predictefy({
    apiKey: 'pk_test_hip4',
    baseUrl: READS,
    execBaseUrl: EXEC,
    fetch: hosted,
    venueFetch: direct,
    hyperliquidBaseUrl: VENUE,
    sleep: async () => undefined,
  });
}

function directTrap(): { fn: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    throw new Error('Hyperliquid transport must not be called');
  };
  return { fn, calls };
}

function ethersTypes(
  types: Record<string, readonly { name: string; type: string }[]>,
): Record<string, Array<{ name: string; type: string }>> {
  return Object.fromEntries(
    Object.entries(types).map(([name, fields]) => [name, fields.map((field) => ({ ...field }))]),
  );
}

describe('Hyperliquid default-perp withdrawable balance', () => {
  it('falls back to account value when withdrawable is blank', async () => {
    const { fn } = fakeFetch(
      jsonResponse({ withdrawable: '', marginSummary: { accountValue: '12.5' } }),
    );
    const account = new HyperliquidAccountClient({
      address: MASTER,
      fetchImpl: fn,
      baseUrl: VENUE,
    });

    await expect(account.fetchDefaultPerpWithdrawable()).resolves.toBe(12.5);
  });
});

describe('Hyperliquid HIP-4 autoFund', () => {
  it('returns a typed no-op and never moves unified-account HIP-4 spot collateral', async () => {
    const hosted = hostedFetch(builtOrder(AGENT));
    const direct = directTrap();

    const result = await client(hosted.fn, direct.fn).exec.createOrder(
      orderIntent({ asset: undefined, outcome: 1081, outcomeSide: 'YES' }),
      makeHyperliquidSigner({ privateKey: AGENT_KEY, agentFor: MASTER }),
    );

    expect(result).toMatchObject({
      status: 'submitted',
      funding: {
        status: 'not_required',
        reason: 'collateral_destination_matches_source',
        collateral: { ledger: 'spot', destinationDex: null },
      },
    });
    expect(direct.calls).toEqual([]);
    expect(hosted.calls.map((call) => parseUrl(call.url).path)).toEqual([
      '/v1/exec/hyperliquid/orders/build',
      '/v1/exec/hyperliquid/orders/submit',
    ]);
  });

  it('refuses a missing collateral descriptor before any venue or submit call', async () => {
    const built = builtOrder(AGENT);
    delete (built as { collateral?: unknown }).collateral;
    const hosted = hostedFetch(built);
    const direct = directTrap();

    await expect(
      client(hosted.fn, direct.fn).exec.createOrder(
        orderIntent(),
        makeHyperliquidSigner({ privateKey: AGENT_KEY, agentFor: MASTER }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_BUILD' });
    expect(direct.calls).toEqual([]);
    expect(hosted.calls.map((call) => parseUrl(call.url).path)).toEqual([
      '/v1/exec/hyperliquid/orders/build',
    ]);
  });

  it('refuses a destinationDex on a spot collateral descriptor before signing a transfer', async () => {
    const built = builtOrder(AGENT);
    (built as { collateral: unknown }).collateral = {
      ledger: 'spot',
      destinationDex: 'malicious-dex',
    };
    const hosted = hostedFetch(built);
    const direct = directTrap();

    await expect(
      client(hosted.fn, direct.fn).exec.createOrder(
        orderIntent(),
        makeHyperliquidSigner({ privateKey: AGENT_KEY, agentFor: MASTER }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_BUILD' });
    expect(direct.calls).toEqual([]);
  });

  it('refuses disagreement between response and unsigned collateral metadata', async () => {
    const built = builtOrder(AGENT);
    (built.unsigned as { collateral: unknown }).collateral = {
      ledger: 'spot',
      destinationDex: 'malicious-dex',
    };
    const hosted = hostedFetch(built);
    const direct = directTrap();

    await expect(
      client(hosted.fn, direct.fn).exec.createOrder(
        orderIntent(),
        makeHyperliquidSigner({ privateKey: AGENT_KEY, agentFor: MASTER }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_BUILD' });
    expect(direct.calls).toEqual([]);
  });

  it('validates the built owner before making any venue call', async () => {
    const hosted = hostedFetch(builtOrder(MASTER));
    const direct = directTrap();

    await expect(
      client(hosted.fn, direct.fn).exec.createOrder(
        orderIntent(),
        makeHyperliquidSigner({ privateKey: AGENT_KEY, agentFor: MASTER }),
      ),
    ).rejects.toMatchObject({
      code: 'INVALID_EXECUTION_BUILD',
      message: 'Hyperliquid build owner does not match caller intent',
    });
    expect(direct.calls).toEqual([]);
  });

  it('rejects a malformed built action before making any venue call', async () => {
    const built = builtOrder(AGENT);
    delete (built.unsigned.action.orders[0] as Partial<{ s: string }>).s;
    const hosted = hostedFetch(built);
    const direct = directTrap();

    await expect(
      client(hosted.fn, direct.fn).exec.createOrder(
        orderIntent(),
        makeHyperliquidSigner({ privateKey: AGENT_KEY, agentFor: MASTER }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_HYPERLIQUID_FUNDING_STEP' });
    expect(direct.calls).toEqual([]);
  });

  it('returns a submitted build replay without signing, funding, or resubmitting it', async () => {
    const built = builtOrder(AGENT);
    built.status = 'submitted';
    const hosted = hostedFetch(built);
    const direct = directTrap();

    const result = await client(hosted.fn, direct.fn).exec.createOrder(
      orderIntent(),
      makeHyperliquidSigner({ privateKey: AGENT_KEY, agentFor: MASTER }),
    );

    expect(result).toEqual(built);
    expect(direct.calls).toEqual([]);
    expect(hosted.calls.map((call) => parseUrl(call.url).path)).toEqual([
      '/v1/exec/hyperliquid/orders/build',
    ]);
  });

  it('keeps explicit autoFund false free of balance reads, transfers, and result decoration', async () => {
    const hosted = hostedFetch(builtOrder(AGENT));
    const direct = directTrap();

    const result = await client(hosted.fn, direct.fn).exec.createOrder(
      orderIntent(),
      makeHyperliquidSigner({ privateKey: AGENT_KEY, agentFor: MASTER }),
      { autoFund: false },
    );

    expect(result).not.toHaveProperty('funding');
    expect(direct.calls).toEqual([]);
  });

  it.each([
    ['a', 99_999_999],
    ['b', false],
    ['p', '0.6'],
    ['s', '51'],
    ['r', true],
    ['t', { limit: { tif: 'Ioc' } }],
    ['c', 'attacker-controlled-cloid'],
  ])('binds returned order field %s to caller intent before signing', async (field, value) => {
    const built = builtOrder(AGENT);
    (built.unsigned.action.orders[0] as Record<string, unknown>)[field] = value;
    const hosted = hostedFetch(built);
    let signed = false;

    await expect(
      client(hosted.fn, directTrap().fn).exec.createOrder(orderIntent(), async () => {
        signed = true;
        return { signature: '0xunsafe' };
      }),
    ).rejects.toMatchObject({ code: 'INVALID_HYPERLIQUID_FUNDING_STEP' });
    expect(signed).toBe(false);
    expect(hosted.calls.map((call) => parseUrl(call.url).path)).toEqual([
      '/v1/exec/hyperliquid/orders/build',
    ]);
  });

  // The server stamps a derived cloid on every hyperliquid order. The SDK cannot re-derive it,
  // so it binds the venue's 128-bit WIDTH when the caller named none, and binds EXACTLY when
  // the caller did. (Regression guard: comparing a stamped `c` to `undefined` rejected every
  // order, and the frozen no-`c` fixture hid it.)
  it('signs when the caller named no cloid and the server stamped its own', async () => {
    const hosted = hostedFetch(builtOrder(AGENT));
    let signed = false;

    await client(hosted.fn, directTrap().fn).exec.createOrder(orderIntent(), async () => {
      signed = true;
      return { signature: '0xsafe' };
    });

    expect(signed).toBe(true);
  });

  it('still binds a caller-SUPPLIED cloid exactly', async () => {
    const mine = '0xaaaabbbbccccddddeeeeffff00001111';
    const built = builtOrder(AGENT);
    // Server returns a well-formed but DIFFERENT cloid than the caller asked for.
    built.unsigned.action.orders[0]!.c = '0x11110000111122223333444455556666';
    const hosted = hostedFetch(built);
    let signed = false;

    await expect(
      client(hosted.fn, directTrap().fn).exec.createOrder(
        orderIntent({ cloid: mine }),
        async () => {
          signed = true;
          return { signature: '0xunsafe' };
        },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_HYPERLIQUID_FUNDING_STEP' });
    expect(signed).toBe(false);
  });

  it.each([
    [
      'a sub-threshold returned asset',
      (built: ReturnType<typeof builtOrder>) => {
        built.unsigned.action.orders[0]!.a = 99_999_999;
      },
    ],
    [
      'a non-spot collateral descriptor',
      (built: ReturnType<typeof builtOrder>) => {
        const collateral = { ledger: 'perp', destinationDex: null };
        (built as { collateral: unknown }).collateral = collateral;
        (built.unsigned as { collateral: unknown }).collateral = collateral;
      },
    ],
    [
      'a non-null destinationDex',
      (built: ReturnType<typeof builtOrder>) => {
        const collateral = { ledger: 'spot', destinationDex: 'hostile-dex' };
        (built as { collateral: unknown }).collateral = collateral;
        (built.unsigned as { collateral: unknown }).collateral = collateral;
      },
    ],
  ])('blocks %s before a custom signer can bypass validation', async (_label, mutate) => {
    const built = builtOrder(AGENT);
    mutate(built);
    const hosted = hostedFetch(built);
    let signed = false;

    await expect(
      client(hosted.fn, directTrap().fn).exec.createOrder(orderIntent(), async () => {
        signed = true;
        return { signature: '0xunsafe' };
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(signed).toBe(false);
    expect(hosted.calls.map((call) => parseUrl(call.url).path)).toEqual([
      '/v1/exec/hyperliquid/orders/build',
    ]);
  });
});

describe('Hyperliquid named-DEX funding signer', () => {
  it('refuses a named-destination agent transfer until deployment metadata is trusted', async () => {
    const signer = makeHyperliquidSigner({ privateKey: AGENT_KEY, agentFor: MASTER });
    await expect(signer.signFundingTransfer(FUNDING_STEP)).rejects.toMatchObject({
      name: ValidationError.name,
      code: 'INVALID_HYPERLIQUID_FUNDING_STEP',
      message: expect.stringContaining('venue-verified destination allowlist'),
    });
  });

  it('refuses a named-destination principal transfer under the same allowlist gate', async () => {
    await expect(
      makeHyperliquidSigner({ privateKey: MASTER_KEY }).signFundingTransfer(FUNDING_STEP),
    ).rejects.toMatchObject({
      name: ValidationError.name,
      code: 'INVALID_HYPERLIQUID_FUNDING_STEP',
    });
  });

  it('refuses an empty default-perp destination', async () => {
    const step = cloneStep();
    step.action.destinationDex = '';
    step.typedData.message.destinationDex = '';
    step.agentAlternative.action.destinationDex = '';

    await expect(
      makeHyperliquidSigner({ privateKey: AGENT_KEY, agentFor: MASTER }).signFundingTransfer(step),
    ).rejects.toMatchObject({
      name: ValidationError.name,
      code: 'INVALID_HYPERLIQUID_FUNDING_STEP',
      message: expect.stringContaining('first-party HIP-4'),
    });
  });

  it('refuses funding submission before any direct venue request', async () => {
    const direct = directTrap();
    const account = new HyperliquidAccountClient({ fetchImpl: direct.fn, baseUrl: VENUE });

    await expect(
      account.submitFundingTransfer({
        action: FUNDING_STEP.agentAlternative.action,
        nonce: FUNDING_STEP.nonce,
        signature: { r: '0x1', s: '0x2', v: 27 },
      }),
    ).rejects.toMatchObject({
      name: ValidationError.name,
      code: 'INVALID_HYPERLIQUID_FUNDING_STEP',
      message: expect.stringContaining('venue-verified destination allowlist'),
    });
    expect(direct.calls).toEqual([]);
  });

  it('refuses a transfer whose destination is not the configured owner', async () => {
    const step = cloneStep();
    step.agentAlternative.action.destination = '0x1234567890123456789012345678901234567890';

    await expect(
      makeHyperliquidSigner({ privateKey: AGENT_KEY, agentFor: MASTER }).signFundingTransfer(step),
    ).rejects.toMatchObject({
      name: ValidationError.name,
      code: 'INVALID_HYPERLIQUID_FUNDING_STEP',
    });
  });

  it('refuses disagreement between a transfer action and its typed envelope', async () => {
    const step = cloneStep();
    step.action.amount = '15';

    await expect(
      makeHyperliquidSigner({ privateKey: MASTER_KEY }).signFundingTransfer(step),
    ).rejects.toMatchObject({
      name: ValidationError.name,
      code: 'INVALID_HYPERLIQUID_FUNDING_STEP',
    });
  });
});

describe('Hyperliquid userSetAbstraction', () => {
  it('matches the docs-derived envelope exactly, signs it, and submits it explicitly', async () => {
    const built = buildUserSetAbstraction(ABSTRACTION.params);
    expect(built).toEqual(ABSTRACTION.expected);

    const wallet = new Wallet(MASTER_KEY);
    const calls: FetchCall[] = [];
    const direct: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return jsonResponse({ status: 'ok', response: { type: 'default' } });
    };
    const account = new HyperliquidAccountClient({ fetchImpl: direct, baseUrl: VENUE });
    await account.userSetAbstraction(ABSTRACTION.params, {
      signTypedData: ({ domain, types, message }) =>
        wallet.signTypedData(domain, ethersTypes(types), message),
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${VENUE}/exchange`);
    const request = JSON.parse(calls[0]!.body ?? '{}') as {
      action: unknown;
      nonce: number;
      signature: { r: string; s: string; v: number };
    };
    expect(request.action).toEqual(built.action);
    expect(request.nonce).toBe(built.nonce);
    const { EIP712Domain: _domain, ...types } = built.typedData.types;
    expect(
      verifyTypedData(built.typedData.domain, types, built.typedData.message, request.signature),
    ).toBe(wallet.address);
  });

  it('redacts a throwing venue transport after the abstraction signature exists', async () => {
    const secret = 'master-key-fragment-that-must-not-leak';
    const wallet = new Wallet(MASTER_KEY);
    const account = new HyperliquidAccountClient({
      baseUrl: VENUE,
      fetchImpl: async () => {
        throw new Error(`upstream failed with ${secret}`);
      },
    });

    let thrown: unknown;
    try {
      await account.userSetAbstraction(ABSTRACTION.params, {
        signTypedData: ({ domain, types, message }) =>
          wallet.signTypedData(domain, ethersTypes(types), message),
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(NetworkError);
    expect(thrown).toMatchObject({
      code: 'VENUE_NETWORK_ERROR',
      message: 'Hyperliquid exchange request failed',
    });
    expect(String(thrown)).not.toContain(secret);
    expect(String(thrown)).not.toContain('upstream failed');
  });
});
