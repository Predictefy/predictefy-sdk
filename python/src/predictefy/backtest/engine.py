"""The event-driven backtest loop.

One ordered pass over one feed. Every accepted event does the same four things, in this
order, and the ORDER is the whole no-look-ahead guarantee. Replayed or late
observations are counted and skipped before matching, delivery, or sampling:

1. **Absorb** what the event tells us — a new book, a new print, a new bar.
2. **Match** the orders that were already working against that new information.
3. **Deliver** the event to the strategy, whose new orders are stamped with this
   event's index.
4. **Sample** equity after the callback, including any order cancellation fees.

Matching before delivery is what makes "an order placed during event N fills no earlier
than event N+1" structural rather than aspirational: when step 2 runs, the orders from
step 3 do not exist yet. The engine asserts it anyway (`LookAheadError`), because an
invariant worth relying on is worth checking. Timestamps do not soften it: events that
share a millisecond are still ordered, and matching still runs before delivery.

The same reasoning bars an order from the OBSERVATION THAT CAUSED IT. A strategy placing
while it handles book B(t) acted on that very quote, so a fill against B(t) — at that
event or at any print while B(t) still stands — would be trading into its own cause. The
order fills no earlier than the NEXT book.

Candle-only feeds get one extra mechanism. A bar is a summary, not a tape, so the engine
walks four synthetic marks through it — open, the two extremes, close — and matches
against each. Every one of those marks is stamped at the bar's CLOSE, because that is
when the bar first became knowable, and a bar whose window was already OPEN when an
order was placed cannot fill it at all: on a mixed feed such a bar covers time the order
did not exist for. Which extreme comes first is a real modelling choice and it is made
PESSIMISTICALLY: low before high by default, so a long position's drawdown is visited
before its extension and a stop is reached before a target. `adaptive_path=True` instead
visits the extreme nearer the open, which is the likelier geometry but is a guess about
a path nobody recorded. And a bar that was RECONSTRUCTED or quality-flagged gets no
intrabar marks at all — its high and low were inferred, so filling against them would be
inventing a price that may never have traded. Those bars trade close-only and are counted
as `degraded_bars`.
"""

from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass, field, replace
from typing import Iterable, Literal, Optional, Sequence

from .events import CandleEvent, Event, TobEvent, TradeEvent, availability_ts, resolution_ms
from .fees import fee_for_fill, fill_fee_model, is_finite_number, order_fee_from, per_order_fee
from .fill_model import (
    MAX_MODEL_SHARES,
    MODEL_SHARE_STEP,
    Book,
    BookLevel,
    BookSide,
    FillModelConfig,
    SimFill,
    SimOrder,
    Side,
    Tif,
    _apply_fill_model,
    _book_side_for,
    _micro_shares,
    is_crossed,
)
from .portfolio import Portfolio
from .report import BacktestResult
from .strategy import LookAheadError, Strategy

#: Below numeric(20,6)'s last decimal place — float residue, not a share.
EPSILON = 1e-9

#: Rule 3's lot memory for the standing quotes, exactly as the fill model returns it:
#: keyed by BOOK SIDE first, then by level price. It was annotated `dict[float, float]`
#: at all three sites here while the runtime value has been side-keyed since vectors
#: 013/014 — a locked book quotes the same price on both sides, and keyed by price alone
#: a buy taking the asks emptied the lot a later sell needed from the bids. Nothing type
#: checks this package, so the wrong annotation was documentation that lied: the next
#: reader of `_match` writes `consumed.get(level.price)`, gets None for every level, and
#: silently disables the rule (Opus L4 review 7 F6).
LevelConsumption = dict[BookSide, dict[float, float]]

OrderStatus = Literal["open", "filled", "canceled", "rejected"]

def order_fee_reserve(venue: str, fill_fees: float) -> float:
    """The cash an order must hold back for `venue`'s ORDER-LEVEL charge.

    `fill_fees` is what the order already reserves for its fills. The closing charge is
    `max(fills, minimum) + fixed`, so only the part of the minimum above `fill_fees` needs
    more cash. Opinion's fills each carry the minimum, so a buy reserves it once, not
    twice. A sell reserves nothing for its fills and holds the whole minimum, which its fills
    then draw down (`fee_draw`). The components are `fees.py`'s (`per_order_fee`, the
    ONE per-order table — this engine kept a second copy until the fee-API adoption
    round); None means the venue has neither.
    """
    components = per_order_fee(venue)
    if components is None:
        return 0.0
    return (components.fixed or 0.0) + max(0.0, (components.min_fee or 0.0) - fill_fees)


