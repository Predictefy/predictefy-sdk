"""W2 regression tests for fill_model zero-size touch parity and backtest module audit.

Pins:
1. Resting-order zero-size top-level crossing parity with packages/fill-model/src/fill.ts
   (hotfix-4156): skip leading zero-size levels and select the first positive-size level,
   falling back to levels[0] when every level has zero size.
2. Financial-math boundary guards across fees.py, events.py, feed.py, and report.py:
   reject NaN, Infinity, negative prices/sizes/fees, impossible OHLC bars, and prevent
   NaN/Infinity/sign-flip corruption in PnL, Sharpe, CAGR, and drawdown metrics.
"""

from __future__ import annotations

import json
import math
from typing import Any, Iterator

import pytest

from predictefy import NetworkError
from predictefy.backtest.events import CandleEvent, TobEvent, TradeEvent, parse_event
from predictefy.backtest.feed import ReplayFeed
from predictefy.backtest.fees import FeeProvenance, fill_fee_model, order_fee_from
from predictefy.backtest.fill_model import (
    Book,
    BookLevel,
    FillModelConfig,
    SimOrder,
    apply_fill_model,
)
from predictefy.backtest.portfolio import ClosedTrade, EquitySample, Portfolio
from predictefy.backtest.report import BacktestResult, MIN_CAGR_MS

TS = 1_000
QUARTER_CAP = FillModelConfig(participation_cap=0.25)
WHOLE_LOT = FillModelConfig(participation_cap=1.0)

TOB_ROW: dict[str, Any] = {
    "k": "tob",
    "ts": 1_767_225_600_123,
    "bid": 0.41,
    "ask": 0.43,
    "bidSize": 120,
    "askSize": 80,
    "mid": 0.42,
    "last": 0.42,
    "mechanism": "ws-lossless",
}
TRADE_ROW: dict[str, Any] = {
    "k": "trade",
    "ts": 1_767_225_600_456,
    "tradeId": "0xabc:1",
    "price": 0.42,
    "size": 25,
    "side": "buy",
    "source": "venue-rest",
    "quality": "ok",
}
CANDLE_ROW: dict[str, Any] = {
    "k": "candle",
    "ts": 1_767_225_600_000,
    "resolution": "1m",
    "open": 0.41,
    "high": 0.44,
    "low": 0.40,
    "close": 0.43,
    "volume": 128_400,
    "source": "official",
    "sourceType": "true-candle",
    "quality": "ok",
    "isTrueCandle": True,
}


# ---------------------------------------------------------------------------
# 1. fill_model.py: resting-order zero-size top-level crossing parity (4156)
# ---------------------------------------------------------------------------


def test_resting_buy_skips_zero_size_top_asks_and_fills_first_positive_crossing_level() -> None:
    order = SimOrder(side="buy", price=0.60, remaining=100, tif="GTC", resting=True)
    book = Book(
        ts_recv=TS,
        asks=[
            BookLevel(0.35, 0),
            BookLevel(0.40, 0),
            BookLevel(0.50, 100),
            BookLevel(0.55, 200),
        ],
    )
    result = apply_fill_model(order, book, "sxbet", TS, config=QUARTER_CAP)

    # Maker fills at its own limit (0.60), takes only the first positive-size level (0.50)
    # under the 25% cap, and does not sweep deeper levels (0.55).
    assert len(result.fills) == 1
    assert result.fills[0].price == 0.60
    assert result.fills[0].size == 25.0
    assert result.fills[0].liquidity == "maker"
    assert result.fills[0].rule == "resting_cross"
    assert result.filled_size == 25.0
    assert result.remaining == 75.0
    assert result.disposition == "open"
    assert result.skip_reason is None
    assert result.consumed == {"ask": {0.50: 25.0}}


