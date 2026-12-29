"""Input bounds of the Python fill model and fees, twinned with `packages/fill-model`.

Mirrors the "matching boundary validation" and "fee input and result bounds" suites of the
TypeScript package (commit 08fe111b7): both ports must refuse the same input.
"""

from __future__ import annotations

import math
import sys
from types import SimpleNamespace
from typing import Any

import pytest

from predictefy.backtest import Backtest, Strategy, TobEvent
from predictefy.backtest.fees import (
    fee_for_fill,
    fee_for_order,
    fill_fee_model,
    order_fee_from,
)
from predictefy.backtest.fill_model import (
    MAX_BOOK_FUTURE_SKEW_MS,
    Book,
    BookLevel,
    FillModelConfig,
    FillModelInputError,
    PriorFills,
    SimOrder,
    apply_fill_model,
    book_time_skip,
)

TS = 1_000
PRICE_ERROR = "Book prices must be finite and in [0, 1]"
LIMIT_ERROR = "Order limit must be finite and in (0, 1]"
BAD_PRICES = [math.nan, math.inf, -math.inf, -1, 1.01, "0.6", None, True, 10**400]


def _order(**over: Any) -> SimOrder:
    return SimOrder(**{"side": "buy", "price": 0.6, "remaining": 1, **over})


def _book(bids: Any = None, asks: Any = None, ts_recv: Any = TS) -> Book:
    level = [BookLevel(0.5, 1)]
    return Book(
        ts_recv=ts_recv,
        bids=level if bids is None else bids,
        asks=level if asks is None else asks,
    )


def _run(**over: Any) -> Any:
    args = {"order": _order(), "book": _book(), "venue": "sxbet", "now_ms": TS, **over}
    return apply_fill_model(**args)


def _refused(message: str | None = None, **over: Any) -> None:
    with pytest.raises(FillModelInputError) as error:
        _run(**over)
    if message is not None:
        assert str(error.value) == message


@pytest.mark.parametrize("price", BAD_PRICES)
def test_bad_limit_price_is_refused(price: Any) -> None:
    _refused(LIMIT_ERROR, order=_order(price=price))


@pytest.mark.parametrize("price", BAD_PRICES)
@pytest.mark.parametrize("side", ["bids", "asks"])
def test_bad_book_price_is_refused_even_on_a_stale_book(price: Any, side: str) -> None:
    book = _book(**{side: [BookLevel(price, 1)]})
    _refused(PRICE_ERROR, book=book)
    _refused(PRICE_ERROR, book=book, now_ms=TS + 60_000)


@pytest.mark.parametrize("price", BAD_PRICES)
@pytest.mark.parametrize("side", ["bid", "ask"])
def test_bad_consumed_price_is_refused_on_both_sides(price: Any, side: str) -> None:
    _refused(PRICE_ERROR, consumed={side: {price: 1}})


@pytest.mark.parametrize("side", ["bids", "asks"])
def test_level_without_a_price_is_refused(side: str) -> None:
    _refused(PRICE_ERROR, book=_book(**{side: [SimpleNamespace(size=1)]}))


def test_zero_limit_is_refused_but_a_zero_quote_and_a_done_order_are_not() -> None:
    _refused(LIMIT_ERROR, order=_order(price=0, side="sell"))
    assert _run(book=_book(bids=[], asks=[BookLevel(0, 4)])).filled_size == 1
    assert _run(order=_order(remaining=0)).filled_size == 0
    assert _run(order=_order(price=1), consumed={"ask": {0: 1, 1: 1}}).disposition == "open"


@pytest.mark.parametrize("time", [math.nan, math.inf, -math.inf, None, "1000"])
def test_bad_clocks_are_refused_before_the_freshness_check(time: Any) -> None:
    _refused(now_ms=time)
    _refused(book=_book(ts_recv=time))


@pytest.mark.parametrize(
    "over",
    [
        {"venue": "  "},
        {"venue": None},
        {"order": None},
        {"book": None},
        {"order": _order(side="BUY")},
        {"order": _order(tif="fok")},
        {"order": _order(resting="false")},
        {"order": _order(remaining=None)},
        {"book": _book(asks=[None])},
        {"book": _book(bids="bad")},
        {"book": _book(asks=[BookLevel(0.5, None)])},
        {"book": _book(asks=[BookLevel(0.5, "1")])},
        {"config": "invalid"},
        {"config": FillModelConfig(participation_cap=None)},  # type: ignore[arg-type]
        {"config": FillModelConfig(staleness_ms=None)},  # type: ignore[arg-type]
        {"config": FillModelConfig(allow_unmodeled_fees=1)},  # type: ignore[arg-type]
        {"prior_fills": "invalid"},
        {"prior_fills": PriorFills(size=None)},  # type: ignore[arg-type]
        {"prior_fills": PriorFills(fees=None)},  # type: ignore[arg-type]
        {"prior_fills": PriorFills(size=1, evidence="invalid")},  # type: ignore[arg-type]
        {"prior_fills": PriorFills(size=1, had_taker_fill=0)},  # type: ignore[arg-type]
        {"consumed": []},
        {"consumed": {"ask": None}},
        {"consumed": {"ASK": {0.5: 1}}},
        {"consumed": {"ask": {0.5: None}}},
    ],
)
def test_malformed_matching_input_is_refused(over: dict[str, Any]) -> None:
    _refused(**over)


