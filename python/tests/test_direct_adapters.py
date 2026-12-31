"""Offline parity, failure boundaries and credential lifetime for Direct signers."""
from __future__ import annotations

import base64
import hmac
import json
import pickle
import sys
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

import predictefy
from predictefy import PolymarketMaxPusdApprovalRequiredError, PredictefyError
from predictefy.direct import (
    ActiveLease,
    DirectOrder,
    DirectSession,
    DirectSessionError,
    DirectWal,
    Fill,
    KalshiDirectAdapter,
    MarketExecutionSpecPayload,
    OrderResult,
    PolymarketDirectAdapter,
    VenueResponse,
)
from predictefy.direct import _polymarket_signing as signing
from predictefy.direct.drop_copy import DropCopyBatcher
from predictefy.direct.polymarket_adapter import _CONTRACTS
from predictefy.errors import POLYMARKET_PUSD_SPENDERS

NOW = 1786380000000
SALT = 123456789
ORDER = DirectOrder("client", "KXTEST", "yes", "buy", 0.4, 10)
SPEC = MarketExecutionSpecPayload(
    1, "kalshi", ORDER.market_id, "yes", None, "0.01", "1", 0, False, 0, NOW, NOW + 10000, 1,
)
POLY = replace(ORDER, outcome_id="987654321")
POLY_SPEC = replace(SPEC, venue="polymarket", outcome_id=POLY.outcome_id, fee_rate_bps=20)
NEG_RISK = "0xe2222d279d744050d28e00520010520000310F59"
NO = replace(ORDER, outcome_id="NO")
NO_SPEC = replace(SPEC, outcome_id="NO")
PATH = "/trade-api/v2/portfolio/orders"
EVENT_PATH = "/trade-api/v2/portfolio/events/orders"
EXECUTED = dict(order_id="v", side="yes", status="Executed", fill_count=2, remaining_count=0)
EVENT = dict(EXECUTED, client_order_id=ORDER.id, side="ask", average_fill_price="0.65")


def response(body, status=200):
    return VenueResponse(status, json.dumps(body).encode())


@pytest.fixture
def vectors():
    path = Path(__file__).resolve().parents[3] / "crates/exec-core/tests/fixtures/polymarket_golden.json"
    if not path.exists():
        pytest.skip("Golden vectors only live in the monorepo")
    return json.loads(path.read_text())["vectors"]


@pytest.fixture
def golden(vectors):
    return vectors[0]


def test_fallback_matches_all_signed_rust_vectors(vectors):
    for vector in vectors:
        if not vector["signature"]:
            continue  # Signature type 3 needs a separate wallet wrapper.
        domain = vector["domain"]
        hashed = signing.digest(vector["order"], domain["chainId"], domain["verifyingContract"])
        assert "0x" + hashed.hex() == vector["digest"]
        key = bytearray.fromhex(vector["privateKey"][2:])
        public = signing.public_key(key, vector["signingAddress"])
        signature = signing.sign(key, hashed)
        assert "0x" + signature.hex() == vector["signature"]
        assert signing.verified_signature(hashed + signature, hashed, public) == signature


def poly(vector, **kwargs):
    options = dict(address=vector["signingAddress"], private_key_hex=vector["privateKey"],
                   api_key="test-api", api_secret="dGVzdA", api_passphrase="test-pass",
                   native_signer=False, now_ms=lambda: NOW)
    return PolymarketDirectAdapter(**{**options, **kwargs})


class FakeKalshi:
    def __init__(self, key=None):
        self.calls = []
        self.key = key
        self.closed = 0

    def sign_request(self, key_id, timestamp, method, path):
        self.calls.append((key_id, timestamp, method, path))
        return {"KALSHI-ACCESS-KEY": key_id, "KALSHI-ACCESS-TIMESTAMP": str(timestamp),
                "KALSHI-ACCESS-SIGNATURE": base64.b64encode(bytes(256)).decode()}

    def close(self):
        self.closed += 1


class FakePoly(FakeKalshi):
    def sign_order(self, record):
        self.calls.append(record)
        return bytes(97)


def kalshi(mode=None, signer=FakeKalshi, pem="test-pem", **kwargs):
    if mode is not None:  # Without a mode, the adapter picks its own default.
        kwargs["order_api"] = mode
    return KalshiDirectAdapter(api_key_id="key-id", private_key_pem=pem,
                               native_signer=signer, now_ms=kwargs.pop("now_ms", lambda: NOW), **kwargs)


