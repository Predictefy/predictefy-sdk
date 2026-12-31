# Fill Model v1 fee vectors

These two files are the rule 4 half of the contract between the two
implementations of Fill Model v1. The matching vectors one directory up run on
`sxbet`, a verified zero, so fee arithmetic never obscures a matching assertion.
These cover the rest: every venue formula, at prices where the rounding actually
bites.

2026-10-18: PRED buys pay the published base-rate fee in outcome shares.
The adapter leaves PRED sells unproven because its buy model cannot price them.

2026-12-26: `predictfun` rows pin the legacy formula, which is the answer when a caller supplies no
market metadata. A TypeScript caller can pass `sourceMetadata` to price a market on the newer
`PREDICT` protocol, or to value a stated `LEGACY` buy as the outcome shares it withholds. Incomplete
`PREDICT` metadata proves no fee. The Python port has no such argument, so these files do not cover that curve.

2026-12-30: `gemini` rows pin the bound for a market with no readable event date: the dearer of the
schedules before and after 2026-03-18, marked `estimated`. Both ports take `sourceMetadata.eventCreatedAt`
(`source_metadata` in Python) and then charge the exact schedule as `verified`. Both suites pin the same
dated table outside the grid.

| File | Pins |
| --- | --- |
| `fees-v1.json` | `feeForFill(venue, price, shares)` — the three-argument call, on a grid of 15 venues x 8 prices x 4 sizes |
| `fees-v2.json` | the ORDER **side**, and the charges that apply once per **order** — `feeForOrder` |

| Implementation | Replayed by |
| --- | --- |
| TypeScript — `packages/fill-model` (paper engine) | `upstream spec` |
| Python — `sdks/python/src/predictefy/backtest/fees.py` (backtester) | `tests/test_backtest_fee_vectors.py` |

The verified per-venue models themselves live in `packages/arbitrage/src/fees.ts`
with their sources and effective dates pinned there, and they stay the **single
source of truth**. Neither port may fork a formula: these files only record what
the fee adapter answers.

## `fees-v1.json` — the per-fill grid

### Schema

```jsonc
{
  "v": 1,
  "generatedFrom": "@predictefy/arbitrage fees.ts",
  "rows": [
    { "venue": "kalshi", "price": 0.5, "shares": 100, "fee": 1.75, "feeModel": "verified" }
  ]
}
```

`rows` is the full cross product, in venue → price → shares order:

| Axis | Values |
| --- | --- |
| venue | `kalshi`, `polymarket`, `gemini`, `pascal`, `predictstreet`, `novig`, `predictfun`, `pred`, `sxbet`, `xo`, `rain`, `limitless`, `opinion`, `myriad`, `hyperliquid` |
| price | 0.01, 0.05, 0.25, 0.45, 0.5, 0.75, 0.95, 0.99 |
| shares | 1, 10, 100, 1000 |

480 rows. The tails are where `p(1−p)` is tiny and a rounding rule dominates the
whole fee; 0.45/0.75/0.95 straddle limitless's published bracket breakpoints; and
a 1-share fill is where a ceil-to-the-cent rule charges proportionally the most.

### Rules for a replayer

1. **Compare `fee` within 1e-9; compare `feeModel` exactly.** The file really
   does carry values like `0.06999999999999999` (hyperliquid at 100 shares) and
   `0.009999999999999995` (kalshi at $0.01 × 10) — binary floating point
   represents almost no cent value exactly, and the two ports may order the
   arithmetic differently. The label has no such excuse.
2. **Row order is pinned but not meaningful.** Iterate the file in any order, or
   look rows up by `(venue, price, shares)`. The order exists so the file diffs
   cleanly.
3. **A fill row never carries `per_market`.** `feeModelKind` does return that for
   `pascal` and `predictstreet`, but a simulated fill carries no venue-published
   rate, so `feeForFill` downgrades to a labelled zero. Only `verified` and
   `unverified` appear here. A port that expects three labels on a fill row is
   porting the arbitrage layer's vocabulary, not this one's.
4. **A zero fee is never just a zero.** Five venues charge nothing across the
   whole grid and they do not mean the same thing:

   | Venue | fee | feeModel | Why |
   | --- | --- | --- | --- |
   | `sxbet` | 0 | `verified` | The published schedule really is free |
   | `pascal`, `predictstreet` | 0 | `unverified` | Per-market rate a fill cannot supply |
   | `xo` | 0 | `unverified` | Needs a `bookKind: 'clob'` attestation the paper book lacks |
   | `rain` | 0 | `unverified` | No published model at all |

   Collapsing a verified zero into an unverified one (or the reverse) is the
   single worst way to port rule 4: the number stays right and the claim becomes
   a lie.
5. **Fees are per FILL**, at that fill's own price and size — never recomputed
   from the order in aggregate. A multi-level walk pays each level separately;
   vector 010 one directory up pins that.
