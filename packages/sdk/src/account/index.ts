import { NetworkError, NotSupportedError, PredictefyError, ValidationError } from '../errors.js';
import { HttpClient } from '../http.js';
import type {
  GeminiOrderReadParams,
  GeminiPositionReadParams,
} from '../venue-accounts/gemini-titan.js';
import type { KalshiQueryParams } from '../venue-accounts/types.js';
import { createVenueAccountsClient, type VenueAccountsClient } from '../venue-accounts/index.js';
import {
  normalizeGeminiFills,
  normalizeGeminiOpenOrders,
  normalizeGeminiPositions,
} from './normalize-gemini.js';
import {
  normalizeKalshiBalance,
  normalizeKalshiFills,
  normalizeKalshiOpenOrders,
  normalizeKalshiPositions,
} from './normalize-kalshi.js';
import { normalizeLimitlessFills, normalizeLimitlessPositions } from './normalize-limitless.js';
import {
  normalizePolymarketBalances,
  normalizePolymarketPositions,
} from './normalize-polymarket.js';
import { asRecord, decimalField, stringField } from './normalize-shared.js';
import {
  normalizeSmarketsBalance,
  normalizeSmarketsFills,
  normalizeSmarketsOpenOrders,
} from './normalize-smarkets.js';
import {
  SDK_LOCAL_ACCOUNT_RESOURCE_SUPPORT,
  SDK_OWNER_ACCOUNT_CAPABILITIES,
  SDK_SNAPSHOT_ROUTES,
  sdkOwnerAccountVenue,
  type SdkOwnerAccountVenue,
} from './registry.js';
import type {
  AccountBalanceRow,
  AccountFillRow,
  AccountOpenOrderRow,
  AccountPositionRow,
  AccountProvenance,
  AccountResourceResult,
  AccountSnapshot,
  VenueAccountCapabilities,
} from './types.js';
import {
  reportObservedFills,
  reportOrderState,
  sdkVolumeAmount,
  type SdkVolumeFee,
  type SdkVolumeObservedFill,
  type SdkVolumeOrderStateValue,
} from '../volume-observations.js';
import type { SdkVolumeReporter } from '../volume-reporter.js';

export * from './types.js';

export interface AccountVenueParams {
  venue: string;
}

export interface AccountSnapshotParams extends AccountVenueParams {
  accountId: string;
}

export interface AccountListParams extends AccountSnapshotParams {
  limit?: number;
  cursor?: string;
}

/** Metadata attached to hosted or local account list responses. */
export interface AccountListMeta {
  asOf: string | null;
  provenance: AccountProvenance;
  cached: boolean;
  [extra: string]: unknown;
}

/** One account page. End-of-list is represented by nextCursor=null. */
export interface AccountListResult<T> {
  rows: T[];
  nextCursor: string | null;
  meta: AccountListMeta | undefined;
  /** Complete pre-slice count when the resource is explicitly non-paginated. */
  totalCount?: number;
}

/** Optional SDK volume reporting attached to the account facade. */
export interface AccountVolumeOptions {
  reporter?: SdkVolumeReporter;
  /** Predictefy-issued account alias (`acct_` plus 32 hexadecimal characters). */
  accountAlias?: string;
}

const OWNER_PROVENANCE: AccountProvenance = {
  source: 'venue_api',
  visibility: 'owner',
  derived: false,
};
const OWNER_ACCOUNT_ID = 'owner';

/** Venues whose owner fill rows the facade reports as volume observations. */
type LocalFillVenue = 'limitless' | 'smarkets';

/**
 * Native units the normalized fill rows carry as bare numbers. Limitless portfolio trades are
 * outcome shares priced in USDC; Smarkets quantity is the pot in the account currency (null here:
 * it comes from each row, see smarketsCurrency) and its price is a 0 to 1 probability.
 * 2026-11-09 (volume review finding 5): Gemini is not here. Its rows are order-level running
 * totals, which `reportGeminiOrderStates` sends as state-only references instead of fills.
 */
const LOCAL_FILL_UNITS: Readonly<
  Record<
    LocalFillVenue,
    {
      quantityUnit: string | null;
      quantityAsset: string | null;
      priceUnit: string;
      priceAsset: string | null;
      metricFamily: 'cash' | 'fixed_odds';
    }
  >
