"""Targeted W2/W4 TDD regression tests for Python SDK HTTP, WS, retry, auth, and execution clients."""

from __future__ import annotations

import asyncio
import json
import math
import time
from datetime import datetime, timezone
from email.utils import formatdate
from typing import Any, Optional

import httpx
import pytest

from helpers import make_client, ok
from predictefy import (
    AsyncPredictefyClient,
    AsyncPredictefyStream,
    NetworkError,
    NotFoundError,
    Predictefy,
    PredictefyError,
    PredictefyStreamError,
    RateLimitError,
    StreamErrorEvent,
    ValidationError,
)
from predictefy._http import HttpClient, _assert_safe_path, _with_query
from predictefy._stream_transport import StreamTransportClosed
from predictefy.direct.drop_copy import (
    AsyncDropCopyBatcher,
    DropCopyBatcher,
    _parse_retry_after_ms,
)
from predictefy.volume_reporter import _retry_after_seconds

EXEC = "https://exec.test"
LEASE_1 = "11111111-1111-4111-8111-111111111111"


def _dc_event(event_id: str = "ev-1") -> dict[str, Any]:
    return {
        "venue": "kalshi",
        "accountRef": "acct-1",
        "marketId": "mkt-1",
        "outcomeId": "yes",
        "clientOrderId": "ord-1",
        "venueOrderId": None,
        "eventId": event_id,
        "orderStatus": "in_flight",
        "settlementStatus": None,
        "filledSize": "0",
        "remainingSize": "10",
        "sourceTimestamp": 1_700_000_000_000,
        "receivedAt": 1_700_000_000_001,
        "sequence": 1,
        "rawStatus": None,
    }


# 1. Path segment control-char / NUL / unquoted ? and # protection + None ID refusal


@pytest.mark.parametrize(
    "bad_id",
    [
        "mkt\x00evil",
        "mkt\r\nevil",
        "mkt\nevil",
        "mkt\x1fevil",
        "mkt\x7fevil",
    ],
)
def test_path_segments_reject_nul_and_control_characters(bad_id: str) -> None:
    sent: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(str(request.url))
        return ok({})

    client = make_client(handler, exec_base_url=EXEC)
    with pytest.raises(ValidationError) as excinfo:
        client.get_paper_order(bad_id)
    assert excinfo.value.code == "INVALID_PATH_SEGMENT"
    assert sent == []


@pytest.mark.parametrize("bad_path", ["/v1/orders/abc?injected=1", "/v1/orders/abc#frag", "/v1/orders/a%00b"])
def test_assert_safe_path_rejects_unquoted_query_fragment_and_encoded_nul(bad_path: str) -> None:
    with pytest.raises(ValidationError) as excinfo:
        _assert_safe_path(bad_path)
    assert excinfo.value.code == "INVALID_PATH_SEGMENT"


def test_quoted_question_and_hash_in_market_or_order_id_still_pass() -> None:
    seen: list[bytes] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.raw_path)
        return ok({"id": "a?b#c"})

    result = make_client(handler).get_paper_order("a?b#c")
    assert result == {"id": "a?b#c"}
    assert seen == [b"/v1/paper/orders/a%3Fb%23c"]


def test_none_and_bool_path_ids_never_stringify_to_literal_none() -> None:
    sent: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(f"{request.method} {request.url.path}")
        return ok({})

    client = make_client(handler, exec_base_url=EXEC)
    calls = [
        lambda: client.get_paper_order(None),  # type: ignore[arg-type]
        lambda: client.cancel_paper_order(None),  # type: ignore[arg-type]
        lambda: client.fetch_cluster(None),  # type: ignore[arg-type]
        lambda: client.webhooks.delete(None),  # type: ignore[arg-type]
        lambda: client.exec.fetch_order("kalshi", None),  # type: ignore[arg-type]
        lambda: client.exec.cancel_conditional_order(None),  # type: ignore[arg-type]
        lambda: client.exec.report_conditional_order(None),  # type: ignore[arg-type]
        lambda: client.account.fetch_snapshot("polymarket", None),  # type: ignore[arg-type]
        lambda: client.funding.get_bridge_session(None),  # type: ignore[arg-type]
        lambda: client.fetch_sports_fixture(None),  # type: ignore[arg-type]
        lambda: client.get_paper_order(True),  # type: ignore[arg-type]
    ]
    for call in calls:
        with pytest.raises(ValidationError):
            call()
    assert sent == []