def fee_draw(
    venue: str, fee: float, fee_paid: float, reserved_fee: float, reserved_order_fee: float
) -> tuple[float, float]:
    """How much of one fill's `fee` its own order's two reservations cover.

    Returns `(from reserved_fee, from reserved_order_fee)`. A fill fee counts toward the
    order minimum, so paying it frees that part of the order-level reservation. What the
    order could still owe at close, a fixed charge included, stays held. `fee_paid` is
    what the order's earlier fills were charged.
    """
    from_fills = min(fee, reserved_fee)
    still_due = order_fee_reserve(venue, fee_paid + fee + reserved_fee - from_fills)
    from_order = min(fee - from_fills, max(0.0, reserved_order_fee - still_due))
    return from_fills, from_order


def order_fee_total(
    venue: str, price: float, side: Side, fills_fee: float, had_taker_fill: bool
) -> float:
    """The WHOLE fee one order pays on `venue`, given what its fills were charged.

    `max(fills_fee, min_fee) + fixed` — but the rule and the table both live in
    `fees.py` (`order_fee_from`, `per_order_fee`), whose contract forbids a second copy of
    either. This is the ONE seam through which order-level fees enter the engine, and it
    is a call to the package and nothing else (fee-API adoption round D5). The order's
    price and side supply the fill provenance the package attaches to the fee; the
    order-level parts are due because the order is ending, unless every fill was a maker's:
    both venues that publish them bill takers only. `had_taker_fill` says so explicitly,
    because a taker fill at a $0 ask pays no fee and still owes them. Named so it does not
    shadow the package's public `fee_for_order`, which has a different signature.
    """
    return order_fee_from(venue, fills_fee, fill_fee_model(venue, price, side), had_taker_fill).total


@dataclass(slots=True)
class Order:
    """One simulated order and everything the report needs to explain it."""

    order_id: str
    side: Side
    price: float
    size: float
    tif: Tif
    #: Feed index of the event during which the strategy placed it. Matching NEVER
    #: considers an order at an index <= this one.
    placed_index: int
    placed_ts: int
    filled: float = 0.0
    status: OrderStatus = "open"
    #: True once the order has been evaluated at least once — rule 2 then applies
    #: (a passive quote waits for a cross instead of walking the ladder).
    resting: bool = False
    #: The market update this order was last EVALUATED against: the book, plus which of
    #: a bar's synthetic marks it was. Each mark has its own slice of traded volume,
    #: even where two marks repeat a price under one close stamp.
    last_update: Optional[tuple[Book, int]] = None
    #: Observations that caused this order stay forbidden for its entire lifetime.
    #: Evaluating another book must never overwrite this causal protection.
    causal_updates: set[tuple[object, ...]] = field(default_factory=set)
    #: Cash this order reserved for the fees its own FILLS will be charged (buys only:
    #: a sell nets those out of its proceeds). Released as each fee is charged.
    reserved_fee: float = 0.0
    #: Cash held back for the venue's ORDER-LEVEL charge. A fill fee that counts toward
    #: the order minimum draws it down (`fee_draw`); the rest is held until the close.
    reserved_order_fee: float = 0.0
    #: Fees this order's FILLS have been charged — the base the order-level minimum
    #: or fixed charge is settled against when the order stops working.
    fee_paid: float = 0.0
    #: True once any fill took liquidity. The order-level charge bills takers only, and a
    #: taker fill can cost $0, so `fee_paid` cannot stand in for this.
    had_taker_fill: bool = False
    reject_reason: Optional[str] = None

    @property
    def remaining(self) -> float:
        return max(0.0, self.size - self.filled)


@dataclass(frozen=True, slots=True)
class Fill:
    """One fill, as the run log records it: the model's fill plus who and when."""

    ts: int
    order_id: str
    side: Side
    price: float
    size: float
    fee: float
    fee_model: str
    liquidity: str
    rule: str
    book_ts: int


