#!/usr/bin/env node
// sxbet-v3-testnet-e2e.mjs — MANUAL SX Bet OBv3 owner rehearsal. Testnet is the default;
// mainnet requires deliberate double consent. This deploys and funds a real proxy, places one
// small resting order, then proves synchronous cleanup. It is NOT part of `pnpm test`.
//
// ── RUNBOOK ────────────────────────────────────────────────────────────────────────────────
// TESTNET (default; any missing or mismatched mainnet consent keeps this Toronto-only gate):
// 1. In the sx.bet account wizard, generate a NEW V3 API key (V2 keys do not work) and prepare
//    a Toronto wallet funded with at least the deposit amount in testnet USDC.
// 2. Build the SDK so this script can import the compiled client:
//      pnpm --filter @predictefy/sdk build
// 3. Export env (the spender shown is the published Toronto reference):
//      export SXBET_API_BASE_URL=https://api.toronto.sx.bet
//      export SXBET_API_VERSION=v3
//      export SXBET_API_KEY=<newly-generated-v3-key>
//      export SXBET_PRIVATE_KEY=0x<funded-toronto-wallet-key>
//      export SXBET_RPC_URL=https://<toronto-rollup-rpc>
//      export SXBET_SPENDER=0xBB2828D990eC30B46715773b654eC4D44703177d
//      export SXBET_E2E_DEPOSIT_BASE_UNITS=6000000   # optional; 6 USDC
//      export SXBET_E2E_NEGATIVE=true                # optional; prove 0.5 USDC is rejected
// 4. Run: node packages/sdk/scripts/sxbet-v3-testnet-e2e.mjs
//
// MAINNET (REAL FUNDS; requires both consent variables exactly as shown):
// 5. Prepare a registered mainnet wallet with real USDC, then export:
//      export SXBET_E2E_NETWORK=mainnet
//      export SXBET_E2E_I_UNDERSTAND_REAL_FUNDS=yes
//      export SXBET_API_BASE_URL=https://api.sx.bet
//      export SXBET_API_VERSION=v3
//      export SXBET_API_KEY=<newly-generated-v3-key>
//      export SXBET_PRIVATE_KEY=0x<funded-mainnet-wallet-key>
//      export SXBET_RPC_URL=https://rpc-rollup.sx.technology # optional mainnet-only default
//      export SXBET_E2E_DEPOSIT_BASE_UNITS=6000000           # optional; 6 USDC
//      export SXBET_E2E_NEGATIVE=true                        # optional; prove 0.5 USDC is rejected
//    Do not set SXBET_SPENDER for mainnet. It is read only from GET /metadata/obv3.
// 6. Run: node packages/sdk/scripts/sxbet-v3-testnet-e2e.mjs
// Both modes default to a 6-USDC deposit and a 5-USDC order. Mainnet withdrawal is out of scope.
// ────────────────────────────────────────────────────────────────────────────────────────────

const PREFIX = '[sxbet-v3-e2e]';
const HOST = 'api.toronto.sx.bet';
const CHAIN_ID = 79479957;
const BASE_TOKEN = '0x1BC6326EA6aF2aB8E4b6Bc83418044B1923b2956';
const MAINNET_HOST = 'api.sx.bet';
const MAINNET_CHAIN_ID = 4162;
const MAINNET_BASE_TOKEN = '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B';
const MAINNET_RPC_URL = 'https://rpc-rollup.sx.technology';
// Live mainnet GET /metadata/obv3 on 2026-08-22 raised the universal order floor to 5 USDC.
const LIVE_MAINNET_ORDER_MINIMUM_BASE_UNITS = 5_000_000n;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const POLL_MS = 5_000;
const POLL_TIMEOUT_MS = 5 * 60_000;
const names = [
  'metadata asserts',
  'deploy proxy',
  'proxy deployed',
  'read permit token state',
  'submit permit deposit',
  'deposit settled',
  'proxy balance',
  'select active market',
  'prepare GTC order',
  'place GTC order',
  'cancel order',
  'reject sub-minimum order',
];
const results = names.map((label) => ({ label, status: 'FAIL', detail: 'not reached' }));
let provider;
let rehearsalNetwork = 'testnet';

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`missing required env ${name} (see the runbook above)`);
  return value;
}

