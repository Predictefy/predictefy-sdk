import {
  LIMITLESS_APPROVAL_CONTRACTS,
  LIMITLESS_KNOWN_SPENDERS,
} from '../venue-accounts/limitless.js';
import { POLYMARKET_APPROVAL_CONTRACTS } from '../venue-accounts/polymarket.js';
import {
  PREDICTFUN_CTF_EXCHANGE,
  PREDICTFUN_KNOWN_EXCHANGES,
  PREDICTFUN_NEG_RISK_CTF_EXCHANGE,
  PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
  PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE,
} from '../venue-accounts/predictfun.js';
import { EXCHANGE as PREDICTFUN_PREDICT_EXCHANGE } from '../venue-accounts/predictfun-protocol.js';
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

/**
 * Caller warning for every finite Polymarket pUSD approval. Duplicated from @predictefy/venues
 * (the SDK has no workspace deps); a parity test pins the text.
 */
export const POLYMARKET_NEX_FINITE_APPROVAL_WARNING =
  'WARNING: Polymarket NEX rejects finite pUSD approvals from 2026-12-29 15:00 UTC. Signing this finite approval overwrites any existing max (uint256.max) pUSD approval this wallet already granted to the same spender. If you trade on Polymarket NEX, skip this finite step when max approval is already set.';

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
      // Same text as the server registry's note; a parity test pins it.
      note: `CLOB V2 pUSD lane; neg_risk markets also need finite pUSD approvals for the NegRisk exchange ${POLYMARKET_APPROVAL_CONTRACTS.negRiskExchange} and the Neg Risk Adapter ${POLYMARKET_APPROVAL_CONTRACTS.negRiskAdapter}; outcome-token approvals are the caller's own step; from 2026-12-29 15:00-16:00 UTC Polymarket NEX requires max pUSD (uint256.max) approval for these same spenders, which Predictefy never builds or sends; whether to grant it is the wallet owner's decision; ERC-20 approve() replaces the allowance, so signing a later finite approval for the same spender overwrites any max approval on-chain and can stop Polymarket NEX trading from that date`,
    },
    notes:
      'approve pUSD to the applicable V2 exchange; buildCollateralWrapTxs can acquire pUSD from USDC.e',
  },
  limitless: {
    fundingClass: 'trade_from_wallet',
    chainId: LIMITLESS_APPROVAL_CONTRACTS.chainId,
    collateral: {
      symbol: 'USDC',
      address: LIMITLESS_APPROVAL_CONTRACTS.usdc,
      decimals: 6,
    },
    approval: {
      spender: LIMITLESS_APPROVAL_CONTRACTS.exchange,
      kind: 'erc20_approve',
      note:
        `NegRisk ${LIMITLESS_APPROVAL_CONTRACTS.negRiskExchange} for neg-risk markets; ` +
        `fee-enabled markets also require USDC approval to venue.feeModule ` +
        `(${LIMITLESS_APPROVAL_CONTRACTS.feeModule} standard, ${LIMITLESS_APPROVAL_CONTRACTS.negRiskFeeModule} NegRisk) ` +
        `for non-postOnly orders; per-market venue.exchange and venue.feeModule remain authoritative`,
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
      spender: '0xfC3dbB46D0703703fC1D1677E7e0BaBF971adcfF',
      kind: 'eip2612_permit',
      // Same text as the server registry's note; a parity test pins it.
      note: 'SX Bet OBv3 on SX Network chain 4162 funds the user SX Bet proxy via an EIP-2612 USDC permit/transfer to transferToProxyExecutorAddress (0xfC3dbB46D0703703fC1D1677E7e0BaBF971adcfF) submitted to POST https://api.sx.bet/user/transfer-to-proxy (do not ERC-20 approve USDC directly to the escrow to fund orders). OBv3 orders sign against domain.verifyingContract / activeAsset.escrowAddress (live 0x890482680C3a0116aBB003B17e7D694D13a6c1eB). Read both addresses and order limits dynamically from GET https://api.sx.bet/metadata/obv3.',
    },
    notes:
      'fund the SX Bet proxy wallet with SxbetAccountClient.depositToProxy, or use buildProxyDepositPermit and submitProxyDeposit with an external signer; buildPermitRequest works only against a V2 sandbox and is refused by default; buildSxOrbitDepositTxs remains an EXPERIMENTAL native-bridge fallback pending a live-verified golden vector',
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
      // The LEGACY standard exchange stays the default, so existing callers keep their spender.
      spender: PREDICTFUN_CTF_EXCHANGE,
      kind: 'erc20_approve',
      note:
        `LEGACY markets use one exchange per market type: standard ${PREDICTFUN_CTF_EXCHANGE}, ` +
        `NegRisk ${PREDICTFUN_NEG_RISK_CTF_EXCHANGE}, YieldBearing ${PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE}, ` +
        `YieldBearing NegRisk ${PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE}. ` +
        `Every PREDICT market uses one Exchange ${PREDICTFUN_PREDICT_EXCHANGE}; markets move to PREDICT in stages from 2027-01-04. ` +
        `Read protocol from the market's category (GET /v1/categories/{slug}) before you approve, because it can change, ` +
        `and pass the matching exchange as marketSpender; omitting it approves the LEGACY standard exchange. ` +
        `A LEGACY allowance does not cover PREDICT. approve() replaces the allowance, ` +
        `so size a PREDICT approval for all open PREDICT buys plus fees; PREDICT sells need no approval`,
    },
    notes:
      'BSC USDT trades from the user wallet; the spender depends on the market protocol (LEGACY or PREDICT) and, for LEGACY, the market type',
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
  // Own keys only, so an inherited name such as "constructor" is an unknown venue.
  return Object.hasOwn(FUNDING_REGISTRY, venue) ? FUNDING_REGISTRY[venue]! : null;
}

/** Funding only: LEGACY order signing keeps its own list without the PREDICT Exchange. */
const PREDICTFUN_SPENDERS: readonly string[] = [
  ...PREDICTFUN_KNOWN_EXCHANGES,
  PREDICTFUN_PREDICT_EXCHANGE,
];

/**
 * The verified spenders a caller may choose in place of a venue's default spender, because the
 * market protocol, market type or fee module picks the contract. Undefined means the venue offers no such choice.
 */
export function selectableSpenders(venue: string): readonly string[] | undefined {
  if (venue === 'predictfun') return PREDICTFUN_SPENDERS;
  if (venue === 'limitless') return LIMITLESS_KNOWN_SPENDERS;
  return undefined;
}

/** Compile-time anchor for the legal funding-class union in this registry. */
export const FUNDING_CLASSES: readonly FundingClass[] = [
  'needs_deposit',
  'trade_from_wallet',
  'fiat_custodied',
  'not_applicable',
];
