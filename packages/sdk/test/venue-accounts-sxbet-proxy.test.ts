// venue-accounts-sxbet-proxy.test.ts — the V3 proxy-wallet funding path: discovery,
// deployment, the EIP-2612 deposit permit, deposit status, and balances.
//
// Response bodies are the venue's documented OpenAPI examples (docs.sx.bet, 2026-08-17).
// They are NOT live captures: every route here is behind `x-sx-api-key` and answered
// 401 BAD_AUTH to the keyless probes recorded in the venues fixture PROVENANCE.
import { describe, expect, it, jest } from '@jest/globals';
import { verifyTypedData, Wallet } from 'ethers';
import { NotSupportedError, PredictefyError, ValidationError } from '../src/errors.js';
import { SxbetAccountClient } from '../src/venue-accounts/sxbet.js';
import {
  parseSxbetTokenAmount,
  resolvePermitDeadline,
  selectSxbetSpendable,
  SXBET_PERMIT_MIN_TTL_SECONDS,
  SXBET_PERMIT_SAFETY_MARGIN_SECONDS,
  SXBET_PERMIT_TYPES,
  type SxbetProxyBalanceRow,
} from '../src/venue-accounts/sxbet-proxy.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const OWNER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const API = 'https://api.toronto.sx.bet';
const CLOCK = 1_735_689_000_000;
const NOW_SECONDS = Math.floor(CLOCK / 1000);
const API_KEY = 'sx-v3-key';
// Captured verbatim from GET /metadata/obv3 on the Toronto testnet, 2026-08-16.
const TESTNET_USDC = '0x1BC6326EA6aF2aB8E4b6Bc83418044B1923b2956';
const ESCROW = '0x007D30a86366EdA2a410a176329f991565d8CfA4';
// Documented example values from the venue's OpenAPI pages.
const PROXY = '0x4361123dbdc1D812fdf7D27045aF358C9C8AA70A';
const SESSION_ID = '9c8f5b21e4d0a7c3f18b6e94d2a05c7318fa4b62d9e0173c5a8b2f4e6019d3c7';
// Caller fallback used when an older/environment-specific metadata body omits the executor.
const SPENDER = '0x1111111111111111111111111111111111111111';
// Published by live mainnet GET /metadata/obv3 on 2026-08-22.
const PUBLISHED_EXECUTOR = '0xfC3dbB46D0703703fC1D1677E7e0BaBF971adcfF';

const PERMIT_PARAMS = {
  amount: '500',
  spender: SPENDER,
  nonce: 7,
  // The EIP-2612 domain name is PER-NETWORK and must be read from the token's name():
  // mainnet reports 'USD Coin', Toronto reports 'USDC'. This client is Toronto-pointed, so
  // pairing it with the mainnet name is a combination that cannot exist live — and the venue
  // answers a wrong domain name with ERC20_PERMIT_SIGNATURE_MISMATCH, which reads like a
  // signing bug rather than a config one.
  tokenName: 'USDC',
  tokenVersion: '1',
} as const;

