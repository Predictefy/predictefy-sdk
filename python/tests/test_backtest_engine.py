"""The engine's guarantees: ordering, the candle path, quality gating, staleness, cash.

2026-10-18: fee-free fixtures use `sxbet` after PRED introduced share fees.
The arithmetic in these assertions stays independent of fee charges. Vector 010 and the fee
grid cover the charging venues.
"""

from __future__ import annotations

from dataclasses import replace
from time import perf_counter
from typing import Callable, Optional

import pytest

import predictefy.backtest.engine as engine_module
import predictefy.backtest.fees as fees_module
from predictefy.backtest import (
    Backtest,
    CandleEvent,
    Event,
    FillModelConfig,
    LookAheadError,
    Strategy,
    TobEvent,
    TradeEvent,
)
from predictefy.backtest.engine import EPSILON, Order
from predictefy.backtest.fees import PerOrderFee
from predictefy.backtest.fill_model import Book, BookLevel
from predictefy.backtest.portfolio import Portfolio

WHOLE_LOT = FillModelConfig(participation_cap=1.0)


def tob(
    ts: int,
    bid: float = 0.40,
    ask: float = 0.50,
    size: float = 1000.0,
    mid: Optional[float] = None,
) -> TobEvent:
    return TobEvent(
        ts=ts,
        bid=bid,
        ask=ask,
        bid_size=size,
        ask_size=size,
        mid=mid,
        last=None,
        mechanism="ws-lossless",
    )


def trade(ts: int, price: float = 0.45, quality: str = "ok") -> TradeEvent:
    return TradeEvent(
        ts=ts,
        trade_id=f"t{ts}",
        price=price,
        size=10.0,
        side="buy",
        source="venue-rest",
        quality=quality,
    )


def candle(
    ts: int,
    open_: float,
    high: float,
    low: float,
    close: float,
    *,
    volume: Optional[float] = 1000.0,
    quality: str = "ok",
    true_candle: bool = True,
    resolution: str = "1m",
) -> CandleEvent:
    return CandleEvent(
        ts=ts,
        resolution=resolution,
        open=open_,
        high=high,
        low=low,
        close=close,
        volume=volume,
        source="official",
        source_type="true-candle" if true_candle else "book-derived",
        quality=quality,
        is_true_candle=true_candle,
    )


class Scripted(Strategy):
    """Runs one scripted action per event index — the whole strategy surface, tested."""

    def __init__(
        self,
        script: dict[int, Callable[[object], None]],
        at_start: Optional[Callable[[object], None]] = None,
    ) -> None:
        self.script = script
        self.at_start = at_start
        self.seen: list[tuple[str, int]] = []

    def on_start(self, ctx: object) -> None:  # type: ignore[override]
        if self.at_start is not None:
            self.at_start(ctx)

    def on_event(self, ev: Event, ctx: object) -> None:  # type: ignore[override]
        index = len(self.seen)
        self.seen.append((ev.k, ctx.now_ms))  # type: ignore[attr-defined]
        action = self.script.get(index)
        if action is not None:
            action(ctx)


# The reference run every metric assertion below is computed from by hand:
# buy 100 @ 0.50 filled at event 1, sell 100 @ 0.60 filled at event 3, no fees.
ROUND_TRIP_FEED = [tob(1_000), tob(2_000), tob(3_000, 0.60, 0.70), tob(4_000, 0.60, 0.70)]
ROUND_TRIP_SCRIPT = {
    0: lambda ctx: ctx.buy(100, 0.50),
    2: lambda ctx: ctx.sell(100, 0.60),
}


def run(
    feed: list[Event],
    script: dict[int, Callable[[object], None]],
    *,
    venue: str = "sxbet",
    at_start: Optional[Callable[[object], None]] = None,
    **kwargs: object,
) -> object:
    strategy = Scripted(script, at_start)
    return Backtest(feed, strategy, venue=venue, **kwargs).run()  # type: ignore[arg-type]


# -- ordering: the no-look-ahead guarantee --------------------------------------


def test_an_order_placed_at_event_n_cannot_fill_before_event_n_plus_1() -> None:
    result = run(ROUND_TRIP_FEED, ROUND_TRIP_SCRIPT)
    buy = result.fills[0]
    # The book at event 0 (ts 1000) was marketable for this order — and it still did not
    # fill there, because when event 0 matched, the order did not yet exist.
    assert buy.ts == 2_000
    assert buy.book_ts == 2_000
    assert result.fills[1].ts == 4_000


def test_an_order_placed_on_a_book_does_not_fill_against_that_book() -> None:
    """The observation that CAUSED an order is not liquidity that order may take.

    A strategy placing while it handles book B(t) has acted on that very quote. Filling
    against B(t) — at that event or at any print while it still stands — is trading into
    the observation that caused the order, so the order fills on the NEXT book.
    """
    feed = [
        tob(1_000, ask=0.50, size=100),
        trade(1_100),
        trade(1_200),
        tob(1_300, ask=0.50, size=100),
    ]
    result = run(feed, {0: lambda ctx: ctx.buy(50, 0.60)}, config=WHOLE_LOT)

    assert [(f.ts, f.book_ts, f.size) for f in result.fills] == [(1_300, 1_300, 50.0)]


def test_the_engine_rejects_an_order_that_would_fill_on_its_own_event() -> None:
    """White-box: the loop makes this impossible, so the assertion is what proves it."""
    engine = Backtest([], Scripted({}), venue="sxbet")
    engine.open_orders.append(
        Order(
            order_id="o1",
            side="buy",
            price=0.5,
            size=10,
            tif="GTC",
            placed_index=5,
            placed_ts=1_000,
        )
    )
    book = Book(ts_recv=1_000, bids=[], asks=[BookLevel(0.5, 100)])
    with pytest.raises(LookAheadError):
        engine._match(book, 1_000, 5, {})


def test_a_stashed_context_is_dead_the_moment_its_event_is_handled() -> None:
    stash: list[object] = []

    def keep(ctx: object) -> None:
        stash.append(ctx)

    def reuse(ctx: object) -> None:
        stash[0].buy(10, 0.50)  # type: ignore[attr-defined]

    with pytest.raises(LookAheadError):
        run(ROUND_TRIP_FEED, {0: keep, 1: reuse})


def test_the_run_is_deterministic() -> None:
    first = run(ROUND_TRIP_FEED, ROUND_TRIP_SCRIPT)
    second = run(ROUND_TRIP_FEED, ROUND_TRIP_SCRIPT)
    assert first.report() == second.report()
    assert first.fills == second.fills
    assert [(o.order_id, o.status, o.filled) for o in first.orders] == [
        (o.order_id, o.status, o.filled) for o in second.orders
    ]


def test_a_backtest_runs_once() -> None:
    engine = Backtest(ROUND_TRIP_FEED, Scripted({}), venue="sxbet")
    engine.run()
    with pytest.raises(RuntimeError):
        engine.run()


# -- the money ------------------------------------------------------------------


def test_the_round_trip_moves_cash_position_and_realized_pnl_by_hand() -> None:
    result = run(ROUND_TRIP_FEED, ROUND_TRIP_SCRIPT)
    portfolio = result.portfolio
    # 10_000 - 100x0.50 + 100x0.60, no fees on `sxbet`.
    assert portfolio.cash == pytest.approx(10_010.0)
    assert portfolio.position == 0.0
    assert portfolio.realized_pnl == pytest.approx(10.0)
    assert portfolio.fees_paid == 0.0
    assert [round(point.equity, 6) for point in result.equity_curve] == [
        10_000.0,
        9_995.0,  # 100 shares marked at the 0.45 mid, not at the 0.50 they cost
        10_015.0,
        10_010.0,
    ]


def test_a_buy_beyond_available_cash_is_rejected_not_shrunk() -> None:
    result = run([tob(1_000), tob(2_000)], {0: lambda ctx: ctx.buy(100_000, 0.50)})
    assert [o.status for o in result.orders] == ["rejected"]
    assert result.orders[0].reject_reason == "insufficient_cash"
    assert result.fills == ()


@pytest.mark.parametrize(
    "size",
    [float("inf"), float("nan"), 1_000_000_000.0],
    ids=["infinite", "nan", "oversized"],
)
def test_an_unpriceable_order_size_is_refused_not_raised(size: float) -> None:
    """Sizing a buy's fee reservation asks the fee model to price the order, and the
    model refuses a non-finite size. Such an order is nonsense either way, so it is
    refused in the run log like every other invalid order rather than raising.

    A size past the fill model's share bound is unpriceable for the other reason: the
    fee model prices it, but the model's micro-share grid cannot represent it, so a
    later matching pass would raise FillModelInputError. Same footing, same refusal
    (Opus L4 pass 6 F1)."""
    result = run([tob(1_000), tob(2_000)], {0: lambda ctx: ctx.buy(size, 0.50)})

    assert result.orders[0].status == "rejected"
    assert result.orders[0].reject_reason == "invalid_order"


def test_a_buy_that_could_not_pay_its_fee_is_rejected_at_placement() -> None:
    """A reservation that ignores the fee accepts an order the account cannot afford.

    $50 buys 100 shares at $0.50 exactly — and kalshi charges $1.75 on that fill, so the
    order used to be accepted, fill in full and leave cash at −$1.75 (Codex #1379 F2).
    The TypeScript paper intake reserves notional PLUS fee; so does this now.
    """
    result = run(
        [tob(1_000), tob(2_000)],
        {0: lambda ctx: ctx.buy(100, 0.50)},
        venue="kalshi",
        initial_cash=50.0,
    )

    assert [o.status for o in result.orders] == ["rejected"]
    assert result.orders[0].reject_reason == "insufficient_cash"
    assert result.fills == ()
    assert result.portfolio.cash == 50.0


