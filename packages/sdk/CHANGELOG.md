# Changelog

Notable changes to `@predictefy/sdk`. Dates are UTC. From 1.0.0-beta.18 every release lists its Breaking
Changes and Deprecations first, with a sunset date when one is set, or says None.

## Unreleased

## 1.0.0-beta.28 (2027-01-01)

Matches `@predictefy/cli` and `@predictefy/mcp` 1.0.0-beta.28 and Python `predictefy` 1.0.0b28.

### Breaking Changes

- Rolling series targets now require an integer `intervalSeconds` from 60 to 2,678,400
  (one minute to 31 days). Update strategies outside that range before parsing them.
- Direct Gemini Titan orders now require `price` for every order type. Market and limit orders
  no longer default to 0.50.

### Deprecations

None.

### Added

- Sign Novig V3 requests locally and read account data for more venues, including Polymarket US,
  Opinion and Myriad.
- Set `retryOn5xx` to retry eligible GET requests once on transient 502, 503 or 504 responses.

### Fixed

- Market batch requests now trim IDs and reject empty batches, blank IDs and more than 80 IDs
  before sending the request. Market and order book reads reject malformed responses.

## 1.0.0-beta.27 (2026-12-30)

Matches `@predictefy/cli` and `@predictefy/mcp` 1.0.0-beta.27 and Python `predictefy` 1.0.0b27.

### Breaking Changes

None.

### Deprecations

None.

### Added

- `client.accounts.limitless.createOrder()` accepts `feeRateBps` (0 to 1,000) for markets that
  charge a fee. If you omit it, the SDK uses the effective fee rate from your Limitless profile.
- `client.accounts.limitless.createOrder()` also accepts `yes`, `no`, `<marketId>:yes`, or
  `<marketId>:no` as `outcomeId`. The returned order contains the outcome's token ID.
- `UnifiedEvent.venueVolume` gives the venue-reported lifetime volume of the parent event, or
  `null` when the venue does not report a usable figure. It is never a sum of the event's markets.
- `LiveEligibility` adds the optional `currentTermsHash` and `defaultCaps`. Send `currentTermsHash`
  back as `termsHash` when you accept the live trading terms.
- `AgentBacktest` adds the optional `progressPct` (0 to 100) and `processedThroughTs`. Both can be
  `null`, and API responses without backtest progress omit them.
- `previewBacktest()` tests an unsaved strategy on recent history and saves nothing. It returns
  separate results for the main and held-out parts of the window. `clonePublicTemplate()` copies a
  public template into a private draft. Both need a signed-in Portal session.
- `AgentsLiveClient.haltLiveRun()` accepts `flatten: true`, which cancels resting orders and sells
  confirmed positions with real money. While it sells, the run's `status` and `live.tradingState`
  can be `flattening`.
- `sendAssistantMessage()` accepts `currentDraft` or `proposalId` to continue an unsaved draft of a
  new agent. Replies can include `suggestedPrompts` and `autoPreview`, the result of an automatic
  preview backtest.

### Fixed

- Direct Limitless orders now sign a fee rate of 0 on markets that require it. On markets that
  charge a fee, the SDK no longer falls back to 100 basis points. If you do not pass `feeRateBps`
  and your profile has no rate, the SDK throws an error before it signs the order.

## 1.0.0-beta.26 (2026-12-30)

Matches `@predictefy/cli` and `@predictefy/mcp` 1.0.0-beta.26 and Python `predictefy` 1.0.0b26.

### Breaking Changes

None.

### Deprecations

None.

### Added

- `PolymarketDirectAdapter` now accepts `signatureType: 3` for Polymarket deposit wallets on
  Polygon. Set `funder` to the deposit wallet address and sign with its owner key. The adapter
  wraps each order signature in the ERC-7739 format that deposit wallets verify.
- `client.accounts.limitless.createOrder()` and `cancelOrder()` now authenticate with Limitless
  scoped tokens (`scopedApiKey` and `scopedApiSecret`). `cancelOrder()` no longer needs a
  `privateKey`. The older `apiKey` still works when no scoped token is set.
- `client.accounts.pascal` order and cancel calls accept `recvWindowMs` (1 to 60,000), which sets
  how long Pascal accepts the signed request. The default is 60,000 ms.

### Fixed

- Direct Pascal orders and cancels no longer require a fixed 5,000 ms acceptance window. The SDK
  requests 60,000 ms by default and still accepts a shorter window from the server. If you set
  `recvWindowMs`, the SDK refuses to sign a request with any other window.
- Pascal errors now include the reason that Pascal gives, with sensitive values redacted.
- If a Pascal timeout, duplicate-request, or server error leaves the result of an order or cancel
  unclear, the SDK now throws `DirectExecutionOutcomeUnknownError` instead of reporting a
  rejection. Check the order status before you retry.

## 1.0.0-beta.25 (2026-12-29)

Matches `@predictefy/cli` and `@predictefy/mcp` 1.0.0-beta.25 and Python `predictefy` 1.0.0b25.

### Breaking Changes

None.

### Deprecations

None.

### Fixed

- `client.accounts.opinion` now treats `null` `result.list` payloads from Opinion as empty lists
  instead of failing, surfaces sanitized `errno` and `errmsg` details on rejected responses, and
  preserves non-sensitive structured `SCREAMING_SNAKE_CASE` error codes while continuing to redact
  credential-like tokens.
- `DirectEngine.allocateOrderSalt()` now keeps direct Predict.fun order salts within the positive
  32-bit integer range (1 to 2,147,483,647) required by the Predict.fun API so orders are not
  rejected, while keeping 53-bit salts on other venues.

### Changed

- Streamlined HTTP request handling, query serialization, response mapping, market filtering, and
  error formatting with full API compatibility preserved.
- Aligned the package README with the current 77 default / 87 total MCP tool surface.

## 1.0.0-beta.24 (2026-12-29)

Matches `@predictefy/cli` and `@predictefy/mcp` 1.0.0-beta.24 and Python `predictefy` 1.0.0b24.

### Breaking Changes

- `watchTrades` with `status: 'pending'` now throws `NotSupportedError` for every venue except
  Polymarket, the only venue that reports pending trades.
- `AgentKillFence` no longer includes `'redis_and_postgres'`. Its only value is `'postgres_only'`, which
  is what `killRun` and `engageKillSwitch` return in `fence`. If you built against an earlier unreleased
  version, remove comparisons with `'redis_and_postgres'`, because TypeScript now reports them as errors.
  No published version had this type.

### Deprecations

None.

### Added

- `UnifiedMarket.priceChange24h` now matches OpenAPI. This optional field gives the 24-hour
  probability change for the representative outcome, or `null` for closed markets or missing data.
- `PredictfunDirectAdapter.withMarketRouting()` checks each Predict.fun market before signing
  and routes orders to `LEGACY` or `PREDICT`. Set `nativeSigner: false` for `PREDICT` markets.
- `client.agents` adds typed methods for Trading Agent Studio (`/v1/agents/*`): templates, strategies,
  revisions, backtests, readiness checks, runs in `alerts` and `paper` modes, and the kill switch. Live
  execution is not available. Methods that need an `idempotencyKey` never generate one. Until the
  server enables these routes, calls throw `NotFoundError` (404) with the code `NOT_ENABLED`.
- `DirectEngine` enforces a per-order USD cap when the lease carries `maxPerOrderUsd` or you set that
  option. `validateSignedBatch` returns `max_per_order_exceeded`, and `DirectSession` refuses the whole
  batch before signing. Cancels are never blocked. `assertBatchWithinLease` is the throwing form.
  A late or repeated renewal reply cannot loosen a newer cap or shorten the lease. When two replies
  have the same expiry, the lower cap applies. A renewal reply with a different `leaseTag` throws
  `lease_tag_mismatch` and changes nothing.
- `ResponseMeta` types `matchQualityDegraded` as `true` or absent. It is `true` when match verdicts
  could not be loaded for some pairs, so a discrepancies page can be missing rows. Older servers omit it.
- `PmScannerCurveRow` (`PmScannerMiddleRow` and `PmScannerLowHoldRow`) types the optional `reasons`
  array, which says why a row is not a guarantee (for example,
  `guarantee_prohibited_cancellation_unmodeled`). Older servers omit it.
