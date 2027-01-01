"""Venue-direct account readers for Pascal, Rain, Gemini, and Myriad.

Credentials are transient per-call inputs only and are never stored on client instances,
logged, or echoed in exceptions. All HTTP and JSON-RPC reads refuse redirects and fail
closed on upstream errors or malformed payloads.
"""
from __future__ import annotations

import base64, hashlib, hmac, json, re, threading, time
from collections.abc import Callable, Mapping
from decimal import Decimal
from typing import Any, Literal
from urllib.parse import quote, urlencode

import httpx

from ._account_primitives import (
    _MAX_SAFE_INT, _UINT64_MAX, _bad, _dec, _erc20_balances, _err, _evm_addr,
    _fill_row, _http_json, _int_val, _iso_ms, _iso_ts, _limit, _mapping_list,
    _now_iso, _opt_dec, _ord_row, _pos_row, _snapshot_page, _sol_addr, _text, _validate_url,
)
from ._rain_account_indexer import (
    DEFAULT_LOG_BLOCK_SPAN, DEFAULT_LOG_PAGE_CAP, DEFAULT_LOOKBACK_BLOCKS,
    DEFAULT_MARKET_PAGE_CAP, DEFAULT_MARKET_PAGE_SIZE, DEFAULT_POSITION_MARKET_CAP,
    DEFAULT_POSITION_OPTION_CAP, RainIndexerBounds, index_rain_fills, index_rain_open_orders,
    index_rain_positions, validate_bounds,
)
from .direct.myriad import (
    MYRIAD_BNB_CHAIN_ID, MYRIAD_BNB_RPC_URL, MYRIAD_COLLATERAL_TOKENS, MYRIAD_ORIGIN,
    build_myriad_hmac_headers,
)
from .errors import NetworkError, NotSupportedError, PredictefyError