# 2. Query parameter serialization: None/datetime in sequences & str-passed-as-sequence guards


def test_with_query_skips_none_and_isoformats_datetime_inside_sequences() -> None:
    dt = datetime(2026, 12, 28, 1, 2, 3, tzinfo=timezone.utc)
    url = _with_query("/v1/items", {"tags": ["a", None, "b"], "dates": [dt], "empty": [None]})
    assert "None" not in url
    assert url == "/v1/items?tags=a&tags=b&dates=2026-12-28T01%3A02%3A03%2B00%3A00"


def test_csv_list_parameters_reject_bare_str_instead_of_char_splitting() -> None:
    sent: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(str(request.url))
        return ok([])

    client = make_client(handler)
    calls = [
        lambda: client.fetch_portfolio("0xabc", venues="polymarket"),  # type: ignore[arg-type]
        lambda: client.fetch_portfolio("0xabc", venues=b"polymarket"),  # type: ignore[arg-type]
        lambda: client.fetch_discrepancies(expand="markets"),  # type: ignore[arg-type]
        lambda: client.qualify_discrepancy({"clusterId": "c1", "size": 10, "venues": "kalshi"}),  # type: ignore[arg-type]
        lambda: client.fetch_sports_screen(venues="polymarket"),  # type: ignore[arg-type]
        lambda: client.fetch_sports_screen(avg_venues="kalshi"),  # type: ignore[arg-type]
        lambda: client.fetch_sports_screen(status="live"),  # type: ignore[arg-type]
        lambda: client.fetch_sports_fixtures(status="scheduled"),  # type: ignore[arg-type]
        lambda: client.compare_fixture_prices("fix-1", venues="kalshi"),  # type: ignore[arg-type]
        lambda: client.fetch_fixture_price_history("fix-1", venues="kalshi"),  # type: ignore[arg-type]
    ]
    for call in calls:
        with pytest.raises(ValidationError) as excinfo:
            call()
        assert isinstance(excinfo.value, PredictefyError)
        assert excinfo.value.code == "INVALID_QUERY_PARAM"
    assert sent == []


# 3. Idempotency-Key control-char / header-injection validation


@pytest.mark.parametrize("bad_key", ["key\r\nX-Injected: 1", "key\x00null", "key\nline", "key-\u00e9"])
def test_idempotency_key_rejects_control_chars_and_non_ascii(bad_key: str) -> None:
    sent: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(str(request.url))
        return ok({})

    client = make_client(handler, exec_base_url=EXEC)
    with pytest.raises(ValidationError) as excinfo:
        client.place_paper_order("kalshi", "m", "o", "buy", 0.5, 1, idempotency_key=bad_key)
    assert excinfo.value.code == "INVALID_IDEMPOTENCY_KEY"
    assert sent == []


# 4. API error body redaction of base_url userinfo, Bearer tokens, secret query params, and headers


def test_http_api_error_body_redacts_url_userinfo_bearer_query_and_headers() -> None:
    url_user = "proxyuser"
    url_pass = "super_proxy_pass_99"
    hdr_secret = "hdr_secret_token_88"
    bearer_secret = "bearer_echo_77"
    query_secret = "q_echo_66"

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            502,
            json={
                "success": False,
                "error": {
                    "code": f"ERR_{url_pass}",
                    "message": (
                        f"upstream https://{url_user}:{url_pass}@proxy.test/v1 "
                        f"Authorization: Bearer {bearer_secret} "
                        f"https://api.test/x?api_key={query_secret} hdr={hdr_secret}"
                    ),
                    "requestId": f"req-{url_pass}",
                    "details": {
                        "url": f"https://{url_user}:{url_pass}@proxy.test/v1?token={query_secret}",
                        "auth": f"Bearer {bearer_secret}",
                        "hdr": hdr_secret,
                    },
                },
            },
        )

    http = HttpClient(
        base_url=f"https://{url_user}:{url_pass}@proxy.test",
        api_key="pk_live_primary",
        transport=httpx.MockTransport(handler),
        sleep=lambda _ms: None,
    )
    try:
        with pytest.raises(PredictefyError) as excinfo:
            http.request("GET", "/v1/test", headers={"x-api-key": hdr_secret})
    finally:
        http.close()

    exc = excinfo.value
    rendered = json.dumps(
        {
            "code": exc.code,
            "message": exc.message,
            "request_id": exc.request_id,
            "details": exc.details,
        }
    )
    assert exc.code == "HTTP_502"
    for secret in (url_user, url_pass, hdr_secret, bearer_secret, query_secret):
        assert secret not in rendered


