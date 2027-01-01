# Changelog

Notable changes to `predictefy`. Dates are UTC. From 1.0.0b18 every release lists its Breaking Changes
and Deprecations first, with a sunset date when one is set, or says None.

## Unreleased

## 1.0.0b28 (2027-01-01)

Matches `@predictefy/sdk` 1.0.0-beta.28.

### Breaking Changes

- The strategy and assistant parsers now require an integer `intervalSeconds` from 60 to
  2,678,400 (one minute to 31 days) for rolling series targets.

### Deprecations

None.

### Added

- Sign Novig V3 requests locally with `sign_novig_v3_headers` and submit direct Myriad orders
  with `MyriadDirectAdapter`.
- Read account data for Rain, Gemini and Myriad.

### Fixed

- Market batch ID validation and response checks for market and order book reads now match the
  TypeScript SDK.

## 1.0.0b27 (2026-12-30)

Matches `@predictefy/sdk` 1.0.0-beta.27.

### Breaking Changes

None.

### Deprecations

None.

### Added

- `UnifiedEvent` types `venueVolume`, the venue-reported lifetime volume of the parent event. It is
  `None` when the venue does not report a usable figure, and it is never a sum of the event's
  markets.
- `LiveEligibility` types the optional `currentTermsHash`. Send it back as `termsHash` when you
  accept the live trading terms. The new `parse_live_eligibility` helper checks an eligibility
  response and also reads its suggested default caps.
- `AgentBacktest` types the optional `progressPct` (0 to 100) and `processedThroughTs`. Both can be
  `None`, and API responses without backtest progress omit them.
- `preview_backtest` tests an unsaved strategy on recent history and saves nothing. It returns
  separate results for the main and held-out parts of the window. `clone_public_template` copies a
  public template into a private draft. Both need a signed-in Portal session and have `async_`
  versions.
- `AgentsLiveClient.halt_live_run` accepts `flatten=True`, which cancels resting orders and sells
  confirmed positions with real money. The new `halt_live_run` and `async_halt_live_run` functions
  do the same. While a run sells its positions, its status can be `flattening`.
- `send_assistant_message` accepts `current_draft` or `proposal_id` to continue an
  unsaved draft of a new agent. Replies can include `suggestedPrompts` and `autoPreview`, the result
  of an automatic preview backtest.

## 1.0.0b26 (2026-12-30)

Matches `@predictefy/sdk` 1.0.0-beta.26.

### Breaking Changes

None.

### Deprecations

None.

### Added

- `PolymarketDirectAdapter` now accepts `signature_type=3` for Polymarket deposit wallets on
  Polygon. Set `funder` to the deposit wallet address and sign with its owner key.
- `sign_polymarket_order` now signs deposit wallet orders (signature type 3) in the ERC-7739
  format instead of refusing them. These orders are always signed in Python, so
  `require_native=True` refuses them. The new optional `owner` argument checks that the key
  belongs to the expected owner.
- The backtest helpers `taker_fee`, `fee_for_fill`, `fill_fee_model`, and `fee_for_order` accept
  an optional `source_metadata` argument. For Gemini, its `eventCreatedAt` value selects the fee
  schedule that applied when the market was listed.

### Changed

- Gemini fee helpers now follow both published schedules: the earlier one for markets listed
  before 2026-03-18, and the current one for later markets. Without a readable `eventCreatedAt`,
  the higher of the two fees applies. The backtest engine and fill model do not pass a listing
  date, so they use the higher fee and can show higher Gemini fees than before.

## 1.0.0b25 (2026-12-29)

Matches `@predictefy/sdk` 1.0.0-beta.25.

### Breaking Changes

None.

### Deprecations

None.

### Changed

- Version-lockstep release with `@predictefy/sdk`, `@predictefy/cli`, and `@predictefy/mcp`
  `1.0.0-beta.25` and the updated OpenAPI specification (`1.0.0-beta.25`).

## 1.0.0b24 (2026-12-29)

Matches `@predictefy/sdk` 1.0.0-beta.24.

### Breaking Changes

- `KillFence` (`AgentKillFence` in TypeScript) no longer includes `"redis_and_postgres"`.
  The `fence` field returned by `kill_run` and `engage_kill_switch` can only be `"postgres_only"`.
  No published release included this value, so most users need no change. If you used an earlier
  unreleased version, remove checks for `"redis_and_postgres"`.
- `DirectSession.record_fill` and `reconcile_order` accept `venue_order_id` and refuse a report for a
  different venue order. It is required for an order ID that an existing journal sent more than once.
  For an order ID reused within the same lease, `record_fill` still accepts an identical repeat of a
  fill already recorded for the earlier order, and changes nothing. A fill from an earlier order in a
  different lease raises `WalError`.
- Do not downgrade the SDK on a Direct journal that this version wrote. Fill records can now include
  `venue_order_id`, and earlier versions reject such a journal as corrupt.
- `403 PLAN_REQUIRED` now raises the new `PlanRequiredError` instead of `ScopeError`. Code that
  catches `ScopeError` for plan refusals must catch `PlanRequiredError`.
- `402 PLAN_REQUIRED` now raises `PlanRequiredError` instead of `InsufficientCreditsError`, because
  more credits cannot fix it. Every other `402` still raises `InsufficientCreditsError`.
- `watch_trades(..., status="pending")` now raises `PredictefyStreamError` (`NOT_SUPPORTED`) for every
  venue except Polymarket. Before, the filter was dropped and confirmed trades were served instead.
