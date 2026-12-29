"""Direct journal crash boundaries and synchronous venue flows, entirely offline."""
from __future__ import annotations

import json
import os
import stat
from dataclasses import asdict, replace

import pytest
from predictefy.direct import (
    ActiveLease,
    DirectOrder,
    DirectSession,
    DirectSessionError,
    DirectWal,
    Fill,
    MarketSpecCache,
    MarketSpecError,
    OrderResult,
    VenueRequest,
    VenueResponse,
    WalError,
    WalRecord,
)
from predictefy.direct.drop_copy import DropCopyBatcher, DropCopyClosedError
from predictefy.direct.wal import _line

NOW = 1_700_000_000_000
LEASE = ActiveLease("11111111-1111-4111-8111-111111111111", 3, "venue-a", "acct", NOW + 60000, 1)
ORDER = DirectOrder("client", "m1", "yes", "buy", 0.25, 3)
KEY = LEASE.lease_id, ORDER.id
RESERVE = WalRecord("reserve", *KEY, NOW, ORDER, LEASE.venue, LEASE.account_ref, 3 << 32)
INTENT = WalRecord("intent", *KEY, NOW)
ACK = WalRecord("ack", *KEY, NOW, venue_order_id="v1")


def test_exclusive_durable_journal_short_writes_and_close(tmp_path, monkeypatch):
    path = tmp_path / "orders"
    path.touch(mode=0o644)
    syncs = []
    sync, write = os.fsync, os.write
    with DirectWal(path) as wal:
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
        with pytest.raises(WalError, match="locked"):
            DirectWal(path)
        monkeypatch.setattr(os, "fsync", lambda fd: syncs.append(sync(fd)))
        monkeypatch.setattr(os, "write", lambda fd, b: write(fd, b[:7]))
        assert [wal.append(r) for r in (RESERVE, INTENT, ACK)] == [1, 2, 3]
        assert len(syncs) == 3
        state = wal.recover()
        state.reservations.clear()
        assert wal.snapshot().reservations[KEY].venue_order_id == "v1"
    wal.close()
    with pytest.raises(RuntimeError, match="closed"):
        wal.append(INTENT)
    assert [json.loads(line)["seq"] for line in path.read_bytes().splitlines()] == [1, 2, 3]


def test_crash_tail_is_removed_before_next_append(tmp_path):
    path = tmp_path / "orders"
    with DirectWal(path) as wal:
        wal.append(RESERVE)
        wal.append(INTENT)
        wal.append(ACK)
    data = path.read_bytes()
    path.write_bytes(data[:-10])
    with DirectWal(path) as wal:
        assert wal.recover().pending_intents[KEY].order == ORDER
        assert wal.append(ACK) == 3
    assert path.read_bytes() == data


@pytest.mark.parametrize("damage", ["value", "middle", "final", "transition", "gap", "extra"])
def test_closed_corrupt_history_is_never_truncated(tmp_path, damage):
    path = tmp_path / "orders"
    with DirectWal(path) as wal:
        for record in (RESERVE, INTENT, ACK):
            wal.append(record)
    lines = path.read_bytes().splitlines(keepends=True)
    if damage == "value":
        lines[0] = lines[0].replace(b"0.25", b"0.26")
    elif damage == "middle":
        lines[1] = b"{bad}\n"
    elif damage == "final":
        lines[2] = b"{bad}\n"
    elif damage == "transition":
        lines[1] = _line(2, json.loads(lines[2])["record"])
    elif damage == "gap":
        del lines[1]
    else:
        lines[1] = _line(2, dict(json.loads(lines[1])["record"], secret="forbidden"))
    corrupt = b"".join(lines)
    path.write_bytes(corrupt)
    with pytest.raises(WalError, match="Corrupt"):
        DirectWal(path)
    assert path.read_bytes() == corrupt


def test_invalid_transitions_and_stale_salts_are_atomic(tmp_path):
    with DirectWal(tmp_path / "orders") as wal:
        for bad in (None, {"secret": "forbidden"}, INTENT, ACK, replace(RESERVE, salt=True),
                    replace(RESERVE, id="\u200b"), replace(RESERVE, account_ref="Bearer abc")):
            with pytest.raises(WalError):
                wal.append(bad)
        assert wal.append(RESERVE) == 1
        for bad in (ACK, RESERVE, replace(INTENT, type="cancel")):
            with pytest.raises(WalError):
                wal.append(bad)
        wal.append(INTENT)
        with pytest.raises(WalError):
            wal.append(INTENT)
        wal.append(replace(INTENT, type="reject"))
        for salt in (RESERVE.salt, RESERVE.salt - 1, 4 << 32):
            with pytest.raises(WalError, match="salt"):
                wal.append(replace(RESERVE, id="again", order=replace(ORDER, id="again"), salt=salt))
        again = replace(RESERVE, id="again", order=replace(ORDER, id="again"), salt=RESERVE.salt + 1)
        assert wal.append(again) == 4
        assert wal.recover().last_salt_by_lease == {KEY[0]: RESERVE.salt + 1}


def test_fsync_failure_fences_writes_until_reopen(tmp_path, monkeypatch):
    def fail(fd):
        raise OSError("disk error")

    with DirectWal(tmp_path / "orders") as wal:
        monkeypatch.setattr(os, "fsync", fail)
        with pytest.raises(OSError):
            wal.append(RESERVE)
        with pytest.raises(RuntimeError, match="unavailable"):
            wal.append(INTENT)