@pytest.mark.parametrize("backend", [False, None])
def test_exact_golden_order_and_l2_hmac(golden, backend):
    adapter = poly(golden, native_signer=backend)
    assert adapter.origin == "https://clob.polymarket.com"
    post = adapter.sign_order(POLY, POLY_SPEC, SALT)
    assert post == adapter.sign_order(POLY, POLY_SPEC, SALT)
    expected = dict(golden["order"], salt=SALT, side="BUY", signatureType=0,
                    expiration="0", signature=golden["signature"])
    assert post.body == json.dumps(dict(deferExec=False, postOnly=False, order=expected,
                                        owner="test-api", orderType="GTC"), separators=(",", ":"))
    cancel = adapter.sign_cancel("id/1")
    assert cancel.body == '{"orderID":"id/1"}'
    for request, method in ((post, "POST"), (cancel, "DELETE")):
        assert (request.method, request.path) == (method, "/order")
        message = f"{NOW // 1000}{method}/order{request.body}".encode()
        signature = base64.urlsafe_b64encode(hmac.digest(b"test", message, "sha256")).decode()
        assert request.headers == {
            "Content-Type": "application/json", "POLY_ADDRESS": golden["signingAddress"],
            "POLY_SIGNATURE": signature, "POLY_TIMESTAMP": str(NOW // 1000),
            "POLY_API_KEY": "test-api", "POLY_PASSPHRASE": "test-pass",
        }
        assert "test-pass" not in repr(request)
    adapter.close()


def test_proxy_sell_exact_scaling_and_exchange_binding(golden):
    opts = dict(signature_type=2, funder="0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC")
    adapter = poly(golden, **opts)
    sell = replace(ORDER, side="sell", price=0.2925, size=2.01)
    spec = replace(SPEC, venue="polymarket", tick_size="0.0025", neg_risk=True,
                   exchange_contract=NEG_RISK, extra={"tokenId": str(2**256 - 1)})
    post = adapter.sign_order(sell, spec, 7)
    other = poly(golden, **opts, native_signer=None)
    assert post == other.sign_order(sell, spec, 7)
    wire = json.loads(post.body)["order"]
    assert (wire["side"], wire["maker"], wire["signatureType"]) == ("SELL", opts["funder"], 2)
    assert (wire["makerAmount"], wire["takerAmount"]) == ("2010000", "587925")
    for size in (0.019, 2.019, 1e-7, 0.1 + 0.2):
        with pytest.raises(ValueError, match="multiple of 0.01"):
            adapter.sign_order(replace(sell, size=size), spec, 7)
    for patch in (dict(neg_risk=False), dict(fee_rate_bps=True), dict(tick_size="0.0005"),
                  dict(extra={"tokenId": "00"}), dict(extra={"tokenId": str(2**256)})):
        with pytest.raises(ValueError):
            adapter.sign_order(sell, replace(spec, **patch), 7)
    adapter.close()
    other.close()


# Exact TypeScript SDK (packages/sdk/test/signers.test.ts + ethers v6) ERC-7739 signatureType=3 vectors.
TS_TYPE3_KEY_HEX = "0x" + "11" * 32
TS_TYPE3_EOA = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A"
TS_TYPE3_WALLET = "0x" + "dd" * 20
TS_TYPE3_CTF_SIG = (
    "0xd77bb28d4e115622fa04c9167e40d1d603719501550fee979928547b964b00aa"
    "47687c0fe5655aaec390a435fda17acc0b7f1157034abf286050c5078e222b221c"
    "3264e159346253e26a64e00b69032db0e7d32f94628de3e6eecb50304d7af3d2"
    "88c9cbf9fa1bccb39c501c41cca35b81c65ca0280606b83a1fac92d57a71643b"
    "4f726465722875696e743235362073616c742c61646472657373206d616b6572"
    "2c61646472657373207369676e65722c75696e7432353620746f6b656e49642c"
    "75696e74323536206d616b6572416d6f756e742c75696e743235362074616b65"
    "72416d6f756e742c75696e743820736964652c75696e7438207369676e617475"
    "7265547970652c75696e743235362074696d657374616d702c62797465733332"
    "206d657461646174612c62797465733332206275696c6465722900ba"
)
TS_TYPE3_NEGRISK_WALLET = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
TS_TYPE3_NEGRISK_SIG = (
    "0xd327af482914ef0f45d816f1fa20b557f81724e544e6a57b4d34f0731321b42a"
    "3fe57a1c077a6fdca9010c6c1cb604d24749da805d3e84a62a173aa510d2ea231b"
    "9b858f53327b0bd13af8ec14cfb35234fb9eb7b0504d1a4e61f433840d30e81a"
    "8902e0498031db11871f0d832a4ac69fdfea867e8ea9bc37fb7cc5851402afdb"
    "4f726465722875696e743235362073616c742c61646472657373206d616b6572"
    "2c61646472657373207369676e65722c75696e7432353620746f6b656e49642c"
    "75696e74323536206d616b6572416d6f756e742c75696e743235362074616b65"
    "72416d6f756e742c75696e743820736964652c75696e7438207369676e617475"
    "7265547970652c75696e743235362074696d657374616d702c62797465733332"
    "206d657461646174612c62797465733332206275696c6465722900ba"
)


def test_deposit_wallet_type3_matches_ts_sdk_byte_for_byte(golden, monkeypatch):
    # Even when the optional native module is present, type 3 skips it and signs ERC-7739 in Python.
    module = SimpleNamespace(ABI_VERSION=1, RECORD_LEN=192, PolymarketSigner=FakePoly, KalshiSigner=FakeKalshi)
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", module)

    ctf_adapter = PolymarketDirectAdapter(
        address=TS_TYPE3_EOA, private_key_hex=TS_TYPE3_KEY_HEX,
        api_key="test-api", api_secret="dGVzdA", api_passphrase="test-pass",
        signature_type=3, funder=TS_TYPE3_WALLET, native_signer=None, now_ms=lambda: NOW,
    )
    try:
        assert ctf_adapter._native is None and any(ctf_adapter._key)
        buy = replace(POLY, price=0.5, size=10)
        post = ctf_adapter.sign_order(buy, POLY_SPEC, SALT)
        payload = json.loads(post.body)
        order = payload["order"]
        assert order["signatureType"] == 3
        assert order["maker"] == signing.address(TS_TYPE3_WALLET)
        assert order["signer"] == signing.address(TS_TYPE3_WALLET)
        assert (order["makerAmount"], order["takerAmount"], order["side"]) == ("5000000", "10000000", "BUY")
        assert order["signature"] == TS_TYPE3_CTF_SIG
        assert len(bytes.fromhex(order["signature"][2:])) == 317
        assert post.headers["POLY_ADDRESS"] == TS_TYPE3_EOA
        msg = f"{NOW // 1000}POST/order{post.body}".encode()
        expected_hmac = base64.urlsafe_b64encode(hmac.digest(b"test", msg, "sha256")).decode()
        assert post.headers["POLY_SIGNATURE"] == expected_hmac
    finally:
        key_buf = ctf_adapter._key
        ctf_adapter.close()
        assert not any(key_buf)

    neg_risk_adapter = poly(golden, signature_type=3, funder=TS_TYPE3_NEGRISK_WALLET, native_signer=None)
    try:
        sell = replace(ORDER, side="sell", price=0.2925, size=2.01)
        spec = replace(SPEC, venue="polymarket", tick_size="0.0025", neg_risk=True,
                       exchange_contract=NEG_RISK, extra={"tokenId": str(2**256 - 1)})
        post = neg_risk_adapter.sign_order(sell, spec, 7)
        order = json.loads(post.body)["order"]
        assert order["signatureType"] == 3
        assert order["maker"] == TS_TYPE3_NEGRISK_WALLET
        assert order["signer"] == TS_TYPE3_NEGRISK_WALLET
        assert (order["makerAmount"], order["takerAmount"], order["side"]) == ("2010000", "587925", "SELL")
        assert order["signature"] == TS_TYPE3_NEGRISK_SIG
        assert post.headers["POLY_ADDRESS"] == golden["signingAddress"]
    finally:
        neg_risk_adapter.close()


def test_deposit_wallet_type3_adversarial_boundaries_and_key_hygiene(golden):
    # Invalid signature_type values fail closed without leaking the private key.
    for bad_sig_type in (-1, 4, True, False, "3", 3.0, None):
        with pytest.raises(ValueError, match="Invalid Polymarket credentials") as err:
            poly(golden, signature_type=bad_sig_type, funder=TS_TYPE3_NEGRISK_WALLET)
        assert golden["privateKey"][2:] not in repr(err.value)
        assert err.value.__cause__ is None and err.value.__context__ is None

    # Missing, identical-to-EOA, zero, or malformed Deposit Wallet address fails closed.
    for bad_funder in (None, golden["signingAddress"], "0x" + "00" * 20, "not-an-address",
                       TS_TYPE3_NEGRISK_WALLET.replace("C", "c", 1), "", 123):
        with pytest.raises(ValueError, match="Invalid Polymarket credentials") as err:
            poly(golden, signature_type=3, funder=bad_funder)
        assert golden["privateKey"][2:] not in repr(err.value)
        assert err.value.__cause__ is None and err.value.__context__ is None

    # Wrong chain_id fails closed for signature_type=3.
    for bad_chain in (1, 80002, 0, -1, True, "137", None):
        with pytest.raises(ValueError, match="Invalid Polymarket credentials") as err:
            poly(golden, signature_type=3, funder=TS_TYPE3_NEGRISK_WALLET, chain_id=bad_chain)
        assert golden["privateKey"][2:] not in repr(err.value)
        assert err.value.__cause__ is None and err.value.__context__ is None

    # Explicit native_signer objects/callables/invalid values are rejected for type 3.
    for bad_native in (True, 0, FakePoly, FakePoly()):
        with pytest.raises(ValueError, match="Invalid Polymarket credentials") as err:
            poly(golden, signature_type=3, funder=TS_TYPE3_NEGRISK_WALLET, native_signer=bad_native)
        assert golden["privateKey"][2:] not in repr(err.value)
        assert err.value.__cause__ is None and err.value.__context__ is None

    # Malformed order/spec fields fail closed on type 3 signing.
    adapter = poly(golden, signature_type=3, funder=TS_TYPE3_NEGRISK_WALLET)
    try:
        for patch in (
            dict(exchange_contract="0x" + "11" * 20),
            dict(neg_risk=True, exchange_contract=_CONTRACTS[0]),
            dict(extra={"tokenId": "00"}),
            dict(extra={"tokenId": str(2**256)}),
            dict(tick_size="0.0005"),
        ):
            with pytest.raises(ValueError):
                adapter.sign_order(POLY, replace(POLY_SPEC, **patch), SALT)
        for bad_salt in (-1, True, 2**53, None):
            with pytest.raises(ValueError):
                adapter.sign_order(POLY, POLY_SPEC, bad_salt)
        for bad_order in (
            replace(POLY, size=float("nan")),
            replace(POLY, price=float("inf")),
            replace(POLY, size=0.019),
            replace(POLY, id=" "),
        ):
            with pytest.raises(ValueError):
                adapter.sign_order(bad_order, POLY_SPEC, SALT)
    finally:
        adapter.close()


def test_native_polymarket_record_and_untrusted_output(golden):
    result = bytes.fromhex(golden["digest"][2:] + golden["signature"][2:])
    records = []
    signer = SimpleNamespace(sign_order=lambda record: records.append(record) or result,
                             close=lambda: pytest.fail("borrowed signer closed"))
    adapter = poly(golden, native_signer=signer)
    adapter.sign_order(POLY, POLY_SPEC, SALT)
    record, = records
    assert len(record) == 192 and record[:8] == bytes([1]) + bytes(7)
    assert record[8:24] == SALT.to_bytes(8, "little") + NOW.to_bytes(8, "little")
    assert int.from_bytes(record[64:96], "little") == int(POLY.outcome_id)
    for bad in (None, result[:-1], bytes(32) + result[32:], result[:32] + bytes(65),
                result[:-1] + b"\x1c", result[:33] + bytes(31) + result[64:]):
        signer.sign_order = lambda _: bad
        with pytest.raises(ValueError, match="signing failed"):
            adapter.sign_order(POLY, POLY_SPEC, SALT)
    adapter.close()


def test_poly_receipts_require_unambiguous_evidence(golden):
    adapter = poly(golden)

    def parse(**kw):
        return adapter.parse_order(response(kw))

    for rejection in (dict(success=False), dict(status="Failed"), dict(status="rejected", orderID="")):
        assert parse(**rejection) == OrderResult(False)
    live = dict(success=True, orderID="v", status="live")
    assert parse(**live, takingAmount="", makingAmount="0") == OrderResult(True, "v")
    trade = dict(live, status="Matched", takingAmount="2", makingAmount="0.8", transactionsHashes=["t", "u"])
    assert parse(**trade) == OrderResult(True, "v", (Fill("t", 2, 0.4),))
    assert parse(**live, takingAmount="0.01", makingAmount="0.01").fills == (Fill("v", 0.01, 1),)
    for patch in (dict(success=False), dict(success=1), dict(success=None), dict(orderID=None),
                  dict(orderID=" "), dict(status="rejected"), dict(status=1), dict(takingAmount=0),
                  dict(makingAmount=False), dict(makingAmount="-2"), dict(takingAmount="2e5"),
                  dict(transactionsHashes=[None, "tx"]), dict(transactionsHashes="tx")):
        with pytest.raises(ValueError):
            parse(**{**trade, **patch})
    for bad in (dict(success=True, status="live"), dict(success=False, orderID="v"),
                dict(status="failed", takingAmount=1), dict(success=False, transactionsHashes=["t"])):
        with pytest.raises(ValueError):
            parse(**bad)
    assert adapter.parse_cancel(response({"canceled": ["id"]})) is True
    assert adapter.parse_cancel(response({"canceled": ["id"], "not_canceled": {}})) is True
    assert adapter.parse_cancel(response({"canceled": []})) is False
    assert adapter.parse_cancel(response({"canceled": [], "not_canceled": {"id": "matched"}})) is False
    for body in (
        {"canceled": [" "]},
        {"canceled": ["id", "id"]},
        {"canceled": [None]},
        {"canceled": ["id"], "not_canceled": {"id": "matched"}},
        {"canceled": [], "not_canceled": ["bad"]},
        {"canceled": None},
        {},
    ):
        with pytest.raises(ValueError):
            adapter.parse_cancel(response(body))
    with pytest.raises(ValueError):
        adapter.parse_cancel(response({"canceled": ["id"]}, status=503))
    adapter.close()


@pytest.mark.parametrize("backend", [False, None])
def test_kalshi_pss_and_query_exclusion(backend):
    pytest.importorskip("cryptography")
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding, rsa

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                            serialization.NoEncryption()).decode().replace("\n", "\\n")
    adapter = kalshi("legacy", signer=backend, pem=pem)
    assert adapter.origin == "https://api.elections.kalshi.com"
    post = adapter.sign_order(NO, replace(NO_SPEC, extra={"ticker": "override"}), 1)
    assert post.path == PATH and post.method == "POST"
    assert post.body == ('{"ticker":"override","client_order_id":"client","action":"buy",'
                         '"side":"no","type":"limit","count":10,"no_price":40}')
    cancel = adapter.sign_cancel("id/1 ?", "a b/~")
    assert cancel.path == PATH + "/id%2F1%20%3F?market_ticker=a+b%2F%7E"
    assert cancel.method == "DELETE" and cancel.body is None
    for request in (post, cancel):
        assert request.headers["KALSHI-ACCESS-KEY"] == "key-id"
        assert request.headers["KALSHI-ACCESS-TIMESTAMP"] == str(NOW)
        signature = base64.b64decode(request.headers["KALSHI-ACCESS-SIGNATURE"], validate=True)
        key.public_key().verify(signature, f"{NOW}{request.method}{request.path.split('?')[0]}".encode(),
                                padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=32), hashes.SHA256())
    adapter.close()
    assert adapter._key is adapter._native is None