class _EventContext:
    """The strategy's handle on the run, alive for exactly one `on_event` call.

    Deactivated the moment that call returns. A stashed context used later would let a
    strategy place an order with knowledge of events its own timeline says had not
    happened yet, which is look-ahead wearing a different hat.
    """

    __slots__ = ("_engine", "_now_ms", "_index", "_active")

    def __init__(self, engine: "Backtest", now_ms: int, index: int) -> None:
        self._engine = engine
        self._now_ms = now_ms
        self._index = index
        self._active = True

    def _check(self) -> None:
        if not self._active:
            raise LookAheadError(
                "this context belongs to an event that has already been handled; "
                "a strategy may only act while it is being called"
            )

    @property
    def now_ms(self) -> int:
        return self._now_ms

    @property
    def cash(self) -> float:
        return self._engine.portfolio.cash

    @property
    def position(self) -> float:
        return self._engine.portfolio.position

    @property
    def equity(self) -> float:
        return self._engine.portfolio.equity()

    @property
    def open_orders(self) -> Sequence[Order]:
        return tuple(self._engine.open_orders)

    def buy(self, size: float, price: float, tif: Tif = "GTC") -> str:
        self._check()
        return self._engine._place("buy", size, price, tif, self._index, self._now_ms)

    def sell(self, size: float, price: float, tif: Tif = "GTC") -> str:
        self._check()
        return self._engine._place("sell", size, price, tif, self._index, self._now_ms)

    def cancel(self, order_id: str) -> bool:
        self._check()
        return self._engine._cancel(order_id)


