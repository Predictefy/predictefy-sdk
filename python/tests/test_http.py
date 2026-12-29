"""Auth header, base-url handling, and the single bounded 429 retry."""

from __future__ import annotations

import traceback
from decimal import Decimal
from itertools import chain, repeat
from typing import Iterable, Iterator

import httpx
import pytest

from helpers import err, make_client, ok
from predictefy import (
    DEFAULT_BASE_URL,
    NetworkError,
    PredictefyError,
    RateLimitError,
    ServerError,
    ValidationError,
    __version__,
)
from predictefy import _http as http_mod
from predictefy._http import HttpClient


def test_default_base_url_is_canonical() -> None:
    assert DEFAULT_BASE_URL == "https://data.predictefy.com"


def test_auth_header_is_bearer() -> None:
    seen: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["auth"] = request.headers.get("authorization", "")
        seen["accept"] = request.headers.get("accept", "")
        return ok([])

    make_client(handler, api_key="pk_secret").polymarket.fetch_markets()
    assert seen["auth"] == "Bearer pk_secret"
    assert seen["accept"] == "application/json"


def test_user_agent_names_the_python_client() -> None:
    # The ops dashboard counts adoption by client from the start of this header; the server
    # parses exactly predictefy-(sdk|mcp|cli|python)/<version>, never httpx's own default.
    seen: dict[str, list[str]] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["ua"] = request.headers.get_list("user-agent")
        return ok([])

    make_client(handler).polymarket.fetch_markets()
    assert seen["ua"] == [f"predictefy-python/{__version__}"]


def test_caller_user_agent_wins() -> None:
    seen: dict[str, list[str]] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["ua"] = request.headers.get_list("user-agent")
        return ok([])

    client = HttpClient(base_url="https://api.test", transport=httpx.MockTransport(handler))
    client.request("GET", "/x", headers={"User-Agent": "caller/1.0"})
    # Replaced, never sent alongside the default.
    assert seen["ua"] == ["caller/1.0"]


def test_base_url_and_path() -> None:
    seen: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        return ok([])

    # Trailing slash on the base is stripped; the path is joined verbatim.
    make_client(handler, base_url="https://example.test/").kalshi.fetch_markets({"limit": 3})
    assert seen["url"] == "https://example.test/api/kalshi/fetchMarkets?limit=3"


def test_429_then_success_retries_once() -> None:
    calls = {"n": 0}
    slept: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            return err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "0"})
        return ok([{"marketId": "m1", "title": "ok"}])

    client = make_client(handler, sleep=lambda ms: slept.append(ms))
    result = client.polymarket.fetch_markets()
    assert calls["n"] == 2  # one retry
    assert slept == [0]  # honored Retry-After: 0
    assert result[0]["marketId"] == "m1"


def test_429_retries_exhausted_raises_ratelimit() -> None:
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "1"})

    client = make_client(handler, sleep=lambda ms: None)
    with pytest.raises(RateLimitError) as excinfo:
        client.polymarket.fetch_markets()
    assert calls["n"] == 2  # original + exactly one retry, then it gives up
    assert excinfo.value.retry_after_ms == 1000
    assert excinfo.value.retryable is True


def test_post_is_not_auto_retried_on_429() -> None:
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return err(429, "RATE_LIMITED", retryable=True)

    client = make_client(handler)
    with pytest.raises(RateLimitError):
        client.polymarket.fetch_order_books(["o1"])  # POST
    assert calls["n"] == 1  # no replay of a POST


def test_retry_disabled_raises_immediately() -> None:
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return err(429, "RATE_LIMITED", retryable=True)

    client = make_client(handler, retry_on_429=False)
    with pytest.raises(RateLimitError):
        client.polymarket.fetch_markets()
    assert calls["n"] == 1


def test_429_declared_not_retryable_is_never_replayed() -> None:
    """The envelope's explicit `retryable: false` is AUTHORITATIVE over the 429 status."""
    calls = {"n": 0}
    slept: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return err(429, "RATE_LIMITED", retryable=False, headers={"retry-after": "2"})

    client = make_client(handler, sleep=lambda ms: slept.append(ms))
    with pytest.raises(RateLimitError) as excinfo:
        client.polymarket.fetch_markets()
    assert calls["n"] == 1  # the server said a replay cannot succeed — none was issued
    assert slept == []  # and the caller never sat out Retry-After for it
    assert excinfo.value.retryable is False  # declared flag survives the mapper
    assert excinfo.value.retry_after_ms == 2000  # still reported for the caller's own policy


