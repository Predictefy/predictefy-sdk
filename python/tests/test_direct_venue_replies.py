"""Replay Polymarket US, SX Bet and Hyperliquid replies that both SDKs must read the same way.

`packages/sdk/test/direct-venue-replies.test.ts` replays a byte-identical copy of the fixture. The
session tests below cover lost replies, because these venues do not send the client order ID back.
"""
from __future__ import annotations

import base64
import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from predictefy.direct import (
    ActiveLease,
    DirectOrder,
    DirectSession,
    DirectSessionError,
    DirectWal,
    HyperliquidDirectAdapter,
    MarketExecutionSpecPayload,
    OrderResult,
    PolymarketUsDirectAdapter,
    SxbetDirectAdapter,
    VenueResponse,
)
from predictefy.direct.drop_copy import DropCopyBatcher
from predictefy.direct.hyperliquid_adapter import derive_hyperliquid_cloid
from predictefy.direct.session import _own_ids

LOCAL = Path(__file__).with_name("fixtures") / "direct_venue_replies.json"
REPO = Path(__file__).resolve().parents[3] / "packages" / "sdk" / "test" / "fixtures" / "direct-venue-replies.json"
EXAMPLES = json.loads(LOCAL.read_text(encoding="utf-8"))
NOW = EXAMPLES["nowMs"]
KEY = "0x" + "11" * 32
LEASE_ID = "11111111-1111-4111-8111-111111111111"


class PmUsSigner:
    def sign_request(self, _method: str, _path: str, timestamp_ms: int) -> dict[str, str]:
        return {"X-PM-Access-Key": "example-key", "X-PM-Timestamp": str(timestamp_ms),
                "X-PM-Signature": base64.b64encode(bytes(64)).decode("ascii")}


def _adapter(venue: str, **extra: Any) -> Any:
    if venue == "polymarket_us":
        return PolymarketUsDirectAdapter(
            api_key_id="example-key", api_secret_key=base64.b64encode(bytes([1] * 32)).decode("ascii"),
            native_signer=PmUsSigner(), now_ms=lambda: NOW, **extra)
    if venue == "sxbet":
        return SxbetDirectAdapter(private_key_hex=KEY, api_key="example-key", native_signer=False, now_ms=lambda: NOW, **extra)
    return HyperliquidDirectAdapter(private_key_hex=KEY, native_signer=False, now_ms=lambda: NOW, **extra)


def _signed(name: str, **changes: Any) -> tuple[DirectOrder, MarketExecutionSpecPayload]:
    raw, spec = {**EXAMPLES["orders"][name]["order"], **changes}, EXAMPLES["orders"][name]["spec"]
    return DirectOrder(raw["id"], raw["marketId"], raw["outcomeId"], raw["side"], raw["price"], raw["size"]), MarketExecutionSpecPayload(
        spec["version"], spec["venue"], raw["marketId"], raw["outcomeId"], spec["exchangeContract"], spec["tickSize"],
        spec["minOrderSize"], spec["feeRateBps"], spec["negRisk"], spec["takerDelayMs"], spec["issuedAtMs"],
        spec["expiresAtMs"], spec["specSeq"], extra=spec.get("extra"))


def _reply(body: object, status: int = 200) -> VenueResponse:
    return VenueResponse(status, json.dumps(body).encode("utf-8"))


def _read(adapter: Any, order: DirectOrder, reply: dict[str, Any]) -> dict[str, Any]:
    """Read one reply as DirectSession does. A reader that raises means "unknown"."""
    response = _reply(reply["body"], reply["status"])
    try:
        if reply["action"] == "cancel":
            canceled = adapter.parse_cancel(response, **_own_ids(adapter, expected_order_id=reply["venueOrderId"]))
            return {"outcome": "canceled" if canceled else "refused"}
        result = adapter.parse_order(response, **_own_ids(adapter, expected_client_order_id=order.id))
    except ValueError:
        return {"outcome": "unknown"}
    if not result.accepted:
        return {"outcome": "refused"}
    return {"outcome": "accepted", "venueOrderId": result.venue_order_id,
            "fills": [{"fillId": f.fill_id, "size": f.size, "price": f.price} for f in result.fills]}


