"""Best-effort delivery of SDK volume observations.

Ported from the merged TypeScript core (``packages/sdk/src/volume-reporter.ts``).
Reporting only ever observes. It owns no trade requests, signers, or venue
credentials, and a failure here can never alter, block, or replay a trade.

``report()`` validates and enqueues synchronously. All transport work happens on
one daemon thread, so the caller's thread never performs network I/O. The queue
is bounded by count and bytes, drops the newest item when full, and every event
expires after 60 seconds. Delivery is at most one POST per 10 seconds per
reporter, and all reporters in one process share a 600-observation minute budget.
Network failures and 5xx answers get at most three attempts. A 429 keeps the
batch and pauses until ``Retry-After``, capped by the oldest entry's age. Other
4xx answers are dropped without retry.

Process exit never blocks more than about 150 ms: an ``atexit`` hook asks each
live reporter for one final bounded drain, then discards what remains undelivered.
Exactly-once delivery and crash-proof flushing are not promised.
"""

from __future__ import annotations

import atexit
import json
import math
import threading
import time
import weakref
from collections import deque
from datetime import timezone
from email.utils import parsedate_to_datetime
from types import MappingProxyType
from typing import Any, Callable, Deque, Dict, Optional, Tuple, TypedDict

import httpx

from .errors import _MaskedSecret, _has_forbidden_api_key_chars

from .volume_observations import SDK_VOLUME_LIMITS, build_sdk_volume_observation

#: Reporter bounds, in the same units the wire contract documents.
SDK_VOLUME_REPORTER_LIMITS = MappingProxyType(
    {
        "queue_items": 1000,
        "queue_bytes": 1024 * 1024,
        "event_age_ms": 60_000,
        "interval_ms": 10_000,
        "request_timeout_ms": 1_000,
        "attempts": 3,
        "backoff_ms": (100, 200),
        "flush_timeout_ms": 5_000,
        "exit_timeout_ms": 150,
        "response_bytes": 64 * 1024,
        "observations_per_minute": 600,
    }
)

_PATH = "/v1/sdk/volume-observations"

_QUEUE_ITEMS = SDK_VOLUME_REPORTER_LIMITS["queue_items"]
_QUEUE_BYTES = SDK_VOLUME_REPORTER_LIMITS["queue_bytes"]
_EVENT_AGE_S = SDK_VOLUME_REPORTER_LIMITS["event_age_ms"] / 1000.0
_INTERVAL_S = SDK_VOLUME_REPORTER_LIMITS["interval_ms"] / 1000.0
_REQUEST_TIMEOUT_S = SDK_VOLUME_REPORTER_LIMITS["request_timeout_ms"] / 1000.0
_BACKOFF_S = tuple(ms / 1000.0 for ms in SDK_VOLUME_REPORTER_LIMITS["backoff_ms"])
_FLUSH_TIMEOUT_MS = float(SDK_VOLUME_REPORTER_LIMITS["flush_timeout_ms"])
_EXIT_TIMEOUT_S = SDK_VOLUME_REPORTER_LIMITS["exit_timeout_ms"] / 1000.0
_RESPONSE_BYTES = SDK_VOLUME_REPORTER_LIMITS["response_bytes"]
_OBSERVATIONS_PER_MINUTE = SDK_VOLUME_REPORTER_LIMITS["observations_per_minute"]
_BUDGET_WINDOW_S = 60.0

_COUNTER_NAMES = (
    "sent",
    "dropped_full",
    "dropped_invalid",
    "rate_limited",
    "failed_batches",
    "dropped_expired",
    "dropped_shutdown",
)


class SdkVolumeCounters(TypedDict):
    """Detached counter snapshot. ``queued`` is current occupancy, including any in-flight batch."""

    queued: int
    sent: int
    dropped_full: int
    dropped_invalid: int
    rate_limited: int
    failed_batches: int
    dropped_expired: int
    dropped_shutdown: int


# ---------------------------------------------------------------------------
# Shared per-process observation budget
# ---------------------------------------------------------------------------

