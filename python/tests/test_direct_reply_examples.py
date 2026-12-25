"""Replay the venue replies for Limitless, Opinion and Predict.fun through a real DirectSession.

`packages/sdk/test/python-direct-reply-examples.test.ts` replays the same files with the TypeScript
readers. Each file gives the link and date for its replies. Installed or public copies of this SDK
have no `packages/` folder, so they read the byte-identical copy in `direct_reply_examples/`.
"""
from __future__ import annotations

import copy
import decimal
import json
import sys
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from predictefy.direct import (
    ActiveLease,
    DirectSession,
    DirectSessionError,
    DirectWal,
    Fill,
    OrderResult,
    VenueResponse,
    WalRecord,
)
from predictefy.direct.drop_copy import DropCopyBatcher
from test_direct_order_examples import LOCAL_EXAMPLES as LOCAL_ORDERS
from test_direct_order_examples import _adapter, _order, _spec

REPO_REPLIES = Path(__file__).resolve().parents[3] / "packages" / "sdk" / "test" / "fixtures" / "python-direct-replies"
LOCAL_REPLIES = Path(__file__).with_name("direct_reply_examples")
FILES = ["limitless.json", "opinion.json", "predictfun.json"]
LEASE_ID = "11111111-1111-4111-8111-111111111111"
REPLIES = {name.removesuffix(".json"): json.loads((LOCAL_REPLIES / name).read_text(encoding="utf-8")) for name in FILES}


def _cases(action: str) -> list[Any]:
    return [
        pytest.param(venue, reply, id=f"{venue}-{reply['name']}")
        for venue, file in REPLIES.items() for reply in file["replies"] if reply["action"] == action
    ]


def _reply(venue: str, name: str) -> dict[str, Any]:
    return copy.deepcopy(next(r for r in REPLIES[venue]["replies"] if r["name"].startswith(name)))


class Runtime:
    """One DirectSession on the real adapter. The next venue reply is `self.reply`."""

    def __init__(self, tmp_path: Path, venue: str, example: str | None = None, **extra: Any) -> None:
        examples = json.loads((LOCAL_ORDERS / f"{venue}.json").read_text(encoding="utf-8"))
        case = next(c for c in examples["cases"] if c["name"] == (example or REPLIES[venue]["orderExample"]))
        self.order, self.spec, now = _order(case["order"]), _spec(case["spec"]), examples["nowMs"]
        self.reply: Any = None
        self.adapter = _adapter(examples, **extra)
        self.wal = DirectWal(tmp_path / "orders")
        lease = ActiveLease(LEASE_ID, case["salt"] >> 32, venue, "acct", now + 60_000, 1_000)
        # An earlier unsent order makes the session reach the salt that the example order was signed with.
        self.wal.append(WalRecord("reserve", LEASE_ID, "earlier", now, self.order.__class__(
            "earlier", self.order.market_id, self.order.outcome_id, "buy", 0.5, 1), venue, "acct", case["salt"] - 1))
        self.session = DirectSession(
            lease=lease, wal=self.wal, market_specs=self, adapter=self.adapter, transport=self,
            drop_copies=DropCopyBatcher(transport=lambda *_: {}, max_retries=0), now_ms=lambda: now,
        )

    def get(self, *_: Any) -> Any:
        return self.spec

    def send(self, *_: Any) -> VenueResponse:
        if isinstance(self.reply, Exception):
            raise self.reply
        return VenueResponse(self.reply["status"], json.dumps(self.reply["body"]).encode())

    def close(self) -> None:
        pass

    def accept(self, venue_order_id: str) -> None:
        """Place the example order. The accepted reply names `venue_order_id`."""
        reply = _reply(self.adapter.venue, "order accepted")
        self.reply = json.loads(json.dumps(reply).replace(reply["expected"]["venueOrderId"], venue_order_id))
        assert self.session.place_order(self.order).venue_order_id == venue_order_id


