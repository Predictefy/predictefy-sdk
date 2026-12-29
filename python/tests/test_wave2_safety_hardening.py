"""Wave 2 Python SDK reliability & security regression tests.

Covers HTTP timeout validation, bounded response reads, non-idempotent write failure
semantics, secret/URL-userinfo/header redaction, WebSocket cleanup & config checks,
and direct venue input validation. Does not touch direct/session.py.
"""

from __future__ import annotations

import asyncio
import base64
import json
import traceback
from dataclasses import replace
from itertools import repeat
from types import SimpleNamespace
from typing import Any, AsyncIterator, Iterable, Iterator

import httpx
import pytest

from helpers import err, make_client, ok
from predictefy import (
    AsyncPredictefyClient,
    AsyncPredictefyStream,
    NetworkError,
    Predictefy,
    PredictefyStreamError,
    RateLimitError,
    ServerError,
    StreamTransportClosed,
    ValidationError,
)
from predictefy import _http as http_mod
from predictefy import client as client_mod
from predictefy._http import HttpClient
from predictefy.async_client import AsyncHttpClient
from predictefy.direct import (
    ActiveLease,
    DirectOrder,
    GeminiDirectAdapter,
    HyperliquidDirectAdapter,
    KalshiDirectAdapter,
    LimitlessDirectAdapter,
    MarketExecutionSpecPayload,
    OpinionDirectAdapter,
    PolymarketDirectAdapter,
    PolymarketUsDirectAdapter,
    PredictfunDirectAdapter,
    SxbetDirectAdapter,
    VenueResponse,
)
from predictefy.direct import drop_copy as drop_copy_mod
from predictefy.direct.ctf_venues import CtfDirectSigner
from predictefy.direct.drop_copy import AsyncDropCopyBatcher, DropCopyBatcher
from predictefy.direct.wal import WalState

EXEC_URL = "https://exec.test"
NOW_MS = 1_800_000_000_000
KEY_HEX = "0x" + "11" * 32
MAKER = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A"
EXCHANGE_ADDR = "0xE111180000d2663C0091e4f400237545B87B996B"
LEASE_1 = "11111111-1111-4111-8111-111111111111"


class _SyncChunkedStream(httpx.SyncByteStream):
    def __init__(self, chunks: Iterable[bytes]) -> None:
        self._chunks = chunks
        self.pulled = 0
        self.closed = False

    def __iter__(self) -> Iterator[bytes]:
        for chunk in self._chunks:
            self.pulled += 1
            yield chunk

    def close(self) -> None:
        self.closed = True


class _AsyncChunkedStream(httpx.AsyncByteStream):
    def __init__(self, chunks: Iterable[bytes]) -> None:
        self._chunks = chunks
        self.pulled = 0
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self._chunks:
            self.pulled += 1
            yield chunk

    async def aclose(self) -> None:
        self.closed = True


def _dc_event(client_order_id: str = "ord-1") -> dict[str, Any]:
    return {
        "venue": "polymarket",
        "accountRef": "acct-1",
        "marketId": "mkt-1",
        "outcomeId": "out-1",
        "clientOrderId": client_order_id,
        "venueOrderId": None,
        "eventId": f"ev-{client_order_id}",
        "orderStatus": "submitted",
        "settlementStatus": None,
        "filledSize": "0",
        "remainingSize": "10",
        "sourceTimestamp": NOW_MS,
        "receivedAt": NOW_MS,
        "sequence": 1,
        "rawStatus": "OPEN",
    }


# ---------------------------------------------------------------------------
# 1. HTTP timeout validation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_timeout",
    [None, 0, -1, -0.01, float("nan"), float("inf"), float("-inf"), True, False, "30", 10**20],
)
def test_http_clients_reject_invalid_timeouts(bad_timeout: Any) -> None:
    transport = httpx.MockTransport(lambda _r: ok([]))
    for factory in (
        lambda: HttpClient(base_url="https://api.test", transport=transport, timeout=bad_timeout),
        lambda: AsyncHttpClient(base_url="https://api.test", timeout=bad_timeout),
        lambda: Predictefy(base_url="https://api.test", transport=transport, timeout=bad_timeout),
        lambda: AsyncPredictefyClient(base_url="https://api.test", timeout=bad_timeout),
    ):
        with pytest.raises(ValidationError) as excinfo:
            factory()
        assert excinfo.value.code == "INVALID_TIMEOUT"

    for factory in (
        lambda: DropCopyBatcher(base_url="https://exec.test", timeout_s=bad_timeout),
        lambda: AsyncDropCopyBatcher(base_url="https://exec.test", timeout_s=bad_timeout),
    ):
        with pytest.raises(ValidationError) as excinfo:
            factory()
        assert excinfo.value.code == "INVALID_DROP_COPY_LIMIT"


# ---------------------------------------------------------------------------
# 2. Non-idempotent write timeout & transport failure safety
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda req: httpx.ReadTimeout("read timed out", request=req),
        lambda req: httpx.WriteTimeout("write timed out", request=req),
        lambda req: httpx.ConnectTimeout("connect timed out", request=req),
    ],
    ids=["read_timeout", "write_timeout", "connect_timeout"],
)
def test_post_order_write_timeout_is_non_retryable_with_reconciliation_guidance(
    exc_factory: Any,
) -> None:
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        raise exc_factory(request)

    client = make_client(handler, exec_base_url=EXEC_URL)
    with pytest.raises(NetworkError) as excinfo:
        client.exec.submit_order(
            "polymarket",
            {"executionId": "exec-1", "signature": "0xsig"},
            idempotency_key="idem-1",
        )
    assert calls == 1
    assert excinfo.value.code == "REQUEST_TIMEOUT"
    assert excinfo.value.retryable is False
    assert "check its state before retrying" in excinfo.value.message
    assert excinfo.value.__cause__ is None


