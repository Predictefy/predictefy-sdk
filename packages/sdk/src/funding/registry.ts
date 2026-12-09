import type { FundingClass, VenueFunding } from './types.js';

/** SDK-local subset needed to build or reject approval transactions without a server call. */
export type FundingRegistryEntry = Pick<
  VenueFunding,
  'fundingClass' | 'chainId' | 'collateral' | 'approval' | 'notes'
>;

const fiat = (notes: string): FundingRegistryEntry => ({
  fundingClass: 'fiat_custodied',
  chainId: null,
  collateral: null,
  approval: null,
  notes,
});

/** Evidence-pinned approval subset duplicated from the server funding registry. */
export const FUNDING_REGISTRY: Readonly<Record<string, FundingRegistryEntry>> = {
  hyperliquid: {
    fundingClass: 'needs_deposit',
    chainId: 42161,
    collateral: {
      symbol: 'USDC',
      address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      decimals: 6,
    },
    approval: null,
    notes:
      'use buildDepositTx for the Bridge2 ERC-20 transfer and buildWithdrawRequest for withdraw3',
  },
  polymarket: {
    fundingClass: 'needs_deposit',
    chainId: 137,
    collateral: {
      symbol: 'pUSD',
      address: '0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB',
      decimals: 6,
    },
    approval: {
      spender: '0xE111180000d2663C0091e4f400237545B87B996B',
      kind: 'erc20_approve',
      note: 'CLOB V2 pUSD path; neg-risk markets use the V2 NegRisk exchange and Neg Risk Adapter spenders',
    },
    notes:
      'approve pUSD to the applicable V2 exchange; buildCollateralWrapTxs can acquire pUSD from USDC.e',
  },
  limitless: {
    fundingClass: 'trade_from_wallet',
    chainId: 8453,
    collateral: {
      symbol: 'USDC',
      address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      decimals: 6,
    },
    approval: {
      spender: '0x05c748E2f4DcDe0ec9Fa8DDc40DE6b867f923fa5',
      kind: 'erc20_approve',
      note: 'per-market venue.exchange remains authoritative',
    },
    notes: 'Base native USDC trades from the user wallet',
  },
  myriad: {
    fundingClass: 'not_applicable',
    chainId: 56,
    collateral: {
      symbol: 'USDT',
      address: '0x55d398326f99059fF775485246999027B3197955',
      decimals: 18,
    },
    approval: null,
    // Corrected 2026-08-17: the "data-only / createOrder emulated" half was stale — the hosted
    // Order Book path was armed 2026-08-15 (build + submit + cancel). The funding claim is
    // unchanged and unverified by that correction.
    notes: 'hosted order-book execution armed 2026-08-15 — no funding path',
  },
  sxbet: {
    fundingClass: 'trade_from_wallet',
    chainId: 4162,
    collateral: {
      symbol: 'USDC',
      address: '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B',
      decimals: 6,
    },
    approval: {
      spender: '0x38aef22152BC8965bf0af7Cf53586e4b0C4E9936',
      kind: 'eip2612_permit',
      note: 'use buildPermitRequest',
    },
    notes:
      'The EIP-2612 approval below is V2 only: V3 (from 2026-08-25) drops it entirely — capital moves into a proxy wallet via SxbetAccountClient.depositToProxy, so this spender and its POST /orders/approve route both die at the cutover. Separately, and in BOTH versions, buildSxOrbitDepositTxs remains an EXPERIMENTAL native-bridge fallback pending a live-verified golden vector',
  },
  predictfun: {
    fundingClass: 'trade_from_wallet',
    chainId: 56,
    collateral: {
      symbol: 'USDT',
      address: '0x55d398326f99059fF775485246999027B3197955',
      decimals: 18,
    },
    approval: {
      spender: '0x8BC070BEdAB741406F4B1Eb65A72bee27894B689',
      kind: 'erc20_approve',
      note: 'market type can select a different spender',
    },
    notes: 'BSC USDT uses market-type-specific exchanges',
  },
  rain: {
    fundingClass: 'trade_from_wallet',
    chainId: 42161,
    collateral: {
      symbol: 'USDT',
      address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
      decimals: 6,
    },
    approval: {
      spender: 'per-market',
      kind: 'erc20_approve',
      note: 'operator-armed market diamond; collateral escrows at order placement',
    },
    notes: 'resolve the operator-armed market diamond per market',
  },
  opinion: {
    fundingClass: 'trade_from_wallet',
    chainId: 56,
    collateral: {
      symbol: 'USDT',
      address: '0x55d398326f99059fF775485246999027B3197955',
      decimals: 18,
    },
    approval: {
      spender: 'market-derived',
      kind: 'erc20_approve',
      note: "resolve from the venue's live quoteToken registry per market — do not hardcode",
    },
    notes: 'resolve CTFExecutionEngine from the live quoteToken registry',
  },
  kalshi: fiat('ACH/wire/debit/crypto inside venue KYC only — crypto terminates in venue custody'),
  gemini: fiat('funded from Gemini exchange custody'),
  smarkets: fiat('GBP card/bank, approved-API gate'),
  polymarket_us: fiat('regulated in-venue rails only'),
};

/** Returns the SDK-local approval subset for a venue. */
export function fundingRegistryEntry(venue: string): FundingRegistryEntry | null {
  return FUNDING_REGISTRY[venue] ?? null;
}

/** Compile-time anchor for the legal funding-class union in this registry. */
export const FUNDING_CLASSES: readonly FundingClass[] = [
  'needs_deposit',
  'trade_from_wallet',
  'fiat_custodied',
  'not_applicable',
];
