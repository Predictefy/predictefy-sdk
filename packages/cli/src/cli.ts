import { homedir as systemHome } from 'node:os';
import { createRequire } from 'node:module';
import { types } from 'node:util';
import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import {
  DEFAULT_BASE_URL,
  makeHyperliquidSigner,
  Predictefy,
  PredictefyError,
  type EventSort,
  type ExchangeHas,
  type FetchArbitrageParams,
  type FetchEventsParams,
  type FetchMarketsParams,
  type FetchSeriesParams,
  type MarketSort,
  type MarketStatus,
  type OrderSide,
  type PredictefyOptions,
  type Resolution,
  type SearchIn,
  type SearchMode,
  type SmartMoneyParams,
  type TraderWindow,
  type WebhookDelivery,
} from '@predictefy/sdk';
import {
  apiBaseUrl,
  configPath,
  execBaseUrl,
  initConfig,
  loadApiKey,
  loadTradingEnabled,
  portalSessionEnv,
  showConfig,
} from './config.js';
import {
  cellRedactor,
  errorDetails,
  formatHuman,
  formatTable,
  redactErrorText,
  redactJson,
} from './output.js';
import { EnvelopeCapture, type CapturedResponse } from './runtime.js';
import { installSkill, type SkillInstallOptions } from './skill.js';
import {
  addCursorOptions,
  addPageOptions,
  commaSeparated,
  guardOptionValues,
  jsonArgument,
  positiveInteger,
  pollSeconds,
  positiveNumber,
  scoreInteger,
  stakeUsd,
  unitInterval,
  UsageError,
} from './args.js';
import { registerAgents } from './agents.js';
import { registerAgentsLive } from './agents-live.js';
import { registerAgentsPortal } from './agents-portal.js';
import {
  findRefusedSessionFlag,
  parsePortalCookie,
  parsePortalToken,
  refusedSessionFlagMessage,
} from './agents-portal-session.js';
import { registerAgentsV2 } from './agents-v2.js';
import { registerAgentsLiveCommands } from './commands/agents-live.js';
import type { CommandContext } from './commands/context.js';
import { registerAccounts } from './commands/accounts.js';
import { registerBilling } from './commands/billing.js';
import { registerData } from './commands/data.js';
import { registerFeeds } from './commands/feeds.js';
import { registerFunding } from './commands/funding.js';
import { registerMatches } from './commands/matches.js';
import { registerSports } from './commands/sports.js';
import { registerPmScanner } from './commands/pm-scanner.js';
import { registerTrade, type LocalSigner } from './commands/trade.js';
import { registerWatch } from './commands/watch.js';

export interface CliDependencies {
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  fetch?: typeof fetch;
  createClient?: (options: PredictefyOptions) => Predictefy;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Tests with a mocked SDK client supply the raw API response separately. 2026-10-05: return
   *  `{ body, status }` to pin the status; a bare string carries none, so when the command
   *  fails it is replayed like a non-2xx body (when it is JSON). */
  takeEnvelope?: () => string | CapturedResponse | undefined;
  signal?: AbortSignal;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  /** Local EVM signer factory. Serves Hyperliquid L1 AND EIP-712 CLOB artifacts, so the
   *  name is historical: one env key, both signing paths. */
  makeHyperliquidSigner?: (options: { privateKey: string }) => LocalSigner;
  /** WebSocket constructor for the `watch` family (tests inject a double). */
  webSocket?: PredictefyOptions['webSocket'];
}

interface GlobalOptions {
  json?: boolean;
  venue: string;
}

interface MarketOptions {
  closeAfter?: string;
  closeBefore?: string;
  // 2026-10-19 (terminal catalog): Market-only list controls.
  undated?: 'exclude' | 'include' | 'only';
  ids?: string[];
  updatedAfter?: string;
  status?: MarketStatus;
  sort?: MarketSort;
  limit?: number;
  offset?: number;
}

interface SearchOptions extends MarketOptions {
  searchIn?: SearchIn;
  mode?: SearchMode;
}

interface EventOptions {
  closeAfter?: string;
  closeBefore?: string;
  status?: MarketStatus;
  sort?: EventSort;
  limit?: number;
  offset?: number;
}

interface PageOptions {
  limit?: number;
  offset?: number;
}

interface WindowOptions {
  marketId?: string;
  start?: string;
  end?: string;
}

interface DiscrepancyOptions extends PageOptions {
  category?: string;
  live?: boolean;
}

interface ListenOptions {
  endpoint?: string;
  events?: string[];
  forward?: string;
  interval: number;
}

const VENUES = [
  'polymarket',
  'kalshi',
  'smarkets',
  'opinion',
  'myriad',
  'gemini',
  'hyperliquid',
  'limitless',
  'polymarket_us',
  'rain',
  'predictfun',
  'sxbet',
  // This list drives the `venues` CATALOG summary only. It never decides what is tradeable:
  // `trade` and `exec` read GET /v1/exec/venues at runtime, so the armed venues come from the
  // server's own registry and this array can never overstate execution support.
  'pascal',
  'xo',
  'pred',
  'predictstreet',
  'novig',
] as const;

// Dark venues are IMPLEMENTED but not served on this deployment, so the catalog must never
// walk them: `venues` used to abort on the server's EXCHANGE_NOT_AVAILABLE for smarkets and
// print no table at all. This package is published while the registry that owns the dark list
// is a private workspace package, so the names are mirrored here — keep them in step with
// DARK_VENUES in the hosted venue registry.
const DARK_VENUES = ['smarkets', 'predictit', 'prophetx'] as const;
const DARK_VENUES_SET: ReadonlySet<string> = new Set(DARK_VENUES);

/** What the `venues` summary walks: every implemented venue except the dark ones. */
const SERVED_VENUES = VENUES.filter((venue) => !DARK_VENUES_SET.has(venue));

const RESOLUTIONS: Resolution[] = [
  '1s',
  '5s',
  '10s',
  '30s',
  '1m',
  '5m',
  '15m',
  '30m',
  '1h',
  '4h',
  '6h',
  '1d',
];

const WEBHOOK_EVENTS = [
  'ingest.run.completed',
  'matcher.run.completed',
  'execution.status.changed',
] as const;
const WEBHOOK_EVENTS_SET: ReadonlySet<string> = new Set(WEBHOOK_EVENTS);
const TEMPORARY_WEBHOOK_URL = 'https://predictefy-cli-listen.invalid/temporary';

// --version answers from package.json so publishes can never drift from the flag again.
const PACKAGE_JSON: unknown = createRequire(import.meta.url)('../package.json');
const CLI_VERSION =
  typeof PACKAGE_JSON === 'object' &&
  PACKAGE_JSON !== null &&
  'version' in PACKAGE_JSON &&
  typeof PACKAGE_JSON.version === 'string'
    ? PACKAGE_JSON.version
    : '0.0.0';
// Every request to Predictefy names the CLI, so the API can count adoption by client.
const USER_AGENT = `predictefy-cli/${CLI_VERSION}`;

const SEARCH_IN_CHOICES: readonly SearchIn[] = ['title', 'description', 'both'];
const SEARCH_MODE_CHOICES: readonly SearchMode[] = ['lexical', 'semantic', 'hybrid'];
const EXECUTION_SIDE_CHOICES: readonly OrderSide[] = ['buy', 'sell'];
const UNDATED_CHOICES: readonly string[] = ['exclude', 'include', 'only'];
const MARKET_STATUS_CHOICES: readonly MarketStatus[] = [
  'active',
  'inactive',
  'closed',
  'resolved',
  'all',
];
const MARKET_SORT_CHOICES: readonly MarketSort[] = [
  'volume',
  'totalVolume',
  'liquidity',
  'newest',
  'closeDate',
  'rewardsDailyRate',
  'updatedAt',
  'priceChange24h',
  'priceChange7d',
  'priceChange30d',
  'price',
  'lifetimeVolume',
];
const EVENT_SORT_CHOICES: readonly EventSort[] = [
  'volume',
  'totalVolume',
  'newest',
  'liquidity',
  'closeDate',
];
const CLUSTER_STATUS_CHOICES: readonly string[] = ['open', 'closed', 'all'];
const CLUSTER_RELATION_CHOICES: readonly string[] = ['identity', 'subset', 'superset'];
const CLUSTER_SORT_CHOICES: readonly string[] = [
  'spread',
  'similarity',
  'venues',
  'newest',
  'volume',
];
const TRADER_WINDOWS: readonly TraderWindow[] = ['day', 'week', 'month', 'all'];
type TraderCategory = 'bot' | 'whale' | 'smart' | 'fresh' | 'fish';
const TRADER_CATEGORIES: readonly TraderCategory[] = ['bot', 'whale', 'smart', 'fresh', 'fish'];
const UNSUPPORTED_QUALIFY_FILTERS: readonly (keyof DiscrepancyOptions)[] = [
  'limit',
  'offset',
  'category',
  'live',
];
const STOP_SIGNALS: readonly ('SIGINT' | 'SIGTERM' | 'SIGHUP')[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const VENUE_CAPABILITY_HEADERS = [
  'venue',
  'catalog',
  'orderbook',
  'trades',
  'candles',
  'traders',
  'status',
];
const CONTROL_CHAR_RE = /(?![\t\n]|\r\n)\p{Cc}/gu;
const UNKNOWN_OPTION_VALUE_RE = /(unknown option '--[^=\s']+=)[\s\S]*/;
const HEX_PREFIX_RE = /^0x/i;
const REGEXP_SPECIAL_RE = /[.*+?^${}()|[\]\\]/g;
const KNOWN_TOP_LEVEL_COMMANDS: ReadonlySet<string> = new Set([
  'status',
  'whoami',
  'venues',
  'markets',
  'screen',
  'events',
  'orderbook',
  'trades',
  'candles',
  'clusters',
  'discrepancies',
  'arbitrage',
  'traders',
  'portfolio',
  'webhooks',
  'trade',
  'exec',
  'accounts',
  'funding',
  'bridge',
  'billing',
  'feeds',
  'matches',
  'sports',
  'pm-scanner',
  'sql',
  'mappings',
  'agents',
  'agents-live',
  'agents-v1.3',
  'agents-v2',
  'watch',
  'doctor',
  'config',
  'skill',
]);