def test_resting_sell_skips_zero_size_top_bids_and_fills_first_positive_crossing_level() -> None:
    order = SimOrder(side="sell", price=0.40, remaining=100, tif="GTC", resting=True)
    book = Book(
        ts_recv=TS,
        bids=[
            BookLevel(0.70, 0),
            BookLevel(0.60, 0),
            BookLevel(0.50, 100),
            BookLevel(0.45, 200),
        ],
    )
    result = apply_fill_model(order, book, "sxbet", TS, config=QUARTER_CAP)

    assert len(result.fills) == 1
    assert result.fills[0].price == 0.40
    assert result.fills[0].size == 25.0
    assert result.fills[0].liquidity == "maker"
    assert result.fills[0].rule == "resting_cross"
    assert result.filled_size == 25.0
    assert result.remaining == 75.0
    assert result.disposition == "open"
    assert result.skip_reason is None
    assert result.consumed == {"bid": {0.50: 25.0}}


def test_resting_cross_handles_reversed_ladder_ordering_with_zero_size_best_price() -> None:
    buy_result = apply_fill_model(
        SimOrder(side="buy", price=0.60, remaining=10, tif="GTC", resting=True),
        Book(ts_recv=TS, asks=[BookLevel(0.50, 100), BookLevel(0.40, 0)]),
        "sxbet",
        TS,
        config=QUARTER_CAP,
    )
    assert [(f.price, f.size) for f in buy_result.fills] == [(0.60, 10.0)]
    assert buy_result.consumed == {"ask": {0.50: 10.0}}

    sell_result = apply_fill_model(
        SimOrder(side="sell", price=0.40, remaining=10, tif="GTC", resting=True),
        Book(ts_recv=TS, bids=[BookLevel(0.50, 100), BookLevel(0.60, 0)]),
        "sxbet",
        TS,
        config=QUARTER_CAP,
    )
    assert [(f.price, f.size) for f in sell_result.fills] == [(0.40, 10.0)]
    assert sell_result.consumed == {"bid": {0.50: 10.0}}


def test_resting_cross_skips_deduped_empty_price_without_adopting_dropped_duplicate_size() -> None:
    # First 0.40 has size 0; the duplicate 0.40 (size 100) is dropped, so 0.50 is the first
    # surviving positive-size level.
    result = apply_fill_model(
        SimOrder(side="buy", price=0.60, remaining=100, tif="GTC", resting=True),
        Book(
            ts_recv=TS,
            asks=[BookLevel(0.40, 0), BookLevel(0.40, 100), BookLevel(0.50, 40)],
        ),
        "sxbet",
        TS,
        config=QUARTER_CAP,
    )
    assert result.duplicate_levels_dropped == 1
    assert [(f.price, f.size) for f in result.fills] == [(0.60, 10.0)]
    assert result.consumed == {"ask": {0.50: 10.0}}

    # When only the duplicate empty price exists, fallback sees zero capacity and no fill.
    empty_only = apply_fill_model(
        SimOrder(side="buy", price=0.60, remaining=100, tif="GTC", resting=True),
        Book(ts_recv=TS, asks=[BookLevel(0.40, 0), BookLevel(0.40, 100)]),
        "sxbet",
        TS,
        config=QUARTER_CAP,
    )
    assert empty_only.duplicate_levels_dropped == 1
    assert empty_only.fills == []
    assert empty_only.skip_reason == "no_cross"
    assert empty_only.consumed == {}


