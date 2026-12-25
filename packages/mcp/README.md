# @predictefy/mcp

Guardrailed [Model Context Protocol](https://modelcontextprotocol.io) interface to
[Predictefy](https://predictefy.com), the unified prediction-market intelligence and
execution infrastructure. It gives AI agents one normalized tool surface over **16
served venues** (Polymarket, Kalshi, Opinion, Hyperliquid, Limitless,
Polymarket US, Myriad, Gemini, Rain, PredictFun, SX Bet, Pascal, XO Market, PRED,
PredictStreet, Novig). Smarkets is implemented but not served on this deployment, with no agreement:
every `/api/smarkets/…` read answers `404 EXCHANGE_NOT_AVAILABLE`, so it is not served here.

> **Release status:** `@predictefy/mcp@1.0.0-beta.23` is published on npm. `npx -y @predictefy/mcp`
> tracks `latest`, which moves while the beta line moves: pin an exact version in a client config.

It is a thin client over the **hosted** Predictefy API via `@predictefy/sdk` — it holds no
database connections — and it reaches **every REST capability family**: catalog, books, history,
cross-market intelligence, Trader Intelligence, Data Feeds, accounts, funding, platform
singletons, enterprise SQL, webhooks, and billing.

The default surface is **61 tools**: 52 read, intelligence and platform tools plus 9 paper-trading tools, spanning catalog, books, history, cross-market intelligence,
Trader Intelligence, Data Feeds, accounts, funding, platform singletons, enterprise SQL, webhooks,
and billing — including two account-scoped writes (`manage_webhook`, `create_billing_session`) that
touch only the caller's own account through the caller's own key. Both are annotated as writes
rather than hidden behind a read-only hint, and both preview unless passed `confirm: true` / an
explicit session request.

A separately gated **10-tool execution and collateral surface** covers trading and anything that
returns a signable, collateral-moving artifact; see
[Execution and collateral](#execution-and-collateral-separately-gated). With it disarmed the server genuinely
cannot trade or move collateral — not one tool returns a transaction to sign.

## Using an LLM or building an agent?

Install the Predictefy Agent Skill for AI coding agents (Claude Code, Codex, Cursor, and other compatible tools):

```bash
npx skills add docs.predictefy.com
```

Predictefy's MCP server exposes **71 tools**: **52 read, intelligence, and platform tools** plus **9 paper-trading tools** across
**16 served prediction-market venues** (treating price gaps as indicative price discrepancies), plus
**10 guardrailed execution tools** when explicitly enabled with `MCP_ENABLE_TRADE=true` or `1`. Run `npx -y @predictefy/mcp` with a free API key from
[portal.predictefy.com/keys](https://portal.predictefy.com/keys). Pass `--read-only` / `MCP_READ_ONLY=true` to register only **49 read-only tools** (zero trading, paper-trading, webhook, or billing surfaces); this restricts which tools are registered and does not replace `PREDICTEFY_API_KEY` authentication. For a zero-install option, the live hosted endpoint `https://mcp.predictefy.com/mcp` exposes **46 read tools** with `Authorization: Bearer pk_...` authentication.
For prompt-based context without tool calls, paste `https://docs.predictefy.com/llms.txt` into your LLM.

Guides:

- [MCP server for Polymarket and Kalshi](https://docs.predictefy.com/guides/mcp-polymarket-kalshi/)
- [AI agents guide](https://docs.predictefy.com/guides/agents/)

## Quick start

```bash
PREDICTEFY_API_KEY=pk_... npx @predictefy/mcp
```

The package requires `@modelcontextprotocol/sdk` 1.31 or later.

### Claude Desktop / Claude Code

```json
{
  "mcpServers": {
    "predictefy": {
      "command": "npx",
      "args": ["-y", "@predictefy/mcp"],
      "env": {
        "PREDICTEFY_API_KEY": "pk_your_key_here"
      }
    }
  }
}
```

Claude Code one-liner:

```bash
claude mcp add predictefy -e PREDICTEFY_API_KEY=pk_your_key_here -- npx -y @predictefy/mcp
```

### Setup modes

- **Read-only (default):** use a `read`-scoped `PREDICTEFY_API_KEY` with `MCP_ENABLE_TRADE` unset
  or `false`.
- **Read-only mode (opt-in, zero trading or write surfaces):** add `--read-only` to the args, or
  set `MCP_READ_ONLY=true` (or `1`). Only the **49 read-only tools** register: market-data,
  sports, cross-venue intelligence, Trader Intelligence, Data Feeds, PM Scanner, `run_sql`,
  `get_funding`, `get_account`, `get_usage`, and `trade_doctor`. All 10 trade tools, all 9 `paper_*` tools,
  `get_webhooks`, `manage_webhook`, and `create_billing_session` are omitted. An empty, blank,
  or unrecognized `MCP_READ_ONLY` value, or a typo of `--read-only` (such as `read-only` without the
  dashes), refuses to start. If trade
  mode is also enabled (`MCP_ENABLE_TRADE=true` or `1`, or `enableTrade: true`), the server
  refuses to start. Programmatic callers pass `createMcpServer({ readOnly: true })`.
  (The live hosted remote endpoint `https://mcp.predictefy.com/mcp` below exposes **46 read
  tools**: this same read-only set minus `run_sql`, `get_funding`, and `trade_doctor`, requiring
  `Authorization: Bearer pk_...`.)

```json
{
  "mcpServers": {
    "predictefy": {
      "command": "npx",
      "args": ["-y", "@predictefy/mcp", "--read-only"],
      "env": {
        "PREDICTEFY_API_KEY": "pk_your_key_here",
        "MCP_READ_ONLY": "true",
        "MCP_ENABLE_TRADE": "false"
      }
    }
  }
}
```

- **Paper trading:** use a personal `PREDICTEFY_API_KEY` with the `read` or `trade` scope, and leave
  `MCP_ENABLE_TRADE` unset or `false`, to use the 9 paper tools without registering execution tools.
  Organization keys cannot paper trade. Read-only mode (`--read-only`) removes the paper tools.
- **Opt-in local-signed live trading:** set a `trade`-scoped `PREDICTEFY_API_KEY`,
  `MCP_ENABLE_TRADE=true` (or `1`), and `PREDICTEFY_EVM_PRIVATE_KEY` in the local MCP process
  environment, plus optional env-only `PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>` variables matching
  the CLI convention:

```json
{
  "mcpServers": {
    "predictefy": {
      "command": "npx",
      "args": ["-y", "@predictefy/mcp"],
      "env": {
        "PREDICTEFY_API_KEY": "pk_live_trade_scoped_key",
        "MCP_ENABLE_TRADE": "true",
        "PREDICTEFY_EVM_PRIVATE_KEY": "0xYOUR_LOCAL_EVM_PRIVATE_KEY",
        "PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY": "your_clob_api_key",
        "PREDICTEFY_VENUE_CRED_POLYMARKET_API_SECRET": "your_clob_api_secret",
        "PREDICTEFY_VENUE_CRED_POLYMARKET_API_PASSPHRASE": "your_clob_api_passphrase"
      }
    }
  }
}
```

## Environment

| Variable                                | Default                       | Purpose                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PREDICTEFY_API_KEY`                    | -                             | API key sent as `Authorization: Bearer …`.                                                                                                                                                                                                                                                                                                                                            |
| `PREDICTEFY_API_URL`                    | `https://data.predictefy.com` | Hosted API origin override.                                                                                                                                                                                                                                                                                                                                                           |
| `PREDICTEFY_MCP_TIMEOUT_MS`             | `15000`                       | Per-tool-call time budget (ms).                                                                                                                                                                                                                                                                                                                                                       |
| `PREDICTEFY_API_MAX_OFFSET`             | `10000`                       | The API's direct-offset cap; `page.resumeOffset` stays within it. Must match the API's maximum offset setting when self-hosting. An integer from 1000 to 1000000; any other value refuses to start.                                                                                                                                                                                   |
| `MCP_ENABLE_TRADE`                      | `false`                       | Trade and collateral-artifact tools default off. Only `true` or `1` registers the ten gated tools; unset, `false`, and other values keep them off.                                                                                                                                                                                                                                    |
| `MCP_READ_ONLY`                         | `false`                       | Opt-in read-only mode, the same as the `--read-only` flag. `true` or `1` registers only the 49 read-only tools, which include the `get_account`, `get_usage` and `trade_doctor` reads: no trade, `paper_*`, webhook or billing tools. `false`, `0` and unset leave it off. An empty or blank value refuses to start, as does any other value or combining it with `MCP_ENABLE_TRADE`. |
| `MCP_EXEC_BASE_URL`                     | `https://exec.predictefy.com` | Execution service origin. When unset, `exec_*` tools send your API key, signed orders and venue credentials to Predictefy's hosted service, even with a custom `PREDICTEFY_API_URL`. Set it to use your own trusted service: a valid `http(s)` URL, never a cloud-metadata or link-local address. `trade_doctor` differs (see its notes below).                                       |
| `MCP_EXEC_ALLOWED_HOSTS`                | - (any non-metadata host)     | Optional comma-separated host allowlist for `MCP_EXEC_BASE_URL` (stricter mode).                                                                                                                                                                                                                                                                                                      |
| `PREDICTEFY_EVM_PRIVATE_KEY`            | unset                         | Optional env-only EVM private key for local in-process signing. Activates only when `MCP_ENABLE_TRADE=true` or `1`; when unset, `exec_prepare` and `exec_submit` stay in manual external-signature mode. Never accepted as a tool input or echoed in output.                                                                                                                          |
| `PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>` | unset                         | Optional env-only venue credentials attached on local-signed `exec_submit` calls (matching CLI naming, e.g. `PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY`). Never accepted as a tool input and redacted from all tool output.                                                                                                                                                            |

## Tools

Every REST capability family is reachable through MCP. Tools are **grouped and parameterized** —
one tool covers a family of related routes through a `kind`/`scope` enum — so the surface stays
readable to an agent instead of exploding into one tool per endpoint.

Because a grouped tool shares one schema across its kinds, a parameter the chosen `kind` cannot
honor is **refused with an error naming it**, never silently dropped: an agent must never read an
unfiltered or unpaged result as if its filter had applied.

### Sports (live since 2026-09-29)

- `get_sports_launches`: launch status per sport, `launched` or `preview`, with the launch
  record (venues, venue count, per-venue join dates in `venueJoins`, served pairs at the audited
  launch snapshot) and the soccer settlement disclosure. Read the record; do not infer a launch
  from a sport name.
  `launchStatus` is a label, not a filter: preview sports are served too.
- `get_sports_facets`: `kind=competitions` lists ids, `kind=cascade` requires a
  `competition`, and `kind=teams` accepts `query` for team discovery.
- `get_sports_screen`: a cross-venue sports price comparison grid. Defaults to 5 rows,
  capped at 25; filter by competition, market type, period, line, team, window or venues.
- `get_fixtures`: fixture identity and available blocks. Defaults to 20 rows, capped at
  100; accepts a single `venue`, a team id, window and status filters.
- `get_fixture`: one fixture's identity and market blocks by `fixtureId`.
- `compare_fixture_prices`: all lines for a fixture's market type, period and team slot,
  with venue and average-weight filters. It has no `line` parameter.
- `get_fixture_price_history`: recorded History-database prices for one fixture market block.
  Off by default on the hosted service within the sports family; metered at
  the history weight. The default `interval` is `1h`. The 50KB budget drops whole series and
  retains `history` and `meta`; when `truncated` is true, narrow `venues`/`from`/`to` or coarsen
  `interval`.

These reads register without an environment gate. The first six are live and metered;
price history is off by default. If a deployment
switches sports off, `ROUTE_NOT_FOUND` explains that sports is not switched on and the call was
not charged. The screen has a second switch,
so catalogue reads can work while it remains off. History has its own second switch and beta
allowlist, named in its `ROUTE_NOT_FOUND` hint. No availability probe, cached unavailable verdict,
404 retry or fabricated empty result is used. Missing fixtures and blocks get distinct hints.

Every payload retains `meta`. Pages retain `page` and an available `nextCursor`; if the
50KB budget drops rows, the cursor is withheld with `cursorWithheld` and `truncated` markers.
Repeat the page with a lower `limit` or fewer `venues` to avoid skipping unseen rows.
Complete-set sports arrays (`get_sports_facets`, `get_fixture`, `compare_fixture_prices`,
`get_fixture_price_history`) have no cursor; when sliced they carry `returned`, `total` and a
`narrowHint` naming an input that narrows the next call.

This is a price comparison, not an arbitrage claim. `avg`, `fair`, `edge` and `hold` are
Predictefy's own definitions: `fair` averages each qualified venue's no-vig probabilities, and
`edge` is `fair / best - 1`, which may be negative. Catalog, stale, and sub-minimum cells never
win `best`; unknown fees fall back to gross and set `edgeOnGross` only when no verified-net live
quote is available. Check `meta.degraded` and cell freshness. Fixture status `final` means our
keyed markets closed, not a settlement claim.

### Market data

| Tool                   | What it does                                                                                      | Server-side caps             |
| ---------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------- |
| `list_venues`          | The 16 served venues plus the one not served, with capability notes (book tier, trades tape).     | — (static, no upstream call) |
| `search_markets`       | Text search over markets on one venue, or ALL venues when omitted.                                | max 100 rows                 |
| `screen_markets`       | Screen markets with catalog filters and price-change windows (server bounds plus a bounded walk). | max 100 rows                 |
| `get_market`           | One market by `venue` + `marketId` (or `slug`).                                                   | 50KB response budget         |
| `get_events`           | Event-shaped listings on one venue or ALL venues; accepts `cursor` for pagination.                | max 100 rows                 |
| `get_event`            | One event (with markets) by `venue` + `eventId` (or `slug`).                                      | 50KB response budget         |
| `get_orderbook`        | Live order book for one outcome (`venue` + `outcomeId`).                                          | depth clamp 100 when asked   |
| `get_orderbooks`       | Many books in ONE call (`outcomeIds` csv) → outcomeId → book map.                                 | max 100 ids                  |
| `get_ohlcv`            | OHLCV candles (`resolution` `1m`/`1h`/`1d`, optional `start`/`end`).                              | max 5000 candles             |
| `get_trades`           | Recent public trades tape where the venue exposes one.                                            | max 100 rows                 |
| `get_catalog_metadata` | `kind`: categories, tags, series, event-metadata, capabilities (`has`), paginated pages.          | max 100 rows                 |
| `get_execution_price`  | Stateless VWAP calculator over a book you pass (`detailed` adds the partial-fill breakdown).      | 50KB response budget         |
| `filter_catalog`       | Pure stateless filter over market/event rows you pass in, applied inside the MCP.                 | 50KB response budget         |
| `get_feed_data`        | Reference feeds (Binance/Chainlink) — `kind`: list, markets, ticker(s), ohlcv, oracle, history.   | candles 5000 / rows 100      |

`search_markets` and `screen_markets` take the same `price` and `priceChange1m..30d` range
arguments, and `filter_catalog` takes a full criteria object. `price` with `outcome: "yes"` and
`priceChange24h` with `outcome: "yes"` and no `max` reach the server as `priceMin`/`priceMax`
and `priceChange24hMin`. Each forwarded bound is the tighter of the range form and the existing
scalar argument. The API evaluates `priceChange24hMin` on its movers list, which takes a narrower
filter set: combining `priceChange24h` with text search or a taxonomy filter returns the API's
`NOT_SUPPORTED` error naming the extra parameter. Every other side or bound, including the seven
other windows, runs **inside the MCP** over a bounded page walk: at most 10 upstream pages,
1,000 scanned rows or 8 seconds, stopping early at the requested match count. A walk response
carries `meta.localFilter`
(`scope: "page-walk"`, `pagesScanned`, `rowsScanned`, `matched`, `unfilteredTotal`, `exhausted`,
`scanCap`, `elapsedMs`); `page.total` is the API's unfiltered total and never the match count,
and `page.resumeOffset` continues the walk while `exhausted` is false. `filter_catalog` filters
the rows you pass with no network call. Nothing here calls the hosted bulk filter route, so the
filters apply on every plan.

Read-tool arguments are strict: an undeclared argument returns `InvalidParams` naming the key
and listing the arguments the tool accepts, never a silently unfiltered page. `get_discrepancies`
and `get_smart_money` declare `tags` and refuse it with a tool error naming `category` as the
working alternative.

### Close-date bounds and echoes

`search_markets`, `screen_markets`, `get_events`,
and `get_catalog_metadata` with `kind: "markets"` or `kind: "events"` accept `closeAfter` and
`closeBefore`. Supply strings containing epoch milliseconds, `YYYY-MM-DD` (UTC midnight), or
RFC 3339 timestamps with `Z` or a `+HH:MM`/`-HH:MM` offset. Bounds are exclusive; undated markets
are excluded, and events contain only matching member markets. Other catalog metadata kinds
reject these bounds.

The close-bound echoes sit in page `meta`
beside `meta.asOf` and `meta.provenance`. Each field is present exactly when its matching query parameter
was supplied and accepted. The echo is the parsed bound applied by the server, normalized to
UTC ISO with millisecond precision: `2026-10-05` becomes `2026-10-05T00:00:00.000Z`.
Unsupplied bounds add no echo. First, continuation, and empty pages follow the same rule;
equal bounds return an empty page with both echoes.

The TypeScript client refuses pages with missing
or different requested echoes, or echoes for unsent bounds, with non-retryable `CLOSE_BOUNDS_IGNORED`.
These tools reuse the TypeScript SDK guard. Missing, null, non-string, misplaced, or mismatched
requested echoes raise `CLOSE_BOUNDS_IGNORED` internally with status `0` and `retryable: false`,
naming the metadata field. MCP returns `isError: true` with that code and message, without
exposing the rejected page. Correct echoes retain existing row validation. Keep bounds on
continuation requests. Older servers omit echoes, so bounded tool calls refuse their pages;
calls without bounds remain compatible.

### Intelligence

| Tool                    | What it does                                                                                                                                                                                                                                         | Server-side caps                           |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `get_matches`           | Cross-venue matches — `scope`: market, event, or related (subset/superset edges).                                                                                                                                                                    | max 100 rows                               |
| `get_matched_markets`   | Browse matched pairs by INDICATIVE price difference.                                                                                                                                                                                                 | max 100 rows                               |
| `compare_market_prices` | One anchor across venues — `kind`: venues (per-venue prices) or hedges (opposite-side).                                                                                                                                                              | max 100 rows                               |
| `get_clusters`          | Cross-venue clusters — `kind`: canonical (`/v1/clusters`, +`clusterId` for detail), market, event.                                                                                                                                                   | max 100 rows                               |
| `get_discrepancies`     | Indicative discrepancies; `clusterId` + `size` runs the fail-closed live qualification.                                                                                                                                                              | max 100; live 10                           |
| `get_arbitrage`         | Fully gated live-book execution analysis at a size; `executableOnly` serves only passing rows. Optional positive USD `stake` (at most 2 decimals, up to 1,000,000) is off by default on the hosted service; rows gain `stake` with no added credits. | max 500 returned rows; stake pages max 100 |

### Trader intelligence

| Tool                 | What it does                                                              | Server-side caps     |
| -------------------- | ------------------------------------------------------------------------- | -------------------- |
| `get_market_traders` | Wallet-attributed trades for one market, with keyset pagination.          | max 100 rows         |
| `get_market_holders` | Top holders per outcome for one market.                                   | max 100 rows         |
| `get_leaderboard`    | Venue profit/volume/score rankings, or cross-venue score rankings.        | max 100 rows         |
| `get_wallet_profile` | Venue-scoped wallet statistics, score, factors, category, and provenance. | 50KB response budget |
| `get_wallet_trades`  | One wallet's venue-scoped trade history, keyset-paged.                    | max 100 rows         |
| `get_smart_money`    | Ranked notable scored trades with venue/wallet/market/category filters.   | max 100 rows         |

### Accounts, funding, and platform

| Tool                     | What it does                                                                                                                                | Server-side caps     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `get_account`            | Venue account resources, `kind`: capabilities, snapshot, balances, positions, open-orders, fills.                                           | max 100 rows         |
| `get_funding`            | Funding/bridge INFO, `kind`: requirements, bridge-status. Artifact-bearing reads are gated.                                                 | 50KB response budget |
| `get_platform_metadata`  | `kind`: portfolio (public address valuation), mappings, venue-metrics.                                                                      | 100 mapping pairs    |
| `run_sql`                | One read-only SQL statement. Needs an API key with the `sql` scope (enforced server-side).                                                  | 50KB response budget |
| `get_usage`              | API account behind the key: credit balance, period usage and ledger, not a venue wallet.                                                    | max 100 rows         |
| `trade_doctor`           | Read-only trading setup check: API key scopes, enabled execution venues, which local credentials are set, and the next step for each venue. | None                 |
| `get_webhooks`           | This account's webhook endpoints (`kind=endpoints`) or one endpoint's deliveries.                                                           | max 100 rows         |
| `manage_webhook`         | **Write.** `action=create` / `action=delete` / `action=rotate`. All need `confirm:true`.                                                    | -                    |
| `create_billing_session` | **Write.** Opens a Stripe session URL, `kind`: checkout, subscribe, portal. Buys nothing itself.                                            | -                    |

`manage_webhook` and `create_billing_session` are the only non-execution tools that write. Both
touch **only the caller's own account through the caller's own key**, and both are annotated
honestly (`readOnlyHint: false`, and `destructiveHint: true` on the delete-capable one) rather than
hidden behind a read-only hint. `manage_webhook` **previews create, delete, and rotate** unless passed
`confirm: true`, so an accidental call cannot register, delete, or rotate an endpoint.
Create and rotate return the signing secret ONCE.

`trade_doctor` takes no arguments and needs no signing key. For each venue the execution service has
enabled, it returns `armed`, `buildable`, `credentials`, `wallet_signer`, `approvals`, `funding` and
`nextStep` (a fixed code and a link):

- `present` means the environment variable is set. It does not prove the credential works.
- `approvals` and `funding` are always `unknown`, because the tool does not check them.
- `issues` lists anything it could not read. An empty venue list with an issue does not mean that no
  venue is available.
- A venue that refuses submission gets a `VENUE_SUBMIT_DISABLED` or `VENUE_ARTIFACT_BOUNDS_DISABLED`
  issue that names the venue. You cannot fix either one from your setup.
- With a custom `PREDICTEFY_API_URL`, set `MCP_EXEC_BASE_URL` too. Otherwise the tool skips the venue
  check, so your API key is not sent to the hosted execution service.
- It never returns a secret value or a wallet address.

The Stripe **webhook callback** route is deliberately not exposed: it is an inbound provider
callback with no client meaning (the TypeScript SDK omits it too).

## Execution and collateral (separately gated)

A guardrailed **10-tool execution and collateral surface** is off by default as of 2026-09-14.
Set `MCP_ENABLE_TRADE=true` or `1` to register it alongside the 61 default tools.
New API keys default to `read`; opt into trading for the key in the console before using
trade-scoped execution routes. `exec_venues`, `exec_quote`, `prepare_funding`, and
`get_funding_artifacts` also work with a `read` key; the rest need the `trade` scope.
`MCP_ENABLE_TRADE=false` disables the gated tools.
They reach the **isolated** execution service
(a separate origin from the reads API) over HTTP, never in-process, and follow the
mandated **split** (search / quote / prepare / submit — **no one-shot spend**).

Everything that can trade, or that hands back a signable collateral-moving artifact, lives here —
including the funding reads (`get_funding_artifacts`) whose responses carry unsigned transactions.
That is what makes the disarmed claim exact: with this surface off, no registered tool returns a
transaction to sign. Purely informational funding lookups stay on the ungated `get_funding`.
One honest caveat: `get_funding kind=bridge-status` relays the bridge provider's status payload verbatim (thin-client), so its artifact-freedom is provider-shaped rather than structurally enforced by Predictefy.

| Tool                    | What it does                                                                                                                    | Guardrail                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `exec_venues`           | Which venues are armed right now (build/submit/cancel/modify per venue).                                                        | Read-only; `read` or `trade` scope                                                                                               |
| `exec_quote`            | Preview VWAP fill price + notional against the live book. Pure read, no state.                                                  | Nothing built/signed/submitted; indicative                                                                                       |
| `exec_prepare`          | Build an **UNSIGNED** venue order via the exec service (`artifactDigest` + optional `localSignerAvailable`/`localSignerOwner`). | `trade` scope + server-side spend caps; server holds no key                                                                      |
| `exec_submit`           | Relay an externally signed order, or sign locally in-process when configured and `signature` is omitted.                        | **Dry-run by default** (`confirm:true` to submit); `trade` scope; idempotency key; verifies `artifactDigest` + `/v1/exec/venues` |
| `exec_cancel`           | Build an **UNSIGNED** cancel intent. Cancels nothing on its own.                                                                | Sign it yourself, then relay with `exec_submit`                                                                                  |
| `exec_modify`           | Build an **UNSIGNED** modify intent for a resting order.                                                                        | Sign it yourself, then relay with `exec_submit`                                                                                  |
| `exec_refresh`          | Re-read one execution's status from the venue with a transient credential.                                                      | Credential used for the call only, never stored                                                                                  |
| `exec_orders`           | `kind`: order, list, trades, positions, balance — this account's exec state.                                                    | Read-only; max 100 rows                                                                                                          |
| `prepare_funding`       | Build **UNSIGNED** collateral steps / open a bridge session / report a payment.                                                 | Nothing signed or broadcast; you sign and send                                                                                   |
| `get_funding_artifacts` | Funding reads that RETURN signable artifacts: transfer plan, bridge quote, bridge session.                                      | Read-only; every transaction returned is unsigned                                                                                |

- **No hosted signing endpoint and no generic signing tool:** Predictefy never holds a signing key.
  When `PREDICTEFY_EVM_PRIVATE_KEY` is unset, `exec_prepare` and `exec_submit` operate in manual
  external-signature mode (sign the unsigned artifact externally and pass `signature` to
  `exec_submit`).
- **Opt-in local non-custodial signing:** activates only when `MCP_ENABLE_TRADE=true` (or `1`) and
  `PREDICTEFY_EVM_PRIVATE_KEY` is set in the local MCP process environment.
  1. `exec_prepare` builds the unsigned order and returns `artifactDigest` (plus
     `localSignerAvailable` and the public `localSignerOwner` hint when configured, never the
     private key).
  2. `exec_submit` dry-runs unless `confirm: true`. When `signature` is omitted and local signing
     is configured, it requires `artifactDigest` (and `side` for EIP-712 CLOB venues), re-fetches
     the persisted build from `exec.predictefy.com`, verifies `artifactDigest`, checks
     `/v1/exec/venues` gating (`submit`, `geoRestricted`, `artifactBounds`), signs locally
     in-process against Hyperliquid L1 or pinned `CLOB_SIGNING_ENVELOPES` (`polymarket`, `opinion`,
     `myriad`, `xo`, `predictstreet`, `pred`), attaches any matching env-only
     `PREDICTEFY_VENUE_CRED_<VENUE>_*` credentials, and relays to `exec.predictefy.com`.
  3. Unsupported non-EVM / venue-key paths (e.g. Kalshi, Polymarket US, Predict.fun) are refused
     before signing, with nothing signed or sent; `exec_cancel` and `exec_modify` continue to
     require external signatures.
- **No one-shot spend:** no tool both builds and submits; you cannot search-and-buy in one call.
- **Dry-run default:** `exec_submit` submits nothing unless `confirm` is exactly `true`.
- **Server-side enforcement:** the execution service enforces the `trade` scope, per-order + daily
  spend caps, idempotency, and artifact bounds; the MCP forwards the key and **surfaces** those
  errors honestly (a read-only key gets `SCOPE_MISSING` on every execution route except
  `GET /v1/exec/venues`; an over-cap order gets `SPEND_CAP_EXCEEDED`).

## Guardrails (all enforced server-side, tested)

- **Hard limit clamps** — list tools cap at **100 rows** and `get_ohlcv` at **5000 candles**
  at the wire, regardless of what the model asks for.
- **Response byte budget** — payloads over **~50KB** are truncated with an explicit
  `"truncated": true` + note (never silently).
  **Paged list tools never skip rows.** An oversized page is fetched again at the largest
  limit that fits, so the response's own continuation key continues exactly after the last
  row shown. That key is envelope-specific: `page.nextCursor` when the page object carries
  the cursor, the top-level `nextCursor` on the account, paper and arbitrage envelopes, and
  `page.offset` plus `page.limit` on an offset page. A reduced page carries `truncated:
true`, the unchanged `truncatedNote` (`showing K of N items (50000-byte response
budget)`), and `page.limitReduced = { requested, served, reason: "response_budget",
requests, note }`, where `requests` counts every page request the call made and `note`
  names the continuation key above. The refetch starts only when the remaining tool budget
  can hold another fetch of the first page's duration plus a 2,000 ms margin, and it runs
  under the remaining time minus that margin, so a slow backend or a 429 backoff aborts it
  inside the tool deadline. If the refetched page still does not fit (rows grew between the
  two calls), the tool retries at most twice; after that, or when the refetch throws, the
  cursor is withheld: `page.nextCursor` is null, any top-level `nextCursor` is removed,
  `page.hasMore` is true, `page.returned` and `page.limit` are the rows shown, and the page
  carries `page.resumeOffset` (offset paging, equal to `page.offset` plus `page.limit`) or
  `page.restartRequired` (cursor paging) plus a `cursorWithheld` sentence. `get_arbitrage`
  never refetches: an oversized walk goes straight to the withheld page. If even one row
  does not fit, the response keeps the JSON-prefix preview with no resume fields. Each
  refetch writes one stderr line with `tool`, `requested`, `served` and `bytes`; a failed
  refetch writes the same line plus `error`. An `exec_orders` list response whose `data` is
  not an array fails with `EXEC_INVALID_RESPONSE`, never an empty list. The complete-set
  arrays (`get_ohlcv`, the `get_sports_facets` lists, `get_fixture`,
  `compare_fixture_prices`, `get_fixture_price_history`, `filter_catalog`, and the
  `get_feed_data` array kinds) have no cursor; when sliced they add `returned`, `total` and
  a `narrowHint` naming an input argument that narrows the next call.
  `get_events`, `get_event`, and `get_catalog_metadata` with `kind=events` keep
  parseable events and cap markets when needed (`marketsShown`, `marketsTotal`).
  Capped events list `omittedMarketIds` for `get_market` when the IDs fit; otherwise
  the note says they are not listed. Dropped event pages set `page.hasMore` to
  `true`, remove both `nextCursor` fields, and add `page.returned`.
  Cursorless event-list requests send `snapshotTTL: 0`, the no-expiry default the SDK
  iterators use on every page; cursor requests omit it, because the API ignores the parameter
  when a cursor is present and the cursor keeps the lifetime signed into it. The API accepts
  integer milliseconds from 0 through 86,400,000 and rejects out-of-range values; zero
  disables time-based expiry.
  A cursor's position is an offset into the rows whose `snapshot_fetched_at` is at or before
  the cursor's `snapshotAsOf`, and ingest rewrites that column on refresh, so a replay or a
  later page can repeat, skip or omit rows without an error, and a refresh can move an event
  processed on an earlier page into a later page or a replay. Treat every page as positional
  and dedupe by venue and event id (`sourceExchange` plus `id`: ids are venue-native, so two
  venues can use the same id for different events) against every event already processed in
  the walk, earlier pages and retries included.
  Cursor requests add `page.resumeCursor` (the unchanged request cursor) and
  `page.resumeLimit` (the rows shown): repeat with them and the same filters, process every
  replayed event whose venue and id pair has not been processed anywhere in the walk, and
  continue from the replay's `nextCursor`. A replay can drop rows again (a refresh can grow
  an event); then follow the replay's own resume fields the same way, continue while a
  `nextCursor` is returned and stop when `hasMore` is false. Cursor pages offer `page.resumeOffset`
  when the page offset plus rows shown is within `PREDICTEFY_API_MAX_OFFSET`, and offer
  `page.replayOffset` and `page.replayLimit` whenever the page start is within that cap;
  after cursor rejection (expiry or signing-key rotation), omit cursor and try `page.resumeOffset`
  if offered, then the replay fields if it is absent or the API's real cap refuses that offset, starting
  a new snapshot that returns a `nextCursor`. If neither is offered, restart the walk
  without cursor or offset.
  Requests without a cursor always offer `page.replayOffset` and `page.replayLimit` (the
  page's own start, which the API already accepted, and the rows shown), and add
  `page.resumeOffset` when the page offset plus the rows shown is within that cap. Use
  `page.resumeOffset` first. If the API refuses it, because the API's real direct-offset cap
  differs from the configured one, repeat with the replay fields and no cursor instead. The
  replay starts a new snapshot and returns a `nextCursor` that continues past the cap, or its
  own resume fields if it drops rows again. Signed cursor offsets are exempt from the cap.
  For either page kind, restart the walk without cursor or offset if no usable offset is available or the API refuses the replay too.
  The cap defaults to 10,000, the API's own maximum offset default; when self-hosting, set
  `PREDICTEFY_API_MAX_OFFSET` to the API's maximum offset setting (an integer from 1000 to
  1000000; any other value stops the server at startup). The notes name the configured cap.
  Event payloads never use a JSON-prefix preview.
- **Bounded local filter walk**: `search_markets` and `screen_markets` forward the yes-side
  `price` and `priceChange24h` bounds to the server, and walk at most 10 pages, 1,000 rows or
  8 seconds for every other price or price-change bound. The walk stops early at the requested
  match count, de-duplicates by venue and market id, and reports `meta.localFilter`
  (`pagesScanned`, `rowsScanned`, `matched`, `unfilteredTotal`, `exhausted`, `scanCap`,
  `elapsedMs`). `page.total` is the API's unfiltered total, never the match count, and
  `page.resumeOffset` continues the walk when rows remain.
- **Strict read-tool arguments**: every read tool validates its arguments against a strict
  schema. An undeclared argument returns `InvalidParams` naming the key and listing the
  accepted arguments, never a silently unfiltered page. This is a contract change with no
  grace period (2026-10-29). `get_discrepancies` and `get_smart_money` declare `tags` and
  refuse it with a tool error naming `category` as the working alternative.
- **Per-request timeout** — a hung upstream surfaces a clean MCP error after **15s**
  (configurable), never a hang.
- **Input validation** — unknown venues are rejected _before_ any upstream call, with the
  full valid venue list in the error.
- **No secrets in output:** `PREDICTEFY_API_KEY`, `PREDICTEFY_EVM_PRIVATE_KEY`, and
  `PREDICTEFY_VENUE_CRED_*` are env-only, never accepted as tool inputs, and redacted from all tool
  output and error paths (both here and in the SDK).
- **Honest annotations** — every read tool is annotated `readOnlyHint: true`; the tools that
  write say so (`manage_webhook` also `destructiveHint: true`). A host that trusts the read-only
  hint is never handed a write behind it.
- **Regression-locked tool set** — the exact ungated tool list is pinned by test, so nothing that
  can trade or move collateral can appear on the default surface unnoticed.

## Notes for agents

- Some order books are **emulated**: one level built from pool or on-chain prices, indicative and not
  executable. They carry `sourceMetadata.synthetic: true`. `rain` V1 and `myriad` AMM markets are
  emulated. `myriad` Order Book markets (`myriad:ob:*`) and `gemini` serve real depth. `rain` V2 markets
  (`rain:v2:*`) serve real depth, or an emulated level when the venue returns no order book.
- Cross-venue price gaps served by the platform are labeled **indicative price
  discrepancy** — never "arbitrage".
- `get_trades` returns the server's honest `NOT_SUPPORTED` error on venues without a
  public tape (`list_venues` → `publicTrades`).
- Trader tools return the server's honest `TRADERS_UNSUPPORTED` error when a venue or
  trader verb is unavailable. Cross-venue `get_leaderboard` calls require `by=score`.
- **No streaming tools.** MCP is request/response, so the platform's WebSocket surface
  (`wss://…/v1/stream` — live books, trades, price frames, and the arbitrage feed) has no MCP
  equivalent and none is faked. Use `get_arbitrage` for a point-in-time snapshot of the arbitrage
  stream, and the SDK's `watch*` verbs (or the raw WebSocket) when you need a live subscription.
- Data Feeds (`get_feed_data`) are **reference** price sources, not prediction-market venues.
  Their `orderbook` kind is a permanent capability gap and always answers `NOT_SUPPORTED`.
- `get_account` reads a venue wallet or trading account, not the Predictefy API
  account. Use `get_usage` for credits and usage.
  Owner-authenticated reads are unavailable here — this hosted server holds
  no venue credentials. Dedicated requests for owner-authenticated resources
  return **400 `ACCOUNTS_UNSUPPORTED`** from the hosted API with the resource's state and
  the registry's reason; where the SDK could serve the read locally with credentials,
  the error also names the `venueCredentials.<venue>` configuration to supply.
  `snapshot` reports per-resource availability.

## Hosted remote server (operators)

Status: live at `https://mcp.predictefy.com/mcp` with 46 read tools and Bearer API key
authentication (`Authorization: Bearer pk_...`; unauthenticated requests return `401`). The same
package holds the separate entry point `dist/remote-main.js`, which serves MCP over stateless
Streamable HTTP and is built by `packages/mcp/Dockerfile.remote`. The stdio bin and `--read-only`
mode are unchanged. See the
[MCP server guide for Polymarket and Kalshi](https://docs.predictefy.com/guides/mcp-polymarket-kalshi/)
for client setup details.

- **Tools:** exactly 46 read tools, the read-only set without `run_sql`, `get_funding` and `trade_doctor`. No
  trade, `paper_*`, webhook or billing tool registers, and the server checks the exact set on
  every request.
- **Auth:** each `POST /mcp` must send `Authorization: Bearer <API key>`. The key is forwarded to
  `PREDICTEFY_API_URL` for that request only. It is never logged, cached or shared. A missing or
  malformed header gets `401` with `WWW-Authenticate: Bearer`.
- **Routes:** `POST /mcp`, `OPTIONS /mcp` (CORS preflight), and `GET /health/ready` (200, no
  auth). `GET` and `DELETE /mcp` get `405`, and other paths get `404`.
- **Limits:** a 64 KiB request body (`413` above it), JSON only (`415` otherwise), 64 requests in
  flight per instance (`503` above it), and the 15 s per-tool budget.
- **Fail-closed boot:** the server refuses to start when any trade, paper, webhook, billing,
  wallet or private-key variable is set, for example `MCP_ENABLE_TRADE`, `MCP_EXEC_*`,
  `PREDICTEFY_API_KEY`, `PREDICTEFY_EVM_PRIVATE_KEY` or `POLYMARKET_PRIVATE_KEY`. Presence alone
  refuses, even with an empty value. It also refuses `MCP_READ_ONLY=false`.
- **Shutdown:** `SIGTERM` stops new connections, drains requests in flight for up to 8 s, and
  exits 0.

| Variable                     | Default                       | Purpose                                                                                           |
| ---------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------- |
| `PORT`                       | `8080`                        | Listen port.                                                                                      |
| `MCP_REMOTE_HOST`            | `0.0.0.0`                     | Listen interface.                                                                                 |
| `PREDICTEFY_API_URL`         | `https://data.predictefy.com` | Reads API that receives each caller's key. https only (http on loopback).                         |
| `PREDICTEFY_MCP_TIMEOUT_MS`  | `15000`                       | Per-tool budget, an integer from 1 to 15000.                                                      |
| `MCP_REMOTE_ALLOWED_ORIGINS` | empty                         | Comma-separated browser origins allowed on `/mcp`. Empty refuses any request that sends `Origin`. |

```bash
docker build -f packages/mcp/Dockerfile.remote -t predictefy-mcp-remote .
docker run --rm -p 8080:8080 predictefy-mcp-remote
```

## Development

```bash
pnpm install
pnpm --filter @predictefy/mcp test    # Jest ESM, zero network (injected fetch fakes)
pnpm --filter @predictefy/mcp build   # emits dist/ incl. the predictefy-mcp bin
node packages/mcp/dist/cli.js         # run the built stdio server locally
```
