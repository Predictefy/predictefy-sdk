"""Single-writer Direct order journal. Only closed, unsigned records reach disk.

Downgrade restriction: fill records can carry venue_order_id. This field is forward-only. This SDK
reads older journals, but an SDK from before the field was added rejects the whole journal as corrupt
once one fill has it. place_order writes it for immediate fills, and record_fill writes it when the
caller passes it. Do not roll the SDK back onto such a journal, and do not edit or delete the journal
to force it: that loses holds and used order IDs. Fills without a venue order ID omit the field.
"""
from __future__ import annotations

import json
import os
import stat
import threading
import unicodedata
import zlib
from dataclasses import asdict, dataclass, field, replace
from decimal import Decimal, localcontext
from fractions import Fraction
from pathlib import Path
from typing import Any, Literal

from .drop_copy import (
    _UUID_RE,
    _VENUE_RE,
    DROP_COPY_MAX_DECIMAL,
    MAX_EPOCH_MS,
    MAX_INT32,
    _parse_decimal,
)
from .market_spec import MAX_SAFE_INTEGER, _is_valid_str

_Key = tuple[str, str]
_MAX_LINE = 65536


class WalError(ValueError):
    """Invalid record, transition or journal history."""


@dataclass(frozen=True, slots=True)
class DirectOrder:
    id: str
    market_id: str
    outcome_id: str
    side: Literal["buy", "sell"]
    price: float
    size: float


@dataclass(frozen=True, slots=True)
class Fill:
    fill_id: str
    size: float
    price: float


@dataclass(frozen=True, slots=True)
class WalRecord:
    """Reserve carries the unsigned order. Later records reference (lease_id, id)."""

    type: Literal[
        "reserve", "intent", "ack", "reject", "fill", "cancel", "cancel_reject", "terminal", "reconciled",
    ]
    lease_id: str
    id: str
    timestamp_ms: int
    order: DirectOrder | None = None
    venue: str | None = None
    account_ref: str | None = None
    salt: int | None = None
    venue_order_id: str | None = None
    fill: Fill | None = None


@dataclass(frozen=True, slots=True)
class DropCopy:
    seq: int
    record: WalRecord
    filled_size: Decimal


@dataclass
class WalState:
    last_seq: int = 0
    last_salt_by_lease: dict[str, int] = field(default_factory=dict)
    reservations: dict[_Key, WalRecord] = field(default_factory=dict)
    filled: dict[_Key, Decimal] = field(default_factory=dict)
    unflushed_drop_copies: list[DropCopy] = field(default_factory=list)
    lease_bindings: dict[str, tuple[str, str]] = field(default_factory=dict)
    seen_fills: dict[_Key, dict[str, tuple[Fill, int]]] = field(default_factory=dict)
    closed_notional_by_lease: dict[str, Fraction] = field(default_factory=dict)
    # Dispatched orders with no hold left. Only replay of an older journal that reused an ID removes one.
    closed: dict[_Key, WalRecord] = field(default_factory=dict)
    # Older journals could reuse an ID. This keeps the earlier orders' fills, by venue order and fill ID.
    retired_fills: dict[_Key, dict[tuple[str, str], tuple[Fill, int]]] = field(default_factory=dict)
    # Order IDs that any lease ever dispatched. Nothing removes one, whatever happens to its hold.
    consumed_order_ids: set[str] = field(default_factory=set)
    # Order IDs dispatched more than once, in one lease or across leases. Only a venue order ID is exact.
    ambiguous_order_ids: set[str] = field(default_factory=set)

    @property
    def pending_intents(self) -> dict[_Key, WalRecord]:
        return {k: r for k, r in self.reservations.items() if r.type in ("intent", "cancel")}


def _valid_id(value: Any, limit: int = 128) -> bool:
    return (
        type(value) is str and 0 < len(value) <= limit and value.strip() == value
        and _is_valid_str(value) and len(value.encode("utf-16-le")) <= 2 * limit
        and all(unicodedata.category(c) not in ("Cc", "Cf") for c in value)
    )


def _positive(value: Any) -> bool:
    return (type(value) in (float, int) and 0 < value <= DROP_COPY_MAX_DECIMAL
            and _parse_decimal(value) is not None)


def _valid_order(order: Any) -> bool:
    return (
        type(order) is DirectOrder and _valid_id(order.id) and _valid_id(order.market_id, 256)
        and _valid_id(order.outcome_id, 256) and type(order.side) is str and order.side in ("buy", "sell")
        and _positive(order.price) and _positive(order.size)
    )


def _valid_fill(fill: Any) -> bool:
    return (
        type(fill) is Fill and _valid_id(fill.fill_id)
        and _positive(fill.price) and _positive(fill.size)
    )


