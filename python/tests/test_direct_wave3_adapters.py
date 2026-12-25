"""Offline parity, R1 cancel/error boundaries, and key hygiene for Wave 3 Direct adapters."""
from __future__ import annotations

import base64
import decimal
import hmac
import json
import pickle
import sys
from concurrent.futures import ThreadPoolExecutor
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
    GeminiDirectAdapter,
    MarketExecutionSpecPayload,
    OrderResult,
    PolymarketUsDirectAdapter,
    VenueRequest,
    VenueResponse,
)
from predictefy.direct.drop_copy import DropCopyBatcher

# Golden Ed25519 test vectors from crates/exec-core/src/polymarket_us.rs.
PM_US_KEY_ID = "123e4567-e89b-42d3-a456-426614174000"
PM_US_SEED_32_B64 = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA="
PM_US_SEED_64_B64 = (
    "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyB5tVYuj+ZU+UB4sRLoqYunkB+FOuaVvtfg45ELrQSWZA=="
)
PM_US_EXPECTED_ORDERS_SIG = (
    "Vxgwmsszqmcutr+AgdAgArkRnI2wWZTdMSAm5YfoCsHvQa5Louhtsrb3Nvj5lZaigKer73ljQczjLRUXuGpYCA=="
)
PM_US_TS = 1_700_000_000_000
PM_US_LONG = "ORDER_INTENT_BUY_LONG"  # A fill price is a YES price, so a reply must say YES or NO.

# Golden HMAC-SHA384 test vector from crates/exec-core/src/gemini.rs.
GEMINI_KEY = "test-key"
GEMINI_SECRET = "test-secret-\u03c0"
GEMINI_TS_MS = 1_700_000_000_123
GEMINI_GOLDEN_PAYLOAD = (
    "eyJyZXF1ZXN0IjoiL3YxL3ByZWRpY3Rpb24tbWFya2V0cy9vcmRlci9jYW5jZWwi"
    "LCJub25jZSI6MTcwMDAwMDAwMDEyMywiYWNjb3VudCI6ImNhZsOpIiwib3JkZXJJ"
    "ZCI6MTIzNDU2Nzg5fQ=="
)
GEMINI_GOLDEN_SIG = (
    "f8d5b831bdda2559589d99234c38575b9cef387ad5bafdaf"
    "c310cbce3e9b6cbc43562242b3c076fe1727e9285a909486"
)

PM_US_ORDER = DirectOrder("pm-c1", "nba-lal-bos", "nba-lal-bos:long", "buy", 0.425, 10)
PM_US_SPEC = MarketExecutionSpecPayload(
    1, "polymarket_us", PM_US_ORDER.market_id, PM_US_ORDER.outcome_id,
    None, "0.001", "1", 0, False, 0, PM_US_TS, PM_US_TS + 10_000, 1,
)
GEMINI_ORDER = DirectOrder(
    "gem-c1", "gemi-GEMI-BTC-2026", "GEMI:ev1:GEMI-BTC-2026:yes", "buy", 0.42, 5,
)
GEMINI_SPEC = MarketExecutionSpecPayload(
    1, "gemini", GEMINI_ORDER.market_id, GEMINI_ORDER.outcome_id,
    None, "0.01", "1", 0, False, 0, GEMINI_TS_MS, GEMINI_TS_MS + 10_000, 1,
)


def response(body: object, status: int = 200) -> VenueResponse:
    return VenueResponse(status, json.dumps(body).encode("utf-8"))


class FakePmUsSigner:
    def __init__(self, key_id: str, secret_b64: str) -> None:
        self.key_id = key_id
        self.secret_b64 = secret_b64
        self.calls: list[tuple[str, str, int]] = []
        self.closed = 0

    def sign_request(self, method: str, path: str, timestamp_ms: int) -> dict[str, str]:
        self.calls.append((method, path, timestamp_ms))
        return {
            "X-PM-Access-Key": self.key_id,
            "X-PM-Timestamp": str(timestamp_ms),
            "X-PM-Signature": base64.b64encode(bytes(64)).decode("ascii"),
        }

    def close(self) -> None:
        self.closed += 1


class FakeGeminiSigner:
    def __init__(self, api_key: str, api_secret: str) -> None:
        self.api_key = api_key
        self.api_secret = api_secret
        self.calls: list[str] = []
        self.closed = 0

    def sign_payload(self, payload_json: str) -> dict[str, str]:
        self.calls.append(payload_json)
        encoded = base64.b64encode(payload_json.encode("utf-8")).decode("ascii")
        sig = hmac.digest(self.api_secret.encode("utf-8"), encoded.encode("ascii"), "sha384").hex()
        return {
            "X-GEMINI-APIKEY": self.api_key,
            "X-GEMINI-PAYLOAD": encoded,
            "X-GEMINI-SIGNATURE": sig,
        }

    def close(self) -> None:
        self.closed += 1


def pm_us(secret: str = PM_US_SEED_32_B64, **kwargs: object) -> PolymarketUsDirectAdapter:
    opts: dict[str, object] = dict(
        api_key_id=PM_US_KEY_ID,
        api_secret_key=secret,
        native_signer=False,
        now_ms=lambda: PM_US_TS,
    )
    opts.update(kwargs)
    return PolymarketUsDirectAdapter(**opts)  # type: ignore[arg-type]


def gemini(**kwargs: object) -> GeminiDirectAdapter:
    opts: dict[str, object] = dict(
        api_key=GEMINI_KEY,
        api_secret=GEMINI_SECRET,
        native_signer=False,
        now_ms=lambda: GEMINI_TS_MS,
    )
    opts.update(kwargs)
    return GeminiDirectAdapter(**opts)  # type: ignore[arg-type]


@pytest.mark.parametrize("secret", [PM_US_SEED_32_B64, PM_US_SEED_64_B64])
def test_polymarket_us_ed25519_golden_vector_and_order_body(secret: str) -> None:
    pytest.importorskip("cryptography")
    adapter = pm_us(secret)
    assert adapter.venue == "polymarket_us"
    assert adapter.origin == "https://api.polymarket.us"
    req = adapter.sign_order(PM_US_ORDER, PM_US_SPEC, 1)
    assert (req.method, req.path) == ("POST", "/v1/orders")
    assert req.headers == {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "X-PM-Access-Key": PM_US_KEY_ID,
        "X-PM-Timestamp": str(PM_US_TS),
        "X-PM-Signature": PM_US_EXPECTED_ORDERS_SIG,
    }
    assert req.body == json.dumps({
        "marketSlug": "nba-lal-bos",
        "intent": "ORDER_INTENT_BUY_LONG",
        "type": "ORDER_TYPE_LIMIT",
        "price": {"value": "0.425", "currency": "USD"},
        "quantity": 10,
        "tif": "TIME_IN_FORCE_GOOD_TILL_CANCEL",
        "manualOrderIndicator": "MANUAL_ORDER_INDICATOR_AUTOMATIC",
    }, separators=(",", ":"))
    assert "X-PM-Signature" not in repr(req)
    adapter.close()


