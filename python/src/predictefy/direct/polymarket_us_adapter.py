"""Direct Polymarket US Ed25519 request signing and limit order wire adapter."""
from __future__ import annotations

import base64
import importlib
import re
from collections.abc import Callable, Mapping
from fractions import Fraction
from typing import Any, Literal
from urllib.parse import quote

from ..native_signer import ABI_VERSION, RECORD_LEN, _STANDARD_B64_RE, _wipe
from ._adapter import CachedSigner, check, check_min_order_size, price_units, protected, quantity, receipt, required_id, wire
from .market_spec import MarketExecutionSpecPayload
from .session import OrderResult, VenueRequest, VenueResponse
from .wal import DirectOrder, Fill, _valid_id

_PM_US_HEADERS = ("X-PM-Access-Key", "X-PM-Timestamp", "X-PM-Signature")
_PM_US_SIG_RE = re.compile(r"\A[A-Za-z0-9+/]{85}[AQgw]==\Z")
_ORDER_PATH = "/v1/orders"
_MAX_CACHED_SLUGS = 4096
_INTENTS = {
    ("buy", "long"): "ORDER_INTENT_BUY_LONG",
    ("sell", "long"): "ORDER_INTENT_SELL_LONG",
    ("buy", "short"): "ORDER_INTENT_BUY_SHORT",
    ("sell", "short"): "ORDER_INTENT_SELL_SHORT",
}
_ACCEPTED_STATES = frozenset((
    "ORDER_STATE_PENDING_NEW", "ORDER_STATE_NEW", "ORDER_STATE_PENDING_REPLACE",
    "ORDER_STATE_PENDING_CANCEL", "ORDER_STATE_PENDING_RISK",
    "ORDER_STATE_PARTIALLY_FILLED", "ORDER_STATE_FILLED",
))
_NON_RESTING_STATES = frozenset(("ORDER_STATE_CANCELED", "ORDER_STATE_REPLACED", "ORDER_STATE_EXPIRED"))
_UNFILLED_STATES = frozenset(("ORDER_STATE_NEW", "ORDER_STATE_PENDING_NEW", "ORDER_STATE_PENDING_RISK"))
_ALL_STATES = _ACCEPTED_STATES | _NON_RESTING_STATES | frozenset(("ORDER_STATE_REJECTED",))
_FILL_TYPES = frozenset(("EXECUTION_TYPE_FILL", "EXECUTION_TYPE_PARTIAL_FILL"))
_OTHER_TYPES = frozenset((
    "EXECUTION_TYPE_NEW", "EXECUTION_TYPE_CANCELED", "EXECUTION_TYPE_REPLACE", "EXECUTION_TYPE_EXPIRED",
    "EXECUTION_TYPE_DONE_FOR_DAY", "EXECUTION_TYPE_REJECTED",
))


def _ed25519_module() -> Any:
    try:
        return importlib.import_module("cryptography.hazmat.primitives.asymmetric.ed25519").Ed25519PrivateKey
    except ImportError:
        return None


def _decode_ed25519_key(secret_b64: str) -> tuple[bytearray, bytes | None]:
    check(type(secret_b64) is str and bool(secret_b64) and len(secret_b64) <= 128)
    check(bool(_STANDARD_B64_RE.fullmatch(secret_b64)))
    raw = bytearray(base64.b64decode(secret_b64, validate=True))
    try:
        check(base64.b64encode(raw).decode("ascii") == secret_b64)
        check(len(raw) in (32, 64))
        seed = bytearray(raw[:32])
        expected_pub = bytes(raw[32:]) if len(raw) == 64 else None
        return seed, expected_pub
    finally:
        _wipe(raw)


def _validate_pm_us_headers(raw: Any, key_id: str, timestamp: str) -> dict[str, str]:
    check(isinstance(raw, Mapping) and set(raw.keys()) == set(_PM_US_HEADERS))
    access_key, ts, sig = (raw[name] for name in _PM_US_HEADERS)
    check(type(access_key) is str and type(ts) is str and type(sig) is str)
    check(access_key == key_id and ts == timestamp)
    check(len(sig) == 88 and bool(_PM_US_SIG_RE.fullmatch(sig)))
    decoded = base64.b64decode(sig, validate=True)
    check(len(decoded) == 64 and base64.b64encode(decoded).decode("ascii") == sig)
    return {"X-PM-Access-Key": access_key, "X-PM-Timestamp": ts, "X-PM-Signature": sig}