interface CapturedCall {
  url: string;
  method: string;
  headers: Headers;
  body?: string;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function metadataV3(overrides: Record<string, unknown> = {}) {
  return {
    status: 'success',
    data: {
      chainId: 79479957,
      domain: {
        name: 'OBv3 Escrow',
        version: '1',
        chainId: 79479957,
        verifyingContract: ESCROW,
      },
      activeAsset: {
        symbol: 'USDC',
        baseToken: TESTNET_USDC,
        escrowAddress: ESCROW,
        decimals: 6,
      },
      oddsLadderStepSize: 125,
      limits: {
        orderSizeMinimum: '1',
        orderSizeMinimumBaseUnits: '1000000',
        minRestingOrderSize: '0.1',
        minRestingOrderSizeBaseUnits: '100000',
        maxCreateOrders: 10,
        maxCancelOrders: 100,
      },
      ...overrides,
    },
  };
}

function balanceRow(overrides: Partial<SxbetProxyBalanceRow> = {}) {
  return {
    userAddress: OWNER,
    wallet: PROXY,
    tokenAddress: TESTNET_USDC,
    escrowAddress: ESCROW,
    availableAmount: '1028000014',
    pendingAvailableAmount: '0',
    escrowedAmount: '0',
    pendingEscrowAmount: '0',
    ...overrides,
  };
}

function capture(
  handler: (call: CapturedCall) => Response | Promise<Response>,
  opts: { apiKey?: string | null; apiVersion?: 'v2' | 'v3'; baseUrl?: string } = {},
) {
  const calls: CapturedCall[] = [];
  const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
    const call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    return handler(call);
  });
  const apiKey = opts.apiKey === null ? undefined : (opts.apiKey ?? API_KEY);
  const client = new SxbetAccountClient({
    credentials: { privateKey: PRIVATE_KEY, ...(apiKey ? { apiKey } : {}) },
    fetchImpl,
    baseUrl: opts.baseUrl ?? API,
    clock: () => CLOCK,
    apiVersion: opts.apiVersion ?? 'v3',
  });
  return { calls, client };
}

/** Route the documented GETs/POSTs by path so each test only states what it cares about. */
function router(routes: Record<string, unknown>) {
  return (call: CapturedCall) => {
    const path = call.url.slice(API.length).split('?')[0]!;
    if (path === '/metadata/obv3') return json(metadataV3());
    const body = routes[path];
    if (body === undefined) throw new Error(`unexpected call to ${path}`);
    return json(body);
  };
}

describe('sxbet v3 proxy discovery and deployment', () => {
  it('reads the proxy address and its on-chain readiness', async () => {
    const { calls, client } = capture(
      router({
        '/user/proxy': {
          status: 'success',
          data: { obv3ProxyWalletAddress: PROXY, deployed: true, multisigSafeAddress: null },
        },
      }),
    );
    await expect(client.fetchProxyWallet()).resolves.toEqual({
      address: PROXY,
      deployed: true,
      multisigSafeAddress: null,
    });
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.headers.get('x-sx-api-key')).toBe(API_KEY);
  });

  it('reports an undeployed proxy honestly rather than treating an address as readiness', async () => {
    // The address is CREATE2-deterministic, so it is served before the contract exists.
    const { client } = capture(
      router({
        '/user/proxy': {
          status: 'success',
          data: { obv3ProxyWalletAddress: PROXY, deployed: false, multisigSafeAddress: null },
        },
      }),
    );
    const proxy = await client.fetchProxyWallet();
    expect(proxy.address).toBe(PROXY);
    expect(proxy.deployed).toBe(false);
  });

  it('surfaces the Safe that authorises withdrawals when one is attached', async () => {
    const { client } = capture(
      router({
        '/user/proxy': {
          status: 'success',
          data: { obv3ProxyWalletAddress: PROXY, deployed: true, multisigSafeAddress: ESCROW },
        },
      }),
    );
    await expect(client.fetchProxyWallet()).resolves.toMatchObject({
      multisigSafeAddress: ESCROW,
    });
  });

  it('enqueues a deployment and keeps PENDING distinct from deployed', async () => {
    const { calls, client } = capture(
      router({
        '/user/deploy-proxy': {
          status: 'success',
          data: {
            sessionId: '3f1c9d64-0a2e-4b77-9a51-2c0f6e8d4b31',
            status: 'PENDING',
            proxyWalletAddress: PROXY,
          },
        },
      }),
    );
    await expect(client.deployProxyWallet()).resolves.toEqual({
      sessionId: '3f1c9d64-0a2e-4b77-9a51-2c0f6e8d4b31',
      status: 'PENDING',
      address: PROXY,
    });
    expect(calls[0]!.method).toBe('POST');
  });

  it('treats a repeat deploy with no job as an already-live proxy, not a failure', async () => {
    const { client } = capture(
      router({
        '/user/deploy-proxy': {
          status: 'success',
          data: { sessionId: null, status: 'SUCCESS', proxyWalletAddress: PROXY },
        },
      }),
    );
    await expect(client.deployProxyWallet()).resolves.toEqual({
      sessionId: null,
      status: 'SUCCESS',
      address: PROXY,
    });
  });

  it('refuses an unknown deployment status instead of inventing readiness', async () => {
    const { client } = capture(
      router({
        '/user/deploy-proxy': {
          status: 'success',
          data: { sessionId: null, status: 'QUEUED', proxyWalletAddress: PROXY },
        },
      }),
    );
    await expect(client.deployProxyWallet()).rejects.toThrow(/unknown deployment status/);
  });
});