class Venue:
    venue = LEASE.venue
    origin = "https://venue.invalid"

    def __init__(self, wal):
        self.wal = wal
        self.salts, self.requests, self.pending = [], [], []
        self.result = OrderResult(True, "v1")
        self.cancel_result = True
        self.fail = False
        self.closed = 0
        self.now = NOW
        self.after_sign = lambda: None

    def sign_order(self, order, spec, salt):
        self.salts.append(salt)
        self.after_sign()
        return VenueRequest("POST", "/orders", body=b"private-wire")

    def parse_order(self, response):
        return self.result

    def sign_cancel(self, venue_order_id):
        return VenueRequest("DELETE", "/" + venue_order_id)

    def parse_cancel(self, response):
        return self.cancel_result

    def send(self, origin, request):
        self.requests.append((origin, request.path))
        # Force a disk replay inside send. Looking at an in-memory reservation would be insufficient.
        self.pending.append(self.wal.recover().pending_intents)
        if self.fail:
            raise TimeoutError("private-wire")
        return VenueResponse(200, b"")

    def close(self):
        self.closed += 1


class Runtime:
    def __init__(self, path, *, lease=LEASE, capacity=20, **kw):
        self.wal = DirectWal(path)
        self.venue = Venue(self.wal)
        self.bodies = []
        self.offline = False
        self.payload = {
            "version": 1, "venue": LEASE.venue, "marketId": "m1", "outcomeId": "yes",
            "exchangeContract": None, "tickSize": "0.01", "minOrderSize": "1", "feeRateBps": 0,
            "negRisk": False, "takerDelayMs": 0, "issuedAtMs": NOW, "expiresAtMs": NOW + 1000,
            "specSeq": 1,
        }
        cache = MarketSpecCache(
            {"key": bytes(32)}, lambda *args: {
                "payload": self.payload, "kid": "key", "alg": "Ed25519", "sig": "A" * 86,
            }, verifier=lambda *args: True, now_ms=lambda: self.venue.now,
        )
        self.copies = DropCopyBatcher(transport=self.report, max_retries=0, max_queue_size=capacity)
        self.session = DirectSession(
            lease=lease, adapter=self.venue, transport=self.venue, wal=self.wal,
            market_specs=cache, drop_copies=self.copies, now_ms=lambda: self.venue.now, **kw,
        )

    def report(self, method, path, headers, body):
        self.bodies.append(body)
        if self.offline:
            raise TimeoutError
        return {"success": True, "data": {
            "accepted": len(body["events"]), "duplicates": 0, "rejected": 0, "serverTimeMs": NOW,
        }}


@pytest.fixture
def runtime(tmp_path):
    rt = Runtime(tmp_path / "orders")
    with rt.session:
        yield rt


def test_place_fill_cancel_provenance_and_close(runtime, tmp_path):
    rt, session = runtime, runtime.session
    rt.venue.result = OrderResult(True, "v1", (Fill("f1", 0.1, 0.25),))
    assert session.place_order(ORDER) == rt.venue.result
    assert rt.venue.salts == [3 << 32]
    assert rt.venue.pending[0][KEY].type == "intent"
    assert session.cancel_order("v1")
    assert rt.venue.pending[1][KEY].type == "cancel"
    assert rt.venue.requests == [(Venue.origin, "/orders"), (Venue.origin, "/v1")]
    assert rt.wal.recover().reservations[KEY].type == "terminal"
    session.reconcile_order(ORDER.id, 0.1)
    assert not rt.wal.recover().reservations
    assert not rt.bodies and rt.copies.stats().queued == 5
    assert session.flush_drop_copies()
    assert not rt.wal.recover().unflushed_drop_copies
    body, = rt.bodies
    assert body["leaseId"] == KEY[0]
    events = body["events"]
    assert [e["orderStatus"] for e in events] == [
        "in_flight", "acked", "partly_filled", "cancel_requested", "canceled",
    ]
    assert events[2]["tradeId"] == "f1" and events[2]["remainingSize"] == "2.9"
    for seq, event in enumerate(events, 2):
        assert event["sequence"] == seq and event["eventId"] == f"{KEY[0]}:{seq}"
        assert event["clientOrderId"] == ORDER.id and event["metadata"]["salt"] == 3 << 32
    session.close()
    session.close()
    assert rt.venue.closed == 1
    with pytest.raises(DropCopyClosedError):
        rt.copies.enqueue(events[0], lease_id=KEY[0])
    for action in (lambda: session.place_order(ORDER), lambda: session.cancel_order("v1"),
                   session.recover_pending, session.flush_drop_copies):
        with pytest.raises(DirectSessionError, match="closed"):
            action()
    assert b"private-wire" not in (tmp_path / "orders").read_bytes()


def test_rejection_releases_exposure_and_replays_unconfirmed_copies(tmp_path):
    path = tmp_path / "orders"
    rt = Runtime(path)
    rt.offline = True
    rt.venue.result = OrderResult(False)
    with rt.session:
        assert not rt.session.place_order(ORDER).accepted
        assert not rt.session.recover_pending() and not rt.wal.snapshot().reservations
    original = rt.bodies[0]["events"]
    assert [e["orderStatus"] for e in original] == ["in_flight", "failed"]
    resumed = Runtime(path, capacity=1)
    with resumed.session:
        assert resumed.session.flush_drop_copies()
        assert [body["events"][0] for body in resumed.bodies] == original
        assert resumed.session.place_order(replace(ORDER, id="again")).accepted
        assert resumed.venue.salts == [(3 << 32) + 1]
    with DirectWal(path) as wal:
        assert not wal.recover().unflushed_drop_copies