- `apply_fill_model` now rejects an order with `unmodeled_fee` when its fee has no proven model,
  instead of filling at a zero `unverified` fee. Set `FillModelConfig(allow_unmodeled_fees=True)` to
  fill at a fee of zero labelled `unverified`. `Backtest` sets it when you leave it out, so
  backtests on those venues still run. Pass `config=FillModelConfig(allow_unmodeled_fees=False)` to
  make a backtest reject those orders instead.

### Deprecations

None.

### Added

- `PredictfunDirectAdapter` now checks which protocol each Predict.fun market uses when you
  pass `market_transport` and the `lease` and `wal` from your `DirectSession`. It routes orders
  to `LEGACY` or `PREDICT` accordingly.
- `client.agents` covers Trading Agent Studio: templates, strategies, revisions, backtests, readiness
  checks, simulated runs and the kill switch. `AsyncPredictefyClient` offers the same methods for
  `asyncio`; it serves `agents` only. A call to an endpoint that is not enabled returns HTTP 404 and
  raises `NotFoundError` with code `NOT_ENABLED`.
- `ActiveLease` accepts an optional `max_per_order_usd`. `DirectSession.place_order` refuses an order
  that can lock more collateral than this before it signs or sends anything. Cancels are not affected.
- `MatchQualityMeta` types the optional `matchQualityDegraded` and `matchQualityTruncated` keys of a
  list's `.meta`. `matchQualityDegraded` is `True` when match verdicts could not be loaded for some
  pairs, so a discrepancies page can be missing rows. Older servers omit it.
- `fetch_discrepancies` returns a `DiscrepancyPageList`, a `PageList` whose `.meta` is typed as
  `DiscrepancyMeta`: the match-quality keys plus the other documented keys, such as `live` and `asOf`.
- API and unparseable-body errors now fall back to the `x-request-id` response header for `request_id`
  when the response body omits or lacks a valid `requestId`.
- `PredictefyError.details` keeps the structured `details` object from an API error. It is `None`
  when the server sent no `details` object. The SDK redacts your API key and replaces objects
  and arrays beyond the first 32 levels with `"[truncated]"`.
- PM Scanner middle and low-hold rows (`PmScannerCurveRow`, `PmScannerMiddleRow`, and
  `PmScannerLowHoldRow`) type the optional `reasons` list, which says why a row is not a guarantee
  (for example, `guarantee_prohibited_cancellation_unmodeled`). Older servers omit it.
- `PriorFills` accepts `had_taker_fill`. Pass `False` when every earlier fill was a maker fill, so
  the order owes no taker minimum. When omitted, earlier fills count as taker fills.

### Changed

