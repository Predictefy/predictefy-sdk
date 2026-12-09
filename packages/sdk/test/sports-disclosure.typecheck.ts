import type {
  SportsAmericanFootballLaunchesRow,
  SportsDisclosureCell,
  SportsSettlementDisclosure,
} from '../src/index.js';

// 2026-11-12: compiling this consumer under strict mode guards classes-to-cells indexing.
// This file is included by root tsc and does not need runtime fixtures or Jest execution.
export function soccerDisclosureCells(
  disclosure: SportsSettlementDisclosure,
): SportsDisclosureCell[] {
  return disclosure.venues.flatMap((venue) =>
    disclosure.classes.map((cls) => venue.cells[cls.key]),
  );
}

// 2026-11-12: the football row has its own equally indexable disclosure.
export function footballDisclosureCells(
  row: SportsAmericanFootballLaunchesRow,
): SportsDisclosureCell[] {
  const disclosure = row.settlementDisclosure;
  if (!disclosure) return [];
  return disclosure.venues.flatMap((venue) =>
    disclosure.classes.map((cls) => venue.cells[cls.key]),
  );
}
