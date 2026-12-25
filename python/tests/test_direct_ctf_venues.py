"""Comprehensive tests for Limitless, Opinion, and Predict.fun direct CTF adapters (#118)."""
from __future__ import annotations

import base64
import decimal
import hashlib
import hmac
import json
import math
import pickle
import sys
import threading
from dataclasses import replace
from fractions import Fraction
from types import SimpleNamespace
from typing import Any

import pytest

from predictefy.direct import _polymarket_signing as signing
from predictefy.direct._ctf_receipt import SubmittedCtfOrderBinding
from predictefy.direct.ctf_venues import (
    LIMITLESS_CHAIN_ID,
    LIMITLESS_DOMAIN_NAME,
    LIMITLESS_DOMAIN_VERSION,
    LIMITLESS_ORIGIN,
    OPINION_CHAIN_ID,
    OPINION_DOMAIN_NAME,
    OPINION_DOMAIN_VERSION,
    OPINION_ORIGIN,
    PREDICTFUN_CHAIN_ID,
    PREDICTFUN_CTF_EXCHANGE,
    PREDICTFUN_DOMAIN_NAME,
    PREDICTFUN_DOMAIN_VERSION,
    PREDICTFUN_NEG_RISK_CTF_EXCHANGE,
    PREDICTFUN_ORIGIN,
    PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
    PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE,
    ZERO_ADDRESS,
    CtfDirectSigner,
    LimitlessDirectAdapter,
    OpinionDirectAdapter,
    PredictfunDirectAdapter,
    ctf_order_digest,
    predictfun_exchange_address,
)
from predictefy.direct.market_spec import MarketExecutionSpecPayload
from predictefy.direct.session import OrderResult, VenueResponse
from predictefy.direct.wal import DirectOrder, Fill
from predictefy.native_signer import ABI_VERSION, RECORD_LEN, keccak256

KEY_HEX = "0x" + "11" * 32
OTHER_KEY_HEX = "0x" + "22" * 32
TOKEN_ID = "123456789012345678901234567890"
TS_MS = 1_700_000_000_123
LIMITLESS_EXCHANGE = "0x05c748E2f4DcDe0ec9Fa8DDc40DE6b867f923fa5"
OPINION_EXCHANGE = signing.address("0x5f45344126d6488025b0b84a3a8189f2487a7246")
API_SECRET_B64 = base64.b64encode(b"limitless-secret-bytes").decode("ascii")
TX_HASH = "0x" + "ef" * 32
OWNER_ID = 12345
ORDER_FIELDS = (
    "salt", "maker", "signer", "taker", "tokenId", "makerAmount", "takerAmount",
    "expiration", "nonce", "feeRateBps", "side", "signatureType",
)

_SCALAR = int.from_bytes(bytes.fromhex(KEY_HEX[2:]), "big")
_PUB = signing._multiply(_SCALAR)
MAKER = signing.address("0x" + keccak256(signing._word(_PUB[0]) + signing._word(_PUB[1]))[-20:].hex())
_OTHER_SCALAR = int.from_bytes(bytes.fromhex(OTHER_KEY_HEX[2:]), "big")
_OTHER_PUB = signing._multiply(_OTHER_SCALAR)
OTHER_ADDR = signing.address("0x" + keccak256(signing._word(_OTHER_PUB[0]) + signing._word(_OTHER_PUB[1]))[-20:].hex())


def _resp(body: object, status: int = 200) -> VenueResponse:
    return VenueResponse(status, json.dumps(body).encode("utf-8"))


def _spec(
    venue: str,
    *,
    market_id: str = "813",
    outcome_id: str = TOKEN_ID,
    exchange_contract: str | None = None,
    tick_size: str = "0.01",
    min_order_size: str = "1",
    fee_rate_bps: int = 100,
    neg_risk: bool = False,
    extra: dict[str, Any] | None = None,
) -> MarketExecutionSpecPayload:
    return MarketExecutionSpecPayload(
        1, venue, market_id, outcome_id, exchange_contract, tick_size, min_order_size,
        fee_rate_bps, neg_risk, 0, TS_MS, TS_MS + 60_000, 1, extra=extra,
    )


def _order(
    order_id: str = "c-1",
    *,
    market_id: str = "813",
    outcome_id: str = TOKEN_ID,
    side: str = "buy",
    price: float = 0.55,
    size: float = 10.0,
) -> DirectOrder:
    return DirectOrder(order_id, market_id, outcome_id, side, price, size)  # type: ignore[arg-type]


class FakeNativeCtfSigner:
    """In-memory stand-in for predictefy_exec_core.CtfOrderSigner."""

    instances: list[FakeNativeCtfSigner] = []

    def __init__(self, key_hex: str) -> None:
        self.key = bytearray.fromhex(key_hex[-64:])
        scalar = int.from_bytes(self.key, "big")
        pub = signing._multiply(scalar)
        self.address = signing.address("0x" + keccak256(signing._word(pub[0]) + signing._word(pub[1]))[-20:].hex())
        self.calls: list[tuple[dict[str, Any], dict[str, Any]]] = []
        self.closed = 0
        self.on_sign: Any = None
        self.override_output: dict[str, str] | None = None
        FakeNativeCtfSigner.instances.append(self)

    def is_closed(self) -> bool:
        return self.closed > 0

    def sign_order(self, order: dict[str, Any], domain: dict[str, Any]) -> dict[str, str]:
        if self.closed > 0:
            raise RuntimeError("SIGNER_CLOSED")
        self.calls.append((dict(order), dict(domain)))
        if self.on_sign is not None:
            self.on_sign()
        if self.override_output is not None:
            return self.override_output
        digest = ctf_order_digest(order, domain)
        sig = signing.sign(self.key, digest)
        return {"digest": "0x" + digest.hex(), "signature": "0x" + sig.hex()}

    def close(self) -> None:
        self.closed += 1
        self.key[:] = bytes(len(self.key))


def _make_fake_exec_core(cls: Any = FakeNativeCtfSigner, abi: int = ABI_VERSION, rlen: int = RECORD_LEN) -> SimpleNamespace:
    return SimpleNamespace(ABI_VERSION=abi, RECORD_LEN=rlen, CtfOrderSigner=cls)


def _block_optional_deps(monkeypatch: pytest.MonkeyPatch, *names: str) -> None:
    for name in names:
        monkeypatch.setitem(sys.modules, name, None)


def _recover_wire_order(order_dict: dict[str, Any], sig_hex: str, domain: dict[str, Any]) -> None:
    digest = ctf_order_digest(order_dict, domain)
    signing.verified_signature(digest + bytes.fromhex(sig_hex[2:]), digest, _PUB)