@pytest.fixture
def start(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setitem(sys.modules, "eth_account", None)
    started: list[Runtime] = []

    def make(venue: str, example: str | None = None, **extra: Any) -> Runtime:
        started.append(Runtime(tmp_path, venue, example, **extra))
        return started[-1]

    yield make
    for runtime in started:
        runtime.wal.close()
        runtime.adapter.close()


@pytest.mark.parametrize(("venue", "reply"), _cases("order"))
def test_order_reply(start: Any, venue: str, reply: dict[str, Any]) -> None:
    runtime, expected = start(venue), reply["expected"]
    runtime.reply = reply
    result = runtime.session.place_order(runtime.order)
    if expected["outcome"] == "refused":
        assert result == OrderResult(False)
        assert len(runtime.adapter.registry) == 0
        return
    fills = tuple(Fill(f["fillId"], f["size"], f["price"]) for f in expected["fills"])
    assert result == OrderResult(True, expected["venueOrderId"], fills)
    # An accepted order can always be cancelled.
    cancel = runtime.adapter.sign_cancel(result.venue_order_id)
    assert expected["venueOrderId"] in cancel.path + str(cancel.body)


def test_limitless_rounding_does_not_hide_a_fill_at_the_limit_price(start: Any) -> None:
    runtime = start("limitless")
    runtime.reply = _reply("limitless", "order accepted, filled")
    # 3.333333 shares at 0.55 cost 1833333.15 units, and a venue can only report whole units.
    runtime.reply["body"]["execution"]["totalsRaw"].update(contractsGross="3333333", usdGross="1833334")
    runtime.reply["body"]["makerMatches"] = []
    fill, = runtime.session.place_order(runtime.order).fills
    assert (fill.size, fill.price) == (3.333333, 0.55)


def _limitless_fill(start: Any, side: str, shares: int, cash: int, prices: list[Any]) -> tuple[Runtime, VenueResponse]:
    """Sign the example buy (10 at 0.55) or sell (8 at 0.25), and fill it split evenly over the matches."""
    runtime, reply = start("limitless", side), _reply("limitless", "order accepted, filled")
    order, execution = reply["body"]["order"], reply["body"]["execution"]
    if side == "sell":
        order.update(side=1, price=0.25, makerAmount=8000000, takerAmount=2000000)
        del order["signature"]  # The shared reply holds the buy signature.
    execution["clientOrderId"] = runtime.order.id
    execution["totalsRaw"].update(contractsGross=str(shares), contractsNet=str(shares), usdGross=str(cash), usdNet=str(cash))
    reply["body"]["makerMatches"] = [
        {"id": f"match-{i}", "matchedSize": str(shares // len(prices)), **({} if price is None else {"fillPrice": price})}
        for i, price in enumerate(prices)
    ]
    runtime.reply = reply
    return runtime, reply


@pytest.mark.parametrize(("side", "shares", "cash", "prices", "price"), [
    ("buy", 10000000, 5500000, ["0.55"], 0.55),
    ("buy", 10000000, 5500000, [None], 0.55),
    ("buy", 10000000, 5400000, ["0.53", "0.55"], 0.54),
    ("buy", 4000000, 2200000, ["0.55"], 0.55),  # A partial fill.
    ("buy", 50, 27, ["0.54"], 0.54),
    ("buy", 50, 28, ["0.5499"], 0.5499),  # The cash rounds up past the limit, but the match price does not.
    ("buy", 100, 54, ["0.54", None], 0.54),
    ("buy", 10, 5, [None], 0.5),  # Unpriced price improvement must not be overwritten by the limit.
    ("buy", 10, 4, [None, None], 0.4),
    ("buy", 3333333, 1833334, ["0.55"], 0.55),
    ("buy", 3333334, 1833334, ["0.55", "0.55"], 0.55),
    ("sell", 8000000, 2000000, ["0.25"], 0.25),
    ("sell", 8000000, 2000000, [None], 0.25),
    ("sell", 10, 3, [None], 0.3),  # Unpriced sell price improvement stays intact.
    ("sell", 4000000, 1000000, ["0.25", "0.25"], 0.25),  # A partial fill.
    ("sell", 3333333, 833333, ["0.25"], 0.25),
    ("sell", 3333333, 833333, [None], 0.25),
])
def test_limitless_accepts_exact_and_rounded_match_costs(start: Any, side: str, shares: int, cash: int, prices: list[Any], price: float) -> None:
    runtime, _ = _limitless_fill(start, side, shares, cash, prices)
    fill, = runtime.session.place_order(runtime.order).fills
    assert (fill.size, fill.price) == (shares / 10**6, price)


@pytest.mark.parametrize(("side", "shares", "cash", "prices"), [
    # One cash unit beyond an exact cost is not rounding.
    ("buy", 10000000, 5500001, ["0.55"]),
    ("buy", 10000000, 5500001, [None]),
    ("buy", 10000000, 5500001, ["0.55", "0.55"]),
    ("buy", 10000000, 5500001, [None, None]),
    ("buy", 10000000, 5400001, ["0.54"]),  # Also below the limit price.
    ("sell", 8000000, 1999999, ["0.25"]),
    ("sell", 8000000, 1999999, [None]),
    ("sell", 8000000, 1999999, ["0.25", "0.25"]),
    ("sell", 8000000, 1999999, [None, None]),
    ("sell", 8000000, 2399999, ["0.3"]),
    # An inexact cost can round by less than one unit, never more.
    ("buy", 3333333, 1833335, ["0.55"]),
    ("sell", 3333333, 833332, ["0.25"]),
    ("sell", 1, 0, ["0.25"]),
])
def test_limitless_refuses_cash_beyond_the_match_costs(start: Any, side: str, shares: int, cash: int, prices: list[Any]) -> None:
    runtime, _ = _limitless_fill(start, side, shares, cash, prices)
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)
    assert [r.id for r in runtime.session.recover_pending()] == [runtime.order.id]


@pytest.mark.parametrize(("side", "shares", "cash"), [("buy", 10000000, 5500001), ("sell", 8000000, 1999999)])
def test_limitless_signed_limit_applies_without_an_echoed_price(start: Any, side: str, shares: int, cash: int) -> None:
    runtime, reply = _limitless_fill(start, side, shares, cash, [None])
    del reply["body"]["order"]["price"]
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)


@pytest.mark.parametrize(("side", "limit", "shares", "cash", "accepted"), [
    ("buy", 0.5, 1000001, 500001, True), ("buy", 0.5, 1000001, 500002, False), ("buy", 0.5, 1000000, 500001, False),
    ("sell", 0.25, 3333333, 833333, True), ("sell", 0.25, 3333333, 833332, False),
])
@pytest.mark.parametrize("prices", [[], [None]], ids=["no matches", "match without a price"])
def test_limitless_rounds_to_the_signed_limit_without_an_echoed_price(start: Any, side: str, limit: float, shares: int, cash: int, accepted: bool, prices: list[Any]) -> None:
    runtime, reply = _limitless_fill(start, side, shares, cash, prices)
    runtime.order = replace(runtime.order, price=limit)
    for echo in ("price", "signature"):  # The shared signature is for the example's own price.
        reply["body"]["order"].pop(echo, None)
    if accepted:
        fill, = runtime.session.place_order(runtime.order).fills
        assert (fill.size, fill.price) == (shares / 10**6, limit)
        return
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)


