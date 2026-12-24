# @predictefy/sdk

The official TypeScript client for **Predictefy's unified prediction-market intelligence
and execution infrastructure**. Integrate once against one normalized contract, then
change the venue client or `venue` parameter to access a different prediction-market
venue.

The client covers all 16 current product venues (Polymarket, Kalshi, Opinion,
Myriad, Gemini, Hyperliquid, Limitless, Polymarket US, Rain, PredictFun,
SX Bet, Pascal, XO Market, PRED, PredictStreet, Novig), plus the cross-venue router, history,
market relationships, Trader Intelligence, and capability-qualified execution paths.
Smarkets stays implemented but is not available on this deployment, with no agreement ; every hosted `/api/smarkets/…` read
answers `404 EXCHANGE_NOT_AVAILABLE` and router fan-outs exclude it — so it is absent from the
served count while its client-side owner-account path below is unaffected.

Pascal, XO Market, and PRED ship isolated server execution paths. Pascal supports
server-built place and cancel permits (build, submit, and cancel). XO Market supports
build, submit, and off-chain CLOB REST cancel behind a verified exchange allowlist
(no live credentialed XO submit or cancel has been verified end-to-end yet). PRED was switched off on 2026-08-13 after the
venue confirmed it rejects platform-key submits for caller-owned Safe makers, so only builds and
client signing remain valid there. Catalog reads and order books cover all three, plus a public
trades tape on Pascal only. Pascal alone has a hosted account path (public balances, positions,
open orders and fills by Solana owner address, 2026-09-19); none has a venue-history path.

PredictStreet adds keyless ADI Chain catalog/detail/books plus a server-built VAULT execution
path supporting build, submit, and cancel (`POST /api/orders/cancel`). Venue trading availability
is configured per deployment, so read each venue's current verbs from the execution
venue registry rather than inferring them from SDK support.

Thin by design: global `fetch`, Node `>=20.19 <21 || >=22.12` (Node 22.12+ recommended),
ESM with bundled types. This range is required because transitive `rpc-websockets` loads
ESM-only `uuid` via CommonJS `require()`, which needs unflagged `require(esm)`: Node 20.19
received the LTS backport and Node 22 supports it from 22.12, while Node 21 and Node
22.0–22.11 do not. Hosted market-data logic lives server-side; optional venue-account readers
and signers run locally in your process.

`client.account` is the unified Account Intelligence facade. Public account reads use the hosted API;
configured Kalshi, Gemini, and Smarkets owner reads route locally through
`client.accounts.<venue>`. Credentials and owner responses never transit Predictefy. Gemini
supports current positions, active orders, and aggregate fills from filled-order history;
balance remains unsupported because no Prediction Markets balance/cash endpoint is documented.

## Using an LLM or building an agent?

Install the Predictefy Agent Skill for AI coding agents (Claude Code, Codex, Cursor, and other compatible tools):

```bash
npx skills add docs.predictefy.com
```

