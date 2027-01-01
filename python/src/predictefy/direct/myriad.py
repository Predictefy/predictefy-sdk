"""Direct Myriad BNB Chain adapter: BSC orderbook, USDT/USD1 balances, and HMAC orders."""
from __future__ import annotations

from collections import OrderedDict
from collections.abc import Callable, Mapping
import datetime as dt
from decimal import Decimal, InvalidOperation
from fractions import Fraction
import hmac
import json
import math
import re
import threading
from typing import Any
from urllib.parse import urlsplit

import httpx

from ..errors import NetworkError, PredictefyError, ValidationError, sanitize_error_detail
from ..native_signer import _wipe, keccak256
from . import _polymarket_signing as signing
from ._adapter import CachedSigner, check, check_min_order_size, protected, receipt, wire
from .market_spec import MAX_SAFE_INTEGER, MarketExecutionSpecPayload, _is_uint
from .session import OrderResult, VenueRequest, VenueResponse
from .wal import DirectOrder, _valid_id

MYRIAD_ORIGIN = "https://api-v2.myriadprotocol.com"
MYRIAD_BNB_RPC_URL = "https://bsc-dataseed.binance.org"
MYRIAD_BNB_CHAIN_ID = 56
MYRIAD_EXCHANGE_ADDRESS = "0xa0b6f8ef8EdB64f395018D1933f2273Ce9f0f16A"
MYRIAD_MANAGER_ADDRESS = "0xaB5591E280fF9Bf368DB60c3b775b5C7Ba5ea3dB"
MYRIAD_USDT_ADDRESS = "0x55d398326f99059fF775485246999027B3197955"
MYRIAD_USD1_ADDRESS = "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d"
MYRIAD_DOMAIN_NAME = "MyriadCTFExchange"
MYRIAD_DOMAIN_VERSION = "1"
MYRIAD_COLLATERAL_TOKENS: tuple[tuple[str, str, int], ...] = (
    ("USDT", MYRIAD_USDT_ADDRESS, 18),
    ("USD1", MYRIAD_USD1_ADDRESS, 18),
)