def test_429_declared_not_retryable_with_retry_disabled() -> None:
    # Retry off is the other way in: the flag must survive there too.
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return err(429, "RATE_LIMITED", retryable=False)

    client = make_client(handler, retry_on_429=False)
    with pytest.raises(RateLimitError) as excinfo:
        client.polymarket.fetch_markets()
    assert calls["n"] == 1
    assert excinfo.value.retryable is False


def test_429_without_a_retryable_flag_still_retries_once() -> None:
    """No declared flag → the status fallback stands (a 429 is retried exactly once)."""
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            # helpers.err always sends a boolean — build the flag-less envelope by hand.
            return httpx.Response(
                429,
                json={"success": False, "error": {"code": "RATE_LIMITED", "message": "slow down"}},
                headers={"retry-after": "0"},
            )
        return ok([{"marketId": "m1", "title": "ok"}])

    result = make_client(handler).polymarket.fetch_markets()
    assert calls["n"] == 2  # one retry
    assert result[0]["marketId"] == "m1"


def test_429_with_a_non_json_body_still_retries_once() -> None:
    """An edge/proxy 429 carries no envelope at all — the status fallback must still retry."""
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(
                429, text="<html>too many requests</html>", headers={"retry-after": "0"}
            )
        return ok([{"marketId": "m1", "title": "ok"}])

    result = make_client(handler).polymarket.fetch_markets()
    assert calls["n"] == 2  # one retry
    assert result[0]["marketId"] == "m1"


def _raw_client(handler: object, sleep: object, api_key: str = "") -> HttpClient:
    """An HttpClient driven directly: the public surface exposes neither NDJSON nor
    ``should_stop``, and both are transport contracts this module pins."""
    return HttpClient(
        base_url="https://api.test",
        api_key=api_key,
        transport=httpx.MockTransport(handler),  # type: ignore[arg-type]
        sleep=sleep,  # type: ignore[arg-type]
    )


class _ChunkedBody(httpx.SyncByteStream):
    def __init__(self, chunks: Iterable[bytes]) -> None:
        self.chunks = chunks
        self.pulled = 0
        self.closed = False

    def __iter__(self) -> Iterator[bytes]:
        for chunk in self.chunks:
            self.pulled += 1
            yield chunk

    def close(self) -> None:
        self.closed = True


def test_stream_lines_429_declared_not_retryable_is_never_replayed() -> None:
    """The streamed path honors the SAME authoritative flag as the buffered one."""
    calls = {"n": 0}
    slept: list[int] = []
    envelope = err(429, "RATE_LIMITED", "quota exhausted", retryable=False)
    body = _ChunkedBody([envelope.content[:16], envelope.content[16:]])

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return httpx.Response(429, stream=body, headers={"retry-after": "2"})

    client = _raw_client(handler, lambda ms: slept.append(ms))
    with pytest.raises(RateLimitError) as excinfo:
        list(client.stream_lines("GET", "/v1/history/replay"))
    assert calls["n"] == 1  # the server said a replay cannot succeed — none was issued
    assert slept == []  # and the caller never sat out Retry-After for it
    assert excinfo.value.code == "RATE_LIMITED"
    assert excinfo.value.message == "quota exhausted"
    assert excinfo.value.retryable is False
    assert excinfo.value.retry_after_ms == 2000
    assert body.closed


def test_stream_lines_429_declared_retryable_still_retries_once() -> None:
    # Control: a declared-retryable 429 keeps today's single retry AND yields the body.
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            return err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "0"})
        return httpx.Response(200, text='{"a": 1}\n{"b": 2}\n')

    client = _raw_client(handler, lambda ms: None)
    assert list(client.stream_lines("GET", "/v1/history/replay")) == ['{"a": 1}', '{"b": 2}']
    assert calls["n"] == 2  # one retry


@pytest.mark.parametrize(
    ("status", "code", "error_type", "padding"),
    [
        (400, "VALIDATION_ERROR", ValidationError, 0),
        (502, "UPSTREAM_FAILURE", ServerError, 0),
        (502, "UPSTREAM_FAILURE", ServerError, 64 * 1024),
    ],
)
def test_stream_lines_preserves_json_error_details(
    status: int, code: str, error_type: type[PredictefyError], padding: int
) -> None:
    envelope = err(status, code, "replay failed", retryable=False).content.ljust(padding)
    body = _ChunkedBody([envelope[:16], envelope[16:]])
    client = _raw_client(lambda request: httpx.Response(status, stream=body), lambda ms: None)

    with pytest.raises(error_type) as excinfo:
        list(client.stream_lines("GET", "/v1/history/replay"))

    assert excinfo.value.status == status
    assert excinfo.value.code == code
    assert excinfo.value.message == "replay failed"
    assert excinfo.value.retryable is False
    assert body.closed


