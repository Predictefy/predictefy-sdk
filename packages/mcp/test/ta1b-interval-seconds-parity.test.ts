// TA1B Check 7: the MCP series target accepts the same `intervalSeconds` values as the live
// /v1/agents/validate route and the published OpenAPI contract: a whole number from 60 to 2678400.
import { describe, expect, it } from '@jest/globals';
import {
  MAX_SERIES_INTERVAL_SECONDS,
  MIN_SERIES_INTERVAL_SECONDS,
  seriesTargetSchema,
  validateAgentTarget,
  validateDefinitionTargets,
  validateSeriesTarget,
  verifyReviewedProposalForApply,
} from '../src/agents-ta1b.js';

const MESSAGE = 'intervalSeconds must be a whole number from 60 to 2678400.';
const ACCEPTED = [60, 300, 2_678_400];
const REJECTED = [
  ...[-60, 0, 1, 59, 2_678_401, 31_536_000],
  ...[60.5, NaN, Infinity, -Infinity, Number.MAX_VALUE, '300', null, undefined, [300]],
];
const PROPOSAL_ID = '6b1f0c52-8d0e-4c57-9a2b-3f7d5e1c9a11';

const target = (intervalSeconds: unknown) => ({
  kind: 'series',
  venue: 'example_venue',
  seriesId: 'btc-5m-up-down',
  intervalSeconds,
  outcomeRole: 'up',
});
/** Checks a stored new-agent proposal that has one series target, as the apply tool does. */
const verifyProposal = (intervalSeconds: unknown) =>
  verifyReviewedProposalForApply(
    {
      proposal: {
        id: PROPOSAL_ID,
        strategyId: null,
        baseRevision: null,
        baseDefinitionHash: null,
        newAgent: {},
        after: { targets: [target(intervalSeconds)] },
      },
    },
    { proposalId: PROPOSAL_ID, expectedParentRevision: null, baseDefinitionHash: null },
  );

describe('MCP series intervalSeconds bounds', () => {
  it('uses the published limits', () => {
    expect([MIN_SERIES_INTERVAL_SECONDS, MAX_SERIES_INTERVAL_SECONDS]).toEqual([60, 2_678_400]);
  });

  it.each(ACCEPTED)('accepts %p', (intervalSeconds) => {
    const value = target(intervalSeconds);
    expect(seriesTargetSchema.safeParse(value).success).toBe(true);
    expect(validateSeriesTarget(value)).toEqual({ ok: true, value });
    expect(validateAgentTarget(value)).toEqual({ ok: true, value });
    expect(validateDefinitionTargets({ targets: [value] })).toEqual({ ok: true, value: [value] });
    expect(verifyProposal(intervalSeconds)).toEqual({ ok: true });
  });

  it.each(REJECTED.map((value) => [value]))('rejects %p with the live message', (value) => {
    const bad = target(value);
    expect(seriesTargetSchema.safeParse(bad).success).toBe(false);
    expect(validateSeriesTarget(bad)).toEqual({ ok: false, error: MESSAGE });
    expect(validateAgentTarget(bad)).toEqual({ ok: false, error: MESSAGE });
    expect(validateDefinitionTargets({ targets: [bad] })).toEqual({
      ok: false,
      error: `targets[0]: ${MESSAGE}`,
    });
    expect(verifyProposal(value)).toEqual({
      ok: false,
      error: `Invalid proposal target: targets[0]: ${MESSAGE}`,
    });
  });
});