@pytest.mark.parametrize("mode", ["legacy", "events"])
@pytest.mark.parametrize("origin", [
    None, "https://external-api.kalshi.com", "https://external-api.demo.kalshi.co", "http://127.0.0.1:8080",
])
def test_kalshi_direct_sends_only_writes_to_the_configured_origin(tmp_path, mode, origin):
    # The adapter has no GET requests, so Kalshi's separate read host never applies to it.
    adapter = kalshi(mode, **({} if origin is None else {"origin": origin}))
    lease = ActiveLease("11111111-1111-4111-8111-111111111111", 3, "kalshi", "account", NOW + 5000, 20)
    if mode == "events":
        placed = dict(order_id="v", client_order_id=ORDER.id, fill_count="0.00", remaining_count="10.00", ts_ms=NOW)
        canceled = dict(order_id="v", client_order_id=ORDER.id, reduced_by="10.00")
        replies = iter((response(placed), response(canceled)))
    else:
        placed = dict(order_id="v", side="yes", status="resting", fill_count=0, remaining_count=10)
        canceled = dict(order_id="v", status="canceled", remaining_count=0)
        replies = iter((response({"order": placed}), response({"order": canceled})))
    sent = []

    def send(target, request):
        sent.append((target, request.method))
        return next(replies)

    def report(method, url, headers, body):
        return {"success": True, "data": {
            "accepted": len(body["events"]), "duplicates": 0, "rejected": 0, "serverTimeMs": NOW,
        }}

    with DirectSession(lease=lease, wal=DirectWal(tmp_path / "wal"), adapter=adapter,
                       transport=SimpleNamespace(send=send, close=lambda: None),
                       market_specs=SimpleNamespace(get=lambda *args: SPEC),
                       drop_copies=DropCopyBatcher(transport=report), now_ms=lambda: NOW) as session:
        assert session.place_order(ORDER) == OrderResult(True, "v")
        assert session.cancel_order("v")
    adapter.close()
    expected = origin or "https://api.elections.kalshi.com"
    assert sent == [(expected, "POST"), (expected, "DELETE")]


def test_kalshi_sends_orders_and_cancels_to_the_event_book_by_default():
    adapter = kalshi()
    post = adapter.sign_order(ORDER, SPEC, 1)
    assert post.path == EVENT_PATH
    assert json.loads(post.body) == {
        "ticker": "KXTEST", "client_order_id": "client", "side": "bid", "count": "10.00", "price": "0.4000",
        "time_in_force": "good_till_canceled", "self_trade_prevention_type": "taker_at_cross",
    }
    assert adapter.sign_cancel("v1").path == EVENT_PATH + "/v1"
    adapter.close()