def test_a_fill_never_takes_cash_below_zero() -> None:
    """The last resort behind the reservation: cash is real money (Codex #1379 F2).

    The reservation is priced at the order's own limit in ONE piece, but kalshi ceils
    every fill to the cent, so four 1-share maker fills at $0.10 cost $0.04 in fees against
    the $0.03 reserved for a single 4-share fill. The account is funded to exactly the
    reservation, so the fourth fill is a cent short and is refused rather than overdrawn.
    """
    feed = [
        tob(1_000, ask=0.60, size=4),  # not marketable: the buy arrives and rests
        tob(2_000, ask=0.60, size=4),
        # Each four new shares allow one more maker fill at the order's own limit.
        # The single-fill estimate did not round up for each of those fees.
        *[tob(2_000 + i * 1_000, bid=0.05, ask=0.09, size=4 * i) for i in range(1, 5)],
    ]
    result = run(feed, {0: lambda ctx: ctx.buy(4, 0.10)}, venue="kalshi", initial_cash=0.43)

    assert sum(f.size for f in result.fills) == 3.0  # three of the four 1-share fills
    assert result.portfolio.cash >= 0.0
    assert result.portfolio.cash == pytest.approx(0.10)
    assert result.orders[0].status == "rejected"
    assert result.orders[0].reject_reason == "insufficient_cash"
    # Nothing stays reserved. The fee reservation is released fill by fill, so what is
    # left is float residue well below a share of numeric(20,6), not a dollar.
    assert result.portfolio.reserved_cash == pytest.approx(0.0, abs=1e-9)


def test_a_refused_fill_leaves_the_displayed_lot_untouched() -> None:
    """An order that could not pay took nothing, so it consumed nothing.

    The consumption ledger was updated from the model's answer BEFORE the fills were
    booked, so a fill refused for cash still spent the displayed lot and the next order
    found it empty.
    """
    feed = [
        tob(1_000, ask=0.60, size=1),  # not marketable: the buy arrives and rests
        tob(2_000, ask=0.60, size=1),
        *[tob(2_000 + i * 1_000, bid=0.05, ask=0.09, size=i) for i in range(1, 5)],
        trade(6_100),  # the small buy is placed here, on a print
        trade(6_200),  # ... and meets the book of 6,000 with its lot intact
    ]
    result = run(
        feed,
        {0: lambda ctx: ctx.buy(4, 0.10), 6: lambda ctx: ctx.buy(1, 0.09)},
        venue="kalshi",
        initial_cash=0.43,
        config=WHOLE_LOT,
    )

    big, small = result.orders
    # Three fills paid for, the fourth a cent short and refused (see the cash floor).
    assert big.status == "rejected"
    assert big.filled == 3.0
    # The refused fill took nothing, so the fourth share at 6,000 is still available.
    assert [(f.order_id, f.ts, f.size) for f in result.fills][-1] == ("o2", 6_200, 1.0)
    assert small.status == "filled"


def test_a_maker_order_owes_no_taker_order_charge() -> None:
    """Opinion's $0.25 minimum floors a taker fee, so a resting fill never owes it."""
    feed = [tob(1_000, ask=0.60), tob(2_000, ask=0.60), tob(3_000, ask=0.49)]
    result = run(feed, {0: lambda ctx: ctx.buy(10, 0.50)}, venue="opinion", initial_cash=100.0)

    assert [(f.liquidity, f.fee) for f in result.fills] == [("maker", 0.0)]
    assert result.portfolio.cash == pytest.approx(95.0)


def test_a_taker_fill_at_zero_still_pays_the_minimum_once() -> None:
    """A taker fill at a $0 ask pays Opinion's minimum, and the maker fill after it adds none."""
    feed = [tob(1_000, ask=0.60), tob(2_000, bid=0.0, ask=0.0, size=20), tob(3_000, ask=0.49)]
    result = run(feed, {0: lambda ctx: ctx.buy(10, 0.50)}, venue="opinion", initial_cash=100.0)

    assert [(f.liquidity, f.size, f.fee) for f in result.fills] == [
        ("taker", 5.0, 0.25),
        ("maker", 5.0, 0.0),
    ]
    assert result.orders[0].status == "filled"
    # 5 shares free, 5 at the $0.50 limit, plus the $0.25 minimum.
    assert result.portfolio.cash == pytest.approx(97.25)


def test_a_backtest_still_fills_a_venue_without_a_fee_model_and_labels_it() -> None:
    result = run([tob(1_000), tob(2_000)], {0: lambda ctx: ctx.buy(10, 0.50)}, venue="xo")

    assert [(f.fee, f.fee_model) for f in result.fills] == [(0.0, "unverified")]


@pytest.mark.parametrize(
    "config", [FillModelConfig(staleness_ms=60_000), FillModelConfig(allow_unmodeled_fees=True)]
)
def test_a_config_that_does_not_ask_for_strict_fees_still_fills(config: FillModelConfig) -> None:
    script = {0: lambda ctx: ctx.buy(10, 0.50)}
    result = run([tob(1_000), tob(2_000)], script, venue="xo", config=config)

    assert [(f.fee, f.fee_model) for f in result.fills] == [(0.0, "unverified")]


def test_an_explicit_strict_fee_config_rejects_a_venue_without_a_fee_model() -> None:
    """The backtest default must not override a caller who asked for strict rejection."""
    result = run(
        [tob(1_000), tob(2_000)],
        {0: lambda ctx: ctx.buy(10, 0.50)},
        venue="xo",
        config=FillModelConfig(allow_unmodeled_fees=False),
    )

    assert result.fills == ()
    assert result.orders[0].status == "rejected"
    assert result.orders[0].reject_reason == "unmodeled_fee"
    assert result.portfolio.cash == 10_000.0


def test_a_paid_fee_stops_being_reserved() -> None:
    """A reservation is a claim on cash that has not moved yet.

    Fees leave cash at fill time; holding their reservation to the end of the order
    counted the same dollars twice and refused the next order money the account had.
    """
    feed = [
        tob(1_000, ask=0.60, size=100),
        tob(2_000, ask=0.60, size=100),
        *[tob(ts, ask=0.49, size=100) for ts in (3_000, 4_000)],
    ]
    # 51.75 is what the 100-share buy reserves; 0.52 is what the 1-share buy needs.
    result = run(
        feed,
        {0: lambda ctx: ctx.buy(100, 0.50), 2: lambda ctx: ctx.buy(1, 0.50)},
        venue="kalshi",
        initial_cash=52.27,
    )

    small = result.orders[1]
    assert small.reject_reason is None  # the $0.44 fee its predecessor PAID is not reserved
    assert [(f.order_id, f.size) for f in result.fills if f.order_id == "o2"] == [("o2", 1.0)]


def test_a_sell_fill_that_costs_more_cash_than_it_earns_is_refused() -> None:
    """The cash floor is not a buy-side rule: fees are charged on both sides.

    Gemini rounds every fee up to the cent, so a FRACTIONAL sell pays a whole cent of fee on
    a quarter of a cent of proceeds. The account stops selling when a fill would cost more
    cash than it has. (A Kalshi maker sell cannot do this at $0.01: its net proceeds round
    down to $0.00, never below.)
    """
    feed = [
        tob(1_000, bid=0.005, ask=0.02, size=100),
        tob(2_000, bid=0.005, ask=0.02, size=100),
        tob(3_000, bid=0.005, ask=0.02, size=100),  # the sell arrives and rests
        # Each crossing book sells a quarter share at the order's own $0.01 limit.
        *[tob(3_000 + i * 1_000, bid=0.02, ask=0.03, size=i) for i in range(1, 5)],
    ]
    result = run(
        feed,
        {0: lambda ctx: ctx.buy(1, 0.02), 1: lambda ctx: ctx.sell(1, 0.01)},
        venue="gemini",
        initial_cash=0.045,
    )

    sell = result.orders[1]
    assert sell.status == "rejected"
    assert sell.reject_reason == "insufficient_cash"
    assert sell.filled == 0.5  # two fills the cash covered, then no more
    assert result.portfolio.cash >= 0.0
    assert result.portfolio.cash == pytest.approx(0.0, abs=1e-9)


def test_a_fill_may_not_spend_another_orders_reservation() -> None:
    """Reserved cash belongs to the order that reserved it.

    Two buys reserve $0.52 between them. The big one's per-fill rounding overshoots its
    own $0.03 fee reservation by a cent, and the cash for that cent was the small
    order's. Checking the account's TOTAL cash let it spend that; a fill may spend only
    what its own order still reserves, plus cash no order has claimed.
    """
    feed = [
        tob(1_000, ask=0.60, size=4),
        tob(2_000, ask=0.60, size=4),
        *[tob(2_000 + i * 1_000, bid=0.05, ask=0.09, size=4 * i) for i in range(1, 5)],
        tob(7_000, bid=0.05, ask=0.07, size=4),  # where the small order's limit finally crosses
    ]
    result = run(
        feed,
        {0: lambda ctx: (ctx.buy(4, 0.10), ctx.buy(1, 0.08))},
        venue="kalshi",
        initial_cash=0.52,
    )

    big, small = result.orders
    # The big order stops a cent short of its fourth fill instead of taking it.
    assert (big.status, big.filled) == ("rejected", 3.0)
    # ... and the small order's reservation is still there when its price crosses.
    assert (small.status, small.filled) == ("filled", 1.0)
    assert result.portfolio.cash >= 0.0


def test_a_solvent_position_can_always_be_liquidated() -> None:
    """An account holding shares and no cash must still be able to sell them.

    Reserving a sell's whole per-FILL fee in cash blocked that: $51.75 spent on 100
    shares left nothing to reserve, so the sale was refused. Per-fill fees come out of
    a sell's own proceeds; only the venue's order-level charge needs cash up front.
    """
    feed = [
        tob(1_000, ask=0.50, size=1_000),
        tob(2_000, ask=0.50, size=1_000),
        tob(3_000, bid=0.60, ask=0.70, size=1_000),
    ]
    result = run(
        feed,
        {0: lambda ctx: ctx.buy(100, 0.50), 1: lambda ctx: ctx.sell(100, 0.60)},
        venue="kalshi",
        initial_cash=51.75,
    )

    assert [(o.status, o.filled) for o in result.orders] == [("filled", 100.0), ("filled", 100.0)]
    assert result.portfolio.position == 0.0
    # $60 of proceeds less the $1.68 kalshi charges on that fill.
    assert result.portfolio.cash == pytest.approx(58.32)
    assert result.portfolio.fees_paid == pytest.approx(1.75 + 1.68)


