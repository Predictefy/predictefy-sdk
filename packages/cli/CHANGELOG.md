# Changelog

Notable changes to `@predictefy/cli`. Dates are UTC. From 1.0.0-beta.18 every release lists its Breaking
Changes and Deprecations first, with a sunset date when one is set, or says None.

## Unreleased

## 1.0.0-beta.28 (2027-01-01)

Requires `@predictefy/sdk` 1.0.0-beta.28.

### Breaking Changes

- Trading Agent commands now reject rolling series targets unless `intervalSeconds` is an integer
  from 60 to 2,678,400 (one minute to 31 days). The error shows both limits.

### Deprecations

None.

### Changed

- Trade commands support locally signed Novig V3 submissions and order refreshes. Venues that
  accept unsigned relay requests no longer require a wallet signature for those requests.

## 1.0.0-beta.27 (2026-12-30)

Requires `@predictefy/sdk` 1.0.0-beta.27.

### Breaking Changes

None.

### Deprecations

None.

### Added

- `predictefy agents preview-backtest` tests an unsaved strategy on recent history and saves
  nothing. `predictefy agents clone <slug>` copies a public template into a private draft. Both need
  a signed-in Portal session.
- `predictefy agents halt <run-id> --flatten --confirm` stops a live run, cancels its open orders,
  and sells its positions with real money. It needs a signed-in Portal session and an
  `--idempotency-key`.
- `predictefy agents-live eligibility` shows your live trading eligibility, with the
  `currentTermsVersion` and `currentTermsHash` that `agents-live consent` needs.
- `predictefy agents backtest` and `predictefy agents backtests` show backtest progress when the API
  returns it.
- `predictefy agents propose` shows the automatic preview backtest when the reply includes one.

### Changed

- Lockstep release at `1.0.0-beta.27`, updating `@predictefy/sdk` to `1.0.0-beta.27`.
- The live consent commands now say where to find the terms version and hash when either value is
  missing or invalid.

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
- No command or flag changes in this release.

## 1.0.0-beta.25 (2026-12-29)

Requires `@predictefy/sdk` 1.0.0-beta.25.

### Breaking Changes

None.

### Deprecations

None.

### Changed

- Streamlined command dispatch, argument parsing, output formatting, and skill-manifest generation
  with full CLI compatibility preserved.
- Aligned the package README with the current 77 default / 87 total MCP tool surface.
- Updated `@predictefy/sdk` to `1.0.0-beta.25` (including Opinion account list and error handling
  fixes, 32-bit order salts for direct Predict.fun orders, and streamlined SDK request handling,
  market filtering, and error formatting).

## 1.0.0-beta.24 (2026-12-29)

Requires `@predictefy/sdk` 1.0.0-beta.24.

### Breaking Changes

- `--field clientOrderId=...` is now a usage error. Use `--idempotency-key` to give an order your own id.

### Deprecations

None.

### Added

- `predictefy trade buy` and `trade sell` accept `--idempotency-key <key>`. Repeating a preview with the
  same key returns the same stored order instead of using your daily spend limit again. `trade submit`
  accepts it too. The CLI refuses a reused key whose order has a different side, market, outcome or
  `endUserRef`. On Hyperliquid it also refuses a different `reduceOnly`, `tif` or `trigger`.
  Except on Hyperliquid, it checks the order with a dry run first and stores nothing if that check fails.
  All three commands also accept `--idem <key>` as a short form of `--idempotency-key <key>`.
- `PREDICTEFY_API_URL` and `--base-url <url>` select another API deployment. The address must be
  `https://`, or `http://` on localhost. `watch` refuses a custom address, because it streams only
  from the hosted service.
- `predictefy agents` works with Trading Agent Studio: `templates`, `template`, `schema`, `strategies`,
  `strategy`, `revisions`, `fork`, `backtests`, `backtest`, `runs`, `run`, `run-events`, `halt`, `kill`,
  and `kill-switch status`, `engage` and `reset`. It covers backtests and runs in `alerts` or `paper`
  mode only, and no command places a real order. Use a personal API key, because organization keys are
  refused. The stop and reset commands need a key with `trade` permission. `fork` and every stop or
  reset need `--idempotency-key`. `halt`, `kill`, `kill-switch engage`
  and `kill-switch reset` also need `--confirm`. While Studio is not open on the service you call, these
  commands exit 1 with the code `NOT_ENABLED`.
