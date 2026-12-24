// remote-tools.ts - the hosted remote MCP tool surface.
//
// The hosted server at https://mcp.predictefy.com/mcp exposes exactly 46 read tools: the 49 tools
// of read-only mode minus run_sql, get_funding and trade_doctor, which are held out. Trade, paper,
// webhook, billing and other account-mutation tools never register, because read-only mode drops
// them and the allowlist below rejects them again.
//
// Each request builds a fresh server bound to that request's API key. The key lives only in the
// closure of that one server, so no global or shared state ever carries a caller's credential.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpServer } from './server.js';

/** The 46 tools the hosted remote server exposes, sorted. Exact-set equality is enforced at
 *  every build, so a renamed or newly added tool cannot join or leave the surface unnoticed. */
export const HOSTED_REMOTE_TOOLS: readonly string[] = Object.freeze([
  'compare_fixture_prices',
  'compare_market_prices',
  'filter_catalog',
  'get_account',
  'get_arbitrage',
  'get_catalog_metadata',
  'get_clusters',
  'get_discrepancies',
  'get_event',
  'get_events',
  'get_execution_price',
  'get_feed_data',
  'get_fixture',
  'get_fixture_price_history',
  'get_fixtures',
  'get_leaderboard',
  'get_market',
  'get_market_holders',
  'get_market_traders',
  'get_matched_markets',
  'get_matches',
  'get_ohlcv',
  'get_orderbook',
  'get_orderbooks',
  'get_platform_metadata',
  'get_smart_money',
  'get_sports_facets',
  'get_sports_launches',
  'get_sports_screen',
  'get_trades',
  'get_usage',
  'get_wallet_profile',
  'get_wallet_trades',
  'list_venues',
  'pm_scanner_arbitrage',
  'pm_scanner_best_odds',
  'pm_scanner_futures_hedge',
  'pm_scanner_line_movements',
  'pm_scanner_logical',
  'pm_scanner_low_hold',
  'pm_scanner_middles',
  'pm_scanner_neg_risk',
  'pm_scanner_opposing_bids',
  'pm_scanner_plus_ev',
  'screen_markets',
  'search_markets',
]);

/** Read tools held out of the hosted surface. trade_doctor reads the local environment, which a
 *  hosted server does not have. */
export const HOSTED_REMOTE_HELD_TOOLS: readonly string[] = Object.freeze([
  'get_funding',
  'run_sql',
  'trade_doctor',
]);

/** The exact size of the hosted surface. Changing it is a deliberate, reviewed decision. */
export const HOSTED_REMOTE_TOOL_COUNT = 46;

const ALLOWED = new Set(HOSTED_REMOTE_TOOLS);

// Fail at import, not at the first request, if the constants above ever drift apart.
if (ALLOWED.size !== HOSTED_REMOTE_TOOL_COUNT || HOSTED_REMOTE_TOOLS.length !== ALLOWED.size) {
  throw new Error(`hosted remote allowlist must hold exactly ${HOSTED_REMOTE_TOOL_COUNT} tools`);
}
if (HOSTED_REMOTE_HELD_TOOLS.some((name) => ALLOWED.has(name))) {
  throw new Error('a held tool is on the hosted remote allowlist');
}

/** Settings shared by every per-request server. None of them is a credential. */
export interface RemoteServerSettings {
  /** Reads API origin that receives the caller's key (PREDICTEFY_API_URL). */
  baseUrl: string;
  /** Per-tool-call time budget in ms. */
  timeoutMs: number;
  /** Injectable fetch (tests). */
  fetch?: typeof fetch;
}

/** Build one MCP server for one request, bound to that request's API key. It forces read-only
 *  mode and trade off explicitly, so no env var can widen it, and then checks that exactly the
 *  46 allowlisted tools registered. Any other outcome throws, and the request fails closed. */
export function createRemoteMcpServer(apiKey: string, settings: RemoteServerSettings): McpServer {
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    throw new Error('a hosted remote server needs the caller API key');
  }
  const registered = new Set<string>();
  const server = createMcpServer({
    apiKey,
    baseUrl: settings.baseUrl,
    timeoutMs: settings.timeoutMs,
    ...(settings.fetch === undefined ? {} : { fetch: settings.fetch }),
    readOnly: true,
    enableTrade: false,
    toolFilter: (name) => {
      if (!ALLOWED.has(name)) return false;
      registered.add(name);
      return true;
    },
  });
  if (registered.size !== HOSTED_REMOTE_TOOL_COUNT) {
    const missing = HOSTED_REMOTE_TOOLS.filter((name) => !registered.has(name));
    throw new Error(`hosted remote surface is incomplete; missing tools: ${missing.join(', ')}`);
  }
  return server;
}
