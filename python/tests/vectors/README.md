# Fill Model v1 golden vectors

These files are the contract between the two implementations of Predictefy Fill
Model v1 (architecture record D4: _one fill model, two implementations, one set
of vectors_):

| Implementation | Replayed by |
| --- | --- |
| TypeScript — `packages/fill-model` (paper engine) | `../test/vectors.test.ts` |
| Python — `sdks/python/src/predictefy/backtest/fill_model.py` (backtester) | `sdks/python/tests/test_backtest_fill_model_vectors.py` |

The files exist TWICE. This directory is the source of truth; the copy under
`sdks/python/tests/vectors/` is COMMITTED, not generated at build — a released
sdist or wheel checkout has no `packages/` to read from. Add or change a vector
here and copy the directory across
(`cp -r packages/fill-model/vectors/. sdks/python/tests/vectors/`):
`../test/vectors-sync.test.ts` runs in the fill-model suite and fails, naming
every drifted path, whenever the two trees differ. **A change to any expected
number here is a change to both implementations.** The canonical rule text is the
"Fill Model v1" section of
`docs/superpowers/specs/2026-09-05-paper-trading-design.md` — change that first,
then these, then both ports.

## Coverage

| Vector | Rule | Pins |
| --- | --- | --- |
| 001 | 1 | Marketable buy walks the ladder, each level at its own price |
| 002 | 1 | The sell side mirrors the buy side |
| 003 | 1 | A limit below the best ask does not fill |
| 004 | 1 | An IOC keeps its partial fill and cancels the remainder |
| 005 | 1 | A FOK short of depth rejects and consumes nothing |
| 006 | 2 | A resting order does not fill on a touch |
| 007 | 2 | A resting cross fills at the order's own limit, crossing level only |
| 008 | 3 | Participation cap and per-book lot memory, both binding |
| 009 | 5 | A stale book never fills |
| 010 | 4 | Kalshi's verified fee, charged per walked level |
| 011 | 5 | A book exactly at the staleness budget still fills |
| 012 | 3 | A price repeated in one ladder is ONE lot; the copies are dropped |
| 025 | 1 | A large FOK completes on the micro-share grid, with remaining 0 |
| 026 | 1 | A capped FOK one whole micro-share short rejects without consumption |
| 027 | 4 | A Limitless bracket fill keeps estimated order evidence at an exact limit price |
| 028 | 1 | A large capped FOK never exceeds its integer order total |
| 029 | 3 | A level deeper than the model domain clamps to the bound |
| 030 | 1 | An off-grid order size floors onto the grid, so a FOK is judged on what it can actually fill |
| 031 | 1 | Exactly covered decimal participation fills all 249 micro-shares of a FOK |
| 032 | 4 | A Gemini maker pays the published maker rate, not the taker rate |
| 033 | 4 | An Opinion maker owes neither the fee nor the taker order minimum |
| 034 | 4 | A Kalshi maker pays the listed-series rate, labelled estimated |
| 035 | 4 | A fill without a verified fee model is rejected by default and consumes no liquidity. |
| 036 | 5 | A book stamped past the 5000 ms clock-skew tolerance never fills |
| 037 | 5 | A book exactly at that tolerance still fills |
| 038 | 1 | An out-of-order ladder is walked best price first |

2026-10-18: PRED now charges takers, so matching fixtures use sxbet.

Every vector that is NOT about rule 4 runs on `sxbet`, whose published schedule is
a verified zero, so fee arithmetic never obscures a matching assertion. Rule 4's
vectors name the venue whose schedule they pin.

Rule 4 gets one vector here and two whole grids of its own in `fees/`:
`fees-v1.json` records `feeForFill` across 15 venues × 8 prices × 4 sizes, and
`fees-v2.json` adds the order SIDE and the charges that apply once per ORDER
(`feeForOrder`). Both are generated and guarded by `../test/fee-vectors.test.ts`.
They are the same kind of contract in a different shape — see `fees/README.md`.

## Schema

```jsonc
{
  "id": "001",                 // matches the filename prefix
  "rule": 1,                   // rule number in the spec section
  "name": "...",               // one line, what the vector asserts
  "note": "...",               // why it matters; read this before editing numbers
  "input": {
    "venue": "sxbet",
    "nowMs": 1757000001000,    // wall clock for the staleness check (rule 5)
    "config": { "participationCap": 1 },   // OPTIONAL — see below
    "consumed": [[0.5, 90]],   // OPTIONAL — size already taken per level price
    "order": { "side": "buy", "price": 0.6, "remaining": 100,
               "tif": "GTC", "resting": false },
    "book": { "tsRecv": 1757000000000, "bids": [], "asks": [{ "price": 0.5, "size": 40 }] }
  },
  "expected": {
    "fills": [{ "price": 0.5, "size": 40, "fee": 0, "feeModel": "verified",
                "liquidity": "taker", "rule": "marketable_walk",
                "bookTs": 1757000000000 }],
    "filledSize": 40,
    "remaining": 60,
    "disposition": "open",     // filled | open | canceled | rejected
    "skipReason": "no_cross",  // OPTIONAL — absent when something filled
    "duplicateLevelsDropped": 0,  // repeats of an already-seen price, dropped
    "consumed": [[0.5, 40]]
  }
}
```

