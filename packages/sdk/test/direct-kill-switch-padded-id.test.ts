// Adversarial boundary tests for the padded-ID kill-switch bypass (#18/#12, audit 2026-12-16T09:34Z):
// a padded, blank, invisible-character, or case-variant ID must never slip past an active halt.
import { describe, expect, it } from '@jest/globals';
import { evaluateKillSwitch } from '../src/direct/kill-switch.js';

const clean = { feedStaleMs: 0, walError: false, leaseQuarantined: false };
const place = { intent: 'place', accountId: 'acct-1', venue: 'venue-a', marketId: 'm1' };
const halt = (scope: string, key: string) => ({
  halts: [{ scope, key, halted: true }],
  breakers: clean,
});
const PADDED = [' venue-a', 'venue-a ', '\tvenue-a', 'venue-a\n', ' venue-a'];
const INVISIBLE = ['​venue-a', 'venue‍-a', '﻿venue-a', 'venue-a\u0000'];

describe('evaluateKillSwitch padded-ID bypass', () => {
  it('blocks the canonical venue under an active venue halt (baseline)', () => {
    expect(evaluateKillSwitch(halt('venue', 'venue-a'), place)).toEqual({
      allow: false,
      code: 'halted_venue',
    });
  });

  it.each([...PADDED, ...INVISIBLE, '', '   '])(
    'rejects request venue %j instead of missing the halt',
    (venue) => {
      const out = evaluateKillSwitch(halt('venue', 'venue-a'), { ...place, venue });
      expect(out).toEqual({ allow: false, code: 'bad_request' });
    },
  );

  it.each([' acct-1', 'acct-1 ', '', '​acct-1'])('rejects request accountId %j', (id) => {
    const out = evaluateKillSwitch(halt('account', 'acct-1'), { ...place, accountId: id });
    expect(out).toEqual({ allow: false, code: 'bad_request' });
  });

  it.each([' m1', 'm1 ', '', '﻿m1'])('rejects request marketId %j', (marketId) => {
    const out = evaluateKillSwitch(halt('market', 'm1'), { ...place, marketId });
    expect(out).toEqual({ allow: false, code: 'bad_request' });
  });

  it.each([
    ['venue', ' venue-a'],
    ['venue', 'venue-a '],
    ['venue', '​venue-a'],
    ['account', 'acct-1 '],
    ['market', ' m1'],
  ])('treats a non-canonical %s halt key %j as corrupt state', (scope, key) => {
    expect(evaluateKillSwitch(halt(scope, key), place)).toEqual({
      allow: false,
      code: 'state_corrupt',
    });
  });

  it('matches halt keys case-insensitively so a case variant cannot dodge a halt', () => {
    expect(evaluateKillSwitch(halt('venue', 'venue-a'), { ...place, venue: 'Venue-A' })).toEqual({
      allow: false,
      code: 'halted_venue',
    });
    expect(evaluateKillSwitch(halt('account', 'ACCT-1'), place).code).toBe('halted_account');
    expect(evaluateKillSwitch(halt('market', 'M1'), place).code).toBe('halted_market');
  });

  it('still allows a different canonical venue when only venue-a is halted', () => {
    expect(evaluateKillSwitch(halt('venue', 'venue-a'), { ...place, venue: 'venue-b' })).toEqual({
      allow: true,
      code: 'ok',
    });
  });

  it.each<[string, unknown]>([
    ['NaN expiresAt', { expiresAt: NaN }],
    ['past expiresAt', { expiresAt: 0 }],
    ['Infinity ttlMs', { ttlMs: Infinity }],
    ['negative ttlMs', { ttlMs: -1 }],
    ['string haltedAt', { haltedAt: 'yesterday' }],
  ])('ignores foreign timestamp/TTL fields on an active halt (%s)', (_name, extra) => {
    // The evaluator has no TTL semantics: only halted=false clears a halt, so a bad or expired
    // timestamp from an upstream producer can never silently release one.
    const state = {
      halts: [{ scope: 'venue', key: 'venue-a', halted: true, ...(extra as object) }],
      breakers: clean,
    };
    expect(evaluateKillSwitch(state, place)).toEqual({ allow: false, code: 'halted_venue' });
  });

  it.each<[string, unknown]>([
    ['non-string venue', { ...place, venue: 7 }],
    ['array venue', { ...place, venue: ['venue-a'] }],
    ['boxed venue', { ...place, venue: { toString: () => 'venue-a' } }],
    ['null marketId', { ...place, marketId: null }],
  ])('rejects bad request types: %s', (_name, request) => {
    expect(evaluateKillSwitch(halt('venue', 'venue-a'), request)).toEqual({
      allow: false,
      code: 'bad_request',
    });
  });
});
