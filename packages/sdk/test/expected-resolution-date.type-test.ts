import type { UnifiedMarket } from '../src/types.js';

// 2026-11-07: expectedResolutionDate is the venue's stated expected settlement instant. It is a
// required, nullable member, so clients always see the key and read null when the venue is silent.
type Exact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? (<T>() => T extends B ? 1 : 2) extends <T>() => T extends A ? 1 : 2
      ? true
      : false
    : false;
type Assert<T extends true> = T;
// An optional member includes undefined in its indexed access type, so this resolves to never
// when the key may be omitted.
type RequiredKey<K extends keyof UnifiedMarket> = undefined extends UnifiedMarket[K] ? never : K;

export type ExpectedResolutionDateContract = [
  Assert<Exact<UnifiedMarket['expectedResolutionDate'], string | null>>,
  Assert<Exact<RequiredKey<'expectedResolutionDate'>, 'expectedResolutionDate'>>,
];