- `SxbetDirectAdapter` now signs orders with the active [SX Bet OBv3 escrow](https://api.sx.bet/metadata/obv3)
  on SX Network (chain 4162) by default. Remove any `verifying_contract` override that pins the retired escrow.
- A silent arbitrage stream no longer reconnects forever. Waiting without arbitrage data does not
  count as a healthy connection, whether the silence timeout fires or the server closes first, so
  backoff grows and `max_retries` applies.
- `watch_trades` delivers only trades that match the requested `status`. With `"pending"`, you still
  receive the later confirmed or dropped update for each trade.
- `watch_trades` ignores a trade whose `status` is not one the SDK knows. Before, it was delivered
  without a status, so it looked like a confirmed trade.
- Backtests charge a resting fill the venue's published maker fee instead of the taker fee, sort an
  out-of-order book best price first, and skip a book stamped more than 5 seconds in the future.
  Kalshi maker fees are an upper bound: every resting Kalshi fill pays the published maker rate, even
  on a series that currently waives it, because fill data does not identify the series.

### Fixed

- A GET whose connection drops before a response is retried up to twice, after 250 ms and 750 ms, as in
  the TypeScript SDK. A timeout, a drop while reading the body and every POST are still not retried.
- An ID that contains a percent sign, such as `a%2Fb`, now reaches the server unchanged on every
  supported `httpx` version. Before, `httpx` 0.27 could change it, so the server looked up another ID.
- Hosted Predict.fun orders now use a positive 32-bit integer `salt` to prevent venue rejections.
  The server generates the value before you sign.
- A whole-number float in a query is sent without `.0`, as in the TypeScript SDK, so a `closeAfter` of
  `1791158400000.0` works. Before, the server refused it.
- `fetch_market` raises `DETAIL_PROFILE_IGNORED` or `NATIVE_IDENTITY_LOOKUP_IGNORED` when the server does
  not acknowledge `detailProfile` or the native lookup. Before, it could return a different market.
- `fetch_ohlcv` and `fetch_order_book` raise `NetworkError` (`INVALID_RESPONSE`) when `data` or `meta` has
  the wrong shape. So does a list reply whose `nextCursor` is not a string, and any reply that contains
  `NaN` or `Infinity`. Before, the malformed value was returned.
- `FetchMarketsParams` types `volume24hMax`, `liquidityMax` and `searchMatch`, which the server already
  accepts.

## 1.0.0b23 (2026-12-25)

Released in lockstep with `@predictefy/sdk` 1.0.0-beta.23.

### Breaking Changes

- Direct orders and cancels for Limitless, Opinion and Predict.fun now use each venue's own request
  format, which the earlier version got wrong. `LimitlessDirectAdapter` now needs `owner_id` (your
  numeric Limitless profile ID), `OpinionDirectAdapter` needs the numeric Opinion market ID as
  `market_id`, and a custom `origin` must be only `https://` and the host.
- `PredictfunDirectAdapter` refuses `expiration=0`, because Predict.fun refuses orders with it. The new
  default, `PREDICTFUN_NO_EXPIRATION` (1 January 2100), is the latest expiry that Predict.fun accepts.
  Remove `expiration=0` from your code, and pass `expiration` only to set a future Unix time in seconds.
- `PredictfunDirectAdapter` refuses a price with more than 3 significant digits or a size with more
  than 5, so an order is never signed for a different amount than you asked for.
- `cancel_order` on Predict.fun now returns `True` when Predict.fun takes the order off its book. The
  signed order stays valid on-chain until it expires or you cancel it there. Predict.fun's reply never
  proves an on-chain cancel. If you need that proof, pass `require_onchain_cancel=True` to
  `PredictfunDirectAdapter`, and `cancel_order` raises "Cancellation outcome unknown" without it.
- `KalshiDirectAdapter` now sends orders and cancels to Kalshi's event book by default. Kalshi removed
  the older endpoints, which return `410 Gone`, so the previous default could not place an order. If
  you call `parse_order` or `parse_cancel` yourself, the default now reads the event-book reply. Pass
  `order_api="legacy"` to keep the older format for a compatible endpoint of your own.

### Deprecations

None.

### Fixed

- `predictefy.direct` imports again on Python 3.10 and 3.11. Before, it raised `SyntaxError`.
- `DirectSession` now reads the order and cancel replies of Limitless, Opinion and Predict.fun. Before,
  it raised "Venue outcome unknown" for accepted orders, so you could not cancel them. Refused orders
  and refused cancels are now reported as refused. Timeouts, server errors and unclear replies still
  raise, and so does an Opinion reply whose price differs from the order that you signed.
- SX Bet orders are now read correctly. Before, `DirectSession` raised "Venue outcome unknown" for every
  accepted order, because it did not know the venue's `SUBMITTED` status and `blendedOdds` price. A fill
  must now also respect your limit price and order size.
- `SxbetDirectAdapter` refuses a good-till-cancelled price that is not on SX Bet's 0.125% odds steps
  before it signs. Set `oddsLadderStepSize` in the market spec if the venue uses another step. It takes
  the same values as the TypeScript SDK: a whole number from 1 to 1000, or a string of its digits.
- `cancel_order` on Polymarket US now returns `True` when the venue confirms the cancel. Before, it
  always raised "Cancellation outcome unknown". Fills on NO shares now show the NO price.
- One lost reply no longer blocks later orders or cancels on Hyperliquid and Polymarket US.
- `HyperliquidDirectAdapter` now reads the reply to a cancel that you signed with the client order ID
  after the venue gave the order a number. Before, `parse_cancel` raised. It also keeps every cancel
  that you sign for one order until its own reply arrives, so one reply no longer settles another cancel.
- Finished Opinion orders, and orders that you settle with `reconcile_order`, no longer count toward
  `max_pending_orders` on Limitless, Opinion and Predict.fun. `reconcile_order` also clears the order's
  pending cancel, including after a restart. It checks the signed order first, so it never drops another
  live order.
- Limitless fill prices and the Predict.fun digit limits now use exact math, so your program's `decimal`
  precision cannot change them. A Limitless fill at a better price than your limit keeps that price.
- `AsyncPredictefyStream` refuses redirects, so your API key never reaches another host.
- An empty, blank or `..` ID now raises `ValidationError` before any request. Before, it could reach a
  different route.
- `arm_conditional_order` and `place_paper_order` refuse a missing or blank `idempotency_key`. Before,
  arming created a new key, so a retry could arm a second order.
- `iterate_markets`, `replay_history` and `serve_conditional` detect every repeated cursor. Before, a
  longer cycle never ended.
- Errors now have `request_id`. Quote it when you contact support.

### Added

- `GeminiDirectAdapter` accepts `nonce_mode`, so both types of Gemini API key now work. Pass
  `"incremental"` for a key without a time-based nonce. The default stays `"timestamp"`.

## 1.0.0b22 (2026-12-24)

Released in lockstep with `@predictefy/sdk` 1.0.0-beta.22.

### Breaking Changes

- `DirectSession.cancel_order` no longer frees the unfilled part of the order's budget, because an
  earlier fill can still arrive. After a cancel, call `reconcile_order(order_id, final_filled_size)`
  with the total filled size from the venue's final order status. It raises and keeps the full budget
  held until the recorded fills add up to that size. Orders canceled in an existing journal are held
  again until you reconcile them.
- `DirectSession.place_order` now refuses an order ID that it already sent to the venue, even if that
  order was canceled, filled or rejected. Before, a late fill could count against the wrong order. If
  an existing journal reused a canceled ID, the first order's full budget stays spent.

### Deprecations

None.

### Changed

- `client.exec` now works by default on the hosted API: an omitted `exec_base_url` uses the hosted
  execution service instead of raising `EXEC_BASE_URL_REQUIRED`. A custom `base_url` still
  gets no default. Pass `exec_base_url` as `None` to keep execution off.
- The README and docstrings now state which keys work. `client.exec.list_venues()` and every paper
  trading method accept a `read` or `trade` key. Paper trading needs a personal key, and real orders
  still need `trade`.

### Fixed

- Direct sessions and their journal now count a Kalshi sell at `size * (1 - price)`, the collateral it
  can lock. Before, selling 1,000 YES at $0.01 used $10 of a lease budget instead of $990. Existing
  journals are recounted when they are opened.
- `DirectSession.record_fill` now accepts a fill that arrives after `cancel_order` and counts it against
  the lease budget. Before, it raised `Invalid WAL transition` and the spend was lost.
- The PM scanner arbitrage check now accepts a `three_way_1x2` basket with the `all_no` shape (NO on all
  three outcomes, which pays $2 per set). Before, a page that held one raised `INVALID_RESPONSE`.

### Added

- `client.paper` groups the paper trading methods under short names, such as `client.paper.place`.
  You still supply the idempotency key.
- `client.bet.prepare` previews a real-money order. It never signs or submits, and a successful
  preview does not guarantee that the venue will accept the order.
- `client.auth.scopes()` returns the permissions on the calling API key.
- `ExecVenueCapability` now types `requirements`, `readiness`, `orderTypes`, `submissionAuth`, and
  `cancelMany`.
- Kalshi request signing now accepts Ed25519 private keys, Kalshi's default for new API keys, as well
  as RSA keys. This covers `sign_kalshi_request` and `KalshiDirectAdapter`. Ed25519 needs the
  optional `cryptography` package. The key type is detected from the PEM, and any other key type is
  refused. Earlier releases need an RSA key.

## 1.0.0b21 (2026-12-23)

Released in lockstep with `@predictefy/sdk` 1.0.0-beta.21.

### Breaking Changes

- List methods now raise `NetworkError` (`INVALID_RESPONSE`) when a response has a missing or
  non-array `data`, or a `page` or `meta` that is not an object. Before, a missing or empty `data`
  value was returned as an empty list.

### Deprecations

None.

### Added

- Direct execution adapters for nine venues in `predictefy.direct` (`PolymarketDirectAdapter`,
  `KalshiDirectAdapter`, `PolymarketUsDirectAdapter`, `GeminiDirectAdapter`, `SxbetDirectAdapter`,
  `HyperliquidDirectAdapter`, `LimitlessDirectAdapter`, `OpinionDirectAdapter`, and
  `PredictfunDirectAdapter`). They sign locally, with
  an optional native signer.
- `DirectSession` and `DirectWal` in `predictefy.direct` run direct orders with a crash-safe local
  order journal.
- `MarketSpecCache` in `predictefy.direct` verifies Ed25519-signed market specs and rejects older
  versions of a spec it has already seen. It can use an optional native verifier.
- `DropCopyBatcher` and `AsyncDropCopyBatcher` in `predictefy.direct.drop_copy` report your direct
  orders and fills to Predictefy in batches.
- `PolymarketMaxPusdApprovalRequiredError` (HTTP 409, code `POLYMARKET_MAX_PUSD_APPROVAL_REQUIRED`),
  exported from `predictefy`. It is raised when Polymarket refuses a direct order until your wallet
  approves an unlimited pUSD allowance. The SDK never sends or widens an approval for you.
- Funding steps from `build_funding_steps` now carry an optional `skipIfMaxApproved` field. It is
  `True` only on finite Polymarket pUSD approvals. Skip such a step when the wallet's allowance for that
  spender is already `uint256.max`, because signing it would replace the max approval.
- Optional `refreshing` field on `PmScannerPageBase`, accepted by `classify_pm_scanner_body`. It
  marks an empty scanner page whose data is being refreshed.

### Changed

- README documents the nine Direct adapters and corrects plan names and scanner wording.
- The backtest fee notes link to PredictStreet's new documentation site, `docs.predictstreet.com`.

## 1.0.0b20 (2026-12-19)

Released in lockstep with `@predictefy/sdk` 1.0.0-beta.20.

### Breaking Changes

- The backtest fill model and fees now refuse malformed input that earlier releases accepted or
  ignored: prices that are not finite or are outside [0, 1] (order limits outside (0, 1]), and
  non-numeric quantities and clocks. They also refuse an unknown side, time in force or evidence
  value, and a venue that is blank or not a string. A replay with such a book price raises
  `FillModelInputError` once an order is working.

### Deprecations

None.

### Added

- Opt-in native Kalshi RSA-PSS request signer (`sign_kalshi_request`, `SignedKalshiHeadersResult`,
  `KalshiPythonSigner`), off by default (`PREDICTEFY_RUST_SIGNER_MODE=off`). To enable it, install
  `predictefy-exec-core` and set `PREDICTEFY_RUST_SIGNER_MODE=shadow` (signs natively to compare
  with Python, returning Python's headers) or `PREDICTEFY_RUST_SIGNER_MODE=active` (returns the
  native headers). Native signing errors fail closed without falling back to Python signing, and
  key buffers are wiped after each call.
- README documents agent skill installation with `npx skills add docs.predictefy.com` and links the
  three new guides: real-time Polymarket data, Polymarket and Kalshi history, and the MCP server
  for Polymarket and Kalshi.

### Changed

- A backtest order with an unknown time in force is rejected as `invalid_order` (it used to work
  like `GTC`).

### Fixed

- A NaN or Infinity query value now raises `ValidationError` (`INVALID_QUERY_PARAM`) before any
  request is sent, matching the TypeScript SDK.
- `sign_polymarket_order` now rejects a zero `makerAmount`, `takerAmount` or `maker` address with
  `INVALID_INPUT`.

## 1.0.0b19 (2026-12-16)

Released in lockstep with `@predictefy/sdk` 1.0.0-beta.19.

### Breaking Changes

None.

### Deprecations

None.

### Changed

- No public API changes. Version aligned with `@predictefy/sdk` 1.0.0-beta.19.

## 1.0.0b18 (2026-12-15)

Released in lockstep with `@predictefy/sdk` 1.0.0-beta.18.

### Breaking Changes

None.

### Deprecations

None.

### Added

- `ArbitrageLegReason` accepts `below_min_order_value`, the reason a leg gets when its order would
  fall below the venue's minimum order value (#5951).
- `orjson` is a new runtime dependency (`orjson>=3.10,<4`). The stream client uses it to parse
  `watch_arbitrage()` frames (#5887).

### Changed

- The backtest fee model follows the current Polymarket and Polymarket US schedules. Polymarket
  finance, politics and tech markets use a 0.05 taker rate, and a valid per-market rate from the
  venue takes priority. Polymarket US uses its Tier 1 taker rate of 0.11 and rounds each fill's fee
  to the cent, half to even (#5953).

### Fixed

- `watch_arbitrage()` copies the arbitrage surface only when two or more consumers share one
  subscription, and the stream socket now buffers up to 2,048 incoming frames. Closing the last
  arbitrage consumer also clears the reassembled surface, so a later subscription starts fresh
  (#5856).

These hosted API fixes need no client code change:

- Polymarket no longer depends on the order book `book_hash` field, which the venue removes on
  Dec 29 (#6033).

## 1.0.0b17 (2026-12-12)

### Fixed

- Fixed a `watch_arbitrage()` timeout caused by copying large surfaces in the WebSocket receive
  loop. The client now copies a surface only when the iterator reads it (#5789).

## 1.0.0b16 (2026-12-11)

### Changed

- No client API changes. This is the first release published from GitHub Actions through PyPI
  and npm Trusted Publishing (OIDC), in lockstep with `@predictefy/sdk` 1.0.0-beta.17 (#5739).

### Fixed

These hosted API fixes need no client code change:

- An acknowledged `watch_arbitrage()` subscription now stays open through a publisher gap and gets
  its initial list from the next frame. Before, it ended with `NOT_SUPPORTED` after about 35
  seconds (#5734).
- `fetch_pm_scanner_best_odds()` fills the row cap with selections quoted on more venues first,
  then takes turns across fixtures. Before, the first few fixtures by id could fill the whole page
  (#5744).
- `router.fetch_matched_markets()` returns the same pairs with lower latency (#5740).
- PRED markets with a fixture now state `closeDate` from the fixture kickoff time (#5747).
- Opinion markets without two distinct, non-blank YES and NO token ids are no longer listed as
  open markets with zero outcomes (#5731).

## 1.0.0b15 (2026-12-11)

### Added

- Async WebSocket streaming: `AsyncPredictefyStream` with `watch_order_book()`,
  `watch_order_books()`, `watch_trades()`, `watch_arbitrage()` and `watch_feed_ticker()` on one
  shared socket. It authenticates with the first-frame handshake, waits for each subscription
  ack, isolates per-subscription errors, and fails fast on `4001`/`4002`/`4004`/`1008`. It
  waits at least 60s after `4008` and resets backoff only after a healthy connection (max 6
  reconnects per minute). Books are conflated, trades are bounded with `dropped_count`, and the
  arbitrage surface is reassembled from chunks and deltas. Adds the `websockets>=13,<16`
  runtime dependency (#5677, #5679).
- 18 OpenAPI parity operations, including PM Scanner Phase 3 (#5652):
  - PM Scanner Phase 3: `fetch_pm_scanner_neg_risk()`, `fetch_pm_scanner_logical()` and
    `fetch_pm_scanner_opposing_bids()` read the three bare-page feeds (up to 500 rows per page),
    and `evaluate_pm_scanner_futures_hedge()` calls the hedge calculator. Row validators reject a
    page whose `arbitrage` label contradicts its `executable`, `indicative` or worst-case fields.
  - Data Feeds: `client.feeds` with `list()`, `load_markets()`, `fetch_ticker()`,
    `fetch_tickers()`, `fetch_oracle_round()`, `fetch_oracle_history()` and
    `fetch_historical_prices()`.
  - `execute_sql()` for `POST /v1/sql` and `fetch_mappings()` for `POST /v1/mappings`.
  - `fetch_sparklines()` on each venue client, and `router.fetch_event_matches()`.
  - `exec.build_batch_cancel()` and `exec.caller_auth_request()`.
  - `funding.get_transfer_plan()` for `GET /v1/funding/transfer-plan`.

## 1.0.0b14 (2026-12-08)

### Added

- PM Scanner support for the six `/v1/pm-scanner/*` feeds: wire types, query builders, client
  methods and package exports. Row validators check that each page is pairwise disjoint and
  reject malformed bare pages (#5427, #5430).

## 1.0.0b13 (2026-12-06)

### Fixed

- The `httpx` runtime dependency is capped at `<1` so a prerelease cannot break installs (#5157).

## 1.0.0b12 (2026-12-05)

### Added

- `ExecutionStatus` includes `partly_filled`: the venue reported a partial fill and the rest of
  the order is still open. Open-order reads include it.
- `FetchEventsParams.sort` accepts `totalVolume`.
- `fetch_venue_metrics()` accepts keyword-only `metric`, `from_` and `to` for a daily
  history: one row per venue per UTC day over at most 366 days, with `reason: "no_stored_value"` on
  a day that stored nothing. The response type carries optional `from`, `to` and `series` keys.
- Market rewards. The `MarketRewards`, `RewardProgram`, `RewardAmount`, `RewardPeriod`,
  `RewardConstraint`, `RewardSource` and `RewardProgramType` types are exported, and market list
  reads accept `incentives`: `"any"` or a list of program types.
- `MatchedMarketPair` is exported. Pairs for two-team game winners carry `selectedOutcomeIdA` and
  `selectedOutcomeIdB`, and `tieDisclosure` (`TieDisclosure`, `TieDisclosureVenue`) says when the
  venues settle a tie, a draw or a no contest differently. `servingClass` adds `"exact"`.
- Pair rows carry optional `listed` and `listMark` (`"proven"` or `"scored"`).
- `disruptionDisclosure` is typed as `DisruptionDisclosure`, with the exported
  `VenueDisruptionDisclosure`, `DisruptionSettlementClause` and `WinThresholdCancellationClause`.
- Arbitrage rows carry optional `liquidityUsd`, and each leg carries optional `bestAsk` and
  `sizeAtPrice`.
- `UnifiedEvent` carries optional `newestAt` and `newestAtSource`.
- Catalog provenance `source` adds `"overlay-stale"`.

### Changed

- `SportsDisclosureClassKey` and `SportsDisclosureBasis` follow the API enum members and order,
  including American football classes and disclosure bases.
- Deprecated diagnostics that the API no longer fills. Movers coverage `reason` is always `None`
  and `failedChunks` is always `0`, and `ResolutionEquivalenceCheck` `basis` is always `None`.
- A Polymarket row's `asOf` is the price observation time: the later of the snapshot and the
  verified observation, never later than now.
- Backtests use Novig's live taker fee coefficient of `0.06` for straight contracts.
  The estimate uses the live rate because match-time status is unavailable.

### Fixed

- Volume reporting allows up to five seconds for `flush()`. `Predictefy.close()` stops the
  reporter and closes the HTTP connections.
- `Retry-After` uses the default one-second delay for negative or non-finite seconds and
  unreadable dates. Dates without a timezone use UTC.
- Streaming reads decode error bodies up to 64 KiB, including HTTP 429 responses. For larger
  bodies, the SDK uses the HTTP status.
- `serve_conditional()` drops stale served-order IDs after a complete sweep and remembers at
  most 100,000. It raises `ValueError` before polling unless `poll_s` is a finite, non-negative
  number and `max_pages` is a positive integer.

### Security

- The SDK explicitly disables HTTP redirects for API requests.

## 1.0.0b11 (2026-11-10)

### Added

- 2026-11-10: Hyperliquid scale-order (multi-order) build types. `ExecMultiOrderLeg` types one
  leg of a build carrying 2 to 20 orders for ONE asset; `ExecDryRunGroupBuild` types the
  non-persisted preview, which has no execution id and no group id. `ExecBuildResult` is the
  union of `Execution`, `ExecDryRunBuild` and `ExecDryRunGroupBuild`, and `Execution` carries
  optional `groupId`, `groupIndex`, `groupNotionalUsd` and `executions` on a group member.
  Scale orders are not yet enabled on the hosted API, so a build that carries `orders` is
  refused until they are; sign the action once and submit with the leader's `executionId`.
- 2026-11-09: the `predictefy` CLI gains a `sports` family that mirrors every Python
  SDK sports read: `sports launches`, `facets`, `competitions`, `teams`, `fixtures`,
  `fixture`, `screen`, `compare` and `history`. Each command takes the SDK filters and
  keeps `--json`; every table states that fair and edge are Predictefy's own
  definitions and that the answer is a price comparison, not an arbitrage claim.
- 2026-11-08: `fetch_matched_markets()` and its deprecated `fetch_matched_prices()`
  alias document the optional `servingClass` response field, whose value is
  `'partial-cluster outright pair'` on admitted partial-cluster outright pairs.
  Complete-cluster pairs omit the field.
- 2026-11-08: `Predictefy.volume_reporter` is the SDK volume reporting core (card 552 lane 4),
  ported from the merged TypeScript core. `report()` validates an allowlisted observation and
  returns immediately while one daemon thread delivers bounded batches; `counters` exposes
  queue and delivery outcomes, and `flush()` / `shutdown()` are bounded. Reporting is inert
  without an API key and never changes a trade request or result. The supporting
  `build_sdk_volume_observation()` and `encode_sdk_volume_batch()` helpers are exported for
  pre-flight checks, including `placedAmounts` on order references.
- 2026-11-08: `fetch_sports_launches()` reads `GET /v1/sports/launches` and returns the full
  `success`, `data`, `meta` envelope, with launch status per sport, coverage records and the
  soccer settlement disclosure.
- 2026-11-08: `SportsLaunchRecord.venueJoins` and the exported `SportsLaunchVenueJoin` type
  carry each venue's `venue` and `joinedAt` in `venues` order. The field is optional for older
  servers. `joinedAt` follows the window-start convention; xo retains its documented
  api-2 roll completion time.

- Market searches now expose optional `meta.searchFallback` when semantic or hybrid requests serve lexical results.
  It contains `requestedMode`, `servedMode: 'lexical'`, and `reason`: `timeout` or `index_unavailable`.
  Cursor continuation pages retain the marker and original reason.
  Successful semantic, hybrid, and lexical responses omit it.

- Optional freshness fields: per-leg `asOf`, `bookSource` and `live`, plus row `assessedAt`. Use `.get()` for `None` when older responses omit them. Missing books have null leg fields. `live` describes the assessment, not venue capability or current freshness; false can describe a venue observation or a Predictefy observation up to 60 seconds old. Inspect `bookSource` for venue observations. `assessedAt` is non-null when present. Allow at least 30 seconds between published or streamed updates.
- `fetch_movers` mirrors the measured-relative landing profile: `FetchMoversParams.profile`
  accepts `"landing-relative24h-v1"`, relative rows are typed as `RelativeLandingMover`, the
  legacy probability-delta row is public as `ProbabilityDeltaMover`, and `MoverResponseMeta`
  gains optional acknowledgements that only the relative profile emits: `profile`, `unit`,
  `window`, `rowPolicy`, `volumePolicy`, `volume24hMin`, `venues` and `measuredCoverage`.
- 2026-10-29: a bounded partial movers publication now serves coverage instead of failing.
  `MoverResponseMeta` gains optional `partial` and `publication`, and the new public
  `MoversPublicationCoverage` type carries `partial`, `eligible`, `captured`, `omitted`,
  nullable `reason` (`"outcome_capacity"` or `"failed_chunks"`), `pastCloseExcluded`,
  `failedChunks`, `staleOmitted` and the optional `omittedByVenue`.

### Changed

- 2026-10-31: `SportsLaunchRecord` now carries coverage facts only (`launchedAt`,
  `snapshotAt`, `venues`, `venueCount`, `servedPairs`); no sport had launched under the
  earlier shape (card 585).

- Type break: `MoverMarket["mover"]` is now the union
  `ProbabilityDeltaMover | RelativeLandingMover`, told apart by `unit`
  (`"probability_delta"` or `"relative_change"`). Callers that never pass `profile` still
  receive only the probability-delta shape at runtime, but static type checkers now see the
  union, so narrow on `unit` before reading relative fields.

## 1.0.0b10 (2026-11-10, not published)

Not published. Its changes ship in 1.0.0b11.

## 1.0.0b9 (2026-10-06)

### Added

- `fetch_fixture_price_history` returns the recorded History envelope with public
  `FixturePriceHistory*` and `SportsPriceHistoryResponse` types, gated by sports/history switches.
- `router.fetch_arbitrage` accepts USD `stake`, validates cents and limits, and sends two decimals;
  public `ArbitrageStake*` types describe allocations, gated by the stake switch.
- `UnifiedMarket.eventImage` types the nullable parent-event artwork already available on the wire.
- `MarketOutcome.image` types optional venue outcome art, and `ImageSource` names provenance.
- The matched-pair methods (`fetch_market_matches`, `fetch_matches`, `fetch_matched_markets`,
  `fetch_matched_prices`) take `pairVenues` in their params, as a string or a list sent as one
  comma-separated value: both legs must be on the listed venues, at least two venues, browse only.
- `(page.meta or {}).get("pairVenues")` lists the venues the server applied to a matched-pair page; a
  missing echo means the filter was not applied.
- `fetch_markets`, `fetch_events`, their aliases and `iterate_markets` take `closeAfter` and
  `closeBefore` as str, int (epoch milliseconds), a timezone-aware datetime (a naive datetime raises
  ValueError before any request) or date; for events, the bounds filter member markets before grouping,
  and `FetchEventsParams` is exported. A page from a server that ignored the bounds raises
  `PredictefyError` code `CLOSE_BOUNDS_IGNORED`.
- Markets and events carry `volume24hUsd`, `volume24hUnit`, `volume24hAsOf` and `priceChangeAsOf`:
  the 24-hour volume in USD where the venue reports dollars (None otherwise), the native unit of
  `volume24h`, and the time each figure was computed.

### Changed

- Type break: `UnifiedMarket` gains required nullable `imageResolved` and `imageSource` keys; hand-built
  dicts checked by mypy or pyright must add both.
- A `pairVenues` entry the deployment does not serve now answers 400 naming it, instead of an empty or
  narrowed page; an accepted filter is echoed as `meta.pairVenues`.
- Hosted data API can gzip with `Accept-Encoding: gzip` when enabled; SDK decoding is automatic.
  Page responses are otherwise unchanged.

### Docs

- Expanded discrepancy-leg documentation names the resolved picture pair and optional
  `volume24hSource`, with tests checking keys and nullability against OpenAPI.

## 1.0.0b8 — 2026-09-29

Sports is live from 2026-09-29. The `ROUTE_NOT_FOUND` handling stays for deployments with it
switched off; the sports docstrings and README now say so instead of describing a dark launch.

### Added

- Sports reads: `fetch_sports_facets`, `fetch_sports_screen`, `fetch_sports_competitions`,
  `fetch_sports_teams`, `fetch_sports_fixtures`, `fetch_sports_fixture`, and
  `compare_fixture_prices`, with public Python 3.10-compatible wire types and keyword-only
  filters after the positional fixture id. Lists retain `.meta`, paged lists retain `.page`
  and `.next_cursor` (`None` on the last page), and facets and fixture detail keep the full
  envelope. Dark calls preserve `NotFoundError` code `ROUTE_NOT_FOUND` without retrying or
  fabricating empty results and are not charged; the screen has a second switch. This is
  a price comparison using Predictefy's own fair, edge, and hold definitions. No server change
  or Python CLI sports command.
- Sends a User-Agent of the form `predictefy-<name>/<version>`.

### Docs

- README: the conditional-order and paper-order caps no longer list the retired Scale plan.

## 1.0.0b7 — 2026-09-18

### Added

- `client.fetch_discrepancy_history(...)` — the persisted trail behind the live discrepancy list
  (`GET /v1/discrepancies/history`), newest first. Keyword-only filters like
  `fetch_discrepancies`; OFFSET-paged, so it is walked with `.page["hasMore"]` and a growing
  `offset`, and a span over 90 days is refused rather than clamped.
- `client.fetch_book_events(...)` — the order-book capture tape for one outcome
  (`GET /v1/history/books/events`), `gap` rows included. `since` and `until` are both required;
  the route names its cursor `meta["cursor"]`, which is lifted onto `.next_cursor` so it pages
  like every other verb.
- `client.fetch_usage(...)` — this account's credit balance, period totals and one page of its
  credit ledger (`GET /v1/usage`). Only the ledger is paged, so the route's page hints are lifted
  onto the returned snapshot as `hasMore` and `nextCursor`.

### Docs

- README gains paper trading, conditional orders (TP/SL), history replay and backtesting sections
  mirroring the public guides.
- Source comments no longer describe paper trading and conditional orders as a dark beta: both
  have been live by plan since 2026-09-11, so `403 PLAN_REQUIRED` is the plan refusal and a 404
  now means the operator kill-switch alone.

## 1.0.0b6 — 2026-09-16

### Added

- `client.webhooks.rotate(endpoint_id)` rotates an endpoint's signing secret and returns the new
  secret once, with `rotatedAt`.

### Fixed

- The server's `retryable` flag is authoritative on 429: an envelope carrying `retryable: false`
  is raised at once (as `RateLimitError` for the rate-limit codes; code-first mapping still
  applies) with `retryable` `False` — no backoff, no second request,
  with or without `retry_on_429`, on the buffered and the streamed (NDJSON) routes alike — and a
  missing flag keeps the retry-once default.

### Changed

- The API key is redacted from every error field (`message`, `exchange`, and `code`, which is
  dropped rather than rewritten when it contains the key so the code-first mapping cannot be
  steered by a secret); non-string diagnostic fields are dropped instead of copied; a
  transport failure no longer chains the raw driver exception into the traceback.
- `FeatureDisabledError` (a 503 carrying a dark-feature code) keeps the server-declared
  `retryable` flag instead of forcing `True`.

## 1.0.0b5 — 2026-09-15

### Added

- `predictefy.backtest`: a replay feed over `GET /v1/history/replay`, Fill Model v1 with fee ports,
  and an event-driven engine; the engine is causal (no look-ahead), prices fees into cash,
  keys replay identity per venue and keeps time order.
- Paper trading methods, priced per order with one fee seam shared with the hosted engine; the
  shared fill model keeps the first-occurrence rule for duplicate price levels,
  never overflows, and floors participation capacity.
- Conditional orders (take-profit / stop-loss): arm, list, cancel, report and the client-fire loop
  with typed triggers and a strict replay footer.
- Cross-venue rows carry the match score fields (`matchScore`, `matchBand`, `matchDifferences`)
  and the qualification check its `differenceKinds` / `matchDeductions`.

### Fixed

- History replay sends the `marketId` selector the API expects, keeps the legacy client protocol,
  and documents both `marketId` errors.

## 1.0.0b4 — 2026-09-04

### Changed

- `EXCHANGES` follows the documented `Exchange` enum again: Smarkets went dark on 2026-09-02 (the
  hosted API answers 404 `EXCHANGE_NOT_AVAILABLE`) and left the enum, so the tuple now lists the 16
  available venues. `client.smarkets` remains as an accessor for source compatibility.

### Docs

- README truth pass from the launch audit: the venue count reads 16 available venues with Smarkets
  noted as implemented-but-dark, every example resolves an `outcomeId` from the venue catalog
  before books, tape, or candles (venue-native tickers are not resolved for you), and examples
  that did not run as written were removed. The PyPI long description is this README, so the
  fixes reach the registry page with this release.

## 1.0.0b3 — 2026-09-02

### Added

- The synchronous client reaches full 23/23 router REST parity with match discovery,
  indicative price comparisons, hedges, verified relationships, caller-supplied
  filters, and the complete typed parameter surface.
- `qualify_discrepancy` exposes the fail-closed eight-check live qualification
  evidence for a stored discrepancy.
- `MarketOutcome` carries all eight price-change windows and tape coverage metadata,
  and market filters accept every window.
- Discrepancy lists accept market expansion and the ten-row live cap, while list and
  qualification responses expose timing metadata.

### Changed

- The package documentation now states that WebSocket streaming is TypeScript-only
  and names the synchronous polling alternatives.

## 1.0.0b2 — 2026-08-17

### Added

- Execution, funding, bridge and catalog operation coverage. The client accepts
  pre-signed artifacts only: it never holds or uses a private key.

### Changed

- `data.predictefy.com` and `exec.predictefy.com` are the canonical hosts. The Railway
  origins stay supported.

### Fixed

- `__version__` reads installed distribution metadata, so it can no longer drift from
  `pyproject.toml`. The published 1.0.0b1 wheel self-reported `0.1.0`; this is the
  first release carrying the fix.
- Venue-state docstrings corrected: pascal, xo and pred are no longer described as
  data-only venues with no trading lane. Pascal's hosted lane is armed for build,
  submit and cancel; xo and predictstreet for build and submit; pred stays darked
  after the venue refused platform-key submits.
- `fetch_webhooks` reads the documented array, and OHLCV and order-book responses keep
  their provenance envelopes.

### Removed

- SuiBets and Baozi left every live surface.

## 1.0.0b1 — 2026-08-10

First real publish to PyPI. See `docs/DEPLOYMENT.md` §6.2.83 for the release record.
