"""Shared HTTP, JSON-RPC, parsing, and pagination helpers for venue account clients."""
from __future__ import annotations

import base64, datetime as dt, json, math, re
from collections.abc import Mapping
from decimal import Decimal, InvalidOperation
from typing import Any
from urllib.parse import urlsplit

import httpx

from .errors import (
    AuthenticationError, NetworkError, NotFoundError, PredictefyError,
    RateLimitError, ServerError, ValidationError, sanitize_error_detail,
)

_LOOPBACK = frozenset(("localhost", "127.0.0.1", "::1"))
_EVM_RE = re.compile(r"\A0x[0-9a-fA-F]{40}\Z")
_SOL_RE = re.compile(r"\A[1-9A-HJ-NP-Za-km-z]{32,44}\Z")
_HEX_UINT_RE = re.compile(r"\A0x[0-9a-fA-F]{1,64}\Z")
_DEC_RE = re.compile(r"\A-?[0-9]+(?:\.[0-9]+)?\Z")
_UINT_RE = re.compile(r"\A(?:0|[1-9][0-9]*)\Z")
_SINT_RE = re.compile(r"\A-?(?:0|[1-9][0-9]*)\Z")
_MAX_SAFE_INT, _UINT64_MAX = (1 << 53) - 1, (1 << 64) - 1
_MIN_UTC_MS, _MAX_UTC_MS = -62_135_596_800_000, 253_402_300_799_999


def _now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"

def _err(venue: str, msg: str, *, code: str = "VALIDATION_ERROR", status: int = 400) -> ValidationError:
    return ValidationError(status=status, code=code, message=msg, retryable=False, exchange=venue)

def _bad(venue: str, msg: str) -> ValidationError:
    return _err(venue, msg, status=502, code="VENUE_INVALID_RESPONSE")

def _validate_url(url: Any, venue: str, *, allow_path: bool = False) -> str:
    if type(url) is not str or not url.isascii() or any(ord(c) < 0x20 or ord(c) == 0x7F or c.isspace() for c in url):
        raise _err(venue, f"Invalid {venue} URL")
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        raise _err(venue, f"Invalid {venue} URL") from None
    scheme_ok = parts.scheme == "https" or (parts.scheme == "http" and parts.hostname in _LOOPBACK)
    path_ok = True if allow_path else parts.path in ("", "/") and not parts.query
    if not (scheme_ok and bool(parts.hostname) and "@" not in parts.netloc and port != 0 and not parts.fragment and path_ok):
        raise _err(venue, f"{venue} URL must use https:// (or loopback http://)")
    return url.rstrip("/")

def _evm_addr(value: Any, venue: str) -> str:
    if type(value) is not str or not _EVM_RE.fullmatch(value):
        raise _err(venue, f"Invalid {venue} account_id: expected 0x-prefixed EVM address")
    return value

def _sol_addr(value: Any, venue: str) -> str:
    if type(value) is not str or not _SOL_RE.fullmatch(value):
        raise _err(venue, f"Invalid {venue} account_id: expected base58 Solana address")
    return value

def _limit(limit: Any, maximum: int, venue: str) -> int:
    if type(limit) is not int or limit < 1:
        raise _err(venue, f"{venue} limit must be a positive integer")
    return min(limit, maximum)

def _dec(value: Any, field: str, venue: str, *, allow_neg: bool = True, max_one: bool = False) -> float:
    if type(value) is bool or value is None: raise _bad(venue, f"Malformed {venue} {field}")
    if type(value) in (int, float):
        if not math.isfinite(value): raise _bad(venue, f"Malformed {venue} {field}")
        parsed = float(value)
    elif type(value) is str and _DEC_RE.fullmatch(value.strip()):
        try: parsed = float(Decimal(value.strip()))
        except (InvalidOperation, OverflowError): raise _bad(venue, f"Malformed {venue} {field}") from None
    else:
        raise _bad(venue, f"Malformed {venue} {field}")
    if not math.isfinite(parsed) or (not allow_neg and parsed < 0) or (max_one and not 0 <= parsed <= 1):
        raise _bad(venue, f"Out-of-range {venue} {field}")
    return 0.0 if parsed == 0 else parsed

def _opt_dec(value: Any, field: str, venue: str, *, allow_neg: bool = True, max_one: bool = False) -> float | None:
    return None if value is None else _dec(value, field, venue, allow_neg=allow_neg, max_one=max_one)

def _int_val(value: Any, field: str, venue: str, *, signed: bool = False, max_val: int = _MAX_SAFE_INT) -> int:
    if type(value) is bool or value is None: raise _bad(venue, f"Malformed {venue} {field}")
    if type(value) is int: parsed = value
    elif type(value) is str and (_SINT_RE if signed else _UINT_RE).fullmatch(value.strip()): parsed = int(value.strip())
    else: raise _bad(venue, f"Malformed {venue} {field}")
    if not (-max_val if signed else 0) <= parsed <= max_val: raise _bad(venue, f"Out-of-range {venue} {field}")
    return parsed