@pytest.mark.parametrize("shares", [math.nan, math.inf, -1, 0, None, "10", True])
def test_bad_fee_shares_are_refused_even_without_a_proven_rate(shares: Any) -> None:
    with pytest.raises(ValueError):
        fee_for_fill("rain", 0.5, shares)
    with pytest.raises(ValueError):
        fee_for_order("pred", 0.5, shares, "sell")


@pytest.mark.parametrize("price", BAD_PRICES)
def test_bad_fee_prices_are_refused_before_a_lookup(price: Any) -> None:
    for venue in ("rain", "kalshi"):
        with pytest.raises(ValueError):
            fee_for_fill(venue, price, 1)


def test_fees_require_a_venue_and_a_valid_side() -> None:
    provenance = fill_fee_model("rain", 0.5)
    for venue in ("   ", None):
        with pytest.raises(ValueError):
            fee_for_fill(venue, 0.5, 1)  # type: ignore[arg-type]
        with pytest.raises(ValueError):
            order_fee_from(venue, 0.0, provenance, True)  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        fee_for_fill("limitless", 0.5, 1, "SELL")  # type: ignore[arg-type]


def test_an_overflowed_charge_is_never_published() -> None:
    with pytest.raises(ValueError):
        fee_for_fill("kalshi", 0.5, sys.float_info.max)


def test_kalshi_debit_rounds_up_from_exact_decimal_share_count_at_a_cent_boundary() -> None:
    # Mirrors packages/fill-model/test/fees.test.ts: at $1 the trade fee is zero, so only
    # balance rounding contributes to the net fee (never a negative rebate).
    assert fee_for_fill("kalshi", 1, 0.29999999999999993).fee == 7e-17
    assert fee_for_fill("kalshi", 1, 0.3).fee == 0
    # The sum is 0.30000000000000004, so the debit rounds up to $0.31.
    assert fee_for_fill("kalshi", 1, 0.1 + 0.2).fee == 0.00999999999999996


@pytest.mark.parametrize("tif", ["gtc", None])
def test_engine_rejects_an_unknown_tif_without_aborting_the_run(tif: Any) -> None:
    class Buyer(Strategy):
        def on_event(self, ev: Any, ctx: Any) -> None:
            if ev.ts == TS:
                ctx.buy(1, 0.6, tif)

    feed = [
        TobEvent(ts, 0.4, 0.5, 10, 10, mid=None, last=None, mechanism=None) for ts in (TS, TS + 1)
    ]
    result = Backtest(feed, Buyer(), venue="sxbet", initial_cash=100).run()
    assert [(o.status, o.reject_reason) for o in result.orders] == [("rejected", "invalid_order")]


@pytest.mark.parametrize(
    ("ts_recv", "now_ms", "staleness_ms"),
    [
        (math.nan, TS, 3_600_000),
        (TS, math.nan, 3_600_000),
        (TS, TS, math.inf),
        (TS, TS, -math.inf),
        (TS + 1, TS, -1),
        (TS, TS, None),
        (str(TS), TS, 3_600_000),
        (True, TS, 3_600_000),
        (TS, TS, False),
    ],
)
def test_book_time_skip_fails_closed_on_invalid_freshness_inputs(
    ts_recv: Any, now_ms: Any, staleness_ms: Any
) -> None:
    assert book_time_skip(ts_recv, now_ms, staleness_ms) == "stale_book"


def test_book_time_skip_enforces_staleness_and_future_skew_boundaries() -> None:
    assert book_time_skip(TS + MAX_BOOK_FUTURE_SKEW_MS, TS, 0) is None
    assert book_time_skip(TS + MAX_BOOK_FUTURE_SKEW_MS + 1, TS, 3_600_000) == "future_book"
    assert book_time_skip(TS, TS, 0) is None
    assert book_time_skip(TS - 1, TS, 0) == "stale_book"