class Backtest:
    """Replay `feed` through `strategy` under Fill Model v1.

    Args:
        feed: any iterable of events (``ReplayFeed``, ``NdjsonFileFeed``, or a list).
        strategy: the :class:`~predictefy.backtest.strategy.Strategy` to run.
        initial_cash: starting cash in dollars.
        venue: venue slug — decides the fee model on every fill (rule 4).
        config: Fill Model v1 tunables (participation cap, staleness budget).
        adaptive_path: visit the intrabar extreme NEARER the open first instead of
            always visiting the low first. Likelier geometry, weaker guarantee.
    """

    def __init__(
        self,
        feed: Iterable[Event],
        strategy: Strategy,
        *,
        venue: str,
        initial_cash: float = 10_000.0,
        config: Optional[FillModelConfig] = None,
        adaptive_path: bool = False,
    ) -> None:
        self._feed = feed
        self._strategy = strategy
        self._venue = venue
        # The report labels a fee nothing proves `unverified` and says so, so a backtest keeps
        # running on those venues instead of rejecting every order. An explicit choice wins.
        self._config = config or FillModelConfig()
        if self._config.allow_unmodeled_fees is None:
            self._config = replace(self._config, allow_unmodeled_fees=True)
        self._adaptive_path = adaptive_path
        self.portfolio = Portfolio(initial_cash=initial_cash)
        self.open_orders: list[Order] = []
        self._orders: list[Order] = []
        self._fills: list[Fill] = []
        self._next_order_id = 0
        #: Real feeds show one price per side. Each lot tracks total shares and the
        #: micro-shares each working order took. Both survive republication together.
        self._book: Optional[Book] = None
        self._consumed: LevelConsumption = {}
        self._own_micro: dict[BookSide, dict[str, int]] = {"ask": {}, "bid": {}}
        #: The book the event being handled CARRIED, if it carried one. An order placed
        #: while a book event is delivered may not fill against that book (see `_place`).
        self._event_book: Optional[Book] = None
        #: A changed signal on previously seen liquidity delivers without matching.
        self._repeated_liquidity = False
        self._saw_tob = False
        self._counts_by_kind: dict[str, int] = {}
        self._counts_by_quality: dict[str, int] = {}
        self._degraded_bars = 0
        self._stale_skips = 0
        #: Accepted quotes whose best bid was above their best ask. Nothing fills on them.
        self._crossed_books = 0
        #: Events that could not be matched at all because no book had arrived yet.
        self._no_book_events = 0
        #: Bars that reached working orders carrying no traded volume — no liquidity.
        self._no_liquidity_bars = 0
        #: Rejected observations carry no new information and never reach callbacks.
        self._replayed_rows = 0
        self._discarded_rows = 0
        #: Full event and liquidity identities share the same time-bounded memory,
        #: so new signals can be delivered without supplying an old lot again.
        self._seen: dict[tuple[object, ...], int] = {}
        #: Arrival order lets pruning visit each identity once instead of scanning all.
        self._seen_queue: deque[tuple[int, tuple[object, ...]]] = deque()
        #: The staleness window retains at least the two newest observation timestamps.
        #: Only advancing time expires identities; the number of rows never does.
        #: This clock is the maximum availability timestamp across ALL event kinds.
        self._latest_observation_ts: int | None = None
        self._identity_horizon = 0
        self._ran = False

    # -- order entry -------------------------------------------------------------

    def _place(
        self, side: Side, size: float, price: float, tif: Tif, index: int, ts: int
    ) -> str:
        self._next_order_id += 1
        order = Order(
            order_id=f"o{self._next_order_id}",
            side=side,
            price=price,
            size=size,
            tif=tif,
            placed_index=index,
            placed_ts=ts,
            # The observation that CAUSED this order is not liquidity it may take: a
            # strategy placing while it handles book B(t) acted on that very quote, and
            # filling against it — here or at any print while it still stands — trades
            # into the cause. Recorded independently of later evaluations, so the order
            # fills no earlier than the NEXT book.
            # A changed signal may carry an older ladder than the retained book.
            # Both observed books are already visible at placement and stay forbidden.
            causal_updates=(
                set()
                if self._event_book is None
                else {
                    _book_key(book)
                    for book in (self._event_book, self._book)
                    if book is not None
                }
            ),
        )
        self._orders.append(order)
        if (
            not is_finite_number(size)
            or size <= EPSILON
            or size < MODEL_SHARE_STEP
            or size > MAX_MODEL_SHARES
            or not is_finite_number(price)
            or not 0 < price <= 1
            # The fill model refuses an unknown time in force, which would abort the run.
            or tif not in ("GTC", "IOC", "FOK")
        ):
            # Refuse nonsense loudly in the run log rather than silently dropping it.
            # A non-finite size is nonsense the FEE MODEL also refuses to price, so it
            # is caught here rather than raised out of the reservation below.
            # A size past the FILL model's share bound is priceable, but it cannot be
            # planned on the model's micro-share grid, so it would raise a
            # FillModelInputError out of a later matching pass instead. Refused on the
            # same footing, so one oversized order costs its own line in the run log
            # rather than the whole run (Opus L4 pass 6 F1).
            # A size BELOW the grid's last place cannot be planned either: it floors to
            # nothing, so it could never fill and would never say why. Refused here for
            # the same reason, and on the same footing (Opus L4 review 7 F2).
            order.status = "rejected"
            order.reject_reason = "invalid_order"
            return order.order_id
        # Two different fees, reserved differently. A BUY pays its per-fill charges out
        # of cash, so it reserves what they would come to if it filled in full at its own
        # limit; a sell nets those out of its proceeds and reserves none of them, which
        # is what lets a fully invested account still liquidate. The venue's ORDER-LEVEL
        # charge is reserved by both sides, because it is taken when the
        # order stops working whether or not the proceeds covered it. An order that
        # could not pay is refused here rather than filling into an overdraft (the
        # TypeScript paper intake reserves the same sum on the buy side).
        fill_fees = fee_for_fill(self._venue, price, size).fee if side == "buy" else 0.0
        order_fee = order_fee_reserve(self._venue, fill_fees)
        fee = fill_fees + order_fee
        if not self.portfolio.can_reserve(side, price, size, fee):
            order.status = "rejected"
            if side == "sell" and size > self.portfolio.available_shares + EPSILON:
                order.reject_reason = "insufficient_position"
            else:
                # A buy short of cash, or a sell holding the shares but not the cash its
                # order-level fee will cost.
                order.reject_reason = "insufficient_cash"
        else:
            self.portfolio.reserve(side, price, size, fee)
            order.reserved_fee = fill_fees
            order.reserved_order_fee = order_fee
            self.open_orders.append(order)
        return order.order_id

    def _cancel(self, order_id: str) -> bool:
        for order in self.open_orders:
            if order.order_id == order_id:
                self._close_order(order, "canceled")
                return True
        return False

    def _close_order(self, order: Order, status: OrderStatus) -> None:
        """Settle the order-level fee, release what the remainder still reserves, and
        take the order off the book."""
        if order.filled > EPSILON:
            # Rule 4's per-fill charge is not the whole fee: a venue minimum or fixed
            # per-transaction charge applies ONCE, to the order, and only to one that
            # actually traded. Settled here, where the order stops working, because
            # until now it could still have filled more and cleared the floor itself.
            surcharge = (
                order_fee_total(
                    self._venue, order.price, order.side, order.fee_paid, order.had_taker_fill
                )
                - order.fee_paid
            )
            if surcharge > EPSILON:
                self.portfolio.charge_fee(surcharge)
        # The fee reservation is released WHOLE here: fees left cash as each fill was
        # booked, so what is still reserved for them was never spent.
        self.portfolio.release(
            order.side, order.price, order.remaining, order.reserved_fee + order.reserved_order_fee
        )
        order.reserved_fee = 0.0
        order.reserved_order_fee = 0.0
        order.status = status
        self._own_micro[_book_side_for(order.side)].pop(order.order_id, None)
        if order in self.open_orders:
            self.open_orders.remove(order)

    # -- matching ----------------------------------------------------------------

    def _match(
        self,
        book: Book,
        now_ms: int,
        index: int,
        consumed: LevelConsumption,
        window_open_ts: Optional[int] = None,
        mark: int = 0,
    ) -> None:
        """Evaluate every eligible working order against one book, oldest order first.

        `window_open_ts` is when the information this book represents STARTED: a tick is
        instantaneous (its own timestamp), a bar's window opens at the bar's open. An
        order placed after that moment cannot fill against it.

        `mark` distinguishes the synthetic marks of one bar, which share the bar's close
        stamp and may repeat a price: each is its own book update.
        """
        book_key = _book_key(book)
        update = (book, mark)
        opened = now_ms if window_open_ts is None else window_open_ts
        for order in list(self.open_orders):
            if order.placed_index >= index:
                # Structurally impossible (matching runs before delivery) — assert it
                # anyway: this is the invariant the whole result rests on.
                raise LookAheadError(
                    f"order {order.order_id} placed at event {order.placed_index} "
                    f"was offered a fill at event {index}"
                )
            if order.remaining < MODEL_SHARE_STEP:
                # `remaining` is `size - filled` in floats and `filled` accumulates one
                # fill at a time, so a long walk can leave a residue finer than the grid's
                # last place. There is no quantity there to fill, and the model refuses
                # such a size as a caller error, so the order is FINISHED here rather than
                # offered again and raising FillModelInputError out of the matching pass
                # (Opus L4 review 7 F2). The order has already filled everything it can:
                # `_close_order` settles its fee and gives the residue's reservation back.
                self._close_order(order, "filled")
                continue
            if opened < order.placed_ts:
                # This book's window opened BEFORE the order existed. On a mixed feed a
                # bar that was already running at placement covers time the order did
                # not, and filling against it hands the strategy a price from its past.
                continue
            if book_key in order.causal_updates:
                # The order's cause stays forbidden even after other books were tried.
                continue
            if order.last_update is not None and order.last_update == update:
                # A print against the same book needs no second evaluation.
                continue
            order.last_update = update
            sim = SimOrder(
                side=order.side,
                price=order.price,
                remaining=order.remaining,
                tif=order.tif,
                resting=order.resting,
            )
            # Synthetic candle marks each have fresh volume, independent of real quotes.
            own = self._own_micro[_book_side_for(order.side)] if window_open_ts is None else None
            taken = own.get(order.order_id, 0) if own is not None else 0
            result = _apply_fill_model(
                sim, book, self._venue, now_ms, consumed, self._config, prior_fills=None,
                own_micro=taken,
            )

            if result.skip_reason in ("stale_book", "future_book"):
                # Rule 5: the book could not be read, so this was never a chance to fill
                # that the order declined. It waits, whatever its time in force.
                self._stale_skips += 1
                continue
            if result.skip_reason == "crossed_book":
                # `_absorb` counted this quote once. The order waits for an honest book.
                continue

            if not self._can_pay(order, result.fills):
                # Refused WHOLE: an order that cannot pay takes nothing, so the ledger
                # below is never touched and the displayed lot stays intact for the
                # next order (rule 3).
                self._close_order(order, "rejected")
                order.reject_reason = order.reject_reason or "insufficient_cash"
                continue
            for fill in result.fills:
                self._record_fill(order, fill, now_ms)
            # Rule 3's ledger records what was actually TAKEN, so it is committed only
            # once the fills above are booked.
            consumed.clear()
            consumed.update(result.consumed)
            if own is not None and result.filled_size:
                own[order.order_id] = taken + _micro_shares(result.filled_size)
            # Rule 2 applies from the SECOND evaluation on: the order has arrived and is
            # now a passive quote, which waits for a cross instead of walking the ladder.
            order.resting = True
            if result.disposition == "filled":
                self._close_order(order, "filled")
            elif result.disposition == "canceled":
                self._close_order(order, "canceled")
            elif result.disposition == "rejected":
                self._close_order(order, "rejected")
                # A strict config refuses an unpriced fee, which says nothing about depth.
                order.reject_reason = order.reject_reason or (
                    "unmodeled_fee"
                    if result.skip_reason == "unmodeled_fee"
                    else "fok_insufficient_depth"
                )

    def _can_pay(self, order: Order, fills: Sequence[SimFill]) -> bool:
        """Whether the account can afford EVERY fill one evaluation produced.

        An order may spend what IT still reserves plus the cash no order has claimed,
        and nothing else. Reservations are estimates priced at the order's own limit in
        one piece, and a venue that ceils every fill can charge a hair more across
        several — which, measured against total cash, would be taken out of another
        order's reservation.

        BOTH sides are checked. A sell earns cash, but a fractional fill on a venue that
        ceils to the cent can pay more fee than it earns proceeds, and that difference
        comes out of the same account.
        """
        free = self.portfolio.available_cash
        fee_paid = order.fee_paid
        reserved_fee = order.reserved_fee
        reserved_order_fee = order.reserved_order_fee
        for fill in fills:
            # What this fill releases of its OWN order's reservations, and what it costs.
            from_fills, from_order = fee_draw(
                self._venue, fill.fee, fee_paid, reserved_fee, reserved_order_fee
            )
            fee_paid += fill.fee
            reserved_fee -= from_fills
            reserved_order_fee -= from_order
            spent_fee = from_fills + from_order
            if order.side == "buy":
                free += (order.price - fill.price) * fill.size + spent_fee - fill.fee
            else:
                free += fill.price * fill.size - fill.fee + spent_fee
            if free < -EPSILON:
                return False
        return True

    def _record_fill(self, order: Order, fill: SimFill, ts: int) -> None:
        # The reservation is released at the ORDER's price; the fill may print better.
        # The fee reservation is released as the fee is CHARGED: money that has already
        # left cash must not go on being held against it, or the same dollar is counted
        # twice and the next order is refused funds the account has.
        from_fills, from_order = fee_draw(
            self._venue, fill.fee, order.fee_paid, order.reserved_fee, order.reserved_order_fee
        )
        order.reserved_fee -= from_fills
        order.reserved_order_fee -= from_order
        self.portfolio.release(order.side, order.price, fill.size, from_fills + from_order)
        self.portfolio.apply_fill(ts, order.side, fill.price, fill.size, fill.fee)
        order.filled += fill.size
        order.fee_paid += fill.fee
        order.had_taker_fill = order.had_taker_fill or fill.liquidity == "taker"
        self._fills.append(
            Fill(
                ts=ts,
                order_id=order.order_id,
                side=order.side,
                price=fill.price,
                size=fill.size,
                fee=fill.fee,
                fee_model=fill.fee_model,
                liquidity=fill.liquidity,
                rule=fill.rule,
                book_ts=fill.book_ts,
            )
        )

    def _first_sighting(self, key: tuple[object, ...], ts: int) -> bool:
        """True when this observation is new — and it is remembered from here on.

        Remembering only the PREVIOUS observation is not enough: overlapping archives
        deliver A, B, A, and a bar of one resolution can land between two copies of a
        bar of another. Nor is remembering only the last few: a venue can print dozens
        of distinct quotes under one timestamp, and the replay comes after them.
        """
        if key in self._seen:
            # Event and liquidity identities each get one first sighting per window.
            return False
        self._seen[key] = ts
        self._seen_queue.append((ts, key))
        return True

    # -- per-event market state --------------------------------------------------

    def _carry_lot(self, side: BookSide, price: Optional[float], size: Optional[float]) -> None:
        """Carry the shared and per-order takes for one top-of-book price."""
        lots = self._consumed.get(side)
        if not lots:
            return
        own = self._own_micro[side]
        if price is None or price not in lots or size == 0:
            del self._consumed[side]
            own.clear()
        elif is_finite_number(size) and 0 < size < lots[price]:
            # Shrink both ledgers to the remaining display. Unknown size proves
            # nothing about a withdrawal, so it leaves both ledgers intact.
            limit = _micro_shares(size)
            lots[price] = limit / 1_000_000
            for order_id, taken in own.items():
                own[order_id] = min(taken, limit)

    def _absorb(self, ev: Event) -> bool:
        """Count the input row; absorb new information and return whether it is accepted."""
        self._counts_by_kind[ev.k] = self._counts_by_kind.get(ev.k, 0) + 1
        if not isinstance(ev, TobEvent):
            # Input quality counts include rejected rows, just like kind counts.
            self._counts_by_quality[ev.quality] = self._counts_by_quality.get(ev.quality, 0) + 1
        self._event_book = None  # only a book event carries one
        self._repeated_liquidity = False
        ts = availability_ts(ev)
        if self._latest_observation_ts is not None and ts < self._latest_observation_ts:
            # Late rows of ANY kind cannot use future state or move the clock backwards.
            self._discarded_rows += 1
            return False
        if self._latest_observation_ts is None or ts > self._latest_observation_ts:
            # Age memory only as time advances, retaining the previous timestamp even
            # across gaps longer than staleness. Same-timestamp bursts evict nothing.
            previous = ts if self._latest_observation_ts is None else self._latest_observation_ts
            self._identity_horizon = min(previous, ts - self._config.staleness_ms)
            # Accepted timestamps are ordered, so popping each identity once gives
            # amortized O(1) pruning. The horizon bounds memory only, not row admission.
            while self._seen_queue and self._seen_queue[0][0] < self._identity_horizon:
                _, identity = self._seen_queue.popleft()
                del self._seen[identity]
            self._latest_observation_ts = ts
        if not self._first_sighting(("event", ev), ts):
            # Frozen event equality includes EVERY field; only exact repeats are replays.
            self._replayed_rows += 1
            return False
        if isinstance(ev, TobEvent):
            bid, ask = _book_price(ev.bid), _book_price(ev.ask)
            book = Book(
                ts_recv=ev.ts,
                bids=[BookLevel(bid, ev.bid_size)] if _quoted(bid, ev.bid_size) else [],
                asks=[BookLevel(ask, ev.ask_size)] if _quoted(ask, ev.ask_size) else [],
            )
            self._repeated_liquidity = not self._first_sighting(_book_key(book), ts)
            self._saw_tob = True
            self._event_book = book
            # The model reports an unreadable price itself, so only real prices are compared.
            if is_finite_number(bid) and is_finite_number(ask) and is_crossed(book):
                # As in Agent Studio, a crossed quote ends the book before it, says nothing about
                # the lots orders already took, and marks no position. It stays as the standing
                # book, so the model declines every order until the next honest one.
                self._crossed_books += 1
                self._book = book
                return True
            if not self._repeated_liquidity:
                self._carry_lot("bid", bid, ev.bid_size)
                self._carry_lot("ask", ask, ev.ask_size)
                self._book = book
            self.portfolio.mark_price(ev.mid if ev.mid is not None else _mid_of(ev))
            return True
        if isinstance(ev, TradeEvent):
            self.portfolio.mark_price(ev.price)
            return True
        # A provenance or quality change delivers information, but no new bar volume.
        self._repeated_liquidity = not self._first_sighting(_bar_key(ev), ts)
        if ev.degraded:
            self._degraded_bars += 1
        self.portfolio.mark_price(ev.close)
        return True

    def _candle_marks(self, ev: CandleEvent) -> list[float]:
        """The prices a bar is matched against, in the order they are visited.

        Prices only: every mark of a bar is stamped at the bar's CLOSE, because that is
        when the bar — its open included — first became knowable. The order of this list
        is the whole path model.

        A degraded bar yields ONLY its close: its extremes were reconstructed or
        flagged, and filling against a price that may never have traded is the most
        flattering lie a backtest can tell.
        """
        if ev.degraded:
            return [ev.close]
        if self._adaptive_path:
            low_first = (ev.open - ev.low) <= (ev.high - ev.open)
        else:
            # Pessimistic default: the low is visited before the high, so a long
            # position's stop is reached before its target.
            low_first = True
        extremes = [ev.low, ev.high] if low_first else [ev.high, ev.low]
        return [ev.open, extremes[0], extremes[1], ev.close]

    def _synthetic_book(self, ts: int, price: float, size: float) -> Book:
        """A one-level book at `price`. A bar records a price, not a ladder."""
        level = BookLevel(price=price, size=size)
        return Book(ts_recv=ts, bids=[level], asks=[level])

    def _match_candle(self, ev: CandleEvent, index: int) -> None:
        """Walk an accepted bar's marks, matching against each as its own fresh book."""
        # A bar that records NO traded volume is evidence that nothing traded, not that
        # anything could: it supplies no liquidity at all. Selecting an INFINITE level here
        # made an empty bar an unlimited fill source, the opposite of what it says.
        if ev.volume is None or ev.volume <= 0:
            if self.open_orders:
                self._no_liquidity_bars += 1
            return
        marks = self._candle_marks(ev)
        # The bar's own volume is the only liquidity evidence it carries, split across
        # the marks so one bar cannot supply its volume four times over.
        size = ev.volume / len(marks)
        # Every mark is stamped at the bar's CLOSE — the moment the whole bar first
        # became knowable — and carries the bar's OPEN as its window, so an order placed
        # while the bar was already running cannot fill against it.
        close_ts = ev.ts + resolution_ms(ev.resolution)
        for mark, price in enumerate(marks):
            consumed: LevelConsumption = {}
            self._match(
                self._synthetic_book(close_ts, price, size), close_ts, index, consumed, ev.ts, mark
            )

    # -- the loop ----------------------------------------------------------------

    def run(self) -> BacktestResult:
        """Replay the whole feed once and return the result. Not re-runnable."""
        if self._ran:
            raise RuntimeError("a Backtest runs once; build a new one to replay the feed")
        self._ran = True

        start_ts: Optional[int] = None
        end_ts: Optional[int] = None
        index = -1
        # index -1: on_start happens BEFORE event 0, so orders it places are
        # eligible to fill at event 0 (and only there onwards).
        self._call(self._strategy.on_start, 0, -1)

        for index, ev in enumerate(self._feed):
            now = availability_ts(ev)
            # 1: absorb. Rejected observations cannot match the retained book, deliver
            # callbacks, or distort the equity curve and the accepted run's end time.
            if not self._absorb(ev):
                continue
            if start_ts is None:
                start_ts = now
            end_ts = now

            # 2: match what was ALREADY working. 3: deliver. 4: sample.
            if not self._repeated_liquidity:
                # A signal-only update cannot trigger fills or another participation cap.
                if isinstance(ev, CandleEvent) and not self._saw_tob:
                    # Candle-only feed: the bar is the only price evidence there is.
                    self._match_candle(ev, index)
                elif self._book is not None:
                    self._match(self._book, now, index, self._consumed)
                elif self.open_orders:
                    # A trade tape carries no depth to fill against, and inventing one is
                    # exactly the fabrication this model exists to refuse. Counted, so the
                    # report can say why nothing filled instead of implying nothing tried.
                    self._no_book_events += 1
            self._deliver(ev, now, index)
            # 4: sample AFTER the strategy has acted: a callback can cancel an order
            # and settle its order-level fee, and a sample taken before that reports
            # equity the account no longer has.
            self.portfolio.sample(now)

        self._call(self._strategy.on_finish, end_ts or 0, index + 1)
        # Orders still working at the end never filled; release what they reserved so
        # the closing cash figure is the truth.
        for order in list(self.open_orders):
            self._close_order(order, "canceled")
        # Closing them can still move cash — an order-level fee settles when an order
        # that traded stops working — and the last sample was taken before that. Re-take
        # it, so the equity curve and every metric over it carry every charge.
        self.portfolio.resample_last()

        return BacktestResult(
            venue=self._venue,
            initial_cash=self.portfolio.initial_cash,
            portfolio=self.portfolio,
            orders=tuple(self._orders),
            fills=tuple(self._fills),
            equity_curve=tuple(self.portfolio.equity_curve),
            counts_by_kind=dict(self._counts_by_kind),
            counts_by_quality=dict(self._counts_by_quality),
            degraded_bars=self._degraded_bars,
            stale_skips=self._stale_skips,
            crossed_books=self._crossed_books,
            no_book_events=self._no_book_events,
            no_liquidity_bars=self._no_liquidity_bars,
            replayed_rows=self._replayed_rows,
            discarded_rows=self._discarded_rows,
            start_ts=start_ts,
            end_ts=end_ts,
            adaptive_path=self._adaptive_path,
            staleness_ms=self._config.staleness_ms,
            participation_cap=self._config.participation_cap,
        )

    def _deliver(self, ev: Event, now: int, index: int) -> None:
        ctx = _EventContext(self, now, index)
        try:
            self._strategy.on_event(ev, ctx)
        finally:
            ctx._active = False  # the context dies with the call that owned it

    def _call(self, hook: object, now: int, index: int) -> None:
        ctx = _EventContext(self, now, index)
        try:
            hook(ctx)  # type: ignore[operator]
        finally:
            ctx._active = False


