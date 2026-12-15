// `predictefy watch *` — the streaming surface over the hosted WebSocket.
//
// A watch command has no single API envelope, so it rejects --json; `--raw` is its machine
// mode and emits one JSON frame per line (NDJSON), matching `webhooks listen --json`.
// Ctrl-C unsubscribes and closes the socket before the process exits.
import { Option, type Command } from 'commander';
import type {
  ArbitrageUpdate,
  FeedTicker,
  OrderBookUpdate,
  PriceUpdate,
  TradeStatusFilter,
  TradeUpdate,
  WatchStreamOptions,
} from '@predictefy/sdk';
import { requiredVenue, type CommandContext } from './context.js';

export interface WatchDependencies {
  /** Injected by tests; production installs a SIGINT-backed controller instead. */
  signal?: AbortSignal;
}

export function registerWatch(context: CommandContext, deps: WatchDependencies): void {
  const { program, client, stdout, stderr, noJson } = context;
  const watch = program
    .command('watch')
    .description('stream live order books, trades, prices, feed tickers, and arbitrage');

  /** Run one subscription until the signal aborts, then close it cleanly.
   *
   *  Ctrl-C is the ONLY clean ending. A server-side close resolves the socket without the
   *  user asking, so it rethrows and the process exits non-zero instead of pretending the
   *  market simply went quiet; a server error FRAME arrives on a socket that stays open and
   *  is printed to stderr while the stream continues. A missing API key throws out of the
   *  SDK before the socket exists, which surfaces here as the same non-zero failure. */
  const stream = async (
    command: Command,
    open: (
      sdk: Awaited<ReturnType<typeof client>>,
      emit: (frame: unknown) => void,
      options: WatchStreamOptions,
    ) => () => void,
  ): Promise<void> => {
    noJson(command, `watch ${command.name()}`);
    const raw = command.opts<{ raw?: boolean }>().raw ?? false;
    const controller = deps.signal ? undefined : new AbortController();
    const signal = deps.signal ?? controller!.signal;
    const onSigint = () => controller?.abort();
    let onAbort: (() => void) | undefined;
    let close: (() => void) | undefined;
    try {
      if (controller) process.once('SIGINT', onSigint);
      const sdk = await client();
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) return resolve();
        onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
        close = open(sdk, (frame) => stdout(render(frame, raw)), {
          onError: (error) => stderr(`stream error: ${error.code} ${error.message}\n`),
          onClose: (event) => reject(new Error(closedMessage(event))),
        });
      });
    } finally {
      if (controller) process.removeListener('SIGINT', onSigint);
      if (onAbort) signal.removeEventListener('abort', onAbort);
      try {
        close?.();
      } catch {
        /* socket already closing */
      }
    }
  };

  const orderbook = watch
    .command('orderbook <marketId>')
    .description('stream one market order book');
  orderbook.option('--raw', 'emit one JSON frame per line');
  orderbook.action((marketId: string) =>
    stream(orderbook, (sdk, emit, options) =>
      sdk.watchOrderBook(
        { venue: requiredVenue(context, orderbook, 'watch orderbook'), marketId },
        (update: OrderBookUpdate) => emit(update),
        options,
      ),
    ),
  );

  const trades = watch.command('trades <marketId>').description('stream one market trade tape');
  trades.addOption(
    new Option('--status <status>', 'Polymarket trade status filter').choices([
      'confirmed',
      'all',
      'pending',
    ]),
  );
  trades.option('--raw', 'emit one JSON frame per line');
  trades.action((marketId: string) => {
    const local = trades.opts<{ status?: TradeStatusFilter }>();
    return stream(trades, (sdk, emit, options) =>
      sdk.watchTrades(
        {
          venue: requiredVenue(context, trades, 'watch trades'),
          marketId,
          ...(local.status !== undefined ? { status: local.status } : {}),
        },
        (update: TradeUpdate) => emit(update),
        options,
      ),
    );
  });

  const price = watch.command('price <marketId>').description('stream option-price frames');
  price.addOption(
    new Option(
      '--market-address <address>',
      'on-chain market contract address',
    ).makeOptionMandatory(),
  );
  price.option('--raw', 'emit one JSON frame per line');
  price.action((marketId: string) => {
    const local = price.opts<{ marketAddress: string }>();
    return stream(price, (sdk, emit, options) =>
      sdk.watchPrices(
        {
          venue: requiredVenue(context, price, 'watch price'),
          marketId,
          marketAddress: local.marketAddress,
        },
        (update: PriceUpdate) => emit(update),
        options,
      ),
    );
  });

  const feedTicker = watch
    .command('feed-ticker <feed> <symbol>')
    .description('stream a Data Feeds reference ticker');
  feedTicker.option('--raw', 'emit one JSON frame per line');
  feedTicker.action((feed: string, symbol: string) =>
    stream(feedTicker, (sdk, emit, options) =>
      sdk.watchFeedTicker({ feed, symbol }, (ticker: FeedTicker) => emit(ticker), options),
    ),
  );

  // Arbitrage needs a plan entitling the feature, and the entitlement is re-checked while the
  // socket is open. A denial or mid-stream revocation arrives as a PLAN_UPGRADE_REQUIRED error
  // frame on a socket that STAYS OPEN — printing those frames is what keeps that visible
  // instead of looking like a quiet market.
  const arbitrage = watch
    .command('arbitrage')
    .description('stream cross-venue executable arbitrage (requires an entitling plan)');
  arbitrage.option('--raw', 'emit one JSON frame per line');
  arbitrage.action(() =>
    stream(arbitrage, (sdk, emit, options) =>
      sdk.watchArbitrage((update: ArbitrageUpdate) => emit(update), options),
    ),
  );
}

