"""Synchronous Direct order runtime with durable intent and drop-copy recovery."""
from __future__ import annotations

import threading
import time
from collections.abc import Callable, Mapping
from contextlib import ExitStack
from dataclasses import dataclass, field, replace
from decimal import Decimal, localcontext
from fractions import Fraction
from typing import Any, Literal, Protocol

from ..errors import POLYMARKET_PUSD_SPENDERS, PolymarketMaxPusdApprovalRequiredError
from .drop_copy import (
    _VENUE_RE,
    MAX_EPOCH_MS,
    DropCopyBatcher,
    _parse_lease_id,
)
from .market_spec import (
    MAX_MARKET_SPEC_TTL_MS,
    MarketExecutionSpecPayload,
    MarketSpecError,
    _is_pos_dec,
    _is_uint,
)
from .wal import (
    DirectOrder,
    DirectWal,
    DropCopy,
    Fill,
    WalRecord,
    _collateral,
    _id_used,
    _positive,
    _valid_fill,
    _valid_id,
    _valid_order,
)


class DirectSessionError(RuntimeError):
    """A Direct operation failed. Unknown venue outcomes require reconciliation."""


@dataclass(frozen=True, slots=True)
class ActiveLease:
    lease_id: str
    lease_tag: int
    venue: str
    account_ref: str
    expires_at_ms: int
    exposure_slice: float
    active: bool = True
    # Optional USD limit on the collateral of each single order. None leaves only exposure_slice.
    max_per_order_usd: float | None = None


@dataclass(frozen=True, slots=True)
class OrderResult:
    accepted: bool
    venue_order_id: str | None = None
    fills: tuple[Fill, ...] = ()


@dataclass(frozen=True, slots=True)
class VenueRequest:
    method: Literal["GET", "POST", "DELETE", "PUT", "PATCH"]
    path: str
    headers: Mapping[str, str] = field(default_factory=dict, repr=False)
    body: str | bytes | None = field(default=None, repr=False)


@dataclass(frozen=True, slots=True)
class VenueResponse:
    status: int
    body: bytes = field(repr=False)


class VenueDirectAdapter(Protocol):
    venue: str
    origin: str

    def sign_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int) -> VenueRequest: ...
    def parse_order(self, response: VenueResponse) -> OrderResult: ...
    def sign_cancel(self, venue_order_id: str) -> VenueRequest: ...
    def parse_cancel(self, response: VenueResponse) -> bool: ...


class VenueTransport(Protocol):
    """Implementations must enforce allowed HTTPS origins and refuse redirects."""

    def send(self, origin: str, request: VenueRequest) -> VenueResponse: ...
    def close(self) -> None: ...


class MarketSpecProvider(Protocol):
    """MarketSpecCache or another provider that verifies signatures before returning."""

    def get(self, venue: str, market_id: str, outcome_id: str) -> MarketExecutionSpecPayload: ...


def _check_spec(spec: MarketExecutionSpecPayload, venue: str, order: DirectOrder, now: int) -> None:
    if not (
        type(spec) is MarketExecutionSpecPayload and type(spec.version) is int and spec.version == 1
        and (spec.venue, spec.market_id, spec.outcome_id) == (venue, order.market_id, order.outcome_id)
        and (spec.exchange_contract is None or _valid_id(spec.exchange_contract, 512))
        and type(spec.neg_risk) is bool and _is_uint(spec.spec_seq) and _is_uint(spec.taker_delay_ms)
        and _is_uint(spec.fee_rate_bps) and spec.fee_rate_bps <= 10000
        and _is_uint(spec.issued_at_ms) and _is_uint(spec.expires_at_ms)
        and spec.issued_at_ms <= now < spec.expires_at_ms <= spec.issued_at_ms + MAX_MARKET_SPEC_TTL_MS
        and _is_pos_dec(spec.tick_size) and len(spec.tick_size) <= 512
        and _is_pos_dec(spec.min_order_size) and len(spec.min_order_size) <= 512
    ):
        raise MarketSpecError("INVALID_SPEC", "Invalid or expired market spec")
    if (Fraction(str(order.price)) % Fraction(spec.tick_size)
            or Fraction(str(order.size)) < Fraction(spec.min_order_size)):
        raise MarketSpecError("ORDER_BOUNDS", "Order outside market bounds")


