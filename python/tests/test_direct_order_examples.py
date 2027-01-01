"""Replay the order examples that the TypeScript builders write for every direct venue.

`packages/sdk/test/python-direct-order-examples.test.ts` builds every `expected` request, so a
format change in either language fails a test. Installed or public copies of this SDK have no
`packages/` folder, so they read the byte-identical copy in `direct_order_examples/`.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import sys
from contextlib import closing
from pathlib import Path
from typing import Any

import pytest

import predictefy.direct as direct
from predictefy.direct.ctf_venues import (
    LimitlessDirectAdapter,
    OpinionDirectAdapter,
    PredictfunDirectAdapter,
)
from predictefy.direct.gemini_adapter import GeminiDirectAdapter
from predictefy.direct.hyperliquid_adapter import HyperliquidDirectAdapter
from predictefy.direct.kalshi_adapter import KalshiDirectAdapter
from predictefy.direct.market_spec import MarketExecutionSpecPayload
from predictefy.direct.myriad import MyriadDirectAdapter, myriad_order_digest
from predictefy.direct.polymarket_adapter import PolymarketDirectAdapter
from predictefy.direct.polymarket_us_adapter import PolymarketUsDirectAdapter
from predictefy.direct.sxbet_adapter import SxbetDirectAdapter
from predictefy.direct.wal import DirectOrder

REPO_EXAMPLES = Path(__file__).resolve().parents[3] / "packages" / "sdk" / "test" / "fixtures" / "python-direct-orders"
LOCAL_EXAMPLES = Path(__file__).with_name("direct_order_examples")
FILES = [
    "gemini.json", "hyperliquid.json", "kalshi.json", "limitless.json", "myriad.json",
    "opinion.json", "polymarket.json", "polymarket_us.json", "predictfun.json", "sxbet.json",
]
# These headers carry the signature, so their values are compared too. All keys are throwaway.
SIGNED_HEADERS = ("kalshi-access-", "poly_", "x-gemini-", "x-pm-")
# Myriad signs requests with x-api-* HMAC headers (kept separate so Predict.fun's x-api-key stays unsigned).
MYRIAD_SIGNED_HEADERS = ("x-api-key", "x-api-timestamp", "x-api-signature")
# Headers that only one SDK sends. None of them is signed or changes the order.
ONE_SDK_HEADERS = {"gemini": {"content-length"}, "hyperliquid": {"accept"}, "sxbet": {"accept"}}
CANCEL_MARKET = {"hyperliquid": "asset", "kalshi": "market_ticker", "polymarket_us": "market_slug"}
CASES = [
    pytest.param(examples, case, id=f"{examples['venue']}-{case['name']}")
    for examples in (json.loads((LOCAL_EXAMPLES / name).read_text(encoding="utf-8")) for name in FILES)
    for case in examples["cases"]
]


def _hash_signature(timestamp: int, method: str, path: str, repeat: int) -> str:
    """Same stand-in signature as `hashSignature` in the TypeScript test."""
    return base64.b64encode(hashlib.sha512(f"{timestamp}{method}{path}".encode()).digest() * repeat).decode()


class _KalshiSigner:
    def sign_request(self, key_id: str, timestamp: int, method: str, path: str) -> dict[str, str]:
        return {
            "KALSHI-ACCESS-KEY": key_id, "KALSHI-ACCESS-TIMESTAMP": str(timestamp),
            "KALSHI-ACCESS-SIGNATURE": _hash_signature(timestamp, method, path, 4),
        }


class _PolymarketUsSigner:
    def sign_request(self, method: str, path: str, timestamp: int) -> dict[str, str]:
        return {
            "X-PM-Access-Key": "example-key", "X-PM-Timestamp": str(timestamp),
            "X-PM-Signature": _hash_signature(timestamp, method, path, 1),
        }


def _adapter(examples: dict[str, Any], **extra: Any) -> Any:
    options, venue = examples["options"], examples["venue"]
    key, clock = examples["throwawayPrivateKey"], {"now_ms": lambda: examples["nowMs"], **extra}
    if venue == "gemini":
        return GeminiDirectAdapter(api_key="example-key", api_secret="example-secret", native_signer=False, **clock)
    if venue == "hyperliquid":
        return HyperliquidDirectAdapter(private_key_hex=key, native_signer=False, **clock)
    if venue == "kalshi":
        return KalshiDirectAdapter(
            api_key_id="example-key", private_key_pem="example-pem", native_signer=_KalshiSigner(),
            order_api=options["orderApi"], **clock,
        )
    if venue == "myriad":
        creds = examples.get("credentials") or {}
        return MyriadDirectAdapter(
            private_key_hex=key,
            api_key=creds.get("apiKey", "example-key"),
            api_secret=creds.get("apiSecret", "example-secret"),
            collateral_decimals=options.get("collateralDecimals", 18),
            native_signer=False,
            **clock,
        )
    if venue == "polymarket":
        return PolymarketDirectAdapter(
            address="0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A", private_key_hex=key, api_key="example-key",
            api_secret=base64.b64encode(b"example-secret").decode("ascii"), api_passphrase="example-passphrase",
            signature_type=options.get("signatureType", 0), funder=options.get("funder"), native_signer=False, **clock,
        )
    if venue == "polymarket_us":
        return PolymarketUsDirectAdapter(
            api_key_id="example-key", api_secret_key=base64.b64encode(bytes([1]) * 32).decode("ascii"),
            native_signer=_PolymarketUsSigner(), **clock,
        )
    if venue == "sxbet":
        # Replay the 2026-12-25 TypeScript signatures with the escrow that produced them.
        return SxbetDirectAdapter(
            private_key_hex=key, api_key="example-key", native_signer=False,
            verifying_contract="0xF946f2AE410bCeF6cFe53FB27D4F178A79B7863D", **clock,
        )
    common = {
        "private_key_hex": examples["throwawayPrivateKey"], "api_key": "example-key",
        "native_signer": False, "now_ms": lambda: examples["nowMs"], **extra,
    }
    if venue == "limitless":
        return LimitlessDirectAdapter(
            **common, verifying_contract=options["exchange"], owner_id=options["ownerId"],
            api_secret=base64.b64encode(b"example-secret").decode("ascii"),
        )
    if venue == "opinion":
        return OpinionDirectAdapter(**common, verifying_contract=options["exchange"])
    return PredictfunDirectAdapter(**common, auth_token="example-token")


def _order(raw: dict[str, Any]) -> DirectOrder:
    return DirectOrder(raw["id"], raw["marketId"], raw["outcomeId"], raw["side"], raw["price"], raw["size"])


def _spec(raw: dict[str, Any]) -> MarketExecutionSpecPayload:
    return MarketExecutionSpecPayload(
        raw["version"], raw["venue"], raw["marketId"], raw["outcomeId"], raw["exchangeContract"],
        raw["tickSize"], raw["minOrderSize"], raw["feeRateBps"], raw["negRisk"], raw["takerDelayMs"],
        raw["issuedAtMs"], raw["expiresAtMs"], raw["specSeq"], extra=raw.get("extra"),
    )


def _typed(request: dict[str, Any]) -> str:
    # Compare as JSON text, because Python treats 1, 1.0 and True as equal.
    return json.dumps(request, indent=1, sort_keys=True)


def _python_gemini_headers(signed: dict[str, str]) -> dict[str, str]:
    """Rewrite the TypeScript nonce (milliseconds) as the one Python sends (seconds) and sign again."""
    payload = json.loads(base64.b64decode(signed["x-gemini-payload"]))
    payload["nonce"] //= 1000
    encoded = base64.b64encode(json.dumps(payload, separators=(",", ":")).encode())
    signature = hmac.digest(b"example-secret", encoded, "sha384").hex()
    return {**signed, "x-gemini-payload": encoded.decode(), "x-gemini-signature": signature}


@pytest.mark.parametrize(("examples", "case"), CASES)
def test_request_matches_the_typescript_builder(
    monkeypatch: pytest.MonkeyPatch, examples: dict[str, Any], case: dict[str, Any],
) -> None:
    monkeypatch.setitem(sys.modules, "eth_account", None)
    venue, expected = examples["venue"], dict(case["expected"])
    case_examples = {**examples, "options": {**examples["options"], **case.get("options", {})}}
    with closing(_adapter(case_examples)) as adapter:
        if "order" in case:
            request = adapter.sign_order(_order(case["order"]), _spec(case["spec"]), case["salt"])
            if venue == "limitless":
                # Python also sends the optional clientOrderId, so Limitless refuses a repeated order.
                expected["body"] = {**expected["body"], "clientOrderId": case["order"]["id"]}
            if venue == "sxbet":
                # Python also sends the optional clientOrderId. SX Bet does not include it in the signature.
                digest = hashlib.sha256(b"predictefy:sxbet:v3\0" + case["order"]["id"].encode()).hexdigest()
                sx_order = {**expected["body"]["orders"][0], "clientOrderId": f"predictefy_{digest[:48]}"}
                expected["body"] = {**expected["body"], "orders": [sx_order]}
        else:
            kwargs: dict[str, Any] = {}
            if "cancelMarket" in case:
                kwargs[CANCEL_MARKET[venue]] = case["cancelMarket"]
            if "orderPayload" in case:
                kwargs["order_payload"] = case["orderPayload"]
            request = adapter.sign_cancel(case["venueOrderId"], **kwargs)
        origin = adapter.origin
    if venue == "gemini":
        expected["signedHeaders"] = _python_gemini_headers(expected["signedHeaders"])
    headers = {name.lower(): value for name, value in request.headers.items()}
    signed_prefixes = MYRIAD_SIGNED_HEADERS if venue == "myriad" else SIGNED_HEADERS
    signed = {name: value for name, value in headers.items() if name.startswith(signed_prefixes)}
    expected["headerNames"] = sorted(set(expected["headerNames"]) ^ ONE_SDK_HEADERS.get(venue, set()))
    body = json.loads(request.body) if request.body else None
    actual: dict[str, Any] = {
        "origin": origin, "method": request.method, "path": request.path,
        "headerNames": sorted(headers), **({"signedHeaders": signed} if signed else {}),
        "body": body,
    }
    if venue == "myriad" and "order" in case:
        actual["orderHash"] = "0x" + myriad_order_digest(body["order"]).hex()
    assert _typed(actual) == _typed(expected)


def test_every_direct_venue_has_an_example() -> None:
    adapters = [value for name, value in vars(direct).items() if name.endswith("DirectAdapter")]
    venues = {adapter.venue for adapter in adapters if adapter is not direct.VenueDirectAdapter}
    assert sorted(f"{venue}.json" for venue in venues) == FILES


def test_local_examples_match_the_monorepo_copy() -> None:
    assert sorted(path.name for path in LOCAL_EXAMPLES.iterdir()) == FILES
    if not REPO_EXAMPLES.is_dir():
        pytest.skip("no monorepo copy here")
    for name in FILES:
        assert (LOCAL_EXAMPLES / name).read_bytes() == (REPO_EXAMPLES / name).read_bytes(), name