_UINT256_MAX = (1 << 256) - 1
_PRICE_SCALE = 10**18
_PRICE_TICK = 10**16
_KEY_HEX_RE = re.compile(r"\A(?:0x)?[0-9a-fA-F]{64}\Z")
_ORDER_HASH_RE = re.compile(r"\A0x[0-9a-fA-F]{64}\Z")
_SIG_HEX_RE = re.compile(r"\A0x[0-9a-fA-F]{130}\Z")
_UINT_RE = re.compile(r"\A(?:0|[1-9][0-9]*)\Z")
_HEX_UINT_RE = re.compile(r"\A0x[0-9a-fA-F]{1,64}\Z")
_METHOD_RE = re.compile(r"\A[A-Z]+\Z")
_DECIMAL_RE = re.compile(r"\A[0-9]+(?:\.[0-9]+)?\Z")
_ORDER_FIELDS = (
    ("trader", "address"), ("marketId", "uint256"), ("outcomeId", "uint8"), ("side", "uint8"),
    ("amount", "uint256"), ("price", "uint256"), ("minFillAmount", "uint256"),
    ("nonce", "uint256"), ("expiration", "uint256"),
)
_ORDER_KEYS = frozenset(name for name, _ in _ORDER_FIELDS)
_DOM_TYPEHASH = keccak256(b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
_ORD_TYPEHASH = keccak256(("Order(" + ",".join(f"{t} {n}" for n, t in _ORDER_FIELDS) + ")").encode("ascii"))
_DOMAIN_SEP = keccak256(
    _DOM_TYPEHASH
    + keccak256(MYRIAD_DOMAIN_NAME.encode("ascii"))
    + keccak256(MYRIAD_DOMAIN_VERSION.encode("ascii"))
    + signing._word(MYRIAD_BNB_CHAIN_ID)
    + signing._word(int(MYRIAD_EXCHANGE_ADDRESS, 16))
)
_ACCEPTED_STATUSES = frozenset(("", "open", "pending", "active", "partially_filled", "filled"))
_REJECTED_STATUSES = frozenset(("rejected", "failed"))
_CANCELED_STATUSES = frozenset(("canceled", "cancelled"))


def _utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _header_token(value: Any, max_len: int = 4096) -> bool:
    return type(value) is str and 0 < len(value) <= max_len and all(0x21 <= ord(ch) <= 0x7E for ch in value)


def _uint_str(value: Any, *, allow_zero: bool = True) -> str:
    if type(value) is int:
        check(0 <= value <= _UINT256_MAX and (allow_zero or value > 0))
        return str(value)
    if type(value) is str and _UINT_RE.fullmatch(value):
        parsed = int(value)
        check(0 <= parsed <= _UINT256_MAX and (allow_zero or parsed > 0))
        return str(parsed)
    raise ValueError("Invalid Myriad uint256 value")


def parse_myriad_market_id(market_id: str | int) -> int:
    """Parse a Myriad BSC OB market id (canonical or numeric) into its native uint marketId."""
    if type(market_id) is int:
        if 0 <= market_id <= MAX_SAFE_INTEGER:
            return market_id
        raise ValueError("Invalid Myriad market_id")
    if type(market_id) is not str or not market_id or market_id != market_id.strip():
        raise ValueError("Invalid Myriad market_id")
    raw = market_id[7:] if market_id.startswith("myriad:") else market_id
    parts = raw.split(":")
    if len(parts) == 1:
        native = parts[0]
    elif len(parts) == 2 and parts[0] == str(MYRIAD_BNB_CHAIN_ID):
        native = parts[1]
    elif len(parts) == 3 and parts[0] == "ob" and parts[1] == str(MYRIAD_BNB_CHAIN_ID):
        native = parts[2]
    else:
        raise ValueError("Myriad OB market_id must be myriad:ob:56:<id>, 56:<id>, or numeric")
    if not _UINT_RE.fullmatch(native):
        raise ValueError("Myriad native market_id must be an unsigned integer")
    parsed = int(native)
    if parsed > MAX_SAFE_INTEGER:
        raise ValueError("Myriad native market_id exceeds safe integer range")
    return parsed


def parse_myriad_outcome_id(outcome_id: str | int, *, expected_market_id: int | None = None) -> int:
    """Parse a Myriad OB outcome id into 0 (YES) or 1 (NO)."""
    if type(outcome_id) is int:
        if outcome_id in (0, 1):
            return outcome_id
        raise ValueError("Myriad OB outcome_id must be 0 or 1")
    if type(outcome_id) is not str or not outcome_id or outcome_id != outcome_id.strip():
        raise ValueError("Myriad OB outcome_id must be 0 or 1")
    raw = outcome_id[7:] if outcome_id.startswith("myriad:") else outcome_id
    parts = raw.split(":")
    if len(parts) == 1:
        idx_str = parts[0]
    elif len(parts) == 3 and parts[0] == str(MYRIAD_BNB_CHAIN_ID):
        market_num = parse_myriad_market_id(parts[1])
        if expected_market_id is not None and market_num != expected_market_id:
            raise ValueError("Myriad outcome_id market does not match market_id")
        idx_str = parts[2]
    elif len(parts) == 4 and parts[0] == "ob" and parts[1] == str(MYRIAD_BNB_CHAIN_ID):
        market_num = parse_myriad_market_id(parts[2])
        if expected_market_id is not None and market_num != expected_market_id:
            raise ValueError("Myriad outcome_id market does not match market_id")
        idx_str = parts[3]
    else:
        raise ValueError("Myriad OB outcome_id must be 0, 1, or myriad:ob:56:<id>:0|1")
    if idx_str not in ("0", "1"):
        raise ValueError("Myriad OB outcome_id must be 0 or 1")
    return int(idx_str)


def build_myriad_canonical_request(
    timestamp_seconds: int, method: str, path_with_query: str, raw_body: str = "",
) -> str:
    """Build Myriad's exact HMAC input: timestamp.METHOD.path+query.rawBody."""
    if type(timestamp_seconds) is not int or not 0 < timestamp_seconds <= MAX_SAFE_INTEGER:
        raise ValueError("Myriad timestamp_seconds must be a positive integer")
    if type(method) is not str:
        raise ValueError("Myriad method must be a string")
    verb = method.upper()
    if not _METHOD_RE.fullmatch(verb):
        raise ValueError("Myriad request method is invalid")
    if (
        type(path_with_query) is not str or not path_with_query.startswith("/")
        or path_with_query.startswith("//") or "#" in path_with_query
        or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in path_with_query)
    ):
        raise ValueError("Myriad signed path must start with one slash and contain no fragment")
    if type(raw_body) is not str:
        raise ValueError("Myriad raw_body must be a string")
    return f"{timestamp_seconds}.{verb}.{path_with_query}.{raw_body}"


