"""Async WebSocket streaming client for ``wss://stream.predictefy.com/v1/stream``.

    async with AsyncPredictefyStream(api_key="pk_live_...") as stream:
        async with stream.watch_order_book("polymarket", "0xabc...") as books:
            async for event in books:
                print(event.book.bids[:1], event.book.asks[:1])

One shared socket carries every ``watch_*`` iterator. The key is sent only in the
first-frame ``{"op": "auth"}`` handshake, never in the URL or logs. Each iterator waits
for its own ``subscribed`` ack; a per-subscription error fails only that iterator.
Reconnect backoff resets only after a connection stays healthy, under a per-minute cap,
so a flapping link cannot burn prepaid connection-minutes.
"""

from __future__ import annotations

import asyncio
import math
import os
import random
import time
from collections import deque
from dataclasses import replace
from typing import (
    Any,
    Awaitable,
    Callable,
    Deque,
    Dict,
    List,
    Optional,
    Sequence,
    Set,
    Tuple,
    Union,
)

from ._http import _extract_url_body_secrets
from .errors import (
    _contains_secret,
    _has_forbidden_api_key_chars,
    redact_text_secrets,
    redact_url_userinfo,
)
from . import _stream_protocol as proto
from ._stream_buffers import (
    ArbitrageConsumer,
    ConflatedConsumer,
    Consumer,
    StreamWatch,
    TradeConsumer,
    _Sub,
    _SubSpec,
)
from ._stream_types import (
    PredictefyStreamError,
    StreamArbitrageStatus,
    StreamArbitrageSurface,
    StreamErrorEvent,
    StreamFeedTickerEvent,
    StreamOrderBookEvent,
    StreamTradeEvent,
)
from ._stream_health import RECONNECT, ArbitrageHealth
from ._stream_transport import (
    StreamTransport,
    StreamTransportClosed,
    WsConnect,
    _Secret,
    websockets_connect,
)

ARBITRAGE_KEY: proto.SubKey = ("arbitrage",)
_RESUBSCRIBE_RATE_RETRIES = 5


def _validate_stream_seconds(
    value: Any, name: str, *, allow_zero: bool = False, allow_none: bool = False
) -> Optional[float]:
    if value is None and allow_none:
        return None
    if type(value) not in (int, float):
        raise PredictefyStreamError(
            "INVALID_STREAM_CONFIG", f"{name} must be a finite number"
        )
    try:
        secs = float(value)
    except OverflowError:
        secs = float("inf")
    if not math.isfinite(secs) or (secs < 0.0 if allow_zero else secs <= 0.0):
        bound = ">= 0" if allow_zero else "> 0"
        raise PredictefyStreamError(
            "INVALID_STREAM_CONFIG", f"{name} must be a finite number {bound}"
        )
    return secs


def _validate_stream_int(value: Any, name: str, *, min_value: int) -> int:
    if type(value) is not int or value < min_value:
        raise PredictefyStreamError(
            "INVALID_STREAM_CONFIG", f"{name} must be an integer >= {min_value}"
        )
    return value