@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda req: httpx.ReadError("connection reset after write", request=req),
        lambda req: httpx.RemoteProtocolError("server disconnected", request=req),
    ],
    ids=["read_error", "protocol_error"],
)
def test_post_ambiguous_transport_error_is_non_retryable_with_guidance(exc_factory: Any) -> None:
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        raise exc_factory(request)

    client = make_client(handler, exec_base_url=EXEC_URL)
    with pytest.raises(NetworkError) as excinfo:
        client.place_paper_order(
            "polymarket", "m1", "o1", "buy", 0.5, 10, idempotency_key="paper-1"
        )
    assert calls == 1
    assert excinfo.value.code == "NETWORK_ERROR"
    assert excinfo.value.retryable is False
    assert "check its state before retrying" in excinfo.value.message


def test_get_timeout_stays_retryable_without_write_warning() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("read timed out", request=request)

    client = make_client(handler)
    with pytest.raises(NetworkError) as excinfo:
        client.polymarket.fetch_markets()
    assert excinfo.value.code == "REQUEST_TIMEOUT"
    assert excinfo.value.retryable is True
    assert "check its state before retrying" not in excinfo.value.message


def test_async_post_timeout_is_non_retryable_with_guidance() -> None:
    async def scenario() -> None:
        calls = 0

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal calls
            calls += 1
            raise httpx.ReadTimeout("async read timed out", request=request)

        async with AsyncPredictefyClient(
            api_key="pk_live_async_test",
            base_url="https://api.test",
            transport=httpx.MockTransport(handler),
        ) as client:
            with pytest.raises(NetworkError) as excinfo:
                await client.agents.halt_run("run-1", idempotency_key="halt-1", confirm=True)
        assert calls == 1
        assert excinfo.value.code == "REQUEST_TIMEOUT"
        assert excinfo.value.retryable is False
        assert "check its state before retrying" in excinfo.value.message

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# 3. Bounded HTTP response reads & stream_lines path + line caps
# ---------------------------------------------------------------------------


