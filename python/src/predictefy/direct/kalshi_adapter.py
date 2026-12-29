"""Local Kalshi RSA-PSS or Ed25519 authentication and event-book or legacy orders."""
from __future__ import annotations

import base64
from collections.abc import Callable
from fractions import Fraction
from typing import Any, Literal
from urllib.parse import quote, urlencode

from ..native_signer import (
    _KALSHI_KEY_ID_RE,
    _is_ed25519_pem,
    _kalshi_crypto,
    _kalshi_message,
    _load_kalshi_private_key,
    _sign_kalshi_message,
    _validate_kalshi_headers,
    _wipe,
)
from ._adapter import CachedSigner, check, check_min_order_size, price_units, protected, quantity, receipt, required_id, wire
from .market_spec import MAX_SAFE_INTEGER, MarketExecutionSpecPayload
from .session import OrderResult, VenueRequest, VenueResponse
from .wal import DirectOrder, Fill, _valid_id


def _outcome(value: Any) -> str:
    check(type(value) is str and value.lower() in ("yes", "no"))
    return str(value).lower()


def _cost(value: Any) -> int:
    cents = quantity(value)
    check(cents.denominator == 1)
    return int(cents)


class KalshiDirectAdapter(CachedSigner):
    """Send orders to the event book by default.

    Kalshi removed the legacy order writes, which now return 410 Gone. Pass order_api='legacy' only
    for a compatible endpoint of your own.
    """

    venue = "kalshi"
    __slots__ = ("_key_id", "_key", "_ed25519", "_crypto", "_events", "_path", "_outcomes")

    def __init__(
        self, *, api_key_id: str, private_key_pem: str | bytes,
        order_api: Literal["legacy", "events"] = "events",
        origin: str = "https://api.elections.kalshi.com",
        native_signer: Any = None, now_ms: Callable[[], int] | None = None,
    ) -> None:
        super().__init__(origin, now_ms)
        self._outcomes: dict[str, str] = {}
        self._key: Any = None
        self._crypto: Any = None
        self._initialize(api_key_id, private_key_pem, order_api, native_signer)
        if self._native is None and self._key is None:
            self.close()
            raise RuntimeError("Kalshi requires predictefy_exec_core or optional cryptography")

    @protected("Invalid Kalshi credentials")
    def _initialize(self, key_id: str, private_key: str | bytes, order_api: str, signer: Any) -> None:
        pem = bytearray()
        try:
            check(type(key_id) is str and order_api in ("legacy", "events") and _KALSHI_KEY_ID_RE.fullmatch(key_id))
            self._events = order_api == "events"
            self._path = "/trade-api/v2/portfolio/" + ("events/orders" if self._events else "orders")
            self._key_id = key_id
            check(type(private_key) in (str, bytes) and len(private_key) <= 16384)
            raw = private_key.encode() if isinstance(private_key, str) else private_key
            pem = bytearray(raw.replace(b"\\n", b"\n"))
            check(b"\x00" not in pem)
            self._ed25519 = _is_ed25519_pem(pem)
            if self._ed25519 and signer is None:
                signer = False  # The optional native module loads RSA keys only.
            self._load(signer, "KalshiSigner", "sign_request", pem)
            if self._native is None:
                self._crypto = _kalshi_crypto()
                if self._crypto is not None:
                    self._key = _load_kalshi_private_key(self._crypto, pem)
        except Exception:
            self.close()
            raise
        finally:
            _wipe(pem)

    @protected("Kalshi request signing failed")
    def _request(self, method: Literal["POST", "DELETE"], path: str, body: str | None = None) -> VenueRequest:
        timestamp = self._timestamp()
        unsigned_path = path.partition("?")[0]
        if self._native is not None:
            raw = self._native.sign_request(self._key_id, timestamp, method, unsigned_path)
            verified = _validate_kalshi_headers(raw, self._key_id, str(timestamp), self._ed25519)
            if verified is None:
                raise ValueError
            headers = verified[0]
        else:
            message = _kalshi_message(str(timestamp), method, unsigned_path)
            sig = _sign_kalshi_message(self._crypto, self._key, message)
            headers = {
                "KALSHI-ACCESS-KEY": self._key_id, "KALSHI-ACCESS-TIMESTAMP": str(timestamp),
                "KALSHI-ACCESS-SIGNATURE": base64.b64encode(sig).decode(),
            }
        return VenueRequest(method, path, {"Content-Type": "application/json", **headers}, body)

    def sign_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
        self._ready()
        price = price_units(order, spec, self.venue, salt)
        check_min_order_size(order, spec)
        outcome = _outcome(order.outcome_id)
        ticker = spec.extra.get("ticker") if spec.extra else None
        ticker = order.market_id if ticker is None else ticker
        check(_valid_id(ticker, 512) and price % 100 == 0 and int(order.size) == order.size)
        cents, count = price // 100, int(order.size)
        body: dict[str, Any] = {"ticker": ticker, "client_order_id": order.id}
        if self._events:
            check(self._outcomes.get(order.id, outcome) == outcome)
            # The event book quotes YES, so buying NO is an ask at the complement.
            bid = (outcome == "yes") == (order.side == "buy")
            quote_cents = cents if outcome == "yes" else 100 - cents
            body.update(side="bid" if bid else "ask", count=f"{count}.00", price=f"0.{quote_cents:02d}00",
                        time_in_force="good_till_canceled", self_trade_prevention_type="taker_at_cross")
        else:
            body.update(action=order.side, side=outcome, type="limit", count=count)
            body[outcome + "_price"] = cents
        request = self._request("POST", self._path, wire(body))
        if self._events:
            self._outcomes[order.id] = outcome
            # Lost responses must not grow the cache indefinitely. Late fills fail closed.
            if len(self._outcomes) > 4096:
                del self._outcomes[next(iter(self._outcomes))]
        return request

    def _release_unsent_order(self, order: DirectOrder, salt: int) -> bool:
        if not self._events or type(order) is not DirectOrder or not _valid_id(order.id, 512):
            return False
        outcome = order.outcome_id.lower() if type(order.outcome_id) is str else ""
        if self._outcomes.get(order.id) != outcome:
            return False
        del self._outcomes[order.id]
        return True

    def sign_cancel(self, venue_order_id: str, market_ticker: str | None = None) -> VenueRequest:
        self._ready()
        check(_valid_id(venue_order_id, 512) and venue_order_id not in (".", ".."))
        path = self._path + "/" + quote(venue_order_id, safe="!'()*")
        if market_ticker is not None:
            check(_valid_id(market_ticker, 512))
            query = urlencode({"market_ticker": market_ticker}, safe="*").replace("~", "%7E")
            path += "?" + query
        return self._request("DELETE", path)

    def parse_order(self, response: VenueResponse) -> OrderResult:
        data = receipt(response)
        order = data if self._events else data.get("order")
        if type(order) is not dict:
            raise ValueError("Invalid venue data")
        order_id, client_id = order.get("order_id"), order.get("client_order_id")
        if not self._events or not _valid_id(client_id, 512):
            client_id = None
        if self._events and "status" not in order:
            order_id = required_id(order_id)
            size, remaining = quantity(order.get("fill_count")), quantity(order.get("remaining_count"))
        else:
            status = order.get("status")
            if type(status) is not str:
                raise ValueError("Invalid venue data")
            status = status.lower()
            if status == "rejected":
                check(order_id in (None, ""))
                for field in ("fill_count", "remaining_count"):
                    check(order.get(field) is None or quantity(order[field]) == 0)
                if client_id:
                    self._outcomes.pop(client_id, None)
                return OrderResult(False)
            order_id = required_id(order_id)
            check(status in ("resting", "executed", "canceled"))
            size, remaining = quantity(order.get("fill_count")), quantity(order.get("remaining_count"))
            check((status == "resting") == (remaining > 0))
            if not self._events:
                check(size.denominator == remaining.denominator == 1)
        fills: tuple[Fill, ...] = ()
        if size:
            price = self._fill_price(order, size, client_id)
            fills = (Fill(order_id, float(size), price),)
        if client_id and not remaining:
            self._outcomes.pop(client_id, None)
        return OrderResult(bool(size or remaining), order_id, fills)

    def _fill_price(self, order: dict[str, Any], size: Fraction, client_id: str | None) -> float:
        outcome = self._outcomes.get(client_id) if client_id else None
        if self._events:
            check(outcome is not None)
            if "side" in order:
                check(type(order["side"]) is str and order["side"].lower() in ("ask", "bid"))
        else:
            _outcome(order.get("side"))
        # Only event-book averages use the YES quote. Costs already refer to the ordered leg.
        if order.get("average_fill_price") is not None:
            average = quantity(order["average_fill_price"])
            if outcome == "no":
                units = int(average * 10000 + Fraction(1, 2))
                price = (10000 - units) / 10000
            else:
                price = float(average)
        else:
            cents = _cost(order.get("taker_fill_cost", 0)) + _cost(order.get("maker_fill_cost", 0))
            check(cents <= MAX_SAFE_INTEGER)
            price = float(cents / (100 * size))
        check(0 < price < 1)
        return price

    def parse_cancel(self, response: VenueResponse) -> bool:
        data = receipt(response)
        if self._events:
            required_id(data.get("order_id"))
            return quantity(data.get("reduced_by")) > 0
        order = data.get("order")
        if type(order) is not dict:
            raise ValueError("Invalid venue data")
        required_id(order.get("order_id"))
        status = order.get("status")
        if type(status) is not str:
            raise ValueError("Invalid venue data")
        status = status.lower()
        check(status in ("resting", "executed", "canceled"))
        remaining = order.get("remaining_count")
        rem = Fraction(0) if remaining is None else quantity(remaining)
        check(rem.denominator == 1)
        if remaining is not None:
            check((status == "resting") == (rem > 0))
        return status == "canceled"

    def close(self) -> None:
        if not self._closed:
            self._key = None
            self._key_id = ""
            self._outcomes.clear()
            self._release()
