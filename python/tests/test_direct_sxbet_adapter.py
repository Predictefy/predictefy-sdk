"""Offline EIP-712 parity, fail-closed boundaries, key hygiene, and WAL tests for SxbetDirectAdapter."""
from __future__ import annotations

import decimal
import hashlib
import json
import pickle
import sys
from dataclasses import replace
from types import SimpleNamespace

import pytest

from predictefy.direct import (
    ActiveLease,
    DirectOrder,
    DirectSession,
    DirectSessionError,
    DirectWal,
    Fill,
    MarketExecutionSpecPayload,
    OrderResult,
    SxbetDirectAdapter,
    VenueResponse,
)
from predictefy.direct import _polymarket_signing as signing
from predictefy.direct.drop_copy import DropCopyBatcher
from predictefy.direct.sxbet_adapter import (
    SXBET_V3_BASE_TOKEN,
    SXBET_V3_CHAIN_ID,
    SXBET_V3_ESCROW,
    SXBET_V3_ODDS_SCALE,
    _plain_num_str,
    _sxbet_digest,
)

# Inputs from crates/exec-core-py/ci/sxbet_ctf_smoke.py, signed with ethers 6 for SX Bet's OBv3 domain.
LIVE_ESCROW = "0x890482680C3a0116aBB003B17e7D694D13a6c1eB"
KEY_42 = "0x" + "42" * 32
MAKER_42 = "0x17c5185167401eD00cF5F5b2fc97D9BBfDb7D025"
MARKET_HASH = "0x" + "ab" * 32
ORDER_ID_1 = "0x" + "11" * 32
ORDER_ID_2 = "0x" + "22" * 32
SX_SALT_HEX = "0xfedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
SX_API_KEY = "sx-secret-api-key-12345"
TS_MS = 1_800_000_000_000

GOLDEN_TRUE = (
    "0xb6440b4eb15ab78686b180cce1495e1aa69d5dfacc8643f1d6223ed9b416eacd",
    "0xa49cf02e278bf1ae5f4f9ea231b7b5e8fed10c095c7c046c0efa7583151a6a2d"
    "5d28e66ca0144cbcbc45c1a59e2c30a4575cec697c9a4a464b9b67f0be599de61c",
)
GOLDEN_FALSE = (
    "0x8959106b919bd06ef7abb258dbf33dae86676a3dd81359f242c474b2d72439a1",
    "0x0ff207435b802b7734311dba373d81230c19707614cfd5bb439370145821897f"
    "20db9b0d1e36d3716400710d409a95ec0815145b0b0c9a646c8f9202fa05105a1c",
)

ORDER = DirectOrder("sx-c1", MARKET_HASH, f"{MARKET_HASH}#0", "buy", 0.625, 10)
SPEC = MarketExecutionSpecPayload(
    1, "sxbet", MARKET_HASH, f"{MARKET_HASH}#0", LIVE_ESCROW,
    "0.00125", "5", 0, False, 8000, TS_MS, TS_MS + 60_000, 1,
    extra={"oddsLadderStepSize": 125, "orderSizeMinimumBaseUnits": "5000000"},
)


class SpoofInt(int):
    def __str__(self) -> str:
        return "1"


class SpoofStr(str):
    def __str__(self) -> str:
        return "1"


def response(body: object, status: int = 200) -> VenueResponse:
    return VenueResponse(status, json.dumps(body).encode("utf-8"))


def client_id_for(order_id: str) -> str:
    digest = hashlib.sha256(b"predictefy:sxbet:v3\0" + order_id.encode("utf-8")).hexdigest()
    return f"predictefy_{digest[:48]}"


def make_adapter(**kwargs: object) -> SxbetDirectAdapter:
    opts: dict[str, object] = dict(
        private_key_hex=KEY_42,
        api_key=SX_API_KEY,
        address=MAKER_42,
        native_signer=False,
        now_ms=lambda: TS_MS,
    )
    opts.update(kwargs)
    return SxbetDirectAdapter(**opts)  # type: ignore[arg-type]


class FakeSxbetSigner:
    def __init__(self, key_hex: str) -> None:
        self._key = bytearray.fromhex(key_hex[-64:])
        self.calls: list[tuple[dict[str, object], dict[str, object]]] = []
        self.closed = 0

    def sign_order(self, order: dict[str, object], domain: dict[str, object]) -> dict[str, str]:
        self.calls.append((dict(order), dict(domain)))
        hashed = _sxbet_digest(order, int(domain["chainId"]), str(domain["verifyingContract"]))  # type: ignore[arg-type]
        sig = signing.sign(self._key, hashed)
        return {"digest": "0x" + hashed.hex(), "signature": "0x" + sig.hex()}

    def close(self) -> None:
        self.closed += 1
        for i in range(len(self._key)):
            self._key[i] = 0


def test_eip712_golden_vectors_match_obv3_escrow() -> None:
    key = bytearray.fromhex(KEY_42[2:])
    for outcome_one, (want_digest, want_sig) in ((True, GOLDEN_TRUE), (False, GOLDEN_FALSE)):
        msg = {
            "marketHash": MARKET_HASH,
            "baseToken": SXBET_V3_BASE_TOKEN,
            "totalBetSize": "10000000",
            "percentageOdds": "62500000000000000000",
            "salt": SX_SALT_HEX,
            "expiry": 1_800_000_000,
            "maker": MAKER_42,
            "isMakerBettingOutcomeOne": outcome_one,
        }
        digest = _sxbet_digest(msg, SXBET_V3_CHAIN_ID, SXBET_V3_ESCROW)
        sig = signing.sign(key, digest)
        assert "0x" + digest.hex() == want_digest
        assert "0x" + sig.hex() == want_sig
        pub = signing.public_key(key, MAKER_42)
        assert signing.verified_signature(digest + sig, digest, pub) == sig


