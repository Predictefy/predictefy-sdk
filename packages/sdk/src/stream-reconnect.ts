// stream-reconnect.ts: the reconnect loop shared by every watcher except watchArbitrage, which
// owns a snapshot/delta state machine and shares only the close-code and backoff rules below. A
// `stream` service deploy closes every socket, so without this loop a book, trade, price or ticker
// subscriber silently stops receiving data.
import { MAX_TIMER_MS } from './http.js';
import type {
  ArbitrageResyncEvent,
  SdkWebSocket,
  StreamErrorFrame,
  WatchStreamOptions,
} from './types.js';

/** Retry n waits a random time from zero through min(maxBackoffMs, initialBackoffMs * 2 ** (n - 1)). */
export interface StreamReconnectPolicy {
  /** Consecutive replacement sockets before giving up (default 10). A connection that stayed
   *  up for 60s after the server accepted a subscription restores the full budget. */
  maxRetries?: number;
  /** Default 500. */
  initialBackoffMs?: number;
  /** Default 30_000. */
  maxBackoffMs?: number;
}

/** Options for every watcher except watchArbitrage. */
export interface WatchReconnectOptions extends WatchStreamOptions {
  /**
   * Automatic reconnect and resubscribe, ON by default. Pass `false` to turn it off.
   *
   * A caller that passes `onClose` WITHOUT this option keeps reconnecting by itself, as before:
   * callers that open a new watcher from `onClose` would otherwise get two billed sockets per
   * drop. Pass `reconnect: {}` to get both `onClose` and automatic reconnect.
   */
  reconnect?: StreamReconnectPolicy | false;
  /** Runs once per replacement socket, after the server has answered every subscription and
   *  accepted at least one (a refused one goes to `onError`). Updates sent during the gap are not
   *  replayed. */
  onResync?: (event: Extract<ArbitrageResyncEvent, { reason: 'reconnect' }>) => void;
}

/** A live stream socket plus the disposer its watcher's close() must call FIRST. */
export interface StreamHandle {
  ws: SdkWebSocket;
  /** True once close() ran: guards late frames on sockets without removeEventListener. */
  disposed: () => boolean;
  dispose: () => void;
}

type StreamEvent = { data?: unknown } | undefined;

export interface ReconnectingStreamConfig {
  /** The public method name, used in terminal error messages. */
  name: string;
  options: WatchReconnectOptions;
  /** The subscribe frames `open` sends. The server answers each one by name. */
  subscribe: ReadonlyArray<Record<string, unknown>>;
  /** Opens one socket that authenticates and subscribes on 'open'. */
  open: (lifecycle: WatchStreamOptions) => StreamHandle;
  /** Frames sent by a deliberate close(). */
  unsubscribe: ReadonlyArray<Record<string, unknown>>;
  /** Handles a data frame; returns false when the frame is not this watcher's data. */
  onData: (event: StreamEvent) => boolean;
  parseError: (event: StreamEvent) => StreamErrorFrame | null;
}

/** Close codes a new socket cannot fix. 1008 is not here: the server also sends it to a consumer
 *  that fell behind, and tells that consumer to reconnect. The retry budget bounds the rest. */
const FATAL_CLOSE_CODES: Readonly<Record<number, string>> = {
  4001: 'UNAUTHORIZED',
  4002: 'INSUFFICIENT_CREDITS',
  4004: 'CONNECTION_LIMIT',
};
/** Too many failed auth attempts: retry, but only after the server's window. */
const AUTH_RATE_LIMIT_CLOSE_CODE = 4008;
const AUTH_RATE_LIMIT_WAIT_MS = 60_000;

/** The terminal error for a close code a new socket cannot fix, or undefined when a retry can. */
export function fatalCloseError(
  name: string,
  closeCode: number | undefined,
): StreamErrorFrame | undefined {
  const reason = closeCode === undefined ? undefined : FATAL_CLOSE_CODES[closeCode];
  if (reason === undefined) return undefined;
  return {
    type: 'error',
    code: 'STREAM_CLOSED',
    message: `${name} stopped: the server closed it with ${closeCode} (${reason})`,
  };
}

