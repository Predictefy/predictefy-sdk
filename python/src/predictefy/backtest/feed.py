"""Event feeds — the ordered stream a backtest replays.

The server answers ONE kind per request with its own keyset cursor, because three
heterogeneous keysets cannot honestly share one cursor. Merging is therefore the
client's job, and it happens here: each requested kind is paged lazily and the
kinds are heap-merged into a single stream ordered by AVAILABILITY, not by ``ts``
(see ``events.availability_ts`` — a candle is only knowable at its close).

Two feeds, one merge:

* :class:`ReplayFeed` pulls pages from the hosted replay route.
* :class:`NdjsonFileFeed` replays pages saved to disk, for offline/repeatable runs.
"""

from __future__ import annotations

import heapq
import json
from inspect import signature
from itertools import count
from pathlib import Path
from typing import Any, Iterable, Iterator, Mapping, Optional, Protocol, Sequence, Union, cast, runtime_checkable

from .._http import _refuse_json_constant
from ..client import ReplayKind
from ..errors import NetworkError
from .events import Event, availability_ts, parse_event, resolution_ms

#: Replay ``kind`` query values, and the row ``k`` each one yields.
KIND_ROW: dict[str, str] = {"tob": "tob", "trades": "trade", "candles": "candle"}

#: Tie-break order when two events become available in the same millisecond: the book
#: update lands first (so a same-ms trade is evaluated against the fresh quote), then
#: the trade, then the bar close. Deterministic, and the same for both feeds.
KIND_ORDER: dict[str, int] = {"tob": 0, "trade": 1, "candle": 2}

#: The route's default and maximum page sizes (``limit`` 1..20,000).
DEFAULT_PAGE_ROWS = 5_000
MAX_PAGE_ROWS = 20_000

#: ISO-8601 string, epoch milliseconds, or anything ``_build_query`` can serialize.
Timestamp = Any


@runtime_checkable
class ReplayClient(Protocol):
    """The one client method a feed needs — kept structural so tests can pass a fake."""

    def replay_history(
        self,
        venue: str,
        outcome_id: str,
        *,
        kind: str,
        since: Timestamp,
        until: Timestamp,
        resolution: Optional[str] = None,
        limit: int = DEFAULT_PAGE_ROWS,
        cursor: Optional[str] = None,
    ) -> Iterator[dict[str, Any]]: ...


# ReplayClient retains its legacy str kind; the SDK only accepts ReplayKind.
@runtime_checkable
class MarketScopedReplayClient(Protocol):
    """A replay client that also accepts an optional market selector."""

    def replay_history(
        self,
        venue: str,
        outcome_id: str,
        *,
        kind: ReplayKind,
        since: Timestamp,
        until: Timestamp,
        market_id: Optional[str] = None,
        resolution: Optional[str] = None,
        limit: int = DEFAULT_PAGE_ROWS,
        cursor: Optional[str] = None,
    ) -> Iterator[dict[str, Any]]: ...


def _invalid(message: str) -> NetworkError:
    """The SDK's existing "the body was not what the contract promises" error."""
    return NetworkError(status=0, code="INVALID_RESPONSE", message=message, retryable=False)


def _parse_or_raise(row: Mapping[str, Any]) -> Event:
    try:
        return parse_event(row)
    except ValueError as err:  # a malformed row is a broken contract, not a skippable line
        raise _invalid(f"unparsable replay row: {err}") from err


def merge_events(streams: Iterable[Iterator[Event]]) -> Iterator[Event]:
    """Heap-merge already-ordered event streams by ``(availability_ts, kind, seq)``.

    ``seq`` is a single counter shared by every stream, so it is globally unique and
    the heap NEVER has to compare two events (which are not orderable). Streams are
    pulled one event at a time, so a paging feed stays lazy.
    """
    heap: list[tuple[int, int, int, Event, Iterator[Event]]] = []
    seq = count()

    def push(stream: Iterator[Event]) -> None:
        for ev in stream:  # `for` rather than `next(...)`: exhausted streams just drop out
            heapq.heappush(heap, (availability_ts(ev), KIND_ORDER[ev.k], next(seq), ev, stream))
            return

    for stream in streams:
        push(stream)
    while heap:
        _, _, _, ev, stream = heapq.heappop(heap)
        yield ev
        push(stream)


