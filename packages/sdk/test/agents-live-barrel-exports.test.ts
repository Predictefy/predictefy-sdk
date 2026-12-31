import { describe, expect, it } from '@jest/globals';
import * as portalModule from '../src/agents-live-portal.js';
import {
  AgentsLiveClient as PortalAgentsLiveClient,
  type HaltLiveRunResult as PortalHaltLiveRunResult,
  type KillLiveRunResult as PortalKillLiveRunResult,
  type LiveBinding as PortalLiveBinding,
  type LiveBindingInput as PortalLiveBindingInput,
  type LiveCancelSummary as PortalLiveCancelSummary,
  type LiveCaps as PortalLiveCaps,
  type LiveCapsPatchBody as PortalLiveCapsPatchBody,
  type LiveConsent as PortalLiveConsent,
  type LiveConsentBody as PortalLiveConsentBody,
  type LiveEligibility as PortalLiveEligibility,
  type LiveLegPolicy as PortalLiveLegPolicy,
  type LiveOrderDetail as PortalLiveOrderDetail,
  type LiveOrderQuery as PortalLiveOrderQuery,
  type LiveReadiness as PortalLiveReadiness,
  type LiveReadinessBody as PortalLiveReadinessBody,
  type LiveReadinessCheckCode as PortalLiveReadinessCheckCode,
  type LiveReconciliationStatus as PortalLiveReconciliationStatus,
  type LiveRelay as PortalLiveRelay,
  type LiveRelayInput as PortalLiveRelayInput,
  type LiveRequestOptions as PortalLiveRequestOptions,
  type LiveRun as PortalLiveRun,
  type LiveRunEnvelope as PortalLiveRunEnvelope,
  type LiveRunOrder as PortalLiveRunOrder,
  type LiveSettings as PortalLiveSettings,
  type LiveStopBody as PortalLiveStopBody,
  type StartLiveRunBody as PortalStartLiveRunBody,
} from '../src/agents-live-portal.js';
import * as sdkRoot from '../src/index.js';
import {
  AgentsClient as RootAgentsClient,
  AgentsLiveClient as RootAgentsLiveClient,
  ValidationError as RootValidationError,
  type HaltLiveRunResult as RootHaltLiveRunResult,
  type KillLiveRunResult as RootKillLiveRunResult,
  type LiveBinding as RootLiveBinding,
  type LiveBindingInput as RootLiveBindingInput,
  type LiveCancelSummary as RootLiveCancelSummary,
  type LiveCaps as RootLiveCaps,
  type LiveCapsPatchBody as RootLiveCapsPatchBody,
  type LiveConsent as RootLiveConsent,
  type LiveConsentBody as RootLiveConsentBody,
  type LiveEligibility as RootLiveEligibility,
  type LiveLegPolicy as RootLiveLegPolicy,
  type LiveOrderDetail as RootLiveOrderDetail,
  type LiveOrderQuery as RootLiveOrderQuery,
  type LiveReadiness as RootLiveReadiness,
  type LiveReadinessBody as RootLiveReadinessBody,
  type LiveReadinessCheckCode as RootLiveReadinessCheckCode,
  type LiveReconciliationStatus as RootLiveReconciliationStatus,
  type LiveRelay as RootLiveRelay,
  type LiveRelayInput as RootLiveRelayInput,
  type LiveRequestOptions as RootLiveRequestOptions,
  type LiveRun as RootLiveRun,
  type LiveRunEnvelope as RootLiveRunEnvelope,
  type LiveRunOrder as RootLiveRunOrder,
  type LiveSettings as RootLiveSettings,
  type LiveStopBody as RootLiveStopBody,
  type StartLiveRunBody as RootStartLiveRunBody,
} from '../src/index.js';
import { fakeFetch, jsonResponse, parseUrl } from './helpers.js';

type AssertEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

type _PortalTypeParity = [
  AssertEqual<RootLiveRequestOptions, PortalLiveRequestOptions>,
  AssertEqual<RootLiveCaps, PortalLiveCaps>,
  AssertEqual<RootLiveCancelSummary, PortalLiveCancelSummary>,
  AssertEqual<RootLiveOrderDetail, PortalLiveOrderDetail>,
  AssertEqual<RootLiveRun, PortalLiveRun>,
  AssertEqual<RootLiveBindingInput, PortalLiveBindingInput>,
  AssertEqual<RootLiveLegPolicy, PortalLiveLegPolicy>,
  AssertEqual<RootLiveCapsPatchBody, PortalLiveCapsPatchBody>,
  AssertEqual<RootLiveSettings, PortalLiveSettings>,
  AssertEqual<RootLiveReadinessBody, PortalLiveReadinessBody>,
  AssertEqual<RootStartLiveRunBody, PortalStartLiveRunBody>,
  AssertEqual<RootLiveStopBody, PortalLiveStopBody>,
  AssertEqual<RootLiveConsentBody, PortalLiveConsentBody>,
  AssertEqual<RootLiveConsent, PortalLiveConsent>,
  AssertEqual<RootLiveEligibility, PortalLiveEligibility>,
  AssertEqual<RootLiveBinding, PortalLiveBinding>,
  AssertEqual<RootLiveRelayInput, PortalLiveRelayInput>,
  AssertEqual<RootLiveRelay, PortalLiveRelay>,
  AssertEqual<RootLiveReadinessCheckCode, PortalLiveReadinessCheckCode>,
  AssertEqual<RootLiveReadiness, PortalLiveReadiness>,
  AssertEqual<RootLiveReconciliationStatus, PortalLiveReconciliationStatus>,
  AssertEqual<RootLiveRunEnvelope, PortalLiveRunEnvelope>,
  AssertEqual<RootHaltLiveRunResult, PortalHaltLiveRunResult>,
  AssertEqual<RootKillLiveRunResult, PortalKillLiveRunResult>,
  AssertEqual<RootLiveRunOrder, PortalLiveRunOrder>,
  AssertEqual<RootLiveOrderQuery, PortalLiveOrderQuery>,
];