@pytest.mark.parametrize("reply", [
    pytest.param(r, id=f"{EXAMPLES['orders'][r['order']]['venue']}-{r['action']}-{r['name']}") for r in EXAMPLES["replies"]
])
def test_reply_matches_the_typescript_reader(reply: dict[str, Any]) -> None:
    adapter = _adapter(EXAMPLES["orders"][reply["order"]]["venue"])
    order, spec = _signed(reply["order"])
    adapter.sign_order(order, spec, 1)
    if reply["action"] == "cancel":
        extra = {"market_slug": order.market_id} if adapter.venue == "polymarket_us" else (
            {"asset": int(order.outcome_id)} if adapter.venue == "hyperliquid" else {})
        adapter.sign_cancel(reply["venueOrderId"], **extra)
    expected = reply["expected"]
    # DIRT-05 (sdks/python/tests/test_direct_sxbet_adapter.py): SX Bet TIMEOUT is outcome-unknown.
    if reply["order"] == "sx-buy" and reply["name"] == "no outcome before the deadline":
        expected = {"outcome": "unknown"}
    assert _read(adapter, order, reply) == expected
    adapter.close()


def test_local_replies_match_the_monorepo_copy() -> None:
    if not REPO.is_file():
        pytest.skip("no monorepo copy here")
    assert LOCAL.read_bytes() == REPO.read_bytes()


class Runtime:
    """One DirectSession on the real adapter. A reply of None is a request that timed out."""

    def __init__(self, tmp_path: Path, name: str) -> None:
        self.name, self.replies, self.sent = name, [], []  # type: ignore[var-annotated]
        self.adapter = _adapter(EXAMPLES["orders"][name]["venue"])
        self.session = DirectSession(
            lease=ActiveLease(LEASE_ID, 1, self.adapter.venue, "acct", NOW + 60_000, 1_000),
            wal=DirectWal(tmp_path / "orders"), market_specs=self, adapter=self.adapter, transport=self,  # type: ignore[arg-type]
            drop_copies=DropCopyBatcher(transport=lambda *_: {}, max_retries=0), now_ms=lambda: NOW)

    def get(self, _venue: str, market_id: str, outcome_id: str) -> MarketExecutionSpecPayload:
        return _signed(self.name, marketId=market_id, outcomeId=outcome_id)[1]

    def send(self, _origin: str, request: Any) -> VenueResponse:
        self.sent.append(request)
        reply = self.replies.pop(0)
        if reply is None:
            raise TimeoutError
        return reply

    def close(self) -> None:
        pass

    def place(self, order_id: str, reply: VenueResponse | None, **changes: Any) -> OrderResult:
        self.replies.append(reply)
        return self.session.place_order(_signed(self.name, id=order_id, **changes)[0])

    def cancel(self, venue_order_id: str, reply: VenueResponse | None) -> bool:
        self.replies.append(reply)
        return self.session.cancel_order(venue_order_id)


def _hl(kind: str, row: object) -> VenueResponse:
    return _reply({"status": "ok", "response": {"type": kind, "data": {"statuses": [row]}}})


def test_hyperliquid_lost_replies_do_not_block_later_orders_and_cancels(tmp_path: Path) -> None:
    run = Runtime(tmp_path, "hl-buy")
    with pytest.raises(DirectSessionError, match="unknown"):
        run.place("lost", None)
    # The venue names neither the client order ID nor the order, so only the session knows which order this is.
    assert run.place("refused", _hl("order", {"error": "Order must have minimum value of $10."})) == OrderResult(False)
    assert run.place("first", _hl("order", {"resting": {"oid": 101}})) == OrderResult(True, "101")
    assert run.place("second", _hl("order", {"resting": {"oid": 102}})) == OrderResult(True, "102")
    with pytest.raises(DirectSessionError, match="unknown"):
        run.cancel("101", None)
    assert run.cancel("102", _hl("cancel", "success")) is True
    assert [r.id for r in run.session.recover_pending()] == ["lost", "first"]


