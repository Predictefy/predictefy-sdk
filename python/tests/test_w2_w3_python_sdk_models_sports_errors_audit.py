"""W2/W3/W4 audit regressions for Python SDK errors, drop-copy, direct adapter, stream protocol, and CLI.

Covers:
- errors.py secret redaction for HTTP Basic credentials, private-key/API-secret query params, and PEM keys
- direct/drop_copy.py oversized-integer decimal parsing (Python 3.11+ int-str DoS) and base_url secret redaction
- direct/_adapter.py quantity() NaN/sNaN Decimal fail-closed ValueError handling
- _stream_protocol.py subscribe_arbitrage_frame overflow/type guards, negative orderbook levels, and bounded part.n
- cli.py sports --line finite-float validation, ASCII digit avg-weights, finite numeric table formatting, and client init error handling
"""

from __future__ import annotations

from decimal import Decimal
import math
from typing import Any

import httpx
import pytest

from helpers import make_client, ok
from predictefy import PredictefyError, ValidationError
from predictefy import _stream_protocol as proto
from predictefy.cli import main as cli_main
from predictefy.direct._adapter import quantity
from predictefy.direct.drop_copy import (
    AsyncDropCopyBatcher,
    DropCopyBatcher,
    _parse_decimal,
)
from predictefy.errors import redact_text_secrets, sanitize_error_detail


# ---------------------------------------------------------------------------
# 1. errors.py: Basic auth, private-key/api-secret query params, and PEM keys
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "raw,secret",
    [
        ("Authorization: Basic dXNlcjpzZWNyZXRwYXNz", "dXNlcjpzZWNyZXRwYXNz"),
        ("header failed Basic YWJjMTIzNDU2==", "YWJjMTIzNDU2=="),
        ("https://api.test/x?private_key=0xdeadbeef1234&ok=1", "0xdeadbeef1234"),
        ("https://api.test/x?privateKey=0xabcdef9999&ok=1", "0xabcdef9999"),
        ("https://api.test/x?api_secret=sec_val_999", "sec_val_999"),
        ("https://api.test/x?apiSecret=sec_val_888&a=1", "sec_val_888"),
        ("https://api.test/x?secret_key=sk_live_777", "sk_live_777"),
        ("https://api.test/x?client_secret=cs_live_666", "cs_live_666"),
        ("https://api.test/x?refresh_token=rt_live_555", "rt_live_555"),
        ("https://api.test/x?session_token=st_live_444", "st_live_444"),
        ("https://api.test/x?access_key=ak_live_333", "ak_live_333"),
    ],
)
def test_redact_text_secrets_scrubs_basic_auth_and_sensitive_query_params(
    raw: str, secret: str
) -> None:
    redacted = redact_text_secrets(raw)
    assert secret not in redacted
    assert "[redacted]" in redacted


def test_redact_text_secrets_preserves_basic_english_prose() -> None:
    prose = "Basic plan does not include this feature; upgrade required"
    assert redact_text_secrets(prose) == prose


def test_redact_text_secrets_and_sanitize_scrub_pem_private_key_blocks() -> None:
    pem_body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC"
    raw = (
        "signing failed with key:\n"
        "-----BEGIN " + "PRIVATE KEY-----\n"
        f"{pem_body}\n"
        "-----END PRIVATE KEY-----\n"
        "please retry"
    )
    redacted = redact_text_secrets(raw)
    assert pem_body not in redacted
    assert "BEGIN PRIVATE KEY" not in redacted
    assert "[redacted]" in redacted

    detail = sanitize_error_detail(
        {"code": "SIGN_ERROR", "message": raw, "details": {"pem": raw}},
        None,
        400,
    )
    assert detail is not None
    assert pem_body not in str(detail)


# ---------------------------------------------------------------------------
# 2. direct/drop_copy.py: huge-int decimal parsing & base_url secret redaction
# ---------------------------------------------------------------------------

_LEASE_ID = "11111111-1111-4111-8111-111111111111"


def _sample_drop_copy_event(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "venue": "polymarket",
        "accountRef": "acct-1",
        "marketId": "mkt-1",
        "outcomeId": "out-yes",
        "clientOrderId": "ord-1",
        "venueOrderId": None,
        "eventId": "ev-1",
        "orderStatus": "submitted",
        "settlementStatus": None,
        "filledSize": "0",
        "remainingSize": "10",
        "sourceTimestamp": 1_700_000_000_000,
        "receivedAt": 1_700_000_000_000,
        "sequence": 1,
        "rawStatus": "OPEN",
    }
    base.update(overrides)
    return base