@pytest.mark.parametrize(
    ("side", "limit", "bids", "asks"),
    [
        ("buy", 0.50, [], [(0.40, 0), (0.50, 100)]),
        ("buy", 0.50, [], [(0.40, 0), (0.55, 100)]),
        ("sell", 0.50, [(0.60, 0), (0.50, 100)], []),
        ("sell", 0.50, [(0.60, 0), (0.45, 100)], []),
    ],
    ids=["buy-touch-only", "buy-above-limit", "sell-touch-only", "sell-below-limit"],
)
def test_resting_cross_refuses_non_crossing_follow_on_levels_behind_empty_top(
    side: Any,
    limit: float,
    bids: list[tuple[float, float]],
    asks: list[tuple[float, float]],
) -> None:
    result = apply_fill_model(
        SimOrder(side=side, price=limit, remaining=10, tif="GTC", resting=True),
        Book(
            ts_recv=TS,
            bids=[BookLevel(*lv) for lv in bids],
            asks=[BookLevel(*lv) for lv in asks],
        ),
        "sxbet",
        TS,
        config=WHOLE_LOT,
    )
    assert result.fills == []
    assert result.filled_size == 0.0
    assert result.skip_reason == "no_cross"
    assert result.disposition == "open"
    assert result.consumed == {}


@pytest.mark.parametrize(("tif", "expected_disp"), [("GTC", "open"), ("IOC", "canceled"), ("FOK", "rejected")])
def test_resting_cross_falls_back_cleanly_when_all_levels_are_zero_size(
    tif: Any, expected_disp: str
) -> None:
    result = apply_fill_model(
        SimOrder(side="buy", price=0.60, remaining=10, tif=tif, resting=True),
        Book(ts_recv=TS, asks=[BookLevel(0.40, 0), BookLevel(0.50, 0)]),
        "sxbet",
        TS,
        config=WHOLE_LOT,
    )
    assert result.fills == []
    assert result.filled_size == 0.0
    assert result.remaining == 10.0
    assert result.disposition == expected_disp
    assert result.skip_reason == "no_cross"
    assert result.consumed == {}


def test_resting_cross_does_not_skip_behind_exhausted_positive_size_top_level() -> None:
    # A positive-size top level whose lot was already consumed is still the touch; a passive
    # order must not sweep behind it.
    result = apply_fill_model(
        SimOrder(side="buy", price=0.60, remaining=10, tif="GTC", resting=True),
        Book(ts_recv=TS, asks=[BookLevel(0.40, 100), BookLevel(0.50, 100)]),
        "sxbet",
        TS,
        consumed={"ask": {0.40: 100.0}},
        config=WHOLE_LOT,
    )
    assert result.fills == []
    assert result.skip_reason == "no_cross"


def test_resting_cross_agrees_with_crossed_book_check_behind_zero_size_ask() -> None:
    # Real best ask is 0.50 >= best bid 0.45, so the book is honest and resting buy 0.60 fills.
    result = apply_fill_model(
        SimOrder(side="buy", price=0.60, remaining=10, tif="GTC", resting=True),
        Book(
            ts_recv=TS,
            bids=[BookLevel(0.45, 100)],
            asks=[BookLevel(0.40, 0), BookLevel(0.50, 100)],
        ),
        "sxbet",
        TS,
        config=WHOLE_LOT,
    )
    assert [(f.price, f.size) for f in result.fills] == [(0.60, 10.0)]
    assert result.consumed == {"ask": {0.50: 10.0}}


# ---------------------------------------------------------------------------
# 2. fees.py: order_fee_from boundary validation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_fee", [math.nan, math.inf, -math.inf, -0.01, -1e-9, True, False, None, "0.25"]
)
def test_order_fee_from_refuses_non_finite_negative_or_bad_type_per_fill_fee(bad_fee: Any) -> None:
    prov = fill_fee_model("opinion", 0.5)
    with pytest.raises(ValueError):
        order_fee_from("opinion", bad_fee, prov, True)


@pytest.mark.parametrize("bad_due", [1, 0, "true", None])
def test_order_fee_from_refuses_non_boolean_order_level_due(bad_due: Any) -> None:
    prov = FeeProvenance("verified", "cash", "verified")
    with pytest.raises(ValueError):
        order_fee_from("opinion", 0.0, prov, bad_due)