class ReplayFeed:
    """A lazily paged, kind-merged event stream from ``GET /v1/history/replay``.

    Args:
        client: anything with ``replay_history`` (the SDK client).
        venue: served venue slug.
        outcome_id: canonical stored id OR the venue-native id (the server resolves).
        market_id: optional market selector when the outcome id is ambiguous on a venue;
            requires a client whose ``replay_history`` accepts the ``market_id`` keyword.
        since / until: window bounds — ISO-8601, epoch ms, or ``datetime``.
        kinds: which row kinds to replay; each becomes its own paged request.
        resolution: required when ``"candles"`` is among the kinds.
        page_rows: rows per request (the route's ``limit``, 1..20,000).
    """

    def __init__(
        self,
        client: Union[ReplayClient, MarketScopedReplayClient],
        venue: str,
        outcome_id: str,
        since: Timestamp,
        until: Timestamp,
        *,
        market_id: Optional[str] = None,
        kinds: Sequence[str] = ("tob", "trades"),
        resolution: Optional[str] = None,
        page_rows: int = DEFAULT_PAGE_ROWS,
    ) -> None:
        unknown = [k for k in kinds if k not in KIND_ROW]
        if unknown:
            raise ValueError(f"unknown replay kind(s) {unknown}; expected {sorted(KIND_ROW)}")
        if not kinds:
            raise ValueError("ReplayFeed needs at least one kind")
        if "candles" in kinds:
            if not resolution:
                raise ValueError("kind 'candles' requires a resolution")
            resolution_ms(resolution)
        if isinstance(page_rows, bool) or not isinstance(page_rows, int) or not 1 <= page_rows <= MAX_PAGE_ROWS:
            raise ValueError(f"page_rows must be an integer in 1..{MAX_PAGE_ROWS}, got {page_rows!r}")
        # Validate scoped clients before iteration without making a replay request.
        if market_id is not None:
            try:
                # Check the callable adapter, since wraps may advertise a legacy signature.
                signature(client.replay_history, follow_wrapped=False).bind_partial(market_id=market_id)
            except (TypeError, ValueError) as err:
                # Unsupported or uninspectable signatures cannot promise market scoping.
                raise TypeError(
                    "ReplayFeed requires client.replay_history to accept the market_id keyword "
                    "when market_id is supplied"
                ) from err
        self._client = client
        self._venue = venue
        self._outcome_id = outcome_id
        self._market_id = market_id
        self._since = since
        self._until = until
        # Construction rejected unknown kinds, so iteration can use the SDK's literal type.
        self._kinds = cast(tuple[ReplayKind, ...], tuple(kinds))
        self._resolution = resolution
        self._page_rows = page_rows

    def _rows(self, kind: ReplayKind) -> Iterator[Event]:
        """One kind's rows, parsed — the client owns the cursor paging."""
        kwargs: dict[str, Any] = {}
        # Unscoped feeds also support custom clients with the original method signature.
        if self._market_id is not None:
            kwargs["market_id"] = self._market_id
        rows = self._client.replay_history(
            self._venue,
            self._outcome_id,
            kind=kind,
            since=self._since,
            until=self._until,
            # `resolution` is only meaningful to the candle reader; the route rejects it
            # elsewhere, so it is sent only where it belongs.
            resolution=self._resolution if kind == "candles" else None,
            limit=self._page_rows,
            **kwargs,
        )
        expected = KIND_ROW[kind]
        for row in rows:
            ev = _parse_or_raise(row)
            if ev.k != expected:
                raise _invalid(f"replay kind {kind!r} returned a {ev.k!r} row")
            yield ev

    def __iter__(self) -> Iterator[Event]:
        return merge_events(self._rows(kind) for kind in self._kinds)


class NdjsonFileFeed:
    """Replay NDJSON pages saved to disk — the same merge, no network.

    Each file is one ordered stream (a saved page, or a saved merged run). Cursor
    lines are skipped, so raw pages can be concatenated per kind and replayed as-is.
    Files are merged against each other lazily; a file whose own availability order
    is broken raises ``ValueError`` rather than silently feeding the engine an event
    from the past — split the kinds into separate files if that happens.
    """

    def __init__(self, path_or_paths: Union[str, Path, Sequence[Union[str, Path]]]) -> None:
        paths: Sequence[Union[str, Path]]
        if isinstance(path_or_paths, (str, Path)):
            paths = [path_or_paths]
        else:
            paths = list(path_or_paths)
        if not paths:
            raise ValueError("NdjsonFileFeed needs at least one path")
        self._paths = [Path(p) for p in paths]

    def _file_events(self, path: Path) -> Iterator[Event]:
        previous: Optional[tuple[int, int]] = None
        with path.open("r", encoding="utf-8") as handle:
            for lineno, line in enumerate(handle, start=1):
                line = line.strip()
                if not line:
                    continue
                try:
                    row = json.loads(line, parse_constant=_refuse_json_constant)
                except ValueError as err:
                    raise ValueError(f"{path}:{lineno}: not JSON: {err}") from err
                if not isinstance(row, dict):
                    raise ValueError(f"{path}:{lineno}: expected a JSON object")
                if row.get("k") == "cursor":
                    continue  # paging machinery, not an event
                try:
                    ev = parse_event(row)
                except ValueError as err:
                    raise ValueError(f"{path}:{lineno}: {err}") from err
                key = (availability_ts(ev), KIND_ORDER[ev.k])
                if previous is not None and key < previous:
                    raise ValueError(
                        f"{path}:{lineno}: availability went backwards "
                        f"({key} after {previous}); save each kind to its own file"
                    )
                previous = key
                yield ev

    def __iter__(self) -> Iterator[Event]:
        return merge_events(self._file_events(path) for path in self._paths)