def _validate(r: WalRecord) -> None:
    if not (
        type(r) is WalRecord and type(r.type) is str and _valid_id(r.id)
        and type(r.lease_id) is str and _UUID_RE.fullmatch(r.lease_id) and r.lease_id == r.lease_id.lower()
        and type(r.timestamp_ms) is int and 0 < r.timestamp_ms <= MAX_EPOCH_MS
    ):
        raise WalError("Invalid WAL record")
    if r.type == "reserve":
        if not (
            _valid_order(r.order) and r.order.id == r.id and _valid_id(r.account_ref)
            and type(r.venue) is str and _VENUE_RE.fullmatch(r.venue)
            and type(r.salt) is int and 0 <= r.salt <= MAX_SAFE_INTEGER
        ):
            raise WalError("Invalid reservation")
    elif any(v is not None for v in (r.order, r.venue, r.account_ref, r.salt)):
        raise WalError("Unexpected reservation fields")
    if (r.type == "ack" or r.venue_order_id is not None) and (
        r.type not in ("ack", "reject", "fill") or not _valid_id(r.venue_order_id)
    ):
        raise WalError("Invalid venue order")
    if r.type == "fill":
        if not _valid_fill(r.fill):
            raise WalError("Invalid fill")
    elif r.fill is not None:
        raise WalError("Unexpected fill")


_PREVIOUS = {
    "intent": ("reserve",), "ack": ("intent",), "reject": ("intent",),
    "fill": ("ack", "cancel", "terminal", "reconciled"), "cancel": ("ack",), "cancel_reject": ("cancel",),
    "terminal": ("reserve", "ack", "cancel"), "reconciled": ("terminal",),
}


def _collateral(order: DirectOrder, venue: str | None, fill: Fill | None = None) -> Fraction:
    """Exact USD the whole order can lock, or the part of it that one fill used.

    A Kalshi sell can open the opposite side, so it locks 1 - price per contract: 1,000 YES sold at
    $0.01 locks $990. This matches crates/exec-core/src/kalshi_order.rs and the hosted Kalshi lane.
    The price belongs to the order's own outcome, so YES and NO follow the same rule.
    """
    size = Fraction(str((fill or order).size))
    if venue == "kalshi" and order.side == "sell":
        # Fills stay at the limit price, so they consume exactly what the order reserved.
        price = Fraction(str(order.price))
        # A price of 1 or more has no positive complement, so it keeps the full price.
        return size * (1 - price if price < 1 else price)
    return size * Fraction(str((fill or order).price))


def _close_order(state: WalState, key: _Key) -> None:
    held = state.reservations.pop(key)
    if state.filled.pop(key, None) is not None:
        assert held.order
        # Open orders hold their full collateral. Only executions survive closure.
        totals = state.closed_notional_by_lease
        totals[key[0]] = sum(
            (_collateral(held.order, held.venue, fill) for fill, _ in state.seen_fills[key].values()),
            totals.get(key[0], Fraction(0)),
        )


def _id_used(state: WalState, key: _Key) -> bool:
    """Only an order that was never dispatched gives its ID back. The check covers every lease."""
    order_id = key[1]
    return order_id in state.consumed_order_ids or any(
        held_id == order_id for _, held_id in state.reservations
    )


def _retired_fill(state: WalState, r: WalRecord) -> int | None:
    """Return the original sequence of a fill that belongs to an earlier order with the same ID.

    Only append calls this. Replay must apply an older journal exactly as it was written.
    """
    retired = state.retired_fills.get((r.lease_id, r.id))
    if r.fill is None or (retired is None and r.id not in state.ambiguous_order_ids):
        return None
    if r.venue_order_id is None:
        raise WalError("Fill for a reused order ID needs its venue order ID")
    previous = (retired or {}).get((r.venue_order_id, r.fill.fill_id))
    if previous is None:
        return None
    if previous[0] != r.fill:
        raise WalError("Conflicting fill for order")
    return previous[1]