def test_order_fee_from_normalizes_negative_zero() -> None:
    prov = FeeProvenance("verified", "cash", "verified")
    fee = order_fee_from("sxbet", -0.0, prov, False)
    assert fee.per_fill_fee == 0.0
    assert math.copysign(1.0, fee.per_fill_fee) == 1.0
    assert math.copysign(1.0, fee.total) == 1.0


# ---------------------------------------------------------------------------
# 3. events.py: strict prediction-market price/size/OHLC/timestamp boundaries
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("bad_row", [None, [], "tob", 42])
def test_parse_event_refuses_non_mapping_rows_with_value_error(bad_row: Any) -> None:
    with pytest.raises(ValueError):
        parse_event(bad_row)


@pytest.mark.parametrize("bad_price", [-0.0001, -1.0, 1.0001, 50.0, math.nan, math.inf, -math.inf])
def test_parse_event_refuses_out_of_range_prices_across_all_event_kinds(bad_price: float) -> None:
    for field in ("bid", "ask", "mid", "last"):
        with pytest.raises(ValueError):
            parse_event({**TOB_ROW, field: bad_price})
    with pytest.raises(ValueError):
        parse_event({**TRADE_ROW, "price": bad_price})
    for field in ("open", "high", "low", "close"):
        with pytest.raises(ValueError):
            parse_event({**CANDLE_ROW, field: bad_price})


@pytest.mark.parametrize("bad_size", [-0.0001, -10.0, math.nan, math.inf, -math.inf])
def test_parse_event_refuses_negative_or_non_finite_sizes_and_volumes(bad_size: float) -> None:
    for field in ("bidSize", "askSize"):
        with pytest.raises(ValueError):
            parse_event({**TOB_ROW, field: bad_size})
    with pytest.raises(ValueError):
        parse_event({**TRADE_ROW, "size": bad_size})
    with pytest.raises(ValueError):
        parse_event({**CANDLE_ROW, "volume": bad_size})


@pytest.mark.parametrize("bad_ts", [-1, 1_000.5, math.nan, math.inf, True])
def test_parse_event_refuses_negative_or_fractional_timestamps(bad_ts: Any) -> None:
    with pytest.raises(ValueError):
        parse_event({**TOB_ROW, "ts": bad_ts})


@pytest.mark.parametrize(
    "overrides",
    [
        {"open": 0.45, "high": 0.40, "low": 0.50, "close": 0.45},
        {"open": 0.60, "high": 0.55, "low": 0.40, "close": 0.50},
        {"open": 0.30, "high": 0.55, "low": 0.40, "close": 0.50},
        {"open": 0.45, "high": 0.55, "low": 0.40, "close": 0.60},
        {"open": 0.45, "high": 0.55, "low": 0.40, "close": 0.35},
    ],
    ids=["high-below-low", "open-above-high", "open-below-low", "close-above-high", "close-below-low"],
)
def test_parse_event_refuses_impossible_candle_ohlc_ranges(overrides: dict[str, float]) -> None:
    with pytest.raises(ValueError):
        parse_event({**CANDLE_ROW, **overrides})


def test_parse_event_accepts_zero_and_one_boundary_prices_and_zero_sizes() -> None:
    tob = parse_event({**TOB_ROW, "ts": 0, "bid": 0.0, "ask": 1.0, "bidSize": 0.0, "askSize": 0.0, "mid": 0.5, "last": 0.0})
    assert isinstance(tob, TobEvent) and (tob.bid, tob.ask, tob.bid_size) == (0.0, 1.0, 0.0)
    trade = parse_event({**TRADE_ROW, "price": 0.0, "size": 0.0})
    assert isinstance(trade, TradeEvent) and (trade.price, trade.size) == (0.0, 0.0)
    candle = parse_event({**CANDLE_ROW, "open": 0.0, "high": 1.0, "low": 0.0, "close": 1.0, "volume": 0.0})
    assert isinstance(candle, CandleEvent) and (candle.low, candle.high, candle.volume) == (0.0, 1.0, 0.0)