def test_transport_failure_survives_restart_and_holds_cap(tmp_path):
    path = tmp_path / "orders"
    rt = Runtime(path)
    rt.venue.fail = True
    with rt.session, pytest.raises(DirectSessionError, match="^Venue outcome unknown$"):
        rt.session.place_order(ORDER)
    resumed = Runtime(path)
    with resumed.session:
        pending, = resumed.session.recover_pending()
        assert pending.order == ORDER and pending.salt == 3 << 32
        with pytest.raises(DirectSessionError, match="Duplicate"):
            resumed.session.place_order(ORDER)
        with pytest.raises(DirectSessionError, match="cap"):
            resumed.session.place_order(replace(ORDER, id="two"))
        assert not resumed.venue.requests and not resumed.venue.salts
    assert b"private-wire" not in path.read_bytes()


@pytest.mark.parametrize("bad", [
    None, [], {}, replace(ORDER, id=" "), replace(ORDER, id="a\u2066"), replace(ORDER, side="BUY"),
    replace(ORDER, market_id="m\n1"), replace(ORDER, outcome_id="x" * 257), replace(ORDER, id="\ud800"),
    replace(ORDER, price=True), replace(ORDER, price=float("nan")), replace(ORDER, size=float("inf")),
    replace(ORDER, price=1e308), replace(ORDER, size=5e-324), replace(ORDER, price=0),
    replace(ORDER, price="0.25"), replace(ORDER, size=-1), replace(ORDER, price=0.251),
    replace(ORDER, size=0.99),
])
def test_invalid_input_never_reserves_or_signs(runtime, bad):
    with pytest.raises((DirectSessionError, MarketSpecError)):
        runtime.session.place_order(bad)
    assert runtime.wal.snapshot().last_seq == 0 and not runtime.venue.salts


@pytest.mark.parametrize("bad", [
    None, OrderResult(1), OrderResult(True), OrderResult(True, " "), OrderResult(True, 123),
    OrderResult(False, "v1", (None,)), OrderResult(True, "v1", (None,)),
    OrderResult(True, "v1", (Fill("f", 4, 1),)),
    OrderResult(True, "v1", (Fill("f", 1, 0.25), Fill("f", 1, 0.24))),
])
def test_malformed_result_remains_pending(runtime, bad):
    runtime.venue.result = bad
    with pytest.raises(DirectSessionError, match="unknown"):
        runtime.session.place_order(ORDER)
    assert runtime.session.recover_pending()[0].type == "intent"


def test_ack_requires_valid_venue_order_id_on_append_and_replay(tmp_path):
    path = tmp_path / "orders"
    with DirectWal(path) as wal:
        wal.append(RESERVE)
        wal.append(INTENT)
        for bad in (None, "", " ", "v\n1", 1, "x" * 129):
            with pytest.raises(WalError):
                wal.append(replace(ACK, venue_order_id=bad))
        assert wal.recover().pending_intents[KEY].type == "intent"
    with path.open("ab") as stream:
        stream.write(_line(3, dict(type="ack", lease_id=KEY[0], id=ORDER.id, timestamp_ms=NOW)))
    with pytest.raises(WalError, match="Corrupt"):
        DirectWal(path)


def test_full_fill_closes_order_and_preserves_lease_spend(runtime):
    session = runtime.session
    session.place_order(ORDER)
    session.record_fill(ORDER.id, Fill("first", 0.1, 0.25))
    session.record_fill(ORDER.id, Fill("last", 2.9, 0.25))
    assert KEY not in runtime.wal.recover().reservations
    with pytest.raises(DirectSessionError):
        session.cancel_order("v1")
    with pytest.raises(DirectSessionError, match="cap"):
        session.place_order(replace(ORDER, id="too-big", size=1.01))
    assert len(runtime.venue.requests) == 1
    assert session.flush_drop_copies()
    assert runtime.bodies[0]["events"][-1]["orderStatus"] == "filled"
    assert session.place_order(replace(ORDER, id="exact", size=1)).accepted


def test_partial_cancel_releases_only_unfilled_hold_after_restart(tmp_path):
    path = tmp_path / "orders"
    rt = Runtime(path)
    with rt.session as session:
        session.place_order(ORDER)
        session.record_fill(ORDER.id, Fill("f", 2, 0.2))
        with pytest.raises(DirectSessionError, match="cap"):
            session.place_order(replace(ORDER, id="open", price=0.26, size=1))
        assert session.cancel_order("v1")
    resumed = Runtime(path)
    with resumed.session as session:
        with pytest.raises(DirectSessionError, match="cap"):
            session.place_order(replace(ORDER, id="unreconciled", price=0.6, size=1))
        session.reconcile_order(ORDER.id, 2)
        with pytest.raises(DirectSessionError, match="cap"):
            session.place_order(replace(ORDER, id="too-big", price=0.61, size=1))
        assert session.place_order(replace(ORDER, id="exact", price=0.6, size=1)).accepted