type _AllPortalTypesMatch = _PortalTypeParity[number] extends true ? true : never;
const _typeParityWitness: _AllPortalTypesMatch = true;

// The field must stay optional and nullable at the SDK root.
const _termsHashWitness: AssertEqual<
  Pick<RootLiveEligibility, 'currentTermsHash'>,
  { currentTermsHash?: string | null }
> = true;

const EXPECTED_METHODS: readonly string[] = [
  'getEligibility',
  'recordConsent',
  'revokeConsent',
  'getLimits',
  'updateLimits',
  'listBindings',
  'createBinding',
  'getBinding',
  'revokeBinding',
  'listRelays',
  'registerRelay',
  'checkReadiness',
  'startLiveRun',
  'getLiveRun',
  'updateLiveRunCaps',
  'haltLiveRun',
  'killLiveRun',
  'listLiveOrders',
  'getLiveReconciliation',
];

describe('TA1L live execution portal barrel exports', () => {
  it('re-exports every runtime symbol from agents-live-portal identically at the SDK root', () => {
    expect(_typeParityWitness).toBe(true);
    const portalRuntimeKeys = Object.keys(portalModule).sort();
    expect(portalRuntimeKeys).toEqual(['AgentsLiveClient']);

    expect(typeof RootAgentsLiveClient).toBe('function');
    expect(RootAgentsLiveClient).toBe(PortalAgentsLiveClient);
    expect(sdkRoot.AgentsLiveClient).toBe(PortalAgentsLiveClient);

    // TA1 AgentsClient remains exported and distinct from TA1L AgentsLiveClient.
    expect(typeof RootAgentsClient).toBe('function');
    expect(RootAgentsClient).not.toBe(RootAgentsLiveClient);

    for (const key of portalRuntimeKeys) {
      expect(Object.hasOwn(sdkRoot, key)).toBe(true);
      expect(Reflect.get(sdkRoot, key)).toBe(Reflect.get(portalModule, key));
    }
  });

  it('exposes all 19 TA1L live execution methods on the top-level AgentsLiveClient', () => {
    const protoMethods = Object.getOwnPropertyNames(RootAgentsLiveClient.prototype)
      .filter((name) => name !== 'constructor' && name !== 'request')
      .sort();
    expect(protoMethods).toEqual([...EXPECTED_METHODS].sort());
    for (const method of EXPECTED_METHODS) {
      expect(typeof Reflect.get(RootAgentsLiveClient.prototype, method)).toBe('function');
    }
  });

  it('types and returns currentTermsHash as a string, null or omitted via the SDK root', async () => {
    expect(_termsHashWitness).toBe(true);
    const base: RootLiveEligibility = {
      eligible: false,
      planEntitled: true,
      consentActive: false,
      currentTermsVersion: 'v1',
      limitsConfigured: true,
      activeLiveRuns: 0,
      maxLiveRuns: 1,
      verifiedBindings: 1,
      enabledLanes: ['core_execution'],
      reasons: [],
    };
    const cases: RootLiveEligibility[] = [
      { ...base, currentTermsHash: 'ab'.repeat(32) },
      { ...base, currentTermsHash: null },
      base,
    ];
    for (const eligibility of cases) {
      const { fn } = fakeFetch(jsonResponse({ ok: true, data: { eligibility } }));
      const client = new RootAgentsLiveClient({
        baseUrl: 'https://portal.test',
        apiKey: 'testkey',
        fetchFn: fn,
      });
      expect((await client.getEligibility()).eligibility).toStrictEqual(eligibility);
    }
  });

  it('supports end-to-end Portal requests and fail-closed validation via top-level imports', async () => {
    const payload = {
      eligibility: {
        eligible: true,
        planEntitled: true,
        consentActive: true,
        currentTermsVersion: 'v1',
        limitsConfigured: true,
        activeLiveRuns: 0,
        maxLiveRuns: 1,
        verifiedBindings: 1,
        enabledLanes: ['core_execution'],
        reasons: [],
      },
    };
    const { fn, calls } = fakeFetch(jsonResponse({ ok: true, data: payload }));
    const client = new RootAgentsLiveClient({
      baseUrl: 'https://portal.test',
      apiKey: 'testkey',
      fetchFn: fn,
    });

    await expect(client.getEligibility()).resolves.toEqual(payload);
    expect(calls).toHaveLength(1);
    const sent = calls[0];
    expect(sent?.method).toBe('GET');
    expect(parseUrl(sent?.url ?? '').path).toBe('/api/platform/v1/agents/live/eligibility');
    expect(sent?.headers['x-predictefy-agents-contract']).toBe('agents-v1.3');

    await expect(client.getBinding('../escape')).rejects.toBeInstanceOf(RootValidationError);
    await expect(client.revokeConsent({ idempotencyKey: 'bad,key' })).rejects.toMatchObject({
      code: 'INVALID_IDEMPOTENCY_KEY',
    });
    expect(calls).toHaveLength(1);
  });
});