/** Resolve the leading top-level command token without building the full command tree. */
function detectTopLevelCommand(argv: readonly string[]): string | undefined {
  let idx = 0;
  while (idx < argv.length) {
    const token = argv[idx];
    if (!token) return undefined;
    if (
      token === '--' ||
      token === '-h' ||
      token === '--help' ||
      token === '-V' ||
      token === '--version'
    ) {
      return undefined;
    }
    if (token === '--venue' || token === '--base-url') {
      const next = argv[idx + 1];
      if (!next || next.startsWith('-')) return undefined;
      idx += 2;
      continue;
    }
    if (token === '--json' || token.startsWith('--venue=') || token.startsWith('--base-url=')) {
      idx += 1;
      continue;
    }
    if (token.startsWith('-')) return undefined;
    return token;
  }
  return undefined;
}

export async function runCli(argv: string[], dependencies: CliDependencies = {}): Promise<number> {
  const env = dependencies.env ?? process.env;
  // ONE redacting seam. Every byte the CLI prints (human text, --json envelopes, commander's
  // own output, and every family module's stdout/stderr) passes through here, so a secret
  // cannot leak by a print site forgetting to call redact().
  const secrets = new Set<string>();
  // Patterns are compiled lazily on first write and only rebuilt when secrets change.
  let patterns: RegExp[] = [];
  let patternsDirty = false;
  const addSecret = (value: string | undefined) => {
    if (!value) return;
    const trimmed = value.trim();
    if (!trimmed || secrets.has(trimmed)) return;
    secrets.add(trimmed);
    patternsDirty = true;
  };
  addSecret(env.PREDICTEFY_EVM_PRIVATE_KEY);
  addSecret(env.PREDICTEFY_API_KEY);
  // Portal sessions authorize the assistant and proposal commands, so they are masked like keys.
  const portalEnv = portalSessionEnv(env);
  addSecret(portalEnv.token);
  addSecret(portalEnv.cookie);
  if (portalEnv.token) {
    const parsedToken = parsePortalToken(portalEnv.token, 'PREDICTEFY_PORTAL_TOKEN');
    if (parsedToken.ok) addSecret(parsedToken.value);
  }
  if (portalEnv.cookie) {
    const parsedCookie = parsePortalCookie(portalEnv.cookie, 'PREDICTEFY_PORTAL_COOKIE');
    if (parsedCookie.ok) {
      addSecret(parsedCookie.value.accessToken);
      addSecret(parsedCookie.value.identityToken);
    }
  }
  for (const name in env) {
    if (name.startsWith('PREDICTEFY_VENUE_CRED_') && Object.hasOwn(env, name)) {
      addSecret(env[name]);
    }
  }
  const mask = (text: string): string => {
    if (secrets.size === 0 || text.length === 0) return text;
    if (patternsDirty) {
      patterns = buildSecretPatterns(secrets);
      patternsDirty = false;
    }
    return redact(text, patterns);
  };
  const out = dependencies.stdout ?? ((text: string) => process.stdout.write(text));
  const err = dependencies.stderr ?? ((text: string) => process.stderr.write(text));
  let jsonOutput = false;
  let activeJson = false;
  let actionExitCode = 0;
  const stdout = (text: string) => {
    out(jsonOutput ? redactJson(text, mask, false) : mask(stripControls(text)));
  };
  const stderr = (text: string) => {
    err(redactErrorText(mask(stripControls(text))));
  };

  if (argv.length === 0) {
    stderr('error: a command is required\n');
    return 2;
  }

  // Portal sessions never travel on argv, just as API keys never do. Refuse before parsing, so
  // commander never echoes the value, and name only the flag in the error.
  const refusedFlag = findRefusedSessionFlag(argv);
  if (refusedFlag !== undefined) {
    stderr(`error: ${refusedSessionFlagMessage(refusedFlag)}\n`);
    return 2;
  }

  const home = (dependencies.homedir ?? systemHome)();
  const fetchImpl = dependencies.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const capture = new EnvelopeCapture(fetchImpl);
  const makeClient = dependencies.createClient ?? ((options) => new Predictefy(options));
  const signerFromKey = dependencies.makeHyperliquidSigner ?? makeHyperliquidSigner;
  const sleep = dependencies.sleep ?? abortableSleep;

  // The config-file key becomes redactable the moment it is read, so a later error string
  // carrying it is covered by the same seam as the env keys.
  const key = lazy(async () => {
    const value = await loadApiKey(env, home);
    addSecret(value);
    return value;
  });
  // Read on first use, after parsing, so a bad value cannot break local commands such as config.
  const baseUrl = () => apiBaseUrl(env, program.opts<{ baseUrl?: string }>().baseUrl);
  const client = lazy(async () =>
    makeClient({
      // Validated before the key is read: this origin receives it on every request.
      baseUrl: baseUrl(),
      apiKey: (await key()) ?? '',
      // Validated before the SDK exists: this origin receives the API key and signed orders.
      // null, not undefined: without PREDICTEFY_EXEC_BASE_URL the SDK must not pick a default.
      execBaseUrl: execBaseUrl(env) ?? null,
      fetch: capture.fetch,
      userAgent: USER_AGENT,
      ...(dependencies.webSocket ? { webSocket: dependencies.webSocket } : {}),
    }),
  );
  const rawResponse = (): RawResponse | undefined => {
    const injected = dependencies.takeEnvelope?.();
    return typeof injected === 'string' ? { body: injected } : (injected ?? capture.latest());
  };

  let webhookDelete: Command | undefined;
  const remote = async (
    command: Command,
    call: () => Promise<unknown>,
    formatter: (value: unknown) => string = formatHuman,
  ): Promise<void> => {
    activeJson = options(command).json ?? false;
    const value = await call();
    // The SDK returns void only for webhook deletion. Other calls must supply data.
    if (value === undefined && command !== webhookDelete) {
      throw new Error('API response was missing data');
    }
    if (activeJson) {
      const raw = rawResponse();
      if (raw === undefined) throw new Error('API response envelope was unavailable');
      stdout(raw.body);
      return;
    }
    stdout(formatter(value));
  };

  const requestStatus = async (): Promise<unknown> => {
    // This public request bypasses the SDK's request deadline.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('status request timed out')), 30_000);
    let response: Response;
    try {
      response = await capture.fetch(`${baseUrl()}/status`, {
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        redirect: 'error',
        signal: dependencies.signal
          ? AbortSignal.any([dependencies.signal, controller.signal])
          : controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`status returned invalid JSON (HTTP ${response.status})`);
    }
    if (!response.ok) throw new Error(statusError(body, response.status));
    if (typeof body !== 'object' || !body || !('ok' in body) || typeof body.ok !== 'boolean') {
      throw new Error('status returned an invalid response');
    }
    if (!body.ok) actionExitCode = 1;
    return body;
  };

  const program = new Command()
    .name('predictefy')
    .description('Predictefy prediction-market data and intelligence CLI')
    .version(CLI_VERSION)
    .option('--json', 'write the API response bytes unchanged')
    .option('--venue <slug>', 'venue slug', 'router')
    .option('--base-url <url>', 'API address (default: PREDICTEFY_API_URL, then the hosted API)')
    .showHelpAfterError()
    .exitOverride()
    .configureOutput({
      writeOut: stdout,
      writeErr: stderr,
      // Commander quotes the entire unknown option, including pasted credentials.
      outputError: (text, write) => write(text.replace(UNKNOWN_OPTION_VALUE_RE, "$1[redacted]'\n")),
    });

  // Direct reports and watch frames also need JSON-aware redaction, even though
  // only remote calls and webhook delivery streams can replay API error envelopes.
  program.hook('preAction', (_program, command) => {
    const flags = command.optsWithGlobals<{ json?: boolean; raw?: boolean }>();
    jsonOutput = Boolean(flags.json || flags.raw);
  });

  // Built once and shared by every family module so auth, transport, envelope passthrough,
  // and the --venue/--json rules have exactly one implementation.
  const context: CommandContext = {
    program,
    client,
    remote,
    venue,
    noJson,
    noVenueFilter,
    stdout,
    stderr,
    setExitCode: (code) => {
      actionExitCode = code;
    },
    env,
    home,
    ...(dependencies.signal ? { signal: dependencies.signal } : {}),
  };

  const isVersionOnly = argv.length === 1 && (argv[0] === '-V' || argv[0] === '--version');
  const detectedCommand = isVersionOnly ? undefined : detectTopLevelCommand(argv);
  const selectedCommand =
    detectedCommand !== undefined && KNOWN_TOP_LEVEL_COMMANDS.has(detectedCommand)
      ? detectedCommand
      : undefined;
  const registerAll = !isVersionOnly && selectedCommand === undefined;

  if (registerAll || selectedCommand === 'status') {
    const status = program.command('status').description('show public platform status');
    status.action(() => remote(status, requestStatus));
  }

  if (registerAll || selectedCommand === 'whoami') {
    const whoami = program
      .command('whoami')
      .description('verify the configured API key and list its scopes');
    whoami.action(() =>
      remote(
        whoami,
        async () => {
          if (!(await key())) {
            throw new Error('no API key configured; set PREDICTEFY_API_KEY or run config init');
          }
          return (await client()).auth.scopes();
        },
        (value) => formatWhoami(value, baseUrl()),
      ),
    );
  }

  if (registerAll || selectedCommand === 'venues') {
    const venues = program.command('venues').description('list venues and capability summaries');
    venues.action(async () => {
      noJson(venues, 'venues');
      const sdk = await client();
      // allSettled, not all: one venue that cannot answer must never cost the whole table.
      const settled = await Promise.allSettled(
        SERVED_VENUES.map((venue) => sdk.exchange(venue).has()),
      );
      const rows = SERVED_VENUES.map((venue, index) => venueCapabilityRow(venue, settled[index]));
      if (!rows.some((row) => row.status === 'served')) {
        // Nothing answered at all: a missing key or an outage, not a catalog. Keep exit 1.
        const rejected = settled.filter(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        throw rejected[0]?.reason ?? new Error('no venue capabilities were returned');
      }
      stdout(formatVenueCapabilities(rows));
    });
    const venueMetrics = venues
      .command('metrics')
      .description('show source-qualified venue metrics');
    venueMetrics.action(() =>
      remote(venueMetrics, () => {
        // 2026-10-05: Commander owns venue globally; router means no metrics filter.
        const selected = venue(venueMetrics);
        return client().then((sdk) =>
          sdk.fetchVenueMetrics({ venue: selected === 'router' ? undefined : selected }),
        );
      }),
    );
  }

  if (registerAll || selectedCommand === 'markets') {
    const markets = program.command('markets').description('search and inspect markets');
    const marketSearch = markets.command('search <query>').description('search markets');
    addMarketOptions(marketSearch);
    marketSearch
      .addOption(new Option('--search-in <field>').choices(SEARCH_IN_CHOICES))
      .addOption(new Option('--mode <mode>').choices(SEARCH_MODE_CHOICES));
    marketSearch.action((query: string) => {
      const local = marketSearch.opts<SearchOptions>();
      const params: FetchMarketsParams = {
        query,
        searchIn: local.searchIn,
        searchMode: local.mode,
        closeAfter: local.closeAfter,
        closeBefore: local.closeBefore,
        undated: local.undated,
        ids: local.ids,
        updatedAfter: local.updatedAfter,
        status: local.status,
        sort: local.sort,
        limit: local.limit,
        offset: local.offset,
      };
      return remote(marketSearch, () =>
        client().then((sdk) => sdk.exchange(venue(marketSearch)).fetchMarkets(params)),
      );
    });
    const marketScreen = markets
      .command('screen [query]')
      .description('screen markets across venues with price-change windows');
    addMarketOptions(marketScreen);
    marketScreen
      .addOption(new Option('--search-in <field>').choices(SEARCH_IN_CHOICES))
      .addOption(new Option('--mode <mode>').choices(SEARCH_MODE_CHOICES))
      .option('--category <slug>', 'filter by category')
      .option('--categories <slugs>', 'comma-separated categories', commaSeparated)
      .option('--tags <slugs>', 'comma-separated tags', commaSeparated)
      .option('--cursor <cursor>', 'page cursor');
    marketScreen.action((query?: string) => {
      const local = marketScreen.opts<
        SearchOptions & {
          category?: string;
          categories?: string[];
          tags?: string[];
          cursor?: string;
        }
      >();
      const params: FetchMarketsParams = {
        query,
        searchIn: local.searchIn,
        searchMode: local.mode,
        closeAfter: local.closeAfter,
        closeBefore: local.closeBefore,
        undated: local.undated,
        ids: local.ids,
        updatedAfter: local.updatedAfter,
        status: local.status,
        sort: local.sort,
        category: local.category,
        categories: local.categories,
        tags: local.tags,
        limit: local.limit,
        offset: local.offset,
        cursor: local.cursor,
      };
      return remote(marketScreen, () =>
        client().then((sdk) => sdk.exchange(venue(marketScreen)).fetchMarkets(params)),
      );
    });
    const marketGet = markets.command('get <id>').description('get one market');
    marketGet.action((id: string) =>
      remote(marketGet, () =>
        client().then((sdk) => sdk.exchange(venue(marketGet)).fetchMarket(id)),
      ),
    );
    const marketList = markets.command('list').description('list markets');
    addMarketOptions(marketList);
    marketList.action(() => {
      const local = marketList.opts<MarketOptions>();
      return remote(marketList, () =>
        client().then((sdk) => sdk.exchange(venue(marketList)).fetchMarkets(local)),
      );
    });
    // The paginated aliases carry the server's page envelope and accept an opaque --cursor,
    // which freezes the catalog snapshot from page one.
    const marketPage = markets.command('page').description('list markets with cursor pagination');
    addMarketOptions(marketPage);
    marketPage.option('--cursor <cursor>', 'opaque page cursor from the previous response');
    marketPage.action(() => {
      const local = marketPage.opts<MarketOptions & { cursor?: string }>();
      return remote(marketPage, () =>
        client().then((sdk) => sdk.exchange(venue(marketPage)).fetchMarketsPaginated(local)),
      );
    });
    const marketCategories = markets.command('categories').description('list canonical categories');
    marketCategories.action(() =>
      remote(marketCategories, () =>
        client().then((sdk) => sdk.exchange(venue(marketCategories)).fetchCategories()),
      ),
    );
    const marketTags = markets.command('tags').description('list canonical tags');
    marketTags.option('--category <slug>', 'restrict tags to one canonical category');
    marketTags.action(() => {
      const local = marketTags.opts<{ category?: string }>();
      return remote(marketTags, () =>
        client().then((sdk) => sdk.exchange(venue(marketTags)).fetchTags(local)),
      );
    });
    const marketHas = markets.command('has').description("show one venue's capability map");
    marketHas.action(() =>
      remote(marketHas, () => client().then((sdk) => sdk.exchange(venue(marketHas)).has())),
    );
    const marketBooks = markets
      .command('orderbooks <outcomeIds...>')
      .description('fetch many order books in one batch');
    marketBooks.action((outcomeIds: string[]) =>
      remote(marketBooks, () =>
        client().then((sdk) => sdk.exchange(venue(marketBooks)).fetchOrderBooks(outcomeIds)),
      ),
    );
    // Execution price walks a REAL book, so the book is fetched first and then priced. Under
    // --json the printed envelope is the pricing call's, which is the answer being asked for.
    const executionPrice = markets
      .command('execution-price <outcomeId>')
      .description('price a walk across one order book');
    executionPrice.addOption(
      new Option('--side <side>', 'order side')
        .choices(EXECUTION_SIDE_CHOICES)
        .makeOptionMandatory(),
    );
    executionPrice.addOption(
      new Option('--size <size>', 'contracts to walk')
        .argParser(positiveNumber)
        .makeOptionMandatory(),
    );
    executionPrice.option('--detailed', 'return the detailed level-by-level breakdown');
    executionPrice.action((outcomeId: string) => {
      const local = executionPrice.opts<{ side: OrderSide; size: number; detailed?: boolean }>();
      return remote(executionPrice, async () => {
        const exchange = (await client()).exchange(venue(executionPrice));
        const book = await exchange.fetchOrderBook({ outcomeId });
        return local.detailed
          ? exchange.getExecutionPriceDetailed(book, local.side, local.size)
          : exchange.getExecutionPrice(book, local.side, local.size);
      });
    });
    const marketFilter = markets
      .command('filter <criteria>')
      .description('filter a JSON market array server-side by JSON criteria');
    marketFilter.addOption(
      new Option('--markets <json>', 'JSON array of markets to filter').makeOptionMandatory(),
    );
    marketFilter.action((criteria: string) => {
      noVenueFilter(marketFilter, 'markets filter');
      const local = marketFilter.opts<{ markets: string }>();
      const list = jsonArgument(local.markets, '--markets');
      const rules = jsonArgument(criteria, 'criteria');
      return remote(marketFilter, () =>
        client().then((sdk) =>
          sdk.router.filterMarkets(
            list as Parameters<typeof sdk.router.filterMarkets>[0],
            rules as Parameters<typeof sdk.router.filterMarkets>[1],
          ),
        ),
      );
    });
  }

  if (registerAll || selectedCommand === 'screen') {
    const screen = program
      .command('screen [query]')
      .description('screen markets across venues with price-change windows');
    addMarketOptions(screen);
    screen
      .addOption(new Option('--search-in <field>').choices(SEARCH_IN_CHOICES))
      .addOption(new Option('--mode <mode>').choices(SEARCH_MODE_CHOICES))
      .option('--category <slug>', 'filter by category')
      .option('--categories <slugs>', 'comma-separated categories', commaSeparated)
      .option('--tags <slugs>', 'comma-separated tags', commaSeparated)
      .option('--cursor <cursor>', 'page cursor');
    screen.action((query?: string) => {
      const local = screen.opts<
        SearchOptions & {
          category?: string;
          categories?: string[];
          tags?: string[];
          cursor?: string;
        }
      >();
      const params: FetchMarketsParams = {
        query,
        searchIn: local.searchIn,
        searchMode: local.mode,
        closeAfter: local.closeAfter,
        closeBefore: local.closeBefore,
        undated: local.undated,
        ids: local.ids,
        updatedAfter: local.updatedAfter,
        status: local.status,
        sort: local.sort,
        category: local.category,
        categories: local.categories,
        tags: local.tags,
        limit: local.limit,
        offset: local.offset,
        cursor: local.cursor,
      };
      return remote(screen, () =>
        client().then((sdk) => sdk.exchange(venue(screen)).fetchMarkets(params)),
      );
    });
  }

  if (registerAll || selectedCommand === 'events') {
    const events = program.command('events').description('list events');
    addEventOptions(events);
    // 2026-10-05: Parent-owned listing flags must not silently reach unrelated event verbs.
    const noEventListingFilters = (command: Command): void => {
      if (Object.values(events.opts<EventOptions>()).some((value) => value !== undefined)) {
        throw new UsageError(`events ${command.name()} does not accept listing filters`);
      }
    };
    events.action(() => {
      const params = events.opts<EventOptions>() as FetchEventsParams;
      return remote(events, () =>
        client().then((sdk) => sdk.exchange(venue(events)).fetchEvents(params)),
      );
    });
    const eventGet = events.command('get <id>').description('get one event');
    eventGet.action((id: string) => {
      noEventListingFilters(eventGet);
      return remote(eventGet, () =>
        client().then((sdk) => sdk.exchange(venue(eventGet)).fetchEvent(id)),
      );
    });
    const eventPage = events.command('page').description('list events with cursor pagination');
    addEventOptions(eventPage);
    eventPage.option('--cursor <cursor>', 'opaque page cursor from the previous response');
    eventPage.action(() => {
      const local = eventPage.opts<EventOptions & { cursor?: string }>();
      // 2026-10-05: Commander can consume every event filter on the parent events command.
      const { closeAfter, closeBefore, status, sort, limit, offset } =
        eventPage.optsWithGlobals() as EventOptions;
      const params: FetchEventsParams = {
        ...local,
        ...(closeAfter === undefined ? {} : { closeAfter }),
        ...(closeBefore === undefined ? {} : { closeBefore }),
        ...(status === undefined ? {} : { status }),
        ...(sort === undefined ? {} : { sort }),
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset }),
      };
      return remote(eventPage, () =>
        client().then((sdk) => sdk.exchange(venue(eventPage)).fetchEventsPaginated(params)),
      );
    });
    const eventMetadata = events
      .command('metadata <eventId>')
      .description('fetch venue-native event metadata');
    eventMetadata.action((eventId: string) => {
      noEventListingFilters(eventMetadata);
      return remote(eventMetadata, () =>
        client().then((sdk) => sdk.exchange(venue(eventMetadata)).fetchEventMetadata(eventId)),
      );
    });
    const eventSeries = events.command('series').description('list event series');
    addPageOptions(eventSeries);
    eventSeries.action(() => {
      // 2026-10-05: Series accepts listing filters but the server rejects close bounds.
      const { closeAfter, closeBefore, limit, offset, status, sort } =
        eventSeries.optsWithGlobals() as EventOptions;
      if (closeAfter !== undefined || closeBefore !== undefined) {
        throw new UsageError('events series does not accept --close-after or --close-before');
      }
      const params: FetchSeriesParams = { limit, offset, status, sort };
      return remote(eventSeries, () =>
        client().then((sdk) => sdk.exchange(venue(eventSeries)).fetchSeries(params)),
      );
    });
    const eventFilter = events
      .command('filter <criteria>')
      .description('filter a JSON event array server-side by JSON criteria');
    eventFilter.addOption(
      new Option('--events <json>', 'JSON array of events to filter').makeOptionMandatory(),
    );
    eventFilter.action((criteria: string) => {
      noEventListingFilters(eventFilter);
      noVenueFilter(eventFilter, 'events filter');
      const local = eventFilter.opts<{ events: string }>();
      const list = jsonArgument(local.events, '--events');
      const rules = jsonArgument(criteria, 'criteria');
      return remote(eventFilter, () =>
        client().then((sdk) =>
          sdk.router.filterEvents(
            list as Parameters<typeof sdk.router.filterEvents>[0],
            rules as Parameters<typeof sdk.router.filterEvents>[1],
          ),
        ),
      );
    });
  }

  if (registerAll || selectedCommand === 'orderbook') {
    const orderbook = program
      .command('orderbook <marketId>')
      .description('fetch an outcome order book');
    orderbook.option('--limit <n>', 'maximum depth levels', positiveInteger);
    orderbook.action((marketId: string) => {
      const local = orderbook.opts<{ limit?: number }>();
      return remote(orderbook, () =>
        client().then((sdk) =>
          sdk
            .exchange(venue(orderbook))
            .fetchOrderBook({ outcomeId: marketId, limit: local.limit }),
        ),
      );
    });
  }

  if (registerAll || selectedCommand === 'trades') {
    const trades = program.command('trades <marketId>').description('fetch recent outcome trades');
    trades.option('--limit <n>', 'maximum trades', positiveInteger);
    addWindowOptions(trades);
    trades.option(
      '--cursor <cursor>',
      'opaque archive cursor (meta.nextCursor) from --json output',
    );
    trades.action((marketId: string) => {
      const local = trades.opts<WindowOptions & { limit?: number; cursor?: string }>();
      return remote(trades, () =>
        client().then((sdk) =>
          sdk.exchange(venue(trades)).fetchTrades({ outcomeId: marketId, ...local }),
        ),
      );
    });
  }

  if (registerAll || selectedCommand === 'candles') {
    const candles = program
      .command('candles <marketId>')
      .description('fetch outcome OHLCV candles');
    candles.addOption(
      new Option('--timeframe <resolution>', 'candle resolution')
        .choices(RESOLUTIONS)
        .makeOptionMandatory(),
    );
    candles.option('--limit <n>', 'maximum candles', positiveInteger);
    addWindowOptions(candles);
    candles.action((marketId: string) => {
      const { timeframe, ...local } = candles.opts<
        WindowOptions & { timeframe: Resolution; limit?: number }
      >();
      return remote(candles, () =>
        client().then((sdk) =>
          sdk.exchange(venue(candles)).fetchOHLCV({
            outcomeId: marketId,
            resolution: timeframe,
            ...local,
          }),
        ),
      );
    });
  }

  if (registerAll || selectedCommand === 'clusters') {
    const clusters = program.command('clusters').description('browse matched-market clusters');
    addClusterOptions(clusters);
    clusters.action(() => {
      noVenueFilter(clusters, 'clusters');
      const params = clusters.opts();
      assertCanonicalClusterSort(params);
      return remote(clusters, () => client().then((sdk) => sdk.fetchClusters(params)));
    });
    const clusterList = clusters.command('list').description('list clusters');
    addClusterOptions(clusterList);
    clusterList.action(() => {
      noVenueFilter(clusterList, 'clusters list');
      const params = clusterParams(clusterList);
      assertCanonicalClusterSort(params);
      return remote(clusterList, () => client().then((sdk) => sdk.fetchClusters(params)));
    });
    const clusterGet = clusters.command('get <id>').description('get one cluster');
    clusterGet.action((id: string) => {
      noVenueFilter(clusterGet, 'clusters get');
      // 2026-10-05: A cluster lookup cannot apply parent-owned listing filters.
      if (Object.values(clusters.opts()).some((value) => value !== undefined)) {
        throw new UsageError('clusters get does not accept listing filters');
      }
      return remote(clusterGet, () => client().then((sdk) => sdk.fetchCluster(id)));
    });
    // The matched-cluster projections are relation-aware (identity/subset/superset), unlike the
    // flat cluster list above.
    const clusterMarkets = clusters
      .command('markets')
      .description('browse matched MARKET clusters');
    addMatchedClusterOptions(clusterMarkets);
    clusterMarkets.addOption(
      new Option('--status <status>', 'open, closed or combined market clusters').choices(
        CLUSTER_STATUS_CHOICES,
      ),
    );
    clusterMarkets.option('--market-id <id>', 'canonical "{venue}:{marketId}" anchor');
    clusterMarkets.action(() => {
      const params = matchedClusterParams(clusterMarkets);
      return remote(clusterMarkets, () =>
        client().then((sdk) => sdk.router.fetchMatchedMarketClusters(params)),
      );
    });
    const clusterEvents = clusters.command('events').description('browse matched EVENT clusters');
    addMatchedClusterOptions(clusterEvents);
    clusterEvents.option('--event-id <id>', 'canonical "{venue}:{eventId}" anchor');
    clusterEvents.action(() => {
      const params = clusterParams(clusterEvents);
      assertCanonicalClusterSort(params);
      applyMatchedClusterVenue(clusterEvents, params);
      return remote(clusterEvents, () =>
        client().then((sdk) => sdk.router.fetchMatchedEventClusters(params)),
      );
    });
  }

  if (registerAll || selectedCommand === 'discrepancies') {
    const discrepancies = program
      .command('discrepancies')
      .description('show indicative price discrepancies');
    addPageOptions(discrepancies);
    discrepancies.option('--category <slug>', 'canonical category');
    discrepancies.option('--live', 'request a live price overlay');
    discrepancies.action(() => {
      noVenueFilter(discrepancies, 'discrepancies');
      return remote(discrepancies, () =>
        client().then((sdk) => sdk.fetchDiscrepancies(discrepancies.opts<DiscrepancyOptions>())),
      );
    });
    // Qualification is the fail-closed live-evidence check that turns an indicative discrepancy
    // into an executable claim, so it takes a real size to walk.
    const qualify = discrepancies
      .command('qualify <clusterId>')
      .description('run the fail-closed qualification checks for one cluster');
    qualify.addOption(
      new Option('--size <size>', 'total USDC size to walk')
        .argParser(positiveNumber)
        .makeOptionMandatory(),
    );
    qualify.option('--venues <slugs>', 'comma-separated venue allowlist', commaSeparated);
    qualify.action((clusterId: string) => {
      // 2026-10-10: Qualification cannot apply parent-owned listing filters.
      const listing = discrepancies.opts<DiscrepancyOptions>();
      const unsupported = UNSUPPORTED_QUALIFY_FILTERS.filter((name) => listing[name] !== undefined);
      if (unsupported.length > 0) {
        throw new UsageError(
          `discrepancies qualify does not support ${unsupported.map((name) => `--${name}`).join(', ')}`,
        );
      }
      noVenueFilter(qualify, 'discrepancies qualify', 'use --venues with at least two venues');
      const local = qualify.opts<{ size: number; venues?: string[] }>();
      return remote(qualify, () =>
        client().then((sdk) =>
          sdk.qualifyDiscrepancy({
            clusterId,
            size: local.size,
            ...(local.venues ? { venues: local.venues } : {}),
          }),
        ),
      );
    });
  }

  if (registerAll || selectedCommand === 'arbitrage') {
    const arbitrage = program
      .command('arbitrage')
      .description('assess executable arbitrage with server-side honesty gates');
    addPageOptions(arbitrage);
    arbitrage.option('--cursor <token>', 'opaque page cursor from the previous response');
    arbitrage.option('--category <slug>', 'canonical category');
    arbitrage.option('--contracts <n>', 'contracts to assess', positiveNumber);
    arbitrage.option('--stake <usd>', 'USD budget for stake allocation', stakeUsd);
    arbitrage.option('--executable-only', 'return only executable assessments');
    arbitrage.action(() => {
      const selected = venue(arbitrage);
      const params: FetchArbitrageParams = {
        ...arbitrage.opts<FetchArbitrageParams>(),
        ...(selected === 'router' ? {} : { venue: selected }),
      };
      // WHY (2026-09-29, SPORTS-3.1): Stake calculations cap each page at 100 assessments.
      if (params.stake !== undefined && params.limit !== undefined && params.limit > 100) {
        throw new UsageError('--limit must be at most 100 when --stake is provided');
      }
      return remote(arbitrage, () =>
        client().then((sdk) => sdk.exchange('router').fetchArbitrage(params)),
      );
    });
  }

  if (registerAll || selectedCommand === 'traders') {
    const traders = program.command('traders').description('query Trader Intelligence');
    const leaderboard = traders.command('leaderboard').description('show ranked traders');
    leaderboard.addOption(new Option('--window <window>').choices(TRADER_WINDOWS).default('all'));
    leaderboard.option('--limit <n>', 'maximum traders', positiveInteger);
    leaderboard.action(() => {
      const local = leaderboard.opts<{ window: TraderWindow; limit?: number }>();
      const selected = venue(leaderboard);
      return remote(leaderboard, async () => {
        const sdk = await client();
        return selected === 'router'
          ? sdk.fetchTopTraders({ window: local.window, limit: local.limit })
          : sdk.exchange(selected).fetchLeaderboard({
              by: 'score',
              window: local.window,
              limit: local.limit,
            });
      });
    });
    const wallet = traders.command('wallet <address>').description('show a venue wallet profile');
    wallet.action((address: string) =>
      remote(wallet, () =>
        client().then((sdk) => sdk.exchange(venue(wallet)).fetchWalletProfile(address)),
      ),
    );
    const smartMoney = traders.command('smart-money').description('show scored smart-money trades');
    smartMoney.option('--min-score <n>', 'minimum trade score (integer 0..100)', scoreInteger);
    smartMoney.option('--market <id>', 'filter by market ID');
    smartMoney.option('--wallet <address>', 'filter by wallet address');
    smartMoney.addOption(
      new Option('--category <cat>', 'filter by trader category').choices(TRADER_CATEGORIES),
    );
    smartMoney.addOption(new Option('--window <window>', 'time window').choices(TRADER_WINDOWS));
    addCursorOptions(smartMoney);
    smartMoney.action(() => {
      const local = smartMoney.opts<{
        minScore?: number;
        market?: string;
        wallet?: string;
        category?: TraderCategory;
        window?: TraderWindow;
        limit?: number;
        cursor?: string;
      }>();
      const selected = venue(smartMoney);
      const params: SmartMoneyParams = {
        ...(selected === 'router' ? {} : { venue: selected }),
        ...(local.minScore !== undefined ? { minScore: local.minScore } : {}),
        ...(local.market !== undefined ? { market: local.market } : {}),
        ...(local.wallet !== undefined ? { wallet: local.wallet } : {}),
        ...(local.category !== undefined ? { category: local.category } : {}),
        ...(local.window !== undefined ? { window: local.window } : {}),
        ...(local.limit !== undefined ? { limit: local.limit } : {}),
        ...(local.cursor !== undefined ? { cursor: local.cursor } : {}),
      };
      return remote(smartMoney, () => client().then((sdk) => sdk.fetchSmartMoney(params)));
    });
    // Trader tapes and holder rows are cursor-paginated, unlike the offset-paged leaderboard.
    const marketTrades = traders
      .command('market-trades <marketId>')
      .description('list attributed trades for one market');
    addCursorOptions(marketTrades);
    marketTrades.action((marketId: string) => {
      const local = marketTrades.opts<{ limit?: number; cursor?: string }>();
      return remote(marketTrades, () =>
        client().then((sdk) =>
          sdk.exchange(venue(marketTrades)).fetchTraderTrades(marketId, local),
        ),
      );
    });
    const holders = traders
      .command('holders <marketId>')
      .description('list current holders for one market');
    holders.option('--limit <n>', 'maximum holders', positiveInteger);
    holders.action((marketId: string) => {
      const local = holders.opts<{ limit?: number }>();
      return remote(holders, () =>
        client().then((sdk) => sdk.exchange(venue(holders)).fetchHolders(marketId, local)),
      );
    });
    const walletTrades = traders
      .command('wallet-trades <address>')
      .description('list one wallet’s trades');
    addCursorOptions(walletTrades);
    walletTrades.action((address: string) => {
      const local = walletTrades.opts<{ limit?: number; cursor?: string }>();
      return remote(walletTrades, () =>
        client().then((sdk) => sdk.exchange(venue(walletTrades)).fetchWalletTrades(address, local)),
      );
    });
  }

  if (registerAll || selectedCommand === 'portfolio') {
    const portfolio = program
      .command('portfolio <address>')
      .description('show a cross-venue portfolio');
    portfolio.option('--venues <slugs>', 'comma-separated venue slugs', commaSeparated);
    portfolio.action((address: string) => {
      noVenueFilter(portfolio, 'portfolio', 'use --venues');
      const local = portfolio.opts<{ venues?: string[] }>();
      return remote(portfolio, () =>
        client().then((sdk) => sdk.fetchPortfolio({ address, venues: local.venues })),
      );
    });
  }

  if (registerAll || selectedCommand === 'webhooks') {
    const webhooks = program.command('webhooks').description('manage and inspect webhooks');
    const webhookCreate = webhooks.command('create').description('create a webhook endpoint');
    webhookCreate
      .addOption(new Option('--url <url>', 'public HTTPS target').makeOptionMandatory())
      .addOption(
        new Option('--events <names>', 'comma-separated event names')
          .argParser(webhookEvents)
          .makeOptionMandatory(),
      );
    webhookCreate.action(() => {
      const local = webhookCreate.opts<{ url: string; events: string[] }>();
      return remote(webhookCreate, () =>
        client().then((sdk) => sdk.webhooks.create({ url: local.url, events: local.events })),
      );
    });
    const webhookList = webhooks.command('list').description('list owned webhook endpoints');
    webhookList.action(() =>
      remote(webhookList, () => client().then((sdk) => sdk.webhooks.list())),
    );
    webhookDelete = webhooks
      .command('delete <id>')
      .description('delete one owned webhook endpoint');
    webhookDelete.action((id: string) =>
      remote(
        webhookDelete!,
        () => client().then((sdk) => sdk.webhooks.delete(id)),
        () => `Deleted webhook ${id}\n`,
      ),
    );
    const webhookRotate = webhooks
      .command('rotate <id>')
      .description('rotate one owned webhook endpoint signing secret');
    webhookRotate.action((id: string) =>
      remote(webhookRotate, () => client().then((sdk) => sdk.webhooks.rotate(id))),
    );
    const webhookListen = webhooks
      .command('listen')
      .description('poll webhook deliveries and optionally forward payloads locally');
    webhookListen.option('--endpoint <id>', 'listen to an existing owned endpoint');
    webhookListen.option('--events <names>', 'temporary endpoint events', webhookEvents);
    webhookListen.option('--forward <url>', 'forward payloads to a localhost URL');
    webhookListen.option('--interval <seconds>', 'poll interval in seconds', pollSeconds, 2);
    webhookListen.action(async () => {
      activeJson = options(webhookListen).json ?? false;
      const local = webhookListen.opts<ListenOptions>();
      if (local.forward) assertLocalForwardUrl(local.forward);
      const controller = dependencies.signal ? undefined : new AbortController();
      const signal = dependencies.signal ?? controller!.signal;
      const onStop = () => controller?.abort();
      // SIGTERM and a closed terminal (SIGHUP) must also delete the endpoint this command created.
      if (controller) STOP_SIGNALS.forEach((name) => process.once(name, onStop));
      let temporaryId: string | undefined;
      try {
        const sdk = await client();
        const endpointId =
          local.endpoint ??
          (
            await sdk.webhooks.create({
              url: TEMPORARY_WEBHOOK_URL,
              events: local.events ?? [...WEBHOOK_EVENTS],
            })
          ).id;
        if (!local.endpoint) temporaryId = endpointId;
        let after: string | undefined;
        while (!signal.aborted) {
          const page = await sdk.webhooks.deliveries(endpointId, { after, limit: 200 });
          for (const delivery of page.deliveries) {
            printDelivery(delivery, activeJson, stdout);
            if (local.forward) {
              await forwardDelivery(local.forward, delivery, fetchImpl, stderr, signal);
              // Every later forward would fail at once on the aborted signal.
              if (signal.aborted) break;
            }
          }
          after = page.nextCursor ?? after;
          if (!signal.aborted) await sleep(local.interval * 1_000, signal);
        }
      } finally {
        if (controller) STOP_SIGNALS.forEach((name) => process.removeListener(name, onStop));
        if (temporaryId) {
          try {
            await (await client()).webhooks.delete(temporaryId);
          } catch (error) {
            stderr(
              `warning: temporary webhook ${temporaryId} could not be deleted; delete it manually (${message(error, mask)})\n`,
            );
          }
        }
      }
    });
  }

  // Trading + execution lifecycle live in their own module: they are the only commands that
  // consult the server venue registry and sign locally, so their gates stay in one place.
  if (registerAll || selectedCommand === 'trade' || selectedCommand === 'exec') {
    registerTrade(context, {
      env,
      home,
      loadTradingEnabled,
      makeSigner: signerFromKey,
      geminiVenue: 'gemini',
      kalshiVenue: 'kalshi',
      novigVenue: 'novig',
    });
  }

  if (registerAll || selectedCommand === 'accounts') registerAccounts(context);
  if (registerAll || selectedCommand === 'funding' || selectedCommand === 'bridge') {
    registerFunding(context);
  }
  if (registerAll || selectedCommand === 'billing') registerBilling(context);
  if (registerAll || selectedCommand === 'feeds') registerFeeds(context);
  if (registerAll || selectedCommand === 'matches') registerMatches(context);
  if (registerAll || selectedCommand === 'sports') registerSports(context);
  if (registerAll || selectedCommand === 'pm-scanner') registerPmScanner(context);
  if (registerAll || selectedCommand === 'sql' || selectedCommand === 'mappings') {
    registerData(context);
  }

  const needsAgentContext =
    registerAll ||
    selectedCommand === 'agents' ||
    selectedCommand === 'agents-live' ||
    selectedCommand === 'agents-v1.3' ||
    selectedCommand === 'agents-v2';
  if (needsAgentContext) {
    const knownSecrets = (): readonly string[] => [...secrets];
    const agentContext = {
      ...context,
      baseUrl,
      key,
      fetch: capture.fetch,
      userAgent: USER_AGENT,
      addSecret,
      knownSecrets,
    };
    if (registerAll || selectedCommand === 'agents') {
      const agents = registerAgents(context, (root) => registerAgentsPortal(root, agentContext));
      registerAgentsLiveCommands(agents, agentContext);
    }
    if (registerAll || selectedCommand === 'agents-live' || selectedCommand === 'agents-v1.3') {
      registerAgentsLive(agentContext, {
        core_execution: 'kalshi',
        delegated_wallet_relay: 'polymarket',
      });
    }
    if (registerAll || selectedCommand === 'agents-v2') {
      registerAgentsV2(agentContext);
    }
  }

  if (registerAll || selectedCommand === 'watch') {
    // The SDK streams only from the hosted service, so with a custom API address `watch` would send
    // that deployment's key to production. Refuse instead.
    const streamClient = async () => {
      if (baseUrl() !== DEFAULT_BASE_URL) {
        throw new UsageError(
          'watch streams only from the hosted API; unset PREDICTEFY_API_URL and omit --base-url',
        );
      }
      return client();
    };
    registerWatch(
      { ...context, client: streamClient },
      { ...(dependencies.signal ? { signal: dependencies.signal } : {}) },
    );
  }

  if (registerAll || selectedCommand === 'doctor') {
    const doctor = program
      .command('doctor')
      .description('check status, authentication, and catalog access');
    doctor.action(async () => {
      noJson(doctor, 'doctor');
      baseUrl(); // A bad address is a usage error, not a failed connectivity check.
      let statusPassed = false;
      try {
        await requestStatus();
        stdout(
          actionExitCode === 1
            ? 'FAIL status reports an unhealthy API\n'
            : 'PASS status reachable\n',
        );
        statusPassed = true;
      } catch (error) {
        stdout(`FAIL status reachable: ${message(error, mask)}\n`);
        stdout('  Hint: check network access and the Predictefy status endpoint.\n');
      }

      if (!statusPassed) {
        stdout('FAIL API key valid \u2014 skipped because status is unreachable\n');
        stdout('  Hint: rerun after status connectivity is restored.\n');
        stdout('FAIL venue catalog probe \u2014 skipped because authentication was not checked\n');
        stdout('  Hint: rerun doctor after the earlier checks pass.\n');
        actionExitCode = 1;
        return;
      }

      if (!(await key())) {
        stdout('FAIL API key valid \u2014 no API key configured\n');
        stdout('  Hint: set PREDICTEFY_API_KEY or run predictefy config init.\n');
        stdout('FAIL venue catalog probe \u2014 skipped because no API key is configured\n');
        stdout('  Hint: configure a key, then rerun doctor.\n');
        actionExitCode = 1;
        return;
      }

      try {
        await (await client()).exchange('polymarket').has();
        stdout('PASS API key valid\n');
      } catch (error) {
        stdout(`FAIL API key valid: ${message(error, mask)}\n`);
        stdout('  Hint: replace revoked or invalid credentials in the environment or config.\n');
        stdout('FAIL venue catalog probe \u2014 skipped because authentication failed\n');
        stdout('  Hint: fix the API key, then rerun doctor.\n');
        actionExitCode = 1;
        return;
      }

      try {
        await (await client()).router.fetchMarkets({ limit: 1 });
        stdout('PASS venue catalog probe\n');
      } catch (error) {
        stdout(`FAIL venue catalog probe: ${message(error, mask)}\n`);
        // Credits cannot fix a plan refusal, whatever HTTP status it arrives with.
        stdout(
          error instanceof PredictefyError && error.code === 'PLAN_REQUIRED'
            ? '  Hint: upgrade your plan with predictefy billing subscribe --plan <id>.\n'
            : '  Hint: check key credits/scopes and catalog service availability.\n',
        );
        actionExitCode = 1;
      }
    });
  }

  if (registerAll || selectedCommand === 'config') {
    const config = program.command('config').description('manage local CLI configuration');
    const configInit = config.command('init').description('write a commented config template');
    configInit.action(async () => {
      noJson(configInit, 'config init');
      const path = configPath(env, home);
      await initConfig(path);
      stdout(`Created ${path}\n`);
    });
    const configShow = config.command('show').description('show config with the API key redacted');
    configShow.action(async () => {
      noJson(configShow, 'config show');
      const source = await showConfig(configPath(env, home));
      stdout(source.endsWith('\n') ? source : `${source}\n`);
    });
  }

  if (registerAll || selectedCommand === 'skill') {
    const skill = program.command('skill').description('install the Predictefy agent skill');
    const skillInstall = skill.command('install').description('write a predictefy-cli SKILL.md');
    skillInstall.option('--claude', 'install for Claude Code');
    skillInstall.option('--agents', 'install in the cross-tool agents directory');
    skillInstall.option('--read-only', 'mark the manifest as read-only');
    skillInstall.option('--dry-run', 'print targets and manifest without writing');
    skillInstall.action(async () => {
      noJson(skillInstall, 'skill install');
      const result = await installSkill(home, skillInstall.opts<SkillInstallOptions>());
      if (result.dryRun) {
        stdout(`Targets:\n${result.targets.map((target) => `- ${target}`).join('\n')}\n\n`);
        stdout(`--- SKILL.md ---\n${result.manifest}`);
        return;
      }
      for (const target of result.targets) stdout(`Installed ${target}\n`);
    });
  }

  try {
    guardOptionValues(program);
    const parseArgv = rewriteAgentsLiveRelayBaseUrl(argv);
    await cellRedactor.run(mask, () => program.parseAsync(parseArgv, { from: 'user' }));
    return actionExitCode;
  } catch (error) {
    if (error instanceof CommanderError) {
      // Commander gives requested help and --version exit code 0, and every usage mistake 1.
      return error.exitCode === 0 ? 0 : 2;
    }
    if (error instanceof UsageError) {
      stderr(`error: ${error.message}\n`);
      return 2;
    }
    if (activeJson) {
      // 2026-10-05: a client-side refusal (CLOSE_BOUNDS_IGNORED, status 0) is thrown after a 200
      // body was read, so the captured page is the unfiltered data the refusal exists to block.
      // The HTTP status decides, not the body shape: a non-2xx JSON body is the server's own
      // error (an API envelope or the execution kill switch's 503) and passes through; every
      // other failure prints the typed error.
      out(serverErrorBody(rawResponse(), mask) ?? redactJson(jsonError(error, mask), mask, true));
      return 1;
    }
    stderr(`error: ${message(error, mask)}\n`);
    return 1;
  }
}