def test_kalshi_taker_sell_with_sub_cent_price_credits_exact_net_cents() -> None:
    # Buy 1 share at $0.50 (debit $0.52 = $0.50 + $0.02 fee), then sell 1 share at $0.502
    # (credit $0.48 = $0.502 - $0.022 fee). Cash moves from $10.00 -> $9.48 -> $9.96.
    feed = [
        tob(1_000, bid=0.40, ask=0.50, size=10),
        tob(2_000, bid=0.40, ask=0.50, size=10),
        tob(3_000, bid=0.502, ask=0.55, size=10),
    ]
    strategy = Auditing(
        {0: lambda ctx: ctx.buy(1, 0.50), 1: lambda ctx: ctx.sell(1, 0.501)}
    )
    engine = Backtest(feed, strategy, venue="kalshi", initial_cash=10.0, config=WHOLE_LOT)
    strategy.engine = engine

    result = engine.run()

    assert [(f.side, f.price, f.size, f.fee) for f in result.fills] == [
        ("buy", 0.50, 1.0, 0.02),
        ("sell", 0.502, 1.0, 0.022),
    ]
    assert result.portfolio.cash == pytest.approx(9.96, abs=1e-12)
    assert result.portfolio.fees_paid == pytest.approx(0.042, abs=1e-12)
    assert_cash_is_conserved(engine)


def test_the_order_level_charge_is_reserved_as_a_constant() -> None:
    """A fixed per-order fee costs the same whatever the fills print at, so it is held
    back whole rather than estimated at the order's limit.

    Myriad charges 2% of every fill plus $0.0085 per order. A sell limited at $0.01 that
    fills at $0.60 pays thirty times the per-fill fee its limit implied, and that
    overshoot used to be taken out of the same reservation as the fixed fee — leaving
    the closing charge unfunded and free cash negative when the order was cancelled.
    """
    feed = [
        tob(1_000, bid=0.40, ask=0.50, size=1_000),
        tob(2_000, bid=0.40, ask=0.50, size=1_000),
        # Two crossing books: the first fill prints at the BID, sixty times the limit
        # the fee was estimated at, and it alone exhausts the estimate.
        tob(3_000, bid=0.60, ask=0.70, size=3),
        tob(4_000, bid=0.60, ask=0.70, size=6),
    ]
    strategy = Auditing(
        {
            0: lambda ctx: ctx.buy(2, 0.50),
            1: lambda ctx: ctx.sell(2, 0.01),
            3: lambda ctx: ctx.buy(1, 0.89),  # soaks up the proceeds, but not the fee
        }
    )
    engine = Backtest(feed, strategy, venue="myriad", initial_cash=1.50)
    strategy.engine = engine

    result = engine.run()

    sell, soak = result.orders[1], result.orders[2]
    assert (sell.status, sell.filled) == ("canceled", 1.5)
    # The soaking buy is refused because the cash it wants is the cash the sell's
    # closing charge is holding — which is exactly the point.
    assert (soak.status, soak.reject_reason) == ("rejected", "insufficient_cash")
    assert_cash_is_conserved(engine)


def assert_cash_is_conserved(engine: Backtest) -> None:
    """The account's whole cash story, checked from the outside.

    Three claims, and the engine has to satisfy all three at every moment a strategy
    can observe: cash is never negative; the cash no order has claimed is never
    negative either (so no fill has spent another order's reservation); and what the
    account says is reserved is exactly what its open orders still claim.
    """
    portfolio = engine.portfolio
    assert portfolio.cash >= -EPSILON, f"cash went negative: {portfolio.cash}"
    assert portfolio.available_cash >= -EPSILON, f"free cash: {portfolio.available_cash}"
    claimed = sum(
        (order.price * order.remaining if order.side == "buy" else 0.0)
        + order.reserved_fee
        + order.reserved_order_fee
        for order in engine.open_orders
    )
    assert portfolio.reserved_cash == pytest.approx(claimed, abs=EPSILON)
    offered = sum(o.remaining for o in engine.open_orders if o.side == "sell")
    assert portfolio.reserved_shares == pytest.approx(offered, abs=EPSILON)


class Auditing(Scripted):
    """A scripted strategy that re-checks the cash invariants on every event."""

    engine: Optional[Backtest] = None

    def on_event(self, ev: Event, ctx: object) -> None:  # type: ignore[override]
        super().on_event(ev, ctx)
        assert self.engine is not None
        assert_cash_is_conserved(self.engine)


# The scenarios where the account is tightest: fee rounding on both sides, two orders
# competing for one reservation, and a venue that charges per ORDER as well as per fill.
CASH_SCENARIOS: dict[str, tuple[list[Event], dict[int, Callable[[object], None]], dict[str, object]]] = {
    "fractional-sells-on-a-ceiling-venue": (
        [
            tob(1_000, bid=0.005, ask=0.02, size=100),
            tob(2_000, bid=0.005, ask=0.02, size=100),
            tob(3_000, bid=0.005, ask=0.02, size=100),
            *[tob(3_000 + i * 1_000, bid=0.02, ask=0.03, size=i) for i in range(1, 5)],
        ],
        {0: lambda ctx: ctx.buy(1, 0.02), 1: lambda ctx: ctx.sell(1, 0.01)},
        {"venue": "kalshi", "initial_cash": 0.04},
    ),
    "two-buys-sharing-the-last-cent": (
        [
            tob(1_000, ask=0.60, size=100),
            tob(2_000, ask=0.60, size=100),
            *[tob(2_000 + i * 1_000, ask=0.49, size=100 * i) for i in range(1, 5)],
            tob(7_000, ask=0.39, size=100),
        ],
        {0: lambda ctx: (ctx.buy(100, 0.50), ctx.buy(1, 0.40))},
        {"venue": "kalshi", "initial_cash": 52.17},
    ),
    "an-order-level-minimum-on-both-sides": (
        [tob(1_000), tob(2_000), tob(3_000, bid=0.53, ask=0.60, size=20)],
        {0: lambda ctx: ctx.buy(10, 0.50), 1: lambda ctx: ctx.sell(10, 0.53)},
        {"venue": "opinion", "initial_cash": 100.0},
    ),
    "a-fixed-per-order-fee-on-a-partial-sell": (
        [
            tob(1_000, bid=0.40, ask=0.50, size=1_000),
            tob(2_000, bid=0.40, ask=0.50, size=1_000),
            tob(3_000, bid=0.60, ask=0.70, size=3),
            tob(4_000, bid=0.60, ask=0.70, size=6),
        ],
        {
            0: lambda ctx: ctx.buy(2, 0.50),
            1: lambda ctx: ctx.sell(2, 0.01),
            3: lambda ctx: ctx.buy(1, 0.89),
        },
        {"venue": "myriad", "initial_cash": 1.50},
    ),
    "a-fully-invested-position-being-liquidated": (
        [
            tob(1_000, ask=0.50, size=1_000),
            tob(2_000, ask=0.50, size=1_000),
            tob(3_000, bid=0.60, ask=0.70, size=1_000),
        ],
        {0: lambda ctx: ctx.buy(100, 0.50), 1: lambda ctx: ctx.sell(100, 0.60)},
        {"venue": "kalshi", "initial_cash": 51.75},
    ),
    "a-book-replayed-after-another-book": (
        [
            tob(900, ask=0.60, size=100),
            tob(1_000, bid=0.40, ask=0.50, size=100),
            tob(1_000, bid=0.41, ask=0.70, size=100),
            tob(1_000, bid=0.40, ask=0.50, size=100),
        ],
        {0: lambda ctx: (ctx.buy(100, 0.55), ctx.buy(100, 0.55))},
        {"venue": "kalshi", "initial_cash": 200.0, "config": WHOLE_LOT},
    ),
    "a-bar-replayed-after-another-bar": (
        [
            candle(0, 0.50, 0.50, 0.50, 0.50, volume=400),
            candle(300_000, 0.50, 0.50, 0.50, 0.50, volume=400),
            candle(60_000, 0.50, 0.50, 0.50, 0.50, volume=0, resolution="5m"),
            candle(300_000, 0.50, 0.50, 0.50, 0.50, volume=400),
        ],
        {0: lambda ctx: ctx.buy(500, 0.60)},
        {"venue": "kalshi", "initial_cash": 400.0},
    ),
}


@pytest.mark.parametrize("name", sorted(CASH_SCENARIOS))
def test_cash_is_conserved_through_the_hardest_scenarios(name: str) -> None:
    feed, script, kwargs = CASH_SCENARIOS[name]
    strategy = Auditing(script)
    engine = Backtest(feed, strategy, **kwargs)  # type: ignore[arg-type]
    strategy.engine = engine

    engine.run()

    # And once more after the teardown, which settles the last order-level charges.
    assert_cash_is_conserved(engine)


def test_a_sell_without_a_position_is_rejected_v1_is_long_only() -> None:
    result = run([tob(1_000), tob(2_000)], {0: lambda ctx: ctx.sell(10, 0.40)})
    assert result.orders[0].reject_reason == "insufficient_position"


@pytest.mark.parametrize("place", ["buy", "sell"])
def test_an_order_past_the_model_share_bound_is_refused_in_the_run_log(
    place: str,
) -> None:
    """The fill model's share bound is a CALLER contract, and this is the caller. Before
    this check the oversized order passed intake and killed the run from inside the
    matching pass with a FillModelInputError, several events after the strategy bug that
    caused it (Opus L4 pass 5 F1). It is refused on BOTH sides where every other invalid
    order is refused — in the run log, with the run carrying on (Opus L4 pass 6 F1)."""
    result = run(
        [tob(1_000), tob(2_000)],
        {0: lambda ctx: getattr(ctx, place)(2_000_000_000, 0.50)},
    )

    assert result.orders[0].status == "rejected"
    assert result.orders[0].reject_reason == "invalid_order"
    assert result.fills == ()


@pytest.mark.parametrize("place", ["buy", "sell"])
@pytest.mark.parametrize("size", [0.0000005, 0.0000001, 5e-9], ids=["half", "tenth", "residue"])
def test_a_sub_micro_share_order_is_refused_in_the_run_log(place: str, size: float) -> None:
    """numeric(20,6) is the finest quantity the fill model can plan on, and a positive size
    below it floors to nothing. The model used to round it UP to a whole micro-share, so a
    5e-7 share order filled 1e-6 — double what it asked for, spending cash `_place` never
    reserved (Opus L4 review 7 F2). Flooring makes it unfillable instead, so intake refuses
    it here, on the same footing as every other unpriceable size, rather than letting a
    later matching pass raise FillModelInputError and kill the run."""
    result = run(
        [tob(1_000), tob(2_000)],
        {0: lambda ctx: getattr(ctx, place)(size, 0.50)},
    )

    assert result.orders[0].status == "rejected"
    assert result.orders[0].reject_reason == "invalid_order"
    assert result.fills == ()


