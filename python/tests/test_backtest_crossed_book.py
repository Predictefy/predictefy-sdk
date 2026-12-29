"""A crossed book never fills, and tiny fills keep the fee rules of the TypeScript engines.

The rule is Agent Studio's `isCrossed` (packages/agent-studio/src/sim/l2-book.ts): the best bid is
strictly ABOVE the best ask. A locked book (equal prices) is valid, as vectors 013 and 014 pin.
"""

from __future__ import annotations

import math
from typing import Any, Callable, Optional

import pytest

from predictefy.backtest import (
    Backtest,
    BacktestResult,
    Book,
    BookLevel,
    FillModelConfig,
    FillModelInputError,
    PriorFills,
    SimOrder,
    Strategy,
    TobEvent,
    TradeEvent,
    apply_fill_model,
    fee_for_fill,
    fee_for_order,
)

TS = 1_000
WHOLE_LOT = FillModelConfig(participation_cap=1.0)
Levels = list[tuple[Any, Any]]


def evaluate(
    bids: Levels, asks: Levels, side: str = "buy", price: float = 0.9, venue: str = "sxbet", **over: Any
) -> Any:
    order = {"side": side, "price": price, "remaining": 10, **over}
    book = Book(TS, [BookLevel(*lv) for lv in bids], [BookLevel(*lv) for lv in asks])
    return apply_fill_model(SimOrder(**order), book, venue, TS, config=WHOLE_LOT)


# -- the fill model ---------------------------------------------------------------


@pytest.mark.parametrize("tif", ["GTC", "IOC", "FOK"])
@pytest.mark.parametrize("resting", [False, True])
@pytest.mark.parametrize(("side", "price"), [("buy", 0.9), ("sell", 0.1)])
def test_a_crossed_book_fills_nothing_and_leaves_the_order_waiting(
    side: str, price: float, resting: bool, tif: str
) -> None:
    result = evaluate([(0.71, 100)], [(0.40, 100)], side, price, tif=tif, resting=resting)
    assert (list(result.fills), result.skip_reason) == ([], "crossed_book")
    # Like a stale book, it was never a chance to fill, so time in force does not end the order.
    assert (result.disposition, result.remaining, result.consumed) == ("open", 10, {})
    assert result.order_fee.total == 0


@pytest.mark.parametrize(("side", "price"), [("buy", 0.6), ("sell", 0.4)])
@pytest.mark.parametrize("resting", [False, True])
def test_a_cross_below_six_decimals_fills_neither_side(
    side: str, price: float, resting: bool
) -> None:
    """Both prices round to 0.50, yet buying and then selling 1,000,000 shares made $0.80."""
    book = Book(TS, [BookLevel(0.5000004, 4_000_000)], [BookLevel(0.4999996, 4_000_000)])
    order = SimOrder(side=side, price=price, remaining=1_000_000, resting=resting)
    result = apply_fill_model(order, book, "sxbet", TS)
    assert (list(result.fills), result.skip_reason) == ([], "crossed_book")
    assert (result.disposition, result.remaining, result.consumed) == ("open", 1_000_000, {})


@pytest.mark.parametrize("tif", ["GTC", "IOC", "FOK"])
@pytest.mark.parametrize("side", ["buy", "sell"])
def test_a_crossed_book_keeps_a_completed_order_filled_and_settles_its_fee(
    side: str, tif: str
) -> None:
    prior = PriorFills(size=5, fees=0.01, evidence="verified", had_taker_fill=True)
    order = SimOrder(side=side, price=0.5, remaining=0, tif=tif)

    def settle(bid: float, ask: float) -> Any:
        book = Book(TS, [BookLevel(bid, 100)], [BookLevel(ask, 100)])
        return apply_fill_model(order, book, "opinion", TS, prior_fills=prior)

    crossed, honest = settle(0.71, 0.40), settle(0.40, 0.60)
    assert (list(crossed.fills), crossed.skip_reason) == ([], "crossed_book")
    assert (crossed.disposition, crossed.remaining) == ("filled", 0)
    # The order ended, so its order-level charge falls due exactly as on an honest book.
    assert crossed.order_fee == honest.order_fee
    assert crossed.order_fee.total > prior.fees


def test_a_locked_book_still_fills_on_both_sides() -> None:
    for side in ("buy", "sell"):
        assert evaluate([(0.5, 100)], [(0.5, 100)], side, 0.5).filled_size == 10


@pytest.mark.parametrize(
    ("bids", "asks"),
    [
        ([(0.30, 5), (0.71, 5)], [(0.40, 5)]),
        ([(0.41, 5)], [(0.60, 5), (0.40, 5), (0.50, 5)]),
        ([(0.90, 0), (0.41, 5)], [(0.10, 0), (0.40, 5)]),
        ([(0.400001, 5)], [(0.40, 5)]),
        # Fills print at the raw price, so even one float step above the ask is a cross.
        ([(0.1 + 0.2, 5)], [(0.3, 5)]),
    ],
    ids=["unsorted-bids", "unsorted-asks", "behind-empty-levels", "one-price-step", "one-float-step"],
)
def test_the_best_sized_price_decides_whatever_the_ladder_order(bids: Levels, asks: Levels) -> None:
    assert evaluate(bids, asks).skip_reason == "crossed_book"


