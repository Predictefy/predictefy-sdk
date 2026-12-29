"""Targeted W2/W3 security, precision, signing, and direct-execution audit tests."""
from __future__ import annotations

import base64
import hmac
import json
from dataclasses import replace
from decimal import Decimal
from pathlib import Path
from typing import Any

import httpx
import pytest

from predictefy import Predictefy
from predictefy import native_signer as ns
from predictefy.direct import (
    ActiveLease,
    DirectOrder,
    DirectSession,
    DirectSessionError,
    DirectWal,
    GeminiDirectAdapter,
    HyperliquidDirectAdapter,
    KalshiDirectAdapter,
    LimitlessDirectAdapter,
    MarketExecutionSpecPayload,
    MarketSpecError,
    OpinionDirectAdapter,
    OrderResult,
    PolymarketDirectAdapter,
    PolymarketUsDirectAdapter,
    PredictfunDirectAdapter,
    SxbetDirectAdapter,
    VenueRequest,
    VenueResponse,
)
from predictefy.direct import _hyperliquid_signing as hl
from predictefy.direct import _polymarket_signing as signing
from predictefy.direct.ctf_venues import CtfDirectSigner
from predictefy.direct.drop_copy import DropCopyBatcher
from predictefy.direct.hyperliquid_adapter import HYPERLIQUID_OUTCOME_ASSET_BASE
from predictefy.direct.sxbet_adapter import SXBET_V3_ESCROW, _parse_scaled_uint
from predictefy.errors import ValidationError
from predictefy.native_signer import NativeSignerError, keccak256

KEY_HEX = "0x" + "11" * 32
_SCALAR = int.from_bytes(bytes.fromhex(KEY_HEX[2:]), "big")
_PUB = signing._multiply(_SCALAR)
ADDR = signing.address("0x" + keccak256(signing._word(_PUB[0]) + signing._word(_PUB[1]))[-20:].hex())
MARKET_HASH = "0x" + "ab" * 32
LIMITLESS_EXCHANGE = "0x05c748E2f4DcDe0ec9Fa8DDc40DE6b867f923fa5"
OPINION_EXCHANGE = signing.address("0x5f45344126d6488025b0b84a3a8189f2487a7246")
PM_US_SEED_B64 = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA="
API_SECRET_B64 = base64.b64encode(b"secret-bytes").decode("ascii")
NOW = 1_786_380_000_000


class _SpoofStr(str):
    pass


class _StaticSpecProvider:
    def __init__(self, spec: MarketExecutionSpecPayload) -> None:
        self._spec = spec

    def get(self, venue: str, market_id: str, outcome_id: str) -> MarketExecutionSpecPayload:
        return self._spec


class _RecordingTransport:
    def __init__(self, reply: VenueResponse | None = None, fail: Exception | None = None) -> None:
        self.calls: list[tuple[str, VenueRequest]] = []
        self._reply = reply or VenueResponse(200, b"{}")
        self._fail = fail

    def send(self, origin: str, request: VenueRequest) -> VenueResponse:
        self.calls.append((origin, request))
        if self._fail is not None:
            raise self._fail
        return self._reply

    def close(self) -> None:
        pass


def _make_batcher() -> DropCopyBatcher:
    return DropCopyBatcher(
        transport=lambda m, p, h, b: {
            "success": True,
            "data": {"accepted": len(b["events"]), "duplicates": 0, "rejected": 0, "serverTimeMs": NOW},
        },
        max_retries=0,
    )


# ---------------------------------------------------------------------------
# 1. Extreme-exponent Decimal DoS / MemoryError in Hyperliquid & SX Bet parsers
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "raw_dec",
    [Decimal("1e1000000000000"), Decimal("1e-1000000000000"), Decimal("0e-1000000000000")],
)
def test_hyperliquid_wire_decimal_rejects_extreme_decimals_without_memory_error(raw_dec: Decimal) -> None:
    with pytest.raises(ValueError, match="Invalid venue data"):
        hl.wire_decimal(raw_dec, max_one=False)
    with pytest.raises(ValueError, match="Invalid venue data"):
        hl.wire_decimal(raw_dec, max_one=True)