def test_full_fill_resolves_pending_cancel_and_deduplicates_on_disk(tmp_path):
    path = tmp_path / "orders"
    fill = WalRecord("fill", *KEY, NOW, fill=Fill("final", ORDER.size, ORDER.price))
    with DirectWal(path) as wal:
        for record in (RESERVE, INTENT, ACK, replace(INTENT, type="cancel"), fill):
            wal.append(record)
        assert wal.append(replace(fill, timestamp_ms=NOW + 1)) == 5
        assert not wal.snapshot().pending_intents
    # Inject a second delivery directly to exercise replay independently of append.
    raw = json.loads(path.read_bytes().splitlines()[-1])["record"]
    with path.open("ab") as stream:
        stream.write(_line(6, raw))
    with DirectWal(path) as wal:
        state = wal.snapshot()
        assert state.last_seq == 6 and not state.reservations
        assert [copy.seq for copy in state.unflushed_drop_copies] == [2, 3, 4, 5]
        state.seen_fills[KEY].clear()
        assert wal.append(fill) == 5
        with pytest.raises(WalError):
            wal.append(replace(fill, fill=Fill("extra", 1, 0.25)))


def test_fill_redelivery_is_idempotent_across_recovery_and_close(runtime):
    session = runtime.session
    first, last = Fill("first", 1, 0.25), Fill("last", 2, 0.25)
    runtime.venue.result = OrderResult(True, "v1", (first,))
    session.place_order(ORDER)
    before = runtime.wal.recover()
    session.record_fill(ORDER.id, first)
    for conflict in (replace(first, size=2), replace(first, price=0.24)):
        with pytest.raises(WalError):
            session.record_fill(ORDER.id, conflict)
    assert runtime.wal.snapshot() == before
    session.record_fill(ORDER.id, last)
    assert session.flush_drop_copies()
    session.recover_pending()
    session.record_fill(ORDER.id, last)
    with pytest.raises(WalError):
        session.record_fill(ORDER.id, replace(last, size=1))
    assert not runtime.wal.snapshot().unflushed_drop_copies
    fills = [e for e in runtime.bodies[0]["events"] if e["eventKind"] == "fill"]
    assert [(e["tradeId"], e["filledSize"]) for e in fills] == [("first", "1"), ("last", "3")]


def test_identical_immediate_fills_are_counted_once_per_order(runtime):
    fill = Fill("same", 1, 0.25)
    for index in range(2):
        runtime.venue.result = OrderResult(True, f"v{index}", (fill, fill))
        result = runtime.session.place_order(replace(ORDER, id=f"order{index}", size=1))
        assert result.fills == (fill,)
    assert runtime.session.flush_drop_copies()
    assert [e["tradeId"] for e in runtime.bodies[0]["events"] if "tradeId" in e] == ["same", "same"]


@pytest.mark.parametrize("change", [{"issuedAtMs": NOW + 1}, {"expiresAtMs": NOW}, {"marketId": "other"}])
def test_invalid_spec_precedes_reservation(runtime, change):
    runtime.payload.update(change)
    with pytest.raises(MarketSpecError):
        runtime.session.place_order(ORDER)
    assert not runtime.venue.salts and not runtime.wal.snapshot().last_seq


def test_lease_expiry_precedes_reservation(tmp_path):
    rt = Runtime(tmp_path / "orders", lease=replace(LEASE, expires_at_ms=NOW))
    with rt.session, pytest.raises(DirectSessionError, match="inactive"):
        rt.session.place_order(ORDER)
    assert not rt.venue.salts and not (tmp_path / "orders").read_bytes()


@pytest.mark.parametrize("failure", ["sign", "expiry", "rollback"])
def test_undispatched_order_releases_hold_and_consumes_salt(runtime, failure):
    def interrupt():
        if failure == "sign":
            raise ValueError("private-wire")
        runtime.venue.now += 1000 if failure == "expiry" else -1

    runtime.venue.after_sign = interrupt
    with pytest.raises((MarketSpecError, DirectSessionError)) as exc:
        runtime.session.place_order(ORDER)
    assert "private-wire" not in str(exc.value)
    assert not runtime.venue.requests and not runtime.copies.stats().queued
    state = runtime.wal.recover()
    assert not state.reservations and state.last_salt_by_lease[KEY[0]] == 3 << 32


@pytest.mark.parametrize("filled, status", [(0, "acked"), (1, "partly_filled")])
def test_cancel_rejection_and_ambiguous_failure(runtime, filled, status):
    session = runtime.session
    session.place_order(ORDER)
    if filled:
        session.record_fill(ORDER.id, Fill("f", filled, 0.25))
    runtime.venue.cancel_result = False
    assert not session.cancel_order("v1")
    assert not session.recover_pending() and runtime.wal.snapshot().reservations[KEY].type == "ack"
    assert session.flush_drop_copies()
    requested, restored = runtime.bodies[0]["events"][-2:]
    assert requested["orderStatus"] == "cancel_requested"
    assert restored["orderStatus"] == status and restored["filledSize"] == str(filled)
    assert restored["eventKind"] == "acked" and "tradeId" not in restored
    runtime.venue.fail = True
    with pytest.raises(DirectSessionError, match="outcome unknown"):
        session.cancel_order("v1")
    assert session.recover_pending()[0].type == "cancel"
    with pytest.raises(DirectSessionError):
        session.cancel_order("v1")


