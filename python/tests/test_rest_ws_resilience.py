"""REST, pagination and stream safety rules the Python client shares with the TypeScript SDK.

REST tests use ``httpx.MockTransport``. The redirect test uses two real loopback servers,
because the redirect is followed inside the ``websockets`` library, below any fake socket.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, Callable, Optional

import httpx
import pytest

from helpers import err, make_client, ok
from predictefy import Predictefy, PredictefyError, ValidationError
from predictefy._stream_transport import websockets_connect

EXEC = "https://exec.test"


# -- the API key never follows a stream redirect ------------------------------


def test_stream_refuses_a_redirect_before_the_auth_frame_is_sent() -> None:
    """The first frame carries the API key, so a redirect target must never see the socket."""

    async def scenario() -> tuple[int, list[str]]:
        from websockets.asyncio.server import serve
        from websockets.datastructures import Headers
        from websockets.http11 import Response

        leaked: list[str] = []

        async def other_host(ws: Any) -> None:
            async for message in ws:
                leaked.append(message)

        hops = 0
        async with serve(other_host, "127.0.0.1", 0) as target:
            port = target.sockets[0].getsockname()[1]

            def redirect(_connection: Any, _request: Any) -> Response:
                nonlocal hops
                hops += 1
                location = Headers({"Location": f"ws://localhost:{port}/stolen"})
                return Response(302, "Found", location, b"")

            async with serve(other_host, "127.0.0.1", 0, process_request=redirect) as origin:
                url = f"ws://127.0.0.1:{origin.sockets[0].getsockname()[1]}/v1/stream"
                try:
                    transport = await websockets_connect(url, None, None, open_timeout=5.0)
                except Exception:  # noqa: BLE001 - refusing the redirect is the point
                    return hops, leaked
                await transport.send(json.dumps({"op": "auth", "apiKey": "pk_live_SECRET"}))
                await asyncio.sleep(0.1)
                await transport.close()
        return hops, leaked

    hops, leaked = asyncio.run(scenario())
    assert hops == 1  # the redirecting server really was reached
    assert leaked == []


# -- an id can never select a different route ----------------------------------

UnsafeCall = Callable[[Predictefy, str], Any]
UNSAFE_CALLS: list[tuple[str, UnsafeCall]] = [
    ("webhook delete", lambda c, bad: c.webhooks.delete(bad)),
    ("execution cancel", lambda c, bad: c.exec.build_cancel("kalshi", bad)),
    ("execution read", lambda c, bad: c.exec.fetch_order("kalshi", bad)),
    ("paper cancel", lambda c, bad: c.cancel_paper_order(bad)),
    ("account snapshot", lambda c, bad: c.account.fetch_snapshot("polymarket", bad)),
]


@pytest.mark.parametrize("bad", ["", " ", ".", "..", " x", "x\n"])
@pytest.mark.parametrize("call", [c for _, c in UNSAFE_CALLS], ids=[n for n, _ in UNSAFE_CALLS])
def test_unsafe_path_ids_are_refused_before_any_request(call: UnsafeCall, bad: str) -> None:
    sent: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(f"{request.method} {request.url.path}")
        return ok({})

    with pytest.raises(ValidationError) as excinfo:
        call(make_client(handler, exec_base_url=EXEC), bad)
    assert excinfo.value.code == "INVALID_PATH_SEGMENT"
    assert sent == []


@pytest.mark.parametrize("fine", ["a/b", "a b", "...", "v1.2", "0xabc:1", "%2e%2e", "caf\u00e9"])
def test_ordinary_ids_still_reach_their_own_route(fine: str) -> None:
    seen: list[bytes] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.raw_path)
        return ok({"id": fine})

    assert make_client(handler).get_paper_order(fine) == {"id": fine}
    assert len(seen) == 1 and seen[0].startswith(b"/v1/paper/orders/")


# -- a required idempotency key is never invented -----------------------------


@pytest.mark.parametrize("bad", [None, "", "  ", "None", "undefined", "null", 7])
@pytest.mark.parametrize("verb", ["arm", "paper"])
def test_required_idempotency_key_is_never_minted(verb: str, bad: Any) -> None:
    sent: list[Optional[str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request.headers.get("idempotency-key"))
        return ok({})

    client = make_client(handler, exec_base_url=EXEC)
    with pytest.raises(ValidationError) as excinfo:
        if verb == "arm":
            client.exec.arm_conditional_order("kalshi", "e1", {}, idempotency_key=bad)  # type: ignore[typeddict-item]
        else:
            client.place_paper_order("kalshi", "m", "o", "buy", 0.5, 1, idempotency_key=bad)
    assert excinfo.value.code == "INVALID_IDEMPOTENCY_KEY"
    assert sent == []


def test_a_real_idempotency_key_is_sent_unchanged() -> None:
    sent: list[Optional[str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request.headers.get("idempotency-key"))
        return ok({})

    client = make_client(handler, exec_base_url=EXEC)
    client.exec.arm_conditional_order("kalshi", "e1", {}, idempotency_key="k-1")  # type: ignore[typeddict-item]
    client.place_paper_order("kalshi", "m", "o", "buy", 0.5, 1, idempotency_key="k-2")
    assert sent == ["k-1", "k-2"]


# -- a cursor cycle ends the walk ---------------------------------------------

#: The server answers cursor X with next cursor CYCLE[X]: a loop of two, not an immediate echo.
CYCLE: dict[Optional[str], str] = {None: "a", "a": "b", "b": "a"}
REQUEST_CAP = 12  # keeps the broken client from looping forever in this test


def _cyclic_handler(
    seen: list[Optional[str]], page: Callable[[str], httpx.Response]
) -> Callable[[httpx.Request], httpx.Response]:
    def handler(request: httpx.Request) -> httpx.Response:
        cursor = request.url.params.get("cursor")
        seen.append(cursor)
        assert len(seen) <= REQUEST_CAP, "the walk never ended"
        return page(CYCLE[cursor])

    return handler


def test_iterate_markets_stops_on_a_cursor_cycle() -> None:
    seen: list[Optional[str]] = []
    client = make_client(
        _cyclic_handler(seen, lambda nxt: ok([{"marketId": "m"}], nextCursor=nxt))
    )
    with pytest.raises(PredictefyError) as excinfo:
        list(client.polymarket.iterate_markets())
    assert excinfo.value.code == "CURSOR_LOOP"
    assert seen == [None, "a", "b"]


def test_replay_history_stops_on_a_cursor_cycle() -> None:
    """Every replay page is a paid request, so an endless walk also spends credits."""
    seen: list[Optional[str]] = []

    def page(nxt: str) -> httpx.Response:
        lines = [{"k": "trade", "ts": 1}, {"k": "cursor", "next": nxt, "rows": 1}]
        return httpx.Response(200, text="".join(json.dumps(line) + "\n" for line in lines))

    client = make_client(_cyclic_handler(seen, page))
    with pytest.raises(PredictefyError) as excinfo:
        list(client.replay_history("kalshi", "o", kind="trades", since=1, until=2))
    assert excinfo.value.code == "CURSOR_LOOP"
    assert seen == [None, "a", "b"]


def test_serve_conditional_restarts_at_page_one_after_a_cursor_cycle() -> None:
    """Without this, ``max_pages`` hands the cycle to the next poll and page one is never read."""
    seen: list[Optional[str]] = []
    errors: list[BaseException] = []

    class Stop:
        polls = 0

        def is_set(self) -> bool:
            return self.polls >= 4

        def wait(self, _timeout: float) -> bool:
            self.polls += 1
            return self.is_set()

    def handler(request: httpx.Request) -> httpx.Response:
        cursor = request.url.params.get("cursor")
        seen.append(cursor)
        return ok([], meta={"nextCursor": CYCLE[cursor]})

    make_client(handler, exec_base_url=EXEC).exec.serve_conditional(
        lambda _order: None, stop=Stop(), max_pages=2, on_error=errors.append  # type: ignore[arg-type]
    )
    assert [getattr(error, "code", None) for error in errors] == ["CURSOR_LOOP", "CURSOR_LOOP"]
    assert seen == [None, "a", "b", None, "a", "b"]


# -- the support reference reaches the caller ---------------------------------


def test_errors_carry_the_server_request_id() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        error = {"code": "MARKET_NOT_FOUND", "message": "no", "requestId": "req_1 testkey"}
        return httpx.Response(404, json={"success": False, "error": error})

    with pytest.raises(PredictefyError) as excinfo:
        make_client(handler).kalshi.fetch_market("x")
    assert excinfo.value.request_id == "req_1 [redacted]"  # the key is still redacted

    with pytest.raises(PredictefyError) as excinfo:
        make_client(lambda _request: err(429, "RATE_LIMITED")).kalshi.fetch_market("x")
    assert excinfo.value.request_id is None