> = {
  limitless: {
    quantityUnit: 'share',
    quantityAsset: null,
    priceUnit: 'USDC/share',
    priceAsset: 'USDC',
    metricFamily: 'cash',
  },
  smarkets: {
    quantityUnit: null,
    quantityAsset: null,
    priceUnit: 'probability',
    priceAsset: null,
    metricFamily: 'fixed_odds',
  },
};

/**
 * One encoded path id. A lone surrogate makes encodeURIComponent throw a raw URIError, a missing id
 * would be sent as the text "undefined", and no account id holds a NUL. Dots are never encoded, so
 * "." and ".." would name another route. HttpClient refuses those and blank segments too, but only
 * here does the error say which parameter is wrong.
 */
const NON_NEG_INT_RE = /^(0|[1-9]\d*)$/;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function invalidListResponse(message: string): NetworkError {
  return new NetworkError({ status: 200, code: 'INVALID_RESPONSE', message, retryable: false });
}

function pathId(value: unknown, name: string): string {
  if (typeof value === 'string' && !value.includes('\0')) {
    const trimmed = value.trim();
    if (trimmed.length > 0 && trimmed !== '.' && trimmed !== '..') {
      try {
        return encodeURIComponent(value);
      } catch {
        // Malformed UTF-16 gets the same typed refusal below.
      }
    }
  }
  throw new ValidationError({
    status: 400,
    code: 'INVALID_PATH_SEGMENT',
    message: `${name} must be a well-formed, non-blank string without NUL characters, and not "." or ".."`,
    retryable: false,
  });
}

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const TX_HASH = /^0x[a-fA-F0-9]{64}$/;
const CURRENCY_CODE = /^[A-Z]{3}$/;

/**
 * 2026-11-09 (volume review finding 18): Smarkets amounts are in the account's own currency. Use
 * the currency the activity row names; without one the stake and commission stay unknown, never
 * a guessed GBP.
 */
function smarketsCurrency(row: AccountFillRow): string | null {
  const currency = (row.raw as Record<string, unknown> | null)?.currency;
  return typeof currency === 'string' && CURRENCY_CODE.test(currency) ? currency : null;
}

/** Smarkets commission is in the account currency; every other local fee field is unknown. */
function localFillFees(currency: string | null, row: AccountFillRow): SdkVolumeFee[] {
  if (currency === null || row.fee === null) return [];
  const amount = sdkVolumeAmount(row.fee, currency, currency);
  return amount
    ? [{ componentId: 'venue-fee', category: 'venue_fee', amount, includedIn: null }]
    : [];
}

/** Map one normalized owner fill into the shared fill shape, using venue amounts only. */
function localFillObservation(venue: LocalFillVenue, row: AccountFillRow): SdkVolumeObservedFill {
  const units = LOCAL_FILL_UNITS[venue];
  const smarketsCur = venue === 'smarkets' ? smarketsCurrency(row) : null;
  const quantityUnit = venue === 'smarkets' ? smarketsCur : units.quantityUnit;
  const quantityAsset = venue === 'smarkets' ? smarketsCur : units.quantityAsset;
  return {
    fillId: row.fillId,
    orderId: row.orderId,
    instrumentId: row.marketId,
    outcomeId: row.outcomeId,
    quantity: quantityUnit ? sdkVolumeAmount(row.size, quantityUnit, quantityAsset) : null,
    price: sdkVolumeAmount(row.price, units.priceUnit, units.priceAsset),
    consideration: null,
    fees: localFillFees(smarketsCur, row),
    metricFamily: units.metricFamily,
    stake: null,
    liability: null,
    side: row.side ?? 'unknown',
    role: 'unknown',
    filledAt: row.filledAt,
    // A venue transaction hash is evidence, never an invented fill identity.
    transactionId: row.txHash && TX_HASH.test(row.txHash) ? row.txHash : null,
  };
}

type AccountResource = 'balances' | 'positions' | 'openOrders' | 'fills';
type CountedResource<T> = AccountResourceResult<T[]> & { totalCount: number | null };

/**
 * Unified Account Intelligence facade.
 *
 * Public resources use the hosted API. Configured owner-authenticated venues route
 * directly from this process to the venue: credentials and owner data never transit
 * Predictefy. This local routing decision is the account security boundary in action.
 */