- Archived `fetchOrderBook` reads accept `marketId`, for an `outcomeId` that is only an index inside
  one market.
- `err.details` keeps the structured context the server sends with an error, for example `headRevision`
  on `REVISION_CONFLICT` and `issues` on `STRATEGY_INVALID`. It is undefined when there is none.
- `PlanRequiredError`, with an `upgradeHint`, for a feature your plan does not include.

### Changed

- A hosted order write (build, submit, cancel or modify) that loses its response now throws
  `ExecutionOutcomeUnknownError` (`EXECUTION_OUTCOME_UNKNOWN`) with `idempotencyKey` and `executionId`.
  Before, it threw `NETWORK_ERROR`, `INVALID_RESPONSE` or a bare `HTTP_5xx` code. The new class extends
  `NetworkError`, so an existing `instanceof NetworkError` check still matches.
- A 503 on an order write is also reported this way unless its code proves the order was refused.
  `EXEC_UNAVAILABLE` on a submit does not prove that. For a trading halt, `PlatformUnavailableError`
  now sets `code` to `TRADING_HALTED` and preserves `details.reason` and `details.since` when supplied.
- Hosted order writes reject a blank `idempotencyKey` before sending a request. When it is omitted,
  `buildOrder`, `createOrder` and `buildSignSubmit` use a string `clientOrderId` as the key.
- The order book, trade, price, and feed ticker streams now reconnect and resubscribe after a drop.
  Configure this with `reconnect`, and use `onResync` to learn about a gap. If you pass `onClose`
  without `reconnect`, you keep control of reconnecting, as before.
- Each Predictefy API and execution request now has a 30-second deadline. Change it with `timeoutMs`.
  The one automatic retry after a 429 gets a new deadline, and the wait before it is not counted. A
  timeout throws `NetworkError` with code `REQUEST_TIMEOUT` and is never retried automatically. If
  the response headers had arrived, the error keeps the HTTP status and `requestId`. A
  timed-out order write throws `ExecutionOutcomeUnknownError` instead. For single-order writes
  (`createOrder`, `cancelOrder`, `modifyOrder`), check the order before you send it again, or
  repeat the call with the same `idempotencyKey`. Do not blindly repeat cancel sweeps
  (`cancelOpenOrders`, `cancelAllOrders`, `cancelOrdersByMarket`), because they fetch open orders
  again; inspect your open orders first. The deadline does not cover history
  replay or the `watch*` streams.
- Each request sent directly to a venue now has a fixed 30-second deadline, response included, and a
  response over 32 MiB is refused. Before, a venue that stopped answering could hang the call. Your
  `venueFetch` now receives a `signal`. `timeoutMs` does not change this deadline.

### Fixed

- `watchArbitrage` no longer retries a bad key (`4001`), no credits (`4002`) or the connection cap
  (`4004`). It reports `STREAM_CLOSED` to `onError`, like the other streams. After too many failed sign-ins
  (`4008`) it now waits 60 seconds. Before, it could use up every retry inside that window.
- A Node process whose only work is `watchArbitrage` no longer exits while it waits to reconnect.
- Stream `reconnect` and `staleness` times above 2,147,483,647 ms now mean that maximum. Before, the
  timer fired at once, so a very large `heartbeatTimeoutMs` closed a healthy stream.
- With an injected `fetch` that returns Node streams, such as node-fetch, a 429 is retried or thrown as
  `RateLimitedError`. Before, it threw a raw `TypeError`.
- A list reply whose `nextCursor` is not a string now throws `NetworkError` (`INVALID_RESPONSE`), as in the
  Python SDK. Before, the cursor was dropped, so a walk could end early without an error.
- Read parameters set to `null` now count as not set, as in the Python SDK. Before, a `null` `since` and
  `until`, `stake`, `detailProfile` or native lookup field made a valid request throw, and
  `iterateMarkets` with a `null` `snapshotTTL` could lose its cursor during a long walk.
- `FetchArbitrageParams` types `venues`, which the server already accepts.
- Hosted Predict.fun orders now use a positive 32-bit integer `salt` (1 to 2,147,483,647).
  Predict.fun could reject orders with larger generated values.
- Rain now reads order IDs from six-argument `PlaceBuyOrder` and `PlaceSellOrder` events in V2
  receipts. It adds headroom to the Arbitrum gas limit and gas price and accepts market and outcome
  IDs starting with `v2:` or `v1:` without the `rain:` prefix.
- `accounts.predictfun.createOrder` now sends the built order with the spend reservation for every order
  on a PREDICT market. Before, only MARKET orders did, so the server refused every LIMIT order there.
- `accounts.predictfun.createOrder` now asks your signer only after the spend reservation is granted and
  covers the order. Before, a refused reservation left a signed order behind.
- Retrying a direct Smarkets, Myriad, Polymarket US, SX Bet or Rain `createOrder` after a lost response
  could place a second order, because the error said `retryable: true`. It now says `retryable: false`
  and tells you what to check first. A 429 refusal of the order itself is `retryable: true`.
- A 429 from Rain or your Rain RPC provider is now `retryable: true`, as on the other direct venues. The
  exception is a 429 while `createOrder` waits for its receipt, because the order is already sent.
- If Rain `createOrder` sends the order but cannot read its receipt, the error now gives the cause and
  the transaction hash to check. Before, a receipt that stalled was reported only as `HTTP 200`.
- A direct Smarkets, Myriad or Polymarket US order answered with an empty 2xx body now throws
  `NetworkError` (`INVALID_RESPONSE`) instead of a raw `TypeError`.
- Direct venue errors no longer repeat a request URL or header value that the runtime put in its own
  message. An RPC URL often contains its API key.
- Retrying `client.exec.createOrder` without an `idempotencyKey` after a lost response could place a
  second order, because the error said `retryable: true`. Order writes without your own key are no
  longer marked retryable after any failure, including 425, 429 and 503 responses. Supply an `idempotencyKey` and
  repeat the same call to resume the same order.
- `buildSignSubmit`, `cancelOrder`, `modifyOrder` and the caller-signed Kalshi and Novig cancel methods
  no longer sign and submit again when your key returns an execution that was already submitted. They
  return that execution, as `createOrder` does.
- Those cancel methods, `modifyOrder`, `cancelAllOrders`, `cancelOrdersByMarket` and `cancelOpenOrders`
  throw `INVALID_EXECUTION_BUILD` when the service answers without a valid cancel or modify execution for
  the venue you asked for. Such an answer is never signed, submitted or returned as a completed cancel.
- `cancelAllOrders`, `cancelOrdersByMarket` and `cancelOpenOrders` are no longer marked `retryable` after
  a failure once they start to cancel, even with your own `idempotencyKey`. Repeating one reads your open
  orders again, so it could cancel orders you placed since. List your open orders first.
- The caller-signed Kalshi and Novig cancel methods send your `idempotencyKey` with the submit as well
  as the build. Before, the submit used a new generated key.
- `DirectLeaseClient.reconcile` accepts the execution server's real reply. Before, it threw
  `INVALID_RESPONSE` after the server had already closed the lease.
- `DirectEngine.reconcile` keeps the lease budget reserved when the reply reports a different `epoch` or
  `leaseTag` than the held lease. `DirectLeaseClient.reconcile` accepts both as optional parameters and
  makes the same check.
- `DirectLeaseClient.acquire` and `renew` keep an optional `maxPerOrderUsd` when the server returns one,
  and reject a malformed one.
- `watchTrades` delivers only trades that match the requested `status`. With `'pending'`, you still
  receive the later confirmed or dropped update for each trade.
- `watchTrades` ignores a trade whose `status` is not one the SDK knows. Before, it was delivered
  without a status, so it looked like a confirmed trade.
- A `402` response with code `PLAN_REQUIRED` now throws `PlanRequiredError`. Before, it threw
  `InsufficientCreditsError`, which told you to buy credits although only a plan upgrade helps. A `403`
  with this code throws the same class instead of the base `PredictefyError`. Other `402` responses
  still throw `InsufficientCreditsError`.
- `err.requestId` now falls back to the `x-request-id` response header when the error body has no
  request id, for example on a proxy error page.

## 1.0.0-beta.23 (2026-12-25)

Released in lockstep with `@predictefy/cli`, `@predictefy/mcp` and `predictefy` 1.0.0b23.

### Breaking Changes