/** The history window and market selector shared by `trades` and `candles`. */
function addWindowOptions(command: Command): void {
  command.option('--market-id <id>', 'market that lists the outcome, when its id is ambiguous');
  command.option('--start <time>', 'window start: ISO timestamp or epoch milliseconds');
  command.option('--end <time>', 'window end: ISO timestamp or epoch milliseconds');
}

// 2026-10-05: List, search, and screen commands share the server's close-window filters.
function addCloseDateOptions(command: Command): void {
  const forms =
    'epoch milliseconds (not seconds), YYYY-MM-DD (UTC midnight), or RFC 3339 with Z or +HH:MM/-HH:MM (colon required)';
  command.option('--close-after <time>', `close date strictly after time (exclusive): ${forms}`);
  command.option('--close-before <time>', `close date strictly before time (exclusive): ${forms}`);
}

/** 2026-10-19 (terminal catalog): The ids contract rejects empty items, so fail closed here
 *  instead of dropping them. A trailing comma and a doubled comma are both invalid. */
function marketIds(value: string): string[] {
  const ids: string[] = [];
  let start = 0;
  for (;;) {
    const comma = value.indexOf(',', start);
    const end = comma === -1 ? value.length : comma;
    const item = value.slice(start, end).trim();
    if (item.length === 0) {
      throw new InvalidArgumentError('expected a comma-separated list with no empty items');
    }
    ids.push(item);
    if (comma === -1) break;
    start = comma + 1;
  }
  return ids;
}