def test_hyperliquid_parse_order_rejects_extreme_json_exponent_without_memory_error() -> None:
    adapter = HyperliquidDirectAdapter(private_key_hex=KEY_HEX, native_signer=False, now_ms=lambda: NOW)
    try:
        asset = HYPERLIQUID_OUTCOME_ASSET_BASE
        order = DirectOrder("hl-dos-1", "hl-mkt", str(asset), "buy", 0.5, 10)
        spec = MarketExecutionSpecPayload(
            1, "hyperliquid", "hl-mkt", str(asset), None,
            "0.01", "1", 0, False, 0, NOW, NOW + 60_000, 1, extra={"asset": asset},
        )
        adapter.sign_order(order, spec, 1)
        evil = VenueResponse(
            200,
            b'{"status":"ok","response":{"type":"order","data":{"statuses":'
            b'[{"filled":{"oid":42,"totalSz":1e1000000000000,"avgPx":"0.5"}}]}}}',
        )
        with pytest.raises(ValueError, match="Invalid venue data"):
            adapter.parse_order(evil)
    finally:
        adapter.close()


def test_hyperliquid_wire_decimal_rejects_oversized_string() -> None:
    with pytest.raises(ValueError, match="Invalid venue data"):
        hl.wire_decimal("0.5" + ("0" * 600), max_one=True)


@pytest.mark.parametrize(
    "raw_dec",
    [Decimal("1e1000000000000"), Decimal("1e-1000000000000")],
)
def test_sxbet_parse_scaled_uint_rejects_extreme_decimals_without_memory_error(raw_dec: Decimal) -> None:
    with pytest.raises(ValueError, match="Invalid venue data"):
        _parse_scaled_uint(raw_dec, 6)
    with pytest.raises(ValueError, match="Invalid venue data"):
        _parse_scaled_uint(raw_dec, 20)


def test_sxbet_parse_scaled_uint_handles_extreme_zero_decimal_safely() -> None:
    assert _parse_scaled_uint(Decimal("0e-1000000000000"), 6) == 0


def test_sxbet_parse_order_rejects_extreme_json_exponent_without_memory_error() -> None:
    adapter = SxbetDirectAdapter(
        private_key_hex=KEY_HEX, api_key="sx-key", address=ADDR, native_signer=False, now_ms=lambda: NOW,
    )
    try:
        evil = VenueResponse(
            200,
            b'{"status":"success","data":{"orders":[{"orderId":"'
            + ("0x" + "11" * 32).encode()
            + b'","status":"FILLED","outcome":{"state":"FULLY_FILLED","fillAmount":"1000000",'
            b'"avgPrice":1e1000000000000}}]}}',
        )
        with pytest.raises(ValueError, match="Invalid venue data"):
            adapter.parse_order(evil)
    finally:
        adapter.close()


# ---------------------------------------------------------------------------
# 2. SX Bet order.size > MAX_SAFE_INTEGER precision boundary
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("bad_size", [1e20, (1 << 53), float("inf"), float("nan"), -5.0, 0.0])
def test_sxbet_sign_order_rejects_size_above_max_safe_or_invalid(bad_size: Any) -> None:
    adapter = SxbetDirectAdapter(
        private_key_hex=KEY_HEX, api_key="sx-key", address=ADDR, native_signer=False, now_ms=lambda: NOW,
    )
    try:
        spec = MarketExecutionSpecPayload(
            1, "sxbet", MARKET_HASH, f"{MARKET_HASH}#0", SXBET_V3_ESCROW,
            "0.00125", "5", 0, False, 0, NOW, NOW + 60_000, 1,
        )
        order = DirectOrder("sx-big", MARKET_HASH, f"{MARKET_HASH}#0", "buy", 0.5, bad_size)
        with pytest.raises(ValueError):
            adapter.sign_order(order, spec, 1)
    finally:
        adapter.close()