def test_stream_lines_retries_oversized_429_after_closing_body() -> None:
    chunk_size = 8 * 1024
    envelope = err(429, "RATE_LIMITED", retryable=False).content
    # The first 64 KiB form valid JSON. An oversized body must still trigger status fallback.
    body = _ChunkedBody(chain([envelope.ljust(chunk_size)], repeat(b" " * chunk_size, 127)))
    calls = 0
    slept: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx.Response(429, stream=body, headers={"retry-after": "2"})
        return httpx.Response(200, text='{"a": 1}\n')

    def sleep(ms: int) -> None:
        assert body.closed
        slept.append(ms)

    client = _raw_client(handler, sleep)
    assert list(client.stream_lines("GET", "/v1/history/replay")) == ['{"a": 1}']
    assert calls == 2
    assert slept == [2000]
    assert body.pulled == 9  # Eight chunks fill the cap and the ninth proves overflow.


def test_stream_lines_stops_reading_oversized_502() -> None:
    body = _ChunkedBody(repeat(b"\xff" * (8 * 1024), 128))
    client = _raw_client(lambda request: httpx.Response(502, stream=body), lambda ms: None)

    with pytest.raises(ServerError) as excinfo:
        list(client.stream_lines("GET", "/v1/history/replay"))

    assert excinfo.value.status == 502
    assert excinfo.value.code == "HTTP_502"
    assert excinfo.value.message == "HTTP 502"
    assert excinfo.value.retryable is True
    assert body.pulled == 9
    assert body.closed


def test_stream_lines_transport_failure_traceback_never_carries_the_key() -> None:
    # Same wrapper, same rule, on the streamed transport.
    key = "pk_secret"

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(f"dial failed for {key}", request=request)

    client = _raw_client(handler, lambda ms: None, key)
    with pytest.raises(NetworkError) as excinfo:
        list(client.stream_lines("GET", "/v1/history/replay"))
    exc = excinfo.value
    assert "[redacted]" in exc.message
    assert exc.__cause__ is None  # the raw driver error is NOT chained onto the wrapper
    rendered = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
    assert key not in rendered


def test_a_stopped_caller_parses_the_429_body_only_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """The retry pre-check already parsed this body — the fall-through must not redo it."""
    parses = {"n": 0}
    real = http_mod._json_object

    def counting(content: bytes | bytearray) -> object:
        parses["n"] += 1
        return real(content)

    monkeypatch.setattr(http_mod, "_json_object", counting)

    def handler(request: httpx.Request) -> httpx.Response:
        return err(429, "RATE_LIMITED", retryable=True, headers={"retry-after": "30"})

    client = _raw_client(handler, lambda ms: None)
    with pytest.raises(RateLimitError):  # stopped callers get the rate limit, not a replay
        client.request("GET", "/v1/markets", should_stop=lambda: True)
    assert parses["n"] == 1


# ---------------------------------------------------------------------------
# parse_retry_after hardening and explicit redirect policy
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("header", ["inf", "-inf", "nan", "-5", "-0.1", "1e999"])
def test_retry_after_non_finite_or_negative_seconds_fall_back(header: str) -> None:
    assert http_mod.parse_retry_after(header) == http_mod.DEFAULT_RETRY_AFTER_MS


@pytest.mark.parametrize("header", ["0", "2", "1.5"])
def test_retry_after_valid_seconds_still_parse(header: str) -> None:
    assert http_mod.parse_retry_after(header) == int(float(header) * 1000)


@pytest.mark.parametrize(
    "header",
    [
        "Mon, 01 Jan 0001 00:00:00 -0000",
        "Mon, 01 Jan 0001 00:00:00 GMT",
        "Fri, 31 Dec 9999 23:59:59 -0000",
        "Fri, 31 Dec 9999 23:59:59 GMT",
        "Fri, 31 Dec 9999 23:59:59 +1400",
    ],
)
def test_retry_after_extreme_dates_never_raise(header: str) -> None:
    delay = http_mod.parse_retry_after(header)
    assert 0 <= delay <= http_mod.MAX_RETRY_AFTER_MS


def test_retry_after_far_future_date_clamps_and_far_past_is_zero() -> None:
    assert http_mod.parse_retry_after("Fri, 31 Dec 9999 23:59:59 GMT") == http_mod.MAX_RETRY_AFTER_MS
    assert http_mod.parse_retry_after("Mon, 01 Jan 0001 00:00:00 GMT") == 0