/** Full-jitter wait before retry `attempt` (1-based), never shorter than the auth rate limit. */
export function reconnectDelayMs(
  attempt: number,
  initialBackoffMs: number,
  maxBackoffMs: number,
  closeCode?: number,
): number {
  const cap = Math.min(maxBackoffMs, initialBackoffMs * 2 ** (attempt - 1), MAX_TIMER_MS);
  const floor = closeCode === AUTH_RATE_LIMIT_CLOSE_CODE ? AUTH_RATE_LIMIT_WAIT_MS : 0;
  return Math.max(Math.random() * cap, floor);
}

/** How long a connection must stay healthy before the retry budget resets, so a flapping link
 *  cannot keep buying prepaid connection-minutes. */
const STABLE_CONNECTION_MS = 60_000;
/** A socket that neither opens nor fails within this window is replaced. */
const OPEN_TIMEOUT_MS = 15_000;
/** Runtimes fire 'close' right after 'error'; a custom socket that does not is replaced anyway. */
const ERROR_CLOSE_GRACE_MS = 1_000;

interface Connection {
  handle?: StreamHandle;
  onMessage?: (event?: { data?: unknown }) => void;
  opened: boolean;
  /** When the server first accepted a subscription. An auth reply or a frame this watcher does not
   *  recognize proves nothing, so neither sets it. */
  acceptedAt?: number;
  /** Subscribe frames the server has not answered yet. */
  unanswered: ReadonlyArray<Record<string, unknown>>;
  /** Refusals that named no subject, such as BAD_MESSAGE. Each answers one unknown frame. */
  unnamedRefusals: number;
  /** onResync is still owed for this replacement socket. */
  resyncDue: boolean;
}