def test_kalshi_legacy_prices_and_status():
    adapter = kalshi("legacy")
    def parse(**patch):
        return adapter.parse_order(response({"order": {**EXECUTED, **patch}}))

    for costs in (dict(taker_fill_cost=80), dict(maker_fill_cost="80"),
                  dict(taker_fill_cost=45, maker_fill_cost=35), dict(average_fill_price="0.40")):
        assert parse(**costs) == OrderResult(True, "v", (Fill("v", 2, 0.4),))
    assert parse(status="Canceled", fill_count=0) == OrderResult(False, "v")
    assert parse(status="Rejected", fill_count=0, order_id="") == OrderResult(False)
    for patch in (dict(yes_price=40), dict(maker_fill_cost=1.2), dict(taker_fill_cost=200),
                  dict(average_fill_price="NaN"), dict(side="ask", taker_fill_cost=80),
                  dict(fill_count=0.5, taker_fill_cost=20), dict(remaining_count=1),
                  dict(status="resting"), dict(status="rejected", order_id=None), dict(status="unknown")):
        with pytest.raises(ValueError):
            parse(**patch)
    for remaining in (None, "0", 0):
        cancel = {"order": dict(order_id="v", status="CANCELED", remaining_count=remaining)}
        assert adapter.parse_cancel(response(cancel)) is True
    assert adapter.parse_cancel(response({"order": dict(order_id="v", status="CANCELED")})) is True
    for status, remaining in (("resting", 1), ("resting", None), ("executed", 0)):
        cancel = {"order": dict(order_id="v", status=status, remaining_count=remaining)}
        assert adapter.parse_cancel(response(cancel)) is False
    for bad_cancel in (
        {"order": dict(order_id="v", status="CANCELED", remaining_count=1)},
        {"order": dict(order_id="v", status="CANCELED", remaining_count=True)},
        {"order": dict(order_id="v", status="resting", remaining_count=0)},
        {"order": dict(order_id="v", status="executed", remaining_count=1)},
        {"order": dict(order_id="v", status="executed", remaining_count=0.5)},
        {"order": dict(order_id="v", status="unknown", remaining_count=0)},
        {"order": dict(order_id="v", status=None, remaining_count=0)},
        {"order": dict(order_id=" ", status="canceled", remaining_count=0)},
        {"order": None},
    ):
        with pytest.raises(ValueError):
            adapter.parse_cancel(response(bad_cancel))
    with pytest.raises(ValueError):
        adapter.parse_cancel(response({"order": dict(order_id="v", status="CANCELED")}, status=502))
    adapter.close()


def test_events_preserve_outcome_across_ambiguous_asks_and_bad_receipts():
    adapter = kalshi("events")
    post = adapter.sign_order(NO, NO_SPEC, 1)
    assert post.path == EVENT_PATH
    assert post.body == ('{"ticker":"KXTEST","client_order_id":"client","side":"ask","count":"10.00",'
                         '"price":"0.6000","time_in_force":"good_till_canceled",'
                         '"self_trade_prevention_type":"taker_at_cross"}')
    sell = replace(ORDER, side="sell", id="yes-sell")
    assert json.loads(adapter.sign_order(sell, SPEC, 2).body)["side"] == "ask"
    for order, spec in ((replace(NO, side="sell", id="no-sell"), NO_SPEC), (replace(ORDER, id="buy"), SPEC)):
        assert json.loads(adapter.sign_order(order, spec, 3).body)["side"] == "bid"
    with pytest.raises(ValueError):
        adapter.sign_order(ORDER, SPEC, 1)
    for patch in (dict(side="no"), dict(client_order_id=None), dict(client_order_id="unknown"),
                  dict(average_fill_price=None, price="0.4"), dict(fill_count=None), dict(remaining_count=None)):
        with pytest.raises(ValueError):
            adapter.parse_order(response({**EVENT, **patch}))
    partial = dict(EVENT, status="resting", remaining_count="8.00")
    assert adapter.parse_order(response(partial)).fills == (Fill("v", 2, 0.35),)
    yes = dict(EVENT, client_order_id=sell.id, fill_count="0.50")
    assert adapter.parse_order(response(yes)).fills == (Fill("v", 0.5, 0.65),)
    assert adapter.parse_order(response(EVENT)).fills == (Fill("v", 2, 0.35),)
    with pytest.raises(ValueError):
        adapter.parse_order(response(EVENT))
    assert adapter.parse_cancel(response(dict(order_id="v", reduced_by="0.50"))) is True
    for reduced in (0, "0"):
        assert adapter.parse_cancel(response(dict(order_id="v", reduced_by=reduced))) is False
    for bad_cancel in (
        dict(order_id="v", reduced_by=-1),
        dict(order_id="v", reduced_by=None),
        dict(order_id="v", reduced_by=True),
        dict(order_id=" ", reduced_by="0.50"),
        dict(reduced_by="0.50"),
    ):
        with pytest.raises(ValueError):
            adapter.parse_cancel(response(bad_cancel))
    with pytest.raises(ValueError):
        adapter.parse_cancel(response(dict(order_id="v", reduced_by="0.50"), status=503))
    adapter.close()
    assert not adapter._outcomes


def test_events_statusless_create_order_v2_response():
    adapter = kalshi("events")
    adapter.sign_order(NO, NO_SPEC, 1)
    statusless = {k: v for k, v in EVENT.items() if k != "status"}
    resting = dict(statusless, fill_count="2.00", remaining_count="8.00")
    assert adapter.parse_order(response(resting)) == OrderResult(True, "v", (Fill("v", 2, 0.35),))
    assert ORDER.id in adapter._outcomes
    filled = dict(statusless, fill_count="10.00", remaining_count="0.00")
    assert adapter.parse_order(response(filled)) == OrderResult(True, "v", (Fill("v", 10, 0.35),))
    assert ORDER.id not in adapter._outcomes
    with pytest.raises(ValueError):
        adapter.parse_order(response(filled))
    adapter.sign_order(NO, NO_SPEC, 2)
    assert adapter.parse_order(response(dict(statusless, fill_count="0.00", remaining_count="10.00"))) == OrderResult(
        True, "v"
    )
    assert adapter.parse_order(response(dict(statusless, fill_count="0.00", remaining_count="0.00"))) == OrderResult(
        False, "v"
    )
    assert ORDER.id not in adapter._outcomes
    with pytest.raises(ValueError):
        adapter.parse_order(response({**statusless, "status": None}))
    adapter.close()
    legacy = kalshi("legacy")
    with pytest.raises(ValueError):
        legacy.parse_order(response({"order": statusless}))
    legacy.close()


def test_events_bound_lost_replies_and_forget_rejections():
    adapter = kalshi("events")
    for i in range(4097):
        adapter.sign_order(replace(NO, id=str(i)), NO_SPEC, i)
    assert len(adapter._outcomes) == 4096
    with pytest.raises(ValueError):
        adapter.parse_order(response(dict(EVENT, client_order_id="0")))
    assert adapter.parse_order(response(dict(EVENT, client_order_id="1"))).fills[0].price == 0.35
    assert not adapter.parse_order(response(dict(client_order_id="2", status="rejected"))).accepted
    with pytest.raises(ValueError):
        adapter.parse_order(response(dict(EVENT, client_order_id="2")))
    adapter.close()


