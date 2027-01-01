---
name: predictefy
description: Set up Predictefy (one API, SDK and MCP server for 16+ prediction markets, including Polymarket and Kalshi) in a new or existing project. Use for SDK installation, API-key configuration, a verified first market query, normalized data, cross-venue price comparison and arbitrage checks, trader intelligence, and user-confirmed, non-custodial trading.
metadata:
  version: '1.1'
---

# Predictefy Skill

## Onboarding — set up with AI

When asked to set up Predictefy, carry the work through to a successful authenticated market
query using the chosen integration. Reading this file is enough to start; installing it as a
persistent skill (`npx skills add docs.predictefy.com`) is optional. For an existing integration
task, skip setup steps already complete.

### Choose the integration

Inspect project instructions, manifests, lockfiles, runtime versions, and existing Predictefy or
MCP configuration. Preserve the user's chosen stack and package manager. Reuse a compatible
installed version; do not upgrade it merely to match this skill's release table.

- **JavaScript/TypeScript project:** install `@predictefy/sdk` with the existing package manager
  and create a small server-side example using the project's runner. The SDK is ESM: use an
  isolated `.mjs` example in a CommonJS project rather than changing its module type.
- **Python project:** install `predictefy` into the existing environment with its dependency
  manager; use a local virtual environment for a new project. It is a beta release, so allow
  pre-releases (`pip install --pre predictefy`) or pin it (`pip install predictefy==1.0.0b28`).