function addMarketOptions(command: Command): void {
  addCloseDateOptions(command);
  // 2026-10-19 (terminal catalog): Mirror the market-only read controls beside the close bounds.
  command.addOption(
    new Option('--undated <mode>', 'exclude (default), include, or only undated markets').choices(
      UNDATED_CHOICES,
    ),
  );
  command.option(
    '--ids <ids>',
    'comma-separated venue-prefixed market ids (max 80); the response keeps the requested order',
    marketIds,
  );
  command.option(
    '--updated-after <time>',
    'row write time strictly after time (exclusive); requires an ISO timestamp',
  );
  command.addOption(new Option('--status <status>').choices(MARKET_STATUS_CHOICES));
  command.addOption(new Option('--sort <sort>').choices(MARKET_SORT_CHOICES));
  addPageOptions(command);
}

function addEventOptions(command: Command): void {
  addCloseDateOptions(command);
  command.addOption(new Option('--status <status>').choices(MARKET_STATUS_CHOICES));
  command.addOption(new Option('--sort <sort>').choices(EVENT_SORT_CHOICES));
  addPageOptions(command);
}

/** Filters shared by the two matched-cluster projections (markets and events). */
function addMatchedClusterOptions(command: Command): void {
  command.option('--query <text>', 'keyword filter over the cluster title');
  command.option('--category <slug>', 'canonical category');
  command.addOption(new Option('--relation <relation>').choices(CLUSTER_RELATION_CHOICES));
  command.option('--min-similarity <n>', 'minimum raw similarity in [0, 1]', unitInterval);
  command.option('--venues <slugs>', 'comma-separated venue allowlist', commaSeparated);
  command.option('--exclude-venues <slugs>', 'comma-separated venue denylist', commaSeparated);
  command.option('--min-venues <n>', 'minimum distinct venues', positiveInteger);
  command.option('--has-discrepancy', 'only clusters with a discrepancy');
  command.addOption(
    new Option('--sort <sort>', 'volume ranks market clusters by stored USD volume').choices(
      CLUSTER_SORT_CHOICES,
    ),
  );
  addPageOptions(command);
}