def test_crash_during_signing_preserves_last_salt_and_releases_unsent_hold(tmp_path):
    path = tmp_path / "orders"
    last = (4 << 32) - 1
    with DirectWal(path) as wal:
        wal.append(replace(RESERVE, salt=last - 1))
    rt = Runtime(path)
    with rt.session:
        assert not rt.session.recover_pending()
        assert rt.session.place_order(ORDER).accepted
        assert rt.venue.salts == [last]
        assert rt.session.cancel_order("v1")
        rt.session.reconcile_order(ORDER.id, 0)
        with pytest.raises(DirectSessionError, match="exhausted"):
            rt.session.place_order(replace(ORDER, id="next"))
        assert rt.venue.salts == [last]


def test_intent_sync_failure_never_sends(tmp_path, monkeypatch):
    rt = Runtime(tmp_path / "orders")
    sync = os.fsync
    calls = []

    def fail_intent(fd):
        calls.append(fd)
        if len(calls) == 2:
            raise OSError("intent sync failed")
        sync(fd)

    monkeypatch.setattr(os, "fsync", fail_intent)
    with pytest.raises(OSError, match="intent sync failed"), rt.session:
        rt.session.place_order(ORDER)
    assert not rt.venue.requests
    assert rt.venue.closed == 1


def test_halt_still_allows_later_fills_and_cancellation(tmp_path):
    allowed = True
    rt = Runtime(tmp_path / "orders", can_place=lambda order: allowed)
    with rt.session:
        rt.session.place_order(ORDER)
        allowed = False
        with pytest.raises(DirectSessionError, match="halted"):
            rt.session.place_order(replace(ORDER, id="two"))
        rt.session.record_fill(ORDER.id, Fill("later", 1, 0.25))
        assert rt.session.cancel_order("v1")
    assert rt.bodies[0]["events"][2]["tradeId"] == "later"


def test_lease_identity_cannot_change_on_reopen(tmp_path):
    path = tmp_path / "orders"
    rt = Runtime(path)
    with rt.session:
        rt.session.place_order(ORDER)
    with DirectWal(path) as wal, pytest.raises(WalError, match="identity"):
        order = replace(ORDER, id="again")
        wal.append(replace(RESERVE, id=order.id, order=order, account_ref="other", salt=RESERVE.salt + 1))


def test_failed_enqueue_cannot_mask_ack_or_skip_a_copy(runtime, monkeypatch):
    def unavailable(*args, **kwargs):
        raise RuntimeError("reporting offline")

    with monkeypatch.context() as patch:
        patch.setattr(runtime.copies, "enqueue", unavailable)
        assert runtime.session.place_order(ORDER).accepted
        assert not runtime.session.flush_drop_copies()
        assert not runtime.session.recover_pending()
    assert runtime.session.flush_drop_copies()
    assert [event["sequence"] for event in runtime.bodies[0]["events"]] == [2, 3]


@pytest.mark.parametrize("bad", [
    0, -1, float("nan"), float("inf"), float("-inf"), True, False, "100", [], {}, 5e-324, 1e308,
    pytest.param(10 ** 400, id="huge-int"),
])
def test_invalid_per_order_cap_fails_closed(tmp_path, bad):
    with pytest.raises(DirectSessionError, match="Invalid or mismatched lease"):
        Runtime(tmp_path / "orders", lease=replace(LEASE, max_per_order_usd=bad))
    assert not (tmp_path / "orders").read_bytes()


@pytest.mark.parametrize("cap", [100, 100.0])
def test_per_order_cap_precedes_reservation_and_never_blocks_cancels(tmp_path, monkeypatch, cap):
    lease = replace(LEASE, exposure_slice=500, max_per_order_usd=cap)
    rt = Runtime(tmp_path / "orders", lease=lease)
    with rt.session as session:
        before = rt.wal.snapshot()
        for size in (404, 400.01):
            with pytest.raises(DirectSessionError, match="^Per-order cap exceeded$"):
                session.place_order(replace(ORDER, size=size))
        assert rt.wal.snapshot() == before
        assert not rt.venue.salts and not rt.venue.requests
        # The cap applies to each order alone, so a second $100 order also fits the $500 lease.
        assert session.place_order(replace(ORDER, size=400)).accepted
        rt.venue.result = OrderResult(True, "v2")
        assert session.place_order(replace(ORDER, id="two", size=400)).accepted
        # Tighten the cap below the open orders: they must stay cancelable.
        monkeypatch.setattr(session, "_lease", replace(session._lease, max_per_order_usd=1))
        assert session.cancel_order("v1") and session.cancel_order("v2")


def test_per_order_cap_counts_kalshi_sell_collateral(tmp_path, monkeypatch):
    monkeypatch.setattr(Venue, "venue", "kalshi")
    lease = replace(LEASE, venue="kalshi", exposure_slice=500, max_per_order_usd=100.0)
    rt = Runtime(tmp_path / "orders", lease=lease)
    rt.payload.update(venue="kalshi")
    sell = replace(ORDER, side="sell", price=0.01, size=200)  # Locks $198, although price * size is $2.
    with rt.session as session:
        with pytest.raises(DirectSessionError, match="^Per-order cap exceeded$"):
            session.place_order(sell)
        assert rt.wal.snapshot().last_seq == 0
        assert not rt.venue.salts and not rt.venue.requests
        assert session.place_order(replace(sell, side="buy")).accepted