export class AccountClient {
  private readonly accounts: VenueAccountsClient;
  private readonly volumeReporter?: SdkVolumeReporter;
  private readonly volumeAccountAlias?: string;

  constructor(
    private readonly http: HttpClient,
    accounts?: VenueAccountsClient,
    volume: AccountVolumeOptions = {},
  ) {
    // Preserve the original public one-argument constructor for hosted-only consumers.
    this.accounts = accounts ?? createVenueAccountsClient();
    this.volumeReporter = volume.reporter;
    this.volumeAccountAlias = volume.accountAlias;
  }

  private venuePath(venue: string, suffix: string): string {
    return `/v1/accounts/${pathId(venue, 'venue')}${suffix}`;
  }

  private accountPath(params: AccountSnapshotParams, suffix = ''): string {
    return this.venuePath(params.venue, `/${pathId(params.accountId, 'accountId')}${suffix}`);
  }

  private async fetchHostedList<T>(
    params: AccountListParams,
    resource: 'balances' | 'positions' | 'open-orders' | 'fills',
    capabilityResource: AccountResource,
  ): Promise<AccountListResult<T>> {
    return this.withCredentialHint(params.venue, capabilityResource, async () => {
      const env = (await this.http.request<T[], AccountListMeta>(
        'GET',
        this.accountPath(params, `/${resource}`),
        { query: { limit: params.limit, cursor: params.cursor } },
      )) as {
        data: unknown;
        nextCursor?: unknown;
        page?: unknown;
        meta?: unknown;
        totalCount?: unknown;
      };
      if (!Array.isArray(env.data)) {
        throw invalidListResponse('unexpected list response body from API');
      }
      if (env.meta !== undefined && !isPlainRecord(env.meta)) {
        throw invalidListResponse('unexpected list response body from API');
      }
      if (env.page !== undefined && !isPlainRecord(env.page)) {
        throw invalidListResponse('unexpected list response body from API');
      }
      const rawCursor = env.nextCursor ?? (env.page ? env.page.nextCursor : undefined);
      if (rawCursor !== undefined && rawCursor !== null && typeof rawCursor !== 'string') {
        throw invalidListResponse('unexpected nextCursor cursor in API response');
      }
      const result: AccountListResult<T> = {
        rows: env.data as T[],
        nextCursor: rawCursor ?? null,
        meta: env.meta as AccountListMeta | undefined,
      };
      if (validCount(env.totalCount)) result.totalCount = env.totalCount;
      return result;
    });
  }

  private isConfigured(venue: SdkOwnerAccountVenue): boolean {
    if (venue === 'kalshi') return this.accounts.kalshi.isConfigured();
    if (venue === 'polymarket') return this.accounts.polymarket.isConfigured();
    if (venue === 'gemini') return this.accounts.gemini.isConfigured();
    if (venue === 'smarkets') return this.accounts.smarkets.isConfigured();
    if (venue === 'limitless') return this.accounts.limitless.isConfigured();
    if (venue === 'opinion') return this.accounts.opinion.isConfigured();
    if (venue === 'predictfun') return this.accounts.predictfun.isConfigured();
    // These clients do not expose configuration introspection; the special `owner` value opts in.
    return false;
  }

  private routesLocally(
    venue: string,
    resource: AccountResource,
    accountId: string,
  ): SdkOwnerAccountVenue | null {
    const localVenue = sdkOwnerAccountVenue(venue);
    if (!localVenue) return null;
    if (localVenue === 'polymarket' || localVenue === 'limitless') {
      if (SDK_OWNER_ACCOUNT_CAPABILITIES[localVenue][resource].state === 'owner_auth_required') {
        // 2026-10-08 review R4-1: Keep owner sentinels local and unconfigured public reads hosted.
        return this.isConfigured(localVenue) || accountId === OWNER_ACCOUNT_ID ? localVenue : null;
      }
      return accountId === OWNER_ACCOUNT_ID ? localVenue : null;
    }
    const capability = SDK_OWNER_ACCOUNT_CAPABILITIES[localVenue][resource];
    return capability.state === 'owner_auth_required' && this.isConfigured(localVenue)
      ? localVenue
      : null;
  }

