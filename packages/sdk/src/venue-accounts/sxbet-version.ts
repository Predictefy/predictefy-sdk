/**
 * The SDK's copy of the SX Bet version switch. `@predictefy/sdk` is a standalone
 * published package with no internal dependencies, so it resolves the same
 * `SXBET_API_VERSION` environment variable independently of `@predictefy/venues`.
 *
 * SX Bet retired its V2 order-book and trading API at 2026-08-26 14:00Z, so the default is
 * `v3`. `SXBET_API_VERSION=v2` is the only way back, and it works only against a V2 sandbox.
 *
 * Source: docs.sx.bet/developers/migrate-to-v3, retrieved 2026-08-28.
 */

export type SxbetApiVersion = 'v2' | 'v3';

export interface SxbetSdkConfig {
  version: SxbetApiVersion;
  paths: {
    metadata: string;
    createOrder: string;
    cancelOrders: string;
    cancelEvent: string;
    cancelAll: string;
    heartbeat: string;
    /** V2 only: V3 disarms by posting timeoutSeconds 0 to the same route. */
    heartbeatCancel: string;
  };
  /** API-key header name; V3 renamed it and rejects the V2 spelling. */
  apiKeyHeader: string;
  /** V3 requires an API key on order placement, where V2 was signature-only. */
  apiKeyRequiredForTrading: boolean;
}

export function sxbetApiVersion(env: NodeJS.ProcessEnv = process.env): SxbetApiVersion {
  return env.SXBET_API_VERSION?.trim().toLowerCase() === 'v2' ? 'v2' : 'v3';
}

export function sxbetSdkConfig(version: SxbetApiVersion = sxbetApiVersion()): SxbetSdkConfig {
  return version === 'v3'
    ? {
        version,
        paths: {
          metadata: '/metadata/obv3',
          createOrder: '/orders-v3',
          cancelOrders: '/orders-v3',
          cancelEvent: '/orders-v3/event',
          cancelAll: '/orders-v3/all',
          heartbeat: '/heartbeat/v3',
          heartbeatCancel: '/heartbeat/v3',
        },
        apiKeyHeader: 'x-sx-api-key',
        apiKeyRequiredForTrading: true,
      }
    : {
        version,
        paths: {
          metadata: '/metadata',
          createOrder: '/orders/new',
          cancelOrders: '/orders/cancel/v2',
          cancelEvent: '/orders/cancel/event',
          cancelAll: '/orders/cancel/all',
          heartbeat: '/user/heartbeat',
          heartbeatCancel: '/user/heartbeat/cancel',
        },
        apiKeyHeader: 'x-api-key',
        apiKeyRequiredForTrading: false,
      };
}
