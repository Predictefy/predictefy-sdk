"""Shared Direct wire validation and cached signer ownership."""
from __future__ import annotations

import importlib
import json
import re
import time
from collections.abc import Callable, Mapping
from decimal import Decimal
from fractions import Fraction
from functools import wraps
from typing import Any, ParamSpec, TypeVar
from urllib.parse import urlsplit

from ..native_signer import ABI_VERSION, RECORD_LEN
from .market_spec import MAX_SAFE_INTEGER, MarketExecutionSpecPayload, _is_uint
from .session import VenueResponse
from .wal import DirectOrder, _valid_id

_P = ParamSpec("_P")
_T = TypeVar("_T")
_DECIMAL = re.compile(r"[0-9]+(?:\.[0-9]+)?")
_LOOPBACK_HOSTS = frozenset(("localhost", "127.0.0.1", "::1"))


def validate_direct_origin(origin: Any) -> str:
    """Require an https:// origin, allowing plain http:// only on loopback hosts."""
    ok = False
    if type(origin) is str and origin.isascii() and not any(
        ord(ch) < 0x20 or ord(ch) == 0x7F or ch.isspace() for ch in origin
    ):
        try:
            parts = urlsplit(origin)
            port = parts.port
            scheme_ok = parts.scheme == "https" or (
                parts.scheme == "http" and parts.hostname in _LOOPBACK_HOSTS
            )
            ok = (
                scheme_ok
                and origin == f"{parts.scheme}://{parts.netloc}"
                and bool(parts.hostname)
                and "@" not in parts.netloc
                and port != 0
            )
        except ValueError:
            ok = False
    if not ok:
        raise ValueError(
            "origin must be an https:// origin (or loopback http://localhost, http://127.0.0.1, http://[::1])"
        )
    return origin


def check(condition: object) -> None:
    if not condition:
        raise ValueError("Invalid venue data")


def protected(message: str) -> Callable[[Callable[_P, _T]], Callable[_P, _T]]:
    """Drop even implicit exception chains from code handling credentials."""
    def decorate(fn: Callable[_P, _T]) -> Callable[_P, _T]:
        @wraps(fn)
        def call(*args: _P.args, **kwargs: _P.kwargs) -> _T:
            try:
                return fn(*args, **kwargs)
            except Exception:
                pass
            raise ValueError(message)
        return call
    return decorate


def required_id(value: Any) -> str:
    if type(value) is not str or not _valid_id(value, 512):
        raise ValueError("Invalid venue data")
    return value


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def wire(body: dict[str, Any]) -> str:
    return json.dumps(body, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def price_units(order: DirectOrder, spec: MarketExecutionSpecPayload, venue: str, salt: int) -> int:
    check(type(order) is DirectOrder and type(spec) is MarketExecutionSpecPayload)
    check(all(_valid_id(v, 512) for v in (order.id, order.market_id, order.outcome_id)))
    check(order.side in ("buy", "sell") and _is_uint(salt))
    check(type(spec.version) is int and spec.version == 1 and spec.venue == venue)
    check(spec.extra is None or isinstance(spec.extra, Mapping))
    check(spec.market_id == order.market_id and spec.outcome_id == order.outcome_id)
    check(type(order.price) in (int, float) and 0 < order.price < 1)
    check(type(order.size) in (int, float) and 0 < order.size <= MAX_SAFE_INTEGER)
    check(type(spec.tick_size) is str and len(spec.tick_size) <= 512 and _DECIMAL.fullmatch(spec.tick_size))
    tick = Fraction(spec.tick_size) * 10000
    price = Fraction(str(order.price)) * 10000
    check(tick.denominator == price.denominator == 1 and tick > 0 and price % tick == 0)
    return int(price)


def check_min_order_size(order: DirectOrder, spec: MarketExecutionSpecPayload) -> None:
    check(type(spec.min_order_size) is str and len(spec.min_order_size) <= 512 and _DECIMAL.fullmatch(spec.min_order_size))
    min_size = Fraction(spec.min_order_size)
    check(min_size > 0 and Fraction(str(order.size)) >= min_size)


def _unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result = dict(pairs)
    check(len(result) == len(pairs))
    return result


def _invalid_number(_: str) -> None:
    raise ValueError


@protected("Invalid venue response")
def receipt(response: VenueResponse) -> dict[str, Any]:
    # Only an explicit refusal can release a pending WAL reservation.
    check(type(response.status) is int and 200 <= response.status < 300 and type(response.body) is bytes)
    data = json.loads(response.body.decode(), object_pairs_hook=_unique,
                      parse_float=Decimal, parse_constant=_invalid_number)
    if type(data) is not dict:
        raise ValueError
    return data


def quantity(value: Any) -> Fraction:
    if type(value) is str:
        check(len(value) <= 512 and _DECIMAL.fullmatch(value))
        value = Decimal(value)
    if type(value) is Decimal:
        check(value.is_finite())
    check(type(value) in (int, Decimal) and 0 <= value <= MAX_SAFE_INTEGER)
    if value == 0:
        return Fraction(0)
    if type(value) is Decimal:
        check(value.adjusted() >= -323 and len(value.as_tuple().digits) <= 512)
    return Fraction(value)


class CachedSigner:
    """Borrow injected instances. Own signers built from a constructor or the optional module."""

    __slots__ = ("_native", "_owned", "_closed", "_now", "origin")

    def __init__(self, origin: str, clock: Callable[[], int] | None) -> None:
        self.origin = validate_direct_origin(origin)
        self._now = clock if clock is not None else now_ms
        self._native: Any = None
        self._owned = self._closed = False

    def __reduce__(self) -> Any:
        raise TypeError("Direct credentials cannot be serialized")

    def _load(self, signer: Any, name: str, method: str, key: bytearray) -> None:
        if signer is None:
            try:
                module = importlib.import_module("predictefy_exec_core")
            except (ImportError, OSError):
                return
            abi_version = getattr(module, "ABI_VERSION", None)
            record_len = getattr(module, "RECORD_LEN", None)
            if (
                type(abi_version) is not int or abi_version != ABI_VERSION
                or type(record_len) is not int or record_len != RECORD_LEN
            ):
                return
            signer = getattr(module, name, False)
        if signer is not False:
            self._owned = callable(signer)
            self._native = signer(key) if self._owned else signer
            check(self._native is not None and callable(getattr(self._native, method, None)))

    def _ready(self) -> None:
        if self._closed:
            raise RuntimeError("Venue adapter closed")

    @protected("Invalid signing timestamp")
    def _timestamp(self) -> int:
        value = self._now()
        check(not self._closed and _is_uint(value) and value > 0)
        return value

    @protected("Venue signer close failed")
    def _release(self) -> None:
        self._closed = True
        signer, self._native = self._native, None
        if self._owned and signer is not None:
            signer.close()