@pytest.mark.parametrize(
    ("bids", "asks"),
    [
        ([(0.90, 0), (0.30, 5)], [(0.40, 50)]),
        ([(0.30, 5)], [(0.10, 0), (0.40, 50)]),
        ([], [(0.40, 50)]),
        # A repeated price keeps its first size, as `_dedupe_levels` and Agent Studio do.
        ([(0.90, 0), (0.90, 5)], [(0.40, 50)]),
    ],
    ids=["empty-bid", "empty-ask", "one-sided", "repeated-price"],
)
def test_a_level_without_size_or_a_real_cross_never_refuses_a_book(
    bids: Levels, asks: Levels
) -> None:
    assert evaluate(bids, asks).filled_size == 10


@pytest.mark.parametrize("bad", [math.nan, math.inf, -math.inf, None, "1", -1])
def test_a_crossed_book_does_not_hide_a_malformed_level(bad: Any) -> None:
    for level in ((0.71, bad), (bad, 5)):
        with pytest.raises(FillModelInputError):
            evaluate([(0.80, 5), level], [(0.40, 5)])


# -- the engine -------------------------------------------------------------------


def tob(ts: int, bid: Any, ask: Any, size: Any = 100, **over: Any) -> TobEvent:
    fields = {"bid_size": size, "ask_size": size, "mid": None, "last": None, "mechanism": None}
    return TobEvent(ts=ts, bid=bid, ask=ask, **{**fields, **over})


def tape(ts: int) -> TradeEvent:
    return TradeEvent(ts, f"t{ts}", 0.45, 1, "buy", "venue-rest", "ok")


class Script(Strategy):
    """Runs one action per event index."""

    def __init__(self, actions: dict[int, Callable[[Any], Any]]) -> None:
        self.actions = actions
        self.index = -1

    def on_event(self, ev: Any, ctx: Any) -> None:
        self.index += 1
        if self.index in self.actions:
            self.actions[self.index](ctx)


def run(
    feed: list[Any],
    actions: dict[int, Callable[[Any], Any]],
    venue: str = "sxbet",
    config: Optional[FillModelConfig] = WHOLE_LOT,
) -> BacktestResult:
    return Backtest(feed, Script(actions), venue=venue, initial_cash=1_000, config=config).run()


def test_a_crossed_quote_cannot_mint_a_round_trip_profit() -> None:
    """The reported defect: buy the 0.40 ask, then sell the 0.71 bid of one corrupt feed."""
    feed = [tob(ts, 0.71, 0.40) for ts in (1_000, 2_000, 3_000, 4_000)]
    result = run(feed, {0: lambda c: c.buy(10, 0.40), 1: lambda c: c.sell(10, 0.71)})
    assert (len(result.fills), result.final_equity) == (0, 1_000)
    assert result.crossed_books == result.report()["crossed_books"] == 4
    assert any("4 crossed book(s)" in note for note in result.report()["assumptions"])


def test_every_time_in_force_waits_through_a_crossed_book() -> None:
    for tif in ("GTC", "IOC", "FOK"):
        feed = [tob(1_000, 0.40, 0.50), tob(2_000, 0.71, 0.40), tob(3_000, 0.40, 0.50)]
        result = run(feed, {0: lambda c, tif=tif: c.buy(10, 0.50, tif)})
        assert [(f.ts, f.price, f.size) for f in result.fills] == [(3_000, 0.50, 10)], tif
        assert (result.crossed_books, result.stale_skips) == (1, 0)


def test_a_crossed_book_replaces_the_honest_one_before_it() -> None:
    """A print after the cross must not fill against the older book: that quote is gone."""
    feed = [tob(1_000, 0.40, 0.50), tob(2_000, 0.71, 0.40), tape(2_500), tape(2_600)]
    result = run(feed, {2: lambda c: c.buy(10, 0.60)})
    assert (len(result.fills), result.orders[0].status) == (0, "canceled")


def test_a_repeated_crossed_quote_replaces_the_honest_one_too() -> None:
    feed = [
        tob(1_000, 0.71, 0.40),
        tob(1_000, 0.40, 0.50),
        tob(1_000, 0.71, 0.40, last=0.45),
        tape(1_100),
        tape(1_200),
    ]
    result = run(feed, {3: lambda c: c.buy(10, 0.60)})
    assert (len(result.fills), result.crossed_books) == (0, 2)


def test_a_crossed_book_does_not_renew_the_lot_an_order_already_took() -> None:
    quarter = FillModelConfig(participation_cap=0.25)
    feed = [tob(1_000, 0.40, 0.50), tob(2_000, 0.40, 0.50), tob(3_000, 0.71, 0.45, 1)]
    feed += [tob(4_000, 0.40, 0.50), tob(5_000, 0.40, 0.50)]
    result = run(feed, {0: lambda c: c.buy(100, 0.51)}, config=quarter)
    # One order may take 25 of the 100 shown. The crossed row says nothing about that lot.
    assert [(f.ts, f.size) for f in result.fills] == [(2_000, 25)]