function parseObject(data: unknown): Record<string, unknown> | undefined {
  if (typeof data !== 'string') return undefined;
  try {
    const value: unknown = JSON.parse(data);
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** True when a server frame names the subject of this subscribe frame. The server lowercases venue
 *  and feed names, and echoes market ids and symbols unchanged. */
function names(frame: Record<string, unknown>, subscribe: Record<string, unknown>): boolean {
  const lower = (value: unknown): unknown =>
    typeof value === 'string' ? value.toLowerCase() : value;
  return (
    ['venue', 'feed'].every((key) => lower(frame[key]) === lower(subscribe[key])) &&
    // A venue-wide subscription has no market id, but its data frames do.
    ['marketId', 'symbol'].every(
      (key) => subscribe[key] === undefined || frame[key] === subscribe[key],
    )
  );
}

function atLeastZero(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** Open a stream, keep it open across drops, and return its close function. */
export function runReconnectingStream(config: ReconnectingStreamConfig): () => void {
  const { name, options } = config;
  // onClose without a policy: leave reconnecting to the caller, while still reporting fatal codes.
  const callerReconnects = options.reconnect === undefined && options.onClose !== undefined;
  const policy = options.reconnect ?? (callerReconnects ? false : {});
  const maxRetries = policy ? Math.floor(atLeastZero(policy.maxRetries, 10)) : 0;
  const initialBackoffMs = policy ? atLeastZero(policy.initialBackoffMs, 500) : 0;
  const maxBackoffMs = policy ? atLeastZero(policy.maxBackoffMs, 30_000) : 0;

  let stopped = false;
  let retries = 0;
  let current: Connection | undefined;
  // One timer is enough: opening, waiting for 'close' after 'error', and backing off never overlap.
  // It is not unref'd, because a process whose only work is this stream must outlive the backoff.
  let timer: ReturnType<typeof setTimeout> | undefined;

  const startTimer = (ms: number, run: () => void): void => {
    clearTimeout(timer);
    timer = setTimeout(run, ms);
  };

  const release = (connection: Connection): void => {
    const { handle, onMessage } = connection;
    if (!handle) return;
    handle.dispose();
    if (onMessage) handle.ws.removeEventListener?.('message', onMessage);
    try {
      handle.ws.close();
    } catch {
      /* already closed */
    }
  };

  const fail = (error: StreamErrorFrame): void => {
    stopped = true;
    options.onError?.(error);
  };

  const scheduleReconnect = (closeCode?: number): void => {
    if (retries >= maxRetries) {
      fail({
        type: 'error',
        code: 'STREAM_RECONNECT_EXHAUSTED',
        message: `${name} exhausted ${maxRetries} reconnect attempts`,
      });
      return;
    }
    retries += 1;
    startTimer(reconnectDelayMs(retries, initialBackoffMs, maxBackoffMs, closeCode), () => {
      try {
        connect(true);
      } catch {
        // A replacement that cannot be constructed consumes this attempt too.
        current = undefined;
        scheduleReconnect();
      }
    });
  };

  /** Record the server's answer to a subscription, and report the resync once all are answered. */
  const settle = (connection: Connection, event: StreamEvent, isData: boolean): void => {
    const frame = parseObject(event?.data);
    if (!frame) return;
    const refused = frame.type === 'error';
    if (!isData && !refused && frame.type !== 'subscribed') return;
    const unanswered = connection.unanswered.filter((subscribe) => !names(frame, subscribe));
    const matched = unanswered.length < connection.unanswered.length;
    connection.unanswered = unanswered;
    if (matched && !refused) connection.acceptedAt ??= performance.now();
    // A refusal that names any subject answers only that subject: a late error from an accepted
    // venue must not stand in for a venue that is still unanswered.
    const unnamed = ['venue', 'feed', 'marketId', 'symbol'].every(
      (key) => frame[key] === undefined,
    );
    if (refused && unnamed) {
      connection.unnamedRefusals += 1;
    }
    if (
      connection.resyncDue &&
      connection.acceptedAt !== undefined &&
      unanswered.length <= connection.unnamedRefusals
    ) {
      connection.resyncDue = false;
      options.onResync?.({ reason: 'reconnect' });
    }
  };

  const drop = (connection: Connection, event: { code?: number; reason?: string }): void => {
    if (stopped || current !== connection) return;
    current = undefined;
    clearTimeout(timer);
    release(connection);
    const { acceptedAt } = connection;
    if (acceptedAt !== undefined && performance.now() - acceptedAt >= STABLE_CONNECTION_MS) {
      retries = 0;
    }
    options.onClose?.(event);
    // `stopped` can change inside onClose: the caller may close the watcher there.
    if (stopped) return;
    // Reported with `reconnect: false` and `onClose`-only too: otherwise a rejected key looks
    // like a quiet market.
    const fatal = fatalCloseError(name, event.code);
    if (fatal) {
      fail(fatal);
      return;
    }
    if (policy) scheduleReconnect(event.code);
  };

  const connect = (isReconnect: boolean): void => {
    const connection: Connection = {
      opened: false,
      unanswered: config.subscribe,
      unnamedRefusals: 0,
      resyncDue: isReconnect,
    };
    current = connection;
    const handle = config.open({
      onError: (error) => {
        options.onError?.(error);
        if (policy && !stopped && current === connection) {
          startTimer(ERROR_CLOSE_GRACE_MS, () => drop(connection, {}));
        }
      },
      onClose: (event) => drop(connection, event),
    });
    connection.handle = handle;
    if (stopped || current !== connection) {
      release(connection); // it closed while it was being opened
      return;
    }
    if (policy) startTimer(OPEN_TIMEOUT_MS, () => drop(connection, {}));

    connection.onMessage = (event) => {
      if (stopped || current !== connection) return;
      // Data first: books arrive far more often than errors, so they are parsed only once.
      const isData = config.onData(event);
      if (isData) {
        connection.acceptedAt ??= performance.now();
      } else {
        // A NOT_SUPPORTED or PLAN_UPGRADE_REQUIRED frame leaves the socket open and silent, which
        // is otherwise indistinguishable from a quiet market.
        const error = config.parseError(event);
        if (error) options.onError?.(error);
      }
      // The caller may have closed the watcher inside either callback.
      if (stopped || current !== connection || connection.unanswered.length === 0) return;
      settle(connection, event, isData);
    };
    handle.ws.addEventListener('message', connection.onMessage);
    handle.ws.addEventListener('open', () => {
      if (stopped || current !== connection || connection.opened) return;
      connection.opened = true;
      clearTimeout(timer);
    });
  };

  connect(false);

  return () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    const connection = current;
    current = undefined;
    if (!connection?.handle) return;
    connection.handle.dispose();
    for (const frame of config.unsubscribe) {
      try {
        connection.handle.ws.send(JSON.stringify(frame));
      } catch {
        /* socket already closing */
      }
    }
    release(connection);
  };
}