def test_a_sub_micro_share_leftover_finishes_the_order_instead_of_killing_the_run() -> None:
    """`Order.remaining` is `size - filled` in floats, and `filled` accumulates one fill
    at a time. Near 2**26 shares a double's last place is 1.5e-8, so booking the last few
    micro-shares rounds: 67108864.000006 filled down to 67108864.000005 leaves 9.98e-7 —
    positive, but less than the grid's last place.

    The model now REFUSES such a size (Opus L4 review 7 F2), so an order left in that
    state would raise FillModelInputError out of the next matching pass and kill the whole
    run — the very failure the oversized-order check exists to prevent. There is nothing
    left that can fill, so the order is finished here instead.
    """
    size = 67_108_864.000006
    feed = [
        tob(1_000, bid=0.0000005, ask=0.000001, size=1.0),
        # Takes the whole displayed lot, leaving five micro-shares on the grid.
        tob(2_000, bid=0.0000005, ask=0.000001, size=67_108_864.0),
        # Takes five more, and the float residue lands below the grid's last place.
        tob(3_000, bid=0.0000005, ask=0.000001, size=67_108_864.000005),
        # The book that used to raise.
        tob(4_000, bid=0.0000005, ask=0.000001, size=1_000.0),
    ]
    result = run(feed, {0: lambda ctx: ctx.buy(size, 0.000002)}, config=WHOLE_LOT)

    order = result.orders[0]
    assert order.status == "filled"
    assert order.reject_reason is None
    assert 0 < order.remaining < 0.000001
    # The residue is not a share: nothing filled for it, and the order gave back what it
    # still reserved on the way out, exactly as a completed order does.
    assert order.filled == 67_108_864.000005
    assert order.reserved_fee == 0.0
    assert order.reserved_order_fee == 0.0


def test_an_order_of_exactly_one_micro_share_still_reaches_the_book() -> None:
    """The grid's last place is inside the domain: the smallest quantity that can fill."""
    result = run([tob(1_000), tob(2_000)], {0: lambda ctx: ctx.buy(0.000001, 0.50)})
    assert result.orders[0].reject_reason is None


def test_an_order_exactly_at_the_model_share_bound_still_reaches_the_book() -> None:
    """The bound itself is inside the domain: it is refused for cash, not for size."""
    result = run([tob(1_000), tob(2_000)], {0: lambda ctx: ctx.buy(999_999_999, 0.50)})
    assert result.orders[0].reject_reason == "insufficient_cash"


def test_reservations_stop_the_same_dollar_being_spent_twice() -> None:
    def both(ctx: object) -> None:
        ctx.buy(15_000, 0.50)  # 7_500 — fits
        ctx.buy(15_000, 0.50)  # would need another 7_500 — does not

    result = run([tob(1_000), tob(2_000)], {0: both})
    accepted, refused = result.orders
    assert accepted.reject_reason is None
    assert refused.status == "rejected"
    assert refused.reject_reason == "insufficient_cash"


def test_cancelling_frees_the_reservation() -> None:
    result = run(
        [tob(1_000), tob(2_000), tob(3_000)],
        {
            0: lambda ctx: ctx.buy(100, 0.30),  # never marketable against a 0.50 ask
            1: lambda ctx: ctx.cancel(ctx.open_orders[0].order_id),
            2: lambda ctx: ctx.buy(100, 0.50),
        },
    )
    assert result.orders[0].status == "canceled"
    assert result.portfolio.reserved_cash == 0.0


def test_orders_still_working_at_the_end_are_closed_out() -> None:
    result = run([tob(1_000), tob(2_000)], {0: lambda ctx: ctx.buy(100, 0.30)})
    assert result.orders[0].status == "canceled"
    assert result.portfolio.reserved_cash == 0.0
    assert result.portfolio.cash == 10_000.0


def test_the_order_minimum_fee_turns_a_thin_round_trip_negative() -> None:
    """Order-level fees are the caller's job and the engine was not doing it.

    Opinion publishes a $0.25 minimum PER ORDER on top of the per-fill rate. Buy 10 at
    $0.50 and sell at $0.53 and the per-fill fees alone report +$0.197 — a winning trade
    — while the published minimum makes the same round trip −$0.20 (Codex #1379 F6).
    """
    feed = [tob(1_000), tob(2_000), tob(3_000, bid=0.53, ask=0.60)]
    result = run(
        feed,
        {0: lambda ctx: ctx.buy(10, 0.50), 1: lambda ctx: ctx.sell(10, 0.53)},
        venue="opinion",
    )

    assert [(f.side, f.price, f.size) for f in result.fills] == [
        ("buy", 0.50, 10.0),
        ("sell", 0.53, 10.0),
    ]
    # Each order is one taker fill, and each fill pays the $0.25 minimum.
    assert result.portfolio.fees_paid == pytest.approx(0.50)
    assert result.portfolio.cash == pytest.approx(9_999.80)
    assert result.report()["total_return"] < 0


def test_an_opinion_buy_reserves_its_minimum_once() -> None:
    """The fill's own $0.25 covers the order floor, so exact cash is enough for one fill."""
    result = run(
        [tob(1_000), tob(2_000)],
        {0: lambda ctx: ctx.buy(10, 0.50)},
        venue="opinion",
        initial_cash=5.25,
    )

    assert result.orders[0].status == "filled"
    assert result.portfolio.fees_paid == pytest.approx(0.25)
    assert result.portfolio.cash == pytest.approx(0.0)


def test_a_sell_that_cannot_pay_its_order_fee_is_rejected_at_placement() -> None:
    """A sell is not free just because it brings cash in.

    Opinion charges $0.25 per ORDER, and it is charged the moment a sell that traded
    stops working — before, and regardless of, whether the proceeds covered it. A sell
    reserves that in cash like a buy does, so an account holding $0.20 cannot place one.
    """
    feed = [
        tob(1_000, bid=0.04, ask=0.05),
        tob(2_000, bid=0.04, ask=0.05),
        tob(3_000, bid=0.04, ask=0.05, size=4),
    ]
    result = run(
        feed,
        {0: lambda ctx: ctx.buy(10, 0.05), 1: lambda ctx: ctx.sell(10, 0.04)},
        venue="opinion",
        initial_cash=0.95,
    )

    buy, sell = result.orders
    assert buy.status == "filled"
    assert result.portfolio.position == 10.0  # the shares are there
    assert sell.status == "rejected"  # the $0.25 the sell would owe is not
    assert sell.reject_reason == "insufficient_cash"
    assert result.portfolio.cash >= 0.0
    assert result.portfolio.cash == pytest.approx(0.20)


def test_an_opinion_sell_pays_its_fill_fee_from_its_own_reservation() -> None:
    """The $0.25 a sell holds and the $0.25 its fill costs are the same money.

    $5.50 buys 10 at $0.50 plus $0.25, leaving $0.25 that the sell then reserves. The fill
    pays its fee from that reservation and its $0.10 of proceeds, so $0.10 remains.
    """
    feed = [tob(1_000), tob(2_000), tob(3_000, bid=0.10, ask=0.20)]
    result = run(
        feed,
        {0: lambda ctx: ctx.buy(10, 0.50), 1: lambda ctx: ctx.sell(1, 0.10)},
        venue="opinion",
        initial_cash=5.50,
    )

    assert [order.status for order in result.orders] == ["filled", "filled"]
    assert result.portfolio.fees_paid == pytest.approx(0.50)
    assert result.portfolio.cash == pytest.approx(0.10)
    assert result.portfolio.position == pytest.approx(9.0)
    assert result.portfolio.reserved_cash == pytest.approx(0.0)


@pytest.mark.parametrize(
    ("cash", "status", "reason", "filled", "left"),
    [
        # $0.25 + $0.19 of proceeds is short of the two $0.25 fees: nothing is taken.
        (0.25, "rejected", "insufficient_cash", 0.0, 0.25),
        # Six cents more covers both fees exactly.
        (0.31, "filled", None, 2.0, 0.0),
    ],
)
def test_an_opinion_sell_spends_its_reservation_only_once(
    cash: float, status: str, reason: Optional[str], filled: float, left: float
) -> None:
    """Walking two levels owes $0.25 twice, and the one reservation pays only the first."""
    engine = Backtest(
        [], Scripted({}), venue="opinion", initial_cash=cash, config=WHOLE_LOT
    )
    engine.portfolio.position = 10.0
    engine._place("sell", 2, 0.09, "GTC", 0, 1_000)
    order = engine.open_orders[0]

    book = Book(ts_recv=2_000, bids=[BookLevel(0.10, 1), BookLevel(0.09, 1)], asks=[])
    engine._match(book, 2_000, 1, {})

    assert (order.status, order.reject_reason, order.filled) == (status, reason, filled)
    assert engine.portfolio.cash == pytest.approx(left)
    assert engine.portfolio.position == pytest.approx(10.0 - filled)
    assert engine.portfolio.reserved_cash == pytest.approx(0.0)
    assert engine.portfolio.reserved_shares == pytest.approx(0.0)


def test_charging_a_fee_cash_cannot_cover_is_an_engine_error() -> None:
    """Reservations are what keep this unreachable; the guard is what proves it.

    Cash below zero is not a strategy outcome, it is an accounting bug, so it raises
    rather than being reported as a balance anyone could have had.
    """
    portfolio = Portfolio(initial_cash=0.10)
    with pytest.raises(RuntimeError, match="cash"):
        portfolio.charge_fee(0.25)
    assert portfolio.cash == 0.10  # nothing moved
    assert portfolio.fees_paid == 0.0


def test_the_final_sample_includes_the_fee_charged_at_shutdown() -> None:
    """Closing the orders still working at the end can move cash, and the report has to
    show it. An opinion sell that half-filled is cancelled when the feed runs out, and
    cancelling settles its $0.25 minimum — after the last equity sample was taken, so
    the report showed a gain the account never had."""
    feed = [tob(1_000), tob(2_000), tob(3_000, bid=0.53, ask=0.60, size=20)]
    result = run(
        feed,
        {0: lambda ctx: ctx.buy(10, 0.50), 1: lambda ctx: ctx.sell(10, 0.53)},
        venue="opinion",
        initial_cash=100.0,
    )

    assert result.orders[1].status == "canceled"  # 5 of 10 filled, then the feed ended
    assert result.portfolio.fees_paid == pytest.approx(0.50)
    # $97.15 of cash and 5 shares marked at the 0.565 mid — a loss, not a gain.
    assert result.portfolio.equity() == pytest.approx(99.975)
    assert result.equity_curve[-1].equity == pytest.approx(99.975)
    assert result.final_equity == pytest.approx(99.975)
    assert result.report()["total_return"] < 0


