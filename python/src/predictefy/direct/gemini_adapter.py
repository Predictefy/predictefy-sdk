"""Direct Gemini HMAC-SHA384 private REST authentication and limit order adapter."""
from __future__ import annotations

import base64
import hmac
import importlib
import re
import threading
from collections.abc import Callable, Mapping
from decimal import Decimal
from fractions import Fraction
from typing import Any, Literal

from ..native_signer import ABI_VERSION, RECORD_LEN, _wipe
from ._adapter import CachedSigner, check, check_min_order_size, price_units, protected, quantity, receipt, wire
from .market_spec import MAX_SAFE_INTEGER, MarketExecutionSpecPayload
from .session import OrderResult, VenueRequest, VenueResponse
from .wal import DirectOrder, Fill

_ORDER_PATH = "/v1/prediction-markets/order"
_CANCEL_PATH = "/v1/prediction-markets/order/cancel"
_MAX_PAYLOAD_BYTES = 64 * 1024
_GEMINI_HEADERS = ("X-GEMINI-APIKEY", "X-GEMINI-PAYLOAD", "X-GEMINI-SIGNATURE")
_HEX_SHA384_RE = re.compile(r"\A[0-9a-f]{96}\Z")
_SYMBOL_RE = re.compile(r"\AGEMI-[A-Za-z0-9-]+\Z")
_ACCOUNT_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\Z")
_POSITIVE_INT_RE = re.compile(r"\A[1-9][0-9]*\Z")
_TIF_VALUES = ("good-til-cancel", "immediate-or-cancel", "fill-or-kill")
_ACCEPTED_STATUSES = frozenset(("", "open", "active", "partially_filled", "filled"))
_FILL_REQUIRED_STATUSES = frozenset(("filled", "partially_filled"))
_CANCELED_STATUSES = frozenset(("canceled", "cancelled"))
_REJECTED_STATUSES = frozenset(("rejected", "failed"))