# The first match states a price and the second does not, so only the signed limit bounds the second.
@pytest.mark.parametrize("echoed", [True, False], ids=["echoed price", "no echoed price"])
@pytest.mark.parametrize(("side", "shares", "cash", "prices", "accepted"), [
    ("buy", 10000000, 5450000, ["0.54", None], True),
    ("buy", 10000000, 5450001, ["0.54", None], False),
    ("buy", 10000000, 5450001, [None, "0.54"], False),
    ("buy", 10000000, 2699999, ["0.54", None], False),  # Less than the priced match alone.
    ("sell", 8000000, 2200000, ["0.3", None], True),
    ("sell", 8000000, 2199999, ["0.3", None], False),
    ("sell", 8000000, 5200001, ["0.3", None], False),  # The other match would sell above 1.
    # The average meets the signed limit, but one match is beyond it.
    ("buy", 10000000, 5500000, ["0.54", "0.56"], False),
    ("buy", 10000000, 5400000, ["0.56", None], False),
    ("buy", 10000000, 5400000, ["0.53", "0.55"], True),
    ("sell", 8000000, 2000000, ["0.26", "0.24"], False),
    ("sell", 8000000, 2200000, ["0.24", None], False),
    ("sell", 8000000, 2200000, ["0.3", "0.25"], True),
])
def test_limitless_checks_each_match_against_the_signed_limit(start: Any, side: str, shares: int, cash: int, prices: list[Any], accepted: bool, echoed: bool) -> None:
    runtime, reply = _limitless_fill(start, side, shares, cash, prices)
    if not echoed:
        del reply["body"]["order"]["price"]
    if accepted:
        fill, = runtime.session.place_order(runtime.order).fills
        assert (fill.size, fill.price) == (shares / 10**6, cash / shares)
        return
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)
    assert [r.id for r in runtime.session.recover_pending()] == [runtime.order.id]


@pytest.mark.parametrize(("ids", "accepted"), [
    (["a", "b"], True), ([7, 8], True), ([None, None], True),  # The ID is optional.
    (["a", "a"], False), ([7, 7], False), ([7, "7"], False),
    *((["a", bad], False) for bad in ("", 0, -1, 1.5, True, 2**53, [], {})),
])
def test_limitless_refuses_duplicate_match_ids(start: Any, ids: list[Any], accepted: bool) -> None:
    runtime, reply = _limitless_fill(start, "buy", 10000000, 5500000, ["0.55", "0.55"])
    for match, match_id in zip(reply["body"]["makerMatches"], ids):
        match["id"] = match_id
    if accepted:
        assert len(runtime.session.place_order(runtime.order).fills) == 1
        return
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)


@pytest.mark.parametrize(("cash", "repeated", "accepted"), [(5400000, False, True), (5400001, False, False), (5400000, True, False)])
def test_limitless_reads_matches_inside_the_order(start: Any, cash: int, repeated: bool, accepted: bool) -> None:
    runtime, reply = _limitless_fill(start, "buy", 10000000, cash, ["0.54"])
    body = reply["body"]
    # Like the TypeScript reader, refuse a reply that lists its matches in two places.
    body["order"]["makerMatches"] = body["makerMatches"] if repeated else body.pop("makerMatches")
    if accepted:
        fill, = runtime.session.place_order(runtime.order).fills
        assert (fill.size, fill.price) == (10, 0.54)
        return
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)


def _match_case(
    start: Any, side: str, state: str, cash: str, matches: list[list[Any]], copies: int = 1,
    echoed: bool = True, ids: dict[str, str] | None = None,
) -> Runtime:
    listed = matches * copies
    filled = state == "MATCHED"
    shares = sum(int(size) for size, _ in listed) if filled else 0
    runtime, reply = _limitless_fill(start, side, shares, int(cash), [])
    if not echoed:
        del reply["body"]["order"]["price"]
    execution = {**(ids or {}), "matched": filled, "settlementStatus": state, "totalsRaw": {"contractsGross": str(shares), "usdGross": cash}}
    reply["body"].update(execution=execution, makerMatches=[
        {"id": f"match-{i}", "matchedSize": size, **({} if price is None else {"fillPrice": price})}
        for i, (size, price) in enumerate(listed)
    ])
    return runtime


@pytest.mark.parametrize("case", REPLIES["limitless"]["matchCases"], ids=lambda case: case["name"])
def test_limitless_match_cases_shared_with_typescript(start: Any, case: dict[str, Any]) -> None:
    runtime = _match_case(start, case["side"], case["state"], case["cash"], case["matches"], case.get("copies", 1), case.get("echoedPrice", True), case.get("ids"))
    if case["outcome"] == "unknown":
        with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
            runtime.session.place_order(runtime.order)
        # The order can be live, so it stays pending and keeps no venue ID from the refused reply.
        assert [r.id for r in runtime.session.recover_pending()] == [runtime.order.id]
        assert runtime.adapter.registry.get(runtime.order.id).venue_order_id is None
        return
    result = runtime.session.place_order(runtime.order)
    assert result.accepted is (case["outcome"] == "accepted")
    assert [[fill.size, fill.price] for fill in result.fills] == ([case["fill"]] if "fill" in case else [])
    if "fillId" in case:
        assert [fill.fill_id for fill in result.fills] == [case["fillId"]]


@pytest.mark.parametrize("state", ["UNMATCHED", "DELAYED", "CANCELED", "RETRYING"])
@pytest.mark.parametrize("matches", [{}, "x", 1, False], ids=repr)
def test_limitless_unfilled_order_with_malformed_matches_stays_unknown(start: Any, state: str, matches: Any) -> None:
    runtime = _match_case(start, "buy", state, "0", [])
    runtime.reply["body"]["makerMatches"] = matches
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)


@pytest.mark.parametrize("wrapper", ["order", "data"])
@pytest.mark.parametrize("state", ["UNMATCHED", "DELAYED", "CANCELED"])
def test_limitless_unfilled_order_with_nested_matches_stays_unknown(start: Any, state: str, wrapper: str) -> None:
    runtime = _match_case(start, "buy", state, "0", [])
    body = runtime.reply["body"]
    del body["makerMatches"]
    body.setdefault(wrapper, {})["makerMatches"] = [{"matchedSize": "1", "fillPrice": "0.54"}]
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)