def test_async_http_api_error_body_redacts_url_userinfo_and_headers() -> None:
    url_pass = "async_proxy_pass_42"
    hdr_secret = "async_hdr_secret_42"

    async def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            401,
            json={
                "success": False,
                "error": {
                    "code": "UNAUTHORIZED",
                    "message": f"failed via https://u:{url_pass}@proxy.test hdr={hdr_secret}",
                },
            },
        )

    async def scenario() -> None:
        async with AsyncPredictefyClient(
            base_url=f"https://u:{url_pass}@proxy.test",
            api_key="pk_async_secret",
            transport=httpx.MockTransport(handler),
        ) as client:
            with pytest.raises(PredictefyError) as excinfo:
                await client._http.request("GET", "/v1/agents/schema", headers={"x-api-key": hdr_secret})
            assert url_pass not in excinfo.value.message
            assert hdr_secret not in excinfo.value.message

    asyncio.run(scenario())


def test_http_error_body_preserves_short_proxy_username_while_redacting_password() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/header-id"):
            return httpx.Response(
                404,
                headers={"x-request-id": "req-u-hdr-99"},
                json={
                    "success": False,
                    "error": {
                        "code": "OUTCOME_NOT_FOUND",
                        "message": "outcome not found for user",
                    },
                },
            )
        return httpx.Response(
            404,
            json={
                "success": False,
                "error": {
                    "code": "OUTCOME_NOT_FOUND",
                    "message": (
                        "outcome not found for user via u:mysecretpass@proxy.test "
                        "(password=mysecretpass)"
                    ),
                    "requestId": "req-u-12345",
                    "details": {
                        "user": "alice",
                        "summary": "outcome u missing",
                        "leak": "mysecretpass",
                    },
                },
            },
        )

    for proxy_user in ("u", "U"):
        http = HttpClient(
            base_url=f"https://{proxy_user}:mysecretpass@proxy.test",
            api_key="pk_live_primary",
            transport=httpx.MockTransport(handler),
            sleep=lambda _ms: None,
        )
        try:
            with pytest.raises(NotFoundError) as excinfo:
                http.request("GET", "/v1/outcomes/1")
            exc = excinfo.value
            assert exc.code == "OUTCOME_NOT_FOUND"
            assert exc.request_id == "req-u-12345"
            assert "outcome not found for user" in exc.message
            assert "mysecretpass" not in exc.message
            assert "u:mysecretpass@" not in exc.message
            assert exc.details == {
                "user": "alice",
                "summary": "outcome u missing",
                "leak": "[redacted]",
            }

            with pytest.raises(NotFoundError) as hdr_excinfo:
                http.request("GET", "/v1/outcomes/header-id")
            assert hdr_excinfo.value.code == "OUTCOME_NOT_FOUND"
            assert hdr_excinfo.value.request_id == "req-u-hdr-99"
            assert hdr_excinfo.value.message == "outcome not found for user"
        finally:
            http.close()

    # Short 2-char password must not corrupt matching substrings in prose while still redacting user:pass@.
    short_pw_http = HttpClient(
        base_url="https://u:pw@proxy.test",
        api_key="pk_live_primary",
        transport=httpx.MockTransport(
            lambda _req: httpx.Response(
                404,
                json={
                    "success": False,
                    "error": {
                        "code": "OUTCOME_NOT_FOUND",
                        "message": "outcome pw check failed via u:pw@proxy.test",
                        "requestId": "req-upw-1",
                    },
                },
            )
        ),
        sleep=lambda _ms: None,
    )
    try:
        with pytest.raises(NotFoundError) as excinfo:
            short_pw_http.request("GET", "/v1/outcomes/1")
        assert excinfo.value.code == "OUTCOME_NOT_FOUND"
        assert excinfo.value.request_id == "req-upw-1"
        assert "outcome pw check failed" in excinfo.value.message
        assert "u:pw@" not in excinfo.value.message
    finally:
        short_pw_http.close()


