"""Cross-language parity tests for MyriadDirectAdapter against the shared JSON fixture."""
from __future__ import annotations

from contextlib import closing
import json
from pathlib import Path
import sys
from typing import Any

import pytest

from predictefy.direct.market_spec import MarketExecutionSpecPayload
from predictefy.direct.myriad import (
    MYRIAD_BNB_CHAIN_ID,
    MYRIAD_DOMAIN_NAME,
    MYRIAD_DOMAIN_VERSION,
    MYRIAD_EXCHANGE_ADDRESS,
    MYRIAD_ORIGIN,
    _ORDER_FIELDS,
    MyriadDirectAdapter,
    build_myriad_canonical_request,
    build_myriad_hmac_headers,
    myriad_order_digest,
)
from predictefy.direct.wal import DirectOrder

FIXTURE_PATH = (
    Path(__file__).resolve().parents[3]
    / "packages"
    / "sdk"
    / "test"
    / "fixtures"
    / "python-direct-orders"
    / "myriad.json"
)
SIGNED_HEADERS = ("x-api-key", "x-api-timestamp", "x-api-signature")


def _load_fixture() -> dict[str, Any]:
    repo_root = Path(__file__).resolve().parents[3]
    if not (repo_root / "packages").is_dir():
        pytest.skip("monorepo packages/ directory not present outside checkout")
    assert FIXTURE_PATH.is_file(), f"Missing shared fixture: {FIXTURE_PATH}"
    return json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


def _make_adapter(fixture: dict[str, Any]) -> MyriadDirectAdapter:
    creds = fixture["credentials"]
    return MyriadDirectAdapter(
        private_key_hex=fixture["throwawayPrivateKey"],
        api_key=creds["apiKey"],
        api_secret=creds["apiSecret"],
        collateral_decimals=fixture["options"]["collateralDecimals"],
        native_signer=False,
        now_ms=lambda: fixture["nowMs"],
    )


def _to_order(raw: dict[str, Any]) -> DirectOrder:
    return DirectOrder(
        raw["id"],
        raw["marketId"],
        raw["outcomeId"],
        raw["side"],
        raw["price"],
        raw["size"],
    )


def _to_spec(raw: dict[str, Any]) -> MarketExecutionSpecPayload:
    return MarketExecutionSpecPayload(
        raw["version"],
        raw["venue"],
        raw["marketId"],
        raw["outcomeId"],
        raw["exchangeContract"],
        raw["tickSize"],
        raw["minOrderSize"],
        raw["feeRateBps"],
        raw["negRisk"],
        raw["takerDelayMs"],
        raw["issuedAtMs"],
        raw["expiresAtMs"],
        raw["specSeq"],
        extra=raw.get("extra"),
    )


def _canonical_json(value: Any) -> str:
    return json.dumps(value, indent=1, sort_keys=True)


def _wire_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def test_myriad_fixture_pins_official_eip712_domain_and_types() -> None:
    fixture = _load_fixture()
    assert fixture["venue"] == "myriad"
    assert fixture["eip712"]["domain"] == {
        "name": MYRIAD_DOMAIN_NAME,
        "version": MYRIAD_DOMAIN_VERSION,
        "chainId": MYRIAD_BNB_CHAIN_ID,
        "verifyingContract": MYRIAD_EXCHANGE_ADDRESS,
    }
    assert fixture["eip712"]["primaryType"] == "Order"
    assert fixture["eip712"]["types"]["Order"] == [
        {"name": name, "type": typ} for name, typ in _ORDER_FIELDS
    ]
    with closing(_make_adapter(fixture)) as adapter:
        assert adapter.origin == MYRIAD_ORIGIN
        assert adapter.address == fixture["trader"]