/** Name the close so an operator can tell an entitlement rejection (4003) from a restart. */
function closedMessage(event: { code?: number; reason?: string }): string {
  const reason = event.reason?.trim();
  return (
    `the stream closed before Ctrl-C (code ${event.code ?? 'unknown'}` +
    `${reason ? `: ${reason}` : ''}). Nothing is being received; rerun to resubscribe.`
  );
}

/** Human mode stays one compact line per frame so a terminal tail is readable. */
function render(frame: unknown, raw: boolean): string {
  if (raw) return `${JSON.stringify(frame)}\n`;
  if (typeof frame !== 'object' || frame === null) return `${JSON.stringify(frame)}\n`;
  const value = frame as Record<string, unknown>;
  const book = value.book as { bids?: unknown[]; asks?: unknown[] } | undefined;
  if (book) {
    return `${value.venue} ${value.marketId} ${value.type} bids=${book.bids?.length ?? 0} asks=${book.asks?.length ?? 0}\n`;
  }
  if (value.trade) return renderTrade(value);
  if (value.frame) return `${JSON.stringify(value.frame)}\n`;
  return `${JSON.stringify(frame)}\n`;
}

function renderTrade(value: Record<string, unknown>): string {
  const tags: string[] = [];
  const status = nonEmptyString(value.status);
  if (status) tags.push(`status=${formatTagValue(status)}`);
  const dropReason = nonEmptyString(value.dropReason);
  if (dropReason) tags.push(`dropReason=${formatTagValue(dropReason)}`);
  const blockNumber = nonNegativeSafeInteger(value.blockNumber);
  if (blockNumber !== undefined) tags.push(`blockNumber=${blockNumber}`);
  const provenance = nonEmptyString(value.provenance);
  if (provenance) tags.push(`provenance=${formatTagValue(provenance)}`);
  const seenAt = nonEmptyString(value.seenAt);
  if (seenAt) tags.push(`seenAt=${formatTagValue(seenAt)}`);
  const meta = tags.length > 0 ? ` ${tags.join(' ')}` : '';
  return `${value.venue} ${value.marketId} trade${meta} ${JSON.stringify(value.trade)}\n`;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function nonNegativeSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function formatTagValue(value: string): string {
  return JSON.stringify(value).slice(1, -1) !== value || /\s/.test(value)
    ? JSON.stringify(value)
    : value;
}