@pytest.mark.parametrize("fields", [{"success": True}, {"status": "open"}], ids=["success", "open"])
@pytest.mark.parametrize(("matches", "accepted"), [([], True), ([{"matchedSize": "1", "fillPrice": "0.54"}], False)])
def test_limitless_matches_without_an_execution_stay_unknown(start: Any, fields: dict[str, Any], matches: list[Any], accepted: bool) -> None:
    runtime = _match_case(start, "buy", "UNMATCHED", "0", [])
    body = runtime.reply["body"]
    del body["execution"], body["order"]["marketId"]
    body.update(fields, makerMatches=matches)
    if accepted:
        assert runtime.session.place_order(runtime.order).accepted is True
        return
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)


def test_limitless_contradictory_reply_does_not_settle_a_later_order(start: Any) -> None:
    runtime = _match_case(start, "buy", "UNMATCHED", "0", [["5000000", "0.54"]])
    bad, registry = runtime.reply, runtime.adapter.registry
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)
    # The clear answer for the same order still binds it, and a repeat of the bad reply changes nothing.
    clear = copy.deepcopy(bad)
    clear["body"]["makerMatches"] = []
    order_id = clear["body"]["order"]["id"]
    response = VenueResponse(200, json.dumps(clear["body"]).encode())
    assert runtime.adapter.parse_order(response, expected_client_order_id=runtime.order.id) == OrderResult(True, order_id)
    with pytest.raises(ValueError):
        runtime.adapter.parse_order(VenueResponse(200, json.dumps(bad["body"]).encode()), expected_client_order_id=runtime.order.id)
    assert registry.get(runtime.order.id).venue_order_id == order_id


@pytest.mark.parametrize("matches", [
    {}, "x", [None], [[]], [{}], [{"fillPrice": "0.55"}],
    [{"matchedSize": "9999999", "fillPrice": "0.55"}],  # The matches do not add up to the filled shares.
    *([{"matchedSize": size, "fillPrice": "0.55"}] for size in ("", "-1", "1e7", "9" * 90, 1.5, True, [])),
    [{"matchedSize": "0", "fillPrice": "0.55"}, {"matchedSize": "10000000", "fillPrice": "0.55"}],
    *([{"matchedSize": "10000000", "fillPrice": price}] for price in ("", "0", "-0.55", "1.01", "NaN", 1e300, 1e-300, True, [])),
])
def test_limitless_malformed_matches_stay_unknown(start: Any, matches: Any) -> None:
    runtime, reply = _limitless_fill(start, "buy", 10000000, 5500000, ["0.55"])
    reply["body"]["makerMatches"] = matches
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)


LIMITLESS_OTHER_MARKET = {
    "nested slug": lambda body: body["order"]["market"].update(slug="other-market"),
    "top-level slug": lambda body: body.update(market={"slug": "other-market"}),
    "marketSlug": lambda body: body["order"].update(marketSlug="other-market"),
    "text marketId": lambda body: body["order"].update(marketId="other-market"),
    "blank slug": lambda body: body["order"]["market"].update(slug=""),
    "slug is not text": lambda body: body["order"]["market"].update(slug=7348),
    "no execution": lambda body: (body["order"]["market"].update(slug="other-market"), body["order"].pop("marketId"), body.pop("execution"), body.update(success=True)),
}


@pytest.mark.parametrize("name", ["order accepted, resting", "order accepted, filled"])
@pytest.mark.parametrize("change", LIMITLESS_OTHER_MARKET.values(), ids=LIMITLESS_OTHER_MARKET)
def test_limitless_refuses_a_reply_for_another_market(start: Any, name: str, change: Any) -> None:
    runtime = start("limitless")
    runtime.reply = _reply("limitless", name)
    change(runtime.reply["body"])
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)
    assert runtime.adapter.registry.get(runtime.order.id).venue_order_id is None


@pytest.mark.parametrize("market", [None, {}, {"slug": None}, {"slug": "btc-above-100k"}])
def test_limitless_market_slug_is_optional(start: Any, market: Any) -> None:
    runtime = start("limitless")
    runtime.reply = _reply("limitless", "order accepted, filled")
    runtime.reply["body"]["order"]["market"] = market
    assert len(runtime.session.place_order(runtime.order).fills) == 1


@pytest.mark.parametrize("venue", ["opinion", "predictfun"])
def test_limitless_checks_do_not_apply_to_other_venues(start: Any, venue: str) -> None:
    runtime = start(venue)
    runtime.reply = _reply(venue, "order accepted")
    runtime.reply["body"].update(market={"slug": "other-market"}, makerMatches=[{"matchedSize": "1", "fillPrice": "0.99"}])
    assert runtime.session.place_order(runtime.order) == OrderResult(True, runtime.reply["expected"]["venueOrderId"])


@pytest.mark.parametrize("name", ["order accepted, resting", "order accepted, filled"])  # Both spellings.
@pytest.mark.parametrize("price", ["0.60000002400000096", "0.6", "0.599999500001", "0.600000499999", None])
def test_opinion_accepts_the_signed_price(start: Any, name: str, price: str | None) -> None:
    runtime = start("opinion")
    runtime.reply = _reply("opinion", name)
    data, = runtime.reply["body"]["result"].values()
    data["price"] = price
    if price is None:
        del data["price"]
    assert runtime.session.place_order(runtime.order).accepted is True


