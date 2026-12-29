"""The standard report: every number checked against one hand-computed run.

The fixture is the round trip in `test_backtest_engine.py` — buy 100 at $0.50, sell 100
at $0.60, no fees, four events — so each assertion below is arithmetic anyone can redo
on paper.
"""

from __future__ import annotations

import csv
from pathlib import Path

import pytest

from predictefy.backtest import SHARPE_CAVEAT
from predictefy.backtest.report import FILL_COLUMNS, MIN_CAGR_MS
from test_backtest_engine import (
    CANDLE_FEED,
    CANDLE_SCRIPT,
    ROUND_TRIP_FEED,
    ROUND_TRIP_SCRIPT,
    WHOLE_LOT,
    candle,
    run,
    tob,
    trade,
)

DAY_MS = 86_400_000


def test_the_report_carries_every_documented_metric() -> None:
    report = run(ROUND_TRIP_FEED, ROUND_TRIP_SCRIPT).report()
    assert set(report) == {
        "venue",
        "start_ts",
        "end_ts",
        "duration_days",
        "initial_cash",
        "final_equity",
        "total_return",
        "cagr",
        "max_drawdown",
        "sharpe",
        "sharpe_caveat",
        "hit_rate",
        "profit_factor",
        "expectancy",
        "turnover",
        "exposure",
        "fees_paid",
        "realized_pnl",
        "unrealized_pnl",
        "position",
        "cash",
        "orders",
        "fills",
        "closed_trades",
        "rejected_orders",
        "degraded_bars",
        "stale_skips",
        "crossed_books",
        "no_book_events",
        "no_liquidity_bars",
        "replayed_rows",
        "discarded_rows",
        "counts_by_kind",
        "counts_by_quality",
        "assumptions",
    }


def test_the_report_counts_replayed_and_discarded_rows() -> None:
    row = tob(1_000, ask=0.80)
    feed = [row, row, tob(32_000, ask=0.80), tob(63_000), row, tob(2_000, ask=0.90)]
    report = run(feed, {}).report()

    assert report["replayed_rows"] == 1
    assert report["discarded_rows"] == 2
    assert report["counts_by_kind"] == {"tob": 6}
    assert report["end_ts"] == 63_000
    assert any("replayed_rows" in note and "discarded_rows" in note
               for note in report["assumptions"])
    assert "accepted event" in report["sharpe_caveat"]


def test_a_late_book_cannot_make_the_report_duration_negative() -> None:
    """Codex L7 pass 6 F2: a retained identity window cannot move the clock back."""
    result = run([tob(63_000), tob(62_000)], {})
    report = result.report()

    assert result.duration_ms == 0
    assert report["duration_days"] == 0
    assert report["start_ts"] == report["end_ts"] == 63_000
    assert report["discarded_rows"] == 1
    assert report["counts_by_kind"] == {"tob": 2}
    assert [point.ts for point in result.equity_curve] == [63_000]


def test_the_headline_numbers_are_the_hand_computed_ones() -> None:
    report = run(ROUND_TRIP_FEED, ROUND_TRIP_SCRIPT).report()
    assert report["final_equity"] == pytest.approx(10_010.0)
    assert report["total_return"] == pytest.approx(0.001)
    # Equity ran 10_000 -> 9_995 -> 10_015 -> 10_010; the deepest fall from a peak is
    # the first, 5 dollars off 10_000.
    assert report["max_drawdown"] == pytest.approx(0.0005)
    assert report["fees_paid"] == 0.0
    assert report["realized_pnl"] == pytest.approx(10.0)
    assert report["unrealized_pnl"] == 0.0
    assert report["counts_by_kind"] == {"tob": 4}


def test_trade_statistics_come_from_closed_trades() -> None:
    report = run(ROUND_TRIP_FEED, ROUND_TRIP_SCRIPT).report()
    assert report["closed_trades"] == 1
    assert report["hit_rate"] == 1.0
    assert report["expectancy"] == pytest.approx(10.0)
    # Nothing lost, so the ratio has a zero denominator. None, never a made-up infinity.
    assert report["profit_factor"] is None
    assert report["turnover"] == pytest.approx(0.011)  # (50 + 60) traded on 10_000
    assert report["exposure"] == 0.5  # a position was held for two of the four samples


def test_a_trade_only_feed_says_why_nothing_filled() -> None:
    """No book, no depth, no fills — and the report says so instead of implying zero try."""
    report = run(
        [trade(1_000), trade(2_000), trade(3_000)], {0: lambda ctx: ctx.buy(100, 0.50)}
    ).report()
    assert report["fills"] == 0
    assert report["no_book_events"] == 2
    assert any("no book to match" in note for note in report["assumptions"])


def test_a_run_that_never_traded_reports_none_not_zero() -> None:
    report = run([tob(1_000), tob(2_000)], {}).report()
    assert report["hit_rate"] is None
    assert report["expectancy"] is None
    assert report["profit_factor"] is None
    assert report["total_return"] == 0.0
    assert report["exposure"] == 0.0