  private requireOwnerAccountId(venue: SdkOwnerAccountVenue, accountId: string): void {
    if (accountId === OWNER_ACCOUNT_ID) return;
    throw new ValidationError({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: `${venue} is owner-authenticated: credentials select the account; pass accountId "owner"`,
      retryable: false,
      exchange: venue,
    });
  }

  private async withCredentialHint<T>(
    venue: string,
    resource: AccountResource,
    request: () => Promise<T>,
  ): Promise<T> {
    try {
      return await request();
    } catch (error) {
      const localVenue = sdkOwnerAccountVenue(venue);
      const ownerRequired =
        localVenue !== null &&
        SDK_OWNER_ACCOUNT_CAPABILITIES[localVenue][resource].state === 'owner_auth_required' &&
        SDK_LOCAL_ACCOUNT_RESOURCE_SUPPORT[localVenue][resource];
      if (
        !(error instanceof NotSupportedError) ||
        !ownerRequired ||
        this.isConfigured(localVenue)
      ) {
        throw error;
      }
      throw new NotSupportedError({
        status: error.status,
        code: error.code,
        message: `${error.message}; configure venueCredentials.${localVenue} to enable local owner-authenticated account reads`,
        retryable: error.retryable,
        requestId: error.requestId,
        exchange: error.exchange,
        details: error.details,
      });
    }
  }

  private kalshiParams(params: AccountListParams): KalshiQueryParams {
    return { limit: params.limit, cursor: params.cursor };
  }

  private geminiOffset(cursor: string | undefined): number | undefined {
    if (cursor === undefined) return undefined;
    if (!NON_NEG_INT_RE.test(cursor)) {
      throw new ValidationError({
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'gemini account cursor must be a non-negative integer offset',
        retryable: false,
        exchange: 'gemini',
      });
    }
    const offset = Number(cursor);
    if (Number.isSafeInteger(offset)) return offset;
    throw new ValidationError({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'gemini account cursor exceeds the safe integer range',
      retryable: false,
      exchange: 'gemini',
    });
  }

  private geminiOrderParams(params: AccountListParams): GeminiOrderReadParams {
    return { limit: params.limit, offset: this.geminiOffset(params.cursor) };
  }

  private geminiPositionParams(params: AccountListParams): GeminiPositionReadParams {
    return { limit: params.limit, offset: this.geminiOffset(params.cursor) };
  }

  private nextCursor(raw: Record<string, unknown>): string | null {
    const cursor = stringField(raw, 'cursor');
    if (cursor) return cursor;
    const pagination = asRecord(raw.pagination);
    return pagination ? stringField(pagination, 'next_page') : null;
  }

  private localResult<T>(raw: unknown, rows: T[], totalCount?: number): AccountListResult<T> {
    const record = asRecord(raw);
    const result: AccountListResult<T> = {
      rows,
      nextCursor: record ? this.nextCursor(record) : null,
      meta: { asOf: null, provenance: OWNER_PROVENANCE, cached: false },
    };
    if (totalCount !== undefined) result.totalCount = totalCount;
    return result;
  }

  private geminiLocalResult<T>(
    raw: Record<string, unknown>,
    rows: T[],
    requestedOffset: number,
  ): AccountListResult<T> {
    const pagination = asRecord(raw.pagination);
    const limit = pagination?.limit;
    const offset = pagination?.offset;
    const count = pagination?.count;
    const total = validCount(raw.total) ? raw.total : undefined;
    // Advance by the venue page, even if defensive normalization drops a malformed row.
    const page = raw.positions ?? raw.orders;
    const pageRows = Array.isArray(page) ? page.length : 0;
    const nextOffset = requestedOffset + pageRows;
    const fullPage = offset === requestedOffset && count === pageRows && limit === pageRows;
    const more = total === undefined ? fullPage : nextOffset < total;
    const nextCursor =
      pageRows > 0 &&
      Number.isSafeInteger(nextOffset) &&
      more &&
      (offset === undefined || offset === requestedOffset)
        ? String(nextOffset)
        : null;

    const result: AccountListResult<T> = {
      rows,
      nextCursor,
      meta: { asOf: null, provenance: OWNER_PROVENANCE, cached: false },
    };
    if (total !== undefined) result.totalCount = total;
    return result;
  }

