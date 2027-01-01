# Changelog

Notable changes to `@predictefy/mcp`. Dates are UTC. From 1.0.0-beta.18 every release lists its Breaking
Changes and Deprecations first, with a sunset date when one is set, or says None.

## Unreleased

## 1.0.0-beta.28 (2027-01-01)

Requires `@predictefy/sdk` 1.0.0-beta.28.

### Breaking Changes

- Trading Agent tools now require an integer `intervalSeconds` from 60 to 2,678,400
  (one minute to 31 days) for rolling series targets.

### Deprecations

None.

### Changed

- With a Portal session, tool descriptions explain optional backtest progress and how to tell
  when a live run is still selling positions. MCP cannot start Stop-and-Flatten.
- Trade tools support caller-signed Novig V3 requests and skip wallet signing when the venue
  accepts an unsigned relay request.

## 1.0.0-beta.27 (2026-12-30)

Requires `@predictefy/sdk` 1.0.0-beta.27.

### Breaking Changes

None.

### Deprecations

None.

### Added

- `createMcpServer` accepts an optional `portal` connection for hosts with a signed-in Portal
  session. It adds two tools: `agents_preview_backtest` tests an unsaved strategy and saves nothing,
  and `agents_clone_public_template` copies a public template into a private draft. In read-only
  mode, only the preview tool is added.

### Changed

- Lockstep release at `1.0.0-beta.27`, updating `@predictefy/sdk` to `1.0.0-beta.27`.
- The optional `agent_live_readiness` and `agent_live_consent` tools now explain how to use
  `currentTermsVersion` and `currentTermsHash` to accept the live trading terms.
- The standard server has the same tools as before: 77 default and 87 total MCP tools.

## 1.0.0-beta.26 (2026-12-30)

Requires `@predictefy/sdk` 1.0.0-beta.26.

### Breaking Changes

None.

### Deprecations

None.

### Changed

- Lockstep release at `1.0.0-beta.26`, updating `@predictefy/sdk` to `1.0.0-beta.26`. The SDK
  release adds Polymarket deposit wallet signing and Limitless scoped-token trading for direct
  accounts, and fixes direct Pascal order windows and error reporting.
- No tool changes in this release: 77 default and 87 total MCP tools.

## 1.0.0-beta.25 (2026-12-29)

Requires `@predictefy/sdk` 1.0.0-beta.25.

### Breaking Changes

None.

### Deprecations

None.

### Changed

- Lockstep release at `1.0.0-beta.25`, updating `@predictefy/sdk` to `1.0.0-beta.25` (including
  Opinion account list and error handling fixes, 32-bit order salts for direct Predict.fun
  orders, and streamlined SDK request handling, market filtering, and error formatting).
- Documentation, server card metadata, and support guides now reflect the published 77 default /
  87 total MCP tool counts.

## 1.0.0-beta.24 (2026-12-29)

Requires `@predictefy/sdk` 1.0.0-beta.24.

### Breaking Changes

- `exec_submit`, `exec_refresh` and `exec_orders` no longer accept `credentials`, because a tool argument
  is visible to the model, the host transcript and its telemetry. Set
  `PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>` in the MCP server environment instead. **Rotate any venue
  secret you have already sent in a tool call.**
- `exec_prepare`, `exec_cancel` and `exec_modify` refuse an `order` that contains a credential, including
  an authorization or API key header written as a name and value pair or as one string.
- The non-secret fields that `credentials` also carried are now named arguments:
  - `exec_submit`: `action`, `nonce`, `signedTransaction` and `safeAddress`.
  - `exec_refresh`: `owner` and `signer`.
  - `exec_orders`: `owner`, `signer`, `marketId`, `parentMarketId` and `filter`. `owner` selects the
    credentialed read.
- The server refuses to start when `PREDICTEFY_API_URL` (or the `baseUrl` option) is not `https://`, or
  holds credentials, a query or a fragment. Plain `http://` works only on localhost. This address
  receives your API key. The CLI and the hosted server already had this rule. A blank value means unset.

### Deprecations

None.

### Security

