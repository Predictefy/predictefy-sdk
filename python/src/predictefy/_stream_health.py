"""Arbitrage-lane liveness and content staleness (pure state, no I/O).

Two separate signals, matching the TypeScript SDK:

* Transport liveness: no arbitrage frame for ``silence_s`` means the publisher link
  is dead, so the client reconnects to obtain a fresh snapshot.
* Content staleness: frames still arrive but ``publishedAt`` has not advanced for
  ``stale_s``. The socket stays open; a ``stale`` status is emitted, then
  ``recovered`` once ``publishedAt`` moves forward again.

Times are the client's monotonic clock, so wall-clock skew cannot fake staleness.
"""

from __future__ import annotations

import re
import time
from datetime import datetime
from typing import Any, Optional, Tuple, Union

from ._stream_types import StreamArbitrageStatus

RECONNECT = "reconnect"
_FRACTION = re.compile(r"\.(\d+)")


def iso_seconds(value: Any) -> Optional[float]:
    """Parse an ISO-8601 instant (``Z`` allowed on Python 3.10) or return ``None``."""
    if not isinstance(value, str):
        return None
    # Python 3.10 parses only 3- or 6-digit fractions, so pad or truncate to microseconds.
    text = _FRACTION.sub(lambda m: "." + m.group(1)[:6].ljust(6, "0"), value, count=1)
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


class ArbitrageHealth:
    def __init__(self, silence_s: float, stale_s: float) -> None:
        self.silence_s = silence_s
        self.stale_s = stale_s
        self.reset(0.0)

    def reset(self, now: float) -> None:
        """Forget ``publishedAt`` history (a new arbitrage subscription)."""
        self.last_frame = now
        self.published: Optional[Tuple[float, str]] = None
        self.advanced_at = now
        self.stale = False
        #: Last arbitrage DATA frame; an ack proves the lane exists, not that it delivers.
        self.data_at: Optional[float] = None

    def touch(self, now: float) -> None:
        """Any arbitrage ack or frame proves the lane is alive."""
        self.last_frame = now

    def observe(self, published_at: Any, ts: int, now: float) -> Optional[StreamArbitrageStatus]:
        """Record a frame; return a ``recovered`` status when ``publishedAt`` advances."""
        self.touch(now)
        self.data_at = now
        if self.published is not None and published_at == self.published[1]:
            return None
        seconds = iso_seconds(published_at)
        if seconds is None or (self.published is not None and seconds <= self.published[0]):
            return None
        was_stale = self.stale
        self.published, self.advanced_at, self.stale = (seconds, published_at), now, False
        if was_stale:
            return StreamArbitrageStatus("recovered", "published_at_advanced", ts, published_at)
        return None

    def check(self, now: float) -> Union[str, StreamArbitrageStatus, None]:
        """``RECONNECT`` on silence, a ``stale`` status once when frozen, else ``None``."""
        if now - self.last_frame >= self.silence_s:
            return RECONNECT
        if self.published and not self.stale and now - self.advanced_at >= self.stale_s:
            self.stale = True
            ts = int(time.time() * 1000)
            return StreamArbitrageStatus("stale", "published_at_frozen", ts, self.published[1])
        return None