  private localUnsupported(venue: SdkOwnerAccountVenue, resource: AccountResource): never {
    const capability = SDK_OWNER_ACCOUNT_CAPABILITIES[venue][resource];
    throw new NotSupportedError({
      status: 0,
      code: 'NOT_SUPPORTED',
      message: capability.notes ?? `${venue} ${resource} is unavailable through the local client`,
      retryable: false,
      exchange: venue,
    });
  }

  private requireArray(raw: Record<string, unknown>, field: string, venue: string): void {
    if (Array.isArray(raw[field])) return;
    throw new NetworkError({
      status: 0,
      code: 'VENUE_INVALID_RESPONSE',
      message: `${venue} venue response omitted required ${field}`,
      retryable: true,
      exchange: venue,
    });
  }

  private requireRecord(
    raw: Record<string, unknown>,
    field: string,
    venue: string,
  ): Record<string, unknown> {
    const value = asRecord(raw[field]);
    if (value) return value;
    throw new NetworkError({
      status: 0,
      code: 'VENUE_INVALID_RESPONSE',
      message: `${venue} venue response omitted required ${field}`,
      retryable: true,
      exchange: venue,
    });
  }

  private async fetchLocalBalances(
    venue: SdkOwnerAccountVenue,
    params: AccountListParams,
  ): Promise<AccountListResult<AccountBalanceRow>> {
    if (!SDK_LOCAL_ACCOUNT_RESOURCE_SUPPORT[venue].balances) {
      return this.localUnsupported(venue, 'balances');
    }
    if (venue === 'polymarket') {
      const raw = await this.accounts.polymarket.fetchBalance();
      const rows = normalizePolymarketBalances(raw, OWNER_ACCOUNT_ID);
      return this.localResult(raw, rows, rows.length);
    }
    if (venue === 'kalshi') {
      const raw = await this.accounts.kalshi.fetchBalance(this.kalshiParams(params));
      if (typeof raw.balance !== 'number' || !Number.isSafeInteger(raw.balance)) {
        throw new NetworkError({
          status: 0,
          code: 'VENUE_INVALID_RESPONSE',
          message: 'kalshi venue response omitted required integer balance',
          retryable: true,
          exchange: 'kalshi',
        });
      }
      const rows = normalizeKalshiBalance(raw, OWNER_ACCOUNT_ID);
      return this.localResult(raw, rows, rows.length);
    }
    const raw = await this.accounts.smarkets.fetchBalance();
    const account = this.requireRecord(raw, 'account', 'smarkets');
    const validCurrency = stringField(account, 'currency') !== null;
    const validBalance =
      typeof account.balance === 'string' && decimalField(account, 'balance') !== null;
    const validAvailable =
      typeof account.available_balance === 'string' &&
      decimalField(account, 'available_balance') !== null;
    if (!validCurrency || !validBalance || !validAvailable) {
      throw new NetworkError({
        status: 0,
        code: 'VENUE_INVALID_RESPONSE',
        message: 'smarkets venue response omitted required balance fields',
        retryable: true,
        exchange: 'smarkets',
      });
    }
    const rows = normalizeSmarketsBalance(raw, OWNER_ACCOUNT_ID);
    return this.localResult(raw, rows, rows.length);
  }

  private async fetchLocalPositions(
    venue: SdkOwnerAccountVenue,
    params: AccountListParams,
  ): Promise<AccountListResult<AccountPositionRow>> {
    if (!SDK_LOCAL_ACCOUNT_RESOURCE_SUPPORT[venue].positions) {
      return this.localUnsupported(venue, 'positions');
    }
    if (venue === 'polymarket') {
      const raw = await this.accounts.polymarket.fetchPositions();
      return this.localResult(raw, normalizePolymarketPositions(raw, OWNER_ACCOUNT_ID));
    }
    if (venue === 'gemini') {
      const requestParams = this.geminiPositionParams(params);
      const raw = await this.accounts.gemini.fetchPositions(requestParams);
      const record = raw as unknown as Record<string, unknown>;
      this.requireArray(record, 'positions', 'gemini');
      return this.geminiLocalResult(
        record,
        normalizeGeminiPositions(record, OWNER_ACCOUNT_ID),
        requestParams.offset ?? 0,
      );
    }
    if (venue === 'limitless') {
      const raw = await this.accounts.limitless.fetchPositions();
      this.requireArray(raw, 'amm', 'limitless');
      this.requireArray(raw, 'clob', 'limitless');
      if (raw.group !== undefined) this.requireArray(raw, 'group', 'limitless');
      const rows = normalizeLimitlessPositions(raw, OWNER_ACCOUNT_ID);
      return this.localResult(raw, rows, rows.length);
    }
    const raw = await this.accounts.kalshi.fetchPositions(this.kalshiParams(params));
    this.requireArray(raw, 'market_positions', 'kalshi');
    this.requireArray(raw, 'event_positions', 'kalshi');
    return this.localResult(raw, normalizeKalshiPositions(raw, OWNER_ACCOUNT_ID));
  }

