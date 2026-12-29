import type { AccountResourceKind, VenueAccountCapabilities } from './types.js';

/**
 * SDK-local duplicate for owner-authenticated routing. The SDK has no workspace
 * dependency on @predictefy/venues; keep these entries aligned with its registry.
 */
export const SDK_OWNER_ACCOUNT_CAPABILITIES: Readonly<
  Record<
    'kalshi' | 'gemini' | 'smarkets' | 'polymarket' | 'limitless' | 'opinion' | 'predictfun',
    VenueAccountCapabilities
  >
> = {
  kalshi: {
    balances: {
      state: 'owner_auth_required',
      served: false,
      notes: 'RSA-signed portfolio endpoint; cents units; SDK owner reads stay local.',
    },
    positions: {
      state: 'owner_auth_required',
      served: false,
      notes: 'RSA-signed portfolio endpoint; SDK owner reads stay local.',
    },
    openOrders: {
      state: 'owner_auth_required',
      served: false,
      notes: 'RSA-signed portfolio endpoint; SDK owner reads stay local.',
    },
    fills: {
      state: 'owner_auth_required',
      served: false,
      notes: 'RSA-signed portfolio endpoint; SDK owner reads stay local.',
    },
  },
  gemini: {
    balances: {
      state: 'owner_auth_required',
      served: false,
      notes: 'The official specification pins no Prediction Markets balance or cash endpoint.',
    },
    positions: {
      state: 'owner_auth_required',
      served: false,
      notes: 'Trader-key POST /v1/prediction-markets/positions; SDK owner reads stay local.',
    },
    openOrders: {
      state: 'owner_auth_required',
      served: false,
      notes: 'Trader-key POST /v1/prediction-markets/orders/active; SDK owner reads stay local.',
    },
    fills: {
      state: 'owner_auth_required',
      served: false,
      notes: 'Derived honestly from aggregate filled-order history; SDK owner reads stay local.',
    },
  },
  smarkets: {
    balances: {
      state: 'owner_auth_required',
      served: false,
      notes: 'GET /v3/accounts/ available_balance is spendable.',
    },
    positions: {
      state: 'owner_auth_required',
      served: false,
      notes: 'No positions resource; derive-from-orders is not implemented in P3.',
    },
    openOrders: {
      state: 'owner_auth_required',
      served: false,
      notes: 'Owner-auth GET /v3/orders/.',
    },
    fills: {
      state: 'owner_auth_required',
      served: false,
      notes: 'Owner-auth GET /v3/accounts/activity/ requires approved API-user access.',
    },
  },
  polymarket: {
    balances: {
      state: 'public',
      served: true,
      notes: 'Configured public address selects local /value position-value reads.',
    },
    positions: {
      state: 'public',
      served: true,
      notes: 'Configured public address selects local /positions reads.',
    },
    openOrders: {
      state: 'owner_auth_required',
      served: false,
      notes: 'SDK-local GET /data/orders uses caller-supplied CLOB L2 credentials.',
    },
    fills: {
      state: 'public',
      served: true,
      notes: 'Public fills are hosted; the direct Polymarket client has no fills read verb.',
    },
  },
  limitless: {
    balances: {
      // 2026-10-09: Aligned with the venues registry's public chain path.
      state: 'public',
      served: true,
      notes:
        'Spendable Base USDC by wallet address is hosted on the public chain path; the direct Limitless client does not read it.',
    },
    positions: {
      state: 'public',
      served: true,
      notes: 'Public positions are hosted; scoped HMAC credentials enable local owner positions.',
    },
    openOrders: {
      state: 'owner_auth_required',
      served: false,
      notes:
        'SDK-local scoped HMAC reads are per-market via accounts.limitless.fetchOpenOrders(slug); the neutral facade has no slug parameter.',
    },
    fills: {
      state: 'owner_auth_required',
      served: false,
      notes: 'Scoped HMAC credentials enable local owner portfolio trades.',
    },
  },
  opinion: {
    balances: {
      // 2026-10-09: Aligned with the venues registry's public chain path.
      state: 'public',
      served: true,
      notes:
        'Spendable BSC USDT by wallet address is hosted on the public chain path; the SDK owner path has no balance endpoint.',
    },
    positions: {
      state: 'public',
      served: true,
      notes: 'Public wallet positions stay on the hosted account path.',
    },
    openOrders: {
      state: 'owner_auth_required',
      served: false,
      notes: 'Caller-key GET /order is served venue-direct by the SDK owner path.',
    },
    fills: {
      state: 'public',
      served: true,
      notes: 'Public wallet fills stay on the hosted account path.',
    },
  },
  predictfun: {
    balances: {
      state: 'derived',
      served: false,
      notes: 'The venue documents no balance endpoint; no local derivation is built.',
    },
    positions: {
      state: 'public',
      served: true,
      notes: 'Public-by-address positions stay on the existing hosted account path.',
    },
    openOrders: {
      state: 'owner_auth_required',
      served: false,
      notes:
        'SDK-local GET /v1/orders exchanges the caller API key and EOA signature for a JWT in-process.',
    },
    fills: {
      // 2026-10-09: Aligned with the venues registry's public signer-match path.
      state: 'public',
      served: true,
      notes:
        'Public fills by signer address stay on the hosted account path; the SDK owner path does not read them.',
    },
  },
};

/** Exact venue-direct resources reachable through the unified local account path. */
export const SDK_LOCAL_ACCOUNT_RESOURCE_SUPPORT: Readonly<
  Record<SdkOwnerAccountVenue, Readonly<Record<AccountResourceKind, boolean>>>
> = {
  kalshi: { balances: true, positions: true, openOrders: true, fills: true },
  gemini: { balances: false, positions: true, openOrders: true, fills: true },
  smarkets: { balances: true, positions: false, openOrders: true, fills: true },
  polymarket: { balances: true, positions: true, openOrders: true, fills: false },
  limitless: { balances: false, positions: true, openOrders: false, fills: true },
  opinion: { balances: false, positions: false, openOrders: true, fills: false },
  predictfun: { balances: false, positions: false, openOrders: true, fills: false },
};

export type SdkOwnerAccountVenue = keyof typeof SDK_OWNER_ACCOUNT_CAPABILITIES;

// 2026-10-09: The compiler forces a snapshot route choice when an owner path joins.
export const SDK_SNAPSHOT_ROUTES: Readonly<
  Record<SdkOwnerAccountVenue, 'hosted_public' | 'local'>
> = {
  kalshi: 'local',
  gemini: 'local',
  smarkets: 'local',
  polymarket: 'local',
  limitless: 'local',
  opinion: 'hosted_public',
  predictfun: 'hosted_public',
};

export const predictfunVenueId = 'predictfun' satisfies SdkOwnerAccountVenue;

export function sdkOwnerAccountVenue(venue: string): SdkOwnerAccountVenue | null {
  return venue === 'kalshi' ||
    venue === 'gemini' ||
    venue === 'smarkets' ||
    venue === 'polymarket' ||
    venue === 'limitless' ||
    venue === 'opinion' ||
    venue === predictfunVenueId
    ? venue
    : null;
}

/**
 * True when a sell can open the opposite side, so it locks 1 - price per contract: 1,000 YES sold
 * at $0.01 locks $990. This matches crates/exec-core/src/kalshi_order.rs and the hosted Kalshi lane.
 * Shared by the batch check and the order journal, so both apply one collateral rule. It lives here
 * because scripts/test/venue-spread.test.mjs caps how many source files may name a venue.
 */
export function isKalshi(venue: string): boolean {
  return venue.trim().toLowerCase() === 'kalshi';
}