def build_myriad_hmac_headers(
    *, api_key: str, api_secret: str | bytes | bytearray, method: str,
    path_with_query: str, timestamp_seconds: int, raw_body: str | None = None,
) -> dict[str, str]:
    """Build Myriad HMAC-SHA256 request headers without retaining caller secrets."""
    if not _header_token(api_key):
        raise ValueError("Invalid Myriad api_key")
    if isinstance(api_secret, str):
        if not api_secret or not api_secret.strip() or any(ord(c) < 0x20 or ord(c) == 0x7F for c in api_secret):
            raise ValueError("Invalid Myriad api_secret")
        secret_bytes = api_secret.encode("utf-8")
    elif isinstance(api_secret, (bytes, bytearray)) and len(api_secret) > 0:
        secret_bytes = bytes(api_secret)
    else:
        raise ValueError("Invalid Myriad api_secret")
    canonical = build_myriad_canonical_request(timestamp_seconds, method, path_with_query, "" if raw_body is None else raw_body)
    signature = hmac.digest(secret_bytes, canonical.encode("utf-8"), "sha256").hex()
    headers = {"accept": "application/json", "x-api-key": api_key, "x-api-timestamp": str(timestamp_seconds), "x-api-signature": signature}
    if raw_body is not None:
        headers["content-type"] = "application/json"
    return headers


def myriad_order_digest(order: Mapping[str, Any]) -> bytes:
    """Compute the EIP-712 digest for Myriad's 9-field BSC Order struct."""
    check(isinstance(order, Mapping) and set(order.keys()) == _ORDER_KEYS)
    trader = signing.address(order["trader"])
    check(int(trader, 16) != 0)
    outcome_id, side = order["outcomeId"], order["side"]
    check(type(outcome_id) is int and outcome_id in (0, 1) and type(side) is int and side in (0, 1))
    price = int(_uint_str(order["price"], allow_zero=False))
    check(0 < price <= _PRICE_SCALE and price % _PRICE_TICK == 0)
    body = b"".join((
        _ORD_TYPEHASH, signing._word(int(trader, 16)), signing._word(int(_uint_str(order["marketId"]))),
        signing._word(outcome_id), signing._word(side),
        signing._word(int(_uint_str(order["amount"], allow_zero=False))), signing._word(price),
        signing._word(int(_uint_str(order["minFillAmount"]))),
        signing._word(int(_uint_str(order["nonce"]))), signing._word(int(_uint_str(order["expiration"]))),
    ))
    return keccak256(b"\x19\x01" + _DOMAIN_SEP + keccak256(body))