@pytest.mark.parametrize("name", ["order accepted, resting", "order accepted, filled"])
@pytest.mark.parametrize("price", [
    "0.55", "0.5999995", "0.6000005", "0.600001", "", "0", "0.0000001", "0.9999999", "1", "-0.6", "6e-1", "NaN", True, [], {},
])
def test_opinion_refuses_to_bind_another_price(start: Any, name: str, price: Any) -> None:
    runtime = start("opinion")
    runtime.reply = _reply("opinion", name)
    data, = runtime.reply["body"]["result"].values()
    data["price"] = price
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)
    assert runtime.adapter.registry.get(runtime.order.id).venue_order_id is None


def test_opinion_published_reply_does_not_bind_a_cheaper_order(start: Any) -> None:
    runtime = start("opinion", "buy")  # Signed at 0.55. The published reply is for 0.60.
    runtime.reply = _reply("opinion", "order accepted, resting")
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)
    assert runtime.adapter.registry.get(runtime.order.id).venue_order_id is None


def test_opinion_finished_order_releases_registry_binding(start: Any) -> None:
    runtime = start("opinion", max_pending_orders=2)
    finished = _reply("opinion", "order accepted, filled")
    for idx in range(5):
        order = replace(runtime.order, id=f"opinion-finished-{idx}")
        reply = copy.deepcopy(finished)
        reply["body"]["result"]["orderData"]["transNo"] = f"trans-finished-{idx}"
        runtime.reply = reply
        result = runtime.session.place_order(order)
        assert result == OrderResult(True, f"trans-finished-{idx}", ())
        # Finished Opinion orders release their registry slot immediately so capacity never exhausts.
        assert len(runtime.adapter.registry) == 0
        runtime.session.record_fill(order.id, Fill(f"fill-{idx}", order.size, order.price))
        runtime.session.reconcile_order(order.id, order.size)
        assert len(runtime.adapter.registry) == 0


def test_reconcile_order_releases_resting_ctf_registry_binding(start: Any) -> None:
    runtime = start("opinion", max_pending_orders=2)
    resting = _reply("opinion", "order accepted, resting")
    for idx in range(4):
        order = replace(runtime.order, id=f"opinion-resting-{idx}")
        reply = copy.deepcopy(resting)
        reply["body"]["result"]["order_data"]["trans_no"] = f"trans-resting-{idx}"
        runtime.reply = reply
        result = runtime.session.place_order(order)
        assert result == OrderResult(True, f"trans-resting-{idx}", ())
        assert len(runtime.adapter.registry) == 1
        runtime.session.record_fill(order.id, Fill(f"fill-{idx}", order.size, order.price))
        runtime.session.reconcile_order(order.id, order.size)
        assert len(runtime.adapter.registry) == 0


@pytest.mark.parametrize(("shares", "cash", "prices", "expected_size", "expected_price"), [
    (10000000, 5400000, ["0.54"], 10.0, 0.54),
    (1234567, 666666, ["0.54"], 1.234567, 0.54),
], ids=["exact-ten", "fractional-shares"])
def test_limitless_fill_math_immune_to_caller_decimal_precision(
    start: Any, shares: int, cash: int, prices: list[Any], expected_size: float, expected_price: float,
) -> None:
    with decimal.localcontext() as ctx:
        ctx.prec = 1
        runtime, _ = _limitless_fill(start, "buy", shares, cash, prices)
        fill, = runtime.session.place_order(runtime.order).fills
        assert (fill.size, fill.price) == (expected_size, expected_price)


def test_opinion_price_math_immune_to_caller_decimal_precision(start: Any) -> None:
    with decimal.localcontext() as ctx:
        ctx.prec = 1
        op = start("opinion", "buy")
        op.reply = _reply("opinion", "order accepted, resting")
        op.reply["body"]["result"]["order_data"]["price"] = "0.55000002400000096"
        assert op.session.place_order(op.order).accepted is True


def _cancel_template(venue: str) -> dict[str, Any]:
    return _reply(venue, "cancel removed off-chain" if venue == "predictfun" else "cancel done")


@pytest.mark.parametrize(("venue", "reply"), _cases("cancel"))
def test_cancel_reply(start: Any, venue: str, reply: dict[str, Any]) -> None:
    extra = {"require_onchain_cancel": True} if venue == "predictfun" else {}
    runtime, outcome = start(venue, **extra), reply["expected"]["outcome"]
    runtime.accept(reply["venueOrderId"])
    runtime.reply = reply
    if outcome == "unknown":
        with pytest.raises(DirectSessionError, match="Cancellation outcome unknown"):
            runtime.session.cancel_order(reply["venueOrderId"])
        return
    canceled = outcome == "canceled"
    assert runtime.session.cancel_order(reply["venueOrderId"]) is canceled
    if not canceled:
        # A refused cancel leaves the order open, so the user can cancel it again.
        done = _cancel_template(venue)
        done = json.loads(json.dumps(done).replace(done["venueOrderId"], reply["venueOrderId"]))
        if venue == "predictfun":
            done["body"].update(ONCHAIN_PROOFS[0])
        runtime.reply = done
        assert runtime.session.cancel_order(reply["venueOrderId"]) is True


@pytest.mark.parametrize("reply", [r for v, r in (c.values for c in _cases("cancel")) if v == "predictfun"], ids=lambda r: r["name"])
def test_predictfun_book_removal_is_a_cancel_by_default(start: Any, reply: dict[str, Any]) -> None:
    runtime = start("predictfun")
    removed = reply["body"].get("removed") == [reply["venueOrderId"]]
    runtime.accept(reply["venueOrderId"])
    runtime.reply = reply
    assert runtime.session.cancel_order(reply["venueOrderId"]) is removed
    assert runtime.adapter.registry.pending_cancels == {}
    assert (runtime.adapter.registry.get(runtime.order.id) is None) is removed