@pytest.mark.parametrize("first", [None, _reply({"message": "invalid order"}, 400)], ids=["timeout", "http-400"])
def test_polymarket_us_order_after_an_unknown_one_can_be_cancelled(tmp_path: Path, first: VenueResponse | None) -> None:
    run = Runtime(tmp_path, "us-yes")
    with pytest.raises(DirectSessionError, match="unknown"):
        run.place("lost", first)
    other = {"marketId": "nfl-kc-buf", "outcomeId": "nfl-kc-buf:long"}
    assert run.place("second", _reply({"id": "us-2"}), **other) == OrderResult(True, "us-2")
    assert run.cancel("us-2", _reply({})) is True
    assert json.loads(run.sent[-1].body) == {"marketSlug": "nfl-kc-buf"}


def test_polymarket_us_own_id_must_agree_with_the_reply() -> None:
    adapter = _adapter("polymarket_us")
    adapter.sign_order(*_signed("us-yes"), 1)
    for body in ({"id": "us-1", "clientOrderId": "another"}, {"id": "us-1", "marketSlug": "another"}):
        with pytest.raises(ValueError, match="Invalid venue data"):
            adapter.parse_order(_reply(body), expected_client_order_id="us-yes")
    for body in ({"error": "failed"}, {"code": 0}, {"message": ""}, {"id": "us-1"}):
        with pytest.raises(ValueError, match="Invalid venue data"):
            adapter.parse_cancel(_reply(body), expected_order_id="us-1")
    with pytest.raises(ValueError, match="Invalid venue data"):
        adapter.parse_cancel(_reply({"id": "us-2", "state": "ORDER_STATE_CANCELED"}), expected_order_id="us-1")


def test_hyperliquid_own_id_must_agree_with_the_reply() -> None:
    adapter = _adapter("hyperliquid")
    adapter.sign_order(*_signed("hl-buy"), 1)
    with pytest.raises(ValueError, match="Invalid venue data"):
        adapter.parse_order(_hl("order", {"resting": {"oid": 7, "cloid": "0x" + "22" * 16}}), expected_client_order_id="hl-buy")
    with pytest.raises(ValueError, match="Invalid venue data"):
        adapter.parse_order(_hl("order", {"resting": {"oid": 7}}), expected_client_order_id="another")
    assert adapter.parse_order(_hl("order", {"resting": {"oid": 7}}), expected_client_order_id="hl-buy") == OrderResult(True, "7")


def test_sxbet_reads_its_own_order_after_a_lost_reply_and_checks_the_odds_ladder() -> None:
    adapter = _adapter("sxbet")
    adapter.sign_order(*_signed("sx-sell", id="lost"), 1)
    order, spec = _signed("sx-buy")
    adapter.sign_order(order, spec, 2)
    fill = next(r for r in EXAMPLES["replies"] if r["name"] == "buy filled below its limit")
    assert _read(adapter, order, fill) == fill["expected"]
    with pytest.raises(ValueError, match="Invalid venue data"):
        adapter.parse_order(_reply(fill["body"]), expected_client_order_id="never-signed")
    # 0.401 is not a multiple of the venue's 0.125% step, so SX Bet would refuse it.
    off_ladder, _ = _signed("sx-buy", price=0.401)
    with pytest.raises(ValueError, match="Invalid venue data"):
        adapter.sign_order(off_ladder, replace(spec, tick_size="0.001"), 3)


@pytest.mark.parametrize("tif", ["IOC", "FOK"])
def test_sxbet_odds_ladder_applies_only_to_orders_that_can_rest(tif: str) -> None:
    order, spec = _signed("sx-buy", price=0.401)
    spec = replace(spec, tick_size="0.001", extra={"oddsLadderStepSize": 125})
    body = json.loads(_adapter("sxbet", time_in_force=tif).sign_order(order, spec, 1).body)["orders"][0]
    assert (body["timeInForce"], body["percentageOdds"]) == (tif, "40100000000000000000")
    with pytest.raises(ValueError, match="Invalid venue data"):
        _adapter("sxbet", time_in_force="GTC").sign_order(order, spec, 1)
    with pytest.raises(ValueError, match="Invalid venue data"):  # A malformed step is refused for every order.
        _adapter("sxbet", time_in_force=tif).sign_order(order, replace(spec, extra={"oddsLadderStepSize": 0}), 1)