def _bar_key(ev: CandleEvent) -> tuple[object, ...]:
    """What makes two bars the SAME observation: the window they cover, and the trading
    they record. Provenance fields are deliberately out — a bar re-sourced with the same
    window and the same prices is still one bar's worth of liquidity."""
    return ("bar", ev.ts, ev.resolution, ev.open, ev.high, ev.low, ev.close, ev.volume)


def _book_key(book: Book) -> tuple[object, ...]:
    """What makes two book rows the SAME observation: when we received it, and the
    ladder it showed."""
    return (
        "tob",
        book.ts_recv,
        tuple((level.price, level.size) for level in book.bids),
        tuple((level.price, level.size) for level in book.asks),
    )


def _book_price(price: Optional[float]) -> Optional[float]:
    """Match paper's six-place price key without rounding invalid inputs into range."""
    if not is_finite_number(price) or not 0 <= price <= 1:
        return price
    return math.floor(price * 1_000_000 + 0.5) / 1_000_000


def _quoted(price: Optional[float], size: Optional[float]) -> bool:
    """A side is only tradeable when BOTH its price and its displayed size are known."""
    return price is not None and size is not None and size > 0


def _mid_of(ev: TobEvent) -> Optional[float]:
    """Fall back to the arithmetic mid, then to the last print, then to nothing."""
    if ev.bid is not None and ev.ask is not None:
        return (ev.bid + ev.ask) / 2
    return ev.last