function addClusterOptions(command: Command): void {
  command.addOption(
    // 2026-10-19 (cluster volume): Commander parses parent options before router subcommands.
    new Option('--sort <sort>', 'volume requires clusters markets').choices(CLUSTER_SORT_CHOICES),
  );
  command.option('--category <slug>', 'canonical category');
  command.option('--has-discrepancy', 'only clusters with a discrepancy');
  addPageOptions(command);
}

// 2026-10-19 (cluster volume): Canonical and event lists cannot apply the market-only USD order.
function assertCanonicalClusterSort(params: Record<string, unknown>): void {
  if (params.sort === 'volume') {
    throw new UsageError('sort=volume requires clusters markets');
  }
}

// 2026-10-05: Allow only registered parent filters so future globals cannot enter queries.
function clusterParams(command: Command): Record<string, unknown> {
  const params: Record<string, unknown> = { ...command.opts() };
  const parentOptions = command.parent?.options;
  if (parentOptions && parentOptions.length > 0) {
    const merged = command.optsWithGlobals();
    for (const option of parentOptions) {
      const key = option.attributeName();
      if (merged[key] !== undefined) params[key] = merged[key];
    }
  }
  return params;
}

// 2026-10-10: Resolve root venue selection before constructing an SDK client.
function applyMatchedClusterVenue(command: Command, params: Record<string, unknown>): void {
  const selected = venue(command);
  if (selected !== 'router') {
    const allowed = Array.isArray(params.venues) ? params.venues : undefined;
    if (allowed?.some((name) => name !== selected)) {
      throw new UsageError('clusters --venue conflicts with --venues; use matching selections');
    }
    params.venues = [selected];
  }
}

