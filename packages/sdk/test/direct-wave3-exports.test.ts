import { describe, expect, it } from '@jest/globals';
import * as sdkRoot from '../src/index.js';
import * as venueAccounts from '../src/venue-accounts/index.js';
import {
  HyperliquidDirectAdapter as RootHyperliquidDirectAdapter,
  LimitlessDirectAdapter as RootLimitlessDirectAdapter,
  OpinionDirectAdapter as RootOpinionDirectAdapter,
  PredictfunDirectAdapter as RootPredictfunDirectAdapter,
  SxbetDirectAdapter as RootSxbetDirectAdapter,
  type HyperliquidChain as RootHyperliquidChain,
  type HyperliquidDirectAdapterOptions as RootHyperliquidDirectAdapterOptions,
  type HyperliquidDirectTif as RootHyperliquidDirectTif,
  type HyperliquidNativeSignOutput as RootHyperliquidNativeSignOutput,
  type HyperliquidNativeSigner as RootHyperliquidNativeSigner,
  type LimitlessCtfOrderDomain as RootLimitlessCtfOrderDomain,
  type LimitlessCtfOrderInput as RootLimitlessCtfOrderInput,
  type LimitlessCtfOrderSignOutput as RootLimitlessCtfOrderSignOutput,
  type LimitlessDirectAdapterOptions as RootLimitlessDirectAdapterOptions,
  type LimitlessNativeCtfOrderSigner as RootLimitlessNativeCtfOrderSigner,
  type OpinionCtfDomain as RootOpinionCtfDomain,
  type OpinionCtfNativeSigner as RootOpinionCtfNativeSigner,
  type OpinionCtfOrderInput as RootOpinionCtfOrderInput,
  type OpinionCtfSignOutput as RootOpinionCtfSignOutput,
  type OpinionDirectAdapterOptions as RootOpinionDirectAdapterOptions,
  type PredictfunCtfOrderDomain as RootPredictfunCtfOrderDomain,
  type PredictfunCtfOrderInput as RootPredictfunCtfOrderInput,
  type PredictfunCtfOrderSignOutput as RootPredictfunCtfOrderSignOutput,
  type PredictfunCtfOrderSigner as RootPredictfunCtfOrderSigner,
  type PredictfunCtfOrderSignerCtor as RootPredictfunCtfOrderSignerCtor,
  type PredictfunDirectAdapterOptions as RootPredictfunDirectAdapterOptions,
  type SxbetDirectAdapterOptions as RootSxbetDirectAdapterOptions,
  type SxbetNativeSignOutput as RootSxbetNativeSignOutput,
  type SxbetNativeSigner as RootSxbetNativeSigner,
  type SxbetTimeInForce as RootSxbetTimeInForce,
  type SxbetV3Domain as RootSxbetV3Domain,
} from '../src/index.js';
import {
  HyperliquidDirectAdapter as VaHyperliquidDirectAdapter,
  LimitlessDirectAdapter as VaLimitlessDirectAdapter,
  OpinionDirectAdapter as VaOpinionDirectAdapter,
  PredictfunDirectAdapter as VaPredictfunDirectAdapter,
  SxbetDirectAdapter as VaSxbetDirectAdapter,
  type HyperliquidChain as VaHyperliquidChain,
  type HyperliquidDirectAdapterOptions as VaHyperliquidDirectAdapterOptions,
  type HyperliquidDirectTif as VaHyperliquidDirectTif,
  type HyperliquidNativeSignOutput as VaHyperliquidNativeSignOutput,
  type HyperliquidNativeSigner as VaHyperliquidNativeSigner,
  type LimitlessCtfOrderDomain as VaLimitlessCtfOrderDomain,
  type LimitlessCtfOrderInput as VaLimitlessCtfOrderInput,
  type LimitlessCtfOrderSignOutput as VaLimitlessCtfOrderSignOutput,
  type LimitlessDirectAdapterOptions as VaLimitlessDirectAdapterOptions,
  type LimitlessNativeCtfOrderSigner as VaLimitlessNativeCtfOrderSigner,
  type OpinionCtfDomain as VaOpinionCtfDomain,
  type OpinionCtfNativeSigner as VaOpinionCtfNativeSigner,
  type OpinionCtfOrderInput as VaOpinionCtfOrderInput,
  type OpinionCtfSignOutput as VaOpinionCtfSignOutput,
  type OpinionDirectAdapterOptions as VaOpinionDirectAdapterOptions,
  type PredictfunCtfOrderDomain as VaPredictfunCtfOrderDomain,
  type PredictfunCtfOrderInput as VaPredictfunCtfOrderInput,
  type PredictfunCtfOrderSignOutput as VaPredictfunCtfOrderSignOutput,
  type PredictfunCtfOrderSigner as VaPredictfunCtfOrderSigner,
  type PredictfunCtfOrderSignerCtor as VaPredictfunCtfOrderSignerCtor,
  type PredictfunDirectAdapterOptions as VaPredictfunDirectAdapterOptions,
  type SxbetDirectAdapterOptions as VaSxbetDirectAdapterOptions,
  type SxbetNativeSignOutput as VaSxbetNativeSignOutput,
  type SxbetNativeSigner as VaSxbetNativeSigner,
  type SxbetTimeInForce as VaSxbetTimeInForce,
  type SxbetV3Domain as VaSxbetV3Domain,
} from '../src/venue-accounts/index.js';
import { HyperliquidDirectAdapter as SourceHyperliquidDirectAdapter } from '../src/venue-accounts/hyperliquid.js';
import { LimitlessDirectAdapter as SourceLimitlessDirectAdapter } from '../src/venue-accounts/limitless.js';
import { OpinionDirectAdapter as SourceOpinionDirectAdapter } from '../src/venue-accounts/opinion.js';
import { PredictfunDirectAdapter as SourcePredictfunDirectAdapter } from '../src/venue-accounts/predictfun.js';
import { SxbetDirectAdapter as SourceSxbetDirectAdapter } from '../src/venue-accounts/sxbet.js';

type AssertEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

type _TypeChecks = [
  AssertEqual<RootHyperliquidDirectAdapterOptions, VaHyperliquidDirectAdapterOptions>,
  AssertEqual<
    RootHyperliquidDirectAdapterOptions,
    ConstructorParameters<typeof RootHyperliquidDirectAdapter>[0]
  >,
  AssertEqual<RootHyperliquidChain, VaHyperliquidChain>,
  AssertEqual<RootHyperliquidDirectTif, VaHyperliquidDirectTif>,
  AssertEqual<RootHyperliquidNativeSignOutput, VaHyperliquidNativeSignOutput>,
  AssertEqual<RootHyperliquidNativeSigner, VaHyperliquidNativeSigner>,
  AssertEqual<RootLimitlessDirectAdapterOptions, VaLimitlessDirectAdapterOptions>,
  AssertEqual<
    RootLimitlessDirectAdapterOptions,
    ConstructorParameters<typeof RootLimitlessDirectAdapter>[0]
  >,
  AssertEqual<RootLimitlessCtfOrderDomain, VaLimitlessCtfOrderDomain>,
  AssertEqual<RootLimitlessCtfOrderInput, VaLimitlessCtfOrderInput>,
  AssertEqual<RootLimitlessCtfOrderSignOutput, VaLimitlessCtfOrderSignOutput>,
  AssertEqual<RootLimitlessNativeCtfOrderSigner, VaLimitlessNativeCtfOrderSigner>,
  AssertEqual<RootOpinionDirectAdapterOptions, VaOpinionDirectAdapterOptions>,
  AssertEqual<
    RootOpinionDirectAdapterOptions,
    ConstructorParameters<typeof RootOpinionDirectAdapter>[0]
  >,
  AssertEqual<RootOpinionCtfDomain, VaOpinionCtfDomain>,
  AssertEqual<RootOpinionCtfNativeSigner, VaOpinionCtfNativeSigner>,
  AssertEqual<RootOpinionCtfOrderInput, VaOpinionCtfOrderInput>,
  AssertEqual<RootOpinionCtfSignOutput, VaOpinionCtfSignOutput>,
  AssertEqual<RootPredictfunDirectAdapterOptions, VaPredictfunDirectAdapterOptions>,
  AssertEqual<
    RootPredictfunDirectAdapterOptions,
    ConstructorParameters<typeof RootPredictfunDirectAdapter>[0]
  >,
  AssertEqual<RootPredictfunCtfOrderDomain, VaPredictfunCtfOrderDomain>,
  AssertEqual<RootPredictfunCtfOrderInput, VaPredictfunCtfOrderInput>,
  AssertEqual<RootPredictfunCtfOrderSignOutput, VaPredictfunCtfOrderSignOutput>,
  AssertEqual<RootPredictfunCtfOrderSigner, VaPredictfunCtfOrderSigner>,
  AssertEqual<RootPredictfunCtfOrderSignerCtor, VaPredictfunCtfOrderSignerCtor>,
  AssertEqual<RootSxbetDirectAdapterOptions, VaSxbetDirectAdapterOptions>,
  AssertEqual<
    RootSxbetDirectAdapterOptions,
    ConstructorParameters<typeof RootSxbetDirectAdapter>[0]
  >,
  AssertEqual<RootSxbetNativeSignOutput, VaSxbetNativeSignOutput>,
  AssertEqual<RootSxbetNativeSigner, VaSxbetNativeSigner>,
  AssertEqual<RootSxbetTimeInForce, VaSxbetTimeInForce>,
  AssertEqual<RootSxbetV3Domain, VaSxbetV3Domain>,
];