def test_exact_cent_and_tick_validation():
    adapter = kalshi()
    for price, tick in ((0.415, "0.005"), (0.41, "0.02"), (0.1 + 0.2, "0.01"), (0.4, "0.00001")):
        with pytest.raises(ValueError):
            adapter.sign_order(replace(ORDER, price=price), replace(SPEC, tick_size=tick), 1)
    with pytest.raises(ValueError):
        adapter.sign_order(replace(ORDER, size=1.5), SPEC, 1)
    for invalid in (".", "..", " ", "\n", "x\u200b"):
        with pytest.raises(ValueError):
            adapter.sign_cancel(invalid)
    adapter.close()


def test_invalid_orders_and_unknown_responses(golden):
    for adapter, order, spec in ((poly(golden), POLY, POLY_SPEC), (kalshi(), ORDER, SPEC)):
        for patch in (dict(id=" "), dict(id=None), dict(side=None), dict(size=1e308), dict(price=1),
                      dict(price=float("nan")), dict(size=float("inf")), dict(size=True), dict(size="3")):
            with pytest.raises(ValueError):
                adapter.sign_order(replace(order, **patch), spec, 1)
        for patch in (dict(version=True), dict(venue="wrong"), dict(outcome_id="wrong"),
                      dict(tick_size=True), dict(tick_size="0"), dict(tick_size="1e-2")):
            with pytest.raises(ValueError):
                adapter.sign_order(order, replace(spec, **patch), 1)
        for salt in (None, -1, True, 2**53):
            with pytest.raises(ValueError):
                adapter.sign_order(order, spec, salt)
        for bad in (response(None), response([]), response({}), response({"success": False}, 502),
                    VenueResponse(200, b'{"success":true,"success":false}'),
                    VenueResponse(200, b'{"success": false,"v":NaN}'),
                    VenueResponse(200, b"\xff"), VenueResponse(200, b"sensitive garbage")):
            with pytest.raises(ValueError, match="Invalid venue") as error:
                adapter.parse_order(bad)
            assert error.value.__context__ is None
            with pytest.raises(ValueError, match="Invalid venue") as error:
                adapter.parse_cancel(bad)
            assert error.value.__context__ is None
        with pytest.raises(TypeError):
            pickle.dumps(adapter)
        adapter.close()
        adapter.close()
        with pytest.raises(RuntimeError, match="closed"):
            adapter.sign_order(order, spec, 1)
        with pytest.raises(RuntimeError, match="closed"):
            adapter.sign_cancel("v")


def test_key_wiping_and_cached_signer_ownership(golden, monkeypatch):
    plain = poly(golden)
    key, secret = plain._key, plain._secret
    assert any(key) and any(secret)
    assert golden["privateKey"][2:] not in repr(plain)
    plain.close()
    assert not any(key) and not any(secret)
    module = SimpleNamespace(ABI_VERSION=1, RECORD_LEN=192, PolymarketSigner=FakePoly, KalshiSigner=FakeKalshi)
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", module)
    for adapter in (poly(golden, native_signer=None), kalshi(signer=None)):
        owned = adapter._native
        assert owned.key and not any(owned.key)
        adapter.close()
        adapter.close()
        assert owned.closed == 1 and adapter._native is None
    borrowed = FakeKalshi()
    adapter = kalshi(signer=borrowed)
    adapter.sign_cancel("abc", "ticker")
    assert borrowed.calls == [("key-id", NOW, "DELETE", EVENT_PATH + "/abc")]
    adapter.close()
    assert borrowed.closed == 0


def test_missing_backend_is_explicit_and_incompatible_abi_is_ignored(monkeypatch, golden):
    incompatible = SimpleNamespace(ABI_VERSION=2, RECORD_LEN=192, KalshiSigner=FakeKalshi,
                                   PolymarketSigner=FakeKalshi)
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", incompatible)
    monkeypatch.setattr("predictefy.direct.kalshi_adapter._kalshi_crypto", lambda: None)
    with pytest.raises(RuntimeError, match="cryptography"):
        kalshi(signer=None)
    adapter = poly(golden, native_signer=None)
    assert adapter._native is None
    adapter.close()


def test_native_failures_never_fall_back_or_expose_secrets(golden):
    def leak(*args):
        raise RuntimeError("sensitive")

    for build in (lambda: poly(golden, private_key_hex="sensitive"), lambda: poly(golden, address="0x" + "00" * 20),
                  lambda: poly(golden, native_signer=leak), lambda: kalshi(signer=leak),
                  lambda: kalshi(mode="bad"), lambda: kalshi(signer=False, pem="sensitive")):
        with pytest.raises((ValueError, RuntimeError)) as error:
            build()
        assert "sensitive" not in repr(error.value) and error.value.__context__ is None
    signer = SimpleNamespace(sign_request=leak)
    adapter = kalshi(signer=signer)
    for patch in (None, {"KALSHI-ACCESS-KEY": "wrong"}, {"KALSHI-ACCESS-TIMESTAMP": "wrong"},
                  {"KALSHI-ACCESS-SIGNATURE": "sensitive"}):
        if patch:
            signer.sign_request = lambda *args: {**FakeKalshi().sign_request(*args), **patch}
        with pytest.raises(ValueError, match="signing failed") as error:
            adapter.sign_order(ORDER, SPEC, 1)
        assert error.value.__context__ is None and "sensitive" not in repr(error.value)
    adapter.close()
    broken = poly(golden, native_signer=lambda _: SimpleNamespace(sign_order=leak, close=leak))
    with pytest.raises(ValueError, match="signing failed") as error:
        broken.sign_order(POLY, POLY_SPEC, SALT)
    assert error.value.__context__ is None
    with pytest.raises(ValueError, match="close failed") as error:
        broken.close()
    assert error.value.__context__ is None
    broken.close()


def test_zero_key_and_mid_call_close_fail_closed(golden):
    with pytest.raises(ValueError):
        signing.sign(bytearray(32), bytes(32))
    poly_holder = []

    def close_poly():
        poly_holder[0].close()
        return NOW

    poly_adapter = poly(golden, now_ms=close_poly)
    poly_holder.append(poly_adapter)
    key, secret = poly_adapter._key, poly_adapter._secret
    with pytest.raises(ValueError, match="Invalid signing timestamp"):
        poly_adapter.sign_order(POLY, POLY_SPEC, SALT)
    assert poly_adapter._closed and not any(key) and not any(secret)
    with pytest.raises(RuntimeError, match="closed"):
        poly_adapter._request("POST", "{}", NOW)
    with pytest.raises(ValueError, match="signing failed"):
        poly_adapter._signature({}, NEG_RISK)

    poly_cancel_holder = []

    def close_poly_cancel():
        poly_cancel_holder[0].close()
        return NOW

    poly_cancel = poly(golden, now_ms=close_poly_cancel)
    poly_cancel_holder.append(poly_cancel)
    with pytest.raises(ValueError, match="Invalid signing timestamp"):
        poly_cancel.sign_cancel("id")
    assert poly_cancel._closed

    kalshi_holder = []

    def close_kalshi():
        kalshi_holder[0].close()
        return NOW

    kalshi_adapter = kalshi(now_ms=close_kalshi)
    kalshi_holder.append(kalshi_adapter)
    with pytest.raises(ValueError, match="signing failed"):
        kalshi_adapter.sign_order(ORDER, SPEC, 1)
    assert kalshi_adapter._closed


