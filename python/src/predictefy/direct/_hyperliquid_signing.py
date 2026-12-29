"""Hyperliquid L1 canonical msgpack, EIP-712 phantom-agent hashing, and strict wire checks."""
from __future__ import annotations

import hashlib
import math
import re
import struct
from collections.abc import Callable, Mapping
from decimal import Decimal
from fractions import Fraction
from typing import Any

from ..native_signer import keccak256
from . import _polymarket_signing as signing
from ._adapter import check, required_id
from .market_spec import MAX_SAFE_INTEGER, _is_uint
from .wal import Fill

HYPERLIQUID_OUTCOME_ASSET_BASE = 100_000_000
HYPERLIQUID_L1_CHAIN_ID = 1337
HYPERLIQUID_L1_CONTRACT = "0x0000000000000000000000000000000000000000"
CLOID_RE = re.compile(r"\A0x[0-9a-fA-F]{32}\Z")
KEY_HEX_RE = re.compile(r"\A(?:0x)?[0-9a-fA-F]{64}\Z")
OID_STR_RE = re.compile(r"\A[1-9][0-9]{0,15}\Z")
ORIGIN_RE = re.compile(r"\Ahttps://[^\s/?#]+\Z")
AVG_PX_TOL = Fraction(1, 10**6)
MAX_SEEN_FILLS = 4096
SECP_N = signing._N
HALF_N = SECP_N // 2