def _plain_decimal_str(value: int | float) -> str:
    if int(value) == value:
        return str(int(value))
    text = format(Decimal(str(value)), "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def _price_units_str(units: int) -> str:
    check(type(units) is int and 0 < units < 10000)
    whole, frac = divmod(units, 10000)
    if frac == 0:
        return str(whole)
    return f"{whole}.{frac:04d}".rstrip("0")


def _validate_gemini_headers(raw: Any, api_key: str, encoded_payload: str) -> dict[str, str]:
    check(isinstance(raw, Mapping) and set(raw.keys()) == set(_GEMINI_HEADERS))
    key, payload, sig = (raw[name] for name in _GEMINI_HEADERS)
    check(type(key) is str and type(payload) is str and type(sig) is str)
    check(key == api_key and payload == encoded_payload)
    check(bool(_HEX_SHA384_RE.fullmatch(sig)))
    return {
        "X-GEMINI-APIKEY": key,
        "X-GEMINI-PAYLOAD": payload,
        "X-GEMINI-SIGNATURE": sig,
    }


def _extract_symbol(market_id: str, extra: Mapping[str, Any] | None) -> str:
    explicit = extra.get("symbol") if extra else None
    if explicit is not None:
        check(type(explicit) is str and bool(_SYMBOL_RE.fullmatch(explicit)))
        return explicit
    symbol = market_id[5:] if market_id.startswith("gemi-") else market_id
    check(type(symbol) is str and bool(_SYMBOL_RE.fullmatch(symbol)))
    return symbol


def _extract_outcome(outcome_id: str, extra: Mapping[str, Any] | None) -> str:
    explicit = extra.get("outcome") if extra else None
    if explicit is not None:
        check(type(explicit) is str and explicit.lower() in ("yes", "no"))
    lower = outcome_id.lower()
    if lower in ("yes", "no"):
        outcome = lower
    else:
        parts = outcome_id.split(":")
        check(len(parts) == 4 and parts[0] == "GEMI" and bool(parts[1]) and bool(parts[2]))
        check(parts[3] in ("yes", "no"))
        outcome = parts[3]
    if explicit is not None:
        check(explicit.lower() == outcome)
    return outcome


def _parse_positive_order_id_str(raw_id: Any) -> int:
    check(type(raw_id) is str and len(raw_id) <= 16 and bool(_POSITIVE_INT_RE.fullmatch(raw_id)))
    order_id = int(raw_id)
    check(0 < order_id <= MAX_SAFE_INTEGER)
    return order_id


def _parse_order_id(raw_id: Any) -> str:
    if type(raw_id) is int:
        check(0 < raw_id <= MAX_SAFE_INTEGER)
        return str(raw_id)
    if type(raw_id) is str:
        _parse_positive_order_id_str(raw_id)
        return raw_id
    raise ValueError("Invalid venue data")


class GeminiDirectAdapter(CachedSigner):
    """Sign Gemini prediction-market requests with HMAC-SHA384. Call close() to wipe secrets.

    ``nonce_mode`` must match the nonce setting of the API key, because Gemini refuses the wrong one.
    "timestamp" sends the current Unix time in seconds, which must be within 30 seconds of Gemini's
    clock. "incremental" sends milliseconds that rise with every request.
    See https://developer.gemini.com/authentication/api-key
    """

    venue = "gemini"
    __slots__ = (
        "_api_key", "_secret", "_account", "_time_in_force", "_maker_or_cancel",
        "_nonce_mode", "_last_nonce", "_nonce_lock",
    )

    def __init__(
        self,
        *,
        api_key: str,
        api_secret: str,
        account: str | None = None,
        origin: str = "https://api.gemini.com",
        native_signer: Any = None,
        now_ms: Callable[[], int] | None = None,
        time_in_force: Literal["good-til-cancel", "immediate-or-cancel", "fill-or-kill"] = "good-til-cancel",
        maker_or_cancel: bool = False,
        nonce_mode: Literal["timestamp", "incremental"] = "timestamp",
    ) -> None:
        super().__init__(origin, now_ms)
        self._api_key = ""
        self._secret = bytearray()
        self._account: str | None = None
        self._time_in_force = "good-til-cancel"
        self._maker_or_cancel = False
        self._nonce_mode = "timestamp"
        self._last_nonce = 0
        self._nonce_lock = threading.Lock()
        self._initialize(api_key, api_secret, account, time_in_force, maker_or_cancel, nonce_mode, native_signer)

    @protected("Invalid Gemini credentials")
    def _initialize(
        self,
        api_key: str,
        api_secret: str,
        account: str | None,
        time_in_force: str,
        maker_or_cancel: bool,
        nonce_mode: str,
        signer: Any,
    ) -> None:
        try:
            check(type(api_key) is str and 0 < len(api_key) <= 4096)
            check(type(api_secret) is str and 0 < len(api_secret) <= 4096 and bool(api_secret.strip()))
            check(all(0x21 <= ord(ch) <= 0x7E for ch in api_key))
            check(not any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in api_secret))
            if account is not None:
                check(type(account) is str and bool(_ACCOUNT_RE.fullmatch(account)))
            check(type(time_in_force) is str and time_in_force in _TIF_VALUES)
            check(type(maker_or_cancel) is bool)
            if maker_or_cancel:
                check(time_in_force == "good-til-cancel")
            check(type(nonce_mode) is str and nonce_mode in ("timestamp", "incremental"))
            self._nonce_mode = nonce_mode
            self._api_key = api_key
            self._secret = bytearray(api_secret.encode("utf-8"))
            self._account = account
            self._time_in_force = time_in_force
            self._maker_or_cancel = maker_or_cancel
            self._load_native(signer, api_key, api_secret)
            if self._native is not None:
                _wipe(self._secret)
        except Exception:
            self.close()
            raise

    def _load_native(self, signer: Any, api_key: str, api_secret: str) -> None:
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
            signer = getattr(module, "GeminiSigner", False)
        if signer is not False:
            self._owned = callable(signer)
            self._native = signer(api_key, api_secret) if self._owned else signer
            check(self._native is not None and callable(getattr(self._native, "sign_payload", None)))

    def _next_nonce(self) -> int:
        now = self._timestamp()
        if self._nonce_mode == "timestamp":
            # Gemini checks this against its own clock, so two requests in one second may share it.
            check(now >= 1000)
            return now // 1000
        with self._nonce_lock:  # Sessions on different threads can share one adapter.
            nonce = max(now, self._last_nonce + 1)
            check(nonce <= MAX_SAFE_INTEGER)
            self._last_nonce = nonce
        return nonce

    @protected("Gemini request signing failed")
    def _request(self, path: str, fields: dict[str, Any]) -> VenueRequest:
        payload: dict[str, Any] = {"request": path, "nonce": self._next_nonce()}
        if self._account is not None:
            payload["account"] = self._account
        payload.update(fields)
        payload_json = wire(payload)
        payload_bytes = payload_json.encode("utf-8")
        check(0 < len(payload_bytes) <= _MAX_PAYLOAD_BYTES)
        encoded_payload = base64.b64encode(payload_bytes).decode("ascii")
        signer = self._native
        api_key = self._api_key
        secret = self._secret
        check(bool(api_key) and (signer is not None or bool(secret)))
        if signer is not None:
            raw = signer.sign_payload(payload_json)
            auth = _validate_gemini_headers(raw, api_key, encoded_payload)
        else:
            sig = hmac.digest(secret, encoded_payload.encode("ascii"), "sha384").hex()
            auth = {
                "X-GEMINI-APIKEY": api_key,
                "X-GEMINI-PAYLOAD": encoded_payload,
                "X-GEMINI-SIGNATURE": sig,
            }
        check(not self._closed)
        headers = {
            "Content-Type": "text/plain",
            "Content-Length": "0",
            **auth,
            "Cache-Control": "no-cache",
        }
        return VenueRequest("POST", path, headers, "")

    def sign_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
        self._ready()
        price = price_units(order, spec, self.venue, salt)
        check_min_order_size(order, spec)
        symbol = _extract_symbol(order.market_id, spec.extra)
        outcome = _extract_outcome(order.outcome_id, spec.extra)
        fields: dict[str, Any] = {
            "symbol": symbol,
            "orderType": "limit",
            "side": order.side,
            "quantity": _plain_decimal_str(order.size),
            "price": _price_units_str(price),
            "outcome": outcome,
            "timeInForce": self._time_in_force,
        }
        if self._maker_or_cancel:
            fields["makerOrCancel"] = True
        return self._request(_ORDER_PATH, fields)

    def sign_cancel(self, venue_order_id: str) -> VenueRequest:
        self._ready()
        order_id = _parse_positive_order_id_str(venue_order_id)
        return self._request(_CANCEL_PATH, {"orderId": order_id})

    def parse_order(self, response: VenueResponse) -> OrderResult:
        data = receipt(response)
        for bad_key in ("error", "errors", "reason"):
            check(data.get(bad_key) in (None, "", [], {}))
        result = data.get("result")
        status = data.get("status")
        check(status is None or type(status) is str)
        norm_status = status.lower() if status is not None else ""
        raw_filled = data.get("filledQuantity")
        filled = Fraction(0) if raw_filled in (None, "") else quantity(raw_filled)
        if norm_status in _REJECTED_STATUSES:
            check(result is None)
            check(data.get("orderId") in (None, "") and not filled)
            return OrderResult(False)
        if result is not None:
            check(type(result) is str and result.lower() == "ok")
        check(norm_status in _ACCEPTED_STATUSES or norm_status in _CANCELED_STATUSES)
        if norm_status in _FILL_REQUIRED_STATUSES:
            check(filled > 0)
        order_id = _parse_order_id(data.get("orderId"))
        fills: tuple[Fill, ...] = ()
        if filled > 0:
            avg_price = quantity(data.get("avgExecutionPrice"))
            check(0 < avg_price <= 1)
            fills = (Fill(order_id, float(filled), float(avg_price)),)
        if norm_status in _CANCELED_STATUSES:
            return OrderResult(bool(fills), order_id, fills)
        return OrderResult(True, order_id, fills)

    def parse_cancel(self, response: VenueResponse) -> bool:
        data = receipt(response)
        check(data.get("results") is None)
        result = data.get("result")
        if type(result) is not str:
            raise ValueError("Invalid venue data")
        norm = result.lower()
        if norm == "ok":
            for bad_key in ("error", "errors", "reason"):
                check(data.get(bad_key) in (None, "", []))
            return True
        if norm in _REJECTED_STATUSES or norm == "error":
            for field in ("error", "reason"):
                val = data.get(field)
                check(val is None or type(val) is str)
            return False
        raise ValueError("Invalid venue data")

    def close(self) -> None:
        if not self._closed:
            _wipe(self._secret)
            self._api_key = ""
            self._account = None
            self._release()