describe('sxbet v3 deposit permit', () => {
  it('builds an EIP-2612 permit whose domain is the TOKEN, not the escrow or proxy', async () => {
    const { client } = capture(router({}));
    const permit = await client.buildProxyDepositPermit(PERMIT_PARAMS);
    expect(permit.typedData.domain).toEqual({
      name: 'USDC',
      version: '1',
      chainId: 79479957,
      // The permit is verified by the ERC-20 itself.
      verifyingContract: TESTNET_USDC,
    });
    expect(permit.typedData.primaryType).toBe('Permit');
    expect(permit.typedData.types).toEqual(SXBET_PERMIT_TYPES);
  });

  it('signs the five documented fields in order', async () => {
    const { client } = capture(router({}));
    const permit = await client.buildProxyDepositPermit(PERMIT_PARAMS);
    expect(SXBET_PERMIT_TYPES.Permit!.map((f) => f.name)).toEqual([
      'owner',
      'spender',
      'value',
      'nonce',
      'deadline',
    ]);
    expect(permit.typedData.message).toEqual({
      owner: OWNER,
      spender: SPENDER,
      value: '500000000',
      nonce: '7',
      deadline: String(NOW_SECONDS + 6 * 3600),
    });
  });

  it('takes the token address from live metadata so the permit follows the host', async () => {
    const { client } = capture(router({}));
    const permit = await client.buildProxyDepositPermit(PERMIT_PARAMS);
    // Testnet USDC, because the client is pointed at the Toronto host.
    expect(permit.submission.body.tokenAddress).toBe(TESTNET_USDC);
    expect(permit.submission.path).toBe('/user/transfer-to-proxy');
    expect(permit.submission.body.signature).toBe('<caller-signed>');
  });

  it('prefers the executor published by metadata over the caller fallback', async () => {
    const { client } = capture((call) =>
      call.url.endsWith('/metadata/obv3')
        ? json(metadataV3({ transferToProxyExecutorAddress: PUBLISHED_EXECUTOR }))
        : json({ status: 'success', data: {} }),
    );
    const permit = await client.buildProxyDepositPermit(PERMIT_PARAMS);
    expect(permit.typedData.message.spender).toBe(PUBLISHED_EXECUTOR);
    expect(permit.submission.body.spender).toBe(PUBLISHED_EXECUTOR);
  });

  it('requires the caller fallback when metadata omits the executor', async () => {
    const { client } = capture(router({}));
    await expect(
      client.buildProxyDepositPermit({ ...PERMIT_PARAMS, spender: undefined }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('refuses a deadline inside the venue one-hour floor before anything is signed', async () => {
    const { client } = capture(router({}));
    await expect(
      client.buildProxyDepositPermit({
        ...PERMIT_PARAMS,
        deadline: NOW_SECONDS + SXBET_PERMIT_MIN_TTL_SECONDS - 60,
      }),
    ).rejects.toThrow(/seconds in the future/);
  });

  it('refuses a deadline exactly on the floor, which is under it by evaluation time', async () => {
    // The venue documents a one-hour minimum but not whether it compares inclusively, and a
    // floor-exact permit has already aged by the time it is signed and submitted.
    const { client } = capture(router({}));
    await expect(
      client.buildProxyDepositPermit({
        ...PERMIT_PARAMS,
        deadline: NOW_SECONDS + SXBET_PERMIT_MIN_TTL_SECONDS,
      }),
    ).rejects.toThrow(/seconds in the future/);
  });

  it('accepts a deadline at the floor plus the submission margin', async () => {
    const { client } = capture(router({}));
    const safe = NOW_SECONDS + SXBET_PERMIT_MIN_TTL_SECONDS + SXBET_PERMIT_SAFETY_MARGIN_SECONDS;
    const permit = await client.buildProxyDepositPermit({ ...PERMIT_PARAMS, deadline: safe });
    expect(permit.typedData.message.deadline).toBe(String(safe));
  });

  it('requires an explicit acknowledgement before funding someone else’s proxy', async () => {
    const { client } = capture(router({}));
    // The venue checks only that a named proxy is deployed and owned — not that it is
    // yours — and still answers 200, so the money would be unreachable.
    await expect(
      client.buildProxyDepositPermit({ ...PERMIT_PARAMS, proxyAddress: PROXY }),
    ).rejects.toThrow(/confirmExternalProxy/);
    const permit = await client.buildProxyDepositPermit({
      ...PERMIT_PARAMS,
      proxyAddress: PROXY,
      confirmExternalProxy: true,
    });
    expect(permit.submission.body.proxyAddress).toBe(PROXY);
  });

  it('omits proxyAddress entirely when the caller does not name one', async () => {
    const { client } = capture(router({}));
    const permit = await client.buildProxyDepositPermit(PERMIT_PARAMS);
    expect('proxyAddress' in permit.submission.body).toBe(false);
  });

  it('converts amounts digit-for-digit, never through a float', async () => {
    const { client } = capture(router({}));
    const permit = await client.buildProxyDepositPermit({
      ...PERMIT_PARAMS,
      amount: '0.000001',
    });
    expect(permit.typedData.message.value).toBe('1');
    await expect(
      client.buildProxyDepositPermit({ ...PERMIT_PARAMS, amount: '0.0000001' }),
    ).rejects.toThrow(/more than 6 decimal places/);
  });

  it('keeps full precision on a string amount a float would have mangled', async () => {
    // 2^53 + 1 as a string. Routed through a number this becomes 9007199254740992.
    const { client } = capture(router({}));
    const permit = await client.buildProxyDepositPermit({
      ...PERMIT_PARAMS,
      amount: '9007199254740993',
    });
    expect(permit.typedData.message.value).toBe('9007199254740993000000');
  });

  it('refuses a NUMBER amount past the exactly-representable range', async () => {
    // The float has already lost the caller's digits before we ever see it, so signing it
    // would authorise an amount nobody typed. Refused with an actionable instruction.
    const { client } = capture(router({}));
    await expect(
      client.buildProxyDepositPermit({
        ...PERMIT_PARAMS,
        amount: Number.MAX_SAFE_INTEGER + 2,
      }),
    ).rejects.toThrow(/pass it as a string/);
  });

  it('pins the permit token per chain, refusing an unvetted served baseToken', async () => {
    // The permit's verifyingContract IS the token: an unpinned one is blind signing.
    const { client } = capture((call) =>
      call.url.endsWith('/metadata/obv3')
        ? json(
            metadataV3({
              activeAsset: {
                symbol: 'USDC',
                baseToken: '0x9999999999999999999999999999999999999999',
                escrowAddress: ESCROW,
                decimals: 6,
              },
            }),
          )
        : json({ status: 'success', data: {} }),
    );
    await expect(client.buildProxyDepositPermit(PERMIT_PARAMS)).rejects.toThrow(
      /does not match the known token/,
    );
  });

  it('fails closed when the venue serves unexpected activeAsset.decimals', async () => {
    // Over-reporting a balance is the direction that is not fail-safe.
    const { client } = capture((call) =>
      call.url.endsWith('/metadata/obv3')
        ? json(
            metadataV3({
              activeAsset: {
                symbol: 'USDC',
                baseToken: TESTNET_USDC,
                escrowAddress: ESCROW,
                decimals: 18,
              },
            }),
          )
        : json({ status: 'success', data: {} }),
    );
    await expect(client.buildProxyDepositPermit(PERMIT_PARAMS)).rejects.toThrow(
      /activeAsset\.decimals is 18/,
    );
  });
});

describe('sxbet v3 deposit submission', () => {
  const depositBody = {
    status: 'success',
    data: { sessionId: SESSION_ID, proxyAddress: PROXY, value: '500000000' },
  };

  it('signs with the configured key and submits a recoverable permit', async () => {
    const { calls, client } = capture(router({ '/user/transfer-to-proxy': depositBody }));
    const result = await client.depositToProxy(PERMIT_PARAMS);
    expect(result).toEqual({
      sessionId: SESSION_ID,
      proxyAddress: PROXY,
      value: '500000000',
      // A 200 is RECORDED, never settled.
      settled: false,
    });
    const submit = calls.find((c) => c.url.includes('/user/transfer-to-proxy'))!;
    const sent = JSON.parse(submit.body!) as Record<string, string>;
    const recovered = verifyTypedData(
      { name: 'USDC', version: '1', chainId: 79479957, verifyingContract: TESTNET_USDC },
      SXBET_PERMIT_TYPES,
      {
        owner: OWNER,
        spender: SPENDER,
        value: '500000000',
        nonce: '7',
        deadline: String(NOW_SECONDS + 6 * 3600),
      },
      sent.signature!,
    );
    expect(recovered).toBe(new Wallet(PRIVATE_KEY).address);
  });

  it('sends exactly the documented request body', async () => {
    const { calls, client } = capture(router({ '/user/transfer-to-proxy': depositBody }));
    await client.depositToProxy(PERMIT_PARAMS);
    const submit = calls.find((c) => c.url.includes('/user/transfer-to-proxy'))!;
    const sent = JSON.parse(submit.body!) as Record<string, string>;
    expect(Object.keys(sent).sort()).toEqual([
      'deadline',
      'owner',
      'signature',
      'spender',
      'tokenAddress',
      'value',
    ]);
    expect(submit.headers.get('x-sx-api-key')).toBe(API_KEY);
  });

  it('rejects a malformed detached signature before calling the venue', async () => {
    const { calls, client } = capture(router({ '/user/transfer-to-proxy': depositBody }));
    const permit = await client.buildProxyDepositPermit(PERMIT_PARAMS);
    await expect(client.submitProxyDeposit(permit, '0xdeadbeef')).rejects.toThrow(
      /65-byte hex string/,
    );
    expect(calls.some((c) => c.url.includes('/user/transfer-to-proxy'))).toBe(false);
  });

  it('re-pins the token on a hand-crafted permit, which the build-time pin never saw', async () => {
    // submitProxyDeposit relays a permit built anywhere, so the build-time check does not
    // cover it — and the token is exactly what the signature's verifyingContract commits to.
    const { calls, client } = capture(router({ '/user/transfer-to-proxy': depositBody }));
    const permit = await client.buildProxyDepositPermit(PERMIT_PARAMS);
    const forged = {
      ...permit,
      submission: {
        ...permit.submission,
        body: {
          ...permit.submission.body,
          tokenAddress: '0xdeaddeaddeaddeaddeaddeaddeaddeaddeaddead',
        },
      },
    };
    await expect(client.submitProxyDeposit(forged, `0x${'ab'.repeat(65)}`)).rejects.toThrow(
      /does not match the known token/,
    );
    expect(calls.some((call) => call.url.includes('/user/transfer-to-proxy'))).toBe(false);
  });

  it('raises typed errors on hostile permit shapes, never a raw TypeError', async () => {
    // Nothing about a relayed permit's shape is guaranteed by our types, so every read is
    // defensive: a malformed permit is a caller error, not an internal crash.
    const { calls, client } = capture(router({ '/user/transfer-to-proxy': depositBody }));
    const permit = await client.buildProxyDepositPermit(PERMIT_PARAMS);
    const sig = `0x${'ab'.repeat(65)}`;
    const shapes = [
      { ...permit, submission: { ...permit.submission, body: {} } },
      { ...permit, typedData: undefined },
      { ...permit, typedData: { ...permit.typedData, domain: undefined } },
      {
        ...permit,
        submission: {
          ...permit.submission,
          body: { ...permit.submission.body, tokenAddress: null },
        },
      },
    ];
    for (const shape of shapes) {
      await expect(
        client.submitProxyDeposit(shape as unknown as typeof permit, sig),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    expect(calls.some((call) => call.url.includes('/user/transfer-to-proxy'))).toBe(false);
  });

  it('refuses a permit whose chain disagrees with the configured host, both ways', async () => {
    // The permit declares its own chain, so pinning against that alone is self-referential:
    // a self-consistent mainnet permit would otherwise relay through a Toronto client.
    const { calls, client } = capture(router({ '/user/transfer-to-proxy': depositBody }));
    const permit = await client.buildProxyDepositPermit(PERMIT_PARAMS);
    const mainnetPermit = {
      ...permit,
      typedData: { ...permit.typedData, domain: { ...permit.typedData.domain, chainId: 4162 } },
      submission: {
        ...permit.submission,
        body: {
          ...permit.submission.body,
          tokenAddress: '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B',
        },
      },
    };
    // Toronto-configured client, self-consistent MAINNET permit.
    await expect(client.submitProxyDeposit(mainnetPermit, `0x${'ab'.repeat(65)}`)).rejects.toThrow(
      /chainId 4162 but this client is configured for 79479957/,
    );

    // And the inverse: mainnet-configured client, self-consistent TORONTO permit.
    const mainnet = capture(router({ '/user/transfer-to-proxy': depositBody }), {
      baseUrl: 'https://api.sx.bet',
    });
    await expect(mainnet.client.submitProxyDeposit(permit, `0x${'ab'.repeat(65)}`)).rejects.toThrow(
      /chainId 79479957 but this client is configured for 4162/,
    );
    expect(calls.some((call) => call.url.includes('/user/transfer-to-proxy'))).toBe(false);
  });

  it('catches a value the venue recorded differently from what was signed', async () => {
    // The permit is already signed by this point, so an echo that disagrees means the
    // recorded deposit is not the one the caller authorised.
    const { client } = capture(
      router({
        '/user/transfer-to-proxy': {
          status: 'success',
          data: { sessionId: SESSION_ID, proxyAddress: PROXY, value: '999000000' },
        },
      }),
    );
    await expect(client.depositToProxy(PERMIT_PARAMS)).rejects.toThrow(
      /recorded a deposit of 999000000, not the signed 500000000/,
    );
  });

  it('catches a routed-elsewhere deposit through the echoed proxyAddress', async () => {
    // The echo is the documented one chance to notice a stale destination.
    const { client } = capture(
      router({
        '/user/transfer-to-proxy': {
          status: 'success',
          data: { sessionId: SESSION_ID, proxyAddress: ESCROW, value: '500000000' },
        },
      }),
    );
    await expect(
      client.depositToProxy({
        ...PERMIT_PARAMS,
        proxyAddress: PROXY,
        confirmExternalProxy: true,
      }),
    ).rejects.toThrow(/not the requested/);
  });

  it('translates the venue funding rejections into actionable messages', async () => {
    for (const [code, expected] of [
      ['TRANSFER_ALREADY_SUBMITTED', /one permit funds at most once/],
      ['ERC20_PERMIT_BAD_SPENDER', /signed field/],
      ['ERC20_PERMIT_SIGNATURE_MISMATCH', /nonce, token name and chainId/],
      ['PROXY_NOT_DEPLOYED', /deployProxyWallet first/],
    ] as const) {
      const { client } = capture((call) =>
        call.url.includes('/metadata/obv3')
          ? json(metadataV3())
          : json({ status: 'failure', errorCode: code }, 400),
      );
      await expect(client.depositToProxy(PERMIT_PARAMS)).rejects.toThrow(expected);
    }
  });
});

describe('sxbet v3 deposit status and balances', () => {
  it('polls one deposit by its permit digest', async () => {
    const { calls, client } = capture(
      router({
        '/user/transfer-to-proxy/status': {
          status: 'success',
          data: { sessionId: SESSION_ID, status: 'PENDING' },
        },
      }),
    );
    await expect(client.fetchProxyDepositStatus(SESSION_ID)).resolves.toEqual({
      sessionId: SESSION_ID,
      status: 'PENDING',
    });
    expect(calls[0]!.url).toContain(`sessionId=${SESSION_ID}`);
  });

  it('rejects a 0x-prefixed session id, which is not what the venue returns', async () => {
    const { client } = capture(router({}));
    await expect(client.fetchProxyDepositStatus(`0x${SESSION_ID}`)).rejects.toThrow(
      /without a 0x prefix/,
    );
  });

  it('never lets an empty pending list read as success', async () => {
    const { client } = capture(
      router({
        '/user/transfer-to-proxy/pending': { status: 'success', data: { sessionIds: [] } },
      }),
    );
    // The list clears on failure too, so `empty` is a fact about the queue, not the outcome.
    await expect(client.fetchPendingProxyDeposits()).resolves.toEqual({
      sessionIds: [],
      empty: true,
    });
  });

  it('sums spendable as available plus the SIGNED pending delta', async () => {
    const { client } = capture(
      router({
        '/user/balance-v3': {
          status: 'success',
          data: { balances: [balanceRow({ pendingAvailableAmount: '-28000014' })] },
        },
      }),
    );
    const balance = await client.fetchProxyBalance();
    expect(balance.spendable).toBe('1000000000');
    expect(balance.tokenAddress).toBe(TESTNET_USDC);
    expect(balance.decimals).toBe(6);
  });

  it('ignores rows for other tokens when totalling the active asset', async () => {
    const { client } = capture(
      router({
        '/user/balance-v3': {
          status: 'success',
          data: {
            balances: [
              balanceRow(),
              balanceRow({ tokenAddress: '0x2222222222222222222222222222222222222222' }),
            ],
          },
        },
      }),
    );
    await expect(client.fetchProxyBalance()).resolves.toMatchObject({
      spendable: '1028000014',
    });
  });

  it('treats a never-funded account as a normal zero, not an error', async () => {
    const { client } = capture(
      router({ '/user/balance-v3': { status: 'success', data: { balances: [] } } }),
    );
    await expect(client.fetchProxyBalance()).resolves.toMatchObject({
      rows: [],
      spendable: '0',
      escrowed: '0',
    });
  });

  it('reports escrowed capital separately from spendable', async () => {
    const { client } = capture(
      router({
        '/user/balance-v3': {
          status: 'success',
          data: { balances: [balanceRow({ escrowedAmount: '250000000' })] },
        },
      }),
    );
    const balance = await client.fetchProxyBalance();
    expect(balance.escrowed).toBe('250000000');
    expect(balance.spendable).toBe('1028000014');
  });
});

describe('sxbet proxy path refusals', () => {
  it('refuses every proxy verb under v2, which has no proxy model', async () => {
    const { client } = capture(router({}), { apiVersion: 'v2' });
    for (const call of [
      () => client.fetchProxyWallet(),
      () => client.deployProxyWallet(),
      () => client.fetchProxyBalance(),
      () => client.buildProxyDepositPermit(PERMIT_PARAMS),
      () => client.depositToProxy(PERMIT_PARAMS),
      () => client.fetchProxyDepositStatus(SESSION_ID),
      () => client.fetchPendingProxyDeposits(),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(NotSupportedError);
    }
  });

  it('refuses withdrawal rather than emulating a route the venue does not publish', async () => {
    const { client } = capture(router({}));
    await expect(client.withdrawFromProxy()).rejects.toThrow(/no withdrawal endpoint/);
  });

  it('requires an api key: V3 keys every /user route', async () => {
    const { client } = capture(router({}), { apiKey: null });
    await expect(client.fetchProxyWallet()).rejects.toBeInstanceOf(PredictefyError);
  });

  it('points fetchBalance at the proxy path instead of claiming nothing exists', async () => {
    const { client } = capture(router({}));
    await expect(client.fetchBalance()).rejects.toThrow(/use fetchProxyBalance/);
  });
});

describe('sxbet proxy pure helpers', () => {
  it('defaults the permit deadline six hours out, matching the venue example', () => {
    expect(resolvePermitDeadline(undefined, NOW_SECONDS)).toBe(String(NOW_SECONDS + 6 * 3600));
  });

  it('rejects a non-integer or past deadline', () => {
    expect(() => resolvePermitDeadline('not-a-number', NOW_SECONDS)).toThrow(ValidationError);
    expect(() => resolvePermitDeadline(NOW_SECONDS - 1, NOW_SECONDS)).toThrow(ValidationError);
  });

  it('validates the clock on BOTH paths, including the defaulted deadline', () => {
    // The default branch derives the deadline FROM the clock, so an unchecked clock would
    // sign garbage with no caller input being wrong.
    for (const badClock of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => resolvePermitDeadline(undefined, badClock)).toThrow(
        /clock returned an invalid Unix timestamp/,
      );
      expect(() => resolvePermitDeadline(NOW_SECONDS + 99999, badClock)).toThrow(
        /clock returned an invalid Unix timestamp/,
      );
    }
  });

  it('parses token amounts without float rounding', () => {
    expect(parseSxbetTokenAmount('1234567.891234', 6, 'amount')).toBe('1234567891234');
    expect(parseSxbetTokenAmount(500, 6, 'amount')).toBe('500000000');
    // A string keeps digits a float would have rounded away at 2^53.
    expect(parseSxbetTokenAmount('9007199254740993', 6, 'amount')).toBe('9007199254740993000000');
    // The same magnitude as a NUMBER is refused rather than silently approximated.
    expect(() => parseSxbetTokenAmount(Number.MAX_SAFE_INTEGER + 2, 6, 'amount')).toThrow(
      /pass it as a string/,
    );
    expect(() => parseSxbetTokenAmount(Number.NaN, 6, 'amount')).toThrow(ValidationError);
    expect(() => parseSxbetTokenAmount(Number.POSITIVE_INFINITY, 6, 'amount')).toThrow(
      ValidationError,
    );
    expect(() => parseSxbetTokenAmount('-1', 6, 'amount')).toThrow(ValidationError);
    expect(() => parseSxbetTokenAmount('0', 6, 'amount')).toThrow(ValidationError);
  });

  it('adds rows for the same token across escrows', () => {
    const rows: SxbetProxyBalanceRow[] = [
      balanceRow({ availableAmount: '100' }),
      balanceRow({ availableAmount: '250', escrowAddress: PROXY }),
    ];
    expect(selectSxbetSpendable(rows, TESTNET_USDC).spendable).toBe('350');
  });

  it('reports a legitimately negative spendable instead of clamping it to zero', () => {
    // A pending withdrawal larger than the settled balance is a real venue state; clamping
    // would hide an account that cannot currently fund an order.
    const rows: SxbetProxyBalanceRow[] = [
      balanceRow({ availableAmount: '100', pendingAvailableAmount: '-350' }),
    ];
    expect(selectSxbetSpendable(rows, TESTNET_USDC).spendable).toBe('-250');
  });

  it('raises a typed error on malformed venue digits, not a raw BigInt SyntaxError', () => {
    const rows: SxbetProxyBalanceRow[] = [balanceRow({ availableAmount: '12.5' })];
    expect(() => selectSxbetSpendable(rows, TESTNET_USDC)).toThrow(ValidationError);
  });
});
