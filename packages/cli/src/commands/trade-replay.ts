// Checks that a stored execution is the order the user typed. A reused --idempotency-key returns
// the ORIGINAL execution without comparing it to the new request, so `trade sell` with a buy's key
// would otherwise print a sell confirmation for a buy.
import type { ExecBuildOrderParams, ExecDryRunBuild, ExecutionDTO } from '@predictefy/sdk';

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

interface L1Order {
  asset: number;
  isBuy: boolean;
  /** The wire fields `r` (reduce-only) and `t` (order type), unchecked. */
  reduceOnly: unknown;
  type: unknown;
}

/** The single-direction orders of a native L1 artifact, or undefined when any is unreadable. */
function l1Orders(unsigned: unknown): L1Order[] | undefined {
  const orders = record(record(unsigned)?.action)?.orders;
  if (!Array.isArray(orders) || orders.length === 0) return undefined;
  const parsed = Array.from(orders, (entry: unknown) => {
    const order = record(entry);
    return Number.isSafeInteger(order?.a) && typeof order?.b === 'boolean'
      ? { asset: order.a as number, isBuy: order.b, reduceOnly: order.r, type: order.t }
      : undefined;
  });
  return parsed.every((order) => order !== undefined) ? parsed : undefined;
}

/** Whether a stored L1 order carries the typed reduceOnly, tif and trigger. An omitted reduceOnly
 *  is false, an omitted tif is Gtc and an omitted trigger.isMarket is true, as in the builder. */
function sameL1Restrictions(order: L1Order, params: ExecBuildOrderParams): boolean {
  if (order.reduceOnly !== (params.reduceOnly ?? false)) return false;
  const type = record(order.type);
  if (type === undefined || Object.keys(type).length !== 1) return false;
  if (params.trigger === undefined) return record(type.limit)?.tif === (params.tif ?? 'Gtc');
  const typed = record(params.trigger);
  const stored = record(type.trigger);
  if (typed === undefined || stored === undefined || params.tif !== undefined) return false;
  return (
    stored.isMarket === (typed.isMarket ?? true) &&
    stored.tpsl === typed.tpsl &&
    Number(stored.triggerPx) === Number(typed.triggerPx)
  );
}

/** The native L1 signer signs either side, so the side the user confirmed is checked here. */
export function assertL1Side(venue: string, unsigned: unknown, isBuy: boolean): void {
  const orders = l1Orders(unsigned);
  if (orders?.every((order) => order.isBuy === isBuy)) return;
  throw new Error(
    `REFUSED: the stored ${venue} order is not a readable ${isBuy ? 'buy' : 'sell'}, so it does ` +
      'not match --side. Nothing was signed or sent.',
  );
}