def _own_ids(adapter: Any, **ids: str) -> dict[str, Any]:
    """Name the order for adapters that set needs_order_ids. Other adapters get only the response."""
    return ids if getattr(adapter, "needs_order_ids", False) is True else {}


def _result(raw: OrderResult, order: DirectOrder) -> OrderResult:
    if not (
        type(raw) is OrderResult and type(raw.accepted) is bool
        and (_valid_id(raw.venue_order_id) or (not raw.accepted and raw.venue_order_id is None))
        and type(raw.fills) in (list, tuple)
    ):
        raise ValueError
    fills: dict[str, Fill] = {}
    for fill in raw.fills:
        if not raw.accepted or not _valid_fill(fill) or fills.setdefault(fill.fill_id, fill) != fill:
            raise ValueError
    if sum(Fraction(str(f.size)) for f in fills.values()) > Fraction(str(order.size)):
        raise ValueError
    return replace(raw, fills=tuple(fills.values()))


def _event(copy: DropCopy) -> dict[str, Any]:
    r = copy.record
    order = r.order
    assert order is not None
    with localcontext() as ctx:
        ctx.prec = 40
        remaining = Decimal(str(order.size)) - copy.filled_size
    status = {
        "intent": "in_flight", "ack": "acked", "reject": "failed",
        "cancel": "cancel_requested", "terminal": "canceled",
        "fill": "partly_filled" if remaining else "filled",
    }[r.type]
    event_kind = "canceled" if status == "failed" else status
    if r.type == "ack" and copy.filled_size:
        # A rejected cancel restores the partial order without reporting another trade.
        status = "partly_filled"
    event = {
        "venue": r.venue, "accountRef": r.account_ref, "marketId": order.market_id,
        "outcomeId": order.outcome_id, "clientOrderId": r.id, "venueOrderId": r.venue_order_id,
        "eventId": f"{r.lease_id}:{copy.seq}", "sequence": copy.seq,
        "orderStatus": status, "eventKind": event_kind,
        "settlementStatus": None, "rawStatus": None, "filledSize": format(copy.filled_size, "f"),
        "remainingSize": format(remaining, "f"), "sourceTimestamp": r.timestamp_ms,
        "receivedAt": r.timestamp_ms, "price": order.price,
        "metadata": {"salt": r.salt, "side": order.side},
    }
    if r.fill:
        event.update(eventKind="fill", tradeId=r.fill.fill_id, price=r.fill.price)
    return event


