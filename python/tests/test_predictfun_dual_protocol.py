"""Predict.fun orders on both venue protocols, `LEGACY` and `PREDICT`.

Checked on 2026-12-27 against https://dev.predict.fun: migration, order signing, place orders, cancel
orders, fees, approvals and deployed contracts. The struct hash is the one that the venue publishes. The
order hashes, the signature and the calldata come from ethers, so they do not depend on this package.
"""
from __future__ import annotations

import json
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest

from predictefy.direct import (
    ActiveLease,
    DirectOrder,
    DirectSession,
    DirectSessionError,
    DirectWal,
    MarketExecutionSpecPayload,
    MarketSpecError,
    OrderResult,
    VenueResponse,
)
from predictefy.direct import _polymarket_signing as signing
from predictefy.direct import _predictfun_v2 as v2
from predictefy.direct.ctf_venues import (
    PREDICTFUN_CTF_EXCHANGE,
    CtfDirectSigner,
    PredictfunDirectAdapter,
    PredictOrderOptions,
    ctf_order_digest,
)
from predictefy.direct.drop_copy import DropCopyBatcher
from predictefy.direct.wal import Fill, WalRecord, WalState
from predictefy.native_signer import ABI_VERSION, RECORD_LEN, keccak256

KEY = "0x" + "11" * 32
MAKER = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A"
UP = "1812378512746686679668423978180284787385236271953782739633018542397023322112"
DOWN = "1812378512746686679668423978180284787385236271953782739633018542397023322113"
OLD_UP = "52942861133159413416948390056898167822481351386047208865817464542237738901784"
NOW_MS = 1_800_000_000_123
NOW_S = NOW_MS // 1000
ORDER_ID = "56787576552609415"
SLUG = "eth-updown-1h-1798380000"
DOC_ORDER = {
    "salt": "123456789", "maker": "0x1111111111111111111111111111111111111111", "positionId": "1000000000000000000",
    "makerAmount": "4000000000000000000", "takerAmount": "10000000000000000000", "side": 0, "expiration": 1800000000,
    "builder": "0x" + "00" * 32,
}
# The venue's own example rate: a bid holds at most 1.98% of its spend as its fee.
FEE = {"collateral": "4000000000000000000", "makerFee": "0", "takerFee": "48000000000000000", "maxFee": "79200000000000000",
       "requiredCollateral": "4079200000000000000", "makerFeeBps": 0, "takerFeeBps": 200}


def _fee_reply(path: str) -> dict[str, Any]:
    query = {name: values[0] for name, values in parse_qs(urlsplit(path).query).items()}
    collateral = int(query["price"]) * int(query["shares"]) // 10**18
    fee = collateral * 198 // 10_000 if query["side"] == "BID" else 0
    taker = collateral * 120 // 10_000 if query["side"] == "BID" else 0
    required = collateral + fee if fee else 0
    return {
        "success": True,
        "data": {**FEE, "collateral": str(collateral), "takerFee": str(taker), "maxFee": str(fee), "requiredCollateral": str(required)},
    }


class Venue:
    """A Predict.fun API in memory. Tests change `protocol` to migrate the market."""

    def __init__(self, protocol: Any = "PREDICT") -> None:
        self.protocol, self.requests = protocol, []  # type: ignore[var-annotated]
        self.market: dict[str, Any] = {
            "id": 5573184, "categorySlug": SLUG, "decimalPrecision": 2, "tradingStatus": "OPEN",
            "outcomes": [{"name": "Up", "indexSet": 1, "onChainId": UP, "positionId": UP},
                         {"name": "Down", "indexSet": 2, "onChainId": DOWN, "positionId": DOWN}],
        }
        self.category: dict[str, Any] = {"slug": SLUG}
        self.replies: dict[str, tuple[int, Any]] = {}
        self.on_post: Any = None

    def send(self, origin: str, request: Any) -> VenueResponse:
        assert origin == "https://api.predict.fun"
        self.requests.append(request)
        path = urlsplit(request.path).path
        if path in self.replies:
            status, body = self.replies[path]
        elif path == "/v1/markets/5573184":
            status, body = 200, {"success": True, "data": self.market}
        elif path == f"/v1/categories/{SLUG}":
            status, body = 200, {"success": True, "data": {**self.category, "protocol": self.protocol}}
        elif path == "/v2/orders/fee-estimate":
            status, body = 200, _fee_reply(request.path)
        elif path == "/v2/orders":
            order = json.loads(request.body)["order"]
            status, body = 201, _accepted(order["hash"])
        else:
            raise AssertionError(f"unexpected request {request.path}")
        return VenueResponse(status, json.dumps(body).encode())

    def close(self) -> None: ...


def _accepted(order_hash: str, **data: Any) -> dict[str, Any]:
    return {"success": True, "data": {"orderId": ORDER_ID, "orderHash": order_hash, "removalLockedUntil": None, **data}}


def _reply(body: object, status: int = 200) -> VenueResponse:
    return VenueResponse(status, json.dumps(body).encode())


def _removal(**lists: list[str]) -> dict[str, Any]:
    return {"success": True, "removed": [], "noop": [], "rejected": [], "pending": [], **lists}


def _order(order_id: str = "c-1", *, outcome_id: str = UP, side: Any = "buy", price: float = 0.4, size: float = 10) -> DirectOrder:
    return DirectOrder(order_id, "5573184", outcome_id, side, price, size)


def _spec(*, outcome_id: str = UP, exchange: str | None = None, tick: str = "0.01") -> MarketExecutionSpecPayload:
    return MarketExecutionSpecPayload(1, "predictfun", "5573184", outcome_id, exchange, tick, "0.01", 200, False, 0, NOW_MS, NOW_MS + 60_000, 1)


def _lease(exposure: float = 1e6, per_order: float | None = None) -> ActiveLease:
    return ActiveLease("11111111-1111-4111-8111-11111111111A", 3, "predictfun", "acct", NOW_MS + 60_000, exposure, max_per_order_usd=per_order)


def _adapter(venue: Venue | None, **extra: Any) -> PredictfunDirectAdapter:
    limits = {"lease": _lease(), "wal": SimpleNamespace(snapshot=WalState)}
    return PredictfunDirectAdapter(private_key_hex=KEY, api_key="pf-key", auth_token="pf-jwt", market_transport=venue, **{"now_ms": lambda: NOW_MS, **limits, **extra})


@contextmanager
def _session(venue: Venue, path: Path, lease: ActiveLease, clock: Any = lambda: NOW_MS, get_spec: Any = lambda *_: _spec(), can_place: Any = None, **extra: Any) -> Iterator[tuple[DirectSession, PredictfunDirectAdapter]]:
    wal = DirectWal(path / "wal")
    adapter = _adapter(venue, lease=lease, wal=wal, now_ms=clock, **extra)
    session = DirectSession(
        lease=lease, wal=wal, market_specs=SimpleNamespace(get=get_spec), adapter=adapter, transport=venue,
        drop_copies=DropCopyBatcher(transport=lambda *_: {}, max_retries=0), now_ms=clock, can_place=can_place,
    )
    try:
        yield session, adapter
    finally:
        session.close()
        adapter.close()


def _posted(venue: Venue) -> list[str]:
    return [r.path for r in venue.requests if r.method == "POST"]


