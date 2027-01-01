# predictefy — Python SDK + CLI

The official Python client for **Predictefy's unified prediction-market intelligence
and execution infrastructure**. Integrate once against one normalized contract, then
change the venue client or `venue` parameter to access a different prediction-market
venue.

The Python client covers the normalized data surface across all 16 available product venues
(Polymarket, Kalshi, Opinion, Myriad, Gemini,
Hyperliquid, Limitless, Polymarket US, Rain, PredictFun, SX Bet, Pascal, XO Market,
PRED, PredictStreet, and Novig), plus the cross-venue router, history, market relationships,
and capability-qualified Trader Intelligence. Smarkets is implemented but dark on this
deployment, with no agreement — every `/api/smarkets/…` read answers `404 EXCHANGE_NOT_AVAILABLE`
; so it is not counted among the available venues. Current execution and client-side signing
coverage is documented separately per SDK and venue.

This Python client exposes Pascal, XO Market, and PRED as read integrations: catalog reads and
order books on all three, plus a public trades tape on Pascal only. Pascal alone has hosted account
reads, and none has a venue-history path. Their execution routes (like every other venue's) are
reachable only through the separate execution service (`client.exec`, see below), and only where the deployment has
armed them; `client.exec.list_venues()` is the honest answer for any given deployment.

Thin by design: **three runtime dependencies** (`httpx` for REST, `websockets` for the async
stream client, `orjson` for fast stream JSON parsing), Python 3.10+. REST calls are synchronous and streaming uses `asyncio`.
The hosted clients wrap the REST and stream APIs. The optional Direct adapters sign venue requests locally.

## Using an LLM or building an agent?

Install the Predictefy Agent Skill for AI coding agents (Claude Code, Codex, Cursor, and other compatible tools):

```bash
npx skills add docs.predictefy.com
```

For prompt-based context without tool calls, paste `https://docs.predictefy.com/llms.txt` into your LLM.

Guides:

- [Get real-time Polymarket data](https://docs.predictefy.com/guides/polymarket-realtime-data/)
- [Download Polymarket and Kalshi historical data](https://docs.predictefy.com/guides/polymarket-kalshi-history/)
- [MCP server for Polymarket and Kalshi](https://docs.predictefy.com/guides/mcp-polymarket-kalshi/)
- [AI agents guide](https://docs.predictefy.com/guides/agents/)

## Install

> **Beta version:** This guide covers `predictefy==1.0.0b28`. Pin an exact version from PyPI
> or install the local package from the repository.

```bash
pip install --pre predictefy  # --pre: the SDK is a 1.0.0-beta pre-release; needs Python 3.10+
uv pip install --pre predictefy  # the same install with uv
```

If pip reports `No matching distribution found`, check that your Python is 3.10 or newer.

The client uses two hosts. `https://data.predictefy.com` serves reads and paper trading
(`/v1/paper/*`). `https://exec.predictefy.com` serves live orders (`/v1/exec/*`), through
`client.exec`.

## Quickstart

```python
from predictefy import Predictefy

client = Predictefy(api_key="pk_...")  # or set PREDICTEFY_API_KEY
markets = client.polymarket.fetch_markets({"limit": 5, "query": "fed"})
for m in markets:
    print(m["marketId"], m["title"])
print(f"{len(markets)} of {markets.page['total']} total")
```

Venue clients use the same normalized method names, but each verb remains capability-qualified:

```python
# Books, the tape, and candles are outcome-keyed: resolve an outcomeId from that
# venue's own catalog first. A venue-native ticker or symbol is not resolved for you.
markets = client.kalshi.fetch_markets({"limit": 1, "status": "active"})
outcome_id = markets[0]["outcomes"][0]["outcomeId"]

book_response = client.kalshi.fetch_order_book(outcome_id)
book = book_response["data"]
candle_response = client.kalshi.fetch_ohlcv({
    "outcomeId": outcome_id,
    "resolution": "1h",
    "limit": 500,
})
candles = candle_response["data"]
history_provenance = candle_response.get("meta")

# exchange(id) is the dynamic form of the same verbs on any venue.
hyperliquid = client.exchange("hyperliquid")
hl_markets = hyperliquid.fetch_markets({"limit": 1, "status": "active"})
hyperliquid.fetch_trades(hl_markets[0]["outcomes"][0]["outcomeId"])

client.router.fetch_markets({"query": "election", "status": "active"})  # all venues
client.polymarket.fetch_categories()
client.router.fetch_tags({"category": "sports"})
client.kalshi.has()                                   # the venue's per-verb capability map
client.kalshi.fetch_event_metadata("kalshi:KXFED-26MAR")  # venue-native metadata (Kalshi only)
```

`fetch_markets_paginated` and `fetch_events_paginated` are the documented aliases of
`fetch_markets` / `fetch_events` (same handler, same page envelope). `has()` returns `True`,
`False`, or `"emulated"` per verb — an emulated book is reconstructed, never a native feed.
`fetch_event_metadata` passes Kalshi's body through under `raw`; every other venue honestly
raises `NotSupportedError`.

## Cross-venue router and qualification

`client.router` now matches the TypeScript SDK's complete router REST surface. The router
includes match discovery, indicative price comparisons, verified relationship edges, pure
caller-supplied filters, matched-cluster projections, and live-book arbitrage assessment:

```python
matches = client.router.fetch_market_matches({"marketId": "polymarket:btc"})
pairs = client.router.fetch_matched_markets({"category": "crypto"})
prices = client.router.compare_market_prices("polymarket:btc")
hedges = client.router.fetch_hedges({"slug": "bitcoin-100k"})
related = client.router.fetch_related_markets("polymarket:btc")
filtered = client.router.filter_markets(markets, {"liquidity": {"min": 1000}})
assessments = client.router.fetch_arbitrage({"contracts": 100, "stake": 100})
```

`fetch_matches` and `fetch_matched_prices` remain deprecated wire-compatible aliases of
`fetch_market_matches` and `fetch_matched_markets`. Rows stay explicitly indicative unless
the live evidence supports the stronger label.

For one stored discrepancy, request the API's fail-closed eight-check qualification evidence:

```python
qualification = client.qualify_discrepancy({
    "clusterId": "cluster:btc",
    "size": 250,
    "venues": ["polymarket", "kalshi"],
})
print(qualification["label"], qualification["disqualifiedBy"])
```

## Streaming (async WebSocket)

`AsyncPredictefyStream` streams from `wss://stream.predictefy.com/v1/stream` over ONE shared
socket. It mirrors the TypeScript SDK's stream helpers: `watch_order_book`,
`watch_order_books`, `watch_trades`, `watch_arbitrage` and `watch_feed_ticker`.
`watchAllOrderBooks` and `watchPrices` are TypeScript-only for now.

```python
import asyncio
from predictefy import AsyncPredictefyStream, PredictefyStreamError

async def main() -> None:
    async with AsyncPredictefyStream(api_key="pk_live_...") as stream:
        async with stream.watch_order_book("polymarket", "0xabc...") as books:
            async for event in books:  # every event carries a FULL book
                print(event.book.bids[:1], event.book.asks[:1])

asyncio.run(main())
```

- **Auth:** the key is sent only in the first-frame `{"op": "auth"}` handshake, never in the
  URL. `stream_url` must be `wss://` (`ws://` only for loopback) and must not carry a key.
  `repr()` of the client prints `api_key='***'`, and the socket's frame logging is silenced.
- **Acks and errors:** each `watch_*` iterator waits for its own `subscribed` ack (bounded by
  `subscribe_timeout`). A per-subscription error such as `PLAN_UPGRADE_REQUIRED`,
  `NOT_SUPPORTED` or `MARKET_NOT_FOUND` raises `PredictefyStreamError` on that iterator only;
  sibling iterators keep streaming. Pass `on_error=` to also observe every error frame.
- **Close codes:** `4001` (bad key), `4002` (no credits), `4004` (connection cap) and `1008`
  fail fast with zero retries. `4008` (auth rate limit) waits at least 60s. Other drops
  (`4003`, `1001`, network) reconnect with jittered exponential backoff and resubscribe.
- **Credit-burn guard:** the retry budget resets only after a connection stays healthy for
  60s. Waiting for an arbitrage silence timeout does not count as healthy. Reconnect attempts
  are also capped at 6 per minute, so a flapping link cannot burn prepaid connection-minutes.
- **Shared subscriptions:** iterators on the same market share one server subscription; the
  server `unsubscribe` is sent when the last one exits. The connection allows at most 50
  subscriptions across all channels, and resubscribes are paced to 50 per 10s.
- **Backpressure:** order books and feed tickers are conflated (you always read the latest
  unread book). Trades use a bounded queue (`max_trade_queue_size`); when it overflows, the
  next trade reports `dropped_count`. Arbitrage yields the latest whole surface.

`watch_arbitrage()` reassembles chunked snapshots and applies deltas, so each item is the
WHOLE current surface. A subscription acknowledgment can arrive before the first complete
snapshot. Rows are relayed unchanged: `label` is `"arbitrage"` only when every
live gate passed, otherwise `"indicative price discrepancy"` with its reason codes. After a
sequence gap, deltas are ignored until a fresh snapshot arrives. If no arbitrage frame arrives
for 60s, the client reconnects, with backoff and up to `max_retries` in a row. If `publishedAt` stays frozen for 90s, `on_arbitrage_status`
receives a `stale` status, then `recovered` when it advances (`include_status=True` also
yields these on the iterator).

All five helpers share one client. Omit `api_key` and the client reads `PREDICTEFY_API_KEY`;
with neither set it raises `PredictefyStreamError` code `STREAM_AUTH_REQUIRED`. The socket
reconnects and resubscribes on its own, so the loops below keep running across drops.

```python
import asyncio
from predictefy import AsyncPredictefyStream, PredictefyStreamError

def on_arbitrage_status(status) -> None:  # plain function, not a coroutine
    print("arbitrage surface", status.status, status.reason)  # "stale" or "recovered"

async def books(stream: AsyncPredictefyStream) -> None:
    # Venue-native ids: Hyperliquid takes the HIP-4 outcomeId "100014910" (the outcome coin
    # "#14910" also works), Predict.fun takes "predictfun:{id}:1" (1 = first outcome, 2 = its
    # complement). Pass several ids to share one iterator; event.market_id says which book.
    async with stream.watch_order_books("hyperliquid", ["100014910"]) as many:
        async for event in many:
            print(event.venue, event.market_id, event.book.bids[:1], event.book.asks[:1])

async def predictfun(stream: AsyncPredictefyStream) -> None:
    async with stream.watch_order_book("predictfun", "predictfun:32153:1") as one:
        async for event in one:
            print(event.type, event.book.bids[:1])

async def arbitrage(stream: AsyncPredictefyStream) -> None:
    async with stream.watch_arbitrage(venues=["polymarket", "kalshi"], min_edge=0.02) as surfaces:
        async for surface in surfaces:  # the WHOLE current surface each time
            for row in surface.rows:
                print(row["label"], row["executable"], row.get("reasons"))

async def feed(stream: AsyncPredictefyStream) -> None:
    async with stream.watch_feed_ticker("binance", "BTC/USDT") as ticker:
        async for event in ticker:
            print(event.feed, event.symbol, event.data["last"])

async def main() -> None:
    # api_key is optional here: it falls back to the PREDICTEFY_API_KEY env var.
    try:
        async with AsyncPredictefyStream(on_arbitrage_status=on_arbitrage_status) as stream:
            await asyncio.gather(books(stream), predictfun(stream), arbitrage(stream), feed(stream))
    except PredictefyStreamError as exc:
        print(exc.code, exc)

asyncio.run(main())
```

```python
async with stream.watch_trades("polymarket", "tok-1", status="pending") as trades:
    async for t in trades:
        print(t.trade["id"], t.status, t.drop_reason, t.dropped_count)
```

Prefer `async with` (or call `aclose()`) so a `break` releases the subscription at once.

**Beta return-shape change:** `fetch_ohlcv` and `fetch_order_book` return the full
`{"success", "data", "meta"?}` response envelope. Before this fix they returned only
`data`, which discarded history provenance and archive coverage/truncation evidence.
For `fetch_order_book`, `data` is one order-book dictionary except for a `since` +
`until` archive range, where it is an ascending list of order-book dictionaries.

List verbs return a `PageList` — an ordinary `list` of dicts with `.page`, `.meta`,
`.next_cursor`, and `.total_count` attached when the endpoint supplies those hints. To
walk an entire catalog, `iterate_markets` follows the cursor for you:

```python
for market in client.polymarket.iterate_markets({"status": "active"}):
    ...  # transparently pages via nextCursor until exhausted
```

## Close-date bounds and echoes

`fetch_markets` and `fetch_events` accept
exclusive `closeAfter` and `closeBefore` bounds. These inputs all represent the same lower bound:

| Python input                                 | Canonical echo             |
| -------------------------------------------- | -------------------------- |
| `date(2026, 10, 5)`                          | `2026-10-05T00:00:00.000Z` |
| `datetime(2026, 10, 5, tzinfo=timezone.utc)` | `2026-10-05T00:00:00.000Z` |
| `"2026-10-05T01:00:00+01:00"`                | `2026-10-05T00:00:00.000Z` |
| `1791158400000`                              | `2026-10-05T00:00:00.000Z` |

Import `date`, `datetime`, and `timezone` from `datetime` for these examples. Naive datetimes
still raise `ValueError` before a request. Date-only strings also mean UTC midnight; epoch
values use milliseconds, not seconds. Extra fractional digits are truncated to milliseconds.

The close-bound echoes sit in page `meta`
beside `meta.asOf` and `meta.provenance`. Each field is present exactly when its matching query parameter was supplied and
accepted. Its value is the parsed bound used by the server, normalized to UTC ISO with
millisecond precision. An unsupplied bound adds no echo.

The Python client refuses pages with missing
or different requested echoes, or echoes for unsent bounds, with non-retryable `CLOSE_BOUNDS_IGNORED`.
The SDK compares echoes with frozen, serialized request values, so caller mutation during a
request cannot change the expected bounds. Missing, null, non-string, misplaced, or mismatched
echoes raise `PredictefyError` with code `CLOSE_BOUNDS_IGNORED`, status `0`, and
`retryable=False`, naming `meta.closeAfter` or `meta.closeBefore`. Existing invalid-bound
validation retains precedence. Undated or known out-of-window rows still fail after echoes
verify; event members are read only after their page's echoes verify.

Venue clients, `router`, `fetch_markets_paginated`, and `fetch_events_paginated` share this
guard. Every `iterate_markets` page is checked before yielding rows. First, continuation, and
empty pages require echoes; equal bounds return an empty page with both echoes. Keep the
original bounds on manual cursor requests. Older servers omit echoes, so bounded calls refuse
their pages. Calls without bounds remain compatible with older servers.

## Auth

Pass `api_key`, or set the `PREDICTEFY_API_KEY` environment variable. The key is sent as
`Authorization: Bearer <key>`, is never logged, and is redacted from every error field
(`message`, `code`, `exchange`).

```python
client = Predictefy(
    api_key="pk_...",
    base_url="https://data.predictefy.com",  # the default
    # exec_base_url defaults to the hosted execution service; pass None to turn client.exec off
    retry_on_429=True,  # auto-retry a GET once on 429 (honoring Retry-After) unless the envelope says retryable: false
)
```

`client.fetch_usage()` reads the calling account's own credit balance, this billing period's
totals with a per-route breakdown, and one page of its credit ledger. The verified key supplies
the account, so no tenant can be selected. Only the ledger is paged, so `hasMore` and `nextCursor`
ride on the returned snapshot alongside `balance` and `period`:

```python
usage = client.fetch_usage(limit=25)
print(usage["balance"], usage["period"]["credits"])
for entry in usage["ledger"]:
    print(entry["createdAt"], entry["reason"], entry["effect"])
```

Reconcile spend on each entry's `effect`, never on `delta`: an execution billing marker stores
`delta: 0` because the trade already decremented the balance directly, and `billingKind` is what
tells that marker from a genuine operator adjustment.

Webhook endpoint management and delivery polling use `client.webhooks`:

```python
endpoint = client.webhooks.create({
    "url": "https://hooks.example.com/predictefy",
    "events": ["execution.status.changed"],
})
endpoints = client.webhooks.list()
page = client.webhooks.deliveries(endpoint["id"], {"after": None, "limit": 50})
client.webhooks.delete(endpoint["id"])
```

The create response is the only response containing the signing secret. Delivery pages are
oldest-to-newest; pass `nextCursor` back as `after`.

## Hosted Account Intelligence

The singular `client.account` namespace reads only the hosted public account endpoints. It
never accepts venue credentials and never performs owner-authenticated venue calls:

```python
capabilities = client.account.fetch_capabilities("polymarket")
snapshot = client.account.fetch_snapshot("polymarket", "0xabc")
balances = client.account.fetch_balances("polymarket", "0xabc", limit=20)
positions = client.account.fetch_positions("polymarket", "0xabc", limit=20, cursor=None)
orders = client.account.fetch_open_orders("polymarket", "0xabc", limit=20, cursor=None)
fills = client.account.fetch_fills("polymarket", "0xabc", limit=20, cursor=None)
```

Account lists preserve `.meta` provenance/cache fields and `.next_cursor`. Balances are
not cursor-paginated and expose the exact wire `totalCount` as `.total_count`. Snapshot
resource dictionaries preserve their `totalCount` fields verbatim. Local venue-credential
and owner-authenticated account endpoints are intentionally deferred.

On `429 Too Many Requests`, a GET is retried **once**, honoring the `Retry-After` header
(bounded to 30s); if it is still rate-limited, a `RateLimitError` is raised. A 429 whose envelope
says `retryable: false` is raised immediately — the server's flag is authoritative and the SDK
never retries against it. POSTs (batch books, execution price, checkout) are never auto-retried.

A GET whose connection drops before a response is retried up to twice, after 250 ms and 750 ms. A
timeout is not retried, and neither is a `502`, `503`, or `504` response without a JSON error body, which
raises with `retryable=True`.

## Execution — pre-signed artifacts only

Execution lives on a **separate service**, and the reads API deliberately does not proxy it.
On the hosted API, `client.exec` is ready by default. If you set a custom `base_url`, pass
`exec_base_url` too: there is no default, so your API key never reaches an origin you did not
choose. Pass `exec_base_url=None` to turn `client.exec` off; it then raises
`EXEC_BASE_URL_REQUIRED`. `exec.list_venues()` works with a key that has the `read` or `trade`
scope. Every other execution route needs the `trade` scope.
`client.auth.scopes()` returns the permissions on your key as `{"scopes": [...]}`.

> **The hosted execution client never signs orders.** It never accepts, transports, or derives a
> private key, mnemonic, or seed. `build_*` returns the venue-shaped **unsigned** artifact.
> You sign it with your wallet or tooling and `submit_order` carries the signature back. Where a
> venue instead authenticates with your own venue API credentials, those are passed through for
> that single request exactly as the route contract defines, and are never persisted.

```python
from predictefy import Predictefy

client = Predictefy(api_key="pk_...")

client.exec.list_venues()                      # venues available for execution

built = client.exec.build_order("polymarket", {
    "outcome": "42", "outcomeSide": "YES",
    "isBuy": True, "price": 0.52, "size": 10,
    "owner": "0x1111111111111111111111111111111111111111",
})
for warning in built.get("warnings", []):      # e.g. a region-blocked hosted relay
    print(warning)

signature = sign_however_you_like(built["unsigned"])   # OUTSIDE this SDK
client.exec.submit_order("polymarket", {
    "executionId": built["executionId"],
    "signature": signature,
    "owner": "0x1111111111111111111111111111111111111111",
})
```

| Method                                                                   | Route                                       |
| ------------------------------------------------------------------------ | ------------------------------------------- |
| `exec.list_venues()`                                                     | `GET /v1/exec/venues`                       |
| `exec.build_order(venue, params)`                                        | `POST /v1/exec/{venue}/orders/build`        |
| `exec.precheck_order(venue, params)`                                     | same route with `dryRun` (persists nothing) |
| `bet.prepare(venue, params)`                                             | short name for `exec.precheck_order`        |
| `exec.submit_order(venue, params)`                                       | `POST /v1/exec/{venue}/orders/submit`       |
| `exec.fetch_order(venue, execution_id)`                                  | `GET /v1/exec/{venue}/orders/{executionId}` |
| `exec.build_cancel(venue, execution_id, params=None)`                    | `POST .../orders/{executionId}/cancel`      |
| `exec.build_batch_cancel(venue, execution_ids)`                          | `POST /v1/exec/{venue}/orders/batch-cancel` |
| `exec.build_modify(venue, execution_id, params)`                         | `POST .../orders/{executionId}/modify`      |
| `exec.refresh_order_status(venue, execution_id, params)`                 | `POST .../orders/{executionId}/refresh`     |
| `exec.caller_auth_request(venue, execution_id)`                          | `GET .../{executionId}/caller-auth-request` |
| `exec.fetch_open_orders / fetch_closed_orders / fetch_all_orders(venue)` | `GET /v1/exec/{venue}/orders`               |
| `exec.fetch_my_trades(venue)`                                            | `GET /v1/exec/{venue}/trades`               |
| `exec.fetch_positions(venue)`                                            | `GET /v1/exec/{venue}/positions`            |
| `exec.fetch_balance(venue)`                                              | `GET /v1/exec/{venue}/balance`              |

Build, cancel, modify, and submit each require a unique `Idempotency-Key`; the SDK mints one
per call unless you pass `idempotency_key=`. Refresh takes none — it only reads venue state.

`build_batch_cancel` builds ONE unsigned cancel for 1 to 20 of your own executions on one venue.
Submit the returned `executionId`, then read `submittedArtifact["results"]` for each target, in
request order. `caller_auth_request` returns the exact venue request (method, path, body and
header names) that you authenticate with your own key. The hosted service never receives that key, and a
venue without a caller-signed path raises `NotSupportedError`.

`precheck_order` returns `{"ok": True, "result": preview}` when the builder accepts the market,
or `{"ok": False, "refusal": error}` for a typed server refusal; a transport failure still
raises, because no decision arrived. `bet.prepare` behaves the same way. Neither submits an order,
and a passing preview does not guarantee that the venue will accept it. A cancel or modify build returns **its own** new
`executionId` — sign and submit that one, not the target order's. `acked` means the venue
accepted and relayed the artifact, not that it is resting or filled: confirm with `fetch_order`
or `refresh_order_status`. `fetch_positions` discloses a fills-derived fallback as
`result.meta["derivation"] == "fills"`, and `fetch_balance` raises `NotSupportedError` while no
venue exposes a native balance reader.

## Direct venue orders

Direct adapters sign orders locally so your transport sends signed requests directly to each venue
with no hosted execution hop. Pass an adapter as `adapter` to `DirectSession` (from
`predictefy.direct`). Keep request headers and bodies out of logs.

| Adapter                     | Venue           | Import path                    | Native signer (`predictefy_exec_core`)      | Fallback (`native_signer=False` or unavailable)                       | Key credentials                                                                                                                      |
| --------------------------- | --------------- | ------------------------------ | ------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `PolymarketDirectAdapter`   | `polymarket`    | `predictefy.direct`            | `PolymarketSigner` (Polygon `chain_id=137`) | Deterministic Python secp256k1 signing                                | `address`, `private_key_hex`, `api_key`, `api_secret`, `api_passphrase` (optional `funder`, `signature_type` 1, 2, or 3; for a type 3 deposit wallet, `funder` is the deposit wallet address and `private_key_hex` is its owner key) |
| `KalshiDirectAdapter`       | `kalshi`        | `predictefy.direct`            | `KalshiSigner` (RSA keys only)              | Optional `cryptography` (RSA-PSS); required for Ed25519 signing       | `api_key_id`, `private_key_pem` (optional `order_api`, default `"events"`)                                                           |
| `PolymarketUsDirectAdapter` | `polymarket_us` | `predictefy.direct`            | `PolymarketUsSigner`                        | Optional `cryptography` (Ed25519)                                     | `api_key_id`, `api_secret_key`                                                                                                       |
| `GeminiDirectAdapter`       | `gemini`        | `predictefy.direct`            | `GeminiSigner`                              | Python stdlib HMAC-SHA384                                             | `api_key`, `api_secret` (optional `account`, `time_in_force`, `maker_or_cancel`, `nonce_mode`)                                       |
| `SxbetDirectAdapter`        | `sxbet`         | `predictefy.direct`            | `SxbetSigner`                               | Deterministic Python secp256k1 (EIP-712)                              | `private_key_hex`, `api_key` (optional `address`, `chain_id`, `verifying_contract`, `base_token`, `time_in_force`, `expiry_seconds`) |
| `HyperliquidDirectAdapter`  | `hyperliquid`   | `predictefy.direct`            | `HyperliquidSigner`                         | Deterministic Python secp256k1 (L1 action)                            | `private_key_hex` (optional `is_mainnet`, `address`, `vault_address`, `expires_after`, `time_in_force`, `reduce_only`)               |
| `LimitlessDirectAdapter`    | `limitless`     | `predictefy.direct`            | `CtfOrderSigner`                            | Optional `eth_account`, else Python secp256k1 (EIP-712 + HMAC-SHA256) | `private_key_hex`, `verifying_contract`, `api_key`, `api_secret`, `owner_id` (your numeric Limitless profile ID)                     |
| `OpinionDirectAdapter`      | `opinion`       | `predictefy.direct`            | `CtfOrderSigner`                            | Optional `eth_account`, else Python secp256k1 (EIP-712)               | `private_key_hex`, `verifying_contract`, `api_key` (optional `user_api_key`, used for both orders and cancels)                       |
| `PredictfunDirectAdapter`   | `predictfun`    | `predictefy.direct`            | `CtfOrderSigner`                            | Optional `eth_account`, else Python secp256k1 (EIP-712)               | `private_key_hex`, `api_key`, `auth_token` (optional `is_yield_bearing`, `require_onchain_cancel`)                                   |
| `MyriadDirectAdapter`       | `myriad`        | `predictefy.direct`            | Local Python secp256k1 (`native_signer=False`) | Deterministic Python secp256k1 (EIP-712 + HMAC-SHA256)             | `private_key_hex`, `api_key`, `api_secret` (optional `address`, `origin`, `rpc_url`, `collateral_decimals=18`)                       |

Nine of the ten adapters discover the optional PyO3 native Rust signer package
`predictefy-exec-core` (imported as `predictefy_exec_core`) after checking ABI compatibility. Pass
`native_signer=False` to force the local fallback, or pass a prebuilt signer instance.
`MyriadDirectAdapter` is the tenth adapter and signs in Python only; it accepts
`native_signer=None` (default) or `native_signer=False`.

- For `PolymarketDirectAdapter`, the default wallet signs for itself; for a proxy or Safe, supply
  `funder` and the matching `signature_type` of 1 or 2. For a deposit wallet on Polygon, use
  `signature_type=3`, set `funder` to the deposit wallet address, and sign with its owner key. These
  orders use the ERC-7739 format and are always signed in Python, so do not pass a `native_signer`
  instance.
- `KalshiDirectAdapter` sends orders to the event book by default. Kalshi removed the older order
  endpoints, so pass `order_api="legacy"` only for a compatible endpoint of your own. Event fills need
  the original client order ID to price NO trades.
- `LimitlessDirectAdapter`, `OpinionDirectAdapter`, and `PredictfunDirectAdapter` each sign for one
  chain. Limitless targets Base mainnet (`chainId` 8453); Opinion and
  Predict.fun target BNB Chain (`chainId` 56). Opinion works with a plain wallet only, not with a Safe.
  A Predict.fun cancel takes the order off the book, but the signed order stays valid on-chain until it
  expires or you cancel it there. With `require_onchain_cancel=True`, `cancel_order` raises instead of
  returning `True` unless the reply proves an on-chain cancel, which Predict.fun's own reply never does.
- Opinion, Predict.fun, Hyperliquid and Polymarket US do not send your client order ID back.
  `DirectSession` handles this. If you call `parse_order` yourself, pass `expected_client_order_id`. Pass
  `expected_order_id` to `parse_cancel`.
- For `GeminiDirectAdapter`, set `nonce_mode` to match your API key, because Gemini refuses the wrong one.
  Use `"timestamp"` (the default) for a key with **Uses a time based nonce** enabled, and keep your clock
  within 30 seconds of Gemini's. Use `"incremental"` for any other key, and give each running process its
  own key.
- `KalshiDirectAdapter` and `PolymarketUsDirectAdapter` raise `RuntimeError` if neither
  `predictefy_exec_core` nor the optional `cryptography` package is available.
- For Kalshi Ed25519 keys, install `cryptography`. The native signer loads RSA keys only, so
  `KalshiDirectAdapter` signs Ed25519 requests with `cryptography` even when the native signer is
  installed.
- Pure-Python secp256k1 fallbacks use variable-time integer arithmetic. Prefer the native Rust
  signer for sensitive workloads.

Call `adapter.close()` in a `finally` block after closing the session. This wipes owned key buffers
and releases cached keys. If you pass a signer instance, you own it and must close it separately.
The adapter cannot erase your original credential strings.

## Conditional orders (TP/SL)

A conditional order attaches a **trigger rule** to an execution you have already built, so the
order waits for a price instead of resting on a venue. Arming builds nothing, signs nothing and
relays nothing — it records what should happen to a still-`built` execution later. Live since
2026-09-11 for **Pro and above**; Free and Advanced receive `403 PLAN_REQUIRED` naming Pro, and
the cap on orders armed at once is 25 (Pro), uncapped (Enterprise).

```python
from predictefy import Predictefy, PREDICTEFY_EXEC_BASE_URL

client = Predictefy(
    api_key="pk_live_YOUR_KEY",
    exec_base_url=PREDICTEFY_EXEC_BASE_URL,
)

armed = client.exec.arm_conditional_order(
    "kalshi",
    execution_id,
    {
        "fireMode": "client",
        "trigger": {"tpsl": "sl", "price": 0.40},
        "expiresAt": "2026-11-01T00:00:00.000Z",
    },
    idempotency_key="9d2f0f1c-arm-1",  # reuse this exact key on a retry
)
```

`idempotency_key` is required and is never minted for you here: a fresh key per retry would arm a
**second** conditional on the same execution, so reuse the same one and the stored order comes
back. `expiresAt` is required too, and every bound — the `(0, 1)` price on the `1e-6` tick grid,
`maxSpread`, `confirmations` — is a rejection rather than a silent clamp.

Which mode a venue can serve is derived from what its own submit requires, and
`exec.list_venues()` reports it per venue as `conditional: {native, hosted, client}`. `client`
works everywhere: Predictefy watches the book, you submit with your own credentials. `hosted`
(Limitless alone) replays a body you already signed, and hosted **firing is off** — a hosted order
still arms and still triggers, but nothing fires it automatically. `native` is Hyperliquid's own
venue-held trigger and does not use this family at all.

In client mode, `serve_conditional` is the fire loop: it polls for your triggered client-mode
orders and hands each to your callback exactly once for as long as the loop runs.

```python
import threading

stop = threading.Event()


def on_triggered(order):
    submitted = client.exec.submit_order(
        order["venue"],
        {"executionId": order["executionId"], "signature": signature, "owner": owner},
    )
    client.exec.report_conditional_order(
        order["id"],
        execution_id=submitted["executionId"],
        venue_ref=submitted["venueRef"],
    )


client.exec.serve_conditional(on_triggered, poll_s=2.0, stop=stop)
```

Setting the stop event ends the wait immediately instead of sitting out the rest of the poll gap,
and dedupe is in memory for the life of the call, so a restarted loop sees still-triggered orders
again. `report_conditional_order` is what closes a triggered order: `outcome="fired"` (the server
default) links the execution your submit became, and `outcome="not_submitted"` says the venue never
accepted it and settles the order `fire_failed`. `list_conditional_orders`, `get_conditional_order`
(which returns the `events` trail that says why an order fired) and `cancel_conditional_order`
complete the family.

| Method                                                      | Route                                         |
| ----------------------------------------------------------- | --------------------------------------------- |
| `exec.arm_conditional_order(venue, execution_id, params)`   | `POST .../orders/{executionId}/arm`           |
| `exec.list_conditional_orders(status=, venue=, fire_mode=)` | `GET /v1/exec/conditional`                    |
| `exec.get_conditional_order(conditional_id)`                | `GET /v1/exec/conditional/{id}`               |
| `exec.cancel_conditional_order(conditional_id)`             | `POST /v1/exec/conditional/{id}/cancel`       |
| `exec.report_conditional_order(conditional_id, outcome=)`   | `POST /v1/exec/conditional/{id}/report`       |
| `exec.serve_conditional(on_triggered)`                      | the client-fire poll loop over the list route |

See [Conditional orders](https://docs.predictefy.com/guides/conditional-orders/) for the full
trigger vocabulary, OCO groups, hosted arming, and the error table.

## Paper trading

`place_paper_order` and its eight siblings simulate a strategy against the **real** venue books
Predictefy already streams: the same order parameters as live execution, no venue call, and no
real funds involved. Live on every plan since 2026-09-11, and the only per-plan difference is how many
paper orders may rest at once (Free 10, Advanced 50, Pro 200, Enterprise uncapped). A
full allowance returns `409 PAPER_WORKING_ORDER_CAP` naming the cap and your plan. Every route
needs a personal API key with the `read` or `trade` scope, and organization keys are refused.
New keys carry `read` by default, so they can paper trade.

```python
from predictefy import Predictefy

client = Predictefy(api_key="pk_live_YOUR_KEY")

order = client.place_paper_order(
    "kalshi",
    "PRES-2028-DEM",
    "kalshi:PRES-2028-DEM:yes",
    "buy",
    0.62,
    100,
    tif="GTC",
    idempotency_key="9d2f0f1c-order-1",  # reuse this exact key on a retry
)

working = client.list_paper_orders(status="open")
portfolio = client.paper_portfolio()
```

`idempotency_key` is required and is never minted for you — a fresh per-retry key would turn a
retry into a second order, so reuse the same one and the stored order comes back instead. An
outcome with no live captured book is refused with `409 PAPER_NO_LIVE_BOOK` rather than rested
against stale prices. The rest of the family is `paper_account`, `reset_paper_account`,
`get_paper_order`, `cancel_paper_order`, `list_paper_fills`, and `paper_positions`. The same calls
have short names under `client.paper`: `account`, `reset`, `place`, `orders`, `order`, `cancel`,
`fills`, `positions`, and `portfolio`. See
[Paper trading](https://docs.predictefy.com/guides/paper-trading/) for the fill model, what it
deliberately does not simulate, and the full error table.

## Trading Agent Studio

`client.agents` manages strategies, backtests, simulated runs and the kill switch. Runs send alerts or
place paper orders, never real ones. While these endpoints are not enabled, calls raise
`NotFoundError` with the code `NOT_ENABLED`.

```python
client.agents.kill_run(
    run_id,
    idempotency_key="stop-run-2026-12-26-1",  # reuse this exact key on a retry
    confirm=True,
)
```

### AI Strategy Builder

Use `AgentsAssistantClient` with a signed-in `httpx.Client` whose base URL is the portal origin.
For async callers, use `AsyncAgentsAssistantClient` with an `httpx.AsyncClient`. Pass
`new_agent={}` to let the server choose a template, or provide `new_agent={"templateSlug": slug}`.

```python
from predictefy import AgentsAssistantClient

assistant = AgentsAssistantClient(portal_session)
result = assistant.send_assistant_message(
    new_agent={},
    message="Buy Up at 90 cents in the last 30 seconds of each five-minute market.",
    idempotency_key=draft_key,
)
proposal = result["proposal"]
```

The server can ask for clarification and return `None` for the proposal. Review the proposed
definition and risk impact before saving. A directional strategy can target a series with
`intervalSeconds` of 300 and `outcomeRole` of `"up"`. After approval, call
`assistant.apply_proposal(proposal["id"], expected_parent_revision=proposal["baseRevision"], idempotency_key=apply_key)`.
For a new strategy, the base revision is `None`. Use a separate key for each action.

### Idempotency keys

Every `client.agents` method that takes `idempotency_key` requires it, and the SDK never creates one. The
API keeps each key for 24 hours from the first request:

- **Same key, same request:** if the first request succeeded, the API returns its stored response and does
  not repeat the action.
- **Same key, different request body on the same endpoint:** the call fails with HTTP `422` and the code
  `IDEMPOTENCY_KEY_REUSED`.
- **Same key after 24 hours:** the key counts as new, so the action runs again.

A key belongs to one endpoint and one resource. For example, using the key of one run's stop on another
run stops that run too. Use a new key for each new action, because an old key can return an earlier result
and do nothing. Reuse a key only to retry the same request.

A key must have 1 to 200 visible printable ASCII characters with no whitespace or commas. For example,
`stop-1` is valid, but `stop 1` and `stop,1` are not. The SDK does not trim or change the key. It
rejects a key that is exactly `null`, `undefined`, or `none`, in any letter case, because that text
usually means a missing value. A longer key that contains one of these words, such as `null-order-1`,
is valid. For an invalid key, the SDK raises `ValidationError` with the code
`INVALID_IDEMPOTENCY_KEY` and sends no request.

The TypeScript SDK accepts `none`. If you share keys between the two SDKs, do not use `none`.

## Funding & bridges

`client.funding` reads the non-custodial funding registry and returns **unsigned** material for
your own wallet to review, sign, and broadcast. Predictefy never holds funds or keys.

```python
client.funding.get_requirements("polymarket")

steps = client.funding.build_funding_steps("polymarket", {
    "amount": "25", "sourceAsset": "usdce", "exchange": "ctf",
    "recipient": "0x1111111111111111111111111111111111111111",
})
for step in steps["steps"]:                    # sign and broadcast in index order
    print(step["index"], step["description"], step["unsignedTransaction"])

quote = client.funding.get_bridge_quote({
    "fromChain": "42161", "fromToken": "0x...", "fromAmount": "25000000",
    "fromAddress": "0x1111111111111111111111111111111111111111", "toVenue": "hyperliquid",
})
print(quote["meta"]["provenance"])             # which provider answered: glide or lifi
```

| Method                                                      | Route                                         |
| ----------------------------------------------------------- | --------------------------------------------- |
| `funding.get_requirements(venue)`                           | `GET /v1/funding/{venue}/requirements`        |
| `funding.build_funding_steps(venue, params)`                | `POST /v1/funding/{venue}/steps`              |
| `funding.get_transfer_plan(params)`                         | `GET /v1/funding/transfer-plan`               |
| `funding.get_bridge_quote(params)`                          | `GET /v1/bridge/quote`                        |
| `funding.create_bridge_session(params)`                     | `POST /v1/bridge/session`                     |
| `funding.get_bridge_session(session_id)`                    | `GET /v1/bridge/session/{sessionId}`          |
| `funding.update_bridge_session_payment(session_id, params)` | `POST /v1/bridge/session/{sessionId}/payment` |
| `funding.get_bridge_status(params)`                         | `GET /v1/bridge/status`                       |

The four bridge methods return the **full response envelope**, because `meta.provenance` is the
only record of which provider answered. Quote first, sign and broadcast the session's
`unsignedTransaction` yourself, report the hash with `update_bridge_session_payment`, then poll
`get_bridge_session` with backoff. Bridge status is richer than PENDING/DONE/FAILED — `REFUNDED`
and `PARTIAL` are real outcomes — and there are no completion webhooks, so never assume a
completion time.

`get_bridge_quote` takes **either** `toVenue` **or** an explicit `toChain` + `toToken` pair, never
both. The explicit form is not restricted to Predictefy venues — it forwards to LI.FI unrestricted,
so any supported chain and token is a valid destination, including a chain's native gas token
through the zero address (`0x0000000000000000000000000000000000000000`):

```python
# Arbitrum USDC -> native POL on Polygon. Verified against production on 2026-08-18.
gas = client.funding.get_bridge_quote({
    "fromChain": "42161", "fromToken": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    "fromAmount": "10000000", "fromAddress": "0x1111111111111111111111111111111111111111",
    "toChain": "137", "toToken": "0x0000000000000000000000000000000000000000",
})
```

That matters because bridging leaves you holding a token on a chain where you may have no gas, and
the approval and order that follow need native gas on **both** chains. Quote gas to the destination
first, then bridge the collateral. Cross-VM destinations such as Solana additionally require
`toAddress`, the recipient on the destination chain; without it LI.FI defaults the recipient to the
EVM `fromAddress` and rejects the quote. It is forwarded untouched and not address-validated,
because valid formats differ per VM.

**There is no withdrawal or bridge-out route, in this SDK or in the API.** Each venue is a custody
island: funds leave only by that venue's own rails, and no balance moves between venues through
Predictefy. That is the deliberate no-escrow posture — Predictefy never holds the funds — and
unified funding remains roadmap. Hyperliquid in particular withdraws to **Arbitrum only**, because
the venue's `withdraw3` action is its Arbitrum bridge; reaching another chain means withdrawing to
Arbitrum first and then bridging onward with `get_bridge_quote`.

`get_transfer_plan` does not change that posture. It returns the ordered legs for moving collateral
from one venue to another (a withdraw request, a bridge-quote reference and the destination
approval), and you sign and submit every leg yourself. The withdraw leg binds its own timestamp,
so request a fresh plan instead of reusing one. An unsupported direction raises `ValidationError`
with code `TRANSFER_PLAN_UNSUPPORTED`.

```python
plan = client.funding.get_transfer_plan({
    "fromVenue": "hyperliquid", "toVenue": "polymarket", "amount": "100",
    "owner": "0x1111111111111111111111111111111111111111",
})
for leg in plan["legs"]:
    print(leg["index"], leg["kind"], leg["await"])   # every leg has signer "caller"
```

## Clusters & indicative price discrepancies

```python
clusters = client.fetch_clusters({"limit": 20})
cluster = client.fetch_cluster("cl_abc123")           # one cluster + its per-venue members
gaps = client.fetch_discrepancies(live=True)          # indicative price discrepancies
```

`fetch_discrepancies` returns **indicative price discrepancies** — the cross-venue price
gap between matched markets. These are _indicative_, not executable trades: they do not
account for live executable depth, fees, or resolution edge cases. Use them for signal, not
as a guaranteed profit.

If `(gaps.meta or {}).get("matchQualityDegraded")` is `True`, some match verdicts could not be loaded,
so the page can be missing rows. Request it again later. Older servers omit the key.

`fetch_discrepancy_history` reads the persisted trail behind that live list — what a cluster's gap
looked like and when:

```python
trail = client.fetch_discrepancy_history(cluster_id="cl_abc123", limit=50)
print(trail.page["total"], trail.page["hasMore"])
```

A row is written only when the content CHANGES, so the series is event-spaced rather than evenly
sampled. This route is OFFSET-paged, not cursor-paged: walk it with `.page["hasMore"]` and a
growing `offset`. The window defaults to the last 24 hours and a span over 90 days is rejected.

## PM Scanner: Neg-Risk, Logical, Opposing Bids & Futures Hedge

Three live feeds and one calculator extend the six `/v1/pm-scanner/*` feeds. All four are read
feeds. To place orders, use the trading methods.

```python
baskets = client.fetch_pm_scanner_neg_risk(strategy="all_yes_complete_set", limit=100)
chains = client.fetch_pm_scanner_logical(min_pair_score=90, executable_only=True)
gaps = client.fetch_pm_scanner_opposing_bids({"venue": "kalshi", "minWorstCaseNetProfit": 1})

for row in baskets["items"]:
    print(row["label"], row["worstCaseNetProfit"], row["reasons"])
```

| Method                                                   | Route                               |
| -------------------------------------------------------- | ----------------------------------- |
| `fetch_pm_scanner_neg_risk(params=None, **filters)`      | `GET /v1/pm-scanner/neg-risk`       |
| `fetch_pm_scanner_logical(params=None, **filters)`       | `GET /v1/pm-scanner/logical`        |
| `fetch_pm_scanner_opposing_bids(params=None, **filters)` | `GET /v1/pm-scanner/opposing-bids`  |
| `evaluate_pm_scanner_futures_hedge(request)`             | `POST /v1/pm-scanner/futures-hedge` |

Each feed returns a page object (`status`, `total`, `limit`, `offset`, `hasMore`, `items`)
with up to 500 rows per page. A row is labeled `arbitrage` only when it is executable, not
indicative, and its worst case is positive at 6 decimal places. Every other row stays an
`indicative price discrepancy` and lists machine-readable `reasons`. The SDK checks that rule on
every row and raises `NetworkError` (`INVALID_RESPONSE`) for a contradictory page. A 503 page with
`status: "unavailable"` raises `ServerError`, so retry after the `Retry-After` delay. A filter the
feed does not take, or a value outside its bounds, raises `ValueError` before any request.

```python
result = client.evaluate_pm_scanner_futures_hedge({
    "position": {"venue": "sxbet", "contracts": 100, "entryPrice": 0.3, "feesPaidUsd": 0},
    "hedge": {"venue": "sxbet", "quotePrice": 0.5, "maxContracts": 500},
    "complementaryIdentityVerified": True,
    "mode": "equal_profit",
})
print(result["hedgeContracts"], result["lockedProfitUsd"], result["quoteSource"])
```

`lockedProfitUsd` is non-null only with a verified complementary identity, a complete cost basis,
and a positive worst case. With `quoteSource: "caller_hypothetical"` the figure is relative to the
price you supplied, so it is not a live fillable lock. The SDK validates the request locally first,
and its error messages name the field without repeating your position values.

## Data feeds

`client.feeds` reads Binance and Chainlink **reference** prices. They are a separate source from
prediction-market venues.

```python
feeds = client.feeds.list()                                   # names and capability maps
ticker = client.feeds.fetch_ticker("binance", "BTC/USDT")
tickers = client.feeds.fetch_tickers("binance", ["BTC/USDT", "ETH/USDT"])
latest = client.feeds.fetch_oracle_round("chainlink", "BTC/USD")
rounds = client.feeds.fetch_oracle_history("chainlink", "BTC/USD", limit=20)
prices = client.feeds.fetch_historical_prices("binance", {
    "symbol": "BTC/USDT", "fromTimestamp": 1795690800, "untilTimestamp": 1795694400,
})
print(prices.meta["asOf"], prices.meta["cached"])
```

| Method                                                 | Route                                         |
| ------------------------------------------------------ | --------------------------------------------- |
| `feeds.list()`                                         | `GET /api/feeds`                              |
| `feeds.load_markets(feed)`                             | `GET /api/feeds/{feed}/loadMarkets`           |
| `feeds.fetch_ticker(feed, symbol)`                     | `GET /api/feeds/{feed}/fetchTicker`           |
| `feeds.fetch_tickers(feed, symbols=None)`              | `GET /api/feeds/{feed}/fetchTickers`          |
| `feeds.fetch_oracle_round(feed, symbol)`               | `GET /api/feeds/{feed}/fetchOracleRound`      |
| `feeds.fetch_oracle_history(feed, symbol, limit=None)` | `GET /api/feeds/{feed}/fetchOracleHistory`    |
| `feeds.fetch_historical_prices(feed, params)`          | `GET /api/feeds/{feed}/fetchHistoricalPrices` |

While the feature is off for a deployment, every route raises `FeatureDisabledError` (503
`FEEDS_UNAVAILABLE`). An operation a feed does not support raises `NotSupportedError`, and `list()`
shows each feed's capability map. The oracle methods send the pair as `symbol`, because the older
`feed` query parameter is deprecated. The two list methods return a `PageList` whose `.meta` holds
`asOf`, `provenance` and `cached`. The feed OHLCV and order-book routes are not wrapped yet.

## SQL, mappings, sparklines and event matches

```python
result = client.execute_sql("SELECT 1 AS result")       # Enterprise key with the sql scope
mappings = client.fetch_mappings([{"venue": "polymarket", "marketId": "2252244"}])
spark = client.kalshi.fetch_sparklines(
    ["kalshi:KXFEDDECISION-26DEC-CUT:yes"], {"hours": 24, "resolution": "1h"}
)
matches = client.router.fetch_event_matches({"eventId": "polymarket:fed-december"})
```

| Method                                          | Route                                  |
| ----------------------------------------------- | -------------------------------------- |
| `execute_sql(query)`                            | `POST /v1/sql`                         |
| `fetch_mappings(pairs)`                         | `POST /v1/mappings`                    |
| `<venue>.fetch_sparklines(items, options=None)` | `POST /api/{exchange}/fetchSparklines` |
| `router.fetch_event_matches(params=None)`       | `GET /api/router/fetchEventMatches`    |

- `execute_sql` runs one read-only statement. Check `result["truncated"]` before you treat `rows` as
  the full result.
- `fetch_mappings` takes 1 to 200 pairs and answers in input order. An unknown market keeps its row
  with `marketPk`, `clusterId` and `status` set to `None`.
- `fetch_sparklines` reads stored history for up to 50 outcomes of one venue. Read each series'
  `status` before you draw it, and read the batch metadata from `spark.meta`.
- `fetch_event_matches` finds the same real-world event on other venues. `similarity` is an
  uncalibrated score, never a confidence, and an event match carries no prices.

## Sports odds screen (live since 2026-09-29)

The nine sports reads are `fetch_sports_facets`, `fetch_sports_screen`,
`fetch_sports_competitions`, `fetch_sports_teams`, `fetch_sports_fixtures`,
`fetch_sports_fixture`, `compare_fixture_prices`, `fetch_fixture_price_history`, and
`fetch_sports_launches`.
Filters are keyword-only; the three fixture-id methods take the id as their first
positional argument.

```python
from predictefy import NotFoundError

try:
    grid = client.fetch_sports_screen(
        competition="epl", market_type="match_result", limit=20,
    )
    if grid.meta["degraded"]:
        print("Degraded snapshot:", grid.meta["degradedReason"])
    for row in grid:
        block = row["market"]
        if block is not None:
            print(row["fixtureId"], block["selections"])
    if grid.next_cursor is not None:
        grid = client.fetch_sports_screen(
            competition="epl", market_type="match_result", limit=20,
            cursor=grid.next_cursor,
        )
    history = client.fetch_fixture_price_history("soccer:epl:2026-09-23:ars-che", interval="1h")
except NotFoundError as exc:
    if exc.code != "ROUTE_NOT_FOUND":
        raise
    print("Sports is not enabled on this deployment yet; this call was not charged.")
```

Sports is live and metered. A deployment can have it switched off; its calls then raise
`NotFoundError` with code `ROUTE_NOT_FOUND` and are not charged. The screen has a second switch:
the catalogue can answer while the screen still raises `NotFoundError` with code
`ROUTE_NOT_FOUND`. The SDK preserves
`SPORTS_FIXTURE_NOT_FOUND` and `SPORTS_BLOCK_NOT_FOUND` separately, never retries a 404,
and never turns it into an empty result or caches availability. A retryable
`503 SPORTS_SCREEN_UNAVAILABLE` raises `ServerError` without an automatic retry.

List methods return `PageList` with `.meta`; screen and fixtures also retain `.page`
and `.next_cursor`, which is `None` on the last page. Facets and fixture detail return
the full `success`, `data`, `meta` envelope, including the fixture's `meta["rev"]`.
Use `from_` and `to` for a timezone-aware `datetime`, a `date`, or an ISO string with
seconds and an offset. The route refuses epoch numbers and naive datetimes; the default
window is 12 hours ago through 7 days ahead, capped at 31 days. Lists become comma-separated
query values, and `avg_weights={"polymarket": 2, "kalshi": 0}` becomes
`polymarket:2,kalshi:0`. Compare has no `line` filter; facets take no window filters.

This is a price comparison, not an arbitrage claim: `avg`, `fair`, `edge`, and `hold`
are Predictefy's own calculations; fair is the no-vig average, and edge is fair / best
minus one and may be negative. Catalog and stale cells never win `best`; an unknown fee
has `net=None`, ranks on gross, and sets `edgeOnGross`, while an empty cell is absent,
never zero. `final` means our keyed markets closed, not a settlement claim; the client
does not convert odds or compute edge, and the Python CLI mirrors these reads under
`predictefy sports` (see [CLI](#cli)).

## History replay

`replay_history` serves the rows underneath a candle — top-of-book ticks, printed trades, or
stored candles for one outcome — as an iterator over the whole window. It follows each page's
cursor for you and yields the parsed NDJSON rows, so nothing buffers a whole page and abandoning
the iterator stops the download.
The SDK decodes streamed error bodies up to 64 KiB. It uses the HTTP status when the body exceeds
that limit or contains no JSON error envelope.

```python
for row in client.replay_history(
    "kalshi",
    outcome_id,
    kind="trades",
    since="2026-01-01T00:00:00Z",
    until="2026-01-08T00:00:00Z",
    limit=5_000,  # rows per page, 1..20,000 (server default 5,000)
):
    print(row["ts"], row["price"])
```

One `kind` per request — `tob`, `trades`, or `candles` (which also needs a `resolution` of `1s`,
`5s`, `10s`, `30s`, `1m`, `1h` or `1d`) — because the three keysets cannot share one cursor;
`predictefy.backtest.ReplayFeed` merges kinds client-side. `outcome_id` accepts the canonical or
the venue-native id, with `market_id` disambiguating a native id shared by several markets.
Windows are capped at **31 days** and each page at **20,000 rows**, and every page is metered as
one history read at 5 credits. The route is **Pro and above** since the 2026-10-13 plan change
(Advanced and above from 2026-09-11): a Free or Advanced key gets `403 PLAN_REQUIRED`. A page that
arrives without its closing cursor line was truncated in transport and raises `NetworkError`
(`INVALID_RESPONSE`) rather than reporting a short window as a complete one.

For the book internals beneath the tape, `fetch_book_events` reads the order-book capture
events — `snapshot`, `delta`, `gap` and `heartbeat` — one cursor page at a time. The `gap` rows are
the point: capture discontinuities are recorded rather than papered over.

```python
page = client.fetch_book_events(
    "kalshi",
    native_outcome_id,  # this route is keyed by the VENUE-NATIVE id, not the canonical one
    since="2026-01-01T00:00:00Z",
    until="2026-01-02T00:00:00Z",
)
print(page.meta["truncated"], page.next_cursor)
```

`since` and `until` are both required here, `limit` is 1..5,000 (default 500), and the cursor
continues the immutable tape strictly after the last returned row. An empty FIRST page raises
`NotFoundError` (`MARKET_NOT_FOUND`) because nothing was captured; an empty page behind a cursor is
simply the end of the window.

## Backtesting

`predictefy.backtest` replays that history through a strategy. It is imported separately from the
client surface, so a plain API user pays nothing for it. Two properties it exists to protect: **no
look-ahead** (events arrive in one order keyed by when each row first became knowable, and an order
placed while handling event N can fill no earlier than event N+1) and **no invented liquidity**
(matching is Fill Model v1, the same pessimistic rules the paper engine runs, pinned to the same
golden vectors).

By default, an order can take 25% of the displayed size at each price on each side.
If an order takes 25 shares from a 100-share ask, repeating that ask supplies it nothing.
If the ask grows to 140 shares, the order can take 10 more. Other orders have their own
allowances and share the remaining depth. Withdrawing the price clears its history.

```python
from predictefy import Predictefy
from predictefy.backtest import Backtest, ReplayFeed, Strategy


class BuyTheDip(Strategy):
    """Take a lot when the ask falls to 40c; give it back at 60c."""

    LOT = 25.0

    def on_event(self, ev, ctx):
        # One event at a time is all a strategy ever sees — there is no "next bar" handle.
        if ev.k != "tob" or ctx.open_orders:
            return
        if ctx.position == 0 and ev.ask is not None and 0 < ev.ask <= 0.40:
            # Fills no earlier than the NEXT event, never against the tick that triggered it.
            ctx.buy(size=self.LOT, price=ev.ask)
        elif ctx.position > 0 and ev.bid is not None and ev.bid >= 0.60:
            ctx.sell(size=ctx.position, price=ev.bid)


client = Predictefy(api_key="pk_live_YOUR_KEY")

feed = ReplayFeed(
    client,
    "kalshi",
    "OUTCOME_ID",
    "2026-01-01T00:00:00Z",
    "2026-01-08T00:00:00Z",
    kinds=("tob", "trades"),  # add "candles" only with resolution="1m"
)

result = Backtest(feed, BuyTheDip(), venue="kalshi", initial_cash=10_000).run()
report = result.report()

print(report["final_equity"], report["total_return"], report["max_drawdown"])
print(report["fills"], "fills,", report["stale_skips"], "stale skips")
for note in report["assumptions"]:
    print("-", note)
```

`NdjsonFileFeed` runs the same backtest from rows you already saved, with no network and no
credits. See [Backtest a strategy](https://docs.predictefy.com/guides/cookbook/backtest-on-candles/)
for the row shapes, the cursor line, and everything the engine assumes.

## Errors

Every failure raises a subclass of `PredictefyError`; the server's `code` and `message` are
preserved on the exception. `err.request_id` identifies the failed request; quote it to support.
`err.details` holds the server's structured `details` object, or `None` when the server sent no
`details` object. The SDK redacts your API key and replaces objects and arrays beyond the first
32 levels with `"[truncated]"`.

| Class                      | HTTP    | Meaning                                              |
| -------------------------- | ------- | ---------------------------------------------------- |
| `ValidationError`          | 400     | Bad input / missing required param                   |
| `AuthenticationError`      | 401     | Missing / unknown / revoked key                      |
| `InsufficientCreditsError` | 402     | Balance can't cover the request (`.top_up_hint`)     |
| `ScopeError`               | 403     | Key lacks scope for this route                       |
| `PlanRequiredError`        | 402/403 | Plan does not include this feature (`PLAN_REQUIRED`) |
| `NotFoundError`            | 404     | Unknown exchange/market/event/outcome/cluster        |
| `NotSupportedError`        | 400/501 | Venue/param honestly can't do that (`NOT_SUPPORTED`) |
| `RateLimitError`           | 429     | Rate-limited (raised after the retry is exhausted)   |
| `FeatureDisabledError`     | 503     | A documented route is dark on this deployment        |
| `ServerError`              | 5xx     | Transient platform failure                           |
| `NetworkError`             | —       | Transport failure / unparseable body                 |

```python
from predictefy import Predictefy, InsufficientCreditsError

try:
    client.polymarket.fetch_markets()
except InsufficientCreditsError as err:
    print(err.code, err.top_up_hint)
```

If someone saved a newer strategy revision, check the latest revision number before retrying.

```python
from predictefy import PredictefyError

try:
    client.agents.create_revision(
        strategy_id, parent_revision=6, definition=definition, idempotency_key=key
    )
except PredictefyError as err:
    if err.code == "REVISION_CONFLICT" and err.details and "headRevision" in err.details:
        print("Latest revision", err.details["headRevision"])
    else:
        raise
```

## CLI

The package installs a `predictefy` console command:

```bash
export PREDICTEFY_API_KEY=pk_...

# Ids below are placeholders: resolve real ones with `predictefy markets <venue>` first.
predictefy markets polymarket --limit 10 --q fed
predictefy market kalshi KXFED-26MAR-T4.00
predictefy discrepancies --limit 10 --live  # --live is capped at 10 rows server-side
predictefy clusters --limit 20
predictefy account capabilities polymarket
predictefy account snapshot polymarket 0xabc
predictefy account balances polymarket 0xabc --limit 20
predictefy account positions polymarket 0xabc --limit 20 --cursor next-page

# Sports reads mirror every Python SDK sports method. Ids are placeholders:
# resolve competitions and fixtures with `predictefy sports competitions` and
# `predictefy sports fixtures` first.
predictefy sports launches
predictefy sports facets --sport soccer
predictefy sports competitions --sport soccer
predictefy sports teams falcons --sport soccer
predictefy sports fixtures --sport soccer --status live,final --limit 10
predictefy sports fixture fx-123
predictefy sports screen --sport soccer --market-type moneyline --limit 10
predictefy sports compare fx-123 --market-type spread
predictefy sports history fx-123 --market-type moneyline --interval 1h
```

Add `--json` to any command for raw JSON. `--api-key` and `--base-url` override the
`PREDICTEFY_API_KEY` / `PREDICTEFY_BASE_URL` environment variables. The full sports
verb list is `launches`, `facets`, `competitions`, `teams`, `fixtures`, `fixture`,
`screen`, `compare` and `history`. Sports answers are a cross-venue price comparison,
not an arbitrage claim; a deployment can have the surface switched off, and every
sports command then reports `ROUTE_NOT_FOUND` without charging the call.

## License

MIT — see [LICENSE](./LICENSE).

For Polymarket, `asOf` is the later of the price snapshot time and a valid catalog observation time, never later than now. Other venues retain their snapshot time.
