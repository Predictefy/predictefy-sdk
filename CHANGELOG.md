# API changelog

Generated from https://docs.predictefy.com/reference/changelog/ on each SDK release; edit that page, not this file.

This page records dated changes to the public REST API and the official SDKs and MCP server:
request parameters, response shapes and behavior. Entries are newest first, and each date is the
UTC release date. The [API reference](https://docs.predictefy.com/api/) describes the current contract.

An entry that can break existing code starts with **Breaking change.** A deprecation entry starts
with **Deprecation.** and gives its sunset date when one is set. Each SDK release lists its Breaking
Changes and Deprecations first, or says there are none.

## Unreleased

### Venue quality tiers

**Not available yet.** `GET /v1/venues/metrics` will add an optional `venueQuality` object with
`qualityTier` and `qualityTierLabel` for each returned venue. Existing fields do not change. See
[Venue quality tiers](https://docs.predictefy.com/reference/venues/#venue-quality-tiers) for the current list.

### Matched pairs without prices

**Not available yet.** Listing pairs with missing prices via `includeUnpricedPairs` is pending
release. The current matched-price list requires usable prices from both markets.

### Opposing team hedge candidates

**Not available yet.** `fetchHedges` with `includePositiveHedges=true` can include opposing team
outcomes where sports arbitrage pairs are served.

<span id="2026-11-10-daily-venue-size-history"></span>

### Daily venue metrics history

**Not available yet.** Use `GET /v1/venues/metrics` for the latest reported values.
Daily history will use `from`, `to`, and `metric`.

<span id="2026-11-10-event-new-ordering-uses-a-stored-creation-time"></span>

### Event ordering by creation time

**Not available yet.** In this release, `fetchEvents?sort=newest` uses `newestAt` and reports
`newestAtSource` as `venue-event`, `venue-market`, or `first-seen`. The new ordering omits events
without a creation time. The existing order and response fields apply until release.

### Volume rankings for closed events

**Not available yet.** A future release can keep the event order stable across pages for closed
or mixed-status lists sorted by volume. `meta.closedEventPack.captureTime` will show when the
ranking was captured. Each event can still show more recent market counts and volumes.

## Change history

### 2027-01-01: TypeScript SDK, CLI, MCP (1.0.0-beta.28) and Python SDK (1.0.0b28) beta release

#### Breaking Changes

- **Breaking change.** Both SDKs, the CLI and MCP now enforce the same limits for Trading Agent
  rolling series targets as Studio's v3 validator. Set `intervalSeconds` to a whole number from
  60 to 2,678,400 (one minute to 31 days). Backtests support up to one day.
- **Breaking change.** In the TypeScript SDK, pass `price` for every direct Gemini Titan order.
  Market and limit orders no longer default to 0.50.

#### Deprecations

None.

#### Other changes

- With a Portal session, MCP tool descriptions explain backtest progress and how to recognize
  a live run that is still selling positions. MCP cannot start Stop-and-Flatten.
- Both SDKs, the CLI and MCP support caller-signed Novig V3 requests. The Python SDK also adds
  direct Myriad orders and account reads for Rain, Gemini and Myriad.
- Both SDKs now validate market batch IDs and check market and order book responses
  consistently. The TypeScript SDK can retry eligible GET requests once on transient server errors.

### 2026-12-30: TypeScript SDK, CLI, MCP (1.0.0-beta.27) and Python SDK (1.0.0b27) beta release

#### Breaking Changes

None.

#### Deprecations

None.

#### Other changes

- TypeScript SDK: direct Limitless orders now sign the fee rate that each market requires. On
  markets that charge a fee, pass `feeRateBps` or let the SDK use the rate from your Limitless
  profile. If neither is available, the SDK throws an error before it signs the order.
- TypeScript SDK: direct Limitless orders also accept `yes` or `no` as `outcomeId`, not only the
  outcome's token ID.
- TypeScript and Python SDKs: event types now include `venueVolume`, the venue-reported lifetime
  volume of the parent event. It is empty when the venue does not report a usable figure.
- TypeScript and Python SDKs: live trading eligibility now includes the optional `currentTermsHash`.
  Send it back as `termsHash` when you accept the live trading terms. The CLI shows it with
  `predictefy agents-live eligibility`.
- TypeScript SDK, Python SDK, and CLI: backtests support the optional `progressPct` and
  `processedThroughTs` fields. API responses without backtest progress omit them.
- TypeScript SDK, Python SDK, and CLI: with a signed-in Portal session, you can test an unsaved
  strategy on recent history or copy a public template into a private draft. You can also stop a
  live run and sell its positions with real money. See
  [Portal session commands](https://docs.predictefy.com/agents-cli-and-mcp/#portal-session-commands-preview-clone-propose-and-flatten).
- MCP: hosts that supply a signed-in Portal session get two more tools:
  `agents_preview_backtest` for the preview backtest and `agents_clone_public_template` for the
  template copy. In read-only mode, only the preview tool is added. The standard server still has 77
  default and 87 total tools.

### 2026-12-30: TypeScript SDK, CLI, MCP (1.0.0-beta.26) and Python SDK (1.0.0b26) beta release

#### Breaking Changes

None.

#### Deprecations

None.

#### Other changes

- TypeScript and Python SDKs: `PolymarketDirectAdapter` now supports Polymarket deposit wallets
  (signature type 3) on Polygon. Set `funder` to the deposit wallet address and sign with its
  owner key.
- TypeScript SDK: `client.accounts.limitless` now places and cancels orders with Limitless scoped
  tokens (`scopedApiKey` and `scopedApiSecret`). Canceling no longer needs a private key. The older
  `apiKey` still works when no scoped token is set. See
  [Limitless direct trading credentials](https://docs.predictefy.com/guides/trading/limitless/#direct-sdk-trading-credentials).
- TypeScript SDK: direct Pascal orders and cancels now request a 60,000 ms acceptance window by
  default instead of requiring 5,000 ms. Set `recvWindowMs` (1 to 60,000) to choose another window.
- TypeScript SDK: Pascal errors now include the reason that Pascal gives. If the result of an order
  or cancel is unclear, the SDK throws `DirectExecutionOutcomeUnknownError` instead of reporting a
  rejection. Check the order status before you retry.
- Python SDK: Gemini fee helpers now accept the market's listing date and use the fee schedule that
  applied then. Without a listing date, the higher fee applies. Backtests use the higher fee, so
  they can show higher Gemini fees than before.
- CLI and MCP: released in lockstep with the updated TypeScript SDK. Commands and tools are
  unchanged.

### 2026-12-29: TypeScript SDK, CLI, MCP (1.0.0-beta.25) and Python SDK (1.0.0b25) beta release

#### Breaking Changes

None.

#### Deprecations

None.

#### Other changes

- TypeScript SDK: `client.accounts.opinion` now treats `null` list payloads as empty lists,
  surfaces sanitized `errno` and `errmsg` details on rejected venue responses, and preserves
  structured `SCREAMING_SNAKE_CASE` error codes while redacting credential-like tokens.
- TypeScript SDK: Direct Predict.fun order submission now keeps order salts within the positive
  32-bit integer range (1 to 2,147,483,647) required by the Predict.fun API so orders are not
  rejected.
- TypeScript SDK, CLI, and MCP: streamlined SDK HTTP request handling, query serialization,
  response mapping, market filtering, error formatting, and CLI argument parsing, command
  dispatch, and output formatting with full compatibility preserved. Aligned package READMEs,
  guides, and MCP server-card metadata to the 77 default / 87 total MCP tool counts, with
  `@predictefy/mcp` and Python `predictefy` released in lockstep at `1.0.0-beta.25` / `1.0.0b25`.
- Limitless trading: hosted execution now reflects live `postOnly` order support, and the
  Limitless guide documents Predictefy partner sub-account enrollment requirements for Base
  wallets.

### 2026-12-29: TypeScript SDK, CLI, MCP and Python SDK beta release

#### Breaking Changes

- Only Polymarket supports pending trades. Both SDKs now reject pending trade subscriptions
  for other venues.
- The CLI rejects `--field clientOrderId=...`. Use `--idempotency-key` instead.
- MCP trading tools no longer accept `credentials`. Configure venue secrets in the server
  environment and rotate secrets previously sent in tool calls.
- Python now raises `PlanRequiredError` for `PLAN_REQUIRED` responses with HTTP 402 or 403.
- In Python, `apply_fill_model` now rejects orders with `unmodeled_fee` by default when it
  cannot verify the fee. `Backtest` still allows these orders by default.
- In Python, `DirectSession.record_fill` and `reconcile_order` now check `venue_order_id`.
  You must pass it if your journal reused the same `order_id` for multiple orders.
- Do not downgrade the Python SDK if your Direct journal includes `venue_order_id` in fill
  records. Earlier versions cannot read these journals.

#### Deprecations

None.

#### Other changes

- Hosted Predict.fun orders now use a positive 32-bit integer `salt` (1 to 2,147,483,647)
  because the venue could reject larger values.
- The TypeScript SDK reads Rain V2 order IDs from six-argument `PlaceBuyOrder` and
  `PlaceSellOrder` receipt events. It adds headroom to Arbitrum gas estimates and accepts
  market and outcome IDs starting with `v2:` or `v1:` without a `rain:` prefix.
- For HTTP 503 trading halts, TypeScript's `PlatformUnavailableError` sets `code` to
  `TRADING_HALTED` and preserves `details.reason` and `details.since` when supplied.
- TypeScript and OpenAPI agree on the optional `UnifiedMarket.priceChange24h` field.
  It gives the representative outcome's 24-hour probability change, or `null` when the market
  is closed or data is missing.

### 2026-12-25: TypeScript SDK, CLI, MCP and Python SDK beta release

#### Breaking Changes

- TypeScript and Python SDKs: `KalshiDirectAdapter` sends orders and cancels to Kalshi's event book by
  default, because Kalshi removed the older endpoints. If you parse replies yourself, the default now
  reads the event-book reply. Pass `orderApi: 'legacy'` in TypeScript or `order_api="legacy"` in Python
  to keep the older format for a compatible endpoint of your own.
- Python SDK: direct orders and cancels for Limitless, Opinion, and Predict.fun use each venue's own
  request format. `LimitlessDirectAdapter` needs `owner_id`, your numeric Limitless profile ID.
  `OpinionDirectAdapter` needs the numeric Opinion market ID as `market_id`. A custom `origin` must be
  only `https://` and the host.
- Python SDK: `PredictfunDirectAdapter` refuses `expiration=0`, a price with more than 3 significant
  digits, and a size with more than 5.
- Python SDK: `cancel_order` on Predict.fun returns `True` when the order leaves the venue's book. The
  signed order stays valid on-chain until it expires or you cancel it there. Pass
  `require_onchain_cancel=True` to `PredictfunDirectAdapter` to require on-chain proof.
- CLI: `discrepancies`, `matches`, `markets filter`, and `portfolio` refuse `--venue` with exit 2.
  Before, they ignored it and returned rows from every venue.
- MCP: `get_discrepancies` refuses `size` and `venues` without `clusterId`, and refuses list options
  with it. The server refuses to start when `read-only` is passed without its dashes.

#### Deprecations

None.

#### Other changes

- TypeScript and Python SDKs: direct adapters read the order and cancel replies of Limitless, Opinion,
  and SX Bet correctly. Before, an accepted order could be reported as unknown although it was live.
- TypeScript and Python SDKs: `GeminiDirectAdapter` works with both types of Gemini API key. Set
  `nonceMode` in TypeScript or `nonce_mode` in Python to match your key.
- TypeScript and Python SDKs: a Limitless fill at a better price than your limit keeps that price.
- TypeScript SDK: `client.account.fetchSnapshot` returns `totalCount: null` when a venue has more
  pages. A response cut off by the network is `NETWORK_ERROR` instead of `INVALID_RESPONSE`.
- Python SDK: `predictefy.direct` imports again on Python 3.10 and 3.11.
- Python SDK: an empty, blank, or `..` ID raises `ValidationError` before any request.
  `arm_conditional_order` and `place_paper_order` refuse a missing or blank `idempotency_key`.
- Python SDK: `AsyncPredictefyStream` refuses redirects, so your API key never reaches another host.
- CLI: `webhooks create` and `webhooks rotate` print the whole signing secret. If you saved a cut
  secret, run `webhooks rotate <id>` to get a new one.
- CLI: `whoami` lists the API key's scopes, and `help` exits 0.
- MCP: the server title and startup line say when trading is on. `get_platform_metadata` marks a list
  of mappings that it cut to 100.

### 2026-12-24: TypeScript SDK, CLI, MCP and Python SDK beta release

#### Breaking Changes

- REST API: paper trading refuses organization keys with `403 ORG_KEY_NOT_ALLOWED`. Use a personal
  key.
- Python SDK: `DirectSession.cancel_order` keeps the order's full budget held, because an earlier fill
  can still arrive. To free the unfilled part, call `reconcile_order(order_id, final_filled_size)`
  with the total filled size from the venue's final order status.
- Python SDK: `DirectSession.place_order` refuses an order ID that it already sent to the venue. Use a
  new ID for every order.
- TypeScript SDK, CLI and MCP: none.

#### Deprecations

None.

#### Other changes

- REST API: `GET /v1/auth/scopes` returns the permissions on the calling API key and costs 0 credits.
  `403 SCOPE_MISSING` errors now say how to fix the key.
- REST API: paper trading and `GET /v1/exec/venues` accept a key with the `read` or `trade` scope.
  Real orders still need `trade`. Paper orders, cancels, and account resets share one rate limit
  across all your keys.
- TypeScript and Python SDKs: `client.exec` works by default on the hosted API. A custom API origin
  still gets no default. To keep execution off, pass `execBaseUrl: null` in TypeScript or
  `exec_base_url=None` in Python.
- TypeScript and Python SDKs: add `client.auth.scopes()`, short paper trading names under
  `client.paper`, and `client.bet.prepare`, which previews a real-money order without signing or
  submitting it. A successful preview does not guarantee that the venue will accept the order.
- TypeScript and Python SDKs: `ExecVenueCapability` includes `requirements`, the credentials,
  funding, and onboarding each venue needs.
- TypeScript SDK: `buildOrder`, `precheckOrder`, and `createOrder` accept your own named order
  interfaces without a cast.
- TypeScript SDK: Kalshi account reads use Kalshi's dedicated read hosts, while orders and cancels
  stay on the trading hosts. Kalshi write errors include the venue's detail text.
- TypeScript and Python SDKs: Direct execution budget checks count a Kalshi sell at
  `size * (1 - price)`, the collateral it can lock. Before, selling 1,000 YES at $0.01 used $10 of a
  budget instead of $990. In TypeScript, pass `venue: 'kalshi'` to `validateOrderBatch`. A sell
  without a `venue` counts the larger of `price` and `1 - price`.
- Python SDK: `DirectSession.record_fill` accepts a fill that arrives after a cancel and counts it
  against the budget.
- CLI: `predictefy trade doctor` checks your API key scopes, enabled execution venues, and which
  credentials are set, then gives the next step for each venue. It is read-only.
- MCP: `trade_doctor` runs the same check. It is available by default and in read-only mode, but not
  on the hosted server. Paper trading errors now say which key to use.

### 2026-12-23: TypeScript SDK, CLI, MCP and Python SDK beta release

#### Breaking Changes

- TypeScript SDK: `buildApprovalTx` throws `ValidationError` for a `marketSpender` that is not a
  verified exchange for the venue. Before, it was ignored on venues with a default spender.
- TypeScript and Python SDKs: list methods fail with `NetworkError` (`INVALID_RESPONSE`) on
  malformed responses instead of passing them through or returning an empty list.
- CLI: none.
- MCP: `get_smart_money` requires an integer `minScore` from 0 to 100. `search_markets` and
  `screen_markets` reject price-mover sorts and filters that cannot be combined, and fail with
  retryable `409 SNAPSHOT_CHANGED` if the market data changes between pages. `exec_quote` and
  `get_execution_price` return an error for invalid sizes or malformed price data.

#### Deprecations

None.

#### Other changes

- TypeScript and Python SDKs: add Direct execution adapters for nine venues: Polymarket, Kalshi,
  Polymarket US, Gemini, SX Bet, Hyperliquid, Limitless, Opinion, and Predict.fun. Both also add
  `MarketSpecCache` to verify signed market specs and `DropCopyBatcher` to report direct orders and
  fills. Python adds `DirectSession` and the crash-safe `DirectWal` order journal.
- TypeScript and Python SDKs: prepare for Polymarket rejecting finite pUSD approvals from
  2026-12-29 15:00 UTC. Finite pUSD funding steps carry `skipIfMaxApproved: true`, TypeScript
  `buildApprovalTx` results carry a `warning`, and Python adds
  `PolymarketMaxPusdApprovalRequiredError`.
- TypeScript SDK: Kalshi batch items that return `order_in_progress` have status `unknown` instead
  of `rejected`, because the original order is still pending.
- Python SDK: scanner pages accept the optional `refreshing` field.
- CLI: `predictefy traders smart-money` adds `--min-score`, `--market`, `--wallet`, `--category`,
  `--window`, and `--cursor`.
- MCP: `exec_quote` returns the age and origin of the order book it used, shortened lists keep their
  `meta` fields, and tool errors show more detail. `server.json` lists the hosted server at
  `https://mcp.predictefy.com/mcp`.

### 2026-12-19: TypeScript SDK, CLI, MCP and Python SDK beta release

#### Breaking Changes

- TypeScript SDK and MCP: none.
- CLI: `PREDICTEFY_HOME` must be an absolute path, and `PREDICTEFY_EXEC_BASE_URL` must be an
  `https://` URL (`http://` only on loopback) without credentials, query, or fragment.
- Python SDK: the backtest fill model and fees now refuse non-finite or out-of-range prices,
  non-numeric quantities and clocks, unknown side/time-in-force/evidence values, and blank venues.

#### Deprecations

None.

#### Other changes

- MCP: a hosted remote server is live at `https://mcp.predictefy.com/mcp` with 46 read tools and
  per-request `Authorization: Bearer <API key>` authentication.
- MCP: hardened and documented `--read-only` / `MCP_READ_ONLY=true` mode (48 read-only tools),
  added `createMcpServer({ toolFilter })`, and tightened execution response bounds, receipt
  validation, secret redaction, and local signer checks.
- All packages: READMEs add `npx skills add docs.predictefy.com` agent skill installation and link
  the three new guides covering real-time Polymarket data, Polymarket and Kalshi history, and the
  MCP server for Polymarket and Kalshi.
- Python SDK: adds an opt-in native Kalshi RSA-PSS request signer (`sign_kalshi_request`,
  `SignedKalshiHeadersResult`, `KalshiPythonSigner`), off by default via
  `PREDICTEFY_RUST_SIGNER_MODE` (defaults to `off`).
- TypeScript SDK, CLI and Python SDK: reject non-finite numeric inputs before sending requests (in
  the CLI, bare `--field` values such as `1e999` or integers above 2^53 remain literal strings,
  while nested values and JSON arguments are rejected), cap oversized replay and withdrawal
  responses in the TypeScript SDK, and harden CLI secret redaction and `[trading] enabled` config
  parsing.

### 2026-12-16: TypeScript SDK, CLI, MCP and Python SDK beta release

#### Breaking Changes

- TypeScript SDK, CLI, MCP and Python SDK: none.

#### Deprecations

None.

#### Other changes

- MCP: an opt-in read-only mode (`--read-only`, `MCP_READ_ONLY=true`, or
  `createMcpServer({ readOnly: true })`). It registers only the 48 read-only tools, leaving out
  paper trading, webhooks, billing, and all trade tools. Misspelled flags are caught and refused.
- MCP: npm search keywords and an updated package description that names live trading as off by
  default.
- MCP: a `com.predictefy/prediction-markets` identifier and an Official MCP Registry `server.json`
  for auto-discovery by MCP clients.
- MCP: the public SDK repository now includes a Claude Code plugin bundle so Claude Code can
  discover and install the server.

### 2026-12-15: TypeScript SDK, CLI, MCP and Python SDK beta release

#### Breaking Changes

- TypeScript SDK: on Polymarket, `buildApprovalTx` throws `PolymarketMaxPusdApprovalRequiredError`
  for an unlimited pUSD amount instead of building the approval. Finite approvals build as before.
- TypeScript SDK: `cancelOrdersByMarket` throws `INVALID_MARKET_ID` before any request when
  `marketId` is missing or blank.
- TypeScript SDK: on Polymarket, `fetchOpenOrders` throws
  `POLYMARKET_OPEN_ORDERS_ASSET_REQUIRES_MARKET` when you pass `assetId` without `marketId`.
  Polymarket rejects that filter from 2026-12-14.
- CLI, MCP and Python SDK: none.

#### Deprecations

None.

#### Other changes

- TypeScript SDK: when Polymarket rejects a direct order because it needs an unlimited pUSD
  approval, the SDK throws `PolymarketMaxPusdApprovalRequiredError` with a wallet prompt. It never
  builds that approval for you, and finite approvals work as before.
- TypeScript SDK: `readPolymarketSellCtfApproval` and `evaluatePolymarketSellCtfApproval` report
  whether a wallet is approved for Polymarket SELL orders. A SELL rejected for a missing approval
  throws `PolymarketCtfApprovalRequiredError`.
- TypeScript SDK and MCP: HTTP 425 Too Early is retryable and reports a maintenance window. A 425
  answer that shows a placed or filled order is not retryable, so reconcile your orders first.
- TypeScript SDK: on Node 20 and 22, the `watch*` helpers use the optional `ws` package when it is
  installed, so stream frames are compressed.
- TypeScript and Python SDKs: an arbitrage leg can report `below_min_order_value`.
- CLI: `watch` shows a trade's `status`, `dropReason`, `blockNumber`, `provenance` and `seenAt`
  when the frame carries them.
- Python SDK: adds the `orjson` dependency for stream parsing, uses the current Polymarket and
  Polymarket US fee schedules in backtests, and copies the `watch_arbitrage()` surface only when
  two or more consumers share it.

### 2026-12-12: Python SDK beta release

- `watch_arbitrage()` no longer times out on a large surface. The client now copies a surface only
  when your code reads it.

### 2026-12-11: Two TypeScript SDK, CLI, MCP and Python SDK beta releases

- Python SDK: `AsyncPredictefyStream` streams order books, trades, arbitrage and feed tickers over
  one async WebSocket. It adds the `websockets` dependency.
- Python SDK: 18 more API operations, including Data Feeds (`client.feeds`), `execute_sql()`,
  `fetch_mappings()`, `fetch_sparklines()` and `funding.get_transfer_plan()`.
- All clients: PM Scanner reads for negative-risk sets, logical pairs, opposing bids and the
  futures hedge calculator, as SDK methods, CLI commands and MCP tools. They answer only where the
  hosted API has these feeds turned on.
- TypeScript SDK: sports competition and team lists accept a `limit` from 1 to 200.
- From these releases, all four packages are published from GitHub Actions with npm and PyPI
  Trusted Publishing.

### 2026-12-09: TypeScript SDK, CLI, MCP and Python SDK beta release

- All clients: PM Scanner reads for the six `/v1/pm-scanner/*` feeds. They answer only where the
  hosted API has these feeds turned on.
- TypeScript SDK: Gemini Prediction Markets terms helpers, stop-limit orders, and batch create and
  cancel for 1 to 20 orders.
- MCP: optional local non-custodial signing for `exec_submit` on EVM venues. It is off by
  default, and the server reads the key from its environment, never from a tool argument.

### 2026-12-06: TypeScript SDK, CLI, MCP and Python SDK beta release

- TypeScript SDK: Polymarket accepts `signatureType: 3` for deposit wallets, and
  `signSxbetV3Order` is exported from the package root.
- TypeScript SDK: the Polymarket signer accepts FAK and FOK orders with zero expiration, and XO
  smart accounts sign correctly.
- CLI: number and field arguments reject malformed input.
- Python SDK: the `httpx` dependency is capped below version 1.

### 2026-12-05: TypeScript SDK, CLI, MCP and Python SDK beta release

- TypeScript SDK: caller-signed trading for Kalshi and Novig. Your private key stays with you, and
  the hosted API forwards the signed request unchanged.
- TypeScript SDK: more order options on the hosted build path, batch cancels for 1 to 20 orders,
  and the `partly_filled` order status. `execListVenues()` lists the options each venue accepts.
- TypeScript and Python SDKs: types for market rewards and the `incentives` filter,
  `liquidityUsd` on arbitrage rows, `listMark` on pairs, and two-team game-winner pair fields.
- CLI: `arbitrage --cursor` continues paging, and list commands accept every live `--sort` value.
- MCP: tools limit `offset` to the API maximum, and `get_arbitrage` stops a cursor walk after 10
  pages.
- Python SDK: API requests never follow HTTP redirects.

<span id="2026-11-20-one-dollar-volume-on-every-market-and-market-group"></span>

### 2026-12-01: Comparable dollar volume

Market and market-group responses now include `dollarVolume24h` and `dollarVolume24hBasis`.
Use the basis to tell whether a figure is exact, estimated, or unknown. A group can also report
`partial` when some members have unknown volume. Use `volume24h` and `volume24hUnit` for the
venue's original figure.

Try [listing matched market groups](https://docs.predictefy.com/api/operations/fetchmatchedmarketclusters/) with
`sort=volume`. See [Data freshness](https://docs.predictefy.com/guides/data-freshness/#one-dollar-volume-for-every-market)
for a request example and how to read the basis.

### 2026-11-30: Arbitrage sizes

**Breaking change.** Code that reads SX Bet sizes or `filled` as USDC must read them as contracts.

From 2026-11-30 12:00 UTC, SX Bet sizes are given in contracts, like every other venue.
At the same instant, SX Bet's `filled` field changes from USDC stake to contracts that pay $1.

### 2026-11-30: Arbitrage liquidity

Arbitrage rows report `liquidityUsd` for the dollar amount available for equal-sized orders on all
legs at each leg's `bestAsk`, before fees.

### 2026-11-30: Arbitrage pagination

Published arbitrage pages use the same set of results while it is available and recheck which rows
still qualify on each page.

### 2026-11-30: Market group volume ordering

Market groups sorted by volume use the complete 24-hour dollar volume when available and the
estimated dollar volume otherwise, with groups lacking both values placed last.

### 2026-11-30: Market incentives

Use `incentives=any` on `fetchMarkets` for markets with verified incentive programs, or pass a
comma-separated list of program types.

### 2026-11-30: Novig trading

The [Novig trading guide](https://docs.predictefy.com/guides/trading/novig/) explains how to fund a Novig account and use its
access token to submit or cancel orders.

### 2026-11-14: Deprecated response fields and option

**Deprecation.** No sunset date is set.

The following response fields are deprecated and no longer return a value: reasoning on matched markets, judgeHoldReason on discrepancies, judgeBeforeServe in arbitrage metadata, reason and failedChunks in movers metadata, and model and basis in the qualification check. The option includeHeld is no longer supported.

### 2026-11-10: NBA MVP award pairs stop matching, NHL Norris pair carries the disclaimer

**Not available yet.** When this change reaches the API, Kalshi and Polymarket US NBA Most
Valuable Player markets with different tie payouts will stop matching. The NHL James Norris
Memorial Trophy pair will carry `settlementDisclaimer` with `rules_not_compared` for Kalshi.
Check that field before relying on the pair's payout rules.

### 2026-11-10: settlement disclaimer widened beyond soccer

**Not available yet.** Season-winner, tournament-winner, and award markets can match when the
bet details agree and one venue's payout rules are missing or have not been compared. These pairs
carry `servingClass: "partial-cluster outright pair"` and `settlementDisclaimer`. They do not
qualify as proven. `rules_not_compared` indicates published rules that were not compared.
`rules_unpublished` indicates that the venue did not publish the rules.

### 2026-11-10: Myriad historical market ids and urls

**Not available yet.** A Myriad market row written before the 2026-08-11 model-qualified ids
now serves the canonical AMM `marketId` (`amm:{networkId}:{marketId}`) instead of the
historical `{networkId}:{marketId}` form; the historical form always meant AMM. When the row
stores a slug, an empty `url` is filled with `https://myriad.markets/markets/{slug}`. A row
without a stored slug keeps its url (normally empty), and a row whose id shape is not the
historical form is available exactly as stored.
Every by-id path accepts both the canonical and the stored legacy id: `fetchMarket?marketId=`,
`fetchMarkets` with `marketId` or `ids`, `fetchOHLCV?marketId=`, `fetchSparklines` market narrowing, and
the matches, related and cluster anchor `marketId` filters. Match lookup prefers the exact requested id when both forms exist. An `ids` batch
keeps the requested order, repeated identical positions stay repeated, and a row named by both
forms appears once at the first requested position. Existing history remains available under its identifiers.

### 2026-11-10: Settlement disclosure basis gains convention and market_text

**Not available yet.** The settlement disclosure schema now accepts two more basis values:
`convention` for a cell closed by a stated research convention, not by quoted venue text, and
`market_text` for a cell read from each market's own text. Both count as stated for pair marks,
so two matching convention or market_text cells can mark `same`. The class enum also gains
`overtime_period_scope` and `tie_payout` for the American football disclosure. No available payload
changes: soccer keeps its exact content, and the American football row stays
`settlementDisclosure: null` until its content is approved and set.

### 2026-11-08: Soccer draw legs pair through the cluster question fallback

More soccer draw markets can appear in cross-venue matches. A group can display a clearer
question from one of its markets while keeping its `clusterId` and members.

### 2026-11-08: Myriad joins the soccer launch (16 venues)

The `soccer` row of `GET /v1/sports/launches` lists 16 venues (`venueCount` 16): `gemini`,
`hyperliquid`, `kalshi`, `limitless`, `myriad`, `novig`, `opinion`, `pascal`, `polymarket`,
`polymarket_us`, `pred`, `predictfun`, `predictstreet`, `rain`, `sxbet` and `xo`. Myriad's
`venueJoins[].joinedAt` is `2026-11-08T09:45:00.000Z`. Myriad price cells read
`launchStatus: launched`. The record's `launchedAt` (`2026-11-05T12:00:00Z`), `snapshotAt`
(`2026-11-01T11:49:58Z`), `servedPairs` (20,506) and `disclosureVersion` (`3`) are unchanged.
Every other sport stays `preview`.

### 2026-11-08: Season outrights pair across venues

Season outright markets with keys, such as league winners, now pair across venues. Soccer coverage
includes Kalshi, Polymarket US and Myriad. This matching applies platform-wide, so qualifying
American football, basketball and ice hockey outrights pair too; those sports stay `preview`.
These season outright keys have no fixture, so `admission=proven` excludes their pairs.

### 2026-11-08: Opinion joins the soccer launch (15 venues)

The `soccer` row of `GET /v1/sports/launches` now lists 15 venues (`venueCount` 15): `gemini`,
`hyperliquid`, `kalshi`, `limitless`, `novig`, `opinion`, `pascal`, `polymarket`, `polymarket_us`,
`pred`, `predictfun`, `predictstreet`, `rain`, `sxbet` and `xo`. Opinion's
`venueJoins[].joinedAt` is `2026-11-08T07:30:00.000Z`. Opinion price cells read
`launchStatus: launched`; Opinion pairs appear where book-mid pricing is available for its market
data. The record's `launchedAt` (`2026-11-05T12:00:00Z`), `snapshotAt` (`2026-11-01T11:49:58Z`),
`servedPairs` (20,506) and `disclosureVersion` (`3`) are unchanged. Every other sport stays
`preview`.

### 2026-11-07: Per-venue launch join dates

Launch records on `GET /v1/sports/launches` add `venueJoins`, an array of `{ venue, joinedAt }`
entries in `venues` order. `joinedAt` is the UTC time the venue joined the launch. It equals
`launchedAt` for the original venues and is never earlier. xo is the documented exception:
`2026-11-07T00:32:38Z` is when its launch finished. Rain joined at `2026-11-07T18:00:00Z`. The
TypeScript and Python SDKs make `venueJoins` optional for older servers and export
`SportsLaunchVenueJoin`.

### 2026-11-07: Rain joins the soccer launch (14 venues)

The `soccer` row of `GET /v1/sports/launches` now lists 14 venues (`venueCount` 14): `gemini`,
`hyperliquid`, `kalshi`, `limitless`, `novig`, `pascal`, `polymarket`, `polymarket_us`, `pred`,
`predictfun`, `predictstreet`, `rain`, `sxbet` and `xo`. The record's `launchedAt`
(`2026-11-05T12:00:00Z`), `snapshotAt` (`2026-11-01T11:49:58Z`) and `servedPairs` (20,506) are
unchanged. Price cells at `rain` read `launchStatus: launched`; every other sport stays `preview`.
Rain lists one soccer fixture at launch.

### 2026-11-07: xo joins the soccer launch (13 venues)

The `soccer` row of `GET /v1/sports/launches` now lists 13 venues (`venueCount` 13): `gemini`,
`hyperliquid`, `kalshi`, `limitless`, `novig`, `pascal`, `polymarket`, `polymarket_us`, `pred`,
`predictfun`, `predictstreet`, `sxbet` and `xo`. The record's `launchedAt` (`2026-11-05T12:00:00Z`),
`snapshotAt` (`2026-11-01T11:49:58Z`) and `servedPairs` (20,506) are unchanged. Price cells at
`xo` read `launchStatus: launched`; every other sport stays `preview`.

### 2026-11-05: Soccer launch across 12 venues

The `soccer` row of `GET /v1/sports/launches` carries `launchStatus: launched` and a record
covering 12 venues: `gemini`, `hyperliquid`, `kalshi`, `limitless`, `novig`, `pascal`, `polymarket`,
`polymarket_us`, `pred`, `predictfun`, `predictstreet` and `sxbet`. At the 2026-11-01 snapshot
(`snapshotAt` `2026-11-01T11:49:58Z`) the launch included 20,506 soccer pairs (`servedPairs`), and
the audit found 0 wrong pairs. Every other sport stays `preview` with a null record. Price cells at
these 12 venues read `launchStatus: launched`; cells at any other venue stay `preview`.

### 2026-10-30: Sports launch records carry coverage facts

The `record` on `GET /v1/sports/launches` now carries the sport's coverage facts: `launchedAt`,
`snapshotAt`, `venues` (sorted venue slugs), `venueCount`, `servedPairs` and `disclosureVersion`.
The soccer `settlementDisclosure`, its matrix and the per-venue-pair settlement notes keep their
meaning. A sport that has not launched has a null `record`.

### 2026-10-19: Market-cluster volume and creation time

`fetchMatchedMarketClusters` accepts `sort=volume`, ordering by the stored USD sum of the legs'
24-hour volume, descending, with null sums last and `clusterId` ascending for ties. A sum is null
when any leg lacks a complete USD figure. Open, closed, and combined views use this order before
paging; the sum can differ from current member values.

Each market cluster carries `volume24hUsd`, a number or null, and `createdAt`, an ISO date-time
or null. `createdAt` records the first time the cluster was computed and stays stable across
recomputes and revivals. It is null only for clusters archived before the field existed; those
clusters age out of the 30-day archive. `fetchMatchedEventClusters` is unchanged. See
[filtering clusters](https://docs.predictefy.com/guides/cross-venue/#filtering-clusters).

### 2026-10-19: Closed market-cluster views

`fetchMatchedMarketClusters` accepts `status=open|closed|all`, defaulting to the current open set.
Closed multi-venue clusters stay available for 30 days. Each cluster carries `status`; only closed
clusters carry `closedAt`. Archived legs use current market records. `status=all` sorts and pages
the union, with `page.total` equal to open plus closed; `sort=newest` uses `closedAt` for closed
clusters. `marketId` and `slug` lookups and `includeRawMatches` remain open-only. `relation` and
`relations` apply to open clusters only. With `status=closed` they are ignored; with `status=all`
they narrow open rows only. Closed rows match `updatedSince` on their archived update time.
`fetchMatchedEventClusters` is unchanged. See
[filtering clusters](https://docs.predictefy.com/guides/cross-venue/#filtering-clusters).

### 2026-10-19: Market list controls and event parent volume

`fetchMarkets` and `fetchMarketsPaginated` accept `undated`, `ids`, and `updatedAfter`, and
`sort=updatedAt`. `undated` is `exclude` (default), `include`, or `only`; `only` rejects
`closeAfter` and `closeBefore`. `ids` is one comma-separated list of up to 80 venue-prefixed
market ids with a form style and no exploded items; results keep the requested order and
`meta.count` reports the returned match count. `updatedAfter` is an exclusive lower bound on the
record update time and needs an ISO timestamp with seconds, a timezone, and at most six fractional
digits. `sort=updatedAt` orders by update time ascending, then market ID ascending, and requires
lexical search. Market records add `updatedAt`, the update time as an RFC 3339 date-time.

`fetchEvents` and `fetchEventsPaginated` add `venueVolume24h`, the venue-stated parent 24-hour
volume in native venue units, or `null` without a validated stored fact. It never replaces the
filtered member sum in `volume24h`. Category totals add the synthetic `uncategorised` slug, which
counts markets with no matching canonical category, including null and off-vocabulary values. The
slug is filterable with `category`, `categories`, and `excludeCategories`.

### 2026-10-18: Event lists ranked by summed volume

`fetchEvents` and `fetchEventsPaginated` with `sort=volume` rank events by the sum of known native
`volume24h` values from filtered members, before paging and independently of `marketsLimit`. The
default direction stays descending. Previously, event order followed the first member in market
order. See [event volume order](https://docs.predictefy.com/guides/events-series/#event-volume-order) for unknown values and
ties.

A volume cursor minted before this change returns `400 VALIDATION_ERROR`. An in-progress volume
walk must restart once from the first page without a cursor. Cursors for other sorts are unchanged.

### 2026-10-18: Search synonyms

Word search for markets, events, and series includes the full original query and up to three
recognized alternatives. For example, `super bowl` also searches for `pro football`. The reverse
query has no synonym. Hybrid search also uses these alternatives for its word matches.

An old search cursor can receive `400 VALIDATION_ERROR` after a synonym update. Start again
without the cursor.

### 2026-10-18: Per-event market cap on event lists

`fetchEvents` and `fetchEventsPaginated` return at most 20 child markets per event by default.
Before this change, event lists returned every matching member. Set `marketsLimit` from 1 to 100
to choose the cap. Event records add the required fields `marketCount` and `marketsTruncated`.
`marketCount` counts all matching members. `marketsTruncated` is `true` when some were left out.

An event-list cursor minted before this change is rejected with `400 VALIDATION_ERROR` because the
cursor scope changed. Restart an in-progress walk from the first page without a cursor. Keep
`marketsLimit` unchanged while paging the new walk.

Page the remaining markets with venue-scoped `fetchMarkets?eventId=...` and the same filters.
`fetchEvent` and `fetchSeries` stay complete.

### 2026-10-18: Trader Intelligence trade-list history windows

Wallet and market trade lists follow the plan's history window: 7 days on Free, 12 calendar months
on Builder, unlimited from Pro. Older trades are omitted, pagination ends at the cutoff, and
`meta.clampedToPlanWindow` reports whether the page was clamped. A stored cursor behind the cutoff
returns `403 PLAN_REQUIRED`. Smart money, the leaderboards, wallet profiles and market holders stay
outside the window.

### 2026-10-18: Venue creation dates on markets and events

Market and event records add required `createdAt`, an RFC 3339 instant normalized to UTC with
millisecond precision, or `null`. Polymarket is the first venue with stored creation dates; other
venues return `null` until a validated date is stored. A real event uses the single distinct valid
parent creation instant among matched members. Missing member dates do not veto known parent
evidence; conflicting instants yield `null`. A singleton event uses its market's date. Observation,
update, start, and close times never substitute for creation time. Event membership, sort order,
and cursor behavior do not change.

### 2026-10-17: Unknown legacy leg observation times

`fetchArbitrage` returns `asOf: null` for each unknown legacy leg observation. This applies to
published pages, retained cursor pages, stake responses, and computed fallback pages. Known leg
timestamps, row `asOf`, and `assessedAt` stay unchanged. Unknown timestamps stay null until a newer
observation replaces them. Older servers and stream messages can omit these fields, so SDK leg
timestamps remain optional and nullable.

### 2026-10-13: Plan allowances and feature access

Prices do not change. Builder includes 250,000 credits a month (was 500,000) and Pro 2,000,000 (was
5,000,000); annual billing still grants twelve months up-front. Enterprise is 5,000,000+ credits a
month at a custom price. The arbitrage feed (`fetchArbitrage` and the arbitrage stream channel), the
price-gap feed (the `/v1/discrepancies` family: stored and live rows, history and per-cluster
qualification) and `/v1/history/replay` now start at Pro: a Free or Builder key receives
`403 PLAN_REQUIRED`, or a `PLAN_UPGRADE_REQUIRED` frame on the stream, naming Pro as the minimum
plan. Cross-venue matching stays open on every plan: `fetchMatchedMarkets`, `fetchMatchedPrices`,
`compareMarketPrices` and `/v1/clusters` still return each matched pair's stored indicative price
difference and can sort and filter by it. On Free, bulk requests now return `403 PLAN_REQUIRED`
(bulk starts at Builder). Commercial use is an Enterprise term only.

The plan's history window (7 days on Free, 12 months on Builder, unlimited from Pro) now governs
these routes, which refuse a request behind the cutoff with `403 PLAN_REQUIRED` as `fetchOHLCV`
already did: `fetchTrades` (`start`, `end`), `fetchOrderBook` with `at` or `since` and `until`,
`/v1/history/books/events` (`since`, `until`) and `/v1/sports/fixtures/{fixtureId}/history` (`from`,
`to`; an omitted `from` starts at the later of `to` minus 7 days and the cutoff). `fetchOHLCV`,
`/v1/history/replay` and `fetchSparklines` already applied it; `fetchSparklines` is a bulk route
from Builder up, and it clamps to the window rather than refusing. No other route applies the
window; Trader Intelligence stays outside it. See
[Pricing, credits & billing](https://docs.predictefy.com/guides/credits/#history-window).

### 2026-10-13: Parent event title and slug on market records

Every market record adds `eventTitle` and `eventSlug`: the parent event's own title and slug as the
venue states them. Both keys are always present and are `null` when Predictefy stores none; some
venues publish no event slug. They appear wherever a full market record is returned, including
event and series members, matches, related markets and matched clusters. Older servers omit them.
Read the event's name from `eventTitle` rather than splitting `title`, which can combine the event
and the question, and the slug from `eventSlug` rather than parsing `url`; `fetchEvent` accepts it
as `slug`. A Polymarket market whose event slug is unknown now carries the `url`
`https://polymarket.com` instead of a link ending in `/event/undefined`. Markets already in the
catalog pick up the new `url` when the catalog next refreshes them.

### 2026-10-12: Per-leg book freshness

`fetchArbitrage` adds `asOf`, `bookSource`, and `live` to both assessment legs, plus `assessedAt`
to each row. These additive fields distinguish each book's observation time, source, and
subscription liveness from Predictefy's assessment time.

Missing books have `asOf: null`; unknown provenance has `bookSource: null`. `live` describes the assessment, not the venue's capability or current freshness. `true` means live at assessment time; `false` can describe a venue observation (`bookSource: "venue-rest"`) or a Predictefy observation up to 60 seconds old (`bookSource: "predictefy-live"`). Missing books have null `live`, `asOf` and `bookSource`. Older stream messages omit these keys. For a venue observation, check `bookSource`. `assessedAt` is non-null when present.

Servers that predate this change omit `assessedAt` and the per-leg `asOf`, `bookSource` and `live`.
Published and streamed `assessedAt` and per-leg `asOf` refresh with the 30-second snapshot or a
material change to the row, like the row's `asOf`. The existing row `asOf` remains the earlier leg
time, or null when either book is missing. Assess each row's freshness with `assessedAt` on
published pages, computed fallback pages and streamed messages alike. A row without `assessedAt` has
unknown currency and must not be treated as fresh. On published and streamed rows, allow for at
least the 30-second snapshot interval before treating `assessedAt` as stale.

`meta.asOf` is the surface publish time, not a row clock; computed fallback pages omit it. A
published row keeps the `assessedAt` of its assessment, which can be a minute or more
before `meta.asOf`. A leg's `live: true` means the book was live at assessment time at `assessedAt`, not at
`meta.asOf`. Use the [per-leg freshness guidance](https://docs.predictefy.com/guides/cross-venue/#executable-assessment) for
your own book freshness policy.

### 2026-10-11: Close-bound echoes

- `fetchMarkets`, `fetchEvents`, and their Paginated aliases add optional string fields
  `meta.closeAfter` and `meta.closeBefore`, beside `meta.asOf` and `meta.provenance`. Each field is
  echoed exactly when its matching query parameter was supplied and accepted. Its value is the
  parsed bound applied by the server, normalized to UTC ISO with millisecond precision. First,
  continuation, and empty pages follow this rule; equal bounds return an empty page with both
  echoes.
- The TypeScript and Python SDKs refuse bounded pages with missing or different requested echoes.
  They also refuse any page carrying an echo for an unsent bound, including unbounded requests and
  iterator pages. Both refusals use non-retryable `CLOSE_BOUNDS_IGNORED` with status `0`, naming
  the metadata field. Existing row checks remain active after echo validation.
- MCP and CLI inherit the TypeScript guard and do not expose the rejected page. Requests without
  bounds and without close-bound echoes remain compatible with older servers.

### 2026-10-10: Billing invoice handling

- For subscriptions Predictefy does not track that are not guest purchases, Stripe webhook handling
  returns `200` for `invoice.payment_failed` only when complete price evidence rules out Predictefy
  plan prices. This requires a nonempty list and no stored checkout evidence identifying a
  Predictefy purchase. It records the event without changing subscription status or granting
  credits.
- For those subscriptions, an `invoice.paid` event whose `billing_reason` is `subscription_create`
  or `subscription_cycle` now returns retryable `503 PLATFORM_UNAVAILABLE` when stored checkout
  evidence identifies the purchase or any invoice line has an unreadable price. Other billing
  reasons are still recorded and answered `200` first. Previously, with a nonempty list containing
  no Predictefy plan price, it could record either case as a foreign product and return `200`.
  `invoice.payment_failed` keeps its retryable `503` in both cases. For those billing reasons,
  missing or incomplete price evidence also keeps invoices Predictefy does not track retryable.
- Stripe webhook `customer.subscription.created` and `customer.subscription.updated` events, and
  guest checkout claims, can resolve a retired price to its replacement plan. Subscription creation
  still sells only active self-serve plans at their current price. The current plan supplies
  entitlements; the matched price determines the monthly or annual interval. Ownership checks
  still apply.

### 2026-10-10: Price observation ordering

- Updated prices and `asOf` preserve newer observations. Invalid timestamps and values more than one minute in the future can be replaced.
- `MarketOutcome.priceChange1m` through `priceChange30d` can describe a different current input from the returned price. `asOf` can be older than that input; `priceChangeAsOf` remains evaluation time. See [Data freshness](https://docs.predictefy.com/guides/data-freshness/).

### 2026-10-10: Cancelled and postponed sports fixtures

- Cancelled and postponed fixtures stay listed without prices: screen rows keep their `status` with
  `market: null`, fixture detail returns `markets: []`, and compare returns `data: []`. These
  statuses alone do not mark responses degraded.
- Cancelled and postponed fixtures do not contribute their time to REST `meta.asOf`. Screen
  responses use the oldest remaining available time, or the fixture index refresh time if none remain.
  Status-only detail and compare use the fixture index refresh time.
- Sports ETags use `pss2` instead of `pss1` so previously cached priced responses revalidate.
  Returning to `scheduled` allows retained prices again under normal freshness rules. See
  [Sports](https://docs.predictefy.com/guides/sports/) for the corresponding fixture-stream behavior.

### 2026-10-09: MCP event pagination

- **MCP only.** `get_events` accepts `cursor`. Walks on it and on `get_catalog_metadata` with
  `kind=events` continue from the prior page.

### 2026-10-09: SDK account snapshots

- **SDK only.** Opinion and Predict.fun account snapshots read public wallet addresses through the
  hosted API and `owner` data locally. Predict.fun account-ID validation is updated.

### 2026-10-09: SDK and MCP changes

- **SDK and MCP only.** The SDK fixes Polymarket and Limitless account routing, and CLI account
  commands inherit the fix. MCP adds the `get_usage` tool, with updated `get_account` descriptions
  and event response shaping.

### 2026-10-09: Price-change inputs

Price changes can use different observations from the returned price. Missing current inputs can leave changes unavailable. SX Bet, `novig` and `predictstreet` use catalog prices when available. The current input can be up to 30 minutes old by default; figures update no more often than every 10 minutes by default. For `1m`, `5m` and `15m`, the reference can be newer than the current input, so the sign can oppose recent movement. `asOf` can be older than the current input. `priceChangeAsOf` dates evaluation, not the price observations. See [Data freshness](https://docs.predictefy.com/guides/data-freshness/).

### 2026-10-08: SX Bet book observation times

- SX Bet catalog rows carry per-market `asOf` values. Prices can have different observation times.
- `sort=newest` orders SX Bet rows by observation time.
- A new SX Bet market can appear mid-walk and repeat a row on a later page under any sort.
- Later fills can remain available on the market record.
- See [Data freshness](https://docs.predictefy.com/guides/data-freshness/) for observation-time guidance.

### 2026-10-07: Price basis

- Market responses with updated prices now receive available `MarketOutcome.priceBasis` values
  from venues beyond Kalshi. XO updates distinguish `mid` from `last-trade`; SX Bet trade updates
  label the traded side `last-trade` and the other side `complement`.
- A null `price` has no `priceBasis` and sets `priceUnavailable: true`. A
  non-null price replaces the stored basis when a recognized basis is available. Missing
  bases are not invented.

### 2026-10-07: Match quality on available pairs

- Every available matched pair carries required `matchQuality`. This changes `EventMatchResult`,
  `IndicativeDiscrepancy`, `MatchResult`, `MatchedMarketPair`, `PriceComparison`, `HedgeCandidate`,
  `MatchedMarketClusterEdge` and `MatchedEventClusterEdge`.
- `MatchQuality` requires exactly `verdict`, `judgedAt`, `confidence`, `differenceKinds` and
  `vetoes`. It reports recorded resolution verdicts. It is
  not live verification; judgments do not transfer to whole clusters.
- `verdict` is `judged_equivalent`, `likely_equivalent`, `judged_not_equivalent`,
  `insufficient_evidence`, `not_judged` or `unavailable`. Insufficient evidence takes precedence
  over polarity differences. `judged_equivalent` requires equivalence, high confidence, sufficient
  evidence, available rules, no polarity difference and close dates at most 21 days apart. Lower
  confidence or missing rules can yield `likely_equivalent`, but a vetoed pair cannot. Negative
  judgments, polarity differences or a close-date veto yield `judged_not_equivalent`; those pairs
  remain visible.
- `judgedAt` is the recorded date-time; `confidence` is the recorded `high`, `medium` or `low`
  confidence, separate from similarity. `differenceKinds` contains de-duplicated resolution differences in
  first-seen order: `event_identity`, `resolution_authority`, `cancellation_handling`,
  `deadline_handling`, `successor_handling`, `polarity` or `other`. `vetoes` contains
  `close_dates` when Predictefy vetoes equivalent markets more than 21 days apart, otherwise it is
  empty. A veto preserves the judge's confidence and findings. More veto kinds may be added later.
- `not_judged` means no resolution verdict is available; event pairs always use it. Label failures
  return `unavailable`, preserving the page without causing a 503. Both `not_judged` and `unavailable` have null `judgedAt` and
  `confidence`, with empty findings and vetoes.
- `fetchMarketMatches`, `fetchMatchedMarkets`, `compareMarketPrices`, `fetchHedges`,
  `fetchMatchedMarketClusters` and `listDiscrepancies` return `meta.matchQualityTruncated: true`
  when more than 1,000 pairs need labels. This includes the legacy matched-pair aliases and stored
  or live discrepancy lists. Cluster pages count `rawMatches` across the page. Pairs beyond the
  cap receive `unavailable`; data and pagination remain intact. The marker is absent otherwise.

### 2026-10-06: Kalshi price-change guard

- Kalshi `MarketOutcome.priceChange1m` through `priceChange30d` return null when a recorded
  pricing-policy change separates the reference from evaluation, or Predictefy cannot establish
  that the prices are comparable. The guard also checks cached changes when serving them. Null
  never means zero; other venues are unaffected.

### 2026-10-06: Kalshi order-book pricing

- Kalshi order-book pricing uses a valid two-sided book to determine YES and NO outcome prices.
  YES uses the last trade when it lies inside the spread, otherwise the midpoint; NO is its
  complement. `priceBasis` identifies `last-trade`, `mid` or `complement` alongside the price.
- Both quotes must be positive and at most one, with bid no greater than ask and positive size on
  both sides. Missing or invalid books retain the previous pricing policy. Price overlays accept an
  explicit recognized basis with a non-null price.
- The Kalshi price-change guard returns null for price changes whose reference price predates this
  pricing change. A reference can sit up to 24 hours before the 30-day boundary, so a sparse
  market's `priceChange30d` can stay null until about 2026-11-07 01:05 UTC.

### 2026-10-05: Close-date filters, volume and timestamps

- `fetchMarkets`, `fetchEvents` and their paginated aliases accept exclusive `closeAfter` and
  `closeBefore` bounds on `resolutionDate`, compared at millisecond precision. Markets without a
  close date are excluded. Equal bounds return `200` with an empty result; reversed or invalid
  bounds return `400 VALIDATION_ERROR`. Events filter member markets before grouping, so
  membership, aggregates, sorting, counts and pagination all use the filtered members.
  `fetchMarket` and `fetchSeries` reject either bound with `400 VALIDATION_ERROR` before query
  parsing.
- Bounds accept integer epoch milliseconds, `YYYY-MM-DD` at UTC midnight, or an RFC 3339 date-time.
  Numeric values allow an optional minus; non-negative integers below `100000000000` are rejected
  as likely seconds or compact dates. Date-times require `T`/`t`, `HH:MM` and `Z`/`z` or a
  `+HH:MM`/`-HH:MM` offset. Seconds are optional and may carry one to nine fractional digits,
  truncated to milliseconds. Invalid calendar/clock values, other formats and UTC years outside
  0001 to 9999 return `400 VALIDATION_ERROR`. Encode a positive offset's `+` as `%2B`; a raw `+`
  decodes to a space and is rejected.
- `UnifiedMarket` and `UnifiedEvent` require nullable `volume24hUsd`, `volume24hUnit`,
  `volume24hAsOf` and `priceChangeAsOf`. Native `volume24h` stays unchanged. Market dollar volume
  uses finite USD or USDC volume at par, without currency conversion. Contracts, other or unknown
  units, missing/non-finite values and stored units conflicting with the venue's declared unit
  produce null dollar volume. `volume24hUnit` is `usd`, `usdc`, `contracts` or null; unsupported or
  conflicting units produce null.
- Event dollar volume requires non-null values for every member and a finite sum; otherwise it is
  null. Event `volume24hUnit` is the members' common unit, or null for mixed, unsupported or
  conflicting units.
- `volume24hAsOf` uses the venue snapshot fetch time, or derived volume's recorded `asOf` with
  `windowEnd` as fallback. An event uses the oldest timestamp among members contributing finite
  native volume; no contributors or any unknown contributing timestamp makes it null. Derived
  volume and its timestamps can lag until the next full catalog refresh. These times do not
  describe record updates, response time or live quotes.
- `priceChangeAsOf` is the oldest evaluation time among enriched outcomes; an event uses the oldest
  non-null member time. Failed refreshes retain the previous evaluation time. No enrichment, or a
  request available from the stored catalog without price changes, yields null. Batch completion and
  live quote times do not replace it.
- `fetchMarketMatches`, `fetchMatchedMarkets` and their legacy aliases join repeated `pairVenues`
  values and validate every entry against served, non-sandbox venues. Invalid entries return
  `400 VALIDATION_ERROR` naming them and listing available venues, before the two-distinct-venues
  check or lookup refusal. Accepted filters appear in `meta.pairVenues`, trimmed and de-duplicated
  in request order, including on empty pages.
- Their expanded `400` descriptions cover non-router exchanges, unsupported `relation`/`relations`,
  invalid `sort`, `minSimilarity`/`minConfidence`, `updatedSince` and `limit`/`offset`/`page`.
  Price-pair routes also validate `minDifference`; ambiguous lookup slugs return
  `VALIDATION_ERROR`. `url` returns `NOT_SUPPORTED`; `includePrices` accepts only omission or
  `false`. `withOrderbook`, `withOrderBook`, `requireOrderbook` and `requireOrderBook` accept
  omission, `false` or `0`; other supplied values return `NOT_SUPPORTED`.

### 2026-10-05: Polymarket markets without end dates

- Polymarket markets without a valid Gamma end date return `resolutionDate: null` instead of the
  fetch time. While it is null, `closeAfter` and `closeBefore` exclude the market and
  `sort=closeDate` places it last. Predictefy fills the date only when its check of recently closed
  markets finds a venue-proven winner; older closed markets and split resolutions may never get
  one, so a closed market can keep a null `resolutionDate` indefinitely.
- A market's next fresh catalog refresh replaces an invented stored close date with null. A market
  corrected to null can stay outside the close-date filters and sort last while its close date
  remains null. Markets the venue no longer lists can keep a fetch-time date until a later
  correction reaches them.

### 2026-10-05: Quiet-market price-change fallback

- `MarketOutcome.priceChange6h` and `priceChange24h` prefer a one-minute candle, then an hourly
  candle, within four hours before the reference boundary. Otherwise they try the newest close
  within 12 hours before that boundary. The same outcome's first one-minute candle with source
  `write-forward` after the boundary must match that close, occur by evaluation time, and be within
  12 hours of the older reference. On enriched outcomes both fields remain present; no eligible
  reference means null, never zero.

### 2026-10-05: Category matching and event search

- `fetchMarkets`, `fetchEvents` and their paginated aliases let `category=` match the standard
  category slug when taxonomy filtering is available. Raw category labels continue to match.
- Semantic and hybrid `fetchMarkets` search, including the paginated alias and lexical fallback
  when vector search is unavailable, exclude Kalshi multi-leg parlays (`kalshi:KXMVE*`). Ordinary
  lexical search and listings retain them.
- Some `fetchEvents` requests, including the paginated alias, reject broad category slugs
  matching more than 5,000 markets with `400 VALIDATION_ERROR`. This includes `status=all`,
  `closed`, `resolved`, or temporarily limited requests. Narrow the request by status
  or venue.
- When taxonomy filtering is available, repeated `categories`, `tags`, `excludeCategories` and
  `excludeTags` keys merge all values, sharing each parameter's 50-item limit. Cursor matching uses
  the merged lists, so equivalent repeated keys and comma lists match. A `category` cursor cannot
  cross a change between raw and canonical matching.
- `fetchEvents` and `fetchEventsPaginated` accept only `searchMode=lexical`, the default. Semantic
  or hybrid search returns `400 NOT_SUPPORTED` with a `fetchMarkets` hint; unknown modes return
  `400 VALIDATION_ERROR`.

### 2026-10-05: Matched-pair venue filter

- `fetchMarketMatches`, `fetchMatchedMarkets` and their legacy aliases accept browse-only
  `pairVenues`. Both legs must belong to the listed venues; fewer than two distinct venues returns
  `400 VALIDATION_ERROR`. Combining it with `marketId` or `slug` lookup returns `NOT_SUPPORTED`.
- `venue`/`venues` browse filters require either leg to match; combining them with `pairVenues`
  applies both conditions. Identity lookup filters the related market; relation lookup accepts
  either the anchor or related market on a listed venue.
- Identity totals count clusters with at least two servable listed legs; relation totals count
  qualifying edges. A missing price can still remove a leg from price-pair results.
  `sort=priceDifference` continues to rank by the whole cluster spread.
- `fetchEventMatches` rejects `venue`, `venues` and `pairVenues` with `400 NOT_SUPPORTED` instead
  of ignoring them.

### 2026-10-03: Resolved market images

- `UnifiedMarket` and expanded `DiscrepancyLegMarket` response types require nullable
  `imageResolved` and `imageSource`. Both are null until a traceable image is stored; hand-built
  objects must add both keys. Display `imageResolved ?? image ?? eventImage` where those fields
  exist.
- `ImageSource` defines `venue`, `series`, `event`, `league`, `team`, `sibling` and `category`.
  `venue` means the original artwork; `league` means competition artwork; `team` prefers the home
  team's logo, then the away team's. `sibling` uses the newest venue artwork from another venue in
  the same cluster; clients may hide it. `category` is a hosted category placeholder. `series` and
  `event` are reserved. `imageSource` is null exactly when `imageResolved` is null.
- `MarketOutcome.image` is optional venue artwork stored as a parsed HTTPS URL and omitted when
  absent. `UnifiedSeries.image` documents stored venue series artwork, including Kalshi, and is
  omitted when unavailable.

## Deprecated, still available

The contract marks these compatibility surfaces as deprecated. No removal date is published.

- `fetchMatches` remains an exact alias of `fetchMarketMatches`; use `fetchMarketMatches` in new code.
- `fetchMatchedPrices` remains an exact alias of `fetchMatchedMarkets`; use `fetchMatchedMarkets` in new code.
- The Data Feeds `feed` query parameter remains an alias for `symbol` on `feedFetchOracleRound` and
  `feedFetchOracleHistory`. Use `symbol` for the oracle pair.
- The `X-API-Key` header remains a compatibility transport. Prefer `Authorization: Bearer`; Bearer wins
  when both headers are present.
- Rain's `RainApproveBuildRequest.spender` and `marketContractAddress` remain compatibility echoes.
  When supplied, each must equal the catalog-resolved pool.