6. **Order-level charges are out of scope of this file.** `perOrderFee` (myriad's
   flat $0.0085, opinion's $0.25 order floor) applies once per order, not per fill.
   Opinion also bills its $0.25 minimum on every taker fill, so its `fee` here is
   never below $0.25. This grid is `feeForFill` only; `fees-v2.json` below pins the order-level half.

## `fees-v2.json` — the side, and the charges that are not per fill

v1 is still the whole contract for a venue that prices both sides alike and
publishes no order-level charge, so it is left untouched. v2 pins the two things
v1 cannot say, both of which were live bugs (Codex #1371 F1, F2):

1. **A published curve can be one-sided, and a fee is not always cash.**
   limitless publishes a taker-BUY table valued in OUTCOME TOKENS; its separate
   sell curve (0.42%-1.50%) is modelled nowhere in this codebase. Charging the
   buy curve on a sell billed **$3 of fee against $1 of proceeds**, labelled
   `verified`. A limitless sell is now a LABELLED zero, its buy is marked
   `denomination: "outcome_token"` so a caller settling cash knows the dollar
   figure is a win-branch valuation. PRED buys also pay in outcome shares, and
   its sells are labelled unproven. The grid pins that **every other venue is
   side-independent and cash-denominated** — a port that zeroed sells everywhere,
   or called every fee cash, would pass a limitless-only vector.
2. **Not every published charge is per fill.** opinion publishes
   `max(notional x rate, $0.25)` and myriad a flat $0.0085 per transaction.
   Summing per-fill fees dropped both, so an Opinion order filling one share at
   $0.50 was charged **$0.005** where the venue charges **$0.25**.
   `feeForOrder` combines them: `total = max(perFillFee, orderMinimum) + fixedFee`.
   2026-12-26: opinion bills its minimum per matched fill, so `feeForFill` now
   applies it to each taker fill before summing, and `orderMinimum` is only a floor.

```jsonc
{
  "v": 2,
  "generatedFrom": "@predictefy/arbitrage fees.ts",
  "rows": [
    {
      "venue": "opinion", "price": 0.25, "shares": 100, "side": "buy",
      "fee": 0.25,          // feeForFill: the curve gives 0.1875, the per-fill minimum 0.25
      "feeModel": "verified",
      "orderMinimum": 0.25,     // the venue's published per-ORDER floor
      "fixedFee": 0,            // its flat per-transaction charge
      "orderTotal": 0.25,       // max(fee, orderMinimum) + fixedFee
      "denomination": "cash",   // cash | outcome_token
      "evidence": "estimated"   // verified | estimated | unverified
    }
  ]
}
```

`rows` is the full cross product, in venue -> price -> shares -> side order:

| Axis | Values |
| --- | --- |
| venue | the same 15 as v1 |
| price | 0.01, 0.25, 0.5, 0.54, 0.99 |
| shares | 1, 100, 1000 |
| side | `buy`, `sell` |

450 rows (15 x 5 x 3 x 2). The prices and sizes are chosen so opinion's per-fill
minimum binds at 1 share and is cleared at 1000 x $0.50. Both suites pin the exact tie (50 x $0.50) outside the grid. $0.54 is limitless's bracket row, see
rule 6 below — and is the axis's only price that is not also a v1 price.

### Rules for a replayer

1. **`perFillFee` is the row's `fee`, and carries the row's `feeModel`.** The
   redundancy is asserted by both suites rather than stored twice, so the file
   cannot drift against itself.
2. **`orderTotal` is `max(fee, orderMinimum) + fixedFee`** — the minimum is a
   FLOOR on the whole order, never a per-level charge and never an addition.
3. **Only myriad and opinion carry a non-zero component.** Charging a minimum
   anywhere else invents a fee, which is the exact mirror of the bug that dropped
   one.
4. **`side` defaults to `buy`** in both ports: that is the answer the
   three-argument call gave before the argument existed, which is why v1 stays
   valid unchanged.
5. **`feeForOrder` prices a COMPLETED order**, so `orderLevelDue` is always true
   here and `orderTotal` always includes the components. An order still filling
   across several books is `applyFillModel`'s job.
6. **`evidence` refines `feeModel`, it does not replace it.** It is deliberately
   not called a *basis*: `TakerFeeResult.basis` in the arbitrage layer is a
   free-text rate descriptor (`clob-tent`, `general-nondirect`), and this is the
   three-value claim derived FROM it. `verified` is the
   venue's exact published formula; `estimated` is a published CEILING or
   worst-case bound charged because the fill path cannot supply the evidence the
   exact model needs (polymarket without a category, gemini without an event date, novig without match-time
   liveness, myriad and opinion without an attestation or a published topic rate,
   hyperliquid's lifecycle bound); `unverified` is no model at all. Only
   `unverified` means the same in both vocabularies — `verified` and `estimated`
   both write `fee_model = 'verified'` on the fill row. Each label is read off
   the arbitrage layer's own rate descriptor, so the pinned sources stay the
   single authority. The classifier lists the descriptors known to be EXACT and
   calls everything else a bound, which is the safe direction: listing the bounds
   instead published any new or unread descriptor as the venue's own arithmetic.
   limitless is the one price-dependent case — the table publishes a flat rate at
   or below $0.50 and a rate at each point above it, so a fill at $0.54 pays the
   dearer $0.50 bracket and says `estimated`, while $0.55 says `verified`. The
   grid carries $0.54 for exactly that row.
7. **The order-level parts are measured over what the ORDER filled, and fall due
   ONCE, when it ends** — at completion, or at a cancel that had at least one
   fill. An order that never filled owes nothing: a minimum is a fee on a trade,
   not on an attempt. `applyFillModel` withholds them while the order is still
   working (`orderLevelDue` false, `total` just the per-fill fees) and measures
   them over every fill of the order, including the ones charged against earlier
   books. Matching vectors 017, 022 and 023 one directory up pin all three cases.

## Regenerating

Deliberately awkward, because regenerating **re-blesses whatever the fee model
now says** — and a fee that moved is a fee change in both implementations.

```sh
rm packages/fill-model/vectors/fees/fees-v1.json   # or fees-v2.json
FILL_MODEL_WRITE_VECTORS=1 pnpm --filter @predictefy/fill-model test
pnpm format   # prettier owns the formatting of these files
```

The test writes only when the flag is set **and** the file is absent, then
verifies what it wrote. Every other run compares and fails on drift. If a diff
appears, the question is never "is the vector stale" — it is **which venue's
schedule changed, and does `packages/arbitrage/src/fees.ts` cite the new source**.