- `get_market_traders`, `get_market_holders` and `get_wallet_profile` refuse an id that is blank, padded,
  `.` or `..`, or holds a control character. Such an id could reach a different API route.
- An API key with a newline or space around it is trimmed, so error text that repeats the key is redacted.
- `PREDICTEFY_VENUE_CRED_*` values now work without `PREDICTEFY_EVM_PRIVATE_KEY`, and are redacted from
  tool output in that mode too, including multi-line keys. Secrets of one to three characters are
  redacted wherever they stand alone. Redaction keeps a JSON result valid, so a short secret does not
  replace a bare number in it.
- Error text also hides values labelled with longer credential names, such as `clientSecret` or
  `POLY_PASSPHRASE`. The hosted server's failure log redacts the caller's API key.

### Added

- Pair tools describe `meta.matchQualityDegraded`. It is `true` when match verdicts could not be loaded
  for some pairs, so a `get_discrepancies` page can be missing rows. Older servers omit it.
- 16 Trading Agent Studio tools, registered by default and left out in read-only mode. **The hosted API
  does not serve Trading Agent Studio yet:** requests from these tools return `404` until it is enabled.
  - Templates and strategies: `agents_list_templates`, `agents_get_template`, `agents_list_strategies`,
    `agents_get_strategy`, `agents_validate_strategy`, `agents_fork_template`.
  - Backtests and runs: `agents_list_backtests`, `agents_get_backtest`, `agents_list_runs`,
    `agents_get_run`, `agents_list_run_events`.
  - Stop controls: `agents_halt_run`, `agents_kill_run`, `agents_get_kill_switch`,
    `agents_engage_kill_switch`, `agents_reset_kill_switch`.
  - `agents_halt_run`, `agents_kill_run`, `agents_engage_kill_switch` and `agents_reset_kill_switch`
    return a preview and send nothing unless you pass `confirm: true`.
  - Those four and `agents_fork_template` require an `idempotencyKey` that you choose, with 1 to 200
    printable ASCII characters and no whitespace or commas. The same four need an API key with
    `trade` permission.
  - Runs are alerts or paper simulations. None of these tools can place a real order.
- `get_trades` accepts `cursor` and `marketId`, so an agent can page through older trades. The cursor of
  the next page is now the top-level `nextCursor`, not `meta.nextCursor`.

### Changed

- `exec_refresh` no longer requires `idempotencyKey`, because a refresh is a read. A supplied key is
  still forwarded.
- `server.json` declares the optional `MCP_ENABLE_TRADE` and `MCP_EXEC_BASE_URL` variables.

### Fixed

- With a custom `PREDICTEFY_API_URL`, the trading tools no longer fall back to the hosted execution
  service, which received that deployment's API key. Set `MCP_EXEC_BASE_URL` to use them.
- `exec_submit` relays a cancel that has nothing to sign, such as a Predict.fun order book cancel, and a
  `signedTransaction`, without asking for a `signature`. An order still needs one.
- Hosted Predict.fun orders now use a positive 32-bit integer `salt` to prevent venue rejections.
- When trading is halted, the trading tools report `TRADING_HALTED`. A halted submit was reported as
  unconfirmed. Errors also keep the `reason`, `hint` and `exchange` that the execution service sent.
- `get_trades` no longer returns a cursor that skips rows when a page is shortened to fit.

## 1.0.0-beta.23 (2026-12-25)

Requires `@predictefy/sdk` 1.0.0-beta.23.

### Breaking Changes

- `get_discrepancies` refuses `size` and `venues` without `clusterId`, and refuses list options with
  it. That includes `live`, because a qualification always reads live books. It ignored them before,
  so a list could look filtered when it was not.
- The server refuses to start when `read-only` is passed without its dashes. It ignored the word
  before and started with its write tools.

### Deprecations

None.

### Changed

- The server title and the startup line say "read-only" only in read-only mode, and say when trading
  is on. Both said "read-only" in every mode before.

### Fixed

- `get_platform_metadata` with `kind=mappings` reports how many pairs it sent, and marks a list that
  it cut to 100.