def test_sharpe_is_event_sampled_and_says_so() -> None:
    result = run(ROUND_TRIP_FEED, ROUND_TRIP_SCRIPT)
    assert result.sharpe() is not None
    assert "NOT annualized" in SHARPE_CAVEAT
    assert result.report()["sharpe_caveat"] == SHARPE_CAVEAT
    # A curve that never moves has no dispersion, so there is no ratio to report.
    assert run([tob(1_000), tob(2_000), tob(3_000)], {}).sharpe() is None


def test_cagr_refuses_to_annualize_a_window_too_short_to_support_it() -> None:
    # Three seconds of history extrapolated to a year is an artifact, not a number.
    assert run(ROUND_TRIP_FEED, ROUND_TRIP_SCRIPT).cagr() is None
    long_feed = [tob(1_000), tob(2_000), tob(1_000 + 400 * DAY_MS, 0.60, 0.70)]
    result = run(long_feed, {0: lambda ctx: ctx.buy(100, 0.50)})
    assert result.duration_ms > MIN_CAGR_MS
    assert result.cagr() is not None


def test_the_assumptions_ship_with_the_numbers() -> None:
    plain = run(ROUND_TRIP_FEED, ROUND_TRIP_SCRIPT).report()["assumptions"]
    assert any("Fill Model v1" in note for note in plain)
    assert any("Long-only" in note for note in plain)
    assert not any("bar" in note for note in plain)  # no candles in this run

    bars = run(CANDLE_FEED, CANDLE_SCRIPT, config=WHOLE_LOT).report()["assumptions"]
    assert any("low is visited before the high" in note for note in bars)

    adaptive = run(CANDLE_FEED, CANDLE_SCRIPT, config=WHOLE_LOT, adaptive_path=True)
    assert any("nearer the open" in note for note in adaptive.report()["assumptions"])


def test_degraded_bars_are_named_in_the_assumptions() -> None:
    feed = [
        CANDLE_FEED[0],
        CANDLE_FEED[1],
        candle(120_000, 0.62, 0.65, 0.40, 0.55, true_candle=False),
    ]
    report = run(feed, CANDLE_SCRIPT, config=WHOLE_LOT).report()
    assert report["degraded_bars"] == 1
    assert any("CLOSE-ONLY" in note for note in report["assumptions"])


def test_to_csv_writes_one_row_per_fill(tmp_path: Path) -> None:
    result = run(ROUND_TRIP_FEED, ROUND_TRIP_SCRIPT)
    target = result.to_csv(tmp_path / "fills.csv")
    rows = list(csv.reader(target.open(encoding="utf-8")))
    assert rows[0] == list(FILL_COLUMNS)
    assert len(rows) == len(result.fills) + 1
    assert rows[1][:5] == ["2000", "o1", "buy", "0.5", "100.0"]
    assert rows[2][2:5] == ["sell", "0.6", "100.0"]


def test_the_report_is_json_serializable() -> None:
    import json

    json.dumps(run(ROUND_TRIP_FEED, ROUND_TRIP_SCRIPT).report())


def test_max_drawdown_measures_from_the_starting_capital() -> None:
    """A loss taken on the FIRST event is still a drawdown (Codex #1379 F8).

    The `on_start` buy fills at event 0, so the first equity sample is already down 40%.
    A peak seeded from that sample instead of from the starting capital reports 0%.
    """
    feed = [tob(1_000, bid=0.10, ask=0.50, mid=0.30)]
    result = run(feed, {}, at_start=lambda ctx: ctx.buy(100, 0.50), initial_cash=50.0)

    assert result.portfolio.position == 100.0
    # 50 cash spent at 0.50, the position marked at the book's 0.30 mid: equity 30.
    assert [point.equity for point in result.equity_curve] == [30.0]
    assert result.max_drawdown() == pytest.approx(0.4)
    assert result.report()["max_drawdown"] == pytest.approx(0.4)


def test_drawdown_includes_callback_cancel_fees_before_recovery() -> None:
    """The intermediate low includes the whole Opinion fee settled by cancellation."""
    result = run(
        [
            tob(1_000, bid=0.49, ask=0.51, size=20),
            tob(2_000, bid=0.49, ask=0.51, size=20),
            tob(3_000, bid=0.59, ask=0.61, size=20),
        ],
        {
            0: lambda ctx: ctx.buy(10, 0.51),
            1: lambda ctx: ctx.cancel(ctx.open_orders[0].order_id),
        },
        venue="opinion",
        initial_cash=10.0,
    )

    # Five shares cost $2.55 plus the $0.25 order minimum, leaving $7.20 cash.
    assert [point.cash for point in result.equity_curve] == pytest.approx(
        [10.0, 7.2, 7.2]
    )
    assert [point.equity for point in result.equity_curve] == pytest.approx(
        [10.0, 9.7, 10.2]
    )
    assert result.report()["fees_paid"] == pytest.approx(0.25)
    assert result.report()["max_drawdown"] == pytest.approx(0.03)