def test_omitted_per_order_cap_leaves_only_the_lease_budget(tmp_path):
    assert LEASE.max_per_order_usd is None
    rt = Runtime(tmp_path / "orders", lease=replace(LEASE, exposure_slice=500))
    with rt.session as session:
        assert session.place_order(replace(ORDER, size=2000)).accepted
        with pytest.raises(DirectSessionError, match="^Lease cap exceeded$"):
            session.place_order(replace(ORDER, id="two", size=1))
        assert session.cancel_order("v1")


def test_closed_order_id_is_refused_in_memory_and_after_recovery(tmp_path):
    path = tmp_path / "orders"
    order = replace(ORDER, id="ord-1", size=1)
    fill = Fill("f1", 1, 0.25)
    rt = Runtime(path)
    with rt.session as session:
        session.place_order(order)
        session.record_fill(order.id, fill, venue_order_id="v1")
        with pytest.raises(DirectSessionError, match="already used"):
            session.place_order(order)
        assert len(rt.venue.requests) == 1
    resumed = Runtime(path)
    with resumed.session as session:
        before = resumed.wal.recover()
        with pytest.raises(DirectSessionError, match="already used"):
            session.place_order(order)
        session.record_fill(order.id, fill, venue_order_id="v1")
        assert resumed.wal.snapshot() == before and not resumed.venue.requests


def test_fill_for_another_venue_order_cannot_touch_an_open_or_closed_order(tmp_path):
    path = tmp_path / "orders"
    rt = Runtime(path)
    first, second = replace(ORDER, id="ord-1", size=1), replace(ORDER, id="ord-2", size=1)
    old = Fill("f1", 1, 0.25)
    with rt.session as session:
        session.place_order(first)
        session.record_fill(first.id, old, venue_order_id="v1")
        rt.venue.result = OrderResult(True, "v2")
        session.place_order(second)
        before = rt.wal.recover()
        session.record_fill(first.id, old, venue_order_id="v1")
        for order_id, venue_order_id in ((second.id, "v1"), (first.id, "v2")):
            with pytest.raises(WalError, match="different venue order"):
                session.record_fill(order_id, old, venue_order_id=venue_order_id)
        for bad in ("", " ", "v\n2", 2, "x" * 129):
            with pytest.raises(WalError, match="Invalid venue order"):
                session.record_fill(second.id, old, venue_order_id=bad)
        assert rt.wal.snapshot() == before == rt.wal.recover()
        assert before.reservations[LEASE.lease_id, second.id].type == "ack"
        session.record_fill(second.id, old, venue_order_id="v2")
        assert not rt.wal.recover().reservations
    line = json.loads(path.read_bytes().splitlines()[-2])
    assert line["record"]["type"] == "fill" and line["record"]["venue_order_id"] == "v2"


@pytest.mark.parametrize("end", ["filled", "canceled"])
def test_older_journal_with_a_reused_id_keeps_old_fills_away_from_the_new_order(tmp_path, end):
    path = tmp_path / "orders"
    old = Fill("old", 3 if end == "filled" else 1, 0.25)
    records = [RESERVE, INTENT, ACK, WalRecord("fill", *KEY, NOW, fill=old)]
    if end == "canceled":
        records += [replace(INTENT, type="cancel"), replace(INTENT, type="terminal")]
    records += [replace(RESERVE, salt=RESERVE.salt + 1), INTENT, replace(ACK, venue_order_id="v2")]
    path.write_bytes(b"".join(
        _line(seq, {k: v for k, v in asdict(r).items() if v is not None}) for seq, r in enumerate(records, 1)
    ))
    rt = Runtime(path)
    with rt.session as session:
        before = rt.wal.recover()
        session.record_fill(ORDER.id, old, venue_order_id="v1")  # A known redelivery is a no-op.
        with pytest.raises(WalError, match="Conflicting"):
            session.record_fill(ORDER.id, replace(old, price=0.24), venue_order_id="v1")
        with pytest.raises(WalError, match="different venue order"):
            session.record_fill(ORDER.id, Fill("unseen", 1, 0.25), venue_order_id="v1")
        with pytest.raises(WalError, match="needs its venue order ID"):
            session.record_fill(ORDER.id, old)
        assert rt.wal.snapshot() == before == rt.wal.recover()
        assert before.reservations[KEY].venue_order_id == "v2"
        session.record_fill(ORDER.id, Fill("new", 3, 0.25), venue_order_id="v2")
        assert not rt.wal.recover().reservations


def test_only_a_failure_before_dispatch_gives_the_order_id_back(tmp_path):
    path = tmp_path / "orders"

    def fail():
        raise ValueError("signing failed")

    rt = Runtime(path)
    with rt.session as session:
        with pytest.raises(DirectSessionError, match="cap"):
            session.place_order(replace(ORDER, size=5))
        assert rt.wal.recover().last_seq == 0
        rt.venue.after_sign = fail
        with pytest.raises(DirectSessionError, match="signing"):
            session.place_order(ORDER)
        assert not rt.wal.recover().closed and not rt.venue.requests
    resumed = Runtime(path)
    with resumed.session as session:
        assert session.place_order(ORDER).accepted
        assert session.cancel_order("v1")
        session.reconcile_order(ORDER.id, 0)
        with pytest.raises(DirectSessionError, match="already used"):
            session.place_order(ORDER)


LEASE_B = replace(LEASE, lease_id="22222222-2222-4222-8222-222222222222", lease_tag=4)