function matchedClusterParams(command: Command): Record<string, unknown> {
  const params = clusterParams(command);
  applyMatchedClusterVenue(command, params);
  return params;
}

// 2026-10-10: These endpoints cannot honor a concrete root venue filter.
function noVenueFilter(command: Command, name: string, hint?: string): void {
  if (venue(command) !== 'router') {
    throw new UsageError(`${name} does not support --venue${hint ? `; ${hint}` : ''}`);
  }
}

function options(command: Command): GlobalOptions {
  return command.optsWithGlobals() as GlobalOptions;
}

function venue(command: Command): string {
  return options(command).venue;
}

function noJson(command: Command, name: string): void {
  if (options(command).json) {
    throw new UsageError(`${name} does not have one API envelope; omit --json`);
  }
}

function webhookEvents(value: string): string[] {
  const events = commaSeparated(value);
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    if (!WEBHOOK_EVENTS_SET.has(event)) {
      throw new InvalidArgumentError(`unknown webhook event: ${event}`);
    }
  }
  return events;
}

function printDelivery(
  delivery: WebhookDelivery,
  json: boolean,
  stdout: (text: string) => void,
): void {
  if (json) {
    stdout(`${JSON.stringify(delivery)}\n`);
    return;
  }
  stdout(
    `${delivery.createdAt} ${delivery.event} ${delivery.status} ${delivery.id} ${JSON.stringify(delivery.payload)}\n`,
  );
}

