"""Direct journal crash boundaries and synchronous venue flows, entirely offline."""
from __future__ import annotations

import json
import os
import stat
from dataclasses import replace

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