def _apply(state: WalState, seq: int, r: WalRecord) -> int | None:
    """Apply a new record or return the original sequence of a redelivered fill."""
    key = r.lease_id, r.id
    held = state.reservations.get(key)
    if r.type == "reserve":
        last = state.last_salt_by_lease.get(r.lease_id)
        assert r.salt is not None and r.venue and r.account_ref
        binding = r.venue, r.account_ref
        if state.lease_bindings.get(r.lease_id, binding) != binding:
            raise WalError("Inconsistent lease identity")
        reused = held is not None and held.type == "terminal"
        if (held and not reused) or (last is not None and (r.salt <= last or r.salt >> 32 != last >> 32)):
            raise WalError("Duplicate order or invalid salt")
        state.lease_bindings[r.lease_id] = binding
        state.last_salt_by_lease[r.lease_id] = r.salt
        # Only replay gets here with a used ID, from a journal written before reuse was refused.
        if reused:
            assert held and held.order
            # A late fill can no longer be matched to the first order, so its full hold stays spent.
            totals = state.closed_notional_by_lease
            totals[r.lease_id] = totals.get(r.lease_id, Fraction(0)) + _collateral(held.order, held.venue)
        prior = held or state.closed.get(key)
        if prior and prior.venue_order_id:
            state.retired_fills.setdefault(key, {}).update(
                ((prior.venue_order_id, fill_id), seen)
                for fill_id, seen in state.seen_fills.get(key, {}).items()
            )
        state.filled.pop(key, None)
        state.seen_fills.pop(key, None)
        state.closed.pop(key, None)
        state.reservations[key] = r
        return None
    if r.fill is not None:
        held = held or state.closed.get(key)
        if (held and held.venue_order_id and r.venue_order_id
                and held.venue_order_id != r.venue_order_id):
            raise WalError("Fill belongs to a different venue order")
        previous = state.seen_fills.get(key, {}).get(r.fill.fill_id)
        if previous is not None:
            if previous[0] != r.fill:
                raise WalError("Conflicting fill for order")
            return previous[1]
    if held is None or held.type not in _PREVIOUS.get(r.type, ()):
        raise WalError("Invalid WAL transition")
    resolved = replace(
        held, type=r.type, timestamp_ms=r.timestamp_ms, fill=r.fill,
        venue_order_id=r.venue_order_id or held.venue_order_id,
    )
    filled = state.filled.get(key, Decimal(0))
    if r.type == "fill":
        assert r.fill and held.order
        late = held.type == "reconciled"
        with localcontext() as ctx:
            ctx.prec = 40
            if late:  # Closing the order dropped its running total.
                filled = sum((Decimal(str(f.size)) for f, _ in state.seen_fills.get(key, {}).values()), filled)
            filled += Decimal(str(r.fill.size))
        size = Decimal(str(held.order.size))
        if not held.venue_order_id or filled > size:
            raise WalError("Invalid fill for order")
        state.seen_fills.setdefault(key, {})[r.fill.fill_id] = (r.fill, seq)
        if late:
            # Reconciliation already freed this part of the hold, so the fill is new spend.
            totals = state.closed_notional_by_lease
            totals[r.lease_id] = (totals.get(r.lease_id, Fraction(0))
                                  + _collateral(held.order, held.venue, r.fill))
        else:
            state.filled[key] = filled
            if filled == size:
                _close_order(state, key)
                state.closed[key] = resolved
    elif r.type == "terminal" and held.type == "reserve":  # Signing failed before dispatch.
        _close_order(state, key)
        return None
    elif r.type in ("reject", "reconciled"):
        _close_order(state, key)
        state.closed[key] = resolved
        if r.type == "reconciled":  # The terminal record already reported this order as ended.
            return None
    elif r.type == "cancel_reject":
        resolved = replace(resolved, type="ack")
        state.reservations[key] = resolved
    else:
        if r.type == "cancel" and not held.venue_order_id:
            raise WalError("Missing venue order")
        if r.type == "intent":  # Every dispatch passes here first, so this sees each use of an ID.
            if r.id in state.consumed_order_ids:
                state.ambiguous_order_ids.add(r.id)
            state.consumed_order_ids.add(r.id)
        # A terminal order keeps its full hold until its final fills are reconciled.
        state.reservations[key] = resolved
    state.unflushed_drop_copies.append(DropCopy(seq, resolved, filled))
    return None


def _line(seq: int, record: dict[str, Any]) -> bytes:
    body = json.dumps(record, separators=(",", ":"), allow_nan=False).encode("ascii")
    prefix = b'{"seq":%d,"record":' % seq + body
    return prefix + b',"crc32":%d}\n' % zlib.crc32(prefix)


def _flush(state: WalState, through: int) -> None:
    if type(through) is int:
        for i, copy in enumerate(state.unflushed_drop_copies):
            if copy.seq == through:
                del state.unflushed_drop_copies[:i + 1]
                return
    raise WalError("Unknown drop copy")