def write_older_journal(path, *records):
    """Write records without append, because append now refuses a reused order ID."""
    path.write_bytes(b"".join(
        _line(seq, {k: v for k, v in asdict(r).items() if v is not None}) for seq, r in enumerate(records, 1)
    ))


@pytest.mark.parametrize("end", ["filled", "canceled", "rejected"])
@pytest.mark.parametrize("lease", [LEASE, LEASE_B])
def test_failed_signing_of_a_reused_id_does_not_give_the_id_back(tmp_path, end, lease):
    path = tmp_path / "orders"
    terminal = replace(INTENT, type="terminal")
    first = {
        "filled": [ACK, WalRecord("fill", *KEY, NOW, fill=Fill("old", 3, 0.25))],
        "canceled": [ACK, replace(INTENT, type="cancel"), terminal, replace(INTENT, type="reconciled")],
        "rejected": [replace(INTENT, type="reject")],
    }[end]
    write_older_journal(path, RESERVE, INTENT, *first, replace(RESERVE, salt=RESERVE.salt + 1), terminal)
    rt = Runtime(path, lease=lease)
    with rt.session as session:
        before = rt.wal.recover()
        assert not before.reservations and not before.closed
        assert before.consumed_order_ids == {ORDER.id} and not before.ambiguous_order_ids
        with pytest.raises(DirectSessionError, match="already used"):
            session.place_order(ORDER)
        salt = lease.lease_tag << 32 | 9
        with pytest.raises(WalError, match="already used"):
            rt.wal.append(replace(RESERVE, lease_id=lease.lease_id, salt=salt))
        assert rt.wal.snapshot() == before == rt.wal.recover() and not rt.venue.requests


def test_id_reused_across_leases_needs_the_exact_venue_order(tmp_path):
    path = tmp_path / "orders"
    old = Fill("old", 3, 0.25)
    other = LEASE_B.lease_id
    write_older_journal(
        path, RESERVE, INTENT, ACK, WalRecord("fill", *KEY, NOW, fill=old),
        replace(RESERVE, lease_id=other, salt=LEASE_B.lease_tag << 32),
        replace(INTENT, lease_id=other), replace(ACK, lease_id=other, venue_order_id="v2"),
    )
    rt = Runtime(path, lease=LEASE_B)
    with rt.session as session:
        before = rt.wal.recover()
        for fill in (old, Fill("late", 3, 0.25)):
            with pytest.raises(WalError, match="needs its venue order ID"):
                session.record_fill(ORDER.id, fill)
            with pytest.raises(WalError, match="different venue order"):
                session.record_fill(ORDER.id, fill, venue_order_id="v1")
        with pytest.raises(DirectSessionError, match="needs its venue order ID"):
            session.reconcile_order(ORDER.id, 0)
        with pytest.raises(DirectSessionError, match="different venue order"):
            session.reconcile_order(ORDER.id, 0, venue_order_id="v1")
        assert rt.wal.snapshot() == before == rt.wal.recover()
        assert before.reservations[other, ORDER.id].type == "ack"
        session.record_fill(ORDER.id, Fill("new", 3, 0.25), venue_order_id="v2")
        assert not rt.wal.recover().reservations


def test_delayed_cancel_report_cannot_release_a_reused_ids_live_hold(tmp_path):
    path = tmp_path / "orders"
    write_older_journal(
        path, RESERVE, INTENT, ACK, replace(INTENT, type="cancel"), replace(INTENT, type="terminal"),
        replace(INTENT, type="reconciled"),
        replace(RESERVE, salt=RESERVE.salt + 1), INTENT, replace(ACK, venue_order_id="v2"),
    )
    rt = Runtime(path)
    with rt.session as session:
        before = rt.wal.recover()
        with pytest.raises(DirectSessionError, match="needs its venue order ID"):
            session.reconcile_order(ORDER.id, 0)
        for bad in ("v1", "", " v2", 2):
            with pytest.raises(DirectSessionError, match="different venue order"):
                session.reconcile_order(ORDER.id, 0, venue_order_id=bad)
        assert rt.wal.snapshot() == before == rt.wal.recover()
        with pytest.raises(DirectSessionError, match="cap"):
            session.place_order(replace(ORDER, id="next"))
        session.reconcile_order(ORDER.id, 0, venue_order_id="v2")
        assert not rt.wal.recover().reservations
        assert session.place_order(replace(ORDER, id="next")).accepted


def test_reconcile_checks_a_supplied_venue_order_even_when_the_id_is_unique(tmp_path):
    rt = Runtime(tmp_path / "orders")
    with rt.session as session:
        session.place_order(ORDER)
        for _ in range(2):  # The second pass covers an order that is already closed.
            before = rt.wal.snapshot()
            with pytest.raises(DirectSessionError, match="different venue order"):
                session.reconcile_order(ORDER.id, 0, venue_order_id="v2")
            assert rt.wal.snapshot() == before
            session.reconcile_order(ORDER.id, 0, venue_order_id="v1")
        assert not rt.wal.recover().reservations