ONCHAIN_PROOFS = [{"onChainCanceled": True}, {"txHash": "0x" + "ef" * 32, "settlementStatus": "canceled"}]


def test_predictfun_can_require_an_onchain_cancel(start: Any) -> None:
    runtime, done = start("predictfun", require_onchain_cancel=True), _reply("predictfun", "cancel removed off-chain")
    order_id, registry = done["venueOrderId"], runtime.adapter.registry
    runtime.accept(order_id)
    runtime.reply = done
    with pytest.raises(DirectSessionError, match="Cancellation outcome unknown"):
        runtime.session.cancel_order(order_id)
    assert registry.pending_cancels == {order_id: 1}
    assert registry.get(runtime.order.id).venue_order_id == order_id
    assert [r.id for r in runtime.session.recover_pending()] == [runtime.order.id]
    # The venue's answer names the order, so a confirmed reply settles it later.
    confirmed = VenueResponse(200, json.dumps({**done["body"], **ONCHAIN_PROOFS[0]}).encode())
    assert runtime.adapter.parse_cancel(confirmed, expected_order_id=order_id) is True
    assert registry.pending_cancels == {} and len(registry) == 0


@pytest.mark.parametrize("proof", ONCHAIN_PROOFS, ids=["flag", "transaction"])
def test_predictfun_onchain_proof_settles_the_cancel(start: Any, proof: dict[str, Any]) -> None:
    runtime, done = start("predictfun", require_onchain_cancel=True), _reply("predictfun", "cancel removed off-chain")
    runtime.accept(done["venueOrderId"])
    runtime.reply = {**done, "body": {**done["body"], **proof}}
    assert runtime.session.cancel_order(done["venueOrderId"]) is True
    assert runtime.adapter.registry.pending_cancels == {} and len(runtime.adapter.registry) == 0


@pytest.mark.parametrize("proof", ONCHAIN_PROOFS, ids=["flag", "transaction"])
def test_predictfun_strict_cancel_parse_works_after_restart(start: Any, proof: dict[str, Any]) -> None:
    done = _reply("predictfun", "cancel removed off-chain")
    order_id = done["venueOrderId"]
    runtime = start("predictfun", require_onchain_cancel=True)
    runtime.accept(order_id)
    runtime.adapter.registry.clear()  # Simulate process restart: only the WAL journal survives.
    runtime.adapter.sign_cancel("another-order")
    # Off-chain-only removal must still stay unknown after restart.
    runtime.reply = done
    with pytest.raises(DirectSessionError, match="Cancellation outcome unknown"):
        runtime.session.cancel_order(order_id)
    assert runtime.adapter.registry.pending_cancels == {"another-order": 1, order_id: 1}
    # On-chain confirmation settles cleanly using the persisted journal entry even without an in-memory binding.
    confirmed = VenueResponse(200, json.dumps({**done["body"], **proof}).encode())
    assert runtime.adapter.parse_cancel(confirmed, expected_order_id=order_id) is True
    assert runtime.adapter.registry.pending_cancels == {"another-order": 1}


@pytest.mark.parametrize("proof", ONCHAIN_PROOFS, ids=["flag", "transaction"])
def test_predictfun_strict_cancel_session_works_after_restart(start: Any, proof: dict[str, Any]) -> None:
    done = _reply("predictfun", "cancel removed off-chain")
    order_id = done["venueOrderId"]
    runtime = start("predictfun", require_onchain_cancel=True)
    runtime.accept(order_id)
    runtime.adapter.registry.clear()  # Simulate process restart: only the WAL journal survives.
    runtime.adapter.sign_cancel("another-order")
    runtime.reply = {**done, "body": {**done["body"], **proof}}
    assert runtime.session.cancel_order(order_id) is True
    assert runtime.adapter.registry.pending_cancels == {"another-order": 1}


def test_predictfun_strict_reconcile_clears_pending_cancels_at_capacity(start: Any) -> None:
    runtime = start("predictfun", require_onchain_cancel=True, max_pending_orders=1)
    registry = runtime.adapter.registry
    removed = _reply("predictfun", "cancel removed off-chain")
    oid1, oid2, oid3, oid4 = removed["venueOrderId"], "987654321", "555555555", "666666666"

    def place_dynamic(client_id: str, venue_id: str) -> None:
        order = replace(runtime.order, id=client_id)
        accepted = _reply("predictfun", "order accepted")

        def send(*_: Any) -> VenueResponse:
            binding = registry.get(client_id)
            assert binding is not None and binding.digest is not None
            body = copy.deepcopy(accepted["body"])
            body["data"]["orderId"] = venue_id
            body["data"]["orderHash"] = binding.digest
            return VenueResponse(200, json.dumps(body).encode())

        runtime.session._transport = type("T", (), {"send": staticmethod(send), "close": staticmethod(lambda: None)})()
        try:
            assert runtime.session.place_order(order) == OrderResult(True, venue_id)
        finally:
            runtime.session._transport = runtime

    # Strict off-chain removed reply leaves oid1 in _pending_cancels at max_pending_orders=1.
    place_dynamic("pf-strict-1", oid1)
    runtime.reply = removed
    with pytest.raises(DirectSessionError, match="Cancellation outcome unknown"):
        runtime.session.cancel_order(oid1)
    assert len(registry) == 1 and registry.pending_cancels == {oid1: 1}
    with pytest.raises(RuntimeError, match="Too many pending cancellations"):
        runtime.adapter.sign_cancel(oid2)

    # Reconciling clears both the order binding and its pending cancel entry, unblocking the next cancel.
    runtime.session.reconcile_order("pf-strict-1", 0)
    assert len(registry) == 0 and registry.pending_cancels == {}

    place_dynamic("pf-strict-2", oid2)
    runtime.reply = {**removed, "body": {"success": True, "removed": [oid2], "noop": [], **ONCHAIN_PROOFS[0]}}
    assert runtime.session.cancel_order(oid2) is True
    assert len(registry) == 0 and registry.pending_cancels == {}

    # Post-restart variant: registry binding is gone, only _pending_cancels holds oid3 at capacity.
    place_dynamic("pf-strict-3", oid3)
    registry.clear()
    runtime.reply = {**removed, "body": {"success": True, "removed": [oid3], "noop": []}}
    with pytest.raises(DirectSessionError, match="Cancellation outcome unknown"):
        runtime.session.cancel_order(oid3)
    assert len(registry) == 0 and registry.pending_cancels == {oid3: 1}
    runtime.session.reconcile_order("pf-strict-3", 0)
    assert registry.pending_cancels == {}

    place_dynamic("pf-strict-4", oid4)
    runtime.reply = {**removed, "body": {"success": True, "removed": [oid4], "noop": [], **ONCHAIN_PROOFS[1]}}
    assert runtime.session.cancel_order(oid4) is True
    assert len(registry) == 0 and registry.pending_cancels == {}


