// Duplicated from @predictefy/venues account-types (SDK has no workspace deps) — keep in sync;
// the parity test pins drift.

/** Account resources exposed through the venue-neutral account surface. */
export type AccountResourceKind = 'balances' | 'positions' | 'openOrders' | 'fills';

/** How an account resource can be obtained for a venue. */
export type AccountCapabilityState = 'public' | 'owner_auth_required' | 'derived' | 'not_supported';

/** Runtime availability of one resource in one response. */
export type AccountAvailability =
  | 'available'
  | 'owner_auth_required'
  | 'not_supported'
  | 'temporarily_unavailable';

/** What a balance number represents. */
export type AccountBalanceKind =
  | 'cash'
  | 'collateral'
  | 'available_to_trade'
  | 'positions_value'
  | 'perp_margin'
  | 'locked'
  | 'other';

/** Describes the source and visibility of account data. */
export interface AccountProvenance {
  source: 'venue_api' | 'chain' | 'derived';
  visibility: 'public' | 'owner';
  derived: boolean;
}

/** One resource's data and honest runtime availability. */
export interface AccountResourceResult<T> {
  availability: AccountAvailability;
  data: T | null;
  asOf: string | null;
  provenance: AccountProvenance | null;
  reason?: string;
}

/** One venue-reported account balance. */
export interface AccountBalanceRow {
  venue: string;
  accountId: string;
  currency: string;
  kind: AccountBalanceKind;
  total: number | null;
  available: number | null;
  locked: number | null;
  asOf: string | null;
  raw?: unknown;
}

/** One normalized account position without manufactured prices or PnL. */
export interface AccountPositionRow {
  venue: string;
  accountId: string;
  positionId: string | null;
  marketId: string;
  canonicalMarketId: string | null;
  outcomeId: string | null;
  side: 'long' | 'short' | 'yes' | 'no' | null;
  size: number | null;
  avgEntryPrice: number | null;
  markPrice: number | null;
  unrealizedPnl: number | null;
  realizedPnl: number | null;
  status: 'open' | 'resolved' | 'unknown';
  asOf: string | null;
  raw?: unknown;
}

/** One normalized resting order with its venue-native status. */
export interface AccountOpenOrderRow {
  venue: string;
  accountId: string;
  orderId: string;
  marketId: string;
  canonicalMarketId: string | null;
  outcomeId: string | null;
  side: 'buy' | 'sell' | 'back' | 'lay' | null;
  orderType: 'limit' | 'market' | 'other' | null;
  limitPrice: number | null;
  originalSize: number | null;
  filledSize: number | null;
  remainingSize: number | null;
  status: string;
  createdAt: string | null;
  updatedAt: string | null;
  raw?: unknown;
}

/** One normalized account fill with optional on-chain evidence. */
export interface AccountFillRow {
  venue: string;
  accountId: string;
  fillId: string | null;
  orderId: string | null;
  marketId: string;
  canonicalMarketId: string | null;
  outcomeId: string | null;
  side: 'buy' | 'sell' | null;
  price: number | null;
  size: number | null;
  fee: number | null;
  filledAt: string | null;
  txHash: string | null;
  raw?: unknown;
}

/** Bounded snapshot with an independent availability envelope per resource. */
export interface AccountSnapshot {
  venue: string;
  accountId: string;
  asOf: string;
  capabilities: Record<AccountResourceKind, AccountCapabilityState>;
  balances: AccountResourceResult<AccountBalanceRow[]> & { totalCount: number | null };
  positions: AccountResourceResult<AccountPositionRow[]> & { totalCount: number | null };
  openOrders: AccountResourceResult<AccountOpenOrderRow[]> & { totalCount: number | null };
  fills: AccountResourceResult<AccountFillRow[]> & { totalCount: number | null };
}

/** One resource's static hosted capability. */
export interface AccountResourceCapability {
  state: AccountCapabilityState;
  served: boolean;
  /** Served-path provenance override; hosted default is venue_api. */
  provenance?: AccountProvenance;
  notes?: string;
}

/** Complete hosted account-resource capability response for one venue. */
export type VenueAccountCapabilities = Record<AccountResourceKind, AccountResourceCapability>;