class DirectSession:
    """Owns the WAL, transport and dedicated batcher. The verified spec provider is borrowed.

    Call flush_drop_copies periodically. Placement never waits for the reporting network.
    recover_pending returns ambiguous operations for reconciliation, never automatic resend.
    """

    def __init__(
        self, *, lease: ActiveLease, wal: DirectWal, market_specs: MarketSpecProvider,
        drop_copies: DropCopyBatcher, adapter: VenueDirectAdapter, transport: VenueTransport,
        now_ms: Callable[[], int] | None = None, can_place: Callable[[DirectOrder], bool] | None = None,
    ) -> None:
        if not (
            type(lease) is ActiveLease and _valid_id(lease.account_ref)
            and type(lease.venue) is str and _VENUE_RE.fullmatch(lease.venue) and lease.venue == adapter.venue
            and _is_uint(lease.lease_tag) and lease.lease_tag < 1 << 21
            and _is_uint(lease.expires_at_ms) and _positive(lease.exposure_slice)
            and (lease.max_per_order_usd is None or _positive(lease.max_per_order_usd))
        ):
            raise DirectSessionError("Invalid or mismatched lease")
        self._lease = replace(lease, lease_id=_parse_lease_id(lease.lease_id))
        state = wal.snapshot()
        binding = lease.venue, lease.account_ref
        last = state.last_salt_by_lease.get(self._lease.lease_id)
        if (state.lease_bindings.get(self._lease.lease_id, binding) != binding
                or (last is not None and last >> 32 != lease.lease_tag)):
            raise DirectSessionError("Mismatched journal lease")
        stats = drop_copies.stats()
        if stats.queued or stats.in_flight:
            raise DirectSessionError("Session requires a dedicated empty batcher")
        drop_copies._resolve_lease_id(self._lease.lease_id)
        for copy in state.unflushed_drop_copies:
            drop_copies._resolve_lease_id(copy.record.lease_id)
        self._wal, self._specs, self._copies = wal, market_specs, drop_copies
        self._adapter, self._transport = adapter, transport
        self._now = now_ms or (lambda: time.time_ns() // 1_000_000)
        self._can_place = can_place
        self._lock = threading.RLock()
        self._closed = False
        self._queued = 0
        self._sent = stats.sent
        # A crash before intent cannot have dispatched the order. Keep its consumed salt.
        for r in state.reservations.values():
            if r.type == "reserve" and r.lease_id == self._lease.lease_id:
                wal.append(WalRecord("terminal", r.lease_id, r.id, self._time()))
        self._enqueue()

    def _ready(self) -> None:
        if self._closed:
            raise DirectSessionError("Session closed")

    def _time(self) -> int:
        self._ready()
        now = self._now()
        if type(now) is not int or not 0 < now <= MAX_EPOCH_MS:
            raise DirectSessionError("Invalid clock reading")
        return now

    def _guard(self, order: DirectOrder) -> int:
        lease = self._lease
        if self._can_place is not None:
            guard_failed = False
            allowed: Any = False
            try:
                allowed = self._can_place(order)
            except Exception:  # noqa: BLE001
                guard_failed = True
            if guard_failed:
                raise DirectSessionError("Placement guard unavailable")
            if allowed is not True:
                raise DirectSessionError("Placement halted")
        now = self._time()
        if lease.active is not True or lease.venue != self._adapter.venue or now >= lease.expires_at_ms:
            raise DirectSessionError("Lease inactive")
        return now

    def _enqueue(self) -> None:
        copies = self._wal.snapshot().unflushed_drop_copies
        for copy in copies[self._queued:]:
            try:
                self._copies.enqueue(_event(copy), lease_id=copy.record.lease_id)
            except Exception:  # noqa: BLE001
                # Reporting failures cannot change a venue outcome. Retry in sequence on flush.
                break
            self._queued += 1

    def flush_drop_copies(self) -> bool:
        """Checkpoint only confirmed batches. Replay partial failures with stable event IDs."""
        with self._lock:
            self._ready()
            while copies := self._wal.snapshot().unflushed_drop_copies:
                self._enqueue()
                if not self._queued:
                    return False
                self._copies.flush()
                sent = self._copies.stats().sent
                count, self._queued = self._queued, 0
                confirmed = sent - self._sent == count
                self._sent = sent
                if not confirmed:
                    return False
                self._wal.mark_flushed(copies[count - 1].seq)
            return True

    def recover_pending(self) -> tuple[WalRecord, ...]:
        """Return all unknown-outcome intents and cancels for this venue and account across lease restarts."""
        with self._lock:
            self._ready()
            pending = self._wal.recover().pending_intents
            return tuple(
                r for r in pending.values()
                if r.lease_id == self._lease.lease_id
                or (r.venue == self._lease.venue and r.account_ref == self._lease.account_ref)
            )

    def place_order(self, order: DirectOrder) -> OrderResult:
        with self._lock, ExitStack() as unsent:
            self._ready()
            if not _valid_order(order):
                raise DirectSessionError("Invalid order")
            lease = self._lease
            self._guard(order)
            spec = self._specs.get(lease.venue, order.market_id, order.outcome_id)
            now = self._guard(order)
            _check_spec(spec, lease.venue, order, now)
            state = self._wal.snapshot()
            if _id_used(state, (lease.lease_id, order.id)):
                raise DirectSessionError("Duplicate order: client order ID already used")
            collateral = _collateral(order, lease.venue)
            if lease.max_per_order_usd is not None and collateral > Fraction(str(lease.max_per_order_usd)):
                raise DirectSessionError("Per-order cap exceeded")
            reserved = sum(
                _collateral(r.order, r.venue) for r in state.reservations.values()
                if r.lease_id == lease.lease_id and r.order is not None
            )
            spent = state.closed_notional_by_lease.get(lease.lease_id, Fraction(0))
            if spent + reserved + collateral > Fraction(str(lease.exposure_slice)):
                raise DirectSessionError("Lease cap exceeded")
            last = state.last_salt_by_lease.get(lease.lease_id)
            salt = lease.lease_tag << 32 if last is None else last + 1
            if salt >> 32 != lease.lease_tag:
                raise DirectSessionError("Lease sequence exhausted or mismatched")
            ref = lease.lease_id, order.id
            self._wal.append(WalRecord("reserve", *ref, now, order, lease.venue, lease.account_ref, salt))
            try:
                sign_failed = False
                wire: VenueRequest | None = None
                try:
                    wire = self._adapter.sign_order(order, spec, salt)
                except Exception:  # noqa: BLE001
                    sign_failed = True
                if sign_failed or wire is None:
                    raise DirectSessionError("Venue signing failed")
                release = getattr(self._adapter, "_release_unsent_order", None)
                if callable(release):
                    unsent.callback(release, order, salt)
                now = self._guard(order)
                _check_spec(spec, lease.venue, order, now)
            except BaseException:
                if not self._closed:
                    self._wal.append(WalRecord("terminal", *ref, now))
                raise
            self._wal.append(WalRecord("intent", *ref, now))
            self._enqueue()
            # Once send starts, even a transport error can leave a live order.
            unsent.pop_all()
            result: OrderResult | None = None
            max_pusd_refused = False
            send_failed = False
            try:
                response = self._transport.send(self._adapter.origin, wire)
                ids = _own_ids(self._adapter, expected_client_order_id=order.id)
                result = _result(self._adapter.parse_order(response, **ids), order)
            except PolymarketMaxPusdApprovalRequiredError:
                max_pusd_refused = True
            except Exception:  # noqa: BLE001
                send_failed = True
            if max_pusd_refused:
                # The venue definitively refused the order, so release its reservation like any reject.
                self._wal.append(WalRecord("reject", *ref, self._time()))
                self._enqueue()
                # Sessions can share an adapter, so the spenders come from this order's own spec.
                raise PolymarketMaxPusdApprovalRequiredError(
                    spenders=POLYMARKET_PUSD_SPENDERS[spec.neg_risk])
            if send_failed or result is None:
                raise DirectSessionError("Venue outcome unknown")
            now = self._time()
            kind: Literal["ack", "reject"] = "ack" if result.accepted else "reject"
            self._wal.append(WalRecord(kind, *ref, now, venue_order_id=result.venue_order_id))
            for fill in result.fills:
                self._wal.append(WalRecord("fill", *ref, now, venue_order_id=result.venue_order_id, fill=fill))
            self._enqueue()
            return result

    def record_fill(self, order_id: str, fill: Fill, *, venue_order_id: str | None = None) -> None:
        """Journal a later venue fill, even while placement is halted or after a cancel.

        Pass the venue_order_id that the venue reported with the fill. It is required if an older
        journal reused order_id, in this lease or another one. Recording an identical fill again is a
        safe no-op. This includes a fill already journaled for an earlier venue order that used the
        same order_id in this lease. Any other fill for a different venue order raises WalError and
        changes nothing.
        """
        with self._lock:
            self._wal.append(WalRecord("fill", self._lease.lease_id, order_id, self._time(),
                                       venue_order_id=venue_order_id, fill=fill))
            self._enqueue()

    def cancel_order(self, venue_order_id: str) -> bool:
        """Allow risk-reducing cancels during placement halts.

        A confirmed cancel keeps the order's full hold, because the venue can still report earlier
        fills. Call reconcile_order with the final filled size to free the unfilled part.
        """
        with self._lock:
            self._ready()
            if not _valid_id(venue_order_id) or self._adapter.venue != self._lease.venue:
                raise DirectSessionError("Invalid cancellation")
            matches = [
                r for r in self._wal.snapshot().reservations.values()
                if r.lease_id == self._lease.lease_id and r.venue_order_id == venue_order_id
            ]
            if len(matches) != 1 or matches[0].type != "ack":
                raise DirectSessionError("Missing or ambiguous acknowledged order")
            ref = self._lease.lease_id, matches[0].id
            cancel_sign_failed = False
            wire_cancel: VenueRequest | None = None
            try:
                wire_cancel = self._adapter.sign_cancel(venue_order_id)
            except Exception:  # noqa: BLE001
                cancel_sign_failed = True
            if cancel_sign_failed or wire_cancel is None:
                raise DirectSessionError("Cancellation signing failed")
            self._wal.append(WalRecord("cancel", *ref, self._time()))
            self._enqueue()
            cancel_send_failed = False
            canceled: Any = None
            try:
                response = self._transport.send(self._adapter.origin, wire_cancel)
                ids = _own_ids(self._adapter, expected_order_id=venue_order_id)
                canceled = self._adapter.parse_cancel(response, **ids)
                if type(canceled) is not bool:
                    raise ValueError
            except Exception:  # noqa: BLE001
                cancel_send_failed = True
            if cancel_send_failed or type(canceled) is not bool:
                raise DirectSessionError("Cancellation outcome unknown")
            kind: Literal["terminal", "cancel_reject"] = "terminal" if canceled else "cancel_reject"
            self._wal.append(WalRecord(kind, *ref, self._time()))
            self._enqueue()
            return canceled

    def reconcile_order(
        self, order_id: str, final_filled_size: float, *, venue_order_id: str | None = None,
    ) -> None:
        """Free the unfilled part of an ended order's hold.

        Call it only after the venue reports the order as canceled, expired or filled, with the total
        filled size from that report. It raises and keeps the hold until record_fill has journaled
        exactly that size.

        Pass the venue_order_id from that report. A report for any other venue order raises and keeps
        the hold. It is required if an older journal reused order_id, in this lease or another one.
        """
        with self._lock:
            self._ready()
            ref = self._lease.lease_id, order_id
            state = self._wal.snapshot()
            held = state.reservations.get(ref) or state.closed.get(ref)
            if held is None or held.order is None or held.type in ("reserve", "intent"):
                raise DirectSessionError("Missing acknowledged order")
            if venue_order_id is None:
                if order_id in state.ambiguous_order_ids:
                    raise DirectSessionError("Reconciling a reused order ID needs its venue order ID")
            elif venue_order_id != held.venue_order_id:
                raise DirectSessionError("Report belongs to a different venue order")
            zero = type(final_filled_size) in (int, float) and final_filled_size == 0
            if not (zero or _positive(final_filled_size)) or final_filled_size > held.order.size:
                raise DirectSessionError("Invalid final filled size")
            final = Fraction(str(final_filled_size))
            fills = state.seen_fills.get(ref, {}).values()
            if sum(Fraction(str(fill.size)) for fill, _ in fills) != final:
                raise DirectSessionError("Recorded fills do not match the final filled size")
            if ref not in state.closed:
                if held.type != "terminal":  # The venue ended the order without a confirmed cancel here.
                    self._wal.append(WalRecord("terminal", *ref, self._time()))
                self._wal.append(WalRecord("reconciled", *ref, self._time()))
                self._enqueue()
            release = getattr(self._adapter, "release_order", None)
            if callable(release) and held.venue_order_id is not None:
                release(order_id, salt=held.salt, venue_order_id=held.venue_order_id, order=held.order)

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            with ExitStack() as cleanup:
                cleanup.callback(self._wal.close)
                cleanup.callback(self._copies.close)
                cleanup.callback(self._transport.close)
                try:
                    if self._wal.available:
                        self.flush_drop_copies()
                finally:
                    self._closed = True

    def __enter__(self) -> DirectSession:  # noqa: PYI034 (Python 3.10)
        self._ready()
        return self

    def __exit__(self, *args: object) -> None:
        self.close()