def test_native_signer_validation_and_failed_init_cleanup(golden, monkeypatch):
    with pytest.raises(ValueError, match="Invalid Polymarket credentials"):
        poly(golden, native_signer=True)
    with pytest.raises(ValueError, match="Invalid Kalshi credentials"):
        kalshi(signer=True)
    with pytest.raises(ValueError, match="Invalid Kalshi credentials"):
        KalshiDirectAdapter(api_key_id=123, private_key_pem="test-pem", native_signer=FakeKalshi)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="Invalid Polymarket credentials"):
        poly(golden, private_key_hex=b"00" * 32)  # type: ignore[arg-type]

    closed = []

    def incomplete_signer(_key):
        return SimpleNamespace(close=lambda: closed.append(True))

    with pytest.raises(ValueError, match="Invalid Kalshi credentials"):
        kalshi(signer=incomplete_signer)
    assert closed == [True]
    with pytest.raises(ValueError, match="Invalid Polymarket credentials"):
        poly(golden, native_signer=incomplete_signer)
    assert closed == [True, True]

    bool_abi = SimpleNamespace(ABI_VERSION=True, RECORD_LEN=192, PolymarketSigner=FakePoly, KalshiSigner=FakeKalshi)
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", bool_abi)
    poly_adapter = poly(golden, native_signer=None)
    assert poly_adapter._native is None
    poly_adapter.close()
    monkeypatch.setattr("predictefy.direct.kalshi_adapter._kalshi_crypto", lambda: None)
    with pytest.raises(RuntimeError, match="cryptography"):
        kalshi(signer=None)


def test_session_retains_unknown_intent_without_persisting_credentials(tmp_path, golden):
    adapter = poly(golden)
    path = tmp_path / "journal"
    lease = ActiveLease("11111111-1111-4111-8111-111111111111", 3, "polymarket", "account", NOW + 5000, 20)
    reports = []
    replies = iter([response(dict(success=True, status="live", orderID="id")),
                    response({"canceled": ["id"]}), response({"success": False}, 503)])

    def report(method, url, headers, body):
        reports.append(body)
        return {"success": True, "data": {
            "accepted": len(body["events"]), "duplicates": 0, "rejected": 0, "serverTimeMs": NOW,
        }}

    transport = SimpleNamespace(send=lambda *args: next(replies), close=lambda: None)
    with DirectSession(lease=lease, wal=DirectWal(path), adapter=adapter, transport=transport,
                       market_specs=SimpleNamespace(get=lambda *args: POLY_SPEC),
                       drop_copies=DropCopyBatcher(transport=report), now_ms=lambda: NOW) as session:
        assert session.place_order(POLY) == OrderResult(True, "id")
        assert session.cancel_order("id")
        with pytest.raises(DirectSessionError, match="unknown"):
            session.place_order(replace(POLY, id="pending"))
        assert session.recover_pending()[0].id == "pending"
    adapter.close()
    assert reports
    persisted = path.read_text() + json.dumps(reports)
    for secret in ("test-pass", "test-api", "POLY_SIGNATURE", golden["privateKey"][2:]):
        assert secret not in persisted


# Max-pUSD approval refusals. The corpus extends packages/sdk/test/polymarket-nex-cutover.test.ts.
ASK = "max-pUSD approval required"
MAX = 2**256 - 1
PUSD = PolymarketMaxPusdApprovalRequiredError.token_address


def reply(body, status=400):
    return VenueResponse(status, body.encode()) if type(body) is str else response(body, status)


@pytest.fixture
def adapter(golden):
    result = poly(golden)
    yield result
    result.close()


class ApprovalRuntime:
    def __init__(self, path, adapter, *replies):
        self.replies, self.events = iter(replies), []
        self.wal = DirectWal(path)
        # The cap holds exactly one order, so a second order proves that the first hold is gone.
        lease = ActiveLease("11111111-1111-4111-8111-111111111111", 3, "polymarket", "acct", NOW + 5000, 4)
        self.neg_risk = False
        self.session = DirectSession(
            lease=lease, wal=self.wal, adapter=adapter, now_ms=lambda: NOW,
            transport=SimpleNamespace(send=self.send, close=lambda: None),
            market_specs=SimpleNamespace(get=lambda *_: replace(POLY_SPEC, neg_risk=self.neg_risk)),
            drop_copies=DropCopyBatcher(transport=self.report, max_retries=0),
        )

    def send(self, origin, request):
        value = next(self.replies)
        if isinstance(value, Exception):
            raise value
        return value

    def report(self, method, path, headers, body):
        self.events += body["events"]
        return {"success": True, "data": {
            "accepted": len(body["events"]), "duplicates": 0, "rejected": 0, "serverTimeMs": NOW,
        }}


@pytest.mark.parametrize("status,body", [
    (400, {"error": ASK}), (409, {"code": "MAX_PUSD_APPROVAL_REQUIRED"}), (400, ASK),
    (200, {"success": False, "errorMsg": ASK, "orderID": "", "takingAmount": "0", "transactionsHashes": []}),
    (400, {"status": 400, "error": ASK}), (400, {"success": False, "status": "Rejected", "error": ASK}),
])
def test_refusal_raises_typed_error_and_releases_the_reservation(tmp_path, adapter, status, body):
    live = reply({"success": True, "orderID": "v", "status": "live"}, 200)
    rt = ApprovalRuntime(tmp_path / "wal", adapter, reply(body, status), live)
    with rt.session:
        with pytest.raises(PolymarketMaxPusdApprovalRequiredError) as caught:
            rt.session.place_order(POLY)
        error = caught.value
        assert isinstance(error, PredictefyError)
        assert (error.status, error.code, error.retryable, error.exchange) == (
            409, "POLYMARKET_MAX_PUSD_APPROVAL_REQUIRED", False, "polymarket")
        assert error.spenders == POLYMARKET_PUSD_SPENDERS[False]
        assert error.message == error.prompt and error.spenders[0] in error.prompt
        assert error.requires_explicit_wallet_authorization is True
        assert "whether to grant this approval is the wallet owner's decision" in error.prompt
        advice = ("uint256", "authorize", "approve max", "grant a max")
        assert not any(phrase in error.prompt.lower() for phrase in advice)
        assert not rt.session.recover_pending() and not rt.wal.recover().reservations
        assert rt.session.place_order(replace(POLY, id="two")) == OrderResult(True, "v")
        assert rt.session.flush_drop_copies()
    assert [e["orderStatus"] for e in rt.events] == ["in_flight", "failed", "in_flight", "acked"]