def test_sign_order_buy_sell_parity_and_wire_shape() -> None:
    py_adapter = make_adapter()
    native_adapter = make_adapter(native_signer=FakeSxbetSigner, address=None)
    assert py_adapter.venue == "sxbet"
    assert py_adapter.origin == "https://api.sx.bet"
    assert py_adapter._address == MAKER_42
    assert native_adapter._address == MAKER_42

    for order, spec, want_outcome_one, want_odds in (
        (ORDER, replace(SPEC, exchange_contract=None), True, "62500000000000000000"),
        (replace(ORDER, side="sell"), SPEC, False, "37500000000000000000"),
        (
            replace(ORDER, outcome_id=f"{MARKET_HASH}#1", price=0.62125),
            replace(SPEC, outcome_id=f"{MARKET_HASH}#1"),
            False, "62125000000000000000",
        ),
        (
            replace(ORDER, outcome_id=f"{MARKET_HASH}#1", side="sell", price=0.62125),
            replace(SPEC, outcome_id=f"{MARKET_HASH}#1"),
            True, "37875000000000000000",
        ),
    ):
        req_py = py_adapter.sign_order(order, spec, 42)
        req_native = native_adapter.sign_order(order, spec, 42)
        assert req_py == req_native
        assert (req_py.method, req_py.path) == ("POST", "/orders-v3")
        assert req_py.headers == {"Content-Type": "application/json", "x-sx-api-key": SX_API_KEY}
        assert SX_API_KEY not in repr(req_py)
        payload = json.loads(req_py.body or "{}")
        assert payload["waitForOutcome"] is True
        assert len(payload["orders"]) == 1
        wire_ord = payload["orders"][0]
        assert wire_ord["marketHash"] == MARKET_HASH
        assert wire_ord["baseToken"] == SXBET_V3_BASE_TOKEN
        assert wire_ord["totalBetSize"] == "10000000"
        assert wire_ord["percentageOdds"] == want_odds
        assert wire_ord["salt"] == f"0x{42:064x}"
        assert wire_ord["expiry"] == 1_800_003_600
        assert wire_ord["maker"] == MAKER_42
        assert wire_ord["isMakerBettingOutcomeOne"] is want_outcome_one
        assert wire_ord["timeInForce"] == "GTC"
        assert wire_ord["clientOrderId"] == client_id_for(order.id)
        hashed = _sxbet_digest(wire_ord, 4162, LIVE_ESCROW)
        sig_bytes = bytes.fromhex(wire_ord["orderSignature"][2:])
        assert signing.verified_signature(hashed + sig_bytes, hashed, py_adapter._public) == sig_bytes  # type: ignore[arg-type]

    # Native signer receives exact types (no bool/subclass) and expected domain.
    sent_order, sent_domain = native_adapter._native.calls[0]
    assert sent_domain == {
        "name": "OBv3 Escrow", "version": "1",
        "chainId": 4162, "verifyingContract": LIVE_ESCROW,
    }
    assert type(sent_order["expiry"]) is int
    assert type(sent_order["isMakerBettingOutcomeOne"]) is bool
    assert type(sent_order["totalBetSize"]) is str
    assert type(sent_order["percentageOdds"]) is str
    py_adapter.close()
    native_adapter.close()


def test_default_adapter_rejects_retired_market_escrow() -> None:
    adapter = make_adapter()
    retired = replace(SPEC, exchange_contract="0xF946f2AE410bCeF6cFe53FB27D4F178A79B7863D")
    with pytest.raises(ValueError):
        adapter.sign_order(ORDER, retired, 42)
    adapter.close()


def test_integer_fixed_point_math_ignores_caller_decimal_context() -> None:
    adapter = make_adapter()
    precise_spec = replace(SPEC, tick_size="0.00001", min_order_size="5", extra=None)
    with decimal.localcontext() as ctx:
        ctx.prec = 2
        req = adapter.sign_order(replace(ORDER, price=0.62125, size=12.345678), precise_spec, 7)
        payload = json.loads(req.body or "{}")["orders"][0]
        assert payload["percentageOdds"] == "62125000000000000000"
        assert payload["totalBetSize"] == "12345678"
        parsed = adapter.parse_order(response({
            "status": "success",
            "data": {"orders": [{
                "orderId": ORDER_ID_1,
                "status": "FILLED",
                "outcome": {"state": "FULLY_FILLED", "fillAmount": "12345678", "avgPrice": 0.62125},
            }]},
        }))
        assert parsed == OrderResult(True, ORDER_ID_1, (Fill(ORDER_ID_1, 12.345678, 0.62125),))
    # Scientific-notation float formatting avoids Decimal entirely.
    assert _plain_num_str(1e-5) == "0.00001"
    assert _plain_num_str(1e-7) == "0.0000001"
    assert _plain_num_str(5) == "5"
    adapter.close()