def test_polymarket_us_short_complement_and_cancel_query_exclusion() -> None:
    pytest.importorskip("cryptography")
    adapter = pm_us()
    short_buy = replace(PM_US_ORDER, outcome_id="nba-lal-bos:short", side="buy", price=0.35, size=2.5)
    short_spec = replace(PM_US_SPEC, outcome_id=short_buy.outcome_id)
    body = json.loads(adapter.sign_order(short_buy, short_spec, 2).body or "{}")
    assert body["intent"] == "ORDER_INTENT_BUY_SHORT"
    assert body["price"] == {"value": "0.650", "currency": "USD"}
    assert body["quantity"] == 2.5

    short_sell = replace(short_buy, side="sell")
    assert json.loads(adapter.sign_order(short_sell, short_spec, 3).body or "{}")["intent"] == (
        "ORDER_INTENT_SELL_SHORT"
    )
    long_sell = replace(PM_US_ORDER, side="sell")
    assert json.loads(adapter.sign_order(long_sell, PM_US_SPEC, 4).body or "{}")["intent"] == (
        "ORDER_INTENT_SELL_LONG"
    )

    override_spec = replace(
        PM_US_SPEC, extra={"marketSlug": "override-slug", "outcomeSide": "long"},
    )
    assert json.loads(adapter.sign_order(PM_US_ORDER, override_spec, 5).body or "{}")[
        "marketSlug"
    ] == "override-slug"

    # Cancel uses cached slug from parse_order and encodes special path characters.
    parsed = adapter.parse_order(response({"id": "ord/1 ?"}))
    assert parsed == OrderResult(True, "ord/1 ?")
    cancel = adapter.sign_cancel("ord/1 ?")
    assert cancel.method == "POST"
    assert cancel.path == "/v1/order/ord%2F1%20%3F/cancel"
    assert cancel.body == '{"marketSlug":"override-slug"}'

    # Explicit market_slug overrides cache.
    explicit = adapter.sign_cancel("ord-2", market_slug="other-slug")
    assert explicit.body == '{"marketSlug":"other-slug"}'

    # Query string is validated and excluded from Ed25519 signature preimage.
    raw_req = adapter._request("GET", "/v1/orders?limit=10")
    assert raw_req.path == "/v1/orders?limit=10"
    assert raw_req.headers["X-PM-Signature"] == adapter._request("GET", "/v1/orders").headers[
        "X-PM-Signature"
    ]
    adapter.close()


def test_polymarket_us_key_and_order_validation() -> None:
    pytest.importorskip("cryptography")
    raw = bytearray(base64.b64decode(PM_US_SEED_64_B64))
    raw[-1] ^= 0x01
    corrupted_64 = base64.b64encode(raw).decode("ascii")
    zero_pub = base64.b64encode(bytes(raw[:32]) + bytes(32)).decode("ascii")
    for bad_secret in (
        "", "not!b64", PM_US_SEED_32_B64.rstrip("="), PM_US_SEED_32_B64 + "\n",
        base64.b64encode(bytes(31)).decode("ascii"),
        base64.b64encode(bytes(33)).decode("ascii"),
        corrupted_64, zero_pub,
    ):
        with pytest.raises(ValueError, match="Invalid Polymarket US credentials") as exc:
            pm_us(bad_secret)
        assert exc.value.__context__ is None

    for bad_key_id in ("", " ", "key\nid", "key id", 123):
        with pytest.raises(ValueError, match="Invalid Polymarket US credentials"):
            pm_us(api_key_id=bad_key_id)

    adapter = pm_us()
    for bad_order, bad_spec in (
        (replace(PM_US_ORDER, price=0.009), replace(PM_US_SPEC, tick_size="0.001")),
        (replace(PM_US_ORDER, price=0.991), replace(PM_US_SPEC, tick_size="0.001")),
        (replace(PM_US_ORDER, price=0.4255), replace(PM_US_SPEC, tick_size="0.0005")),
        (replace(PM_US_ORDER, size=0.5), PM_US_SPEC),
        (replace(PM_US_ORDER, outcome_id="invalid"), replace(PM_US_SPEC, outcome_id="invalid")),
        (PM_US_ORDER, replace(PM_US_SPEC, extra={"outcomeSide": "short"})),
        (PM_US_ORDER, replace(PM_US_SPEC, venue="polymarket")),
        (replace(PM_US_ORDER, size=float("nan")), PM_US_SPEC),
        (replace(PM_US_ORDER, size=True), PM_US_SPEC),  # type: ignore[arg-type]
    ):
        with pytest.raises(ValueError):
            adapter.sign_order(bad_order, bad_spec, 1)

    for bad_id in (".", "..", " ", "a\nb", "unknown-id"):
        with pytest.raises(ValueError):
            adapter.sign_cancel(bad_id)
    with pytest.raises(ValueError):
        adapter._request("GET", "/v1/orders#frag")
    with pytest.raises(ValueError):
        adapter._request("GET", "//evil.example/v1/orders")
    adapter.close()