- The `agents` lists take the filters of the API: `templates --sort`, `backtests --revision`,
  `runs --status` and `--mode`, and `run-events --kind`. `fork` takes `--org-id`. An id that is not a
  UUID, or a text that is too long, exits 2 and sends nothing.
- `skill install` lists the `agents` commands. With `--read-only`, the skill also forbids `agents fork`,
  `agents halt`, `agents kill`, `agents kill-switch engage` and `agents kill-switch reset`.
- With `--json`, an error the CLI prints itself now includes `error.details` when the error has it,
  such as `headRevision` or `issues`. Credentials inside it are redacted.

- `trades` and `candles` accept `--start`, `--end` and `--market-id`. `trades` also accepts `--cursor`,
  so you can read older trades and page through them.

### Changed

- `doctor` suggests a plan upgrade, not credits, when the API answers `PLAN_REQUIRED`.
- `sports --avg-weights` accepts whole numbers from 0 to 10, which is the API's own limit, and `--line`
  accepts decimal numbers only. A value such as `0x10` exits 2 instead of filtering on another line.
- `trade submit` on Hyperliquid refuses an order whose side does not match `--side`.

### Fixed

- `funding steps --venue polymarket --field amount=25` sends the amount as text. The CLI sent a JSON
  number, which the API always refused.
- Hosted Predict.fun orders now use a positive 32-bit integer `salt` to prevent venue rejections.
- A reused `--idempotency-key` on a Predict.fun `LEGACY` market is refused when the stored order has a
  different strategy, `isPostOnly` or `isFillOrKill`. The CLI printed that order as if it matched.
- `bridge quote`, `bridge status` and `funding transfer-plan` refuse a blank optional flag, such as
  `--slippage ""` from an unset variable, and exit 2. The API ignored a blank `--slippage` or
  `--to-address`, so the quote had no price limit or paid the source address.
- `skill install` refuses to write through a `SKILL.md` that is a symbolic link. It replaced the
  contents of the file behind the link.

## 1.0.0-beta.23 (2026-12-25)

Requires `@predictefy/sdk` 1.0.0-beta.23.

### Breaking Changes

- `discrepancies`, `matches`, `markets filter`, and `portfolio` refuse `--venue` with exit 2. They
  ignored it before and returned rows from every venue.

### Deprecations

None.

### Changed

- `whoami` lists the API key's scopes. With `--json` it prints the `GET /v1/auth/scopes` response
  instead of a venue capability map.
- `help` exits 0, not 2.

### Fixed

- `webhooks create` and `webhooks rotate` print the whole signing secret. It was cut to 41 characters,
  and the API shows it only once. A cut secret cannot be recovered. If you saved one, run
  `webhooks rotate <id>` to get a new secret, and store the new one. Add `--json` to that command if a
  script captures it.
- Output hides a multi-line private key held in a `PREDICTEFY_VENUE_CRED_*` variable, including inside
  JSON.
- Human output and errors drop terminal control codes from venue text such as trader names.
- `trade buy` and `trade sell` say what is wrong with an invalid size. They exited 2 with no message.
- `webhooks listen --interval` refuses more than 2147483 seconds, which made it poll without a pause.
- Closing the output early, as `head` does, no longer prints a stack trace. The command finishes its
  work and keeps its exit code. `watch` and `webhooks listen` stop, as they do on Ctrl-C.
- `config init` and `config show` explain an existing or missing config file.
- `skill install --read-only` also forbids previews, `trade modify`, billing, and bridge sessions.

## 1.0.0-beta.22 (2026-12-24)

Requires `@predictefy/sdk` 1.0.0-beta.22.

### Breaking Changes

None.

### Deprecations

None.

### Added

- `predictefy trade doctor` checks your trading setup in one read-only command: API key scopes,
  enabled execution venues, which credentials are set, and the next step for each venue. It needs no
  trading opt-in or signing key, and supports `--json`. It exits 1 if it reports any issue. Set
  `PREDICTEFY_EXEC_BASE_URL` to include the venue checks.

## 1.0.0-beta.21 (2026-12-23)

Requires `@predictefy/sdk` 1.0.0-beta.21.

### Breaking Changes

None.

### Deprecations

None.

### Added

