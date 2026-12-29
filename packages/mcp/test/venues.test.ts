// venues.test.ts — the venue registry behind list_venues and input validation.
// Exactly the 16 SERVED product venues (no kalshi-demo sandbox, no license-deferred
// metaculus, no 'router' pseudo-venue, no dark venue), each with honest capability notes.
// The 17th implemented venue, smarkets, is DARK 2026-09-02: its row stays in VENUES with
// honest notes but PRODUCT_VENUES must never name it, because production serves 16 venues
// and any smarkets call answers EXCHANGE_NOT_AVAILABLE.
import { describe, it, expect } from '@jest/globals';
import { PRODUCT_VENUES, VENUES, UnknownVenueError, assertVenue } from '../src/venues.js';

const EXPECTED = [
  'gemini',
  'hyperliquid',
  'kalshi',
  'limitless',
  'myriad',
  'novig',
  'opinion',
  'pascal',
  'polymarket',
  'polymarket_us',
  'pred',
  'predictfun',
  'predictstreet',
  'rain',
  'sxbet',
  'xo',
];

describe('venue registry', () => {
  it('lists exactly the 16 served product venues', () => {
    expect([...PRODUCT_VENUES].sort()).toEqual(EXPECTED);
    expect(PRODUCT_VENUES).toHaveLength(16);
  });

  it('never lists the sandbox, the deferred venue, or the router pseudo-venue', () => {
    expect(PRODUCT_VENUES).not.toContain('kalshi-demo');
    expect(PRODUCT_VENUES).not.toContain('metaculus');
    expect(PRODUCT_VENUES).not.toContain('router');
  });

  it('carries non-empty capability notes and an honest book tier for every venue', () => {
    for (const venue of PRODUCT_VENUES) {
      const info = VENUES[venue];
      expect(info.notes.length).toBeGreaterThan(0);
      expect(['real-clob', 'emulated']).toContain(info.book);
      expect(typeof info.publicTrades).toBe('boolean');
    }
    // Spot-check the matrix: emulated books are flagged, real tapes are known.
    expect(VENUES.rain.book).toBe('emulated');
    // Dual model, corrected 2026-08-17: myriad's Order Book markets serve native CLOB depth,
    // so the venue tier is real-clob and the AMM half stays disclosed in the note.
    expect(VENUES.myriad.book).toBe('real-clob');
    expect(VENUES.myriad.notes).toContain('AMM markets an emulated top-of-book');
    expect(VENUES.polymarket.book).toBe('real-clob');
    expect(VENUES.polymarket.publicTrades).toBe(true);
    expect(VENUES.sxbet).toMatchObject({ book: 'real-clob', publicTrades: true });
    expect(VENUES.sxbet.notes).toContain('no server execution');
    expect(VENUES.sxbet.notes).toContain('no venue-official history');
    // gemini left the emulated tier 2026-08-16 when the real keyless book fetch landed.
    expect(VENUES.gemini).toMatchObject({ book: 'real-clob', publicTrades: true });
    // The keyless /trades tape was wired into the reader 2026-08-17, so the tape claim is real.
    expect(VENUES.predictstreet).toMatchObject({ book: 'real-clob', publicTrades: true });
    // Armed 2026-08-12; live-verified build+submit true on /v1/exec/venues 2026-08-16.
    expect(VENUES.predictstreet.notes).toContain('hosted execution enabled');
    // Predict.fun Jan 4, 2027 dual-protocol (LEGACY + PREDICT) contract, auth, approval, and fee truth.
    expect(VENUES.predictfun).toMatchObject({ book: 'real-clob', publicTrades: true });
    expect(VENUES.predictfun.notes).toContain('LEGACY');
    expect(VENUES.predictfun.notes).toContain('PREDICT');
    expect(VENUES.predictfun.notes).toContain('0x00000000009b45227835cf7dFfe6385d4EE937CC');
    expect(VENUES.predictfun.notes).toContain('0x55d398326f99059fF775485246999027B3197955');
    expect(VENUES.predictfun.notes).toContain('0x0000000000De75f7289c96C33009A79015e24fe1');
    expect(VENUES.predictfun.notes).toContain('setApprovalForAll');
    expect(VENUES.predictfun.notes).toContain('x-api-key');
    expect(VENUES.predictfun.notes).toContain('/v1/auth/message');
    expect(VENUES.predictfun.notes).toContain('/v1/auth');
    expect(VENUES.predictfun.notes).toContain('PREDICTEFY_VENUE_CRED_PREDICTFUN_AUTH_TOKEN');
    expect(VENUES.predictfun.notes).toContain('positionId');
    expect(VENUES.predictfun.notes).toContain('feeRateBps');
    expect(VENUES.predictfun.notes).toContain('makerFeeBps');
    expect(VENUES.predictfun.notes).toContain('feeExponent');
    expect(VENUES.predictfun.notes).toContain('sell fees are deducted from USDT proceeds');
    expect(VENUES.predictfun.notes).toContain('no USDT allowance or position approval');
    expect(VENUES.predictfun.notes).not.toContain('sells need none');
  });

  it('excludes the dark venue from the served list while keeping its honest row', () => {
    // smarkets gained a tape 2026-08-17 (the venue keys it by CONTRACT, so the older
    // market-keyed 404s that recorded it as tapeless were a wrong-key result), and went
    // DARK 2026-09-02 — the capability claim stays true, the SERVING claim must not.
    expect(PRODUCT_VENUES).not.toContain('smarkets');
    expect(VENUES.smarkets).toMatchObject({ book: 'real-clob', publicTrades: true, dark: true });
    expect(VENUES.smarkets.notes).toContain('NOT served on this deployment');
    expect(VENUES.smarkets.notes).toContain('EXCHANGE_NOT_AVAILABLE');
    // A served row carries no dark flag at all, so list_venues rows keep their shape.
    for (const venue of PRODUCT_VENUES) expect(VENUES[venue].dark).toBeUndefined();
  });

  it('pins the verified 10-venue public trades tape set (docs/venue-capabilities.md)', () => {
    // Post-#83 truth: R1 added gemini, probable, predictfun after live verification;
    // probable left the set with the 2026-08-05 de-listing; pascal joined 2026-08-06
    // — xo and pred have NO public tape and stay out.
    // smarkets joined 2026-08-17 via GET /v3/contracts/{ids}/recent_trades/ and left the
    // SERVED set 2026-09-02 when it went dark — its row still claims the tape it implements.
    // predictstreet joined 2026-08-17 once its keyless /trades tape was read by the reader.
    const withTape = PRODUCT_VENUES.filter((venue) => VENUES[venue].publicTrades).sort();
    expect(withTape).toEqual([
      'gemini',
      'hyperliquid',
      'kalshi',
      'limitless',
      'myriad',
      'pascal',
      'polymarket',
      'predictfun',
      'predictstreet',
      'sxbet',
    ]);
    expect(VENUES.smarkets.publicTrades).toBe(true);
  });

  it('registers pascal/xo/pred with real books and each venue-specific trading posture', () => {
    // Source: packages/adapter/src/map-{pascal,xo,pred}.ts (depth:true, synthetic:false) and
    // the readers' actual fetchTrades verb (pascal only).
    // CORRECTED 2026-08-17: none of the three is data-only any more, so no note may say so.
    // CORRECTED 2026-08-22: pascal's venue-official history is PROVEN (bounded backfill
    // receipts), so its note must claim it and only xo/pred keep the no-history clause.
    for (const venue of ['pascal', 'xo', 'pred'] as const) {
      expect(VENUES[venue].book).toBe('real-clob');
      expect(VENUES[venue].notes).not.toContain('Data-only phase 1');
      expect(VENUES[venue].notes).not.toContain('no trading route');
    }
    for (const venue of ['xo', 'pred'] as const) {
      expect(VENUES[venue].notes).toContain('no venue-official history');
    }
    expect(VENUES.pascal.notes).toContain('history PROVEN 2026-08-22');
    // pascal armed 2026-08-12 (`PASCAL_TRADE_ENABLED=true`, docs/DEPLOYMENT.md §6.2.100);
    // xo rebuilt and re-enabled 2026-08-18: the builder was rebuilt to the venue's current 13-field
    // order struct against the on-chain-verified exchange, which closed the same-day disarm;
    // pred enabled 2026-08-12 then switched off on 2026-08-13 once the venue refused platform-key
    // submits for caller-owned Safe makers — builds and client signing survive that.
    expect(VENUES.pascal.notes).toContain('Hosted trading route enabled');
    expect(VENUES.xo.notes).toContain('Hosted build, submit and cancel are available');
    expect(VENUES.xo.notes).toContain('build:true, submit:true, cancel:true');
    // The honest half must travel with the enablement claim.
    expect(VENUES.xo.notes).toContain('Hosted submit has not been verified with a live XO order');
    expect(VENUES.pred.notes).toContain('switched off on 2026-08-13');
    expect(VENUES.pred.notes).toContain('builds and client signing stay valid');
    expect(VENUES.pascal.publicTrades).toBe(true);
    expect(VENUES.xo.publicTrades).toBe(false);
    expect(VENUES.pred.publicTrades).toBe(false);
  });
});

describe('assertVenue', () => {
  it('accepts every product venue', () => {
    for (const venue of PRODUCT_VENUES) expect(() => assertVenue(venue)).not.toThrow();
  });

  it('rejects an unknown venue with the FULL valid list in the error', () => {
    expect(() => assertVenue('polymrkt')).toThrow(UnknownVenueError);
    try {
      assertVenue('polymrkt');
      throw new Error('unreachable');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('polymrkt');
      for (const venue of EXPECTED) expect(message).toContain(venue);
    }
  });

  // A dark venue is IMPLEMENTED, so answering "unknown venue" locally would be wrong and would
  // also go stale the day it is served again. It passes validation and the deployment answers
  // EXCHANGE_NOT_AVAILABLE — the authoritative source for what this deployment serves.
  it('accepts a dark venue so the deployment gives the honest reason', () => {
    expect(() => assertVenue('smarkets')).not.toThrow();
  });

  it('rejects the sandbox and deferred venues too', () => {
    expect(() => assertVenue('kalshi-demo')).toThrow(UnknownVenueError);
    expect(() => assertVenue('metaculus')).toThrow(UnknownVenueError);
    expect(() => assertVenue('router')).toThrow(UnknownVenueError);
  });
});