def test_stream_error_event_preserves_short_proxy_username_while_redacting_password() -> None:
    stream = AsyncPredictefyStream(
        api_key="pk_live_stream_secret",
        stream_url="wss://u:mysecretpass@stream.predictefy.com/v1/stream",
    )
    redacted = stream._redact_error_event(
        StreamErrorEvent(
            code="OUTCOME_NOT_FOUND",
            message="outcome subscription failed for user (mysecretpass)",
            venue="polymarket",
        )
    )
    assert redacted.code == "OUTCOME_NOT_FOUND"
    assert redacted.message == "outcome subscription failed for user ([redacted])"
    assert redacted.venue == "polymarket"


def test_redact_text_secrets_preserves_bearer_prose_and_redacts_real_tokens() -> None:
    from predictefy.errors import redact_text_secrets

    prose_cases = [
        "Missing Bearer token",
        "Missing Bearer token.",
        "Invalid Bearer Token",
        "Bearer authentication required",
        "Bearer header missing",
        "Authorization: Bearer [redacted]",
    ]
    for prose in prose_cases:
        assert redact_text_secrets(prose, "pk_live_unrelated") == prose

    token_cases = [
        ("Authorization: Bearer sk_live_abc123", "Authorization: Bearer [redacted]"),
        (
            "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
            "Authorization: Bearer [redacted]",
        ),
        ("got Bearer eyJabc", "got Bearer [redacted]"),
        ("got Bearer secret123", "got Bearer [redacted]"),
        ("got Bearer pk_live_onlyletters", "got Bearer [redacted]"),
        ("got Bearer abcdefghijklmnop", "got Bearer [redacted]"),
        (
            "Missing Bearer token; got Bearer sk_live_999",
            "Missing Bearer token; got Bearer [redacted]",
        ),
    ]
    for raw, expected in token_cases:
        assert redact_text_secrets(raw, "pk_live_unrelated") == expected

    # End-to-end 401 API error carrying generic prose must not mangle the message.
    http = HttpClient(
        base_url="https://api.test",
        api_key="pk_live_unrelated",
        transport=httpx.MockTransport(
            lambda _req: httpx.Response(
                401,
                json={
                    "success": False,
                    "error": {
                        "code": "UNAUTHORIZED",
                        "message": "Missing Bearer token",
                    },
                },
            )
        ),
        sleep=lambda _ms: None,
    )
    try:
        with pytest.raises(PredictefyError) as excinfo:
            http.request("GET", "/v1/protected")
        assert excinfo.value.code == "UNAUTHORIZED"
        assert excinfo.value.message == "Missing Bearer token"
    finally:
        http.close()


# 5. stream_lines retries dropped GET before headers, never mid-stream or POST


def test_stream_lines_retries_dropped_get_before_headers_only() -> None:
    calls = 0
    sleeps: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise httpx.ConnectError("connection reset", request=request)
        return httpx.Response(200, text='{"k":"trade"}\n{"k":"cursor","next":null,"rows":1}\n')

    http = HttpClient(
        base_url="https://api.test",
        api_key="pk_test",
        transport=httpx.MockTransport(handler),
        sleep=sleeps.append,
    )
    try:
        lines = list(http.stream_lines("GET", "/v1/history/replay"))
    finally:
        http.close()
    assert calls == 2
    assert sleeps == [250]
    assert len(lines) == 2


def test_stream_lines_never_retries_mid_stream_drop_or_post() -> None:
    post_calls = 0

    def post_handler(request: httpx.Request) -> httpx.Response:
        nonlocal post_calls
        post_calls += 1
        raise httpx.ConnectError("reset", request=request)

    http = HttpClient(
        base_url="https://api.test",
        api_key="pk_test",
        transport=httpx.MockTransport(post_handler),
        sleep=lambda _ms: None,
    )
    try:
        with pytest.raises(NetworkError):
            list(http.stream_lines("POST", "/v1/history/replay"))
    finally:
        http.close()
    assert post_calls == 1

    mid_calls = 0

    class MidDropStream(httpx.SyncByteStream):
        def __iter__(self):
            yield b'{"k":"trade"}\n'
            raise httpx.ReadError("mid-stream disconnect")

    def mid_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal mid_calls
        mid_calls += 1
        return httpx.Response(200, stream=MidDropStream())

    http2 = HttpClient(
        base_url="https://api.test",
        api_key="pk_test",
        transport=httpx.MockTransport(mid_handler),
        sleep=lambda _ms: None,
    )
    try:
        gen = http2.stream_lines("GET", "/v1/history/replay")
        assert next(gen) == '{"k":"trade"}'
        with pytest.raises(NetworkError):
            next(gen)
    finally:
        http2.close()
    assert mid_calls == 1