# Count attempts, including retries, across every reporter in this process so
# opening another client cannot bypass the intake allowance.
_observation_attempts: Deque[Tuple[float, int]] = deque()
_observation_lock = threading.Lock()


def _reserve_observations(now: float, count: int) -> bool:
    """Reserve one batch against the shared rolling 600-observations-per-minute budget."""
    with _observation_lock:
        cutoff = now - _BUDGET_WINDOW_S
        while _observation_attempts and _observation_attempts[0][0] <= cutoff:
            _observation_attempts.popleft()
        used = sum(entry_count for _, entry_count in _observation_attempts)
        if used + count > _OBSERVATIONS_PER_MINUTE:
            return False
        _observation_attempts.append((now, count))
        return True


def _reset_observation_budget() -> None:
    """Clear the shared budget. Internal hook for deterministic tests only."""
    with _observation_lock:
        _observation_attempts.clear()


# ---------------------------------------------------------------------------
# Process-exit registry
# ---------------------------------------------------------------------------

_pending: "weakref.WeakSet[SdkVolumeReporter]" = weakref.WeakSet()
_pending_lock = threading.Lock()
_atexit_registered = False


def _register(reporter: "SdkVolumeReporter") -> None:
    global _atexit_registered
    with _pending_lock:
        if not _atexit_registered:
            atexit.register(_shutdown_all)
            _atexit_registered = True
        _pending.add(reporter)


def _unregister(reporter: "SdkVolumeReporter") -> None:
    with _pending_lock:
        _pending.discard(reporter)


def _shutdown_all() -> None:
    """Drain every live reporter once, each bounded at about 150 ms."""
    with _pending_lock:
        reporters = list(_pending)
    for reporter in reporters:
        try:
            reporter.shutdown()
        except Exception:
            # Exit cleanup must never raise from an atexit handler.
            pass


# ---------------------------------------------------------------------------
# Internal records
# ---------------------------------------------------------------------------


class _Entry:
    """One validated, serialized observation held in the queue."""

    __slots__ = ("body", "size", "at", "event_id")

    def __init__(self, body: str, size: int, at: float, event_id: str) -> None:
        self.body = body
        self.size = size
        self.at = at
        self.event_id = event_id


class _Batch:
    """The head slice reserved for delivery. Entries stay in the queue until settled."""

    __slots__ = ("entries", "body", "failures", "retry_at")

    def __init__(self, entries: list, body: str) -> None:
        self.entries = entries
        self.body = body
        self.failures = 0
        self.retry_at = 0.0


class _Answer:
    """A bounded transport result. ``None`` answers mean a retryable network failure."""

    __slots__ = ("status", "retry_after", "body")

    def __init__(self, status: int, retry_after: Optional[str], body: Any) -> None:
        self.status = status
        self.retry_after = retry_after
        self.body = body


class _Flight:
    """One in-flight attempt. ``abandoned`` means a flush deadline expired under it."""

    __slots__ = ("batch", "abandoned")

    def __init__(self, batch: _Batch) -> None:
        self.batch = batch
        self.abandoned = False


class _UnownedTransport(httpx.BaseTransport):
    """Forward to a caller-supplied transport without taking ownership of it.

    The SDK must not close a transport the caller injected, because that transport
    may also serve the trading client. ``BaseTransport.close`` is a no-op here.
    """

    def __init__(self, inner: httpx.BaseTransport) -> None:
        self._inner = inner

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        return self._inner.handle_request(request)


def _parse_json(raw: bytes) -> Any:
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:
        return None


def _retry_after_seconds(header: Optional[str]) -> float:
    """Parse ``Retry-After`` (delta-seconds or HTTP-date) into seconds.

    A missing or unusable value falls back to one delivery interval, exactly like
    the TypeScript core and the SDK's own 429 handling.
    """
    if not header or not header.strip():
        return _INTERVAL_S
    try:
        seconds = float(header)
        if math.isfinite(seconds) and seconds >= 0:
            return seconds
    except ValueError:
        pass
    try:
        parsed = parsedate_to_datetime(header)
        if parsed is not None:
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            delay = parsed.timestamp() - time.time()
            if math.isfinite(delay):
                return max(0.0, delay)
    except (TypeError, ValueError, OverflowError, OSError):
        pass
    return _INTERVAL_S