type _AllTypeChecksPass = _TypeChecks[number] extends true ? true : never;

const _typeCheckWitness: _AllTypeChecksPass = true;

describe('Wave 3 Direct adapter barrel exports', () => {
  const entries = [
    {
      name: 'SxbetDirectAdapter',
      root: RootSxbetDirectAdapter,
      venueAccounts: VaSxbetDirectAdapter,
      source: SourceSxbetDirectAdapter,
      nsRoot: sdkRoot.SxbetDirectAdapter,
      nsVenueAccounts: venueAccounts.SxbetDirectAdapter,
    },
    {
      name: 'HyperliquidDirectAdapter',
      root: RootHyperliquidDirectAdapter,
      venueAccounts: VaHyperliquidDirectAdapter,
      source: SourceHyperliquidDirectAdapter,
      nsRoot: sdkRoot.HyperliquidDirectAdapter,
      nsVenueAccounts: venueAccounts.HyperliquidDirectAdapter,
    },
    {
      name: 'LimitlessDirectAdapter',
      root: RootLimitlessDirectAdapter,
      venueAccounts: VaLimitlessDirectAdapter,
      source: SourceLimitlessDirectAdapter,
      nsRoot: sdkRoot.LimitlessDirectAdapter,
      nsVenueAccounts: venueAccounts.LimitlessDirectAdapter,
    },
    {
      name: 'OpinionDirectAdapter',
      root: RootOpinionDirectAdapter,
      venueAccounts: VaOpinionDirectAdapter,
      source: SourceOpinionDirectAdapter,
      nsRoot: sdkRoot.OpinionDirectAdapter,
      nsVenueAccounts: venueAccounts.OpinionDirectAdapter,
    },
    {
      name: 'PredictfunDirectAdapter',
      root: RootPredictfunDirectAdapter,
      venueAccounts: VaPredictfunDirectAdapter,
      source: SourcePredictfunDirectAdapter,
      nsRoot: sdkRoot.PredictfunDirectAdapter,
      nsVenueAccounts: venueAccounts.PredictfunDirectAdapter,
    },
  ] as const;

  it.each(entries)(
    're-exports $name identically from root and venue-accounts',
    ({ root, venueAccounts: va, source, nsRoot, nsVenueAccounts }) => {
      expect(_typeCheckWitness).toBe(true);
      expect(typeof root).toBe('function');
      expect(root).toBe(source);
      expect(va).toBe(source);
      expect(nsRoot).toBe(source);
      expect(nsVenueAccounts).toBe(source);
    },
  );

  it.each(entries)('rejects null and non-object options when constructing $name', ({ root }) => {
    expect(() => Reflect.construct(root, [null])).toThrow();
    expect(() => Reflect.construct(root, [undefined])).toThrow();
    expect(() => Reflect.construct(root, ['invalid'])).toThrow();
    expect(() => Reflect.construct(root, [42])).toThrow();
    expect(() => Reflect.construct(root, [[]])).toThrow();
  });
});