function message(error) {
  let text = error instanceof Error ? error.message : String(error);
  for (const name of ['SXBET_API_KEY', 'SXBET_PRIVATE_KEY']) {
    const secret = process.env[name];
    if (secret) text = text.replaceAll(secret, '<redacted>');
  }
  return text;
}

function pair(label, actual, expected, normalize = (value) => value) {
  if (normalize(actual) !== normalize(expected)) {
    throw new Error(`${label} mismatch: actual=${String(actual)} expected=${String(expected)}`);
  }
}

function readEnv() {
  // Safety comes before every other env read and before any import with module-load defaults.
  const mainnet =
    process.env.SXBET_E2E_NETWORK === 'mainnet' &&
    process.env.SXBET_E2E_I_UNDERSTAND_REAL_FUNDS === 'yes';
  rehearsalNetwork = mainnet ? 'mainnet' : 'testnet';
  const host = mainnet ? MAINNET_HOST : HOST;
  const rawBaseUrl = required('SXBET_API_BASE_URL');
  let parsed;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    throw new Error(
      `refusing to run: SXBET_API_BASE_URL must resolve to ${host}; a prior runbook nearly placed mainnet orders`,
    );
  }
  if (parsed.hostname !== host) {
    throw new Error(
      `refusing to run: SXBET_API_BASE_URL hostname must be exactly ${host}; a prior runbook nearly placed mainnet orders`,
    );
  }
  pair('SXBET_API_VERSION', required('SXBET_API_VERSION'), 'v3');
  const apiKey = required('SXBET_API_KEY');
  const privateKey = required('SXBET_PRIVATE_KEY');
  const rpcUrl = mainnet
    ? (process.env.SXBET_RPC_URL ?? MAINNET_RPC_URL)
    : required('SXBET_RPC_URL');
  // Mainnet accepts the permit spender only from the live metadata response.
  const spender = mainnet ? undefined : required('SXBET_SPENDER');
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error('SXBET_PRIVATE_KEY is invalid');
  if (!mainnet && !ADDRESS_RE.test(spender)) throw new Error('SXBET_SPENDER is not an EVM address');
  try {
    new URL(rpcUrl);
  } catch {
    throw new Error('SXBET_RPC_URL is not a valid URL');
  }
  // Live mainnet raised orderSizeMinimum to 5 USDC on 2026-08-22. Keep one extra USDC in
  // the default deposit while allowing smaller explicit Toronto rehearsals to remain valid.
  const rawAmount = process.env.SXBET_E2E_DEPOSIT_BASE_UNITS ?? '6000000';
  if (!/^\d+$/.test(rawAmount))
    throw new Error('SXBET_E2E_DEPOSIT_BASE_UNITS must be integer base units');
  const amountBaseUnits = BigInt(rawAmount);
  const depositMinimum = mainnet ? LIVE_MAINNET_ORDER_MINIMUM_BASE_UNITS : 1_000_000n;
  if (amountBaseUnits < depositMinimum) {
    throw new Error(`deposit must be at least ${depositMinimum} base units`);
  }
  const rawNegative = (process.env.SXBET_E2E_NEGATIVE ?? 'true').toLowerCase();
  if (rawNegative !== 'true' && rawNegative !== 'false') {
    throw new Error('SXBET_E2E_NEGATIVE must be true or false');
  }
  return {
    mainnet,
    baseUrl: parsed.origin,
    apiKey,
    privateKey,
    rpcUrl,
    spender,
    chainId: mainnet ? MAINNET_CHAIN_ID : CHAIN_ID,
    baseToken: mainnet ? MAINNET_BASE_TOKEN : BASE_TOKEN,
    amountBaseUnits,
    negative: rawNegative === 'true',
  };
}