def test_predictfun_all_four_verified_contracts(monkeypatch: pytest.MonkeyPatch) -> None:
    _block_optional_deps(monkeypatch, "predictefy_exec_core", "eth_account")
    cases = [
        (False, False, PREDICTFUN_CTF_EXCHANGE),
        (True, False, PREDICTFUN_NEG_RISK_CTF_EXCHANGE),
        (False, True, PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE),
        (True, True, PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE),
    ]
    assert PREDICTFUN_CHAIN_ID == 56
    assert PREDICTFUN_DOMAIN_NAME == "predict.fun CTF Exchange"
    assert PREDICTFUN_DOMAIN_VERSION == "1"

    for neg_risk, is_yb, expected in cases:
        assert predictfun_exchange_address(neg_risk, is_yb) == expected
        with PredictfunDirectAdapter(
            private_key_hex=KEY_HEX, api_key="pf-key", auth_token="pf-jwt", is_yield_bearing=is_yb,
        ) as adapter:
            order = _order(f"pf-{neg_risk}-{is_yb}", market_id="pf-mkt", side="buy", price=0.4, size=5)
            spec = _spec(
                "predictfun", market_id="pf-mkt", exchange_contract=expected,
                neg_risk=neg_risk, fee_rate_bps=250,
            )
            req = adapter.sign_order(order, spec, salt=7)
            assert req.method == "POST"
            assert req.path == "/v1/orders"
            assert req.headers["x-api-key"] == "pf-key"
            assert req.headers["Authorization"] == "Bearer pf-jwt"
            assert req.body is not None
            payload = json.loads(req.body)["data"]
            assert payload["strategy"] == "LIMIT"
            assert payload["pricePerShare"] == str(4 * 10**17)
            wire_o = payload["order"]
            assert wire_o["makerAmount"] == str(2 * 10**18)
            assert wire_o["takerAmount"] == str(5 * 10**18)
            assert wire_o["feeRateBps"] == "250"
            assert type(wire_o["side"]) is int and wire_o["side"] == 0
            assert type(wire_o["signatureType"]) is int and wire_o["signatureType"] == 0
            sig = wire_o.pop("signature")
            _recover_wire_order(
                wire_o, sig,
                {"name": PREDICTFUN_DOMAIN_NAME, "version": PREDICTFUN_DOMAIN_VERSION,
                 "chainId": PREDICTFUN_CHAIN_ID, "verifyingContract": expected},
            )

    # Extra override (camelCase and snake_case), conflict, non-bool, and wrong exchange_contract.
    with PredictfunDirectAdapter(private_key_hex=KEY_HEX, api_key="pf-key", auth_token="pf-jwt", is_yield_bearing=False) as adapter:
        req = adapter.sign_order(_order("pf-ov1"), _spec("predictfun", neg_risk=True, extra={"isYieldBearing": True}), salt=1)
        assert req.body is not None
        o1 = json.loads(req.body)["data"]["order"]
        sig1 = o1.pop("signature")
        _recover_wire_order(
            {**o1, "side": 0, "signatureType": 0}, sig1,
            {"name": PREDICTFUN_DOMAIN_NAME, "version": PREDICTFUN_DOMAIN_VERSION,
             "chainId": 56, "verifyingContract": PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE},
        )
        with pytest.raises(ValueError):
            adapter.sign_order(_order("pf-bad1"), _spec("predictfun", extra={"isYieldBearing": True, "is_yield_bearing": False}), salt=1)
        with pytest.raises(ValueError):
            adapter.sign_order(_order("pf-bad2"), _spec("predictfun", extra={"isYieldBearing": "yes"}), salt=1)
        with pytest.raises(ValueError):
            adapter.sign_order(_order("pf-bad3"), _spec("predictfun", neg_risk=False, exchange_contract=PREDICTFUN_NEG_RISK_CTF_EXCHANGE), salt=1)
        with pytest.raises(ValueError):
            adapter.sign_order(_order("pf-bad4"), _spec("predictfun", exchange_contract=LIMITLESS_EXCHANGE), salt=1)
    with pytest.raises(ValueError):
        predictfun_exchange_address(1, False)  # type: ignore[arg-type]