/** A nonblank string or finite number as text, or null. */
function text(value: unknown): string | null {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Contract and direction of one order object, or undefined unless it names BOTH. Amounts, salts,
 *  nonces and timestamps are left out because they differ between two builds of one order. */
function fieldIdentity(order: Record<string, unknown> | undefined): string | undefined {
  const marketId = text(order?.marketId);
  const outcomeId = text(order?.outcomeId);
  // Each of these names one contract. A market id alone does not say which outcome trades.
  // Keep tokenId and positionId in distinct slots so a LEGACY order and a migrated PREDICT
  // order never collide even if raw numeric ids overlap.
  const names = [
    order?.tokenId,
    order?.positionId,
    order?.questionId,
    order?.ticker,
    order?.symbol,
  ].map(text);
  if (marketId !== null && outcomeId !== null) names.push(outcomeId);
  // Some venues sign the direction as `intent` 0 or 1. Elsewhere `intent` is the word "order".
  const intent = text(order?.intent);
  const side = text(order?.side) ?? (intent === '0' || intent === '1' ? intent : null);
  if (side === null || names.every((name) => name === null)) return undefined;
  return JSON.stringify([...names, marketId, outcomeId, text(order?.outcome), side]);
}

const PREDICT_TIF = new Set(['GTD', 'IOC', 'FOK']);
const PREDICT_PREVENTION = new Set(['CANCEL_MAKER', 'CANCEL_TAKER', 'CANCEL_BOTH']);

/** PREDICT execution controls that change fill behavior: timeInForce, isPostOnly, and
 *  selfTradePrevention. Returns undefined when controls are missing or malformed so replay
 *  comparison fails closed. */
function predictControls(root: Record<string, unknown>): string | undefined {
  const tif = typeof root.timeInForce === 'string' ? root.timeInForce.trim() : '';
  if (!PREDICT_TIF.has(tif)) return undefined;
  const stp = typeof root.selfTradePrevention === 'string' ? root.selfTradePrevention.trim() : '';
  if (!PREDICT_PREVENTION.has(stp)) return undefined;
  if (tif === 'GTD') {
    if (typeof root.isPostOnly !== 'boolean') return undefined;
    return JSON.stringify([tif, root.isPostOnly, stp]);
  }
  if (root.isPostOnly !== undefined) return undefined;
  return JSON.stringify([tif, null, stp]);
}

/** Root-level controls of a LEGACY order: strategy, isPostOnly and isFillOrKill. They are not part of
 *  the signed struct, but the service relays them and they change how the order fills. The builder
 *  omits a false flag. Returns undefined when one is malformed, so the comparison fails closed. */
function legacyControls(root: Record<string, unknown> | undefined): string | undefined {
  const { strategy, isPostOnly = false, isFillOrKill = false } = root ?? {};
  if (strategy !== undefined && (typeof strategy !== 'string' || !strategy.trim())) {
    return undefined;
  }
  if (typeof isPostOnly !== 'boolean' || typeof isFillOrKill !== 'boolean') return undefined;
  return JSON.stringify([strategy?.trim() ?? null, isPostOnly, isFillOrKill]);
}

interface OrderIdentity {
  key: string;
  predictControls?: string;
  legacyControls?: string;
}

/** Contract and direction of an unsigned order, or undefined when the artifact does not name both.
 *  The signed struct is read first, because it is what the venue executes. For PREDICT orders,
 *  execution controls (timeInForce, isPostOnly, selfTradePrevention) are also validated. Any other
 *  order carries its strategy, isPostOnly and isFillOrKill controls. */
function orderIdentity(unsigned: unknown): OrderIdentity | undefined {
  const root = record(unsigned);
  const rawProtocol = root?.protocol;
  if (rawProtocol !== undefined && (typeof rawProtocol !== 'string' || !rawProtocol.trim())) {
    return undefined;
  }
  const protocol = typeof rawProtocol === 'string' ? rawProtocol.trim() : null;
  const predict = protocol === 'PREDICT';
  const controls = predict ? root && predictControls(root) : legacyControls(root);
  if (controls === undefined) return undefined;
  const message = record(root?.message);
  const request = record(root?.request);
  // A deposit-wallet envelope nests the order inside `message.contents`.
  const places = [
    message?.contents,
    message,
    root?.order,
    root?.body,
    request?.body,
    request,
    root,
  ];
  for (const place of places) {
    const identity = fieldIdentity(record(place));
    if (identity !== undefined) {
      return {
        key: protocol === null ? identity : JSON.stringify([protocol, identity]),
        ...(predict ? { predictControls: controls } : { legacyControls: controls }),
      };
    }
  }
  return undefined;
}

/** Refuse a dry run that a stored order could not be compared with, BEFORE any order is stored. */
export function assertComparablePreview(preview: ExecDryRunBuild): void {
  if (orderIdentity(preview.unsigned) !== undefined) return;
  throw new Error(
    `REFUSED: --idempotency-key cannot be checked on ${preview.venue}, because its order does not ` +
      'name both a contract and a side. Omit --idempotency-key.',
  );
}

/**
 * Refuse a stored execution that is not the order the user typed: another venue, end user, side,
 * market or outcome, native L1 order restrictions, PREDICT order controls (isPostOnly,
 * timeInForce, selfTradePrevention), or LEGACY ones (strategy, isPostOnly, isFillOrKill). Price and
 * size are not compared, because a reused key returns the earlier order by design.
 *
 * `preview` is the service's own dry-run artifact for the typed order. Market ids have aliases that
 * only the service resolves, so the two artifacts are compared instead of the typed id. An
 * execution that cannot be compared is refused, whatever its status.
 *
 * `l1Asset` is the contract number of the typed order on a venue with native L1 orders. The caller
 * works it out, and those orders are checked against it instead of a preview.
 */
export function assertReplayMatches(
  stored: ExecutionDTO,
  params: ExecBuildOrderParams,
  preview: ExecDryRunBuild | undefined,
  l1Asset: number | undefined,
): void {
  const { venue, isBuy } = params;
  const refuse = (reason: string): never => {
    throw new Error(
      `REFUSED: this --idempotency-key belongs to execution ${stored.executionId}, ${reason}. ` +
        'Use a new key for a new order. Nothing was signed or sent.',
    );
  };
  if (stored.venue !== venue) refuse(`which is for ${stored.venue}, not ${venue}`);
  if (stored.intent !== 'order') refuse(`which is a ${stored.intent}, not an order`);
  // The service looks a key up per account, so customers who share one account share its keys.
  if ((stored.endUserRef ?? null) !== (params.endUserRef ?? null)) {
    refuse('whose endUserRef is not the one you typed');
  }
  const side = isBuy ? 'buy' : 'sell';
  const recorded = (stored as { side?: unknown }).side;
  if ((recorded === 'buy' || recorded === 'sell') && recorded !== side) {
    refuse(`which is a ${recorded}, not a ${side}`);
  }

  if (l1Asset !== undefined) {
    const orders = l1Orders(stored.unsigned);
    if (orders?.length !== 1) return refuse('whose order could not be read');
    if (orders[0]!.isBuy !== isBuy) refuse(`which is not a ${side}`);
    if (orders[0]!.asset !== l1Asset) refuse('which is for a different market or outcome');
    if (!sameL1Restrictions(orders[0]!, params)) {
      refuse('which has a different reduceOnly, tif or trigger');
    }
    return;
  }

  const actual = orderIdentity(stored.unsigned);
  const expected = preview && orderIdentity(preview.unsigned);
  if (actual === undefined || expected === undefined) {
    refuse('which could not be compared with the order you typed');
  }
  if (actual!.key !== expected!.key) refuse('which is for a different side, market or outcome');
  if (actual!.predictControls !== expected!.predictControls) {
    refuse('which has different isPostOnly, timeInForce or selfTradePrevention');
  }
  if (actual!.legacyControls !== expected!.legacyControls) {
    refuse('which has a different strategy, isPostOnly or isFillOrKill');
  }
  if (actual!.predictControls !== undefined) {
    const storedRoot = record(stored.unsigned);
    const typed = params as Record<string, unknown>;
    if (
      (typed.isPostOnly !== undefined && storedRoot?.isPostOnly !== typed.isPostOnly) ||
      (typed.selfTradePrevention !== undefined &&
        storedRoot?.selfTradePrevention !== typed.selfTradePrevention)
    ) {
      refuse('which has different isPostOnly, timeInForce or selfTradePrevention');
    }
  }
}