def _outcome_side(outcome_id: str, market_slug: str, market_id: str, extra: Mapping[str, Any] | None) -> str:
    explicit = extra.get("outcomeSide") if extra else None
    if explicit is not None:
        check(type(explicit) is str and explicit in ("long", "short"))
    long_ids = (f"{market_slug}:long", f"{market_id}:long")
    short_ids = (f"{market_slug}:short", f"{market_id}:short")
    if outcome_id in long_ids or outcome_id.lower() in ("long", "yes"):
        side = "long"
    elif outcome_id in short_ids or outcome_id.lower() in ("short", "no"):
        side = "short"
    else:
        raise ValueError("Invalid venue data")
    if explicit is not None:
        check(explicit == side)
    return side


def _validate_path(path: str) -> str:
    check(type(path) is str and path.startswith("/") and not path.startswith("//"))
    check("\\" not in path and "#" not in path)
    check(not any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in path))
    return path.partition("?")[0]


def _extract_consistent_id(
    data: dict[str, Any],
    order_obj: dict[str, Any] | None,
    keys: tuple[str, ...],
) -> str | None:
    found: str | None = None
    for container in (data, order_obj):
        if container is None:
            continue
        for key in keys:
            val = container.get(key)
            if val is None:
                continue
            checked = required_id(val)
            if found is None:
                found = checked
            else:
                check(found == checked)
    return found


def _outcome_price(raw: Any, intent: str | None) -> Fraction:
    """The venue states every price for YES, so a NO share costs the rest of the dollar."""
    check(intent in _INTENTS.values())
    assert intent is not None
    if type(raw) is dict:
        check(raw.get("currency") in (None, "USD"))
        raw = raw.get("value")
    price = quantity(raw)
    check(Fraction(1, 100) <= price <= Fraction(99, 100))
    return 1 - price if intent.endswith("_SHORT") else price