def test_concurrent_reservation_across_leases_is_rejected(tmp_path):
    path = tmp_path / "orders"
    reserve_b = replace(RESERVE, lease_id=LEASE_B.lease_id, salt=LEASE_B.lease_tag << 32)
    intent_b = replace(INTENT, lease_id=LEASE_B.lease_id)
    with DirectWal(path) as wal:
        assert wal.append(RESERVE) == 1
        before = wal.snapshot()
        with pytest.raises(WalError, match="already used"):
            wal.append(reserve_b)
        assert wal.snapshot() == before == wal.recover()
        # Aborting lease A before dispatch releases the ID so lease B can use it.
        assert wal.append(replace(INTENT, type="terminal")) == 2
        assert wal.append(reserve_b) == 3
        assert wal.append(intent_b) == 4
        with pytest.raises(WalError, match="already used"):
            wal.append(replace(RESERVE, salt=RESERVE.salt + 1))

    # Even if an older journal recorded concurrent reservations, only one intent may append.
    legacy = tmp_path / "legacy"
    write_older_journal(legacy, RESERVE, reserve_b)
    with DirectWal(legacy) as wal:
        assert wal.append(INTENT) == 3
        before = wal.snapshot()
        with pytest.raises(WalError, match="already used"):
            wal.append(intent_b)
        assert wal.snapshot() == before == wal.recover()

    # DirectSession also refuses to reserve an ID currently reserved by another lease.
    session_path = tmp_path / "session-orders"
    with DirectWal(session_path) as wal:
        wal.append(RESERVE)
    rt = Runtime(session_path, lease=LEASE_B)
    with rt.session as session:
        with pytest.raises(DirectSessionError, match="already used"):
            session.place_order(ORDER)
        assert not rt.venue.salts and not rt.venue.requests


# ---------------------------------------------------------------------------
# JRNL-01: recover_pending() preserves unknown-outcome orders across new leases
# ---------------------------------------------------------------------------


def test_recover_pending_preserves_unknown_intent_and_cancel_across_new_lease_restarts(tmp_path):
    path = tmp_path / "restart-leases"
    lease_c = replace(LEASE, lease_id="33333333-3333-4333-8333-333333333333", lease_tag=5)
    order_intent = replace(ORDER, id="ord-intent-a", size=1)
    order_cancel = replace(ORDER, id="ord-cancel-a", size=1)
    order_acked = replace(ORDER, id="ord-acked-a", size=1)
    order_intent_b = replace(ORDER, id="ord-intent-b", size=1)

    # First process (LEASE): one unknown placement intent, one unknown cancel, one settled ack.
    rt_a = Runtime(path, lease=replace(LEASE, exposure_slice=10))
    with rt_a.session as session_a:
        rt_a.venue.result = OrderResult(True, "v-cancel")
        assert session_a.place_order(order_cancel).accepted
        rt_a.venue.result = OrderResult(True, "v-acked")
        assert session_a.place_order(order_acked).accepted
        rt_a.venue.fail = True
        with pytest.raises(DirectSessionError, match="^Venue outcome unknown$"):
            session_a.place_order(order_intent)
        with pytest.raises(DirectSessionError, match="^Cancellation outcome unknown$"):
            session_a.cancel_order("v-cancel")

    # Restart 1 with a new lease ID (LEASE_B): must recover LEASE's unknown intent and cancel.
    rt_b = Runtime(path, lease=replace(LEASE_B, exposure_slice=10))
    with rt_b.session as session_b:
        recovered = session_b.recover_pending()
        assert [(r.lease_id, r.id, r.type, r.venue_order_id) for r in recovered] == [
            (LEASE.lease_id, order_cancel.id, "cancel", "v-cancel"),
            (LEASE.lease_id, order_intent.id, "intent", None),
        ]
        # Adding another unknown intent on LEASE_B preserves both LEASE and LEASE_B records.
        rt_b.venue.fail = True
        with pytest.raises(DirectSessionError, match="^Venue outcome unknown$"):
            session_b.place_order(order_intent_b)
        recovered_both = session_b.recover_pending()
        assert [(r.lease_id, r.id, r.type) for r in recovered_both] == [
            (LEASE.lease_id, order_cancel.id, "cancel"),
            (LEASE.lease_id, order_intent.id, "intent"),
            (LEASE_B.lease_id, order_intent_b.id, "intent"),
        ]

    # Restart 2 with a third lease ID (lease_c): all prior unknown outcomes stay visible.
    rt_c = Runtime(path, lease=replace(lease_c, exposure_slice=10))
    with rt_c.session as session_c:
        recovered_c = session_c.recover_pending()
        assert [(r.lease_id, r.id, r.type) for r in recovered_c] == [
            (LEASE.lease_id, order_cancel.id, "cancel"),
            (LEASE.lease_id, order_intent.id, "intent"),
            (LEASE_B.lease_id, order_intent_b.id, "intent"),
        ]


def test_recover_pending_does_not_leak_other_account_or_venue_records(tmp_path):
    path = tmp_path / "shared-wal"
    other_acct_lease = replace(LEASE_B, account_ref="other-acct")
    with DirectWal(path) as wal:
        wal.append(RESERVE)
        wal.append(INTENT)
        other_order = replace(ORDER, id="other-acct-ord")
        wal.append(WalRecord(
            "reserve", other_acct_lease.lease_id, other_order.id, NOW,
            other_order, other_acct_lease.venue, other_acct_lease.account_ref,
            other_acct_lease.lease_tag << 32,
        ))
        wal.append(WalRecord("intent", other_acct_lease.lease_id, other_order.id, NOW))

    rt = Runtime(path, lease=other_acct_lease)
    with rt.session as session:
        pending = session.recover_pending()
        assert [(r.lease_id, r.id) for r in pending] == [(other_acct_lease.lease_id, "other-acct-ord")]