# 6. AsyncPredictefyStream: __aenter__ cancel leak, closed-before-auth, int config, error redaction


def test_stream_aenter_cancellation_closes_runner_and_transport() -> None:
    closed_flag = False
    connected = asyncio.Event()

    class HangingAuthTransport:
        async def send(self, _data: str) -> None:
            connected.set()

        async def recv(self) -> str:
            await asyncio.Future()
            return ""

        async def close(self, _code: int = 1000, _reason: str = "") -> None:
            nonlocal closed_flag
            closed_flag = True

    async def ws_connect(_url: str) -> HangingAuthTransport:
        return HangingAuthTransport()

    async def scenario() -> None:
        stream = AsyncPredictefyStream(
            api_key="pk_live_cancel_test",
            ws_connect=ws_connect,
            auth_timeout=30.0,
        )

        async def enter_stream() -> None:
            async with stream:
                pass

        task = asyncio.create_task(enter_stream())
        await asyncio.wait_for(connected.wait(), timeout=2.0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert stream._closed is True
        assert closed_flag is True
        assert stream._runner is not None and stream._runner.done()

    asyncio.run(scenario())


def test_stream_does_not_send_auth_frame_if_closed_during_ws_connect() -> None:
    sent_frames: list[str] = []
    closed_flag = False
    connect_started = asyncio.Event()
    allow_connect = asyncio.Event()
    transport_returned = asyncio.Event()

    class RecordingTransport:
        async def send(self, data: str) -> None:
            sent_frames.append(data)

        async def recv(self) -> str:
            raise StreamTransportClosed(1000)

        async def close(self, _code: int = 1000, _reason: str = "") -> None:
            nonlocal closed_flag
            closed_flag = True

    async def slow_connect(_url: str) -> RecordingTransport:
        connect_started.set()
        await allow_connect.wait()
        transport_returned.set()
        return RecordingTransport()

    async def scenario() -> None:
        api_key = "_".join(["pk", "live", "no_send_after_close"])
        stream = AsyncPredictefyStream(api_key=api_key, ws_connect=slow_connect)
        conn_task = asyncio.create_task(stream.connect())
        await asyncio.wait_for(connect_started.wait(), timeout=2.0)
        stream._closed = True
        allow_connect.set()
        await asyncio.wait_for(transport_returned.wait(), timeout=2.0)
        await asyncio.sleep(0)
        await stream.close()
        with pytest.raises(PredictefyStreamError):
            await conn_task
        assert sent_frames == []
        assert closed_flag is True

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "kwargs",
    [
        {"max_retries": -1},
        {"max_retries": True},
        {"max_retries": math.inf},
        {"max_retries": math.nan},
        {"max_reconnects_per_minute": 0},
        {"max_reconnects_per_minute": False},
        {"max_reconnects_per_minute": math.inf},
        {"max_trade_queue_size": 0},
        {"max_trade_queue_size": -5},
        {"max_trade_queue_size": True},
        {"max_trade_queue_size": math.inf},
    ],
)
def test_stream_rejects_invalid_integer_config(kwargs: dict[str, Any]) -> None:
    with pytest.raises(PredictefyStreamError) as excinfo:
        AsyncPredictefyStream(api_key="pk_live_cfg", **kwargs)
    assert excinfo.value.code == "INVALID_STREAM_CONFIG"