# ---------------------------------------------------------------------------
# 4. feed.py: ReplayFeed eager validation and non-mapping row handling
# ---------------------------------------------------------------------------


class _StubReplayClient:
    def __init__(self, rows: list[Any]) -> None:
        self.calls = 0
        self._rows = rows

    def replay_history(
        self,
        venue: str,
        outcome_id: str,
        *,
        kind: str,
        since: Any,
        until: Any,
        resolution: str | None = None,
        limit: int = 5_000,
        cursor: str | None = None,
    ) -> Iterator[Any]:
        self.calls += 1
        yield from self._rows


@pytest.mark.parametrize("bad_page_rows", [0, -1, 20_001, True, False, 1.5, None, "100"])
def test_replay_feed_rejects_invalid_page_rows_at_construction(bad_page_rows: Any) -> None:
    client = _StubReplayClient([])
    with pytest.raises(ValueError):
        ReplayFeed(client, "kalshi", "OUT", 0, 10, kinds=("tob",), page_rows=bad_page_rows)
    assert client.calls == 0


def test_replay_feed_rejects_unknown_candle_resolution_at_construction() -> None:
    client = _StubReplayClient([])
    with pytest.raises(ValueError, match="unknown resolution"):
        ReplayFeed(client, "kalshi", "OUT", 0, 10, kinds=("candles",), resolution="3m")
    assert client.calls == 0


def test_replay_feed_wraps_non_mapping_rows_in_network_error() -> None:
    client = _StubReplayClient([None])
    feed = ReplayFeed(client, "kalshi", "OUT", 0, 10, kinds=("tob",))
    with pytest.raises(NetworkError) as excinfo:
        list(feed)
    assert excinfo.value.code == "INVALID_RESPONSE"


# ---------------------------------------------------------------------------
# 5. report.py: BacktestResult financial-math corruption guards
# ---------------------------------------------------------------------------


def _make_result(
    *,
    initial_cash: float = 100.0,
    equities: list[float] | None = None,
    positions: list[float] | None = None,
    trades: list[float] | None = None,
    traded_notional: float = 0.0,
    start_ts: int | None = 0,
    end_ts: int | None = MIN_CAGR_MS * 10,
) -> BacktestResult:
    if not isinstance(initial_cash, bool) and math.isfinite(initial_cash) and initial_cash >= 0.0:
        portfolio = Portfolio(initial_cash=initial_cash)
    else:
        portfolio = Portfolio(initial_cash=100.0)
        portfolio.initial_cash = initial_cash
        portfolio.cash = initial_cash
    portfolio.traded_notional = traded_notional
    if trades is not None:
        portfolio.closed_trades = [
            ClosedTrade(ts=i, size=1.0, entry_price=0.5, exit_price=0.5, fee=0.0, pnl=pnl)
            for i, pnl in enumerate(trades)
        ]
    curve: list[EquitySample] = []
    if equities is not None:
        pos_list = positions if positions is not None else [0.0] * len(equities)
        for i, (eq, pos) in enumerate(zip(equities, pos_list)):
            curve.append(EquitySample(ts=i * 1_000, equity=eq, cash=eq, position=pos, mark=0.5))
    return BacktestResult(
        venue="sxbet",
        initial_cash=initial_cash,
        portfolio=portfolio,
        orders=(),
        fills=(),
        equity_curve=tuple(curve),
        counts_by_kind={},
        counts_by_quality={},
        degraded_bars=0,
        stale_skips=0,
        no_book_events=0,
        no_liquidity_bars=0,
        start_ts=start_ts,
        end_ts=end_ts,
        adaptive_path=False,
        staleness_ms=30_000,
        participation_cap=0.25,
    )


def test_report_returns_never_invert_sign_from_negative_equity_base() -> None:
    # Going from -10 to -20 is a loss, never a +100% return.
    result = _make_result(initial_cash=100.0, equities=[100.0, -10.0, -20.0])
    assert result.returns() == [pytest.approx(-1.1)]