- **Chat-client setup:** configure `@predictefy/mcp` for the user's client using
  [https://docs.predictefy.com/guides/agents.md](https://docs.predictefy.com/guides/agents.md) and
  [https://docs.predictefy.com/guides/mcp.md](https://docs.predictefy.com/guides/mcp.md). Merge only the Predictefy server entry and preserve
  other servers and settings. Use the client's supported secret input or environment mechanism.
  For a new onboarding connection, set `MCP_ENABLE_TRADE=false`; preserve an existing connection's
  trade setting. Do not also install an SDK unless the user needs one.
- **Empty project with no stated preference:** use a minimal Node ESM example if a compatible
  Node runtime is available (22.12+ recommended), otherwise Python 3.10+ if available. If neither
  is available, ask which runtime the user wants before installing one.

For a frontend project, keep the API key and SDK request in a server route or a local script;
never expose the key through a browser bundle or a public-prefixed environment variable.
If both stacks are present, choose the backend that will call the API; ask only when the intended
target is still ambiguous. Verify a new package version exists in its registry and pin it using
the project's dependency conventions. Do not replace lockfiles or scaffold over existing files.

### Configure the API key

Use `PREDICTEFY_API_KEY`. Check whether it is set without displaying its value. If it is missing,
finish the example and placeholder configuration, then direct the user to
[https://portal.predictefy.com/keys](https://portal.predictefy.com/keys) to sign in and create a key. Have them enter it locally in
their secret manager or an ignored environment file, never in chat or command arguments. Resume
verification once it is available; do not declare setup complete while waiting for credentials.

Reuse the project's environment loader. If adding an environment file, ensure Git ignores it
before the user adds a key; shared `.env.example` files contain placeholders only. Wire an
explicit loading command or the existing loader: creating `.env` alone does not populate
`process.env` or `os.environ`. For a new Node example, a suitable command is
`node --env-file=.env examples/predictefy.mjs`; for Python, use the project's loader or an
environment already populated by the user's shell/secret manager. Keep all generated examples
credential-free and fail clearly when the key is absent. Never print secrets or full environment
files, or read unrelated credentials.

### Run the first query

Adapt the SDK examples below into a runnable file with its exact run command. For the first
request, use `router.fetchMarkets({ limit: 3 })` in JavaScript or
`router.fetch_markets({"limit": 3})` in Python. Omit a search filter so a narrow query does not
hide a working connection. Print returned market IDs and titles; SDK list methods return the
list directly, not an object with a `.data` property.

For MCP, reload the client if needed, discover the registered tools, then call
`get_catalog_metadata` with `{"kind":"markets","venue":"router","limit":3}` through that
client. If the client cannot reload or call tools in the current session, provide the remaining
step and mark MCP verification pending; a successful SDK or REST request does not verify MCP.

This is one small metered data request. Do not place orders, move funds, create webhooks, or
start billing during onboarding. Trading setup is a separate explicit task.

Only report success after an authenticated request through the selected SDK or MCP connection
succeeds. An empty successful list verifies connectivity but must be reported as zero markets;
do not fabricate sample results. Missing/invalid keys (401), insufficient credits (402), or
unavailable features (403) require a concrete user step, not repeated requests. For transient
failures, use the client's bounded retry behavior and report a persistent failure. Do not switch
to a mock or anonymous response and call that verified onboarding.

Finish with the integration and version, files changed, exact run command, and the observed
result (or precise remaining blocker). On a repeated setup request, reuse working configuration
and examples instead of adding duplicate files or servers.

## Product summary

Predictefy is unified prediction-market infrastructure: one normalized API and SDK across
**16 served product venues** plus a `router` pseudo-venue that answers for all served venues at
once. You integrate once and change the venue parameter to reach a different market. Base URL:
[https://data.predictefy.com](https://data.predictefy.com). Every record carries honest-data fields (`asOf`,
`provenance`, `capabilities`), and per-venue support is **capability-qualified** — read the
`has` verb for a venue's map rather than assuming a verb works everywhere.

Execution is **non-custodial and isolated**: Predictefy never holds keys and exposes no generic
signing endpoint. Orders are built server-side, signed **in your process**, and relayed back.

## When to use

Use this skill when:

- Fetching markets, events, series, order books, trades, or OHLCV history from one venue or across all served venues
- Comparing prices for the same real-world outcome across venues
- Looking up wallet-level trader intelligence — leaderboards, holders, smart-money signals
- Placing, cancelling, or monitoring orders with client-side signing
- Wiring an LLM agent to live prediction-market data over MCP

Do not use this skill for: custodial trading, hosted key storage, or a venue Predictefy does not
serve. Check venue coverage first.

## Release status — read before writing install instructions

**All packages are published on beta version lines:**

| Package           | Registry | Version           |
| ----------------- | -------- | ----------------- |
| `@predictefy/sdk` | npm      | `1.0.0-beta.28` |
| `@predictefy/mcp` | npm      | `1.0.0-beta.28` |
| `@predictefy/cli` | npm      | `1.0.0-beta.28` |
| `predictefy`      | PyPI     | `1.0.0b28`  |

Because these are beta lines the versions move; pin an exact one rather than tracking `latest`.
This block is time-sensitive — verify before relying on it:

```bash
npm view @predictefy/sdk version
pip index versions --pre predictefy
```

**The REST API needs none of these packages** — the HTTP examples below work with only an
API key.

## Authentication

Every route requires an API key. Anonymous requests answer `401 UNAUTHORIZED`.

```http
Authorization: Bearer pk_live_…
```

Keys are created at **[https://portal.predictefy.com/keys](https://portal.predictefy.com/keys)** (Privy sign-in → dashboard → API
keys). The raw key is shown **once**; only a hash and display prefix are stored. Send it in the
header — never in a query string.

New keys carry the `read` scope, which covers market data, paper trading, and the execution venue
list (`GET /v1/exec/venues`). Every other `/v1/exec` route, including building, submitting, and
cancelling orders, needs a key with the `trade` scope and answers `403 SCOPE_MISSING` without it.

## Quick reference

### REST — the path that works today

Routes are `/{base}/api/{exchange}/{verb}`, where `{verb}` is the **camelCase name exactly as
written in the verb tables below**, and `{exchange}` is a venue slug or `router`. Reads are `GET`.

```bash
curl -s "https://data.predictefy.com/api/router/fetchMarkets?query=fed&sort=volume&limit=2" \
  -H "Authorization: Bearer $PREDICTEFY_API_KEY"
```

Every success is enveloped — `data` plus `meta` and, on list verbs, `page`:

```json
{
  "success": true,
  "data": [
    {
      "marketId": "…",
      "title": "…",
      "outcomes": [{ "outcomeId": "…", "label": "Yes", "price": 0.62 }],
      "volume24h": 123456.78,
      "liquidity": 98765.43,
      "url": "https://…",
      "asOf": "2026-07-03T09:15:00.000Z",
      "provenance": { "source": "venue-rest" },
      "capabilities": { "read": true, "trade": false, "depth": true, "history": false }
    }
  ],
  "meta": { "asOf": "…", "provenance": { "source": "venue-rest" } },
  "page": { "limit": 2, "offset": 0, "total": 1519, "hasMore": true, "nextCursor": "…" }
}
```

`outcomeId` is what order-book and candle verbs key on — a binary market has one per side, so
select the outcome before calling `fetchOrderBook` or `fetchOHLCV`.

**Common query parameters** (`fetchMarkets` / `fetchEvents`):

| Parameter                                              | Values                                                                                          |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `limit`, `offset`, `page`, `cursor`                    | Pagination. Follow `page.nextCursor` rather than incrementing offset.                           |
| `sort`                                                 | `volume`, `liquidity`, `newest` — use this for "top" requests rather than assuming result order |
| `status`                                               | `active`, `inactive`, `closed`, `resolved`, `all`                                               |
| `query`, `searchIn`                                    | Text search; `searchIn` is `title`, `description`, or `both`                                    |
| `category`, `marketId`, `slug`, `eventId`, `outcomeId` | Filters                                                                                         |

**Venue slugs:** `polymarket`, `kalshi`, `opinion`, `myriad`, `gemini`, `hyperliquid`,
`limitless`, `polymarket_us`, `rain`, `predictfun`, `sxbet`, `pascal`, `xo`, `pred`,
`predictstreet`, `novig` — plus `router` for the all-served-venues union. `pascal`, `xo` and `pred`
are **not** data-only: each offers hosted order placement. `pascal` builds, submits and
cancels. `xo` builds, submits and cancels on the venue's current order contract, rebuilt
2026-08-18 after the previous builder was disarmed for signing a retired order struct;
nothing has been submitted to XO yet, so the first live submit is the confirmation
checkpoint. `pred` builds, submits, cancels, refreshes status, and reads positions and balance
on Base (V1 and V2 exchanges) using your Safe as maker, local EOA signing, and your own
per-request PRED API key and JWT pair; client-side Safe enablement helpers also remain valid.
`sxbet` builds, submits, cancels, and refreshes status on SX Network V3 using local wallet
signing and your per-request V3 API key (requires a registered wallet, betting enablement, and a
funded proxy wallet), and `client.accounts.sxbet` also remains available for direct client-side
orders and cancels. Read `/api/{exchange}/has` for a venue's live capability map rather than inferring it
from this list.

### SDK initialization

```ts
import Predictefy from '@predictefy/sdk';

const client = new Predictefy({ apiKey: process.env.PREDICTEFY_API_KEY });

const markets = await client.polymarket.fetchMarkets({ limit: 5, query: 'fed' });
const everywhere = await client.router.fetchMarkets({ limit: 5, query: 'fed' });
```

```python
import os

from predictefy import Predictefy

with Predictefy(api_key=os.environ["PREDICTEFY_API_KEY"]) as client:
    markets = client.polymarket.fetch_markets({"limit": 5, "query": "fed"})
```

Python mirrors the TypeScript verbs in snake_case (`fetch_markets`, `fetch_order_book`, …).

### Core verbs

REST routes are `/api/{exchange}/<verb>`, where `{exchange}` is a venue or `router`.

| Verb                                 | Purpose                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `fetchMarkets` / `fetchMarket`       | Catalog listing / single market by id or slug                                                                       |
| `fetchEvents` / `fetchEvent`         | Event-shaped groupings                                                                                              |
| `fetchSeries`                        | Recurring series (empty on venues without the concept)                                                              |
| `fetchCategories` / `fetchTags`      | Canonical taxonomy with served counts                                                                               |
| `fetchOrderBook` / `fetchOrderBooks` | Live or archived depth; batch form takes a body                                                                     |
| `fetchTrades`                        | Recent public trades tape, where the venue exposes one                                                              |
| `fetchOHLCV`                         | Historical candles across 12 intervals (`1s`, `5s`, `10s`, `30s`, `1m`, `5m`, `15m`, `30m`, `1h`, `4h`, `6h`, `1d`) |
| `has`                                | The venue's capability map; check this before assuming support                                                      |

Cross-venue verbs are `router`-only: `fetchMarketMatches`, `fetchMatchedMarkets`,
`compareMarketPrices`, `fetchMatchedMarketClusters`, `fetchMatchedEventClusters`,
`fetchRelatedMarkets`, `fetchEventMatches`, `fetchHedges`, `fetchArbitrage`.

Trader intelligence lives under `/v1/traders/…` rather than `/api/{exchange}/…`:
`/v1/traders/{venue}/leaderboard`, `/v1/traders/leaderboard` (cross-venue, `by=score` only),
`/v1/traders/{venue}/wallets/{address}`, and
`/v1/traders/{venue}/markets/{marketId}/holders`.

The full operation inventory (all 132 public operations, with parameters and response schemas) is at
[https://docs.predictefy.com/api/](https://docs.predictefy.com/api/), generated from the OpenAPI contract. Treat that as
authoritative over this summary.

### Price-gap wording — this matters

Cross-venue price gaps are **indicative price discrepancies**: observed mid-price gaps, not
executable opportunities. `fetchMatchedMarkets`, `compareMarketPrices`, and `fetchHedges` return
indicative output and must be described that way.

Only `fetchArbitrage` (`GET /api/router/fetchArbitrage?contracts=100&limit=500&executableOnly=true`, paged via `cursor`, with optional `venues` and `minEdge` filters) and
`qualifyDiscrepancy` (`GET /v1/discrepancies/{clusterId}/qualification`) perform a live
executable assessment against live asks, open markets, depth, fees, and resolution
equivalence; network costs are not included today. A `fetchArbitrage` `netEdge` is after venue
taker fees and settlement costs only. In `qualifyDiscrepancy`, a leg whose network cost is
unverified fails the `costsIncluded` check (`network cost unverified`), so its `netEdge` stays null
and the answer never reaches `execution-qualified opportunity`: it fails closed. No leg's network
cost is verified today. `fetchArbitrage` response `meta` includes `{ asOf, seq, source }` (`'published'` or `'computed-fallback'`). Never present indicative output as arbitrage.

**Both fail closed, and that is not the same as "no opportunity".** A row is labelled executable
only when every gate passes; when a gate cannot be evaluated the row stays **indicative and
carries the reason it was not upgraded**. Read that reason before reporting — "we could not
verify" and "we verified there is no edge" are different answers, and only the second one
justifies telling a user there is nothing there.

**Sides on named-proposition markets.** Over/Under, Long/Short, Up/Down and "X"/"Not X" markets
are binary; the affirmative outcome carries `side: "yes"` in `outcomes[]`, and an arbitrage row's
yes leg is that outcome on its venue. Use `outcomes[].side`, never the label text, to name the
contract a user would buy. Every eligible matched cluster with open markets on two or more served
venues is watched and repriced once per pricing pass (tens of seconds to a few minutes), so a row
can be minutes old. A book read above a venue's in-flight limit is served as `book_unavailable`
until a later pass. An empty catalog spread on a cluster does not mean it is unwatched.

### Execution

Execution runs on a separate isolated service, and the default origin depends on the client:

- **TypeScript and Python SDKs:** `https://exec.predictefy.com` when the client reads from
  `https://data.predictefy.com`. With a custom `baseUrl` / `base_url` there is no default, so also
  pass `execBaseUrl` / `exec_base_url`. Pass `null` / `None` to turn execution off.
- **CLI:** no default. Set `PREDICTEFY_EXEC_BASE_URL` before any command that uses execution.

Orders are signed client-side, in three steps, with a `trade` key:

1. `buildOrder` — server returns an unsigned, venue-shaped order
2. **you sign locally** — the key never leaves your process
3. `submitOrder` — relays the signed payload

`createOrder` composes all three with your signer callback. No endpoint both builds and submits,
and no hosted signing endpoint exists.

**`submitOrder` and `createOrder` move real money and have no dry-run default** — unlike the MCP
`exec_submit` tool, which previews unless passed `confirm: true`. Confirm venue, side, size, and
price with the human before calling either.

Check the venue first. `GET /api/{exchange}/has` reports hosted order support as `buildOrder`,
`submitOrder`, and `cancelOrder`. Its `createOrder` flag is always `false` because the SDK composes
that call. Then confirm `readiness.buildable` for the venue in `GET /v1/exec/venues`: a venue missing
from that list cannot take hosted orders, whatever `has` says. Order parameters and signing payloads are venue-shaped: read the operation pages under
[https://docs.predictefy.com/api/](https://docs.predictefy.com/api/) rather than guessing field names or price units.

### Funding

Execution assumes the venue is already funded. Predictefy holds no funds and no keys: every funding
route returns provider-native data or an unsigned artifact, and the caller signs.

- `GET /v1/funding/{venue}/requirements` — what that venue needs before it can trade.
- `POST /v1/funding/{venue}/steps` — unsigned transactions (Polymarket wrap/approve; Hyperliquid
  reports readiness only and returns no transfer step).
- `GET /v1/funding/transfer-plan` — the ordered caller-signed legs for moving collateral from one
  venue to another. It plans only: it moves nothing, stores nothing, and submits nothing.
- `GET /v1/bridge/quote` — a routed quote (no route → 422 `BRIDGE_NO_ROUTE` (not retryable) for both
  providers; do not retry, change the source chain/token/amount). The destination is **either**
  `toVenue` **or** an explicit `toChain` + `toToken` pair, never both. The explicit form is not
  restricted to Predictefy venues: any LI.FI-supported chain and token works, including a chain's
  native gas token via the zero address `0x0000000000000000000000000000000000000000`.
  Cross-VM destinations such as Solana additionally require `toAddress` — without it LI.FI defaults
  the recipient to the EVM `fromAddress` and rejects the quote.
- `POST /v1/bridge/session` — the Glide-backed venues, Hyperliquid and SX Bet.
  These always deliver to `fromAddress`: a different recipient or any slippage limit on their quote
  or session is a 400.

Gas is a two-chain problem: the approval and order that follow a bridge need native gas on both the
source and destination chains. Quote native gas to the destination chain first, then bridge the
collateral.

**There is no withdrawal and no bridge-out route.** Each venue is a custody island: funds leave only
by that venue's own rails, and no balance moves between venues through Predictefy. This is the
no-escrow posture rather than a gap, and unified funding is roadmap — never tell a user Predictefy
can withdraw or transfer their funds. Hyperliquid's withdrawal reaches **Arbitrum only**, because
its `withdraw3` action is the venue's Arbitrum bridge; the SDK's `buildWithdrawRequest` is
build-only and the caller posts it to the venue. Any other chain is two legs — withdraw to Arbitrum,
then bridge onward with `GET /v1/bridge/quote`. `GET /v1/funding/transfer-plan` returns those legs
pre-composed for the pairs it supports, but it only plans: every leg is caller-signed, Predictefy
submits none of them, and no balance moves through the API.

### MCP server

`@predictefy/mcp` runs over stdio and registers **79 tools** by default
(52 read, intelligence, and platform tools, 9 paper-trading tools, and 16 Trading Agent Studio
tools). These include two account management tools (`manage_webhook` and
`create_billing_session`). Ten execution and collateral tools are off by default (87 tools in
total when enabled). Set `MCP_ENABLE_TRADE=true` or `1` to enable them. Unset or `false` leaves
them off.

If your agent only needs market data, use `--read-only` or set `MCP_READ_ONLY=true` (or `1`).
This registers only the 49 read-only tools (market-data reads plus `get_account`, `get_usage`, and
`trade_doctor`, which reports what a trading setup still needs).
It drops all trade tools, paper-trading tools, Trading Agent Studio tools, `get_webhooks`,
`manage_webhook`, and `create_billing_session`. The server refuses to start if trade mode is also
enabled.

For an onboarding connection, pin the package and disable the trade tools:

```jsonc
{
  "mcpServers": {
    "predictefy": {
      "command": "npx",
      "args": ["-y", "@predictefy/mcp@1.0.0-beta.28"],
      "env": {
        "PREDICTEFY_API_KEY": "pk_live_your_key_here",
        "MCP_ENABLE_TRADE": "false",
      },
    },
  },
}
```

The execution and collateral set is `exec_venues`, `exec_quote`, `exec_prepare`, `exec_submit`,
`exec_cancel`, `exec_modify`, `exec_refresh`, `exec_orders`, `prepare_funding`, and
`get_funding_artifacts`. `MCP_EXEC_BASE_URL` defaults to the hosted execution origin. With a custom
`PREDICTEFY_API_URL`, every `exec_*` tool except `exec_quote` requires it, because `exec_quote` uses
the reads API.
`exec_submit` is dry-run unless passed `confirm: true`.

Guardrails: 100-row list cap, 5000-candle cap, ~50KB response budget (sets `"truncated": true`),
15s timeout.

### Credit costs

Requests are endpoint-weighted. Bulk operations cost base × ceil(items / 100).

| Action                                                                                           |                          Credits |
| ------------------------------------------------------------------------------------------------ | -------------------------------: |
| Metadata, search, price snapshot                                                                 |                                1 |
| Trades, or reference-feed candles (`/api/feeds/*`)                                               |                                2 |
| Order-book snapshot, market candles (`fetchOHLCV`) and history, cross-match, order submit/cancel |                                5 |
| Enterprise SQL                                                                                   |                               10 |
| Cross-venue comparison, price-gap query, smart-money analytics                                   |                               10 |
| Executable arbitrage query                                                                       |                               15 |
| Fresh AI-assisted cross-match                                                                    |                               25 |
| WebSocket streaming                                                                              | 2 per connection-minute, prepaid |

A minute in which the connection holds a Polymarket pending-fills subscription (Pro and above)
costs 800 credits instead of 2; the first such minute is charged when the subscription is accepted.

### Error handling

Every error returns the same envelope — nothing else:

```json
{ "success": false, "error": { "code": "UNAUTHORIZED", "message": "…", "retryable": false } }
```

| Code                                           | Status  | What to do                                   |
| ---------------------------------------------- | ------- | -------------------------------------------- |
| `VALIDATION_ERROR`                             | 400     | Fix the request; do not retry unchanged      |
| `NOT_SUPPORTED`                                | 400/501 | The venue genuinely lacks this — check `has` |
| `UNAUTHORIZED`                                 | 401     | Missing or invalid key                       |
| `INSUFFICIENT_CREDITS`                         | 402     | Top up; retrying will not help               |
| `PLAN_REQUIRED`                                | 403     | Feature gated to a higher plan               |
| `RATE_LIMITED`                                 | 429     | Back off, honour `retryAfterMs`              |
| `TRADERS_UNSUPPORTED`                          | —       | Venue exposes no trader identity             |
| `CATALOG_UNAVAILABLE` / `PLATFORM_UNAVAILABLE` | 503     | Transient; retry with backoff                |

Treat `retryable` as authoritative rather than inferring from the status code.

## Common mistakes

| Mistake                                                     | Correct approach                                                                                |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Calling a verb on every venue and expecting uniform support | Read `has` first — coverage is capability-qualified                                             |
| Describing price gaps as arbitrage                          | They are **indicative price discrepancies** unless from `fetchArbitrage` / `qualifyDiscrepancy` |
| Looking for a hosted signing endpoint                       | None exists — sign locally between `buildOrder` and `submitOrder`                               |
| Assuming `exec_*` MCP tools register by default             | They require `MCP_ENABLE_TRADE=true` or `1`; unset or `false` leaves them off                   |
| Retrying a 402                                              | Credits are exhausted; retrying cannot succeed                                                  |
| Using cross-venue verbs on a single venue                   | They are `router`-only                                                                          |
| Putting the API key in a query string                       | Header only                                                                                     |

## Further reference

- Full documentation index: [https://docs.predictefy.com/llms.txt](https://docs.predictefy.com/llms.txt)
- Complete corpus: [https://docs.predictefy.com/llms-full.txt](https://docs.predictefy.com/llms-full.txt)
- Generated API reference: [https://docs.predictefy.com/api/](https://docs.predictefy.com/api/)
- Pricing and credits: [https://predictefy.com/en/pricing](https://predictefy.com/en/pricing)
- Plain-text product facts: [https://blog.predictefy.com/agents](https://blog.predictefy.com/agents)