## Rules for a replayer

1. **An absent `config` is deliberate.** Those vectors prove the model's own
   defaults: `participationCap` 0.25 (`PAPER_PARTICIPATION_CAP`) and
   `stalenessMs` 30000 (`PAPER_STALENESS_MS`). Do not substitute your own.
2. **An absent `consumed` means an empty map**, not "ignore rule 3".
3. **`consumed` is keyed by the BOOK LEVEL price, never the fill price.** The two
   differ on a resting cross, where the maker fills at its own limit while
   consuming the crossing level's lot — vector 007 pins exactly that.
4. **`fills` are ordered**; the walk order is part of the contract.
5. **`consumed` is not ordered.** Sort both sides by price before comparing, so
   Python dict ordering cannot fail a correct port.
6. **Compare `fee` within 1e-9; compare everything else exactly.** Fees are
   cent-denominated, but binary floating point represents almost no cent value
   exactly ($0.88 arrives as 0.879999999999999), and the two ports may order the
   arithmetic differently. Prices, sizes, and labels have no such excuse.
7. **Fees come from the venue's verified model, per fill** — never recomputed
   from the order in aggregate, and never defaulted to zero. A venue with no
   proven model rejects the order with `unmodeled_fee`, or yields fee 0 labelled
   `unverified` when `config.allowUnmodeledFees` is true (018); `sxbet`'s zero is labelled
   `verified` because its schedule really is free. The label carries the claim.
8. **Order evidence is the weakest evidence among its actual fills**, including
   earlier fills carried by `priorFills.evidence`: any `unverified` wins, else any
   `estimated` wins, else `verified`. A published limit price cannot upgrade an
   estimated bracket fill (027). If prior fills have positive size but omit
   evidence, the conservative default is `unverified`; zero prior size contributes
   no evidence. Vector 023 explicitly carries the earlier fills' `estimated`
   evidence so a later no-fill cancel retains it. Only an order with zero fills
   across its entire lifetime may derive evidence from the venue model at the
   limit price. Fee objects stay immutable and keep their denomination.

## Share-size domain

Both model modules export `MAX_MODEL_SHARES = 999_999_999`. At model entry,
order remaining shares, prior-fill size, and their sum (the original order size)
must be finite and in `[0, MAX_MODEL_SHARES]`. The FLOOR is part of the contract:
a negative remaining is not a quantity, and its micro-share count reads as
`<= 0`, so the model reported the order `filled` while handing the negative
remainder straight back. Zero stays valid — a caller re-evaluating a completed
order passes it.

An invalid size throws `FillModelInputError` in both ports, with the exact message
`Fill model share sizes must be finite and in [0, 999999999]`. It extends
`RangeError` in TypeScript and `ValueError` in Python. This is a caller-contract
violation, never a matching disposition.

### A book level is venue data, not a caller contract

Level sizes arrive on the venue feed, which bounds nothing of its own
(`packages/book-bus/src/schema.ts` checks only that a size is finite), and both
consumers hand the book to the model unread. Refusing an oversized level
therefore aborted the whole evaluation — a backtest run, or the paper engine's
cross-account matching pass for that outcome, repeating on every book update
while the order existed — over depth the model does not need.

So a level size must be finite and at least 0 on both sides, including
duplicates, levels beyond the order limit, and levels in a stale book, all
validated before any skip or matching decision. Nonsense throws
`FillModelInputError` with its OWN message,
`Fill model book level sizes must be finite and >= 0`. Depth ABOVE
`MAX_MODEL_SHARES` is not nonsense — it is more liquidity than the model plans
in — so the level CLAMPS to the bound and matching continues. Both of a level's
roles clamp: the participation allowance AND the lot the consumed ledger draws
down, because clamping only the allowance would let one order take more than the
model can plan. Vector 029 pins all three of those, mutation by mutation.

### The config and the consumed ledger are inputs too

`participationCap` must be finite and in `(0, 1]` — exactly the range
`loadPaperEngineConfig` enforces on `PAPER_PARTICIPATION_CAP` — and `stalenessMs`
finite and at least 0, where zero leaves only a book received now fresh. Every
size in the `consumed` ledger must be finite and at least 0, on both sides,
including the side this order does not read. Each violation throws
`FillModelInputError` with its own message:

| Input | Message |
| --- | --- |
| `participationCap` | `Fill model participation cap must be finite and in (0, 1]` |
| `stalenessMs` | `Fill model staleness budget must be finite and >= 0` |
| a `consumed` size | `Fill model consumed sizes must be finite and >= 0` |

Sizes were validated and these were not, so a `NaN` reached the same arithmetic
and the two ports failed DIFFERENTLY on it: TypeScript threw an `AssertionError`
out of `availableAt` (`Math.max(0, NaN)` is `NaN`), while CPython's
`max(0.0, nan)` is `0.0` and Python returned a clean no-fill. A `NaN` or
`-Infinity` in the ledger diverged the other way again.

### Who enforces the ORDER bound

The model is the last line, not the first. An order past the bound is a caller
bug, and each intake refuses it where the caller can still see its own mistake —
without taking down work that has nothing to do with that order:

| Intake | Status |
| --- | --- |
| Backtest engine — `ctx.buy`/`ctx.sell` refuse an oversized order at placement (`sdks/python/src/predictefy/backtest/engine.py`) | enforced: the order is recorded `rejected` with `reject_reason` `invalid_order` and the replay carries on, exactly as it does for a non-finite size or a price outside `(0, 1]`. A strategy bug costs its own line in the run log rather than the whole run, and never surfaces as a `FillModelInputError` from inside a later matching pass |
| Reads paper-order route — `parseOrderBody` caps the requested size (`server-side reads service`) | enforced: `MAX_PAPER_ORDER_SIZE` and `SIZE_STEP` are the package's `MAX_MODEL_SHARES` / `MODEL_SHARE_STEP` imports (fee-API adoption round, 2026-09-07) |
| Paper ENGINE — an oversized `paper.orders` row reaching `matchBook` | enforced: `matchBook` decides the order's quantity ITSELF, with this package's `isModelShares`, BEFORE the model is called — an order outside the share domain ends (`rejected`, `INVALID_ORDER`, reservation released) and the outcome's other orders match in the same pass — and any refusal the model still raises, for the BOOK, its config or its ledger, aborts the pass as it did before the round; the engine's own book arithmetic clamps an overflowing level so it stays finite — the model's `availableAt` bounds what a level hands out per book at `MAX_MODEL_SHARES`, lot memory included — so no bus-valid depth can provoke one (fee-API adoption round, 2026-09-07; review FEE-1 F1) |

**Why strictly below 1e9 shares.** The model plans in integers but REPORTS in
share floats: `filledSize`, `remaining`, each fill's `size` and every consumed
lot. Under this bound the largest micro-share count is 999999999000000, under
1e15, so it writes as at most 15 significant digits — which is exactly what a
float64 can carry and return unchanged, and what a vector file and JSON can
round-trip. Above `2^33` shares that stops being true in the worst way: two
quantities one micro-share apart are the SAME double, so a fill this model
planned could not survive being reported. 1e15 micro-shares also sits far inside
JavaScript's `Number.MAX_SAFE_INTEGER` (`2^53 - 1`), so the integer arithmetic is
exact in both ports. The database's `numeric(20,6)` allows larger sizes; the
model does not, and intake must reject them before the model is called.

An internal guard checks every rounded micro-share count and grid subtraction
against the JavaScript safe-integer range in both ports. It is unreachable for
input the model accepts, and in Python it is deliberately NOT an `assert`: `-O`
and `PYTHONOPTIMIZE` strip those, while TypeScript's `node:assert/strict` cannot
be stripped, so under an optimized interpreter the two ports answered the same
input differently — one raising, one returning a nonsense fill. It raises
`FillModelInputError` there, carrying TypeScript's assertion message word for
word.

Unit tests in both ports pin rejection of oversized and non-finite ORDER sizes,
rejection of nonsense LEVEL sizes before skips, rejection at exactly 1000000000
shares and at the reported 2938217651.926451-share order, and acceptance at the
exact bound. A one-micro-share fill at the bound returns the same grid-derived
`remaining = 999999998.999999` in both ports. Vectors 001 through 024, vector 027
and the fee grids retain their existing values. Vectors 025 and 026 now pin
integer planning; vector 028 pins the reported overshoot at a supported size,
and vector 029 the clamp on a level deeper than the domain.

## Two hazards, both vector-pinned

These are the places the TypeScript author expects a port to drift. Each is
pinned by a vector that a plausible-looking wrong implementation still fails.