def test_limitless_and_opinion_wire_formats_and_hmac(monkeypatch: pytest.MonkeyPatch) -> None:
    _block_optional_deps(monkeypatch, "predictefy_exec_core", "eth_account")
    assert (LIMITLESS_CHAIN_ID, LIMITLESS_DOMAIN_NAME, LIMITLESS_DOMAIN_VERSION, LIMITLESS_ORIGIN) == (
        8453, "Limitless CTF Exchange", "1", "https://api.limitless.exchange",
    )
    assert (OPINION_CHAIN_ID, OPINION_DOMAIN_NAME, OPINION_DOMAIN_VERSION, OPINION_ORIGIN) == (
        56, "OPINION CTF Exchange", "1", "https://openapi.opinion.trade",
    )

    with LimitlessDirectAdapter(
        private_key_hex=KEY_HEX, verifying_contract=LIMITLESS_EXCHANGE,
        api_key="lm-key", api_secret=API_SECRET_B64, owner_id=OWNER_ID, now_ms=lambda: TS_MS,
    ) as lim:
        assert lim.address == MAKER
        assert not lim.uses_native
        order = _order("lm-1", market_id="btc-up", side="sell", price=0.25, size=8.0)
        spec = _spec("limitless", market_id="btc-up", exchange_contract=LIMITLESS_EXCHANGE, fee_rate_bps=50)
        req = lim.sign_order(order, spec, salt=99)
        assert req.method == "POST" and req.path == "/orders" and req.body is not None
        expected_stamp = "2023-11-14T22:13:20.123Z"
        expected_sig = base64.b64encode(
            hmac.digest(b"limitless-secret-bytes", f"{expected_stamp}\nPOST\n/orders\n{req.body}".encode(), "sha256")
        ).decode("ascii")
        assert req.headers["lmts-api-key"] == "lm-key"
        assert req.headers["lmts-timestamp"] == expected_stamp
        assert req.headers["lmts-signature"] == expected_sig
        parsed = json.loads(req.body)
        assert parsed["orderType"] == "GTC" and parsed["marketSlug"] == "btc-up" and parsed["clientOrderId"] == "lm-1"
        wo = parsed["order"]
        assert type(wo["salt"]) is int and type(wo["makerAmount"]) is int and type(wo["takerAmount"]) is int
        assert wo["makerAmount"] == 8_000_000 and wo["takerAmount"] == 2_000_000 and wo["side"] == 1
        assert parsed["ownerId"] == OWNER_ID and wo.pop("price") == 0.25  # price is sent but not signed.
        sig = wo.pop("signature")
        _recover_wire_order(
            wo, sig,
            {"name": LIMITLESS_DOMAIN_NAME, "version": LIMITLESS_DOMAIN_VERSION,
             "chainId": LIMITLESS_CHAIN_ID, "verifyingContract": LIMITLESS_EXCHANGE},
        )
        # Path traversal guard on cancel.
        for bad_id in (".", "..", "", "   "):
            with pytest.raises(ValueError):
                lim.sign_cancel(bad_id)

        creq = lim.sign_cancel("ord/1 2")
        assert creq.method == "DELETE" and creq.path == "/orders/ord%2F1%202" and creq.body is None
        res = lim.parse_order(_resp({"orderId": "ord/1 2", "clientOrderId": "lm-1", "status": "open"}))
        assert res == OrderResult(True, "ord/1 2")
        assert lim.parse_cancel(_resp({"canceled": True}), expected_order_id="ord/1 2") is True
        assert len(lim.registry) == 0

    with OpinionDirectAdapter(
        private_key_hex=KEY_HEX, verifying_contract=OPINION_EXCHANGE,
        api_key="account-key", user_api_key="user-key", now_ms=lambda: TS_MS,
    ) as op:
        order = _order("op-1", market_id="814", side="buy", price=0.00001, size=100.0)
        spec = _spec("opinion", market_id="814", exchange_contract=OPINION_EXCHANGE, tick_size="0.00001", fee_rate_bps=999)
        req = op.sign_order(order, spec, salt=5)
        assert req.method == "POST" and req.path == "/openapi/order" and req.body is not None
        assert req.headers == {"Accept": "application/json", "Content-Type": "application/json", "apikey": "user-key"}
        parsed = json.loads(req.body)
        assert parsed["topicId"] == 814 and parsed["price"] == "0.00001" and parsed["timestamp"] == TS_MS // 1000
        wo = {field: parsed[field] for field in ORDER_FIELDS}
        assert wo["feeRateBps"] == "0"  # Opinion enforces feeRateBps=0 on-chain.
        assert wo["makerAmount"] == str(10**15) and wo["takerAmount"] == str(100 * 10**18)
        _recover_wire_order(
            {**wo, "side": 0, "signatureType": 0}, parsed["signature"],
            {"name": OPINION_DOMAIN_NAME, "version": OPINION_DOMAIN_VERSION,
             "chainId": OPINION_CHAIN_ID, "verifyingContract": OPINION_EXCHANGE},
        )
        # Opinion does not send the client order ID back, so the caller names the order.
        reply = _resp({"errno": 0, "errmsg": "", "result": {"order_data": {"trans_no": "op-o1", "side": 1, "filled": "0/100", "status": 1}}})
        with pytest.raises(ValueError):
            op.parse_order(reply)
        res = op.parse_order(reply, expected_client_order_id="op-1")
        assert res == OrderResult(True, "op-o1")
        creq = op.sign_cancel("op-o1")
        assert creq.method == "POST" and creq.path == "/openapi/order/cancel"
        assert creq.headers == {"Accept": "application/json", "Content-Type": "application/json", "apikey": "user-key"}
        canceled = _resp({"errno": 0, "errmsg": "", "result": {"result": True}})
        assert op.parse_cancel(canceled, expected_order_id="op-o1") is True
        assert len(op.registry) == 0


def test_missing_venue_values_fail_with_a_clear_message(monkeypatch: pytest.MonkeyPatch) -> None:
    _block_optional_deps(monkeypatch, "predictefy_exec_core", "eth_account")
    limitless = {"private_key_hex": KEY_HEX, "verifying_contract": LIMITLESS_EXCHANGE, "api_key": "k", "api_secret": API_SECRET_B64}
    opinion = {"private_key_hex": KEY_HEX, "verifying_contract": OPINION_EXCHANGE, "api_key": "k"}
    predictfun = {"private_key_hex": KEY_HEX, "api_key": "k", "auth_token": "t"}
    with pytest.raises(TypeError, match="owner_id"):
        LimitlessDirectAdapter(**limitless)
    for bad_owner in (None, 0, -1, True, "12345", 1.0, 2**53):
        with pytest.raises(ValueError, match="owner_id must be your numeric Limitless profile id"):
            LimitlessDirectAdapter(**limitless, owner_id=bad_owner)
    with OpinionDirectAdapter(**opinion) as op:
        for bad_market in ("will-it-rain", "0", "-1", "0813", "81.3", str(2**53)):
            with pytest.raises(ValueError, match="numeric Opinion market id"):
                op.sign_order(_order(market_id=bad_market), _spec("opinion", market_id=bad_market), salt=1)
        assert len(op.registry) == 0
    with pytest.raises(ValueError, match="refuses expiration 0"):
        PredictfunDirectAdapter(**predictfun, expiration=0)
    for bad_origin in (
        "https://api.predict.fun/v1", "https://api.predict.fun/",  # path
        "https://api.predict.fun?x=1", "https://api.predict.fun?",  # query
        "https://api.predict.fun#frag",  # fragment
        "https://user:pass@api.predict.fun", "https://user@api.predict.fun",  # credentials
        "http://api.predict.fun", "wss://api.predict.fun",  # not https
        "api.predict.fun", "//api.predict.fun", "",  # no scheme
        "https://", "https://:443",  # no host
        " https://api.predict.fun", "https://api.predict.fun\n", "https://[bad", "https://api.predict.fun:port", None,
    ):
        for adapter, options in (
            (LimitlessDirectAdapter, {**limitless, "owner_id": OWNER_ID}), (OpinionDirectAdapter, opinion), (PredictfunDirectAdapter, predictfun),
        ):
            with pytest.raises(ValueError, match="only https and the host"):
                adapter(**options, origin=bad_origin)
    with PredictfunDirectAdapter(**predictfun, origin="https://proxy.example:8443") as pf:
        assert pf.origin == "https://proxy.example:8443"


