"""The run's result, and the standard report computed from it.

Every metric here is arithmetic over the equity curve, the fills, and the closed trades
— no model, no fitting, no annualization that the sampling cannot support. Where a
number would be misleading without a sentence attached, the sentence ships with it
(`sharpe_caveat`, `assumptions`), because a Sharpe ratio computed over irregularly
spaced events is not the Sharpe ratio anyone means by default and silently printing one
would be the report lying by omission.

A metric that cannot be computed honestly is ``None``, never zero: no closed trades
means there is no hit rate, not a hit rate of nought.
"""

from __future__ import annotations

import csv
import math
import statistics
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Optional, Sequence, Union

from .fees import is_finite_number
from .portfolio import EquitySample, Portfolio

if TYPE_CHECKING:  # import-cycle-free: engine imports this module at runtime
    from .engine import Fill, Order

#: Milliseconds in an average year (365.25 days), for the CAGR exponent.
MS_PER_YEAR = 365.25 * 24 * 60 * 60 * 1000

#: Shortest window CAGR will annualize. Below a day the exponent is enormous and the
#: answer says more about the window than about the strategy, so the honest reply is
#: None rather than a number nobody should quote.
MIN_CAGR_MS = 24 * 60 * 60 * 1000

SHARPE_CAVEAT = (
    "Event-sampled and NOT annualized: equity is sampled once per accepted event, and "
    "events are irregularly spaced, so this is mean/stdev of per-event returns. Compare "
    "it between runs on the SAME feed; do not read it as an annual Sharpe ratio."
)

#: The fills CSV's columns, in order.
FILL_COLUMNS = (
    "ts",
    "order_id",
    "side",
    "price",
    "size",
    "fee",
    "fee_model",
    "liquidity",
    "rule",
    "book_ts",
)


