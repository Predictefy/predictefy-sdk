"""Kalshi opening collateral across the Direct session and journal, entirely offline."""
from __future__ import annotations

import threading
from dataclasses import asdict, replace
from fractions import Fraction

import pytest
from predictefy.direct import (
    DirectOrder,
    DirectSessionError,
    DirectWal,
    Fill,
    OrderResult,
    WalError,
    WalRecord,
)
from predictefy.direct.wal import _line
from test_direct_wal_and_session import LEASE, NOW, Runtime, Venue

# Same vectors as crates/exec-core/tests/kalshi_boundary.rs, packages/execution/test and
# packages/sdk/test.
GOLDEN = [
    pytest.param("yes", "buy", 0.01, 1000, "10", id="BuyYes"),
    pytest.param("yes", "sell", 0.01, 1000, "990", id="SellYes"),
    pytest.param("no", "buy", 0.01, 1000, "10", id="BuyNo"),
    pytest.param("no", "sell", 0.01, 1000, "990", id="SellNo"),
    pytest.param("yes", "sell", 0.99, 1000, "10", id="SellYes-high"),
    pytest.param("no", "sell", 0.7, 3, "0.9", id="SellNo-float-trap"),
]
SELL = DirectOrder("client", "m1", "yes", "sell", 0.01, 1000)


@pytest.fixture
def start(tmp_path, monkeypatch):
    sessions = []

    def run(exposure, venue="kalshi", outcome="yes"):
        monkeypatch.setattr(Venue, "venue", venue)
        lease = replace(LEASE, venue=venue, exposure_slice=exposure)
        rt = Runtime(tmp_path / "orders", lease=lease)
        rt.payload.update(venue=venue, outcomeId=outcome)
        sessions.append(rt.session)
        return rt

    yield run
    for session in sessions:
        session.close()


@pytest.mark.parametrize(("outcome", "side", "price", "size", "usd"), GOLDEN)
def test_reserves_exact_collateral_and_balances_on_cancel(start, outcome, side, price, size, usd):
    order = DirectOrder("client", "m1", outcome, side, price, size)
    tight = start(float(Fraction(usd) - Fraction("0.0001")), outcome=outcome)
    with pytest.raises(DirectSessionError, match="cap"):
        tight.session.place_order(order)
    assert not tight.venue.requests
    tight.session.close()

    rt = start(float(usd), outcome=outcome)
    assert rt.session.place_order(order).accepted
    with pytest.raises(DirectSessionError, match="cap"):
        rt.session.place_order(replace(order, id="extra", size=1))
    rt.session.close()

    resumed = start(float(usd), outcome=outcome)
    with pytest.raises(DirectSessionError, match="cap"):
        resumed.session.place_order(replace(order, id="extra", size=1))
    assert resumed.session.cancel_order("v1")
    with pytest.raises(DirectSessionError, match="cap"):
        resumed.session.place_order(replace(order, id="extra", size=1))
    resumed.session.reconcile_order(order.id, 0)
    # The full budget is free again only if the release equals the reservation.
    assert resumed.session.place_order(replace(order, id="again")).accepted


@pytest.mark.parametrize("exposure", [10, 500])
def test_audit_order_is_rejected_before_reserving(start, exposure):
    rt = start(exposure)
    with pytest.raises(DirectSessionError, match="Lease cap exceeded"):
        rt.session.place_order(SELL)
    assert rt.wal.snapshot().last_seq == 0
    assert not rt.venue.requests


# A better fill price must not free lease budget, even if a venue reports the other leg's cost.
@pytest.mark.parametrize("fill_price", [0.01, 0.02, 0.99, 1])
def test_filled_sells_keep_the_reserved_collateral_after_close_and_replay(start, tmp_path, fill_price):
    rt = start(990)
    rt.session.place_order(SELL)
    rt.session.record_fill(SELL.id, Fill("f1", 400, fill_price))
    assert rt.session.cancel_order("v1")
    assert not rt.wal.snapshot().closed_notional_by_lease
    rt.session.reconcile_order(SELL.id, 400)
    assert rt.wal.snapshot().closed_notional_by_lease == {LEASE.lease_id: Fraction(396)}
    with pytest.raises(DirectSessionError, match="cap"):
        rt.session.place_order(replace(SELL, id="over", size=601))
    assert rt.session.place_order(replace(SELL, id="rest", size=600)).accepted
    rt.session.record_fill("rest", Fill("f2", 600, fill_price))
    rt.session.close()
    with DirectWal(tmp_path / "orders") as wal:
        state = wal.snapshot()
        assert not state.reservations
        assert state.closed_notional_by_lease == {LEASE.lease_id: Fraction(990)}