def test_sync_http_caps_oversized_2xx_and_closes_stream(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(http_mod, "_MAX_RESPONSE_BYTES", 1024)
    body = _SyncChunkedStream(repeat(b"a" * 256, 64))
    http = HttpClient(
        base_url="https://api.test",
        transport=httpx.MockTransport(lambda _r: httpx.Response(200, stream=body)),
    )
    with pytest.raises(NetworkError) as excinfo:
        http.request("GET", "/v1/markets")
    assert excinfo.value.code == "RESPONSE_TOO_LARGE"
    assert excinfo.value.status == 200
    assert excinfo.value.retryable is False
    assert body.closed is True
    assert body.pulled == 5  # 4 chunks reach 1024 B, 5th detects overflow


def test_sync_http_caps_oversized_error_response_and_falls_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(http_mod, "_ERROR_BODY_BYTES", 512)
    body = _SyncChunkedStream(repeat(b"x" * 256, 64))
    http = HttpClient(
        base_url="https://api.test",
        transport=httpx.MockTransport(lambda _r: httpx.Response(502, stream=body)),
    )
    with pytest.raises(ServerError) as excinfo:
        http.request("GET", "/v1/markets")
    assert excinfo.value.status == 502
    assert excinfo.value.code == "HTTP_502"
    assert body.closed is True
    assert body.pulled == 3  # 2 chunks reach 512 B, 3rd detects overflow


def test_async_http_caps_oversized_2xx_and_closes_stream(monkeypatch: pytest.MonkeyPatch) -> None:
    from predictefy import async_client as async_mod

    monkeypatch.setattr(async_mod, "_MAX_RESPONSE_BYTES", 1024)
    body = _AsyncChunkedStream(repeat(b"a" * 256, 64))

    async def scenario() -> None:
        http = AsyncHttpClient(
            base_url="https://api.test",
            transport=httpx.MockTransport(lambda _r: httpx.Response(200, stream=body)),
        )
        try:
            with pytest.raises(NetworkError) as excinfo:
                await http.request("GET", "/v1/agents/schema")
            assert excinfo.value.code == "RESPONSE_TOO_LARGE"
            assert excinfo.value.retryable is False
        finally:
            await http.close()

    asyncio.run(scenario())
    assert body.closed is True
    assert body.pulled == 5


def test_pm_scanner_caps_oversized_2xx_response(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(client_mod, "_MAX_RESPONSE_BYTES", 1024)
    body = _SyncChunkedStream(repeat(b"a" * 256, 64))
    client = make_client(lambda _r: httpx.Response(200, stream=body))
    with pytest.raises(NetworkError) as excinfo:
        client.fetch_pm_scanner_arbitrage()
    assert excinfo.value.code == "RESPONSE_TOO_LARGE"
    assert body.closed is True
    assert body.pulled == 5


@pytest.mark.parametrize("bad_path", ["", "/v1/../secret", "/v1/./x", "/v1/ a", "v1/no-leading"])
def test_stream_lines_rejects_unsafe_paths_before_request(bad_path: str) -> None:
    sent: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        sent.append(str(req.url))
        return httpx.Response(200, text="")

    http = HttpClient(base_url="https://api.test", transport=httpx.MockTransport(handler))
    with pytest.raises(ValidationError) as excinfo:
        list(http.stream_lines("GET", bad_path))
    assert excinfo.value.code == "INVALID_PATH_SEGMENT"
    assert sent == []


def test_stream_lines_caps_single_oversized_line(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(http_mod, "_MAX_STREAM_LINE_BYTES", 512)
    body = _SyncChunkedStream(repeat(b"a" * 256, 64))
    http = HttpClient(
        base_url="https://api.test",
        transport=httpx.MockTransport(lambda _r: httpx.Response(200, stream=body)),
    )
    with pytest.raises(NetworkError) as excinfo:
        list(http.stream_lines("GET", "/v1/history/replay"))
    assert excinfo.value.code == "RESPONSE_TOO_LARGE"
    assert body.closed is True
    assert body.pulled == 3


def test_drop_copy_batchers_cap_oversized_responses_and_disable_redirects(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(drop_copy_mod, "DROP_COPY_MAX_RESPONSE_BYTES", 512)
    sync_body = _SyncChunkedStream(repeat(b"z" * 256, 64))
    rejected: list[int] = []
    batcher = DropCopyBatcher(
        base_url="https://exec.test",
        lease_id=LEASE_1,
        max_retries=0,
        on_reject=lambda _ev, status: rejected.append(status),
    )
    batcher._client = httpx.Client(
        transport=httpx.MockTransport(lambda _r: httpx.Response(200, stream=sync_body)),
        follow_redirects=False,
    )
    batcher.enqueue(_dc_event("dc-1"))
    batcher.close()
    assert sync_body.closed is True
    assert sync_body.pulled == 3
    assert rejected == [200]
    assert batcher.stats().rejected == 1

    # Verify lazily constructed httpx clients explicitly disable redirects.
    seen_sync: dict[str, Any] = {}
    seen_async: dict[str, Any] = {}
    real_client = httpx.Client
    real_async_client = httpx.AsyncClient

    def spy_client(*args: Any, **kwargs: Any) -> httpx.Client:
        seen_sync.update(kwargs)
        kwargs["transport"] = httpx.MockTransport(
            lambda _r: httpx.Response(
                200,
                json={"success": True, "data": {"accepted": 1, "duplicates": 0, "rejected": 0, "serverTimeMs": NOW_MS}},
            )
        )
        return real_client(*args, **kwargs)

    def spy_async_client(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        seen_async.update(kwargs)
        kwargs["transport"] = httpx.MockTransport(
            lambda _r: httpx.Response(
                200,
                json={"success": True, "data": {"accepted": 1, "duplicates": 0, "rejected": 0, "serverTimeMs": NOW_MS}},
            )
        )
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "Client", spy_client)
    monkeypatch.setattr(httpx, "AsyncClient", spy_async_client)

    b_sync = DropCopyBatcher(base_url="https://exec.test", lease_id=LEASE_1, timeout_s=7.5)
    b_sync.enqueue(_dc_event("dc-2"))
    b_sync.close()
    assert seen_sync.get("follow_redirects") is False
    assert seen_sync.get("timeout") == 7.5

    async def async_scenario() -> None:
        b_async = AsyncDropCopyBatcher(base_url="https://exec.test", lease_id=LEASE_1, timeout_s=6.5)
        b_async.enqueue(_dc_event("dc-3"))
        await b_async.close()

        async_body = _AsyncChunkedStream(repeat(b"z" * 256, 64))
        a_rejected: list[int] = []
        b_cap = AsyncDropCopyBatcher(
            base_url="https://exec.test",
            lease_id=LEASE_1,
            max_retries=0,
            on_reject=lambda _ev, status: a_rejected.append(status),
        )
        b_cap._client = real_async_client(
            transport=httpx.MockTransport(lambda _r: httpx.Response(200, stream=async_body)),
            follow_redirects=False,
        )
        b_cap.enqueue(_dc_event("dc-4"))
        await b_cap.close()
        assert async_body.closed is True
        assert async_body.pulled == 3
        assert a_rejected == [200]

    asyncio.run(async_scenario())
    assert seen_async.get("follow_redirects") is False
    assert seen_async.get("timeout") == 6.5


# ---------------------------------------------------------------------------
# 4. Secret, URL userinfo, Bearer token, and signer exception redaction
# ---------------------------------------------------------------------------


def test_http_transport_error_redacts_url_userinfo_query_bearer_and_headers() -> None:
    proxy_user = "proxy_user_secret_11"
    proxy_pass = "proxy_pass_secret_22"
    query_tok = "query_tok_secret_33"
    api_key = "pk_live_secret_44"
    extra_sig = "sig_secret_55"
    extra_bearer = "bearer_secret_66"
    cred_url = f"https://{proxy_user}:{proxy_pass}@proxy.test/v1?token={query_tok}"

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(
            f"failed {cred_url} key={api_key} Bearer {extra_bearer} sig={extra_sig}",
            request=request,
        )

    http = HttpClient(base_url=cred_url, api_key=api_key, transport=httpx.MockTransport(handler))
    try:
        assert proxy_pass not in repr(vars(http))
        assert proxy_user not in repr(vars(http))
        with pytest.raises(NetworkError) as excinfo:
            http.request(
                "GET",
                "/v1/markets",
                headers={"Authorization": f"Bearer {extra_bearer}", "POLY_SIGNATURE": extra_sig},
            )
        rendered = "".join(
            traceback.format_exception(type(excinfo.value), excinfo.value, excinfo.value.__traceback__)
        )
        for leaked in (proxy_user, proxy_pass, query_tok, api_key, extra_sig, extra_bearer):
            assert leaked not in excinfo.value.message
            assert leaked not in rendered
    finally:
        http.close()


def test_ctf_signer_and_predictfun_and_limitless_scrub_secret_exception_chains(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    secret_hex = KEY_HEX[2:]

    class LeakyNative:
        address = MAKER

        def sign_order(self, _order: Any, _domain: Any) -> Any:
            raise RuntimeError(f"native boom key={secret_hex}")

    order = {
        "salt": "1",
        "maker": MAKER,
        "signer": MAKER,
        "taker": "0x" + "00" * 20,
        "tokenId": "1",
        "makerAmount": "5",
        "takerAmount": "10",
        "expiration": "0",
        "nonce": "0",
        "feeRateBps": "0",
        "side": 0,
        "signatureType": 0,
    }
    domain = {
        "name": "Limitless CTF Exchange",
        "version": "1",
        "chainId": 8453,
        "verifyingContract": EXCHANGE_ADDR,
    }
    with CtfDirectSigner(KEY_HEX, native_signer=LeakyNative()) as signer:
        with pytest.raises(ValueError, match="CTF order signing failed") as excinfo:
            signer.sign_order(order, domain)
        rendered = "".join(
            traceback.format_exception(type(excinfo.value), excinfo.value, excinfo.value.__traceback__)
        )
        assert secret_hex not in rendered
        assert excinfo.value.__cause__ is None

    # Invalid base64 api_secret on LimitlessDirectAdapter must raise clean ValueError.
    with pytest.raises(ValueError, match="Invalid Limitless credentials"):
        LimitlessDirectAdapter(
            private_key_hex=KEY_HEX,
            verifying_contract=EXCHANGE_ADDR,
            api_key="lmts-k",
            api_secret="a",  # invalid base64 length
            owner_id=42,
            native_signer=False,
        )

    # PredictfunDirectAdapter._read must never leak api_key or Bearer auth_token on transport failure.
    pf_key = "pf_secret_api_key_999"
    pf_jwt = "pf_secret_bearer_jwt_888"

    class LeakyTransport:
        def send(self, _origin: str, request: Any) -> VenueResponse:
            raise RuntimeError(f"transport failed headers={dict(request.headers)}")

        def close(self) -> None:
            pass

    lease = ActiveLease(LEASE_1, 1, "predictfun", "acct", NOW_MS + 60_000, 1000.0)
    with PredictfunDirectAdapter(
        private_key_hex=KEY_HEX,
        api_key=pf_key,
        auth_token=pf_jwt,
        market_transport=LeakyTransport(),
        lease=lease,
        wal=SimpleNamespace(snapshot=WalState),  # type: ignore[arg-type]
        native_signer=False,
        now_ms=lambda: NOW_MS,
    ) as pf:
        with pytest.raises(ValueError, match="Predict.fun market request failed") as excinfo:
            pf.read_market("5573184")
        rendered = "".join(
            traceback.format_exception(type(excinfo.value), excinfo.value, excinfo.value.__traceback__)
        )
        assert pf_key not in rendered
        assert pf_jwt not in rendered
        assert excinfo.value.__cause__ is None


# ---------------------------------------------------------------------------
# 5. WebSocket stream redaction, cleanup, inflight hygiene & config validation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "kwargs",
    [
        {"auth_timeout": 0},
        {"auth_timeout": float("nan")},
        {"auth_timeout": float("inf")},
        {"auth_timeout": True},
        {"subscribe_timeout": -1},
        {"watchdog_interval_s": 0},
        {"backoff_base": float("nan")},
        {"backoff_max": float("inf")},
        {"ping_interval": 0},
        {"ping_timeout": -2},
        {"arbitrage_silence_s": 0},
        {"arbitrage_stale_s": float("nan")},
    ],
)
def test_stream_rejects_invalid_numeric_config(kwargs: dict[str, Any]) -> None:
    with pytest.raises(PredictefyStreamError) as excinfo:
        AsyncPredictefyStream("pk_live_valid", **kwargs)
    assert excinfo.value.code == "INVALID_STREAM_CONFIG"


@pytest.mark.parametrize(
    "bad_url",
    [
        "wss://stream.predictefy.com/v1\r\n",
        "wss://stream.predictefy.com:0/v1/stream",
        "wss://stream.predictefy.com:notaport/v1/stream",
    ],
)
def test_stream_rejects_control_chars_and_invalid_ports_in_url(bad_url: str) -> None:
    with pytest.raises(PredictefyStreamError) as excinfo:
        AsyncPredictefyStream("pk_live_valid", stream_url=bad_url)
    assert excinfo.value.code == "INVALID_STREAM_URL"


def test_stream_redacts_api_key_in_error_events_and_cleans_up_tasks_on_fatal_close() -> None:
    secret_key = "pk_live_ws_secret_777"

    async def scenario() -> None:
        errors: list[Any] = []
        close_gate = asyncio.Event()
        close_entered = asyncio.Event()

        class FakeConn:
            def __init__(self) -> None:
                self.inbox: asyncio.Queue[Any] = asyncio.Queue()

            async def send(self, data: str) -> None:
                msg = json.loads(data)
                if msg["op"] == "auth":
                    self.inbox.put_nowait(
                        json.dumps(
                            {
                                "type": "error",
                                "code": f"BAD_{secret_key}",
                                "message": f"invalid key {secret_key}",
                            }
                        )
                    )
                    self.inbox.put_nowait(StreamTransportClosed(4001))

            async def recv(self) -> str:
                item = await self.inbox.get()
                if isinstance(item, StreamTransportClosed):
                    raise item
                return item

            async def close(self, code: int = 1000, reason: str = "") -> None:
                close_entered.set()
                await close_gate.wait()

        async def connect(_url: str) -> FakeConn:
            return FakeConn()

        close_gate.set()
        stream = AsyncPredictefyStream(
            secret_key, ws_connect=connect, on_error=errors.append, auth_timeout=1.0
        )
        # Seed a sleeping background task to verify fatal _run exit cancels it.
        leaked_cancelled = False

        async def sleeper() -> None:
            nonlocal leaked_cancelled
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                leaked_cancelled = True
                raise

        stream._spawn(sleeper())
        with pytest.raises(PredictefyStreamError) as excinfo:
            await stream.connect()
        assert secret_key not in excinfo.value.code
        assert secret_key not in excinfo.value.message
        assert excinfo.value.code == "STREAM_ERROR"
        assert "[redacted]" in excinfo.value.message
        assert len(errors) == 1
        assert secret_key not in errors[0].code
        assert secret_key not in errors[0].message
        assert stream._runner is not None
        await asyncio.wait_for(stream._runner, timeout=2.0)
        assert leaked_cancelled is True
        assert len(stream._consumers) == 0

    asyncio.run(scenario())


def test_stream_concurrent_close_waits_for_transport_shutdown_and_clears_inflight() -> None:
    async def scenario() -> None:
        release_close = asyncio.Event()
        close_done = False

        class SlowCloseConn:
            def __init__(self) -> None:
                self.inbox: asyncio.Queue[Any] = asyncio.Queue()

            async def send(self, data: str) -> None:
                msg = json.loads(data)
                if msg["op"] == "auth":
                    self.inbox.put_nowait(json.dumps({"type": "auth", "status": "ok"}))
                # Deliberately do not ack subscribe so M1 times out and detaches.

            async def recv(self) -> str:
                item = await self.inbox.get()
                if isinstance(item, StreamTransportClosed):
                    raise item
                return item

            async def close(self, code: int = 1000, reason: str = "") -> None:
                nonlocal close_done
                await release_close.wait()
                close_done = True
                self.inbox.put_nowait(StreamTransportClosed(code))

        conn = SlowCloseConn()
        stream = AsyncPredictefyStream(
            "pk_live_close_test",
            ws_connect=lambda _u: asyncio.sleep(0, result=conn),
            subscribe_timeout=0.02,
            auth_timeout=1.0,
        )
        await stream.connect()
        # Subscribe timeout detaches from _subs but keeps the detached slot in _inflight until
        # the server replies or close()/reconnect clears _inflight.
        with pytest.raises(PredictefyStreamError) as excinfo:
            async with stream.watch_order_book("polymarket", "M1"):
                pass
        assert excinfo.value.code == "SUBSCRIBE_TIMEOUT"
        assert len(stream._inflight) == 1
        assert not stream._live(stream._inflight[0])

        # Concurrent close() calls must both wait until transport.close() actually finishes.
        c1 = asyncio.create_task(stream.close())
        c2 = asyncio.create_task(stream.close())
        await asyncio.sleep(0.01)
        assert not c1.done() and not c2.done()
        release_close.set()
        await asyncio.gather(c1, c2)
        assert close_done is True
        assert len(stream._inflight) == 0

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# 6. Direct venue input validation (min_order_size & NaN/Inf/negative bounds)
# ---------------------------------------------------------------------------


def test_direct_adapters_enforce_min_order_size_and_reject_non_finite_or_negative_orders() -> None:
    class FakeKalshiSigner:
        def sign_request(self, key_id: str, ts: int, method: str, path: str) -> dict[str, str]:
            return {
                "KALSHI-ACCESS-KEY": key_id,
                "KALSHI-ACCESS-TIMESTAMP": str(ts),
                "KALSHI-ACCESS-SIGNATURE": base64.b64encode(bytes(256)).decode(),
            }

        def close(self) -> None:
            pass

    class FakePmUsSigner:
        def sign_request(self, method: str, path: str, ts: int) -> dict[str, str]:
            return {
                "X-PM-Access-Key": "pmus-key",
                "X-PM-Timestamp": str(ts),
                "X-PM-Signature": base64.b64encode(bytes(64)).decode(),
            }

        def close(self) -> None:
            pass

    poly = PolymarketDirectAdapter(
        address=MAKER,
        private_key_hex=KEY_HEX,
        api_key="pk",
        api_secret="dGVzdA",
        api_passphrase="pp",
        native_signer=False,
        now_ms=lambda: NOW_MS,
    )
    kalshi = KalshiDirectAdapter(
        api_key_id="k-id",
        private_key_pem="unused-with-native",
        native_signer=FakeKalshiSigner(),
        now_ms=lambda: NOW_MS,
    )
    pm_us = PolymarketUsDirectAdapter(
        api_key_id="pmus-key",
        api_secret_key=base64.b64encode(bytes(32)).decode(),
        native_signer=FakePmUsSigner(),
        now_ms=lambda: NOW_MS,
    )
    gemini = GeminiDirectAdapter(
        api_key="g-key",
        api_secret="g-secret",
        native_signer=False,
        now_ms=lambda: NOW_MS,
    )
    limitless = LimitlessDirectAdapter(
        private_key_hex=KEY_HEX,
        verifying_contract=EXCHANGE_ADDR,
        api_key="l-key",
        api_secret="dGVzdA",
        owner_id=1,
        native_signer=False,
        now_ms=lambda: NOW_MS,
    )
    opinion = OpinionDirectAdapter(
        private_key_hex=KEY_HEX,
        verifying_contract=EXCHANGE_ADDR,
        api_key="o-key",
        native_signer=False,
        now_ms=lambda: NOW_MS,
    )
    predictfun = PredictfunDirectAdapter(
        private_key_hex=KEY_HEX,
        api_key="pf-key",
        auth_token="pf-jwt",
        native_signer=False,
        now_ms=lambda: NOW_MS,
    )
    hyperliquid = HyperliquidDirectAdapter(
        private_key_hex=KEY_HEX,
        native_signer=False,
        now_ms=lambda: NOW_MS,
    )
    sxbet = SxbetDirectAdapter(
        private_key_hex=KEY_HEX,
        api_key="sx-key",
        native_signer=False,
        now_ms=lambda: NOW_MS,
    )

    try:
        # 1) Polymarket & Kalshi enforce spec.min_order_size even outside DirectSession.
        poly_order = DirectOrder("o-poly", "mkt-1", "12345", "buy", 0.5, 2.0)
        poly_spec = MarketExecutionSpecPayload(
            1, "polymarket", "mkt-1", "12345", None, "0.01", "5", 0, False, 0, NOW_MS, NOW_MS + 60_000, 1
        )
        with pytest.raises(ValueError):
            poly.sign_order(poly_order, poly_spec, 1)

        kalshi_order = DirectOrder("o-kalshi", "KXTEST", "yes", "buy", 0.5, 2)
        kalshi_spec = MarketExecutionSpecPayload(
            1, "kalshi", "KXTEST", "yes", None, "0.01", "5", 0, False, 0, NOW_MS, NOW_MS + 60_000, 1
        )
        with pytest.raises(ValueError):
            kalshi.sign_order(kalshi_order, kalshi_spec, 1)

        # 2) Malformed spec.min_order_size fails closed across Polymarket, Kalshi, Polymarket US, Gemini.
        pm_us_order = DirectOrder("o-pmus", "mkt-slug", "yes", "buy", 0.5, 10)
        pm_us_spec = MarketExecutionSpecPayload(
            1, "polymarket_us", "mkt-slug", "yes", None, "0.01", "1", 0, False, 0, NOW_MS, NOW_MS + 60_000, 1
        )
        gem_order = DirectOrder("o-gem", "GEMI-TEST", "yes", "buy", 0.5, 10)
        gem_spec = MarketExecutionSpecPayload(
            1, "gemini", "GEMI-TEST", "yes", None, "0.01", "1", 0, False, 0, NOW_MS, NOW_MS + 60_000, 1
        )
        for bad_min in ("0", "-1", "NaN", "Infinity", "1/2", "1e99999", None):
            for adapter, ord_, sp in (
                (poly, replace(poly_order, size=10.0), poly_spec),
                (kalshi, replace(kalshi_order, size=10), kalshi_spec),
                (pm_us, pm_us_order, pm_us_spec),
                (gemini, gem_order, gem_spec),
            ):
                with pytest.raises(ValueError):
                    adapter.sign_order(ord_, replace(sp, min_order_size=bad_min), 1)  # type: ignore[arg-type]

        # 3) Adversarial NaN/Inf/negative/zero/bool prices and sizes rejected across all 9 direct adapters.
        cases: list[tuple[Any, DirectOrder, MarketExecutionSpecPayload]] = [
            (poly, replace(poly_order, size=10.0), replace(poly_spec, min_order_size="1")),
            (kalshi, replace(kalshi_order, size=10), replace(kalshi_spec, min_order_size="1")),
            (pm_us, pm_us_order, pm_us_spec),
            (gemini, gem_order, gem_spec),
            (
                limitless,
                DirectOrder("o-lim", "mkt-slug", "12345", "buy", 0.5, 10.0),
                MarketExecutionSpecPayload(
                    1, "limitless", "mkt-slug", "12345", None, "0.01", "1", 0, False, 0, NOW_MS, NOW_MS + 60_000, 1
                ),
            ),
            (
                opinion,
                DirectOrder("o-op", "813", "12345", "buy", 0.5, 10.0),
                MarketExecutionSpecPayload(
                    1, "opinion", "813", "12345", None, "0.01", "1", 0, False, 0, NOW_MS, NOW_MS + 60_000, 1
                ),
            ),
            (
                predictfun,
                DirectOrder("o-pf", "5573184", "12345", "buy", 0.5, 10.0),
                MarketExecutionSpecPayload(
                    1, "predictfun", "5573184", "12345", None, "0.01", "1", 200, False, 0, NOW_MS, NOW_MS + 60_000, 1
                ),
            ),
            (
                hyperliquid,
                DirectOrder("o-hl", "hl-mkt", "100000010", "buy", 0.5, 10.0),
                MarketExecutionSpecPayload(
                    1, "hyperliquid", "hl-mkt", "100000010", None, "0.01", "1", 0, False, 0, NOW_MS, NOW_MS + 60_000, 1
                ),
            ),
            (
                sxbet,
                DirectOrder("o-sx", "0x" + "aa" * 32, "0x" + "aa" * 32 + "#0", "buy", 0.5, 10.0),
                MarketExecutionSpecPayload(
                    1,
                    "sxbet",
                    "0x" + "aa" * 32,
                    "0x" + "aa" * 32 + "#0",
                    None,
                    "0.01",
                    "1",
                    0,
                    False,
                    0,
                    NOW_MS,
                    NOW_MS + 60_000,
                    1,
                ),
            ),
        ]
        bad_prices: tuple[Any, ...] = (float("nan"), float("inf"), float("-inf"), -0.5, 0.0, 1.5, True)
        bad_sizes: tuple[Any, ...] = (float("nan"), float("inf"), float("-inf"), -10.0, 0.0, True)
        for adapter, base_order, base_spec in cases:
            for bad_p in bad_prices:
                with pytest.raises(ValueError):
                    adapter.sign_order(replace(base_order, price=bad_p), base_spec, 1)
            for bad_s in bad_sizes:
                with pytest.raises(ValueError):
                    adapter.sign_order(replace(base_order, size=bad_s), base_spec, 1)
    finally:
        for adapter in (poly, kalshi, pm_us, gemini, limitless, opinion, predictfun, hyperliquid, sxbet):
            adapter.close()


# ---------------------------------------------------------------------------
# 7. Codex R1 regression tests (P1 x4 + P2 x1)
# ---------------------------------------------------------------------------


def test_stream_timed_out_sub_preserves_inflight_ack_ordering_on_retry() -> None:
    async def scenario() -> None:
        sent_ops: list[dict[str, Any]] = []

        class DelayedAckConn:
            def __init__(self) -> None:
                self.inbox: asyncio.Queue[Any] = asyncio.Queue()

            async def send(self, data: str) -> None:
                msg = json.loads(data)
                sent_ops.append(msg)
                if msg["op"] == "auth":
                    self.inbox.put_nowait(json.dumps({"type": "auth", "status": "ok"}))

            async def recv(self) -> str:
                item = await self.inbox.get()
                if isinstance(item, StreamTransportClosed):
                    raise item
                return item

            async def close(self, code: int = 1000, reason: str = "") -> None:
                self.inbox.put_nowait(StreamTransportClosed(code))

        conn = DelayedAckConn()
        stream = AsyncPredictefyStream(
            "pk_live_inflight_order",
            ws_connect=lambda _u: asyncio.sleep(0, result=conn),
            subscribe_timeout=0.02,
            auth_timeout=1.0,
        )
        try:
            await stream.connect()
            with pytest.raises(PredictefyStreamError) as excinfo:
                async with stream.watch_order_book("polymarket", "M1"):
                    pass
            assert excinfo.value.code == "SUBSCRIBE_TIMEOUT"

            # Immediately retry watching M1 with a longer subscribe timeout.
            stream._subscribe_timeout = 1.0
            watch = stream.watch_order_book("polymarket", "M1")
            retry_task = asyncio.create_task(watch.start())
            await asyncio.sleep(0.01)
            assert not retry_task.done()
            assert len(stream._inflight) == 2

            # Delayed ack #1 belongs to the timed-out subscription and must NOT activate retry.
            ack_frame = json.dumps(
                {
                    "type": "subscribed",
                    "channel": "orderbook",
                    "venue": "polymarket",
                    "marketId": "M1",
                }
            )
            conn.inbox.put_nowait(ack_frame)
            await asyncio.sleep(0.02)
            assert not retry_task.done()
            assert len(stream._inflight) == 1
            sub2 = stream._subs[("orderbook", "polymarket", "M1")]
            assert sub2.state == "sent"

            # Ack #2 activates the replacement subscription cleanly.
            conn.inbox.put_nowait(ack_frame)
            await asyncio.wait_for(retry_task, timeout=1.0)
            assert sub2.state == "active"
            assert len(stream._inflight) == 0
            await watch.aclose()

            # A delayed error for a timed-out sub also consumes the stale slot without failing retry.
            stream._subscribe_timeout = 0.02
            with pytest.raises(PredictefyStreamError) as err_timeout:
                async with stream.watch_order_book("polymarket", "M2"):
                    pass
            assert err_timeout.value.code == "SUBSCRIBE_TIMEOUT"

            stream._subscribe_timeout = 1.0
            watch2 = stream.watch_order_book("polymarket", "M2")
            retry2_task = asyncio.create_task(watch2.start())
            await asyncio.sleep(0.01)
            conn.inbox.put_nowait(
                json.dumps(
                    {
                        "type": "error",
                        "code": "MARKET_NOT_FOUND",
                        "message": "stale error for timed-out sub",
                        "channel": "orderbook",
                        "venue": "polymarket",
                        "marketId": "M2",
                    }
                )
            )
            await asyncio.sleep(0.02)
            assert not retry2_task.done()
            conn.inbox.put_nowait(
                json.dumps(
                    {
                        "type": "subscribed",
                        "channel": "orderbook",
                        "venue": "polymarket",
                        "marketId": "M2",
                    }
                )
            )
            await asyncio.wait_for(retry2_task, timeout=1.0)
            await watch2.aclose()
        finally:
            await stream.close()

    asyncio.run(scenario())


def test_stream_cancelling_first_close_caller_does_not_unblock_concurrent_callers_early() -> None:
    async def scenario() -> None:
        release_close = asyncio.Event()
        close_entered = asyncio.Event()
        close_finished = False

        class SlowCloseConn:
            def __init__(self) -> None:
                self.inbox: asyncio.Queue[Any] = asyncio.Queue()

            async def send(self, data: str) -> None:
                msg = json.loads(data)
                if msg["op"] == "auth":
                    self.inbox.put_nowait(json.dumps({"type": "auth", "status": "ok"}))

            async def recv(self) -> str:
                item = await self.inbox.get()
                if isinstance(item, StreamTransportClosed):
                    raise item
                return item

            async def close(self, code: int = 1000, reason: str = "") -> None:
                nonlocal close_finished
                close_entered.set()
                await release_close.wait()
                close_finished = True
                self.inbox.put_nowait(StreamTransportClosed(code))

        conn = SlowCloseConn()
        stream = AsyncPredictefyStream(
            "pk_live_close_cancel",
            ws_connect=lambda _u: asyncio.sleep(0, result=conn),
            auth_timeout=1.0,
        )
        await stream.connect()

        c1 = asyncio.create_task(stream.close())
        c2 = asyncio.create_task(stream.close())
        await asyncio.wait_for(close_entered.wait(), timeout=1.0)
        assert not c1.done() and not c2.done()
        assert not stream._close_done.is_set()

        # Cancelling the first close() caller must not prematurely complete c2 or set _close_done.
        c1.cancel()
        with pytest.raises(asyncio.CancelledError):
            await c1
        await asyncio.sleep(0.02)
        assert not c2.done()
        assert not stream._close_done.is_set()
        assert close_finished is False

        release_close.set()
        await asyncio.wait_for(c2, timeout=1.0)
        assert close_finished is True
        assert stream._close_done.is_set()
        assert stream._runner is not None and stream._runner.done()

    asyncio.run(scenario())


def test_http_transport_error_redacts_gemini_kalshi_and_pmus_api_key_headers() -> None:
    gemini_key = "gem_api_key_secret_101"
    kalshi_key = "kalshi_access_key_secret_202"
    pmus_key = "pmus_access_key_secret_303"
    req_headers = {
        "X-GEMINI-APIKEY": gemini_key,
        "KALSHI-ACCESS-KEY": kalshi_key,
        "X-PM-Access-Key": pmus_key,
    }

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(
            f"transport boom headers={dict(request.headers)}",
            request=request,
        )

    http = HttpClient(base_url="https://api.test", transport=httpx.MockTransport(handler))
    try:
        with pytest.raises(NetworkError) as excinfo:
            http.request("GET", "/v1/markets", headers=req_headers)
        for secret in (gemini_key, kalshi_key, pmus_key):
            assert secret not in excinfo.value.message
    finally:
        http.close()

    async def async_scenario() -> None:
        ahttp = AsyncHttpClient(base_url="https://api.test", transport=httpx.MockTransport(handler))
        try:
            with pytest.raises(NetworkError) as aexc:
                await ahttp.request("GET", "/v1/markets", headers=req_headers)
            for secret in (gemini_key, kalshi_key, pmus_key):
                assert secret not in aexc.value.message
        finally:
            await ahttp.close()

    asyncio.run(async_scenario())


def test_redact_text_secrets_handles_query_param_name_collision_and_prefix_secrets() -> None:
    from predictefy.errors import redact_text_secrets

    # Exact Codex R1 scenario: proxy userinfo contains `access_token`, matching the query key name.
    url = "https://access_token:password@proxy.test/?access_token=private_value"
    redacted = redact_text_secrets(f"request failed: {url}", "access_token", "password")
    for leaked in ("access_token", "password", "private_value"):
        assert leaked not in redacted

    # End-to-end via HttpClient when base_url carries the colliding userinfo.
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(f"failed connecting to {url}", request=request)

    http = HttpClient(
        base_url="https://access_token:password@proxy.test",
        transport=httpx.MockTransport(handler),
    )
    try:
        with pytest.raises(NetworkError) as excinfo:
            http.request("GET", "/v1/markets")
        for leaked in ("access_token", "password", "private_value"):
            assert leaked not in excinfo.value.message
    finally:
        http.close()

    # Bearer keyword collision, password containing '@', and prefix-overlapping secrets.
    combo = (
        "auth=Bearer super_secret_jwt_99 url=https://Bearer:p@ss@proxy.test/v1?api_key=k_secret "
        "key=pk_live_full_secret_77"
    )
    redacted_combo = redact_text_secrets(combo, "Bearer", "p@ss", "pk", "pk_live_full_secret_77")
    for leaked in ("super_secret_jwt_99", "Bearer", "p@ss", "k_secret", "pk_live_full_secret_77", "_live_full_secret_77"):
        assert leaked not in redacted_combo


def test_limitless_client_order_id_signed_in_hmac_and_verified_on_receipt() -> None:
    import hmac

    secret_bytes = b"limitless-test-secret"
    secret_b64 = base64.b64encode(secret_bytes).decode("ascii")
    with LimitlessDirectAdapter(
        private_key_hex=KEY_HEX,
        verifying_contract=EXCHANGE_ADDR,
        api_key="lm-key",
        api_secret=secret_b64,
        owner_id=42,
        native_signer=False,
        now_ms=lambda: NOW_MS,
    ) as lim:
        order = DirectOrder("lim-idem-1", "btc-above-100k", "12345", "buy", 0.5, 10.0)
        spec = MarketExecutionSpecPayload(
            1, "limitless", "btc-above-100k", "12345", EXCHANGE_ADDR,
            "0.01", "1", 0, False, 0, NOW_MS, NOW_MS + 60_000, 1,
        )
        req = lim.sign_order(order, spec, salt=77)
        assert req.body is not None
        payload = json.loads(req.body)
        assert payload["clientOrderId"] == "lim-idem-1"
        stamp = req.headers["lmts-timestamp"]
        expected_sig = base64.b64encode(
            hmac.digest(secret_bytes, f"{stamp}\nPOST\n/orders\n{req.body}".encode(), "sha256")
        ).decode("ascii")
        assert req.headers["lmts-signature"] == expected_sig

        # Mismatched echoed execution.clientOrderId must fail closed.
        bad_receipt = VenueResponse(
            201,
            json.dumps(
                {
                    "order": {
                        "id": "ord-venue-1",
                        "tokenId": "12345",
                        "maker": MAKER,
                        "side": 0,
                        "salt": "77",
                        "signature": payload["order"]["signature"],
                        "price": 0.5,
                        "market": {"slug": "btc-above-100k"},
                    },
                    "makerMatches": [],
                    "execution": {
                        "matched": False,
                        "settlementStatus": "UNMATCHED",
                        "totalsRaw": {"contractsGross": "0", "usdGross": "0"},
                        "clientOrderId": "wrong-order-id",
                    },
                }
            ).encode("utf-8"),
        )
        with pytest.raises(ValueError):
            lim.parse_order(bad_receipt)

        # Matching echoed execution.clientOrderId succeeds.
        good_receipt = VenueResponse(
            201,
            json.dumps(
                {
                    "order": {
                        "id": "ord-venue-1",
                        "tokenId": "12345",
                        "maker": MAKER,
                        "side": 0,
                        "salt": "77",
                        "signature": payload["order"]["signature"],
                        "price": 0.5,
                        "market": {"slug": "btc-above-100k"},
                    },
                    "makerMatches": [],
                    "execution": {
                        "matched": False,
                        "settlementStatus": "UNMATCHED",
                        "totalsRaw": {"contractsGross": "0", "usdGross": "0"},
                        "clientOrderId": "lim-idem-1",
                    },
                }
            ).encode("utf-8"),
        )
        result = lim.parse_order(good_receipt)
        assert result.accepted is True
        assert result.venue_order_id == "ord-venue-1"