def _signs(tif: str, price: float, step: object) -> bool:
    order, spec = _signed("sx-buy", price=price)
    try:
        _adapter("sxbet", time_in_force=tif).sign_order(
            order, replace(spec, tick_size="0.001", extra={"oddsLadderStepSize": step}), 1)
    except ValueError as error:
        assert str(error) == "Invalid venue data"
        return False
    return True


@pytest.mark.parametrize("case", [
    pytest.param(c, id=f"{json.dumps(c['step'])} at {c['price']}") for c in EXAMPLES["sxbetLadderSteps"]
])
def test_sxbet_odds_step_matches_the_typescript_reader(case: dict[str, Any]) -> None:
    accepted = [tif for tif in ("GTC", "IOC", "FOK") if _signs(tif, case["price"], case["step"])]
    assert accepted == case["acceptedFor"]


@pytest.mark.parametrize("tif", ["GTC", "IOC", "FOK"])
def test_sxbet_odds_step_boundaries_that_json_cannot_hold(tif: str) -> None:
    assert _signs(tif, 0.62, "0" * 5000 + "125")  # Python refuses to parse this many digits at once.
    for step in (float("nan"), float("inf"), float("-inf"), 1e308, 10**400, "9" * 5000, b"125", {}):
        assert not _signs(tif, 0.62, step)


HL_CANCEL_REPLIES = [
    pytest.param("success", True, id="success"),
    pytest.param({"error": "Order was never placed, already canceled, or filled."}, False, id="refused"),
]


@pytest.mark.parametrize(("row", "canceled"), HL_CANCEL_REPLIES)
@pytest.mark.parametrize("upper", [False, True], ids=["lower case", "upper case"])
def test_hyperliquid_cancel_by_client_id_after_the_venue_id_is_known(row: Any, canceled: bool, upper: bool) -> None:
    adapter = _adapter("hyperliquid")
    adapter.sign_order(*_signed("hl-buy"), 1)
    adapter.parse_order(_hl("order", {"resting": {"oid": 101}}), expected_client_order_id="hl-buy")
    cloid = derive_hyperliquid_cloid(adapter.address, "hl-buy")
    client_id = "0x" + cloid[2:].upper() if upper else cloid
    assert json.loads(adapter.sign_cancel(client_id).body)["action"]["cancels"] == [{"a": 100000000, "o": 101}]
    assert adapter.parse_cancel(_hl("cancel", row), **_own_ids(adapter, expected_order_id=client_id)) is canceled
    assert adapter._pending_cancels == {}
    assert (101 in adapter._cloid_by_oid) is not canceled


@pytest.mark.parametrize(("row", "canceled"), HL_CANCEL_REPLIES)
def test_hyperliquid_cancel_signed_by_client_id_can_be_read_by_venue_id(row: Any, canceled: bool) -> None:
    adapter = _adapter("hyperliquid")
    adapter.sign_order(*_signed("hl-buy"), 1)
    adapter.sign_cancel(derive_hyperliquid_cloid(adapter.address, "hl-buy"))  # The venue ID is not known yet.
    adapter.parse_order(_hl("order", {"resting": {"oid": 101}}), expected_client_order_id="hl-buy")
    assert adapter.parse_cancel(_hl("cancel", row), expected_order_id="101") is canceled
    assert adapter._pending_cancels == {}


