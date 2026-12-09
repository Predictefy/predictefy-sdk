"""The strategy contract — and the one error that says a backtest cheated.

A strategy is handed ONE event at a time and nothing else. There is no feed handle, no
lookup by timestamp, no "next bar": the only market information that reaches
:meth:`Strategy.on_event` is the event itself plus what the strategy chose to remember.
That is the structural half of the no-look-ahead guarantee — a strategy cannot read a
future row because it is never given anything that can address one.

:class:`LookAheadError` is the enforcement half. It fires when the engine detects the
two ways the guarantee could still be broken:

* a context outliving the event it was created for (a stashed ``ctx`` used later, so an
  order is placed with knowledge of events the timeline says had not happened);
* an order becoming eligible to fill against the very event that created it.
"""

from __future__ import annotations

from typing import Protocol, Sequence

from .events import Event
from .fill_model import Tif


class LookAheadError(RuntimeError):
    """A backtest tried to act on information it could not have had at that moment."""


class Context(Protocol):
    """What a strategy may do while handling one event. Valid only inside that call."""

    @property
    def now_ms(self) -> int:
        """The event's availability timestamp — the strategy's whole notion of 'now'."""

    @property
    def cash(self) -> float:
        """Cash on hand, including what is reserved against open buy orders."""

    @property
    def position(self) -> float:
        """Shares held in this outcome."""

    @property
    def equity(self) -> float:
        """Cash plus the position marked to the last observed price."""

    @property
    def open_orders(self) -> Sequence[object]:
        """The orders still working, so a strategy does not re-place what it has out."""

    def buy(self, size: float, price: float, tif: Tif = "GTC") -> str:
        """Place a buy limit order. Returns its id. It can fill no earlier than the NEXT event."""

    def sell(self, size: float, price: float, tif: Tif = "GTC") -> str:
        """Place a sell limit order (closing only — v1 is long-only per outcome)."""

    def cancel(self, order_id: str) -> bool:
        """Cancel a working order. True when it was open and is now cancelled."""


class Strategy:
    """Subclass and implement :meth:`on_event`.

    Anything the strategy needs across events — a moving average, a state machine, an
    entry price — it stores on itself. The engine never touches strategy state, so a run
    is reproducible from the feed alone.
    """

    def on_event(self, ev: Event, ctx: Context) -> None:
        """Handle one event. Orders placed here fill no earlier than the next event."""
        raise NotImplementedError

    def on_start(self, ctx: Context) -> None:
        """Optional hook, called once before the first event."""

    def on_finish(self, ctx: Context) -> None:
        """Optional hook, called once after the last event (no orders can still fill)."""