def _read_events(data: dict[str, Any], events: list[Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Check the documented execution events. Return the newest order snapshot and the fills."""
    snapshot: dict[str, Any] = {}
    fills: list[dict[str, Any]] = []
    total, seen = Fraction(0), {key: data[key] for key in ("id", "marketSlug", "intent") if data.get(key) is not None}
    for event in events:
        check(type(event) is dict and type(event.get("order")) is dict)
        snapshot, kind = event["order"], event.get("type")
        for key in ("id", "marketSlug", "intent"):
            check(snapshot.get(key) is None or seen.setdefault(key, snapshot[key]) == snapshot[key])
        shares = quantity(0 if event.get("lastShares") is None else event["lastShares"])
        check(shares > 0 if kind in _FILL_TYPES else (kind in _OTHER_TYPES and shares == 0))
        if kind in _FILL_TYPES:
            fills.append(event)
            total += shares
        check(snapshot.get("cumQuantity") is None or quantity(snapshot["cumQuantity"]) == total)
        if kind == "EXECUTION_TYPE_REJECTED":
            # Only a lone rejection with no sign of a trade releases the order's reservation.
            check(len(events) == 1 and event.get("tradeId") is None and event.get("lastPx") is None)
            check(snapshot.get("state") in (None, "ORDER_STATE_REJECTED"))
            snapshot = {**snapshot, "state": "ORDER_STATE_REJECTED"}
    return {**snapshot, **seen}, fills


def _fill_from_execution(entry: Any, fallback_id: str, intent: str | None) -> tuple[Fill, Fraction]:
    check(type(entry) is dict)
    raw_id = entry.get("execId")
    if raw_id is None:
        raw_id = entry.get("id")
    fill_id = fallback_id if raw_id is None else required_id(raw_id)
    raw_qty = entry.get("quantity")
    if raw_qty is None:
        raw_qty = entry.get("lastShares", entry.get("size"))
    qty = quantity(raw_qty)
    check(qty > 0)
    raw_price = next((entry[key] for key in ("lastPx", "price", "lastPrice") if entry.get(key) is not None), None)
    price = _outcome_price(raw_price, intent)
    return Fill(fill_id, float(qty), float(price)), qty


class PolymarketUsDirectAdapter(CachedSigner):
    """Sign Polymarket US requests locally with Ed25519. Call close() to wipe key material."""

    venue = "polymarket_us"
    needs_order_ids = True  # A new order's reply holds only the venue's ID, so DirectSession passes its own.
    __slots__ = ("_key_id", "_seed", "_ed25519_key", "_slugs", "_pending_slugs", "_pending_overflow")

    def __init__(
        self,
        *,
        api_key_id: str,
        api_secret_key: str,
        origin: str = "https://api.polymarket.us",
        native_signer: Any = None,
        now_ms: Callable[[], int] | None = None,
    ) -> None:
        super().__init__(origin, now_ms)
        self._key_id = ""
        self._seed = bytearray()
        self._ed25519_key: Any = None
        self._slugs: dict[str, str] = {}
        self._pending_slugs: dict[str, str] = {}
        self._pending_overflow = False
        self._initialize(api_key_id, api_secret_key, native_signer)
        if self._native is None and self._ed25519_key is None:
            self.close()
            raise RuntimeError("Polymarket US requires predictefy_exec_core or optional cryptography")

    @protected("Invalid Polymarket US credentials")
    def _initialize(self, key_id: str, secret_b64: str, signer: Any) -> None:
        try:
            check(type(key_id) is str and _valid_id(key_id, 512))
            check(all(0x21 <= ord(c) <= 0x7E for c in key_id))
            seed, expected_pub = _decode_ed25519_key(secret_b64)
            self._key_id = key_id
            self._seed = seed
            self._load_native(signer, key_id, secret_b64)
            if self._native is not None:
                _wipe(self._seed)
                return
            ed_cls = _ed25519_module()
            if ed_cls is None:
                return
            key = ed_cls.from_private_bytes(bytes(self._seed))
            if expected_pub is not None:
                check(key.public_key().public_bytes_raw() == expected_pub)
            self._ed25519_key = key
        except Exception:
            self.close()
            raise

    def _load_native(self, signer: Any, key_id: str, secret_b64: str) -> None:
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
            signer = getattr(module, "PolymarketUsSigner", False)
        if signer is not False:
            self._owned = callable(signer)
            self._native = signer(key_id, secret_b64) if self._owned else signer
            check(self._native is not None and callable(getattr(self._native, "sign_request", None)))

    @protected("Polymarket US request signing failed")
    def _request(self, method: Literal["GET", "POST"], path: str, body: str | None = None) -> VenueRequest:
        timestamp = self._timestamp()
        unsigned_path = _validate_path(path)
        check(method in ("GET", "POST"))
        signer = self._native
        ed_key = self._ed25519_key
        key_id = self._key_id
        check(bool(key_id) and (signer is not None or ed_key is not None))
        ts_str = str(timestamp)
        if signer is not None:
            raw = signer.sign_request(method, unsigned_path, timestamp)
            headers = _validate_pm_us_headers(raw, key_id, ts_str)
        else:
            message = f"{ts_str}{method}{unsigned_path}".encode("utf-8")
            sig = ed_key.sign(message)
            headers = {
                "X-PM-Access-Key": key_id,
                "X-PM-Timestamp": ts_str,
                "X-PM-Signature": base64.b64encode(sig).decode("ascii"),
            }
        check(not self._closed)
        return VenueRequest(
            method, path,
            {"Accept": "application/json", "Content-Type": "application/json", **headers},
            body,
        )

    def sign_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
        self._ready()
        price = price_units(order, spec, self.venue, salt)
        check(price % 10 == 0)
        tick_units = Fraction(spec.tick_size) * 10000
        check(tick_units.denominator == 1 and tick_units % 10 == 0)
        check_min_order_size(order, spec)
        market_slug = spec.extra.get("marketSlug") if spec.extra else None
        slug = order.market_id if market_slug is None else market_slug
        check(type(slug) is str and _valid_id(slug, 512))
        assert type(slug) is str
        outcome = _outcome_side(order.outcome_id, slug, order.market_id, spec.extra)
        long_units = price // 10 if outcome == "long" else 1000 - (price // 10)
        check(10 <= long_units <= 990)
        qty: int | float = int(order.size) if int(order.size) == order.size else order.size
        body = wire({
            "marketSlug": slug,
            "intent": _INTENTS[(order.side, outcome)],
            "type": "ORDER_TYPE_LIMIT",
            "price": {"value": f"0.{long_units:03d}", "currency": "USD"},
            "quantity": qty,
            "tif": "TIME_IN_FORCE_GOOD_TILL_CANCEL",
            "manualOrderIndicator": "MANUAL_ORDER_INDICATOR_AUTOMATIC",
        })
        request = self._request("POST", _ORDER_PATH, body)
        self._pending_slugs[order.id] = slug
        if len(self._pending_slugs) > _MAX_CACHED_SLUGS:
            del self._pending_slugs[next(iter(self._pending_slugs))]
            self._pending_overflow = True
        return request

    def _release_unsent_order(self, order: DirectOrder, salt: int) -> bool:
        if type(order) is not DirectOrder or not _valid_id(order.id, 512):
            return False
        return self._pending_slugs.pop(order.id, None) is not None

    def sign_cancel(self, venue_order_id: str, market_slug: str | None = None) -> VenueRequest:
        self._ready()
        check(_valid_id(venue_order_id, 512) and venue_order_id not in (".", ".."))
        slug = self._slugs.get(venue_order_id) if market_slug is None else market_slug
        check(_valid_id(slug, 512))
        path = f"/v1/order/{quote(venue_order_id, safe='!*' + chr(39) + '()')}/cancel"
        return self._request("POST", path, wire({"marketSlug": slug}))

    def _cache_slug(self, order_id: str, slug: str | None) -> None:
        if slug is None:
            return
        self._slugs[order_id] = slug
        if len(self._slugs) > _MAX_CACHED_SLUGS:
            del self._slugs[next(iter(self._slugs))]

    def _resolve_pending_slug(
        self,
        client_id: str | None,
        resp_slug: str | None,
        *,
        consume: bool,
        order_id: str | None = None,
    ) -> str | None:
        cached_slug = self._slugs.get(order_id) if order_id is not None else None
        pending_slug = self._pending_slugs.get(client_id) if client_id is not None else None
        if resp_slug is not None:
            if cached_slug is not None:
                check(resp_slug == cached_slug)
            if pending_slug is not None:
                check(resp_slug == pending_slug)
            if consume:
                if client_id is not None:
                    self._pending_slugs.pop(client_id, None)
                elif cached_slug is None and not self._pending_overflow and len(self._pending_slugs) == 1:
                    only_key, only_slug = next(iter(self._pending_slugs.items()))
                    if only_slug == resp_slug:
                        del self._pending_slugs[only_key]
            return resp_slug
        if client_id is not None:
            if cached_slug is not None and pending_slug is not None:
                check(pending_slug == cached_slug)
            resolved = self._pending_slugs.pop(client_id, None) if consume else pending_slug
            return resolved if resolved is not None else cached_slug
        if cached_slug is not None:
            return cached_slug
        if not self._pending_overflow and len(self._pending_slugs) == 1:
            only_key, only_slug = next(iter(self._pending_slugs.items()))
            if consume:
                del self._pending_slugs[only_key]
            return only_slug
        return None

    def parse_order(self, response: VenueResponse, expected_client_order_id: str | None = None) -> OrderResult:
        data = receipt(response)
        order_obj, executions = data.get("order"), data.get("executions")
        check(order_obj is None or type(order_obj) is dict)
        check(executions is None or type(executions) is list)
        if executions and any(type(event) is dict and "type" in event for event in executions):
            check(order_obj is None)
            order_obj, executions = _read_events(data, executions)
        for container in (data, order_obj):
            if container is None:
                continue
            for bad_key in ("error", "errors"):
                check(container.get(bad_key) in (None, "", [], {}))
        top_id = data.get("id")
        nested_id = order_obj.get("id") if type(order_obj) is dict else None
        if top_id not in (None, "") and nested_id not in (None, ""):
            check(top_id == nested_id)
        raw_id = top_id if top_id not in (None, "") else nested_id

        top_state = data.get("state")
        nested_state = order_obj.get("state") if type(order_obj) is dict else None
        check(top_state is None or type(top_state) is str)
        check(nested_state is None or type(nested_state) is str)
        if top_state is not None:
            check(top_state in _ALL_STATES)
        if nested_state is not None:
            check(nested_state in _ALL_STATES)
        if top_state is not None and nested_state is not None:
            check(top_state == nested_state)
        state = top_state if top_state is not None else nested_state
        for container in (data, order_obj):
            if container is None:
                continue
            raw_status = container.get("status")
            if raw_status is None:
                continue
            check(type(raw_status) is str and raw_status in _ALL_STATES)
            if state is not None:
                check(raw_status == state)
            else:
                state = raw_status

        top_cum = data.get("cumQuantity")
        nested_cum = order_obj.get("cumQuantity") if type(order_obj) is dict else None
        has_top_cum = top_cum not in (None, "")
        has_nested_cum = nested_cum not in (None, "")
        if has_top_cum and has_nested_cum:
            top_cum_qty = quantity(top_cum)
            nested_cum_qty = quantity(nested_cum)
            check(top_cum_qty == nested_cum_qty)
            cum_qty = nested_cum_qty
            has_cum = True
        elif has_nested_cum:
            cum_qty = quantity(nested_cum)
            has_cum = True
        elif has_top_cum:
            cum_qty = quantity(top_cum)
            has_cum = True
        else:
            cum_qty = Fraction(0)
            has_cum = False

        resp_slug = _extract_consistent_id(data, order_obj, ("marketSlug", "market"))
        client_id = _extract_consistent_id(data, order_obj, ("clientOrderId", "client_order_id"))
        if expected_client_order_id is not None:
            check(client_id in (None, required_id(expected_client_order_id)))
            client_id = expected_client_order_id
        intent = _extract_consistent_id(data, order_obj, ("intent",))

        if state == "ORDER_STATE_REJECTED":
            check(not executions and not cum_qty)
            rejected_id = raw_id if type(raw_id) is str else None
            self._resolve_pending_slug(client_id, resp_slug, consume=True, order_id=rejected_id)
            return OrderResult(False)
        order_id = required_id(raw_id)
        fills: list[Fill] = []
        if executions:
            exec_total = Fraction(0)
            for idx, entry in enumerate(executions):
                fill, fill_qty = _fill_from_execution(entry, f"{order_id}:{idx}", intent)
                fills.append(fill)
                exec_total += fill_qty
            check(len({fill.fill_id for fill in fills}) == len(fills))
            if has_cum:
                check(exec_total == cum_qty)
            cum_qty = exec_total
        elif executions is not None:
            if has_cum:
                check(cum_qty == 0)
        elif cum_qty > 0:
            top_avg = data.get("avgPx")
            nested_avg = order_obj.get("avgPx") if type(order_obj) is dict else None
            avg_price = _outcome_price(nested_avg if nested_avg is not None else top_avg, intent)
            check(top_avg is None or _outcome_price(top_avg, intent) == avg_price)
            fills.append(Fill(order_id, float(cum_qty), float(avg_price)))

        size, leaves = (
            next((quantity(box[key]) for box in (order_obj, data) if box and box.get(key) is not None), None)
            for key in ("quantity", "leavesQuantity")
        )
        check(size is None or (size > 0 and cum_qty + (leaves or 0) <= size))
        check(not cum_qty or state not in _UNFILLED_STATES)
        check(state != "ORDER_STATE_PARTIALLY_FILLED" or (cum_qty > 0 and leaves != 0))
        check(state != "ORDER_STATE_FILLED" or (cum_qty > 0 and not leaves and size in (None, cum_qty)))
        check(state not in ("ORDER_STATE_CANCELED", "ORDER_STATE_EXPIRED") or not leaves)

        slug = self._resolve_pending_slug(client_id, resp_slug, consume=True, order_id=order_id)
        self._cache_slug(order_id, slug)
        accepted = True if state is None or state in _ACCEPTED_STATES else bool(fills)
        return OrderResult(accepted, order_id, tuple(fills))

    def parse_cancel(self, response: VenueResponse, expected_order_id: str | None = None) -> bool:
        data = receipt(response)
        if not data:
            return True  # The venue documents an empty object as its answer to a successful cancel.
        for bad_key in ("error", "errors", "message", "code"):
            check(data.get(bad_key) in (None, "", [], {}))
        order: dict[str, Any] | None = None
        if "order" in data:
            raw_order = data["order"]
            check(type(raw_order) is dict)
            order = raw_order
            for bad_key in ("error", "errors", "message", "code"):
                check(order.get(bad_key) in (None, "", [], {}))
            nested_id = required_id(order.get("id"))
            if data.get("id") is not None:
                check(required_id(data["id"]) == nested_id)
        elif data.get("id") is not None:
            required_id(data["id"])
        if expected_order_id is not None:
            check(_extract_consistent_id(data, order, ("id",)) in (None, expected_order_id))

        outcomes: list[bool] = []
        states: list[str] = []
        for container in (data, order):
            if container is None:
                continue
            for key in ("state", "status"):
                if key not in container:
                    continue
                val = container[key]
                check(type(val) is str and val in _ALL_STATES)
                states.append(val)
        if states:
            check(all(s == states[0] for s in states[1:]))
            outcomes.append(states[0] == "ORDER_STATE_CANCELED")
        elif order is not None:
            raise ValueError("Invalid venue data")

        if "canceled" in data:
            check(type(data["canceled"]) is bool)
            outcomes.append(bool(data["canceled"]))
        if order is not None and "canceled" in order:
            check(type(order["canceled"]) is bool)
            outcomes.append(bool(order["canceled"]))

        if "result" in data:
            result = data["result"]
            check(type(result) is str and result.lower() in ("ok", "canceled", "cancelled"))
            outcomes.append(True)

        check(bool(outcomes))
        check(all(outcome == outcomes[0] for outcome in outcomes[1:]))
        return outcomes[0]

    def close(self) -> None:
        if not self._closed:
            _wipe(self._seed)
            self._ed25519_key = None
            self._key_id = ""
            self._slugs.clear()
            self._pending_slugs.clear()
            self._pending_overflow = False
            self._release()
