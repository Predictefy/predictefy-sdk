# @predictefy/cli

Official terminal and AI-agent client for the Predictefy unified prediction-market API. It is a thin wrapper over `@predictefy/sdk`: use the same command shape for every venue and change `--venue <slug>`.

Published on npm, on the `1.0.0-beta` line — check with `npm view @predictefy/cli version` for the exact current version. Pin an exact version rather than tracking `latest`; the version in this repo can run ahead of the registry between publishes.

## Using an LLM or building an agent?

Install the Predictefy Agent Skill for AI coding agents (Claude Code, Codex, Cursor, and other compatible tools):

```bash
npx skills add docs.predictefy.com
```

Predictefy provides an MCP server exposing **77 default tools**: **52 read, intelligence, and platform
tools** across **16 served prediction-market venues** (tracking indicative price discrepancies),
**9 paper-trading tools**, and **16 Trading Agent Studio tools** (registered by default, returning
`404` until Trading Agent Studio is enabled on the hosted API). Opting into **10 guardrailed execution
and collateral tools** with `MCP_ENABLE_TRADE=true` gives **87 total tools**.
Connect chat clients with `npx -y @predictefy/mcp` using a free
API key from [portal.predictefy.com/keys](https://portal.predictefy.com/keys). Alternatively, paste
`https://docs.predictefy.com/llms.txt` into your LLM for instant context.

Guides:

- [Get real-time Polymarket data](https://docs.predictefy.com/guides/polymarket-realtime-data/)
- [Download Polymarket and Kalshi historical data](https://docs.predictefy.com/guides/polymarket-kalshi-history/)
- [MCP server for Polymarket and Kalshi](https://docs.predictefy.com/guides/mcp-polymarket-kalshi/)
- [AI agents guide](https://docs.predictefy.com/guides/agents/)

## Install

From this workspace:

```bash
pnpm install
pnpm --filter @predictefy/cli... build
pnpm --filter @predictefy/cli exec predictefy --help
```

From npm:

```bash
npx @predictefy/cli@<version> status
```

Or install the `predictefy` binary globally:

```bash
npm install --global @predictefy/cli
```

Node `>=20.19 <21 || >=22.12` is required. The Predictefy workspace standard is Node 22.

## Authentication

Set an API key in the environment:

```bash
export PREDICTEFY_API_KEY='pk_...'
predictefy whoami
```

Or initialize `~/.predictefy/config.toml`:

```bash
predictefy config init
```

Set `PREDICTEFY_HOME` to move the Predictefy config directory. The CLI reads `$PREDICTEFY_HOME/config.toml` when it is set. The path must be absolute, so the CLI never reads a config from the current directory; an unexpanded `~/...` is a usage error (exit 2). Environment authentication takes precedence over the config file.

To use another API deployment, set `PREDICTEFY_API_URL` or pass `--base-url <url>`. The flag wins. The address receives your API key, so it must be `https://` (plain `http://` only on localhost), with no credentials, query, or fragment:

```bash
export PREDICTEFY_API_URL='http://localhost:3000'
predictefy whoami
predictefy status --base-url https://api.example.com
```

`watch` streams only from the hosted service, so it refuses a custom API address (exit 2). Execution commands never use this address: they need `PREDICTEFY_EXEC_BASE_URL`.

API keys are never accepted as command arguments. `config show` always redacts the stored key:

```bash
predictefy config show
```

`status` is public and keyless. Other remote commands use the configured key.

## Output and exit codes

The default output is a compact table or a short set of labeled lines:

```bash
predictefy markets search "central bank" --venue router --limit 5
```

For a command backed by one API request, `--json` writes the API response bytes unchanged. It does not rewrap, rename, or pretty-print fields:

```bash
predictefy markets search "central bank" --venue router --limit 5 --json
```

The machine contract is the API envelope itself:

```json
{ "success": true, "data": [] }
```

An API error envelope is written to stdout unchanged and exits 1:

```json
{ "success": false, "error": { "code": "NOT_SUPPORTED", "message": "...", "retryable": false } }
```

`status` is the API's documented raw-JSON exception. `webhooks listen --json` is the streaming exception and writes one delivery object per line (NDJSON). Composite, local, and streaming commands (`venues`, `doctor`, `config`, `skill`, and `watch`) reject `--json` because they have no single API response to print. `trade doctor --json` prints one combined JSON report with three fields: `scopes`, `venues`, and `issues`. `watch` has its own machine mode, `--raw`.

- Exit 0: success.
- Exit 1: API, transport, config, or doctor-check failure, including any `trade doctor` issue.
- Exit 2: command usage error.

Errors use stderr, except an API envelope requested with `--json`, which uses stdout.

## Commands

All venue-aware commands accept `--venue <slug>`. The default is `router`. There are no per-venue command namespaces.

The venue-scoped verbs require an explicit `--venue` and exit 2 without one: every `accounts` and
`trade` verb except `trade doctor`, `funding requirements` and `funding steps`, every `exec` verb except `exec venues`,
and the market-scoped `watch` verbs. The `router` default is a catalog aggregate, not an account
and not an execution route, so there is nothing honest for it to address.

List verbs page with `--limit` plus either `--offset` or `--cursor`, depending on which pagination
the route serves. `predictefy <command> --help` lists the exact options a command accepts.

### Platform and capabilities

Show the public service snapshot:

```bash
predictefy status
```

Check the configured key and list its scopes:

```bash
predictefy whoami
```

`whoami` makes one authenticated request, then confirms that the key is valid and lists its scopes, such as `read` and `trade`. Add `--json` for the API response. It does not show your identity or plan, which the API does not expose. Your credit balance and usage come from `GET /v1/usage`.

List SDK venues with summaries derived from each venue's honest `has` map:

```bash
predictefy venues
```

Fetch source-qualified venue metrics. The server returns `NOT_SUPPORTED` with exit 1 while the hosted service has it switched off:

```bash
predictefy venues metrics --venue polymarket
```

Run the sequenced connectivity, key, and catalog checks:

```bash
predictefy doctor
```

### Markets and events

Search markets:

```bash
predictefy markets search "US election" --venue router --search-in both --mode lexical --status active --sort volume --limit 10 --offset 0
```

`--search-in` accepts `title`, `description`, or `both`. `--mode` accepts `lexical`, `semantic`, or `hybrid`; semantic and hybrid remain subject to server capability flags.

Screen markets across venues with the eight price-change windows:

```bash
predictefy markets screen "central bank" --venue router --limit 5
predictefy screen "central bank" --venue router --limit 5  # top-level alias
```

`markets screen` and the top-level `screen` alias run the same cross-venue screener. They accept the search, status, sort, category/tag, pagination, and venue options shown by `--help`.

Get one venue market:

```bash
predictefy markets get 0xabc --venue polymarket
```

List markets:

```bash
predictefy markets list --venue kalshi --status active --sort liquidity --limit 20
```

Run `predictefy markets list --help` for the full `--sort` list, including `totalVolume`,
`closeDate`, and `priceChange24h`.

Page markets with a cursor instead of an offset.

Market cursors capture membership and order at cursor creation.
SQL pages serve fresh row contents in that order.
Deleted rows consume their captured positions.
Inserts, sort changes, and status updates cannot change the walk.
SQL market walks capture at most 5,000 row IDs.
Semantic and hybrid walks cover at most 5,000 results.
Lexical SQL walks report the full matching total when counted; `total` is `null` if counting times out.
Hot-catalog walks retain their snapshot and its capture time.
Market cursors have a fixed TTL (time to live) from page one, subject to view retention limits.
SQL views live in the serving process; another reads host returns the documented cursor expiry error.
Restart from page one if the cursor expires or is no longer available.
Timestamp-only market cursors minted before frozen views expire.

```bash
predictefy markets page --venue router --limit 100
predictefy markets page --venue router --limit 100 --cursor <cursor>
```

Read the canonical taxonomy and one venue's capability map:

```bash
predictefy markets categories
predictefy markets tags --category politics
predictefy markets has --venue kalshi
```

Fetch many order books in one batch:

```bash
predictefy markets orderbooks <outcomeId> <outcomeId> --venue polymarket
```

Price a walk across one order book. This is a stateless VWAP estimate of what a fill of that size
would average; it places and prepares nothing. `--side` and `--size` are required:

```bash
predictefy markets execution-price <outcomeId> --side buy --size 250 --venue polymarket
predictefy markets execution-price <outcomeId> --side buy --size 250 --detailed
```

Filter a market array server-side. The positional argument is the criteria JSON and `--markets` is
the JSON array to filter; both are required:

```bash
predictefy markets filter '<criteriaJson>' --markets '<marketsJson>'
```

List events:

```bash
predictefy events --venue router --status active --sort volume --limit 20
```

`events --sort` accepts `volume`, `totalVolume`, `newest`, `liquidity`, or `closeDate`.

Get one event, page events, read venue-native event metadata, and list series:

```bash
predictefy events get <eventId> --venue polymarket
predictefy events page --venue router --limit 100 --cursor <cursor>
predictefy events metadata <eventId> --venue kalshi
predictefy events series --venue kalshi --limit 20
```

Filter an event array server-side, with the same two-part shape as `markets filter`:

```bash
predictefy events filter '<criteriaJson>' --events '<eventsJson>'
```

### Close-date bounds and echoes

Market list, search, screen, and page commands,
plus `events` and `events page`, accept exclusive `--close-after` and `--close-before` bounds.
Use epoch milliseconds, `YYYY-MM-DD` (UTC midnight), or RFC 3339 with `Z` or a
`+HH:MM`/`-HH:MM` offset. `events series` rejects these bounds.

```bash
predictefy markets list --close-after 2026-10-05 --close-before 2026-10-07 --json
predictefy events page --close-after 2026-10-05 --limit 20 --json
```

The close-bound echoes sit in page `meta`
beside `meta.asOf` and `meta.provenance`.
Each is present exactly when its matching query parameter was supplied and accepted. Each
echo is the parsed bound applied by the server, normalized to UTC ISO with millisecond precision:
`2026-10-05` becomes `2026-10-05T00:00:00.000Z`. Unsupplied bounds add no echo.
First, continuation, and empty pages follow this rule; equal bounds return an empty page with
both echoes. Repeat the original bounds when passing a cursor.

The TypeScript client refuses pages with missing
or different requested echoes, or echoes for unsent bounds, with non-retryable `CLOSE_BOUNDS_IGNORED`.
The CLI inherits the SDK guard. Missing, null, non-string, misplaced, or mismatched echoes
raise an SDK `PredictefyError` with code `CLOSE_BOUNDS_IGNORED`, status `0`, and `retryable: false`.
The error message names `meta.closeAfter` or `meta.closeBefore`.
The command exits `1`; even `--json` prints the error instead of the rejected page. Existing row
checks remain active. Older servers omit echoes, so bounded calls refuse their pages;
commands without bounds remain compatible.

### Live and historical market data

Fetch an order book:

```bash
predictefy orderbook outcome-token-id --venue polymarket --limit 20
```

Fetch recent trades:

```bash
predictefy trades outcome-token-id --venue polymarket --limit 20
```

Fetch candles:

```bash
predictefy candles outcome-token-id --venue polymarket --timeframe 1h --limit 100
```

`trades` and `candles` accept `--start <time>` and `--end <time>` (an ISO timestamp or epoch
milliseconds), and `--market-id <id>` when an outcome id is listed by more than one market. An older
window reads the trade archive. To get its next page, repeat the command with `--cursor` set to
`meta.nextCursor` from the `--json` output:

```bash
predictefy trades outcome-token-id --venue polymarket --start 2026-10-01T00:00:00Z --end 2026-10-02T00:00:00Z --json
```

These three SDK verbs are outcome-keyed. The positional argument keeps the owner-approved `<marketId>` CLI spelling, but callers must supply the venue's outcome/CLOB token identifier used by `fetchOrderBook`, `fetchTrades`, and `fetchOHLCV`.

### Data feeds

Data Feeds are reference-price sources, not prediction-market venues, so they take a feed id and a
symbol rather than `--venue`:

```bash
predictefy feeds list
predictefy feeds markets <feed>
predictefy feeds ticker <feed> <symbol>
predictefy feeds tickers <feed> --symbols <symbol>,<symbol>
predictefy feeds candles <feed> <symbol> --timeframe 1h --since <epochMs> --limit 100
predictefy feeds orderbook <feed> --symbol <symbol>
```

Read the oracle side and the stored price history:

```bash
predictefy feeds oracle-round <feed> <pair>
predictefy feeds oracle-history <feed> <pair> --limit 20
predictefy feeds history <feed> <symbol> --from <epochSeconds> --until <epochSeconds> --max-size 500 --order asc
```

`feeds history --order` accepts `asc` or `desc`. `feeds orderbook` is kept visible rather than
hidden: a reference feed publishes prices, not depth, so it answers `NOT_SUPPORTED` with exit 1.
Use `predictefy orderbook` for prediction-market depth.

### Cross-venue intelligence

List clusters with the short form:

```bash
predictefy clusters --sort similarity --limit 20
```

List clusters explicitly:

```bash
predictefy clusters list --has-discrepancy --limit 20
```

Get one cluster:

```bash
predictefy clusters get cluster-id
```

Browse matched MARKET clusters and matched EVENT clusters with the narrower filters:

```bash
predictefy clusters markets --query "central bank" --relation identity --min-similarity 0.9 --limit 20
predictefy clusters markets --venues polymarket,kalshi --min-venues 2 --has-discrepancy --limit 20
predictefy clusters markets --market-id polymarket:0xabc
predictefy clusters events --category politics --exclude-venues limitless --limit 20
predictefy clusters events --event-id polymarket:<eventId>
```

`--relation` accepts `identity`, `subset`, or `superset`. `--market-id` and `--event-id` take the
canonical `{venue}:{id}` anchor spelling.

**2026-10-10.** Root venue selection follows these rules:

- `clusters markets` and `clusters events` forward a concrete root `--venue` as `venues`, keeping
  router routes. Matching `--venues` selections are allowed; conflicting selections exit `2`.
- `clusters`, `clusters list`, `clusters get`, and `events filter` reject a concrete root
  `--venue`. Default or explicit `router` keeps their existing behavior.
- These unsupported or conflicting selections fail before the CLI constructs a client.

```bash
predictefy --venue kalshi clusters markets --limit 20
predictefy clusters events --venue kalshi --venues kalshi
```

The following commands are refused with exit `2`:

```bash
predictefy --venue kalshi clusters markets --venues polymarket
predictefy --venue kalshi clusters list
predictefy --venue kalshi events filter '{}' --events '[]'
```

Show indicative price discrepancies:

```bash
predictefy discrepancies --live --limit 10
```

`--live` returns at most 10 rows, and the server refuses a larger `--limit`. Without `--live` the maximum is 100.

Run the fail-closed qualification checks that turn one indicative discrepancy into an executable
claim. `--size` is the required USDC size to walk:

```bash
predictefy discrepancies qualify <clusterId> --size 100
predictefy discrepancies qualify <clusterId> --size 100 --venues polymarket,kalshi
```

`discrepancies qualify` accepts its required `--size` and optional `--venues`. It rejects
inherited `--limit`, `--offset`, `--category`, and `--live`, whether supplied before or after
`qualify`. A concrete root `--venue` is also unsupported; use `--venues` for the venue allowlist.
These flags fail with exit `2` before client construction. For example, this command is refused:

```bash
predictefy discrepancies qualify cluster-1 --size 100 --live
```

Assess executable arbitrage through the router:

```bash
predictefy arbitrage --venue router --contracts 100 --stake 100 --executable-only --limit 20
```

Use `--venue <slug>` to keep assessments with a leg on that venue. Use `--json` to read
`nextCursor`, then pass it as `--cursor <token>` with the same filters to continue paging.

`--stake 100` adds the server's USD budget allocation (or an unavailable reason); with `--stake`, `--limit` cannot exceed 100.

Discrepancies are indicative. The arbitrage endpoint applies the server's live asks, open-market, depth, fee/gas, and resolution-equivalence checks; the CLI does not weaken or recreate those gates.

### Cross-venue matches

The `matches` family is the pair-shaped view of the same matching work: one market against its
counterparts on other venues.

```bash
predictefy matches list --market-id polymarket:0xabc --limit 20
predictefy matches browse --category politics --min-similarity 0.9 --limit 20
predictefy matches markets --min-difference 0.05 --sort priceDifference --limit 20
predictefy matches prices --query "central bank" --limit 20
```

Anchor the comparison, hedge, and related verbs on one market with `--market-id` or `--slug`:

```bash
predictefy matches compare --market-id polymarket:0xabc --live --limit 20
predictefy matches hedges --market-id polymarket:0xabc --limit 20
predictefy matches related --slug <marketSlug> --limit 20
predictefy matches events --event-id polymarket:<eventId> --limit 20
```

`--sort` accepts `priceDifference` or `similarity`. Price gaps reported here are indicative, and
hedge and related rows are candidates, not instructions.

### Sports odds screen (live since 2026-09-29)

The sports catalog and price comparison commands are live and metered. For these commands,
`ROUTE_NOT_FOUND` means the sports surface is not switched on for this deployment; the call
was not charged. `sports screen`
has a second switch, so the catalog can answer while the screen is still off. Human errors
include this hint; `--json` preserves the raw API envelope. Missing fixtures and blocks keep
their distinct errors. No unavailable response is retried, cached, or turned into an empty list.

```bash
predictefy sports launches
predictefy sports facets --sport soccer --competition <competitionId>
predictefy sports competitions --sport soccer
predictefy sports teams ars --sport soccer --competition <competitionId>
predictefy sports fixtures --competition <competitionId> --venue kalshi --status live,scheduled
predictefy sports fixture <fixtureId>
predictefy sports screen --competition <competitionId> --market-type match_result --limit 5
predictefy sports screen --market-type spread --line-team team2 --line -2.5 --venues polymarket,kalshi
predictefy sports compare <fixtureId> --market-type team_total --line-team team1
predictefy sports history <fixtureId> --interval 1h
```

`predictefy sports launches` is included in the published `@predictefy/cli` package.

`sports launches` prints one line per sport: the sport, `launched` or `preview`, the venue
count and the launch date. Each launched sport lists its venues and its served pairs with the
audited launch snapshot date, so a count is never read as a live total. When a venue's `joinedAt`
differs from `launchedAt`, a `Joined later:` line lists comma-separated `venue=joinedAt` entries
using the full timestamps. The line is omitted when no venue joined later. Use `--json` for the
raw envelope, including the soccer settlement disclosure. `launchStatus` is a label, not a
filter: preview sports are served too.

History is off by default on the hosted service and reads best-ask prices from History with 90-day sample retention.

Only `sports fixtures` accepts the global `--venue`. Screen and compare take `--venues`,
`--avg-venues`, and `--avg-weights polymarket:2,kalshi:1`; history takes `--venues` and `--line`
without averaging options. Other sports commands take no venue.
Screen accepts `--sort kickoff|edge` and `--line`; compare returns all lines and has no `--line`.
Screen and fixtures accept `--team <id>`, `--from`, `--to`, `--status`, `--limit`, and `--cursor`.
Statuses are `scheduled`, `live`, `final`, `postponed`, or `cancelled`. Windows accept dates or
ISO instants with seconds and an offset. Follow `Next page: --cursor <c>` to continue.

Human tables show the server's American and decimal prices, with an explicit plus sign for
positive American odds. Best uses net prices when fees are known, or gross prices labelled
`(gross; fee unknown)`. Missing prices stay absent. `avg`, `fair`, `edge`, and `hold` are
Predictefy's own calculations: fair is the no-vig average and edge is fair / best minus 1,
which may be negative. The screen is a price comparison, not an arbitrage claim. `DEGRADED`
warns that some prices come from the last good snapshot; inspect cell stale flags with `--json`.
`final` means our keyed markets closed, not a settlement claim.

### Trader Intelligence

Show the cross-venue score leaderboard:

```bash
predictefy traders leaderboard --window all --limit 20
```

Pass a venue for its native leaderboard:

```bash
predictefy traders leaderboard --venue polymarket --window month --limit 20
```

Fetch one venue wallet profile:

```bash
predictefy traders wallet 0xabc --venue polymarket
```

Show the smart-money feed, optionally narrowed by venue, score, market, wallet, category, or
window. Pass `--json` to read `nextCursor`, then pass it as `--cursor <nextCursor>` with the same
original filters to continue paging:

```bash
predictefy traders smart-money --venue polymarket --min-score 70 --category whale --window week --limit 20 --json
predictefy traders smart-money --venue polymarket --min-score 70 --category whale --window week --limit 20 --cursor <nextCursor>
predictefy traders smart-money --venue polymarket --market <marketId> --wallet <address> --limit 20
```

List the attributed trade tape and the current holders for one market:

```bash
predictefy traders market-trades <marketId> --venue polymarket --limit 50
predictefy traders market-trades <marketId> --venue polymarket --cursor <cursor>
predictefy traders holders <marketId> --venue polymarket --limit 50
```

List one wallet's trades:

```bash
predictefy traders wallet-trades <address> --venue polymarket --limit 50
```

Trader identity is capability-qualified per venue. An unsupported venue and verb combination
returns the server's honest error with exit 1. Scores are informational signals from public trade history.

### Portfolio

Fetch a public-address portfolio across selected venues:

```bash
predictefy portfolio 0xabc --venues polymarket,limitless,opinion
```

The server returns its honest error envelope with exit 1 while the hosted service has the portfolio feature switched off.

### Accounts

The six hosted account reads. Every verb addresses one account on one venue, so each one requires
an explicit `--venue`:

```bash
predictefy accounts capabilities --venue hyperliquid
predictefy accounts snapshot <accountId> --venue hyperliquid
predictefy accounts balances <accountId> --venue hyperliquid --limit 50
predictefy accounts positions <accountId> --venue hyperliquid --limit 50
predictefy accounts open-orders <accountId> --venue hyperliquid --limit 50
predictefy accounts fills <accountId> --venue hyperliquid --cursor <cursor>
```

Start with `accounts capabilities`: it reports which of these resources the venue actually serves.

### Funding and bridging

Read what a venue needs before it can be funded, and build the ordered funding steps. Step bodies
are venue-shaped, so `--field <key=value>` is repeatable and the server stays authoritative over
which keys apply. Both verbs require an explicit `--venue`:

```bash
predictefy funding requirements --venue polymarket
predictefy funding steps --venue polymarket --field amount=250 --field sourceAsset=pusd --field exchange=ctf
predictefy funding steps --venue hyperliquid --owner 0xabc --target-amount 250
```

Plan a withdraw-bridge-approve route between two venues. This verb names both venues itself, so it
takes `--from-venue` and `--to-venue` rather than `--venue`. Hyperliquid to Polymarket is the only
supported direction today:

```bash
predictefy funding transfer-plan --from-venue hyperliquid --to-venue polymarket --amount 250 --owner 0xabc
predictefy funding transfer-plan --from-venue hyperliquid --to-venue polymarket --amount 250 --owner 0xabc --exchange <name> --slippage 0.01
```

Quote and open a cross-chain bridge session, then report the payment hash once you have broadcast
it yourself:

```bash
predictefy bridge quote --from-chain 8453 --from-token USDC --from-amount 250000000 --from-address 0xabc --to-venue hyperliquid
predictefy bridge session create --from-chain 8453 --from-token USDC --from-amount 250000000 --from-address 0xabc --to-venue hyperliquid --payment-currency <caip19>
predictefy bridge session get <sessionId>
predictefy bridge session payment <sessionId> --tx-hash 0xdef
predictefy bridge status --tx-hash 0xdef --from-chain 8453 --to-chain 42161
```

`bridge quote` also accepts `--to-chain`, `--to-token`, `--to-address`, and `--slippage`.

Every artifact these commands return is unsigned. The CLI prints it; you sign and broadcast it
yourself. Nothing in this family signs or sends a transaction.

### Billing

```bash
predictefy billing checkout --pack <id>
predictefy billing subscribe --plan <id>
predictefy billing portal
```

Each command prints a hosted Stripe URL for you to open. The CLI never collects card or payment
data. Stripe's own webhook operation is deliberately absent: Stripe calls it, a client never does.

### Direct data access

```bash
predictefy sql "select venue, count(*) from markets group by venue"
predictefy mappings polymarket:0xabc kalshi:KXFED-26MAR-T4.00
```

`sql` runs one read-only statement and requires an API key with the `sql` scope. The scope is
enforced by the server, not by the CLI: a key without it gets the server's authorization error with
exit 1. Rows print as a table keyed by the server's own field order, and a server-truncated result
says so. `mappings` resolves one or more `venue:marketId` pairs to their canonical
`marketPk`/`clusterId`/`status`.

### Webhooks

Create, inspect, and delete account-owned endpoints:

```bash
predictefy webhooks create --url https://hooks.example.com/predictefy --events ingest.run.completed,execution.status.changed
predictefy webhooks list
predictefy webhooks delete <id>
```

Listen to an existing endpoint by polling recent deliveries every two seconds:

```bash
predictefy webhooks listen --endpoint <id>
```

Without `--endpoint`, `listen` creates a temporary endpoint at the clearly non-routable
`https://predictefy-cli-listen.invalid/temporary`, subscribes to `--events` (or all three v1
events), polls until `SIGINT`, `SIGTERM`, or `SIGHUP`, and deletes the endpoint on exit. Cleanup is best-effort; a failed
delete prints the endpoint id and a manual cleanup reminder.

Forward payloads to a local development server:

```bash
predictefy webhooks listen --endpoint <id> --forward http://localhost:3000/hooks
```

Forwarding accepts only `localhost`, `127.0.0.1`, or `::1`. It POSTs the delivery payload with
`X-Predictefy-Event` and rejects HTTP redirects. A URL with a username or password is refused. Each
forward waits at most 10 seconds for a response. The listener reports forward failures on stderr
and keeps polling. Use `--interval <seconds>` to change the polling interval. Human output is one
line per delivery. `--json` emits the delivery object verbatim as one NDJSON line, not an API
envelope.

### Trading Agent Studio

`predictefy agents` lets you browse strategy templates, copy one, follow its backtests and runs, and
stop a run. It covers backtests and runs in `alerts` or `paper` mode only. Orders, positions, and
profit and loss are simulated, and no `agents` command can place a real order.

Use a personal API key. Organization keys are refused with `ORG_KEY_NOT_ALLOWED`. `halt`, `kill`,
`kill-switch engage`, and `kill-switch reset` need a key with `trade` permission. Only
`agents templates --public` and `agents template <slug> --public` work without a key. While Studio is
not open on the service you call, these commands exit 1 with the code `NOT_ENABLED`.

Browse templates and their settings:

```bash
predictefy agents templates --public --type scanner --venue kalshi
predictefy agents template <slug> --public
predictefy agents schema
```

`--type` accepts `scanner`, `alert`, `maker`, or `research`. `--sort` accepts `name` or `inputs`, the
number of settings. `agents schema` lists each setting with
its bounds, the venues, and the plan limits. `agents templates` is the only `agents` command that
accepts `--venue`; the others refuse it with exit 2.

Copy a template or one of your own strategies into a new private strategy, then read it back:

```bash
predictefy agents fork <id> --name "My copy" --idempotency-key <key>
predictefy agents strategies --scope mine --limit 20
predictefy agents strategy <id>
predictefy agents revisions <strategy-id>
```

`fork` takes the template's `id`, not its slug, and `--revision <n>` copies an older revision.
`--org-id <id>` makes an organization the owner of the copy. Every id except a template slug is a UUID,
and any other form is refused with exit 2.

Read backtests and runs:

```bash
predictefy agents backtests <strategy-id>
predictefy agents backtest <id>
predictefy agents runs --strategy-id <strategy-id>
predictefy agents run <id>
predictefy agents run-events <id> --after-seq 0 --limit 100
```

Narrow a list with these filters:

- `backtests --revision <n>` keeps the backtests of one strategy revision.
- `runs --status <status>` and `runs --mode alerts|paper` keep runs in one state or mode.
- `run-events --kind <kind>` keeps one kind of event, for example `fill` or `alert`.

The CLI does not edit or validate a strategy, and it does not start a backtest or a run. For those,
use `client.agents` in `@predictefy/sdk`, for example `client.agents.validateDefinition(definition)`.

Stop a run, or use the kill switch of your account:

```bash
predictefy agents halt <run-id> --idempotency-key <key> --confirm
predictefy agents kill <run-id> --idempotency-key <key> --confirm
predictefy agents kill-switch status
predictefy agents kill-switch engage --run-id <run-id> --idempotency-key <key> --confirm
predictefy agents kill-switch engage --idempotency-key <key> --confirm
predictefy agents kill-switch reset --idempotency-key <key> --confirm
```

Choose the command by how much you want to stop:

| Command | What it stops | New runs afterwards | When to use it |
| --- | --- | --- | --- |
| `halt <run-id>` | One run, which ends as `halted` | Not blocked by this command | You are done with a run and want an orderly stop. |
| `kill <run-id>` | One run, which ends as `killed` | Not blocked by this command | One run misbehaves and you want an emergency stop. |
| `kill-switch engage --run-id <run-id>` | The same run-level emergency stop as `kill` | Not blocked by this command | Your script already uses `kill-switch engage` and must stop only one run. |
| `kill-switch engage` | **Every** active run of your account, and its queued or running backtests | **Blocked**, and new backtests too, until you reset | Something is wrong across runs, or you do not know which run is at fault. |

All four treat simulated orders and positions in the same way:

- The stop attempts to cancel open simulated orders (including the unfilled part of partially filled
  orders) and release the simulated cash reserved for canceled orders. It reports how many
  cancellations succeeded and warns if any failed so you can check `agents run <id>` for remaining
  open orders.
- Filled positions stay open and are listed in the output. The stop never invents a closing fill.
- A stopped run cannot be restarted.

`kill-switch reset` allows new runs and backtests again on the whole account, so it refuses
`--run-id`. It never restarts a stopped run, and each new run needs a new readiness check. You need
`kill-switch reset` only after `kill-switch engage` without `--run-id`.

- Without `--confirm`, `halt`, `kill`, `kill-switch engage`, and `kill-switch reset` send nothing and
  exit 2.
- `halt`, `kill`, and `kill-switch engage` accept `--reason <text>`, at most 200 characters.

`fork` and all four stop and reset commands require `--idempotency-key`, your own id for that action.
If you repeat `--idempotency-key` or `--run-id`, the CLI exits with code 2 and sends nothing.
A key has 1 to 200 printable ASCII characters with no whitespace or commas. It cannot start with `-`
or be the text `undefined` or `null`. The CLI rejects invalid keys with exit 2 and never trims them.
Use a new key for each new action, even when the command is the same as before.
The API keeps each key for 24 hours:

- The same request with the same key returns the stored answer and does nothing new. A repeated
  `kill-switch engage` therefore does not stop runs that started after the first one.
- A different request with a used key, such as the same command with another `--reason`, fails with
  HTTP 422 `IDEMPOTENCY_KEY_REUSED` and does nothing.
- After 24 hours the key counts as new, so the same command can act again.

If the CLI says the outcome is not confirmed, repeat the same command with the same key within 24 hours.
Later than that, check the current state first, for example with `agents run <id>`.

### Live trading and version 2 strategies

`agents-live` (also `agents-v1.3`) and `agents-v2` use separate contract headers.
Availability depends on the service and your account permissions. Use `--help` on each command
for its required flags. Use UUIDs for IDs. Supply a fresh `--idempotency-key <key>` for each
write, including readiness checks. Omit it on reads. Both output modes mask credentials.

**CAUTION:** `agents-live run start --confirm-live` authorizes trading with real money.
Only accept terms you have reviewed. Create a binding with a verified credential ID or relay ID.
Never paste a private key into a command. Run `agents-live readiness <strategy-id>` first.
Repeat the same revision, binding IDs, leg policy and caps on start, with the returned
`--readiness-id`. Supply six positive whole-number flags or a `--caps <file>` like this one.

```json
{
  "maxOrderUsd": "1",
  "maxOpenExposureUsd": "2",
  "maxDailySpendUsd": "2",
  "maxDailyLossUsd": "1",
  "maxOrdersPerMinute": 1,
  "maxOpenOrders": 1
}
```

Both `run halt` and `run kill` require `--confirm`. They leave positions open.
Use `agents-live orders <run-id>` and `agents-live reconciliation <run-id> --json`
to distinguish requested cancellations from venue confirmations. Positions can change until
`positionsFinal` is true.

Use `agents-v2 capabilities` to read the strategy schema. `sweep create` and `proposal create`
take a strategy UUID and a JSON request via `--file`. Inspect a proposal with
`agents-v2 proposal get <proposal-id>`. Approval checks `--expected-parent-revision` and
`--base-definition-hash` against that proposal before applying it with `--confirm`.
Both `share create` and `share update` set the strategy's organization access.
Use `share list --org-id <id>` to list shared strategies and `strategy fork <strategy-id>`
to make a copy.

### Streaming

`watch` opens a hosted WebSocket, prints frames until Ctrl-C, then unsubscribes and closes the
socket:

```bash
predictefy watch orderbook <marketId> --venue polymarket
predictefy watch trades <marketId> --venue polymarket
predictefy watch price <marketId> --venue rain --market-address 0xabc
predictefy watch feed-ticker <feed> <symbol>
predictefy watch arbitrage
```

`watch orderbook`, `watch trades`, and `watch price` each address one market on one venue and
require an explicit `--venue`. `watch price` also requires `--market-address`, the on-chain market
contract address.

Human output is one compact line per frame. `--raw` emits one JSON frame per line (NDJSON) instead,
which is the form to pipe into another process:

```bash
predictefy watch orderbook <marketId> --venue polymarket --raw
```

`watch` rejects `--json`, because a stream has no single API envelope to pass through.

`watch arbitrage` needs a plan entitling the `arbitrage` feature. The entitlement is re-checked
while the socket is open, so a denial, or a mid-stream revocation, arrives as a
`PLAN_UPGRADE_REQUIRED` error frame on a socket that stays open. The CLI prints those error frames
to stderr rather than exiting silently, so a revoked stream never looks like a quiet market. Every
verb behaves the same way: a venue that does not serve a subscription answers `NOT_SUPPORTED` on an
open socket, and that frame is printed too.

Ctrl-C is the only clean ending. If the socket closes on its own, the CLI prints the close code and
reason to stderr and exits non-zero, so a dead stream is never mistaken for a quiet one. The hosted
stream requires an API key, so `watch` fails fast with a named error when none is configured,
before opening a socket the server would immediately close.

### Guarded trading

Trading is not limited to a venue list in this CLI. Every trading verb first reads the server's
execution venue registry (`GET /v1/exec/venues`) at runtime and allows exactly the venues whose row arms the
requested verb. When a venue or verb is not armed, the CLI reports that refusal and names the venues
that are armed, so the answer comes from the deployment rather than from a list baked into the
client. Run `predictefy exec venues` to read that registry yourself.

The three local gates are unchanged. None substitutes for another, and each covers a different
set of verbs:

1. `[trading] enabled = true` in `~/.predictefy/config.toml`, for `trade buy`, `trade sell`,
   `trade submit`, `trade cancel`, and `trade modify`.
2. `PREDICTEFY_EXEC_BASE_URL`, the isolated execution origin. It has no default, and every command
   that talks to the execution service needs it, reads included: all of `exec *` and `trade status`.
   It must be an `https://` URL (`http://` only for `localhost`, `127.0.0.1`, or `::1`) with no
   credentials, query, or fragment, because it receives your API key and signed orders. Any other
   value is a usage error (exit 2) before the CLI sends a request.
3. `PREDICTEFY_EVM_PRIVATE_KEY`, for `trade buy`, `trade sell`, `trade submit`, `trade cancel`, and `trade modify`,
   **including an unsigned preview**. A preview is built for your account, so the CLI reads the key
   to derive its address and puts that address in the build body; nothing is signed and nothing is
   sent. `exec *` and `trade status` never read the key, and `trade doctor` only checks whether it is set.

```toml
[trading]
enabled = true
```

```bash
export PREDICTEFY_EXEC_BASE_URL='https://execution.example.com'
export PREDICTEFY_EVM_PRIVATE_KEY='0x...'
```

Never place a signing key in argv or `config.toml`. The key is environment-only, is never printed,
and is never sent to Predictefy; the signer holds it in-process and only signatures leave. Every
byte the CLI writes, including `--json` envelopes, passes through one redaction seam that removes
the API key, the signing key, and any configured venue credential, matching case-insensitively and
with or without a `0x` prefix.

Signing routes on the venue **you** typed, never on the shape or the self-declared venue of the
artifact the server returned; an artifact stamped for a different venue than `--venue` is refused
by name. Before signing an EIP-712 envelope, the CLI matches it against that venue's pinned
exchange domain (name, version, `chainId`, and a `verifyingContract` from the venue's known-exchange
allowlist), the exact struct of its deployed exchange (field names, types, count and order, not just
the struct name), and your own intent: the struct's signer field must be your signing address, and
its side must be the buy or sell you asked for. Where the struct routes value or names a
counterparty — `beneficiary` on XO, `taker` on Opinion, PredictStreet, and PRED — that field must be
the zero address or your own account. Anything else, including a token `Permit` or any other
valid-but-unrelated typed data, is refused naming the field that failed, with no signature bytes
produced.

Hyperliquid's native L1 path is pinned the same way. The signer canonicalizes the visible action,
recomputes the official msgpack `connectionId` with its nonce and expiry, and binds the network
source. It also requires the real `Exchange` domain and refuses actions outside `order`, `cancel`,
`cancelByCloid`, and `modify`.

A venue with no pinned envelope and no native path fails with a message naming what is supported,
and nothing is signed or sent.

Run `predictefy trade doctor` to see what your setup still needs before trading. It is read-only and
needs neither the trading opt-in nor a signing key:

```bash
predictefy trade doctor
predictefy trade doctor --json
```

It reports your API key scopes and one row for each venue the execution service has enabled: `armed`,
`buildable`, `credentials`, `wallet_signer`, `approvals`, `funding`, and a `nextStep` code with a link.
`present` means the environment variable is set, not that the credential works. `approvals` and
`funding` are always `unknown`, because the command does not check them. It never prints a secret value
or your wallet address.

If something cannot be read, the command still prints the rest, adds a code under `issues`, and exits 1.
It also exits 1 when a venue refuses submission: the issue is `VENUE_SUBMIT_DISABLED` or
`VENUE_ARTIFACT_BOUNDS_DISABLED` and names the venue. You cannot fix either one from your setup.
Without `PREDICTEFY_EXEC_BASE_URL` it prints your scopes and the issue `EXEC_BASE_URL_REQUIRED`.
`--json` prints one combined JSON report with three fields:
`{ "scopes": [], "venues": [], "issues": [] }`. `scopes` is `"unknown"` when it cannot be read.

**Always preview first.** The default builds and prints the unsigned artifact plus its notional and
fee bounds. It signs nothing and submits nothing:

```bash
predictefy trade buy <marketId> YES <size> --venue <slug> --price <limitPrice>
predictefy trade sell <marketId> NO <size> --venue <slug> --price <limitPrice> --preview
```

The CLI preserves long token IDs and IDs with leading zeros exactly as entered.

Pass `--idempotency-key <key>` to give the order your own id. Repeating the command with the same key
returns the same stored preview, so it uses your daily spend limit once:

```bash
predictefy trade buy <marketId> YES <size> --venue <slug> --price <limitPrice> --idempotency-key <key>
```

Use a new key for each new order. A reused key returns the earlier order, even if you change the
price or size. If that order was already submitted, the CLI prints its status and creates nothing.
If the earlier order has a different side, market, outcome or `endUserRef`, the CLI refuses it. On
Hyperliquid it also refuses a different `reduceOnly`, `tif` or `trigger`. On Predict.fun it also refuses
a different `isPostOnly`, and a different strategy, time in force or self-trade prevention.
Except on Hyperliquid, the CLI checks the order with a dry run
first. If that check fails, or the venue's order does not name both a contract and a side, the CLI
stores nothing and exits with an error. To find an earlier order, run
`predictefy exec orders --status all --venue <slug>`.
`trade submit` accepts the option too, as an id for that submit. A blank key is a usage error.
On `trade buy`, `trade sell`, and `trade submit`, you can shorten `--idempotency-key <key>` to
`--idem <key>`. Use only one spelling per command.

The preview prints a canonical digest and its exact second-step command. After a human confirms
the artifact, submit that persisted execution instead of rebuilding it:

```bash
predictefy trade submit <executionId> --venue <slug> --side buy \
  --artifact-digest <digest-from-preview> --yes
```

`trade submit` reloads the named execution, recomputes its digest, and refuses before signing when
it differs from `--artifact-digest`. Under `--json`, confirmation details go to stderr so stdout
stays a clean API envelope. Keep the preview's `--outcome-side` flag on Kalshi orders.
The CLI checks `--side` against the YES book, where buying NO is an ask and selling NO is a bid.
If you omit `--outcome-side`, the CLI assumes YES.

The old one-shot `trade buy|sell --yes` path no longer exists.

**Read that artifact — it is your verification surface for the values the pins cannot cover.** The
order amounts (`makerAmount`/`takerAmount`) and the outcome `tokenId` (or `positionId` on Predict.fun
`PREDICT` markets) are NOT pinned. Amounts are
each venue's own tick- and decimal-scaled derivation of price times size, and the token is resolved
from your market through the venue's catalog, so the CLI cannot re-derive either without duplicating
every venue's rounding rules, which would refuse legitimate orders. The honest consequence: an
execution origin that has been compromised can put different values in the preview, so check the
amounts and token. Once the exact digest is confirmed, any value swap changes the digest and is
refused before signing.

The `<marketId>` positional keeps the owner-approved CLI spelling but takes the venue's own outcome
id. The outcome must be `YES` or `NO`, the size positive, and `--price` is required and lies in
`(0, 1]`.

`--tif` accepts `Alo`, `Ioc`, or `Gtc` and applies to `hyperliquid` only, the one builder that takes
the field. It has no default: omit it and each venue applies its own. Passing it for another venue
is refused locally, before any network call, because most builders reject the key outright and
`pascal` rejects the value: its vocabulary is uppercase `GTC | GTT | IOC`, which this flag
deliberately does not translate.

`trade buy` and `trade sell` refuse `--venue polymarket_us` by name. The CLI derives one generic
order body (`outcome`, `outcomeSide`, `isBuy`, `price`, `size`, `owner`) and the `polymarket_us`
builder takes a different vocabulary entirely (`marketId`, `outcomeId`, `side`, `type`, `amount`),
so every field would be rejected. Use the REST API or the SDK for `polymarket_us` orders; its other
verbs are unaffected.

Additive venue-shaped build fields go through `--field <key=value>`, which is repeatable. It is the
escape hatch for request-body keys the server, not the CLI, is authoritative over. A value parses as
JSON when it can, so numbers, booleans, and objects survive; anything else stays a literal string.
A bare number JSON cannot carry exactly, such as `1e999` or a token ID above 2^53, also stays a
literal string. The same number nested inside an object or array is a usage error, so quote it:

```bash
predictefy trade buy <marketId> YES <size> --venue <slug> --price <limitPrice> --field <key>=<value> --field <key>=<value>
```

`--field` is additive only. It cannot set `venue`, `owner`, `signer`, `funder`, `isBuy`, `side`,
`price`, `size`, `outcome`, `outcomeSide`, `asset`, `targetAmount`, `dryRun`, `idempotencyKey`, or
`clientOrderId` (use `--idempotency-key` for your own order id):
those come from the command's own arguments, `--venue`, its dedicated flags, and the signing key,
and the safety gates already ran against them. Setting one would move the request to a different
venue, account, side, price, or size than the one you typed, past the gate that checked it. Passing
one is a usage error (exit 2) before any network call. The same rule covers `funding steps`.

Modify, cancel, or inspect a stored execution:

```bash
predictefy trade modify <executionId> --venue hyperliquid --price <limitPrice>
predictefy trade modify <executionId> --venue hyperliquid --size <size> --field <key>=<value>
predictefy trade cancel <executionId> --venue hyperliquid
predictefy trade status <executionId> --venue <slug>
predictefy trade status <executionId> --venue <slug> --refresh
```

`trade modify` needs at least one of `--price`, `--size`, or `--field`, and uses the same additive
`--field` escape hatch for venue-shaped modify bodies. Modify and cancel sign client-side and
therefore require `PREDICTEFY_EVM_PRIVATE_KEY`; only Hyperliquid's cancel/modify artifact is
signable by the local EVM key today, so both verbs refuse another venue by name before signing.
Plain `trade status` needs only `PREDICTEFY_EXEC_BASE_URL`. With `--refresh`, the CLI reads
status from the venue using the credentials below.

### Venue credentials

For caller-signed Kalshi orders, `trade submit` and `trade status --refresh` sign locally using
`PREDICTEFY_VENUE_CRED_KALSHI_API_KEY_ID` and either `PREDICTEFY_VENUE_CRED_KALSHI_PRIVATE_KEY`
or `PREDICTEFY_VENUE_CRED_KALSHI_PRIVATE_KEY_PEM`. The private key stays on your device.
Hosted Kalshi requests forward the API key ID and PEM to the execution service.

The CLI accepts venue credentials from the environment only,
never from command arguments, where they would land in the process list, shell history, and CI
logs:

```bash
export PREDICTEFY_VENUE_CRED_XO_API_KEY='...'
export PREDICTEFY_VENUE_CRED_XO_API_SECRET='...'
export PREDICTEFY_VENUE_CRED_XO_API_PASSPHRASE='...'
```

The name is `PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>`. `<VENUE>` is the venue slug upper-cased with
separators removed, so `polymarket_us` becomes `POLYMARKETUS` and can never be confused with
`POLYMARKET`. `<FIELD>` is the request field in `SCREAMING_SNAKE_CASE`, so `ACCESS_TOKEN` becomes
`accessToken`. Any value set this way is redacted from CLI output like the other secrets.

For Predict.fun (BNB Chain dual-protocol `LEGACY` + `PREDICT` from January 4, 2027), set
`PREDICTEFY_VENUE_CRED_PREDICTFUN_AUTH_TOKEN` to your venue-issued session JWT
(`/v1/auth/message` -> `/v1/auth`, paired with `x-api-key` on direct venue calls). The CLI never
accepts credentials through `--field`. `LEGACY` markets approve their per-market-type CTF Exchange;
`PREDICT` buys need one shared USDT (`0x55d398326f99059fF775485246999027B3197955`) allowance for
Exchange `0x00000000009b45227835cf7dFfe6385d4EE937CC` covering all open buys plus unsigned
market-set fees (`feeRateBps`, `makerFeeBps`, `feeExponent`, with bid fees held in USDT on top of
spend; sells need no position approval). Optional migration of `LEGACY` positions uses
`setApprovalForAll` for `LegacyCtfMigrator` (`0x0000000000De75f7289c96C33009A79015e24fe1`).

### Execution lifecycle

The read-only view of the isolated execution service. Every verb except `exec venues` requires an
explicit `--venue`:

```bash
predictefy exec venues
predictefy exec orders --venue <slug> --status open --limit 50
predictefy exec trades --venue <slug> --limit 50 --cursor <cursor>
predictefy exec positions --venue <slug> --limit 50
predictefy exec balance --venue <slug>
```

`exec venues` prints one row per venue the execution service arms, with its `build`, `submit`,
`cancel`, `modify`, and `redeem` flags and the geo-restriction gate. Run it first when a trade is
refused. `exec orders --status` accepts `open`, `closed`, or `all` and defaults to `open`.

These verbs read; they never sign. They therefore take exactly one requirement,
`PREDICTEFY_EXEC_BASE_URL`, because there is no other origin to read from, and neither the
`[trading]` opt-in nor a signing key. Plain `trade status` follows the same rule.

## Agent skill installation

To install the hosted Predictefy Agent Skill from `docs.predictefy.com`, use the `npx skills add` command shown at the top of this README. To install the local `predictefy-cli` skill manifest bundled with this CLI for the cross-tool skill standard:

```bash
predictefy skill install --agents
```

Install for Claude Code:

```bash
predictefy skill install --claude
```

With neither target flag, the CLI uses `~/.claude/skills/predictefy-cli/` when `~/.claude` exists; otherwise it uses `~/.agents/skills/predictefy-cli/`. Pass both flags to install both targets.

Preview target paths and the generated manifest without writing:

```bash
predictefy skill install --agents --read-only --dry-run
```

The manifest teaches the full command surface, the API-envelope and streaming NDJSON contracts, and this safe sequence:

```bash
predictefy doctor
predictefy markets search "central bank" --venue router --json
```

`--read-only` records that posture in the manifest and forbids webhook mutations, temporary listeners, trade previews, confirmed trades, order changes and cancellation, billing, and bridge sessions. It also forbids the `agents` commands that change or stop something: `agents fork`, `agents halt`, `agents kill`, `agents kill-switch engage`, and `agents kill-switch reset`. Existing-endpoint listening remains read-only. These are instructions to the AI agent; they do not block the commands in your terminal.