def _text(value: Any, field: str, venue: str) -> str:
    if type(value) is not str or not value.strip(): raise _bad(venue, f"Malformed {venue} {field}")
    return value.strip()

def _mapping_list(raw: Any, label: str, venue: str) -> list[Mapping[str, Any]]:
    if not isinstance(raw, list) or not all(isinstance(x, Mapping) for x in raw):
        raise _bad(venue, f"Malformed {venue} {label}")
    return raw

def _iso_ms(value: Any, field: str, venue: str) -> str:
    ms = _int_val(value, field, venue, max_val=_UINT64_MAX)
    if not 0 < ms <= _MAX_UTC_MS or ms < _MIN_UTC_MS: raise _bad(venue, f"Invalid {venue} {field}")
    sec, rem = divmod(ms, 1000)
    return f"{dt.datetime.fromtimestamp(sec, tz=dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S')}.{rem:03d}Z"

def _iso_ts(value: Any, field: str, venue: str) -> str:
    if type(value) is str:
        text = value.strip()
        if _UINT_RE.fullmatch(text):
            num = int(text)
            return _iso_ms(num * 1000 if num < 1_000_000_000_000 else num, field, venue)
        try: parsed = dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError: raise _bad(venue, f"Invalid {venue} {field}") from None
        if parsed.tzinfo is None: parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    if type(value) is int and value > 0:
        return _iso_ms(value * 1000 if value < 1_000_000_000_000 else value, field, venue)
    raise _bad(venue, f"Invalid {venue} {field}")

def _encode_cursor(payload: dict[str, Any]) -> str:
    return base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":"), sort_keys=True).encode()).decode("ascii").rstrip("=")

def _decode_cursor(cursor: str | None, venue: str) -> dict[str, Any] | None:
    if cursor is None: return None
    if type(cursor) is not str or not cursor or len(cursor) > 4096: raise _err(venue, f"Invalid {venue} account cursor")
    try:
        raw = base64.urlsafe_b64decode((cursor + "=" * (-len(cursor) % 4)).encode("ascii"))
        if base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=") != cursor: raise ValueError
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict): raise ValueError
        return data
    except Exception:
        raise _err(venue, f"Invalid {venue} account cursor") from None

def _http_json(
    method: str, url: str, *, venue: str, transport: httpx.BaseTransport | None, timeout: float,
    params: Mapping[str, Any] | None = None, headers: Mapping[str, str] | None = None,
    json_body: Any = None, content: str | bytes | None = None, redact: tuple[str, ...] = (),
) -> Any:
    req_headers = {"accept": "application/json", **(dict(headers) if headers else {})}
    primary, extras = (redact[0], redact[1:]) if redact else ("", ())
    try:
        with httpx.Client(transport=transport, follow_redirects=False, timeout=timeout) as client:
            resp = client.request(method, url, params=params, headers=req_headers, json=json_body, content=content)
    except Exception as exc:
        detail = sanitize_error_detail({"code": "VENUE_NETWORK_ERROR", "message": str(exc)}, primary, 0, extra_secrets=extras)
        raise NetworkError(status=0, code="VENUE_NETWORK_ERROR", message=str((detail or {}).get("message", f"{venue} request failed")), retryable=True, exchange=venue) from None
    if 300 <= resp.status_code < 400:
        raise NetworkError(status=resp.status_code, code="VENUE_REDIRECT_REFUSED", message=f"{venue} redirected request; redirects are refused", retryable=False, exchange=venue)
    if not 200 <= resp.status_code < 300:
        msg = f"{venue} HTTP error {resp.status_code}"
        if resp.status_code == 401: raise AuthenticationError(status=401, code="VENUE_UNAUTHORIZED", message=msg, exchange=venue)
        if resp.status_code == 404: raise NotFoundError(status=404, code="VENUE_NOT_FOUND", message=msg, exchange=venue)
        if resp.status_code == 429: raise RateLimitError(status=429, code="VENUE_RATE_LIMITED", message=msg, retryable=True, exchange=venue)
        if resp.status_code >= 500: raise ServerError(status=resp.status_code, code="VENUE_UPSTREAM_ERROR", message=msg, retryable=True, exchange=venue)
        raise PredictefyError(status=resp.status_code, code="VENUE_HTTP_ERROR", message=msg, retryable=False, exchange=venue)
    try:
        return resp.json()
    except Exception:
        raise _err(venue, f"Malformed {venue} JSON response", status=resp.status_code, code="VENUE_INVALID_RESPONSE") from None