def test_retry_after_naive_http_date_is_read_as_utc(monkeypatch) -> None:
    import time as time_mod
    from datetime import datetime, timedelta, timezone

    # "-0000" yields a naive datetime. Under a non-UTC local zone it must still mean UTC.
    monkeypatch.setenv("TZ", "Asia/Tokyo")
    time_mod.tzset()
    try:
        target = datetime.now(timezone.utc) + timedelta(seconds=20)
        header = target.strftime("%a, %d %b %Y %H:%M:%S -0000")
        delay = http_mod.parse_retry_after(header)
    finally:
        monkeypatch.undo()
        time_mod.tzset()
    assert 15_000 <= delay <= 20_000, delay


def test_http_client_passes_follow_redirects_false(monkeypatch) -> None:
    seen: dict = {}
    real_client = httpx.Client

    def spy(*args, **kwargs):
        seen.update(kwargs)
        return real_client(*args, **kwargs)

    monkeypatch.setattr(http_mod.httpx, "Client", spy)
    HttpClient(base_url="https://api.test", api_key="k", transport=httpx.MockTransport(lambda r: ok([])))
    assert seen.get("follow_redirects") is False


# Parity with the TypeScript SDK: "nan"/"inf" on the wire can silently drop a caller's bound.
@pytest.mark.parametrize(
    "value",
    [
        float("nan"),
        float("inf"),
        float("-inf"),
        [1.0, float("nan")],
        (float("inf"),),
        Decimal("NaN"),
        Decimal("Infinity"),
        Decimal("-Infinity"),
        Decimal("sNaN"),
        [Decimal("1"), Decimal("NaN")],
        (Decimal("sNaN"),),
    ],
)
@pytest.mark.parametrize("streamed", [False, True])
def test_non_finite_query_values_fail_before_any_request(value: object, streamed: bool) -> None:
    sent: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return ok([])

    http = HttpClient(base_url="https://api.test", transport=httpx.MockTransport(handler))
    with pytest.raises(ValidationError) as raised:
        if streamed:
            list(http.stream_lines("GET", "/x", query={"minPrice": value}))
        else:
            http.request("GET", "/x", query={"minPrice": value})
    assert raised.value.code == "INVALID_QUERY_PARAM" and "minPrice" in raised.value.message
    assert sent == []


# ---------------------------------------------------------------------------
# SDK-01: API keys with trailing/embedded control chars or whitespace
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "suffix",
    ["\n", "\r\n", "\r", "\t", "\x00", " "],
    ids=["lf", "crlf", "cr", "tab", "nul", "space"],
)
def test_api_key_with_control_chars_or_whitespace_is_rejected_without_leaking_key(
    suffix: str,
) -> None:
    from predictefy import AsyncPredictefyClient, AsyncPredictefyStream, Predictefy, PredictefyStreamError
    from predictefy.async_client import AsyncHttpClient
    from predictefy.direct.drop_copy import AsyncDropCopyBatcher, DropCopyBatcher
    from predictefy.volume_reporter import SdkVolumeReporter

    core = "_".join(["pk", "live", "sdk01_secret_token_987654"])
    poisoned_variants = [f"{core}{suffix}", f"{suffix}{core}", f"{core[:10]}{suffix}{core[10:]}"]

    for poisoned in poisoned_variants:
        for factory in (
            lambda k=poisoned: HttpClient(base_url="https://api.test", api_key=k),
            lambda k=poisoned: AsyncHttpClient(base_url="https://api.test", api_key=k),
            lambda k=poisoned: Predictefy(api_key=k, base_url="https://api.test"),
            lambda k=poisoned: AsyncPredictefyClient(api_key=k, base_url="https://api.test"),
            lambda k=poisoned: DropCopyBatcher(base_url="https://api.test", api_key=k),
            lambda k=poisoned: AsyncDropCopyBatcher(base_url="https://api.test", api_key=k),
        ):
            with pytest.raises(ValidationError) as excinfo:
                factory()
            exc = excinfo.value
            assert exc.code == "INVALID_API_KEY"
            rendered = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
            for surface in (str(exc), repr(exc), str(vars(exc)), rendered):
                assert core not in surface
                assert poisoned not in surface

        with pytest.raises(PredictefyStreamError) as stream_exc:
            AsyncPredictefyStream(api_key=poisoned)
        assert stream_exc.value.code == "INVALID_API_KEY"
        for surface in (str(stream_exc.value), repr(stream_exc.value)):
            assert core not in surface
            assert poisoned not in surface

        # Best-effort volume reporter never raises, and disables reporting on poisoned keys.
        reporter = SdkVolumeReporter(api_key=poisoned, base_url="https://api.test")
        assert reporter._enabled is False
        assert core not in repr(reporter) and core not in repr(vars(reporter))


