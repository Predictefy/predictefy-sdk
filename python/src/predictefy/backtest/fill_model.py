"""Predictefy Fill Model v1 — the whole matching rule in one pure function.

A PORT of `packages/fill-model/src/fill.ts` (architecture record D4: one fill model, two
implementations, one set of vectors). The TypeScript half feeds the paper engine, this
half feeds the backtester, and the golden vectors in `packages/fill-model/vectors/` are
replayed by BOTH suites so the two can never drift. Canonical rule text: the "Fill Model
v1" section of `docs/superpowers/specs/2026-09-05-paper-trading-design.md`; the rule
numbers in the comments below are that section's.

The model is deliberately PESSIMISTIC. Everywhere the honest answer is uncertain — queue
position, hidden liquidity, price improvement, market impact, latency — it declines to
fill rather than inventing an edge the customer could not have had.

Two hazards the vectors pin, because a port drifts here:

1. The staleness bound is STRICT (`now_ms - book.ts_recv > staleness_ms`). A book whose
   age EQUALS the budget is still fresh and still fills. Vectors 009/011 are the same
   input one millisecond apart, so a port that writes `>=` passes 009 and fails 011.
2. The consumed ledger is keyed by the LEVEL price, not the fill price. They differ on a
   resting cross, where the maker fills at its OWN limit while consuming the crossing
   level's lot (vector 007). Keying by the fill price leaves that lot looking untouched
   and lets the next order double-spend it.
3. The ledger is keyed by BOOK SIDE first. A locked book quotes the same price on both
   sides, and keyed by price alone a buy taking the asks emptied the lot a later sell
   needed from the bids (vectors 013/014).
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field, replace
from typing import Literal, Mapping, Optional, Sequence

from .fees import (
    FeeEvidence,
    FeeModel,
    Liquidity,
    OrderFee,
    Side,
    _decimal_ratio,
    fee_for_fill,
    fill_fee_model,
    is_finite_number,
    order_fee_from,
    per_order_fee,
)

DEFAULT_PARTICIPATION_CAP = 0.25
DEFAULT_STALENESS_MS = 30_000
#: How far ahead of the evaluation clock a book may be stamped: host clock skew, no more.
MAX_BOOK_FUTURE_SKEW_MS = 5_000

#: Strictly below 1e9 shares, so every micro-share count the model can produce has at
#: most 15 significant digits: exact in a float64, and unchanged by a JSON round trip, in
#: both ports. A wider bound breaks the returned floats themselves — above 2**33 shares
#: consecutive doubles are more than a micro-share apart, so `remaining` and a fill's
#: `size` could not carry the quantity this model just planned (Codex L4 pass 4 F1
#: follow-up). 1e15 micro-shares also stays well inside JavaScript's MAX_SAFE_INTEGER.
MAX_MODEL_SHARES = 999_999_999

#: numeric(20,6)'s last place: the finest quantity the model can plan on. A positive order
#: size below it floors to nothing (`_order_micro_shares`), so it can never fill — intake
#: layers refuse such a size rather than letting the model round it UP (Opus L4 review 7 F2).
MODEL_SHARE_STEP = 0.000001


#: The order quantities a CALLER owns: its own shares must fit the model's grid.
_SHARE_DOMAIN_MESSAGE = f"Fill model share sizes must be finite and in [0, {MAX_MODEL_SHARES}]"

#: A caller quantity finer than the grid the model plans on. Zero stays valid — a completed
#: order is re-evaluated with it — but a POSITIVE size below one whole micro-share floors to
#: nothing, so it could never fill and would never say why (Opus L4 review 7 F2).
#: numeric(20,6) cannot store it and no venue could print it.
_SHARE_GRID_MESSAGE = "Fill model share sizes must be zero or at least one micro-share"

#: A book level's size is VENUE data, so only nonsense is rejected here — depth past the
#: bound is clamped by `_available_at`, not refused.
_LEVEL_SIZE_MESSAGE = "Fill model book level sizes must be finite and >= 0"

#: The model's own invariant, not a caller's: word for word TypeScript's assertion
#: message, so an optimized interpreter cannot make the two ports answer differently.
_GRID_OVERFLOW_MESSAGE = "Fill model micro-share count must be a safe integer"

#: Rule 3's cap is a FRACTION of a level's displayed size — the range
#: `loadPaperEngineConfig` already enforces on PAPER_PARTICIPATION_CAP.
_PARTICIPATION_CAP_MESSAGE = "Fill model participation cap must be finite and in (0, 1]"

#: Rule 5's budget is an age in milliseconds; zero means only a book received now is
#: fresh, and a negative budget is not a budget.
_STALENESS_MESSAGE = "Fill model staleness budget must be finite and >= 0"

_UNMODELED_FEES_MESSAGE = "Fill model allow_unmodeled_fees must be a boolean"

#: Shares an earlier order already took from a lot at this book timestamp.
_CONSUMED_SIZE_MESSAGE = "Fill model consumed sizes must be finite and >= 0"

#: What the order's EARLIER fills already cost it. Rule 4 sums it into the order's fee
#: total, so an unvalidated NaN came back as `order_fee.total = NaN` in both ports and
#: -Infinity silently became 0 (Opus L4 review 7, UNVERIFIED). A fee is money already
#: charged: finite, and never negative.
_PRIOR_FEES_MESSAGE = "Fill model prior fill fees must be finite and >= 0"


class FillModelInputError(ValueError):
    """An unsupported caller quantity, never a matching disposition."""

    def __init__(self, message: str = _SHARE_DOMAIN_MESSAGE) -> None:
        super().__init__(message)


def _validate_model_shares(size: float) -> None:
    # Reject unsupported quantities before a skip or rounding can hide them. The FLOOR
    # matters as much as the ceiling: a negative remaining is not a quantity, and its
    # micro-share count reads as `<= 0`, so the model reported the order `filled` while
    # handing the negative remainder straight back to the caller (Opus L4 pass 5 F2).
    # Zero stays valid — a completed order is re-evaluated with it.
    if not is_finite_number(size) or size < 0 or size > MAX_MODEL_SHARES:
        raise FillModelInputError()
    # Below one micro-share the grid floor is zero, so the order would sit unfillable and
    # silent for ever. Refused here rather than rounded UP to a whole micro-share, which is
    # what doubled a 5e-7 share order (F2).
    if size > 0 and _order_micro_shares(size) == 0:
        raise FillModelInputError(_SHARE_GRID_MESSAGE)


def _validate_prior_fees(fees: float) -> None:
    """The order's already-charged fees, validated for the same reason its sizes are: they
    reach the same arithmetic (`_order_fee_for` adds them straight into the order's total).
    No current caller can supply a bad one, which is exactly why it went unnoticed.
    """
    if not is_finite_number(fees) or fees < 0:
        raise FillModelInputError(_PRIOR_FEES_MESSAGE)


def _validate_level_size(size: float) -> None:
    """A level size comes off the venue feed, which imposes no bound of its own, and
    neither consumer inspects it before handing the book over. Refusing an oversized
    level therefore aborted the whole evaluation — a backtest run, or the paper engine's
    cross-account matching pass for that outcome, repeating on every book update — over
    depth the model does not need (Opus L4 pass 5 F1). A level that deep is unlimited
    liquidity for our purposes, so it CLAMPS (see `_available_at`). A non-finite or
    negative size is still nonsense, not depth, and still raises. Order sizes stay a
    caller contract and still raise.
    """
    if not is_finite_number(size) or size < 0:
        raise FillModelInputError(_LEVEL_SIZE_MESSAGE)


def _validate_price(price: float) -> None:
    if not is_finite_number(price) or price < 0 or price > 1:
        raise FillModelInputError("Book prices must be finite and in [0, 1]")


def _validate_levels(levels: Sequence[BookLevel]) -> None:
    if not isinstance(levels, Sequence) or isinstance(levels, (str, bytes)):
        raise FillModelInputError("Expected an array of book levels")
    for level in levels:
        _validate_level_size(getattr(level, "size", math.nan))
        _validate_price(getattr(level, "price", math.nan))


def _validate_matching_input(
    order: SimOrder,
    book: Book,
    venue: str,
    now_ms: int,
    config: Optional[FillModelConfig],
    prior_fills: Optional[PriorFills],
) -> None:
    """Refuse a malformed evaluation before any skip or arithmetic can hide it."""
    if (
        not isinstance(order, SimOrder)
        or not isinstance(book, Book)
        or not isinstance(venue, str)
        or not venue.strip()
    ):
        raise FillModelInputError("Expected an order, book and venue slug")
    if not is_finite_number(order.price) or order.price <= 0 or order.price > 1:
        raise FillModelInputError("Order limit must be finite and in (0, 1]")
    if (
        order.side not in ("buy", "sell")
        or order.tif not in ("GTC", "IOC", "FOK")
        or not isinstance(order.resting, bool)
    ):
        raise FillModelInputError("Invalid order side, time in force or resting flag")
    if not is_finite_number(now_ms) or not is_finite_number(book.ts_recv):
        raise FillModelInputError("Book and evaluation timestamps must be finite")
    if config is not None and not isinstance(config, FillModelConfig):
        raise FillModelInputError("Expected a fill model configuration object")
    if prior_fills is not None:
        if not isinstance(prior_fills, PriorFills):
            raise FillModelInputError("Expected prior fill totals")
        if prior_fills.evidence not in ("verified", "estimated", "unverified"):
            raise FillModelInputError("Invalid prior fee evidence")
        if prior_fills.had_taker_fill is not None and not isinstance(
            prior_fills.had_taker_fill, bool
        ):
            raise FillModelInputError("Invalid prior taker flag")


def _validate_config(cfg: FillModelConfig) -> None:
    """The caller's TUNABLES, validated for the same reason its sizes are: they reach the
    same arithmetic. Unvalidated, a NaN cap made the two ports fail differently — CPython's
    max(0.0, nan) is 0.0, so this port returned a clean no-fill, while TypeScript's
    Math.max(0, NaN) is NaN and it threw an AssertionError out of availableAt (Opus L4
    pass 5 F5).
    """
    cap = cfg.participation_cap
    if not is_finite_number(cap) or cap <= 0 or cap > 1:
        raise FillModelInputError(_PARTICIPATION_CAP_MESSAGE)
    if not is_finite_number(cfg.staleness_ms) or cfg.staleness_ms < 0:
        raise FillModelInputError(_STALENESS_MESSAGE)
    if cfg.allow_unmodeled_fees is not None and not isinstance(cfg.allow_unmodeled_fees, bool):
        raise FillModelInputError(_UNMODELED_FEES_MESSAGE)


def _assert_safe_micro_shares(micro: int) -> int:
    # Catch internal grid overflow even if a later change bypasses the entry bound.
    # Deliberately NOT an `assert`: `-O` and PYTHONOPTIMIZE strip those, and a guard an
    # interpreter flag can delete is not a guard. Under an optimized interpreter the two
    # ports answered the same input differently — one raising, one returning a nonsense
    # fill (Opus L4 pass 5 F4). TypeScript now raises FillModelInputError here too, with
    # this same message, so the two ports also fail with the same error CLASS (Opus L4
    # review 7, UNVERIFIED). Unreachable for input the model accepts; it exists for the
    # change that stops that being true.
    if not isinstance(micro, int) or abs(micro) > 2**53 - 1:
        raise FillModelInputError(_GRID_OVERFLOW_MESSAGE)
    return micro


def _micro_shares(size: float) -> int:
    """Read a quantity ALREADY on the numeric(20,6) grid back as its integer micro-share
    count, with the same tie rule in both ports: scale the whole shares exactly and round
    only the fraction. Scaling the whole size instead puts up to a fifth of a micro-share
    of error into the product near the bound, which can settle a tie the wrong way.

    Plans then carry these INTEGERS end to end. Rounding a float sum of takes is what let
    a covered order finish one micro-share over its own total, for a negative remainder
    (Codex L4 pass 4 F1). Available liquidity is floored separately, so a fraction of a
    micro-share never becomes liquidity.

    Nearest is right for a grid value (k / 1e6 is not exact in binary, so flooring the
    product would lose a micro-share), and WRONG for a caller's own order size, which goes
    through `_order_micro_shares` instead.
    """
    # The fractional part is exact, so the tie lands on the true nearest micro-share.
    whole = math.floor(size)
    return _assert_safe_micro_shares(
        whole * 1_000_000 + math.floor((size - whole) * 1_000_000 + 0.5)
    )


def _order_micro_shares(size: float) -> int:
    """An ORDER's own quantity on the grid, FLOORED: the model may never plan, fill or
    consume more shares than the order asked for.

    A caller's size need not be a grid multiple — a strategy sizing by dollars asks for
    1000 / 0.37 = 2702.702702702703 shares — and the model has to resolve it onto
    numeric(20,6) before it can plan. Resolving to the NEAREST micro-share resolved it
    UPWARD half the time, so an ordinary order filled up to half a micro-share more than it
    asked for (Opus L4 review 7 F2). Flooring can only fill less, which is the one direction
    a pessimistic model is allowed to move.

    Start from the nearest micro-share, so a size already ON the grid is exact, then step
    back while the gridded quantity is larger than the size itself. Both ports compare the
    same IEEE-754 doubles the caller reads back, so the invariant this establishes is
    exactly the one a caller can check: `filled_size <= remaining`. Inside the model bound
    one step is always enough.
    """
    micro = _micro_shares(size)
    while micro > 0 and micro / 1_000_000 > size:
        micro -= 1
    return micro


#: Time in force. Governs the REMAINDER after an evaluation, not the fill.
Tif = Literal["GTC", "IOC", "FOK"]
#: Which side of the trade supplied liquidity (`paper.fills.liquidity`).
#: Which fill-model rule produced a fill (`paper.fills.rule`).
FillRule = Literal["marketable_walk", "resting_cross"]
#: Which side of the book a level sits on. A buy consumes asks, a sell hits bids.
BookSide = Literal["bid", "ask"]
#: What becomes of the order after this evaluation. An `open` order with fills is
#: `partially_filled` to the caller.
Disposition = Literal["filled", "open", "canceled", "rejected"]
#: Why an evaluation produced no fill. None when something filled.
SkipReason = Literal[
    "stale_book",
    "future_book",
    "crossed_book",
    "not_marketable",
    "no_cross",
    "no_displayed_size",
    "unmodeled_fee",
]


@dataclass(frozen=True, slots=True)
class BookLevel:
    """One price level: price in [0, 1] dollars, displayed size in shares."""

    price: float
    size: float


@dataclass(frozen=True, slots=True)
class Book:
    """One book snapshot. Bids are best (highest) first, asks best (lowest) first."""

    #: Epoch ms at which WE received the book. Rule 5 measures staleness from this, never
    #: from the venue's own timestamp, which we cannot trust.
    ts_recv: int
    bids: Sequence[BookLevel] = field(default_factory=tuple)
    asks: Sequence[BookLevel] = field(default_factory=tuple)


@dataclass(frozen=True, slots=True)
class SimOrder:
    """One order as the model sees it. `remaining` is size minus what already filled."""

    side: Side
    #: Limit price in (0, 1] dollars.
    price: float
    remaining: float
    tif: Tif = "GTC"
    #: False while the order is ARRIVING (rule 1 walks the ladder), True once it SITS on
    #: the book (rule 2 waits for a cross). The caller owns this flag: it is what
    #: separates an aggressive arrival from a passive quote.
    resting: bool = False


@dataclass(frozen=True, slots=True)
class SimFill:
    """One simulated fill. `price` is the level price on a walk, the order's own limit
    on a resting cross."""

    price: float
    #: Planned integer micro-shares divided by 1e6; fees use this same size.
    size: float
    fee: float
    fee_model: FeeModel
    liquidity: Liquidity
    rule: FillRule
    #: `ts_recv` of the book that produced this fill (`paper.fills.book_ts`).
    book_ts: int


@dataclass(frozen=True, slots=True)
class PriorFills:
    """What an order filled against EARLIER books, for a caller re-evaluating a working
    order. Rule 4's order-level charges are measured over the order's whole filled
    quantity, so anything but a first look must supply this."""

    #: Shares this order has already filled (`paper.orders.filled_size`).
    size: float = 0.0
    #: Per-fill fees already charged for them (`paper.orders.fees_paid`).
    fees: float = 0.0
    #: Weakest evidence among these prior fills. Omission conservatively defaults to
    #: unverified when size > 0; evidence for zero prior fills is ignored.
    evidence: FeeEvidence = "unverified"
    #: Whether any of these prior fills took liquidity. Order-level charges bill takers, and a
    #: taker fill can cost $0, so `fees` cannot answer this. None with prior fills
    #: conservatively counts as True.
    had_taker_fill: Optional[bool] = None


#: An order's first look has filled nothing anywhere.
NO_PRIOR_FILLS = PriorFills()


@dataclass(frozen=True, slots=True)
class FillModelConfig:
    """Tunables, both with the paper engine's defaults."""

    #: Fraction of a displayed lot one order may take across book updates
    #: (`PAPER_PARTICIPATION_CAP`). Finite and in (0, 1]: taking more than a level
    #: displays is not a cap, and taking none is not a market.
    participation_cap: float = DEFAULT_PARTICIPATION_CAP
    #: A book older than this never fills (`PAPER_STALENESS_MS`). Finite and >= 0 —
    #: zero leaves only a book received now fresh.
    staleness_ms: int = DEFAULT_STALENESS_MS
    #: What to do when a fill's fee has no proven model (xo, rain, a limitless sell).
    #: False rejects the order with `unmodeled_fee` and takes nothing. True fills it at
    #: fee 0 labelled `unverified`, so the caller owns that gap. None means the caller did not
    #: choose: `apply_fill_model` then rejects, and `Backtest` fills and labels.
    allow_unmodeled_fees: Optional[bool] = None


@dataclass(frozen=True, slots=True)
class FillModelResult:
    """What one evaluation produced, including the ledger to hand the next order."""

    fills: Sequence[SimFill]
    #: Sum of THIS evaluation's integer takes, divided by 1e6.
    filled_size: float
    #: (Order micro-shares minus planned micro-shares) / 1e6, never a float residue.
    remaining: float
    disposition: Disposition
    #: Level consumption INCLUDING this order's takes, keyed by BOOK SIDE and then by
    #: LEVEL price. A side that never traded is ABSENT, never an empty map. Every size
    #: a caller passes back in must be finite and >= 0, on both sides.
    consumed: dict[BookSide, dict[float, float]]
    #: Copies of an already-seen price DROPPED from the side this order consumed, on this
    #: evaluation (rule 3). Non-zero means the venue or the decoder printed a dirty
    #: ladder; the model refuses to read a repeat as extra depth, so the count is how a
    #: caller learns the book was not what it looked like. Zero when the book was never
    #: examined — a stale one is not read at all.
    duplicate_levels_dropped: int
    #: Rule 4's ORDER-level total for the fills above: their fees summed, floored by the
    #: venue's published minimum, plus its flat per-transaction charge. All zero when
    #: nothing filled — those charges are fees on a trade, not on an attempt. An order
    #: evaluated against SEVERAL book updates gets one of these per evaluation, so a
    #: caller that spreads an order across updates must apply `order_minimum` and
    #: `fixed_fee` once for the ORDER: that is why the components are reported and not
    #: just `total`.
    order_fee: OrderFee
    skip_reason: Optional[SkipReason] = None


@dataclass(frozen=True, slots=True)
class _PlannedTake:
    """One level's worth of a planned walk, before time in force gets a say."""

    #: The book level being consumed — the key for rule 3's lot memory.
    level_price: float
    #: The price this fill prints at.
    fill_price: float
    size_micro: int


def book_time_skip(
    ts_recv: float, now_ms: float, staleness_ms: float
) -> Optional[Literal["stale_book", "future_book"]]:
    """Rule 5, the one book-time rule: why a book received at `ts_recv` cannot be read at
    `now_ms`, or None when it can. Exported so a caller can decline the same book before
    it consumes any order state."""
    # Standalone callers use this before input validation. An unknown age cannot prove freshness.
    if (
        not is_finite_number(ts_recv)
        or not is_finite_number(now_ms)
        or not is_finite_number(staleness_ms)
        or staleness_ms < 0
    ):
        return "stale_book"
    if now_ms - ts_recv > staleness_ms:
        return "stale_book"
    # A book from the future says our clock or its stamp is wrong, so its age proves nothing.
    if ts_recv - now_ms > MAX_BOOK_FUTURE_SKEW_MS:
        return "future_book"
    return None


def _best_sized_price(levels: Sequence[BookLevel], side: BookSide) -> Optional[float]:
    """The best price that shows a size, exactly as a fill prints it. None when there is none."""
    for level in _dedupe_levels(levels, side)[0]:
        if level.size > 0:
            return level.price
    return None


def is_crossed(book: Book) -> bool:
    """Whether the best bid is strictly above the best ask, as Agent Studio's `isCrossed` rules.

    Such a book is a feed fault, and filling both of its sides would create profit from
    nothing. A locked book (equal prices) is valid (vectors 013/014). Prices must be finite.
    Raw prices are compared because fills print at raw prices: rounding here would let a
    cross smaller than the rounding step fill at a profit.
    """
    bid = _best_sized_price(book.bids, "bid")
    ask = _best_sized_price(book.asks, "ask")
    return bid is not None and ask is not None and bid > ask


def apply_fill_model(
    order: SimOrder,
    book: Book,
    venue: str,
    now_ms: int,
    consumed: Optional[Mapping[BookSide, Mapping[float, float]]] = None,
    config: Optional[FillModelConfig] = None,
    prior_fills: Optional[PriorFills] = None,
) -> FillModelResult:
    """Apply Fill Model v1 to one order against one book snapshot.

    Pure: no clock, no I/O, no venue calls. The caller supplies `now_ms` and carries
    `consumed` across the orders it evaluates against the SAME book.
    """
    return _apply_fill_model(order, book, venue, now_ms, consumed, config, prior_fills, 0)


def _apply_fill_model(
    order: SimOrder,
    book: Book,
    venue: str,
    now_ms: int,
    consumed: Optional[Mapping[BookSide, Mapping[float, float]]],
    config: Optional[FillModelConfig],
    prior_fills: Optional[PriorFills],
    own_micro: int,
) -> FillModelResult:
    """Only a resting order can have previous takes at the current touch."""
    _validate_matching_input(order, book, venue, now_ms, config, prior_fills)
    # Rule 4's order-level charges are measured over the order's WHOLE filled quantity,
    # so an evaluation needs what earlier books already filled.
    prior = prior_fills or NO_PRIOR_FILLS
    _validate_model_shares(order.remaining)
    _validate_model_shares(prior.size)
    # The original order size includes prior fills; their later fee total must fit too.
    _validate_model_shares(order.remaining + prior.size)
    _validate_prior_fees(prior.fees)
    # Validate both sides and duplicate levels before any staleness or matching skip.
    _validate_levels(book.bids)
    _validate_levels(book.asks)
    cfg = config or FillModelConfig()
    _validate_config(cfg)
    # `_clone_ledger` validates every lot as it copies - a caller's ledger is an input too.
    ledger = _clone_ledger(consumed)

    # Rule 5: staleness. An old book is not evidence about the present, so the order
    # simply waits. The caller counts the skip per venue in its run log.
    time_skip = book_time_skip(book.ts_recv, now_ms, cfg.staleness_ms)
    if time_skip is not None:
        return _no_fill(order, venue, prior, ledger, time_skip)
    # Agent Studio refuses a crossed book before it calls the TypeScript model, which has no such
    # check. This port is public, so it refuses the book itself. No shared vector holds one.
    if is_crossed(book):
        return _no_fill(order, venue, prior, ledger, "crossed_book")

    # A buy consumes asks, a sell hits bids. `_dedupe_levels` puts the best price first.
    book_side = _book_side_for(order.side)
    levels, duplicates_dropped = _dedupe_levels(
        book.asks if book_side == "ask" else book.bids, book_side
    )
    if not levels:
        return _no_fill(order, venue, prior, ledger, "no_displayed_size", duplicates_dropped)

    # Only this side's lots are in play: what a buy took from the asks says nothing
    # about the bids a sell would hit.
    taken_here = _levels_taken_on(ledger, book_side)
    # A withdrawn zero-size top level must not hide a crossing positive-size quote behind it
    # (parity with TypeScript packages/fill-model/src/fill.ts).
    resting_touch = next((level for level in levels if level.size > 0), levels[0])
    takes = (
        _plan_resting_cross(order, resting_touch, cfg.participation_cap, taken_here, own_micro)
        if order.resting
        else _plan_marketable_walk(order, levels, cfg.participation_cap, taken_here)
    )
    return _settle(
        order,
        venue,
        book,
        takes,
        ledger,
        order.resting,
        prior,
        duplicates_dropped,
        cfg.allow_unmodeled_fees is True,
    )


def _book_side_for(side: Side) -> BookSide:
    """The book side an order consumes."""
    return "ask" if side == "buy" else "bid"


def _clone_ledger(
    ledger: Optional[Mapping[BookSide, Mapping[float, float]]],
) -> dict[BookSide, dict[float, float]]:
    """Copy the caller's ledger, per-side maps included, so an evaluation never mutates
    what it was handed — the caller may still be holding it."""
    copy: dict[BookSide, dict[float, float]] = {}
    if ledger is None:
        return copy
    if not isinstance(ledger, Mapping):
        raise FillModelInputError("Expected a consumption map")
    for side, levels in ledger.items():
        if side not in ("bid", "ask"):
            raise FillModelInputError("Invalid consumed book side")
        if not isinstance(levels, Mapping):
            raise FillModelInputError("Expected a consumption map")
        lots: dict[float, float] = {}
        for price, size in levels.items():
            # Validated on the way past, on BOTH sides: the side this order does not
            # read is still handed back to the next one (F5).
            _validate_price(price)
            if not is_finite_number(size) or size < 0:
                raise FillModelInputError(_CONSUMED_SIZE_MESSAGE)
            lots[price] = size
        copy[side] = lots
    return copy


def _levels_taken_on(
    ledger: Mapping[BookSide, Mapping[float, float]], side: BookSide
) -> Mapping[float, float]:
    """What this side's lots have already given up. Read-only: a side that never traded
    must stay ABSENT from the ledger rather than appear as an empty map, because a
    rejected FOK's ledger has to be indistinguishable from an untouched one."""
    return ledger.get(side, _EMPTY_LEVELS)


_EMPTY_LEVELS: Mapping[float, float] = {}


def _levels_to_record_on(
    ledger: dict[BookSide, dict[float, float]], side: BookSide
) -> dict[float, float]:
    """This side's lots to WRITE into, created on first take."""
    return ledger.setdefault(side, {})


def _plan_resting_cross(
    order: SimOrder,
    touch: BookLevel,
    participation_cap: float,
    consumed: Mapping[float, float],
    own_micro: int,
) -> list[_PlannedTake]:
    """Rule 2 — a resting order fills only when the opposite quote CROSSES its limit
    (strictly through it), never when it merely touches. Touching would require knowing
    our queue position, which v1 does not model, so `PAPER_TOUCH_FILL_PROB` is 0.

    The fill takes only the crossing level: a passive quote sits at one price and does
    not sweep the ladder behind it.
    """
    crosses = touch.price < order.price if order.side == "buy" else touch.price > order.price
    if not crosses:
        return []
    size_micro = min(
        _order_micro_shares(order.remaining),
        _available_at(touch, participation_cap, consumed, own_micro),
    )
    # A fractional micro-share of capacity cannot support a fill.
    if size_micro <= 0:
        return []
    # The maker earns its OWN limit price. Handing it the crossing level's better price
    # would be modelling price improvement, which the spec excludes.
    return [_PlannedTake(level_price=touch.price, fill_price=order.price, size_micro=size_micro)]


def _plan_marketable_walk(
    order: SimOrder,
    levels: Sequence[BookLevel],
    participation_cap: float,
    consumed: Mapping[float, float],
) -> list[_PlannedTake]:
    """Rule 1 — a marketable order (buy at or above the best ask, sell at or below the
    best bid) walks the displayed ladder from the touch until its limit price, paying
    each level its own price. A top-of-book-only book has exactly one level, so the walk
    caps at the displayed touch size for free.
    """
    takes: list[_PlannedTake] = []
    unfilled_micro = _order_micro_shares(order.remaining)

    for level in levels:
        # Inclusive: meeting the quote is marketable. The ladder is sorted by price, so
        # the first level past the limit ends the walk.
        within = level.price <= order.price if order.side == "buy" else level.price >= order.price
        # Integer subtraction leaves no float residue that could invent another take.
        if not within or unfilled_micro <= 0:
            break
        size_micro = min(unfilled_micro, _available_at(level, participation_cap, consumed))
        if size_micro <= 0:
            continue  # no whole micro-shares here; deeper levels may have some
        takes.append(
            _PlannedTake(level_price=level.price, fill_price=level.price, size_micro=size_micro)
        )
        unfilled_micro = _assert_safe_micro_shares(unfilled_micro - size_micro)
    return takes


def _dedupe_levels(
    levels: Sequence[BookLevel], side: BookSide
) -> tuple[list[BookLevel], int]:
    """Rule 3, first — one PRICE is one lot. A ladder may repeat a price (the book-bus
    decoder accepts duplicate levels), and each copy used to get its own participation
    allowance while sharing one lot, so the cap applied once per level instead of once per
    price (Codex #1371 F3).

    The copies are DROPPED, never summed. A repeated price is far likelier a decoder
    artifact than genuine extra depth, and summing would let a dirty book inflate the
    liquidity the model believes in — the one direction a pessimistic model must never
    move. The FIRST occurrence wins: it is the one the venue printed first, and keeping
    the largest would be the same optimism by another route. The rest are counted so the
    caller can see the book was dirty.

    An out-of-order ladder is then sorted best price first. Walking it as printed took a
    worse price while a better one stood, or stopped at the first level past the limit.
    """
    by_price: dict[float, BookLevel] = {}
    duplicates_dropped = 0
    for level in levels:
        if level.price in by_price:
            duplicates_dropped += 1
        else:
            by_price[level.price] = level
    ladder = sorted(by_price.values(), key=lambda level: level.price, reverse=side == "bid")
    return ladder, duplicates_dropped


def _available_at(
    level: BookLevel,
    participation_cap: float,
    consumed: Mapping[float, float],
    own_micro: int = 0,
) -> int:
    """Rule 3 — how much of one level this order may take: at most `participation_cap` of
    the DISPLAYED size, in whole micro-shares, and never more than the lot still holds
    after all earlier takes. The cap limits this order, the lot limits everyone.
    """
    already_taken = consumed.get(level.price, 0.0)
    # Depth past the model's domain is unlimited liquidity for our purposes: clamp it, so
    # venue data can never abort an evaluation (F1). BOTH bounds use the clamped lot —
    # clamping only the cap would let the lot hand out more than the model can plan,
    # which is the one direction a pessimistic model must not move.
    size = min(level.size, MAX_MODEL_SHARES)
    units, scale = _decimal_ratio(size)
    cap_units, cap_scale = _decimal_ratio(participation_cap)
    taken_units, taken_scale = _decimal_ratio(already_taken)
    # Decimal products and differences stay exact until the final micro-share floor.
    # In particular, 0.000996 at 25 percent must retain all 249 micro-shares (031).
    # Like paper's cappedBook, charge this order's prior takes only against its cap.
    participation = units * cap_units * 1_000_000 // (scale * cap_scale) - own_micro
    lot_left = (
        (units * taken_scale - taken_units * scale) * 1_000_000 // (scale * taken_scale)
    )
    # Never round capacity up: half a micro-share is not available liquidity.
    return _assert_safe_micro_shares(max(0, min(participation, lot_left)))


def _settle(
    order: SimOrder,
    venue: str,
    book: Book,
    takes: Sequence[_PlannedTake],
    consumed: dict[BookSide, dict[float, float]],
    resting: bool,
    prior_fills: PriorFills,
    duplicate_levels_dropped: int,
    allow_unmodeled_fees: bool,
) -> FillModelResult:
    """Turn the plan into fills, apply time in force to the remainder, and record what
    the order consumed."""
    # Summing integer takes preserves the planner's exact order-size bound.
    planned_micro = 0
    for take in takes:
        planned_micro = _assert_safe_micro_shares(planned_micro + take.size_micro)

    if not takes:
        return _no_fill(
            order,
            venue,
            prior_fills,
            consumed,
            "no_cross" if resting else "not_marketable",
            duplicate_levels_dropped,
        )

    # Rule 1, FOK — all or nothing. A short book means the order never existed: no fills,
    # and critically no consumption, so the lot stays whole for the next order evaluated
    # against this book.
    # Rule 1, FOK — decided on the micro-share grid: "did the plan cover the whole order?"
    # has an exact answer within the model bound, and none at all in floats.
    remaining_micro = _assert_safe_micro_shares(
        _order_micro_shares(order.remaining) - planned_micro
    )
    disposition = _disposition_for(order, remaining_micro)
    # Resolve rejection before recording any fills, using the same grid remainder.
    if disposition == "rejected":
        return FillModelResult(
            fills=[],
            filled_size=0.0,
            remaining=_order_micro_shares(order.remaining) / 1_000_000,
            disposition="rejected",
            consumed=consumed,
            duplicate_levels_dropped=duplicate_levels_dropped,
            order_fee=_order_fee_for(venue, order, prior_fills, 0.0, "rejected"),
        )

    liquidity: Liquidity = "maker" if resting else "taker"
    # Rule 4: fees are charged per FILL, at that fill's own price and size. Pricing the
    # order in aggregate would misstate a multi-level walk. The side goes with it, because a
    # venue may publish a curve for one side only (Codex #1371 F2), and so does the
    # liquidity, because makers and takers pay different schedules.
    charges = [
        fee_for_fill(venue, take.fill_price, take.size_micro / 1_000_000, order.side, liquidity)
        for take in takes
    ]
    # Refuse before the ledger is written, so a fill nobody can price takes no depth.
    if not allow_unmodeled_fees and any(c.fee_model == "unverified" for c in charges):
        return _no_fill(
            order, venue, prior_fills, consumed, "unmodeled_fee", duplicate_levels_dropped
        )
    taken_here = _levels_to_record_on(consumed, _book_side_for(order.side))
    fills: list[SimFill] = []
    evidence_here: FeeEvidence = "verified"
    for take, charged in zip(takes, charges):
        size = take.size_micro / 1_000_000
        evidence_here = _weakest_evidence(evidence_here, charged.evidence)
        # Record the same integer take used for coverage, size and fees.
        taken_here[take.level_price] = _assert_safe_micro_shares(
            _micro_shares(taken_here.get(take.level_price, 0.0)) + take.size_micro
        ) / 1_000_000
        fills.append(
            SimFill(
                price=take.fill_price,
                size=size,
                fee=charged.fee,
                fee_model=charged.fee_model,
                liquidity=liquidity,
                rule="resting_cross" if resting else "marketable_walk",
                book_ts=book.ts_recv,
            )
        )

    return FillModelResult(
        fills=fills,
        filled_size=planned_micro / 1_000_000,
        remaining=remaining_micro / 1_000_000,
        disposition=disposition,
        consumed=consumed,
        duplicate_levels_dropped=duplicate_levels_dropped,
        # Rule 4, order level — the per-fill fees are only part of a venue's schedule: a
        # published minimum floors the ORDER's total and a flat per-transaction charge is
        # added once, when the order ends. Every fill here shares the venue and side,
        # but evidence can differ by fill price.
        order_fee=_order_fee_for(
            venue,
            order,
            prior_fills,
            _fees_of(fills),
            disposition,
            planned_micro / 1_000_000,
            evidence_here,
        ),
    )


def _fees_of(fills: Sequence[SimFill]) -> float:
    """The fills' fees, left-folded in walk order. NOT sum(): CPython compensates float
    summation and lands on a different double from the TypeScript fold. Sizes are integers
    now, but fees are still dollars, so they still need the same fold in both ports."""
    total = 0.0
    for fill in fills:
        total += fill.fee
    return total


def _disposition_for(order: SimOrder, remaining_micro: int) -> Disposition:
    """What the remainder does: nothing left is `filled`, otherwise time in force decides
    — GTC rests, IOC gives up the rest, FOK is all-or-nothing so it can only reach this
    with the whole order unfilled."""
    # The caller supplies integer micro-shares so coverage and disposition agree.
    if remaining_micro <= 0:
        return "filled"
    if order.tif == "IOC":
        return "canceled"
    if order.tif == "FOK":
        return "rejected"
    return "open"


def _order_fee_for(
    venue: str,
    order: SimOrder,
    prior_fills: PriorFills,
    fees_here: float,
    disposition: Disposition,
    filled_here: float = 0.0,
    evidence_here: FeeEvidence = "verified",
) -> OrderFee:
    """Rule 4 at the ORDER level, for one evaluation.

    The venue's per-order charges are measured over what the order has FILLED, and fall
    due once — when the order ends, at completion or at a cancel that had at least one
    fill. A working order has not finished filling, and an order that never filled owes
    nothing at all: those charges price a trade, not an attempt. The label still says how
    a fee here would have been proven, so an evaluation that charged nothing cannot be
    answered with a constant.
    """
    filled = prior_fills.size + filled_here
    # Missing evidence for real prior fills cannot support any stronger claim.
    prior_evidence: FeeEvidence = prior_fills.evidence if prior_fills.size > 0 else "verified"
    # A resting order is a maker's only when no earlier fill took liquidity. A $0 fee does not
    # prove that (a taker fill at a $0 ask pays nothing), so unreported prior fills count as
    # taker fills.
    had_taker_fill = prior_fills.had_taker_fill
    if had_taker_fill is None:
        had_taker_fill = prior_fills.size > 0 or prior_fills.fees > 0
    maker = order.resting and not had_taker_fill
    provenance = fill_fee_model(venue, order.price, order.side, "maker" if maker else "taker")
    # Both venues with an order-level charge bill takers only, so a maker's order never
    # owes it.
    exempt = maker and per_order_fee(venue) is not None
    due = disposition != "open" and _micro_shares(filled) > 0 and not exempt
    # Only an order that never filled may use the limit-price probe as evidence.
    evidence = (
        _weakest_evidence(prior_evidence, evidence_here) if filled > 0 else provenance.evidence
    )
    return order_fee_from(
        venue,
        prior_fills.fees + fees_here,
        replace(provenance, evidence=evidence),
        due,
    )


def _weakest_evidence(a: FeeEvidence, b: FeeEvidence) -> FeeEvidence:
    """One weaker fill limits the evidence for the whole order's fee."""
    # An unproven charge cannot become proven when combined with another fill.
    if a == "unverified" or b == "unverified":
        return "unverified"
    # A bracket or ceiling stays estimated beside an exact published charge.
    if a == "estimated" or b == "estimated":
        return "estimated"
    return "verified"


def _no_fill(
    order: SimOrder,
    venue: str,
    prior_fills: PriorFills,
    consumed: dict[BookSide, dict[float, float]],
    skip_reason: SkipReason,
    duplicate_levels_dropped: int = 0,
) -> FillModelResult:
    # An unreadable book (rule 5, or crossed) is the one case where time in force does NOT
    # apply: the book could not be evaluated at all, so this was never a chance to fill that
    # the order declined, and even an IOC waits for a fresher book. Every other skip IS a completed
    # evaluation that produced nothing, so the whole unfilled order becomes the
    # "remainder" that time in force governs.
    remaining_micro = _order_micro_shares(order.remaining)
    disposition: Disposition
    if skip_reason == "crossed_book":
        # An order with nothing left to fill is complete, so a bad book must not reopen it.
        disposition = "filled" if remaining_micro <= 0 else "open"
    elif skip_reason in ("stale_book", "future_book"):
        disposition = "open"
    elif skip_reason == "unmodeled_fee":
        # No later book can price this fee either, so the order ends whatever its time in
        # force.
        disposition = "rejected"
    else:
        disposition = _disposition_for(order, remaining_micro)
    return FillModelResult(
        fills=[],
        filled_size=0.0,
        remaining=remaining_micro / 1_000_000,
        disposition=disposition,
        consumed=consumed,
        duplicate_levels_dropped=duplicate_levels_dropped,
        order_fee=_order_fee_for(venue, order, prior_fills, 0.0, disposition),
        skip_reason=skip_reason,
    )
