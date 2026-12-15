// Pure kill-switch evaluator. Order placement is allowed only when every input is readable and
// clean; null, corrupt, or unreadable state blocks. Cancel intents are never blocked, so a
// broken switch cannot trap open orders. No I/O, no venue knowledge.

export const DEFAULT_MAX_FEED_STALE_MS = 10_000;

export type HaltScope = 'global' | 'venue' | 'account' | 'market';

export interface HaltEntry {
  scope: HaltScope;
  /** Venue slug, account id, or market id. Absent for the global scope. */
  key?: string;
  halted: boolean;
}

export interface KillSwitchState {
  halts: HaltEntry[];
  /** Local breaker inputs. */
  breakers: { feedStaleMs: number; walError: boolean; leaseQuarantined: boolean };
}

export interface KillSwitchRequest {
  intent: 'place' | 'cancel';
  accountId: string;
  venue: string;
  marketId?: string;
}

export type KillCode =
  | 'cancel_exempt'
  | 'ok'
  | 'bad_request'
  | 'bad_config'
  | 'state_unreadable'
  | 'state_corrupt'
  | 'halted_global'
  | 'halted_venue'
  | 'halted_account'
  | 'halted_market'
  | 'feed_stale'
  | 'wal_error'
  | 'lease_quarantined';

export interface KillDecision {
  allow: boolean;
  code: KillCode;
}

const SCOPES: ReadonlySet<string> = new Set(['global', 'venue', 'account', 'market']);
const block = (code: KillCode): KillDecision => ({ allow: false, code });
const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const nonBlank = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

export function evaluateKillSwitch(
  state: unknown,
  request: unknown,
  opts: { maxFeedStaleMs?: number } = {},
): KillDecision {
  try {
    if (!isObj(request) || !nonBlank(request.accountId) || !nonBlank(request.venue)) {
      return block('bad_request');
    }
    if (request.intent === 'cancel') return { allow: true, code: 'cancel_exempt' };
    if (request.intent !== 'place') return block('bad_request');
    if (request.marketId !== undefined && !nonBlank(request.marketId)) return block('bad_request');

    const maxStale = opts.maxFeedStaleMs ?? DEFAULT_MAX_FEED_STALE_MS;
    if (typeof maxStale !== 'number' || !Number.isFinite(maxStale) || maxStale <= 0) {
      return block('bad_config');
    }
    if (!isObj(state)) return block('state_unreadable');
    const { halts, breakers } = state;
    if (!Array.isArray(halts) || !isObj(breakers)) return block('state_corrupt');
    const { feedStaleMs, walError, leaseQuarantined } = breakers;
    if (
      typeof feedStaleMs !== 'number' ||
      !Number.isFinite(feedStaleMs) ||
      feedStaleMs < 0 ||
      typeof walError !== 'boolean' ||
      typeof leaseQuarantined !== 'boolean'
    ) {
      return block('state_corrupt');
    }

    const targets: Record<string, unknown> = {
      venue: request.venue,
      account: request.accountId,
      market: request.marketId,
    };
    let hit: KillCode | undefined;
    for (let i = 0; i < halts.length; i += 1) {
      const entry: unknown = Object.hasOwn(halts, i) ? halts[i] : undefined;
      if (
        !isObj(entry) ||
        typeof entry.halted !== 'boolean' ||
        typeof entry.scope !== 'string' ||
        !SCOPES.has(entry.scope)
      ) {
        return block('state_corrupt');
      }
      const scope = entry.scope as HaltScope;
      if (scope !== 'global' && !nonBlank(entry.key)) return block('state_corrupt');
      // A market halt cannot be ruled out without a marketId, so it blocks (fail closed).
      const matches =
        scope === 'global' ||
        (scope === 'market' && targets.market === undefined) ||
        entry.key === targets[scope];
      if (entry.halted && matches) hit ??= `halted_${scope}`;
    }
    if (hit) return block(hit);
    if (feedStaleMs > maxStale) return block('feed_stale');
    if (walError) return block('wal_error');
    if (leaseQuarantined) return block('lease_quarantined');
    return { allow: true, code: 'ok' };
  } catch {
    return block('state_corrupt');
  }
}