def test_client_repr_and_vars_never_expose_api_key() -> None:
    from predictefy import AsyncPredictefyClient, Predictefy
    from predictefy.direct.drop_copy import AsyncDropCopyBatcher, DropCopyBatcher

    secret = "_".join(["pk", "live", "never_show_in_repr_555"])
    transport = httpx.MockTransport(lambda _req: ok([]))
    client = Predictefy(api_key=secret, base_url="https://api.test", transport=transport)
    async_client = AsyncPredictefyClient(api_key=secret, base_url="https://api.test")
    batcher = DropCopyBatcher(base_url="https://api.test", api_key=secret)
    async_batcher = AsyncDropCopyBatcher(base_url="https://api.test", api_key=secret)
    try:
        for obj in (
            client,
            client._http,
            client.volume_reporter,
            async_client,
            async_client._http,
            batcher,
            async_batcher,
        ):
            assert secret not in repr(obj)
            assert secret not in str(obj)
            assert secret not in repr(vars(obj))
    finally:
        client.close()
        batcher.close()


def test_repr_never_exposes_url_credentials_query_or_fragment() -> None:
    import asyncio
    from predictefy import AsyncPredictefyClient, AsyncPredictefyStream, Predictefy
    from predictefy.async_client import AsyncHttpClient
    from predictefy.direct.drop_copy import AsyncDropCopyBatcher, DropCopyBatcher
    from predictefy.volume_reporter import SdkVolumeReporter

    secret_user = "proxy_user_991"
    secret_pass = "proxy_pass_882"
    secret_query = "query_tok_773"
    secret_frag = "frag_sec_664"
    secret_key = "_".join(["pk", "live", "repr_url_key_555"])

    cred_http_url = (
        f"https://{secret_user}:{secret_pass}@proxy.example:8443/v1"
        f"?token={secret_query}#{secret_frag}"
    )
    cred_ws_url = (
        f"wss://{secret_user}:{secret_pass}@stream.example:8443/v1/stream"
        f"?token={secret_query}#{secret_frag}"
    )

    transport = httpx.MockTransport(lambda _req: ok([]))
    http_client = HttpClient(base_url=cred_http_url, api_key=secret_key, transport=transport)
    async_http = AsyncHttpClient(base_url=cred_http_url, api_key=secret_key)
    client = Predictefy(api_key=secret_key, base_url=cred_http_url, transport=transport)
    async_client = AsyncPredictefyClient(api_key=secret_key, base_url=cred_http_url)
    batcher = DropCopyBatcher(base_url=cred_http_url, api_key=secret_key)
    async_batcher = AsyncDropCopyBatcher(base_url=cred_http_url, api_key=secret_key)
    transport_only_batcher = DropCopyBatcher(
        transport=lambda *_args: {"accepted": 0, "duplicates": 0, "rejected": 0},
        api_key=secret_key,
    )
    stream = AsyncPredictefyStream(api_key=secret_key, stream_url=cred_ws_url)
    reporter = SdkVolumeReporter(api_key=secret_key, base_url=cred_http_url)

    try:
        for obj in (
            http_client,
            async_http,
            client,
            async_client,
            batcher,
            async_batcher,
            stream,
            reporter,
        ):
            rendered_repr = repr(obj)
            rendered_fmt = "%r" % (obj,)
            for surface in (rendered_repr, rendered_fmt, str(obj)):
                for leaked in (
                    secret_user,
                    secret_pass,
                    secret_query,
                    secret_frag,
                    secret_key,
                ):
                    assert leaked not in surface, f"{leaked!r} leaked in {surface!r}"

        assert "https://***@proxy.example:8443/v1" in repr(http_client)
        assert "https://***@proxy.example:8443/v1" in repr(async_http)
        assert "https://***@proxy.example:8443/v1" in repr(client)
        assert "https://***@proxy.example:8443/v1" in repr(async_client)
        assert "https://***@proxy.example:8443/v1" in repr(batcher)
        assert "https://***@proxy.example:8443/v1" in repr(async_batcher)
        assert "wss://***@stream.example:8443/v1/stream" in repr(stream)
        assert "base_url=None" in repr(transport_only_batcher)
    finally:
        http_client.close()
        client.close()
        batcher.close()
        transport_only_batcher.close()
        reporter.stop()
        asyncio.run(async_http.close())
        asyncio.run(async_client.close())
        asyncio.run(async_batcher.close())
        asyncio.run(stream.close())