- A `PREDICTEFY_MCP_TIMEOUT_MS` above 2147483647 no longer makes every call time out at once.

## 1.0.0-beta.22 (2026-12-24)

Requires `@predictefy/sdk` 1.0.0-beta.22.

### Breaking Changes

None.

### Deprecations

None.

### Added

- `trade_doctor` checks your trading setup in one read-only call: API key scopes, enabled execution
  venues, which local credentials are set, and the next step for each venue. It is available by
  default and in read-only mode (now 49 tools), but not on the hosted server.

### Changed

- Paper trading tool descriptions and errors now say which keys work: a personal key with the `read`
  or `trade` scope. Errors for a rejected key, a missing scope, or an organization key now say how to
  fix it.
- The `exec_venues` description now says that a `read` or `trade` key can list venues. Preparing and
  submitting real orders still needs `trade`.
- The README now states that `MCP_EXEC_BASE_URL` defaults to `https://exec.predictefy.com`. The
  default itself has not changed.

## 1.0.0-beta.21 (2026-12-23)

Requires `@predictefy/sdk` 1.0.0-beta.21.

### Breaking Changes

- `get_smart_money` now accepts `minScore` only as an integer from 0 to 100, matching the REST API
  trade-score filter.
- `search_markets` and `screen_markets` now reject price-mover sorts and filters that cannot be
  combined. They fail with retryable `409 SNAPSHOT_CHANGED` if the market data changes between
  pages of a multi-page scan.
- `exec_quote` and `get_execution_price` now return an error for an invalid size or a malformed
  price response, and `get_execution_price` also rejects a malformed order book, instead of
  reporting a zero or `NaN` value.

### Deprecations

None.

### Added

- `exec_quote` now returns the age and origin of the order book it used (`bookAsOf`, `bookCached`,
  `bookSynthetic`, and `bookProvenance` when present), and its note reflects them.
- `server.json` now lists the hosted server at `https://mcp.predictefy.com/mcp` with its
  `Authorization` header, so MCP Registry clients can find it.

### Fixed

- List results keep their `meta` fields when the response is shortened to fit the size limit.
- Tool errors now show the error code, HTTP status, retryable flag, reason, exchange, and
  `requestId` when present.
- The `get_smart_money` description now says that results are ordered newest first, not by score.
- The `screen_sports` description and README now explain how prices are ranked net of known fees and
  that quotes below a venue's minimum size never win.

## 1.0.0-beta.20 (2026-12-19)

Requires `@predictefy/sdk` 1.0.0-beta.20.

### Breaking Changes

None. The default tool surface is unchanged.

### Deprecations

None.

### Added

- A hosted remote MCP server is live at `https://mcp.predictefy.com/mcp`. It serves MCP over
  stateless Streamable HTTP at `POST /mcp` and requires a per-request
  `Authorization: Bearer <API key>`. It exposes 46 read tools: the read-only set without `run_sql`
  and `get_funding`.
- `createMcpServer({ toolFilter })`: an optional filter that registers only the tools it accepts.
  Without it, every tool of the selected mode registers as before.
- README documents agent skill installation with `npx skills add docs.predictefy.com`, read-only
  mode (`--read-only` / `MCP_READ_ONLY=true`), the hosted endpoint, and links to the AI-search
  guides.

### Fixed

- Hardened `--read-only` / `MCP_READ_ONLY=true` mode, execution client response bounds and signed
  receipt validation, secret redaction, and local signer checks.

## 1.0.0-beta.19 (2026-12-16)

Requires `@predictefy/sdk` 1.0.0-beta.19.

### Breaking Changes

None. The default tool surface is unchanged.

### Deprecations

None.

### Added