**0. Plan and settle in integer micro-shares.** Convert the order's remaining
size to its grid integer by scaling whole shares and rounding only the fractional
shares with `floor(fraction * 1e6 + 0.5)`. This keeps the nearest-grid tie rule
while scaling only a fraction, so no rounding error from the scaled whole size
can settle a tie the wrong way. Floor each level's
AVAILABLE liquidity, after the participation cap and prior consumption, with
`floor(available * 1e6)`: half a micro-share is not liquidity. Allocate each
integer take from the integer remainder, then sum those integers for
`plannedMicro`. Take sizes, fees, consumption and `filledSize = plannedMicro / 1e6`
all derive from those takes; `remaining = (orderMicro - plannedMicro) / 1e6`
cannot become negative through float accumulation. Do not convert returned share
floats back to integers to settle the plan, especially near the domain bound.
Vector 025 now reports a grid-exact final take and total; vector 026 is one whole
micro-share short and rejects without fills or consumption; vector 028's large
capped order completes exactly where the float walk overshot it by a micro-share.
Skips and rejections still return the grid order remainder, and FOK rejection
precedes all fill and consumption recording. Both ports exercise conservation and
rejection atomicity with randomized cases across the supported order and
level-size domain, asserting the totals on BOTH the internal integers and the
serialized six-decimal floats, which the domain bound keeps in agreement.

**0b. A repeated price is ONE lot, and the copies are DROPPED.** A ladder may
carry the same price twice, and summing the copies would let a dirty book inflate
the liquidity the model believes in — the one direction a pessimistic model must
never move. The first occurrence wins; keeping the largest is the same optimism
by another route. Vectors 012 and 024 make the second copy the LARGER one, so
summing, keeping the largest, and giving each copy its own allowance are all red.
The count of dropped copies is reported in `duplicateLevelsDropped`, because a
caller reading a book this dirty should know.

**1. The staleness bound is STRICT.** The model skips only when
`nowMs - book.tsRecv > stalenessMs`. A book whose age EQUALS the budget is still
fresh and still fills. Vectors 009 and 011 are the same input one millisecond
apart — 30001 ms skips, 30000 ms fills — so a port that writes `>=` passes 009
and fails 011. The pair is the whole point; do not delete either half.

**2. The consumed ledger is keyed by the LEVEL price, not the fill price.** The
two are the same on a marketable walk and differ on a resting cross, where the
maker fills at its OWN limit while consuming the crossing level's lot. Vector 007
pins exactly that: it fills at 0.50 and records `[[0.48, 60]]`. A port that keys
the ledger by the fill price writes 0.50 there, leaves the 0.48 lot looking
untouched, and lets the next order double-spend it — while every single-order
vector still passes.

## Mutations this set must fail

A vector set is only worth what a wrong implementation fails. These are the
mutations the set is checked against — each was applied to the Python port and
the named vectors went red. Adding a rule means adding the mutation that breaks
it here, and the vector that catches it.

| Mutation | Caught by |
| --- | --- |
| Reject every FOK | 012, 020 |
| Cancel a stale IOC's remainder | 021 |
| Fill from a stale book | 009, 021 |
| Write the consumed ledger without the book side | 002, 014 |
| Give each copy of a repeated price its own allowance | 012, 024 |
| Sum the copies of a repeated price instead of dropping them | 012, 024 |
| Keep the largest copy of a repeated price instead of the first | 012, 024 |
| Apply opinion's minimum once per order instead of to each taker fill | 015 |
| Drop the venue's per-ORDER minimum and flat charge | 016, 023 |
| Charge the order-level parts on every evaluation | 002, 003, 005, 006, 007, 022 |
| Measure the minimum against one evaluation instead of the order | 023 |
| Charge the minimum on an order that never filled | 005, 017 |
| Charge a limitless SELL the published buy curve | 018 |
| Call every fee cash-denominated | 019 |
| Call every proven fee exact rather than a ceiling | 015, 016, 017, 022 |
| Accumulate planned take sizes as floats instead of integers | 025, 028 |
| Decide fill-or-kill coverage against an absolute epsilon | 025 |
| Round fractional available micro-shares up to invent liquidity | 026 |
| Return a float residue instead of an integer plan remainder | 025, 028 |
| Probe the limit price for order evidence despite actual fills | 027 |
| Call an unread rate descriptor exact | the fee grid |
| Key the ledger by the fill price instead of the level price | 007 |
| Make the staleness bound inclusive (`>=`) | 011 |
| Refuse a level deeper than the model domain instead of clamping it | 029 |
| Clamp a deep level's participation allowance but not its lot | 029 |
| Clamp a deep level's lot but not its participation allowance | 029 |

Rule 5's skip has one more asymmetry worth restating: it is the only outcome
where time in force does NOT apply. A book that could not be read was never a
chance to fill that the order declined, so even an IOC stays `open` (vector 009).
Every other skip is a completed evaluation, and time in force governs the
remainder as usual.