PASCAL_DATA_API_URL = "https://data.pascal.trade"
RAIN_API_URL = "https://prod2-api.rain.one"
RAIN_ARBITRUM_RPC_URL = "https://arb1.arbitrum.io/rpc"
RAIN_ARBITRUM_CHAIN_ID = 42161
RAIN_COLLATERAL_TOKENS: tuple[tuple[str, str, int], ...] = (
    ("USDT", "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", 6),
    ("USDC", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", 6),
)
GEMINI_API_URL = "https://api.gemini.com"

_ACCT_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\Z")
_MAX_PRICE_WEI = 10**18


class PascalAccountClient:
    """Venue-direct account reader for Pascal (public owner snapshots and fill history)."""

    venue = "pascal"

    def __init__(self, *, base_url: str = PASCAL_DATA_API_URL, transport: httpx.BaseTransport | None = None, timeout: float = 15.0) -> None:
        self._base_url = _validate_url(base_url, self.venue)
        self._transport, self._timeout = transport, timeout

    def _snapshot(self, owner: str, suffix: str = "", params: Mapping[str, Any] | None = None) -> tuple[Mapping[str, Any], str]:
        raw = _http_json("GET", f"{self._base_url}/api/v1/accounts/{owner}{suffix}", venue=self.venue, transport=self._transport, timeout=self._timeout, params=params)
        if not isinstance(raw, Mapping) or raw.get("status") != "success" or not isinstance(raw.get("data"), Mapping):
            raise _bad(self.venue, "Malformed Pascal account envelope")
        as_of = _now_iso() if raw.get("server_time_ms") is None else _iso_ms(raw["server_time_ms"], "server_time_ms", self.venue)
        return raw["data"], as_of

    def fetch_balances(self, account_id: str) -> dict[str, Any]:
        owner = _sol_addr(account_id, self.venue)
        data, as_of = self._snapshot(owner)
        fw = data.get("force_withdraw_initiated")
        if fw is not None and type(fw) is not bool:
            raise _bad(self.venue, "Malformed Pascal force_withdraw_initiated")
        if data.get("collateral_usd") is None:
            if fw is True:
                raise PredictefyError(status=403, code="FORCE_WITHDRAW_INITIATED", message="Pascal account has an initiated force withdrawal; collateral is not reported", retryable=False, exchange=self.venue)
            return {"rows": [], "nextCursor": None, "asOf": as_of}
        col = _dec(data["collateral_usd"], "collateral_usd", self.venue)
        row = {"venue": self.venue, "accountId": owner, "currency": "USDC", "kind": "available_to_trade", "total": col, "available": col, "locked": None, "asOf": as_of, "raw": {"collateral_usd": data["collateral_usd"]}}
        return {"rows": [row], "nextCursor": None, "asOf": as_of}

    def fetch_positions(self, account_id: str, *, limit: int = 100, cursor: str | None = None) -> dict[str, Any]:
        owner, lim = _sol_addr(account_id, self.venue), _limit(limit, 500, self.venue)
        data, as_of = self._snapshot(owner)
        rows = []
        for item in _mapping_list(data.get("positions"), "positions", self.venue):
            sym, size = _text(item.get("symbol"), "position symbol", self.venue), _int_val(item.get("size"), "position size", self.venue, signed=True)
            rows.append(_pos_row(self.venue, owner, sym, f"pascal:{sym}", f"pascal:{sym}:0", None if size == 0 else ("long" if size > 0 else "short"), size, _opt_dec(item.get("average_entry_price"), "average_entry_price", self.venue, allow_neg=False, max_one=True), _dec(item.get("mark_price"), "mark_price", self.venue, allow_neg=False, max_one=True), _dec(item.get("unrealized_pnl_usd"), "unrealized_pnl_usd", self.venue), _dec(item.get("realized_pnl_usd"), "realized_pnl_usd", self.venue), "open", as_of, item))
        rows.sort(key=lambda r: r["marketId"])
        return _snapshot_page(rows, "positions", limit=lim, cursor=cursor, as_of=as_of, venue=self.venue)

    def fetch_open_orders(self, account_id: str, *, limit: int = 100, cursor: str | None = None, symbol: str | None = None) -> dict[str, Any]:
        owner, lim = _sol_addr(account_id, self.venue), _limit(limit, 500, self.venue)
        data, as_of = self._snapshot(owner, params=({"symbol": _text(symbol, "symbol", self.venue)} if symbol is not None else None))
        rows = []
        for item in _mapping_list(data.get("orders"), "orders", self.venue):
            mkt, side_raw = _text(item.get("symbol"), "order symbol", self.venue), item.get("side")
            if side_raw not in ("BID", "ASK"): raise _bad(self.venue, "Malformed Pascal order side")
            ot = _text(item.get("type"), "order type", self.venue)
            rows.append(_ord_row(self.venue, owner, str(_int_val(item.get("id"), "order id", self.venue, max_val=_UINT64_MAX)), mkt, f"pascal:{mkt}", f"pascal:{mkt}:0", "buy" if side_raw == "BID" else "sell", "limit" if ot == "LIMIT" else ("market" if ot == "MARKET" else "other"), _dec(item.get("price"), "order price", self.venue, allow_neg=False, max_one=True), _int_val(item.get("size_original"), "size_original", self.venue), _int_val(item.get("size_filled"), "size_filled", self.venue), _int_val(item.get("size_remaining"), "size_remaining", self.venue), "open", _iso_ms(item.get("place_ts_ms"), "place_ts_ms", self.venue), _iso_ms(item.get("update_ts_ms"), "update_ts_ms", self.venue), item))
        rows.sort(key=lambda r: r["orderId"])
        return _snapshot_page(rows, "orders", limit=lim, cursor=cursor, as_of=as_of, venue=self.venue)

    def fetch_fills(self, account_id: str, *, limit: int = 100, cursor: str | None = None, symbols: str | None = None) -> dict[str, Any]:
        owner, params = _sol_addr(account_id, self.venue), {"limit": _limit(limit, 100, self.venue)}
        if cursor is not None: params["before_cursor"] = _text(cursor, "cursor", self.venue)
        if symbols is not None: params["symbols"] = _text(symbols, "symbols", self.venue)
        data, as_of = self._snapshot(owner, "/fills", params=params)
        rows = []
        for item in _mapping_list(data.get("items"), "fills", self.venue):
            mkt, side_raw = _text(item.get("symbol"), "fill symbol", self.venue), item.get("side")
            if side_raw not in ("BID", "ASK"): raise _bad(self.venue, "Malformed Pascal fill side")
            fill_size = _int_val(item.get("fill_size"), "fill_size", self.venue)
            if fill_size <= 0: raise _bad(self.venue, "Malformed Pascal fill_size")
            rows.append(_fill_row(self.venue, owner, str(_int_val(item.get("trade_id"), "trade_id", self.venue, max_val=_UINT64_MAX)), str(_int_val(item.get("order_id"), "order_id", self.venue, max_val=_UINT64_MAX)), mkt, f"pascal:{mkt}", f"pascal:{mkt}:0", "buy" if side_raw == "BID" else "sell", _dec(item.get("fill_price"), "fill_price", self.venue, allow_neg=False, max_one=True), fill_size, _dec(item.get("fee_usd"), "fee_usd", self.venue), _iso_ms(item.get("trade_ts_ms"), "trade_ts_ms", self.venue), None, item))
        next_cursor = None if data.get("next_cursor") is None else _text(data["next_cursor"], "next_cursor", self.venue)
        if next_cursor is not None and cursor is not None and next_cursor == cursor:
            raise _bad(self.venue, "Pascal fill pagination cursor did not advance")
        return {"rows": rows, "nextCursor": next_cursor, "asOf": as_of}


class RainAccountClient:
    """Venue-direct account reader for Rain (Arbitrum ERC-20 balances + on-chain account indexer)."""

    venue = "rain"

    def __init__(
        self,
        *,
        api_url: str = RAIN_API_URL,
        rpc_url: str = RAIN_ARBITRUM_RPC_URL,
        transport: httpx.BaseTransport | None = None,
        rpc_transport: httpx.BaseTransport | None = None,
        timeout: float = 15.0,
        lookback_blocks: int = DEFAULT_LOOKBACK_BLOCKS,
        log_block_span: int = DEFAULT_LOG_BLOCK_SPAN,
        log_page_cap: int = DEFAULT_LOG_PAGE_CAP,
        market_page_size: int = DEFAULT_MARKET_PAGE_SIZE,
        market_page_cap: int = DEFAULT_MARKET_PAGE_CAP,
        position_market_cap: int = DEFAULT_POSITION_MARKET_CAP,
        position_option_cap: int = DEFAULT_POSITION_OPTION_CAP,
    ) -> None:
        self._api_url = _validate_url(api_url, self.venue)
        self._rpc_url = _validate_url(rpc_url, self.venue, allow_path=True)
        self._transport, self._rpc_transport, self._timeout = transport, rpc_transport, timeout
        self._bounds = validate_bounds(RainIndexerBounds(
            lookback_blocks=lookback_blocks, log_block_span=log_block_span, log_page_cap=log_page_cap,
            market_page_size=market_page_size, market_page_cap=market_page_cap,
            position_market_cap=position_market_cap, position_option_cap=position_option_cap,
        ))

    def _catalog_get(self, params: dict[str, Any]) -> Any:
        return _http_json(
            "GET", f"{self._api_url}/pools/public-pools",
            venue=self.venue, transport=self._transport, timeout=self._timeout, params=params,
        )

    def _rpc_call(self, method: str, params: list[Any]) -> Any:
        payload = _http_json(
            "POST", self._rpc_url, venue=self.venue, transport=self._rpc_transport, timeout=self._timeout,
            json_body={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
        )
        if not isinstance(payload, Mapping) or payload.get("error") is not None or "result" not in payload:
            raise NetworkError(status=502, code="VENUE_RPC_ERROR", message=f"Rain RPC {method} returned an error", retryable=True, exchange=self.venue)
        return payload["result"]

    def fetch_balances(self, account_id: str) -> dict[str, Any]:
        return _erc20_balances(self._rpc_url, venue=self.venue, chain_id=RAIN_ARBITRUM_CHAIN_ID, account_id=_evm_addr(account_id, self.venue), tokens=RAIN_COLLATERAL_TOKENS, transport=self._rpc_transport, timeout=self._timeout)

    def fetch_positions(self, account_id: str, *, limit: int = 100, cursor: str | None = None) -> dict[str, Any]:
        addr, lim = _evm_addr(account_id, self.venue), _limit(limit, 500, self.venue)
        return index_rain_positions(
            addr, limit=lim, cursor=cursor, bounds=self._bounds,
            catalog_get=self._catalog_get, rpc_call=self._rpc_call, as_of=_now_iso(),
        )

    def fetch_open_orders(self, account_id: str, *, limit: int = 100, cursor: str | None = None) -> dict[str, Any]:
        addr, lim = _evm_addr(account_id, self.venue), _limit(limit, 500, self.venue)
        return index_rain_open_orders(
            addr, limit=lim, cursor=cursor, bounds=self._bounds,
            catalog_get=self._catalog_get, rpc_call=self._rpc_call, as_of=_now_iso(),
        )

    def fetch_fills(self, account_id: str, *, limit: int = 100, cursor: str | None = None) -> dict[str, Any]:
        addr, lim = _evm_addr(account_id, self.venue), _limit(limit, 500, self.venue)
        return index_rain_fills(
            addr, limit=lim, cursor=cursor, bounds=self._bounds,
            catalog_get=self._catalog_get, rpc_call=self._rpc_call, as_of=_now_iso(),
        )


class GeminiAccountClient:
    """Venue-direct account reader for Gemini Prediction Markets (transient HMAC-SHA384 creds)."""

    venue = "gemini"

    def __init__(self, *, base_url: str = GEMINI_API_URL, transport: httpx.BaseTransport | None = None, timeout: float = 15.0, now_ms: Callable[[], int] | None = None, nonce_mode: Literal["incremental", "timestamp"] = "incremental") -> None:
        if nonce_mode not in ("timestamp", "incremental"):
            raise _err(self.venue, "Gemini nonce_mode must be 'timestamp' or 'incremental'")
        self._base_url = _validate_url(base_url, self.venue)
        self._transport, self._timeout = transport, timeout
        self._now_ms = now_ms if now_ms is not None else (lambda: time.time_ns() // 1_000_000)
        self._nonce_mode, self._last_nonce, self._lock = nonce_mode, 0, threading.Lock()

    def _validate_creds(self, api_key: Any, api_secret: Any, account: Any) -> tuple[str, str, str | None]:
        if type(api_key) is not str or not api_key or len(api_key) > 4096 or not all(0x21 <= ord(c) <= 0x7E for c in api_key):
            raise _err(self.venue, "Invalid Gemini api_key")
        if type(api_secret) is not str or not api_secret.strip() or len(api_secret) > 4096 or any(ord(c) < 0x20 or ord(c) == 0x7F for c in api_secret):
            raise _err(self.venue, "Invalid Gemini api_secret")
        if account is not None and (type(account) is not str or not _ACCT_RE.fullmatch(account)):
            raise _err(self.venue, "Invalid Gemini account name")
        return api_key, api_secret, account

    def _next_nonce(self) -> int:
        now = self._now_ms()
        if type(now) is not int or now < 1000:
            raise _err(self.venue, "Invalid Gemini signing clock")
        if self._nonce_mode == "timestamp":
            return now // 1000
        with self._lock:
            self._last_nonce = max(now, self._last_nonce + 1)
            return self._last_nonce

    def _post_private(self, path: str, body: dict[str, Any], *, api_key: str, api_secret: str, account: str | None) -> Any:
        key, secret, acct = self._validate_creds(api_key, api_secret, account)
        payload = {"request": path, "nonce": self._next_nonce(), **({"account": acct} if acct is not None else {}), **body}
        encoded = base64.b64encode(json.dumps(payload, separators=(",", ":"), allow_nan=False).encode("utf-8")).decode("ascii")
        sig = hmac.digest(secret.encode("utf-8"), encoded.encode("ascii"), "sha384").hex()
        headers = {"Content-Type": "text/plain", "Content-Length": "0", "Cache-Control": "no-cache", "X-GEMINI-APIKEY": key, "X-GEMINI-PAYLOAD": encoded, "X-GEMINI-SIGNATURE": sig}
        return _http_json("POST", f"{self._base_url}{path}", venue=self.venue, transport=self._transport, timeout=self._timeout, headers=headers, content="", redact=(key, secret, sig))

    def _page_body(self, *, symbol: str | None = None, event_ticker: str | None = None, limit: int | None = None, offset: int | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {}
        if symbol is not None: body["symbol"] = _text(symbol, "symbol", self.venue)
        if event_ticker is not None: body["eventTicker"] = _text(event_ticker, "event_ticker", self.venue)
        if limit is not None: body["limit"] = _limit(limit, 500, self.venue)
        if offset is not None: body["offset"] = _int_val(offset, "offset", self.venue)
        return body

    def _outcome_id(self, item: Mapping[str, Any], sym: str, out: str | None) -> str | None:
        if out not in ("yes", "no"):
            return None
        meta = item.get("contractMetadata")
        if isinstance(meta, Mapping) and type(meta.get("eventTicker")) is str and meta["eventTicker"].strip():
            return f"GEMI:{meta['eventTicker'].strip()}:{sym}:{out}"
        return f"GEMI:{sym}:{out}"

    def fetch_balances(self, *, api_key: str, api_secret: str, account: str | None = None) -> dict[str, Any]:
        self._validate_creds(api_key, api_secret, account)
        raise NotSupportedError(status=501, code="NOT_SUPPORTED", message="Gemini Prediction Markets exposes no documented balance or cash endpoint", retryable=False, exchange=self.venue)

    def fetch_positions(self, *, api_key: str, api_secret: str, account: str | None = None, event_ticker: str | None = None, limit: int | None = None, offset: int | None = None) -> dict[str, Any]:
        raw = self._post_private("/v1/prediction-markets/positions", self._page_body(event_ticker=event_ticker, limit=limit, offset=offset), api_key=api_key, api_secret=api_secret, account=account)
        if not isinstance(raw, Mapping): raise _bad(self.venue, "Malformed Gemini positions response")
        as_of, rows = _now_iso(), []
        for item in _mapping_list(raw.get("positions"), "positions", self.venue):
            sym = _text(item.get("symbol", item.get("instrumentSymbol")), "symbol", self.venue)
            out_raw = item.get("outcome")
            out = out_raw.strip().lower() if type(out_raw) is str and out_raw.strip() else None
            inst_id = item.get("instrumentId")
            if type(inst_id) is bool: raise _bad(self.venue, "Malformed Gemini instrumentId")
            pos_id = None if inst_id is None else _text(str(inst_id), "instrumentId", self.venue)
            qty_raw = item["totalQuantity"] if "totalQuantity" in item else item.get("quantity", item.get("size"))
            avg_raw = item["avgPrice"] if "avgPrice" in item else item.get("avgEntryPrice")
            rpnl_raw = item["realizedPl"] if "realizedPl" in item else item.get("realizedPnl")
            res_side = item.get("resolutionSide")
            if res_side is not None and (type(res_side) is not str or not res_side.strip()):
                raise _bad(self.venue, "Malformed Gemini resolutionSide")
            is_live = item.get("isLive")
            if is_live is not None and type(is_live) is not bool:
                raise _bad(self.venue, "Malformed Gemini isLive")
            status = "resolved" if res_side is not None else ("open" if is_live is True else "unknown")
            rows.append(_pos_row(
                self.venue, account or "owner", f"gemi-{sym}", f"gemini:gemi-{sym}",
                self._outcome_id(item, sym, out), out if out in ("yes", "no") else None,
                _dec(qty_raw, "totalQuantity", self.venue, allow_neg=False),
                _opt_dec(avg_raw, "avgPrice", self.venue, allow_neg=False, max_one=True),
                _opt_dec(item.get("markPrice"), "markPrice", self.venue, allow_neg=False, max_one=True),
                _opt_dec(item.get("unrealizedPnl"), "unrealizedPnl", self.venue),
                _opt_dec(rpnl_raw, "realizedPl", self.venue),
                status, as_of, item, position_id=pos_id,
            ))
        return {"rows": rows, "nextCursor": None, "asOf": as_of}

    def _parse_orders(self, raw: Any, account: str | None) -> list[dict[str, Any]]:
        if not isinstance(raw, Mapping): raise _bad(self.venue, "Malformed Gemini orders response")
        out = []
        for item in _mapping_list(raw.get("orders"), "orders", self.venue):
            oid, sym = _int_val(item.get("orderId"), "orderId", self.venue), _text(item.get("symbol"), "symbol", self.venue)
            side, outcome = str(item.get("side", "")).lower(), str(item.get("outcome", "")).lower()
            if side not in ("buy", "sell") or outcome not in ("yes", "no"): raise _bad(self.venue, "Malformed Gemini order side or outcome")
            qty = _dec(item.get("quantity"), "quantity", self.venue, allow_neg=False)
            filled = _dec(item.get("filledQuantity"), "filledQuantity", self.venue, allow_neg=False)
            if filled > qty: raise _bad(self.venue, "Gemini order filledQuantity exceeds quantity")
            out.append(_ord_row(
                self.venue, account or "owner", str(oid), f"gemi-{sym}", f"gemini:gemi-{sym}",
                self._outcome_id(item, sym, outcome),
                side, str(item.get("orderType", "limit")).lower(),
                _opt_dec(item.get("price"), "price", self.venue, allow_neg=False, max_one=True),
                qty, filled, max(0.0, qty - filled), _text(item.get("status"), "status", self.venue).lower(),
                None if item.get("createdAt") is None else _iso_ts(item.get("createdAt"), "createdAt", self.venue),
                None if item.get("updatedAt") is None else _iso_ts(item.get("updatedAt"), "updatedAt", self.venue),
                item,
            ))
        return out

    def fetch_open_orders(self, *, api_key: str, api_secret: str, account: str | None = None, symbol: str | None = None, limit: int | None = None, offset: int | None = None) -> dict[str, Any]:
        raw = self._post_private("/v1/prediction-markets/orders/active", self._page_body(symbol=symbol, limit=limit, offset=offset), api_key=api_key, api_secret=api_secret, account=account)
        return {"rows": self._parse_orders(raw, account), "nextCursor": None, "asOf": _now_iso()}

    def fetch_fills(self, *, api_key: str, api_secret: str, account: str | None = None, symbol: str | None = None, limit: int | None = None, offset: int | None = None) -> dict[str, Any]:
        raw = self._post_private("/v1/prediction-markets/orders/history", self._page_body(symbol=symbol, limit=limit, offset=offset), api_key=api_key, api_secret=api_secret, account=account)
        fills = [
            _fill_row(
                self.venue, r["accountId"], None, r["orderId"], r["marketId"], r["canonicalMarketId"],
                r["outcomeId"], r["side"],
                _opt_dec(r["raw"].get("avgExecutionPrice"), "avgExecutionPrice", self.venue, allow_neg=False, max_one=True),
                r["filledSize"], None, None, None, r["raw"],
            )
            for r in self._parse_orders(raw, account) if r["filledSize"] > 0
        ]
        return {"rows": fills, "nextCursor": None, "asOf": _now_iso()}


_MYRIAD_MAX_FILL_PAGE = 100
_MYRIAD_MAX_CURSOR_LEN = 6144
_MYRIAD_FP_RE = re.compile(r"\A[A-Za-z0-9_-]{22}\Z")


def _myriad_fp(value: str) -> str:
    return base64.urlsafe_b64encode(hashlib.sha256(value.encode("utf-8")).digest()).decode("ascii").rstrip("=")[:22]


def _myriad_event_fp(event: Any) -> str | None:
    if not isinstance(event, Mapping):
        return None
    pairs = [[k, event[k]] for k in sorted(event.keys())]
    return _myriad_fp(json.dumps(pairs, separators=(",", ":")))


class MyriadAccountClient:
    """Venue-direct account reader for Myriad (BSC USDT/USD1 balances + portfolio/orders/fills)."""

    venue = "myriad"

    def __init__(self, *, base_url: str = MYRIAD_ORIGIN, rpc_url: str = MYRIAD_BNB_RPC_URL, transport: httpx.BaseTransport | None = None, rpc_transport: httpx.BaseTransport | None = None, timeout: float = 15.0, now_ms: Callable[[], int] | None = None) -> None:
        self._base_url = _validate_url(base_url, self.venue)
        self._rpc_url = _validate_url(rpc_url, self.venue, allow_path=True)
        self._transport, self._rpc_transport, self._timeout = transport, rpc_transport, timeout
        self._now_ms = now_ms if now_ms is not None else (lambda: time.time_ns() // 1_000_000)

    def _get(self, path: str, params: Mapping[str, Any], *, api_key: str | None = None, api_secret: str | None = None) -> Any:
        headers: dict[str, str] = {}
        redact: tuple[str, ...] = ()
        if api_secret is not None and api_key is None:
            raise _err(self.venue, "Myriad api_secret requires api_key")
        if api_key is not None and api_secret is not None:
            query = urlencode(params)
            headers = build_myriad_hmac_headers(api_key=api_key, api_secret=api_secret, method="GET", path_with_query=f"{path}?{query}" if query else path, timestamp_seconds=self._now_ms() // 1000)
            redact = (api_key, api_secret, headers["x-api-signature"])
        elif api_key is not None:
            key = _text(api_key, "api_key", self.venue)
            headers, redact = {"x-api-key": key}, (key,)
        return _http_json("GET", f"{self._base_url}{path}", venue=self.venue, transport=self._transport, timeout=self._timeout, params=params, headers=headers, redact=redact)

    def _encode_myriad_cursor(self, page: int, fills: dict[str, Any] | None = None) -> str:
        payload: dict[str, Any] = {"v": 1, "page": page}
        if fills is not None:
            if fills["total"] is not None:
                payload["total"] = fills["total"]
            if fills["boundary"] is not None:
                payload["boundary"] = fills["boundary"]
            if fills["counts"]:
                payload["counts"] = [[k, v] for k, v in list(fills["counts"].items())[-_MYRIAD_MAX_FILL_PAGE:]]
        return base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).decode("ascii").rstrip("=")

    def _page(self, cursor: str | None, fills: dict[str, Any] | None = None) -> int:
        if cursor is None:
            return 1
        if type(cursor) is not str or not cursor or len(cursor) > _MYRIAD_MAX_CURSOR_LEN:
            raise _err(self.venue, "Invalid Myriad account cursor")
        try:
            raw = base64.urlsafe_b64decode((cursor + "=" * (-len(cursor) % 4)).encode("ascii"))
            if base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=") != cursor:
                raise ValueError
            dec = json.loads(raw.decode("utf-8"))
            if (
                not isinstance(dec, dict) or dec.get("v") != 1
                or type(dec.get("page")) is not int
                or not 1 <= dec["page"] <= _MAX_SAFE_INT // _MYRIAD_MAX_FILL_PAGE
            ):
                raise ValueError
            if "total" in dec:
                if fills is None or type(dec["total"]) is not int or not 0 <= dec["total"] <= _MAX_SAFE_INT:
                    raise ValueError
                fills["total"] = dec["total"]
            if "boundary" in dec:
                if fills is None or type(dec["boundary"]) is not str or not _MYRIAD_FP_RE.fullmatch(dec["boundary"]):
                    raise ValueError
                fills["boundary"] = dec["boundary"]
            if "counts" in dec:
                if fills is None or not isinstance(dec["counts"], list) or len(dec["counts"]) > _MYRIAD_MAX_FILL_PAGE:
                    raise ValueError
                remaining = (dec["page"] - 1) * _MYRIAD_MAX_FILL_PAGE
                for pair in dec["counts"]:
                    if not isinstance(pair, list) or len(pair) != 2:
                        raise ValueError
                    key, count = pair
                    if (
                        type(key) is not str or not _MYRIAD_FP_RE.fullmatch(key)
                        or key in fills["counts"]
                        or type(count) is not int or not 1 <= count <= remaining
                    ):
                        raise ValueError
                    fills["counts"][key] = count
                    remaining -= count
            return dec["page"]
        except Exception:
            raise _err(self.venue, "Invalid Myriad account cursor") from None

    def _has_next(self, raw: Any) -> bool:
        return isinstance(raw, Mapping) and isinstance(raw.get("pagination"), Mapping) and raw["pagination"].get("hasNext") is True

    def _rows_next(self, raw: Any, resource: str, page: int) -> tuple[list[Mapping[str, Any]], str | None]:
        if isinstance(raw, list):
            return _mapping_list(raw, resource, self.venue), None
        if isinstance(raw, Mapping):
            return _mapping_list(raw.get("data"), resource, self.venue), (self._encode_myriad_cursor(page + 1) if self._has_next(raw) else None)
        raise _bad(self.venue, f"Malformed Myriad {resource} response")

    def _unseen_events(self, raw: Any, fills: dict[str, Any]) -> list[Mapping[str, Any]]:
        if isinstance(raw, list):
            events = _mapping_list(raw, "events", self.venue)
            total = None
        elif isinstance(raw, Mapping):
            events = _mapping_list(raw.get("data"), "events", self.venue)
            pag = raw.get("pagination")
            raw_total = pag.get("total") if isinstance(pag, Mapping) else None
            total = raw_total if (type(raw_total) is int and 0 <= raw_total <= _MAX_SAFE_INT) else None
        else:
            raise _bad(self.venue, "Malformed Myriad events response")
        overlap = 0
        if fills["total"] is not None and total is not None:
            overlap = min(len(events), max(0, total - fills["total"]))
            fills["total"] = min(total, fills["total"] + overlap)
        else:
            if fills["boundary"] is not None and events and fills["boundary"] == _myriad_event_fp(events[0]):
                overlap = 1
            fills["total"] = total
        fills["boundary"] = _myriad_event_fp(events[-1]) if events else None
        return events[overlap:]

    def _next_fill_id(self, tx_id: str, event: Mapping[str, Any], counts: dict[str, int]) -> str:
        key = _myriad_fp(tx_id)
        occurrence = counts.get(key, 0) + 1
        counts.pop(key, None)
        counts[key] = occurrence
        if occurrence == 1:
            return tx_id
        fields = [
            event.get("networkId"), event.get("marketId"), event.get("outcomeId"),
            event.get("action"), event.get("shares"), event.get("value"),
            event.get("timestamp"), event.get("blockNumber"),
        ]
        return f"{tx_id}:{_myriad_fp(json.dumps(fields, separators=(',', ':')))}:{occurrence}"

    def fetch_balances(self, account_id: str) -> dict[str, Any]:
        return _erc20_balances(self._rpc_url, venue=self.venue, chain_id=MYRIAD_BNB_CHAIN_ID, account_id=_evm_addr(account_id, self.venue), tokens=MYRIAD_COLLATERAL_TOKENS, transport=self._rpc_transport, timeout=self._timeout)

    def fetch_positions(self, account_id: str, *, limit: int = 100, cursor: str | None = None, api_key: str | None = None, api_secret: str | None = None) -> dict[str, Any]:
        addr, page = _evm_addr(account_id, self.venue), self._page(cursor)
        raw = self._get(f"/users/{quote(addr, safe='')}/portfolio", {"page": page, "limit": _limit(limit, 100, self.venue), "status": "all", "trading_model": "all"}, api_key=api_key, api_secret=api_secret)
        items, next_cur = self._rows_next(raw, "portfolio", page)
        as_of, rows = _now_iso(), []
        for item in items:
            native_mkt, net_id = _text(str(item.get("marketId", "")), "marketId", self.venue), (None if item.get("networkId") is None else str(item["networkId"]))
            model = "ob" if item.get("tradingModel") == "ob" or item.get("executionMode") == 1 else "amm"
            mkt_id = f"{model}:{net_id}:{native_mkt}" if net_id else native_mkt
            st = str(item.get("status", "")).lower()
            rows.append(_pos_row(self.venue, addr, mkt_id, f"myriad:{mkt_id}", None if item.get("outcomeId") is None else str(item["outcomeId"]), None, _opt_dec(item.get("shares"), "shares", self.venue, allow_neg=False), _opt_dec(item.get("avgPrice", item.get("price")), "avgPrice", self.venue, allow_neg=False, max_one=True), None, _opt_dec(item.get("profit"), "profit", self.venue), None, "resolved" if st in ("claimed", "resolved") else ("open" if st else "unknown"), as_of, item))
        return {"rows": rows, "nextCursor": next_cur, "asOf": as_of}

    def fetch_open_orders(self, account_id: str, *, limit: int = 100, cursor: str | None = None, api_key: str | None = None, api_secret: str | None = None) -> dict[str, Any]:
        addr, page = _evm_addr(account_id, self.venue), self._page(cursor)
        raw = self._get("/orders", {"trader": addr, "status": "open", "network_id": MYRIAD_BNB_CHAIN_ID, "sort": "created_at", "order": "desc", "page": page, "limit": _limit(limit, 100, self.venue)}, api_key=api_key, api_secret=api_secret)
        items, next_cur = self._rows_next(raw, "orders", page)
        as_of, rows = _now_iso(), []
        for item in items:
            order = item.get("order")
            if not isinstance(order, Mapping) or item.get("status") != "open": raise _bad(self.venue, "Malformed Myriad open order row")
            if item.get("networkId") is not None and str(item["networkId"]) != str(MYRIAD_BNB_CHAIN_ID): raise _bad(self.venue, "Myriad order networkId mismatch")
            if _text(order.get("trader"), "order.trader", self.venue).lower() != addr.lower(): raise _bad(self.venue, "Myriad order trader mismatch")
            if order.get("side") not in (0, 1): raise _bad(self.venue, "Malformed Myriad order side")
            amount = _int_val(order.get("amount"), "order.amount", self.venue, max_val=(1 << 256) - 1)
            filled = _int_val(item.get("filledAmount"), "filledAmount", self.venue, max_val=(1 << 256) - 1)
            if filled > amount: raise _bad(self.venue, "Myriad order is overfilled")
            raw_price = _int_val(order.get("price"), "order.price", self.venue, max_val=_MAX_PRICE_WEI)
            mkt_id = f"ob:{MYRIAD_BNB_CHAIN_ID}:{_text(str(order.get('marketId', '')), 'order.marketId', self.venue)}"
            rows.append(_ord_row(self.venue, addr, _text(item.get("orderHash"), "orderHash", self.venue), mkt_id, f"myriad:{mkt_id}", _text(str(order.get("outcomeId", "")), "order.outcomeId", self.venue), "buy" if order["side"] == 0 else "sell", "limit", float(Decimal(raw_price) / Decimal(_MAX_PRICE_WEI)), float(Decimal(amount) / Decimal(10**18)), float(Decimal(filled) / Decimal(10**18)), float(Decimal(amount - filled) / Decimal(10**18)), "open", _iso_ts(item.get("createdAt"), "createdAt", self.venue), None if item.get("updatedAt") is None else _iso_ts(item["updatedAt"], "updatedAt", self.venue), item))
        return {"rows": rows, "nextCursor": next_cur, "asOf": as_of}

    def fetch_fills(self, account_id: str, *, limit: int = 100, cursor: str | None = None, api_key: str | None = None, api_secret: str | None = None) -> dict[str, Any]:
        fills_state: dict[str, Any] = {"total": None, "boundary": None, "counts": {}}
        addr, page = _evm_addr(account_id, self.venue), self._page(cursor, fills_state)
        raw = self._get(f"/users/{quote(addr, safe='')}/events", {"page": page, "limit": _limit(limit, _MYRIAD_MAX_FILL_PAGE, self.venue), "trading_model": "all"}, api_key=api_key, api_secret=api_secret)
        as_of, rows = _now_iso(), []
        for item in self._unseen_events(raw, fills_state):
            raw_action = item.get("action")
            action = raw_action.strip().lower() if type(raw_action) is str else ""
            if action and action not in ("buy", "sell"): continue
            if action not in ("buy", "sell"): raise _bad(self.venue, "Malformed Myriad fill action")
            native_mkt, tx_id = _text(str(item.get("marketId", "")), "marketId", self.venue), _text(item.get("txId"), "txId", self.venue)
            fill_id = self._next_fill_id(tx_id, item, fills_state["counts"])
            net_id = None if item.get("networkId") is None else str(item["networkId"])
            model = "ob" if item.get("tradingModel") == "ob" or item.get("executionMode") == 1 else "amm"
            mkt_id = f"{model}:{net_id}:{native_mkt}" if net_id else native_mkt
            rows.append(_fill_row(self.venue, addr, fill_id, None, mkt_id, f"myriad:{mkt_id}", None if item.get("outcomeId") is None else str(item["outcomeId"]), action, None, _opt_dec(item.get("shares"), "shares", self.venue, allow_neg=False), None, None if item.get("timestamp") is None else _iso_ts(item["timestamp"], "timestamp", self.venue), tx_id, item))
        next_cur = self._encode_myriad_cursor(page + 1, fills_state) if self._has_next(raw) else None
        return {"rows": rows, "nextCursor": next_cur, "asOf": as_of}