def test_polymarket_us_receipt_and_cancel_r1_boundaries() -> None:
    adapter = pm_us(native_signer=FakePmUsSigner)
    assert adapter.parse_order(response({
        "order": {"id": "o1", "marketSlug": "s1", "state": "ORDER_STATE_NEW"},
    })) == OrderResult(True, "o1")
    assert adapter.sign_cancel("o1").body == '{"marketSlug":"s1"}'

    assert adapter.parse_order(response({
        "id": "o2",
        "order": {"id": "o2", "state": "ORDER_STATE_REJECTED", "cumQuantity": "0"},
    })) == OrderResult(False)
    assert adapter.parse_order(response({
        "id": "o3", "intent": PM_US_LONG,
        "executions": [{"execId": "e1", "quantity": "2", "price": {"value": "0.40", "currency": "USD"}}],
    })) == OrderResult(True, "o3", (Fill("e1", 2.0, 0.4),))
    assert adapter.parse_order(response({
        "order": {"id": "o4", "intent": PM_US_LONG, "state": "ORDER_STATE_FILLED", "cumQuantity": "3", "avgPx": "0.55"},
    })) == OrderResult(True, "o4", (Fill("o4", 3.0, 0.55),))
    assert adapter.parse_order(response({
        "order": {"id": "o5", "state": "ORDER_STATE_CANCELED", "cumQuantity": "0"},
    })) == OrderResult(False, "o5")

    for bad_order_resp in (
        response({"id": "a", "order": {"id": "b"}}),
        response({"id": "o", "order": {"id": "o", "state": "UNKNOWN_STATE"}}),
        response({"id": "o", "order": {"id": "o", "state": "ORDER_STATE_REJECTED", "cumQuantity": "1"}}),
        response({"id": "o", "error": "boom"}),
        response({"id": "o", "error": False}),
        response({"id": "o", "intent": PM_US_LONG, "executions": [{"execId": "", "quantity": "1", "price": "0.5"}]}),
        response({"id": "o", "intent": PM_US_LONG, "executions": [{"quantity": "1", "price": "1.5"}]}),
        response({"order": {"id": "o", "intent": PM_US_LONG, "state": "ORDER_STATE_FILLED", "cumQuantity": "1"}}),
    ):
        with pytest.raises(ValueError):
            adapter.parse_order(bad_order_resp)

    # P1 #1: Per-order pending slug correlation without overwriting order A with order B.
    order_a = replace(PM_US_ORDER, id="pm-a", market_id="slug-a", outcome_id="slug-a:long")
    spec_a = replace(PM_US_SPEC, market_id="slug-a", outcome_id="slug-a:long")
    order_b = replace(PM_US_ORDER, id="pm-b", market_id="slug-b", outcome_id="slug-b:long")
    spec_b = replace(PM_US_SPEC, market_id="slug-b", outcome_id="slug-b:long")
    adapter.sign_order(order_a, spec_a, 10)
    adapter.sign_order(order_b, spec_b, 11)
    # Without correlation key or response slug, do NOT blindly assign B's slug to A.
    assert adapter.parse_order(response({"id": "ord-uncorr", "state": "ORDER_STATE_NEW"})) == (
        OrderResult(True, "ord-uncorr")
    )
    with pytest.raises(ValueError):
        adapter.sign_cancel("ord-uncorr")
    assert adapter.sign_cancel("ord-uncorr", market_slug="slug-a").body == '{"marketSlug":"slug-a"}'
    # Correlated by clientOrderId resolves A's own slug even though B was signed later.
    assert adapter.parse_order(response({
        "id": "ord-a", "clientOrderId": "pm-a", "state": "ORDER_STATE_NEW",
    })) == OrderResult(True, "ord-a")
    assert adapter.sign_cancel("ord-a").body == '{"marketSlug":"slug-a"}'
    # Response marketSlug/market mismatch against correlated pending order or each other fails closed.
    with pytest.raises(ValueError):
        adapter.parse_order(response({
            "id": "ord-b", "clientOrderId": "pm-b", "marketSlug": "slug-a", "state": "ORDER_STATE_NEW",
        }))
    with pytest.raises(ValueError):
        adapter.parse_order(response({
            "id": "ord-x", "marketSlug": "slug-a", "market": "slug-b", "state": "ORDER_STATE_NEW",
        }))
    with pytest.raises(ValueError):
        adapter.parse_order(response({
            "id": "ord-x", "marketSlug": "slug-a", "order": {"id": "ord-x", "marketSlug": "slug-b"},
        }))
    assert adapter.parse_order(response({
        "id": "ord-b", "market": "slug-b", "state": "ORDER_STATE_NEW",
    })) == OrderResult(True, "ord-b")
    assert adapter.sign_cancel("ord-b").body == '{"marketSlug":"slug-b"}'
    # Once B is pending alone and matched by clientOrderId, a subsequent uncorrelated response uses nothing.
    adapter.parse_order(response({
        "id": "ord-b2", "clientOrderId": "pm-b", "state": "ORDER_STATE_NEW",
    }))
    assert adapter.parse_order(response({"id": "ord-after", "state": "ORDER_STATE_NEW"})) == (
        OrderResult(True, "ord-after")
    )
    with pytest.raises(ValueError):
        adapter.sign_cancel("ord-after")

    # R2 P1 #1: Replayed ID-only receipt preserves cached slug and does not consume pending order B.
    r2_a = replace(PM_US_ORDER, id="pm-r2-a", market_id="slug-r2-a", outcome_id="slug-r2-a:long")
    r2_spec_a = replace(PM_US_SPEC, market_id="slug-r2-a", outcome_id="slug-r2-a:long")
    r2_b = replace(PM_US_ORDER, id="pm-r2-b", market_id="slug-r2-b", outcome_id="slug-r2-b:long")
    r2_spec_b = replace(PM_US_SPEC, market_id="slug-r2-b", outcome_id="slug-r2-b:long")
    adapter.sign_order(r2_a, r2_spec_a, 20)
    assert adapter.parse_order(response({"id": "ord-r2-a"})) == OrderResult(True, "ord-r2-a")
    assert adapter.sign_cancel("ord-r2-a").body == '{"marketSlug":"slug-r2-a"}'

    adapter.sign_order(r2_b, r2_spec_b, 21)
    assert adapter.parse_order(response({"id": "ord-r2-a"})) == OrderResult(True, "ord-r2-a")
    assert adapter.sign_cancel("ord-r2-a").body == '{"marketSlug":"slug-r2-a"}'
    assert adapter._pending_slugs == {"pm-r2-b": "slug-r2-b"}

    with pytest.raises(ValueError):
        adapter.parse_order(response({"id": "ord-r2-a", "marketSlug": "slug-r2-b"}))
    with pytest.raises(ValueError):
        adapter.parse_order(response({"id": "ord-r2-a", "clientOrderId": "pm-r2-b"}))
    assert adapter._pending_slugs == {"pm-r2-b": "slug-r2-b"}
    assert adapter.parse_order(response({"id": "ord-r2-a", "clientOrderId": "pm-r2-a"})) == (
        OrderResult(True, "ord-r2-a")
    )
    assert adapter._pending_slugs == {"pm-r2-b": "slug-r2-b"}
    assert adapter.parse_order(response({"id": "ord-r2-b"})) == OrderResult(True, "ord-r2-b")
    assert adapter.sign_cancel("ord-r2-a").body == '{"marketSlug":"slug-r2-a"}'
    assert adapter.sign_cancel("ord-r2-b").body == '{"marketSlug":"slug-r2-b"}'

    r2_c = replace(PM_US_ORDER, id="pm-r2-c", market_id="slug-r2-a", outcome_id="slug-r2-a:long")
    adapter.sign_order(r2_c, r2_spec_a, 22)
    assert adapter.parse_order(response({"id": "ord-r2-a", "marketSlug": "slug-r2-a"})) == (
        OrderResult(True, "ord-r2-a")
    )
    assert adapter._pending_slugs == {"pm-r2-c": "slug-r2-a"}
    assert adapter.parse_order(response({"id": "ord-r2-c"})) == OrderResult(True, "ord-r2-c")
    assert adapter.sign_cancel("ord-r2-c").body == '{"marketSlug":"slug-r2-a"}'

    # P1 #2: Top-level state/status/error must not be suppressed by nested order object.
    for bad_envelope in (
        response({"state": "ORDER_STATE_REJECTED", "order": {"id": "o", "state": "ORDER_STATE_NEW"}}),
        response({"state": "ORDER_STATE_NEW", "order": {"id": "o", "state": "ORDER_STATE_REJECTED"}}),
        response({"state": "INVALID", "order": {"id": "o", "state": "ORDER_STATE_NEW"}}),
        response({"status": "ORDER_STATE_REJECTED", "order": {"id": "o", "state": "ORDER_STATE_NEW"}}),
        response({"status": "rejected", "order": {"id": "o", "state": "ORDER_STATE_NEW"}}),
        response({"status": "error", "order": {"id": "o", "state": "ORDER_STATE_NEW"}}),
        response({"order": {"id": "o", "state": "ORDER_STATE_NEW", "error": "boom"}}),
        response({"error": "boom", "order": {"id": "o", "state": "ORDER_STATE_NEW"}}),
        response({"order": {"id": "o", "state": "ORDER_STATE_NEW", "status": "ORDER_STATE_FILLED"}}),
    ):
        with pytest.raises(ValueError):
            adapter.parse_order(bad_envelope)

    # P1 #3: Reconcile execution quantities against cumQuantity using exact arithmetic.
    assert adapter.parse_order(response({
        "order": {"id": "o-sum", "intent": PM_US_LONG, "state": "ORDER_STATE_PARTIALLY_FILLED", "cumQuantity": "0.3"},
        "executions": [
            {"execId": "e1", "quantity": "0.1", "price": "0.40"},
            {"execId": "e2", "quantity": "0.2", "price": "0.50"},
        ],
    })) == OrderResult(True, "o-sum", (Fill("e1", 0.1, 0.4), Fill("e2", 0.2, 0.5)))
    for bad_recon in (
        response({
            "order": {"id": "o-r1", "intent": PM_US_LONG, "state": "ORDER_STATE_FILLED", "cumQuantity": "5"},
            "executions": [{"execId": "e1", "quantity": "2", "price": "0.40"}],
        }),
        response({
            "order": {"id": "o-r2", "intent": PM_US_LONG, "state": "ORDER_STATE_FILLED", "cumQuantity": "0"},
            "executions": [{"execId": "e1", "quantity": "1", "price": "0.40"}],
        }),
        response({
            "order": {"id": "o-r3", "intent": PM_US_LONG, "state": "ORDER_STATE_FILLED", "cumQuantity": "3", "avgPx": "0.50"},
            "executions": [],
        }),
        response({
            "cumQuantity": "4",
            "order": {"id": "o-r4", "intent": PM_US_LONG, "state": "ORDER_STATE_FILLED", "cumQuantity": "3", "avgPx": "0.50"},
        }),
    ):
        with pytest.raises(ValueError):
            adapter.parse_order(bad_recon)

    # P1 #4: Never fabricate fill price from order limit price when avgPx is missing.
    for missing_avg in (
        response({"order": {
            "id": "o-p1", "intent": PM_US_LONG, "state": "ORDER_STATE_FILLED", "cumQuantity": "1",
            "price": {"value": "0.55", "currency": "USD"},
        }}),
        response({"order": {
            "id": "o-p2", "intent": PM_US_LONG, "state": "ORDER_STATE_FILLED", "cumQuantity": "1", "price": "0.55",
        }}),
        response({"order": {
            "id": "o-p3", "intent": PM_US_LONG, "state": "ORDER_STATE_PARTIALLY_FILLED", "cumQuantity": "2",
            "avgPx": "", "price": {"value": "0.55"},
        }}),
    ):
        with pytest.raises(ValueError):
            adapter.parse_order(missing_avg)
    assert adapter.parse_order(response({
        "order": {
            "id": "o-p4", "intent": PM_US_LONG, "state": "ORDER_STATE_FILLED", "cumQuantity": "2",
            "avgPx": "0.52", "price": {"value": "0.55", "currency": "USD"},
        },
    })) == OrderResult(True, "o-p4", (Fill("o-p4", 2.0, 0.52),))

    # parse_cancel R1: explicit confirmations vs non-cancel vs malformed errors.
    assert adapter.parse_cancel(response({"order": {"id": "o1", "state": "ORDER_STATE_CANCELED"}})) is True
    assert adapter.parse_cancel(response({"state": "ORDER_STATE_CANCELED"})) is True
    assert adapter.parse_cancel(response({"state": "ORDER_STATE_CANCELED", "canceled": True})) is True
    assert adapter.parse_cancel(response({"state": "ORDER_STATE_PENDING_CANCEL", "canceled": False})) is False
    assert adapter.parse_cancel(response({"canceled": True})) is True
    assert adapter.parse_cancel(response({"canceled": False})) is False
    assert adapter.parse_cancel(response({"result": "ok"})) is True
    assert adapter.parse_cancel(response({"order": {"id": "o1", "state": "ORDER_STATE_PENDING_CANCEL"}})) is False
    assert adapter.parse_cancel(response({"order": {"id": "o1", "state": "ORDER_STATE_FILLED"}})) is False
    assert adapter.parse_cancel(response({
        "state": "ORDER_STATE_CANCELED", "status": "ORDER_STATE_CANCELED",
    })) is True
    assert adapter.parse_cancel(response({
        "order": {"id": "o1", "state": "ORDER_STATE_CANCELED", "status": "ORDER_STATE_CANCELED"},
    })) is True
    assert adapter.parse_cancel(response({"order": {"id": "o1", "status": "ORDER_STATE_CANCELED"}})) is True
    assert adapter.parse_cancel(response({"order": {"id": "o1", "status": "ORDER_STATE_FILLED"}})) is False

    # The venue answers a successful cancel with an empty object.
    assert adapter.parse_cancel(response({})) is True

    # P1 #5: Contradictory cancel payloads must raise ValueError.
    for bad_cancel in (
        response(None),
        response([]),
        response({"id": "o1"}),
        response({"order": {"id": "o1"}}),
        response({"order": {"id": "o1", "state": "ORDER_STATE_CANCELED"}, "error": "partial"}),
        response({"order": {"id": "o1", "state": "ORDER_STATE_CANCELED", "error": "partial"}}),
        response({"order": {"id": "o1", "state": "ORDER_STATE_CANCELED"}, "code": 500}),
        response({"order": {"id": "o1", "state": "UNKNOWN"}}),
        response({"order": {"id": " ", "state": "ORDER_STATE_CANCELED"}}),
        response({"id": "o2", "order": {"id": "o1", "state": "ORDER_STATE_CANCELED"}}),
        response({"state": "ORDER_STATE_CANCELED", "canceled": False}),
        response({"canceled": True, "state": "ORDER_STATE_OPEN"}),
        response({"canceled": True, "state": "ORDER_STATE_NEW"}),
        response({"order": {"id": "o1", "state": "ORDER_STATE_CANCELED"}, "canceled": False}),
        response({"order": {"id": "o1", "state": "ORDER_STATE_NEW"}, "canceled": True}),
        response({"order": {"id": "o1", "state": "ORDER_STATE_CANCELED", "canceled": False}}),
        response({"state": "ORDER_STATE_CANCELED", "order": {"id": "o1", "state": "ORDER_STATE_FILLED"}}),
        # R2 P1 #2: Top-level and nested status must agree with state and cancellation fields.
        response({"state": "ORDER_STATE_CANCELED", "status": "ORDER_STATE_FILLED"}),
        response({"state": "ORDER_STATE_CANCELED", "status": "ORDER_STATE_OPEN"}),
        response({"state": "ORDER_STATE_CANCELED", "status": "ORDER_STATE_PARTIALLY_FILLED"}),
        response({"state": "ORDER_STATE_CANCELED", "status": "ORDER_STATE_REJECTED"}),
        response({"state": "ORDER_STATE_CANCELED", "status": "UNKNOWN"}),
        response({"state": "ORDER_STATE_CANCELED", "status": None}),
        response({"canceled": True, "status": "ORDER_STATE_FILLED"}),
        response({"canceled": True, "status": "ORDER_STATE_PARTIALLY_FILLED"}),
        response({"canceled": True, "status": "ORDER_STATE_REJECTED"}),
        response({"canceled": True, "status": "ORDER_STATE_OPEN"}),
        response({"result": "ok", "status": "ORDER_STATE_FILLED"}),
        response({"state": "ORDER_STATE_CANCELED", "order": {"id": "o1", "status": "ORDER_STATE_FILLED"}}),
        response({
            "state": "ORDER_STATE_CANCELED",
            "order": {"id": "o1", "state": "ORDER_STATE_CANCELED", "status": "ORDER_STATE_FILLED"},
        }),
        response({
            "canceled": True,
            "order": {"id": "o1", "state": "ORDER_STATE_CANCELED", "status": "ORDER_STATE_PARTIALLY_FILLED"},
        }),
        response({"canceled": True, "order": {"id": "o1", "status": "ORDER_STATE_REJECTED"}}),
        response({"order": {"id": "o1", "state": "ORDER_STATE_CANCELED", "status": "ORDER_STATE_OPEN"}}),
        response({"order": {"id": "o1", "state": "ORDER_STATE_CANCELED", "status": "UNKNOWN"}}),
        response({"order": {"id": "o1", "state": "ORDER_STATE_CANCELED", "status": None}}),
        response({"order": {"id": "o1", "state": "ORDER_STATE_PENDING_CANCEL", "status": "ORDER_STATE_FILLED"}}),
        response({"state": "ORDER_STATE_PENDING_CANCEL", "result": "ok"}),
        response({"canceled": False, "result": "ok"}),
        response({"canceled": "true"}),
        response({"result": "error"}),
        response({"order": {"id": "o1", "state": "ORDER_STATE_CANCELED"}}, status=503),
        VenueResponse(200, b'{"result":"ok","result":"err"}'),
        VenueResponse(200, b'{"canceled":true,"v":NaN}'),
        VenueResponse(200, b"\xff"),
        VenueResponse(200, b"sensitive garbage"),
    ):
        with pytest.raises(ValueError, match="Invalid venue") as exc:
            adapter.parse_cancel(bad_cancel)
        assert exc.value.__context__ is None
    adapter.close()