def test_predictfun_refuses_digits_that_the_venue_would_cut(monkeypatch: pytest.MonkeyPatch) -> None:
    _block_optional_deps(monkeypatch, "predictefy_exec_core", "eth_account")
    with PredictfunDirectAdapter(private_key_hex=KEY_HEX, api_key="k", auth_token="t") as pf:
        spec = _spec("predictfun", tick_size="0.0001", min_order_size="0.01")
        for name, price, size, ok in (
            ("price", 0.123, 10, True), ("price", 0.0123, 10, True), ("price", 0.1234, 10, False),
            ("size", 0.5, 12345, True), ("size", 0.5, 123.45, True), ("size", 0.5, 1234500, True),
            ("size", 0.5, 123456, False), ("size", 0.5, 123.456, False),
        ):
            order = _order(f"{name}-{price}-{size}", price=price, size=size)
            if ok:
                pf.sign_order(order, spec, salt=1)
                continue
            with pytest.raises(ValueError, match=f"Predict.fun accepts at most [35] significant digits in the {name}"):
                pf.sign_order(order, spec, salt=1)
            assert pf.registry.get(order.id) is None


def test_predictfun_digit_check_is_immune_to_caller_decimal_precision(monkeypatch: pytest.MonkeyPatch) -> None:
    _block_optional_deps(monkeypatch, "predictefy_exec_core", "eth_account")
    spec = _spec("predictfun", tick_size="0.0001", min_order_size="0.01")
    with PredictfunDirectAdapter(private_key_hex=KEY_HEX, api_key="k", auth_token="t") as pf:
        with decimal.localcontext() as ctx:
            ctx.prec = 5
            pf.sign_order(_order("ok-size", price=0.5, size=12345), spec, salt=1)
            for bad_size in (123456, 123.456):
                order = _order(f"bad-size-{bad_size}", price=0.5, size=bad_size)
                with pytest.raises(ValueError, match="Predict.fun accepts at most 5 significant digits in the size"):
                    pf.sign_order(order, spec, salt=2)
                assert pf.registry.get(order.id) is None
        with decimal.localcontext() as ctx:
            ctx.prec = 3
            pf.sign_order(_order("ok-price", price=0.123, size=10), spec, salt=3)
            bad_price_order = _order("bad-price", price=0.1234, size=10)
            with pytest.raises(ValueError, match="Predict.fun accepts at most 3 significant digits in the price"):
                pf.sign_order(bad_price_order, spec, salt=4)
            assert pf.registry.get(bad_price_order.id) is None


def test_native_autodiscovery_abi_check_and_ownership(monkeypatch: pytest.MonkeyPatch) -> None:
    FakeNativeCtfSigner.instances.clear()
    _block_optional_deps(monkeypatch, "eth_account")
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", _make_fake_exec_core())

    with LimitlessDirectAdapter(
        private_key_hex=KEY_HEX, verifying_contract=LIMITLESS_EXCHANGE,
        api_key="lm-key", api_secret=API_SECRET_B64, owner_id=OWNER_ID, now_ms=lambda: TS_MS,
    ) as lim:
        assert lim.uses_native
        assert len(FakeNativeCtfSigner.instances) == 1
        native_inst = FakeNativeCtfSigner.instances[0]
        # Python private key buffer is wiped immediately once native signer takes over.
        assert all(b == 0 for b in lim._signer._key)
        lim.sign_order(_order("n-1"), _spec("limitless"), salt=1)
        assert len(native_inst.calls) == 1
        lim.close()
        lim.close()  # idempotent
        assert native_inst.closed == 1

    # ABI mismatch falls back cleanly.
    FakeNativeCtfSigner.instances.clear()
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", _make_fake_exec_core(abi=ABI_VERSION + 1))
    with CtfDirectSigner(KEY_HEX) as s:
        assert not s.uses_native and not FakeNativeCtfSigner.instances
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", _make_fake_exec_core(rlen=RECORD_LEN + 1))
    with CtfDirectSigner(KEY_HEX) as s:
        assert not s.uses_native and not FakeNativeCtfSigner.instances

    # Borrowed instance is NOT closed by adapter.close().
    borrowed = FakeNativeCtfSigner(KEY_HEX)
    s_borrowed = CtfDirectSigner(KEY_HEX, native_signer=borrowed)
    assert s_borrowed.uses_native
    s_borrowed.close()
    assert borrowed.closed == 0
    borrowed.close()
    assert borrowed.closed == 1

    # Closed native instance fails closed before calling sign_order.
    with pytest.raises(RuntimeError):
        s_preclosed = CtfDirectSigner(KEY_HEX, native_signer=borrowed)
        try:
            s_preclosed.sign_order(
                {"salt": "1", "maker": MAKER, "signer": MAKER, "taker": ZERO_ADDRESS, "tokenId": "1",
                 "makerAmount": "5", "takerAmount": "10", "expiration": "0", "nonce": "0",
                 "feeRateBps": "0", "side": 0, "signatureType": 0},
                {"name": LIMITLESS_DOMAIN_NAME, "version": "1", "chainId": 8453, "verifyingContract": LIMITLESS_EXCHANGE},
            )
        finally:
            s_preclosed.close()

    # Mismatched native address rejects AND closes owned signer.
    class WrongAddrNative(FakeNativeCtfSigner):
        def __init__(self, key_hex: str) -> None:
            super().__init__(key_hex)
            self.address = OTHER_ADDR

    FakeNativeCtfSigner.instances.clear()
    with pytest.raises(ValueError):
        CtfDirectSigner(KEY_HEX, native_signer=WrongAddrNative)
    assert FakeNativeCtfSigner.instances[0].closed == 1

    # Bad native digest/signature fails closed.
    bad_inst = FakeNativeCtfSigner(KEY_HEX)
    bad_inst.override_output = {"digest": "0x" + "00" * 32, "signature": "0x" + "ab" * 65}
    with CtfDirectSigner(KEY_HEX, native_signer=bad_inst) as s_bad:
        with pytest.raises(ValueError):
            s_bad.sign_order(
                {"salt": "1", "maker": MAKER, "signer": MAKER, "taker": ZERO_ADDRESS, "tokenId": "1",
                 "makerAmount": "5", "takerAmount": "10", "expiration": "0", "nonce": "0",
                 "feeRateBps": "0", "side": 0, "signatureType": 0},
                {"name": LIMITLESS_DOMAIN_NAME, "version": "1", "chainId": 8453, "verifyingContract": LIMITLESS_EXCHANGE},
            )


