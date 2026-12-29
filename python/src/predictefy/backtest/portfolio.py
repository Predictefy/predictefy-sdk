"""Cash, reservations, position, and the equity curve.

One outcome, one position — a replay feed is per-outcome, so that is the whole book.
The accounting is deliberately plain: average cost in, realized P&L out, cash moved by
every fill including its fee, and an equity sample taken once per event.

Two rules worth stating because they are choices, not arithmetic:

* **Long-only, per outcome.** A sell may close a long; it may not open a short. Shorting
  a prediction-market outcome means BUYING its complement, which is a different outcome
  with a different feed and a different fee — inventing a synthetic short here would
  report P&L for a trade the customer could not have placed.
* **Reservations are hard.** Cash committed to an open buy — its notional AND the fee
  its fills will be charged — and shares committed to an open sell are unavailable to
  the next order. Without that an event loop happily places the same dollar twice, and
  without the fee an order fills into an overdraft.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Literal, Optional

#: Below the last decimal place of numeric(20,6) — float residue, not a position.
EPSILON = 1e-9


def _is_finite_num(value: object) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(float(value))
    except OverflowError:
        return False


def _require_non_negative(value: object, name: str) -> float:
    if not _is_finite_num(value) or float(value) < 0.0:  # type: ignore[arg-type]
        raise ValueError(f"{name} must be a finite number >= 0")
    return float(value)  # type: ignore[arg-type]


def _require_positive(value: object, name: str) -> float:
    if not _is_finite_num(value) or float(value) <= 0.0:  # type: ignore[arg-type]
        raise ValueError(f"{name} must be a finite number > 0")
    return float(value)  # type: ignore[arg-type]


def _require_side(side: object) -> Literal["buy", "sell"]:
    if side not in ("buy", "sell"):
        raise ValueError("side must be 'buy' or 'sell'")
    return side  # type: ignore[return-value]


@dataclass(frozen=True, slots=True)
class EquitySample:
    """One point on the equity curve, sampled per event."""

    ts: int
    equity: float
    cash: float
    position: float
    #: The price the position was marked at (None until any price has been seen).
    mark: Optional[float]


@dataclass(frozen=True, slots=True)
class ClosedTrade:
    """One position-reducing fill, and what it earned.

    `pnl` is the gross move on the closed quantity MINUS the closing fill's fee. The
    entry fee is not re-attributed here — it was paid on the way in and is counted once,
    in `fees_paid` and in cash. The report says so next to the hit rate.
    """

    ts: int
    size: float
    entry_price: float
    exit_price: float
    fee: float
    pnl: float


@dataclass(slots=True)
class Portfolio:
    """The run's cash and position. Mutated by the engine, read by the report."""

    initial_cash: float
    cash: float = 0.0
    #: Signed shares. Long-only in v1, so this never goes below zero.
    position: float = 0.0
    #: Average cost of the open position, in dollars per share.
    avg_cost: float = 0.0
    realized_pnl: float = 0.0
    fees_paid: float = 0.0
    #: Cash committed to open buy orders.
    reserved_cash: float = 0.0
    #: Shares committed to open sell orders.
    reserved_shares: float = 0.0
    #: Total |price x size| transacted — the turnover numerator.
    traded_notional: float = 0.0
    closed_trades: list[ClosedTrade] = field(default_factory=list)
    equity_curve: list[EquitySample] = field(default_factory=list)
    _mark: Optional[float] = None

    def __post_init__(self) -> None:
        self.initial_cash = _require_non_negative(self.initial_cash, "initial_cash")
        self.cash = _require_non_negative(self.cash, "cash")
        self.position = _require_non_negative(self.position, "position")
        self.avg_cost = _require_non_negative(self.avg_cost, "avg_cost")
        if not _is_finite_num(self.realized_pnl):
            raise ValueError("realized_pnl must be a finite number")
        self.fees_paid = _require_non_negative(self.fees_paid, "fees_paid")
        self.reserved_cash = _require_non_negative(self.reserved_cash, "reserved_cash")
        self.reserved_shares = _require_non_negative(self.reserved_shares, "reserved_shares")
        self.traded_notional = _require_non_negative(self.traded_notional, "traded_notional")
        if self._mark is not None:
            self._mark = _require_non_negative(self._mark, "mark")
        if self.cash == 0.0:
            self.cash = self.initial_cash

    # -- what an order is allowed to commit ------------------------------------

    @property
    def available_cash(self) -> float:
        return self.cash - self.reserved_cash

    @property
    def available_shares(self) -> float:
        return max(self.position, 0.0) - self.reserved_shares

    def can_reserve(
        self, side: Literal["buy", "sell"], price: float, size: float, fee: float = 0.0
    ) -> bool:
        """Whether an order for `size` at `price`, costing `fee` to fill, is affordable.

        BOTH sides commit CASH for the fee: a buy pays its fill fees out of cash, and a
        sell's order-level charge is taken when it stops working, whether or not its
        proceeds covered it. An order that cannot pay what the venue charges was never
        affordable, and filling it would take cash below zero.
        """
        if side not in ("buy", "sell"):
            return False
        if (
            not _is_finite_num(price)
            or not _is_finite_num(size)
            or not _is_finite_num(fee)
            or price < 0.0
            or size <= 0.0
            or fee < 0.0
        ):
            return False
        if side == "buy":
            return price * size + fee <= self.available_cash + EPSILON
        return size <= self.available_shares + EPSILON and fee <= self.available_cash + EPSILON

    def reserve(
        self, side: Literal["buy", "sell"], price: float, size: float, fee: float = 0.0
    ) -> None:
        side = _require_side(side)
        price = _require_non_negative(price, "price")
        size = _require_positive(size, "size")
        fee = _require_non_negative(fee, "fee")
        if side == "buy":
            self.reserved_cash += price * size + fee
        else:
            self.reserved_shares += size
            self.reserved_cash += fee

    def release(
        self, side: Literal["buy", "sell"], price: float, size: float, fee: float = 0.0
    ) -> None:
        """Give back the reservation for `size` shares still outstanding on an order.

        `fee` is the order's still-unspent fee reservation, released once when it closes
        — fees leave cash at fill time, the reservation only holds them until then.
        """
        side = _require_side(side)
        price = _require_non_negative(price, "price")
        size = _require_non_negative(size, "size")
        fee = _require_non_negative(fee, "fee")
        if side == "buy":
            self.reserved_cash = max(0.0, self.reserved_cash - (price * size + fee))
        else:
            self.reserved_shares = max(0.0, self.reserved_shares - size)
            self.reserved_cash = max(0.0, self.reserved_cash - fee)

    # -- fills ------------------------------------------------------------------

    def apply_fill(
        self, ts: int, side: Literal["buy", "sell"], price: float, size: float, fee: float
    ) -> None:
        """Move cash and position for one fill, recording a closed trade when it reduces."""
        if not _is_finite_num(ts):
            raise ValueError("ts must be a finite number")
        side = _require_side(side)
        price = _require_non_negative(price, "price")
        size = _require_positive(size, "size")
        fee = _require_non_negative(fee, "fee")
        self.fees_paid += fee
        self.traded_notional += price * size
        if side == "buy":
            self.cash -= price * size + fee
            # Long-only: a buy always opens or adds, so the average cost is a blend.
            total = self.position + size
            self.avg_cost = (
                ((self.avg_cost * self.position) + (price * size)) / total if total > EPSILON
                else price
            )
            self.position = total
            return

        # A sell closes; the engine's reservation guarantees there is a position to close.
        closed = min(size, max(self.position, 0.0))
        entry = self.avg_cost
        gross = (price - entry) * closed
        self.realized_pnl += gross
        self.cash += price * size - fee
        self.position -= size
        if self.position <= EPSILON:
            self.position = 0.0
            self.avg_cost = 0.0
        self.closed_trades.append(
            ClosedTrade(
                ts=ts, size=closed, entry_price=entry, exit_price=price, fee=fee, pnl=gross - fee
            )
        )

    def charge_fee(self, fee: float) -> None:
        """Charge a fee that belongs to an ORDER rather than to any one fill.

        A venue's per-order minimum or fixed per-transaction charge settles once, when
        the order stops working, so it cannot ride on `apply_fill`. It moves cash and
        `fees_paid` exactly as a fill's fee does, and belongs to no fill row.

        Every order reserves this charge at placement, so cash always covers it. If it
        ever does not, the reservation arithmetic is wrong — an accounting bug, not a
        strategy outcome — and that deserves a loud failure rather than a balance below
        zero, reported as though someone could have had it.
        """
        fee = _require_non_negative(fee, "fee")
        if fee > self.cash + EPSILON:
            raise RuntimeError(
                f"order-level fee of {fee} would take cash below zero (cash {self.cash}); "
                "every order reserves this charge at placement, so this is a bug in the "
                "engine's reservation accounting"
            )
        self.fees_paid += fee
        self.cash -= fee

    # -- marking ----------------------------------------------------------------

    def mark_price(self, price: Optional[float]) -> None:
        """Remember the latest observed price. A None (unknown quote) never overwrites."""
        if price is not None:
            self._mark = _require_non_negative(price, "price")

    @property
    def mark(self) -> Optional[float]:
        return self._mark

    def unrealized_pnl(self) -> float:
        if self.position == 0.0 or self._mark is None:
            return 0.0
        return (self._mark - self.avg_cost) * self.position

    def equity(self) -> float:
        """Cash plus the position marked to the last observed price.

        With no price seen yet, the position is held at cost rather than at zero — a
        position bought this instant has not lost its value because no tick followed.
        """
        if self.position == 0.0:
            return self.cash
        mark = self._mark if self._mark is not None else self.avg_cost
        return self.cash + self.position * mark

    def resample_last(self) -> Optional[EquitySample]:
        """Re-take the final equity point at its own timestamp.

        Closing the orders still working at the end of a run moves cash — an order-level
        fee settles exactly there — and the last per-event sample was taken before it.
        Without this the reported final equity is a figure from just before the run's
        last charge.
        """
        if not self.equity_curve:
            return None
        return self.sample(self.equity_curve.pop().ts)

    def sample(self, ts: int) -> EquitySample:
        """Append one equity point (one per event) and return it."""
        point = EquitySample(
            ts=ts,
            equity=self.equity(),
            cash=self.cash,
            position=self.position,
            mark=self._mark,
        )
        self.equity_curve.append(point)
        return point