def test_a_crossed_quote_does_not_mark_the_position() -> None:
    feed = [tob(1_000, 0.40, 0.50), tob(2_000, 0.40, 0.50), tob(3_000, 0.99, 0.95, mid=0.97)]
    result = run(feed, {0: lambda c: c.buy(10, 0.50)})
    assert [p.mark for p in result.equity_curve] == [0.45, 0.45, 0.45]


@pytest.mark.parametrize("over", [{"bid_size": 0}, {"bid_size": None}, {"bid": None}])
def test_a_side_without_a_known_quote_cannot_cross(over: dict[str, Any]) -> None:
    crossed = {"bid": 0.71, "ask": 0.40, "bid_size": 100, "ask_size": 100, **over}
    feed = [
        TobEvent(ts=ts, mid=None, last=None, mechanism=None, **crossed) for ts in (1_000, 2_000)
    ]
    result = run(feed, {0: lambda c: c.buy(10, 0.40)})
    assert (len(result.fills), result.crossed_books) == (1, 0)


def test_an_honest_run_reports_no_crossed_book() -> None:
    report = run([tob(1_000, 0.40, 0.50), tob(2_000, 0.50, 0.50)], {}).report()
    assert report["crossed_books"] == 0
    assert not any("crossed" in note for note in report["assumptions"])


def test_the_engine_checks_and_fills_a_quote_at_the_same_rounded_price() -> None:
    """The engine puts a quote on the six-place grid first, so this one is locked and earns nothing."""
    feed = [tob(ts, 0.5000004, 0.4999996, 4_000_000) for ts in (1_000, 2_000, 3_000, 4_000)]
    result = run(feed, {0: lambda c: c.buy(1_000, 0.6), 1: lambda c: c.sell(1_000, 0.4)})
    assert [(f.side, f.price) for f in result.fills] == [("buy", 0.5), ("sell", 0.5)]
    assert (result.final_equity, result.crossed_books) == (1_000, 0)


# -- fees on tiny fills -----------------------------------------------------------

#: `feeForFill(venue, 0.5, 0.000001)` in packages/fill-model for a taker buy: (fee, denomination).
TINY_TAKER_BUY = {
    "opinion": (0.25, "cash"),
    "polymarket": (0.00001, "cash"),
    "gemini": (0.01, "cash"),
    "kalshi": (0.0099995, "cash"),
    "polymarket_us": (0.0, "cash"),
    "limitless": (3e-8, "outcome_token"),
    "pred": (1.25e-8, "outcome_token"),
    "sxbet": (0.0, "cash"),
}


@pytest.mark.parametrize("venue", sorted(TINY_TAKER_BUY))
def test_a_one_micro_share_fill_pays_the_typescript_fee(venue: str) -> None:
    fee, denomination = TINY_TAKER_BUY[venue]
    fill = evaluate([], [(0.5, 100)], venue=venue, remaining=0.000001).fills[0]
    assert (fill.size, fill.fee_model) == (0.000001, "verified")
    assert fill.fee == pytest.approx(fee, abs=1e-15)
    assert fee_for_fill(venue, 0.5, fill.size).denomination == denomination


@pytest.mark.parametrize("venue", ["limitless", "pred"])
@pytest.mark.parametrize("price", [0, 0.000001, 0.01, 0.5, 0.51, 0.999, 1])
@pytest.mark.parametrize("shares", [0.000001, 0.00001, 1, 999_999_999])
def test_a_token_fee_never_exceeds_the_shares_it_comes_from(
    venue: str, price: float, shares: float
) -> None:
    charged = fee_for_fill(venue, price, shares)
    assert charged.denomination == "outcome_token"
    assert 0 <= charged.fee <= shares


def test_opinion_bills_its_minimum_on_each_matched_level_but_once_per_level() -> None:
    result = evaluate([], [(0.41, 0.000001), (0.40, 5), (0.42, 0)], venue="opinion")
    assert [(f.price, f.fee) for f in result.fills] == [(0.40, 0.25), (0.41, 0.25)]
    assert fee_for_order("opinion", 0.40, 5).total == 0.25


def test_predictstreet_without_a_market_rate_is_labelled_and_never_claimed_as_priced() -> None:
    """A replay row carries no market rate, so neither side may claim the venue's fee."""
    for side, price in (("buy", 0.6), ("sell", 0.4)):
        refused = evaluate([(0.5, 5)], [(0.5, 5)], side, price, venue="predictstreet")
        assert (list(refused.fills), refused.skip_reason) == ([], "unmodeled_fee")
    feed = [tob(1_000, 0.40, 0.50), tob(2_000, 0.40, 0.50)]
    result = run(feed, {0: lambda c: c.buy(10, 0.50)}, venue="predictstreet")
    assert [(f.fee, f.fee_model) for f in result.fills] == [(0, "unverified")]