def test_eth_account_fallback_path(monkeypatch: pytest.MonkeyPatch) -> None:
    _block_optional_deps(monkeypatch, "predictefy_exec_core")
    seen: list[tuple[bytes, dict[str, Any], dict[str, Any], dict[str, Any]]] = []

    class FakeAccount:
        @staticmethod
        def sign_typed_data(key: bytes, dom: dict[str, Any], types: dict[str, Any], msg: dict[str, Any]) -> Any:
            seen.append((key, dom, types, msg))
            ord_str = {k: str(v) if k in ("salt", "tokenId", "makerAmount", "takerAmount", "expiration", "nonce", "feeRateBps") else v for k, v in msg.items()}
            digest = ctf_order_digest(ord_str, dom)
            sig = signing.sign(bytearray(key), digest)
            return SimpleNamespace(message_hash=digest, signature=sig)

    monkeypatch.setitem(sys.modules, "eth_account", SimpleNamespace(Account=FakeAccount))
    with OpinionDirectAdapter(
        private_key_hex=KEY_HEX, verifying_contract=OPINION_EXCHANGE, api_key="op-k", now_ms=lambda: TS_MS,
    ) as op:
        assert not op.uses_native
        op.sign_order(_order("ea-1", price=0.5, size=2.0), _spec("opinion"), salt=11)
        assert len(seen) == 1
        assert seen[0][0] == bytes.fromhex(KEY_HEX[2:])
        assert type(seen[0][3]["salt"]) is int and type(seen[0][3]["makerAmount"]) is int

    # Legacy messageHash attribute also works; wrong digest or raised exception scrubs secret error chain.
    class BadDigestAccount:
        @staticmethod
        def sign_typed_data(key: bytes, dom: dict[str, Any], types: dict[str, Any], msg: dict[str, Any]) -> Any:
            return SimpleNamespace(messageHash=b"\x00" * 32, signature=b"\x01" * 65)

    monkeypatch.setitem(sys.modules, "eth_account", SimpleNamespace(Account=BadDigestAccount))
    with CtfDirectSigner(KEY_HEX) as s:
        with pytest.raises(ValueError, match="CTF fallback signing failed") as exc:
            s.sign_order(
                {"salt": "1", "maker": MAKER, "signer": MAKER, "taker": ZERO_ADDRESS, "tokenId": "1",
                 "makerAmount": "5", "takerAmount": "10", "expiration": "0", "nonce": "0",
                 "feeRateBps": "0", "side": 0, "signatureType": 0},
                {"name": OPINION_DOMAIN_NAME, "version": "1", "chainId": 56, "verifyingContract": OPINION_EXCHANGE},
            )
        assert exc.value.__cause__ is None and exc.value.__context__ is None


def test_conflicting_token_ids_rejected_before_signing(monkeypatch: pytest.MonkeyPatch) -> None:
    _block_optional_deps(monkeypatch, "eth_account")
    native = FakeNativeCtfSigner(KEY_HEX)
    with LimitlessDirectAdapter(
        private_key_hex=KEY_HEX, verifying_contract=LIMITLESS_EXCHANGE,
        api_key="lm-key", api_secret=API_SECRET_B64, owner_id=OWNER_ID, native_signer=native, now_ms=lambda: TS_MS,
    ) as lim:
        # Matching snake_case and camelCase succeed.
        lim.sign_order(_order("tok-ok1"), _spec("limitless", extra={"token_id": TOKEN_ID}), salt=1)
        lim.sign_order(_order("tok-ok2"), _spec("limitless", extra={"tokenId": int(TOKEN_ID)}), salt=2)
        assert len(native.calls) == 2

        bad_extras: list[dict[str, Any]] = [
            {"token_id": "999"},
            {"tokenId": "999"},
            {"token_id": TOKEN_ID, "tokenId": "999"},
            {"token_id": ""},
            {"token_id": "0" + TOKEN_ID},
            {"token_id": True},
            {"token_id": -1},
            {"token_id": 1.5},
            {"token_id": str(1 << 256)},
        ]
        for idx, extra in enumerate(bad_extras):
            with pytest.raises(ValueError):
                lim.sign_order(_order(f"tok-bad-{idx}"), _spec("limitless", extra=extra), salt=3)
        assert len(native.calls) == 2


def test_exact_price_precision_and_no_rounding_inflation(monkeypatch: pytest.MonkeyPatch) -> None:
    _block_optional_deps(monkeypatch, "eth_account")
    native = FakeNativeCtfSigner(KEY_HEX)
    with LimitlessDirectAdapter(
        private_key_hex=KEY_HEX, verifying_contract=LIMITLESS_EXCHANGE,
        api_key="lm-key", api_secret=API_SECRET_B64, owner_id=OWNER_ID, native_signer=native, now_ms=lambda: TS_MS,
    ) as lim:
        # Exact 6-decimal price and exact 6dp scaled cash/shares succeed with zero inflation.
        req = lim.sign_order(
            _order("px-ok", price=0.123456, size=1.0),
            _spec("limitless", tick_size="0.000001"),
            salt=1,
        )
        assert req.body is not None
        wo = json.loads(req.body)["order"]
        assert wo["makerAmount"] == 123_456 and wo["takerAmount"] == 1_000_000
        assert Fraction(wo["makerAmount"], wo["takerAmount"]) == Fraction("0.123456")

        bad_cases: list[tuple[Any, Any, str, str]] = [
            (0.1234567, 1.0, "0.000001", "1"),       # >6 decimals
            (0.12345, 1.0, "0.0001", "1"),           # off tick
            (0.1 + 0.2, 10.0, "0.01", "1"),          # IEEE-754 artifact 0.30000000000000004
            (0.5, 1.0000005, "0.01", "1"),           # fractional share rounding on 6dp
            (0.5, 1.000001, "0.01", "1"),            # fractional cash rounding on 6dp
            (0.5, 0.5, "0.01", "1"),                 # below min_order_size
            (0.0, 1.0, "0.01", "1"),                 # zero price
            (1.0, 1.0, "0.01", "1"),                 # price == 1
            (-0.5, 1.0, "0.01", "1"),                # negative price
            (math.nan, 1.0, "0.01", "1"),            # NaN
            (math.inf, 1.0, "0.01", "1"),            # Inf
            (0.5, math.inf, "0.01", "1"),            # Inf size
            (0.5, math.nan, "0.01", "1"),            # NaN size
            (True, 1.0, "0.01", "1"),                # bool price
            (0.5, True, "0.01", "1"),                # bool size
            (0.5, 1.0, "0.0000001", "1"),            # 7-decimal tick_size
            (0.5, 1.0, "0", "1"),                    # zero tick_size
        ]
        for idx, (px, sz, tick, min_sz) in enumerate(bad_cases):
            with pytest.raises(ValueError):
                lim.sign_order(
                    DirectOrder(f"px-bad-{idx}", "813", TOKEN_ID, "buy", px, sz),
                    _spec("limitless", tick_size=tick, min_order_size=min_sz),
                    salt=2,
                )
        assert len(native.calls) == 1