def test_credential_and_order_validation() -> None:
    other_addr = "0x" + "aa" * 20
    for bad_kwargs in (
        dict(private_key_hex=""),
        dict(private_key_hex="0x" + "00" * 32),
        dict(private_key_hex="0x" + "ff" * 32),
        dict(private_key_hex="0x" + "42" * 31),
        dict(private_key_hex=b"\x42" * 32),
        dict(private_key_hex=SpoofStr(KEY_42)),
        dict(api_key=""),
        dict(api_key="bad key"),
        dict(api_key="bad\nkey"),
        dict(api_key=SpoofStr(SX_API_KEY)),
        dict(address=other_addr),
        dict(address=MAKER_42[:-1] + "6"),
        dict(chain_id=0),
        dict(chain_id=True),
        dict(chain_id=1 << 64),
        dict(verifying_contract="0x" + "00" * 20),
        dict(base_token="0x" + "00" * 20),
        dict(time_in_force="DAY"),
        dict(expiry_seconds=0),
        dict(expiry_seconds=10**9),
        dict(native_signer=True),
    ):
        with pytest.raises(ValueError, match="Invalid SX Bet credentials") as exc:
            make_adapter(**bad_kwargs)
        assert exc.value.__context__ is None and exc.value.__cause__ is None

    adapter = make_adapter(expiry_seconds=5)
    for bad_order, bad_spec in (
        (replace(ORDER, price=0.0), SPEC),
        (replace(ORDER, price=1.0), SPEC),
        (replace(ORDER, price=0.6251), SPEC),  # off 0.00125 ladder
        (replace(ORDER, price=float("nan")), SPEC),
        (replace(ORDER, price=float("inf")), SPEC),
        (replace(ORDER, size=4.999999), SPEC),  # below 5 USDC min
        (replace(ORDER, size=5.0000001), SPEC),  # > 6 decimals
        (replace(ORDER, size=True), SPEC),  # type: ignore[arg-type]
        (replace(ORDER, market_id="bad"), replace(SPEC, market_id="bad", outcome_id="bad#0")),
        (replace(ORDER, outcome_id=f"{MARKET_HASH}#2"), replace(SPEC, outcome_id=f"{MARKET_HASH}#2")),
        (replace(ORDER, outcome_id="0x" + "cd" * 32 + "#0"), replace(SPEC, outcome_id="0x" + "cd" * 32 + "#0")),
        (ORDER, replace(SPEC, venue="polymarket")),
        (ORDER, replace(SPEC, exchange_contract="0x" + "cc" * 20)),
        (ORDER, replace(SPEC, extra={"marketHash": "0x" + "cd" * 32})),
        (ORDER, replace(SPEC, extra={"baseToken": SpoofStr(SXBET_V3_BASE_TOKEN)})),
        (ORDER, replace(SPEC, extra={"oddsLadderStepSize": True})),
        (ORDER, replace(SPEC, extra={"orderSizeMinimumBaseUnits": "20000000"})),
        (ORDER, replace(SPEC, taker_delay_ms=10_000)),  # expiry_seconds=5 cannot clear delay+2s
        (replace(ORDER, id=" "), SPEC),
    ):
        with pytest.raises(ValueError):
            adapter.sign_order(bad_order, bad_spec, 1)

    for bad_id in ("", " ", "0x1234", ORDER_ID_1[2:], "0x" + "zz" * 32, SpoofStr(ORDER_ID_1), None):
        with pytest.raises(ValueError):
            adapter.sign_cancel(bad_id)  # type: ignore[arg-type]
    adapter.close()