- `KalshiDirectAdapter` now sends orders and cancels to Kalshi's event book by default. Kalshi removed
  the older endpoints, which return `410 Gone`, so the previous default could not place an order. If
  you call `parseOrder` or `parseCancel` yourself, the default now reads the event-book reply. Pass
  `orderApi: 'legacy'` to keep the older format for a compatible endpoint of your own.

### Deprecations

None.

### Fixed

- `LimitlessDirectAdapter` and `OpinionDirectAdapter` now read the venue's order and cancel replies
  correctly. Before, `parseOrder` threw for an accepted order although it was live, so you had no order
  ID to cancel it. Pass the venue order ID as the second argument to `parseCancel`.
- `SxbetDirectAdapter.parseOrder` now reads SX Bet order replies correctly. Before, it threw for every
  accepted order, because it did not know the venue's `SUBMITTED` status and `blendedOdds` price.
- `SxbetDirectAdapter.parseCancel` now throws when SX Bet reports a cancel as unconfirmed, because that
  cancel can still go through. Before, it returned `false`, as if the order was certainly still open.
- `HyperliquidDirectAdapter.parseOrder` and `PredictfunDirectAdapter.parseOrder` now report a clear
  venue refusal as `accepted: false`, for example when Predict.fun refuses an order because your
  balance is too low. Before, they could throw, as if the outcome was unknown, so a limit held for the
  order stayed reserved.
- `LimitlessDirectAdapter.parseOrder` now reports the better price when Limitless fills your order below
  your buy limit or above your sell limit. Before, a very small fill could show your limit price instead.
- The Smarkets account client refuses redirects, so your login never reaches another host. It also signs
  in again after Smarkets ends a session.
- Stream watchers accept a venue or feed name in any letter case. Before, `Polymarket` delivered nothing.
- `client.account.fetchSnapshot` returns `totalCount: null` when a venue has more pages. Before, it
  returned the size of the first page.
- A response cut off by the network is now `NETWORK_ERROR` instead of `INVALID_RESPONSE`. It is
  retryable for reads only.

### Added

- `GeminiDirectAdapter` and `venueCredentials.gemini` accept `nonceMode`, so both types of Gemini API key
  now work. Pass `'timestamp'` for a key with a time-based nonce. The default stays `'incremental'`.

## 1.0.0-beta.22 (2026-12-24)

Released in lockstep with `@predictefy/cli`, `@predictefy/mcp` and `predictefy` 1.0.0b22.

### Breaking Changes

None.

### Deprecations

None.

### Changed

- `client.exec` now works by default on the hosted API: an omitted `execBaseUrl` uses the hosted
  execution service instead of throwing `EXEC_BASE_URL_REQUIRED`. Venue-direct `client.accounts`
  trading that builds orders through Predictefy uses the same default. A custom `baseUrl` still
  gets no default. Pass `execBaseUrl` as `null` to keep execution off.
- `buildOrder`, `precheckOrder`, and `createOrder` accept your own named order interfaces without a
  cast. The shared fields are exported as `ExecOrderInput`.
- Venue-direct Kalshi account reads now use Kalshi's dedicated read hosts. Orders and cancels stay on
  the trading hosts, and a custom `baseUrl` still serves both. `KalshiAccountClient` accepts an
  optional `readBaseUrl`.
- Kalshi write errors now include the venue's detail text, such as `post only cross`. Your
  credentials and signed request headers are removed from that text.
- The README and method comments now state which keys work. `client.exec.execListVenues()` and every
  paper trading method accept a `read` or `trade` key. Paper trading needs a personal key, and real
  orders still need `trade`.
- `validateOrderBatch` accepts an optional `venue` and returns `bad_side` for a malformed `side`, or
  for a missing one on Kalshi. A sell without a `venue` counts the larger of `price` and `1 - price`.

### Fixed

- `validateOrderBatch` with `venue: 'kalshi'` and `DirectEngine.validateSignedBatch` on a Kalshi lease now
  count a sell at `size * (1 - price)`, the collateral it can lock. Before, selling 1,000 YES at $0.01
  used $10 of a budget instead of $990.

### Added

- `client.paper` groups the paper trading methods under short names, such as `client.paper.place`.
  You still supply the idempotency key.
- `client.bet.prepare` previews a real-money order. It never signs or submits, and a successful
  preview does not guarantee that the venue will accept the order.
- `client.auth.scopes()` returns the permissions on the calling API key.
- `ExecVenueCapability` now includes `requirements`: the credentials, funding, and onboarding each
  venue needs.
- Kalshi request signing now accepts Ed25519 private keys, Kalshi's default for new API keys, as well
  as RSA keys. This covers `client.accounts.kalshi` and `KalshiDirectAdapter`. The key type
  is detected from the PEM, and any other key type is refused. Earlier releases need an RSA key.

## 1.0.0-beta.21 (2026-12-23)

Released in lockstep with `@predictefy/cli`, `@predictefy/mcp` and `predictefy` 1.0.0b21.

### Breaking Changes

- `buildApprovalTx` now throws `ValidationError` when `marketSpender` is not a verified exchange
  for the venue. On fixed-spender venues such as `polymarket` and `limitless`, any address other
  than the venue's own spender now fails. On `predictfun`, only the four verified BNB Chain
  exchanges are accepted, and the one you pass is the one approved. Before, `marketSpender` was
  ignored on these venues and the default spender was approved. Omitting it still approves the
  default spender.
- List methods now throw `NetworkError` (`INVALID_RESPONSE`) when a response has a missing or
  non-array `data`, or a `page` or `meta` that is not an object. Paper trading lists and historical
  book events also reject a cursor that is not a string. Before, malformed responses were passed
  through.

### Deprecations

None.

### Added

- Direct execution adapters for nine venues (`PolymarketDirectAdapter`,
  `KalshiDirectAdapter`, `PolymarketUsDirectAdapter`, `GeminiDirectAdapter`, `SxbetDirectAdapter`,
  `HyperliquidDirectAdapter`, `LimitlessDirectAdapter`, `OpinionDirectAdapter`, and
  `PredictfunDirectAdapter`), all exported from `@predictefy/sdk`. They
  sign locally, with an optional native signer, and accept only HTTPS origins except on loopback
  hosts.
- `MarketSpecCache` verifies Ed25519-signed market specs and rejects expired or invalid ones. It can
  use an optional native verifier.
- `DropCopyBatcher` reports your direct orders and fills to Predictefy in the background.
- `buildApprovalTx` results for Polymarket now carry a non-enumerable `warning`
  (`POLYMARKET_NEX_FINITE_APPROVAL_WARNING`), because Polymarket rejects finite pUSD approvals from
  2026-12-29 15:00 UTC.
- Funding steps from `buildFundingSteps` now carry an optional `skipIfMaxApproved` field. It is
  `true` only on finite Polymarket pUSD approvals. Skip such a step when the wallet's allowance for that
  spender is already `uint256.max`, because signing it would replace the max approval.

### Fixed

- Detection of Polymarket's unlimited pUSD approval refusal now reads `error_message` fields and
  prefixed messages, and ignores negated statements.
- Kalshi batch items that return `order_in_progress` now have status `unknown` instead of
  `rejected`, because the original order is still pending. A single order refused with HTTP 409 for
  the same reason now throws an error with code `order_in_progress`.
- The direct transport now compiles from source against older `@types/node` releases.
- README corrects plan names, cancel support, and the Direct execution adapter table.

## 1.0.0-beta.20 (2026-12-19)

Released in lockstep with `@predictefy/cli`, `@predictefy/mcp` and `predictefy` 1.0.0b20.

### Breaking Changes

None.

### Deprecations

None.

### Added

- README documents agent skill installation with `npx skills add docs.predictefy.com` and links the
  three new guides: real-time Polymarket data, Polymarket and Kalshi history, and the MCP server
  for Polymarket and Kalshi.

### Fixed

- A request body holding `NaN`, `Infinity` or an invalid `Date` now fails with `ValidationError`
  code `INVALID_BODY_PARAM` before anything is sent. Before, it was sent as `null`, which could
  silently drop a price, size or bound.
- `serveConditional` now rejects a `pollMs` or `maxPages` it cannot honour with
  `INVALID_POLL_OPTION`. Before, a `NaN` or zero `pollMs` polled without pause, and a `NaN` or
  zero `maxPages` never polled, so no trigger fired.