def test_predictfun_onchain_cancel_finality_and_registry(monkeypatch: pytest.MonkeyPatch) -> None:
    _block_optional_deps(monkeypatch, "predictefy_exec_core", "eth_account")
    with PredictfunDirectAdapter(
        private_key_hex=KEY_HEX, api_key="pf-k", auth_token="pf-tok", max_pending_orders=1,
    ) as pf:
        o1 = _order("pf-c1", market_id="pf-m", price=0.5, size=2.0)
        pf.sign_order(o1, _spec("predictfun", market_id="pf-m"), salt=1)

        # Duplicate clientOrderId and no-eviction capacity enforcement.
        with pytest.raises(ValueError):
            pf.sign_order(o1, _spec("predictfun", market_id="pf-m"), salt=2)
        with pytest.raises(ValueError):
            pf.sign_order(_order("pf-c2", market_id="pf-m", price=0.5, size=2.0), _spec("predictfun", market_id="pf-m"), salt=2)

        # Receipt identity mismatch fails closed (wrong marketId).
        with pytest.raises(ValueError):
            pf.parse_order(_resp({"orderId": "pf-o1", "clientOrderId": "pf-c1", "status": "open", "marketId": "other"}))

        assert pf.parse_order(_resp({"orderId": "pf-o1", "clientOrderId": "pf-c1", "status": "open"})) == OrderResult(True, "pf-o1")
        pf.sign_cancel("pf-o1")

        # Off-chain-only cancels MUST fail closed for Predict.fun!
        for unconfirmed in (
            {"canceled": ["pf-o1"]},
            {"canceled": True, "orderIds": ["pf-o1"], "onChainCanceled": False},
            {"canceled": ["pf-o1"], "txHash": TX_HASH, "settlementStatus": "pending"},
            {"canceled": ["pf-o1"], "txHash": TX_HASH},
        ):
            with pytest.raises(ValueError):
                pf.parse_cancel(_resp(unconfirmed), expected_order_id="pf-o1")

        # Confirmed on-chain cancel via txHash + settlementStatus succeeds and releases registry.
        assert pf.parse_cancel(_resp({"canceled": ["pf-o1"], "txHash": TX_HASH, "settlementStatus": "canceled"}), expected_order_id="pf-o1") is True
        assert len(pf.registry) == 0

        # Also accept explicit onChainCanceled: True.
        o2 = _order("pf-c2", market_id="pf-m", price=0.5, size=2.0)
        pf.sign_order(o2, _spec("predictfun", market_id="pf-m"), salt=3)
        assert pf.parse_order(_resp({"orderId": "pf-o2", "clientOrderId": "pf-c2", "status": "open"})) == OrderResult(True, "pf-o2")
        pf.sign_cancel("pf-o2")
        assert pf.parse_cancel(_resp({"canceled": ["pf-o2"], "onChainCanceled": True}), expected_order_id="pf-o2") is True
        assert len(pf.registry) == 0

        # Partial fill followed by cancel receipt via _ctf_receipt requires on-chain proof on Predict.fun.
        o3 = _order("pf-c3", market_id="pf-m", price=0.5, size=4.0)
        pf.sign_order(o3, _spec("predictfun", market_id="pf-m"), salt=4)
        for unconfirmed_ord in (
            {
                "orderId": "pf-o3", "clientOrderId": "pf-c3", "status": "partial_fill_canceled",
                "fills": [{"fillId": "f1", "size": "2", "price": "0.45"}],
            },
            {
                "orderId": "pf-o3", "clientOrderId": "pf-c3", "status": "partial_fill_canceled",
                "onChainCanceled": False, "fills": [{"fillId": "f1", "size": "2", "price": "0.45"}],
            },
            {
                "orderId": "pf-o3", "clientOrderId": "pf-c3", "status": "partial_fill_canceled",
                "txHash": TX_HASH, "fills": [{"fillId": "f1", "size": "2", "price": "0.45"}],
            },
            {
                "orderId": "pf-o3", "clientOrderId": "pf-c3", "status": "partial_fill_canceled",
                "txHash": TX_HASH, "settlementStatus": "pending",
                "fills": [{"fillId": "f1", "size": "2", "price": "0.45"}],
            },
        ):
            with pytest.raises(ValueError):
                pf.parse_order(_resp(unconfirmed_ord))
            assert len(pf.registry) == 1  # binding kept on unconfirmed cancel

        res = pf.parse_order(_resp({
            "orderId": "pf-o3", "clientOrderId": "pf-c3", "status": "partial_fill_canceled",
            "onChainCanceled": True,
            "fills": [{"fillId": "f1", "size": "2", "price": "0.45"}],
        }))
        assert res == OrderResult(True, "pf-o3", (Fill("f1", 2.0, 0.45),))
        assert len(pf.registry) == 0  # confirmed on-chain cancel released

        # Full canceled status on parse_order also requires on-chain proof on Predict.fun.
        o4 = _order("pf-c4", market_id="pf-m", price=0.5, size=2.0)
        pf.sign_order(o4, _spec("predictfun", market_id="pf-m"), salt=5)
        for unconfirmed_full in (
            {"orderId": "pf-o4", "clientOrderId": "pf-c4", "status": "canceled"},
            {"orderId": "pf-o4", "clientOrderId": "pf-c4", "status": "canceled", "onChainCanceled": False},
            {"orderId": "pf-o4", "clientOrderId": "pf-c4", "status": "canceled", "txHash": TX_HASH},
            {"orderId": "pf-o4", "clientOrderId": "pf-c4", "status": "canceled", "txHash": TX_HASH, "settlementStatus": "pending"},
        ):
            with pytest.raises(ValueError):
                pf.parse_order(_resp(unconfirmed_full))
            assert len(pf.registry) == 1
        assert pf.parse_order(_resp({
            "orderId": "pf-o4", "clientOrderId": "pf-c4", "status": "canceled",
            "txHash": TX_HASH, "settlementStatus": "canceled",
        })) == OrderResult(False, "pf-o4")
        assert len(pf.registry) == 0

        o5 = _order("pf-c5", market_id="pf-m", price=0.5, size=2.0)
        pf.sign_order(o5, _spec("predictfun", market_id="pf-m"), salt=6)
        assert pf.parse_order(_resp({
            "orderId": "pf-o5", "clientOrderId": "pf-c5", "status": "canceled",
            "onChainCanceled": True,
        })) == OrderResult(False, "pf-o5")
        assert len(pf.registry) == 0

        # Nested envelope with unconfirmed canceled status also fails closed without releasing.
        o6 = _order("pf-c6", market_id="pf-m", price=0.5, size=2.0)
        pf.sign_order(o6, _spec("predictfun", market_id="pf-m"), salt=7)
        with pytest.raises(ValueError):
            pf.parse_order(_resp({"data": {"order": {"orderId": "pf-o6", "clientOrderId": "pf-c6", "status": "canceled"}}}))
        assert len(pf.registry) == 1
        assert pf.parse_order(_resp({
            "onChainCanceled": True,
            "data": {"order": {"orderId": "pf-o6", "clientOrderId": "pf-c6", "status": "canceled"}},
        })) == OrderResult(False, "pf-o6")
        assert len(pf.registry) == 0