@pytest.mark.parametrize("status,body", [
    (400, {"success": True, "errorMsg": ASK}),
    (400, {"success": False, "orderID": "0xabc", "error": ASK}),
    (400, {"data": {"order_hash": "0xabc"}, "error": ASK}),
    (400, {"error": {"message": ASK, "orderID": 123}}),
    (400, {"errors": [{"orderID": "0xabc"}], "error": ASK}),
    (400, {"status": "Partially Filled", "error": ASK}),
    (400, {"transactionsHashes": ["0xabc"], "error": ASK}),
    (400, {"takingAmount": "0.5", "error": ASK}),
    (400, {"trades": [{"size": "1"}], "error": ASK}),
    (200, {"success": False, "error": ASK, "data": {"success": True, "orderID": "0xabc"}}),
    # Plain text, or text inside JSON, can report the placement.
    (400, "Order matched. Max pUSD approval required."), (400, f"orderId 42 placed; {ASK}"),
    (400, f"trade_id=7; {ASK}"), (400, f"takingAmount=5; {ASK}"), (400, f"Order accepted: {ASK}"),
    (400, f"Order is live. {ASK}"), (400, f"0x{'ab' * 32}: {ASK}"),
    (400, {"error": f"Order executed. {ASK}"}), (400, {"error": ASK, "notes": ["Partially filled"]}),
    (200, {"success": False, "errorMsg": f"Order matched. {ASK}"}),
    # Only a known refusal status counts. Polymarket reports "unmatched" for a resting order.
    *((code, {"success": False, "status": state, "error": ASK}) for code in (200, 400) for state in (
        "executed", "matched", "live", "open", "delayed", "pending", "accepted", "submitted", "unmatched",
        "brand-new-state", 200, True, ["rejected"])),
    (400, {"data": {"order_status": "executed"}, "error": ASK}), (400, {"executed": True, "error": ASK}),
    # Broken or duplicated JSON may hide an order ID.
    (400, '{"error":"max-pUSD approval required","orderID":"0xabc'),
    (400, '{"error":"max-pUSD approval required","orderID":"v","orderID":null}'),
    # A resting or order-book report is placement evidence.
    *((400, f"{report} {ASK}.") for report in (
        "Order added to the order book.", "Added to orderbook.", "Order is resting.", "Order posted.",
        "Order booked.", "Order queued.", "Order opened.", "Order created.", "You have an active order.",
        "Your order is on the book.")),
    (400, "Order added to the order book. Max pUSD approval required."),
    # A question or a denial in any other sentence or field is not an approval requirement.
    (400, "Max pUSD approval required? No."), (400, "Max pUSD approval required?"),
    (400, "Max pUSD approval required?!"), (400, "Max pUSD approval required!?"),
    *((400, f"{ASK}. {denial}") for denial in ("No.", "False.", "Not required.", "None.", "Already approved.")),
    (400, {"error": f"{ASK}? No."}), (400, {"error": ASK, "message": "No."}),
    (400, {"error": {"message": ASK}, "detail": "false"}),
    (400, {"error": ASK, "detail": "x" * 4097}),
    # These statuses never prove that the venue refused the order.
    (302, {"error": ASK}), (408, {"error": ASK}), (425, {"error": ASK}), (429, {"error": ASK}),
    (502, {"error": ASK}),
    # An ordinary refusal keeps its previous handling.
    (400, {"error": "not enough balance / allowance"}),
])
def test_ambiguous_answer_keeps_the_reservation(tmp_path, adapter, status, body):
    rt = ApprovalRuntime(tmp_path / "wal", adapter, reply(body, status))
    with rt.session:
        with pytest.raises(DirectSessionError, match="^Venue outcome unknown$"):
            rt.session.place_order(POLY)
        assert rt.session.recover_pending()[0].type == "intent"
        with pytest.raises(DirectSessionError, match="cap"):
            rt.session.place_order(replace(POLY, id="two"))


def test_spenders_come_only_from_the_signed_order(tmp_path, adapter):
    for neg_risk, spenders in POLYMARKET_PUSD_SPENDERS.items():
        assert spenders[0].lower() == _CONTRACTS[int(neg_risk)]
        assert all(signing.address(s) for s in spenders)
    rt = ApprovalRuntime(tmp_path / "wal", adapter, TimeoutError(), reply({"error": ASK}))
    rt.session._lease = replace(rt.session._lease, exposure_slice=8)
    with rt.session:
        with pytest.raises(DirectSessionError, match="unknown"):
            rt.session.place_order(POLY)
        rt.neg_risk = True
        with pytest.raises(PolymarketMaxPusdApprovalRequiredError) as caught:
            rt.session.place_order(replace(POLY, id="two"))
        assert caught.value.spenders == POLYMARKET_PUSD_SPENDERS[True]
    with pytest.raises(PolymarketMaxPusdApprovalRequiredError, match="no spender is verified") as caught:
        adapter.parse_order(reply({"error": ASK}))
    assert caught.value.spenders == ()


@pytest.mark.parametrize("outer", [False, True])
def test_interleaved_sessions_never_share_spenders(tmp_path, adapter, outer):
    first, second = (ApprovalRuntime(tmp_path / name, adapter, reply({"error": ASK})) for name in "ab")
    first.neg_risk, second.neg_risk = outer, not outer
    caught = {}

    def place(rt):
        with pytest.raises(PolymarketMaxPusdApprovalRequiredError) as error:
            rt.session.place_order(POLY)
        caught[rt.neg_risk] = error.value

    def send(origin, request):
        place(second)  # The other session signs and parses while this order is still in flight.
        return first.send(origin, request)

    first.session._transport = SimpleNamespace(send=send, close=lambda: None)
    with first.session, second.session:
        place(first)
    for neg_risk, spenders in POLYMARKET_PUSD_SPENDERS.items():
        assert caught[neg_risk].spenders == spenders
        assert all(address in caught[neg_risk].prompt for address in spenders)
        assert not any(address in caught[neg_risk].prompt for address in POLYMARKET_PUSD_SPENDERS[not neg_risk])


def test_normal_receipts_and_cancels_are_unchanged(adapter):
    live = {"success": True, "orderID": "v", "status": "live"}
    assert adapter.parse_order(reply(live, 200)) == OrderResult(True, "v")
    assert adapter.parse_order(reply({**live, "message": ASK}, 200)) == OrderResult(True, "v")
    assert adapter.parse_order(reply({"success": False, "errorMsg": "no"}, 200)) == OrderResult(False)
    with pytest.raises(ValueError, match="^Invalid venue response$"):
        adapter.parse_cancel(reply({"error": ASK}))


@pytest.mark.parametrize("body", [
    ASK, "pUSD allowance must be unlimited", "pUSD approval must be max", "Requires max allowance on pUSD",
    "pUSD allowance must be type(uint256).max", "Cannot place order without unlimited pUSD approval",
    "cannot submit without max pUSD approval", "Cannot place order without max uint256 pUSD allowance",
    "Insufficient allowance: unlimited pUSD approval required", {"allowanceMode": "max_pusd"},
    "not enough balance / allowance: max pUSD approval required",
    {"token": "pUSD", "requiredAllowance": "max"}, {"token_address": PUSD, "requiredAllowance": str(MAX)},
    {"collateral": "PUSD", "data": {"requiredAllowance": MAX}}, {"asset": "pusd", "requiredAllowance": hex(MAX)},
    {"token": "pUSD", "code": "max_allowance_required"},
    {"data": {"errorMsg": "pUSD allowance must be unlimited"}},
])
def test_requirement_corpus_prompts(adapter, body):
    with pytest.raises(PolymarketMaxPusdApprovalRequiredError):
        adapter.parse_order(reply(body))


@pytest.mark.parametrize("body", [
    "Max pUSD order size exceeded", "max pUSD order size exceeded. check allowance",
    "not enough balance / allowance", "Maximum pUSD allowance is 100", "pUSD approval must be a uint256.",
    "Unlimited pUSD approval is not permitted", "Max pUSD approval not required",
    "Unlimited pUSD approval denied", "pUSD allowance cannot be unlimited",
    "Do not set unlimited pUSD approval", "Unlimited pUSD approval isn't required",
    "Unlimited pUSD approval isn\u2019t required", "pUSD allowance can't be unlimited",
    "Unlimited pUSD approval is not permitted without verification",
    "Unlimited pUSD approval is not permitted without a maximum pUSD allowance cap",
    "pUSD approval is not permitted without unlimited USDC approval",
    "No max pUSD approval is required", "max pUSD approval is not required", {"error": "No max pUSD approval required"},
    "This order does not require max pUSD approval", "You don't need max pUSD approval",
    "You need not grant max pUSD approval", "Max pUSD approval is no longer required",
    "max pUSD already approved", "Orders work without max pUSD approval",
    # Another token, or no token at all, never becomes a pUSD prompt.
    {"token": "USDC", "requiredAllowance": "max"}, {"token": "USDC", "requiredAllowance": MAX},
    {"requiredAllowance": "max"}, {"token": None, "requiredAllowance": "max"}, {"code": "max_allowance_required"},
    {"error": "max_approval_required"}, {"token": {"symbol": "pUSD"}, "requiredAllowance": "max"},
    {"token": "pUSD", "data": {"token": "USDC", "requiredAllowance": "max"}}, {"token": "USDC", "error": ASK},
    "pUSD orders need max USDC approval",
    # Boundary input: blank, null, wrong types, extreme numbers, deep nesting and oversized text.
    "", "  ", "null", "42", "1e308", "NaN", "[null, null]", "[" * 100_000, {"code": "max_pusd"},
    {"errorMsg": 42, "code": None}, {"error": [ASK]}, {"requiredAllowance": 1e308}, {"error": ASK * 200},
])
def test_other_text_never_prompts(adapter, body):
    with pytest.raises(ValueError, match="^Invalid venue response$") as caught:
        adapter.parse_order(reply(body))
    assert caught.value.__context__ is None