  private async fetchLocalOpenOrders(
    venue: SdkOwnerAccountVenue,
    params: AccountListParams,
  ): Promise<AccountListResult<AccountOpenOrderRow>> {
    if (!SDK_LOCAL_ACCOUNT_RESOURCE_SUPPORT[venue].openOrders) {
      return this.localUnsupported(venue, 'openOrders');
    }
    if (venue === 'gemini') {
      const requestParams = this.geminiOrderParams(params);
      const raw = await this.accounts.gemini.fetchOpenOrders(undefined, requestParams);
      const record = raw as unknown as Record<string, unknown>;
      this.requireArray(record, 'orders', 'gemini');
      return this.geminiLocalResult(
        record,
        normalizeGeminiOpenOrders(record, OWNER_ACCOUNT_ID),
        requestParams.offset ?? 0,
      );
    }
    if (venue === 'opinion') {
      const rows = await this.accounts.opinion.fetchOpenOrders();
      return this.localResult(rows, rows, rows.length);
    }
    if (venue === 'polymarket') {
      const rows = await this.accounts.polymarket.fetchOpenOrders({
        address: this.accounts.polymarket.configuredAccountAddress(),
      });
      return this.localResult(rows, rows, rows.length);
    }
    if (venue === 'predictfun') {
      const rows = await this.accounts.predictfun.fetchOpenOrders();
      return this.localResult(rows, rows, rows.length);
    }
    if (venue === 'kalshi') {
      const raw = await this.accounts.kalshi.fetchOpenOrders(this.kalshiParams(params));
      this.requireArray(raw, 'orders', 'kalshi');
      return this.localResult(raw, normalizeKalshiOpenOrders(raw, OWNER_ACCOUNT_ID));
    }
    const raw = await this.accounts.smarkets.fetchOpenOrders({
      limit: params.limit,
      cursor: params.cursor,
    });
    this.requireArray(raw, 'orders', 'smarkets');
    return this.localResult(raw, normalizeSmarketsOpenOrders(raw, OWNER_ACCOUNT_ID));
  }

  private async fetchLocalFills(
    venue: SdkOwnerAccountVenue,
    params: AccountListParams,
  ): Promise<AccountListResult<AccountFillRow>> {
    if (!SDK_LOCAL_ACCOUNT_RESOURCE_SUPPORT[venue].fills) {
      return this.localUnsupported(venue, 'fills');
    }
    if (venue === 'gemini') {
      const requestParams = this.geminiOrderParams(params);
      const raw = await this.accounts.gemini.fetchMyTrades(requestParams);
      const record = raw as unknown as Record<string, unknown>;
      this.requireArray(record, 'orders', 'gemini');
      const rows = normalizeGeminiFills(record, OWNER_ACCOUNT_ID);
      this.reportGeminiOrderStates(rows);
      return this.geminiLocalResult(record, rows, requestParams.offset ?? 0);
    }
    if (venue === 'kalshi') {
      const raw = await this.accounts.kalshi.fetchFills(this.kalshiParams(params));
      this.requireArray(raw, 'fills', 'kalshi');
      // 2026-11-09: the Kalshi venue client already reports portfolio fills; reporting
      // again here would duplicate every fill.
      return this.localResult(raw, normalizeKalshiFills(raw, OWNER_ACCOUNT_ID));
    }
    if (venue === 'limitless') {
      const raw = await this.accounts.limitless.fetchMyTrades();
      if (!Array.isArray(raw)) {
        throw new NetworkError({
          status: 0,
          code: 'VENUE_INVALID_RESPONSE',
          message: 'limitless venue response omitted required trades array',
          retryable: true,
          exchange: 'limitless',
        });
      }
      const rows = normalizeLimitlessFills(raw, OWNER_ACCOUNT_ID);
      this.reportLocalFills('limitless', rows);
      return this.localResult(raw, rows, rows.length);
    }
    const raw = await this.accounts.smarkets.fetchMyTrades({
      limit: params.limit,
      cursor: params.cursor,
    });
    this.requireArray(raw, 'account_activity', 'smarkets');
    const rows = normalizeSmarketsFills(raw, OWNER_ACCOUNT_ID);
    this.reportLocalFills('smarkets', rows);
    return this.localResult(raw, rows);
  }