def test_close_zeroization_pickle_and_reentrant_close_guards(monkeypatch: pytest.MonkeyPatch) -> None:
    _block_optional_deps(monkeypatch, "predictefy_exec_core", "eth_account")
    # Limitless secret zeroization and pickle block.
    lim = LimitlessDirectAdapter(
        private_key_hex=KEY_HEX, verifying_contract=LIMITLESS_EXCHANGE,
        api_key="lm-key", api_secret=API_SECRET_B64, owner_id=OWNER_ID, now_ms=lambda: TS_MS,
    )
    with pytest.raises(TypeError):
        pickle.dumps(lim)
    key_buf, sec_buf = lim._signer._key, lim._api_secret
    lim.sign_order(_order("cl-1"), _spec("limitless"), salt=1)
    lim.close()
    lim.close()
    assert all(b == 0 for b in key_buf) and all(b == 0 for b in sec_buf)
    assert lim._api_key == "" and len(lim.registry) == 0
    with pytest.raises(RuntimeError):
        lim.sign_order(_order("cl-2"), _spec("limitless"), salt=2)
    with pytest.raises(RuntimeError):
        lim.sign_cancel("o-1")

    # Predict.fun auth_token zeroization.
    pf = PredictfunDirectAdapter(private_key_hex=KEY_HEX, api_key="pf-k", auth_token="secret-jwt")
    tok_buf = pf._auth_token
    pf.close()
    assert all(b == 0 for b in tok_buf) and pf._api_key == ""

    # Re-entrant close during native.sign_order fails closed and leaves registry empty.
    native = FakeNativeCtfSigner(KEY_HEX)
    op = OpinionDirectAdapter(
        private_key_hex=KEY_HEX, verifying_contract=OPINION_EXCHANGE,
        api_key="op-k", native_signer=native, now_ms=lambda: TS_MS,
    )
    native.on_sign = op.close
    with pytest.raises(RuntimeError):
        op.sign_order(_order("race-1"), _spec("opinion"), salt=1)
    assert len(op.registry) == 0 and op._closed and op._api_key == ""

    # Re-entrant close during Limitless timestamp callback releases registered order.
    holder: dict[str, LimitlessDirectAdapter] = {}
    calls = 0

    def closing_clock() -> int:
        nonlocal calls
        calls += 1
        holder["a"].close()
        return TS_MS

    lim2 = LimitlessDirectAdapter(
        private_key_hex=KEY_HEX, verifying_contract=LIMITLESS_EXCHANGE,
        api_key="lm-key", api_secret=API_SECRET_B64, owner_id=OWNER_ID, now_ms=closing_clock,
    )
    holder["a"] = lim2
    with pytest.raises(ValueError):
        lim2.sign_order(_order("race-2"), _spec("limitless"), salt=1)
    assert calls == 1 and len(lim2.registry) == 0

    # Cross-thread concurrent sign_order and close race.
    pf2 = PredictfunDirectAdapter(private_key_hex=KEY_HEX, api_key="pf-k", auth_token="jwt")
    errors: list[BaseException] = []

    def worker() -> None:
        for i in range(25):
            try:
                pf2.sign_order(_order(f"t-{i}"), _spec("predictfun"), salt=i + 1)
            except RuntimeError:
                return
            except BaseException as exc:
                errors.append(exc)
                return

    t = threading.Thread(target=worker)
    t.start()
    pf2.close()
    t.join(timeout=5)
    assert not t.is_alive() and not errors and len(pf2.registry) == 0


def test_adversarial_boundaries_and_init_failures(monkeypatch: pytest.MonkeyPatch) -> None:
    _block_optional_deps(monkeypatch, "predictefy_exec_core", "eth_account")
    # Invalid keys / credentials.
    for bad_key in ("", "0x1234", "0x" + "00" * 32, "0x" + "ff" * 32, None):
        with pytest.raises(ValueError):
            CtfDirectSigner(bad_key)  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        LimitlessDirectAdapter(private_key_hex=KEY_HEX, verifying_contract=ZERO_ADDRESS, api_key="k", api_secret=API_SECRET_B64, owner_id=OWNER_ID)
    with pytest.raises(ValueError):
        LimitlessDirectAdapter(private_key_hex=KEY_HEX, verifying_contract="", api_key="k", api_secret=API_SECRET_B64, owner_id=OWNER_ID)
    with pytest.raises(ValueError):
        OpinionDirectAdapter(private_key_hex=KEY_HEX, verifying_contract="", api_key="k")
    with pytest.raises(ValueError):
        LimitlessDirectAdapter(private_key_hex=KEY_HEX, verifying_contract=LIMITLESS_EXCHANGE, api_key="k", api_secret="not-b64!!!", owner_id=OWNER_ID)
    with pytest.raises(ValueError):
        OpinionDirectAdapter(private_key_hex=KEY_HEX, verifying_contract=OPINION_EXCHANGE, api_key="   ")
    with pytest.raises(ValueError):
        PredictfunDirectAdapter(private_key_hex=KEY_HEX, api_key="k", auth_token="   ")
    with pytest.raises(ValueError):
        PredictfunDirectAdapter(private_key_hex="bad", api_key="k", auth_token="tok")

    # Domain / order boundary validation on ctf_order_digest.
    good_order = {
        "salt": "1", "maker": MAKER, "signer": MAKER, "taker": ZERO_ADDRESS, "tokenId": "1",
        "makerAmount": "5", "takerAmount": "10", "expiration": "0", "nonce": "0",
        "feeRateBps": "0", "side": 0, "signatureType": 0,
    }
    good_domain = {"name": "Limitless CTF Exchange", "version": "1", "chainId": 8453, "verifyingContract": LIMITLESS_EXCHANGE}
    assert len(ctf_order_digest(good_order, good_domain)) == 32
    for bad_dom in (
        None,
        {**good_domain, "chainId": True},
        {**good_domain, "chainId": 0},
        {**good_domain, "verifyingContract": ZERO_ADDRESS},
        {**good_domain, "extra": 1},
    ):
        with pytest.raises(ValueError):
            ctf_order_digest(good_order, bad_dom)  # type: ignore[arg-type]
    for bad_ord in (
        None,
        {**good_order, "signer": OTHER_ADDR},
        {**good_order, "signatureType": 1},
        {**good_order, "side": True},
        {**good_order, "makerAmount": "0"},
        {**good_order, "extra": 1},
    ):
        with pytest.raises(ValueError):
            ctf_order_digest(bad_ord, good_domain)  # type: ignore[arg-type]

    # Wrong venue or spec version rejected before signing.
    with OpinionDirectAdapter(private_key_hex=KEY_HEX, verifying_contract=OPINION_EXCHANGE, api_key="k") as op:
        with pytest.raises(ValueError):
            op.sign_order(_order("v1"), _spec("limitless"), salt=1)
        with pytest.raises(ValueError):
            op.sign_order(_order("v2"), replace(_spec("opinion"), version=2), salt=1)
        with pytest.raises(ValueError):
            op.sign_order(_order("v3"), _spec("opinion", market_id="other"), salt=1)
        # Explicit binding passed to parse_order / parse_cancel works seamlessly.
        o = _order("b-1", market_id="815", price=0.5, size=2.0)
        req = op.sign_order(o, _spec("opinion", market_id="815"), salt=9)
        assert req.body is not None
        sig = json.loads(req.body)["signature"]
        binding = SubmittedCtfOrderBinding(
            client_order_id="b-1", token_id=TOKEN_ID, maker=MAKER, side="buy",
            price=Fraction("0.5"), quantity=Fraction(2), salt="9", signature=sig, market_id="815",
        )
        assert op.parse_order(_resp({"orderId": "bo-1", "clientOrderId": "b-1", "status": "open"}), binding=binding) == OrderResult(True, "bo-1")
        op.sign_cancel("bo-1")
        assert op.parse_cancel(_resp({"canceled": True, "orderIds": ["bo-1"]}), expected_order_id="bo-1") is True