def test_gemini_hmac_sha384_golden_vector_and_order_body() -> None:
    adapter = gemini(account="primary-acct")
    assert adapter.venue == "gemini"
    assert adapter.origin == "https://api.gemini.com"
    golden_req = adapter._request("/v1/prediction-markets/order/cancel", {"orderId": 123456789})
    assert golden_req.method == "POST"
    assert golden_req.body == ""
    assert golden_req.path == "/v1/prediction-markets/order/cancel"
    # Verify exact Rust golden vector using millisecond nonce directly via pure-Python fallback.
    raw_json = (
        '{"request":"/v1/prediction-markets/order/cancel",'
        '"nonce":1700000000123,"account":"caf\u00e9","orderId":123456789}'
    )
    encoded = base64.b64encode(raw_json.encode("utf-8")).decode("ascii")
    assert encoded == GEMINI_GOLDEN_PAYLOAD
    assert hmac.digest(GEMINI_SECRET.encode("utf-8"), encoded.encode("ascii"), "sha384").hex() == (
        GEMINI_GOLDEN_SIG
    )

    order_req = adapter.sign_order(GEMINI_ORDER, GEMINI_SPEC, 1)
    assert (order_req.method, order_req.path, order_req.body) == (
        "POST", "/v1/prediction-markets/order", "",
    )
    assert order_req.headers["Content-Type"] == "text/plain"
    assert order_req.headers["Content-Length"] == "0"
    assert order_req.headers["Cache-Control"] == "no-cache"
    decoded_payload = base64.b64decode(order_req.headers["X-GEMINI-PAYLOAD"]).decode("utf-8")
    assert decoded_payload == json.dumps({
        "request": "/v1/prediction-markets/order",
        "nonce": 1_700_000_000,
        "account": "primary-acct",
        "symbol": "GEMI-BTC-2026",
        "orderType": "limit",
        "side": "buy",
        "quantity": "5",
        "price": "0.42",
        "outcome": "yes",
        "timeInForce": "good-til-cancel",
    }, separators=(",", ":"))
    expected_sig = hmac.digest(
        GEMINI_SECRET.encode("utf-8"),
        order_req.headers["X-GEMINI-PAYLOAD"].encode("ascii"),
        "sha384",
    ).hex()
    assert order_req.headers["X-GEMINI-SIGNATURE"] == expected_sig
    assert "X-GEMINI-SIGNATURE" not in repr(order_req)
    adapter.close()