_CLOID_DOMAIN = b"predictefy.hyperliquid.cloid.v1\0"
_DOMAIN_SEP = keccak256(
    keccak256(b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
    + keccak256(b"Exchange")
    + keccak256(b"1")
    + signing._word(HYPERLIQUID_L1_CHAIN_ID)
    + bytes(32)
)
_AGENT_TYPE = keccak256(b"Agent(string source,bytes32 connectionId)")
_HEX32_RE = re.compile(r"\A0x[0-9a-fA-F]{64}\Z")
_SIG65_RE = re.compile(r"\A0x[0-9a-fA-F]{130}\Z")
_WIRE_DEC_RE = re.compile(r"\A[0-9]{1,16}(?:\.[0-9]{1,8})?\Z")
_COIN_ASSET_RE = re.compile(r"\A@?(?:0|[1-9][0-9]{0,15})\Z")
_AMBIGUOUS_ERR_RE = re.compile(
    r"timeout|timed[\s_-]*out|deadline exceeded|network|connection (?:reset|refused|closed|error|lost)"
    r"|bad gateway|\b(?:429|502|503|504)\b|unavailable|unknown|rate[\s_-]*limit|too many requests|internal error",
    re.I,
)
_SECRET_RE = re.compile(r"[0-9a-f]{64}|private[ _-]?key|signature", re.I)
_ERROR_KEYS = ("error", "err", "errors", "reason", "message")
_CANCEL_FLAGS = ("canceled", "cancelled", "ok", "success")
_BUY_SIDES = frozenset(("b", "buy", "bid"))
_SELL_SIDES = frozenset(("a", "sell", "ask"))
_MP_INTS = ((0xFF, 0xCC, ">B"), (0xFFFF, 0xCD, ">H"), (0xFFFFFFFF, 0xCE, ">I"))


def _mp_hdr(n: int, fmax: int, fbase: int, t8: int | None, t16: int, t32: int) -> bytes:
    if n <= fmax:
        return bytes([fbase | n])
    if t8 is not None and n <= 0xFF:
        return bytes([t8, n])
    if n <= 0xFFFF:
        return bytes([t16]) + struct.pack(">H", n)
    check(n <= 0xFFFFFFFF)
    return bytes([t32]) + struct.pack(">I", n)


def encode_msgpack(v: Any) -> bytes:
    if type(v) is bool:
        return b"\xc3" if v else b"\xc2"
    if type(v) is int:
        check(0 <= v <= MAX_SAFE_INTEGER)
        if v <= 0x7F:
            return bytes([v])
        for lim, tag, fmt in _MP_INTS:
            if v <= lim:
                return bytes([tag]) + struct.pack(fmt, v)
        return b"\xcf" + struct.pack(">Q", v)
    if type(v) is str:
        raw = v.encode("utf-8")
        return _mp_hdr(len(raw), 31, 0xA0, 0xD9, 0xDA, 0xDB) + raw
    if type(v) is list:
        return _mp_hdr(len(v), 15, 0x90, None, 0xDC, 0xDD) + b"".join(encode_msgpack(x) for x in v)
    if type(v) is dict:
        return _mp_hdr(len(v), 15, 0x80, None, 0xDE, 0xDF) + b"".join(
            encode_msgpack(k) + encode_msgpack(x) for k, x in v.items()
        )
    raise ValueError("Invalid venue data")


def outcome_asset_id(outcome: int, side: int) -> int:
    check(type(outcome) is int and outcome >= 0 and type(side) is int and side in (0, 1))
    base = HYPERLIQUID_OUTCOME_ASSET_BASE + 10 * outcome
    check(base + 1 <= MAX_SAFE_INTEGER)
    return base + side


def derive_hyperliquid_cloid(owner: str, idempotency_key: str) -> str:
    owner_addr = signing.address(owner).lower()
    check(type(idempotency_key) is str and bool(idempotency_key))
    digest = hashlib.sha256(_CLOID_DOMAIN + owner_addr.encode() + b"\0" + idempotency_key.encode()).digest()
    return "0x" + digest[:16].hex()


def hyperliquid_action_hash(
    action: dict[str, Any], nonce: int, vault_address: str | None = None, expires_after: int | None = None,
) -> bytes:
    check(_is_uint(nonce) and nonce > 0)
    buf = bytearray(encode_msgpack(action)) + struct.pack(">Q", nonce)
    if vault_address is not None:
        buf.extend(b"\x01" + bytes.fromhex(signing.address(vault_address)[2:]))
    else:
        buf.append(0)
    if expires_after is not None:
        check(_is_uint(expires_after) and expires_after > 0)
        buf.extend(b"\x00" + struct.pack(">Q", expires_after))
    return keccak256(bytes(buf))


def hyperliquid_l1_digest(is_mainnet: bool, connection_id: bytes) -> bytes:
    check(type(is_mainnet) is bool and type(connection_id) is bytes and len(connection_id) == 32)
    source = b"a" if is_mainnet else b"b"
    return keccak256(b"\x19\x01" + _DOMAIN_SEP + keccak256(_AGENT_TYPE + keccak256(source) + connection_id))


def wire_decimal(value: Any, *, max_one: bool) -> tuple[str, Fraction]:
    limit = 1 if max_one else MAX_SAFE_INTEGER
    if type(value) is int:
        check(0 < value <= limit)
        text = str(value)
    elif type(value) is float:
        check(math.isfinite(value) and 0.0 < value <= limit)
        text = format(Decimal(repr(value)), "f")
    elif type(value) is Decimal:
        check(
            value.is_finite()
            and 0 < value <= limit
            and value.adjusted() >= -8
            and len(value.as_tuple().digits) <= 512
        )
        text = format(value, "f")
    elif type(value) is str:
        check(len(value) <= 512)
        text = value
    else:
        raise ValueError("Invalid venue data")
    text = (text.rstrip("0").rstrip(".") or "0") if "." in text else text
    check(bool(_WIRE_DEC_RE.fullmatch(text)))
    frac = Fraction(text)
    check(0 < frac <= limit)
    return text, frac


def parse_oid(value: Any) -> int:
    check(
        (type(value) is int and 0 < value <= MAX_SAFE_INTEGER)
        or (type(value) is str and bool(OID_STR_RE.fullmatch(value)))
    )
    parsed = int(value)
    check(0 < parsed <= MAX_SAFE_INTEGER)
    return parsed


def parse_cloid(value: Any) -> str:
    check(type(value) is str and bool(CLOID_RE.fullmatch(value)))
    assert type(value) is str
    return value


def parse_asset(value: Any) -> int:
    check(type(value) is int and 0 <= value <= MAX_SAFE_INTEGER)
    assert type(value) is int
    return value


def parse_coin(value: Any) -> int | str:
    if type(value) is int:
        return parse_asset(value)
    check(type(value) is str and bool(value.strip()))
    assert type(value) is str
    if _COIN_ASSET_RE.fullmatch(value):
        return parse_asset(int(value[1:] if value.startswith("@") else value))
    return value


def sig_bytes(sig: Any) -> bytes:
    if type(sig) is str and _SIG65_RE.fullmatch(sig):
        raw = bytes.fromhex(sig[2:])
    elif isinstance(sig, Mapping) and set(sig.keys()) == {"r", "s", "v"}:
        r_s, s_s, v = sig["r"], sig["s"], sig["v"]
        check(
            type(r_s) is str and bool(_HEX32_RE.fullmatch(r_s))
            and type(s_s) is str and bool(_HEX32_RE.fullmatch(s_s))
            and type(v) is int and v in (27, 28)
        )
        raw = bytes.fromhex(r_s[2:]) + bytes.fromhex(s_s[2:]) + bytes([v])
    else:
        raise ValueError("Invalid venue data")
    check(
        0 < int.from_bytes(raw[:32], "big") < SECP_N
        and 0 < int.from_bytes(raw[32:64], "big") <= HALF_N
        and raw[64] in (27, 28)
    )
    return raw


def no_refusal(obj: Mapping[str, Any]) -> None:
    for key in _ERROR_KEYS:
        check(obj.get(key) in (None, "", [], {}))


def safe_error(value: Any) -> str:
    check(type(value) is str and bool(value.strip()) and not _AMBIGUOUS_ERR_RE.search(value))
    assert type(value) is str
    if len(value) > 512 or _SECRET_RE.search(value):
        return "hyperliquid rejected the request"
    return value.strip()


def _validate_err_fields(obj: Mapping[str, Any], *, required: bool) -> None:
    found = False
    for key in _ERROR_KEYS:
        if key in obj and obj[key] is not None:
            val = obj[key]
            found = True
            if type(val) is list:
                check(bool(val))
                for item in val:
                    safe_error(item)
            else:
                safe_error(val)
    check(not required or found)


def check_cancel_flags(levels: tuple[Mapping[str, Any], ...], *, expect_true: bool) -> None:
    for lvl in levels:
        for key in _CANCEL_FLAGS:
            if key in lvl:
                if expect_true:
                    check(lvl[key] is True)
                elif key != "ok":
                    check(lvl[key] is False if key != "success" else lvl[key] is not True)


def _parse_side(value: Any) -> str:
    if type(value) is bool:
        return "buy" if value else "sell"
    check(type(value) is str)
    sl = value.lower()
    check(sl in _BUY_SIDES or sl in _SELL_SIDES)
    return "buy" if sl in _BUY_SIDES else "sell"


_ECHO_SPECS: tuple[tuple[str, str, Callable[[Any], Any]], ...] = (
    ("cloid", "cloid", lambda v: parse_cloid(v).lower()),
    ("clientOrderId", "cloid", lambda v: parse_cloid(v).lower()),
    ("oid", "oid", parse_oid),
    ("orderId", "oid", parse_oid),
    ("asset", "asset", parse_asset),
    ("a", "asset", parse_asset),
    ("coin", "coin", parse_coin),
    ("b", "side", _parse_side),
    ("isBuy", "side", _parse_side),
    ("side", "side", _parse_side),
    ("signature", "sig", sig_bytes),
    ("sig", "sig", sig_bytes),
)


def extract_echoes(levels: tuple[Mapping[str, Any], ...]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for lvl in levels:
        for src, dst, parse in _ECHO_SPECS:
            if lvl.get(src) is not None:
                val = parse(lvl[src])
                check(dst not in out or out[dst] == val)
                out[dst] = val
    return out


def err_levels(data: dict[str, Any]) -> tuple[Mapping[str, Any], ...]:
    check(
        data.get("canceled") is not True
        and data.get("cancelled") is not True
        and data.get("fills") in (None, [])
        and data.get("resting") is None
        and data.get("filled") is None
        and data.get("statuses") in (None, [])
    )
    _validate_err_fields(data, required=False)
    resp_err = data.get("response")
    if type(resp_err) is str:
        safe_error(resp_err)
        return (data,)
    check(
        type(resp_err) is dict
        and bool(resp_err)
        and resp_err.get("canceled") is not True
        and resp_err.get("cancelled") is not True
        and resp_err.get("fills") in (None, [])
        and resp_err.get("data") is None
        and resp_err.get("resting") is None
        and resp_err.get("filled") is None
    )
    assert type(resp_err) is dict
    _validate_err_fields(resp_err, required=True)
    return (data, resp_err)


def ok_row(
    data: dict[str, Any], allowed_types: tuple[str | None, ...], *, no_cancel: bool,
) -> tuple[dict[str, Any], dict[str, Any], Any]:
    check(data.get("status") == "ok" and (not no_cancel or (data.get("canceled") is not True and data.get("cancelled") is not True)))
    no_refusal(data)
    resp = data.get("response")
    check(type(resp) is dict and resp.get("type") in allowed_types and (not no_cancel or (resp.get("canceled") is not True and resp.get("cancelled") is not True)))
    assert type(resp) is dict
    no_refusal(resp)
    inner = resp.get("data")
    check(type(inner) is dict and (not no_cancel or (inner.get("canceled") is not True and inner.get("cancelled") is not True)))
    assert type(inner) is dict
    no_refusal(inner)
    rows = inner.get("statuses")
    check(type(rows) is list and len(rows) == 1)
    assert type(rows) is list
    return resp, inner, rows[0]


def check_order_identity(
    echoes: dict[str, Any], *, cloid_low: str, asset: int, coin: str | None,
    side: str, sig_bytes_val: bytes, order_oid: int | None,
    cloid_by_oid: Mapping[int, str], want_oid: int | None, bind_oid: int | None = None,
) -> None:
    check(
        (want_oid is None or "oid" not in echoes or echoes["oid"] == want_oid)
        and (bind_oid is None or "oid" not in echoes or echoes["oid"] == bind_oid)
        and ("cloid" not in echoes or echoes["cloid"] == cloid_low)
        and (
            "oid" not in echoes
            or ((order_oid is None or echoes["oid"] == order_oid) and cloid_by_oid.get(echoes["oid"]) in (None, cloid_low))
        )
        and ("asset" not in echoes or echoes["asset"] == asset)
        and ("coin" not in echoes or (echoes["coin"] == asset if type(echoes["coin"]) is int else (coin is not None and echoes["coin"] == coin)))
        and ("side" not in echoes or echoes["side"] == side)
        and ("sig" not in echoes or echoes["sig"] == sig_bytes_val)
    )


def _fill_id(raw: Any, oid: int, idx: int) -> str:
    return str(parse_oid(raw)) if type(raw) is int else (required_id(raw) if raw is not None else f"{oid}:{idx}")


def parse_fills(
    oid: int, filled: Mapping[str, Any], *, cloid_low: str, asset: int, coin: str | None,
    side: str, sig_bytes_val: bytes, limit_price: Fraction, remaining: Fraction,
    filled_size: Fraction, seen_fill_ids: set[str], order_oid: int | None,
    cloid_by_oid: Mapping[int, str], want_oid: int | None,
) -> tuple[tuple[Fill, ...], Fraction, set[str]]:
    check(filled.get("totalSz") is not None)
    _, total_sz = wire_decimal(filled["totalSz"], max_one=False)
    check(total_sz > 0)
    avg_px = wire_decimal(filled["avgPx"], max_one=True)[1] if filled.get("avgPx") is not None else None
    raw_fills = filled.get("fills")
    if raw_fills is not None:
        check(total_sz <= remaining and type(raw_fills) is list and bool(raw_fills))
        fills, seen, sum_sz, sum_ntl = [], set[str](), Fraction(0), Fraction(0)
        for idx, entry in enumerate(raw_fills):
            check(type(entry) is dict and entry.get("canceled") is not True and entry.get("cancelled") is not True)
            no_refusal(entry)
            check_order_identity(
                extract_echoes((entry,)), cloid_low=cloid_low, asset=asset, coin=coin,
                side=side, sig_bytes_val=sig_bytes_val, order_oid=order_oid,
                cloid_by_oid=cloid_by_oid, want_oid=want_oid, bind_oid=oid,
            )
            _, f_sz = wire_decimal(entry.get("sz") if entry.get("sz") is not None else entry.get("size"), max_one=False)
            _, f_px = wire_decimal(entry.get("px") if entry.get("px") is not None else entry.get("price"), max_one=True)
            check(f_px <= limit_price if side == "buy" else f_px >= limit_price)
            tid, fill_id = entry.get("tid"), entry.get("fillId")
            if tid is not None and fill_id is not None:
                check(_fill_id(tid, oid, idx) == _fill_id(fill_id, oid, idx))
            fid = _fill_id(tid if tid is not None else fill_id, oid, idx)
            check(fid not in seen and fid not in seen_fill_ids)
            seen.add(fid)
            sum_sz, sum_ntl = sum_sz + f_sz, sum_ntl + f_sz * f_px
            fills.append(Fill(fid, float(f_sz), float(f_px)))
        check(len(seen_fill_ids) + len(seen) <= MAX_SEEN_FILLS)
        wavg = sum_ntl / sum_sz
        check(sum_sz == total_sz and (wavg <= limit_price if side == "buy" else wavg >= limit_price) and (avg_px is None or abs(wavg - avg_px) <= AVG_PX_TOL))
        return tuple(fills), sum_sz, seen
    check(avg_px is not None)
    assert avg_px is not None
    check(avg_px <= limit_price if side == "buy" else avg_px >= limit_price)
    fid = f"agg:{oid}:{int(total_sz * 10**8)}:{int(avg_px * 10**8)}"
    if fid in seen_fill_ids:
        return (), Fraction(0), set()
    if filled_size > 0:
        raise ValueError("Ambiguous aggregate fill without per-fill IDs after prior fills")
    check(total_sz <= remaining and len(seen_fill_ids) < MAX_SEEN_FILLS)
    return (Fill(fid, float(total_sz), float(avg_px)),), total_sz, {fid}