- An opt-in read-only mode: the `--read-only` flag, `MCP_READ_ONLY=true` (or `1`), or
  `createMcpServer({ readOnly: true })`. It registers only the 48 read-only tools: the market-data
  reads plus the `get_account` and `get_usage` reads, which never change your account. It leaves
  out all 10 trade tools, all 9 `paper_*` tools, `get_webhooks`, `manage_webhook` and
  `create_billing_session`. The server refuses to start when read-only mode and trade mode are
  both enabled, when `MCP_READ_ONLY` is set but empty or holds an unrecognized value, or when a
  misspelled `--read-only` flag is passed. A flag counts as misspelled when it starts with `-`,
  is not exactly `--read-only`, and, ignoring case, dashes, underscores and any `=value`, is
  within two typos of `readonly` (a typo is one added, missing, wrong, or swapped adjacent
  letter, so `--raed-only`, `--red-only`, `--read-onyl` and `--readonly` all refuse), contains
  both `read` and `only`, or starts with `read`. Other unrecognized flags are still ignored.
- npm search keywords for prediction-market, MCP and venue terms, and an updated package
  description that names live trading as off by default.
- The `mcpName` field `com.predictefy/prediction-markets` and an Official MCP Registry
  `server.json` for auto-discovery by MCP clients.
- The public SDK repository now includes a Claude Code plugin bundle (`.claude-plugin/plugin.json`,
  `.mcp.json`, and an agent skill) so Claude Code can discover and install the server.

## 1.0.0-beta.18 (2026-12-15)

Requires `@predictefy/sdk` 1.0.0-beta.18.

### Breaking Changes

None.

### Deprecations

None.

### Changed

