// WHY (2026-09-23, L12): Agents can discover sports while its API routes launch dark.
const READ_ONLY_NOTE =
  '\n## Read-only mode\n\nThis installation is marked read-only. Do not run `webhooks create`, `webhooks delete`, `webhooks rotate`, temporary `webhooks listen`, `trade buy`, `trade sell`, `trade submit`, `trade cancel`, `trade modify`, `billing checkout`, `billing subscribe`, `billing portal`, `bridge session create`, `bridge session payment`, `agents fork`, `agents halt`, `agents kill`, `agents kill-switch engage`, or `agents kill-switch reset`. Listening is read-only only when `--endpoint <id>` names an existing endpoint.\n';

const SKILL_MANIFEST_WRITABLE = `---
name: predictefy-cli
description: Query Predictefy prediction-market data and intelligence safely from a terminal.
---

# Predictefy CLI

Use one command surface for every venue. Change \`--venue <slug>\`; never invent venue-specific command namespaces.

## Safe start

1. Run \`predictefy doctor\`.
2. Search with \`predictefy markets search "<query>" --venue router --json\`.
3. Inspect one result with \`predictefy markets get <id> --venue <slug> --json\`.

Set \`PREDICTEFY_API_KEY\` or use \`predictefy config init\`. Never put secrets in command arguments.

## JSON contract

For a one-request API command, \`--json\` writes the API response bytes unchanged. Success is \`{success:true,data:...}\`; API failure is \`{success:false,error:...}\` on stdout with exit 1. Do not wrap or rename fields. \`status\` is the API's documented raw-JSON exception. \`webhooks listen --json\` is the streaming exception: one delivery object per newline. \`trade doctor --json\` prints one combined JSON report with three fields: \`scopes\`, \`venues\`, and \`issues\`. Other composite and local commands do not accept \`--json\` because they have no single API response to print.

## Trading safety

Run \`predictefy trade doctor --json\` first. It is read-only and reports key scopes, enabled venues, which credentials are set, and the next step for each venue. An entry in \`issues\` means that part is unknown, not that no venue is available.

ALWAYS run \`trade buy\` or \`trade sell\` to create a persisted unsigned preview. Show its complete artifact and digest to the user. Submit only with the exact command the preview prints: \`trade submit <executionId> --side buy|sell --artifact-digest <digest> --yes\`. Never rebuild between review and signing. Pass \`--idempotency-key <key>\` on \`trade buy\` or \`trade sell\` with one new key per intended order; if a preview fails, repeat it with the SAME key. Signing keys and venue API credentials belong only in environment variables; never put them in arguments, config, logs, or chat. Venue credentials use \`PREDICTEFY_VENUE_CRED_<VENUE>_<FIELD>\`.

Which venues can trade is decided at runtime by the server venue registry, not by this skill: run \`predictefy exec venues\` to see the armed venues. Never claim a venue is tradeable from memory.

\`--field\` is for ADDITIVE venue fields only. It cannot set \`venue\`, \`owner\`, \`isBuy\`, \`side\`, \`price\`, \`size\`, \`outcome\`, \`outcomeSide\`, \`dryRun\`, \`idempotencyKey\`, or \`clientOrderId\`, which come from the command's own arguments and flags; attempting it is a usage error. \`--tif\` applies to \`hyperliquid\` only. \`trade buy\`/\`trade sell\` do not serve \`polymarket_us\`, and \`trade cancel\`/\`trade modify\` sign for \`hyperliquid\` only: use the REST API or SDK for those. Report a refusal to the user verbatim; never work around it.

## Commands

- \`status\`, \`whoami\`, \`doctor\`
- \`venues\`, \`venues metrics\`
- \`markets search <query>\`, \`markets get <id>\`, \`markets list\`, \`markets page\`, \`markets categories\`, \`markets tags\`, \`markets has\`, \`markets orderbooks <ids...>\`, \`markets execution-price <outcomeId>\`, \`markets filter <criteria>\`
- \`events\`, \`events get <id>\`, \`events page\`, \`events metadata <eventId>\`, \`events series\`, \`events filter <criteria>\`
- \`orderbook <marketId>\`, \`trades <marketId>\`, \`candles <marketId> --timeframe <resolution>\`
- \`clusters\`, \`clusters list\`, \`clusters get <id>\`, \`clusters markets\`, \`clusters events\`
- \`discrepancies\`, \`discrepancies qualify <clusterId> --size <n>\`, \`arbitrage --venue router\`
- \`matches list\`, \`matches browse\`, \`matches markets\`, \`matches prices\`, \`matches compare\`, \`matches hedges\`, \`matches related\`, \`matches events\`
- \`sports launches|facets|competitions|teams [query]|fixtures|fixture <fixtureId>|screen|compare <fixtureId>|history <fixtureId>\`: a cross-venue price comparison, live since 2026-09-29 (\`history\` is off behind its own switch) (\`ROUTE_NOT_FOUND\` where a deployment has it switched off); \`sports screen\` has a second switch; edge and fair are Predictefy's own definitions. \`sports launches\` reads the launch record per sport; \`launchStatus\` is a label, not a filter: preview sports are served too.
- \`pm-scanner arbitrage|middles|plus-ev|low-hold|best-odds|line-movements\`: live scanner feeds, read-only; in the opportunity feeds (\`arbitrage\`, \`middles\`, \`low-hold\`, \`plus-ev\`) call a row arbitrage only when its \`label\` is \`arbitrage\`, and treat every other row as an indicative price discrepancy; \`best-odds\` and \`line-movements\` are quote and price-change feeds, not discrepancy claims; arbitrage and middles need the arbitrage plan feature, plus-ev and low-hold need price_gap
- \`pm-scanner neg-risk|logical|opposing-bids\`: Phase 3 opportunity feeds with the same label rule (a row is arbitrage only when its \`label\` is \`arbitrage\`); each needs the arbitrage plan feature. \`pm-scanner futures-hedge\` is a stateless hedge calculator open to every plan; it places no order, and \`lockedProfitUsd\` stays null unless identity is verified and the cost basis is complete
- \`traders leaderboard\`, \`traders wallet <address>\`, \`traders smart-money\`, \`traders market-trades <marketId>\`, \`traders holders <marketId>\`, \`traders wallet-trades <address>\`
- \`portfolio <address>\`
- \`accounts capabilities|snapshot|balances|positions|open-orders|fills\` — each needs an explicit \`--venue\`
- \`funding requirements|steps|transfer-plan\`, \`bridge quote|status\`, \`bridge session create|get|payment\`
- \`feeds list|markets|ticker|tickers|candles|orderbook|oracle-round|oracle-history|history\`
- \`billing checkout|subscribe|portal\` — these print a Stripe URL; the CLI never takes payment details
- \`sql "<query>"\` (needs an API key with the \`sql\` scope), \`mappings <venue:marketId...>\`
- \`webhooks create\`, \`webhooks list\`, \`webhooks delete\`, \`webhooks rotate\`, \`webhooks listen\`
- \`trade buy\`, \`trade sell\`, \`trade submit\`, \`trade cancel\`, \`trade modify\`, \`trade status\`, \`trade doctor\`
- \`exec venues|orders|trades|positions|balance\`
- \`agents templates|template <slug>|schema|strategies|strategy <id>|revisions <strategy-id>|backtests <strategy-id>|backtest <id>|runs|run <id>|run-events <id>\`, \`agents fork <id>\`, \`agents halt <run-id>\`, \`agents kill <run-id>\`, \`agents kill-switch status|engage|reset\`: Trading Agent Studio, alerts, paper runs and backtests only; no command here places a real order. Use a personal API key; organization keys are refused. \`NOT_ENABLED\` means Studio is not open on this deployment, so do not retry. \`fork\` and every stop or reset need \`--idempotency-key <key>\`: use a new key per action, and the SAME key to retry it. \`halt\`, \`kill\`, \`kill-switch engage\` and \`kill-switch reset\` also need \`--confirm\`: pass it only after the user approves that exact action. \`kill-switch engage\` without \`--run-id\` stops EVERY run of the account. A stopped run cannot restart, and its simulated positions stay open
- \`watch orderbook|trades|price|feed-ticker|arbitrage\` — streams until Ctrl-C; \`--raw\` emits NDJSON

Treat discrepancies as indicative. Call output arbitrage only when the API returns executable assessments that passed its live depth, fees, open-market, and resolution-equivalence gates.
`;

const SKILL_MANIFEST_READ_ONLY = `${SKILL_MANIFEST_WRITABLE}${READ_ONLY_NOTE}`;

export function skillManifest(readOnly: boolean): string {
  return readOnly ? SKILL_MANIFEST_READ_ONLY : SKILL_MANIFEST_WRITABLE;
}