@pytest.mark.parametrize("field", ["filledSize", "remainingSize", "price", "notional"])
def test_drop_copy_rejects_oversized_integer_with_validation_error_not_value_error(
    field: str,
) -> None:
    huge = 10**5000
    assert _parse_decimal(huge) is None

    batcher = DropCopyBatcher(
        transport=lambda *_args: {"success": True, "data": {"accepted": 1, "duplicates": 0, "rejected": 0, "serverTimeMs": 1}},
        lease_id=_LEASE_ID,
    )
    with pytest.raises(ValidationError) as excinfo:
        batcher.enqueue(_sample_drop_copy_event(**{field: huge}))
    assert excinfo.value.code == "INVALID_DROP_COPY_EVENT"


def test_drop_copy_redacts_base_url_password_echoed_in_server_error() -> None:
    proxy_secret = "proxy_super_secret_pw_4142"
    batcher = DropCopyBatcher(
        base_url=f"https://proxyuser:{proxy_secret}@api.example.test",
        lease_id=_LEASE_ID,
        max_retries=0,
    )
    seen_errors: list[BaseException] = []
    orig_plan = batcher._plan_failure

    def capture(events: list[dict[str, Any]], exc: BaseException, attempt: int) -> Any:
        seen_errors.append(exc)
        return orig_plan(events, exc, attempt)

    batcher._plan_failure = capture  # type: ignore[method-assign]
    batcher._client = httpx.Client(
        transport=httpx.MockTransport(
            lambda _req: httpx.Response(
                400,
                json={
                    "success": False,
                    "error": {
                        "code": "BAD_REQUEST",
                        "message": f"upstream rejected {proxy_secret}",
                        "details": {"echo": proxy_secret},
                    },
                },
            )
        )
    )
    batcher.enqueue(_sample_drop_copy_event())
    batcher.close()

    assert len(seen_errors) == 1
    err = seen_errors[0]
    assert isinstance(err, PredictefyError)
    assert proxy_secret not in err.message
    assert proxy_secret not in str(err.details)
    assert "[redacted]" in err.message


def test_async_drop_copy_redacts_base_url_password_echoed_in_2xx_refusal() -> None:
    import asyncio

    proxy_secret = "async_proxy_secret_pw_4142"
    batcher = AsyncDropCopyBatcher(
        base_url=f"https://proxyuser:{proxy_secret}@api.example.test",
        lease_id=_LEASE_ID,
        max_retries=0,
    )
    seen_errors: list[BaseException] = []
    orig_plan = batcher._plan_failure

    def capture(events: list[dict[str, Any]], exc: BaseException, attempt: int) -> Any:
        seen_errors.append(exc)
        return orig_plan(events, exc, attempt)

    batcher._plan_failure = capture  # type: ignore[method-assign]

    async def run() -> None:
        batcher._client = httpx.AsyncClient(
            transport=httpx.MockTransport(
                lambda _req: httpx.Response(
                    200,
                    json={
                        "success": False,
                        "error": {
                            "code": "BATCH_REJECTED",
                            "message": f"rejected {proxy_secret}",
                        },
                    },
                )
            )
        )
        batcher.enqueue(_sample_drop_copy_event())
        await batcher.close()

    asyncio.run(run())
    assert len(seen_errors) == 1
    assert proxy_secret not in str(seen_errors[0])


# ---------------------------------------------------------------------------
# 3. direct/_adapter.py: quantity() Decimal NaN / sNaN fail closed with ValueError
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_decimal",
    [Decimal("NaN"), Decimal("sNaN"), Decimal("Infinity"), Decimal("-Infinity"), Decimal("-1")],
)
def test_direct_adapter_quantity_rejects_non_finite_and_negative_decimals_as_value_error(
    bad_decimal: Decimal,
) -> None:
    with pytest.raises(ValueError):
        quantity(bad_decimal)


# ---------------------------------------------------------------------------
# 4. _stream_protocol.py: overflow/type guards, negative book levels, bounded part.n
# ---------------------------------------------------------------------------


def test_subscribe_arbitrage_frame_rejects_huge_int_and_non_iterable_venues() -> None:
    with pytest.raises(proto.PredictefyStreamError) as exc1:
        proto.subscribe_arbitrage_frame(min_edge=10**400)
    assert exc1.value.code == "BAD_MESSAGE"

    with pytest.raises(proto.PredictefyStreamError) as exc2:
        proto.subscribe_arbitrage_frame(venues=123)  # type: ignore[arg-type]
    assert exc2.value.code == "BAD_MESSAGE"

    with pytest.raises(proto.PredictefyStreamError) as exc3:
        proto.subscribe_arbitrage_frame(venues=b"kalshi")  # type: ignore[arg-type]
    assert exc3.value.code == "BAD_MESSAGE"