def _erc20_balances(
    rpc_url: str, *, venue: str, chain_id: int, account_id: str,
    tokens: tuple[tuple[str, str, int], ...], transport: httpx.BaseTransport | None, timeout: float,
) -> dict[str, Any]:
    def rpc(method: str, params: list[Any]) -> Any:
        payload = _http_json("POST", rpc_url, venue=venue, transport=transport, timeout=timeout, json_body={"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
        if not isinstance(payload, Mapping) or payload.get("error") is not None or "result" not in payload:
            raise NetworkError(status=502, code="VENUE_RPC_ERROR", message=f"{venue} RPC {method} returned an error", retryable=True, exchange=venue)
        return payload["result"]

    chain_hex = rpc("eth_chainId", [])
    if type(chain_hex) is not str or not _HEX_UINT_RE.fullmatch(chain_hex) or int(chain_hex, 16) != chain_id:
        raise _err(venue, f"{venue} RPC chainId mismatch; expected {chain_id}", code="VENUE_CHAIN_MISMATCH")
    calldata, as_of, rows = f"0x70a08231{'0' * 24}{account_id[2:].lower()}", _now_iso(), []
    for symbol, token_addr, decimals in tokens:
        raw_hex = rpc("eth_call", [{"to": token_addr, "data": calldata}, "latest"])
        if type(raw_hex) is not str or not _HEX_UINT_RE.fullmatch(raw_hex):
            raise _bad(venue, f"Malformed {venue} {symbol} balanceOf response")
        raw_units = int(raw_hex, 16)
        amount = float(Decimal(raw_units) / (Decimal(10) ** decimals))
        if not math.isfinite(amount):
            raise _bad(venue, f"{venue} {symbol} balance overflow")
        rows.append({"venue": venue, "accountId": account_id, "currency": symbol, "tokenAddress": token_addr, "chainId": chain_id, "kind": "cash", "total": amount, "available": amount, "locked": 0.0, "rawUnits": str(raw_units), "asOf": as_of})
    return {"rows": rows, "nextCursor": None, "asOf": as_of}

def _snapshot_page(items: list[dict[str, Any]], resource: str, *, limit: int, cursor: str | None, as_of: str, venue: str) -> dict[str, Any]:
    offset = 0
    if cursor is not None:
        dec = _decode_cursor(cursor, venue)
        if dec is None or dec.get("v") != 1 or dec.get("resource") != resource or type(dec.get("offset")) is not int or dec["offset"] < 0:
            raise _err(venue, f"Invalid {venue} snapshot cursor")
        offset = dec["offset"]
    page = items[offset : offset + limit]
    next_offset = offset + len(page)
    return {"rows": page, "nextCursor": _encode_cursor({"v": 1, "resource": resource, "offset": next_offset}) if next_offset < len(items) else None, "asOf": as_of}

def _pos_row(v: str, acct: str, mkt: str, can: str, oid: str | None, side: str | None, size: float | int | None, avg: float | None, mark: float | None, upnl: float | None, rpnl: float | None, st: str, as_of: str, raw: Mapping[str, Any], *, position_id: str | None = None) -> dict[str, Any]:
    return {"venue": v, "accountId": acct, "positionId": position_id, "marketId": mkt, "canonicalMarketId": can, "outcomeId": oid, "side": side, "size": size, "avgEntryPrice": avg, "markPrice": mark, "unrealizedPnl": upnl, "realizedPnl": rpnl, "status": st, "asOf": as_of, "raw": dict(raw)}

def _ord_row(v: str, acct: str, oid: str, mkt: str, can: str, out_id: str | None, side: str, otype: str, px: float | None, orig: float | int, filled: float | int, rem: float | int, st: str, created: str | None, updated: str | None, raw: Mapping[str, Any]) -> dict[str, Any]:
    return {"venue": v, "accountId": acct, "orderId": oid, "marketId": mkt, "canonicalMarketId": can, "outcomeId": out_id, "side": side, "orderType": otype, "limitPrice": px, "originalSize": orig, "filledSize": filled, "remainingSize": rem, "status": st, "createdAt": created, "updatedAt": updated, "raw": dict(raw)}

def _fill_row(v: str, acct: str, fid: str | None, oid: str | None, mkt: str, can: str, out_id: str | None, side: str | None, px: float | None, size: float | int | None, fee: float | None, filled_at: str | None, tx: str | None, raw: Mapping[str, Any]) -> dict[str, Any]:
    return {"venue": v, "accountId": acct, "fillId": fid, "orderId": oid, "marketId": mkt, "canonicalMarketId": can, "outcomeId": out_id, "side": side, "price": px, "size": size, "fee": fee, "filledAt": filled_at, "txHash": tx, "raw": dict(raw)}