@pytest.mark.parametrize("bad", [math.nan, math.inf, -math.inf])
def test_report_headline_metrics_fail_closed_to_none_on_non_finite_equity_or_cash(
    bad: float,
) -> None:
    bad_cash = _make_result(initial_cash=bad, equities=[100.0, 50.0, 25.0], traded_notional=10.0)
    assert bad_cash.total_return is None
    assert bad_cash.cagr() is None
    assert bad_cash.max_drawdown() is None
    assert bad_cash.turnover() is None

    bad_curve = _make_result(initial_cash=100.0, equities=[100.0, bad, 110.0, 120.0])
    assert bad_curve.max_drawdown() is None
    assert bad_curve.sharpe() is None

    bad_end = _make_result(initial_cash=100.0, equities=[100.0, bad])
    assert bad_end.total_return is None
    assert bad_end.cagr() is None
    assert bad_end.max_drawdown() is None
    assert bad_end.sharpe() is None


def test_report_cagr_and_ratios_handle_extreme_float_overflow_and_underflow_without_crashing() -> None:
    # Extreme underflow: final / initial underflows to 0.0; log(final) - log(initial) avoids crash.
    underflow = _make_result(initial_cash=1e308, equities=[1e308, 1e-308])
    cagr_val = underflow.cagr()
    assert cagr_val is None or math.isfinite(cagr_val)

    # Overflow in total_return, turnover, and sharpe transitions -> None, never inf/nan.
    overflow = _make_result(
        initial_cash=1e-308,
        equities=[1e-308, 1e10, 2e10],
        traded_notional=1e10,
    )
    assert overflow.total_return is None
    assert overflow.turnover() is None
    assert overflow.sharpe() is None

    # Extreme finite returns whose mean/stdev overflows -> None, never crash, 0.0, or NaN.
    extreme_vol = _make_result(initial_cash=1.0, equities=[1.0, 1e308, 1.0, 1e308])
    assert extreme_vol.sharpe() is None

    # Extreme finite trade PnLs whose fmean overflows -> None, never OverflowError.
    extreme_exp = _make_result(trades=[1e308, 1e308])
    assert extreme_exp.expectancy() is None


@pytest.mark.parametrize("bad_pnl", [math.nan, math.inf, -math.inf])
def test_report_trade_stats_return_none_when_any_closed_trade_pnl_is_non_finite(
    bad_pnl: float,
) -> None:
    result = _make_result(trades=[10.0, -5.0, bad_pnl])
    assert result.hit_rate() is None
    assert result.profit_factor() is None
    assert result.expectancy() is None


def test_report_profit_factor_and_exposure_and_duration_guards() -> None:
    pf_overflow = _make_result(trades=[1e308, -1e-10])
    assert pf_overflow.profit_factor() is None

    bad_pos = _make_result(equities=[100.0, 100.0], positions=[0.0, math.nan])
    assert bad_pos.exposure() is None

    neg_turnover = _make_result(initial_cash=100.0, traded_notional=-5.0)
    assert neg_turnover.turnover() is None

    reversed_ts = _make_result(start_ts=5_000, end_ts=1_000)
    assert reversed_ts.duration_ms == 0
    assert reversed_ts.report()["duration_days"] == 0.0


def test_report_metrics_stay_strict_json_serializable_on_corrupted_closed_trades() -> None:
    result = _make_result(
        initial_cash=100.0,
        equities=[100.0, 110.0, 105.0],
        trades=[10.0, -5.0, math.nan],
        traded_notional=math.inf,
    )
    # Every computed metric must be JSON-safe (None, never NaN/Infinity).
    payload = result.report()
    for key in (
        "total_return",
        "cagr",
        "max_drawdown",
        "sharpe",
        "hit_rate",
        "profit_factor",
        "expectancy",
        "turnover",
        "exposure",
    ):
        json.dumps(payload[key], allow_nan=False)