# ---------------------------------------------------------------------------
# 3. DirectSession unsent-order rollback releases in-memory adapter state
# ---------------------------------------------------------------------------


def test_hyperliquid_unsent_order_is_released_when_spec_expires_after_signing(tmp_path: Path) -> None:
    clock = [NOW]
    asset = HYPERLIQUID_OUTCOME_ASSET_BASE
    spec = MarketExecutionSpecPayload(
        1, "hyperliquid", "hl-mkt", str(asset), None,
        "0.01", "1", 0, False, 0, NOW, NOW + 500, 1, extra={"asset": asset},
    )
    order = DirectOrder("hl-retry-1", "hl-mkt", str(asset), "buy", 0.5, 2)

    stall = [True]

    class _SlowClockAdapter(HyperliquidDirectAdapter):
        def sign_order(self, o: DirectOrder, s: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
            req = super().sign_order(o, s, salt)
            # Simulate signing taking longer than the spec's remaining TTL on the first attempt.
            if stall[0]:
                stall[0] = False
                clock[0] = NOW + 600
            return req

    adapter = _SlowClockAdapter(
        private_key_hex=KEY_HEX, native_signer=False, now_ms=lambda: clock[0],
    )
    transport = _RecordingTransport()
    lease = ActiveLease("11111111-1111-4111-8111-111111111111", 1, "hyperliquid", "acct", NOW + 60_000, 100.0)
    with DirectSession(
        lease=lease, wal=DirectWal(tmp_path / "hl.wal"), market_specs=_StaticSpecProvider(spec),
        drop_copies=_make_batcher(), adapter=adapter, transport=transport, now_ms=lambda: clock[0],
    ) as session:
        with pytest.raises(MarketSpecError):
            session.place_order(order)
        assert transport.calls == []
        # The order was never dispatched, so retrying the same order.id with a fresh spec must succeed.
        clock[0] = NOW
        transport._reply = VenueResponse(
            200,
            json.dumps({
                "status": "ok",
                "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 777}}]}},
            }).encode(),
        )
        # Re-open with a fresh spec (original clock restored to NOW).
        res = session.place_order(order)
        assert res == OrderResult(True, "777")
    adapter.close()


def test_polymarket_us_unsent_order_is_released_when_spec_expires_after_signing(tmp_path: Path) -> None:
    pytest.importorskip("cryptography")
    clock = [NOW]
    spec = MarketExecutionSpecPayload(
        1, "polymarket_us", "nba-1", "nba-1:long", None,
        "0.01", "1", 0, False, 0, NOW, NOW + 500, 1,
    )
    order = DirectOrder("pmus-retry-1", "nba-1", "nba-1:long", "buy", 0.5, 2)

    class _SlowPmUs(PolymarketUsDirectAdapter):
        def sign_order(self, o: DirectOrder, s: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
            req = super().sign_order(o, s, salt)
            clock[0] = NOW + 600
            return req

    adapter = _SlowPmUs(
        api_key_id="pm-us-key", api_secret_key=PM_US_SEED_B64, native_signer=False, now_ms=lambda: clock[0],
    )
    transport = _RecordingTransport()
    lease = ActiveLease("22222222-2222-4222-8222-222222222222", 1, "polymarket_us", "acct", NOW + 60_000, 100.0)
    with DirectSession(
        lease=lease, wal=DirectWal(tmp_path / "pmus.wal"), market_specs=_StaticSpecProvider(spec),
        drop_copies=_make_batcher(), adapter=adapter, transport=transport, now_ms=lambda: clock[0],
    ) as session:
        with pytest.raises(MarketSpecError):
            session.place_order(order)
        assert adapter._pending_slugs == {}
    adapter.close()


def test_sxbet_unsent_order_is_released_when_spec_expires_after_signing(tmp_path: Path) -> None:
    clock = [NOW]
    spec = MarketExecutionSpecPayload(
        1, "sxbet", MARKET_HASH, f"{MARKET_HASH}#0", SXBET_V3_ESCROW,
        "0.00125", "5", 0, False, 0, NOW, NOW + 500, 1,
    )
    order = DirectOrder("sx-retry-1", MARKET_HASH, f"{MARKET_HASH}#0", "buy", 0.5, 10)

    class _SlowSxbet(SxbetDirectAdapter):
        def sign_order(self, o: DirectOrder, s: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
            req = super().sign_order(o, s, salt)
            clock[0] = NOW + 600
            return req

    adapter = _SlowSxbet(
        private_key_hex=KEY_HEX, api_key="sx-key", address=ADDR, native_signer=False, now_ms=lambda: clock[0],
    )
    transport = _RecordingTransport()
    lease = ActiveLease("33333333-3333-4333-8333-333333333333", 1, "sxbet", "acct", NOW + 60_000, 100.0)
    with DirectSession(
        lease=lease, wal=DirectWal(tmp_path / "sx.wal"), market_specs=_StaticSpecProvider(spec),
        drop_copies=_make_batcher(), adapter=adapter, transport=transport, now_ms=lambda: clock[0],
    ) as session:
        with pytest.raises(MarketSpecError):
            session.place_order(order)
        assert len(adapter._pending_orders) == 0
    adapter.close()


def test_kalshi_unsent_order_is_released_when_spec_expires_after_signing(tmp_path: Path) -> None:
    clock = [NOW]
    spec = MarketExecutionSpecPayload(
        1, "kalshi", "KXTEST", "yes", None, "0.01", "1", 0, False, 0, NOW, NOW + 500, 1,
    )
    order = DirectOrder("kalshi-retry-1", "KXTEST", "yes", "buy", 0.4, 2)

    class _FakeKalshi:
        def sign_request(self, key_id: str, ts: int, method: str, path: str) -> dict[str, str]:
            return {
                "KALSHI-ACCESS-KEY": key_id,
                "KALSHI-ACCESS-TIMESTAMP": str(ts),
                "KALSHI-ACCESS-SIGNATURE": base64.b64encode(bytes(256)).decode(),
            }

        def close(self) -> None:
            pass

    class _SlowKalshi(KalshiDirectAdapter):
        def sign_order(self, o: DirectOrder, s: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
            req = super().sign_order(o, s, salt)
            clock[0] = NOW + 600
            return req

    adapter = _SlowKalshi(
        api_key_id="kalshi-key", private_key_pem="fake-pem",
        native_signer=_FakeKalshi(), now_ms=lambda: clock[0],
    )
    transport = _RecordingTransport()
    lease = ActiveLease("44444444-4444-4444-8444-444444444444", 1, "kalshi", "acct", NOW + 60_000, 100.0)
    with DirectSession(
        lease=lease, wal=DirectWal(tmp_path / "kalshi.wal"), market_specs=_StaticSpecProvider(spec),
        drop_copies=_make_batcher(), adapter=adapter, transport=transport, now_ms=lambda: clock[0],
    ) as session:
        with pytest.raises(MarketSpecError):
            session.place_order(order)
        assert "kalshi-retry-1" not in adapter._outcomes
    adapter.close()


# ---------------------------------------------------------------------------
# 4. Exception __context__ credential / secret leak hygiene
# ---------------------------------------------------------------------------


def test_ctf_signer_and_adapters_drop_exception_context_on_credential_errors() -> None:
    secret_sentinel = "SUPER_SECRET_PRIVATE_KEY_LEAK_999"

    def leaking_native(key_hex: str) -> Any:
        raise RuntimeError(f"boom {secret_sentinel} {key_hex}")

    with pytest.raises(ValueError, match="Invalid CTF signer credentials") as exc_info:
        CtfDirectSigner(KEY_HEX, native_signer=leaking_native)
    assert exc_info.value.__cause__ is None
    assert exc_info.value.__context__ is None

    class _LeakingCloseNative:
        address = ADDR

        def __init__(self, key_hex: str) -> None:
            self._k = key_hex

        def sign_order(self, order: Any, domain: Any) -> dict[str, str]:
            return {}

        def close(self) -> None:
            raise RuntimeError(f"close leak {self._k}")

    signer = CtfDirectSigner(KEY_HEX, native_signer=_LeakingCloseNative)
    with pytest.raises(ValueError, match="Venue signer close failed") as close_exc:
        signer.close()
    assert close_exc.value.__cause__ is None
    assert close_exc.value.__context__ is None

    with pytest.raises(ValueError, match="Invalid Limitless credentials") as lim_exc:
        LimitlessDirectAdapter(
            private_key_hex=KEY_HEX, verifying_contract=LIMITLESS_EXCHANGE,
            api_key="lm-key", api_secret="ab=", owner_id=1, native_signer=False,
        )
    assert lim_exc.value.__cause__ is None
    assert lim_exc.value.__context__ is None


def test_predictfun_read_drops_exception_context_carrying_bearer_header(tmp_path: Path) -> None:
    bearer_secret = "jwt-top-secret-token-xyz"

    class _LeakingTransport:
        def send(self, origin: str, req: VenueRequest) -> VenueResponse:
            raise RuntimeError(f"transport failed with headers={dict(req.headers)}")

        def close(self) -> None:
            pass

    lease = ActiveLease("55555555-5555-4555-8555-555555555555", 1, "predictfun", "acct", NOW + 60_000, 100.0)
    with DirectWal(tmp_path / "pf.wal") as wal:
        adapter = PredictfunDirectAdapter(
            private_key_hex=KEY_HEX, api_key="pf-key", auth_token=bearer_secret,
            native_signer=False, market_transport=_LeakingTransport(), lease=lease, wal=wal,
        )
        try:
            with pytest.raises(ValueError, match="Predict.fun market request failed") as exc_info:
                adapter.read_market("123")
            assert exc_info.value.__cause__ is None
            assert exc_info.value.__context__ is None
            assert bearer_secret not in repr(exc_info.value)
        finally:
            adapter.close()


def test_direct_session_drops_exception_context_on_signing_and_transport_failures(tmp_path: Path) -> None:
    secret_header_leak = "POLY_SIGNATURE=deadbeefSECRET"
    spec = MarketExecutionSpecPayload(
        1, "hyperliquid", "hl-mkt", str(HYPERLIQUID_OUTCOME_ASSET_BASE), None,
        "0.01", "1", 0, False, 0, NOW, NOW + 60_000, 1, extra={"asset": HYPERLIQUID_OUTCOME_ASSET_BASE},
    )
    order = DirectOrder("sess-leak-1", "hl-mkt", str(HYPERLIQUID_OUTCOME_ASSET_BASE), "buy", 0.5, 2)
    lease = ActiveLease("66666666-6666-4666-8666-666666666666", 1, "hyperliquid", "acct", NOW + 60_000, 100.0)
    adapter = HyperliquidDirectAdapter(private_key_hex=KEY_HEX, native_signer=False, now_ms=lambda: NOW)
    transport = _RecordingTransport(fail=RuntimeError(f"http err {secret_header_leak}"))
    with DirectSession(
        lease=lease, wal=DirectWal(tmp_path / "sess.wal"), market_specs=_StaticSpecProvider(spec),
        drop_copies=_make_batcher(), adapter=adapter, transport=transport, now_ms=lambda: NOW,
    ) as session:
        with pytest.raises(DirectSessionError, match="Venue outcome unknown") as exc_info:
            session.place_order(order)
        assert exc_info.value.__cause__ is None
        assert exc_info.value.__context__ is None
    adapter.close()


# ---------------------------------------------------------------------------
# 5. Credential / header / base64 / NUL-byte / subclass validation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("secret", "expected_bytes"),
    [
        ("ab=", b"\x69"),
        ("ab==", b"\x69"),
        ("ab", b"\x69"),
        ("abc==", b"\x69\xb7"),
        ("abcd=", b"\x69\xb7\x1d"),
        ("a+b-c/d_", bytes.fromhex("6be6fe73f77f")),
        ("a_b-c+d/", bytes.fromhex("6bf6fe73e77f")),
        ("dGVzdA", b"test"),
    ],
)
def test_polymarket_accepts_ts_parity_mixed_alphabet_and_lenient_padded_secrets(
    secret: str, expected_bytes: bytes,
) -> None:
    adapter = PolymarketDirectAdapter(
        address=ADDR, private_key_hex=KEY_HEX,
        api_key="pm-key", api_secret=secret, api_passphrase="pass",
        native_signer=False, now_ms=lambda: NOW,
    )
    try:
        req = adapter.sign_cancel("ord-1")
        expected_sig = base64.urlsafe_b64encode(
            hmac.digest(expected_bytes, f"{NOW // 1000}DELETE/order{req.body}".encode(), "sha256")
        ).decode()
        assert req.headers["POLY_SIGNATURE"] == expected_sig
    finally:
        adapter.close()


@pytest.mark.parametrize(
    "bad_secret",
    [
        "",
        "   ",
        " ab==",
        "ab== ",
        "ab cd",
        "ab\tcd",
        "ab\ncd",
        "ab==\n",
        "ab\rcd",
        "ab\x00cd",
        "ab\x1fcd",
        "ab\x7fcd",
        "ab!cd",
        "ab\u00e9==",
        "=",
        "==",
        "ab===",
        "ab=c",
        "a",
        "a=",
        _SpoofStr("dGVzdA=="),
    ],
)
def test_polymarket_rejects_invalid_base64_or_unsafe_api_secret(bad_secret: Any) -> None:
    with pytest.raises(ValueError, match="Invalid Polymarket credentials") as exc_info:
        PolymarketDirectAdapter(
            address=ADDR, private_key_hex=KEY_HEX,
            api_key="pm-key", api_secret=bad_secret, api_passphrase="pass",
            native_signer=False,
        )
    assert exc_info.value.__context__ is None


@pytest.mark.parametrize("bad_key", ["   ", " key", "key ", "k\tey", "k\x0bey", "k\x7fey", "key\u00e9"])
def test_gemini_rejects_non_header_safe_api_key(bad_key: str) -> None:
    with pytest.raises(ValueError, match="Invalid Gemini credentials") as exc_info:
        GeminiDirectAdapter(api_key=bad_key, api_secret="secret", native_signer=False)
    assert exc_info.value.__context__ is None


@pytest.mark.parametrize("bad_secret", ["   ", "sec\x0bret", "sec\x7fret"])
def test_gemini_rejects_blank_or_control_char_api_secret(bad_secret: str) -> None:
    with pytest.raises(ValueError, match="Invalid Gemini credentials") as exc_info:
        GeminiDirectAdapter(api_key="gem-key", api_secret=bad_secret, native_signer=False)
    assert exc_info.value.__context__ is None


def test_header_borne_credentials_reject_spaces_and_non_ascii_across_direct_adapters() -> None:
    pytest.importorskip("cryptography")
    for bad in ("bad key", "key\u00e9"):
        with pytest.raises(ValueError):
            PolymarketDirectAdapter(
                address=ADDR, private_key_hex=KEY_HEX,
                api_key=bad, api_secret=API_SECRET_B64, api_passphrase="pass", native_signer=False,
            )
        with pytest.raises(ValueError):
            PolymarketUsDirectAdapter(
                api_key_id=bad, api_secret_key=PM_US_SEED_B64, native_signer=False,
            )
        with pytest.raises(ValueError):
            SxbetDirectAdapter(
                private_key_hex=KEY_HEX, api_key=bad, address=ADDR, native_signer=False,
            )
        with pytest.raises(ValueError):
            LimitlessDirectAdapter(
                private_key_hex=KEY_HEX, verifying_contract=LIMITLESS_EXCHANGE,
                api_key=bad, api_secret=API_SECRET_B64, owner_id=1, native_signer=False,
            )
        with pytest.raises(ValueError):
            OpinionDirectAdapter(
                private_key_hex=KEY_HEX, verifying_contract=OPINION_EXCHANGE,
                api_key=bad, native_signer=False,
            )
        with pytest.raises(ValueError):
            PredictfunDirectAdapter(
                private_key_hex=KEY_HEX, api_key=bad, auth_token="tok", native_signer=False,
            )
        with pytest.raises(ValueError):
            PredictfunDirectAdapter(
                private_key_hex=KEY_HEX, api_key="pf-key", auth_token=bad, native_signer=False,
            )


def test_kalshi_native_signer_and_adapter_reject_nul_bytes_in_pem() -> None:
    pem_with_nul = "-----BEGIN " + "PRIVATE KEY-----\n\x00abc\n-----END " + "PRIVATE KEY-----"
    with pytest.raises(NativeSignerError) as ns_exc:
        ns.sign_kalshi_request(
            pem_with_nul, "key-id", 1_700_000_000_000, "GET", "/trade-api/v2/portfolio/balance",
            mode="off",
            python_signer=lambda *args: {
                "KALSHI-ACCESS-KEY": "key-id",
                "KALSHI-ACCESS-TIMESTAMP": "1700000000000",
                "KALSHI-ACCESS-SIGNATURE": base64.b64encode(bytes(256)).decode(),
            },
        )
    assert ns_exc.value.code == "INVALID_INPUT"
    assert ns_exc.value.field == "pem"

    class _DummyNative:
        def sign_request(self, *args: Any) -> dict[str, str]:
            return {}

        def close(self) -> None:
            pass

    with pytest.raises(ValueError, match="Invalid Kalshi credentials"):
        KalshiDirectAdapter(
            api_key_id="key-id", private_key_pem=pem_with_nul, native_signer=_DummyNative(),
        )


def test_native_signer_rejects_str_subclasses_in_order_fields() -> None:
    domain = {
        "name": "Polymarket CTF Exchange",
        "version": "2",
        "chainId": 137,
        "verifyingContract": "0xE111180000d2663C0091e4f400237545B87B996B",
    }
    base_order = {
        "salt": "123", "maker": ADDR, "signer": ADDR, "tokenId": "987",
        "makerAmount": "4000000", "takerAmount": "10000000", "side": "0", "signatureType": "0",
        "timestamp": "1786380000000", "metadata": "0x" + "00" * 32, "builder": "0x" + "00" * 32,
    }
    for field_name in ("salt", "maker", "tokenId", "metadata"):
        spoofed = dict(base_order)
        spoofed[field_name] = _SpoofStr(base_order[field_name])
        with pytest.raises(NativeSignerError) as exc_info:
            ns.polymarket_order_to_packed_record_input(spoofed, domain)
        assert exc_info.value.code == "INVALID_INPUT"
        assert exc_info.value.field == field_name

    with pytest.raises(NativeSignerError) as mode_exc:
        ns.parse_rust_signer_mode(_SpoofStr("off"))
    assert mode_exc.value.code == "INVALID_SIGNER_MODE"


@pytest.mark.parametrize("bad_id", ["strat\x00id", "strat\x1fid", "strat\x7fid", "strat\r\nid"])
def test_agents_client_rejects_nul_and_control_chars_in_ids(bad_id: str) -> None:
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return httpx.Response(200, json={"success": True, "data": {}})

    with Predictefy(
        api_key="testkey", base_url="https://api.test",
        transport=httpx.MockTransport(handler), sleep=lambda ms: None,
    ) as client:
        with pytest.raises(ValidationError) as exc_info:
            client.agents.get_strategy(bad_id)
        assert exc_info.value.code == "INVALID_ID"
        with pytest.raises(ValidationError) as body_exc:
            client.agents.check_readiness(
                idempotency_key="ik-1", strategy_id=bad_id, revision=1, mode="paper",
            )
        assert body_exc.value.code == "INVALID_ID"
    assert seen == []