def test_shared_adapter_repeated_reconcile_preserves_other_lease_binding(tmp_path: Path, start: Any) -> None:
    runtime_a = start("predictfun")
    adapter, registry = runtime_a.adapter, runtime_a.adapter.registry
    now = runtime_a.session._now()
    shared_order = replace(runtime_a.order, id="shared-client-id")
    lease_b = ActiveLease(
        "22222222-2222-4222-8222-222222222222",
        runtime_a.session._lease.lease_tag + 1,
        "predictfun",
        "acct-b",
        now + 60_000,
        1_000,
    )
    wal_b = DirectWal(tmp_path / "orders-b")
    try:
        # Lease A places and closes order X on the shared adapter.
        accepted_tpl = _reply("predictfun", "order accepted")

        def send_a(*_: Any) -> VenueResponse:
            binding = registry.get(shared_order.id)
            assert binding is not None and binding.digest is not None
            body = copy.deepcopy(accepted_tpl["body"])
            body["data"]["orderId"] = "venue-order-a"
            body["data"]["orderHash"] = binding.digest
            return VenueResponse(200, json.dumps(body).encode())

        runtime_a.session._transport = type("T", (), {"send": staticmethod(send_a), "close": staticmethod(lambda: None)})()
        assert runtime_a.session.place_order(shared_order) == OrderResult(True, "venue-order-a")
        runtime_a.session.reconcile_order(shared_order.id, 0)
        assert registry.get(shared_order.id) is None

        # Lease B shares the same adapter and signs a new order with the same client_order_id.
        # While Lease B's submission is in flight (binding has venue_order_id=None), Lease A reconciles again.
        reconciled_during_flight = False
        b_reply_override: dict[str, Any] = {}

        def send_b(*_: Any) -> VenueResponse:
            nonlocal reconciled_during_flight
            if b_reply_override:
                return VenueResponse(200, json.dumps(b_reply_override).encode())
            binding_b = registry.get(shared_order.id)
            assert binding_b is not None and binding_b.venue_order_id is None and binding_b.digest is not None
            runtime_a.session.reconcile_order(shared_order.id, 0)
            reconciled_during_flight = True
            # Lease B's binding MUST survive Lease A's repeated reconciliation.
            assert registry.get(shared_order.id) == binding_b
            body = copy.deepcopy(accepted_tpl["body"])
            body["data"]["orderId"] = "venue-order-b"
            body["data"]["orderHash"] = binding_b.digest
            return VenueResponse(200, json.dumps(body).encode())

        session_b = DirectSession(
            lease=lease_b, wal=wal_b, market_specs=runtime_a, adapter=adapter,
            transport=type("T", (), {"send": staticmethod(send_b), "close": staticmethod(lambda: None)})(),
            drop_copies=DropCopyBatcher(transport=lambda *_: {}, max_retries=0), now_ms=lambda: now,
        )
        assert session_b.place_order(shared_order) == OrderResult(True, "venue-order-b")
        assert reconciled_during_flight is True
        binding_b_acked = registry.get(shared_order.id)
        assert binding_b_acked is not None and binding_b_acked.venue_order_id == "venue-order-b"

        # Repeated reconciliation from Lease A after Lease B is acked also leaves Lease B untouched.
        runtime_a.session.reconcile_order(shared_order.id, 0)
        assert registry.get(shared_order.id) == binding_b_acked

        # Lease B can still cancel its own live order cleanly.
        b_reply_override.update(success=True, removed=["venue-order-b"], noop=[])
        assert session_b.cancel_order("venue-order-b") is True
        assert registry.get(shared_order.id) is None and registry.pending_cancels == {}
    finally:
        wal_b.close()


@pytest.mark.parametrize("name", ["cancel refused, order already gone", "cancel refused, removal still locked"])
def test_predictfun_refusal_needs_no_onchain_proof(start: Any, name: str) -> None:
    runtime, reply = start("predictfun", require_onchain_cancel=True), _reply("predictfun", name)
    runtime.accept(reply["venueOrderId"])
    runtime.reply = reply
    assert runtime.session.cancel_order(reply["venueOrderId"]) is False
    assert runtime.adapter.registry.pending_cancels == {} and len(runtime.adapter.registry) == 1


@pytest.mark.parametrize("bad", [None, 0, 1, "true"])
def test_predictfun_onchain_option_must_be_a_bool(start: Any, bad: Any) -> None:
    with pytest.raises(ValueError):
        start("predictfun", require_onchain_cancel=bad)