def test_an_order_that_never_filled_pays_no_order_level_fee() -> None:
    """A minimum applies to an order that TRADED. An order that never filled owes
    nothing, and charging it the floor would invent a cost the venue never took."""
    result = run(
        [tob(1_000), tob(2_000)], {0: lambda ctx: ctx.buy(10, 0.30)}, venue="opinion"
    )

    assert result.fills == ()
    assert result.portfolio.fees_paid == 0.0
    assert result.portfolio.cash == 10_000.0


# -- rule 3 through the engine: one displayed lot, one fill ----------------------


def test_a_displayed_lot_is_not_refilled_while_the_book_stands() -> None:
    """Only a different ask can supply the second order after the first drains the lot."""
    feed = [
        # Both orders are placed here, so the lot they compete for belongs to a book
        # NEITHER of them caused (see the causal-ordering test above).
        tob(900, ask=0.50, size=30),
        tob(1_000, ask=0.50, size=30),
        trade(1_500),
        trade(1_600),
        tob(1_700, ask=0.50, size=30),
        tob(1_800, ask=0.49, size=30),
    ]
    result = run(
        feed,
        {0: lambda ctx: (ctx.buy(30, 0.50), ctx.buy(30, 0.51))},
        config=WHOLE_LOT,
    )
    # Order 2 rests through the prints and the republished ask. The new ask crosses
    # its limit, so the maker fills at 0.51 even though the consumed level is 0.49.
    assert [(f.order_id, f.ts, f.size, f.price, f.rule) for f in result.fills] == [
        ("o1", 1_000, 30.0, 0.50, "marketable_walk"),
        ("o2", 1_800, 30.0, 0.51, "resting_cross"),
    ]


def test_a_republished_ask_only_allows_each_order_its_share_of_growth() -> None:
    """Paper matcher parity: subtract each order's own takes from its quarter."""
    feed = [
        tob(1_000, size=100),
        tob(2_000, size=100),
        tob(2_000, bid=0.41, size=100),  # Only the other side changed.
        tob(3_000, size=140),
        tob(4_000, size=140),
    ]
    result = run(feed, {0: lambda ctx: ctx.buy(200, 0.60)}, at_start=lambda ctx: ctx.buy(200, 0.60))

    assert [(f.order_id, f.ts, f.size) for f in result.fills] == [
        ("o1", 1_000, 25.0),
        ("o2", 2_000, 25.0),
        ("o1", 3_000, 10.0),
        ("o2", 3_000, 10.0),
    ]


def test_a_later_order_can_take_only_the_shared_remainder() -> None:
    result = run(
        [tob(1_000, size=30), tob(2_000, size=30)],
        {0: lambda ctx: ctx.buy(100, 0.60)},
        at_start=lambda ctx: ctx.buy(100, 0.60),
        config=FillModelConfig(participation_cap=0.8),
    )

    assert [(f.order_id, f.size) for f in result.fills] == [("o1", 24.0), ("o2", 6.0)]


def test_a_shrinking_ask_clips_memory_and_withdrawal_clears_it() -> None:
    feed = [
        tob(1_000, size=100),
        tob(2_000, size=10),  # Only ten of the original 25 taken shares remain.
        tob(3_000, size=100),
        replace(tob(4_000), ask_size=None),  # Unknown size proves no withdrawal.
        tob(5_000, size=100),
        replace(tob(6_000), ask=None, ask_size=None),
        tob(7_000, size=100),
    ]
    result = run(feed, {}, at_start=lambda ctx: ctx.buy(200, 0.60))

    assert [(f.ts, f.size) for f in result.fills] == [(1_000, 25), (3_000, 15), (7_000, 25)]


def test_a_resting_sell_remembers_the_bid_even_when_it_fills_at_its_limit() -> None:
    feed = [
        tob(1_000, bid=0.50, ask=0.50, size=100),
        tob(2_000, bid=0.50, ask=0.50, size=20),
        tob(3_000, bid=0.51, ask=0.55, size=20),
        tob(4_000, bid=0.51, ask=0.56, size=20),
        tob(5_000, bid=0.50, ask=0.56, size=20),
    ]
    result = run(feed, {0: lambda ctx: ctx.sell(25, 0.45)}, at_start=lambda ctx: ctx.buy(25, 0.50))

    assert [(f.ts, f.size, f.price) for f in result.fills] == [
        (1_000, 25, 0.50),
        (2_000, 5, 0.50),
        (3_000, 5, 0.45),
        (5_000, 5, 0.45),
    ]


def test_a_quote_on_the_same_price_grid_keeps_its_micro_share_allowance() -> None:
    feed = [
        tob(1_000, bid=0.20, ask=0.30, size=0.000996),
        tob(2_000, bid=0.20, ask=0.1 + 0.2, size=0.000999),
        tob(3_000, bid=0.20, ask=0.30, size=0.001),
    ]
    result = run(feed, {}, at_start=lambda ctx: ctx.buy(1, 0.40))

    assert [(f.ts, f.size) for f in result.fills] == [(1_000, 0.000249), (3_000, 0.000001)]


def test_a_trade_print_does_not_renew_an_orders_participation_allowance() -> None:
    """A trade print supplies no new depth (Codex #1379 F5).

    A 100-share buy takes its quarter of a 100-share ask on the first evaluation. Three
    more trade events against that UNCHANGED book each handed it a fresh quarter, so the
    25% per-order cap became 100% without a single book update.
    """
    feed = [
        tob(1_000, ask=0.50, size=100),
        trade(1_050),  # the buy is placed HERE: the standing book did not cause it
        trade(1_100),
        trade(1_200),
        trade(1_300),
    ]
    result = run(feed, {1: lambda ctx: ctx.buy(100, 0.60)})

    assert [(f.ts, f.size) for f in result.fills] == [(1_100, 25.0)]
    assert result.orders[0].filled == 25.0


def test_a_replayed_book_row_does_not_restore_the_liquidity_it_already_supplied() -> None:
    """The same page downloaded twice is one book, not two (Codex #1379 F4).

    Every tob row used to clear the consumption ledger, even one repeating the timestamp
    AND the ladder it just carried, so a duplicate download or an overlapping archive
    let one displayed lot fill two orders. White-box: the causal-ordering rule now bars
    an order from the book that caused it, and a replayed page arrives next to the one
    it repeats, so the ledger itself is what has to be pinned.
    """
    engine = Backtest([], Scripted({}), venue="sxbet")
    row = tob(1_000, ask=0.50, size=100)
    engine._absorb(row)
    engine._consumed = {"ask": {0.50: 100.0}}  # the lot this book has already supplied

    engine._absorb(row)  # the same page again: a duplicate download, not a fresh lot
    assert engine._consumed == {"ask": {0.50: 100.0}}

    engine._absorb(tob(1_100, ask=0.50, size=100))
    assert engine._consumed == {"ask": {0.50: 100.0}}

    engine._absorb(tob(1_200, ask=0.51, size=100))
    assert engine._consumed == {}


# -- rule 5 through the engine: staleness ---------------------------------------


@pytest.mark.parametrize(
    "trade_ts,expect_fill",
    [(31_001, False), (31_000, True)],
    ids=["31001ms-old-book-skips", "30000ms-old-book-still-fills"],
)
def test_the_staleness_bound_is_strict_end_to_end(trade_ts: int, expect_fill: bool) -> None:
    # The buy is placed on the first print, not on the book: an order never fills
    # against the book that caused it, so only a book it did not cause can go stale
    # under it.
    feed = [tob(1_000), trade(1_100), trade(trade_ts)]
    result = run(feed, {1: lambda ctx: ctx.buy(100, 0.50)})
    assert bool(result.fills) is expect_fill
    assert result.stale_skips == (0 if expect_fill else 1)
    assert result.orders[0].status == ("filled" if expect_fill else "canceled")


# -- the candle path ------------------------------------------------------------

# Bar 2 is the one with a range: open 0.62, high 0.65, low 0.40, close 0.55. A resting
# buy at 0.42 can only fill at the low; a resting sell at 0.63 only at the high.
CANDLE_FEED = [
    candle(0, 0.62, 0.62, 0.62, 0.62),
    candle(60_000, 0.62, 0.62, 0.62, 0.62),
    candle(120_000, 0.62, 0.65, 0.40, 0.55),
]
CANDLE_SCRIPT = {
    0: lambda ctx: ctx.buy(100, 0.99),  # marketable: fills at bar 1's open mark
    1: lambda ctx: (ctx.sell(50, 0.63), ctx.buy(50, 0.42)),
}


def test_a_candle_only_feed_fills_at_the_next_bars_open() -> None:
    result = run(CANDLE_FEED, CANDLE_SCRIPT, config=WHOLE_LOT)
    first = result.fills[0]
    # The next bar's OPEN price, stamped at that bar's CLOSE (120,000): the whole bar,
    # its open included, is only knowable once it has closed.
    assert (first.ts, first.price, first.size) == (120_000, 0.62, 100.0)


def test_the_default_path_visits_the_low_before_the_high() -> None:
    """Stops before targets: a long position's drawdown is walked before its extension."""
    result = run(CANDLE_FEED, CANDLE_SCRIPT, config=WHOLE_LOT)
    # Both marks belong to the bar closing at 180,000, so both fills are stamped there;
    # the ORDER of the fills is what records which extreme was visited first.
    intrabar = [(f.order_id, f.ts, f.price) for f in result.fills[1:]]
    assert intrabar == [("o3", 180_000, 0.42), ("o2", 180_000, 0.63)]


def test_adaptive_path_visits_the_extreme_nearer_the_open_first() -> None:
    # Open 0.62 sits 0.03 under the high and 0.22 over the low, so the high is likelier
    # to have come first. Likelier — not proven; the default stays pessimistic.
    result = run(CANDLE_FEED, CANDLE_SCRIPT, config=WHOLE_LOT, adaptive_path=True)
    intrabar = [(f.order_id, f.ts, f.price) for f in result.fills[1:]]
    assert intrabar == [("o2", 180_000, 0.63), ("o3", 180_000, 0.42)]