- `predictefy traders smart-money` now supports `--min-score <n>` (integer 0 to 100),
  `--market <id>`, `--wallet <address>`, `--category <cat>` (`bot`, `whale`, `smart`, `fresh`,
  `fish`), `--window <window>` (`day`, `week`, `month`, `all`), and `--cursor <token>` for paging.
  The README has matching examples.

## 1.0.0-beta.20 (2026-12-19)

Requires `@predictefy/sdk` 1.0.0-beta.20.

### Breaking Changes

- `PREDICTEFY_HOME` must be an absolute path. A relative value (or a blank home directory) is now
  a usage error instead of a config read from the current directory.
- `PREDICTEFY_EXEC_BASE_URL` must be an `https://` URL (`http://` only on loopback) without
  credentials, query, or fragment. Other values are a usage error before any request.

### Deprecations

None.

### Changed

- README documents agent skill installation with `npx skills add docs.predictefy.com` and links the
  three new guides: real-time Polymarket data, Polymarket and Kalshi history, and the MCP server
  for Polymarket and Kalshi.

### Fixed

- `--field` keeps a bare `1e999` or an integer above 2^53 as its literal string, and rejects such a
  number nested in an object or array, instead of sending `null` or a rounded value.
- JSON arguments (`markets filter`, `events filter`, `--ask-levels`) reject non-finite numbers and
  integers above 2^53 instead of sending them as `null` or rounded values.
- `[trading] enabled` stays off when the key or the `[trading]` table repeats, or when an `enabled`
  line is not a plain boolean.
- `config show` redacts every `api_key` assignment, including quoted key names, multi-line strings,
  and lines with trailing text.
- `skill install` refuses a relative home directory instead of writing into the current directory.

## 1.0.0-beta.19 (2026-12-16)

Requires `@predictefy/sdk` 1.0.0-beta.19.

### Breaking Changes

None.

### Deprecations

None.

### Changed

- No command changes. Version aligned with `@predictefy/sdk` 1.0.0-beta.19, which adds
  read-only mode to the MCP server, MCP Registry discovery, and a Claude Code plugin bundle.

## 1.0.0-beta.18 (2026-12-15)

Requires `@predictefy/sdk` 1.0.0-beta.18.

### Breaking Changes

None.

### Deprecations

None.

### Fixed