@pytest.mark.parametrize(
    "raw",
    [
        '{"type": "snapshot", "venue": "polymarket", "marketId": "m1", "data": {"bids": [{"price": -0.5, "size": 10}], "asks": []}}',
        '{"type": "snapshot", "venue": "polymarket", "marketId": "m1", "data": {"bids": [{"price": 0.5, "size": -10}], "asks": []}}',
        '{"type": "update", "venue": "kalshi", "marketId": "m1", "data": {"bids": [], "asks": [{"price": -0.1, "size": 5}]}}',
        '{"type": "update", "venue": "kalshi", "marketId": "m1", "data": {"bids": [], "asks": [{"price": 0.1, "size": -1}]}}',
    ],
)
def test_parse_server_frame_rejects_negative_orderbook_prices_and_sizes(raw: str) -> None:
    assert proto.parse_server_frame(raw) is None


def test_arbitrage_assembler_rejects_unbounded_part_count() -> None:
    asm = proto.ArbitrageSurfaceAssembler()
    huge_part_frame = {
        "exchange": "router",
        "kind": "snapshot",
        "seq": 1,
        "computedAt": "2026-12-28T00:00:00Z",
        "publishedAt": "2026-12-28T00:00:00Z",
        "intervalMs": 1000,
        "heartbeatMs": 5000,
        "contracts": 100,
        "limit": 100_000,
        "part": {"i": 1, "n": 100_000},
        "rows": [{"clusterId": "c1"}],
    }
    assert asm.feed(huge_part_frame) is None
    # Pending chunk map must remain empty rather than accepting an unbounded part.n.
    assert asm._pending is None


# ---------------------------------------------------------------------------
# 5. cli.py: sports --line NaN/Inf, Unicode digits in avg-weights, finite formatters, init errors
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("bad_line", ["nan", "NaN", "inf", "-inf", "Infinity"])
@pytest.mark.parametrize(
    "argv_prefix",
    [["sports", "screen"], ["sports", "history", "fx-1"]],
)
def test_cli_sports_line_flag_rejects_nan_and_infinity(
    argv_prefix: list[str], bad_line: str
) -> None:
    calls: list[httpx.Request] = []
    client = make_client(lambda req: calls.append(req) or ok([]))
    with pytest.raises(SystemExit) as excinfo:
        cli_main([*argv_prefix, f"--line={bad_line}"], client=client)
    assert excinfo.value.code == 2
    assert calls == []


@pytest.mark.parametrize("bad_weights", ["polymarket:²", "polymarket:٣", "polymarket:-1", "polymarket:11"])
def test_cli_sports_avg_weights_rejects_non_ascii_and_out_of_bounds_digits(
    bad_weights: str,
) -> None:
    calls: list[httpx.Request] = []
    client = make_client(lambda req: calls.append(req) or ok([]))
    with pytest.raises(SystemExit) as excinfo:
        cli_main(["sports", "screen", "--avg-weights", bad_weights], client=client)
    assert excinfo.value.code == 2
    assert calls == []


def test_cli_table_formatters_never_render_bool_nan_or_infinity_as_numbers(capsys: Any) -> None:
    from predictefy.cli import _edge_text, _line_text, _number, _price_text, _yes_price

    assert _number(True) == "-"
    assert _number(False) == "-"
    assert _number(math.nan) == "-"
    assert _number(math.inf) == "-"
    assert _price_text({"american": math.nan, "decimal": 2.0}) == "-"
    assert _price_text({"american": 120, "decimal": math.inf}) == "-"
    assert _price_text({"american": True, "decimal": 2.0}) == "-"
    assert _edge_text({"edge": math.nan}) == "-"
    assert _edge_text({"edge": True}) == "-"
    assert _line_text({"line": math.inf}) == "-"
    assert _line_text({"line": True}) == "-"
    assert _yes_price({"yes": {"price": True}}) == "-"
    assert _yes_price({"yes": {"price": math.nan}}) == "-"

    client = make_client(
        lambda _req: ok(
            [
                {
                    "marketId": "m1",
                    "title": "T",
                    "yes": {"price": True},
                }
            ]
        )
    )
    rc = cli_main(["markets", "polymarket"], client=client)
    out = capsys.readouterr().out
    assert rc == 0
    assert "1.000" not in out


def test_cli_main_reports_invalid_api_key_cleanly_instead_of_traceback(capsys: Any) -> None:
    rc = cli_main(["--api-key", "bad\nkey", "markets", "polymarket"])
    captured = capsys.readouterr()
    assert rc == 1
    assert "error:" in captured.err
    assert "INVALID_API_KEY" in captured.err
    assert "bad\nkey" not in captured.err