@pytest.mark.parametrize(
    "kwargs",
    [{"true_candle": False}, {"quality": "partial"}, {"quality": "suspect"}, {"quality": "mixed"}],
    ids=["reconstructed", "partial", "suspect", "mixed"],
)
def test_a_degraded_bar_trades_close_only_and_is_counted(kwargs: dict[str, object]) -> None:
    feed = [
        CANDLE_FEED[0],
        CANDLE_FEED[1],
        candle(120_000, 0.62, 0.65, 0.40, 0.55, **kwargs),  # type: ignore[arg-type]
    ]
    result = run(feed, CANDLE_SCRIPT, config=WHOLE_LOT)
    # Only the entry fill survives: the bar's high and low were inferred, so neither the
    # 0.42 buy nor the 0.63 sell may be filled against them.
    assert [f.ts for f in result.fills] == [120_000]
    assert result.degraded_bars == 1


def test_a_bars_volume_is_the_only_liquidity_it_evidences() -> None:
    # 40 shares of volume, split across four marks, is 10 per mark — and the default
    # 0.25 participation cap takes a quarter of that.
    feed = [
        candle(0, 0.50, 0.50, 0.50, 0.50, volume=40),
        candle(60_000, 0.50, 0.50, 0.50, 0.50, volume=40),
    ]
    result = run(feed, {0: lambda ctx: ctx.buy(100, 0.50)})
    assert sum(f.size for f in result.fills) == pytest.approx(2.5)


def test_a_replayed_bar_does_not_supply_its_volume_again() -> None:
    """A bar downloaded twice is one bar, exactly as a book row downloaded twice is one
    book. Five copies of a 400-volume bar used to walk their marks five times over and
    fill 500 shares — five bars' worth of trading from one bar's evidence."""
    replayed = candle(60_000, 0.50, 0.50, 0.50, 0.50, volume=400)
    feed = [candle(0, 0.50, 0.50, 0.50, 0.50, volume=400), *[replayed] * 5]

    result = run(feed, {0: lambda ctx: ctx.buy(500, 0.60)})

    # 400 of volume over four marks, a quarter of each: 100 shares, once.
    assert sum(f.size for f in result.fills) == 100.0
    assert len(result.fills) == 4


def test_a_book_replayed_after_another_book_is_still_a_replay() -> None:
    """Identity has to remember more than the last observation.

    An archive that overlaps another can deliver A, B, A — the same page again after a
    different one at the same timestamp. Comparing only with the previous book made that
    third row look new, and it handed back a lot the first copy had already supplied.
    """
    a = tob(1_000, bid=0.40, ask=0.50, size=100)
    b = tob(1_000, bid=0.41, ask=0.70, size=100)  # a different ladder, same timestamp
    feed = [tob(900, ask=0.60, size=100), a, b, a]

    result = run(
        feed,
        {0: lambda ctx: (ctx.buy(100, 0.55), ctx.buy(100, 0.55))},
        config=WHOLE_LOT,
    )

    # The 100-share lot at 1,000 fills one order, and the replay supplies nothing.
    assert [(f.order_id, f.size) for f in result.fills] == [("o1", 100.0)]
    assert result.orders[1].status == "canceled"


def test_identity_survives_a_burst_of_books_at_one_timestamp() -> None:
    """A burst of quotes cannot push a replay out of memory.

    Sixty-four distinct books can arrive under one timestamp, and a memory bounded by
    COUNT forgot the first of them just in time for its replay to look new: the lot it
    had already supplied filled a second order, and the order placed on it filled
    against its own cause.
    """
    a = tob(1_000, bid=0.40, ask=0.50, size=100)
    burst = [tob(1_000, bid=0.41, ask=0.70 + i / 1_000, size=100) for i in range(64)]
    feed = [tob(900, ask=0.60, size=100), a, *burst, a]

    result = run(
        feed,
        {
            0: lambda ctx: (ctx.buy(100, 0.55), ctx.buy(100, 0.55)),
            1: lambda ctx: ctx.buy(100, 0.55),  # placed ON a: never fills against it
        },
        config=WHOLE_LOT,
    )

    assert [(f.order_id, f.size) for f in result.fills] == [("o1", 100.0)]
    assert [o.status for o in result.orders] == ["filled", "canceled", "canceled"]


def test_identity_survives_more_than_five_thousand_books_at_one_timestamp() -> None:
    """Even a large burst must preserve liquidity and causal protection in full."""
    a = tob(1_000, bid=0.40, ask=0.50, size=100)
    burst = [tob(1_000, bid=0.41, ask=0.70 + i / 100_000, size=100) for i in range(5_000)]
    feed = [tob(900, ask=0.60, size=100), a, *burst, a]

    result = run(
        feed,
        {
            0: lambda ctx: (ctx.buy(100, 0.55), ctx.buy(100, 0.55)),
            1: lambda ctx: ctx.buy(100, 0.55),
        },
        config=WHOLE_LOT,
    )

    assert [(f.order_id, f.size) for f in result.fills] == [("o1", 100.0)]
    assert [o.status for o in result.orders] == ["filled", "canceled", "canceled"]


def test_an_orders_cause_survives_intervening_evaluations() -> None:
    """The matcher must remember an order's cause independently of replay filtering."""
    engine = Backtest([], Scripted({}), venue="sxbet", config=WHOLE_LOT)
    engine._absorb(tob(1_000, ask=0.50, size=100))
    cause = engine._book
    engine._place("buy", 100, 0.55, "GTC", 0, 1_000)
    engine._absorb(tob(1_000, ask=0.70, size=100))
    engine._match(engine._book, 1_000, 1, {})

    engine._match(cause, 1_000, 2, {})

    assert engine._fills == []
    assert engine.open_orders[0].filled == 0.0


def test_identity_memory_retains_the_previous_timestamp_across_a_gap() -> None:
    """A gap longer than staleness must not evict the immediately previous batch."""
    a = tob(1_000, ask=0.50, size=100)
    b = tob(32_000, ask=0.70, size=100)
    feed = [tob(900, ask=0.60, size=100), a, b, a]
    result = run(
        feed,
        {0: lambda ctx: (ctx.buy(100, 0.55), ctx.buy(100, 0.55))},
        config=WHOLE_LOT,
    )

    assert [(f.order_id, f.size) for f in result.fills] == [("o1", 100.0)]


def test_identity_memory_expires_only_observations_outside_the_causal_window() -> None:
    """Keep both recent batches and the staleness window, then release older memory."""
    engine = Backtest([], Scripted({}), venue="sxbet")
    for ts in (1_000, 10_000, 20_000, 31_000):
        engine._absorb(tob(ts))
    assert set(engine._seen.values()) == {1_000, 10_000, 20_000, 31_000}

    engine._absorb(tob(31_001))
    assert set(engine._seen.values()) == {10_000, 20_000, 31_000, 31_001}

    engine._absorb(tob(100_000))
    assert set(engine._seen.values()) == {31_001, 100_000}


def test_twenty_thousand_advancing_books_complete_within_three_seconds() -> None:
    """Pruning an unexpired window must not copy all prior identities per event."""
    engine = Backtest([tob(ts) for ts in range(20_000)], Scripted({}), venue="sxbet")

    started = perf_counter()
    result = engine.run()
    elapsed = perf_counter() - started

    assert result.counts_by_kind == {"tob": 20_000}
    assert elapsed < 3.0, f"20,000 advancing books took {elapsed:.3f}s"


def test_identity_pruning_forgets_expired_out_of_order_arrivals() -> None:
    """Older arrivals may wait behind a newer one, but expire when it does."""
    engine = Backtest([], Scripted({}), venue="sxbet")
    for ts in (1_000, 10_000, 5_000, 35_001):
        engine._absorb(tob(ts))
    assert 1_000 not in engine._seen.values()
    assert {10_000, 35_001} <= set(engine._seen.values())

    engine._absorb(tob(40_001))
    assert set(engine._seen.values()) == {35_001, 40_001}
    engine._absorb(tob(5_000))
    assert set(engine._seen.values()) == {35_001, 40_001}


@pytest.mark.parametrize("resume", [False, True])
def test_expired_rows_skip_callbacks_and_cannot_fill_against_a_future_book(resume: bool) -> None:
    """The review's fourth callback must never place an order on discarded input."""
    feed = [
        tob(1_000, ask=0.80),
        tob(32_000, ask=0.80),
        tob(63_000, ask=0.50),
        tob(1_000, ask=0.80),
        tob(2_000, ask=0.90),
    ]
    # Also verify that the next accepted row can deliver and place an order normally.
    if resume:
        feed.extend([tob(64_000, ask=0.90), tob(65_000, ask=0.50)])
    strategy = Scripted({3: lambda ctx: ctx.buy(10, 0.60)})
    result = Backtest(feed, strategy, venue="sxbet").run()

    expected_fills = [(65_000, 65_000, 10.0)] if resume else []
    assert [(f.ts, f.book_ts, f.size) for f in result.fills] == expected_fills
    accepted_ts = [1_000, 32_000, 63_000] + ([64_000, 65_000] if resume else [])
    assert strategy.seen == [("tob", ts) for ts in accepted_ts]
    assert [point.ts for point in result.equity_curve] == accepted_ts
    assert len(result.orders) == int(resume)
    assert result.end_ts == accepted_ts[-1]
    assert result.discarded_rows == 2
    assert result.replayed_rows == 0


@pytest.mark.parametrize("kind", ["trade", "candle"])
def test_late_trades_and_candles_cannot_fill_against_a_future_book(kind: str) -> None:
    """Codex L7 pass 6 F1/F2: availability time gates every kind before matching."""
    late = {
        "trade": [trade(1_000, 0.80), trade(2_000, 0.90)],
        "candle": [
            candle(59_000, 0.80, 0.80, 0.80, 0.80, resolution="1s"),
            candle(60_000, 0.90, 0.90, 0.90, 0.90, resolution="1s"),
        ],
    }
    feed = [
        tob(1_000, ask=0.80),
        tob(32_000, ask=0.80),
        tob(63_000, ask=0.50),
        *late[kind],
    ]
    strategy = Scripted({3: lambda ctx: ctx.buy(10, 0.60)})
    result = Backtest(feed, strategy, venue="sxbet").run()

    assert result.fills == ()
    assert result.orders == ()
    assert strategy.seen == [("tob", 1_000), ("tob", 32_000), ("tob", 63_000)]
    assert [point.ts for point in result.equity_curve] == [1_000, 32_000, 63_000]
    assert result.portfolio.mark == pytest.approx(0.45)
    assert result.end_ts == 63_000
    assert result.discarded_rows == 2
    assert result.replayed_rows == 0
    assert result.counts_by_kind == {"tob": 3, kind: 2}
    assert result.counts_by_quality == {"ok": 2}