def test_stream_error_event_redacts_url_userinfo_bearer_and_query_secrets() -> None:
    seen: list[StreamErrorEvent] = []
    stream = AsyncPredictefyStream(
        api_key="pk_live_stream_secret",
        stream_url="wss://u:stream_pass_99@stream.predictefy.com/v1/stream",
        on_error=seen.append,
    )
    redacted = stream._redact_error_event(
        StreamErrorEvent(
            code="ERR_stream_pass_99",
            message=(
                "bad wss://u:stream_pass_99@stream.predictefy.com/v1/stream "
                "Bearer tok_leak_11 ?token=q_leak_22 pk_live_stream_secret"
            ),
            venue="v-stream_pass_99",
        )
    )
    assert redacted.code == "STREAM_ERROR"
    for secret in ("stream_pass_99", "tok_leak_11", "q_leak_22", "pk_live_stream_secret"):
        assert secret not in redacted.message
        assert secret not in (redacted.venue or "")


# 7. DropCopyBatcher & AsyncDropCopyBatcher: HTTP-date Retry-After + close() client leak fix


def test_drop_copy_parses_http_date_retry_after_including_naive_utc() -> None:
    future_gmt = formatdate(time.time() + 5.0, usegmt=True)
    ms = _parse_retry_after_ms(future_gmt)
    assert ms is not None and 2_000 <= ms <= 6_000

    naive_utc = future_gmt.replace("GMT", "-0000")
    ms_naive = _parse_retry_after_ms(naive_utc)
    assert ms_naive is not None and 2_000 <= ms_naive <= 6_000

    past_gmt = "Mon, 01 Jan 2001 00:00:00 GMT"
    assert _parse_retry_after_ms(past_gmt) == 0
    assert _parse_retry_after_ms("not-a-date") is None


def test_drop_copy_close_always_closes_httpx_client_on_flush_interrupt() -> None:
    closed = False

    class FakeSyncClient:
        def stream(self, *_args: Any, **_kwargs: Any) -> Any:
            raise KeyboardInterrupt("interrupted during flush")

        def close(self) -> None:
            nonlocal closed
            closed = True

    batcher = DropCopyBatcher(base_url="https://exec.test", lease_id=LEASE_1)
    batcher._client = FakeSyncClient()
    batcher.enqueue(_dc_event("ev-sync-close"))
    with pytest.raises(KeyboardInterrupt):
        batcher.close()
    assert closed is True
    assert batcher._client is None


def test_async_drop_copy_close_always_closes_httpx_client_on_cancel() -> None:
    closed = False

    class FakeAsyncClient:
        def stream(self, *_args: Any, **_kwargs: Any) -> Any:
            raise asyncio.CancelledError()

        async def aclose(self) -> None:
            nonlocal closed
            closed = True

    async def scenario() -> None:
        batcher = AsyncDropCopyBatcher(base_url="https://exec.test", lease_id=LEASE_1)
        batcher._client = FakeAsyncClient()
        batcher.enqueue(_dc_event("ev-async-close"))
        with pytest.raises(asyncio.CancelledError):
            await batcher.close()
        assert closed is True
        assert batcher._client is None

    asyncio.run(scenario())


# 8. Predictefy.close() closes exec HTTP pool even if reads pool close raises


def test_predictefy_close_closes_exec_http_even_if_reads_close_raises() -> None:
    exec_closed = False

    client = Predictefy(
        api_key="pk_close_test",
        base_url="https://api.test",
        exec_base_url=EXEC,
        transport=httpx.MockTransport(lambda _req: ok({})),
    )
    _ = client.exec  # instantiate lazy _exec_http
    assert client._exec_http is not None

    def boom() -> None:
        raise RuntimeError("reads close failed")

    def mark_exec_closed() -> None:
        nonlocal exec_closed
        exec_closed = True

    client._http.close = boom  # type: ignore[method-assign]
    client._exec_http.close = mark_exec_closed  # type: ignore[method-assign]

    with pytest.raises(RuntimeError, match="reads close failed"):
        client.close()
    assert exec_closed is True


# 9. Volume reporter _retry_after_seconds handles naive -0000 UTC HTTP-date


def test_volume_reporter_retry_after_treats_minus_0000_as_utc(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TZ", "America/New_York")
    if hasattr(time, "tzset"):
        time.tzset()
    try:
        future_minus_0000 = formatdate(time.time() + 5.0, usegmt=True).replace("GMT", "-0000")
        delay = _retry_after_seconds(future_minus_0000)
        assert 2.0 <= delay <= 6.0
    finally:
        monkeypatch.undo()
        if hasattr(time, "tzset"):
            time.tzset()