@pytest.fixture(autouse=True)
def _no_optional_signers(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("eth_account", "predictefy_exec_core"):
        monkeypatch.setitem(sys.modules, name, None)


# Contracts, typed data and signature

def test_contract_addresses_match_the_deployed_contracts_page() -> None:
    assert v2.PREDICT_EXCHANGE == "0x00000000009b45227835cf7dFfe6385d4EE937CC"
    assert v2.PREDICT_GATEWAY == "0x00000000002617C0f2EFfe3a27B1C482f9c41090"
    assert v2.LEGACY_CTF_MIGRATOR == "0x0000000000De75f7289c96C33009A79015e24fe1"
    assert v2.PREDICT_USDT == "0x55d398326f99059fF775485246999027B3197955"
    for value in (v2.PREDICT_EXCHANGE, v2.PREDICT_GATEWAY, v2.LEGACY_CTF_MIGRATOR, v2.PREDICT_USDT):
        assert signing.address(value) == value


def test_order_hash_matches_the_published_vector() -> None:
    order_type = b"Order(uint256 salt,address maker,uint256 positionId,uint256 makerAmount,uint256 takerAmount,uint8 side,uint256 expiration,bytes32 builder)"
    assert keccak256(order_type).hex() == "9ab1ba8d65955fd76cf6c006a1e569783857baf3681420f06fe2b89358a7a531"
    assert v2.predict_struct_hash(DOC_ORDER).hex() == "77e55d846aa0d0b7969e0e4cefa01c12ed49e77b421b5289c3c4326a15330473"
    assert v2.predict_order_digest(DOC_ORDER).hex() == "1b007f081b18b73acb67177f17af98991d8c94b9e816b1deb6e2bbf2d6732cb7"


def test_signature_matches_ethers() -> None:
    order = {**DOC_ORDER, "maker": MAKER, "side": 1, "builder": "0x" + "ab" * 32}
    with CtfDirectSigner(KEY, native_signer=False) as signer:
        assert signer.sign_predict_order(order) == {
            "digest": "0x61403937988eef095b8f99136217e4d9521dddedb343004553e1a19bfd63bf45",
            "signature": "0x3530efe91a53f30944157b3762142a2ea66653be755032b12b092760a0a039352b718fbac85e41aa2c11bbbf8e9995e831643c71784b943ec0289119a32c0d451c",
        }
        with pytest.raises(ValueError):  # Another wallet's order.
            signer.sign_predict_order(DOC_ORDER)
    with pytest.raises(RuntimeError, match="closed"):
        signer.sign_predict_order(order)


@pytest.mark.parametrize("change", [
    {"salt": str(1 << 63)}, {"salt": "-1"}, {"salt": 1.5}, {"positionId": "0"}, {"positionId": str(1 << 256)}, {"positionId": ""},
    {"makerAmount": "0"}, {"takerAmount": "0"}, {"takerAmount": None}, {"side": 2}, {"side": True}, {"expiration": "1800000000"},
    {"expiration": float("inf")}, {"builder": None}, {"builder": "0x00"}, {"maker": "0x" + "00" * 20}, {"maker": None},
    {"nonce": "0"}, {"feeRateBps": "200"}, {"signer": MAKER},
])
def test_order_hash_refuses_malformed_fields(change: dict[str, Any]) -> None:
    with pytest.raises(ValueError):
        v2.predict_order_digest({**DOC_ORDER, **change})


# Routing by protocol

def test_legacy_market_request_is_byte_identical() -> None:
    venue = Venue("LEGACY")
    for side in ("buy", "sell"):
        with _adapter(None) as before, _adapter(venue) as after:
            order = _order(side=side)
            assert after.sign_order(order, _spec(), 7) == before.sign_order(order, _spec(), 7)
            assert after.sign_order(_order("c-2"), _spec(), 8).body == before.sign_order(_order("c-2"), _spec(), 8).body
    with _adapter(venue) as after:
        request = after.sign_order(_order(), _spec(), 7)
        assert request.path == "/v1/orders" and set(json.loads(request.body)) == {"data"}
        digest = after.registry.get("c-1").digest  # type: ignore[union-attr]
        legacy = json.loads(request.body)["data"]["order"]
        legacy.pop("signature")
        domain = {"name": "predict.fun CTF Exchange", "version": "1", "chainId": 56, "verifyingContract": PREDICTFUN_CTF_EXCHANGE}
        assert digest == "0x" + ctf_order_digest(legacy, domain).hex()
        accepted = _accepted(digest, code="OK")
        accepted["data"]["orderId"] = "123456789"
        assert after.parse_order(_reply(accepted, 201), expected_client_order_id="c-1") == OrderResult(True, "123456789")
        cancel = after.sign_cancel("123456789")
        assert (cancel.path, cancel.body) == ("/v1/orders/remove", '{"data":{"ids":["123456789"]}}')
        assert after.parse_cancel(_reply({"success": True, "removed": ["123456789"], "noop": [], "rejected": []})) is True


def test_adapter_without_a_market_transport_stays_legacy() -> None:
    with _adapter(None) as adapter:
        assert adapter.sign_order(_order(), _spec(), 7).path == "/v1/orders"
        assert adapter.sign_cancel(ORDER_ID).path == "/v1/orders/remove"
        for call in (lambda: adapter.read_market("5573184"), lambda: adapter.estimate_predict_fee(_order(), _spec())):
            with pytest.raises(ValueError, match="market_transport"):
                call()


def test_gtd_order_body() -> None:
    venue = Venue()
    with _adapter(venue) as adapter:
        request = adapter.sign_order(_order(), _spec(), 7)
        body = json.loads(request.body)
        signature, order_hash = body["order"].pop("signature"), body["order"].pop("hash")
        expiration = NOW_S + 30 * 86_400 - 60
        assert (request.method, request.path) == ("POST", "/v2/orders")
        assert body == {
            "order": {"salt": "7", "maker": MAKER, "positionId": UP, "makerAmount": "4000000000000000000",
                      "takerAmount": "10000000000000000000", "side": 0, "expiration": expiration, "builder": None},
            "price": "400000000000000000", "timeInForce": "GTD", "isPostOnly": False, "selfTradePrevention": "CANCEL_MAKER",
        }
        digest = v2.predict_order_digest({**body["order"], "builder": "0x" + "00" * 32})
        assert order_hash == "0x" + digest.hex()
        public = signing._multiply(int(KEY, 16))
        signing.verified_signature(digest + bytes.fromhex(signature[2:]), digest, public)
        assert request.headers["Authorization"] == "Bearer pf-jwt" and request.headers["x-api-key"] == "pf-key"
        # The public market reads never carry the account token. Only the fee estimate needs it.
        assert [urlsplit(r.path).path for r in venue.requests] == ["/v1/markets/5573184", f"/v1/categories/{SLUG}", "/v2/orders/fee-estimate"]
        assert all(r.method == "GET" and set(r.headers) == {"Accept", "x-api-key"} for r in venue.requests[:2])


def test_ask_gives_shares_and_gets_usdt() -> None:
    with _adapter(Venue()) as adapter:
        order = json.loads(adapter.sign_order(_order(outcome_id=DOWN, side="sell"), _spec(outcome_id=DOWN), 7).body)["order"]
    assert (order["side"], order["positionId"], order["makerAmount"], order["takerAmount"]) == (1, DOWN, "10000000000000000000", "4000000000000000000")


def test_predict_size_has_no_legacy_digit_limit() -> None:
    order = _order(size=1234.56)
    with _adapter(Venue("LEGACY")) as legacy, pytest.raises(ValueError, match="significant digits"):
        legacy.sign_order(order, _spec(), 7)
    with _adapter(Venue()) as predict:
        assert json.loads(predict.sign_order(order, _spec(), 7).body)["order"]["takerAmount"] == "1234560000000000000000"


@pytest.mark.parametrize("time_in_force", ["IOC", "FOK"])
def test_taking_order_sends_only_its_own_options(time_in_force: Any) -> None:
    with _adapter(Venue(), predict_options=PredictOrderOptions(time_in_force=time_in_force)) as adapter:
        body = json.loads(adapter.sign_order(_order(), _spec(), 7).body)
        assert set(body) == {"order", "price", "timeInForce", "selfTradePrevention", "slippageBps", "isMinAmountOut"}
        assert body["timeInForce"] == time_in_force and body["order"]["expiration"] == NOW_S + 300
        assert type(body["slippageBps"]) is int and body["slippageBps"] == 0
        assert body["isMinAmountOut"] is False
        assert "isPostOnly" not in body
    options = PredictOrderOptions(time_in_force=time_in_force, self_trade_prevention="CANCEL_BOTH", skip_reserved_balance_checks=True)
    with _adapter(Venue(), predict_options=options) as adapter:
        body = json.loads(adapter.sign_order(_order(), _spec(), 7).body)
        assert set(body) == {
            "order", "price", "timeInForce", "selfTradePrevention",
            "slippageBps", "isMinAmountOut", "reservedBalancePolicy",
        }
        assert type(body["slippageBps"]) is int and body["slippageBps"] == 0
        assert body["isMinAmountOut"] is False
        assert body["reservedBalancePolicy"] == "SKIP_RESERVED_BALANCE_CHECKS" and body["selfTradePrevention"] == "CANCEL_BOTH"


def test_post_only_and_builder_tag() -> None:
    with _adapter(Venue(), predict_options=PredictOrderOptions(is_post_only=True, builder="0x" + "AB" * 32)) as adapter:
        body = json.loads(adapter.sign_order(_order(), _spec(), 7).body)
    assert body["isPostOnly"] is True and body["order"]["builder"] == "0x" + "ab" * 32
    signed = {k: v for k, v in body["order"].items() if k not in ("signature", "hash")}
    assert body["order"]["hash"] == "0x" + v2.predict_order_digest(signed).hex()


@pytest.mark.parametrize("bad", [
    {"time_in_force": "GTC"}, {"time_in_force": None}, {"time_in_force": []}, {"self_trade_prevention": None}, {"self_trade_prevention": "NONE"},
    {"is_post_only": 1}, {"time_in_force": "IOC", "is_post_only": True}, {"skip_reserved_balance_checks": True},
    {"skip_reserved_balance_checks": None}, {"builder": ""}, {"builder": "0x12"}, {"builder": 5},
])
def test_options_refuse_what_the_venue_refuses(bad: dict[str, Any]) -> None:
    with pytest.raises(ValueError):
        PredictOrderOptions(**bad)


@pytest.mark.parametrize(("offset", "ok"), [(119, False), (120, True), (30 * 86_400, True), (30 * 86_400 + 1, False)])
def test_own_expiration_must_fit_the_venue_window(offset: int, ok: bool) -> None:
    with _adapter(Venue(), expiration=NOW_S + offset) as adapter:
        if ok:
            assert json.loads(adapter.sign_order(_order(), _spec(), 7).body)["order"]["expiration"] == NOW_S + offset
        else:
            with pytest.raises(ValueError, match="2 minutes"):
                adapter.sign_order(_order(), _spec(), 7)
            assert len(adapter.registry) == 0


def test_price_must_fit_the_market_precision() -> None:
    venue = Venue()
    with _adapter(venue) as adapter:
        with pytest.raises(ValueError, match="decimals"):
            adapter.sign_order(_order(price=0.405), _spec(tick="0.001"), 7)
        venue.market["decimalPrecision"] = 3
        assert json.loads(adapter.sign_order(_order(price=0.405), _spec(tick="0.001"), 7).body)["price"] == "405000000000000000"


# Migration

def test_migration_is_seen_on_the_next_order_and_old_outcome_ids_are_refused() -> None:
    venue = Venue("LEGACY")
    venue.market["outcomes"][0].update(onChainId=OLD_UP, positionId=OLD_UP)
    with _adapter(venue) as adapter:
        old, old_spec = _order(outcome_id=OLD_UP), _spec(outcome_id=OLD_UP)
        assert adapter.sign_order(old, old_spec, 1).path == "/v1/orders"
        assert adapter.read_market("5573184") == v2.PredictfunMarket("5573184", "LEGACY")
        venue.protocol = "PREDICT"
        venue.market["outcomes"][0].update(onChainId=UP, positionId=UP)
        with pytest.raises(ValueError, match="read_market"):
            adapter.sign_order(_order("c-2", outcome_id=OLD_UP), old_spec, 2)
        market = adapter.read_market("5573184")
        assert (market.protocol, market.decimal_precision) == ("PREDICT", 2)
        assert [(o.name, o.index_set, o.position_id) for o in market.outcomes] == [("Up", 1, UP), ("Down", 2, DOWN)]
        assert adapter.sign_order(_order("c-2"), _spec(), 2).path == "/v2/orders"


def test_venue_reply_never_replaces_the_outcome_id_of_the_signed_spec(monkeypatch: pytest.MonkeyPatch) -> None:
    venue, signed = Venue(), []
    venue.market["outcomes"][0]["onChainId"] = OLD_UP
    sign = CtfDirectSigner.sign_predict_order
    monkeypatch.setattr(CtfDirectSigner, "sign_predict_order", lambda self, terms: signed.append(terms["positionId"]) or sign(self, terms))
    with _adapter(venue) as adapter:
        for call in (lambda: adapter.sign_order(_order(outcome_id=OLD_UP), _spec(outcome_id=OLD_UP), 7),
                     lambda: adapter.estimate_predict_fee(_order(outcome_id=OLD_UP), _spec(outcome_id=OLD_UP))):
            with pytest.raises(ValueError, match="new market spec"):
                call()
        assert signed == [] and len(adapter.registry) == 0
        # A new spec that carries the current ID authorizes it.
        assert json.loads(adapter.sign_order(_order(), _spec(), 7).body)["order"]["positionId"] == UP
        binding = adapter.registry.get("c-1")
        assert signed == [UP] and binding is not None and binding.token_id == UP


def test_market_position_id_is_exact() -> None:
    market = v2.PredictfunMarket("1", "PREDICT", (v2.PredictfunOutcome("Up", 1, UP, OLD_UP),), 2)
    assert market.position_id(UP) == UP
    for bad in (OLD_UP, DOWN, "", " ", None, 0, int(UP), float("nan")):
        with pytest.raises(ValueError):
            market.position_id(bad)  # type: ignore[arg-type]


@pytest.mark.parametrize("break_it", [
    lambda v: setattr(v, "protocol", None), lambda v: setattr(v, "protocol", "predict"), lambda v: setattr(v, "protocol", ["PREDICT"]),
    lambda v: v.category.update(slug="another"), lambda v: v.category.pop("slug"),
    lambda v: v.market.update(id=1), lambda v: v.market.update(id=None), lambda v: v.market.update(id=True), lambda v: v.market.update(categorySlug=None),
    lambda v: v.market.update(categorySlug=".."), lambda v: v.market.update(categorySlug="  "),
    lambda v: v.market.update(outcomes=None), lambda v: v.market.update(outcomes=[]), lambda v: v.market.update(outcomes=[None]),
    lambda v: v.market["outcomes"][0].update(positionId=None), lambda v: v.market["outcomes"][0].update(positionId=1.5e76),
    lambda v: v.market["outcomes"][0].update(positionId="0"), lambda v: v.market["outcomes"][0].update(positionId=DOWN),
    lambda v: v.market["outcomes"][0].update(indexSet=2), lambda v: v.market["outcomes"][0].update(indexSet=0), lambda v: v.market["outcomes"][0].update(indexSet=True),
    lambda v: v.market["outcomes"][1].update(onChainId=UP), lambda v: v.market["outcomes"][0].update(name=" "),
    lambda v: v.market.update(decimalPrecision=None), lambda v: v.market.update(decimalPrecision=19), lambda v: v.market.update(decimalPrecision=-1),
    lambda v: v.replies.update({"/v1/markets/5573184": (200, {"success": False, "data": v.market})}),
    lambda v: v.replies.update({"/v1/markets/5573184": (500, {"success": True, "data": v.market})}),
    lambda v: v.replies.update({f"/v1/categories/{SLUG}": (200, {"success": True})}),
    lambda v: v.replies.update({f"/v1/categories/{SLUG}": (404, {"success": False, "error": "not_found"})}),
])
def test_unclear_market_reply_signs_nothing(break_it: Any) -> None:
    venue = Venue()
    break_it(venue)
    with _adapter(venue) as adapter:
        with pytest.raises(ValueError):
            adapter.sign_order(_order(), _spec(), 7)
        assert len(adapter.registry) == 0


@pytest.mark.parametrize("market_id", ["", " ", "..", ".", None, 5573184])
def test_blank_market_id_is_never_requested(market_id: Any) -> None:
    venue = Venue()
    with _adapter(venue) as adapter, pytest.raises(ValueError):
        adapter.read_market(market_id)
    assert venue.requests == []


def test_spec_for_another_exchange_is_refused() -> None:
    with _adapter(Venue()) as adapter:
        with pytest.raises(ValueError):
            adapter.sign_order(_order(), _spec(exchange=PREDICTFUN_CTF_EXCHANGE), 7)
        assert adapter.sign_order(_order(), _spec(exchange=v2.PREDICT_EXCHANGE.lower()), 7).path == "/v2/orders"
    with _adapter(Venue("LEGACY")) as adapter, pytest.raises(ValueError):
        adapter.sign_order(_order(), _spec(exchange=v2.PREDICT_EXCHANGE), 7)


def test_predict_order_never_reaches_the_native_legacy_signer(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[Any] = []

    class Native:
        address = MAKER

        def __init__(self, _: str) -> None: ...
        def sign_order(self, order: Any, domain: Any) -> dict[str, str]:
            calls.append(order)
            digest = ctf_order_digest(order, domain)
            return {"digest": "0x" + digest.hex(), "signature": "0x" + signing.sign(bytearray.fromhex(KEY[2:]), digest).hex()}
        def close(self) -> None: ...

    monkeypatch.setitem(sys.modules, "predictefy_exec_core", SimpleNamespace(ABI_VERSION=ABI_VERSION, RECORD_LEN=RECORD_LEN, CtfOrderSigner=Native))
    venue = Venue()
    adapter = _adapter(venue)
    assert adapter.uses_native and adapter.sign_order(_order(), _spec(), 7).path == "/v2/orders" and calls == []
    venue.protocol = "LEGACY"
    assert adapter.sign_order(_order("c-2"), _spec(), 8).path == "/v1/orders" and len(calls) == 1
    key = adapter._predict_signer._key  # type: ignore[union-attr]
    adapter.close()
    assert key == bytes(32)
    with pytest.raises(RuntimeError):
        adapter.sign_order(_order("c-3"), _spec(), 9)


# Replies

def _placed(adapter: PredictfunDirectAdapter, order_id: str = "c-1", salt: int = 7) -> str:
    return str(json.loads(adapter.sign_order(_order(order_id), _spec(), salt).body)["order"]["hash"])


def test_order_reply_keeps_the_order_id_as_a_string() -> None:
    with _adapter(Venue()) as adapter:
        order_hash = _placed(adapter)
        largest = str((1 << 64) - 1)
        result = adapter.parse_order(_reply(_accepted(order_hash, orderId=largest), 201), expected_client_order_id="c-1")
        assert result == OrderResult(True, largest) and type(result.venue_order_id) is str
        assert adapter.sign_cancel(largest).path == "/v2/orders/remove"


@pytest.mark.parametrize("change", [
    {"orderId": 56787576552609415}, {"orderId": 5.6e16}, {"orderId": ""}, {"orderId": "0"}, {"orderId": None}, {"orderId": "0x1f"}, {"orderId": str(1 << 64)},
    {"orderHash": "0x" + "ab" * 32}, {"orderHash": None}, {"code": "DUPLICATE"},
])
def test_unclear_order_reply_is_not_an_answer(change: dict[str, Any]) -> None:
    with _adapter(Venue()) as adapter:
        order_hash = _placed(adapter)
        with pytest.raises(ValueError):
            adapter.parse_order(_reply(_accepted(order_hash, **change), 201), expected_client_order_id="c-1")
        assert adapter.registry.get("c-1") is not None


@pytest.mark.parametrize(("status", "error", "refused"), [
    (400, "create_order_insufficient_collateral_balance", True), (400, "create_order_position_not_found", True), (403, "forbidden", True),
    (400, "create_order_duplicate_order", False), (400, "create_order_contract_order_filled_or_cancelled", False), (503, "service_unavailable", False),
])
def test_order_errors(status: int, error: str, refused: bool) -> None:
    body = {"success": False, "code": status, "error": error, "message": "m", "timestamp": "2026-12-27T00:00:00Z"}
    with _adapter(Venue()) as adapter:
        _placed(adapter)
        if refused:
            assert adapter.parse_order(_reply(body, status), expected_client_order_id="c-1") == OrderResult(False)
            assert len(adapter.registry) == 0
        else:
            with pytest.raises(ValueError):
                adapter.parse_order(_reply(body, status), expected_client_order_id="c-1")
            assert len(adapter.registry) == 1


def test_a_legacy_order_still_needs_the_legacy_reply() -> None:
    with _adapter(Venue("LEGACY")) as adapter:
        adapter.sign_order(_order(), _spec(), 7)
        digest = adapter.registry.get("c-1").digest  # type: ignore[union-attr]
        with pytest.raises(ValueError):
            adapter.parse_order(_reply(_accepted(str(digest)), 201), expected_client_order_id="c-1")


def test_reused_client_id_follows_the_new_protocol() -> None:
    venue = Venue()
    with _adapter(venue, max_pending_orders=1) as adapter:
        for salt in range(4):  # More orders than the registry holds, so old entries must be dropped.
            _placed(adapter, f"p-{salt}", salt)
            adapter.release_order(f"p-{salt}")
        assert len(adapter._predict_orders) == 1
        venue.protocol = "LEGACY"
        adapter.sign_order(_order("p-3"), _spec(), 9)
        accepted = _accepted(str(adapter.registry.get("p-3").digest), code="OK")  # type: ignore[union-attr]
        assert adapter.parse_order(_reply(accepted, 201), expected_client_order_id="p-3").accepted
        assert adapter.sign_cancel(ORDER_ID).path == "/v1/orders/remove"


# Cancels

@pytest.mark.parametrize(("name", "canceled"), [("removed", True), ("noop", False), ("rejected", False)])
def test_cancel_answers(name: str, canceled: bool) -> None:
    with _adapter(Venue()) as adapter:
        adapter.parse_order(_reply(_accepted(_placed(adapter)), 201), expected_client_order_id="c-1")
        request = adapter.sign_cancel(ORDER_ID)
        assert (request.method, request.path, request.body) == ("POST", "/v2/orders/remove", f'{{"ids":["{ORDER_ID}"]}}')
        assert adapter.parse_cancel(_reply(_removal(**{name: [ORDER_ID]})), expected_order_id=ORDER_ID) is canceled
        assert len(adapter.registry) == (0 if canceled else 1)


def test_pending_cancel_can_still_match_so_it_is_not_an_answer() -> None:
    with _adapter(Venue()) as adapter:
        adapter.parse_order(_reply(_accepted(_placed(adapter)), 201), expected_client_order_id="c-1")
        adapter.sign_cancel(ORDER_ID)
        for lists in ({"pending": [ORDER_ID]}, {"pending": [ORDER_ID], "removed": [ORDER_ID]}):
            with pytest.raises(ValueError, match="still match"):
                adapter.parse_cancel(_reply(_removal(**lists)), expected_order_id=ORDER_ID)
        for bad in ({"pending": ORDER_ID}, {}, {"removed": ["1"]}, {"removed": [ORDER_ID], "noop": [ORDER_ID]}):
            with pytest.raises(ValueError):
                adapter.parse_cancel(_reply(_removal(**bad)), expected_order_id=ORDER_ID)
        assert len(adapter.registry) == 1
        assert adapter.parse_cancel(_reply(_removal(removed=[ORDER_ID])), expected_order_id=ORDER_ID) is True


def test_cancel_after_a_restart() -> None:
    with _adapter(Venue()) as adapter:
        # The venue says a Predict order id is too large for a JavaScript number. A legacy one is not.
        assert adapter.sign_cancel(ORDER_ID).path == "/v2/orders/remove"
        assert adapter.sign_cancel("123456789").path == "/v1/orders/remove"
        assert adapter.sign_cancel(ORDER_ID, protocol="LEGACY").path == "/v1/orders/remove"
        assert adapter.sign_cancel("123456789", protocol="PREDICT").path == "/v2/orders/remove"
        with pytest.raises(ValueError):
            adapter.sign_cancel(ORDER_ID, protocol="v2")  # type: ignore[arg-type]


def test_onchain_cancel_option_still_needs_proof() -> None:
    with _adapter(Venue(), require_onchain_cancel=True) as adapter:
        adapter.parse_order(_reply(_accepted(_placed(adapter)), 201), expected_client_order_id="c-1")
        adapter.sign_cancel(ORDER_ID)
        with pytest.raises(ValueError):
            adapter.parse_cancel(_reply(_removal(removed=[ORDER_ID])), expected_order_id=ORDER_ID)


# Fees and approvals

def test_fee_estimate_includes_the_bid_fee() -> None:
    venue = Venue()
    venue.replies["/v2/orders/fee-estimate"] = (200, {"success": True, "data": FEE})
    with _adapter(venue, predict_options=PredictOrderOptions(is_post_only=True)) as adapter:
        estimate = adapter.estimate_predict_fee(_order(), _spec())
        assert estimate == v2.PredictFeeEstimate(4 * 10**18, 0, 48 * 10**15, 792 * 10**14, 40792 * 10**14, 0, 200)
        assert estimate.required_collateral == estimate.collateral + estimate.max_fee
        assert parse_qs(urlsplit(venue.requests[-1].path).query) == {
            "positionId": [UP], "side": ["BID"], "price": ["400000000000000000"], "shares": ["10000000000000000000"],
            "timeInForce": ["GTD"], "isPostOnly": ["true"],
        }
        assert venue.requests[-1].headers["Authorization"] == "Bearer pf-jwt" and len(adapter.registry) == 0
        ask = {**FEE, "maxFee": "0", "requiredCollateral": "0"}
        venue.replies["/v2/orders/fee-estimate"] = (200, {"success": True, "data": ask})
        assert adapter.estimate_predict_fee(_order(side="sell"), _spec()).required_collateral == 0
        venue.protocol = "LEGACY"
        with pytest.raises(ValueError, match="PREDICT"):
            adapter.estimate_predict_fee(_order(), _spec())


@pytest.mark.parametrize("change", [
    {"collateral": "1"}, {"requiredCollateral": "4000000000000000000"}, {"maxFee": None}, {"maxFee": -1}, {"takerFee": "0.5"},
    {"takerFeeBps": 10_001}, {"makerFeeBps": True}, {"makerFeeBps": None},
])
def test_unclear_fee_estimate_is_refused(change: dict[str, Any]) -> None:
    venue = Venue()
    venue.replies["/v2/orders/fee-estimate"] = (200, {"success": True, "data": {**FEE, **change}})
    with _adapter(venue) as adapter, pytest.raises(ValueError):
        adapter.estimate_predict_fee(_order(), _spec())


def test_approval_transactions() -> None:
    maximum = "f" * 64
    buy, split = v2.predict_usdt_approval("buy"), v2.predict_usdt_approval("split")
    assert buy == {"chainId": 56, "to": v2.PREDICT_USDT, "value": 0,
                   "data": "0x095ea7b300000000000000000000000000000000009b45227835cf7dffe6385d4ee937cc" + maximum}
    assert split == {**buy, "data": "0x095ea7b300000000000000000000000000000000002617c0f2effe3a27b1c482f9c41090" + maximum}
    assert [v2.predict_usdt_approval(op) for op in ("sell", "merge", "convert", "redeem")] == [None] * 4  # type: ignore[arg-type]
    tokens = signing.address("0x" + "12" * 20)
    assert v2.legacy_ctf_migrator_approval(tokens.lower()) == {
        "chainId": 56, "to": tokens, "value": 0,
        "data": "0xa22cb4650000000000000000000000000000000000de75f7289c96c33009a79015e24fe1" + "1".zfill(64),
    }
    for bad in ("BUY", "", None, []):
        with pytest.raises(ValueError):
            v2.predict_usdt_approval(bad)  # type: ignore[arg-type]
    for bad in ("0x" + "00" * 20, "", None, "0x12"):
        with pytest.raises(ValueError):
            v2.legacy_ctf_migrator_approval(bad)  # type: ignore[arg-type]


@pytest.mark.parametrize("extra", [
    {"market_transport": object()}, {"predict_options": {"time_in_force": "GTD"}}, {"market_transport": Venue()},
    {"market_transport": Venue(), "lease": _lease()}, {"market_transport": Venue(), "wal": SimpleNamespace(snapshot=WalState)},
    {"market_transport": Venue(), "lease": replace(_lease(), venue="opinion"), "wal": SimpleNamespace(snapshot=WalState)},
])
def test_constructor_refuses_wrong_types(extra: dict[str, Any]) -> None:
    with pytest.raises(ValueError):
        PredictfunDirectAdapter(private_key_hex=KEY, api_key="k", auth_token="t", **extra)


# A whole session

def test_session_places_and_cancels_a_predict_order(tmp_path: Path) -> None:
    venue = Venue()
    with _session(venue, tmp_path, _lease(100.0)) as (session, adapter):
        order = _order()
        assert session.place_order(order) == OrderResult(True, ORDER_ID)
        venue.replies["/v2/orders/remove"] = (200, _removal(rejected=[ORDER_ID]))
        assert session.cancel_order(ORDER_ID) is False
        venue.replies["/v2/orders/remove"] = (200, _removal(pending=[ORDER_ID]))
        with pytest.raises(DirectSessionError, match="Cancellation outcome unknown"):
            session.cancel_order(ORDER_ID)
        assert [r.venue_order_id for r in session.recover_pending()] == [ORDER_ID]
        session.reconcile_order(order.id, 0)  # The wallet event later confirms the cancel.
        assert len(adapter.registry) == 0


@pytest.mark.parametrize(("lease", "ok"), [
    (_lease(per_order=4.0), False), (_lease(per_order=4.0791), False), (_lease(per_order=4.0792), True),
    (_lease(4.0), False), (_lease(4.0791), False), (_lease(4.0792), True),
])
def test_bid_fee_counts_toward_the_collateral_limits(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, lease: ActiveLease, ok: bool) -> None:
    venue, signed = Venue(), []
    venue.replies["/v2/orders/fee-estimate"] = (200, {"success": True, "data": FEE})  # 10 shares at $0.40 need $4.0792.
    sign = CtfDirectSigner.sign_predict_order
    monkeypatch.setattr(CtfDirectSigner, "sign_predict_order", lambda self, terms: signed.append(terms) or sign(self, terms))
    with _session(venue, tmp_path, lease) as (session, adapter):
        if ok:
            assert session.place_order(_order()).accepted
        else:
            with pytest.raises(DirectSessionError, match="signing failed"):
                session.place_order(_order())
            assert signed == [] and _posted(venue) == [] and len(adapter.registry) == 0
            assert session._wal.snapshot().reservations == {}


def test_an_ask_and_a_legacy_buy_hold_no_usdt_fee(tmp_path: Path) -> None:
    venue = Venue()
    with _session(venue, tmp_path, _lease(per_order=4.0)) as (session, adapter):
        assert session.place_order(_order(side="sell")).accepted
        assert "/v2/orders/fee-estimate" not in [urlsplit(r.path).path for r in venue.requests]
        venue.protocol = "LEGACY"
        assert adapter.sign_order(_order("c-2"), _spec(), 1 << 40).path == "/v1/orders"


@pytest.mark.parametrize("protocol", ["PREDICT", "LEGACY"])
def test_fees_of_open_orders_stay_reserved_in_the_lease(tmp_path: Path, protocol: str) -> None:
    venue = Venue()
    with _session(venue, tmp_path, _lease(8.07)) as (session, adapter):  # Two spends fit. Their fees do not.
        assert session.place_order(_order()).accepted
        venue.protocol = protocol
        with pytest.raises(DirectSessionError, match="signing failed"):
            session.place_order(_order("c-2"))
        assert _posted(venue) == ["/v2/orders"] and len(adapter.registry) == 1
        # An order that ends without a fill frees its fee together with its spend.
        assert session._wal.snapshot().reservations.keys() == {(_lease().lease_id.lower(), "c-1")}
        venue.protocol = "PREDICT"
        venue.replies["/v2/orders/remove"] = (200, _removal(removed=[ORDER_ID]))
        assert session.cancel_order(ORDER_ID) is True
        session.reconcile_order("c-1", 0)
        assert session.place_order(_order("c-3")).accepted


def test_a_duplicate_legacy_order_keeps_the_fee_of_the_open_buy(tmp_path: Path) -> None:
    venue = Venue()
    with _session(venue, tmp_path, _lease(8.07)) as (session, adapter):  # $4.0792 is held, so another $4 is over.
        assert session.place_order(_order()).accepted
        rates = dict(adapter._fee_rates)
        venue.protocol = "LEGACY"
        for spec in (_spec(), _spec(exchange=v2.PREDICT_EXCHANGE)):  # The second spec is also wrong for a legacy order.
            with pytest.raises(ValueError):
                adapter.sign_order(_order(), spec, 1 << 40)
            assert adapter._fee_rates == rates and len(adapter.registry) == 1
        with pytest.raises(ValueError, match="Lease cap exceeded"):
            adapter.sign_order(_order("c-2"), _spec(), 1 << 40)
        with pytest.raises(DirectSessionError, match="signing failed"):
            session.place_order(_order("c-2"))
        assert _posted(venue) == ["/v2/orders"]


@pytest.mark.parametrize("protocol", ["PREDICT", "LEGACY"])
@pytest.mark.parametrize("restart", [False, True])
def test_a_used_client_id_cannot_erase_a_fee_after_the_registry_forgets_it(tmp_path: Path, protocol: str, restart: bool) -> None:
    venue, lease = Venue(), _lease(8.07)
    with _session(venue, tmp_path, lease) as (session, adapter):
        assert session.place_order(_order()).accepted
        if not restart:  # A reconciled fill leaves the registry, but its fee stays spent.
            session.record_fill("c-1", Fill("f-1", 10, 0.4), venue_order_id=ORDER_ID)
            session.reconcile_order("c-1", 10)
            _refuses_a_duplicate_and_a_second_buy(venue, session, adapter, protocol)
    if restart:  # The registry starts empty, but the journal still holds the open order.
        with _session(venue, tmp_path, lease) as (session, adapter):
            _refuses_a_duplicate_and_a_second_buy(venue, session, adapter, protocol)


def _refuses_a_duplicate_and_a_second_buy(venue: Venue, session: DirectSession, adapter: PredictfunDirectAdapter, protocol: str) -> None:
    assert len(adapter.registry) == 0
    rates, venue.protocol = dict(adapter._fee_rates), protocol
    with pytest.raises(ValueError):
        adapter.sign_order(_order(side="sell"), _spec(), 1 << 40)  # An ask holds no USDT fee on either protocol.
    assert adapter._fee_rates == rates and len(adapter.registry) == 0
    venue.protocol = "LEGACY"
    with pytest.raises(DirectSessionError, match="signing failed"):
        session.place_order(_order("c-2"))


def test_fees_of_filled_orders_stay_spent_in_the_lease(tmp_path: Path) -> None:
    with _session(Venue(), tmp_path, _lease(8.15)) as (session, _):  # $4 filled, $0.0792 of fees, and $4.0792 is over.
        assert session.place_order(_order()).accepted
        session.record_fill("c-1", Fill("f-1", 10, 0.4), venue_order_id=ORDER_ID)
        assert session._wal.snapshot().reservations == {}
        with pytest.raises(DirectSessionError, match="signing failed"):
            session.place_order(_order("c-2"))


@pytest.mark.parametrize(("exposure", "ok"), [(8.4791, False), (8.4792, True)])
def test_buys_from_before_a_restart_count_at_the_highest_fee(tmp_path: Path, exposure: float, ok: bool) -> None:
    with _session(Venue(), tmp_path, _lease(exposure)) as (session, _):
        assert session.place_order(_order()).accepted
    with _session(Venue(), tmp_path, _lease(exposure)) as (session, _):  # $4 and 10%, plus $4.0792.
        if ok:
            assert session.place_order(_order("c-2")).accepted
        else:
            with pytest.raises(DirectSessionError, match="signing failed"):
                session.place_order(_order("c-2"))


@pytest.mark.parametrize("reply", [(401, {"success": False}), (200, {"success": True}), (200, {"success": True, "data": {**FEE, "maxFee": None}})])
def test_a_buy_without_a_clear_fee_is_not_signed(reply: tuple[int, Any]) -> None:
    venue = Venue()
    venue.replies["/v2/orders/fee-estimate"] = reply
    with _adapter(venue) as adapter:
        with pytest.raises(ValueError):
            adapter.sign_order(_order(), _spec(), 7)
        assert len(adapter.registry) == 0


@pytest.mark.parametrize("bad", [None, "", " ", float("nan"), float("inf"), -1, 0, 5e-324])
def test_limit_check_never_accepts_a_malformed_limit(bad: Any) -> None:
    fee = v2.Fraction("0.0792")
    v2.check_collateral_limits(_order(), fee, _lease(4.0792), WalState(), {})
    with pytest.raises(ValueError):
        v2.check_collateral_limits(_order(), fee, _lease(bad), WalState(), {})
    if bad is not None:  # None means that the lease has no per-order limit.
        with pytest.raises(ValueError):
            v2.check_collateral_limits(_order(), fee, _lease(per_order=bad), WalState(), {})
    if bad not in (-1, 0, 5e-324):
        with pytest.raises(ValueError):
            v2.check_collateral_limits(_order(size=bad), fee, _lease(), WalState(), {})


def test_an_order_of_another_lease_is_refused(tmp_path: Path) -> None:
    other = replace(_lease(), lease_id="22222222-2222-4222-8222-222222222222")
    with _session(Venue(), tmp_path, _lease()) as (session, adapter):
        adapter._lease = other
        with pytest.raises(DirectSessionError, match="signing failed"):
            session.place_order(_order())
        assert len(adapter.registry) == 0


@pytest.mark.parametrize("protocol", ["PREDICT", "LEGACY"])
def test_a_spec_that_expires_during_the_market_reads_frees_its_slot(tmp_path: Path, protocol: str) -> None:
    clock = [NOW_MS]

    class SlowVenue(Venue):
        delay = 3_000

        def send(self, origin: str, request: Any) -> VenueResponse:
            clock[0] += self.delay
            return super().send(origin, request)

    venue = SlowVenue(protocol)
    # Each spec lives 5 seconds, so two reads of 3 seconds outlast it.
    fresh = lambda *_: replace(_spec(), issued_at_ms=clock[0], expires_at_ms=clock[0] + 5_000)  # noqa: E731
    with _session(venue, tmp_path, _lease(), lambda: clock[0], fresh, max_pending_orders=1) as (session, adapter):
        with pytest.raises(DirectSessionError, match="signing failed"):
            session.place_order(_order())
        assert _posted(venue) == [] and len(adapter.registry) == 0
        venue.delay = 0
        # The only slot is free, so the next order can use it.
        request = adapter.sign_order(_order("c-2"), fresh(), 1 << 40)
        assert request.path == ("/v2/orders" if protocol == "PREDICT" else "/v1/orders") and len(adapter.registry) == 1


def test_a_spec_that_expires_during_signing_frees_its_slot(monkeypatch: pytest.MonkeyPatch) -> None:
    clock, sign = [NOW_MS], CtfDirectSigner.sign_predict_order

    def slow(self: CtfDirectSigner, terms: Any) -> dict[str, str]:
        clock[0] += 60_000
        return sign(self, terms)

    monkeypatch.setattr(CtfDirectSigner, "sign_predict_order", slow)
    with _adapter(Venue(), now_ms=lambda: clock[0], max_pending_orders=1) as adapter:
        with pytest.raises(ValueError, match="expired"):
            adapter.sign_order(_order(), _spec(), 7)
        assert len(adapter.registry) == 0
        assert not adapter._fee_rates and not adapter._predict_orders


@pytest.mark.parametrize("protocol", ["PREDICT", "LEGACY"])
@pytest.mark.parametrize(("reason", "error", "message"), [
    ("halt", DirectSessionError, "Placement halted"),
    ("guard", DirectSessionError, "Placement guard unavailable"),
    ("lease", DirectSessionError, "Lease inactive"),
    ("spec", MarketSpecError, "expired market spec"),
])
def test_session_drops_signed_order_before_submission(
    tmp_path: Path, protocol: str, reason: str, error: type[Exception], message: str,
) -> None:
    venue, clock = Venue(protocol), [NOW_MS]
    lease = replace(_lease(), expires_at_ms=NOW_MS + (30_000 if reason == "lease" else 90_000))

    def can_place(order: DirectOrder) -> bool:
        # Only the final guard sees the binding that sign_order just registered.
        if order.id == "c-1" and adapter.registry.get(order.id) is not None:
            if reason == "halt":
                return False
            if reason == "guard":
                raise RuntimeError
            clock[0] = lease.expires_at_ms if reason == "lease" else _spec().expires_at_ms
        return True

    with _session(venue, tmp_path, lease, lambda: clock[0], can_place=can_place, max_pending_orders=1) as (session, adapter):
        with pytest.raises(error, match=message):
            session.place_order(_order())
        assert _posted(venue) == [] and not session._wal.snapshot().reservations
        assert len(adapter.registry) == 0
        assert not adapter._fee_rates and not adapter._predict_orders
        # Check the adapter's capacity without placing another order on an expired lease.
        fresh = replace(_spec(), issued_at_ms=clock[0], expires_at_ms=clock[0] + 60_000)
        assert adapter.sign_order(_order("c-2"), fresh, 1 << 40).method == "POST"


def test_failed_intent_write_releases_unsent_order(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    venue = Venue()
    with _session(venue, tmp_path, _lease(), max_pending_orders=1) as (session, adapter):
        append = session._wal.append

        def fail_intent(record: WalRecord) -> int:
            if record.type == "intent":
                raise OSError("intent write failed")
            return append(record)

        monkeypatch.setattr(session._wal, "append", fail_intent)
        with pytest.raises(OSError, match="intent write failed"):
            session.place_order(_order())
        assert _posted(venue) == [] and len(adapter.registry) == 0
        assert not adapter._fee_rates and not adapter._predict_orders


def test_ambiguous_order_response_keeps_slot_and_fee(tmp_path: Path) -> None:
    venue = Venue()
    venue.replies["/v2/orders"] = (503, {"error": "timeout"})
    with _session(venue, tmp_path, _lease(), max_pending_orders=1) as (session, adapter):
        with pytest.raises(DirectSessionError, match="Venue outcome unknown"):
            session.place_order(_order())
        assert [r.id for r in session.recover_pending()] == ["c-1"]
        with pytest.raises(DirectSessionError, match="signing failed"):
            session.place_order(_order("c-2"))
        assert _posted(venue) == ["/v2/orders"]
        assert adapter.registry.get("c-1") is not None and adapter._fee_rates["c-1"] > 0


# Jan 4 PREDICT parity regressions (lane.ts / predict-market.ts / predict-order.ts / predict-receipt.ts)


def test_cancel_reply_without_removed_key_never_fails_open() -> None:
    with _adapter(Venue()) as adapter:
        adapter.parse_order(_reply(_accepted(_placed(adapter)), 201), expected_client_order_id="c-1")
        adapter.sign_cancel(ORDER_ID)
        # Omitting "removed" on a rejected or noop reply must return False, never fall through to True.
        assert adapter.parse_cancel(_reply({"success": True, "rejected": [ORDER_ID], "pending": []}), expected_order_id=ORDER_ID) is False
        assert adapter.parse_cancel(_reply({"success": True, "rejected": [ORDER_ID]}), expected_order_id=ORDER_ID) is False
        assert adapter.parse_cancel(_reply({"success": True, "noop": [ORDER_ID], "pending": []}), expected_order_id=ORDER_ID) is False
        assert len(adapter.registry) == 1
        # A pending-only reply without our ID in removed/noop/rejected must fail closed, never return True.
        for bad in (
            {"success": True, "pending": []},
            {"success": True, "removed": [ORDER_ID], "pending": [123]},
            {"success": True, "removed": [ORDER_ID], "noop": [None]},
            {"success": True, "removed": [ORDER_ID], "rejected": ["  "]},
            {"success": True, "removed": [ORDER_ID], "rejected": [{}]},
        ):
            with pytest.raises(ValueError):
                adapter.parse_cancel(_reply(bad), expected_order_id=ORDER_ID)
        assert len(adapter.registry) == 1


@pytest.mark.parametrize("options", [
    PredictOrderOptions(time_in_force="GTD", is_post_only=False),
    PredictOrderOptions(time_in_force="IOC"),
    PredictOrderOptions(time_in_force="FOK"),
])
def test_matching_not_enabled_refuses_non_post_only_before_fee_or_signing(
    monkeypatch: pytest.MonkeyPatch, options: PredictOrderOptions,
) -> None:
    venue, signed = Venue(), []
    venue.market["tradingStatus"] = "MATCHING_NOT_ENABLED"
    sign = CtfDirectSigner.sign_predict_order
    monkeypatch.setattr(CtfDirectSigner, "sign_predict_order", lambda self, terms: signed.append(terms) or sign(self, terms))
    with _adapter(venue, predict_options=options) as adapter:
        with pytest.raises(ValueError, match="post-only"):
            adapter.sign_order(_order(), _spec(), 7)
        assert signed == [] and len(adapter.registry) == 0
        assert "/v2/orders/fee-estimate" not in [urlsplit(r.path).path for r in venue.requests]


def test_matching_not_enabled_allows_post_only_gtd_and_non_trading_refuses_all(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    venue, signed = Venue(), []
    venue.market["tradingStatus"] = "MATCHING_NOT_ENABLED"
    sign = CtfDirectSigner.sign_predict_order
    monkeypatch.setattr(CtfDirectSigner, "sign_predict_order", lambda self, terms: signed.append(terms) or sign(self, terms))
    with _adapter(venue, predict_options=PredictOrderOptions(is_post_only=True)) as adapter:
        assert adapter.read_market("5573184").trading_status == "MATCHING_NOT_ENABLED"
        assert adapter.sign_order(_order(), _spec(), 7).path == "/v2/orders"
        assert len(signed) == 1
        for status in ("CLOSED", "RESOLVED", "PAUSED"):
            venue.market["tradingStatus"] = status
            with pytest.raises(ValueError, match="not trading"):
                adapter.sign_order(_order("c-2"), _spec(), 8)
        assert len(signed) == 1
        # Absent tradingStatus remains accepted for minimal payloads.
        venue.market.pop("tradingStatus")
        assert adapter.sign_order(_order("c-3"), _spec(), 9).path == "/v2/orders"
    for bad_status in ("", "  ", 123, True, [], {}):
        venue.market["tradingStatus"] = bad_status
        with _adapter(venue) as adapter, pytest.raises(ValueError):
            adapter.read_market("5573184")


@pytest.mark.parametrize(("side", "price", "size", "options", "ok"), [
    ("buy", 0.5, 2.0, PredictOrderOptions(time_in_force="GTD"), True),
    ("buy", 0.4, 2.0, PredictOrderOptions(time_in_force="GTD"), False),
    ("buy", 0.4, 2.0, PredictOrderOptions(time_in_force="IOC"), False),
    ("sell", 0.4, 1.0, PredictOrderOptions(time_in_force="GTD"), True),
    ("sell", 0.4, 0.99, PredictOrderOptions(time_in_force="GTD"), False),
    ("sell", 0.4, 0.01, PredictOrderOptions(time_in_force="IOC"), True),
    ("sell", 0.4, 0.01, PredictOrderOptions(time_in_force="FOK"), True),
    ("sell", 0.4, 0.009, PredictOrderOptions(time_in_force="IOC"), False),
    ("sell", 0.4, 0.009, PredictOrderOptions(time_in_force="FOK"), False),
])
def test_predict_order_minimums_enforced_before_fee_or_signing(
    monkeypatch: pytest.MonkeyPatch, side: Any, price: float, size: float, options: PredictOrderOptions, ok: bool,
) -> None:
    venue, signed = Venue(), []
    sign = CtfDirectSigner.sign_predict_order
    monkeypatch.setattr(CtfDirectSigner, "sign_predict_order", lambda self, terms: signed.append(terms) or sign(self, terms))
    spec = replace(_spec(), min_order_size="0.001")
    with _adapter(venue, predict_options=options) as adapter:
        if ok:
            request = adapter.sign_order(_order(side=side, price=price, size=size), spec, 7)
            assert request.path == "/v2/orders"
            assert len(signed) == 1
            body = json.loads(request.body)
            if options.time_in_force == "GTD":
                assert body["isPostOnly"] is options.is_post_only
                assert "slippageBps" not in body and "isMinAmountOut" not in body
            else:
                assert type(body["slippageBps"]) is int and body["slippageBps"] == 0
                assert body["isMinAmountOut"] is False
                assert "isPostOnly" not in body
        else:
            with pytest.raises(ValueError):
                adapter.sign_order(_order(side=side, price=price, size=size), spec, 7)
            assert signed == [] and len(adapter.registry) == 0
            assert "/v2/orders/fee-estimate" not in [urlsplit(r.path).path for r in venue.requests]


def test_fee_estimate_refuses_max_fee_below_applicable_maker_or_taker_fee() -> None:
    venue = Venue()
    # Non-post-only bid: maxFee below takerFee must fail closed so bid fees are never under-reserved.
    understated_taker = {
        **FEE,
        "makerFee": "0",
        "takerFee": "48000000000000000",
        "maxFee": "47999999999999999",
        "requiredCollateral": str(4 * 10**18 + 47_999_999_999_999_999),
    }
    venue.replies["/v2/orders/fee-estimate"] = (200, {"success": True, "data": understated_taker})
    with _adapter(venue) as adapter:
        with pytest.raises(ValueError):
            adapter.estimate_predict_fee(_order(), _spec())
        with pytest.raises(ValueError):
            adapter.sign_order(_order(), _spec(), 7)
        assert len(adapter.registry) == 0

    # Post-only GTD bid: maxFee is bounded by makerFee (may be below takerFee), but never below makerFee.
    post_only_ok = {
        **FEE,
        "makerFee": "10000000000000000",
        "takerFee": "48000000000000000",
        "maxFee": "10000000000000000",
        "requiredCollateral": str(4 * 10**18 + 10_000_000_000_000_000),
    }
    venue.replies["/v2/orders/fee-estimate"] = (200, {"success": True, "data": post_only_ok})
    with _adapter(venue, predict_options=PredictOrderOptions(is_post_only=True)) as adapter:
        assert adapter.estimate_predict_fee(_order(), _spec()).max_fee == 10_000_000_000_000_000

    post_only_low = {
        **post_only_ok,
        "maxFee": "9999999999999999",
        "requiredCollateral": str(4 * 10**18 + 9_999_999_999_999_999),
    }
    venue.replies["/v2/orders/fee-estimate"] = (200, {"success": True, "data": post_only_low})
    with _adapter(venue, predict_options=PredictOrderOptions(is_post_only=True)) as adapter:
        with pytest.raises(ValueError):
            adapter.estimate_predict_fee(_order(), _spec())
        with pytest.raises(ValueError):
            adapter.sign_order(_order(), _spec(), 7)
        assert len(adapter.registry) == 0


def test_fee_estimate_wire_query_sends_explicit_is_post_only_for_gtd_and_omits_for_taking() -> None:
    for is_post_only, expected in ((False, "false"), (True, "true")):
        venue = Venue()
        opts = PredictOrderOptions(time_in_force="GTD", is_post_only=is_post_only)
        with _adapter(venue, predict_options=opts) as adapter:
            adapter.estimate_predict_fee(_order(), _spec())
            estimate_query = parse_qs(urlsplit(venue.requests[-1].path).query)
            assert estimate_query == {
                "positionId": [UP], "side": ["BID"], "price": ["400000000000000000"],
                "shares": ["10000000000000000000"], "timeInForce": ["GTD"], "isPostOnly": [expected],
            }
            venue.requests.clear()
            adapter.sign_order(_order(), _spec(), 7)
            fee_reqs = [r for r in venue.requests if urlsplit(r.path).path == "/v2/orders/fee-estimate"]
            assert len(fee_reqs) == 1
            assert parse_qs(urlsplit(fee_reqs[0].path).query)["isPostOnly"] == [expected]

    for tif in ("IOC", "FOK"):
        venue = Venue()
        opts = PredictOrderOptions(time_in_force=tif)  # type: ignore[arg-type]
        with _adapter(venue, predict_options=opts) as adapter:
            adapter.estimate_predict_fee(_order(), _spec())
            estimate_query = parse_qs(urlsplit(venue.requests[-1].path).query)
            assert estimate_query == {
                "positionId": [UP], "side": ["BID"], "price": ["400000000000000000"],
                "shares": ["10000000000000000000"], "timeInForce": [tif],
            }
            assert "isPostOnly" not in estimate_query
            venue.requests.clear()
            adapter.sign_order(_order(), _spec(), 7)
            fee_reqs = [r for r in venue.requests if urlsplit(r.path).path == "/v2/orders/fee-estimate"]
            assert len(fee_reqs) == 1
            assert "isPostOnly" not in parse_qs(urlsplit(fee_reqs[0].path).query)


@pytest.mark.parametrize("payload", [
    {"success": True, "removed": [ORDER_ID, ORDER_ID], "noop": [], "rejected": [], "pending": []},
    {"success": True, "removed": [ORDER_ID, ORDER_ID], "noop": [], "rejected": []},
    {"success": True, "removed": [], "noop": [ORDER_ID, ORDER_ID], "rejected": [], "pending": []},
    {"success": True, "removed": [], "noop": [], "rejected": [ORDER_ID, ORDER_ID], "pending": []},
])
def test_cancel_duplicate_removal_id_fails_closed(payload: dict[str, Any]) -> None:
    with _adapter(Venue()) as adapter:
        adapter.parse_order(_reply(_accepted(_placed(adapter)), 201), expected_client_order_id="c-1")
        adapter.sign_cancel(ORDER_ID)
        with pytest.raises(ValueError):
            adapter.parse_cancel(_reply(payload), expected_order_id=ORDER_ID)
        assert len(adapter.registry) == 1


def test_predict_validators_adversarial_boundaries() -> None:
    opts = PredictOrderOptions()
    for bad_side in (None, "", "BID", 0, []):
        with pytest.raises(ValueError):
            v2.check_order_minimums(bad_side, 10**18, 10**18, opts)  # type: ignore[arg-type]
    for bad_amt in (None, -1, 0, True, "1000000000000000000", float("inf"), float("nan")):
        with pytest.raises(ValueError):
            v2.check_order_minimums("buy", bad_amt, 10**18, opts)  # type: ignore[arg-type]
        with pytest.raises(ValueError):
            v2.check_order_minimums("sell", bad_amt, 10**18, opts)  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        v2.check_order_minimums("buy", 10**18, 10**18, None)  # type: ignore[arg-type]
    for bad_market in (None, {}, "OPEN"):
        with pytest.raises(ValueError):
            v2.check_trading_status(bad_market, opts)  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        v2.check_trading_status(v2.PredictfunMarket("1", "PREDICT", trading_status="OPEN"), None)  # type: ignore[arg-type]
    for bad_opts in (None, {}, "GTD"):
        with pytest.raises(ValueError):
            v2.fee_estimate_path(UP, "buy", "400000000000000000", 10**19, bad_opts)  # type: ignore[arg-type]
        with pytest.raises(ValueError):
            v2.order_body(DOC_ORDER, {"signature": "0x" + "11" * 65, "digest": "0x" + "22" * 32}, "400000000000000000", bad_opts)  # type: ignore[arg-type]