@pytest.mark.parametrize("venue", REPLIES)
def test_cancel_works_after_a_restart_and_beside_an_unknown_cancel(start: Any, venue: str) -> None:
    done = _cancel_template(venue)
    runtime = start(venue)
    runtime.accept(done["venueOrderId"])
    runtime.adapter.registry.clear()  # A new process has an empty registry. Only the journal survives.
    runtime.adapter.sign_cancel("another-order")  # Its reply never came, so it stays pending.
    runtime.reply = done
    assert runtime.session.cancel_order(done["venueOrderId"]) is True


def _changed(venue: str, name: str, *path: str, value: Any = None, status: int | None = None) -> dict[str, Any]:
    """Change one field of a real reply, or remove it when `value` is None."""
    reply = _reply(venue, name)
    reply["status"] = status or reply["status"]
    if path:
        box = reply["body"]
        for key in path[:-1]:
            box = box[key]
        if value is None:
            del box[path[-1]]
        else:
            box[path[-1]] = value
    return reply


OTHER_HASH = "0x" + "12" * 32
UNKNOWN_ORDERS = {
    "limitless": {
        "missing id": _changed("limitless", "order accepted", "order", "id"),
        "another salt": _changed("limitless", "order accepted", "order", "salt", value="1"),
        "another client id": _changed("limitless", "order accepted", "execution", "clientOrderId", value="other"),
        "failed settlement": _changed("limitless", "order accepted, filled", "execution", "settlementStatus", value="FAILED"),
        "resting with a fill": _changed("limitless", "order accepted, filled", "execution", "settlementStatus", value="UNMATCHED"),
        "matched flag disagrees": _changed("limitless", "order accepted, filled", "execution", "matched", value=False),
        "client id already used": {"status": 409, "body": {"message": "Conflict", "error": "Conflict", "statusCode": 409}},
    },
    "opinion": {
        "missing id": _changed("opinion", "order accepted", "result", "order_data", "trans_no"),
        "another market": _changed("opinion", "order accepted, filled", "result", "orderData", "topicId", value=814),
        "another side": _changed("opinion", "order accepted", "result", "order_data", "side", value=2),
        "unknown status": _changed("opinion", "order accepted", "result", "order_data", "status", value=9),
        "failed with a fill": _changed("opinion", "order accepted, filled", "result", "orderData", "status", value=5),
        "server error code": _changed("opinion", "order refused", "errno", value=500),
    },
    "predictfun": {
        "missing id": _changed("predictfun", "order accepted", "data", "orderId"),
        "another hash": _changed("predictfun", "order accepted", "data", "orderHash", value=OTHER_HASH),
        "duplicate": _changed("predictfun", "order accepted", "data", "code", value="DUPLICATE"),
        "already sent": _changed("predictfun", "order refused", "error", value="create_order_duplicate_order"),
        "server error": _changed("predictfun", "order refused", "error", value="internal_server_error", status=500),
    },
}
UNKNOWN_CANCELS = {
    "limitless": {
        "another message": _changed("limitless", "cancel done", "message", value="ok"),
        "another order": _changed("limitless", "cancel refused, order being", "orderId", value="other"),
        "unknown reason": _changed("limitless", "cancel refused, order being", "reason", value="UNKNOWN_ERROR"),
    },
    "opinion": {
        "missing result": _changed("opinion", "cancel done", "result", "result"),
        "another order": _changed("opinion", "cancel done", "result", "orderId", value="other"),
        "server error code": _changed("opinion", "cancel done", "errno", value=500),
    },
    "predictfun": {
        "another order": _changed("predictfun", "cancel removed off-chain", "removed", value=["987654321"]),
        "no answer": _changed("predictfun", "cancel removed off-chain", "removed"),
        "two answers": _changed("predictfun", "cancel removed off-chain", "noop", value=["123456789"]),
    },
}


def _unknown(cases: dict[str, dict[str, Any]], accepted: str | Callable[[str], str]) -> list[Any]:
    def pick(venue: str) -> str:
        return accepted(venue) if callable(accepted) else accepted

    everywhere = {
        "timeout": lambda venue: TimeoutError(),
        "5xx": lambda venue: _changed(venue, pick(venue), status=503),
        "not JSON object": lambda venue: {"status": 200, "body": ["<html>"]},
        "error text": lambda venue: _changed(venue, pick(venue), "error", value="failed"),
        "empty refusal": lambda venue: {"status": 400, "body": {}},
    }
    return [
        pytest.param(venue, reply, id=f"{venue}-{name}")
        for venue, own in cases.items()
        for name, reply in {**own, **{n: make(venue) for n, make in everywhere.items()}}.items()
    ]


@pytest.mark.parametrize(("venue", "reply"), _unknown(UNKNOWN_ORDERS, "order accepted"))
def test_unclear_order_reply_stays_unknown(start: Any, venue: str, reply: Any) -> None:
    runtime = start(venue)
    runtime.reply = reply
    with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
        runtime.session.place_order(runtime.order)
    assert [r.id for r in runtime.session.recover_pending()] == [runtime.order.id]


@pytest.mark.parametrize(
    ("venue", "reply"),
    _unknown(UNKNOWN_CANCELS, lambda v: "cancel removed off-chain" if v == "predictfun" else "cancel done"),
)
def test_unclear_cancel_reply_stays_unknown(start: Any, venue: str, reply: Any) -> None:
    runtime = start(venue)
    order_id = _cancel_template(venue)["venueOrderId"]
    runtime.accept(order_id)
    runtime.reply = reply
    with pytest.raises(DirectSessionError, match="Cancellation outcome unknown"):
        runtime.session.cancel_order(order_id)


def test_local_replies_match_the_monorepo_copy() -> None:
    assert sorted(path.name for path in LOCAL_REPLIES.iterdir()) == FILES
    if not REPO_REPLIES.is_dir():
        pytest.skip("no monorepo copy here")
    for name in FILES:
        assert (LOCAL_REPLIES / name).read_bytes() == (REPO_REPLIES / name).read_bytes(), name