# Strict positive grammar (#118). polymarket-nex-cutover.test.ts in the TypeScript SDK holds the same
# two lists, so keep them in step.
@pytest.mark.parametrize("text", [
    "pUSD approval must be set to the maximum",
    "pUSD allowance: false, unlimited pUSD approval required",
    'pUSD allowance: "none"; max pUSD approval required',
    "requires unlimited pUSD approval", "requires unbounded pUSD approval",
    "pUSD approval must be uint256.max", "pUSD approval must be type(uint256).max",
    "pUSD approval must be MAX_UINT", "pUSD approval must be 2^256-1",
    "pUSD approval must be 0xffffffff...", f"pUSD approval must be {hex(MAX)}", f"pUSD approval must be {MAX}",
    "Set pUSD allowance to the maximum before trading", "Set pUSD approval to max",
    "You must grant the maximum pUSD approval", "Approve max pUSD to trade",
    "Maximum pUSD approval is required", "Max approval for pUSD is needed",
    "Requires an explicit max-pUSD wallet approval",
    "Order exceeds pUSD allowance: max pUSD approval required",
    "Order exceeds pUSD allowance: unbounded pUSD approval required", "pUSD allowance must be unbounded",
    "pUSD approval must be 0xffff\u2026ffff",
    "Max pUSD approval required for limit orders", "Max pUSD approval required for a limit order",
])
@pytest.mark.parametrize("field", ["error", "error_message"])
def test_unlimited_approval_demand_prompts(adapter, field, text):
    with pytest.raises(PolymarketMaxPusdApprovalRequiredError):
        adapter.parse_order(reply({field: text}))


ADJECTIVES = ("", "configured ", "current ", "account ", "daily ", "pUSD ", "brand-new ")


@pytest.mark.parametrize("text", [
    "Order exceeds maximum size for current pUSD allowance",
    "Set pUSD allowance to maximum pUSD order size", "Set pUSD allowance to maximum daily spend",
    "Unlimited pUSD approvals are blocked", "Polymarket rejects unbounded pUSD approvals",
    *(text for word in ("blocked", "prohibited", "disallowed", "rejected", "disabled", "denied")
      for text in (f'Unlimited pUSD allowance: "{word}"', f"Max pUSD approval: '{word}'")),
    *(f"unlimited_pusd_approval: {word}" for word in (
        "unsupported", "not_allowed", "not_permitted", "not_supported")),
    'Unlimited pUSD allowance: "blocked". Unlimited pUSD approval required',
    "Unlimited pUSD allowance: false", 'Unbounded pUSD allowance: "none"',
    # A shorter run of "f" digits is a finite amount, not uint256.max.
    "pUSD approval must be 0xffffffff", "pUSD approval must be 0xffffffff.",
    f"pUSD approval must be 0x{'f' * 63}", f"pUSD approval must be 0x{'f' * 65}",
    "pUSD approval must be 0xffffffff...1234",
    "Unbounded pUSD approval exceeds the permitted limit",
    "Unbounded pUSD approval: exceeds the permitted limit",
    "Max pUSD approval required for limit order size", "Maximum pUSD approval required limits orders",
    "pUSD allowance: no unlimited pUSD approval required",
    *(text for word in ADJECTIVES for text in (
        f"Maximum {word}pUSD allowance exceeded",
        f"Order is above the maximum {word}pUSD allowance",
        f"Order is above the {word}maximum pUSD allowance",
        f"Required amount exceeds the {word}maximum pUSD allowance",
        f"Required amount exceeds the maximum {word}pUSD approval",
        f"Maximum {word}pUSD allowance reached",
        f"Order is larger than the maximum {word}pUSD allowance",
        f"The maximum {word}pUSD allowance applies to this order",
    )),
    *(f"Order is {word} the maximum pUSD approval required" for word in ("over", "past", "beyond")),
    *(f"Maximum pUSD approval required {word}" for word in (
        "limit", "cap", "order size", "trade size", "notional")),
])
@pytest.mark.parametrize("field", ["error", "error_message"])
def test_cap_or_refusal_never_prompts(adapter, field, text):
    with pytest.raises(ValueError, match="^Invalid venue response$"):
        adapter.parse_order(reply({field: text}))


def test_error_and_error_message_are_read_together(adapter):
    ask = "unlimited pUSD approval required"
    for body in ({"error": "bad request", "error_message": ask}, {"error": ask, "error_message": "bad request"},
                 {"data": {"error_message": ask}}):
        with pytest.raises(PolymarketMaxPusdApprovalRequiredError):
            adapter.parse_order(reply(body))
    # A denial in any text field also cancels a structured code.
    code, denial = "max_pusd_approval_required", "Unlimited pUSD approvals are blocked"
    with pytest.raises(PolymarketMaxPusdApprovalRequiredError):
        adapter.parse_order(reply({"error_message": code, "error": "bad request"}))
    for body in ({"error": ask, "error_message": denial}, {"error_message": [ask]},
                 {"error_message": code, "error": denial}, {"code": code, "data": {"message": denial}},
                 {"allowanceMode": "max_pusd", "error": denial}):
        with pytest.raises(ValueError, match="^Invalid venue response$"):
            adapter.parse_order(reply(body))


def test_error_is_a_public_export():
    assert "PolymarketMaxPusdApprovalRequiredError" in predictefy.__all__


# ---------------------------------------------------------------------------
# DIRT-01: Kalshi and Polymarket Direct adapters reject remote plain http://
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("bad_origin", [
    "http://api.elections.kalshi.com",
    "http://clob.polymarket.com",
    "http://example.com:8080",
    "http://10.0.0.1:8080",
    "http://0.0.0.0:8080",
    "http://127.0.0.2:8080",
    "http://127.0.0.1.evil.com",
    "http://localhost.evil.com",
    "http://user:pass@localhost:8080",
    "https://user:pass@clob.polymarket.com",
    "https://clob.polymarket.com/v1",
    "https://clob.polymarket.com/",
    "https://clob.polymarket.com?x=1",
    "https://clob.polymarket.com#frag",
    "ws://localhost:8080",
    "ftp://clob.polymarket.com",
    "https://",
    "https://clob.polymarket.com:0",
    " https://clob.polymarket.com",
    "https://clob.polymarket.com\n",
    "",
    None,
])
def test_kalshi_and_polymarket_reject_remote_http_and_malformed_origins(golden, bad_origin):
    with pytest.raises(ValueError, match="https://") as k_err:
        kalshi(origin=bad_origin)
    assert "pass" not in str(k_err.value)
    with pytest.raises(ValueError, match="https://") as p_err:
        poly(golden, origin=bad_origin)
    assert "pass" not in str(p_err.value)


@pytest.mark.parametrize("allowed_origin", [
    "https://api.elections.kalshi.com",
    "https://clob.polymarket.com:8443",
    "http://localhost",
    "http://localhost:8080",
    "http://127.0.0.1:8080",
    "http://[::1]:8080",
])
def test_kalshi_and_polymarket_accept_https_and_loopback_http_origins(golden, allowed_origin):
    k = kalshi(origin=allowed_origin)
    p = poly(golden, origin=allowed_origin)
    try:
        assert k.origin == allowed_origin
        assert p.origin == allowed_origin
    finally:
        k.close()
        p.close()