@pytest.mark.parametrize("latest_kind", ["tob", "trade", "candle"])
@pytest.mark.parametrize("late_kind", ["tob", "trade", "candle"])
def test_late_rows_are_discarded_before_identity_checks(latest_kind: str, late_kind: str) -> None:
    """A remembered repeat is late even when a different event kind advanced time."""
    old = {
        "tob": tob(62_000),
        "trade": trade(62_000),
        "candle": candle(61_000, 0.50, 0.50, 0.50, 0.50, resolution="1s"),
    }[late_kind]
    latest = {
        "tob": tob(63_000),
        "trade": trade(63_000),
        "candle": candle(62_000, 0.50, 0.50, 0.50, 0.50, resolution="1s"),
    }[latest_kind]
    strategy = Scripted({})
    result = Backtest([old, latest, old], strategy, venue="sxbet").run()

    assert result.discarded_rows == 1
    assert result.replayed_rows == 0
    assert strategy.seen == [(late_kind, 62_000), (latest_kind, 63_000)]
    assert [point.ts for point in result.equity_curve] == [62_000, 63_000]
    assert result.duration_ms == 1_000


def test_an_in_order_mixed_feed_preserves_equal_timestamp_arrival_order() -> None:
    """Candle availability is its close; ties still deliver in the input's order."""
    feed = [
        tob(1_000, ask=0.80),
        trade(2_000),
        candle(1_000, 0.60, 0.60, 0.60, 0.60, resolution="1s"),
        tob(2_000, ask=0.50),
        trade(3_000, 0.70),
    ]
    strategy = Scripted({0: lambda ctx: ctx.buy(10, 0.60)})
    result = Backtest(feed, strategy, venue="sxbet").run()

    assert strategy.seen == [
        ("tob", 1_000), ("trade", 2_000), ("candle", 2_000),
        ("tob", 2_000), ("trade", 3_000),
    ]
    assert [(f.ts, f.book_ts, f.size) for f in result.fills] == [(2_000, 2_000, 10.0)]
    assert [point.ts for point in result.equity_curve] == [1_000, 2_000, 2_000, 2_000, 3_000]
    assert result.portfolio.cash == 9_995.0
    assert result.final_equity == 10_002.0
    assert result.discarded_rows == result.replayed_rows == 0


def test_a_replayed_book_skips_matching_delivery_and_sampling() -> None:
    """An order placed on a print must wait past a duplicate for new information."""
    row = tob(1_000)
    strategy = Scripted({1: lambda ctx: ctx.buy(10, 0.60)})
    result = Backtest([row, trade(1_000), row, tob(2_000)], strategy, venue="sxbet").run()

    assert [(f.ts, f.book_ts, f.size) for f in result.fills] == [(2_000, 2_000, 10.0)]
    assert strategy.seen == [("tob", 1_000), ("trade", 1_000), ("tob", 2_000)]
    assert [point.ts for point in result.equity_curve] == [1_000, 1_000, 2_000]
    assert result.replayed_rows == 1
    assert result.discarded_rows == 0


@pytest.mark.parametrize("intervening_book", [False, True])
def test_a_changed_last_price_is_delivered_and_fills_only_on_the_next_book(
    intervening_book: bool,
) -> None:
    """Codex L7 pass 6 F3: a new signal must survive an unchanged liquidity identity."""
    class OnLastPrice(Strategy):
        def __init__(self) -> None:
            self.seen: list[Event] = []

        def on_event(self, ev: Event, ctx: object) -> None:  # type: ignore[override]
            self.seen.append(ev)
            if isinstance(ev, TobEvent) and ev.last == 0.60:
                # The signal's own ladder is causal, so this order waits for a new book.
                ctx.buy(10, 0.60)

    first = replace(tob(1_000), last=0.40)
    changed = replace(first, last=0.60)
    middle = [tob(1_000, bid=0.41)] if intervening_book else []
    feed = [first, *middle, changed, trade(1_000), tob(2_000)]
    strategy = OnLastPrice()
    result = Backtest(feed, strategy, venue="sxbet").run()

    assert strategy.seen == feed
    assert result.replayed_rows == 0
    assert [point.ts for point in result.equity_curve] == (
        [1_000] * (3 + int(intervening_book)) + [2_000]
    )
    assert len(result.orders) == 1
    assert result.orders[0].placed_ts == 1_000
    assert [(f.ts, f.book_ts, f.size) for f in result.fills] == [(2_000, 2_000, 10.0)]


@pytest.mark.parametrize("intervening_book", [False, True])
@pytest.mark.parametrize("change", [{"last": 0.60}, {"mid": 0.60}, {"mechanism": "poll"}])
def test_changed_book_fields_do_not_renew_liquidity(
    change: dict[str, object], intervening_book: bool
) -> None:
    """A signal-only update is delivered, but cannot restore a lot or participation."""
    first = tob(1_000, size=100)
    changed = replace(first, **change)
    middle = [tob(1_000, ask=0.80, size=100)] if intervening_book else []
    feed = [first, *middle, changed, trade(1_000)]
    strategy = Scripted({}, at_start=lambda ctx: ctx.buy(100, 0.60))
    result = Backtest(feed, strategy, venue="sxbet").run()

    assert strategy.seen == [(ev.k, ev.ts) for ev in feed]
    assert result.replayed_rows == 0
    assert len(result.equity_curve) == len(feed)
    assert [(f.book_ts, f.size) for f in result.fills] == [(1_000, 25.0)]
    assert result.portfolio.cash == 9_987.5
    assert result.equity_curve[-2].mark == pytest.approx(change.get("mid", 0.45))


def test_a_changed_book_signal_cannot_trigger_a_fill_on_the_retained_book() -> None:
    """A repeated ladder cannot trigger matching even when another book is retained."""
    first = tob(1_000, ask=0.80)
    feed = [
        first, tob(1_000), trade(1_000), replace(first, last=0.60), tob(2_000)
    ]
    strategy = Scripted({2: lambda ctx: ctx.buy(10, 0.60)})
    result = Backtest(feed, strategy, venue="sxbet").run()

    assert len(strategy.seen) == 5
    assert result.replayed_rows == 0
    assert [(f.ts, f.book_ts, f.size) for f in result.fills] == [(2_000, 2_000, 10.0)]


@pytest.mark.parametrize("change", [
    {"quality": "suspect"}, {"source": "archive"},
    {"source_type": "book-derived"}, {"is_true_candle": False},
])
def test_changed_candle_fields_are_delivered_without_reusing_volume(
    change: dict[str, object],
) -> None:
    """Provenance and quality are event information, not evidence of more volume."""
    first = candle(0, 0.50, 0.50, 0.50, 0.50, volume=400)
    changed = replace(first, **change)
    strategy = Scripted({}, at_start=lambda ctx: ctx.buy(500, 0.60))
    result = Backtest([first, changed], strategy, venue="sxbet").run()

    assert strategy.seen == [("candle", 60_000), ("candle", 60_000)]
    assert result.replayed_rows == 0
    assert [point.ts for point in result.equity_curve] == [60_000, 60_000]
    assert sum(f.size for f in result.fills) == 100.0
    assert len(result.fills) == 4


def test_changed_candle_quality_cannot_trigger_a_fill_on_the_retained_book() -> None:
    """Mixed feeds also treat changed candle metadata as information without a new lot."""
    first = candle(0, 0.50, 0.50, 0.50, 0.50)
    feed = [tob(60_000), first, replace(first, quality="suspect"), tob(61_000)]
    strategy = Scripted({1: lambda ctx: ctx.buy(10, 0.60)})
    result = Backtest(feed, strategy, venue="sxbet").run()

    assert strategy.seen == [
        ("tob", 60_000), ("candle", 60_000), ("candle", 60_000), ("tob", 61_000)
    ]
    assert result.replayed_rows == 0
    assert [point.ts for point in result.equity_curve] == [60_000, 60_000, 60_000, 61_000]
    assert [(f.ts, f.book_ts, f.size) for f in result.fills] == [(61_000, 61_000, 10.0)]


@pytest.mark.parametrize("row", [
    tob(1_000), trade(1_000), candle(0, 0.50, 0.50, 0.50, 0.50, resolution="1s"),
], ids=["tob", "trade", "candle"])
def test_exact_event_repeats_skip_delivery_and_sampling(row: Event) -> None:
    """A reconstructed replay stays a duplicate after a different event at the same time."""
    strategy = Scripted({1: lambda ctx: ctx.buy(10, 0.60)})
    result = Backtest([row, trade(1_000, 0.70), replace(row)], strategy, venue="sxbet").run()

    assert strategy.seen == [(row.k, 1_000), ("trade", 1_000)]
    assert [point.ts for point in result.equity_curve] == [1_000, 1_000]
    assert result.portfolio.mark == 0.70
    assert result.fills == ()
    assert result.replayed_rows == 1
    assert result.discarded_rows == 0
    assert result.counts_by_kind == (
        {"trade": 3} if isinstance(row, TradeEvent) else {row.k: 2, "trade": 1}
    )


@pytest.mark.parametrize("with_book", [False, True])
def test_rejected_candles_skip_delivery_marking_and_sampling(with_book: bool) -> None:
    """Replay rejection precedes marks and callbacks on both candle and mixed feeds."""
    old = candle(0, 0.50, 0.50, 0.50, 0.50)
    latest = candle(120_000, 0.70, 0.70, 0.70, 0.70)
    accepted = [old, candle(60_000, 0.60, 0.60, 0.60, 0.60), latest]
    # A real book disables candle matching, but must not disable replay rejection.
    if with_book:
        accepted.insert(0, tob(1_000))
    strategy = Scripted({})
    result = Backtest([*accepted, old, latest], strategy, venue="sxbet").run()

    expected_seen = ([("tob", 1_000)] if with_book else []) + [
        ("candle", 60_000), ("candle", 120_000), ("candle", 180_000)
    ]
    assert strategy.seen == expected_seen
    assert [point.ts for point in result.equity_curve] == [ts for _, ts in expected_seen]
    assert result.portfolio.mark == 0.70
    assert result.replayed_rows == 1
    assert result.discarded_rows == 1


def test_an_expired_replay_cannot_restore_liquidity() -> None:
    """An observation older than the memory window cannot become a fresh lot."""
    a = tob(1_000, ask=0.50, size=100)
    feed = [
        tob(900, ask=0.60, size=100),
        a,
        tob(32_000, ask=0.70, size=100),
        tob(63_000, ask=0.70, size=100),
        a,
    ]
    result = run(
        feed,
        {0: lambda ctx: (ctx.buy(100, 0.55), ctx.buy(100, 0.55))},
        config=WHOLE_LOT,
    )

    assert [(f.order_id, f.size) for f in result.fills] == [("o1", 100.0)]