def test_gemini_native_golden_and_cancel_and_validation() -> None:
    adapter = gemini(native_signer=FakeGeminiSigner, maker_or_cancel=True)
    order_req = adapter.sign_order(
        replace(GEMINI_ORDER, market_id="GEMI-ETH-2026", outcome_id="no", price=0.05, size=2.5),
        replace(GEMINI_SPEC, market_id="GEMI-ETH-2026", outcome_id="no", tick_size="0.01"),
        7,
    )
    payload = json.loads(base64.b64decode(order_req.headers["X-GEMINI-PAYLOAD"]).decode("utf-8"))
    assert payload["symbol"] == "GEMI-ETH-2026"
    assert payload["outcome"] == "no"
    assert payload["price"] == "0.05"
    assert payload["quantity"] == "2.5"
    assert payload["makerOrCancel"] is True

    cancel_req = adapter.sign_cancel("123456789")
    cancel_payload = json.loads(base64.b64decode(cancel_req.headers["X-GEMINI-PAYLOAD"]).decode("utf-8"))
    assert cancel_payload == {
        "request": "/v1/prediction-markets/order/cancel",
        "nonce": 1_700_000_000,
        "orderId": 123456789,
    }
    assert adapter._native.calls[-1] == json.dumps(cancel_payload, separators=(",", ":"))

    for bad_id in ("0", "-1", "01", "abc", "", " 1", str(2**53)):
        with pytest.raises(ValueError):
            adapter.sign_cancel(bad_id)

    for bad_kwargs in (
        dict(api_key=""),
        dict(api_secret=""),
        dict(api_key="a\nb"),
        dict(api_secret="a\0b"),
        dict(account="bad account"),
        dict(time_in_force="invalid"),
        dict(time_in_force="immediate-or-cancel", maker_or_cancel=True),
        dict(nonce_mode=""),
        dict(nonce_mode="seconds"),
        dict(nonce_mode=None),
        dict(nonce_mode=["timestamp"]),
        dict(native_signer=True),
    ):
        with pytest.raises(ValueError, match="Invalid Gemini credentials") as exc:
            gemini(**bad_kwargs)
        assert exc.value.__context__ is None

    for bad_order, bad_spec in (
        (replace(GEMINI_ORDER, market_id="BAD-SYMBOL"), replace(GEMINI_SPEC, market_id="BAD-SYMBOL")),
        (replace(GEMINI_ORDER, outcome_id="maybe"), replace(GEMINI_SPEC, outcome_id="maybe")),
        (replace(GEMINI_ORDER, size=0.5), GEMINI_SPEC),
        (GEMINI_ORDER, replace(GEMINI_SPEC, extra={"outcome": "no"})),
        (GEMINI_ORDER, replace(GEMINI_SPEC, venue="kalshi")),
    ):
        with pytest.raises(ValueError):
            adapter.sign_order(bad_order, bad_spec, 1)
    adapter.close()