Predictefy provides an MCP server exposing **71 tools**: **61 default tools**, being **52 read, intelligence, and platform
tools** across **16 available prediction-market venues** (treating price gaps as indicative price
discrepancies) plus **9 paper tools** for simulated orders, and **10 guardrailed execution tools**
that stay off until you opt in. Connect your client in one line with
`npx -y @predictefy/mcp` (free API key from [portal.predictefy.com/keys](https://portal.predictefy.com/keys)).
Without tool calling, paste `https://docs.predictefy.com/llms.txt` into your LLM as an integration brief.

Guides:

- [Get real-time Polymarket data](https://docs.predictefy.com/guides/polymarket-realtime-data/)
- [Download Polymarket and Kalshi historical data](https://docs.predictefy.com/guides/polymarket-kalshi-history/)
- [MCP server for Polymarket and Kalshi](https://docs.predictefy.com/guides/mcp-polymarket-kalshi/)
- [AI agents guide](https://docs.predictefy.com/guides/agents/)

## Quickstart

> **Release status:** `@predictefy/sdk@1.0.0-beta.22` is published on npm. The current
> Python SDK release is `predictefy==1.0.0b22` on PyPI.

```ts
import Predictefy from '@predictefy/sdk';

const client = new Predictefy({ apiKey: process.env.PREDICTEFY_API_KEY });
const markets = await client.polymarket.fetchMarkets({ limit: 5, query: 'fed' });
console.log(
  markets.map((m) => m.title),
  markets.page?.total,
);
```

The same verbs exist on every venue and are drop-in compatible with familiar exchange-style SDK verbs:

```ts
// Books, the tape, and candles are outcome-keyed: resolve an `outcomeId` from that
// venue's own catalog first. A venue-native ticker or symbol is not resolved for you.
const [market] = await client.kalshi.fetchMarkets({ limit: 1, status: 'active' });
const outcomeId = market.outcomes[0].outcomeId;

await client.kalshi.fetchOrderBook({ outcomeId });
await client.kalshi.fetchOHLCV({ outcomeId, resolution: '1h', limit: 500 });

// `client.exchange(id)` is the dynamic form of the same verbs on any venue.
const hyperliquid = client.exchange('hyperliquid');
const [hlMarket] = await hyperliquid.fetchMarkets({ limit: 1, status: 'active' });
await hyperliquid.fetchTrades({ outcomeId: hlMarket.outcomes[0].outcomeId });

await client.router.fetchMarkets({ query: 'election', status: 'active' }); // all venues
// Rows from the `/api/{exchange}/…` verbs name their origin venue as `sourceExchange`;
// the native `/v1/…` surface uses `venue`. No row carries an `exchange` field.
await client.fetchDiscrepancies({ live: true }); // indicative price discrepancies
// Binary markets spelled Over/Under, Long/Short, Up/Down or X/Not X carry `side: "yes"` on the affirmative outcome; read `outcomes[].side`, not the label.
```

`fetchOHLCV` serves up to **5000 candles per call** (the server cap); page longer ranges
with `start`/`end`.

Webhook endpoint management and stable newest-last delivery polling live under one namespace:

```ts
const endpoint = await client.webhooks.create({
  url: 'https://hooks.example.com/predictefy',
  events: ['execution.status.changed'],
});
const page = await client.webhooks.deliveries(endpoint.id, { after: undefined, limit: 50 });
await client.webhooks.delete(endpoint.id);
```

The create response is the only response containing the signing secret. Pass `nextCursor` back as
`after`; each page is ordered oldest-to-newest.

## Auth

Pass `apiKey` (or set the `PREDICTEFY_API_KEY` environment variable). The key is sent as
`Authorization: Bearer <key>`, is never logged, is redacted from every error field (`message`,
`code`, `requestId`, `exchange`), and is held in a private field so `console.log(client)` /
`util.inspect(client)` never print it.

```ts
const client = new Predictefy({
  apiKey: 'pk_...', // falls back to PREDICTEFY_API_KEY
  baseUrl: 'https://data.predictefy.com', // default
  retryOn429: true, // default: GET requests are retried once on 429 (waits 1s;
  //                   honors a Retry-After header if the server ever sends one —
  //                   it currently rate-limits on a one-second window without it).
  //                   POSTs (batch books, execution price, checkout) are NEVER
  //                   auto-retried: a replay could double upstream work/charges.
  //                   A 429 whose envelope says `retryable: false` is surfaced at once:
  //                   the server's flag is authoritative, the SDK never retries against it.
  //                   Separately, GET requests also retry a transport failure (connection
  //                   reset, DNS, connect timeout) twice with a short backoff; POSTs are never
  //                   retried automatically; the error names the underlying cause.
});
```

## Venue-direct credentials stay client-side

Credentials configured under `venueCredentials` are supplied to the SDK running on your
machine. They are used only for direct venue requests from that process and are never sent to
Predictefy reads, stream, or exec origins. Call-scoped execution relay credentials are covered
separately below.

The optional `fetch` override is only for Predictefy-hosted requests. Direct venue traffic uses
the separate `venueFetch` override, which defaults independently to the platform fetch. Treat
`venueFetch` as credential-trusted: it can receive venue API keys, signatures, and authentication
headers, so never point it at an observability proxy or another untrusted wrapper.

```ts
import { Predictefy, PREDICTEFY_EXEC_BASE_URL, makeHyperliquidSigner } from '@predictefy/sdk';

const client = new Predictefy({
  apiKey: process.env.PREDICTEFY_API_KEY,
  // Explicit opt-in: execution never falls back to the reads API.
  execBaseUrl: PREDICTEFY_EXEC_BASE_URL,
  venueCredentials: {
    hyperliquid: { address: '0x...' }, // public address only
    polymarket: {
      address: '0x...', // public reads + POLY_ADDRESS
      apiKey: process.env.POLYMARKET_API_KEY!,
      secret: process.env.POLYMARKET_API_SECRET!, // signs CLOB reads in-process
      passphrase: process.env.POLYMARKET_PASSPHRASE!,
    },
    opinion: {
      apiKey: process.env.OPINION_API_KEY!, // sent only to Opinion's fixed API origin
    },
    predictfun: {
      apiKey: process.env.PREDICTFUN_API_KEY!, // sent only to predict.fun's fixed API origin
      privateKey: process.env.PREDICTFUN_PRIVATE_KEY!, // signs the dynamic JWT challenge locally
    },
    kalshi: {
      apiKeyId: process.env.KALSHI_API_KEY_ID!,
      privateKeyPem: process.env.KALSHI_PRIVATE_KEY!, // stays in this process
    },
    rain: {
      privateKey: process.env.RAIN_PRIVATE_KEY!, // signs raw Arbitrum txs locally
      rpcUrl: process.env.ARBITRUM_RPC_URL, // signed bytes go only to this RPC
    },
    gemini: {
      apiKey: process.env.GEMINI_API_KEY!,
      apiSecret: process.env.GEMINI_API_SECRET!, // signs locally; never sent to Predictefy
    },
    smarkets: {
      email: process.env.SMARKETS_EMAIL!, // sent venue-direct to Smarkets only
      password: process.env.SMARKETS_PASSWORD!, // full-account login; never sent to Predictefy
    },
    myriad: {
      privateKey: process.env.MYRIAD_PRIVATE_KEY!, // signs BNB EIP-712 orders locally
      apiKey: process.env.MYRIAD_API_KEY!, // tied to the same SIWE-connected wallet
      apiSecret: process.env.MYRIAD_API_SECRET!, // signs API requests locally; never sent
      rpcUrl: process.env.BNB_RPC_URL, // reads chain id, collateral, and token decimals
    },
    polymarketUs: {
      keyId: process.env.POLYMARKET_US_KEY_ID!, // sent only to Polymarket US
      secretKey: process.env.POLYMARKET_US_SECRET_KEY!, // base64 Ed25519 key; signs locally
    },
    limitless: {
      privateKey: process.env.LIMITLESS_PRIVATE_KEY!, // signs Base CTF EIP-712 orders locally
      apiKey: process.env.LIMITLESS_API_KEY!, // sent venue-direct as x-api-key, never to Predictefy
    },
    sxbet: {
      privateKey: process.env.SXBET_PRIVATE_KEY!, // signs orders, fills, and cancels locally
      apiKey: process.env.SXBET_API_KEY, // optional; heartbeat only
    },
  },
});

await client.accounts.hyperliquid.fetchBalance();
await client.accounts.polymarket.fetchPositions();
await client.accounts.polymarket.fetchOpenOrders({ address: '0x...' });
await client.accounts.kalshi.fetchOpenOrders();
// One signed request per batch. Every requested item gets its own outcome —
// 'placed' | 'rejected' | 'unknown' — so a partly-accepted batch is never reported
// as all-or-nothing. Kalshi publishes no fixed batch size (it describes the ceiling as
// scaling with your tier's write budget), so the SDK claims no venue cap: it refuses only
// absurd payloads at its own 1,000-item shape bound, plus your capacity if you supply one.
// Note: the per-item `error` entry is present in Kalshi's spec schemas but never illustrated
// in the rendered reference examples, so per-item semantics stay unverified pending a live
// round-trip — treat `unknown` as genuinely unresolved rather than as a failure.
const batch = await client.accounts.kalshi.batchCreateOrders(
  [
    { marketId: 'KXTEST', outcomeId: 'yes', side: 'buy', type: 'limit', amount: 10, price: 0.56 },
    { marketId: 'KXTEST', outcomeId: 'yes', side: 'sell', type: 'limit', amount: 5, price: 0.61 },
  ],
  { writeBucketCapacity: 100 }, // optional; read it from your own venue account limits
);
for (const result of batch.results) {
  if (result.status === 'placed') {
    await client.accounts.kalshi.batchCancelOrders([result.orderId!]);
  } else if (result.status === 'unknown') {
    // NEVER treat 'unknown' as "did not happen": the venue gave no usable outcome, so an
    // order may be resting right now. Reconcile against the venue before retrying —
    // `result.orderId` is present whenever the venue named one.
    console.warn('unresolved batch item', result.index, result.clientOrderId, result.orderId);
    await client.accounts.kalshi.fetchOpenOrders();
  }
}
// The same configured credentials make owner reads available on the unified facade.
await client.account.fetchBalances({ venue: 'kalshi', accountId: 'owner' });
await client.account.fetchOpenOrders({ venue: 'smarkets', accountId: 'owner' });
await client.accounts.rain.createOrder({
  marketId: 'rain:...',
  outcomeId: 'rain:...:0',
  side: 'buy',
  type: 'market',
  amount: 10,
});
await client.accounts.gemini.createOrder({
  // Canonical outcome ids are `GEMI:{eventTicker}:{instrumentSymbol}:{side}` — pass the one
  // fetchMarket returns. The legacy 3-part `GEMI:{instrumentSymbol}:{side}` is still accepted.
  marketId: 'gemi-GEMI-AFCCHAMP27-BALTIMORE',
  outcomeId: 'GEMI:AFCCHAMP27:GEMI-AFCCHAMP27-BALTIMORE:yes',
  side: 'buy',
  type: 'limit',
  amount: 10,
  price: 0.42,
});
await client.accounts.gemini.cancelOrder('12345');
// Smarkets `amount` is the currency AT RISK: back stake on buy, lay liability on sell.
await client.accounts.smarkets.createOrder({
  marketId: '128939', // Smarkets market id
  outcomeId: '123456', // Smarkets contract id
  side: 'buy',
  type: 'limit',
  amount: 5, // GBP stake
  price: 0.42,
});
await client.accounts.myriad.createOrder({
  marketId: 'myriad:ob:56:42',
  outcomeId: 'myriad:ob:56:42:0',
  side: 'buy',
  type: 'limit',
  amount: 1,
  price: 0.57,
});
await client.accounts.polymarketUs.createOrder({
  marketId: 'will-x-happen',
  outcomeId: 'will-x-happen:long',
  side: 'buy',
  type: 'limit',
  amount: 10, // contracts
  price: 0.55,
});
await client.accounts.limitless.createOrder({
  marketId: 'market-slug', // Limitless market slug
  outcomeId: '7434...7621', // CTF token id
  side: 'buy',
  type: 'limit',
  amount: 1.25, // shares
  price: 0.57,
});
// SX Bet requires a registered sx.bet account for this wallet and one-time
// betting enablement for USDC on SX Network. A key-only wallet is rejected.
const sxbetMaker = await client.accounts.sxbet.createOrder({
  marketId: 'sxbet:0x...',
  outcomeId: '0x...#0',
  side: 'buy',
  type: 'limit',
  amount: 10, // mainnet maker minimum from live metadata on 2026-07-27
  price: 0.05,
});
await client.accounts.sxbet.cancelOrder(sxbetMaker.id);

const signer = makeHyperliquidSigner({
  privateKey: process.env.HL_AGENT_PRIVATE_KEY!,
  agentFor: process.env.HL_MASTER_ADDRESS!,
});
const result = await client.exec.createOrder(
  { venue: 'hyperliquid', owner: signer.owner /* remaining build params */ },
  signer,
);
// Inspect result.warnings; funding is 'not_required' for first-party HIP-4 spot collateral.
```

Hosted Polymarket prerequisite transactions are available through the same OpenAPI funding-step
operation. The SDK returns complete unsigned Polygon transactions in execution order; review, sign,
and broadcast them locally:

```ts
const funding = await client.funding.buildFundingSteps({
  venue: 'polymarket',
  amount: '25',
  sourceAsset: 'usdce',
  exchange: 'ctf',
  recipient: '0x...',
});
```

## Myriad direct authentication

Myriad private Order Book requests require either `apiKey` + `apiSecret`, or an already-issued SIWE
session `accessToken`. The SDK signs HMAC requests as
`timestamp.METHOD.path+query.rawBody`, sends `x-api-key`, `x-api-timestamp`, and
`x-api-signature`, and enforces Myriad's 30-second clock-window diagnostics. The exact serialized
body is signed and sent once; redirects are refused. The private key and API secret remain in the
caller process, and none of these credentials transit a Predictefy server.

The [official Myriad authentication reference](https://docs.myriad.markets/builders/myriad-api-reference)
requires one SIWE login to connect the trading wallet and mint a key/secret. SIWE is not repeated per
order. First-party clients may instead supply the resulting short-lived `accessToken` and handle its
refresh outside this client. An API key issued without a secret stopped working after Myriad's
August 15, 2026 cutoff; the SDK now rejects that retired beta credential shape before any network
request. `clientOrderId` additionally requires `apiKey`, including when session auth is used.

## Hyperliquid HIP-4 funding (source-ready)

Today's first-party HIP-4 outcome assets are spot-class and spend from spot USDC measured as
`total - hold`. Their build response contains
`collateral: { ledger: 'spot', destinationDex: null }`. The SDK convenience path short-circuits any
non-`built` replay, strictly validates the fresh order and both copies of that descriptor, signs the
owner-bound order locally, and submits it without any funding-route call, balance read, or transfer.

Default-on `autoFund` returns an SDK-only informational result with `status: 'not_required'` and
`reason: 'collateral_destination_matches_source'`. Set `{ autoFund: false }` only to omit that
decoration. `autoFundMax` is reserved for a future named builder DEX and has no effect on first-party
HIP-4 orders. `client.funding.buildFundingSteps({ venue: 'hyperliquid', owner, targetAmount })`
reads spot readiness and returns zero steps with `readiness_only` when no target was supplied,
otherwise `collateral_already_in_place` or `insufficient_spot_usdc`.

The separate funding-step signer and submit helper refuse every transfer today. First-party HIP-4
transfers are never valid, and a future named `destinationDex` requires an explicit venue-verified
destination, collateral token, and mainnet deployer allowlist entry before signing can be armed.
Depositing USDC into Hypercore remains a separate step; use
`client.funding.createBridgeSession` rather than treating a pricing-only quote as a transaction.

Hyperliquid also documents a one-time user abstraction action. It is always explicit and never part
of `createOrder` or `autoFund`:

```ts
const masterSigner = makeHyperliquidSigner({ privateKey: process.env.HL_MASTER_PRIVATE_KEY! });
await client.accounts.hyperliquid.userSetAbstraction(
  {
    hyperliquidChain: 'Mainnet',
    signatureChainId: '0xa4b1',
    user: masterSigner.owner,
    abstraction: 'unifiedAccount', // use 'disabled' to reverse it
    nonce: Date.now(),
  },
  masterSigner,
);
```

The transfer composition and abstraction helper are source-ready pending one funded-account live
pass. In particular, `userSetAbstraction` coverage for outcome venues remains unverified; the SDK
never invokes it automatically.

Getting funds back out is the venue's own rail, not a Predictefy route — no withdrawal or
bridge-out endpoint exists, so each venue is a custody island and no balance moves between venues
through this SDK. For Hyperliquid that rail reaches **Arbitrum and nowhere else**: `withdraw3` _is_
the venue's Arbitrum bridge, so the destination chain is not a caller choice.
`client.funding.buildWithdrawRequest` builds the `withdraw3` EIP-712 data against the Arbitrum
domain (`chainId 0xa4b1`) and stops — it is build-only, and you sign and POST it to Hyperliquid
yourself. Any other chain is two legs: withdraw to Arbitrum, then bridge onward with
`client.funding.getBridgeQuote`. The $1 flat fee makes amounts at or below $1 pointless, and the
venue's dispute window applies to the first leg. `client.funding.getTransferPlan` returns those two
legs plus the destination approval — three in all — in order, with every amount after the first
already net of that fee. It plans only; you still sign and submit each leg yourself.

`getBridgeQuote` accepts **either** `toVenue` **or** an explicit `toChain` + `toToken` pair, never
both. The explicit form forwards to LI.FI unrestricted — any supported chain and token, including a
chain's native gas token through the zero address
`0x0000000000000000000000000000000000000000` (verified against production on 2026-08-18: Arbitrum
USDC to native POL on chain `137`). Use it to solve the two-chain gas problem a bridge creates:
quote native gas to the destination chain first, then bridge the collateral. Cross-VM destinations
such as Solana additionally require `toAddress`; without it LI.FI defaults the recipient to the EVM
`fromAddress` and rejects the quote.

## Polymarket venue-direct trading

Polymarket geo-evaluates the connection that submits an order. Every production hosted-relay
submit recorded so far was venue-rejected because the CLOB saw Predictefy's hosted US egress.
The working architecture therefore uses Predictefy only to build the complete signable V2 order;
the caller signs and submits directly from their own connection:

```ts
const client = new Predictefy({
  apiKey: process.env.PREDICTEFY_API_KEY,
  execBaseUrl: PREDICTEFY_EXEC_BASE_URL,
  venueCredentials: { polymarket: { address: account.address } },
});

const placed = await client.accounts.polymarket.createOrder(
  {
    idempotencyKey: 'your-stable-build-key',
    asset: '987654321',
    isBuy: true,
    price: 0.4,
    size: 10,
    owner: account.address,
    signatureType: 0,
  },
  account,
);
const accountAuth = { address: account.address, signer: account };
const status = await client.accounts.polymarket.fetchOrder(placed.orderId, accountAuth);
await client.accounts.polymarket.cancelOrder(placed.orderId, accountAuth);
```

`account` may be a bound viem `LocalAccount`/`WalletClient` or any compatible
`signTypedData` signer. Before it asks the wallet to sign, the SDK independently reconstructs the
server artifact and binds its token, side, rounded maker/taker amounts, identities, signature type,
metadata, builder, and expiration to the original request. The hosted build body is copied from an
explicit field allowlist; an unknown field is rejected by name with its value redacted.

Both selector modes are bound before signing. An `asset` request pins the signed token directly and
performs no Gamma lookup. An `outcome` + `outcomeSide` request resolves the caller-pinned catalog id
through credential-free `GET https://gamma-api.polymarket.com/markets/{id}`, requires exactly the
case-insensitive Yes/No binary shape, and checks the signed token against the requested side by
array position. The authoritative Gamma `negRisk` boolean also pins the EIP-712 domain to the fixed
standard or NegRisk exchange. The pinned Gamma read carries no headers, refuses redirects, and is
cached immutably per client. Read failures, malformed mappings, and market, side, token, or exchange
mismatches refuse before `signTypedData`; the hosted builder's echoed identifiers are never used as
the outcome-mode anchor. Calling `signPolymarketServerOrder` without `expectedIntent` performs
structural verification only and provides no market, side, or token binding; prefer the client
`createOrder` path, or always supply `expectedIntent` with a trusted market mapping.

On first use the SDK signs Polymarket's `ClobAuth` message, derives existing CLOB API credentials or
creates them for nonce `0`, and caches them by explicit account plus cryptographically verified
signer address. Every cache lookup re-verifies the supplied signer, and every authenticated status,
cancel, or open-orders call requires an explicit account context. Existing credentials may instead
be supplied through `venueCredentials.polymarket` for that same explicit address.

The private key stays inside the signer. The order signature, auth signature, CLOB API key,
secret, passphrase, and HMAC headers go only to `clob.polymarket.com`, never to Predictefy;
`gamma-api.polymarket.com` receives only the credential-free catalog GET. Every direct request
refuses redirects, and credentialed transport/HTTP errors expose only typed, generic messages.
This exposes the caller's real connection to Polymarket and does not bypass its account or
jurisdiction rules. Endpoint shapes and request bytes are official-doc, fixture, and cross-package
byte verified. One eligible-wallet live lifecycle pass remains before this source-ready path is
described as production-live.

## Opinion venue-direct trading

Opinion rejects order submissions from the hosted relay's infrastructure egress. The working
architecture uses Predictefy only to build the complete Opinion order; the caller signs it locally
and submits from their own eligible connection with their own user API key:

```ts
const client = new Predictefy({
  apiKey: process.env.PREDICTEFY_API_KEY,
  execBaseUrl: PREDICTEFY_EXEC_BASE_URL,
  venueCredentials: { opinion: { apiKey: process.env.OPINION_API_KEY! } },
});

const placed = await client.accounts.opinion.createOrder(
  {
    idempotencyKey: 'your-stable-build-key',
    asset: '123456789',
    isBuy: true,
    price: 0.4,
    size: 10,
    owner: account.address,
    signatureType: 0,
  },
  account,
);
const accountAuth = { apiKey: process.env.OPINION_API_KEY! };
const status = await client.accounts.opinion.fetchOrder(placed.orderId, accountAuth);
await client.accounts.opinion.cancelOrder(placed.orderId, accountAuth);
```

`account` may be any compatible `signTypedData` signer. Before showing the order to the wallet, the
SDK independently reconstructs the exact Opinion EIP-712 struct and pinned BNB Chain domain,
checks the market-derived exchange against the venue's known-exchange allowlist, and
requires both its digest and `structHash` to match. It also binds the token, side, venue-rounded
amounts, and identities to the original request, and reads the market's authoritative
outcome-token mapping from the fixed venue origin so the signed token is provably the requested
side's token for that market. Opinion sets order expiry itself (30 days from creation), so the SDK
refuses a caller `expiresAt`. A failed or malformed venue read refuses before signing. The hosted
build body comes from an explicit field allowlist; unknown fields are rejected by name without
exposing their values.

Signature type `0` binds maker and signer to the controlling EOA. Signature type `2` binds maker to
the funds-holding Safe and signer to its controlling EOA; the wallet still produces the plain EOA
EIP-712 signature expected by Opinion, never EIP-1271.

Submission uses the user-authenticated `POST /order` body from opinion-clob-sdk 0.6.1. Status uses
`GET /order/{orderId}` and cancel uses `POST /order/cancel`; all three send only `apikey` to the
fixed `https://openapi.opinion.trade/openapi` origin through the separate `venueFetch` seam.
Credentialed requests refuse redirects, and transport or HTTP failures expose typed generic errors
without venue response text. This route exposes the caller's actual connection and does not bypass
Opinion's account or jurisdiction rules. Source-ready; one eligible submit → status → cancel pass
remains pending.

## predict.fun venue-direct trading

predict.fun blocks the hosted execution route's region, so Predictefy only builds the complete
order. The SDK independently re-derives and verifies the BNB Chain EIP-712 artifact, signs it
locally, and submits it from the caller's connection under the caller's API key and JWT:

```ts
const client = new Predictefy({
  apiKey: process.env.PREDICTEFY_API_KEY,
  execBaseUrl: PREDICTEFY_EXEC_BASE_URL,
  venueCredentials: {
    predictfun: {
      apiKey: process.env.PREDICTFUN_API_KEY!,
      privateKey: process.env.PREDICTFUN_PRIVATE_KEY!,
    },
  },
});

const placed = await client.accounts.predictfun.createOrder(
  {
    idempotencyKey: 'your-stable-build-key',
    asset: '987654321',
    isBuy: true,
    price: 0.4,
    size: 10,
    owner: account.address,
    signatureType: 0,
  },
  account,
);
const status = await client.accounts.predictfun.fetchOrder(placed.orderHash);
```

`account` may be any compatible `signTypedData` signer. Before requesting a signature, the SDK
checks the fixed domain, typed-data digest and struct hash, every order field, and the original
caller intent. It reads the market's named outcome-token mapping, market type, and fee from the
fixed `https://api.predict.fun` origin, derives the exact exchange from that market type, and
requires the signed fee to match. Asset mode binds the requested token to that market; outcome mode
resolves `YES` or `NO` by the venue-provided outcome name, never by array position. Any read
failure, malformed mapping, exchange, fee, or token mismatch refuses before the wallet is called.

Authentication keeps the API key, dynamic-message signature, private key, and JWT in the caller's
process and sends credentials only to the fixed venue origin. Every credentialed request refuses
redirects, and transport or HTTP failures expose typed generic errors without venue response text.

`cancelOrder` deliberately throws `NotSupportedError`. predict.fun's `/v1/orders/remove` only
removes an order from the book; complete cancellation requires a caller-signed and broadcast BNB
Chain `CTFExchange.cancelOrders` transaction. The SDK does not invent gas, RPC, or broadcast policy
on the caller's behalf.

## Hosted server-built CLOB signing

XO and PRED use a build → sign client-side → hosted-submit flow. Pass any object with
`signTypedData({ domain, types, primaryType, message })`—including a bound viem WalletClient or
LocalAccount; viem is not an SDK runtime dependency. `buildSignSubmit` forwards plain build params
unchanged, validates the returned EIP-712 envelope, then signs locally and sends the venue's
credential fields once with submit.

The signer must return a 65-byte hex ECDSA signature. For ordinary orders the SDK checks
that the signature recovers to the declared signing address before submission.

For XO, set `owner` to the ZeroDev smart account and pass its controlling EOA as the signer.
The SDK derives the Kernel typed data from the order and wraps the EOA signature for XO's validator.

The third argument is a mandatory `confirm` callback: it receives the complete unsigned execution
and its digest, and must echo that exact digest back before anything is signed. Return anything
else — or throw — and the call fails with `EXEC_ARTIFACT_NOT_CONFIRMED` without producing signature
bytes. Prompt a human, or check the artifact against your own intent, inside it.

```ts
await client.exec.buildSignSubmit(
  {
    venue: 'pred',
    outcome: '0x...', // catalog child market id
    outcomeSide: 'YES',
    isBuy: true,
    price: 0.57,
    size: 10,
    owner: '0x...', // PRED Gnosis Safe maker
    signer: account.address, // distinct controlling EOA
  },
  account,
  async ({ execution, digest }) => {
    await reviewBeforeSigning(execution); // your own approval step
    return digest; // echoing the digest is what authorizes signing
  },
  {
    apiKey: process.env.PRED_PARTNER_API_KEY!,
    accessToken: predAccessToken,
    refreshToken: predRefreshToken,
  },
);
```

Private keys never transit or persist in Predictefy or SDK state. Venue relay credentials
necessarily transit in that submit request, but the SDK never stores them and the execution
service contract does not persist them. The generic helper accepts Polymarket and Opinion for
compatibility, but their hosted relays are venue-rejected. Predict.fun is refused before build or
signing because it requires the original intent and venue-verified market mapping; use
`client.accounts.predictfun.createOrder` instead.

PRED ships off by default behind a deployment allowlist of PRED exchange addresses; every build uses the catalog parent's own
exchange, never a constant. The API key and JWTs above are caller-owned per-request transit values.
Whether PRED keys are per-partner or per-user awaits written founder confirmation, so the integration has no
server-configured PRED credential. PRED restricts the US, UK, France, Ontario, Singapore, Poland,
Thailand, and Taiwan and prohibits location masking; compliance remains the operator's responsibility.

PRED Safe enablement uses an unusual raw signature with no EIP-191 prefix. Never sign the venue's
returned hash blindly. The SDK helper locally rebuilds the canonical Safe transaction hash, verifies
that the displayed token/spender/amount match the encoded approval, compares the result byte-for-byte,
and signs only on equality:

```ts
import { signPredSafeTransaction } from '@predictefy/sdk';

// `enablement` is the complete PRED response: chainId, Safe address, to/data/value,
// operation, gas fields, nonce, approval fields, and transactionHash.
const safeSignature = signPredSafeTransaction(process.env.PRED_EOA_PRIVATE_KEY!, enablement);
```

SX Bet `type: 'market'` takes the book with EIP-712 signing and returns the initial
`PENDING` fill honestly. Maker orders use EIP-191. The client also exposes
`cancelOrders`, `cancelOrdersByEvent`, `cancelAllOrders`, `armHeartbeat`, and
`disarmHeartbeat`. One-time betting enablement uses
`client.funding.buildPermitRequest`; sign its EIP-2612 typed data locally, then submit the
returned request body with the signature. SX Network USDC uses permit version `"1"`,
proven by its on-chain `DOMAIN_SEPARATOR()` because the token has no `version()` getter.
The returned `/orders/approve` body includes the venue-required `tokenAddress`.

SX Bet server execution is not supported. `client.accounts.sxbet` calls sx.bet directly,
and the trading wallet must be registered with sx.bet or the venue returns
`INSUFFICIENT_KYC`. Betting must be enabled once per token per network through
`TokenTransferProxy` approval or one manual bet in the sx.bet UI.

### SX Bet V2 retires 2026-08-25 10:00 ET

SX Bet is replacing its order book. The venue's migration guide states that **V2 clients will
stop working** once V3 goes live. This SDK ships both generations behind one switch:

```ts
// Default. Everything above describes this path.
const v2 = new SxbetAccountClient({ credentials });

// Explicit opt-in, or set SXBET_API_VERSION=v3 in the environment.
const v3 = new SxbetAccountClient({
  credentials: { privateKey, apiKey }, // apiKey is now REQUIRED to trade
  apiVersion: 'v3',
  baseUrl: 'https://api.toronto.sx.bet', // testnet, for rehearsal before the date
});
```

What changes for you on V3:

- **An API key becomes mandatory for trading**, not just for the heartbeat. Generate a new one
  at sx.bet — V2 keys do not work — and note it can cancel all your orders.
- **`createOrder` keeps the same signature**, but `type: 'limit'` posts a `GTC` order and
  `type: 'market'` posts an `IOC`. There is no separate fill endpoint any more.
- **`slippage` is rejected**, because V3 removed it. `price` is the worst price you will accept;
  the engine matches at that price or better.
- **Cancels no longer sign anything** — they are API-key-authorized DELETEs, and the three
  routes do NOT behave alike. `cancelOrder` (by id) is synchronous and is the only one that
  can report `settled: true`: the venue confirms each order is off the book. `cancelAllOrders`
  and `cancelOrdersByEvent` are **asynchronous** ; a `200` means _submitted_, not cancelled,
  so they always return `settled: false` and you must confirm with `GET /orders-v3` or the
  `account:orders_v3` channel. Both are also **batched**: the SDK loops internally until the
  venue stops reporting more work, and surfaces `hasMore: true` if it hits its safety ceiling
  with orders still outstanding.
- **`price` is your worst acceptable price and `apiExpiry` is signed.** Omit `apiExpiry` and a
  resting order gets one hour (V2's posture) while a taker order gets 60 seconds. `0` (never)
  is accepted only on a resting order — `timeInForce` is not part of the V3 signature, so an
  unbounded immediate order whose time-in-force was altered in transit would become a
  permanent standing offer under your valid signature. The SDK also verifies the venue's
  reported outcome against what you asked for and raises if an immediate order came back
  resting.
- **`disarmHeartbeat()` posts `timeoutSeconds: 0`** to the same route; V2's separate cancel
  endpoint is gone.
- **Your capital must live in a proxy wallet.** V3 collateralises every bet through a proxy
  contract you own, replacing the one-time `TokenTransferProxy` approval. `POST /orders-v3`
  answers `PROXY_NOT_DEPLOYED` until it exists. See **Funding an SX Bet V3 proxy** below.
- **Public per-wallet reads disappear.** SX Bet publishes no public per-user order or trade
  query on V3, so the hosted `openOrders`, `fills`, and `positions` endpoints report
  `not_supported` rather than empty results.

### Funding an SX Bet V3 proxy

An SX Bet account is two addresses: your **EOA** signs, and a **proxy wallet** holds the money
and settles the bets. All four verbs are client-side — your key signs in your own process, and
no Predictefy server ever sees that key or holds your funds. (The SDK itself holds the key you
give it, in your process; nothing is transmitted to Predictefy.)

```ts
const sx = new SxbetAccountClient({
  credentials: { privateKey, apiKey }, // both are required on V3
  apiVersion: 'v3',
  baseUrl: 'https://api.toronto.sx.bet',
});

// 1. Deploy. Idempotent; PENDING means enqueued, not on chain.
await sx.deployProxyWallet();
// 2. Poll until the contract actually exists. An address alone is NOT readiness —
//    it is CREATE2-deterministic and is available before deployment.
const { address, deployed } = await sx.fetchProxyWallet();
// 3. Fund it with an EIP-2612 permit, signed locally, gaslessly.
const deposit = await sx.depositToProxy({
  amount: '500', // human USDC
  spender: TRANSFER_TO_PROXY_EXECUTOR, // see the caveat below — you must supply this
  nonce: await usdc.nonces(myEoa), // read from the token contract
  tokenName: await usdc.name(),
  tokenVersion: '1',
});
// 4. A 200 is RECORDED, not settled. Poll, then confirm the money landed.
const state = await sx.fetchProxyDepositStatus(deposit.sessionId);
const { spendable } = await sx.fetchProxyBalance();
```

Things that will bite you, all enforced by the SDK rather than left to the venue:

- **`spender` is required and never defaulted.** It is the environment's transfer-to-proxy
  executor — not the token, not your proxy — and it is a _signed_ field, so a wrong value costs
  a re-sign (`ERC20_PERMIT_BAD_SPENDER`). The venue's funding guide points at its References
  page for the address, but that page does not list it; until the venue publishes it you must
  supply it yourself. We refuse to guess an address that authorises moving your money.
- **`tokenName`, `tokenVersion`, and `nonce` are yours to read.** This SDK holds no RPC
  connection, so read `name()` and `nonces(owner)` off the active-asset token. The token
  address and chain id come from `GET /metadata/obv3`, so the permit automatically follows
  whichever host you pointed the client at.
- **The permit deadline floor is one hour.** A shorter one is refused locally, before signing,
  because a permit digest can only ever be submitted once.
- **A `200` is not a deposit.** `submitProxyDeposit`/`depositToProxy` return `settled: false`.
  Only `fetchProxyDepositStatus` reports `SUCCESS`/`FAILED`, and an empty
  `fetchPendingProxyDeposits()` is **not** proof of success — the queue clears on failure too,
  which is why that result names `empty` explicitly.
- **`proxyAddress` is a footgun with a guard.** Naming someone else's proxy is a documented
  `200` that strands your money, because the venue checks only that the target is deployed and
  owned — not that it is yours. The SDK requires `confirmExternalProxy: true` and then
  verifies the venue's echoed destination against what you asked for.
- **There is no withdrawal API.** `withdrawFromProxy()` throws `NOT_SUPPORTED`. Withdrawals and
  proxy-to-proxy transfers are Safe-authorised through the sx.bet app; the venue publishes no
  REST route, and this integration will not emulate one.
- **`fetchBalance()` is still unsupported** — use `fetchProxyBalance()`. Under V3 the money is
  in the proxy, so the V2 chain-read balance no longer sees trading capital. `spendable` is
  `availableAmount + pendingAvailableAmount`, where the pending delta is signed.

## Public execution API

`client.exec` talks to the isolated public execution service. `client.exec.execListVenues()`
(`GET /v1/exec/venues`) works with an API key that has the `read` or `trade` scope. Every other
execution route, including building and submitting live orders, needs the `trade` scope. On the
hosted API `client.exec` is ready by default. If you set a custom `baseUrl`, pass `execBaseUrl` too:
there is no default, so your API key never reaches an origin you did not choose.
Pass `execBaseUrl: null` to turn `client.exec` off; it then throws `EXEC_BASE_URL_REQUIRED`.
`client.auth.scopes()` returns the permissions on your key as `{ scopes: string[] }`.

This example is runnable with a trade-scoped key and performs an account-scoped read only:

```ts
import { Predictefy } from '@predictefy/sdk';

const client = new Predictefy({ apiKey: process.env.PREDICTEFY_API_KEY });

const armedVenues = await client.exec.execListVenues();
const openOrders = await client.exec.fetchOpenOrders({ venue: 'hyperliquid' });
console.log(armedVenues, openOrders);
```

Order writes use `buildOrder` → your signer callback → `submitOrder`. The unsigned artifact
is signed only in your process; Predictefy holds no user signing keys. The SDK always sends an
`Idempotency-Key` for build, submit, and cancel calls, generating one when you do not provide
`idempotencyKey`. `buildOrder`, `createOrder`, and `buildSignSubmit` preserve optional `warnings`
on their result; inspect them for pre-signing advisories. With `dryRun: true`, `buildOrder` returns
a non-persisted preview discriminated by `dryRun: true`, with no `executionId` or `status`.

Use `precheckOrder(params)` as the official per-market executability check before signing.
`client.bet.prepare(params)` is a short name for the same preview. It forces `dryRun: true` and returns a
discriminated passing preview or the typed server refusal instead of throwing that refusal. It submits
nothing, and a passing preview does not guarantee that the venue will accept the order:

```ts
const order = { venue: 'predictstreet', asset, isBuy: true, price: 0.42, size: 10, owner };
const precheck = await client.exec.precheckOrder(order);

if (!precheck.ok) {
  console.log(precheck.refusal.code, precheck.refusal.retryable);
  return;
}

// Build again to persist an execution, then sign and submit that persisted artifact.
const built = await client.exec.buildOrder(order);
```

Transport and invalid-response failures still throw because the server made no executability
decision. A passing preview proves only that the builder accepts the exact market and order now; it
does not guarantee that a later submit succeeds or fills. See
[Trading & execution](https://docs.predictefy.com/guides/trading/#precheck-market-executability)
for the refusal-code inventory, route availability, spend caps, and limitations.

When `execListVenues()` reports `cancelMany: true`, Polymarket serves hosted batch
cancellation through the existing route pair: `client.exec.buildBatchCancel({ venue, executionIds })`
(1 to 20 owned executions) then `client.exec.submitOrder({ venue, executionId, ...clobCredentials })`.
The submit relays one venue id-list cancel; `submittedArtifact.results` carries one allowlisted
outcome per order. For the broader scopes, `client.exec.cancelOrdersByMarket({ venue, marketId,
submit, idempotencyKey })` and `client.exec.cancelOpenOrders({ venue, submit, idempotencyKey })` PAGES
the open-order list (`GET /v1/exec/polymarket/orders?status=open`, 100 per page by default), skips
rows whose intent is not an order (redeem, modify or cancel), client-direct acknowledgments and
rows with no venue id, and sends batch-cancel intents of at most 20. A busy account makes several calls; each batch is its own execution and charge. The service
never calls the venue's account-wide or market-wide cancel endpoints.

Support:

| Venue         | Client-side account support                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hyperliquid   | Public address balance/positions/open orders via `POST /info`; `fetchSpotUsdcAvailable` reads HIP-4 collateral as spot `total - hold`. `makeHyperliquidSigner({ privateKey, agentFor })` signs owner-bound orders; default-on `autoFund` validates the spot descriptor and returns a typed no-op. The one-time `userSetAbstraction` helper remains explicit only.                                                                               |
| Polymarket    | Public positions/value plus CLOB owner reads. `createOrder` intent-binds and locally signs a server-built V2 artifact, then submits venue-direct. Credentials are keyed by explicit account + verified signer; `fetchOrder`/`cancelOrder` require that account context. Keys and credentials never transit Predictefy. Source-ready; eligible-wallet live lifecycle pass pending.                                                               |
| Opinion       | `createOrder` intent-binds and locally signs a server-built BNB EIP-712 artifact, then submits directly under the caller's user API key. `fetchOrder` and `cancelOrder` require explicit user-key context. Safe mode uses the Safe as maker and its controlling EOA as signer. Source-ready; one eligible lifecycle pass pending.                                                                                                               |
| predict.fun   | `createOrder` intent-binds and locally signs a server-built BNB EIP-712 artifact, verifies the requested token against the venue's named market outcomes, then submits directly under the caller's API key and JWT. `fetchOrder` reads by order hash. Full cancellation is unsupported because it requires a caller-signed and broadcast on-chain transaction.                                                                                  |
| Kalshi        | User-key portfolio balance/orders/fills/positions via direct Kalshi API calls signed with your Ed25519 or RSA key. `createOrder`/`cancelOrder`/`amendOrder` and the batched `batchCreateOrders`/`batchCancelOrders` sign in-process; batch outcomes are reported per request item, so a partial batch is never collapsed. Kalshi documents no batch cap; the only ceiling is our own labeled bound.                                             |
| Rain          | Client-side Arbitrum USDT/USDC approval + market-buy/limit-buy/limit-sell transactions. Market-sell is unsupported; limit orders can be canceled with the returned ID.                                                                                                                                                                                                                                                                          |
| Gemini        | Titan writes plus active/history orders, current/settled positions, and aggregate fills via direct empty-body REST requests signed in-process with HMAC-SHA384. Balance remains `NotSupportedError`.                                                                                                                                                                                                                                            |
| Smarkets      | Session-login `createOrder`/`cancelOrder` via direct Smarkets REST; MFA accounts throw `NotSupportedError`. `amount` is caller risk: back stake on buy, lay liability on sell; quantity is floored per side. Market orders are IOC at buy 9999/sell 1. Full-account credentials; handle with care.                                                                                                                                              |
| Myriad        | Source-ready; eligible-wallet live pass pending. BNB Order Book limit orders are EIP-712 signed locally, then private requests use caller-local HMAC-SHA256 or an already-issued SIWE session. Credentials never transit Predictefy. Market orders without a limit price are unsupported.                                                                                                                                                       |
| Polymarket US | Long-side limit `createOrder`/`cancelOrder` via direct REST: Ed25519 request auth signed in-process, sent with quantity-as-contracts and automatic order marking. Market orders and account reads throw `NotSupportedError`.                                                                                                                                                                                                                    |
| Limitless     | Base CTF `createOrder`/`cancelOrder`: GTC EOA orders EIP-712 signed locally against the verified v3 simple-market domain. Non-simple/neg-risk markets and market orders without a limit price throw `NotSupportedError`. Runs client-side, so Limitless applies its own geo policy to the caller's IP.                                                                                                                                          |
| SX Bet        | Venue-direct maker limit orders (EIP-191), taker fills and all three cancel variants (EIP-712), EIP-2612 betting enablement through `client.funding` (V2 only ; refused under V3, where `client.accounts.sxbet.depositToProxy` funds the proxy wallet instead), and the heartbeat dead-man switch. Requires a registered sx.bet account for the trading wallet and betting enabled once per token per network. Server execution is unsupported. |
| Others        | Not yet exposed in the SDK account namespace.                                                                                                                                                                                                                                                                                                                                                                                                   |

## Direct execution adapters

In addition to `client.accounts.*`, the SDK includes 9 direct venue adapters. Orders are signed locally in your application and submitted directly to each venue's API, so private keys and API secrets never pass through Predictefy servers. Eight of the adapters also sign cancellations locally. Predict.fun cancellations happen on-chain instead: `PredictfunDirectAdapter.signCancel()` (and `client.accounts.predictfun.cancelOrder()`) throws `NotSupportedError`, and `parseCancel()` rejects HTTP receipts claiming cancellation because you must submit and confirm an on-chain `CTFExchange.cancelOrders` transaction yourself (`/v1/orders/remove` only removes the order from the book).

When the optional `@predictefy/exec-core-node` Node-API addon (built from the `predictefy-exec-core` Rust crate) is installed, each adapter auto-detects its native local signer for request and order signing. When the addon is absent, or when you opt into the JavaScript fallback option shown below, the adapter signs locally with Node `crypto` or `ethers`.

Import any of the 9 adapters directly from `@predictefy/sdk`:

```ts
import {
  PolymarketDirectAdapter,
  KalshiDirectAdapter,
  PolymarketUsDirectAdapter,
  GeminiDirectAdapter,
  SxbetDirectAdapter,
  HyperliquidDirectAdapter,
  LimitlessDirectAdapter,
  OpinionDirectAdapter,
  PredictfunDirectAdapter,
} from '@predictefy/sdk';
```

| Adapter                     | Venue ID        | Default origin                                                                 | Native signer (`@predictefy/exec-core-node`) | Local JS fallback                           | Cancel                                                                                 | `@predictefy/sdk` import |
| --------------------------- | --------------- | ------------------------------------------------------------------------------ | -------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------ |
| `PolymarketDirectAdapter`   | `polymarket`    | `https://clob.polymarket.com`                                                  | `PolymarketSigner`                           | Pure JS (`nativeSigner: false`)             | `DELETE`                                                                               | Re-exported              |
| `KalshiDirectAdapter`       | `kalshi`        | `https://api.elections.kalshi.com`                                             | `KalshiSigner`                               | Node `crypto` (`nativeSigner: false`)       | `DELETE`                                                                               | Re-exported              |
| `PolymarketUsDirectAdapter` | `polymarket_us` | `https://api.polymarket.us`                                                    | `PolymarketUsSigner`                         | Node `crypto` Ed25519 (auto when absent)    | `POST`                                                                                 | Re-exported              |
| `GeminiDirectAdapter`       | `gemini`        | `https://api.gemini.com`                                                       | `GeminiSigner` / `signGeminiPayload`         | Node HMAC-SHA384 (`signer: false`)          | `POST`                                                                                 | Re-exported              |
| `SxbetDirectAdapter`        | `sxbet`         | `https://api.sx.bet`                                                           | `SxbetSigner`                                | `ethers` EIP-712 (`signer: false`)          | `DELETE`                                                                               | Re-exported              |
| `HyperliquidDirectAdapter`  | `hyperliquid`   | `https://api.hyperliquid.xyz` (testnet: `https://api.hyperliquid-testnet.xyz`) | `HyperliquidSigner`                          | Pure JS (`signer: false`)                   | `POST`                                                                                 | Re-exported              |
| `LimitlessDirectAdapter`    | `limitless`     | `https://api.limitless.exchange`                                               | `CtfOrderSigner`                             | `ethers` (`signer: false`)                  | `DELETE`                                                                               | Re-exported              |
| `OpinionDirectAdapter`      | `opinion`       | `https://openapi.opinion.trade`                                                | `CtfOrderSigner`                             | `ethers` SigningKey (`nativeSigner: false`) | `POST`                                                                                 | Re-exported              |
| `PredictfunDirectAdapter`   | `predictfun`    | `https://api.predict.fun`                                                      | `CtfOrderSigner`                             | `ethers` (`nativeSigner: false`)            | Unsupported (throws `NotSupportedError`; requires on-chain `CTFExchange.cancelOrders`) | Re-exported              |

All 9 adapters validate explicit `origin` overrides to require HTTPS (HTTP is permitted only on loopback hosts for local testing) and fail closed with typed errors instead of echoing upstream response bodies.

## Credits & errors

Every request is metered against your credit balance (endpoint-weighted). Errors are
typed — catch `PredictefyError` (the base class) and switch on the class or `.code`.
Hosted Predictefy error envelopes preserve their server `code` and `message`. Direct signed venue
requests deliberately throw typed, generic messages without upstream response or transport text.

| Error class                             | HTTP    | Codes (examples)                                                                            | Retryable                     | Notes                                                                                                                                                                                                                                                                                             |
| --------------------------------------- | ------- | ------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UnauthorizedError`                     | 401     | `UNAUTHORIZED`, `AUTHENTICATION_ERROR`                                                      | no                            | Missing/unknown/revoked key                                                                                                                                                                                                                                                                       |
| `InsufficientCreditsError`              | 402     | `INSUFFICIENT_CREDITS`                                                                      | no                            | `.topUpHint` tells you how to buy credits                                                                                                                                                                                                                                                         |
| `ValidationError`                       | 400     | `VALIDATION_ERROR`, `BAD_REQUEST`                                                           | no                            | Bad params                                                                                                                                                                                                                                                                                        |
| `NotFoundError`                         | 404     | `EXCHANGE_NOT_AVAILABLE`, `MARKET_NOT_FOUND`, `OUTCOME_NOT_FOUND`, …                        | no                            | Unknown venue/record                                                                                                                                                                                                                                                                              |
| `NotSupportedError`                     | 400/501 | `NOT_SUPPORTED`                                                                             | no                            | Honest capability gap (e.g. no public trades tape)                                                                                                                                                                                                                                                |
| `RateLimitedError`                      | 429     | `RATE_LIMITED`, `RATE_LIMIT_EXCEEDED`                                                       | server-declared (default yes) | GETs auto-retried once (1s wait) unless `retryOn429:false` or the envelope says `retryable: false` (then surfaced at once with `retryable` false); POSTs never auto-retried; `.retryAfterMs` set when a Retry-After header is present (forward-compat)                                            |
| `PlatformUnavailableError`              | 503     | `PLATFORM_UNAVAILABLE`, `BILLING_UNAVAILABLE`, `CATALOG_UNAVAILABLE`, `HISTORY_UNAVAILABLE` | yes                           | Temporary outage ; retry with backoff                                                                                                                                                                                                                                                             |
| `NetworkError`                          | 0/venue | `NETWORK_ERROR`, `INVALID_RESPONSE`, `VENUE_NETWORK_ERROR`, `VENUE_HTTP_ERROR`              | varies                        | Transport failure / non-envelope body; hosted GETs retry a transport failure (connection reset, DNS, connect timeout) twice with short backoff (POSTs and the history-replay stream make one attempt), and the message names the underlying cause; signed venue failures are generic and redacted |
| `FundingUnavailableError`               | 0/404   | `FUNDING_UNAVAILABLE`                                                                       | no                            | Required server funding capability is absent; `.orderError` preserves a failed no-transfer order attempt                                                                                                                                                                                          |
| `HyperliquidFundingReconciliationError` | 0       | `HYPERLIQUID_FUNDING_NEEDS_RECONCILIATION`                                                  | no                            | Compatibility type for historical auto-transfer clients; current first-party HIP-4 auto-funding never transfers                                                                                                                                                                                   |
| `HyperliquidFundingTimeoutError`        | 0       | `HYPERLIQUID_FUNDING_TIMEOUT`                                                               | no                            | Compatibility subtype for historical auto-transfer clients; current first-party HIP-4 auto-funding never polls a destination balance                                                                                                                                                              |

Out of credits? Buy a pack via Stripe Checkout:

```ts
import { InsufficientCreditsError } from '@predictefy/sdk';

try {
  await client.polymarket.fetchMarkets();
} catch (err) {
  if (err instanceof InsufficientCreditsError) {
    const { url } = await client.billing.checkout({ packId: 'starter' });
    console.log(err.topUpHint, url); // redirect the buyer to `url`
  }
}
```

## Pagination

List verbs return the data array with `page`/`meta`/`nextCursor` attached. Follow cursors
manually, or let the async iterator do it:

Market cursors keep a fixed membership and order. Later pages normally return current row contents. Open-market lexical lists can instead retain values and observation times from the first page. Deleted rows consume their positions. Inserts, sort changes, and status updates do not change the walk. Market, semantic and hybrid walks cover at most 5,000 results. Lexical totals can be null when unavailable. Use each value's timestamp; a later page does not guarantee newer values. Cursors have limited lifetimes. Restart from page one after expiry or an unavailable cursor.

```ts
// Follow nextCursor for each page.
let page = await client.kalshi.fetchMarkets({ limit: 100 });
while (page.nextCursor)
  page = await client.kalshi.fetchMarkets({ limit: 100, cursor: page.nextCursor });

// Iterator: walks every page for you (defaults snapshotTTL: 0;
// pass your own snapshotTTL to override). Catalog list cursors still expire when the
// captured view expires or is no longer retained.
for await (const market of client.kalshi.iterateMarkets({ status: 'active' })) {
  console.log(market.title);
}
```

`fetchMarketsPaginated` and `fetchEventsPaginated` are documented compatibility aliases. They
delegate to the base methods and return the same attached `page`/`meta`/`nextCursor` envelope.

## Close-date bounds and echoes

**2026-10-10, next client release.** `fetchMarkets` and `fetchEvents` accept
exclusive `closeAfter` and `closeBefore` bounds on stored close dates. Use epoch milliseconds,
`YYYY-MM-DD` (UTC midnight), a timestamp with a timezone, or a JavaScript `Date`.

```ts
const bounded = await client.router.fetchMarkets({
  closeAfter: '2026-10-05',
  closeBefore: '2026-10-07T01:00:00+01:00',
});
console.log(bounded.meta?.closeAfter, bounded.meta?.closeBefore);
```

The echoes above are `2026-10-05T00:00:00.000Z` and `2026-10-07T00:00:00.000Z`.
2026-10-11 (API close-bound echo, round 8): The close-bound echoes sit in page `meta`
beside `meta.asOf` and `meta.provenance`. Each is present exactly when its matching query parameter was supplied and
accepted. It echoes the parsed bound the server applied as a UTC ISO instant with millisecond
precision. An unsupplied bound adds no echo.

2026-10-11 (API close-bound echo, round 8): The TypeScript client refuses pages with missing
or different requested echoes, or echoes for unsent bounds, with non-retryable `CLOSE_BOUNDS_IGNORED`.
The SDK compares each requested echo with the canonical value of the frozen request bound.
A missing, null, non-string, misplaced, or mismatched echo raises `PredictefyError` with code
`CLOSE_BOUNDS_IGNORED`, status `0`, and `retryable: false`, naming `meta.closeAfter` or
`meta.closeBefore`. Existing invalid-bound validation runs first. Existing checks for undated
or known out-of-window rows still run after echo validation; event members are read only then.

This applies on venue clients and `router`, to both Paginated aliases, and to every
`iterateMarkets` page before rows are yielded. First, continuation, and empty pages require
echoes; equal bounds return an empty page with both echoes. Keep the original bounds on manual
cursor requests. Older servers omit these fields, so bounded calls refuse their pages.
Calls without bounds remain compatible with older servers.

The server ships and rolls first. Clients requiring echoes publish with the next SDK release
in a separate PR stacked on the server PR.

## History replay

`historyReplay` serves the rows underneath a candle — top-of-book ticks, printed trades, or stored
candles for one outcome — as one NDJSON page. `historyReplayPages` walks the whole window for you.

```ts
// One page: the rows, the next cursor (null on the last page), and its declared row count.
const page = await client.historyReplay({
  venue: 'kalshi',
  outcomeId,
  kind: 'trades',
  since: '2026-01-01T00:00:00Z',
  until: '2026-01-08T00:00:00Z',
  limit: 5000, // 1–20,000 (server default 5000); a bigger value is rejected client-side
});
console.log(page.rows[0]?.price, page.next);

// Or walk the window: each page is requested once, and a null cursor ends the walk.
for await (const { rows } of client.historyReplayPages({
  venue: 'kalshi',
  outcomeId,
  kind: 'tob',
  since: '2026-01-01T00:00:00Z',
  until: '2026-01-08T00:00:00Z',
})) {
  for (const tick of rows) console.log(tick.ts, tick.bid, tick.ask);
}
```

One `kind` per request — `tob`, `trades`, or `candles` (which also needs a `resolution` of `1s`,
`5s`, `10s`, `30s`, `1m`, `1h` or `1d`) — because the three keysets cannot share one cursor; merge
kinds client-side. `outcomeId` accepts the canonical or the venue-native id, with `marketId`
disambiguating a native id shared by several markets. Windows are capped at **31 days** and each
page at **20,000 rows**, and every page is metered as one history read. The route is **Pro and
above**: a Free or Advanced key gets `403 PLAN_REQUIRED`. A page that arrives without its closing
cursor line was truncated in transport, and throws `NetworkError` (`INVALID_RESPONSE`) rather than
reporting a short window as a complete one.

The SDK rejects malformed rows, pages above the requested limit, and cursors longer than
4,096 characters. A walk stops after 10,000 pages to bound memory and metered requests.
If the last page still has a `next` cursor, requesting another page throws `INVALID_RESPONSE`.
Pass that cursor to a new walk with the same selectors to continue.

## Paper trading

`placePaperOrder` and its eight siblings simulate a strategy against the **real** venue books
Predictefy already streams: the same order parameters as live execution, no venue call, and no
real funds involved. The family is live on every plan, and the only per-plan difference is how many
paper orders may rest at once: a full allowance returns `409 PAPER_WORKING_ORDER_CAP` naming the
cap and your plan. Every call works with a personal API key that has the `read` scope, which every
new key carries. A personal key with only the `trade` scope also works. Organization keys return
`403 ORG_KEY_NOT_ALLOWED`. Placing real orders still needs the `trade` scope.

```ts
const order = await client.placePaperOrder({
  venue: 'kalshi',
  marketId: 'PRES-2028-DEM',
  outcomeId: 'kalshi:PRES-2028-DEM:yes',
  side: 'buy',
  price: 0.62,
  size: 100,
  tif: 'GTC',
  idempotencyKey: '9d2f0f1c-order-1', // reuse this exact key on a retry
});

const working = await client.listPaperOrders({ status: 'open' });
const portfolio = await client.paperPortfolio();
```

The same calls have short names under `client.paper`: `account`, `reset`, `place`, `orders`, `order`,
`cancel`, `fills`, `positions`, and `portfolio`.

`idempotencyKey` is required and is never minted for you — a fresh per-retry key would turn a
retry into a second order, so reuse the same one and the stored order comes back instead. An
outcome with no live captured book is refused with `409 PAPER_NO_LIVE_BOOK` rather than rested
against stale prices. See
[Paper trading](https://docs.predictefy.com/guides/paper-trading/) for the fill model, what it
deliberately does not simulate, and the full error table.

## Conditional orders (TP/SL)

A conditional order attaches a **trigger rule** to an execution you have already built, so the
order waits for a price instead of resting on a venue. Arming builds nothing, signs nothing and
relays nothing — it records what should happen to a still-`built` execution later. Live since
2026-09-11 for **Pro and above**; Free and Advanced get `403 PLAN_REQUIRED` naming Pro, and the
per-plan cap on orders armed at once is 25 (Pro), 200 (Scale), uncapped (Enterprise). Every route
needs the `trade` scope.

```ts
import { Predictefy, PREDICTEFY_EXEC_BASE_URL } from '@predictefy/sdk';

const client = new Predictefy({
  apiKey: process.env.PREDICTEFY_API_KEY,
  execBaseUrl: PREDICTEFY_EXEC_BASE_URL,
});

const armed = await client.exec.armConditionalOrder({
  venue: 'kalshi',
  executionId,
  fireMode: 'client',
  // Kalshi's stored artifact names only the venue ticker, so the catalog ids come from the
  // caller — without them the arm is refused with 400.
  marketId: 'KXFEDDECISION-26SEP-H0',
  outcomeId: 'KXFEDDECISION-26SEP-H0',
  trigger: { tpsl: 'sl', price: 0.4 },
  expiresAt: '2026-11-01T00:00:00.000Z',
  idempotencyKey: '9d2f0f1c-arm-1', // reuse this exact key on a retry
});
```

`idempotencyKey` is required and is never minted for you here: a fresh key per retry would arm a
**second** conditional on the same execution, so reuse the same one and the stored order comes back.
`expiresAt` is required too, and every bound — the `(0, 1)` price on the `1e-6` tick grid,
`maxSpread`, `confirmations` — is a rejection rather than a silent clamp.

Which mode a venue can serve is derived from what its own submit requires, and
`exec.execListVenues()` reports it per venue as `conditional: { native, hosted, client }`.
`client` works everywhere: Predictefy watches the book, you submit with your own credentials.
`hosted` (Limitless alone) replays a body you already signed, and hosted **firing is off** — a
hosted order still arms and still triggers, but nothing fires it automatically. `native` is
Hyperliquid's own venue-held trigger and does not use this family at all.

In client mode, `serveConditional` is the fire loop: it polls for your triggered client-mode
orders and hands each to your callback exactly once for as long as the loop runs.

```ts
const controller = new AbortController();

await client.exec.serveConditional({
  pollMs: 2000,
  signal: controller.signal,
  onTriggered: async (order) => {
    // Submit with your own credentials, exactly as you would any built execution.
    const submitted = await client.exec.submitOrder({
      venue: order.venue,
      executionId: order.executionId,
      signature,
      owner,
    });
    // Then close the loop so the order's trail is complete.
    await client.exec.reportConditionalOrder(order.id, {
      executionId: submitted.executionId,
      venueRef: submitted.venueRef ?? undefined,
    });
  },
});
```

Aborting the signal ends the wait immediately instead of sitting out the rest of the poll gap, and
dedupe is in memory for the life of the call, so a restarted loop sees still-triggered orders again.
`reportConditionalOrder` is what closes a triggered order: `outcome: 'fired'` (the default) names
the execution your submit became, and `outcome: 'not_submitted'` says the venue never accepted it
and settles the order `fire_failed`. `listConditionalOrders`, `getConditionalOrder` (which returns
the `events` trail that says why an order fired) and `cancelConditionalOrder` complete the family.
See [Conditional orders](https://docs.predictefy.com/guides/conditional-orders/) for the full
trigger vocabulary, OCO groups, hosted arming, and the error table.

## Sports odds screen (live since 2026-09-29)

The sports routes are live and metered. If a deployment switches them off, an unavailable call rejects with
`NotFoundError` code `ROUTE_NOT_FOUND` and is not charged. The screen has a second switch,
so catalog calls can work while the screen remains off. Check `error.code` to distinguish
that state from `SPORTS_FIXTURE_NOT_FOUND` or `SPORTS_BLOCK_NOT_FOUND`; the SDK does not
retry a 404, cache an unavailable verdict, probe availability or turn errors into empty results.

```ts
import { NotFoundError } from '@predictefy/sdk';
try {
  const filters = { competition, marketType: 'match_result' as const, limit: 20 };
  let grid = await client.fetchSportsScreen(filters);
  for (;;) {
    if (grid.meta.degraded) console.warn(grid.meta.degradedReason);
    for (const row of grid) console.log(row.market?.selections);
    if (!grid.nextCursor) break;
    grid = await client.fetchSportsScreen({ ...filters, cursor: grid.nextCursor });
  }
} catch (error) {
  if (error instanceof NotFoundError && error.code === 'ROUTE_NOT_FOUND') {
    console.log('Sports is not switched on for this deployment yet; the call was not charged.');
  } else throw error;
}
```

Lists carry `.meta`; screen and fixtures also carry the wire `.page`, while the top-level
`.nextCursor` is absent on the last page and `.page.nextCursor` remains `null`.
`fetchSportsFacets` and `fetchSportsFixture` return the data object with `.meta` attached.
Screen and fixture paging use a keyset cursor, a default window from 12 hours ago to 7 days
ahead, and a maximum span of 31 days.

This is a price comparison, not an arbitrage claim; `avg`, `fair`, `edge` and `hold` are
Predictefy's own definitions, with fair the no-vig average and edge equal to fair / best
minus one, which may be negative.
Catalog and stale cells never win `best`, `feeUnknown` means `net` is null and an unknown-fee
comparison uses gross with `edgeOnGross`, empty cells are absent rather than zero, and the
SDK never converts odds or computes edge.
Home/away and kickoff stay null when no source states them, and `final` means our keyed
markets closed, not a settlement claim.

## Surface

Exchange clients expose `fetchMarkets` / `fetchMarketsPaginated`, `fetchMarket`, `fetchEvents` /
`fetchEventsPaginated`, `fetchEvent`, `fetchEventMetadata`, `fetchSeries`, `fetchOHLCV`,
`fetchOrderBook`, `fetchOrderBooks`, `fetchTrades`, `getExecutionPrice`, and
`getExecutionPriceDetailed`. `router` serves the list aliases, `fetchEvent`, and the
execution-price calculators; `fetchEventMetadata` remains venue-scoped.

The platform client also exposes `fetchClusters`, `fetchCluster`, `fetchDiscrepancies`,
`fetchDiscrepancyHistory`, `qualifyDiscrepancy`, `historyReplay` / `historyReplayPages`,
`fetchBookEvents`, `fetchUsage`, `fetchPortfolio`, `fetchVenueMetrics`, `fetchMappings`,
`fetchSmartMoney`, `fetchTopTraders`, `fetchSportsFacets`, `fetchSportsScreen`,
`fetchSportsCompetitions`, `fetchSportsTeams`, `fetchSportsFixtures`, `fetchSportsFixture`,
`compareFixturePrices`, `fetchSportsLaunches`, the paper-trading family
(`paperAccount`, `resetPaperAccount`, `placePaperOrder`, `listPaperOrders`, `getPaperOrder`,
`cancelPaperOrder`, `listPaperFills`, `paperPositions`, `paperPortfolio`; all work with a
personal `read` or `trade` key), and `executeSql` (enterprise `sql` scope). Namespaced operations include
`billing.checkout`, `billing.claimCheckout`, `billing.createBillingPortalSession`,
`exec.execListVenues`, and `funding.buildFundingSteps`. `feeds.feedFetchOrderBook`
intentionally calls the permanent 501 route and surfaces `NotSupportedError`; reference feeds
publish prices, not depth.

`client.exec` adds the six conditional-order verbs on top of the order lifecycle:
`armConditionalOrder`, `listConditionalOrders`, `getConditionalOrder`, `cancelConditionalOrder`,
`reportConditionalOrder`, and the `serveConditional` client-fire loop — all `trade` scope, all Pro
and above.

Streaming is seven `watch*` helpers over the hosted WebSocket: `watchOrderBook`, `watchOrderBooks`,
`watchAllOrderBooks`, `watchTrades`, `watchPrices`, `watchArbitrage`, and `watchFeedTicker`. Each
authenticates over the safe first-frame handshake rather than a `?apiKey=` URL, and each returns a
close function that unsubscribes and closes the socket.

The socket compresses frames with `permessage-deflate` where the runtime allows it. Node 24+ and
browsers do this natively. On Node 20 and 22 the built-in `WebSocket` cannot, so the SDK uses the
optional `ws` dependency when it is installed (npm installs it by default). Without `ws`, Node 22
falls back to the built-in socket uncompressed. Node 20 only exposes `globalThis.WebSocket` when
started with `--experimental-websocket`, so without `ws` or that flag the streaming helpers throw
`NO_WEBSOCKET` unless you pass `options.webSocket`. Pass `options.webSocket` to choose a
constructor yourself; it always wins.

All responses carry honest-data fields (`asOf`, `provenance`, `capabilities`);
discrepancies are labeled `indicative price discrepancy` — never "arbitrage".

For Polymarket, `asOf` is the later of the price snapshot time and a valid catalog observation time, never later than now. Other venues retain their snapshot time.