- `watch` output for trade frames now shows `status`, `dropReason`, `blockNumber`, `provenance`
  and `seenAt` when the frame carries them (#5945).

## 1.0.0-beta.17 (2026-12-11)

Requires `@predictefy/sdk` 1.0.0-beta.17.

### Changed

- No command changes. Version aligned with `@predictefy/sdk` 1.0.0-beta.17, the first release
  published through npm Trusted Publishing (OIDC) (#5739).

### Fixed

These hosted API fixes need no client code change:

- `pm-scanner best-odds` fills the row cap with selections quoted on more venues first, then takes
  turns across fixtures (#5744).
- `matches markets` returns the same pairs with lower latency (#5740).

## 1.0.0-beta.16 (2026-12-11)

Requires `@predictefy/sdk` 1.0.0-beta.16.

### Added

- `predictefy pm-scanner neg-risk|logical|opposing-bids` for the PM Scanner Phase 3 feeds, and
  `predictefy pm-scanner futures-hedge` for the stateless hedge calculator (#5645).

### Fixed

- At the offset cap, `pm-scanner neg-risk` now suggests `--strategy` instead of the
  `--min-pair-score` filter it rejects (#5653).
- `pm-scanner futures-hedge` rejects a blank or over-64-character `--fee-category` locally with
  exit code 2 (#5653).

## 1.0.0-beta.15 (2026-12-08)

Requires `@predictefy/sdk` 1.0.0-beta.15.

### Added

- `predictefy pm-scanner` subcommands for the six read-only `/v1/pm-scanner/*` feeds (#5412).

## 1.0.0-beta.14 (2026-12-06)

Requires `@predictefy/sdk` 1.0.0-beta.14.

### Fixed

- CLI numeric and field argument parsers reject malformed input, and the TOML parser stops at
  table boundaries (#5171).
- Picks up the Polymarket FAK and FOK order and XO signing fixes from `@predictefy/sdk`
  1.0.0-beta.14 (#5158).

## 1.0.0-beta.13 (2026-12-05)

Requires `@predictefy/sdk` 1.0.0-beta.13.

### Added

- `predictefy arbitrage --cursor <token>` continues paging with the `nextCursor` from a `--json`
  answer. Pass the same filters as the first page.

### Changed

- `predictefy arbitrage` always reads through the router. `--venue <slug>` keeps the assessments
  that have a leg on that venue.
- Market list commands accept every live API `--sort` value: `volume`, `totalVolume`, `liquidity`,
  `newest`, `closeDate`, `rewardsDailyRate`, `updatedAt`, `priceChange24h`, `priceChange7d`,
  `priceChange30d`, `price` and `lifetimeVolume`.
- `events --sort` accepts `totalVolume`.

### Fixed

- `trade buy` and `trade sell` keep numeric IDs longer than 15 digits and IDs with leading zeros
  exactly as entered.
- `watch` removes interrupt and abort listeners when a stream ends or setup fails.
- Status checks and local webhook forwards honor cancellation. `webhooks listen` releases
  unused forward response bodies and keeps polling after a forward fails.
- `--json` handles HTTP responses with no body. Table output handles large result sets.

### Security

- `config show` redacts duplicate and unquoted `api_key` entries.
  `config init` creates new configuration directories with owner-only permissions.
- Status checks and `webhooks listen --forward` reject HTTP redirects.

## 1.0.0-beta.12 (2026-11-09)

Requires `@predictefy/sdk` 1.0.0-beta.12.

### Added

- `predictefy sports launches` reads the static launch answer. Human output is one line per sport
  (`launched` or `preview`, venue count, launch date), the venue list under each launched sport,
  and available pairs with the launch snapshot date. `--json` prints the raw envelope. A
  `Joined later:` line lists venues whose join date differs from the launch date.
- Market list commands accept `--undated <mode>`, `--ids <ids>` (up to 80, and the response keeps
  the requested order) and `--updated-after <time>`, plus `--sort updatedAt`.
- `predictefy clusters markets` accepts `--status open|closed|all`, and cluster commands accept
  `--sort volume` where the market cluster route supports it.

### Changed

- A bounded page from a server that does not echo the applied close bounds exits 1, with the
  `CLOSE_BOUNDS_IGNORED` error envelope in `--json` mode.
- `clusters events` and the canonical cluster list refuse `--sort volume`, which only the market
  cluster route supports.
- `--venue` is refused on commands that cannot apply it instead of being silently ignored.
- `prophetx` joins the dark-venue list, so the venue summary and validation omit it until it is
  available.

### Fixed

- `discrepancies qualify` refuses parent listing filters and `--venue`, so a filter cannot be
  silently dropped.

## 1.0.0-beta.11 (2026-10-06)

Requires `@predictefy/sdk` 1.0.0-beta.11.

### Added

- `predictefy sports history <fixtureId>` reads recorded prices with filters, movement and recorder
  warnings; JSON preserves the envelope, and disabled routes name the history switch.
- `predictefy arbitrage --stake <usd>` requests a USD allocation; invalid amounts and limits above
  100 with stake fail locally before an SDK call.
- `predictefy matches markets`, `matches list`, `matches browse` and `matches prices` take
  `--pair-venues <list>`: both legs must be on the listed venues, at least two venues, browse only.
- `--close-after` and `--close-before` on `markets list`, `markets page`, `markets search`,
  `markets screen`, `screen`, `events` and `events page`; a page from a server that ignored the bounds exits
  1, with the `CLOSE_BOUNDS_IGNORED` error envelope in `--json` mode.

### Changed

- In `--json` mode a failure prints the server's body only when it came from a non-2xx response and parses
  as JSON; any other failure, including one after a 2xx response or behind a non-JSON error page, prints
  the CLI error envelope (`{ success: false, error: { code, message, retryable } }`). In beta.10 a failure
  after a 2xx capture printed that success envelope with exit 1, and a non-JSON error body was printed raw.
- `events get`, `events metadata` and `events filter` exit 2 when `--limit`, `--offset`, `--status`,
  `--sort`, `--close-after` or `--close-before` is present, and `clusters get` exits 2 when `--limit`,
  `--offset`, `--sort`, `--category` or `--has-discrepancy` is present. In beta.10 the page and sort flags
  reached the parent command and the lookup succeeded; the close flags did not exist and were refused as
  unknown options. `events series` forwards limit, offset, status and sort and
  refuses the close flags; `events page` and `clusters list|markets|events` apply filters held by their
  parent command; `venues metrics` uses the global `--venue`.
- Hosted data API can gzip with `Accept-Encoding: gzip` when enabled; SDK decoding is automatic.
  Page responses are otherwise unchanged.

## 1.0.0-beta.10 — 2026-09-29

Requires `@predictefy/sdk` 1.0.0-beta.10.

Sports is live from 2026-09-29. The `ROUTE_NOT_FOUND` handling stays for deployments with it
switched off; the human error hint, skill manifest and README now say so instead of describing a
dark launch.

### Added

- `predictefy sports facets|competitions|teams|fixtures|fixture|screen|compare` wraps the seven
  sports SDK reads. Human output includes price comparisons, Predictefy's fair/edge footnote,
  gross-price labels for unknown fees, degraded warnings, and next-page cursors. Invalid
  options fail before an SDK call. Dark `ROUTE_NOT_FOUND` errors explain the launch switches
  and that the call was not charged; `--json` keeps the raw envelope. Requires the SDK release
  that adds the sports verbs; no server change.
- Sends a User-Agent of the form `predictefy-<name>/<version>`.

## 1.0.0-beta.9 — 2026-09-18

Requires `@predictefy/sdk` 1.0.0-beta.9. No CLI source changes; the version follows the SDK line
so the packed manifest pins `@predictefy/sdk` at exactly `1.0.0-beta.9` rather than a stale one.

## 1.0.0-beta.8 — 2026-09-16

Requires `@predictefy/sdk` 1.0.0-beta.8.

### Added

- `predictefy watch trades <marketId> --status confirmed|pending|all` follows Polymarket
  public-mempool fills (Pro plan or above).
- `predictefy webhooks rotate <id>` rotates an endpoint's signing secret (human and `--json`
  output like the other webhook commands); the read-only skill manifest lists it among the
  forbidden mutations.

### Changed

- Errors surfaced through the SDK honour the server's `retryable` flag on rate limits and never
  carry the API key in any field.

## 1.0.0-beta.7 — 2026-09-14

Requires `@predictefy/sdk` 1.0.0-beta.7. No CLI source changes; the version follows the SDK
line, so cross-venue rows printed by the CLI carry the match score fields.

## 1.0.0-beta.6 — 2026-09-04

Requires `@predictefy/sdk` 1.0.0-beta.6.

### Fixed

- `predictefy venues` no longer exits 1 with a single error line when a venue is dark: the
  command walks only available venues, uses `Promise.allSettled`, renders a `status` column
  (`served` / `dark` / `unavailable`), and exits 0 whenever at least one venue answered.

### Changed

- Package metadata: `homepage`, `repository` (with `directory`) and `bugs`.
- README documents `predictefy markets screen` and the top-level `predictefy screen` alias, and
  says 16 available venues.

## 1.0.0-beta.5 — 2026-09-02

Requires `@predictefy/sdk` 1.0.0-beta.5.

### Added

- `screen` and `markets screen` provide the cross-venue market-screening command
  surface.

### Changed

- Human-readable market output includes all eight price-change windows and each
  outcome's tape coverage mechanism.

### Fixed

- The README replaces its stale beta.2 install literal with a version placeholder
  and adds the current agent-onboarding paths and surface counts.

## 1.0.0-beta.4 — 2026-08-25

Requires `@predictefy/sdk` 1.0.0-beta.4, so market output picks up the windowed
`priceChange1h`/`priceChange7d` fields described in that package's changelog.

## 1.0.0-beta.3 — 2026-08-17

Requires `@predictefy/sdk` 1.0.0-beta.3, so this release picks up the client-signed
venue-account submit routes and the venue-state corrections listed in that package's
changelog.

### Changed

- `data.predictefy.com` and `exec.predictefy.com` are the canonical hosts. The Railway
  origins stay supported.

### Fixed

- The phase-1 venue list no longer calls pascal, xo, pred and predictstreet
  data-only. Their trading verbs follow the shared server registry: pascal has
  build, submit and cancel; xo, pred and predictstreet have build and submit.

### Removed

- SuiBets and Baozi left every live surface.

## 1.0.0-beta.2 — 2026-08-10

First published beta line. See `docs/DEPLOYMENT.md` §6.2.83 for the release record.