  /**
   * 2026-11-09 (volume review finding 5): Gemini order history carries one order-level running
   * total per order, with no fill id, fill time or transaction hash. Sent as a fill it would count
   * again on every read (and 5 then 10 filled would count 15), so each order is sent as a
   * state-only reference, which `reportOrderState` sends once per order and state.
   */
  private reportGeminiOrderStates(rows: AccountFillRow[]): void {
    if (!this.volumeReporter || !this.volumeAccountAlias) return;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const order = asRecord(row.raw);
      const rawStatus = order?.status;
      const status = typeof rawStatus === 'string' ? rawStatus.toLowerCase() : '';
      // normalizeGeminiFills keeps only orders with a positive filled quantity.
      const orderState: SdkVolumeOrderStateValue =
        status === 'filled'
          ? 'filled'
          : status === 'cancelled' || status === 'canceled'
            ? 'cancelled'
            : status === 'open' || status === 'active'
              ? 'partially_filled'
              : 'unknown';
      const updatedAt = order?.updatedAt;
      if (typeof updatedAt === 'string') {
        reportOrderState(this.volumeReporter, {
          venueId: 'gemini-titan',
          accountAlias: this.volumeAccountAlias,
          orderId: row.orderId,
          orderState,
          instrumentId: row.marketId,
          outcomeId: row.outcomeId,
          reportedAt: updatedAt,
        });
      } else {
        reportOrderState(this.volumeReporter, {
          venueId: 'gemini-titan',
          accountAlias: this.volumeAccountAlias,
          orderId: row.orderId,
          orderState,
          instrumentId: row.marketId,
          outcomeId: row.outcomeId,
        });
      }
    }
  }

  /** Report owner fills; an absent reporter or alias makes this a no-op. */
  private reportLocalFills(venue: LocalFillVenue, rows: AccountFillRow[]): void {
    if (!this.volumeReporter || !this.volumeAccountAlias || rows.length === 0) return;
    const fills = new Array<SdkVolumeObservedFill>(rows.length);
    for (let i = 0; i < rows.length; i += 1) {
      fills[i] = localFillObservation(venue, rows[i]!);
    }
    reportObservedFills(this.volumeReporter, {
      venueId: venue,
      accountAlias: this.volumeAccountAlias,
      fills,
    });
  }

  private async countedSnapshotResource<T>(
    fetchResource: () => Promise<AccountListResult<T>>,
  ): Promise<CountedResource<T>> {
    // Like the hosted snapshot: one page of a longer list is not the total, so it stays null.
    try {
      const result = await fetchResource();
      return {
        availability: 'available',
        data: result.rows,
        asOf: result.meta?.asOf ?? null,
        provenance: result.meta?.provenance ?? OWNER_PROVENANCE,
        totalCount: result.nextCursor === null ? result.rows.length : null,
      };
    } catch (error) {
      if (error instanceof PredictefyError && error.code === 'VENUE_CREDENTIALS_REQUIRED') {
        return {
          availability: 'owner_auth_required',
          data: null,
          asOf: null,
          provenance: null,
          reason: error.message,
          totalCount: null,
        };
      }
      if (error instanceof NotSupportedError) {
        return {
          availability: 'not_supported',
          data: null,
          asOf: null,
          provenance: null,
          reason: error.message,
          totalCount: null,
        };
      }
      return {
        availability: 'temporarily_unavailable',
        data: null,
        asOf: null,
        provenance: null,
        reason:
          error instanceof PredictefyError ? error.message : 'Local venue account read failed',
        totalCount: null,
      };
    }
  }

  private async fetchLocalSnapshot(
    venue: SdkOwnerAccountVenue,
    params: AccountSnapshotParams,
  ): Promise<AccountSnapshot> {
    const listParams: AccountListParams = params;
    const [balances, positions, openOrders, fills] = await Promise.all([
      this.countedSnapshotResource(() => this.fetchLocalBalances(venue, listParams)),
      this.countedSnapshotResource(() => this.fetchLocalPositions(venue, listParams)),
      this.countedSnapshotResource(() => this.fetchLocalOpenOrders(venue, listParams)),
      this.countedSnapshotResource(() => this.fetchLocalFills(venue, listParams)),
    ]);
    const registry = SDK_OWNER_ACCOUNT_CAPABILITIES[venue];
    return {
      venue,
      accountId: OWNER_ACCOUNT_ID,
      asOf: new Date().toISOString(),
      capabilities: {
        balances: registry.balances.state,
        positions: registry.positions.state,
        openOrders: registry.openOrders.state,
        fills: registry.fills.state,
      },
      balances,
      positions,
      openOrders,
      fills,
    };
  }

  /** GET /v1/accounts/{venue}/capabilities. */
  async fetchCapabilities(params: AccountVenueParams): Promise<VenueAccountCapabilities> {
    return (
      await this.http.request<VenueAccountCapabilities>(
        'GET',
        this.venuePath(params.venue, '/capabilities'),
      )
    ).data;
  }

  /** Hosted public snapshot, or a local owner snapshot when venue credentials are configured. */
  async fetchSnapshot(params: AccountSnapshotParams): Promise<AccountSnapshot> {
    const localVenue = sdkOwnerAccountVenue(params.venue);
    const sentinelRouted =
      localVenue === 'polymarket' || localVenue === 'limitless'
        ? params.accountId === OWNER_ACCOUNT_ID
        : false;
    // 2026-10-09: Configured hosted-public paths require an EVM wallet address.
    if (
      localVenue &&
      (SDK_SNAPSHOT_ROUTES[localVenue] === 'local' || !EVM_ADDRESS_RE.test(params.accountId)) &&
      (sentinelRouted || this.isConfigured(localVenue))
    ) {
      this.requireOwnerAccountId(localVenue, params.accountId);
      return this.fetchLocalSnapshot(localVenue, params);
    }
    return this.withCredentialHint(
      params.venue,
      'balances',
      async () => (await this.http.request<AccountSnapshot>('GET', this.accountPath(params))).data,
    );
  }

  /** Hosted public balances, or venue-direct owner balances when configured. */
  async fetchBalances(params: AccountListParams): Promise<AccountListResult<AccountBalanceRow>> {
    const venue = this.routesLocally(params.venue, 'balances', params.accountId);
    if (venue) this.requireOwnerAccountId(venue, params.accountId);
    return venue
      ? this.fetchLocalBalances(venue, params)
      : this.fetchHostedList(params, 'balances', 'balances');
  }

  /** Hosted public positions, or venue-direct owner positions when supported and configured. */
  async fetchPositions(params: AccountListParams): Promise<AccountListResult<AccountPositionRow>> {
    const venue = this.routesLocally(params.venue, 'positions', params.accountId);
    if (venue) this.requireOwnerAccountId(venue, params.accountId);
    return venue
      ? this.fetchLocalPositions(venue, params)
      : this.fetchHostedList(params, 'positions', 'positions');
  }

  /** Hosted public orders, or venue-direct owner orders when configured. */
  async fetchOpenOrders(
    params: AccountListParams,
  ): Promise<AccountListResult<AccountOpenOrderRow>> {
    const venue = this.routesLocally(params.venue, 'openOrders', params.accountId);
    if (venue) this.requireOwnerAccountId(venue, params.accountId);
    return venue
      ? this.fetchLocalOpenOrders(venue, params)
      : this.fetchHostedList(params, 'open-orders', 'openOrders');
  }

  /** Hosted public fills, or venue-direct owner fills when configured. */
  async fetchFills(params: AccountListParams): Promise<AccountListResult<AccountFillRow>> {
    const venue = this.routesLocally(params.venue, 'fills', params.accountId);
    if (venue) this.requireOwnerAccountId(venue, params.accountId);
    return venue
      ? this.fetchLocalFills(venue, params)
      : this.fetchHostedList(params, 'fills', 'fills');
  }
}