def test_hyperliquid_cancel_lookup_never_settles_another_order() -> None:
    adapter = _adapter("hyperliquid")
    cloids = {}
    for oid, name in ((101, "first"), (102, "second"), (103, "third")):
        adapter.sign_order(*_signed("hl-buy", id=name), oid)
        adapter.parse_order(_hl("order", {"resting": {"oid": oid}}), expected_client_order_id=name)
        cloids[name] = derive_hyperliquid_cloid(adapter.address, name)
    adapter.sign_cancel(cloids["first"])
    adapter.sign_cancel("102")
    for reply, expected in (
        ("success", cloids["third"]), ("success", "103"), ("success", "0x" + "22" * 16),  # No cancel was signed.
        ({"oid": 102, "canceled": True}, cloids["first"]),  # The venue names another order.
        ({"cloid": cloids["second"], "canceled": True}, "101"),
    ):
        with pytest.raises(ValueError, match="Invalid venue data"):
            adapter.parse_cancel(_hl("cancel", reply), expected_order_id=expected)
    assert len(adapter._pending_cancels) == 2
    # A reply can also name the order by its client ID alone.
    assert adapter.parse_cancel(_hl("cancel", {"cloid": cloids["second"], "canceled": True})) is True
    assert adapter.parse_cancel(_hl("cancel", "success"), expected_order_id=cloids["first"]) is True
    assert set(adapter._cloid_by_oid) == {103} and adapter._pending_cancels == {}


def test_hyperliquid_pre_ack_cancel_rejects_mismatched_echoed_oid() -> None:
    adapter = _adapter("hyperliquid")
    adapter.sign_order(*_signed("hl-buy", id="first"), 1)
    first_cloid = derive_hyperliquid_cloid(adapter.address, "first")
    adapter.sign_cancel(first_cloid)  # Signed before oid is known, so pending.oid is None.
    adapter.sign_order(*_signed("hl-buy", id="second"), 2)
    adapter.parse_order(_hl("order", {"resting": {"oid": 102}}), expected_client_order_id="second")
    with pytest.raises(ValueError, match="Invalid venue data"):
        adapter.parse_cancel(_hl("cancel", {"oid": 102, "canceled": True}), expected_order_id=first_cloid)
    adapter.parse_order(_hl("order", {"resting": {"oid": 101}}), expected_client_order_id="first")
    with pytest.raises(ValueError, match="Invalid venue data"):
        adapter.parse_cancel(_hl("cancel", {"oid": 999, "canceled": True}), expected_order_id=first_cloid)
    assert adapter.parse_cancel(_hl("cancel", {"oid": 101, "canceled": True}), expected_order_id=first_cloid) is True
    assert set(adapter._cloid_by_oid) == {102} and adapter._pending_cancels == {}


def _hl_cancels_signed_under_both_ids() -> tuple[Any, str]:
    """Sign cancel A by client ID, learn venue ID 42, then sign cancel B by venue ID."""
    adapter = _adapter("hyperliquid")
    adapter.sign_order(*_signed("hl-buy"), 1)
    cloid = derive_hyperliquid_cloid(adapter.address, "hl-buy")
    adapter.sign_cancel(cloid)
    adapter.parse_order(_hl("order", {"resting": {"oid": 42}}), expected_client_order_id="hl-buy")
    adapter.sign_cancel("42")
    return adapter, cloid


def _hl_pending(adapter: Any) -> dict[str, int]:
    return {key: len(queue) for key, queue in adapter._pending_cancels.items()}


@pytest.mark.parametrize(("second_row", "second_canceled"), HL_CANCEL_REPLIES)
@pytest.mark.parametrize(("first_row", "first_canceled"), HL_CANCEL_REPLIES)
@pytest.mark.parametrize("client_id_first", [True, False], ids=["A then B", "B then A"])
def test_hyperliquid_cancels_under_both_ids_settle_in_either_order(
    client_id_first: bool, first_row: Any, first_canceled: bool, second_row: Any, second_canceled: bool,
) -> None:
    adapter, cloid = _hl_cancels_signed_under_both_ids()
    first, second = (cloid, "42") if client_id_first else ("42", cloid)
    left = "oid:42" if client_id_first else f"cloid:{cloid}"
    assert adapter.parse_cancel(_hl("cancel", first_row), expected_order_id=first) is first_canceled
    assert _hl_pending(adapter) == {left: 1} and adapter._cloid_by_oid == {42: cloid}
    assert adapter.parse_cancel(_hl("cancel", second_row), expected_order_id=second) is second_canceled
    assert adapter._pending_cancels == {}
    # The order stays open, and keeps its venue ID, only when the venue refused both cancels.
    still_open = not (first_canceled or second_canceled)
    assert (cloid in adapter._orders_by_cloid) is still_open
    assert (42 in adapter._cloid_by_oid) is still_open