@pytest.mark.parametrize("racing", [False, True], ids=["after-cancel", "during-cancel"])
def test_delayed_fill_after_cancel_consumes_budget_and_survives_replay(start, tmp_path, monkeypatch, racing):
    rt = start(990)
    rt.session.place_order(SELL)
    fill = Fill("late", 400, 0.01)
    worker = threading.Thread(target=rt.session.record_fill, args=(SELL.id, fill))
    if racing:
        # The feed thread blocks on the session lock, so its fill lands after the cancel.
        monkeypatch.setattr(rt.venue, "parse_cancel", lambda response: worker.start() or True)
    assert rt.session.cancel_order("v1")
    if not racing:
        # Without the hold, a $990 replacement plus the late $396 fill would spend $1,386.
        with pytest.raises(DirectSessionError, match="cap"):
            rt.session.place_order(replace(SELL, id="replacement"))
        with pytest.raises(DirectSessionError, match="do not match"):
            rt.session.reconcile_order(SELL.id, 400)
        worker.start()
    worker.join(10)
    assert not worker.is_alive()
    with pytest.raises(DirectSessionError, match="cap"):
        rt.session.place_order(replace(SELL, id="replacement", size=1))
    with pytest.raises(DirectSessionError, match="do not match"):
        rt.session.reconcile_order(SELL.id, 0)
    rt.session.reconcile_order(SELL.id, 400)
    rt.session.reconcile_order(SELL.id, 400)
    spent = {LEASE.lease_id: Fraction(396)}
    assert rt.wal.snapshot().closed_notional_by_lease == spent
    with pytest.raises(DirectSessionError, match="cap"):
        rt.session.place_order(replace(SELL, id="over", size=601))
    assert rt.session.flush_drop_copies()
    event = rt.bodies[-1]["events"][-1]
    assert (event["eventKind"], event["orderStatus"]) == ("fill", "partly_filled")
    assert (event["tradeId"], event["filledSize"], event["remainingSize"]) == ("late", "400", "600")
    rt.session.close()

    resumed = start(990)
    before = resumed.wal.snapshot()
    assert before.closed_notional_by_lease == spent and not before.reservations
    resumed.session.record_fill(SELL.id, fill)
    for bad in (replace(fill, size=1), Fill("excess", 601, 0.01)):
        with pytest.raises(WalError):
            resumed.session.record_fill(SELL.id, bad)
    assert resumed.wal.recover() == before
    with pytest.raises(DirectSessionError, match="cap"):
        resumed.session.place_order(replace(SELL, id="over", size=601))
    assert resumed.session.place_order(replace(SELL, id="rest", size=600)).accepted


def test_delayed_fills_add_to_earlier_ones_until_the_order_is_full(start):
    rt = start(990)
    rt.session.place_order(SELL)
    rt.session.record_fill(SELL.id, Fill("f1", 400, 0.01))
    assert rt.session.cancel_order("v1")
    rt.session.record_fill(SELL.id, Fill("f2", 600, 0.01))
    assert rt.wal.recover().closed_notional_by_lease == {LEASE.lease_id: Fraction(990)}
    assert rt.session.flush_drop_copies()
    assert rt.bodies[-1]["events"][-1]["orderStatus"] == "filled"