def gemini_nonce(request: VenueRequest) -> int:
    encoded = request.headers["X-GEMINI-PAYLOAD"]
    signature = hmac.digest(GEMINI_SECRET.encode("utf-8"), encoded.encode("ascii"), "sha384").hex()
    assert request.headers["X-GEMINI-SIGNATURE"] == signature
    return json.loads(base64.b64decode(encoded))["nonce"]


@pytest.mark.parametrize("signer", [False, FakeGeminiSigner])
def test_gemini_nonce_mode_fits_both_key_types(signer: object) -> None:
    clock = GEMINI_TS_MS

    def nonces(**kwargs: object) -> list[int]:
        nonlocal clock
        clock = GEMINI_TS_MS
        adapter = gemini(native_signer=signer, now_ms=lambda: clock, **kwargs)
        found = [gemini_nonce(adapter.sign_order(GEMINI_ORDER, GEMINI_SPEC, 1)), gemini_nonce(adapter.sign_cancel("1"))]
        clock -= 2000  # A corrected clock must move a time-based nonce back too.
        found.append(gemini_nonce(adapter.sign_cancel("1")))
        clock += 3000
        found.append(gemini_nonce(adapter.sign_cancel("1")))
        adapter.close()
        return found

    second = GEMINI_TS_MS // 1000
    assert nonces(nonce_mode="timestamp") == [second, second, second - 2, second + 1]
    assert nonces() == nonces(nonce_mode="timestamp")
    assert nonces(nonce_mode="incremental") == [
        GEMINI_TS_MS, GEMINI_TS_MS + 1, GEMINI_TS_MS + 2, GEMINI_TS_MS + 1000,
    ]


def test_gemini_incremental_nonce_fails_closed_and_is_never_reused() -> None:
    top = gemini(nonce_mode="incremental", now_ms=lambda: 2**53 - 1)
    assert gemini_nonce(top.sign_cancel("1")) == 2**53 - 1
    with pytest.raises(ValueError, match="signing failed"):
        top.sign_cancel("1")
    top.close()
    # A refused order must not use up a number.
    adapter = gemini(nonce_mode="incremental")
    with pytest.raises(ValueError):
        adapter.sign_order(replace(GEMINI_ORDER, size=0.5), GEMINI_SPEC, 1)
    assert gemini_nonce(adapter.sign_cancel("1")) == GEMINI_TS_MS
    # Sessions can share one adapter from several threads.
    with ThreadPoolExecutor(8) as pool:
        found = list(pool.map(lambda _: gemini_nonce(adapter.sign_cancel("1")), range(400)))
    assert sorted(found) == list(range(GEMINI_TS_MS + 1, GEMINI_TS_MS + 401))
    adapter.close()


