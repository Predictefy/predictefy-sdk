# Predictefy SDK, CLI, MCP Server & OpenAPI Specification

**Unified Prediction Market API, TypeScript & Python SDKs, CLI, and Guardrailed MCP Server across 16 live prediction-market venues.**

[![npm @predictefy/sdk](https://img.shields.io/npm/v/@predictefy/sdk?label=%40predictefy%2Fsdk)](https://www.npmjs.com/package/@predictefy/sdk)
[![PyPI predictefy](https://img.shields.io/pypi/v/predictefy?label=predictefy)](https://pypi.org/project/predictefy/)
[![npm @predictefy/mcp](https://img.shields.io/npm/v/@predictefy/mcp?label=%40predictefy%2Fmcp)](https://www.npmjs.com/package/@predictefy/mcp)
[![npm @predictefy/cli](https://img.shields.io/npm/v/@predictefy/cli?label=%40predictefy%2Fcli)](https://www.npmjs.com/package/@predictefy/cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

Integrate once against one normalized schema, then switch the venue client or `venue` parameter to read live markets, L2 order books, trade tapes, OHLCV candles, cross-venue matched clusters, arbitrage/middle/+EV scanner feeds, trader intelligence, and guardrailed execution across **16 prediction-market venues** using a single API key.

- **Documentation:** https://docs.predictefy.com
- **API Base URL:** `https://data.predictefy.com`
- **Free API Key (25,000 credits/month):** https://portal.predictefy.com/keys
- **AI Agent Context (`llms.txt`):** [`./llms.txt`](./llms.txt) | https://docs.predictefy.com/llms.txt | https://docs.predictefy.com/llms-full.txt
- **Public OpenAPI 3.1 Spec:** [`./openapi/openapi.yaml`](./openapi/openapi.yaml) | [`./openapi/openapi.json`](./openapi/openapi.json)

---

## Why Predictefy?

Thin client wrappers (such as single-process adapter libraries) require your application to maintain per-venue API keys, manage rate limits, normalize diverging schemas on the client, and build cross-venue market matching, arbitrage scanning, and historical storage from scratch.

Predictefy runs the normalization, order-book capture, deterministic cross-venue entity/market matching, live arbitrage/middles/+EV scanning, and historical candle/book archival server-side behind a single hosted REST/WebSocket API, while keeping the SDKs, CLI, and MCP server lightweight and MIT-licensed.

| Capability | Predictefy | Thin Wrapper Libraries (e.g., PMXT) | Direct Venue APIs |
| --- | --- | --- | --- |
| **Served prediction-market venues** | **16 live venues** behind one API key | 2 to 3 venues; caller manages each venue's keys/limits | 1 venue per integration |
| **Normalized schema & IDs** | Unified `marketId`, `outcomeId`, `outcomes[].side`, `provenance`, `asOf` | Client-side wrapper over raw venue endpoints | Incompatible per venue |
| **Capability honesty** | Per-venue `has()` matrix (`true`, `false`, `"emulated"`) + explicit `NOT_SUPPORTED` | Varies per adapter | Manual error handling |
| **Cross-venue market matching** | Server-side matched event/market clusters with deterministic match scoring | Not included (DIY) | Not included |
| **Live Arbitrage, Middles, +EV & Low-Hold** | Built-in **PM Scanner** (`/v1/pm-scanner/*`) + WebSocket `watchArbitrage` | Not included (DIY) | Not included |
| **Historical OHLCV & L2 Order Books** | Server-captured 1s/1m/1h candles + historical L2 book replay | Limited to what each venue retains | Most venues lack L2 history |
| **Trader & Smart-Money Intelligence** | Cross-venue leaderboards, scored smart-money feed, wallet profiles | Not included | Venue-specific or absent |
| **AI Agent / MCP Integration** | Official `@predictefy/mcp` (**60 read/paper tools** by default, **+10 guardrailed execution tools** opt-in) + `llms.txt` | Community / custom wrappers | Manual tool definitions |
| **Client runtime footprint** | Python: 1 runtime dep (`httpx`). TypeScript: standard `fetch`, ESM + types | Bundled per-venue clients | Multiple SDKs & auth flows |

---

## Packages in This Repository

| Package | Registry | Install | Purpose |
| --- | --- | --- | --- |
| [`@predictefy/sdk`](./packages/sdk) | [npm](https://www.npmjs.com/package/@predictefy/sdk) | `npm install @predictefy/sdk` | Official TypeScript/Node.js client (reads, router, PM Scanner, WebSocket streams, account intelligence, local signers, execution) |
| [`predictefy`](./python) | [PyPI](https://pypi.org/project/predictefy/) | `pip install predictefy` | Official typed Python 3.10+ client + CLI (single runtime dependency: `httpx`) |
| [`@predictefy/cli`](./packages/cli) | [npm](https://www.npmjs.com/package/@predictefy/cli) | `npm install -g @predictefy/cli` | Terminal & scripting client for all 16 venues (`--venue <slug>`, JSON output) |
| [`@predictefy/mcp`](./packages/mcp) | [npm](https://www.npmjs.com/package/@predictefy/mcp) | `npx -y @predictefy/mcp` | Guardrailed Model Context Protocol (MCP) server for Claude Desktop, Claude Code, Cursor, and custom agents |
| [`openapi/`](./openapi) | Static spec | [`openapi.yaml`](./openapi/openapi.yaml) | Public OpenAPI specification (131 customer-facing operations across 127 paths) |

---

## Supported Prediction-Market Venues (16 Live Venues)

Every venue implements the same normalized verb family (`fetchMarkets`, `fetchEvents`, `fetchOrderBook`, `fetchTrades`, `fetchOHLCV`, `has`). Call `client.<venue>.has()` (or `GET /api/{venue}/has`) to inspect live per-verb capabilities programmatically.

| Venue Slug | Order Book Model | Public Trades Tape | Notes |
| --- | --- | --- | --- |
| `polymarket` | Real CLOB | Yes | Polygon CTF/CLOB depth, public trades tape, deep OHLCV & L2 history |
| `kalshi` | Real CLOB | Yes | CFTC-regulated US exchange, full CLOB depth, trades tape, deep history |
| `novig` | Real CLOB | No | US CFTC-regulated sports prediction exchange, non-uniform tick CLOB, hosted execution |
| `limitless` | Real CLOB (CLOB markets) | Yes | Base CLOB markets with live depth and trades tape |
| `opinion` | Real CLOB | No | Full CLOB depth via server-managed venue credentials |
| `predictfun` | Real CLOB | Yes | BSC CTF/CLOB binary complement depth and order-match tape |
| `hyperliquid` | Real CLOB | Yes | Hyperliquid L2 order book and public trades tape |
| `polymarket_us` | Real CLOB | No | Polymarket US CLOB depth (~30s CDN cache) |
| `gemini` | Real CLOB | Yes | Keyless sized CLOB depth and YES-denominated public trades tape |
| `myriad` | Real CLOB (`ob`) / Emulated (`amm`) | Yes | Dual model: native CLOB on order-book markets, synthetic top-of-book on AMM markets |
| `sxbet` | Real CLOB | Yes | Real CLOB depth, public trades tape, trader intelligence, client-side signing |
| `pascal` | Real CLOB | Yes | Solana per-market CLOB depth, public trades tape, venue-official candles, hosted execution |
| `xo` | Real CLOB | No | Rollup CLOB depth and smart-account hosted execution |
| `pred` | Real CLOB | No | Base P2P sports CLOB (0.0001 sub-cent tick) |
| `predictstreet` | Real CLOB | Yes | ADI Chain keyless catalog, per-outcome CLOB depth, trades tape, hosted execution |
| `rain` | Emulated (1-level) | No | Arbitrum on-chain spot prices with indicative one-level synthetic book |

Use the cross-venue `router` (`client.router.fetchMarkets(...)`) to query all 16 served venues in one request.

---

## Quickstart

Get a free API key (25,000 monthly credits, no waitlist) at https://portal.predictefy.com/keys and export it:

```bash
export PREDICTEFY_API_KEY="pk_live_YOUR_KEY"
```

### TypeScript (`@predictefy/sdk`)

```bash
npm install @predictefy/sdk
```

```ts
import Predictefy from '@predictefy/sdk';

const client = new Predictefy({ apiKey: process.env.PREDICTEFY_API_KEY });

// 1. Fetch normalized markets from any venue (or client.router for all 16 venues)
const markets = await client.polymarket.fetchMarkets({ limit: 5, query: 'fed', status: 'active' });
for (const m of markets) {
  console.log(m.marketId, m.title, m.outcomes.map((o) => `${o.label}:${o.price}`).join(' | '));
}

// 2. Outcome-keyed L2 order book & OHLCV candles
const outcomeId = markets[0]?.outcomes[0]?.outcomeId;
if (outcomeId) {
  const book = await client.polymarket.fetchOrderBook({ outcomeId });
  const candles = await client.polymarket.fetchOHLCV({ outcomeId, resolution: '1h', limit: 24 });
  console.log('Top bid/ask:', book.data.bids[0], book.data.asks[0], 'Candles:', candles.data.length);
}

// 3. Cross-venue best-odds & arbitrage scanner (PM Scanner)
const bestOdds = await client.fetchPmScannerBestOdds({ limit: 10 });
console.log('Best-odds rows:', bestOdds.items.length, 'of', bestOdds.total);
```

### Python (`predictefy`)

```bash
pip install predictefy
```

```python
import os
from predictefy import Predictefy

client = Predictefy(api_key=os.environ["PREDICTEFY_API_KEY"])

# 1. Unified catalog reads across any of the 16 venues (or client.router)
markets = client.kalshi.fetch_markets({"limit": 5, "status": "active"})
for m in markets:
    print(m["marketId"], m["title"])

# 2. L2 order book and 1h OHLCV candles
outcome_id = markets[0]["outcomes"][0]["outcomeId"]
book = client.kalshi.fetch_order_book(outcome_id)["data"]
candles = client.kalshi.fetch_ohlcv({"outcomeId": outcome_id, "resolution": "1h", "limit": 24})["data"]
print(f"Bids: {len(book['bids'])}, Asks: {len(book['asks'])}, Candles: {len(candles)}")

# 3. Cross-venue PM Scanner feeds
best_odds = client.fetch_pm_scanner_best_odds({"limit": 10})
print("Best-odds rows:", len(best_odds["items"]), "of", best_odds["total"])
```

### CLI (`@predictefy/cli`)

```bash
npm install -g @predictefy/cli

predictefy markets --venue polymarket --query "election" --limit 5
predictefy markets --venue kalshi --status active --limit 5
predictefy venues
```

### AI Agents & MCP Server (`@predictefy/mcp`)

Install the Predictefy skill for your agent with `npx skills add docs.predictefy.com`.

Guides:

- [Get real-time Polymarket data](https://docs.predictefy.com/guides/polymarket-realtime-data/)
- [Download Polymarket and Kalshi history](https://docs.predictefy.com/guides/polymarket-kalshi-history/)
- [MCP server for Polymarket and Kalshi](https://docs.predictefy.com/guides/mcp-polymarket-kalshi/)

Predictefy ships an official, guardrailed Model Context Protocol (MCP) server with **60 default tools** (51 read, intelligence, cross-venue matching, and scanner tools across all 16 venues + 9 paper-trading simulation tools). Live execution tools (**+10 tools**, 70 total) stay disabled unless `MCP_ENABLE_TRADE=true` is explicitly enabled.

**Claude Code one-liner:**

```bash
claude mcp add predictefy -e PREDICTEFY_API_KEY=pk_live_YOUR_KEY -- npx -y @predictefy/mcp
```

**Claude Desktop / Cursor (`mcpServers` config):**

```json
{
  "mcpServers": {
    "predictefy": {
      "command": "npx",
      "args": ["-y", "@predictefy/mcp"],
      "env": {
        "PREDICTEFY_API_KEY": "pk_live_YOUR_KEY"
      }
    }
  }
}
```

### Raw REST (`curl`)

```bash
curl -s "https://data.predictefy.com/api/router/fetchMarkets?query=election&status=active&limit=5" \
  -H "Authorization: Bearer pk_live_YOUR_KEY"
```

---

## Architecture & Normalization Guarantees

1. **Consistent Response Envelope:** Every REST read returns `{ success, data, meta, page }` with `meta.asOf` and `meta.provenance` so callers always know data freshness and whether a value came from live REST, WebSocket cache, or derived rollups.
2. **Outcome-Keyed Sub-Resources:** Order books, trades tapes, and OHLCV candles are keyed by canonical `outcomeId` resolved from the venue catalog. Binary markets labeled `Yes/No`, `Over/Under`, `Long/Short`, or `Up/Down` normalize affirmative polarity in `outcomes[].side`.
3. **Capability Honesty:** Venues that do not expose a native order book, trades tape, or historical candle endpoint report `false` or `"emulated"` in `has()` and return explicit `NOT_SUPPORTED` errors rather than fabricating empty or misleading data.
4. **PM Scanner Multi-Phase Engine:** Server-side feeds under `/v1/pm-scanner/*` continuously evaluate matched multi-venue markets for executable two-leg `arbitrage`, alternate-line `middles`, consensus `plus-ev`, `low-hold` curves, `best-odds`, and `line-movements`.
5. **Guardrailed Execution & Paper Trading:** Practice and backtest against live books with 9 built-in paper-trading endpoints before arming real venue execution (`/v1/exec/*` or client-side local signers where keys never leave your process).

---

## Runnable Examples

See [`./examples`](./examples) for complete TypeScript and Python scripts:

- [`examples/typescript/fetch-markets.ts`](./examples/typescript/fetch-markets.ts)
- [`examples/typescript/cross-venue-arb.ts`](./examples/typescript/cross-venue-arb.ts)
- [`examples/typescript/pm-scanner.ts`](./examples/typescript/pm-scanner.ts)
- [`examples/typescript/mcp-claude-config.json`](./examples/typescript/mcp-claude-config.json)
- [`examples/python/fetch_markets.py`](./examples/python/fetch_markets.py)
- [`examples/python/cross_venue_arb.py`](./examples/python/cross_venue_arb.py)
- [`examples/python/pm_scanner.py`](./examples/python/pm_scanner.py)

---

## Local Development (SDKs, CLI, MCP, Python)

```bash
# TypeScript packages (@predictefy/sdk, @predictefy/cli, @predictefy/mcp)
pnpm install
pnpm build
pnpm test

# Python SDK (predictefy)
cd python
pip install -e ".[dev]"
pytest
```

## License

MIT. See [`LICENSE`](./LICENSE).