@dataclass(frozen=True, slots=True)
class BacktestResult:
    """Everything one run produced. :meth:`report` reduces it to the standard metrics."""

    venue: str
    initial_cash: float
    portfolio: Portfolio
    orders: Sequence["Order"]
    fills: Sequence["Fill"]
    equity_curve: Sequence[EquitySample]
    counts_by_kind: dict[str, int]
    counts_by_quality: dict[str, int]
    #: Bars whose inside could not be trusted, so they traded close-only.
    degraded_bars: int
    #: Evaluations skipped because the last book was older than the staleness budget.
    stale_skips: int
    #: Events that reached working orders with no book to match them against.
    no_book_events: int
    #: Bars that reached working orders recording no traded volume: a bar that
    #: evidences no liquidity fills nothing.
    no_liquidity_bars: int
    start_ts: Optional[int]
    end_ts: Optional[int]
    adaptive_path: bool
    staleness_ms: int
    participation_cap: float
    #: Exact replays still inside identity memory, skipped before matching or delivery.
    replayed_rows: int = 0
    #: Rows arriving earlier than the engine's maximum availability timestamp.
    discarded_rows: int = 0
    #: Accepted quotes whose best bid was above their best ask. Nothing filled on them.
    crossed_books: int = 0

    # -- headline numbers --------------------------------------------------------

    @property
    def final_equity(self) -> float:
        return self.equity_curve[-1].equity if self.equity_curve else self.initial_cash

    @property
    def total_return(self) -> Optional[float]:
        final = self.final_equity
        if (
            not is_finite_number(self.initial_cash)
            or self.initial_cash <= 0
            or not is_finite_number(final)
        ):
            return None
        value = final / self.initial_cash - 1
        return value if math.isfinite(value) else None

    @property
    def duration_ms(self) -> int:
        if self.start_ts is None or self.end_ts is None:
            return 0
        if not is_finite_number(self.start_ts) or not is_finite_number(self.end_ts):
            return 0
        return max(0, self.end_ts - self.start_ts)

    def cagr(self) -> Optional[float]:
        """Compound annual growth. None when the window cannot support annualizing.

        Three ways that happens, all answered with None rather than a number: a window
        shorter than :data:`MIN_CAGR_MS`, a non-positive or non-finite start or end equity,
        and a growth rate whose annualized form overflows, which is what extrapolating a
        short window to a year actually produces.
        """
        final = self.final_equity
        if (
            self.duration_ms < MIN_CAGR_MS
            or not is_finite_number(self.initial_cash)
            or self.initial_cash <= 0
            or not is_finite_number(final)
            or final <= 0
        ):
            return None
        years = self.duration_ms / MS_PER_YEAR
        try:
            log_growth = math.log(final) - math.log(self.initial_cash)
            value = math.exp(log_growth / years) - 1
        except (OverflowError, ValueError):
            return None
        return value if math.isfinite(value) else None

    def max_drawdown(self) -> Optional[float]:
        """Deepest peak-to-trough fall of the equity curve, as a positive fraction.

        The peak starts at the STARTING CAPITAL, not at the first sample: an order that
        fills on the first event is already down when the curve begins, and seeding the
        peak from that sample would report no drawdown for a loss that really happened.
        Returns None when non-finite inputs prevent an honest computation.
        """
        if not is_finite_number(self.initial_cash):
            return None
        peak = float(self.initial_cash)
        worst = 0.0
        for point in self.equity_curve:
            if not is_finite_number(point.equity):
                return None
            if point.equity > peak:
                peak = float(point.equity)
            if peak > 0:
                dd = (peak - point.equity) / peak
                if not math.isfinite(dd):
                    return None
                if dd > worst:
                    worst = dd
        return worst

    def returns(self) -> list[float]:
        """Per-event simple returns of the equity curve."""
        out: list[float] = []
        for previous, current in zip(self.equity_curve, self.equity_curve[1:]):
            # Simple percentage return is undefined when the starting equity is <= 0;
            # dividing by a negative base would invert the sign of further losses.
            if (
                is_finite_number(previous.equity)
                and is_finite_number(current.equity)
                and previous.equity > 0
            ):
                ret = current.equity / previous.equity - 1
                if math.isfinite(ret):
                    out.append(ret)
        return out

    def sharpe(self) -> Optional[float]:
        """Mean over standard deviation of per-event returns. See :data:`SHARPE_CAVEAT`."""
        if any(not is_finite_number(point.equity) for point in self.equity_curve):
            return None
        series = self.returns()
        if len(series) < 2:
            return None
        valid_transitions = sum(
            1
            for previous, _ in zip(self.equity_curve, self.equity_curve[1:])
            if previous.equity > 0
        )
        if len(series) != valid_transitions:
            return None
        try:
            spread = statistics.stdev(series)
            mean = statistics.fmean(series)
        except OverflowError:
            return None
        if not math.isfinite(spread) or spread <= 0 or not math.isfinite(mean):
            return None
        ratio = mean / spread
        return ratio if math.isfinite(ratio) else None

    # -- trade statistics --------------------------------------------------------

    def hit_rate(self) -> Optional[float]:
        trades = self.portfolio.closed_trades
        if not trades or any(not is_finite_number(t.pnl) for t in trades):
            return None
        return sum(1 for t in trades if t.pnl > 0) / len(trades)

    def profit_factor(self) -> Optional[float]:
        """Gross wins over gross losses. None when nothing lost (a ratio over zero)."""
        trades = self.portfolio.closed_trades
        if any(not is_finite_number(t.pnl) for t in trades):
            return None
        wins = sum(t.pnl for t in trades if t.pnl > 0)
        losses = -sum(t.pnl for t in trades if t.pnl < 0)
        if not math.isfinite(wins) or not math.isfinite(losses) or losses <= 0:
            return None
        ratio = wins / losses
        return ratio if math.isfinite(ratio) else None

    def expectancy(self) -> Optional[float]:
        trades = self.portfolio.closed_trades
        if not trades or any(not is_finite_number(t.pnl) for t in trades):
            return None
        try:
            mean = statistics.fmean(t.pnl for t in trades)
        except OverflowError:
            return None
        return mean if math.isfinite(mean) else None

    def turnover(self) -> Optional[float]:
        """Traded notional as a multiple of starting capital."""
        if (
            not is_finite_number(self.initial_cash)
            or self.initial_cash <= 0
            or not is_finite_number(self.portfolio.traded_notional)
            or self.portfolio.traded_notional < 0
        ):
            return None
        value = self.portfolio.traded_notional / self.initial_cash
        return value if math.isfinite(value) else None

    def exposure(self) -> Optional[float]:
        """Share of sampled events holding a non-zero position."""
        if not self.equity_curve or any(
            not is_finite_number(point.position) for point in self.equity_curve
        ):
            return None
        held = sum(1 for point in self.equity_curve if point.position != 0)
        return held / len(self.equity_curve)

    # -- the report --------------------------------------------------------------

    def report(self) -> dict[str, Any]:
        """The standard metric set, as a plain dict (JSON-serializable throughout)."""
        return {
            "venue": self.venue,
            "start_ts": self.start_ts,
            "end_ts": self.end_ts,
            "duration_days": self.duration_ms / 86_400_000 if self.duration_ms else 0.0,
            "initial_cash": self.initial_cash,
            "final_equity": self.final_equity,
            "total_return": self.total_return,
            "cagr": self.cagr(),
            "max_drawdown": self.max_drawdown(),
            "sharpe": self.sharpe(),
            "sharpe_caveat": SHARPE_CAVEAT,
            "hit_rate": self.hit_rate(),
            "profit_factor": self.profit_factor(),
            "expectancy": self.expectancy(),
            "turnover": self.turnover(),
            "exposure": self.exposure(),
            "fees_paid": self.portfolio.fees_paid,
            "realized_pnl": self.portfolio.realized_pnl,
            "unrealized_pnl": self.portfolio.unrealized_pnl(),
            "position": self.portfolio.position,
            "cash": self.portfolio.cash,
            "orders": len(self.orders),
            "fills": len(self.fills),
            "closed_trades": len(self.portfolio.closed_trades),
            "rejected_orders": sum(1 for o in self.orders if o.status == "rejected"),
            "degraded_bars": self.degraded_bars,
            "stale_skips": self.stale_skips,
            "crossed_books": self.crossed_books,
            "no_book_events": self.no_book_events,
            "no_liquidity_bars": self.no_liquidity_bars,
            "replayed_rows": self.replayed_rows,
            "discarded_rows": self.discarded_rows,
            "counts_by_kind": dict(self.counts_by_kind),
            "counts_by_quality": dict(self.counts_by_quality),
            "assumptions": self.assumptions(),
        }

    def assumptions(self) -> list[str]:
        """What the numbers above take for granted. Printed WITH them, never instead."""
        notes = [
            "Fill Model v1: no queue position, no hidden liquidity, no price improvement, "
            "no market impact, no latency — every uncertainty declines to fill.",
            f"Participation cap {self.participation_cap:g} of displayed size per order and lot. "
            "Repeating a quote does not renew the allowance. "
            f"A book older than {self.staleness_ms} ms never fills.",
            "Fees are the venue's verified taker model per fill; a fill on a venue with no "
            "proven model is charged zero and LABELLED unverified, never claimed as free.",
            "A venue's ORDER-level fee (a per-order minimum or a fixed per-transaction "
            "charge) settles once, when an order that traded stops working: it is counted "
            "in fees_paid and in cash, and belongs to no single fill row.",
            (
                "Equity is sampled after strategy callbacks, including cancellation fees; "
                "the final sample also includes end-of-run order fees."
            ),
            "Input counts include rejected observations: replayed_rows counts exact event "
            "duplicates; discarded_rows counts rows earlier than the engine's clock. "
            "Both skip matching, callbacks, and equity samples; feeds must be ordered by "
            "availability time; late rows are discarded and counted.",
            "Event identity includes every field. Changed signals on the same timestamp "
            "and ladder are delivered and sampled, but supply no fresh lot or matching; "
            "liquidity identities retain their participation limits.",
            "Long-only per outcome: a sell closes a long, it does not open a short.",
            "Closed-trade P&L is the gross move minus the CLOSING fill's fee; entry fees are "
            "counted once, in fees_paid and in cash.",
        ]
        if self.counts_by_kind.get("candle"):
            notes.append(
                "Candle path: "
                + (
                    "the intrabar extreme nearer the open is visited first (adaptive_path)."
                    if self.adaptive_path
                    else "the low is visited before the high, so a long position's stop is "
                    "reached before its target."
                )
            )
            notes.append(
                "A bar's own volume is the only liquidity it evidences, split across the "
                "marks visited; a bar recording NO volume evidences no liquidity and fills "
                "nothing."
            )
        if self.crossed_books:
            notes.append(
                f"{self.crossed_books} crossed book(s) showed a best bid above the best ask. That is "
                "a feed fault, so nothing filled on them, they marked no position, and working "
                "orders waited for the next honest book."
            )
        if self.no_book_events:
            notes.append(
                f"{self.no_book_events} event(s) reached working orders with no book to match "
                "against: a trade tape carries no depth, so those orders could not fill."
            )
        if self.no_liquidity_bars:
            notes.append(
                f"{self.no_liquidity_bars} bar(s) reached working orders with no traded "
                "volume: a bar that records no trading supplies nothing to fill against."
            )
        if self.degraded_bars:
            notes.append(
                f"{self.degraded_bars} bar(s) were reconstructed or quality-flagged and traded "
                "CLOSE-ONLY: their high and low were inferred, not observed."
            )
        return notes

    def to_csv(self, path: Union[str, Path]) -> Path:
        """Write the fills to `path` as CSV (one row per fill) and return the path."""
        target = Path(path)
        with target.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.writer(handle)
            writer.writerow(FILL_COLUMNS)
            for fill in self.fills:
                writer.writerow([getattr(fill, column) for column in FILL_COLUMNS])
        return target