@pytest.mark.parametrize("end", ["canceled", "reconciled", "filled", "rejected"])
def test_dispatched_ids_are_never_reused(start, end):
    rt = start(2000)
    if end == "rejected":
        rt.venue.result = OrderResult(False)
    rt.session.place_order(SELL)
    if end == "filled":
        rt.session.record_fill(SELL.id, Fill("all", 1000, 0.01))
    elif end != "rejected":
        assert rt.session.cancel_order("v1")
        if end == "reconciled":
            rt.session.reconcile_order(SELL.id, 0)
    buy = replace(SELL, side="buy")
    for _ in range(2):
        before = rt.wal.recover()
        with pytest.raises(DirectSessionError, match="already used"):
            rt.session.place_order(buy)
        for lease_id in (LEASE.lease_id, "2" + LEASE.lease_id[1:]):
            with pytest.raises(WalError, match="already used"):
                rt.wal.append(WalRecord("reserve", lease_id, buy.id, NOW, buy, "kalshi", "acct", (3 << 32) + 9))
        assert rt.wal.recover() == before
        rt.session.close()
        rt = start(2000)
    if end in ("canceled", "reconciled"):
        rt.session.record_fill(SELL.id, Fill("late", 400, 0.01))
        if end == "canceled":
            rt.session.reconcile_order(SELL.id, 400)
        assert rt.wal.recover().closed_notional_by_lease == {LEASE.lease_id: Fraction(396)}


def test_reconcile_refuses_unconfirmed_orders_and_malformed_sizes(start):
    rt = start(990)
    with pytest.raises(DirectSessionError, match="Missing"):
        rt.session.reconcile_order(SELL.id, 0)
    rt.venue.fail = True
    with pytest.raises(DirectSessionError, match="unknown"):
        rt.session.place_order(SELL)
    with pytest.raises(DirectSessionError, match="Missing"):
        rt.session.reconcile_order(SELL.id, 0)
    rt.wal.append(WalRecord("ack", LEASE.lease_id, SELL.id, NOW, venue_order_id="v1"))
    with pytest.raises(DirectSessionError, match="Cancellation outcome unknown"):
        rt.session.cancel_order("v1")
    for bad in (-1, float("nan"), float("inf"), 1001, None, "0", False):
        with pytest.raises(DirectSessionError, match="Invalid final"):
            rt.session.reconcile_order(SELL.id, bad)
    assert SELL.id in {r.id for r in rt.wal.recover().reservations.values()}
    # The venue's final report settles a cancel whose outcome was unknown.
    rt.session.reconcile_order(SELL.id, 0)
    assert not rt.wal.recover().reservations and not rt.session.recover_pending()
    assert rt.session.flush_drop_copies()
    assert rt.bodies[-1]["events"][-1]["orderStatus"] == "canceled"


def test_older_journal_that_reused_a_canceled_id_opens_with_the_first_order_fully_spent(tmp_path):
    ref = LEASE.lease_id, SELL.id
    first = WalRecord("reserve", *ref, NOW, SELL, "kalshi", "acct", 3 << 32)
    records = [first, WalRecord("intent", *ref, NOW), WalRecord("ack", *ref, NOW, venue_order_id="v1"),
               WalRecord("cancel", *ref, NOW), WalRecord("terminal", *ref, NOW),
               replace(first, order=replace(SELL, side="buy"), salt=(3 << 32) + 1)]
    path = tmp_path / "orders"
    path.write_bytes(b"".join(
        _line(seq, {k: v for k, v in asdict(r).items() if v is not None}) for seq, r in enumerate(records, 1)
    ))
    with DirectWal(path) as wal:
        state = wal.snapshot()
        assert state.closed_notional_by_lease == {LEASE.lease_id: Fraction(990)}
        assert state.reservations[ref].order.side == "buy"


def test_rejected_orders_never_accept_fills(start):
    rt = start(990)
    rt.venue.result = OrderResult(False)
    rt.session.place_order(SELL)
    with pytest.raises(WalError, match="transition"):
        rt.session.record_fill(SELL.id, Fill("f1", 1, 0.01))


def test_other_venue_sells_stay_at_price_times_size(start):
    rt = start(10, venue="polymarket")
    assert rt.session.place_order(SELL).accepted
    rt.session.record_fill(SELL.id, Fill("f1", 1000, 0.01))
    assert rt.wal.snapshot().closed_notional_by_lease == {LEASE.lease_id: Fraction(10)}


@pytest.mark.parametrize("price", [1, 1.5])
def test_out_of_range_sell_never_reserves_zero_or_less(start, price):
    rt = start(4)
    with pytest.raises(DirectSessionError):
        rt.session.place_order(replace(SELL, price=price, size=5))
    assert not rt.venue.requests
