"""Socket adapter for the stream client.

The client talks to any object with ``send``/``recv``/``close`` (see
:class:`StreamTransport`), so tests and custom runtimes can inject their own. The
default adapter wraps the ``websockets`` asyncio client.
"""

from __future__ import annotations

import logging
from typing import Any, Awaitable, Callable, Optional, Protocol, Union

# The websockets client logs every frame at DEBUG, including the auth frame that
# carries the key. This logger is disabled so no handler ever sees those frames.
_SILENT_LOGGER = logging.getLogger("predictefy.stream.transport")
_SILENT_LOGGER.addHandler(logging.NullHandler())
_SILENT_LOGGER.propagate = False
_SILENT_LOGGER.disabled = True


class StreamTransportClosed(Exception):
    """Raised by :meth:`StreamTransport.recv` when the socket closes."""

    def __init__(self, code: Optional[int], reason: str = "") -> None:
        super().__init__(f"stream socket closed ({code}) {reason}".strip())
        self.code = code
        self.reason = reason


class StreamTransport(Protocol):
    """Minimal socket surface the client needs (injectable for tests and custom runtimes)."""

    async def send(self, data: str) -> None: ...

    async def recv(self) -> Union[str, bytes]: ...

    async def close(self, code: int = 1000, reason: str = "") -> None: ...


WsConnect = Callable[[str], Awaitable[StreamTransport]]


class _WebsocketsTransport:
    def __init__(self, ws: Any) -> None:
        self._ws = ws

    async def send(self, data: str) -> None:
        from websockets.exceptions import ConnectionClosed

        try:
            await self._ws.send(data)
        except ConnectionClosed as exc:
            raise StreamTransportClosed(exc.rcvd.code if exc.rcvd else None) from None

    async def recv(self) -> Union[str, bytes]:
        from websockets.exceptions import ConnectionClosed

        try:
            return await self._ws.recv()
        except ConnectionClosed as exc:
            rcvd = exc.rcvd
            raise StreamTransportClosed(
                rcvd.code if rcvd else None, rcvd.reason if rcvd else ""
            ) from None

    async def close(self, code: int = 1000, reason: str = "") -> None:
        await self._ws.close(code, reason)


class _Secret:
    """Holds the API key so ``repr``/``vars`` of the client never print it."""

    __slots__ = ("_value",)

    def __init__(self, value: str) -> None:
        self._value = value

    def reveal(self) -> str:
        return self._value

    def __repr__(self) -> str:
        return "'***'"


DEFAULT_WS_MAX_QUEUE = 2048


async def websockets_connect(
    url: str,
    ping_interval: Optional[float],
    ping_timeout: Optional[float],
    *,
    open_timeout: float,
    max_queue: int = DEFAULT_WS_MAX_QUEUE,
) -> StreamTransport:
    """Open a ``websockets`` connection with frame logging silenced."""
    from websockets.asyncio.client import connect

    connector = connect(
        url,
        ping_interval=ping_interval,
        ping_timeout=ping_timeout,
        open_timeout=open_timeout,
        max_size=4 * 1024 * 1024,
        max_queue=max_queue,
        logger=_SILENT_LOGGER,
    )
    # The first frame carries the API key, so the handshake must never follow a redirect to
    # another host. Returning the error makes ``connect`` raise it (websockets 13.0 has no hook
    # and never follows one).
    if hasattr(connector, "process_redirect"):
        connector.process_redirect = lambda exc: exc
    return _WebsocketsTransport(await connector)