def _verify_order_signature(digest: bytes, sig_hex: Any, expected_address: str) -> str:
    """Verify via secp256k1 ecrecover that sig_hex was signed by expected_address over digest."""
    check(type(sig_hex) is str and bool(_SIG_HEX_RE.fullmatch(sig_hex)))
    raw = bytes.fromhex(sig_hex[2:])
    r, s, v = int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:64], "big"), raw[64]
    check(0 < r < signing._N and 0 < s <= signing._N // 2 and v in (27, 28))
    y_sq = (pow(r, 3, signing._P) + 7) % signing._P
    y = pow(y_sq, (signing._P + 1) // 4, signing._P)
    check((y * y) % signing._P == y_sq)
    if (y & 1) != (v - 27):
        y = signing._P - y
    r_inv, z = pow(r, -1, signing._N), int.from_bytes(digest, "big") % signing._N
    qx, qy = signing._multiply((-z * r_inv) % signing._N, (r, y), (s * r_inv) % signing._N)
    recovered = "0x" + keccak256(signing._word(qx) + signing._word(qy))[-20:].hex()
    check(recovered.lower() == expected_address.lower())
    return "0x" + raw.hex()


def _wei_to_float(value: Any, decimals: int = 18) -> float | None:
    if type(value) is bool or value is None:
        return None
    if type(value) is int:
        if value < 0:
            return None
        raw = Decimal(value)
    elif type(value) is str and _UINT_RE.fullmatch(value.strip()):
        raw = Decimal(value.strip())
    else:
        return None
    try:
        scaled = float(raw / (Decimal(10) ** decimals))
    except (InvalidOperation, OverflowError):
        return None
    return scaled if math.isfinite(scaled) else None


def _parse_clob_levels(raw: Any, *, descending: bool) -> list[dict[str, float]]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ValidationError(status=502, code="VENUE_INVALID_RESPONSE", message="Malformed Myriad orderbook levels", exchange="myriad")
    levels: list[dict[str, float]] = []
    for item in raw:
        if isinstance(item, list) and len(item) >= 2:
            price, size = _wei_to_float(item[0], 18), _wei_to_float(item[1], 18)
        elif isinstance(item, Mapping):
            price = _wei_to_float(item.get("price"), 18)
            size = _wei_to_float(item.get("amount", item.get("size")), 18)
        else:
            continue
        if price is not None and 0.0 <= price <= 1.0 and size is not None and size > 0.0:
            levels.append({"price": price, "size": size})
    levels.sort(key=lambda row: row["price"], reverse=descending)
    return levels


def _validate_rpc_url(url: Any) -> str:
    if type(url) is not str or not url.isascii() or any(ord(ch) < 0x20 or ord(ch) == 0x7F or ch.isspace() for ch in url):
        raise ValueError("Invalid Myriad rpc_url")
    parts = urlsplit(url)
    loopback = parts.hostname in ("localhost", "127.0.0.1", "::1")
    if (parts.scheme == "https" or (parts.scheme == "http" and loopback)) and bool(parts.hostname) and "@" not in parts.netloc and parts.port != 0 and not parts.fragment:
        return url
    raise ValueError("rpc_url must be https:// (or loopback http://)")


class MyriadDirectAdapter(CachedSigner):
    """Direct Myriad BSC adapter for orderbook reads, USDT/USD1 balances, and HMAC orders."""

    venue = "myriad"
    __slots__ = (
        "_key", "_address", "_api_key", "_api_secret", "_rpc_url", "_decimals",
        "_max_cached", "_orders", "_lock", "_transport", "_rpc_transport",
    )

    def __init__(
        self, *, private_key_hex: str, api_key: str, api_secret: str, address: str | None = None,
        origin: str = MYRIAD_ORIGIN, rpc_url: str = MYRIAD_BNB_RPC_URL, collateral_decimals: int = 18,
        max_cached_orders: int = 1024, native_signer: Any = None, now_ms: Callable[[], int] | None = None,
        transport: httpx.BaseTransport | None = None, rpc_transport: httpx.BaseTransport | None = None,
    ) -> None:
        super().__init__(origin, now_ms)
        self._key, self._address, self._api_key, self._api_secret = bytearray(), "", "", bytearray()
        self._rpc_url, self._decimals, self._max_cached = "", 18, 1024
        self._orders: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self._lock = threading.RLock()
        self._transport, self._rpc_transport = transport, rpc_transport
        self._initialize(private_key_hex, api_key, api_secret, address, rpc_url, collateral_decimals, max_cached_orders, native_signer)

    @protected("Invalid Myriad credentials")
    def _initialize(
        self, private_key_hex: str, api_key: str, api_secret: str, address: str | None,
        rpc_url: str, collateral_decimals: int, max_cached_orders: int, native_signer: Any,
    ) -> None:
        try:
            check(type(private_key_hex) is str and bool(_KEY_HEX_RE.fullmatch(private_key_hex)))
            check(_header_token(api_key))
            check(type(api_secret) is str and 0 < len(api_secret) <= 4096 and bool(api_secret.strip()) and not any(ord(c) < 0x20 or ord(c) == 0x7F for c in api_secret))
            check(type(collateral_decimals) is int and collateral_decimals == 18)
            check(type(max_cached_orders) is int and 1 <= max_cached_orders <= 100_000)
            check(native_signer in (None, False))
            self._rpc_url = _validate_rpc_url(rpc_url)
            self._key = bytearray.fromhex(private_key_hex[-64:])
            scalar = int.from_bytes(self._key, "big")
            check(0 < scalar < signing._N)
            pub = signing._multiply(scalar)
            derived = signing.address("0x" + keccak256(signing._word(pub[0]) + signing._word(pub[1]))[-20:].hex())
            check(address is None or signing.address(address) == derived)
            self._address, self._api_key = derived, api_key
            self._api_secret = bytearray(api_secret.encode("utf-8"))
            self._decimals, self._max_cached = collateral_decimals, max_cached_orders
        except Exception:
            self.close()
            raise

    @property
    def address(self) -> str:
        return self._address

    def _cache_order(self, order_hash: str, payload: dict[str, Any]) -> None:
        key = order_hash.lower()
        self._orders[key] = payload
        self._orders.move_to_end(key)
        while len(self._orders) > self._max_cached:
            self._orders.popitem(last=False)

    def _sign_order_with_hash(
        self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int,
    ) -> tuple[VenueRequest, str]:
        with self._lock:
            self._ready()
            check(self._decimals == 18)
            check(type(order) is DirectOrder and type(spec) is MarketExecutionSpecPayload)
            check(all(_valid_id(v, 512) for v in (order.id, order.market_id, order.outcome_id)))
            check(order.side in ("buy", "sell") and _is_uint(salt))
            check(type(spec.version) is int and spec.version == 1 and spec.venue == self.venue)
            check(spec.market_id == order.market_id and spec.outcome_id == order.outcome_id)
            check(type(order.price) in (int, float) and math.isfinite(order.price) and 0 < order.price < 1)
            check(type(order.size) in (int, float) and math.isfinite(order.size) and 0 < order.size <= MAX_SAFE_INTEGER)
            check(type(spec.tick_size) is str and bool(_DECIMAL_RE.fullmatch(spec.tick_size)))
            check_min_order_size(order, spec)

            px_frac, tick_frac = Fraction(str(order.price)), Fraction(spec.tick_size)
            check(tick_frac > 0 and (px_frac % tick_frac) == 0)
            px_wei_frac = px_frac * _PRICE_SCALE
            check(px_wei_frac.denominator == 1)
            px_wei = int(px_wei_frac)
            check(0 < px_wei <= _PRICE_SCALE and px_wei % _PRICE_TICK == 0)
            amount_frac = Fraction(str(order.size)) * (10**self._decimals)
            check(amount_frac.denominator == 1 and 0 < int(amount_frac) <= _UINT256_MAX)

            market_id = parse_myriad_market_id(order.market_id)
            outcome_id = parse_myriad_outcome_id(order.outcome_id, expected_market_id=market_id)
            raw_order: dict[str, Any] = {
                "trader": self._address, "marketId": str(market_id), "outcomeId": outcome_id,
                "side": 0 if order.side == "buy" else 1, "amount": str(int(amount_frac)),
                "price": str(px_wei), "minFillAmount": "0", "nonce": str(salt), "expiration": "0",
            }
            digest = myriad_order_digest(raw_order)
            sig = "0x" + signing.sign(self._key, digest).hex()
            order_hash = "0x" + digest.hex()
            cancel_payload = {"order": raw_order, "signature": sig, "network_id": MYRIAD_BNB_CHAIN_ID}
            raw_body = wire({**cancel_payload, "time_in_force": "GTC"})
            ts_sec = self._timestamp() // 1000
            check(ts_sec > 0)
            headers = build_myriad_hmac_headers(
                api_key=self._api_key, api_secret=self._api_secret, method="POST",
                path_with_query="/orders", timestamp_seconds=ts_sec, raw_body=raw_body,
            )
            self._cache_order(order_hash, cancel_payload)
            return VenueRequest("POST", "/orders", headers, raw_body), order_hash

    def sign_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
        return self._sign_order_with_hash(order, spec, salt)[0]

    def parse_order(self, response: VenueResponse, *, expected_order_hash: str | None = None) -> OrderResult:
        raw = receipt(response)
        data = raw.get("data") if isinstance(raw.get("data"), Mapping) else raw
        check(isinstance(data, Mapping))
        for bad in ("error", "errors", "reason"):
            check(data.get(bad) in (None, "", [], {}))
        status_raw = data.get("status")
        check(status_raw is None or type(status_raw) is str)
        status = status_raw.lower() if isinstance(status_raw, str) else ""
        order_hash = data.get("orderHash")
        if status in _REJECTED_STATUSES:
            check(order_hash in (None, ""))
            return OrderResult(False)
        check(status in _ACCEPTED_STATUSES and type(order_hash) is str and bool(_ORDER_HASH_RE.fullmatch(order_hash)))
        if expected_order_hash is not None:
            check(type(expected_order_hash) is str and bool(_ORDER_HASH_RE.fullmatch(expected_order_hash)))
            check(order_hash.lower() == expected_order_hash.lower())
        return OrderResult(True, order_hash)

    def _stored_order(self, raw_order: Any) -> dict[str, Any]:
        check(isinstance(raw_order, Mapping))
        trader = signing.address(raw_order.get("trader"))
        check(trader.lower() == self._address.lower())
        outcome_raw, side_raw = raw_order.get("outcomeId"), raw_order.get("side")
        outcome_id = outcome_raw if type(outcome_raw) is int else (int(outcome_raw) if outcome_raw in ("0", "1") else -1)
        side = side_raw if type(side_raw) is int else (int(side_raw) if side_raw in ("0", "1") else -1)
        check(outcome_id in (0, 1) and side in (0, 1))
        return {
            "trader": trader, "marketId": _uint_str(raw_order.get("marketId")),
            "outcomeId": outcome_id, "side": side,
            "amount": _uint_str(raw_order.get("amount"), allow_zero=False),
            "price": _uint_str(raw_order.get("price"), allow_zero=False),
            "minFillAmount": _uint_str(raw_order.get("minFillAmount", "0")),
            "nonce": _uint_str(raw_order.get("nonce")),
            "expiration": _uint_str(raw_order.get("expiration", "0")),
        }

    def _load_order_for_cancel(self, venue_order_id: str, *, transport: httpx.BaseTransport | None = None, timeout: float = 15.0) -> dict[str, Any]:
        path = f"/orders/{venue_order_id}"
        with self._lock:
            self._ready()
            ts_sec = self._timestamp() // 1000
            check(ts_sec > 0)
            headers = build_myriad_hmac_headers(api_key=self._api_key, api_secret=self._api_secret, method="GET", path_with_query=path, timestamp_seconds=ts_sec, raw_body=None)
        raw = receipt(self._http_send(VenueRequest("GET", path, headers, None), transport=transport, timeout=timeout))
        data = raw.get("data") if isinstance(raw.get("data"), Mapping) else raw
        check(isinstance(data, Mapping) and all(data.get(bad) in (None, "", [], {}) for bad in ("error", "errors", "reason")))
        if data.get("networkId") is not None:
            check(type(data["networkId"]) is not bool and str(data["networkId"]) == str(MYRIAD_BNB_CHAIN_ID))
        if data.get("orderHash") is not None:
            check(type(data["orderHash"]) is str and data["orderHash"].lower() == venue_order_id.lower())
        order = self._stored_order(data.get("order"))
        digest = myriad_order_digest(order)
        check(("0x" + digest.hex()).lower() == venue_order_id.lower())
        sig = _verify_order_signature(digest, data.get("signature"), self._address)
        return {"order": order, "signature": sig, "network_id": MYRIAD_BNB_CHAIN_ID}

    def sign_cancel(self, venue_order_id: str, *, order_payload: Mapping[str, Any] | None = None, transport: httpx.BaseTransport | None = None, timeout: float = 15.0) -> VenueRequest:
        check(type(venue_order_id) is str and bool(_ORDER_HASH_RE.fullmatch(venue_order_id)))
        with self._lock:
            self._ready()
            payload = dict(order_payload) if order_payload is not None else self._orders.get(venue_order_id.lower())
        if payload is None:
            payload = self._load_order_for_cancel(venue_order_id, transport=transport, timeout=timeout)
        else:
            check(isinstance(payload, Mapping) and isinstance(payload.get("order"), Mapping) and payload.get("network_id") == MYRIAD_BNB_CHAIN_ID)
            order = self._stored_order(payload["order"])
            digest = myriad_order_digest(order)
            check(("0x" + digest.hex()).lower() == venue_order_id.lower())
            sig = _verify_order_signature(digest, payload.get("signature"), self._address)
            payload = {"order": order, "signature": sig, "network_id": MYRIAD_BNB_CHAIN_ID}
        with self._lock:
            self._ready()
            raw_body, path, ts_sec = wire(dict(payload)), f"/orders/{venue_order_id}", self._timestamp() // 1000
            check(ts_sec > 0)
            headers = build_myriad_hmac_headers(api_key=self._api_key, api_secret=self._api_secret, method="DELETE", path_with_query=path, timestamp_seconds=ts_sec, raw_body=raw_body)
            return VenueRequest("DELETE", path, headers, raw_body)

    def parse_cancel(self, response: VenueResponse, *, expected_order_id: str | None = None) -> bool:
        raw = receipt(response)
        data = raw.get("data") if isinstance(raw.get("data"), Mapping) else raw
        check(isinstance(data, Mapping) and type(data.get("status")) is str)
        status = data["status"].lower()
        order_hash = data.get("orderHash")
        if order_hash is not None:
            check(type(order_hash) is str and bool(_ORDER_HASH_RE.fullmatch(order_hash)))
            if expected_order_id is not None:
                check(order_hash.lower() == expected_order_id.lower())
        if status in _CANCELED_STATUSES:
            for bad in ("error", "errors", "reason"):
                check(data.get(bad) in (None, "", [], {}))
            with self._lock:
                if order_hash is not None:
                    self._orders.pop(order_hash.lower(), None)
                if expected_order_id is not None:
                    self._orders.pop(expected_order_id.lower(), None)
            return True
        if status in _REJECTED_STATUSES:
            return False
        raise ValueError("Invalid Myriad cancel response")

    def _http_send(
        self, request: VenueRequest, *, transport: httpx.BaseTransport | None = None, timeout: float = 15.0,
    ) -> VenueResponse:
        chosen = transport if transport is not None else self._transport
        try:
            with httpx.Client(transport=chosen, follow_redirects=False, timeout=timeout) as client:
                resp = client.request(request.method, f"{self.origin}{request.path}", headers=dict(request.headers), content=request.body)
        except Exception as exc:
            detail = sanitize_error_detail(
                {"code": "VENUE_NETWORK_ERROR", "message": str(exc)}, self._api_key, 0,
                extra_secrets=(bytes(self._api_secret).decode("utf-8", errors="ignore"),),
            )
            raise NetworkError(status=0, code="VENUE_NETWORK_ERROR", message=str((detail or {}).get("message", "Myriad request failed")), retryable=True, exchange="myriad") from None
        if 300 <= resp.status_code < 400:
            raise NetworkError(status=resp.status_code, code="VENUE_REDIRECT_REFUSED", message="Myriad redirected request; redirects are refused", retryable=False, exchange="myriad")
        if not 200 <= resp.status_code < 300:
            raise PredictefyError(status=resp.status_code, code="VENUE_HTTP_ERROR", message=f"Myriad HTTP error {resp.status_code}", retryable=resp.status_code in (429, 500, 502, 503, 504), exchange="myriad")
        return VenueResponse(resp.status_code, resp.content)

    def submit_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int, *, transport: httpx.BaseTransport | None = None, timeout: float = 15.0) -> OrderResult:
        """Sign and submit a Myriad BSC limit order directly via HMAC-SHA256."""
        req, expected_hash = self._sign_order_with_hash(order, spec, salt)
        return self.parse_order(self._http_send(req, transport=transport, timeout=timeout), expected_order_hash=expected_hash)

    def cancel_order(self, venue_order_id: str, *, order_payload: Mapping[str, Any] | None = None, transport: httpx.BaseTransport | None = None, timeout: float = 15.0) -> bool:
        """Sign and submit a Myriad BSC order cancellation directly via HMAC-SHA256."""
        req = self.sign_cancel(venue_order_id, order_payload=order_payload, transport=transport, timeout=timeout)
        return self.parse_cancel(self._http_send(req, transport=transport, timeout=timeout), expected_order_id=venue_order_id)

    def fetch_orderbook(
        self, market_id: str | int, outcome_id: int | str,
        *, transport: httpx.BaseTransport | None = None, timeout: float = 15.0,
    ) -> dict[str, Any]:
        """Read live BSC CLOB orderbook depth for a Myriad OB market and outcome (0 or 1)."""
        self._ready()
        native_market = parse_myriad_market_id(market_id)
        oid = parse_myriad_outcome_id(outcome_id, expected_market_id=native_market)
        path = f"/markets/{native_market}/orderbook?network_id={MYRIAD_BNB_CHAIN_ID}&outcome={oid}"
        resp = self._http_send(VenueRequest("GET", path, {"accept": "application/json"}, None), transport=transport, timeout=timeout)
        try:
            parsed = json.loads(resp.body.decode("utf-8"))
        except Exception:
            raise ValidationError(status=resp.status, code="VENUE_INVALID_RESPONSE", message="Myriad orderbook returned unreadable JSON", exchange="myriad") from None
        if not isinstance(parsed, Mapping):
            raise ValidationError(status=resp.status, code="VENUE_INVALID_RESPONSE", message="Malformed Myriad orderbook response", exchange="myriad")
        book = parsed.get("data") if isinstance(parsed.get("data"), Mapping) else parsed
        if not isinstance(book, Mapping) or book.get("error") not in (None, ""):
            raise ValidationError(status=resp.status, code="VENUE_INVALID_RESPONSE", message="Myriad orderbook payload reported an error", exchange="myriad")
        return {
            "venue": "myriad", "networkId": MYRIAD_BNB_CHAIN_ID,
            "marketId": f"myriad:ob:{MYRIAD_BNB_CHAIN_ID}:{native_market}",
            "outcomeId": f"myriad:ob:{MYRIAD_BNB_CHAIN_ID}:{native_market}:{oid}",
            "bids": _parse_clob_levels(book.get("bids"), descending=True),
            "asks": _parse_clob_levels(book.get("asks"), descending=False),
            "asOf": _utc_now_iso(),
        }

    def _rpc_call(self, method: str, params: list[Any], *, rpc_transport: httpx.BaseTransport | None = None, timeout: float = 15.0) -> Any:
        chosen = rpc_transport if rpc_transport is not None else self._rpc_transport
        try:
            with httpx.Client(transport=chosen, follow_redirects=False, timeout=timeout) as client:
                resp = client.post(
                    self._rpc_url, headers={"accept": "application/json", "content-type": "application/json"},
                    json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
                )
        except Exception:
            raise NetworkError(status=0, code="VENUE_RPC_ERROR", message=f"Myriad BSC RPC {method} request failed", retryable=True, exchange="myriad") from None
        if not 200 <= resp.status_code < 300:
            raise NetworkError(status=resp.status_code, code="VENUE_RPC_ERROR", message=f"Myriad BSC RPC HTTP error {resp.status_code}", retryable=resp.status_code in (429, 500, 502, 503, 504), exchange="myriad")
        try:
            payload = resp.json()
        except Exception:
            raise ValidationError(status=resp.status_code, code="VENUE_RPC_INVALID", message="Malformed Myriad BSC JSON-RPC response", exchange="myriad") from None
        if not isinstance(payload, Mapping) or payload.get("error") is not None or "result" not in payload:
            raise NetworkError(status=resp.status_code, code="VENUE_RPC_ERROR", message=f"Myriad BSC RPC {method} returned an error", retryable=True, exchange="myriad")
        return payload["result"]

    def fetch_balances(self, wallet_address: str | None = None, *, rpc_transport: httpx.BaseTransport | None = None, timeout: float = 15.0) -> list[dict[str, Any]]:
        """Read spendable BSC USDT and USD1 balances via JSON-RPC balanceOf."""
        self._ready()
        target = self._address if wallet_address is None else signing.address(wallet_address)
        chain_hex = self._rpc_call("eth_chainId", [], rpc_transport=rpc_transport, timeout=timeout)
        if type(chain_hex) is not str or not _HEX_UINT_RE.fullmatch(chain_hex) or int(chain_hex, 16) != MYRIAD_BNB_CHAIN_ID:
            raise ValidationError(status=400, code="VENUE_CHAIN_MISMATCH", message="Myriad RPC must point to BNB Smart Chain (chainId 56)", exchange="myriad")
        calldata, as_of, rows = f"0x70a08231{'0' * 24}{target[2:].lower()}", _utc_now_iso(), []
        for symbol, token_addr, decimals in MYRIAD_COLLATERAL_TOKENS:
            result = self._rpc_call("eth_call", [{"to": token_addr, "data": calldata}, "latest"], rpc_transport=rpc_transport, timeout=timeout)
            if type(result) is not str or not _HEX_UINT_RE.fullmatch(result):
                raise ValidationError(status=502, code="VENUE_INVALID_RESPONSE", message=f"Malformed Myriad {symbol} balanceOf response", exchange="myriad")
            raw_units = int(result, 16)
            amount = float(Decimal(raw_units) / (Decimal(10) ** decimals))
            if not math.isfinite(amount):
                raise ValidationError(status=502, code="VENUE_INVALID_RESPONSE", message=f"Myriad {symbol} balance overflow", exchange="myriad")
            rows.append({
                "venue": "myriad", "accountId": target, "currency": symbol, "tokenAddress": token_addr,
                "chainId": MYRIAD_BNB_CHAIN_ID, "kind": "cash", "total": amount, "available": amount,
                "locked": 0.0, "rawUnits": str(raw_units), "asOf": as_of,
            })
        return rows

    def close(self) -> None:
        with self._lock:
            if not self._closed:
                _wipe(self._key)
                _wipe(self._api_secret)
                self._api_key = ""
                self._orders.clear()
                self._release()