- `historyReplay` pages over 64 MiB and Polymarket bridge withdrawal responses over 256 KiB now
  fail with `NetworkError` code `RESPONSE_TOO_LARGE` instead of being buffered without limit.

## 1.0.0-beta.19 (2026-12-16)

Released in lockstep with `@predictefy/cli`, `@predictefy/mcp` and `predictefy` 1.0.0b19.

### Breaking Changes

None.

### Deprecations

None.

### Changed

- No public API changes. Version aligned with `@predictefy/mcp` 1.0.0-beta.19, which adds
  read-only mode, MCP Registry discovery, and a Claude Code plugin bundle.

## 1.0.0-beta.18 (2026-12-15)

Released in lockstep with `@predictefy/cli`, `@predictefy/mcp` and `predictefy` 1.0.0b18.

### Breaking Changes

- `buildApprovalTx` on Polymarket throws `PolymarketMaxPusdApprovalRequiredError` for an unlimited
  (max) amount instead of building the transaction. Finite approvals build as before (#6033).
- `cancelOrdersByMarket` throws `INVALID_MARKET_ID` before any request when `marketId` is missing
  or blank. Batch-cancel idempotency keys now hash the venue, the market scope and the complete
  ordered execution id list, so batches `[A]` and `[A, B]` no longer share a key (#5967).
- `fetchOpenOrders` for Polymarket throws `POLYMARKET_OPEN_ORDERS_ASSET_REQUIRES_MARKET` when
  `assetId` is given without `marketId`, because Polymarket rejects that filter from 2026-12-14
  (#5940).

### Deprecations

None.

### Added

- Polymarket max-pUSD approval detection (NEX cutover, #6033). A rejected direct order that asks for
  an unlimited pUSD approval now throws `PolymarketMaxPusdApprovalRequiredError` with an explicit
  wallet prompt. The prompt names only spenders the SDK verified from the order's own exchange. It
  extends the new `WalletApprovalRequiredError`. Finite approvals are never widened. The detector,
  prompt builder and contract addresses are exported from the funding module
  (`detectPolymarketMaxPusdApprovalRequirement`, `buildPolymarketMaxPusdApprovalPrompt`,
  `isPolymarketMaxPusdAmountRequest`, `polymarketApprovalSpenders`,
  `POLYMARKET_APPROVAL_CONTRACTS`).
- Polymarket SELL approval helpers (#6046). SELL orders spend outcome tokens, so they need an
  ERC-1155 operator approval. `readPolymarketSellCtfApproval` and `evaluatePolymarketSellCtfApproval`
  report readiness through a read-only `eth_call`, and a SELL rejection that names the missing
  approval throws `PolymarketCtfApprovalRequiredError`. Nothing here builds, signs or sends an
  approval.
- `ExecCancelOrdersByMarketParams`: `cancelOrdersByMarket` now requires a non-blank `marketId`
  (#5967).

### Changed

- HTTP 425 Too Early now maps to a retryable error with a maintenance-window message, for hosted
  API answers and for direct Polymarket CLOB calls. A 425 body that shows placement or fill
  evidence is not retryable: reconcile first (#6131).
- `ArbitrageLegReason` adds `below_min_order_value` (#5951).
- On Node 20 and 22, the `watch*` stream helpers now use the optional `ws` dependency when it is
  installed, so the hosted stream compresses frames with `permessage-deflate`. Node 22's built-in
  `WebSocket` does not offer compression, so a `watchArbitrage` caller downloaded about 180 MB of
  JSON instead of about 10 to 15 MB. Node 24+, browsers and edge runtimes keep
  `globalThis.WebSocket`, and bundlers never pull in `ws`. An explicit `options.webSocket` still
  wins.

## 1.0.0-beta.17 (2026-12-11)

### Changed

- No client API changes. This is the first release published from GitHub Actions through npm and
  PyPI Trusted Publishing (OIDC), in lockstep with `@predictefy/cli`, `@predictefy/mcp` and
  `predictefy` 1.0.0b16 (#5739).

### Fixed

These hosted API fixes need no client code change:

- An acknowledged `watchArbitrage` subscription now stays open through a publisher gap and gets
  its initial list from the next frame. Before, it ended with `NOT_SUPPORTED` after about 35
  seconds (#5734).
- `fetchPmScannerBestOdds` fills the row cap with selections quoted on more venues first, then
  takes turns across fixtures. Before, the first few fixtures by id could fill the whole page
  (#5744).
- `router.fetchMatchedMarkets` returns the same pairs with lower latency (#5740).
- PRED markets with a fixture now state `closeDate` from the fixture kickoff time (#5747).
- Opinion markets without two distinct, non-blank YES and NO token ids are no longer listed as
  open markets with zero outcomes (#5731).

## 1.0.0-beta.16 (2026-12-11)

### Added

- PM Scanner Phase 3 client methods: `fetchPmScannerNegRisk`, `fetchPmScannerLogical`,
  `fetchPmScannerOpposingBids` and `evaluatePmScannerFuturesHedge`. The package exports their
  param, row, request and result types, plus `isPmScannerPhase3Row` and
  `isPmScannerFuturesHedgeResult`. A row labeled `arbitrage` without every live gate, or a
  `lockedProfitUsd` without its gates, is rejected as `INVALID_RESPONSE` (#5645).
- `SportsCompetitionsParams` and `SportsTeamsParams` take an optional `limit`, an integer 1..200.
  The SDK rejects a value outside that range with `VALIDATION_ERROR` before any request (#5653).

## 1.0.0-beta.15 (2026-12-08)

### Added

- PM Scanner client methods for all six `/v1/pm-scanner/*` feeds: `fetchPmScannerArbitrage`,
  `fetchPmScannerMiddles`, `fetchPmScannerPlusEv`, `fetchPmScannerLowHold`,
  `fetchPmScannerBestOdds` and `fetchPmScannerLineMovements`. The package exports their param,
  row and page types, and a strict body classifier that treats a malformed page as invalid instead
  of returning it as data (#5406).
- Gemini Prediction Markets terms helpers: `fetchTerms`, `fetchTermsStatus` and `acceptTerms`, with
  strict response parsing (#5462).
- Gemini Prediction Markets `stop-limit` orders with a `stopPrice` trigger, batch create and batch
  cancel of 1 to 20 entries, and plain decimal price strings (#5470).

## 1.0.0-beta.14 (2026-12-06)

### Added

- Polymarket accepts `signatureType: 3` (`POLY_1271`, ERC-7739 Deposit Wallet) (#5149).
- `signSxbetV3Order` is available from the package root for callers signing SX Bet V3 orders.

### Fixed

- The Polymarket direct signer accepts server-built FAK and FOK orders with zero expiration.
  Post-only orders still require GTC or GTD.
- `signClobOrder` signs the Kernel typed data for XO smart accounts and returns the required
  ZeroDev validator envelope. A 16-lane SDK-to-server round-trip CI guard covers both fixes
  (#5158).
- `venue-accounts` rejects blank strings in its `finiteNumber` helper instead of reading them as
  zero (#5161).

## 1.0.0-beta.13 (2026-12-05)

### Added

- Kalshi caller-signed trading. `signKalshiCallerRequest` signs the exact Kalshi request with a
  WebCrypto key the caller holds, and non-extractable keys work. The client adds
  `exec.callerAuthRequest`, `exec.submitKalshiCallerSigned`, `exec.refreshKalshiCallerSigned` and
  `exec.cancelKalshiCallerSigned`. The private key never leaves the caller, and the hosted API
  forwards the signed headers unchanged.
- Novig V3 caller-signed trading. `signNovigCallerRequest` signs the documented six-line
  `NOVIG-V3` string with a browser-held WebCrypto Ed25519 or P-256 key, including the exact
  `sha256(raw_body)` line and the DER encoding Novig requires for P-256. Non-extractable keys work.
  It is exported from the package root and from
  `@predictefy/sdk/venue-accounts/novig-caller-signed`. The client adds
  `exec.submitNovigCallerSigned`, `exec.refreshNovigCallerSigned`,
  `exec.cancelNovigCallerSigned` and `exec.cancelNovigBatchCallerSigned`. The private key never
  leaves the caller, and the submit request carries the same raw `bodyString` the hosted API
  returned, so the API can refuse any byte drift before the venue call.
- `ExecCallerAuthRequest` carries optional `canonicalQuery` and `bodySha256` for venues that sign
  the query line and the raw body (Novig V3).
- New order options on the hosted build path. Each one works only where the hosted API has
  enabled it, and `execListVenues()` lists what each venue accepts. Elsewhere the server refuses
  the new field exactly as before.
  - Polymarket: `postOnly` for GTC and GTD limit orders, FAK and FOK market orders whose `price` is
    the worst acceptable price, `amount` to size a market buy in USD, and deposit-wallet
    `signatureType: 3`.
  - Limitless: `orderType: 'FAK'` and `postOnly`.
  - Gemini: `timeInForce`, post-only `makerOrCancel`, and stop-limit orders
    (`orderType: 'stop-limit'` with `stopPrice`).
  - Opinion: `accounts.opinion.createOrder` accepts `orderType: 'MARKET'` and `postOnly` on limit
    orders.
  - Predict.fun: `strategy: 'MARKET'` with `slippageBps`, `value` to size a buy by spend,
    `isFillOrKill`, and `isPostOnly` on limit orders.
  - Hyperliquid scale orders: `orders` carries 2 to 20 legs for one asset, signed once as one
    action. Responses carry `groupId`, `groupIndex`, `groupNotionalUsd` and `executions`, and a dry
    run returns `ExecDryRunGroupBuild`.
- Batch cancels. `exec.buildBatchCancel` builds one cancel for 1 to 20 of your own executions.
  `exec.cancelOrdersByMarket` and `exec.cancelOpenOrders` page through your open orders and cancel
  them in batches of at most 20, and a venue without batch cancel answers 501.
  `exec.cancelAllOrders` cancels every live Limitless order Predictefy tracks for you in one
  market. These helpers never touch orders placed outside Predictefy.
- `ExecOrderStatus` adds `partly_filled`: the venue reported a partial fill and the rest of the
  order is still open.
- Executions, fills and the order list filter carry `endUserRef`, so a platform account can
  attribute orders to its own end users. The field appears only where the hosted API has platform
  accounts enabled.
- `execListVenues()` rows carry `orderTypes`: the order-type tokens, time-in-force tokens and
  flag controls (`postOnly`, `reduceOnly`, Gemini's `makerOrCancel`, and Polymarket's
  `signatureTypes`) that the server accepts on the build path for that venue. It follows the same
  settings and validation as the build route, so an option that is not enabled is never listed.
  Predict.fun also reports `clientEchoed` capabilities for SDK echoes, including `MARKET`,
  `isPostOnly` and `isFillOrKill`. Plain builds report `MARKET`, `isPostOnly` and `isFillOrKill`
  only while Predict.fun market orders are enabled on the hosted API. The field is additive; every
  existing row field is unchanged.
- `execListVenues()` rows carry `readiness`: whether the server can build an order for that venue
  right now (`buildable`), with a short customer-facing `reason` when a runtime precondition failed.
  It is derived from the same fail-closed checks the build runs, so a `buildable: false` row means
  every order build for that venue is refused right now. The reasons are
  `contract_check_unavailable`, `contracts_changed` and `no_verified_markets`. The field is
  additive; every existing row field is unchanged.
- Market rewards. Markets carry an optional `rewards` object (`MarketRewards`, with
  `RewardProgram`, `RewardAmount`, `RewardPeriod`, `RewardConstraint` and `RewardProgramType`), and
  market list reads accept `incentives`: `'any'` or a list of program types.
- Matched pairs for two-team game winners. `selectedOutcomeIdA` and `selectedOutcomeIdB` name the
  compared team outcomes, and `tieDisclosure` (`TieDisclosure`) says when the venues settle a tie,
  a draw or a no contest differently. `servingClass` adds `'exact'`.
- Pair rows carry optional `listed` and `listMark`. `listMark` is `'proven'` when the two markets'
  rules were checked to match, or `'scored'` when the pair is listed on its match score.
- Sports pairs carry an optional `disruptionDisclosure` when venues settle a postponement or a
  cancellation differently. The exported types are `DisruptionDisclosure`,
  `VenueDisruptionDisclosure`, `DisruptionSettlementClause` and `WinThresholdCancellationClause`,
  and `code` is `disruption_terms_differ` or `disruption_payout_risk`.
- Arbitrage rows carry optional `liquidityUsd`: the dollar amount available on every side at each
  side's best ask, before fees. Each leg carries optional `bestAsk` and `sizeAtPrice`.
- Markets carry optional `dollarVolume24h` and `dollarVolume24hBasis` (`exact`, `estimated` or
  `unknown`). Market groups add the `partial` basis, `dollarVolume24hKnownMembers` and
  `dollarVolume24hTotalMembers`.
- Market `metadata.nativeOutcomeId` is the venue's own outcome id where the venue states one, such
  as the Predict.fun token id or the Hyperliquid asset id. It does not authorize execution.
- Catalog provenance `source` adds `'overlay-stale'`: a Kalshi price from an older live
  observation that is still newer than the catalog row.
- `fetchMarket` can return `meta.shortWindow` (`ShortWindowResponseMeta`) when the answer came
  from a direct venue read: a market not yet in the catalog, or a fresh price for an open market
  that closes within the hour.
- Events can carry optional `newestAt` and `newestAtSource`: the stored time that the `newest`
  sort ranks on, and the fact it came from.
- `fetchVenueMetrics()` accepts `from`, `to` and `metric` for a daily history: one row per venue per
  UTC day over at most 366 days, with `reason: 'no_stored_value'` on a day that stored nothing. The
  response type carries the matching optional `from`, `to` and `series` fields.
- `SparklineMeta` carries optional `cacheHits`: the number of requested items answered from a
  short-lived per-item series cache. A cached series can trail the stored series by at most 60
  seconds.
- The `SettlementDisclaimer` type is exported, and every pair-shaped response type carries it as an
  optional `settlementDisclaimer`: matches, matched market pairs, price comparisons, hedge
  candidates, matched-cluster edges, discrepancies, discrepancy history, qualification and
  arbitrage rows, including streamed rows. It names the venues whose settlement rules were not
  compared and states the assumption.
- `includeUnpricedPairs` on `fetchMatchedMarkets` and `fetchMatchedPrices` opts into pairs with
  missing prices. The three price fields become `number | null` when enabled; existing calls keep
  numeric types. When either price is null, the two markets are listed in market ID order, not by
  price.
- Volume reporting covers every venue-direct account client. Placed and cancelled orders are
  reported on all of them, and the account facade reports owner fills. Reporting still never
  changes a request or result and stays inactive until the service enables intake.

### Changed

- `SportsDisclosureClassKey` lists all eight API enum members. `SportsSoccerDisclosureClassKey`
  keeps indexing across the six soccer cells, classes and pair marks. American football disclosure
  and launch row types stay separate, and runtime responses are unchanged.
- Type break: `accounts.opinion.createOrder` no longer accepts `expiresAt`. Opinion sets order expiry
  itself (30 days from creation) and its builder exposes no expiry input, so supplying the field now
  raises a typed `VALIDATION_ERROR` before any hosted build. `OpinionDirectCreateOrderParams` no
  longer declares the field, and the hosted plain build applies the documented 30-day expiry. Legacy
  echoed SDK artifacts are unchanged.
- Deprecated diagnostics that the API no longer fills. Every `reasoning` field is always `null`.
  `ResolutionEquivalenceCheck.basis` is always `null` and `model` is no longer returned. Movers
  coverage `reason` is always `null` and `failedChunks` is always `0`, so use `partial` and
  `omitted`. `includeHeld` on discrepancy reads is ignored.
- Pair difference text can use fixed public sentences. Hidden results then carry empty
  deductions.
- A Polymarket row's `asOf` is the price observation time: the later of the snapshot and the
  verified catalog observation, never later than now.
- `filterMarkets` and `filterEvents` prepare the criteria once per call, so large lists filter
  faster. Results are unchanged except for the date fix below.
- Opinion and Predict.fun cache up to 1,000 market token mappings each. Set
  `maxMarketTokenMappings` on either account client to change the limit.
- Polymarket caches up to 256 CLOB credential sets. Set `credentialCacheMaxEntries` to change
  the limit.
- Polymarket US and Myriad limit their order caches to 4,096 and 1,000 orders respectively.
  Set `maxCachedOrders` to change the limit. Both clients reload evicted orders for cancellation.
  Myriad also caps its market decimal cache at 1,000 entries, configurable with `maxMarketDecimals`.
- ProphetX request pacing evicts expired buckets first and then the least recently used idle
  bucket. `maxBuckets` defaults to 4,096. Queued requests keep their buckets until they finish.

### Fixed

- `createOrder` accepts server-built Polymarket, Opinion and Predict.fun orders when the EIP-712
  types or message arrive with their object keys in a different order. Field array order and
  exact values are still enforced.
- `watchArbitrage` accepts retained snapshots after a reconnect, even when their sequence repeats
  or drops. After a sequence gap, the SDK ignores deltas until it applies a complete snapshot.
- `exec.cancelAllOrders` also cancels Limitless orders in `partly_filled` status, which still have
  an open remainder.
- Venue-direct account clients surface the venue's own error message, with credentials removed and
  the length bounded. An HTML error page is no longer used as the message.
- `filterMarkets` and `filterEvents` no longer match a market or event whose resolution date
  cannot be parsed (for example `"TBD"`) against a date bound.
- Polymarket neg-risk funding plans include the pUSD approval for the Neg Risk Adapter as a fourth
  step, `approve_pusd_to_neg_risk_adapter`.
- Volume reporting uses the `gemini-titan` venue id for Gemini orders, reports the confirmed order
  price, and reports the share quantity of an Opinion market sell.
- Rate-limit retries accept whole seconds or a valid HTTP date in `Retry-After`. Invalid values
  use the default one-second wait.
- ProphetX limits each pacing wait to one interval when the clock moves backward.
- Polymarket, Opinion and Pascal order timestamps outside UTC years 0001 through 9999 become
  `null`. Polymarket checks calendar dates and requires a timezone on date-time strings. Pascal
  uses the client timestamp when the venue creation timestamp is blank.
- Myriad matches cached order hashes regardless of case and returns the same market and outcome
  IDs for cached and reloaded cancellations. Confirmed cancellations drop the cached order.
- Rain returns `VENUE_INVALID_RESPONSE` when a successful venue response contains malformed JSON.
  Rain and SX Bet release unused HTTP error bodies without delaying the error.
- SX Bet mass cancellation handles large batches of canceled orders without throwing.

### Security

- SDK API requests, history replay, venue-direct HTTP requests and bridge withdrawals reject HTTP
  redirects. API requests and history replay treat recognized redirect refusals as non-retryable.
- Myriad verifies that a reloaded order payload matches the requested order hash before
  canceling it.

## 1.0.0-beta.12 (2026-11-09)

### Added

- Volume reporting: `client.volumeReporter` sends trading observations in the background through a
  bounded queue, with bounded retries, delivery counters, flush and exit cleanup. It never changes
  an order request or result, never blocks the caller and never throws. Reporting stays inactive
  until the service enables intake.
- Placed-order reporting for venue-direct Polymarket and Kalshi orders: after the venue accepts an
  order, the SDK reports the venue order id, submitted quantity, limit price or market marker, side
  and order type. Rejected orders and failed requests report nothing.
- `fetchSportsLaunches()` reads the static launch answer: one row per sport with `launchStatus`
  (`launched` or `preview`), the launch record (venues, per-venue `venueJoins`, venue count and
  available pairs at the launch snapshot) and the soccer settlement disclosure. Sports answers also
  carry `launchStatus`.
- `fetchMovers()` ranks open markets as gainers or losers from one captured publication, with a
  freshness label and per-window coverage. A bounded partial list is served with `partial: true`
  and its coverage counts instead of a 503.
- Catalog controls added since beta.11: `volume24hMax`, `liquidityMax`, `searchMatch`, `undated`,
  an ordered `ids` batch, `updatedAfter` with the `updatedAt` sort, the `totalVolume` event sort
  and `marketsLimit`. Events carry `venueVolume24h`, `marketCount` and `marketsTruncated`.
- Event search profiles: the `searchProfile: 'event-keyword-full-v1'` and
  `topicProfile: 'event-native-topic-v1'` options, plus `topic`, `topicCorpus`, `searchCorpus`,
  `topicMatch` and the event aggregate markers.
- `meta.searchFallback` marks a semantic or hybrid search answered with lexical results, with the
  requested mode, `servedMode` and reason (`timeout` or `index_unavailable`). Cursor pages retain
  the marker and the original reason.
- `fetchTrades()` returns `TradePage`: archive pages type `meta.coverage` as `{ from, to } | null`
  and report `coverageStatus` (`complete`, `none` or `unavailable`).
- Market and event records carry the venue's `createdAt` and `expectedResolutionDate`. Outcomes
  carry optional `displayLabel` and `displayShortLabel`; Kalshi records keep `yesSubTitle` and
  `noSubTitle` in `sourceMetadata`.
- Polymarket native catalog reads: `detailProfile: 'polymarket-native-catalog-v1'`,
  `nativeLookup`, `catalogObservation`, token provenance and same-fill trade display metadata.
- Matched pairs and discrepancy legs carry `priceBasis`; admitted partial-cluster pairs carry
  `servingClass`. Match results carry `quoteState` and `priceGapFlag`.
- Cluster views: `status` (open, closed or all), the `volume` sort, `includeRawMatches`, and
  `volume24hUsd`, `closedAt` and `createdAt` on each market cluster.
- `billing.claimCheckout({ sessionId })` attaches a plan bought before signing in, with typed
  refusal codes.
- The pure filter predicate is exported: `filterMarkets`, `filterEvents`, `parseMarketCriteria`,
  `parseEventCriteria` and `FilterCriteriaError`.
- Assessment legs carry `asOf`, `bookSource` and `live`, and each arbitrage row carries
  `assessedAt`.
- Close-date bounds are echoed in `meta.closeAfter` and `meta.closeBefore`.

### Changed

- `iterateArbitrage` requests 500-row pages by default (100 with a `stake`) and keeps an explicit
  `limit`.
- Configured Opinion and Predict.fun owner snapshots build locally and report hosted-only
  resources as `not_supported`; configured public-wallet Opinion snapshots use the hosted API.
- Bounded pages require matching `meta.closeAfter` and `meta.closeBefore` echoes. A missing or
  mismatched echo raises `CLOSE_BOUNDS_IGNORED`, including on an empty page.
- `PriceBasis` gains `book_mid` for Opinion midpoint prices.
- Type break: `matchQuality` is required on matched pairs, comparisons, discrepancy rows and
  cluster edges. Hand-built objects must add the key.

### Fixed

- `createOrder` accepts server-built Polymarket, Opinion, and Predict.fun orders after PostgreSQL
  reorders EIP-712 object keys. Field array order and exact values are still enforced.
- `watchArbitrage` accepts retained snapshots after reconnect even when their sequence repeats or drops.
- An Opinion public-wallet snapshot no longer throws `VALIDATION_ERROR`; it returns the hosted
  public balances, positions and fills.
- Public-address reads of owner-authenticated Polymarket and Limitless resources use the hosted
  API and answer `ACCOUNTS_UNSUPPORTED` where no local read exists.
- Polymarket reads use the Data API v2 endpoints after the v1 retirement.
- Archived trade pages answer without waiting for all-time coverage.

## 1.0.0-beta.11 (2026-10-06)

### Added

- `fetchFixturePriceHistory` returns typed recorded prices, main-line movement, kickoff closing state
  and metadata; access requires the sports and history switches.
- `router.fetchArbitrage` and `router.iterateArbitrage` accept USD `stake` with local cents/limit
  validation and typed allocations; access requires the stake switch.
- Outcomes gain optional `image`, and `UnifiedSeries.image` documents venue series art.
- `fetchMarketMatches` and `fetchMatchedMarkets` take `pairVenues` (a string or a list): only pairs
  whose both legs are on the listed venues, at least two venues, browse only.
- `page.meta.pairVenues` (typed on `ResponseMeta`) lists the venues the server applied to a matched-pair
  page; a missing echo means the filter was not applied.
- `fetchMarkets`, `fetchEvents` and their paginated helpers take `closeAfter` and `closeBefore`:
  exclusive close-date bounds as epoch milliseconds, `YYYY-MM-DD` or RFC 3339 (a `Date` is sent as ISO).
  A market or event with no close date drops out when either bound is set; for events, the bounds filter
  member markets before grouping. A page from a server that ignored the bounds is refused with
  `PredictefyError` code `CLOSE_BOUNDS_IGNORED` (a returned market, or an event member, with no
  `resolutionDate` or one outside the window).
- Markets and events carry `volume24hUsd`, `volume24hUnit`, `volume24hAsOf` and `priceChangeAsOf`:
  the 24-hour volume in USD where the venue reports dollars (null otherwise), the native unit of
  `volume24h`, and the time each figure was computed. Derived-venue volume and its USD and as-of fields
  can lag on the live path until the next full resync.

### Fixed

- GET transport failures retry twice and name the underlying cause; writes, aborts, response timeouts
  and the history-replay stream are not retried automatically.

### Changed

- Type break: `imageResolved` and `imageSource` are required (null until resolved) on `UnifiedMarket` and
  `DiscrepancyLegMarket`; hand-built objects (fixtures, mocks, adapters) must add both keys.
- A `pairVenues` entry the deployment does not serve now answers 400 naming it, instead of an empty or
  narrowed page; an accepted filter is echoed as `meta.pairVenues`.
- Hosted data API can gzip with `Accept-Encoding: gzip` when enabled; SDK decoding is automatic.
  Page responses are otherwise unchanged.

### Docs

- Image source comments clarify resolution lag; expanded discrepancy legs have one optional key,
  `volume24hSource`, with typed fixtures covering the resolved picture pair.

## 1.0.0-beta.10 — 2026-09-29

Sports is live from 2026-09-29. The `ROUTE_NOT_FOUND` handling stays for deployments with it
switched off; the sports method docs and README now say so instead of describing a dark launch.

### Added

- Sports reads: `fetchSportsFacets`, `fetchSportsScreen`, `fetchSportsCompetitions`,
  `fetchSportsTeams`, `fetchSportsFixtures`, `fetchSportsFixture`, and `compareFixturePrices`,
  with typed wire shapes and attached `meta`. Paged lists keep `page` verbatim and omit
  `nextCursor` on the last page. Routes launch dark: `NotFoundError` code `ROUTE_NOT_FOUND`
  passes through without retrying or caching darkness; the call is not charged. This is a
  price comparison using Predictefy's own fair and edge definitions; no server change.
- `exec.fetchPositions` and `exec.fetchBalance` accept optional `credentials`: caller-owned venue
  credentials sent once in a POST body, never stored; omitting them keeps the GET read.
- `exec.refreshOrderStatus` accepts transient PRED (`owner`, optional `signer`, `accessToken`) and
  SX Bet (`apiKey`) credentials, and `ExecutionDTO.observation` carries what the refresh observed
  at the venue, including why a status stayed unchanged.
- `billing.subscribe({ planId, interval: 'year' })` charges the plan's annual price (12 × monthly)
  and grants twelve months of credits up-front once the annual invoice is paid; `interval` defaults
  to `'month'`.
- Sends a User-Agent of the form `predictefy-<name>/<version>`.

### Docs

- README: of Pascal, XO Market and PRED, Pascal alone now has a hosted account path: public
  balances, positions, open orders and fills by Solana owner address.

## 1.0.0-beta.9 — 2026-09-18

### Added

- `fetchDiscrepancyHistory(params)` — the persisted trail behind the live discrepancy list
  (`GET /v1/discrepancies/history`), newest first. OFFSET-paged rather than cursor-paged, so it is
  walked with `page.hasMore` and a growing `offset`; the window defaults to the last 24 hours,
  `clusterId` narrows it to one cluster, and a span over 90 days is refused rather than clamped —
  the refusal arrives as a typed `ValidationError`.
- `fetchBookEvents(params)` — the order-book capture tape underneath a snapshot series
  (`GET /v1/history/books/events`), including the `gap` rows that record a capture discontinuity
  instead of papering over it. `since` and `until` are both required. The route names its cursor
  `meta.cursor`, which is lifted onto `nextCursor` so the page reads like every other paged verb.
- `fetchUsage(params)` — the calling account's credit balance, period totals and one page of its
  credit ledger (`GET /v1/usage`). Only the ledger is paged, so the route's page hints are lifted
  onto the snapshot as `hasMore` and `nextCursor` rather than wrapping it in a second envelope.
- `ArbitrageLeg.selection` — the real-world outcome a leg buys (`'home'`, `'away'`, `'over'`,
  `'under'` today), available only for a sports cluster carrying an outcome-level mapping and absent
  on every other row. Typed `string`, not a union, because the catalog vocabulary grows by INSERT.
  It names what the leg buys, never whether it may be traded, and never affects gating; the server
  side is off by default.

### Docs

- README gains a "Paper trading" section and a "Conditional orders (TP/SL)" section
  whose examples are copied byte-for-byte from the public guides, plus a Surface list that
  finally names the whole client: the six conditional verbs, the seven streaming `watch*` helpers,
  the nine-method paper family, and eight platform reads the list had never mentioned.
- Source comments no longer describe paper trading or conditional orders as an
  off-by-default beta: both have been live by plan since 2026-09-11, so `403 PLAN_REQUIRED` is the plan refusal
  and `404 ROUTE_NOT_FOUND` now means the service switch alone.

## 1.0.0-beta.8 — 2026-09-16

### Added

- `watchTrades({ status })` on Polymarket: `'confirmed'` (default) keeps today's tape, `'pending'`
  follows public-mempool fills through `pending` → `confirmed` / `dropped`, and `'all'` adds those
  frames to the native ones; trade frames gain `provenance`, `status`, `seenAt`, `blockNumber`
  and `dropReason`. Pending fills need the Pro plan or above.
- `client.webhooks.rotate(id)` rotates an endpoint's signing secret and returns the new secret
  once, with `rotatedAt`; an unknown id throws `NotFoundError`.

### Fixed

- The server's `retryable` flag is authoritative on 429: an envelope carrying `retryable: false`
  is surfaced at once (as `RateLimitedError` for the rate-limit codes; code-first mapping still
  applies) with `retryable: false` — no automatic retry, with or without `retryOn429` — and a
  missing flag keeps the retry-once default.
- Every 429 body is read under a bounded, cancellable read (2 s deadline, 256 KiB cap) before the
  retry decision, so a discarded or stalled rate-limit response is released instead of held open
  and can no longer hang the caller.
- `BRIDGE_UPSTREAM` errors keep their computed retryability: an explicit flag wins and, on the
  bridge branch, a missing flag falls back to `status >= 500`, so a provider 403/422 from
  `funding.submitPolymarketWithdrawalRequest` reports `retryable: false`.

### Changed

- The API key is redacted from every error field (`message`, `requestId`, `exchange`, and `code`,
  which is dropped rather than rewritten when it contains the key so the code-first mapping cannot
  be steered by a secret) on the REST and history-replay transports, non-string diagnostic fields
  are dropped, and the client holds the key in a private field so `console.log(client)` /
  `util.inspect(client)` never print it.

## 1.0.0-beta.7 — 2026-09-14

### Added

- Match score on cross-venue pairs: arbitrage rows carry `matchScore`, `matchBand` and
  `matchDifferences` (kind, detail, points) and the qualification check carries `matchScore`,
  `matchBand`, `differenceKinds` and `matchDeductions`; the README carries the disclosure
  sentence (a rules comparison, not a probability of identical
  settlement). Matches are made automatically and can be wrong; check each venue's rules before you act.
- History replay: `GET /v1/history/replay` page fetch and a cursor-following page walk, at
  parity with the Python SDK.
- Paper trading methods; paper positions are keyed by market identity.
- Conditional orders (take-profit / stop-loss): arm, list, cancel, report and the client-fire
  loop.

### Fixed

- A missing or literal `undefined` / `null` `Idempotency-Key` is rejected before a request
  leaves the client.

## 1.0.0-beta.6 — 2026-09-04

### Changed

- Package metadata: `homepage`, `repository` (with `directory`) and `bugs` are set, so the npm
  page links back to predictefy.com and the support channels.
- README: 16 available venues (Smarkets is implemented but dark), the trades example resolves an
  outcome id before calling `fetchTrades` instead of hardcoding a venue symbol, and the hosted
  egress is no longer described as Railway.

### Platform notes

- The hosted API now answers `400 VALIDATION_ERROR` instead of `500 INTERNAL` for a Hyperliquid
  identifier that does not decode, and serves price-change fields for the tick-only
  venues novig and hyperliquid. No SDK surface change.

## 1.0.0-beta.5 — 2026-09-02

### Added

- `MarketOutcome` adds `priceChange1m`, `priceChange5m`, `priceChange15m`,
  `priceChange6h`, `priceChange30d`, and per-outcome tape coverage metadata.
- `MarketFilterCriteria` accepts range filters for all eight price-change windows
  from 1 minute through 30 days.
- `client.router.fetchEventMatches` exposes event-level cross-venue match discovery
  under the router client.
- `fetchArbitrage` adds cursor and venue filtering, plus an `iterateArbitrage`
  cursor walker with repeated-cursor protection.
- `watchArbitrage` understands the v2 stream: it validates and assembles chunked
  snapshots, applies sequenced deltas by `clusterId`, passes subscription filters,
  and keeps the legacy frame compatible for this release.
- Discrepancy clients expose market expansion, live-list caps, and timing metadata
  for list and qualification responses.

### Changed

- SX Bet: the default API generation is now v3 (V2 retired upstream 2026-08-26); set
  `SXBET_API_VERSION=v2` only against a V2 sandbox.
- The default WebSocket endpoint is now the canonical `stream.predictefy.com`
  origin; the deleted Railway origins are no longer advertised.
- The README adds the agent-onboarding paths and corrects the package surface to 17
  product venues, including Novig.

### Fixed

- **Venue-direct orders now reserve notional before submitting to the venue.**
  `reserveOrder` returns the short-lived token carried as `X-Reservation-Token` on
  acknowledgment, and Polymarket, Opinion, predict.fun, and Pascal `createOrder`
  fail closed with `EXEC_RESERVATION_CLIENT_REQUIRED` when the reservation client
  is unavailable.
- `watchArbitrage` reconnects after transport loss or heartbeat silence and reports
  resync and staleness state; match-result types and router query filters now mirror
  the available contract.
- `qualifyDiscrepancy` now unwraps the API's standard success envelope instead of
  treating qualification as a raw-success exception.

## 1.0.0-beta.4 — 2026-08-25

### Added

- Windowed price change on `MarketOutcome`: `priceChange1h` and `priceChange7d` join
  `priceChange24h`, each an absolute probability delta over its window; a missing
  field means no reference history exists, never zero.
- `MarketFilterCriteria` accepts `priceChange1h` and `priceChange7d` range filters,
  mirroring the existing `priceChange24h` shape.

### Notes

- For the record: the published 1.0.0-beta.3 artifact (built 2026-08-23) already
  carried the volume provenance surfaces (`volume24hSource` and the aggregate source
  metadata) from and — the beta.3 notes above were written before those
  merged.

## 1.0.0-beta.3 — 2026-08-17

### Added

- **Client-signed venue-account submit routes.** Polymarket, Opinion and
  predict.fun can now be built server-side, signed in your own process, and
  submitted venue-direct. This is the supported answer for the venues whose hosted
  relay is geo-blocked at the venue: the order math still comes from Predictefy, but
  the private key and venue credentials never leave your process. See "Venue-direct
  credentials stay client-side" in the README.
- Client-side CLOB signing helpers — build, sign locally, submit.
- Kalshi client-side batch create/cancel, with spec-exact per-item results.
- Hyperliquid `cancelByCloid`: a derived client order id on every build, oid-preferred
  cancel with a cloid fallback.
- Hyperliquid HIP-4 `autoFund` readiness entry point — on unified accounts it
  validates that spot collateral is already in place rather than moving funds; the
  spot→perp transfer model it originally shipped with was corrected by (see Fixed).
- SX Bet V3 proxy-wallet funding path, client-side and custody-preserving.
- Glide funding: bridge sessions, caller-signed payment, hash report.
- `dryRun` builds are the documented execution precheck, with a typed refusal
  inventory and a `precheckOrder` convenience.
- Nine missing documented methods; leaderboard params loosened to the spec.

### Changed

- `data.predictefy.com` and `exec.predictefy.com` are the canonical hosts. The Railway
  origins stay supported.
- SX Bet V2→V3 migration lands behind one env switch. **V2 retires 2026-08-25
  10:00 ET**, and `GET /trades?bettor=` has no public V3 successor.

### Fixed

- Gemini `parseOutcomeId` accepts the canonical 4-part
  `GEMI:{eventTicker}:{instrumentSymbol}:{side}` id that `fetchMarket` returns. The
  legacy 3-part form still parses, to a byte-identical signed payload. Emission stays
  3-part because the venue order payload carries no event ticker.
- Fifteen stale venue-state claims corrected across the typings and README — pascal,
  xo and pred are no longer described as data-only, and the myriad funding note is
  corrected in both mirrored copies.
- Opinion and Polymarket string decimals parse losslessly; float-collapse economics
  are refused before signing.
- Polymarket outcome-mode binding goes through the Gamma anchor, with a negRisk
  domain pin.
- Myriad direct trading signs requests per the venue contract.
- Smarkets order sizing is side-aware — a lay can no longer risk far more than the
  caller asked.
- Every SX Bet V3 order floors at `orderSizeMinimum`, the venue-side dust rule.
- HIP-4 collateral is spot USDC total minus hold; funding steps build no transfer and
  `autoFund` validates instead of moving funds.
- Execution build results carry their warnings, and dry runs are truthfully typed.
- Pascal client-direct `createOrder` sent its market as `symbol`, which the execution
  API's Pascal build route rejects with HTTP 400 on every call. The SDK's public
  parameter stays `symbol`; only the wire field is now mapped to `market`.
- An ambiguous Pascal venue write is no longer advertised as safe to retry. Every
  transport failure was marked `retryable: true`, including failures that can happen
  after the POST already reached the venue, so a retry could place a second real
  order. Transport failures and venue 5xx now raise a non-retryable
  `DirectExecutionOutcomeUnknownError` carrying `executionId` and `clientOrderId`, so
  you can reconcile open orders and fill history before resending. Definitive refusals
  (4xx, including 429) keep their own retryability.
- An incomplete Pascal order response no longer reports an affirmative zero fill.
  `normalizePascalOrder` keeps `filledSize`/`remainingSize` `null` and the status
  `unknown` when the venue omits them, instead of manufacturing "zero filled, OPEN".
- The README's `buildSignSubmit` example was missing the required third `confirm`
  argument, so the shipped snippet passed venue credentials where the digest confirmer
  belongs and failed with `TypeError: confirm is not a function`.

### Removed

- SuiBets and Baozi left every live surface.

### Security

- **The Pascal client-direct acknowledgment no longer uploads a venue signature.** It
  used to send its base58 Ed25519 permit signature to `/ack`, where the service
  length-checked it and persisted it into `submittedArtifact` without ever verifying
  it. Nothing read it, and the point of the client-direct path is that
  venue-authorizing material never leaves the caller — so `signature` is gone from
  `ExecAckOrderParams`, from the documented request schema, and from what is stored.
  The route now refuses the field outright. The acknowledgment is a receipt.
- **Hyperliquid `vaultAddress` is pinned to caller intent.** It is bound into the
  signed `connectionId`, so it routes value, but nothing checked it against what the
  caller asked for. `makeHyperliquidSigner` takes an optional `vaultAddress` and now
  refuses any non-null vault in the unsigned payload that the caller did not declare.
  Predictefy's own hyperliquid route never emits one, so no current build changes
  shape.
- **A Pascal permit dated up to a minute into the future is refused.** The future-side
  bound reused `PASCAL_MAX_RECV_WINDOW_MS` (60 000 ms) as if it were a clock-skew
  tolerance. It is now its own exported `PASCAL_MAX_CLOCK_SKEW_MS` (5 000 ms).
- **`validatePascalServerPermit` and `signPascalServerPermit` require the caller's
  clock.** `expectedNowMs` was optional, and omitting it skipped every freshness check
  in silence, so a direct integrator could sign an arbitrarily stale permit. It is now
  a required parameter, and a blank `client_ts_ms` is refused instead of coercing to
  `0`.

## 1.0.0-beta.2 — 2026-08-10

First published beta line. See `docs/DEPLOYMENT.md` §6.2.83 for the release record.