def test_a_bar_replayed_after_another_bar_is_still_a_replay() -> None:
    """The same memory, for bars: a five-minute bar between two copies of one minute bar
    used to make the second copy look new and supply its volume again."""
    minute = candle(300_000, 0.50, 0.50, 0.50, 0.50, volume=400)
    five = candle(60_000, 0.50, 0.50, 0.50, 0.50, volume=0, resolution="5m")
    feed = [candle(0, 0.50, 0.50, 0.50, 0.50, volume=400), minute, five, minute]

    result = run(feed, {0: lambda ctx: ctx.buy(500, 0.60)})

    assert sum(f.size for f in result.fills) == 100.0


def test_every_mark_of_a_bar_supplies_its_own_share_of_the_volume() -> None:
    """A bar's four marks are four book updates, even when two of them repeat a price.

    The marks all carry the bar's close stamp, so identifying an evaluation by the book
    alone made a FLAT bar look like one update repeated four times: the order took a
    quarter of one mark and nothing more.
    """
    flat = [
        candle(0, 0.50, 0.50, 0.50, 0.50, volume=400),
        candle(60_000, 0.50, 0.50, 0.50, 0.50, volume=400),
    ]
    # 400 of volume over four marks is 100 each, and the default cap takes a quarter of
    # every one of them: 25 four times over, not 25 once.
    result = run(flat, {0: lambda ctx: ctx.buy(200, 0.60)})
    assert [f.size for f in result.fills] == [25.0, 25.0, 25.0, 25.0]

    # A degraded bar walks ONE mark, which therefore carries the whole bar's volume.
    degraded = [
        candle(0, 0.50, 0.50, 0.50, 0.50, volume=400),
        candle(60_000, 0.50, 0.55, 0.45, 0.50, volume=400, quality="partial"),
    ]
    assert [f.size for f in run(degraded, {0: lambda ctx: ctx.buy(200, 0.60)}).fills] == [100.0]


def test_a_bar_already_running_when_the_order_arrived_cannot_fill_it() -> None:
    """A mixed trade/candle feed must not fill an order from before it existed.

    The trade at 45,000 ms places the buy; the minute bar that OPENED at 0 ms then
    filled it at that bar's open price, stamped 0 ms — a fill 45 seconds before the
    order was placed (Codex #1379 F1). A bar already running at placement says nothing
    about where the order sat in it, so it is not a fill the order could have had.
    """
    feed = [
        trade(45_000),
        candle(0, 0.50, 0.50, 0.50, 0.50),  # window 0 -> 60,000: already running
        candle(60_000, 0.50, 0.50, 0.50, 0.50),  # window 60,000 -> 120,000: after placement
    ]
    result = run(feed, {0: lambda ctx: ctx.buy(100, 0.60)}, config=WHOLE_LOT)

    # Only the bar that opened AFTER the order fills it, stamped at its close.
    assert [(f.ts, f.price, f.size) for f in result.fills] == [(120_000, 0.50, 100.0)]


@pytest.mark.parametrize("volume", [0.0, None], ids=["zero-volume", "missing-volume"])
def test_a_bar_that_records_no_volume_evidences_no_liquidity(volume: Optional[float]) -> None:
    """No traded volume is evidence that nothing traded, not that anything could.

    Both zero and missing volume used to select an INFINITE synthetic level, so a bar
    that recorded no trading filled an order of any size at all (Codex #1379 F3).
    """
    feed = [
        candle(0, 0.50, 0.50, 0.50, 0.50, volume=volume),
        candle(60_000, 0.50, 0.50, 0.50, 0.50, volume=volume),
    ]
    result = run(feed, {0: lambda ctx: ctx.buy(20_000, 0.50)})

    assert result.fills == ()
    assert result.orders[0].status == "canceled"  # still working at the end, never filled
    # Bar 2 is the only one that reached a working order; the report says why it filled
    # nothing rather than implying nothing tried.
    assert result.no_liquidity_bars == 1


@pytest.mark.parametrize(
    ("volume", "fills"),
    [(None, 0), (0.0, 0), (100.0, 2)],
    ids=["missing-volume", "zero-volume", "traded-volume"],
)
def test_a_volume_less_bar_never_reaches_the_fill_model(
    volume: Optional[float], fills: int
) -> None:
    """A bar with no volume must not be turned into a synthetic level at all.

    While the fill model tolerated any level size, selecting an INFINITE one for such a
    bar merely over-filled. The model now REFUSES a non-finite level size, so the same
    selection would take the WHOLE run out with a FillModelInputError, several bars
    after the empty one (Opus L4 pass 6 F2). The early return above is what keeps the
    two changes compatible, and this pins it from the run's side: the volume-less feeds
    complete and fill nothing, and a feed of bars that did trade still fills.
    """
    feed = [
        candle(ts, 0.50, 0.55, 0.45, 0.52, volume=volume)
        for ts in (0, 60_000, 120_000)
    ]
    result = run(feed, {0: lambda ctx: ctx.buy(10, 0.60)}, initial_cash=1e6)

    assert len(result.fills) == fills


def test_a_tob_event_takes_the_candle_path_out_of_service() -> None:
    """A real book beats a synthesised one: bars stay marks once quotes are arriving."""
    feed = [tob(1_000), candle(60_000, 0.62, 0.65, 0.40, 0.55)]
    result = run(feed, {0: lambda ctx: ctx.buy(10, 0.42)}, config=WHOLE_LOT)
    # The 0.42 buy would have filled against the synthesised 0.40 low. Against the real
    # book (ask 0.50) it is simply not marketable.
    assert result.fills == ()
    assert result.counts_by_kind == {"tob": 1, "candle": 1}


# -- bookkeeping ----------------------------------------------------------------


def test_the_equity_sample_follows_the_strategy_rather_than_preceding_it() -> None:
    """A callback can move cash, and the sample has to see it.

    Cancelling a partially filled opinion order settles its $0.25 minimum. Sampling
    before the callbacks recorded the equity the account had a moment earlier, so a
    curve that recovered afterwards never showed the loss at all.
    """
    feed = [
        tob(1_000, bid=0.40, ask=0.50, size=20),
        tob(2_000, bid=0.40, ask=0.50, size=20),
        tob(3_000, bid=0.60, ask=0.70, size=20),
    ]
    result = run(
        feed,
        {
            0: lambda ctx: ctx.buy(10, 0.50),
            1: lambda ctx: ctx.cancel(ctx.open_orders[0].order_id),
        },
        venue="opinion",
        initial_cash=10.0,
    )

    # $7.25 of cash and 5 shares: the 0.45 mid at event 1, the 0.65 mid at event 2.
    assert [round(point.equity, 6) for point in result.equity_curve] == [10.0, 9.5, 10.5]
    assert result.max_drawdown() == pytest.approx(0.05)


def test_the_order_level_fee_comes_from_the_fee_module_not_a_local_table(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The engine's order-level fee seam calls `fees.py`, which owns the per-order table.

    The engine used to keep its own copy of that table and of the combination rule, so a
    change to what the package publishes never reached a backtest. With opinion's minimum
    patched to $0.40 in `fees.py`, the same cancelled partial fill as above must settle
    $0.40, not the $0.25 a local copy remembered (fee-API adoption round D5).
    """

    def patched(venue: str) -> Optional[PerOrderFee]:
        return PerOrderFee(min_fee=0.40) if venue.strip().lower() == "opinion" else None

    monkeypatch.setattr(fees_module, "per_order_fee", patched)
    # The engine imports the name for its reservation too; an unpatched alias would still
    # read the real table (absent on a tree that has not adopted the seam yet).
    monkeypatch.setattr(engine_module, "per_order_fee", patched, raising=False)

    feed = [
        tob(1_000, bid=0.40, ask=0.50, size=20),
        tob(2_000, bid=0.40, ask=0.50, size=20),
        tob(3_000, bid=0.60, ask=0.70, size=20),
    ]
    result = run(
        feed,
        {
            0: lambda ctx: ctx.buy(10, 0.50),
            1: lambda ctx: ctx.cancel(ctx.open_orders[0].order_id),
        },
        venue="opinion",
        initial_cash=10.0,
    )

    # 5 shares at 0.50 plus the PATCHED $0.40 minimum: $7.10 of cash, marked at 0.45 then 0.65.
    assert [round(point.equity, 6) for point in result.equity_curve] == [10.0, 9.35, 10.35]


def test_counts_are_kept_by_kind_and_by_quality() -> None:
    feed = [
        tob(1_000),
        trade(1_100),
        trade(1_200, quality="suspect"),
        candle(0, 0.5, 0.5, 0.5, 0.5),
    ]
    result = run(feed, {})
    assert result.counts_by_kind == {"tob": 1, "trade": 2, "candle": 1}
    assert result.counts_by_quality == {"ok": 2, "suspect": 1}


def test_an_empty_feed_still_produces_a_result() -> None:
    result = run([], {})
    assert result.fills == ()
    assert result.equity_curve == ()
    assert result.report()["final_equity"] == 10_000.0


# -- end to end: the hosted feed driving the engine, still with zero network -----


def test_a_replay_feed_drives_the_engine() -> None:
    """The streaming client, the kind merge, Fill Model v1 and the loop, in one run."""
    import httpx

    from helpers import make_client
    from predictefy.backtest import ReplayFeed
    from test_backtest_feed import TOB, page

    rows = [{**TOB, "ts": ts, "bid": 0.40, "ask": 0.50, "bidSize": 1000, "askSize": 1000,
             "mid": None} for ts in (1_000, 2_000, 3_000)]

    def handler(request: httpx.Request) -> httpx.Response:
        kind = dict(request.url.params)["kind"]
        return page(rows if kind == "tob" else [], None)

    feed = ReplayFeed(make_client(handler), "sxbet", "OUTCOME", 1_000, 4_000)
    result = Backtest(feed, Scripted({0: lambda ctx: ctx.buy(100, 0.50)}), venue="sxbet").run()

    assert [(f.ts, f.price, f.size, f.fee_model) for f in result.fills] == [
        (2_000, 0.50, 100.0, "verified")  # 2026-10-18: sxbet has a verified zero fee.
    ]
    assert result.counts_by_kind == {"tob": 3}