class AsyncPredictefyStream:
    """Shared-socket async stream client. Use as ``async with`` or call :meth:`close`.

    Callbacks (``on_error``, ``on_arbitrage_status``) are plain synchronous callables;
    an exception inside one is swallowed so it cannot kill the reader.
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        *,
        stream_url: str = proto.DEFAULT_STREAM_URL,
        ping_interval: Optional[float] = 20.0,
        ping_timeout: Optional[float] = 20.0,
        auth_timeout: float = proto.AUTH_HANDSHAKE_TIMEOUT_S,
        subscribe_timeout: float = 10.0,
        max_retries: int = 10,
        backoff_base: float = 0.5,
        backoff_max: float = 30.0,
        stable_reset_s: float = proto.STABLE_CONNECTION_RESET_S,
        max_reconnects_per_minute: int = proto.MAX_RECONNECTS_PER_MINUTE,
        max_trade_queue_size: int = 1000,
        on_error: Optional[Callable[[StreamErrorEvent], Any]] = None,
        on_arbitrage_status: Optional[Callable[[StreamArbitrageStatus], Any]] = None,
        ws_connect: Optional[WsConnect] = None,
        arbitrage_silence_s: float = proto.ARBITRAGE_SILENCE_RECONNECT_S,
        arbitrage_stale_s: float = proto.ARBITRAGE_FROZEN_STALE_S,
        watchdog_interval_s: float = 1.0,
        clock: Optional[Callable[[], float]] = None,
        sleep: Optional[Callable[[float], Awaitable[Any]]] = None,
    ) -> None:
        key = api_key if api_key is not None else os.environ.get("PREDICTEFY_API_KEY")
        if not isinstance(key, str) or not key or not key.strip():
            raise PredictefyStreamError(
                "STREAM_AUTH_REQUIRED",
                "the hosted stream requires an API key: pass api_key or set PREDICTEFY_API_KEY",
            )
        if _has_forbidden_api_key_chars(key):
            raise PredictefyStreamError(
                "INVALID_API_KEY",
                "api_key must not contain control characters, whitespace, or non-ASCII characters",
            )
        self._key = _Secret(key)
        self.stream_url = proto.validate_stream_url(stream_url)
        self._url_secrets = _extract_url_body_secrets(self.stream_url)
        valid_ping_interval = _validate_stream_seconds(ping_interval, "ping_interval", allow_none=True)
        valid_ping_timeout = _validate_stream_seconds(ping_timeout, "ping_timeout", allow_none=True)
        valid_auth_timeout = _validate_stream_seconds(auth_timeout, "auth_timeout")
        valid_subscribe_timeout = _validate_stream_seconds(subscribe_timeout, "subscribe_timeout")
        valid_backoff_base = _validate_stream_seconds(backoff_base, "backoff_base", allow_zero=True)
        valid_backoff_max = _validate_stream_seconds(backoff_max, "backoff_max", allow_zero=True)
        valid_stable_reset = _validate_stream_seconds(stable_reset_s, "stable_reset_s", allow_zero=True)
        valid_arb_silence = _validate_stream_seconds(arbitrage_silence_s, "arbitrage_silence_s")
        valid_arb_stale = _validate_stream_seconds(arbitrage_stale_s, "arbitrage_stale_s")
        valid_watchdog = _validate_stream_seconds(watchdog_interval_s, "watchdog_interval_s")
        valid_max_retries = _validate_stream_int(max_retries, "max_retries", min_value=0)
        valid_max_per_minute = _validate_stream_int(
            max_reconnects_per_minute, "max_reconnects_per_minute", min_value=1
        )
        valid_max_trade_queue = _validate_stream_int(
            max_trade_queue_size, "max_trade_queue_size", min_value=1
        )
        assert (
            valid_auth_timeout is not None
            and valid_subscribe_timeout is not None
            and valid_backoff_base is not None
            and valid_backoff_max is not None
            and valid_stable_reset is not None
            and valid_arb_silence is not None
            and valid_arb_stale is not None
            and valid_watchdog is not None
        )
        self._auth_timeout = valid_auth_timeout
        self._subscribe_timeout = valid_subscribe_timeout
        self._max_retries = valid_max_retries
        self._backoff = (valid_backoff_base, valid_backoff_max)
        self._stable_reset_s = valid_stable_reset
        self._max_per_minute = valid_max_per_minute
        self._max_trade_queue = valid_max_trade_queue
        self._on_error = on_error
        self._on_arb_status = on_arbitrage_status
        self._ws_connect: WsConnect = ws_connect or (
            lambda url: websockets_connect(
                url, valid_ping_interval, valid_ping_timeout, open_timeout=valid_auth_timeout
            )
        )
        # A dead peer is detected within one ping round trip, so an open socket proves it was alive
        # this many seconds ago. None: no built-in pings, so only received frames prove it.
        self._ping_lag: Optional[float] = (
            valid_ping_interval + valid_ping_timeout
            if ws_connect is None and valid_ping_interval is not None and valid_ping_timeout is not None
            else None
        )
        self._last_inbound = 0.0
        self._silence_closed = False
        self._watchdog_interval = valid_watchdog
        self._clock = clock or time.monotonic
        self._sleep = sleep or asyncio.sleep

        self._subs: Dict[proto.SubKey, _Sub] = {}
        self._inflight: Deque[_Sub] = deque()
        self._consumers: Set[Consumer] = set()
        self._transport: Optional[StreamTransport] = None
        self._runner: Optional["asyncio.Task[None]"] = None
        self._tasks: Set["asyncio.Task[Any]"] = set()
        self._ready = asyncio.Event()  # first auth, fatal error, or close
        self._close_done = asyncio.Event()
        self._close_task: Optional["asyncio.Task[None]"] = None
        self._fatal: Optional[PredictefyStreamError] = None
        self._closed = False
        self._conn_error: Optional[StreamErrorEvent] = None
        self._attempts: Deque[float] = deque()
        self._sub_ops: Deque[float] = deque()
        self._assembler = proto.ArbitrageSurfaceAssembler()
        self._arb_health = ArbitrageHealth(valid_arb_silence, valid_arb_stale)
        #: Authenticated connections opened so far (observability and tests).
        self.connections = 0

    def __repr__(self) -> str:
        safe_url = redact_url_userinfo(self.stream_url)
        return f"AsyncPredictefyStream(stream_url={safe_url!r}, api_key='***')"

    # ---------- lifecycle ----------

    async def connect(self) -> "AsyncPredictefyStream":
        """Open the socket and wait for the first auth ``ok`` (or a fatal error)."""
        self._raise_if_unusable()
        if self._runner is None:
            self._runner = asyncio.ensure_future(self._run())
        await self._ready.wait()
        self._raise_if_unusable()
        return self

    async def __aenter__(self) -> "AsyncPredictefyStream":
        try:
            return await self.connect()
        except BaseException:
            await self.close()
            raise

    async def __aexit__(self, *exc: object) -> None:
        await self.close()

    async def close(self) -> None:
        """Close the socket and end every iterator (they stop with ``StopAsyncIteration``)."""
        if self._close_task is None:
            self._closed = True
            self._terminate(None)
            transport, self._transport = self._transport, None
            tasks = [
                t for t in (self._runner, *self._tasks) if t not in (None, asyncio.current_task())
            ]
            for task in tasks:
                task.cancel()
            self._close_task = asyncio.ensure_future(self._finish_close(transport, tasks))
        await asyncio.shield(self._close_task)

    async def _finish_close(
        self,
        transport: Optional[StreamTransport],
        tasks: List["asyncio.Task[Any]"],
    ) -> None:
        if transport is not None:
            await self._close_transport(transport)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._close_done.set()

    def _raise_if_unusable(self) -> None:
        if self._fatal is not None:
            raise self._fatal
        if self._closed:
            raise PredictefyStreamError("STREAM_CLOSED", "the stream client is closed")

    def _terminate(self, exc: Optional[PredictefyStreamError]) -> None:
        """Wake every iterator and ack waiter with ``exc`` (or a clean close)."""
        for consumer in list(self._consumers):
            consumer.fail(exc) if exc is not None else consumer.finish()
        self._consumers.clear()
        closed = exc or PredictefyStreamError("STREAM_CLOSED", "the stream client is closed")
        for sub in self._subs.values():
            sub.error = sub.error or closed
            sub.ack.set()
        self._subs.clear()
        self._inflight.clear()
        self._ready.set()

    def _redact_error_event(self, err: StreamErrorEvent) -> StreamErrorEvent:
        """Redact the API key, URL userinfo, Bearer tokens, and query secrets from error frames."""
        secrets = (self._key.reveal(), *(s.reveal() for s in self._url_secrets))
        code = (
            "STREAM_ERROR"
            if any(_contains_secret(err.code, secret) for secret in secrets)
            or redact_text_secrets(err.code, *secrets) != err.code
            else err.code
        )
        return StreamErrorEvent(
            code=code,
            message=redact_text_secrets(err.message, *secrets),
            venue=redact_text_secrets(err.venue, *secrets) if err.venue is not None else None,
            market_id=(
                redact_text_secrets(err.market_id, *secrets) if err.market_id is not None else None
            ),
            fixture_id=(
                redact_text_secrets(err.fixture_id, *secrets)
                if err.fixture_id is not None
                else None
            ),
            channel=redact_text_secrets(err.channel, *secrets) if err.channel is not None else None,
            feed=redact_text_secrets(err.feed, *secrets) if err.feed is not None else None,
            symbol=redact_text_secrets(err.symbol, *secrets) if err.symbol is not None else None,
        )

    def _fail_all(self, exc: PredictefyStreamError) -> None:
        self._fatal = exc
        self._terminate(exc)

    def _spawn(self, coro: Awaitable[Any]) -> None:
        task = asyncio.ensure_future(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    @staticmethod
    def _call(callback: Optional[Callable[[Any], Any]], value: Any) -> None:
        if callback is None:
            return
        try:
            callback(value)
        except Exception:  # a user callback must never kill the reader
            pass

    # ---------- connection loop ----------

    def _backoff_delay(self, retries: int) -> float:
        base, cap = self._backoff
        exp = min(max(retries - 1, 0), 60)  # clamped: a huge max_retries must not overflow
        ceiling = min(cap, base * (2**exp))
        return ceiling / 2 + random.random() * ceiling / 2  # jitter that never collapses to 0

    async def _respect_reconnect_cap(self) -> None:
        """Sliding 60s window: at most ``max_reconnects_per_minute`` connection attempts."""
        while True:
            now = self._clock()
            # One expiry expression for prune and wait, so the wait is always > 0.
            while self._attempts and self._attempts[0] + 60.0 <= now:
                self._attempts.popleft()
            if len(self._attempts) < self._max_per_minute:
                self._attempts.append(now)
                return
            await self._sleep(self._attempts[0] + 60.0 - now)

    async def _run(self) -> None:
        retries = 0
        try:
            while not self._closed:
                await self._respect_reconnect_cap()
                if self._closed:
                    return
                close_code, healthy_for = await self._connect_once()
                if self._closed:
                    return
                if close_code in proto.FATAL_CLOSE_CODES:
                    err = self._conn_error
                    code = err.code if err else proto.FATAL_CLOSE_CODES[close_code]
                    message = err.message if err else f"stream closed with {close_code}"
                    self._fail_all(PredictefyStreamError(code, message, close_code=close_code))
                    return
                # Credit-burn guard: only a connection that stayed healthy resets the budget.
                if healthy_for >= self._stable_reset_s:
                    retries = 0
                retries += 1
                if retries > self._max_retries:
                    self._fail_all(
                        PredictefyStreamError(
                            "STREAM_RECONNECT_EXHAUSTED",
                            f"stream exhausted {self._max_retries} reconnect attempts",
                            close_code=close_code,
                        )
                    )
                    return
                delay = self._backoff_delay(retries)
                if close_code == proto.AUTH_RATE_LIMIT_CLOSE_CODE:
                    delay = max(delay, proto.AUTH_RATE_LIMIT_WAIT_S)
                await self._sleep(delay)
        finally:
            # Cancel any helper tasks (_resubscribe_all, _retry_rate_limited) so fatal exits
            # never leave sleeping tasks alive after _run() finishes.
            tasks = [t for t in list(self._tasks) if t is not asyncio.current_task()]
            for task in tasks:
                task.cancel()
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)

    async def _connect_once(self) -> Tuple[Optional[int], float]:
        """Run one connection to completion; return (close code, seconds healthy after auth)."""
        self._conn_error = None
        self._silence_closed = False
        try:
            transport = await self._ws_connect(self.stream_url)
        except Exception:
            return None, 0.0
        authed_at: Optional[float] = None
        close_code: Optional[int] = None
        watchdog: Optional["asyncio.Task[None]"] = None
        try:
            if self._closed:
                return None, 0.0
            await transport.send(proto.encode(proto.auth_frame(self._key.reveal())))
            await asyncio.wait_for(self._await_auth(transport), self._auth_timeout)
            if self._closed:
                return None, 0.0
            authed_at = self._last_inbound = self._clock()
            self._on_authenticated(transport)
            watchdog = asyncio.ensure_future(self._watchdog(transport))
            while True:
                raw = await transport.recv()
                self._last_inbound = self._clock()
                self._dispatch(proto.parse_server_frame(raw))
        except StreamTransportClosed as closed:
            close_code = closed.code
        except Exception:  # auth timeout or a transport fault: retried with backoff
            pass
        finally:
            if watchdog is not None:  # cancel and await it, so close() never leaves it running
                watchdog.cancel()
                await asyncio.gather(watchdog, return_exceptions=True)
            if self._transport is transport:
                self._transport = None
            await self._close_transport(transport)
        return close_code, self._healthy_for(authed_at, close_code)

    def _healthy_for(self, authed_at: Optional[float], close_code: Optional[int]) -> float:
        """Seconds after auth for which the connection is PROVEN to have been healthy.

        Elapsed time is not proof. A silent wait on an arbitrage subscription must not reset
        the backoff, whether the watchdog closes the socket or the server closes first.
        """
        if authed_at is None:
            return 0.0
        now = self._clock()
        if self._silence_closed or ARBITRAGE_KEY in self._subs:
            # Other channels may be busy, but only arbitrage data proves an arbitrage connection
            # healthy, even if the server closes before the watchdog polls.
            data_at = self._arb_health.data_at
            alive_at = authed_at if data_at is None else data_at
        elif close_code is not None:
            alive_at = now  # the server's own close frame just arrived
        else:
            alive_at = self._last_inbound
            if self._ping_lag is not None:
                alive_at = max(alive_at, now - self._ping_lag)
        return max(0.0, alive_at - authed_at)

    async def _await_auth(self, transport: StreamTransport) -> None:
        while True:
            frame = proto.parse_server_frame(await transport.recv())
            if isinstance(frame, proto.AuthOk):
                return
            if isinstance(frame, StreamErrorEvent):
                redacted = self._redact_error_event(frame)
                self._conn_error = redacted
                self._call(self._on_error, redacted)

    async def _close_transport(self, transport: StreamTransport) -> None:
        try:
            await asyncio.wait_for(transport.close(), 5.0)
        except Exception:
            pass

    def _on_authenticated(self, transport: StreamTransport) -> None:
        self.connections += 1
        self._transport = transport
        self._inflight.clear()
        self._assembler.reset()  # a replacement snapshot may restart the sequence
        self._arb_health.data_at = None
        self._arb_health.touch(self._clock())
        for sub in self._subs.values():
            sub.state = "pending"
        self._ready.set()
        if self._subs:
            self._spawn(self._resubscribe_all(transport))

    async def _resubscribe_all(self, transport: StreamTransport) -> None:
        for sub in list(self._subs.values()):
            if self._transport is not transport:
                return
            await self._send_sub(sub)

    async def _pace(self) -> None:
        """Sliding window over subscribe-class ops (``SUB_RATE_MAX_OPS`` per window)."""
        while True:
            now = self._clock()
            while self._sub_ops and self._sub_ops[0] + proto.SUB_RATE_WINDOW_S <= now:
                self._sub_ops.popleft()
            if len(self._sub_ops) < proto.SUB_RATE_MAX_OPS:
                self._sub_ops.append(now)
                return
            await self._sleep(self._sub_ops[0] + proto.SUB_RATE_WINDOW_S - now)

    async def _send_sub(self, sub: _Sub) -> None:
        transport = self._transport
        if sub.state != "pending" or transport is None:
            return
        sub.state = "queued"  # claimed, so a racing resubscribe cannot spend a second op
        await self._pace()
        if sub.state != "queued" or self._transport is not transport or not self._live(sub):
            return
        sub.state = "sent"
        self._inflight.append(sub)
        try:
            await transport.send(proto.encode(sub.subscribe))
        except Exception:
            try:
                self._inflight.remove(sub)
            except ValueError:
                pass
            sub.state = "pending"  # the next connection resubscribes it

    async def _retry_rate_limited(self, sub: _Sub) -> None:
        await self._sleep(min(self._backoff[1], 1.0 * 2 ** (sub.rate_retries - 1)))
        await self._send_sub(sub)

    # ---------- frame dispatch ----------

    def _take_inflight(self, key: proto.SubKey) -> Optional[_Sub]:
        for sub in self._inflight:
            if sub.key == key:
                self._inflight.remove(sub)
                return sub
        return None

    def _live(self, sub: Optional[_Sub]) -> bool:
        return sub is not None and self._subs.get(sub.key) is sub

    def _dispatch(self, frame: Optional[proto.ServerFrame]) -> None:
        if isinstance(frame, proto.Ack):
            sub = self._take_inflight(frame.key) if frame.subscribed else None
            if frame.subscribed and self._live(sub):
                assert sub is not None
                sub.state, sub.ever_active, sub.rate_retries = "active", True, 0
                sub.disclosure = frame.disclosure or sub.disclosure
                if sub.key == ARBITRAGE_KEY:
                    self._arb_health.touch(self._clock())
                sub.ack.set()
        elif isinstance(frame, StreamOrderBookEvent):
            self._fan_out(
                ("orderbook", frame.venue, frame.market_id), (frame.venue, frame.market_id), frame
            )
        elif isinstance(frame, StreamTradeEvent):
            sub = self._subs.get(("trades", frame.venue, frame.market_id))
            if sub is None:
                return
            requested = sub.subscribe.get("filters", {}).get("status")
            if not proto.matches_trade_status(frame.status, requested):
                return
            if sub.disclosure is not None:
                frame = replace(frame, disclosure=sub.disclosure)
            self._fan_out(("trades", frame.venue, frame.market_id), None, frame)
        elif isinstance(frame, StreamFeedTickerEvent):
            self._fan_out(
                ("feedTicker", frame.feed, frame.symbol), (frame.feed, frame.symbol), frame
            )
        elif isinstance(frame, proto.ArbitrageMessage):
            self._on_arbitrage(frame)
        elif isinstance(frame, StreamErrorEvent):
            self._on_error_frame(frame)

    def _fan_out(self, key: proto.SubKey, conflate_key: Any, item: Any) -> None:
        sub = self._subs.get(key)
        if sub is not None:
            for consumer in sub.consumers:
                consumer.push(conflate_key, item)

    def _on_error_frame(self, err: StreamErrorEvent) -> None:
        err = self._redact_error_event(err)
        self._call(self._on_error, err)
        key = proto.error_key(err)
        if key is not None:
            sub: Optional[_Sub] = self._take_inflight(key) or self._subs.get(key)
        elif err.code == "BAD_MESSAGE" and self._inflight:
            sub = self._inflight.popleft()  # BAD_MESSAGE carries no routing: oldest in flight
        else:
            self._conn_error = err  # connection-level (e.g. before a 4002 close)
            return
        if not self._live(sub):
            return
        assert sub is not None
        if (
            err.code == "RATE_LIMITED"
            and sub.ever_active
            and sub.rate_retries < _RESUBSCRIBE_RATE_RETRIES
        ):
            sub.state, sub.rate_retries = "pending", sub.rate_retries + 1
            self._spawn(self._retry_rate_limited(sub))
            return
        retryable = err.code in ("RATE_LIMITED", "PLATFORM_UNAVAILABLE")
        self._reject(sub, PredictefyStreamError(err.code, err.message, retryable=retryable))

    def _reject(self, sub: _Sub, exc: PredictefyStreamError) -> None:
        """Fail only the iterators on this subscription; siblings keep streaming."""
        if self._subs.get(sub.key) is sub:
            del self._subs[sub.key]
        sub.error = exc
        sub.ack.set()
        for consumer in list(sub.consumers):
            consumer.fail(exc)

    def _on_arbitrage(self, msg: proto.ArbitrageMessage) -> None:
        if ARBITRAGE_KEY not in self._subs:
            return
        status = self._arb_health.observe(msg.data.get("publishedAt"), msg.ts, self._clock())
        if status is not None:
            self._emit_status(status)
        surface = self._assembler._assemble(msg.data, msg.ts)
        if surface is not None:
            self._fan_out(ARBITRAGE_KEY, None, surface)

    def _emit_status(self, status: StreamArbitrageStatus) -> None:
        self._call(self._on_arb_status, status)
        self._fan_out(ARBITRAGE_KEY, None, status)

    async def _watchdog(self, transport: StreamTransport) -> None:
        """Arbitrage liveness: silence forces a reconnect; frozen ``publishedAt`` is stale."""
        while self._transport is transport:
            await asyncio.sleep(self._watchdog_interval)
            sub = self._subs.get(ARBITRAGE_KEY)
            if sub is None or sub.state != "active":
                continue
            verdict = self._arb_health.check(self._clock())
            if verdict == RECONNECT:
                self._silence_closed = True
                await self._close_transport(transport)  # the reader sees the close and retries
                return
            if isinstance(verdict, StreamArbitrageStatus):
                self._emit_status(verdict)

    # ---------- subscriptions ----------

    async def _attach(self, consumer: Consumer, specs: Sequence[_SubSpec]) -> None:
        await self.connect()
        new = [
            spec for spec in dict((s[0], s) for s in specs).values() if spec[0] not in self._subs
        ]
        if len(self._subs) + len(new) > proto.STREAM_MAX_SUBS_PER_CONN:
            raise PredictefyStreamError(
                "SUBSCRIPTION_LIMIT",
                f"at most STREAM_MAX_SUBS_PER_CONN={proto.STREAM_MAX_SUBS_PER_CONN} subscriptions per connection",
            )
        for key, subscribe, _ in specs:
            # One server subscription per key: a different trades status filter or
            # arbitrage filter set on the same key cannot be shared, so refuse it.
            existing = self._subs.get(key)
            if existing is not None and existing.subscribe != subscribe:
                raise PredictefyStreamError(
                    "BAD_MESSAGE", f"{'/'.join(key)} is already watched with different filters"
                )
        self._consumers.add(consumer)
        for key, subscribe, unsubscribe in specs:
            sub = self._subs.get(key)
            if sub is None:
                sub = self._subs[key] = _Sub(key, subscribe, unsubscribe)
                if key == ARBITRAGE_KEY:
                    self._arb_health.reset(self._clock())
            sub.consumers.add(consumer)
            if sub not in consumer.subs:
                consumer.subs.append(sub)
        try:
            await asyncio.wait_for(self._await_acks(consumer.subs), self._subscribe_timeout)
        except asyncio.TimeoutError:
            raise PredictefyStreamError(
                "SUBSCRIBE_TIMEOUT",
                f"no subscribed ack within {self._subscribe_timeout}s",
                retryable=True,
            ) from None
        if consumer.terminal is not None and not isinstance(consumer.terminal, StopAsyncIteration):
            raise consumer.terminal

    async def _await_acks(self, subs: List[_Sub]) -> None:
        for sub in subs:
            await self._send_sub(sub)
        for sub in subs:
            await sub.ack.wait()
            if sub.error is not None:
                raise sub.error

    async def _detach(self, consumer: Consumer) -> None:
        """Drop one iterator; unsubscribe on the server only when no iterator is left."""
        self._consumers.discard(consumer)
        subs, consumer.subs = consumer.subs, []
        for sub in subs:
            sub.consumers.discard(consumer)
            if sub.consumers or self._subs.get(sub.key) is not sub:
                continue
            del self._subs[sub.key]
            # Keep any already-sent entry in _inflight as a detached slot (not _live) so a
            # delayed ack or error consumes it in FIFO order instead of falsely activating or
            # rejecting a replacement subscription on the same key. Connection reset / close
            # clears _inflight.
            was_sent = sub.state in ("sent", "active")
            sub.state = "detached"
            if sub.key == ARBITRAGE_KEY:
                self._assembler.reset()
            transport = self._transport
            if transport is not None and was_sent:
                try:
                    await transport.send(proto.encode(sub.unsubscribe))
                except Exception:
                    pass  # the socket is closing; the server drops its subscriptions

    def _watch(self, consumer: Consumer, specs: Sequence[_SubSpec]) -> StreamWatch[Any]:
        async def attach(c: Consumer) -> None:
            await self._attach(c, specs)

        return StreamWatch(consumer, attach, self._detach)

    # ---------- public watch_* API ----------

    def watch_order_book(self, venue: str, market_id: str) -> StreamWatch[StreamOrderBookEvent]:
        """Stream one market's full order book (conflated: always the latest unread book)."""
        return self.watch_order_books(venue, [market_id])

    def watch_order_books(
        self, venue: str, market_ids: Sequence[str]
    ) -> StreamWatch[StreamOrderBookEvent]:
        """Stream many markets of one venue on the shared socket (max 50 subscriptions)."""
        if isinstance(market_ids, str) or not market_ids:
            raise PredictefyStreamError(
                "STREAM_EMPTY_SUBSCRIPTION", "watch_order_books requires market ids"
            )
        specs = []
        for market_id in market_ids:
            frame = proto.subscribe_orderbook_frame(venue, market_id)
            specs.append(
                (proto.frame_key(frame), frame, proto.unsubscribe_orderbook_frame(venue, market_id))
            )
        return self._watch(ConflatedConsumer(), specs)

    def watch_trades(
        self, venue: str, market_id: str, *, status: Optional[str] = None
    ) -> StreamWatch[StreamTradeEvent]:
        """Stream one market's trade tape (bounded queue; overflow sets ``dropped_count``).

        ``status`` ``'all'``/``'pending'`` follows the Polymarket mempool lifecycle.
        """
        frame = proto.subscribe_trades_frame(venue, market_id, status)
        spec = (proto.frame_key(frame), frame, proto.unsubscribe_trades_frame(venue, market_id))
        return self._watch(TradeConsumer(self._max_trade_queue), [spec])

    def watch_arbitrage(
        self,
        *,
        executable_only: Optional[bool] = None,
        venues: Optional[Sequence[str]] = None,
        min_edge: Optional[float] = None,
        include_status: bool = False,
    ) -> StreamWatch[Union[StreamArbitrageSurface, StreamArbitrageStatus]]:
        """Stream the WHOLE arbitrage surface across venues (latest surface, conflated).

        Rows keep their server label: ``'arbitrage'`` only when every live gate passed,
        otherwise ``'indicative price discrepancy'`` with reason codes. With
        ``include_status=True`` the iterator also yields ``StreamArbitrageStatus``.
        """
        frame = proto.subscribe_arbitrage_frame(executable_only, venues, min_edge)
        spec = (ARBITRAGE_KEY, frame, proto.unsubscribe_arbitrage_frame())
        return self._watch(ArbitrageConsumer(include_status), [spec])

    def watch_feed_ticker(self, feed: str, symbol: str) -> StreamWatch[StreamFeedTickerEvent]:
        """Stream a Data Feeds reference ticker (``binance`` / ``chainlink``)."""
        frame = proto.subscribe_feed_ticker_frame(feed, symbol)
        spec = (proto.frame_key(frame), frame, proto.unsubscribe_feed_ticker_frame(feed, symbol))
        return self._watch(ConflatedConsumer(), [spec])


__all__ = ["AsyncPredictefyStream", "StreamTransport", "StreamTransportClosed", "WsConnect"]