def _replay_line(state: WalState, line: bytes) -> None:
    try:
        entry = json.loads(line)
        seq, raw = entry["seq"], entry["record"]
        if type(seq) is not int or seq != state.last_seq + 1 or seq > MAX_INT32:
            raise WalError("WAL sequence gap")
        # Exact framing also rejects duplicate JSON keys and unexpected envelope fields.
        if line != _line(seq, raw):
            raise WalError("Corrupt WAL checksum")
        if set(raw) == {"type", "through"} and raw["type"] == "flushed":
            _flush(state, raw["through"])
        else:
            if raw.get("order") is not None:
                raw["order"] = DirectOrder(**raw["order"])
            if raw.get("fill") is not None:
                raw["fill"] = Fill(**raw["fill"])
            record = WalRecord(**raw)
            _validate(record)
            _apply(state, seq, record)
        state.last_seq = seq
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        raise WalError("Corrupt WAL history") from None


class DirectWal:
    """Exclusive local POSIX journal. Reopen after an I/O failure to resolve uncertain writes."""

    def __init__(self, path: str | os.PathLike[str]) -> None:
        import fcntl

        self._lock = threading.RLock()
        self._closed = self._failed = False
        self._fd = os.open(path, os.O_CREAT | os.O_APPEND | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            if not stat.S_ISREG(os.fstat(self._fd).st_mode):
                raise WalError("WAL requires a regular file")
            try:
                fcntl.flock(self._fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise WalError("WAL locked") from None
            os.fchmod(self._fd, 0o600)
            parent = os.open(Path(path).parent, os.O_RDONLY)
            try:
                os.fsync(parent)
            finally:
                os.close(parent)
            self.recover()
        except BaseException:
            self.close()
            raise

    @property
    def available(self) -> bool:
        return not (self._closed or self._failed)

    def _ready(self) -> None:
        if not self.available:
            raise RuntimeError("WAL closed or unavailable")

    def snapshot(self) -> WalState:
        with self._lock:
            self._ready()
            s = self._state
            return WalState(
                s.last_seq, dict(s.last_salt_by_lease), dict(s.reservations),
                dict(s.filled), list(s.unflushed_drop_copies), dict(s.lease_bindings),
                {key: dict(fills) for key, fills in s.seen_fills.items()},
                dict(s.closed_notional_by_lease), dict(s.closed),
                {key: dict(fills) for key, fills in s.retired_fills.items()},
                set(s.consumed_order_ids), set(s.ambiguous_order_ids),
            )

    def recover(self) -> WalState:
        """Replay from byte zero. Only an unterminated final line may be discarded."""
        with self._lock:
            self._ready()
            try:
                state = WalState()
                os.lseek(self._fd, 0, os.SEEK_SET)
                with open(self._fd, "rb", closefd=False) as stream:
                    while line := stream.readline(_MAX_LINE + 1):
                        if len(line) > _MAX_LINE:
                            raise WalError("Oversized WAL line")
                        if not line.endswith(b"\n"):
                            os.ftruncate(self._fd, stream.tell() - len(line))
                            os.fsync(self._fd)
                            break
                        _replay_line(state, line)
                self._state = state
                return self.snapshot()
            except BaseException:
                self._failed = True
                raise

    def append(self, record: WalRecord) -> int:
        with self._lock:
            self._ready()
            _validate(record)
            if record.type == "reserve" and _id_used(self._state, (record.lease_id, record.id)):
                raise WalError("Duplicate order: client order ID already used")
            if record.type == "intent" and record.id in self._state.consumed_order_ids:
                raise WalError("Duplicate order: client order ID already used")
            retired = _retired_fill(self._state, record)
            return self._commit(record) if retired is None else retired

    def mark_flushed(self, through: int) -> int:
        with self._lock:
            self._ready()
            if type(through) is not int:
                raise WalError("Invalid checkpoint")
            return self._commit(through)

    def _commit(self, entry: WalRecord | int) -> int:
        seq = self._state.last_seq + 1
        if seq > MAX_INT32:
            raise WalError("WAL sequence exhausted")
        if isinstance(entry, WalRecord):
            raw = {k: v for k, v in asdict(entry).items() if v is not None}
            previous = _apply(self._state, seq, entry)
            if previous is not None:
                return previous
        else:
            _flush(self._state, entry)
            raw = {"type": "flushed", "through": entry}
        try:
            data = memoryview(_line(seq, raw))
            while data:
                count = os.write(self._fd, data)
                if not count:
                    raise OSError("Short WAL write")
                data = data[count:]
            os.fsync(self._fd)
            self._state.last_seq = seq
            return seq
        except BaseException:
            self._failed = True
            raise

    def close(self) -> None:
        with self._lock:
            if not self._closed:
                self._closed = True
                os.close(self._fd)

    def __enter__(self) -> DirectWal:  # noqa: PYI034 (Python 3.10)
        self._ready()
        return self

    def __exit__(self, *args: object) -> None:
        self.close()