def _accepted(body: Any, entries: list) -> bool:
    """True only for a receipts envelope that acknowledges every event ID."""
    if type(body) is not dict or body.get("success") is not True:
        return False
    data = body.get("data")
    if type(data) is not dict:
        return False
    receipts = data.get("observations")
    if type(receipts) is not list or len(receipts) != len(entries):
        return False
    for entry, receipt in zip(entries, receipts):
        if type(receipt) is not dict:
            return False
        if receipt.get("eventId") != entry.event_id:
            return False
        if receipt.get("status") != "alleged":
            return False
        if type(receipt.get("receivedAt")) is not str:
            return False
    return True


# ---------------------------------------------------------------------------
# Reporter
# ---------------------------------------------------------------------------


class SdkVolumeReporter:
    """Best-effort reporting only. It owns no trade requests, signers, or venue credentials.

    Args:
        api_key: Predictefy API key. A missing, empty, or whitespace-only key
            disables reporting entirely (nothing is queued and nothing is sent).
        base_url: API origin. The reporter posts to
            ``<base_url>/v1/sdk/volume-observations``. Must be ``http`` or ``https``
            without embedded credentials; an unusable origin disables reporting.
        transport: Optional ``httpx`` transport for tests or custom setups. The
            caller keeps ownership, and the SDK never closes it.
        clock: Optional monotonic clock in seconds. Tests inject a fake clock to
            advance pacing without waiting in real time.
    """

    def __init__(
        self,
        *,
        api_key: Optional[str] = None,
        base_url: str,
        transport: Optional[httpx.BaseTransport] = None,
        clock: Optional[Callable[[], float]] = None,
    ) -> None:
        key = (
            api_key
            if isinstance(api_key, str) and api_key and not _has_forbidden_api_key_chars(api_key)
            else None
        )
        self._api_key: Optional[_MaskedSecret] = _MaskedSecret(key) if key else None
        self._url = base_url.rstrip("/") + _PATH
        self._transport = transport
        self._clock = clock or time.monotonic
        self._enabled = bool(self._api_key) and self._usable_origin(self._url)

        self._condition = threading.Condition()
        self._queue: Deque[_Entry] = deque()
        self._bytes = 0
        self._closed = False
        self._stopping = False
        self._batch: Optional[_Batch] = None
        self._flight: Optional[_Flight] = None
        self._client: Optional[httpx.Client] = None
        self._thread: Optional[threading.Thread] = None
        self._next_post_at = 0.0
        self._pause_until = 0.0
        self._next_tick_at: Optional[float] = None
        self._flush_wanted = False
        self._tick_seq = 0
        self._counts: Dict[str, int] = {name: 0 for name in _COUNTER_NAMES}

    # Public surface ---------------------------------------------------------

    @property
    def counters(self) -> SdkVolumeCounters:
        """A detached counter snapshot. Reading it never blocks on transport."""
        with self._condition:
            snapshot: Dict[str, int] = dict(self._counts)
            snapshot["queued"] = len(self._queue)
        return snapshot  # type: ignore[return-value]

    def report(self, observation: Any) -> None:
        """Synchronous, bounded validation and enqueue. Never raises and never sends here."""
        try:
            if not self._enabled:
                return
            if self._closed:
                self._bump("dropped_shutdown")
                return
            snapshot = build_sdk_volume_observation(observation)
            if snapshot is None:
                self._bump("dropped_invalid")
                return
            body = json.dumps(snapshot, separators=(",", ":"), ensure_ascii=False)
            size = len(body.encode("utf-8"))
            with self._condition:
                if self._closed:
                    self._counts["dropped_shutdown"] += 1
                    return
                if len(self._queue) >= _QUEUE_ITEMS or self._bytes + size > _QUEUE_BYTES:
                    self._counts["dropped_full"] += 1
                    return
                now = self._now()
                self._queue.append(_Entry(body, size, now, snapshot["eventId"]))
                self._bytes += size
                if self._thread is None:
                    self._next_tick_at = now + _INTERVAL_S
                    self._thread = threading.Thread(
                        target=self._run, name="predictefy-volume-reporter", daemon=True
                    )
                    self._thread.start()
                self._condition.notify_all()
            _register(self)
        except Exception:
            # Reporting cannot throw into a trading path, ever.
            self._bump("dropped_invalid")

    def flush(self, timeout_ms: float = _FLUSH_TIMEOUT_MS) -> None:
        """Attempt one eligible batch or return at the deadline.

        Pacing still applies: a flush cannot post sooner than 10 seconds after the
        previous POST, and it cannot bypass a rate-limit pause. A flush whose
        deadline expires during an attempt abandons that attempt.
        """
        try:
            raw = float(timeout_ms)
            # A non-finite value (NaN, infinity) falls back to the default bound.
            ms = min(_FLUSH_TIMEOUT_MS, max(0.0, raw)) if math.isfinite(raw) else _FLUSH_TIMEOUT_MS
            if not self._queue or not self._enabled:
                return
            # The caller-facing bound is real time. Only pace scheduling uses the
            # injectable clock, so a fake clock can never stretch a flush wait.
            deadline = time.monotonic() + ms / 1000.0
            with self._condition:
                if self._stopping:
                    return
                start = self._tick_seq
                self._flush_wanted = True
                self._condition.notify_all()
                while True:
                    if self._tick_seq > start or not self._queue or self._stopping:
                        return
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        if self._flight is not None:
                            self._flight.abandoned = True
                            self._condition.notify_all()
                        return
                    self._condition.wait(remaining)
        except Exception:
            # Reporting cannot throw into callers.
            return

    def shutdown(self) -> None:
        """Close reporting and give one final batch about 150 ms to deliver."""
        if self._stopping:
            return
        try:
            with self._condition:
                if self._stopping:
                    return
                self._closed = True
                start = self._tick_seq
                # Process exit is bounded in real time, never by an injected clock.
                deadline = time.monotonic() + _EXIT_TIMEOUT_S
                self._flush_wanted = True
                self._condition.notify_all()
                while self._tick_seq == start and self._queue and not self._stopping:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        if self._flight is not None:
                            self._flight.abandoned = True
                        break
                    self._condition.wait(remaining)
        except Exception:
            pass
        finally:
            self.stop()

    def stop(self) -> None:
        """Immediate cleanup. Discards the queue and never waits for transport."""
        try:
            with self._condition:
                self._stopping = True
                self._closed = True
                if self._flight is not None:
                    self._flight.abandoned = True
                self._counts["dropped_shutdown"] += len(self._queue)
                self._queue.clear()
                self._batch = None
                self._bytes = 0
                client = self._client
                self._client = None
                self._condition.notify_all()
            if client is not None:
                try:
                    client.close()
                except Exception:
                    pass
            _unregister(self)
        except Exception:
            pass

    def __repr__(self) -> str:
        # Never include the API key or the raw URL in a debug representation.
        with self._condition:
            counts = dict(self._counts)
            queued = len(self._queue)
        return (
            "SdkVolumeReporter(queued={queued}, sent={sent}, failed_batches={failed})".format(
                queued=queued, sent=counts["sent"], failed=counts["failed_batches"]
            )
        )

    # Internals --------------------------------------------------------------

    def _now(self) -> float:
        return self._clock()

    def _bump(self, name: str) -> None:
        try:
            with self._condition:
                self._counts[name] += 1
        except Exception:
            # Counter bookkeeping must never surface to a caller.
            pass

    @staticmethod
    def _usable_origin(url: str) -> bool:
        try:
            from urllib.parse import urlsplit

            parts = urlsplit(url)
        except Exception:
            return False
        return (
            parts.scheme in ("http", "https")
            and bool(parts.hostname)
            and parts.username is None
            and parts.password is None
        )

    def _finish_locked(self) -> None:
        """The worker is about to exit: allow a later report to restart it."""
        self._thread = None
        self._next_tick_at = None
        self._condition.notify_all()

    def _drop_expired_locked(self, now: float) -> None:
        cutoff = now - _EVENT_AGE_S
        while self._queue and self._queue[0].at <= cutoff:
            entry = self._queue.popleft()
            self._bytes -= entry.size
            self._counts["dropped_expired"] += 1

    def _align_batch_locked(self) -> None:
        batch = self._batch
        if batch is not None and (not self._queue or batch.entries[0] is not self._queue[0]):
            self._batch = None

    def _eligible_at_locked(self) -> float:
        retry_at = self._batch.retry_at if self._batch is not None else 0.0
        return max(self._next_post_at, self._pause_until, retry_at)

    def _make_batch_locked(self) -> Optional[_Batch]:
        entries = []
        size = len(b'{"observations":[]}')
        for entry in self._queue:
            next_size = size + entry.size + (1 if entries else 0)
            if len(entries) == SDK_VOLUME_LIMITS["batch_items"]:
                break
            if next_size > SDK_VOLUME_LIMITS["batch_bytes"]:
                break
            entries.append(entry)
            size = next_size
        if not entries:
            return None
        body = '{"observations":[' + ",".join(entry.body for entry in entries) + "]}"
        batch = _Batch(entries, body)
        self._batch = batch
        return batch

    def _ensure_client(self) -> Optional[httpx.Client]:
        """Return the dedicated reporting client, building it outside the lock.

        A separate client means reporting can never consume the trading client's
        connection pool. Building it loads CA material, so it must not run while
        the reporter lock is held: a concurrent ``report()`` stays fast.
        """
        with self._condition:
            if self._client is not None:
                return self._client
            if self._stopping:
                return None
        try:
            transport: httpx.BaseTransport
            if self._transport is not None:
                transport = _UnownedTransport(self._transport)
            else:
                # No environment proxies: a reporting credential must not be routed
                # through a proxy the caller never chose for telemetry.
                transport = httpx.HTTPTransport(trust_env=False)
            client = httpx.Client(
                transport=transport,
                timeout=httpx.Timeout(_REQUEST_TIMEOUT_S),
                follow_redirects=False,
                trust_env=False,
            )
        except Exception:
            return None
        with self._condition:
            if self._stopping or self._client is not None:
                try:
                    client.close()
                except Exception:
                    pass
                return self._client
            self._client = client
        return client

    def _claim_unit(self) -> Tuple[bool, Optional[Tuple[_Flight, str]]]:
        """One worker decision. Returns ``(alive, unit)``.

        ``alive`` False means the worker should exit. A ``None`` unit means the
        worker should loop again (it waited, rescheduled, or counted a tick).
        """
        with self._condition:
            if self._stopping or not self._queue:
                self._finish_locked()
                return False, None
            now = self._now()
            self._drop_expired_locked(now)
            if not self._queue:
                self._finish_locked()
                return False, None
            self._align_batch_locked()

            flush = self._flush_wanted
            self._flush_wanted = False
            if flush:
                # A flush asks for one decision now, even when pacing refuses it.
                eligible_at = self._eligible_at_locked()
                if now < eligible_at:
                    self._tick_seq += 1
                    self._next_tick_at = max(now + _INTERVAL_S, eligible_at)
                    self._condition.notify_all()
                    return True, None
            else:
                wake_at = self._next_tick_at if self._next_tick_at is not None else now
                if now < wake_at:
                    self._condition.wait(wake_at - now)
                    return True, None
                eligible_at = self._eligible_at_locked()
                if now < eligible_at:
                    self._next_tick_at = max(now + _INTERVAL_S, eligible_at)
                    return True, None

            batch = self._batch
            if batch is None:
                batch = self._make_batch_locked()
                if batch is None:
                    self._finish_locked()
                    return False, None
            if not _reserve_observations(now, len(batch.entries)):
                # The shared minute budget refuses this batch; try on a later tick.
                self._tick_seq += 1
                self._next_tick_at = now + _INTERVAL_S
                self._condition.notify_all()
                return True, None
            self._next_post_at = now + _INTERVAL_S
            flight = _Flight(batch)
            self._flight = flight
            return True, (flight, batch.body)

    def _complete_locked(self, flight: _Flight, answer: Optional[_Answer]) -> None:
        try:
            self._flight = None
            if self._stopping:
                return
            batch = flight.batch
            if not self._queue or self._queue[0] is not batch.entries[0]:
                # stop() or expiry already discarded this batch.
                if self._batch is batch:
                    self._batch = None
                return
            if flight.abandoned:
                # A flush deadline expired under the attempt: drop it, like the
                # TypeScript core's aborted flight, and count a failed batch.
                self._remove_locked(len(batch.entries))
                self._batch = None
                self._counts["failed_batches"] += 1
                return
            now = self._now()
            if answer is not None and answer.status == 429:
                self._counts["rate_limited"] += 1
                remaining_age = max(0.0, batch.entries[0].at + _EVENT_AGE_S - now)
                delay = min(_retry_after_seconds(answer.retry_after), remaining_age)
                self._pause_until = now + delay
                return
            if answer is None or answer.status >= 500:
                batch.failures += 1
                if batch.failures <= len(_BACKOFF_S):
                    batch.retry_at = now + _BACKOFF_S[batch.failures - 1]
                    return
            self._remove_locked(len(batch.entries))
            self._batch = None
            if answer is not None and 400 <= answer.status < 500:
                self._counts["dropped_invalid"] += len(batch.entries)
            elif (
                answer is not None
                and answer.status == 202
                and _accepted(answer.body, batch.entries)
            ):
                self._counts["sent"] += len(batch.entries)
            else:
                self._counts["failed_batches"] += 1
        finally:
            self._tick_seq += 1
            retry_at = self._batch.retry_at if self._batch is not None else 0.0
            self._next_tick_at = max(self._now() + _INTERVAL_S, self._pause_until, retry_at)
            self._condition.notify_all()

    def _remove_locked(self, count: int) -> None:
        for _ in range(count):
            entry = self._queue.popleft()
            self._bytes -= entry.size

    def _send(self, client: Optional[httpx.Client], body: str) -> Optional[_Answer]:
        if client is None:
            # Treat a client-construction failure like a network failure: bounded retry.
            return None
        raw_key = self._api_key.reveal() if self._api_key is not None else ""
        headers = {
            "authorization": "Bearer " + raw_key,
            "content-type": "application/json",
            "accept": "application/json",
        }
        try:
            with client.stream(
                "POST", self._url, content=body.encode("utf-8"), headers=headers
            ) as response:
                status = response.status_code
                retry_after = response.headers.get("retry-after")
                if status != 202:
                    return _Answer(status, retry_after, None)
                chunks = []
                total = 0
                for chunk in response.iter_bytes():
                    total += len(chunk)
                    if total > _RESPONSE_BYTES:
                        # Oversized answers are malformed, not an acknowledgment.
                        return _Answer(status, retry_after, None)
                    chunks.append(chunk)
                return _Answer(status, retry_after, _parse_json(b"".join(chunks)))
        except httpx.TransportError:
            # DNS, connect, TLS, read, and timeout failures are retryable.
            return None
        except Exception:
            # A broken wrapper answer is not a transport failure and must not retry.
            return _Answer(0, None, None)

    def _run(self) -> None:
        try:
            while True:
                alive, unit = self._claim_unit()
                if not alive:
                    return
                if unit is None:
                    continue
                flight, body = unit
                answer = self._send(self._ensure_client(), body)
                with self._condition:
                    self._complete_locked(flight, answer)
        except Exception:
            # A reporter failure must never escape the daemon thread.
            try:
                with self._condition:
                    self._flight = None
                    self._finish_locked()
            except Exception:
                pass


__all__ = [
    "SDK_VOLUME_REPORTER_LIMITS",
    "SdkVolumeCounters",
    "SdkVolumeReporter",
]