- The hosted API client treats HTTP 425 Too Early as retryable and reports a maintenance-window
  message instead of a bare `HTTP 425` (#6131).

### Fixed

These hosted API changes need no client code change:

- Polymarket no longer depends on the order book `book_hash` field, which NEX removes on Dec 29,
  and hosted order paths detect max-pUSD approval requirements (#6033).

## 1.0.0-beta.17 (2026-12-11)

Requires `@predictefy/sdk` 1.0.0-beta.17.

### Changed

- No tool changes. Version aligned with `@predictefy/sdk` 1.0.0-beta.17, the first release
  published through npm Trusted Publishing (OIDC) (#5739).

### Fixed

These hosted API fixes need no client code change:

- `pm_scanner_best_odds` fills the row cap with selections quoted on more venues first, then takes
  turns across fixtures (#5744).
- `get_matched_markets` returns the same pairs with lower latency (#5740).

## 1.0.0-beta.16 (2026-12-11)

Requires `@predictefy/sdk` 1.0.0-beta.16.

### Added

- Four read-only PM Scanner Phase 3 tools: `pm_scanner_neg_risk`, `pm_scanner_logical`,
  `pm_scanner_opposing_bids` and the stateless `pm_scanner_futures_hedge` calculator (#5645).

### Fixed

- At the offset cap, `pm_scanner_neg_risk` now suggests `strategy` instead of the `minPairScore`
  filter it rejects (#5653).

## 1.0.0-beta.15 (2026-12-08)

Requires `@predictefy/sdk` 1.0.0-beta.15.

### Added

- Six read-only PM Scanner tools, one per feed: `pm_scanner_arbitrage`, `pm_scanner_middles`,
  `pm_scanner_plus_ev`, `pm_scanner_low_hold`, `pm_scanner_best_odds` and
  `pm_scanner_line_movements` (#5412).
- Opt-in local non-custodial EVM signing for `exec_submit`. It is off by default and turns on only
  when `MCP_ENABLE_TRADE` and `PREDICTEFY_EVM_PRIVATE_KEY` are set in the server env. The key never
  appears as a tool argument (#5481, #5489).

## 1.0.0-beta.14 (2026-12-06)

Requires `@predictefy/sdk` 1.0.0-beta.14.

### Changed

- Version aligned with `@predictefy/sdk` 1.0.0-beta.14. It picks up Polymarket `POLY_1271`
  support, the FAK and FOK order and XO signing fixes, and stricter numeric validation.

## 1.0.0-beta.13 (2026-12-05)

Requires `@predictefy/sdk` 1.0.0-beta.13.

### Added

- `search_markets`, `screen_markets` and `get_catalog_metadata` with `kind=markets` accept
  `incentives`: `any` or a comma-separated list of reward program types. Market answers describe
  the `rewards` object.

### Changed

- Every tool that takes `offset` clamps it to the API's maximum offset, which is 10,000 by default.
  A negative or non-numeric offset becomes 0, and the tool descriptions state the cap.
- The `get_clusters` `volume` sort description says how clusters rank: by the full 24 hour USD
  volume when every leg reports USD, otherwise by a USD estimate, with clusters that have neither
  last.
- Venue notes in `list_venues` use plain sentences.

### Fixed

- `get_arbitrage` stops a cursor walk after 10 pages. A sparse `venue` or `executableOnly` filter
  now returns the rows found so far, `scanCap` and `nextCursor` instead of spending credits until
  the tool timeout.
- An upstream request honors both the tool-call timeout signal and a caller's own abort signal.
  Before, the caller's signal was dropped while a tool call was active.
- The execution client refuses more cloud metadata addresses as its base URL: a metadata hostname
  with a trailing dot, IPv6 link-local addresses and the IPv6 metadata address in any spelling.
  Allowlisted hosts match case-insensitively, with or without IPv6 brackets.
- Truncated tool previews stay within the 50,000-byte UTF-8 limit and keep Unicode characters
  whole, even when JSON escaping adds bytes.
- The execution client releases unread response bodies when JSON decoding fails.

### Security

- Execution and trader requests reject HTTP redirects before sending a request to the target.
  Configure each base URL to serve its API routes directly.

## 1.0.0-beta.12 (2026-11-09)

Requires `@predictefy/sdk` 1.0.0-beta.12.

### Added

- `get_sports_launches` reads the static launch answer: launch status per sport (`launched` or
  `preview`), the launch record with per-venue `venueJoins`, and the soccer settlement disclosure.
  The default surface is now 50 tools: 41 read, intelligence and platform tools plus 9 paper
  tools; 60 with execution.
- `get_usage` reads the API account's credit balance, current-period usage and credit ledger.
- `get_clusters` accepts `status` (open, closed or all) and `includeRawMatches`. Market clusters
  accept the `volume` sort and expose `volume24hUsd`, `closedAt` and `createdAt`.
- Market list tools accept `undated`, `ids`, `updatedAfter` and the `updatedAt` sort. Event lists
  accept the event search profiles and aggregate markers.

### Changed

- Read-tool input schemas are strict. An undeclared argument returns `InvalidParams` naming the
  key and listing the arguments the tool accepts, instead of a silently unfiltered page.
- Every list filter is applied end to end or refused with a tool error. `search_markets`,
  `screen_markets` and `filter_catalog` filter locally over rows they already hold, so price and
  price-change filters work on every plan. `get_events` keeps its profile controls declared but
  refuses them with a tool error naming the plain filters that do work.
- Price and price-change bounds reach the server where the route expresses them exactly. The rest
  stay in a bounded page walk with `meta.localFilter`, a row and time cap, and a continuation
  offset.
- `get_events` accepts `cursor`. Dropped pages resume in the request's paging mode, and cursor
  pages return resume and replay fields.
- `get_events`, `get_event` and `get_catalog_metadata` with `kind=events` keep fitting payloads
  whole and cap member markets with `marketsShown`, `marketsTotal` and `omittedMarketIds`.
- Pair tools describe `matchQuality` and `meta.matchQualityTruncated`; market tools describe
  `displayLabel` and `displayShortLabel`; list tools state the close-bound echo rule.
- The declared `@modelcontextprotocol/sdk` floor is `^1.31.0`.
- A bounded page from a server that does not echo the applied close bounds is refused with
  `CLOSE_BOUNDS_IGNORED`.

### Fixed

- A list page cut to the 50,000-byte response budget no longer skips rows. An oversized page is
  fetched again at the largest fitting limit, and the response's own continuation key continues
  exactly after the last row shown. A page that still does not fit withholds its cursor and names
  the resume offset or restart, and every reduced page carries `page.limitReduced` and a
  `truncated` note.
- `get_account` reads of Polymarket and Limitless open orders and fills answer the hosted API's
  `ACCOUNTS_UNSUPPORTED` instead of a local `VALIDATION_ERROR` asking for accountId `owner`.

## 1.0.0-beta.11 (2026-10-06)

Requires `@predictefy/sdk` 1.0.0-beta.11.

### Added

- `get_fixture_price_history` reads recorded prices with a default `1h` interval and whole-series
  truncation at the response budget; the default tool count is now 48.
- `get_arbitrage` accepts USD `stake`, validates cents locally and walks pages of at most 100 rows;
  allocations or refusal reasons pass through, with no added credits.
- `get_matched_markets` takes `pairVenues`: only pairs whose both legs are on the listed venues, at
  least two venues, browse only. The server answers 400 naming any venue it does not serve, and the
  tool refuses a page unless the server echoes exactly the venues it applied (`meta.pairVenues`).
  Needs the 2026-10-05 reads server or later; against an older server, `pairVenues` calls
  are refused.
- `search_markets`, `screen_markets`, `get_events` and `get_catalog_metadata` (markets and events) take
  `closeAfter` and `closeBefore`; other catalog kinds refuse them, and a page from a server that ignored
  the bounds is refused with `CLOSE_BOUNDS_IGNORED`.

### Changed

- The `get_discrepancies` expanded-market description names `imageResolved`, `imageSource` and
  optional `volume24hSource`, with an OpenAPI contract check.
- Hosted data API can gzip with `Accept-Encoding: gzip` when enabled; SDK decoding is automatic.
  Page responses are otherwise unchanged.

## 1.0.0-beta.10 — 2026-09-29

Requires `@predictefy/sdk` 1.0.0-beta.10.

Sports is live from 2026-09-29. The `ROUTE_NOT_FOUND` handling stays for deployments with it
switched off; the sports tool descriptions, error hint and README now say so instead of describing
a dark launch.

### Added

- Sports reads: `get_sports_facets` (cascade, competitions or teams), `get_sports_screen`,
  `get_fixtures`, `get_fixture`, and `compare_fixture_prices`. All register while dark and
  preserve `ROUTE_NOT_FOUND` with a deployment hint, without retrying, probing, caching a
  dark verdict, or inventing empty results. Screen pages default to 5 rows (max 25), fixture
  lists to 20 (max 100), and cascades require a competition. Byte-budget truncation withholds
  page cursors to avoid skipping unseen rows. Requires the SDK release that adds the sports
  verbs. No server change.
- With them the default surface is 47 tools — 38 read, intelligence and platform tools plus the
  nine paper tools — beside the 10 execution and collateral tools that still require
  `MCP_ENABLE_TRADE`.
- `exec_orders` accepts optional `credentials` for `kind=positions` and `kind=balance`: caller
  venue credentials used once for a POST read and never stored; omitting them keeps GET, and any
  other kind refuses them.
- Sends a User-Agent of the form `predictefy-<name>/<version>`.

### Changed

- `list_venues` lists Pascal's public account resources by Solana owner address (balances as free
  collateral only, signed positions, open orders, fills; keyless) instead of "no account
  resources".

## 1.0.0-beta.9 — 2026-09-18

Requires `@predictefy/sdk` 1.0.0-beta.9.

### Added

- Nine paper-trading tools, one per SDK verb: `paper_account`, `paper_reset_account`,
  `paper_place_order`, `paper_list_orders`, `paper_get_order`, `paper_cancel_order`,
  `paper_list_fills`, `paper_positions`, `paper_portfolio`. They register beside the platform
  tools rather than behind `MCP_ENABLE_TRADE`, because a simulated order reaches no venue and
  moves no money, so that flag would gate nothing; the API still decides who may call them
  (`trade` scope on the key, plus the plan's cap on open orders). `paper_reset_account` previews
  unless `confirm: true` — it is the one irreversible call here — and `paper_place_order` requires
  a caller-chosen `idempotencyKey` that is never minted for the caller, so a retry replays the
  stored order instead of placing a second one. A known refusal is re-thrown with an actionable
  note naming the `trade` scope, the plan, the open-order cap or the outcome with no live book.
- With them the default surface is 42 tools — the 33 read, intelligence and platform tools plus
  the nine paper tools — beside the 10 execution and collateral tools that still require
  `MCP_ENABLE_TRADE`.

### Changed

- `get_arbitrage` documents `legs.*.selection`: a sports row with an outcome-level mapping names
  the real-world outcome each leg buys (`"home"`, `"away"`, `"over"`, `"under"`). The field is
  absent elsewhere and never affects gating.

## 1.0.0-beta.8 — 2026-09-16

Requires `@predictefy/sdk` 1.0.0-beta.8.

### Added

- `manage_webhook` accepts `action: "rotate"`: it previews by default, states the immediate
  cut-over and the zero-downtime second-endpoint procedure, and rotates only with
  `confirm: true`, returning the new secret once.

### Changed

- Errors surfaced through the SDK honour the server's `retryable` flag on rate limits and never
  carry the API key in any field.

## 1.0.0-beta.7 — 2026-09-14

Requires `@predictefy/sdk` 1.0.0-beta.7.

### Changed

- Trade and collateral-artifact tools are OFF by default. `MCP_ENABLE_TRADE=true` or `1`
  registers the ten gated tools; unset, `false` and any other value keep them off. A
  trade-scoped API key is still required to execute.
- Cross-venue rows returned through the SDK carry the match score fields (`matchScore`,
  `matchBand`, `matchDifferences`).

## 1.0.0-beta.6 — 2026-09-04

Requires `@predictefy/sdk` 1.0.0-beta.6.

### Fixed

- `list_venues` returns the 16 available venues; a venue that is implemented but dark (Smarkets)
  carries `dark: true`, keeps an honest note, and is excluded from `PRODUCT_VENUES`, so agents
  are no longer told a dead venue has depth. The tool description derives its count from the
  same array as the payload.

### Changed

- Package metadata: `homepage`, `repository` (with `directory`) and `bugs`.
- README: the `screen_markets` row, the correct count of 33 default tools, and a release-status
  line next to the install command.

## 1.0.0-beta.5 — 2026-09-02

Requires `@predictefy/sdk` 1.0.0-beta.5.

### Added

- `screen_markets` screens one venue or the cross-venue router and filters all
  eight price-change windows; market tools also surface the window values and tape
  coverage metadata.
- `get_arbitrage` accepts a venue filter and limits up to 500, walks cursor pages
  through filter-empty results, and reports REST snapshot `asOf` with an honestly
  unavailable `seq`.
- `get_discrepancies` can expand market metadata, enforces the tighter ten-row live
  cap, and carries list and qualification timing metadata.

### Changed

- Published execution-origin guidance now names the canonical
  `exec.predictefy.com` host instead of the deleted Railway origin.
- The README adds agent-onboarding paths and corrects the public counts to 17
  venues, 33 default tools, and 43 tools with execution enabled.

### Fixed

- Discrepancy qualification consumes the API's standard success envelope through
  the SDK, preserving the qualification payload returned by `get_discrepancies`.

## 1.0.0-beta.4 — 2026-08-25

Requires `@predictefy/sdk` 1.0.0-beta.4.

### Changed

- Lockstep release with the SDK: market surfaces now carry the windowed
  `priceChange1h`/`priceChange7d` fields from the beta.4 types.

## 1.0.0-beta.3 — 2026-08-17

Requires `@predictefy/sdk` 1.0.0-beta.3.

### Changed

- `data.predictefy.com` and `exec.predictefy.com` are the canonical hosts. The Railway
  origins stay supported.
- PredictStreet exposes a public tape and both native history series.
- Smarkets exposes a contract-keyed public trades tape.
- Gemini reports real order-book depth and is arb-eligible for the first time.

### Fixed

- Venue-state claims in the `venues` tool corrected with their arming dates — xo and
  pred are no longer described as data-only.
- Myriad's `/has` no longer collapses to AMM: the venue-level advertisement probes the
  best model while qualification and capture stay conservative.
- Coverage-truth corrections from the sixteen-venue parity campaign.

### Removed

- SuiBets and Baozi left every live surface.

## 1.0.0-beta.2 — 2026-08-10

First published beta line. See `docs/DEPLOYMENT.md` §6.2.83 for the release record.