def test_gemini_receipt_and_cancel_r1_boundaries() -> None:
    adapter = gemini()
    assert adapter.parse_order(response({"orderId": 987, "status": "open"})) == OrderResult(True, "987")
    assert adapter.parse_order(response({
        "orderId": "988", "status": "filled", "filledQuantity": "5", "avgExecutionPrice": "0.42",
    })) == OrderResult(True, "988", (Fill("988", 5.0, 0.42),))
    assert adapter.parse_order(response({
        "orderId": "990", "status": "partially_filled", "filledQuantity": "2", "avgExecutionPrice": "0.40",
    })) == OrderResult(True, "990", (Fill("990", 2.0, 0.4),))
    assert adapter.parse_order(response({"status": "rejected", "orderId": ""})) == OrderResult(False)
    assert adapter.parse_order(response({"orderId": 989, "status": "cancelled"})) == OrderResult(False, "989")
    assert adapter.parse_order(response({"orderId": 991, "status": "open", "result": "ok"})) == (
        OrderResult(True, "991")
    )

    for bad_order in (
        response({"orderId": True, "status": "open"}),
        response({"orderId": 0, "status": "open"}),
        response({"orderId": 2**53, "status": "open"}),
        # P1 #6: Canonical positive safe-integer validation for string order IDs.
        response({"orderId": "abc", "status": "open"}),
        response({"orderId": "01", "status": "open"}),
        response({"orderId": "0", "status": "open"}),
        response({"orderId": "-1", "status": "open"}),
        response({"orderId": "+1", "status": "open"}),
        response({"orderId": " 1", "status": "open"}),
        response({"orderId": "1\n", "status": "open"}),
        response({"orderId": str(2**53), "status": "open"}),
        response({"orderId": "9" * 100, "status": "open"}),
        response({"orderId": 1, "status": "unknown"}),
        response({"orderId": 1, "status": "rejected"}),
        # P1 #7: filled / partially_filled require positive filledQuantity and valid avgExecutionPrice.
        response({"orderId": 1, "status": "filled"}),
        response({"orderId": 1, "status": "filled", "filledQuantity": "0"}),
        response({"orderId": 1, "status": "filled", "filledQuantity": 0, "avgExecutionPrice": "0.4"}),
        response({"orderId": 1, "status": "filled", "filledQuantity": ""}),
        response({"orderId": 1, "status": "partially_filled"}),
        response({"orderId": 1, "status": "partially_filled", "filledQuantity": "0"}),
        response({"orderId": 1, "status": "partially_filled", "filledQuantity": "2"}),
        response({"orderId": 1, "status": "filled", "filledQuantity": "2"}),
        response({"orderId": 1, "status": "filled", "filledQuantity": "2", "avgExecutionPrice": "1.2"}),
        # P1 #8: Reject contradictory error / reason / result fields even when orderId & status exist.
        response({"orderId": 1, "status": "open", "error": "boom"}),
        response({"orderId": 1, "status": "open", "error": False}),
        response({"orderId": 1, "status": "open", "errors": ["bad"]}),
        response({"orderId": 1, "status": "open", "reason": "InsufficientFunds"}),
        response({"orderId": 1, "status": "open", "result": "error"}),
        response({"orderId": 1, "status": "open", "result": ""}),
        response({
            "orderId": 1, "status": "filled", "filledQuantity": "2",
            "avgExecutionPrice": "0.4", "error": "partial",
        }),
        response({"status": "rejected", "orderId": "", "error": "boom"}),
        response({"status": "rejected", "orderId": "", "reason": "InsufficientFunds"}),
        response({"status": "rejected", "orderId": "", "result": "ok"}),
    ):
        with pytest.raises(ValueError):
            adapter.parse_order(bad_order)

    assert adapter.parse_cancel(response({"result": "ok"})) is True
    assert adapter.parse_cancel(response({"result": "error", "reason": "OrderNotFound"})) is False
    for bad_cancel in (
        response(None),
        response([]),
        response({}),
        response({"error": "OrderNotFound"}),
        response({"result": "ok", "error": "partial"}),
        response({"result": "ok", "reason": "conflict"}),
        response({"result": "ok", "results": [{"orderId": 1, "result": "ok"}]}),
        response({"results": [{"orderId": 1, "result": "ok"}, {"orderId": 2, "error": "OrderNotFound"}]}),
        response({"result": "error", "reason": 123}),
        response({"result": "unknown"}),
        response({"result": None}),
        response({"result": "ok"}, status=502),
        VenueResponse(200, b'{"result":"ok","result":"error"}'),
        VenueResponse(200, b'{"result":"ok","v":NaN}'),
        VenueResponse(200, b"\xff"),
        VenueResponse(200, b"sensitive garbage"),
    ):
        with pytest.raises(ValueError, match="Invalid venue") as exc:
            adapter.parse_cancel(bad_cancel)
        assert exc.value.__context__ is None
    adapter.close()


def test_gemini_price_formatting_ignores_caller_decimal_context() -> None:
    # P1 #9: Low caller Decimal precision must never round or alter signed limit prices.
    adapter = gemini()
    precise_spec = replace(GEMINI_SPEC, tick_size="0.0001")
    for price_float, expected in (
        (0.4251, "0.4251"),
        (0.425, "0.425"),
        (0.42, "0.42"),
        (0.0001, "0.0001"),
        (0.9999, "0.9999"),
        (0.1, "0.1"),
    ):
        with decimal.localcontext() as ctx:
            ctx.prec = 2
            req = adapter.sign_order(replace(GEMINI_ORDER, price=price_float), precise_spec, 1)
        payload = json.loads(base64.b64decode(req.headers["X-GEMINI-PAYLOAD"]).decode("utf-8"))
        assert payload["price"] == expected
    adapter.close()