/** The hosted delivery worker's default timeout, so a handler too slow here is too slow there. */
const FORWARD_TIMEOUT_MS = 10_000;

async function forwardDelivery(
  url: string,
  delivery: WebhookDelivery,
  fetchImpl: typeof fetch,
  stderr: (text: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new Error(`no response within ${FORWARD_TIMEOUT_MS / 1_000} seconds`)),
    FORWARD_TIMEOUT_MS,
  );
  let response: Response | undefined;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Predictefy-Event': delivery.event,
      },
      body: JSON.stringify(delivery.payload),
      redirect: 'error',
      signal: AbortSignal.any([signal, deadline.signal]),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    stderr(`warning: forward failed for delivery ${delivery.id}: ${message(error)}\n`);
  } finally {
    clearTimeout(timer);
    await cancelResponseBody(response);
  }
}

async function cancelResponseBody(response: Response | undefined): Promise<void> {
  try {
    if (!response || response.bodyUsed) return;
    const body = response.body;
    if (body && !body.locked && typeof body.cancel === 'function') await body.cancel();
  } catch (error) {
    // A custom stream can throw a rejected promise as the cancellation error.
    try {
      if (types.isPromise(error)) {
        // The intrinsic handles promises from another realm and bypasses their own then getter.
        void Promise.prototype.then.call(error, undefined, () => undefined);
        return;
      }
      const then = (error as PromiseLike<unknown> | null | undefined)?.then;
      if (typeof then === 'function') {
        const ignore = () => undefined;
        void Promise.resolve(then.call(error, ignore, ignore)).catch(ignore);
      }
    } catch {
      // A thenable's getter or method can also throw during cleanup.
    }
  }
}

function assertLocalForwardUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UsageError('--forward must be a valid localhost URL');
  }
  const lowerHost = url.hostname.toLowerCase();
  const host =
    lowerHost.startsWith('[') && lowerHost.endsWith(']') ? lowerHost.slice(1, -1) : lowerHost;
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1')
  ) {
    throw new UsageError('--forward must target localhost, 127.0.0.1, or ::1');
  }
  // fetch refuses such a URL, so every delivery would fail after the listener started.
  if (url.username || url.password) {
    throw new UsageError('--forward must not contain a username or password');
  }
}

function abortableSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

/** One `venues` row: capabilities when the venue answered, else why it did not. */
interface VenueCapabilityRow {
  venue: string;
  /** Absent when the venue did not answer; `status` then says why. */
  has?: ExchangeHas;
  status: 'served' | 'dark' | 'unavailable';
}

/** allSettled returns one result per input, so a missing result is unreachable defence. */
function venueCapabilityRow(
  venue: string,
  result: PromiseSettledResult<ExchangeHas> | undefined,
): VenueCapabilityRow {
  if (result?.status === 'fulfilled') return { venue, has: result.value, status: 'served' };
  // EXCHANGE_NOT_AVAILABLE is the deployment saying "implemented, not served here", so the
  // venue went dark after this CLI was published; anything else is a live failure.
  const reason: unknown = result?.status === 'rejected' ? result.reason : undefined;
  const dark = reason instanceof PredictefyError && reason.code === 'EXCHANGE_NOT_AVAILABLE';
  return { venue, status: dark ? 'dark' : 'unavailable' };
}

function formatVenueCapabilities(rows: readonly VenueCapabilityRow[]): string {
  return formatTable(
    VENUE_CAPABILITY_HEADERS,
    rows.map(({ venue, has, status }) => [
      venue,
      has?.fetchMarkets,
      has?.fetchOrderBook,
      has?.fetchTrades,
      has?.fetchOHLCV,
      has && (has.leaderboard || has.walletProfile || has.smartMoney),
      status,
    ]),
  );
}

/** The key's scopes, plus where to read what `whoami` does not fetch. */
function formatWhoami(value: unknown, apiUrl: string): string {
  const scopes = (value as { scopes?: unknown } | null)?.scopes;
  const listed = Array.isArray(scopes) ? scopes.join(', ') || 'none' : 'unknown';
  return (
    `API key: valid\nScopes: ${listed}\n` +
    `Credits and usage: GET ${apiUrl}/v1/usage\n` +
    'Identity and plan: not exposed by the API\n'
  );
}

function statusError(body: unknown, status: number): string {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const error = (body as { error?: { message?: unknown } }).error;
    if (typeof error?.message === 'string') return error.message;
  }
  return `status request failed (HTTP ${status})`;
}

/** 2026-10-05: The latest response body; `status` is absent only for a bare test-hook string. */
type RawResponse = { body: string; status?: number };

/** 2026-10-05: The captured body when it is JSON of any shape from a non-2xx response. */
function serverErrorBody(
  raw: RawResponse | undefined,
  mask: (text: string) => string,
): string | undefined {
  if (raw === undefined) return undefined;
  if (raw.status !== undefined && raw.status >= 200 && raw.status < 300) return undefined;
  try {
    JSON.parse(raw.body);
    return redactJson(raw.body, mask, true);
  } catch {
    return undefined;
  }
}

function jsonError(error: unknown, mask: (text: string) => string): string {
  const details = errorDetails(error);
  if (error instanceof PredictefyError) {
    return JSON.stringify({
      success: false,
      error: {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        ...(error.exchange === null ? {} : { exchange: error.exchange }),
        ...(details === undefined ? {} : { details }),
      },
    });
  }
  return JSON.stringify({
    success: false,
    error: {
      code: 'CLI_ERROR',
      message: message(error, mask),
      retryable: false,
      ...(details === undefined ? {} : { details }),
    },
  });
}

/** Masks the configured secrets before the pattern rules, so a key such as `pfy_abcdefgh.tail`
 *  is replaced whole instead of leaving `.tail` behind. */
function message(error: unknown, mask: (text: string) => string = (text) => text): string {
  return redactErrorText(mask(error instanceof Error ? error.message : String(error)));
}

function hasDisallowedControl(value: string): boolean {
  const len = value.length;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20) {
      if (code === 0x09 || code === 0x0a) continue;
      if (code === 0x0d && i + 1 < len && value.charCodeAt(i + 1) === 0x0a) continue;
      return true;
    }
    if (code >= 0x7f && code <= 0x9f) return true;
  }
  return false;
}

/** Venue titles and trader names are third-party text. Drop terminal control codes (all but tab and
 *  line endings), so a name cannot clear the screen, rewrite a line, or write to the clipboard. */
function stripControls(value: string): string {
  if (!hasDisallowedControl(value)) return value;
  return value.replace(CONTROL_CHAR_RE, '');
}

function redact(value: string, patterns: readonly RegExp[]): string {
  let result = value;
  for (let i = 0; i < patterns.length; i += 1) {
    result = result.replace(patterns[i]!, '[redacted]');
  }
  return result;
}

function buildSecretPatterns(secrets: ReadonlySet<string>): RegExp[] {
  // Longest first, so a secret that starts another one cannot leave its suffix behind.
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  const compiled: RegExp[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    for (const pattern of secretPatterns(ordered[i]!)) {
      compiled.push(pattern);
    }
  }
  return compiled;
}

/** The forms one secret can legitimately appear in. Matching is case-insensitive and
 *  0x-agnostic because hex normalization is routine: ethers/viem lower-case addresses and
 *  keys, and plenty of libraries strip the 0x before echoing a value back in an error string.
 *  Match short credentials as whole tokens so they do not corrupt unrelated words. */
function secretPatterns(secret: string): RegExp[] {
  const bare = secret.replace(HEX_PREFIX_RE, '');

  // JSON output escapes the newlines of a multi-line PEM key, so match that spelling too.
  const forms = new Set([secret, JSON.stringify(secret).slice(1, -1)]);
  if (bare.length >= 8) forms.add(bare);
  const out: RegExp[] = [];
  for (const form of forms) {
    const literal = escapeRegExp(form);
    out.push(new RegExp(form.length < 8 ? `(?<![a-z0-9_])${literal}(?![a-z0-9_])` : literal, 'gi'));
  }
  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(REGEXP_SPECIAL_RE, '\\$&');
}

function lazy<T>(factory: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => (value ??= factory());
}

/** Keep `agents live relays register --base-url` from being captured by the global API `--base-url`. */
function rewriteAgentsLiveRelayBaseUrl(argv: readonly string[]): readonly string[] {
  let idx = 0;
  while (idx < argv.length) {
    const token = argv[idx];
    if (!token || token === '--') return argv;
    if (token === '--venue' || token === '--base-url') {
      idx += 2;
      continue;
    }
    if (
      token === '--json' ||
      token === '-h' ||
      token === '--help' ||
      token === '-V' ||
      token === '--version' ||
      token.startsWith('--venue=') ||
      token.startsWith('--base-url=')
    ) {
      idx += 1;
      continue;
    }
    break;
  }
  if (
    argv[idx] !== 'agents' ||
    argv[idx + 1] !== 'live' ||
    argv[idx + 2] !== 'relays' ||
    argv[idx + 3] !== 'register'
  ) {
    return argv;
  }
  let needsRewrite = false;
  for (let i = idx + 4; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (token === '--') break;
    if (token === '--base-url' || token.startsWith('--base-url=')) {
      needsRewrite = true;
      break;
    }
  }
  if (!needsRewrite) return argv;
  const out = argv.slice(0, idx + 4);
  for (let i = idx + 4; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (token === '--') {
      out.push(...argv.slice(i));
      break;
    }
    if (token === '--base-url') out.push('--relay-base-url');
    else if (token.startsWith('--base-url='))
      out.push('--relay-base-url=' + token.slice('--base-url='.length));
    else out.push(token);
  }
  return out;
}