def test_parse_order_and_adversarial_boundaries() -> None:
    adapter = make_adapter()
    # Valid resting, partial fill, full fill, cancel-with-0, cancel-with-partial, reject.
    assert adapter.parse_order(response({
        "status": "success",
        "data": {"orders": [{"orderId": ORDER_ID_1, "status": "RESTED", "outcome": {"state": "RESTED"}}]},
    })) == OrderResult(True, ORDER_ID_1)
    assert adapter.parse_order(response({
        "status": "success",
        "data": {"orders": [{
            "orderId": ORDER_ID_1,
            "outcome": {"state": "FULLY_FILLED", "fillAmount": "10000000", "avgPrice": "0.625"},
        }]},
    })) == OrderResult(True, ORDER_ID_1, (Fill(ORDER_ID_1, 10.0, 0.625),))
    assert adapter.parse_order(response({
        "status": "success",
        "data": {"orders": [{
            "orderId": ORDER_ID_1,
            "outcome": {
                "state": "PARTIAL_FILL_RESTED", "fillAmount": "6000000",
                "fills": [
                    {"fillId": "f1", "fillAmount": "2000000", "price": "0.6"},
                    {"fillId": "f2", "size": "4", "avgPrice": "0.625"},
                ],
            },
        }]},
    })) == OrderResult(True, ORDER_ID_1, (Fill("f1", 2.0, 0.6), Fill("f2", 4.0, 0.625)))
    assert adapter.parse_order(response({
        "status": "success",
        "data": {"orders": [{"orderId": ORDER_ID_1, "outcome": {"state": "CANCELLED", "fillAmount": "0"}}]},
    })) == OrderResult(False, ORDER_ID_1)
    assert adapter.parse_order(response({
        "status": "success",
        "data": {"orders": [{
            "orderId": ORDER_ID_1,
            "outcome": {"state": "CANCELLED", "fillAmount": "5000000", "fillPrice": "0.6"},
        }]},
    })) == OrderResult(True, ORDER_ID_1, (Fill(ORDER_ID_1, 5.0, 0.6),))
    assert adapter.parse_order(response({
        "status": "failure", "data": {"orders": [{"status": "FAILED"}]},
    })) == OrderResult(False)

    # Correlated sell order complements percentageOdds back to caller's outcome price.
    sell_order = replace(ORDER, id="sx-sell-1", side="sell", price=0.625)
    adapter.sign_order(sell_order, SPEC, 9)
    sell_cid = client_id_for("sx-sell-1")
    sell_odds = str(SXBET_V3_ODDS_SCALE - 625 * 10**17)
    assert adapter.parse_order(response({
        "status": "success",
        "data": {"orders": [{
            "orderId": ORDER_ID_1, "clientOrderId": sell_cid,
            "outcome": {"state": "FULLY_FILLED", "fillAmount": "10000000", "percentageOdds": sell_odds},
        }]},
    })) == OrderResult(True, ORDER_ID_1, (Fill(ORDER_ID_1, 10.0, 0.625),))

    # Mismatched clientOrderId while pending fails closed.
    adapter.sign_order(ORDER, SPEC, 10)
    with pytest.raises(ValueError):
        adapter.parse_order(response({
            "status": "success",
            "data": {"orders": [{"orderId": ORDER_ID_1, "clientOrderId": client_id_for("other")}]},
        }))
    assert adapter.parse_order(
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "clientOrderId": client_id_for(ORDER.id)}]}}),
        expected_order_id=ORDER_ID_1,
    ) == OrderResult(True, ORDER_ID_1)

    # Adversarial malformed / contradictory / missing-fill-price payloads fail closed.
    for bad in (
        response(None),
        response([]),
        response({}),
        response({"status": "unknown", "data": {"orders": []}}),
        response({"status": "success", "data": {"orders": []}}),
        response({"status": "success", "data": {"orders": [None]}}),
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1}, {"orderId": ORDER_ID_2}]}}),
        response({"status": "success", "error": "boom", "data": {"orders": [{"orderId": ORDER_ID_1}]}}),
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "reason": "bad"}]}}),
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "status": "RESTED", "outcome": {"state": "FAILED"}}]}}),
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "status": "CANCELLED", "outcome": {"state": "RESTED"}}]}}),
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "status": "FILLED", "outcome": {"state": "FULLY_FILLED", "fillAmount": "0"}}]}}),
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "id": ORDER_ID_2}]}}),
        response({"status": "failure", "data": {"orders": [{"status": "RESTED"}]}}),
        response({"status": "failure", "data": {"orders": [{"orderId": ORDER_ID_1, "status": "FAILED"}]}}),
        response({"status": "failure", "data": {"orders": [{"status": "FAILED", "outcome": {"fillAmount": "1"}}]}}),
        # Missing fill price (never fabricate from row.price limit!).
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "price": "0.625", "outcome": {"state": "FULLY_FILLED", "fillAmount": "5000000"}}]}}),
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "outcome": {"state": "FULLY_FILLED", "fillAmount": "5000000", "avgPrice": "0"}}]}}),
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "outcome": {"state": "FULLY_FILLED", "fillAmount": "5000000", "avgPrice": "1.2"}}]}}),
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "outcome": {"state": "FULLY_FILLED", "fillAmount": True, "avgPrice": "0.5"}}]}}),
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "outcome": {"fillAmount": "5000000", "fills": [{"fillId": "f1", "fillAmount": "2000000", "price": "0.5"}]}}]}}),
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "fills": [], "outcome": {"fills": []}}]}}),
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "outcome": {"fills": [{"fillId": " ", "fillAmount": "1", "price": "0.5"}]}}]}}),
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1}]}} , status=500),
        VenueResponse(200, b'{"status":"success","status":"failure"}'),
        VenueResponse(200, b'{"status":"success","x":NaN}'),
        VenueResponse(200, b"\xff\xfe"),
    ):
        with pytest.raises(ValueError, match="Invalid venue") as exc:
            adapter.parse_order(bad)
        assert exc.value.__context__ is None

    with pytest.raises(ValueError):
        adapter.parse_order(
            response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1}]}}),
            expected_order_id=ORDER_ID_2,
        )
    adapter.close()