def test_key_zeroing_native_discovery_abi_and_close_races(monkeypatch: pytest.MonkeyPatch) -> None:
    pytest.importorskip("cryptography")
    plain_pm = pm_us()
    seed = plain_pm._seed
    assert any(seed)
    assert PM_US_SEED_32_B64 not in repr(plain_pm)
    with pytest.raises(TypeError):
        pickle.dumps(plain_pm)
    plain_pm.close()
    assert not any(seed)

    plain_gem = gemini()
    secret = plain_gem._secret
    assert any(secret)
    assert GEMINI_SECRET not in repr(plain_gem)
    with pytest.raises(TypeError):
        pickle.dumps(plain_gem)
    plain_gem.close()
    assert not any(secret)

    # Auto-discovery of predictefy_exec_core with valid ABI owns and closes signer, wipes Python buffer.
    module = SimpleNamespace(
        ABI_VERSION=1, RECORD_LEN=192,
        PolymarketUsSigner=FakePmUsSigner, GeminiSigner=FakeGeminiSigner,
    )
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", module)
    native_pm = pm_us(native_signer=None)
    assert native_pm._native is not None and not any(native_pm._seed)
    owned_pm = native_pm._native
    native_pm.close()
    native_pm.close()
    assert owned_pm.closed == 1 and native_pm._native is None

    native_gem = gemini(native_signer=None)
    assert native_gem._native is not None and not any(native_gem._secret)
    owned_gem = native_gem._native
    native_gem.close()
    native_gem.close()
    assert owned_gem.closed == 1 and native_gem._native is None

    # Borrowed instance is never closed by adapter.close().
    borrowed_pm = FakePmUsSigner(PM_US_KEY_ID, PM_US_SEED_32_B64)
    borrowed_gem = FakeGeminiSigner(GEMINI_KEY, GEMINI_SECRET)
    a_pm = pm_us(native_signer=borrowed_pm)
    a_gem = gemini(native_signer=borrowed_gem)
    a_pm.close()
    a_gem.close()
    assert borrowed_pm.closed == 0 and borrowed_gem.closed == 0

    # Incompatible ABI is ignored; missing cryptography raises RuntimeError for Polymarket US.
    incompatible = SimpleNamespace(
        ABI_VERSION=True, RECORD_LEN=192,
        PolymarketUsSigner=FakePmUsSigner, GeminiSigner=FakeGeminiSigner,
    )
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", incompatible)
    with monkeypatch.context() as mp:
        mp.setattr("predictefy.direct.polymarket_us_adapter._ed25519_module", lambda: None)
        with pytest.raises(RuntimeError, match="cryptography"):
            pm_us(native_signer=None)
    fallback_gem = gemini(native_signer=None)
    assert fallback_gem._native is None
    fallback_gem.close()

    # Incomplete owned signer is closed on failed init.
    closed: list[bool] = []
    with pytest.raises(ValueError, match="Invalid Polymarket US credentials"):
        pm_us(native_signer=lambda *_: SimpleNamespace(close=lambda: closed.append(True)))
    with pytest.raises(ValueError, match="Invalid Gemini credentials"):
        gemini(native_signer=lambda *_: SimpleNamespace(close=lambda: closed.append(True)))
    assert closed == [True, True]

    # Native malformed headers / exceptions fail closed without leaking secrets.
    def leak(*_args: object) -> None:
        raise RuntimeError("sensitive")

    bad_pm = pm_us(native_signer=SimpleNamespace(sign_request=lambda *_: {
        "X-PM-Access-Key": "wrong", "X-PM-Timestamp": str(PM_US_TS),
        "X-PM-Signature": base64.b64encode(bytes(64)).decode("ascii"),
    }))
    with pytest.raises(ValueError, match="signing failed") as exc:
        bad_pm.sign_order(PM_US_ORDER, PM_US_SPEC, 1)
    assert exc.value.__context__ is None and "sensitive" not in repr(exc.value)
    bad_pm.close()

    bad_gem = gemini(native_signer=SimpleNamespace(sign_payload=leak))
    with pytest.raises(ValueError, match="signing failed") as exc:
        bad_gem.sign_order(GEMINI_ORDER, GEMINI_SPEC, 1)
    assert exc.value.__context__ is None and "sensitive" not in repr(exc.value)
    bad_gem.close()

    # Mid-signing close() races via clock callback and signer callback fail closed.
    pm_holder: list[PolymarketUsDirectAdapter] = []
    pm_race = pm_us(now_ms=lambda: (pm_holder[0].close(), PM_US_TS)[1])
    pm_holder.append(pm_race)
    with pytest.raises(ValueError, match="signing failed"):
        pm_race.sign_order(PM_US_ORDER, PM_US_SPEC, 1)
    assert pm_race._closed and not any(pm_race._seed)

    gem_holder: list[GeminiDirectAdapter] = []
    gem_race = gemini(now_ms=lambda: (gem_holder[0].close(), GEMINI_TS_MS)[1])
    gem_holder.append(gem_race)
    with pytest.raises(ValueError, match="signing failed"):
        gem_race.sign_order(GEMINI_ORDER, GEMINI_SPEC, 1)
    assert gem_race._closed and not any(gem_race._secret)

    # Close triggered inside native sign_request / sign_payload also fails closed.
    pm_sign_holder: list[PolymarketUsDirectAdapter] = []

    def close_during_pm_sign(method: str, path: str, ts: int) -> dict[str, str]:
        pm_sign_holder[0].close()
        return FakePmUsSigner(PM_US_KEY_ID, PM_US_SEED_32_B64).sign_request(method, path, ts)

    pm_sign_race = pm_us(native_signer=SimpleNamespace(sign_request=close_during_pm_sign))
    pm_sign_holder.append(pm_sign_race)
    with pytest.raises(ValueError, match="signing failed"):
        pm_sign_race.sign_order(PM_US_ORDER, PM_US_SPEC, 1)
    assert pm_sign_race._closed

    gem_sign_holder: list[GeminiDirectAdapter] = []

    def close_during_gem_sign(payload_json: str) -> dict[str, str]:
        gem_sign_holder[0].close()
        return FakeGeminiSigner(GEMINI_KEY, GEMINI_SECRET).sign_payload(payload_json)

    gem_sign_race = gemini(native_signer=SimpleNamespace(sign_payload=close_during_gem_sign))
    gem_sign_holder.append(gem_sign_race)
    with pytest.raises(ValueError, match="signing failed"):
        gem_sign_race.sign_order(GEMINI_ORDER, GEMINI_SPEC, 1)
    assert gem_sign_race._closed

    # Post-close calls raise RuntimeError("closed").
    with pytest.raises(RuntimeError, match="closed"):
        pm_race.sign_order(PM_US_ORDER, PM_US_SPEC, 1)
    with pytest.raises(RuntimeError, match="closed"):
        gem_race.sign_cancel("1")


def test_direct_session_wal_retains_unknown_cancel_and_hides_secrets(tmp_path) -> None:
    pytest.importorskip("cryptography")
    for idx, (adapter, order, spec, ok_order, bad_cancel, vid, secrets) in enumerate((
        (
            pm_us(), PM_US_ORDER, PM_US_SPEC,
            response({"id": "pm-ord-1", "order": {"id": "pm-ord-1", "marketSlug": "nba-lal-bos", "state": "ORDER_STATE_NEW"}}),
            response({"order": {"id": "pm-ord-1", "state": "ORDER_STATE_CANCELED"}, "error": "ambiguous"}),
            "pm-ord-1",
            (PM_US_SEED_32_B64, "X-PM-Signature"),
        ),
        (
            gemini(), GEMINI_ORDER, GEMINI_SPEC,
            response({"orderId": 424242, "status": "open"}),
            response({"results": [{"orderId": 424242, "result": "ok"}]}),
            "424242",
            (GEMINI_SECRET, "X-GEMINI-SIGNATURE"),
        ),
    )):
        now = spec.issued_at_ms
        path = tmp_path / f"wal-{idx}"
        lease = ActiveLease(f"22222222-2222-4222-8222-22222222222{idx}", idx + 1, adapter.venue, "acct", now + 5000, 100)
        reports: list[dict[str, object]] = []
        replies = iter([ok_order, bad_cancel])

        def report(_m: str, _u: str, _h: object, body: dict[str, object]) -> dict[str, object]:
            reports.append(body)
            return {"success": True, "data": {
                "accepted": len(body["events"]), "duplicates": 0, "rejected": 0, "serverTimeMs": now,  # type: ignore[arg-type]
            }}

        transport = SimpleNamespace(send=lambda *_args: next(replies), close=lambda: None)
        with DirectSession(
            lease=lease, wal=DirectWal(path), adapter=adapter, transport=transport,
            market_specs=SimpleNamespace(get=lambda *_args: spec),
            drop_copies=DropCopyBatcher(transport=report), now_ms=lambda: now,
        ) as session:
            assert session.place_order(order) == OrderResult(True, vid)
            with pytest.raises(DirectSessionError, match="unknown"):
                session.cancel_order(vid)
            assert session.recover_pending()[0].type == "cancel"
        adapter.close()
        persisted = path.read_text() + json.dumps(reports)
        for secret in secrets:
            assert secret not in persisted