function printMainnetBanner() {
  console.error(`
${PREFIX} !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
${PREFIX} REAL-FUNDS MAINNET REHEARSAL
${PREFIX} This deposits real USDC from the supplied wallet into the SX Bet proxy.
${PREFIX} It places and cancels one real >=5-USDC order.
${PREFIX} It attempts one sub-minimum order that the venue must reject.
${PREFIX} Funds remain in the proxy afterwards; withdrawal is out of scope.
${PREFIX} !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!`);
}

async function step(number, run) {
  console.log(`\n${PREFIX} STEP ${number}: ${names[number]}`);
  try {
    const value = await run();
    results[number] = { label: names[number], status: 'PASS', detail: '' };
    console.log(`${PREFIX} STEP ${number} PASS`);
    return value;
  } catch (error) {
    results[number].detail = message(error);
    console.error(`${PREFIX} STEP ${number} FAIL: ${results[number].detail}`);
    throw error;
  }
}

async function fetch200(url, label) {
  const response = await fetch(url); // Deliberately keyless.
  pair(`${label} HTTP status`, response.status, 200);
  return response.json();
}

async function poll(label, read, describe, done, failed = () => false) {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  for (;;) {
    const value = await read();
    console.log(`${PREFIX} ${label}: ${describe(value)}`);
    if (failed(value)) throw new Error(`${label} reported FAILED`);
    if (done(value)) return value;
    if (Date.now() >= deadline) throw new Error(`${label} did not settle within 5 minutes`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function activeData(body, label) {
  if (!body || typeof body !== 'object' || body.status !== 'success') {
    throw new Error(
      `${label} response status mismatch: actual=${String(body?.status)} expected=success`,
    );
  }
  return body.data;
}

async function main() {
  const env = readEnv();
  if (env.mainnet) printMainnetBanner();
  const metadata = await step(0, async () => {
    const body = activeData(await fetch200(`${env.baseUrl}/metadata/obv3`, 'metadata'), 'metadata');
    const asset = body?.activeAsset;
    const domain = body?.domain;
    pair('activeAsset.decimals', asset?.decimals, 6);
    pair('domain.version', domain?.version, '1');
    if (!ADDRESS_RE.test(String(domain?.verifyingContract)))
      pair('domain.verifyingContract', domain?.verifyingContract, 'EVM address');
    if (!ADDRESS_RE.test(String(asset?.escrowAddress)))
      pair('activeAsset.escrowAddress', asset?.escrowAddress, 'EVM address');
    pair('domain.verifyingContract', domain.verifyingContract, asset.escrowAddress, (value) =>
      value.toLowerCase(),
    );
    pair('domain.chainId', Number(domain.chainId ?? body.chainId), env.chainId);
    pair('activeAsset.baseToken', asset?.baseToken, env.baseToken, (value) =>
      String(value).toLowerCase(),
    );
    let spender = env.spender;
    if (env.mainnet) {
      spender = body?.transferToProxyExecutorAddress;
      if (!ADDRESS_RE.test(String(spender))) {
        throw new Error(
          'mainnet metadata data.transferToProxyExecutorAddress is missing or not an EVM address',
        );
      }
    }
    const oddsStep = Number(body.oddsLadderStepSize);
    if (!Number.isSafeInteger(oddsStep) || oddsStep <= 0)
      pair('oddsLadderStepSize', body.oddsLadderStepSize, 'positive integer');
    console.log(
      `${PREFIX} metadata chain=${env.chainId} token=${asset.baseToken} escrow=${asset.escrowAddress}`,
    );
    return { baseToken: asset.baseToken, oddsStep: BigInt(oddsStep), spender };
  });

  // All env is validated before these imports; Step 0 also runs before client construction.
  const [{ SxbetAccountClient }, { Contract, JsonRpcProvider, Wallet, formatUnits }] =
    await Promise.all([import('../dist/index.js'), import('ethers')]);
  const wallet = new Wallet(env.privateKey);
  const client = new SxbetAccountClient({
    credentials: { apiKey: env.apiKey, privateKey: env.privateKey, rpcUrl: env.rpcUrl },
    baseUrl: env.baseUrl,
    apiVersion: 'v3',
  });
  console.log(`${PREFIX} owner=${wallet.address} spender=${metadata.spender}`);

  const deployment = await step(1, async () => {
    const value = await client.deployProxyWallet();
    console.log(
      `${PREFIX} deploy status=${value.status} address=${value.address} session=${value.sessionId ?? 'none'}`,
    );
    return value;
  });
  const proxy = await step(2, () =>
    poll(
      'proxy',
      () => client.fetchProxyWallet(),
      (value) => `address=${value.address} deployed=${value.deployed}`,
      (value) => value.deployed === true,
    ),
  );
  pair('deployed proxy address', proxy.address, deployment.address, (value) => value.toLowerCase());

  const tokenState = await step(3, async () => {
    provider = new JsonRpcProvider(env.rpcUrl);
    const token = new Contract(
      metadata.baseToken,
      ['function name() view returns (string)', 'function nonces(address) view returns (uint256)'],
      provider,
    );
    const [network, tokenName, nonce] = await Promise.all([
      provider.getNetwork(),
      token.name(),
      token.nonces(wallet.address),
    ]);
    pair('SXBET_RPC_URL chainId', Number(network.chainId), env.chainId);
    if (typeof tokenName !== 'string' || !tokenName)
      pair('token name()', tokenName, 'non-empty string');
    console.log(`${PREFIX} token=${metadata.baseToken} name=${tokenName} nonce=${nonce}`);
    return { tokenName, nonce: nonce.toString() };
  });
  const deposit = await step(4, async () => {
    const value = await client.depositToProxy({
      amount: formatUnits(env.amountBaseUnits, 6),
      spender: metadata.spender,
      nonce: tokenState.nonce,
      tokenName: tokenState.tokenName,
      tokenVersion: '1',
    });
    pair('deposit settled', value.settled, false);
    pair('deposit value', value.value, env.amountBaseUnits.toString());
    pair('deposit proxy', value.proxyAddress, proxy.address, (item) => item.toLowerCase());
    console.log(
      `${PREFIX} deposit session=${value.sessionId} proxy=${value.proxyAddress} value=${value.value}`,
    );
    return value;
  });
  await step(5, () =>
    poll(
      'deposit',
      () => client.fetchProxyDepositStatus(deposit.sessionId),
      (value) => `session=${value.sessionId} status=${value.status}`,
      (value) => value.status === 'SUCCESS',
      (value) => value.status === 'FAILED',
    ),
  );

  // Cap at the 5-USDC mainnet floor observed live on 2026-08-22. Mainnet's env validation
  // above ensures an explicit deposit cannot underfund this order; Toronto may still use less.
  const orderBaseUnits =
    env.amountBaseUnits < LIVE_MAINNET_ORDER_MINIMUM_BASE_UNITS
      ? env.amountBaseUnits
      : LIVE_MAINNET_ORDER_MINIMUM_BASE_UNITS;
  await step(6, async () => {
    const balance = await client.fetchProxyBalance();
    console.log(
      `${PREFIX} spendable=${balance.spendable} (${formatUnits(balance.spendable, balance.decimals)} USDC)`,
    );
    if (BigInt(balance.spendable) < orderBaseUnits)
      throw new Error(`spendable ${balance.spendable} is below order amount ${orderBaseUnits}`);
  });
  const market = await step(7, async () => {
    const body = activeData(
      await fetch200(`${env.baseUrl}/markets/active`, 'markets/active'),
      'markets/active',
    );
    if (!Array.isArray(body?.markets))
      throw new Error('markets/active data.markets was not an array');
    const value = body.markets.find(
      (item) => item?.status === 'ACTIVE' && HASH_RE.test(item.marketHash),
    );
    if (!value)
      throw new Error('markets/active returned no ACTIVE market with a bytes32 marketHash');
    console.log(
      `${PREFIX} market=${value.marketHash} outcome=${String(value.outcomeOneName ?? '#0')}`,
    );
    return value;
  });
  const params = await step(8, async () => {
    const ladderUnit = metadata.oddsStep * 10n ** 15n;
    const odds = ((10n ** 18n + ladderUnit - 1n) / ladderUnit) * ladderUnit;
    if (odds <= 0n || odds >= 10n ** 20n)
      throw new Error(`no conservative valid ladder price for step ${metadata.oddsStep}`);
    const value = {
      marketId: `sxbet:${market.marketHash}`,
      outcomeId: `${market.marketHash}#0`,
      side: 'buy',
      type: 'limit',
      amount: Number(formatUnits(orderBaseUnits, 6)),
      price: Number(formatUnits(odds, 20)),
    };
    console.log(
      `${PREFIX} GTC amount=${value.amount} price=${value.price} outcomeId=${value.outcomeId}`,
    );
    return value;
  });
  const order = await step(9, async () => {
    const value = await client.createOrder(params);
    if (value.status === 'failed') throw new Error('venue returned FAILED');
    if (!HASH_RE.test(value.id)) pair('orderId', value.id, 'bytes32');
    console.log(`${PREFIX} PROOF orderId=${value.id} status=${value.status}`);
    return value;
  });
  await step(10, async () => {
    const value = await client.cancelOrder(order.id);
    const matched = value.orders.some(
      (item) => item.orderHash.toLowerCase() === order.id.toLowerCase(),
    );
    if (!value.settled || value.cancelledCount < 1 || !matched)
      throw new Error(`cancel was not settled (count=${value.cancelledCount}, matched=${matched})`);
    console.log(`${PREFIX} cancelled orderId=${order.id} settled=${value.settled}`);
  });
  await step(11, async () => {
    if (!env.negative) {
      console.log(`${PREFIX} negative probe disabled by SXBET_E2E_NEGATIVE=false`);
      return;
    }
    let unexpected;
    try {
      unexpected = await client.createOrder({ ...params, amount: 0.5 });
    } catch (error) {
      const reason = `${String(error?.code ?? '')} ${message(error)}`;
      if (!/(minimum|size|too[_ -]?small|below)/i.test(reason))
        throw new Error(`0.5-USDC order failed for an unexpected reason: ${reason}`);
      console.log(`${PREFIX} 0.5-USDC GTC rejected as required: ${reason.trim()}`);
      return;
    }
    console.error(
      `${PREFIX} !!! LOUD WARNING: venue accepted the documented-subminimum 0.5-USDC order ${unexpected.id}`,
    );
    if (unexpected.status === 'open' && HASH_RE.test(unexpected.id)) {
      const cleanup = await client.cancelOrder(unexpected.id);
      if (!cleanup.settled)
        throw new Error(`venue accepted 0.5 USDC and cleanup did not settle for ${unexpected.id}`);
      console.error(`${PREFIX} unexpected resting order was cancelled: ${unexpected.id}`);
    }
    throw new Error('venue accepted a 0.5-USDC GTC order below the metadata orderSizeMinimum');
  });
}

async function run() {
  try {
    await main();
  } catch (error) {
    console.error(`${PREFIX} FAILED: ${message(error)}`);
    process.exitCode = 1;
  } finally {
    if (provider) provider.destroy();
    console.log(`\n── SX BET V3 ${rehearsalNetwork.toUpperCase()} E2E SUMMARY ──`);
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index];
      console.log(
        `STEP ${index}: ${result.status} — ${result.label}${result.detail ? ` (${result.detail})` : ''}`,
      );
    }
    const passed = results.every((result) => result.status === 'PASS');
    console.log(`OVERALL: ${passed ? 'PASS' : 'FAIL'}`);
    if (rehearsalNetwork === 'testnet') {
      console.log(
        'This rehearsal satisfies the pre-flip requirement in docs/DEPLOYMENT.md §6.2.118.',
      );
    } else {
      console.log('Mainnet funds remain in the SX Bet proxy; withdrawal is out of scope.');
    }
  }
}

run();