@pytest.mark.parametrize("supplied", ["venue ID", "client ID"])
def test_hyperliquid_second_cancel_reply_can_use_the_other_id(supplied: str) -> None:
    adapter, cloid = _hl_cancels_signed_under_both_ids()
    expected = "42" if supplied == "venue ID" else cloid
    for _ in range(2):
        assert adapter.parse_cancel(_hl("cancel", "success"), expected_order_id=expected) is True
    assert adapter._pending_cancels == {} and adapter._cloid_by_oid == {} and adapter._orders_by_cloid == {}


def test_hyperliquid_venue_id_outlives_a_filled_order_until_its_cancel_settles() -> None:
    adapter = _adapter("hyperliquid")
    adapter.sign_order(*_signed("hl-buy"), 1)
    cloid = derive_hyperliquid_cloid(adapter.address, "hl-buy")
    adapter.sign_cancel(cloid)
    filled = {"filled": {"oid": 42, "totalSz": "10", "avgPx": "0.45"}}
    assert adapter.parse_order(_hl("order", filled), expected_client_order_id="hl-buy").accepted
    assert adapter._orders_by_cloid == {} and adapter._cloid_by_oid == {42: cloid}
    assert adapter.parse_cancel(_hl("cancel", {"error": "Order was already filled."}), expected_order_id="42") is False
    assert adapter._pending_cancels == {} and adapter._cloid_by_oid == {}


@pytest.mark.parametrize("by_client_id", [True, False], ids=["client ID", "venue ID"])
def test_hyperliquid_repeated_cancels_settle_oldest_first(by_client_id: bool) -> None:
    adapter = _adapter("hyperliquid", max_active_orders=3)
    adapter.sign_order(*_signed("hl-buy"), 1)
    supplied = cloid = derive_hyperliquid_cloid(adapter.address, "hl-buy")
    if not by_client_id:
        adapter.parse_order(_hl("order", {"resting": {"oid": 42}}), expected_client_order_id="hl-buy")
        supplied = "42"
    key = f"cloid:{cloid}" if by_client_id else "oid:42"
    for _ in range(3):
        adapter.sign_cancel(supplied)
    signatures = [p.sig_bytes for p in adapter._pending_cancels[key]]
    assert len(set(signatures)) == 3
    with pytest.raises(ValueError, match="Invalid venue data"):  # Every request counts against the limit.
        adapter.sign_cancel(supplied)
    with pytest.raises(ValueError, match="Invalid venue data"):  # A reply that fails validation settles nothing.
        adapter.parse_cancel(_hl("cancel", {"cloid": "0x" + "22" * 16, "canceled": True}), expected_order_id=supplied)
    assert [p.sig_bytes for p in adapter._pending_cancels[key]] == signatures
    refused = _hl("cancel", {"error": "Order was already canceled."})
    for reply, canceled in ((refused, False), (_hl("cancel", "success"), True)):
        assert adapter.parse_cancel(reply, expected_order_id=supplied) is canceled
        signatures.pop(0)
        assert [p.sig_bytes for p in adapter._pending_cancels[key]] == signatures
    assert adapter._cloid_by_oid == ({} if by_client_id else {42: cloid})
    assert adapter.parse_cancel(refused, expected_order_id=supplied) is False
    assert adapter._pending_cancels == {} and adapter._cloid_by_oid == {}


def test_hyperliquid_reply_that_echoes_a_signature_settles_that_request() -> None:
    adapter = _adapter("hyperliquid")
    first, second = (json.loads(adapter.sign_cancel("42", asset=100000000).body)["signature"] for _ in range(2))
    for signature in (second, first):
        assert adapter.parse_cancel(_hl("cancel", {"canceled": True, "signature": signature}), expected_order_id="42") is True
    assert adapter._pending_cancels == {}