def test_parse_cancel_fail_closed_matrix() -> None:
    adapter = make_adapter()
    req = adapter.sign_cancel(ORDER_ID_1)
    assert (req.method, req.path) == ("DELETE", "/orders-v3")
    assert req.headers == {"Content-Type": "application/json", "x-sx-api-key": SX_API_KEY}
    assert req.body == json.dumps({"orders": [{"orderId": ORDER_ID_1}]}, separators=(",", ":"))

    assert adapter.parse_cancel(response({
        "status": "success",
        "data": {"cancelled": [{"orderId": ORDER_ID_1, "commandId": "cmd-1"}], "notCancelled": [], "unconfirmed": []},
    })) is True
    assert adapter.parse_cancel(response({
        "status": "success",
        "data": {"cancelled": [], "notCancelled": [{"orderId": ORDER_ID_1, "reason": "NOT_FOUND"}], "unconfirmed": []},
    }), expected_order_id=ORDER_ID_1) is False

    # Re-queue pending cancel and verify mismatched orderId fails closed.
    adapter.sign_cancel(ORDER_ID_1)
    with pytest.raises(ValueError):
        adapter.parse_cancel(response({
            "status": "success",
            "data": {"cancelled": [{"orderId": ORDER_ID_2, "commandId": "cmd-2"}], "notCancelled": [], "unconfirmed": []},
        }))

    for bad in (
        response({"status": "failure", "data": {"cancelled": [], "notCancelled": [], "unconfirmed": []}}),
        response({"status": "success", "data": {"cancelled": [{"orderId": ORDER_ID_1}], "notCancelled": [], "unconfirmed": []}}),
        response({"status": "success", "data": {"cancelled": [{"orderId": ORDER_ID_1, "commandId": SX_API_KEY}], "notCancelled": [], "unconfirmed": []}}),
        response({"status": "success", "data": {"cancelled": [{"orderId": ORDER_ID_1, "commandId": "cmd-1"}], "notCancelled": [{"orderId": ORDER_ID_1}], "unconfirmed": []}}),
        response({"status": "success", "data": {"cancelled": [], "notCancelled": [{"orderId": ORDER_ID_1, "reason": "CANCEL_PENDING"}], "unconfirmed": []}}),
        response({"status": "success", "data": {"cancelled": [], "notCancelled": [{"orderId": ORDER_ID_1, "reason": "CANCEL_AFTER_MATCH"}], "unconfirmed": []}}),
        response({"status": "success", "data": {"cancelled": [], "notCancelled": [], "unconfirmed": [{"orderId": ORDER_ID_1, "commandId": "cmd-1"}]}}),
        response({"status": "success", "data": {"cancelled": [{"orderId": ORDER_ID_1, "commandId": "cmd-1", "error": "x"}], "notCancelled": [], "unconfirmed": []}}),
        response({"status": "success", "data": {"cancelled": [{"orderId": ORDER_ID_1, "commandId": "cmd-1"}], "notCancelled": [], "unconfirmed": []}}, status=503),
    ):
        with pytest.raises(ValueError, match="Invalid venue") as exc:
            adapter.parse_cancel(bad)
        assert exc.value.__context__ is None
    adapter.close()