def test_myriad_place_and_cancel_match_shared_fixture_byte_for_byte(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Exercise the built-in secp256k1/keccak256 path deterministically without eth_account.
    monkeypatch.setitem(sys.modules, "eth_account", None)
    fixture = _load_fixture()
    ts_sec = fixture["nowMs"] // 1000
    creds = fixture["credentials"]

    place_cases = [case for case in fixture["cases"] if "order" in case]
    cancel_cases = [case for case in fixture["cases"] if "venueOrderId" in case]
    assert len(place_cases) >= 2
    assert len(cancel_cases) == 1

    with closing(_make_adapter(fixture)) as adapter:
        for case in place_cases:
            expected = case["expected"]
            request, order_hash = adapter._sign_order_with_hash(
                _to_order(case["order"]),
                _to_spec(case["spec"]),
                case["salt"],
            )
            assert order_hash == expected["orderHash"]
            assert "0x" + myriad_order_digest(expected["body"]["order"]).hex() == expected["orderHash"]
            assert request.body == _wire_json(expected["body"])

            headers = {k.lower(): v for k, v in request.headers.items()}
            signed = {k: headers[k] for k in SIGNED_HEADERS}
            assert _canonical_json({
                "origin": adapter.origin,
                "method": request.method,
                "path": request.path,
                "orderHash": order_hash,
                "headerNames": sorted(headers),
                "signedHeaders": signed,
                "body": json.loads(request.body or "null"),
            }) == _canonical_json(expected)

            canonical = build_myriad_canonical_request(ts_sec, expected["method"], expected["path"], request.body or "")
            assert canonical == f"{ts_sec}.{expected['method']}.{expected['path']}.{request.body}"
            hmac_headers = build_myriad_hmac_headers(
                api_key=creds["apiKey"],
                api_secret=creds["apiSecret"],
                method=expected["method"],
                path_with_query=expected["path"],
                timestamp_seconds=ts_sec,
                raw_body=request.body,
            )
            assert hmac_headers["x-api-signature"] == expected["signedHeaders"]["x-api-signature"]

        # Verify cancel using the in-memory cached order from sign_order above.
        cancel_case = cancel_cases[0]
        cancel_expected = cancel_case["expected"]
        cached_cancel = adapter.sign_cancel(cancel_case["venueOrderId"])
        assert cached_cancel.body == _wire_json(cancel_expected["body"])
        cached_headers = {k.lower(): v for k, v in cached_cancel.headers.items()}
        assert _canonical_json({
            "origin": adapter.origin,
            "method": cached_cancel.method,
            "path": cached_cancel.path,
            "headerNames": sorted(cached_headers),
            "signedHeaders": {k: cached_headers[k] for k in SIGNED_HEADERS},
            "body": json.loads(cached_cancel.body or "null"),
        }) == _canonical_json(cancel_expected)

    # Verify cancel on a fresh adapter instance with explicit order_payload produces identical bytes.
    with closing(_make_adapter(fixture)) as fresh_adapter:
        explicit_cancel = fresh_adapter.sign_cancel(
            cancel_case["venueOrderId"],
            order_payload=cancel_case["orderPayload"],
        )
        assert explicit_cancel.body == _wire_json(cancel_expected["body"])
        explicit_headers = {k.lower(): v for k, v in explicit_cancel.headers.items()}
        assert _canonical_json({
            "origin": fresh_adapter.origin,
            "method": explicit_cancel.method,
            "path": explicit_cancel.path,
            "headerNames": sorted(explicit_headers),
            "signedHeaders": {k: explicit_headers[k] for k in SIGNED_HEADERS},
            "body": json.loads(explicit_cancel.body or "null"),
        }) == _canonical_json(cancel_expected)


def test_myriad_parity_rejects_tampered_cancel_payload_and_bad_order_boundaries() -> None:
    fixture = _load_fixture()
    cancel_case = next(case for case in fixture["cases"] if "venueOrderId" in case)
    place_case = next(case for case in fixture["cases"] if "order" in case)
    tampered_payload = {
        **cancel_case["orderPayload"],
        "order": {**cancel_case["orderPayload"]["order"], "nonce": "999999"},
    }
    with closing(_make_adapter(fixture)) as adapter:
        with pytest.raises(ValueError):
            adapter.sign_cancel(cancel_case["venueOrderId"], order_payload=tampered_payload)
        with pytest.raises(ValueError):
            adapter.sign_order(
                _to_order({**place_case["order"], "price": 0.555}),
                _to_spec(place_case["spec"]),
                place_case["salt"],
            )
        with pytest.raises(ValueError):
            adapter.sign_order(
                _to_order({**place_case["order"], "id": ""}),
                _to_spec(place_case["spec"]),
                place_case["salt"],
            )