def test_init_failure_never_leaks_signer_or_key(monkeypatch: pytest.MonkeyPatch) -> None:
    _block_optional_deps(monkeypatch, "predictefy_exec_core", "eth_account")
    FakeNativeCtfSigner.instances.clear()

    # Invalid configuration fails BEFORE instantiating an owned native signer.
    bad_kwargs: list[dict[str, Any]] = [
        {"verifying_contract": ZERO_ADDRESS},
        {"verifying_contract": "0x1234"},
        {"fee_rate_bps": 10001},
        {"fee_rate_bps": -1},
        {"expiration": -1},
        {"nonce": True},
        {"chain_id": 0},
        {"domain_name": ""},
        {"domain_version": ""},
        {"max_pending_orders": 0},
    ]
    for kw in bad_kwargs:
        params: dict[str, Any] = {
            "private_key_hex": KEY_HEX, "verifying_contract": LIMITLESS_EXCHANGE,
            "api_key": "lm-k", "api_secret": API_SECRET_B64, "owner_id": OWNER_ID, "native_signer": FakeNativeCtfSigner,
        }
        params.update(kw)
        with pytest.raises(ValueError):
            LimitlessDirectAdapter(**params)
    assert FakeNativeCtfSigner.instances == []

    # Post-signer init failure inside _BaseCtfDirectAdapter closes signer and wipes key buffer.
    from predictefy.direct import ctf_venues

    created: list[CtfDirectSigner] = []
    real_signer = CtfDirectSigner

    class ExplodingAddrSigner(real_signer):  # type: ignore[misc]
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            super().__init__(*args, **kwargs)
            created.append(self)

        @property
        def address(self) -> str:
            raise RuntimeError("boom after signer init")

    monkeypatch.setattr(ctf_venues, "CtfDirectSigner", ExplodingAddrSigner)
    with pytest.raises(RuntimeError, match="boom after signer init"):
        LimitlessDirectAdapter(
            private_key_hex=KEY_HEX, verifying_contract=LIMITLESS_EXCHANGE,
            api_key="lm-k", api_secret=API_SECRET_B64, owner_id=OWNER_ID, native_signer=FakeNativeCtfSigner,
        )
    assert len(created) == 1
    assert created[0].is_closed
    assert all(b == 0 for b in created[0]._key)
    assert len(FakeNativeCtfSigner.instances) == 1
    assert FakeNativeCtfSigner.instances[0].closed == 1


def test_limitless_base64_alphabet_consistency(monkeypatch: pytest.MonkeyPatch) -> None:
    _block_optional_deps(monkeypatch, "predictefy_exec_core", "eth_account")
    raw_secret = bytes(range(248, 256)) + b"\x00\x01\x02\x3e\x3f\xfb\xfe\xff"
    std_padded = base64.b64encode(raw_secret).decode("ascii")
    std_unpadded = std_padded.rstrip("=")
    url_padded = base64.urlsafe_b64encode(raw_secret).decode("ascii")
    url_unpadded = url_padded.rstrip("=")
    assert ("+" in std_padded or "/" in std_padded) and ("-" in url_padded or "_" in url_padded)

    for secret in (std_padded, std_unpadded, url_padded, url_unpadded):
        with LimitlessDirectAdapter(
            private_key_hex=KEY_HEX, verifying_contract=LIMITLESS_EXCHANGE,
            api_key="lm-key", api_secret=secret, owner_id=OWNER_ID, now_ms=lambda: TS_MS,
        ) as lim:
            assert bytes(lim._api_secret) == raw_secret
            req = lim.sign_cancel("ord-b64")
            stamp = "2023-11-14T22:13:20.123Z"
            expected = base64.b64encode(
                hmac.digest(raw_secret, f"{stamp}\nDELETE\n/orders/ord-b64\n".encode(), "sha256")
            ).decode("ascii")
            assert req.headers["lmts-signature"] == expected

    # Reject mixed standard + URL-safe alphabets, truncated padding, impossible lengths, empty, padding-only.
    mixed = std_unpadded.replace("+", "-", 1) if "+" in std_unpadded else std_unpadded.replace("/", "_", 1)
    assert mixed != std_unpadded and mixed != url_unpadded
    for bad_secret in (mixed, "YWJjZA=", "YWJjZ", "", "==", "not-b64!!!"):
        with pytest.raises(ValueError):
            LimitlessDirectAdapter(
                private_key_hex=KEY_HEX, verifying_contract=LIMITLESS_EXCHANGE,
                api_key="lm-key", api_secret=bad_secret, owner_id=OWNER_ID, now_ms=lambda: TS_MS,
            )