def test_key_zeroing_native_abi_close_races_and_wal_session(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    plain = make_adapter()
    key_buf, api_buf = plain._key, plain._api_key
    assert any(key_buf) and any(api_buf)
    assert SX_API_KEY not in repr(plain) and KEY_42[2:] not in repr(plain)
    with pytest.raises(TypeError):
        pickle.dumps(plain)
    plain.close()
    assert not any(key_buf) and not any(api_buf)

    # Auto-discovery requires exact int ABI_VERSION/RECORD_LEN (bool True rejected).
    module = SimpleNamespace(ABI_VERSION=1, RECORD_LEN=192, SxbetSigner=FakeSxbetSigner)
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", module)
    native = make_adapter(native_signer=None)
    assert native._native is not None and not any(native._key)
    owned = native._native
    native.close()
    native.close()
    assert owned.closed == 1 and native._native is None and not any(native._api_key)

    borrowed = FakeSxbetSigner(KEY_42)
    b_adapter = make_adapter(native_signer=borrowed)
    b_adapter.close()
    assert borrowed.closed == 0

    monkeypatch.setitem(sys.modules, "predictefy_exec_core", SimpleNamespace(ABI_VERSION=True, RECORD_LEN=192, SxbetSigner=FakeSxbetSigner))
    fallback = make_adapter(native_signer=None)
    assert fallback._native is None
    fallback.close()

    # Incomplete owned signer closed on failed init.
    closed: list[bool] = []
    with pytest.raises(ValueError, match="Invalid SX Bet credentials"):
        make_adapter(native_signer=lambda *_: SimpleNamespace(close=lambda: closed.append(True)))
    assert closed == [True]

    # Native bad signature / exception redaction.
    high_s = GOLDEN_TRUE[1][:66] + "a2d719935febb34343ba3e5a61d3cf5a6351f07d32ae55f57436f69c11dca35b1b"
    bad_sig = make_adapter(native_signer=SimpleNamespace(sign_order=lambda *_: {"digest": GOLDEN_TRUE[0], "signature": high_s}))
    with pytest.raises(ValueError, match="signing failed") as exc:
        bad_sig.sign_order(ORDER, SPEC, 1)
    assert exc.value.__context__ is None
    bad_sig.close()

    # Mid-signing close() races fail closed.
    holder: list[SxbetDirectAdapter] = []
    race = make_adapter(now_ms=lambda: (holder[0].close(), TS_MS)[1])
    holder.append(race)
    with pytest.raises(ValueError, match="Invalid signing timestamp"):
        race.sign_order(ORDER, SPEC, 1)
    assert race._closed and not any(race._key) and not any(race._api_key)
    with pytest.raises(RuntimeError, match="closed"):
        race.sign_order(ORDER, SPEC, 1)
    with pytest.raises(RuntimeError, match="closed"):
        race.sign_cancel(ORDER_ID_1)

    sign_holder: list[SxbetDirectAdapter] = []

    def close_during_sign(order: dict[str, object], domain: dict[str, object]) -> dict[str, str]:
        sign_holder[0].close()
        return FakeSxbetSigner(KEY_42).sign_order(order, domain)

    sign_race = make_adapter(native_signer=SimpleNamespace(sign_order=close_during_sign))
    sign_holder.append(sign_race)
    with pytest.raises(ValueError, match="signing failed"):
        sign_race.sign_order(ORDER, SPEC, 1)
    assert sign_race._closed

    # DirectSession + DirectWal: ambiguous unconfirmed cancel retained, no secrets leaked.
    adapter = make_adapter()
    path = tmp_path / "sxbet.wal"
    lease = ActiveLease("33333333-3333-4333-8333-333333333333", 1, "sxbet", "acct", TS_MS + 5000, 100)
    reports: list[dict[str, object]] = []
    replies = iter([
        response({"status": "success", "data": {"orders": [{"orderId": ORDER_ID_1, "status": "RESTED"}]}}),
        response({"status": "success", "data": {"cancelled": [], "notCancelled": [], "unconfirmed": [{"orderId": ORDER_ID_1, "commandId": "cmd-u"}]}}),
    ])

    def report(_m: str, _u: str, _h: object, body: dict[str, object]) -> dict[str, object]:
        reports.append(body)
        return {"success": True, "data": {"accepted": len(body["events"]), "duplicates": 0, "rejected": 0, "serverTimeMs": TS_MS}}  # type: ignore[arg-type]

    transport = SimpleNamespace(send=lambda *_args: next(replies), close=lambda: None)
    with DirectSession(
        lease=lease, wal=DirectWal(path), adapter=adapter, transport=transport,
        market_specs=SimpleNamespace(get=lambda *_args: SPEC),
        drop_copies=DropCopyBatcher(transport=report), now_ms=lambda: TS_MS,
    ) as session:
        assert session.place_order(ORDER) == OrderResult(True, ORDER_ID_1)
        with pytest.raises(DirectSessionError, match="unknown"):
            session.cancel_order(ORDER_ID_1)
        assert session.recover_pending()[0].type == "cancel"
    adapter.close()
    persisted = path.read_text() + json.dumps(reports)
    assert KEY_42[2:] not in persisted and SX_API_KEY not in persisted and "x-sx-api-key" not in persisted


def test_parse_order_r1_p1_regressions() -> None:
    # P1 #1: Validate clientOrderId BEFORE returning on the rejection path.
    adapter = make_adapter()
    adapter.sign_order(ORDER, SPEC, 11)
    cid_1 = client_id_for(ORDER.id)
    for bad_cid in (client_id_for("other"), "", "   ", 123):
        with pytest.raises(ValueError, match="Invalid venue"):
            adapter.parse_order(response({
                "status": "failure",
                "data": {"orders": [{"status": "FAILED", "clientOrderId": bad_cid}]},
            }))
        assert cid_1 in adapter._pending_orders

    # Malformed rejection matching cid_1 must not evict cid_1.
    with pytest.raises(ValueError, match="Invalid venue"):
        adapter.parse_order(response({
            "status": "failure",
            "data": {"orders": [{"status": "FAILED", "clientOrderId": cid_1, "orderId": ORDER_ID_1}]},
        }))
    assert cid_1 in adapter._pending_orders

    # Foreign non-predictefy clientOrderId fails closed even with multiple pending orders.
    order_2 = replace(ORDER, id="sx-c2", side="sell")
    adapter.sign_order(order_2, SPEC, 12)
    cid_2 = client_id_for(order_2.id)
    with pytest.raises(ValueError, match="Invalid venue"):
        adapter.parse_order(response({
            "status": "failure",
            "data": {"orders": [{"status": "FAILED", "clientOrderId": "foreign-order-99"}]},
        }))
    assert cid_1 in adapter._pending_orders and cid_2 in adapter._pending_orders

    # Matching rejection pops only the rejected order and returns OrderResult(False).
    assert adapter.parse_order(response({
        "status": "failure",
        "data": {"orders": [{"status": "FAILED", "clientOrderId": cid_1}]},
    })) == OrderResult(False)
    assert cid_1 not in adapter._pending_orders and cid_2 in adapter._pending_orders
    adapter.close()

    # P1 #2: Fail closed on odds-based fills when order side cannot be established.
    sell_odds = str(SXBET_V3_ODDS_SCALE - 625 * 10**17)  # 0.375 raw -> 0.625 sell price
    fresh = make_adapter()
    for odds_payload in (
        {"orderId": ORDER_ID_1, "outcome": {"state": "FULLY_FILLED", "fillAmount": "10000000", "percentageOdds": sell_odds}},
        {
            "orderId": ORDER_ID_1, "clientOrderId": client_id_for("untracked-sell"),
            "outcome": {"state": "FULLY_FILLED", "fillAmount": "10000000", "percentageOdds": sell_odds},
        },
        {
            "orderId": ORDER_ID_1,
            "outcome": {
                "state": "FULLY_FILLED", "fillAmount": "10000000",
                "fills": [{"fillId": "f-odds", "fillAmount": "10000000", "percentageOdds": sell_odds}],
            },
        },
    ):
        with pytest.raises(ValueError, match="Invalid venue"):
            fresh.parse_order(response({"status": "success", "data": {"orders": [odds_payload]}}))

    # Correlated buy side parses percentageOdds directly without complementing.
    fresh.sign_order(ORDER, SPEC, 13)
    buy_cid = client_id_for(ORDER.id)
    assert fresh.parse_order(response({
        "status": "success",
        "data": {"orders": [{
            "orderId": ORDER_ID_1, "clientOrderId": buy_cid,
            "outcome": {"state": "FULLY_FILLED", "fillAmount": "10000000", "percentageOdds": "62500000000000000000"},
        }]},
    })) == OrderResult(True, ORDER_ID_1, (Fill(ORDER_ID_1, 10.0, 0.625),))

    # P1 #3: Reject duplicate fill IDs even when aggregate fillAmount matches.
    for dup_fills in (
        [
            {"fillId": "dup-1", "fillAmount": "2000000", "price": "0.6"},
            {"fillId": "dup-1", "fillAmount": "2000000", "price": "0.6"},
        ],
        [
            {"id": "dup-id", "fillAmount": "2000000", "price": "0.6"},
            {"id": "dup-id", "fillAmount": "2000000", "price": "0.6"},
        ],
        [
            {"fillAmount": "2000000", "price": "0.6"},  # fallback f"{ORDER_ID_1}:0"
            {"fillId": f"{ORDER_ID_1}:0", "fillAmount": "2000000", "price": "0.6"},
        ],
    ):
        with pytest.raises(ValueError, match="Invalid venue"):
            fresh.parse_order(response({
                "status": "success",
                "data": {"orders": [{
                    "orderId": ORDER_ID_1,
                    "outcome": {"state": "PARTIAL_FILL_RESTED", "fillAmount": "4000000", "fills": dup_fills},
                }]},
            }))

    # P1 #4: Never inherit row limit percentageOdds as execution fill price.
    fresh.sign_order(ORDER, SPEC, 14)
    with pytest.raises(ValueError, match="Invalid venue"):
        fresh.parse_order(response({
            "status": "success",
            "data": {"orders": [{
                "orderId": ORDER_ID_1,
                "clientOrderId": buy_cid,
                "percentageOdds": "62500000000000000000",
                "outcome": {"state": "FULLY_FILLED", "fillAmount": "10000000"},
            }]},
        }))
    assert buy_cid in fresh._pending_orders

    # Actual execution avgPrice succeeds even when it differs from row limit percentageOdds.
    assert fresh.parse_order(response({
        "status": "success",
        "data": {"orders": [{
            "orderId": ORDER_ID_1,
            "clientOrderId": buy_cid,
            "percentageOdds": "62500000000000000000",
            "outcome": {"state": "FULLY_FILLED", "fillAmount": "10000000", "avgPrice": "0.6"},
        }]},
    })) == OrderResult(True, ORDER_ID_1, (Fill(ORDER_ID_1, 10.0, 0.6),))

    # P1 #5: Reject contradictory RESTED status with positive fills.
    for contradictory in (
        {"orderId": ORDER_ID_1, "status": "RESTED", "outcome": {"state": "RESTED", "fillAmount": "5000000", "avgPrice": "0.6"}},
        {
            "orderId": ORDER_ID_1, "status": "RESTED",
            "outcome": {"state": "RESTED", "fills": [{"fillId": "f1", "fillAmount": "5000000", "price": "0.6"}]},
        },
        {"orderId": ORDER_ID_1, "status": "ACCEPTED", "outcome": {"state": "RESTED", "fillAmount": "5000000", "avgPrice": "0.6"}},
        {"orderId": ORDER_ID_1, "status": "RESTED", "fills": [{"fillId": "f1", "fillAmount": "5000000", "price": "0.6"}]},
        {"orderId": ORDER_ID_1, "status": "RESTED", "outcome": {"fillAmount": "5000000", "avgPrice": "0.6"}},
    ):
        with pytest.raises(ValueError, match="Invalid venue"):
            fresh.parse_order(response({"status": "success", "data": {"orders": [contradictory]}}))

    # Valid PARTIAL_FILL_RESTED and zero-fill RESTED remain accepted.
    assert fresh.parse_order(response({
        "status": "success",
        "data": {"orders": [{
            "orderId": ORDER_ID_1, "status": "RESTED",
            "outcome": {"state": "PARTIAL_FILL_RESTED", "fillAmount": "5000000", "avgPrice": "0.6"},
        }]},
    })) == OrderResult(True, ORDER_ID_1, (Fill(ORDER_ID_1, 5.0, 0.6),))
    assert fresh.parse_order(response({
        "status": "success",
        "data": {"orders": [{"orderId": ORDER_ID_1, "status": "RESTED", "outcome": {"state": "RESTED", "fillAmount": "0"}}]},
    })) == OrderResult(True, ORDER_ID_1)
    fresh.close()


def test_parse_order_r2_p1_fill_id_null_fallback_and_validation() -> None:
    adapter = make_adapter()

    # Valid fallback when fillId is explicitly None, and valid matching fillId + id.
    assert adapter.parse_order(response({
        "status": "success",
        "data": {"orders": [{
            "orderId": ORDER_ID_1,
            "outcome": {
                "state": "PARTIAL_FILL_RESTED", "fillAmount": "6000000",
                "fills": [
                    {"fillId": None, "id": "alt-1", "fillAmount": "2000000", "price": "0.6"},
                    {"fillId": "f-2", "id": "f-2", "fillAmount": "2000000", "price": "0.6"},
                    {"fillId": None, "id": None, "fillAmount": "2000000", "price": "0.6"},
                ],
            },
        }]},
    })) == OrderResult(True, ORDER_ID_1, (
        Fill("alt-1", 2.0, 0.6),
        Fill("f-2", 2.0, 0.6),
        Fill(f"{ORDER_ID_1}:2", 2.0, 0.6),
    ))

    # Reject duplicate id values even when fillId is explicitly None.
    for bad_fills in (
        [
            {"fillId": None, "id": "dup-1", "fillAmount": "2000000", "price": "0.6"},
            {"fillId": None, "id": "dup-1", "fillAmount": "2000000", "price": "0.6"},
        ],
        [
            {"fillId": None, "id": "dup-2", "fillAmount": "2000000", "price": "0.6"},
            {"fillId": "dup-2", "fillAmount": "2000000", "price": "0.6"},
        ],
        [
            {"fillId": None, "id": None, "fillAmount": "2000000", "price": "0.6"},
            {"fillId": None, "id": f"{ORDER_ID_1}:0", "fillAmount": "2000000", "price": "0.6"},
        ],
        # Conflicting fillId and id.
        [{"fillId": "f-1", "id": "f-2", "fillAmount": "4000000", "price": "0.6"}],
        # Non-string non-None or blank fillId / id fail closed.
        [{"fillId": 123, "id": "f-1", "fillAmount": "4000000", "price": "0.6"}],
        [{"fillId": True, "id": "f-1", "fillAmount": "4000000", "price": "0.6"}],
        [{"fillId": None, "id": 123, "fillAmount": "4000000", "price": "0.6"}],
        [{"fillId": "f-1", "id": 123, "fillAmount": "4000000", "price": "0.6"}],
        [{"fillId": "", "id": "f-1", "fillAmount": "4000000", "price": "0.6"}],
        [{"fillId": "f-1", "id": "   ", "fillAmount": "4000000", "price": "0.6"}],
        [{"fillId": None, "id": "", "fillAmount": "4000000", "price": "0.6"}],
        [{"fillId": ["f-1"], "fillAmount": "4000000", "price": "0.6"}],
        [{"fillId": {"x": 1}, "fillAmount": "4000000", "price": "0.6"}],
        [{"fillId": None, "id": ["f-1"], "fillAmount": "4000000", "price": "0.6"}],
    ):
        with pytest.raises(ValueError, match="Invalid venue"):
            adapter.parse_order(response({
                "status": "success",
                "data": {"orders": [{
                    "orderId": ORDER_ID_1,
                    "outcome": {"state": "PARTIAL_FILL_RESTED", "fillAmount": "4000000", "fills": bad_fills},
                }]},
            }))
    adapter.close()


# ---------------------------------------------------------------------------
# DIRT-05: SX Bet TIMEOUT is outcome-unknown, never accepted without a fill
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("outcome_payload", [
    {"state": "TIMEOUT"},
    {"state": "TIMEOUT", "fillAmount": "0"},
    {"state": "TIMEOUT", "fillAmount": "5000000", "avgPrice": "0.625"},
    {"state": "TIMEOUT", "fills": [{"fillId": "f1", "fillAmount": "5000000", "price": "0.625"}]},
])
def test_sxbet_timeout_fails_closed_as_outcome_unknown(outcome_payload: dict[str, object]) -> None:
    adapter = make_adapter()
    adapter.sign_order(ORDER, SPEC, 99)
    cid = client_id_for(ORDER.id)
    with pytest.raises(ValueError, match="Invalid venue data") as exc:
        adapter.parse_order(
            response({
                "status": "success",
                "data": {"orders": [{
                    "orderId": ORDER_ID_1,
                    "status": "SUBMITTED",
                    "commandId": "550e8400-e29b-41d4-a716-446655440000",
                    "clientOrderId": cid,
                    "outcome": outcome_payload,
                }]},
            }),
            expected_client_order_id=ORDER.id,
        )
    assert exc.value.__context__ is None
    # Pending tracking stays intact because the outcome is not settled.
    assert cid in adapter._pending_orders
    adapter.close()


def test_sxbet_timeout_in_direct_session_keeps_pending_intent_for_reconciliation(tmp_path) -> None:
    adapter = make_adapter()
    path = tmp_path / "sxbet-timeout.wal"
    lease = ActiveLease("33333333-3333-4333-8333-333333333333", 1, "sxbet", "acct", TS_MS + 5000, 100)
    timeout_reply = response({
        "status": "success",
        "data": {"orders": [{
            "orderId": ORDER_ID_1,
            "status": "SUBMITTED",
            "commandId": "550e8400-e29b-41d4-a716-446655440000",
            "outcome": {"state": "TIMEOUT"},
        }]},
    })
    transport = SimpleNamespace(send=lambda *_args: timeout_reply, close=lambda: None)

    def report(_m: str, _u: str, _h: object, body: dict[str, object]) -> dict[str, object]:
        return {"success": True, "data": {"accepted": len(body["events"]), "duplicates": 0, "rejected": 0, "serverTimeMs": TS_MS}}  # type: ignore[arg-type]

    with DirectSession(
        lease=lease,
        wal=DirectWal(path),
        adapter=adapter,
        transport=transport,
        market_specs=SimpleNamespace(get=lambda *_args: SPEC),
        drop_copies=DropCopyBatcher(transport=report),
        now_ms=lambda: TS_MS,
    ) as session:
        with pytest.raises(DirectSessionError, match="^Venue outcome unknown$"):
            session.place_order(ORDER)
        pending = session.recover_pending()
        assert len(pending) == 1
        assert pending[0].id == ORDER.id
        assert pending[0].type == "intent"
        assert pending[0].venue_order_id is None
    adapter.close()
