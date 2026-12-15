"""Per-iterator buffers for the stream client, one backpressure policy per lane.

* Order books and feed tickers are CONFLATED: a newer full book overwrites any
  unread older one for the same market, so memory is O(markets) and a slow
  consumer never reads a stale backlog.
* Trades are a bounded FIFO: when full, the oldest trade is dropped and the next
  delivered trade reports how many were dropped (``dropped_count``).
* Arbitrage keeps only the latest assembled surface (plus a small status queue).
* A terminal signal (close or fatal error) lives in its own slot and is checked
  BEFORE data, so it is never lost under backpressure.
"""

from __future__ import annotations

import asyncio
from collections import OrderedDict, deque
from dataclasses import dataclass, field, replace
from typing import (
    Any,
    Awaitable,
    Callable,
    Deque,
    Dict,
    Generic,
    Hashable,
    List,
    Optional,
    Set,
    Tuple,
    TypeVar,
)

from ._stream_protocol import SubKey
from ._stream_types import (
    PredictefyStreamError,
    StreamArbitrageStatus,
    StreamArbitrageSurface,
    StreamTradeDisclosure,
    StreamTradeEvent,
)

T = TypeVar("T")


class Consumer:
    """Base buffer: terminal slot + wake event. Subclasses own the data policy."""

    def __init__(self) -> None:
        self._wake = asyncio.Event()
        self._terminal: Optional[BaseException] = None
        self.subs: List[_Sub] = []

    @property
    def terminal(self) -> Optional[BaseException]:
        return self._terminal

    def fail(self, exc: BaseException) -> None:
        if self._terminal is None:
            self._terminal = exc
        self._wake.set()

    def finish(self) -> None:
        self.fail(StopAsyncIteration())

    def _pop(self) -> Any:  # pragma: no cover - abstract
        raise NotImplementedError

    def push(self, key: Hashable, item: Any) -> None:  # pragma: no cover - abstract
        raise NotImplementedError

    async def get(self) -> Any:
        while True:
            if self._terminal is not None:
                raise self._terminal
            item = self._pop()
            if item is not None:
                return item
            self._wake.clear()
            await self._wake.wait()


class ConflatedConsumer(Consumer):
    """Latest item per key; an unread older item is overwritten in place."""

    def __init__(self) -> None:
        super().__init__()
        self._latest: "OrderedDict[Hashable, Any]" = OrderedDict()

    def push(self, key: Hashable, item: Any) -> None:
        self._latest[key] = item
        self._wake.set()

    def _pop(self) -> Any:
        return self._latest.popitem(last=False)[1] if self._latest else None


class TradeConsumer(Consumer):
    """Bounded FIFO; overflow drops the oldest and counts it on the next delivery."""

    def __init__(self, maxsize: int) -> None:
        super().__init__()
        self._queue: Deque[StreamTradeEvent] = deque()
        self._maxsize = max(1, int(maxsize))
        self._dropped = 0

    def push(self, key: Hashable, item: Any) -> None:
        if len(self._queue) >= self._maxsize:
            self._queue.popleft()
            self._dropped += 1
        self._queue.append(item)
        self._wake.set()

    def _pop(self) -> Any:
        if not self._queue:
            return None
        event = self._queue.popleft()
        if self._dropped:
            event, self._dropped = replace(event, dropped_count=self._dropped), 0
        return event


def _copy_json(value: Any) -> Any:
    """Copy a decoded JSON tree. Scalar values are immutable."""
    if isinstance(value, dict):
        mapping = value.copy()
        for key, child in value.items():
            if isinstance(child, (dict, list)):
                mapping[key] = _copy_json(child)
        return mapping
    if isinstance(value, list):
        items = value.copy()
        for index, child in enumerate(value):
            if isinstance(child, (dict, list)):
                items[index] = _copy_json(child)
        return items
    return value


class ArbitrageConsumer(Consumer):
    """Latest assembled surface; status events (when requested) are delivered first."""

    def __init__(self, include_status: bool) -> None:
        super().__init__()
        self.include_status = include_status
        self._surface: Optional[StreamArbitrageSurface] = None
        self._surface_shared = False
        self._statuses: Deque[StreamArbitrageStatus] = deque(maxlen=32)

    def _is_shared(self) -> bool:
        return any(len(sub.consumers) > 1 for sub in self.subs)

    def push(self, key: Hashable, item: Any) -> None:
        if isinstance(item, StreamArbitrageStatus):
            if not self.include_status:
                return
            self._statuses.append(item)
        else:
            self._surface = item
            self._surface_shared = self._is_shared()
        self._wake.set()

    def _pop(self) -> Any:
        if self._statuses:
            return self._statuses.popleft()
        surface, self._surface = self._surface, None
        if surface is None:
            return None
        shared, self._surface_shared = self._surface_shared, False
        if not shared and not self._is_shared():
            return surface
        # Copy only when sibling consumers share this arbitrage subscription.
        return replace(
            surface,
            rows=tuple(_copy_json(row) for row in surface.rows),
            judge=surface.judge.copy() if surface.judge is not None else None,
        )


class StreamWatch(Generic[T]):
    """Async iterator for one ``watch_*`` call.

    Subscribes on first ``__anext__`` (awaiting the server ack), and releases its
    shared subscriptions on ``aclose()`` / ``async with`` exit or when it raises.
    Prefer ``async with stream.watch_...(...) as it: async for x in it:`` so a
    ``break`` releases the subscription immediately.
    """

    def __init__(
        self,
        consumer: Consumer,
        attach: Callable[[Consumer], Awaitable[None]],
        detach: Callable[[Consumer], Awaitable[None]],
    ) -> None:
        self._consumer = consumer
        self._attach = attach
        self._detach = detach
        self._started = False
        self._closed = False

    async def start(self) -> "StreamWatch[T]":
        """Subscribe now and wait for every ack (``__anext__`` does this lazily)."""
        if self._closed:
            raise StopAsyncIteration
        if not self._started:
            self._started = True
            try:
                await self._attach(self._consumer)
            except BaseException:
                await self.aclose()
                raise
        return self

    def __aiter__(self) -> "StreamWatch[T]":
        return self

    async def __anext__(self) -> T:
        await self.start()
        try:
            return await self._consumer.get()
        except StopAsyncIteration:
            await self.aclose()
            raise
        except BaseException as exc:
            if not isinstance(exc, asyncio.CancelledError):
                await self.aclose()
            raise

    async def aclose(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._consumer.terminal is None:
            self._consumer.finish()
        await self._detach(self._consumer)

    async def __aenter__(self) -> "StreamWatch[T]":
        return await self.start()

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()


@dataclass(eq=False)
class _Sub:
    """One server-side subscription, shared (ref-counted) by every iterator on its key."""

    key: SubKey
    subscribe: Dict[str, Any]
    unsubscribe: Dict[str, Any]
    consumers: Set["Consumer"] = field(default_factory=set)
    ack: asyncio.Event = field(default_factory=asyncio.Event)
    error: Optional[PredictefyStreamError] = None
    state: str = "pending"  # pending -> queued -> sent -> active; pending again on reconnect
    ever_active: bool = False
    disclosure: Optional[StreamTradeDisclosure] = None
    rate_retries: int = 0


_SubSpec = Tuple[SubKey, Dict[str, Any], Dict[str, Any]]
