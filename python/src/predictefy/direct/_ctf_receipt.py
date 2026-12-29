"""Pure, fail-closed CTF receipt, cancel, and no-eviction order-binding parser (#118)."""
from __future__ import annotations

import math, re, threading
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace
from fractions import Fraction
from typing import Any, Literal, TypeVar

from . import _polymarket_signing as signing
from ._adapter import MAX_SAFE_INTEGER, check, quantity, receipt, required_id
from .session import OrderResult, VenueResponse
from .wal import DirectOrder, Fill, _valid_id

_T = TypeVar("_T"); _U256, _PX_SCALE = (1 << 256) - 1, 10**6; _AVG_TOL = Fraction(1, 10**6); _TERMINAL_SUBMIT = object()
_UINT_RE, _HEX32_RE, _HEX65_RE = re.compile(r"\A(?:0|[1-9][0-9]{0,77})\Z"), re.compile(r"\A0x[0-9a-fA-F]{64}\Z"), re.compile(r"\A0x[0-9a-fA-F]{130}\Z")
_OPEN = frozenset(("open", "rested", "resting", "live", "new", "pending", "pending_new", "active"))
_PARTIAL, _FILLED, _CANCELED = frozenset(("partially_filled", "partial", "partial_fill", "partly_filled")), frozenset(("filled", "matched", "executed", "closed")), frozenset(("canceled", "cancelled", "expired"))
_PART_CANC, _REJECTED = frozenset(("partial_fill_canceled", "partially_filled_canceled", "canceled_partial", "cancelled_partial", "expired_partial")), frozenset(("rejected", "failed", "invalid", "error"))
_ALL_STATES = _OPEN | _PARTIAL | _FILLED | _CANCELED | _PART_CANC | _REJECTED
_SET_FAIL, _SET_CONF = frozenset(("failed", "reverted", "rejected", "error")), frozenset(("confirmed", "settled", "finalized", "mined", "completed", "onchain_confirmed", "on_chain_confirmed"))
_SET_PEND, _SET_CANC = frozenset(("pending", "submitted", "broadcast", "mining", "matched", "processing", "unconfirmed")), frozenset(("canceled", "cancelled", "voided"))
_ALL_SET = _SET_FAIL | _SET_CONF | _SET_PEND | _SET_CANC
_ENV_KEYS, _CID_KEYS, _OID_KEYS = ("data", "result", "order", "body"), ("clientOrderId", "client_order_id"), ("orderId", "orderID", "order_id", "orderHash", "order_hash", "id")
_FOID_KEYS, _MKT_KEYS = _OID_KEYS[:-1], ("marketId", "market_id")
_TOK_KEYS, _MAKER_KEYS, _SALT_KEYS = ("tokenId", "token_id", "assetId", "asset_id", "outcomeId", "outcome_id", "outcome"), ("maker", "makerAddress", "maker_address"), ("salt",)
_SIG_KEYS, _SIDE_KEYS, _OPX_KEYS, _SET_KEYS = ("signature", "sig"), ("side", "orderSide"), ("limitPrice", "limit_price", "price"), ("settlementStatus", "settlement_status")
_FILL_KEYS, _FID_KEYS = ("fills", "executions", "trades", "matches"), ("fillId", "fill_id", "execId", "tradeId", "id")
_FQTY_KEYS, _FPX_KEYS = ("size", "quantity", "qty", "filledSize", "shares"), ("price", "fillPrice", "executionPrice", "avgExecutionPrice", "avgPrice", "avgPx", "lastPrice")
_AQTY_KEYS = ("filledQuantity", "filledSize", "filledQty", "filledShares", "executedShares", "cumQuantity", "cumQty", "executedQty", "executedQuantity")
_EPX_KEYS, _USD_KEYS = ("avgExecutionPrice", "averagePrice", "avgPrice", "avgPx", "executionPrice", "fillPrice"), ("usdGross", "usd_gross", "grossUsd", "grossNotional", "filledNotional", "executedNotional", "notionalUsd")
_OQTY_KEYS, _RQTY_KEYS = ("originalQuantity", "originalSize", "originalQty", "origQty", "requestedQuantity", "requestedSize", "requestedQty", "quantity", "size"), ("remainingQuantity", "remainingSize", "remainingQty", "leavesQty", "leavesQuantity", "unfilledQuantity", "unfilledSize", "unfilledQty")
_CBOL_KEYS, _CLST_KEYS = ("canceled", "cancelled", "removed"), ("orderIds", "order_ids", "canceledOrderIds", "cancelledOrderIds", "removedIds", "removed_ids")
_CREF_KEYS = ("not_canceled", "notCanceled", "not_cancelled", "notCancelled", "failed", "noop")
_OC_KEYS = ("onChainCanceled", "onChainCancelled", "onchainCanceled", "onchainCancelled", "onchainConfirmed", "onChainConfirmed", "cancelConfirmedOnChain", "removedOnChain")
_TX_KEYS = ("cancelTxHash", "txHash", "transactionHash")

def _uint_str(v: Any) -> str:
    if type(v) is int: check(0 <= v <= _U256); return str(v)
    check(type(v) is str and bool(_UINT_RE.fullmatch(v)) and 0 <= int(v) <= _U256); return str(v)
def _norm_token(v: Any) -> str: return _uint_str(v) if type(v) is int else required_id(v)
def _norm_sig(v: Any) -> str: check(type(v) is str and bool(_HEX65_RE.fullmatch(v))); return str(v).lower()
def _norm_tx(v: Any) -> str: check(type(v) is str and bool(_HEX32_RE.fullmatch(v)) and int(v, 16) != 0); return str(v).lower()
def _norm_side(v: Any) -> Literal["buy", "sell"]:
    if type(v) is int: check(v in (0, 1)); return "buy" if v == 0 else "sell"
    check(type(v) is str); low = v.strip().lower()
    if low in ("0", "buy", "bid"): return "buy"
    if low in ("1", "sell", "ask"): return "sell"
    raise ValueError("Invalid side")
def _parse_qty(raw: Any) -> Fraction:
    if type(raw) is Fraction: check(0 <= raw <= MAX_SAFE_INTEGER); return raw
    return quantity(raw)
def _parse_px(raw: Any, *, allow_one: bool = True) -> Fraction:
    val = raw.get("value") if type(raw) is dict else raw
    check(val is not None and val != ""); px = _parse_qty(val)
    check(0 < px <= 1 if allow_one else 0 < px < 1); return px
def _parse_limit_px(raw: Any) -> Fraction: return _parse_px(raw, allow_one=False)
def _has_error(box: Mapping[str, Any]) -> bool:
    errno = box.get("errno")
    return any(box.get(k) not in (None, "", [], {}) for k in ("error", "errors", "reason")) or (errno is not None and not (type(errno) is int and errno == 0))
def _consistent(boxes: list[dict[str, Any]], keys: tuple[str, ...], parse: Callable[[Any], _T]) -> _T | None:
    found: _T | None = None
    for box in boxes:
        for key in keys:
            if (val := box.get(key)) is not None and val != "":
                parsed = parse(val)
                check(found is None or found == parsed); found = parsed
    return found
def _boxes(data: dict[str, Any]) -> list[dict[str, Any]]:
    out = [data]
    for wrap in _ENV_KEYS:
        if (nested := data.get(wrap)) is not None:
            check(type(nested) is dict); out.append(nested)
            if wrap != "order" and (inner := nested.get("order")) is not None:
                check(type(inner) is dict); out.append(inner)
    return out
def _status_field(boxes: list[dict[str, Any]], keys: tuple[str, ...], allowed: frozenset[str]) -> str:
    found: list[str] = []
    for box in boxes:
        for key in keys:
            if (val := box.get(key)) is not None and val != "":
                check(type(val) is str and (norm := val.strip().lower()) in allowed); found.append(norm)
    check(all(s == found[0] for s in found[1:]))
    return found[0] if found else ""
def _bool_field(boxes: list[dict[str, Any]], keys: tuple[str, ...]) -> bool | None:
    vals = [box[k] for box in boxes for k in keys if k in box and box[k] is not None]
    check(all(type(v) is bool for v in vals) and all(v == vals[0] for v in vals[1:]))
    return vals[0] if vals else None
def _within_limit(px: Fraction, b: SubmittedCtfOrderBinding) -> bool: return px <= b.price if b.side == "buy" else px >= b.price

@dataclass(frozen=True, slots=True)
class SubmittedCtfOrderBinding:
    """Immutable identity snapshot for a signed CTF order awaiting receipt."""
    client_order_id: str; token_id: str; maker: str; side: Literal["buy", "sell"]
    price: Fraction; quantity: Fraction; salt: str; signature: str; venue_order_id: str | None = None
    market_id: str | None = None; digest: str | None = field(default=None, compare=False)
    def __post_init__(self) -> None:
        maker = signing.address(self.maker)
        check(int(maker, 16) != 0 and type(self.side) is str and self.side in ("buy", "sell"))
        check(type(self.price) is Fraction and 0 < self.price < 1 and type(self.quantity) is Fraction and self.quantity > 0)
        object.__setattr__(self, "client_order_id", required_id(self.client_order_id)); object.__setattr__(self, "token_id", _norm_token(self.token_id))
        object.__setattr__(self, "maker", maker); object.__setattr__(self, "salt", _uint_str(self.salt))
        object.__setattr__(self, "signature", _norm_sig(self.signature)); object.__setattr__(self, "venue_order_id", required_id(self.venue_order_id) if self.venue_order_id is not None else None)
        object.__setattr__(self, "market_id", required_id(self.market_id) if self.market_id is not None else None)
        object.__setattr__(self, "digest", _norm_tx(self.digest) if self.digest is not None else None)

@dataclass(frozen=True, slots=True)
class _Matches:
    """The cash of a fill and the size and stated price of each match. A reader passes it on, and JSON cannot hold one."""
    cash: int; legs: tuple[tuple[int, Fraction | None], ...]
    only_id: str | None = None  # The ID of the match, when there is one match and it has an ID.
    def check_limit(self, b: SubmittedCtfOrderBinding) -> None:
        """Check every match and the cash against the signed limit, because an average can hide a match beyond it."""
        check(all(px is None or _within_limit(px, b) for _, px in self.legs))
        # A match with no price can cost anything from zero to a buy limit, or from a sell limit to one.
        low, high = (Fraction(0), b.price) if b.side == "buy" else (b.price, Fraction(1))
        check(sum(math.floor(n * (low if px is None else px)) for n, px in self.legs) <= self.cash <= sum(math.ceil(n * (high if px is None else px)) for n, px in self.legs))

class BoundedOrderRegistry:
    """Thread-safe no-eviction registry for active CTF order bindings and cancels."""
    __slots__ = ("_lock", "_max_entries", "_by_client", "_by_venue", "_pending_cancels", "_cancel_signed", "_cancel_overflow")
    def __init__(self, max_entries: int = 4096) -> None:
        check(type(max_entries) is int and max_entries > 0)
        self._lock, self._max_entries = threading.RLock(), max_entries
        self._by_client: dict[str, SubmittedCtfOrderBinding] = {}; self._by_venue: dict[str, str] = {}
        self._pending_cancels: dict[str, int] = {}; self._cancel_signed = self._cancel_overflow = False
    @property
    def max_entries(self) -> int: return self._max_entries
    @property
    def pending_cancels(self) -> dict[str, int]:
        with self._lock: return dict(self._pending_cancels)
    def __len__(self) -> int:
        with self._lock: return len(self._by_client)
    def register(self, binding: SubmittedCtfOrderBinding) -> None:
        check(type(binding) is SubmittedCtfOrderBinding)
        with self._lock:
            check(binding.client_order_id not in self._by_client and (binding.venue_order_id is None or binding.venue_order_id not in self._by_venue))
            if len(self._by_client) >= self._max_entries: raise RuntimeError("Order registry at capacity; release terminal orders before registering")
            self._by_client[binding.client_order_id] = binding
            if binding.venue_order_id is not None: self._by_venue[binding.venue_order_id] = binding.client_order_id
    def get(self, client_order_id: str) -> SubmittedCtfOrderBinding | None:
        cid = required_id(client_order_id)
        with self._lock: return self._by_client.get(cid)
    def get_by_venue_id(self, venue_order_id: str) -> SubmittedCtfOrderBinding | None:
        vid = required_id(venue_order_id)
        with self._lock: return self._by_client.get(cid) if (cid := self._by_venue.get(vid)) is not None else None
    def bind_venue_order_id(self, client_order_id: str, venue_order_id: str) -> SubmittedCtfOrderBinding:
        cid, vid = required_id(client_order_id), required_id(venue_order_id)
        with self._lock:
            cur = self._by_client.get(cid); check(cur is not None); assert cur is not None
            check((cur.venue_order_id is None or cur.venue_order_id == vid) and self._by_venue.get(vid) in (None, cid))
            updated = replace(cur, venue_order_id=vid); self._by_client[cid], self._by_venue[vid] = updated, cid; return updated
    def release(
        self,
        client_order_id: str,
        *,
        salt: int | str | None = None,
        venue_order_id: str | None = None,
        order: DirectOrder | None = None,
        digest: str | None = None,
        signature: str | None = None,
        clear_pending_cancel: bool = True,
    ) -> SubmittedCtfOrderBinding | None:
        cid = required_id(client_order_id)
        exp_salt = _uint_str(salt) if salt is not None else None
        exp_vid = required_id(venue_order_id) if venue_order_id is not None else None
        exp_digest = _norm_tx(digest) if digest is not None else None
        exp_sig = _norm_sig(signature) if signature is not None else None
        check(type(clear_pending_cancel) is bool)
        if order is not None:
            check(type(order) is DirectOrder and order.id == cid)
            exp_tok, exp_mkt, exp_side = _norm_token(order.outcome_id), required_id(order.market_id), _norm_side(order.side)
            check(type(order.price) in (int, float) and math.isfinite(order.price) and 0 < order.price < 1)
            check(type(order.size) in (int, float) and math.isfinite(order.size) and 0 < order.size <= MAX_SAFE_INTEGER)
            exp_px, exp_qty = Fraction(str(order.price)), Fraction(str(order.size))
        else:
            exp_tok = exp_mkt = exp_side = exp_px = exp_qty = None
        with self._lock:
            cur = self._by_client.get(cid)
            removed: SubmittedCtfOrderBinding | None = None
            if cur is not None and (
                (exp_salt is None or cur.salt == exp_salt)
                and (exp_vid is None or cur.venue_order_id == exp_vid)
                and (exp_digest is None or cur.digest == exp_digest)
                and (exp_sig is None or cur.signature == exp_sig)
                and (
                    order is None
                    or (
                        cur.token_id == exp_tok
                        and (cur.market_id is None or cur.market_id == exp_mkt)
                        and cur.side == exp_side
                        and cur.price == exp_px
                        and cur.quantity == exp_qty
                    )
                )
            ):
                removed = self._by_client.pop(cid)
                if removed.venue_order_id is not None and self._by_venue.get(removed.venue_order_id) == cid:
                    del self._by_venue[removed.venue_order_id]
            if clear_pending_cancel:
                vid_to_clear = removed.venue_order_id if removed is not None else None
                if vid_to_clear is None and exp_vid is not None and self._by_venue.get(exp_vid) is None:
                    vid_to_clear = exp_vid
                if vid_to_clear is not None:
                    self._pending_cancels.pop(vid_to_clear, None)
            return removed
    def record_pending_cancel(self, venue_order_id: str) -> None:
        vid = required_id(venue_order_id)
        with self._lock:
            if vid not in self._pending_cancels and len(self._pending_cancels) >= self._max_entries:
                raise RuntimeError("Too many pending cancellations; pass expected_order_id to clear existing cancellations")
            self._cancel_signed = True; self._pending_cancels[vid] = self._pending_cancels.get(vid, 0) + 1
    def _consume_cancel(self, oid: str | None) -> None:
        if oid is not None and oid in self._pending_cancels:
            if self._pending_cancels[oid] <= 1: del self._pending_cancels[oid]
            else: self._pending_cancels[oid] -= 1
    def only_pending_cancel(self) -> str | None:
        with self._lock: return next(iter(self._pending_cancels)) if len(self._pending_cancels) == 1 else None
    def settle_cancel(self, venue_order_id: str, canceled: bool) -> None:
        """Record a clear cancel answer. The order can be unknown here, for example after a restart."""
        with self._lock:
            self._consume_cancel(venue_order_id)
            if canceled and (cid := self._by_venue.get(venue_order_id)) is not None:
                self.release(cid, venue_order_id=venue_order_id, clear_pending_cancel=False)
    def clear(self) -> None:
        with self._lock: self._by_client.clear(); self._by_venue.clear(); self._pending_cancels.clear(); self._cancel_overflow = False

def _check_fill_id(e: dict[str, Any], keys: tuple[str, ...], parse: Callable[[Any], _T], expected: _T | None, seen: dict[str, Any], slot: str) -> None:
    if (val := _consistent([e], keys, parse)) is not None:
        check((expected is None or val == expected) and (slot not in seen or seen[slot] == val))
        seen[slot] = val

def _parse_fills(
    boxes: list[dict[str, Any]], *, oid: str | None = None, cid: str | None = None, tok: str | None = None,
    maker: str | None = None, side: Literal["buy", "sell"] | None = None, mkt: str | None = None,
    exp_oid: str | None = None, exp_cid: str | None = None, binding: SubmittedCtfOrderBinding | None = None,
) -> tuple[bool, list[Fill], Fraction, list[Fraction], Fraction]:
    e_oid = binding.venue_order_id if (binding is not None and binding.venue_order_id is not None) else (exp_oid if exp_oid is not None else oid)
    e_cid = binding.client_order_id if binding is not None else (exp_cid if exp_cid is not None else cid)
    e_tok, e_maker = (binding.token_id if binding is not None else tok), (binding.maker if binding is not None else maker)
    e_side = binding.side if binding is not None else side
    e_mkt = binding.market_id if (binding is not None and binding.market_id is not None) else mkt
    sets: list[list[tuple[Fill, Fraction, Fraction]]] = []; seen_id: dict[str, Any] = {}
    for box in boxes:
        for key in _FILL_KEYS:
            if key in box and box[key] is not None:
                check(type(box[key]) is list)
                entries: list[tuple[Fill, Fraction, Fraction]] = []; seen: set[str] = set()
                for e in box[key]:
                    check(type(e) is dict)
                    _check_fill_id(e, _FOID_KEYS, required_id, e_oid, seen_id, "oid")
                    _check_fill_id(e, _CID_KEYS, required_id, e_cid, seen_id, "cid")
                    _check_fill_id(e, _TOK_KEYS, _norm_token, e_tok, seen_id, "tok")
                    _check_fill_id(e, _MAKER_KEYS, signing.address, e_maker, seen_id, "maker")
                    _check_fill_id(e, _SIDE_KEYS, _norm_side, e_side, seen_id, "side")
                    _check_fill_id(e, _MKT_KEYS, required_id, e_mkt, seen_id, "mkt")
                    fid, fqty, fpx = _consistent([e], _FID_KEYS, required_id), _consistent([e], _FQTY_KEYS, _parse_qty), _consistent([e], _FPX_KEYS, _parse_px)
                    check(fid is not None and fqty is not None and fqty > 0 and fpx is not None and fid not in seen)
                    assert fid is not None and fqty is not None and fpx is not None
                    seen.add(fid); entries.append((Fill(fid, float(fqty), float(fpx)), fqty, fpx))
                sets.append(entries)
    if not sets: return False, [], Fraction(0), [], Fraction(0)
    first = {f.fill_id: (q, p) for f, q, p in sets[0]}
    check(all({f.fill_id: (q, p) for f, q, p in other} == first for other in sets[1:]))
    return True, [f for f, _, _ in sets[0]], sum((q for _, q, _ in sets[0]), Fraction(0)), [p for _, _, p in sets[0]], sum((q * p for _, q, p in sets[0]), Fraction(0))

def _verify_identity(boxes: list[dict[str, Any]], binding: SubmittedCtfOrderBinding | None, exp_cid: str | None, exp_oid: str | None) -> tuple[str | None, str | None, str | None, str | None, Literal["buy", "sell"] | None, str | None]:
    oid, cid = _consistent(boxes, _OID_KEYS, required_id), _consistent(boxes, _CID_KEYS, required_id)
    tok, maker, side = _consistent(boxes, _TOK_KEYS, _norm_token), _consistent(boxes, _MAKER_KEYS, signing.address), _consistent(boxes, _SIDE_KEYS, _norm_side)
    mkt = _consistent(boxes, _MKT_KEYS, required_id)
    check((exp_cid is None or cid is None or cid == exp_cid) and (exp_oid is None or oid is None or oid == exp_oid))
    if binding is not None:
        check((exp_cid is None or exp_cid == binding.client_order_id) and (cid is None or cid == binding.client_order_id))
        check((exp_oid is None or binding.venue_order_id is None or exp_oid == binding.venue_order_id) and (oid is None or binding.venue_order_id is None or oid == binding.venue_order_id))
        check((tok is None or tok == binding.token_id) and (maker is None or maker == binding.maker) and (side is None or side == binding.side) and (mkt is None or binding.market_id is None or mkt == binding.market_id))
        for keys, parse, exp in ((_SALT_KEYS, _uint_str, binding.salt), (_SIG_KEYS, _norm_sig, binding.signature), (_OPX_KEYS, _parse_limit_px, binding.price), (_OQTY_KEYS, quantity, binding.quantity)):
            check((echoed := _consistent(boxes, keys, parse)) is None or echoed == exp)
        check((digest := _consistent(boxes, ("digest",), _norm_tx)) is None or binding.digest is None or digest == binding.digest)
    return oid, cid, tok, maker, side, mkt

def _lookup_optional(reg: BoundedOrderRegistry, binding: SubmittedCtfOrderBinding | None, exp_cid: str | None, exp_oid: str | None, cid: str | None, oid: str | None) -> SubmittedCtfOrderBinding | None:
    found: SubmittedCtfOrderBinding | None = None
    for cand, fn in ((exp_cid, reg.get), (cid, reg.get), (exp_oid, reg.get_by_venue_id), (oid, reg.get_by_venue_id)):
        if cand is not None and (b := fn(cand)) is not None: check(found is None or found == b); found = b
    check(binding is None or found == binding)
    return found

def _lookup(reg: BoundedOrderRegistry, binding: SubmittedCtfOrderBinding | None, exp_cid: str | None, exp_oid: str | None, cid: str | None, oid: str | None) -> SubmittedCtfOrderBinding:
    found = _lookup_optional(reg, binding, exp_cid, exp_oid, cid, oid)
    check(found is not None); assert found is not None
    return found

def _exec_summary(
    boxes: list[dict[str, Any]], *, oid: str | None = None, cid: str | None = None, tok: str | None = None,
    maker: str | None = None, side: Literal["buy", "sell"] | None = None, mkt: str | None = None,
    exp_oid: str | None = None, exp_cid: str | None = None, binding: SubmittedCtfOrderBinding | None = None,
) -> tuple[str, str, bool, list[Fill], Fraction, list[Fraction], Fraction, Fraction | None, Fraction | None, Fraction | None]:
    has_arr, fills, etot, fpxs, enot = _parse_fills(boxes, oid=oid, cid=cid, tok=tok, maker=maker, side=side, mkt=mkt, exp_oid=exp_oid, exp_cid=exp_cid, binding=binding)
    return _status_field(boxes, _SET_KEYS, _ALL_SET), _status_field(boxes, ("status", "state"), _ALL_STATES | {"removed"}), has_arr, fills, etot, fpxs, enot, _consistent(boxes, _AQTY_KEYS, quantity), _consistent(boxes, _EPX_KEYS, _parse_px), _consistent(boxes, _USD_KEYS, quantity)

def _eval_submit(boxes: list[dict[str, Any]], exp_cid: str | None, exp_oid: str | None, binding: SubmittedCtfOrderBinding | None) -> tuple[OrderResult, bool]:
    if type(matches := boxes[0].get("signedLimitMatches")) is _Matches:
        # The reply can leave the order's price out, so the limit comes from the signed order.
        price = _limitless_price(matches, binding)
        fill, = boxes[0]["fills"]
        boxes = [{**boxes[0], "fills": [{**fill, "price": price}]}, *boxes[1:]]
    oid, cid, tok, maker, side, mkt = _verify_identity(boxes, binding, exp_cid, exp_oid)
    set_status, status, has_arr, fills, etot, fpxs, enot, agg_qty, agg_px, usd_gross = _exec_summary(boxes, oid=oid, cid=cid, tok=tok, maker=maker, side=side, mkt=mkt, exp_oid=exp_oid, exp_cid=exp_cid, binding=binding)
    check(status == "" or status in _ALL_STATES)
    success, has_err = _bool_field(boxes, ("success",)), any(_has_error(b) for b in boxes)
    has_px, has_usd = agg_px is not None, usd_gross is not None and usd_gross > 0
    total = etot if has_arr else (agg_qty if agg_qty is not None else Fraction(0))
    has_exec = bool(fills) or total > 0 or has_px or has_usd
    if set_status in _SET_FAIL | _SET_CANC and has_exec:
        raise ValueError("Ambiguous settlementStatus with execution")
    check((not has_arr or agg_qty is None or etot == agg_qty) and (not has_usd or total > 0))
    if fills and agg_px is not None: check(min(fpxs) <= agg_px <= max(fpxs) and abs(agg_px - enot / etot) <= _AVG_TOL)
    if usd_gross is not None and total > 0:
        eff_px = usd_gross / total
        check(0 < eff_px <= 1 and (not fills or abs(eff_px - enot / etot) <= _AVG_TOL) and (fills or agg_px is None or abs(eff_px - agg_px) <= _AVG_TOL) and (binding is None or _within_limit(eff_px, binding)))
    if binding is not None and type(matches) is _Matches: matches.check_limit(binding)
    if binding is not None: check(all(_within_limit(p, binding) for p in fpxs) and (not fills or _within_limit(enot / etot, binding)) and (agg_px is None or _within_limit(agg_px, binding)))
    if status in _REJECTED or set_status in _SET_FAIL or success is False or has_err:
        check((status == "" or status in _REJECTED) and (set_status == "" or set_status in _SET_FAIL) and success is not True and not has_exec)
        return OrderResult(False), True
    orig_q, rem_q = _consistent(boxes, _OQTY_KEYS, quantity), _consistent(boxes, _RQTY_KEYS, quantity)
    ref_q = orig_q if orig_q is not None else (binding.quantity if binding is not None else None)
    if status in _OPEN:
        check(not has_exec and set_status not in _SET_CONF | _SET_CANC and (rem_q is None or (rem_q > 0 and (ref_q is None or total + rem_q == ref_q))))
        return OrderResult(True, required_id(oid)), False
    if status in _CANCELED:
        check(not has_exec and set_status not in _SET_CONF)
        return OrderResult(False, required_id(oid)), True
    if total > 0 and not fills: check(agg_px is not None); assert agg_px is not None; fills.append(Fill(required_id(oid), float(total), float(agg_px)))
    if status in _PART_CANC | _PARTIAL:
        check(total > 0 and bool(fills) and (ref_q is None or total < ref_q) and (rem_q is None or rem_q > 0) and (ref_q is None or rem_q is None or total + rem_q == ref_q))
        return OrderResult(True, required_id(oid), tuple(fills)), status in _PART_CANC
    if status in _FILLED:
        check(total > 0 and bool(fills) and (ref_q is None or total == ref_q) and (rem_q is None or rem_q == 0))
        return OrderResult(True, required_id(oid), tuple(fills)), True
    check((not has_px or total > 0) and set_status not in _SET_CANC and (success is True or bool(fills)) and (ref_q is None or total <= ref_q) and (ref_q is None or rem_q is None or total + rem_q == ref_q))
    return OrderResult(True, required_id(oid), tuple(fills)), (ref_q is not None and total == ref_q) or boxes[0].get("terminal") is _TERMINAL_SUBMIT

def parse_ctf_submit_receipt(response: VenueResponse | dict[str, Any], *, expected_client_order_id: str | None = None, expected_order_id: str | None = None, binding: SubmittedCtfOrderBinding | None = None, registry: BoundedOrderRegistry | None = None) -> OrderResult:
    """Parse and strictly verify a CTF order submission receipt, or the fields that a venue reader took from one."""
    exp_cid, exp_oid = (required_id(expected_client_order_id) if expected_client_order_id is not None else None), (required_id(expected_order_id) if expected_order_id is not None else None)
    boxes = _boxes(response if type(response) is dict else receipt(response))
    if registry is None: return _eval_submit(boxes, exp_cid, exp_oid, binding)[0]
    with registry._lock:
        active = _lookup(registry, binding, exp_cid, exp_oid, _consistent(boxes, _CID_KEYS, required_id), _consistent(boxes, _OID_KEYS, required_id))
        res, terminal = _eval_submit(boxes, exp_cid, exp_oid, active)
        if terminal: registry.release(active.client_order_id, salt=active.salt, signature=active.signature, clear_pending_cancel=False)
        elif res.venue_order_id is not None: registry.bind_venue_order_id(active.client_order_id, res.venue_order_id)
        return res

def _cancel_refusals(boxes: list[dict[str, Any]]) -> tuple[set[str], bool]:
    refused: set[str] = set(); gfail = False
    for box in boxes:
        for key in _CREF_KEYS:
            if (val := box.get(key)) in (None, "", [], {}): continue
            if key in ("failed", "noop") and type(val) is bool: gfail = gfail or val
            elif type(val) is dict: check(all(_valid_id(rk, 512) for rk in val)); refused.update(val)
            elif type(val) is list:
                for item in val:
                    if type(item) is str: check(_valid_id(item, 512)); refused.add(item)
                    elif type(item) is dict:
                        if (rid := _consistent([item], _OID_KEYS, required_id)) is not None: refused.add(rid)
                        else: gfail = True
                    else: raise ValueError("Invalid venue data")
            else: raise ValueError("Invalid venue data")
    return refused, gfail

def _cancel_flags(boxes: list[dict[str, Any]]) -> tuple[bool | None, bool | None, set[str] | None]:
    bools: list[bool] = []; lists: list[set[str]] = []
    for box in boxes:
        for key in _CBOL_KEYS:
            if key in box and (val := box[key]) is not None:
                if type(val) is bool: bools.append(val)
                elif type(val) is list: check(all(_valid_id(i, 512) for i in val)); lists.append(set(val))
                else: raise ValueError("Invalid venue data")
        for key in _CLST_KEYS:
            if key in box and (val := box[key]) is not None:
                check(type(val) is list and all(_valid_id(i, 512) for i in val)); lists.append(set(val))
    check(all(v == bools[0] for v in bools[1:]) and all(lst == lists[0] for lst in lists[1:]))
    return (bools[0] if bools else None), _bool_field(boxes, ("success",)), (lists[0] if lists else None)

def _eval_cancel(boxes: list[dict[str, Any]], exp_oid: str | None, binding: SubmittedCtfOrderBinding | None, pending: Mapping[str, int] | None, overflow: bool, require_onchain: bool) -> tuple[bool, str | None]:
    oid, cid, tok, maker, side, mkt = _verify_identity(boxes, binding, None, exp_oid)
    refused, gfail = _cancel_refusals(boxes); has_err = gfail or any(_has_error(b) for b in boxes)
    set_status, status, _, fills, etot, _, _, agg_qty, agg_px, usd_gross = _exec_summary(boxes, oid=oid, cid=cid, tok=tok, maker=maker, side=side, mkt=mkt, exp_oid=exp_oid, binding=binding)
    has_exec = bool(fills) or etot > 0 or (agg_qty is not None and agg_qty > 0) or agg_px is not None or (usd_gross is not None and usd_gross > 0)
    status_claim: bool | None = None if status == "" else (status in _CANCELED | {"removed"})
    bool_val, success_val, list_ids = _cancel_flags(boxes)
    onchain_bool, tx_hash = _bool_field(boxes, _OC_KEYS), _consistent(boxes, _TX_KEYS, _norm_tx)
    matched = exp_oid if exp_oid is not None else (binding.venue_order_id if binding is not None else None)
    if matched is None and pending is not None:
        if overflow or len(pending) > 1: raise ValueError("expected_order_id is required when multiple distinct cancellations are pending")
        check(bool(pending)); matched = next(iter(pending)); check(pending[matched] > 0 and (oid is None or oid == matched))
    if list_ids is None: list_claim: bool | None = None
    elif not list_ids: list_claim = False
    elif matched is not None: check((exp_oid is not None or binding is not None or len(list_ids) == 1) and matched in list_ids and matched not in refused); list_claim = True
    else: check(len(list_ids) == 1 and not (list_ids & refused) and (oid is None or oid in list_ids)); list_claim = True
    refused_target = (matched in refused) if matched is not None else bool(refused)
    outcomes = [v for v in (bool_val, status_claim, list_claim) if v is not None]
    check(all(v == outcomes[0] for v in outcomes[1:]))
    outcome = outcomes[0] if outcomes else None
    if outcome is True or (outcome is None and not (has_err or refused_target or success_val is False) and success_val is True):
        check(success_val is not False and not has_err and not refused_target and (list_ids is not None or not refused) and not has_exec and (set_status == "" or set_status in _SET_CANC))
        if require_onchain: check(onchain_bool is not False and (onchain_bool is True or (tx_hash is not None and set_status in _SET_CANC)))
        return True, matched
    if outcome is False or has_err or refused_target or success_val is False: check(success_val is not True); return False, matched
    raise ValueError("Invalid venue data")

def parse_ctf_cancel_receipt(response: VenueResponse, *, expected_order_id: str | None = None, binding: SubmittedCtfOrderBinding | None = None, registry: BoundedOrderRegistry | None = None, require_onchain_cancel_confirmation: bool = False) -> tuple[bool, str | None]:
    """Parse and strictly verify a CTF order cancellation receipt."""
    check(type(require_onchain_cancel_confirmation) is bool)
    exp_oid = required_id(expected_order_id) if expected_order_id is not None else None
    boxes = _boxes(receipt(response))
    if registry is None: return _eval_cancel(boxes, exp_oid, binding, None, False, require_onchain_cancel_confirmation)
    with registry._lock:
        oid_raw, cid_raw = _consistent(boxes, _OID_KEYS, required_id), _consistent(boxes, _CID_KEYS, required_id)
        pending = registry._pending_cancels if (exp_oid is None and registry._cancel_signed) else None
        if exp_oid is None and binding is None and pending is not None and (registry._cancel_overflow or len(pending) > 1):
            raise ValueError("expected_order_id is required when multiple distinct cancellations are pending")
        cand_oid = exp_oid if exp_oid is not None else (next(iter(pending)) if (pending is not None and len(pending) == 1) else None)
        active = _lookup_optional(registry, binding, None, cand_oid, cid_raw, oid_raw)
        if active is None: check(binding is None and cand_oid is not None)
        outcome, matched = _eval_cancel(boxes, exp_oid, active, pending, registry._cancel_overflow, require_onchain_cancel_confirmation)
        if active is not None: check(matched is None or active.venue_order_id is None or matched == active.venue_order_id)
        registry._consume_cancel(matched)
        if outcome and active is not None: registry.release(active.client_order_id, salt=active.salt, signature=active.signature, clear_pending_cancel=False)
        return outcome, matched

# Readers for the replies that each venue documents. An order reader returns the fields for
# parse_ctf_submit_receipt, and a cancel reader returns the answer. Both return None for any other 2xx
# shape, and raise when the reply proves nothing.
_REFUSED_HTTP = frozenset((400, 401, 403, 404, 422, 425, 429))  # Not 409: that order can already be live.
_REJECTED_ORDER = {"status": "rejected"}
_MAX_MAKER_MATCHES = 1024  # The same cap as the TypeScript reader.
_LIMITLESS_CANCELED = ("Order canceled successfully", "Delayed order canceled successfully")
# With these codes the order can be live, or nobody knows.
_PREDICTFUN_UNCLEAR = frozenset(("create_order_duplicate_order", "create_order_contract_order_filled_or_cancelled", "internal_server_error", "bad_gateway", "service_unavailable"))

def venue_reply(response: VenueResponse, refused_http: frozenset[int] = _REFUSED_HTTP) -> tuple[dict[str, Any], bool]:
    """Return the reply and whether its HTTP status refuses the request. Other non-2xx statuses raise."""
    refused = type(response.status) is int and response.status in refused_http
    return receipt(replace(response, status=200) if refused else response), refused

def _limitless_slug(boxes: list[dict[str, Any]]) -> str | None:
    """Return the market slug that a reply names. The signature does not cover it, so the caller must compare it."""
    found: str | None = None
    for box in boxes:
        market, market_id = box.get("market"), box.get("marketId")
        # A numeric marketId is Limitless's own id, which cannot be compared with the slug that the user sent.
        if re.fullmatch("[0-9]+", str(market_id)): market_id = None
        for slug in (box.get("marketSlug"), market_id, market.get("slug") if type(market) is dict else None):
            if slug is not None: check(found in (None, required_id(slug))); found = slug
    return found

def _limitless_match_list(boxes: list[dict[str, Any]]) -> list[Any]:
    """Return the matches, which the reply can list once: at the top level or inside a wrapper such as the order."""
    found = [box["makerMatches"] for box in boxes if box.get("makerMatches") is not None]
    check(len(found) <= 1 and all(type(matches) is list and len(matches) <= _MAX_MAKER_MATCHES for matches in found))
    return found[0] if found else []

def _limitless_matches(listed: list[Any], shares: int, cash: int) -> _Matches:
    """Read the size and the stated price of each match."""
    legs: list[tuple[int, Fraction | None]] = []; seen: set[str] = set()
    for match in listed:
        check(type(match) is dict and (size := int(_uint_str(match.get("matchedSize")))) > 0)
        if (match_id := match.get("id")) is not None:
            if type(match_id) is int: check(0 < match_id <= MAX_SAFE_INTEGER); match_id = str(match_id)
            check(required_id(match_id) not in seen); seen.add(match_id)
        raw = match.get("price") if match.get("fillPrice") is None else match["fillPrice"]
        legs.append((size, None if raw is None else _parse_px(raw)))
    only_id = next(iter(seen), None) if len(legs) == 1 else None
    legs = legs or [(shares, None)]
    check(sum(size for size, _ in legs) == shares)
    return _Matches(cash, tuple(legs), only_id)

def _limitless_price(matches: _Matches, binding: SubmittedCtfOrderBinding | None) -> Fraction:
    """Return the fill price, after checking the cash against the cost of the matches."""
    legs, cash = matches.legs, matches.cash; shares = sum(size for size, _ in legs)
    stated = [px for _, px in legs if px is not None]
    # The submit parser compares this price, and each match, with the signed limit.
    if binding is None and len(stated) < len(legs): return Fraction(cash, shares)
    limit = binding.price if binding is not None else Fraction(0)
    # Each match can round its cost down or up to a whole unit. An exact cost has nothing to round.
    costs = [size * (limit if px is None else px) for size, px in legs]
    rounded = sum(map(math.floor, costs)) <= cash <= sum(map(math.ceil, costs))
    if len(stated) == len(legs): check(rounded); return sum(costs) / shares
    ratio = Fraction(cash, shares)
    assert binding is not None
    if _within_limit(ratio, binding): return ratio
    # Rounding must not look like a fill beyond the limit. A match at another price is never rounded away.
    return limit if rounded and all(px == limit for px in stated) else ratio

def read_limitless_order(reply: dict[str, Any], refused: bool) -> dict[str, Any] | None:
    if refused:
        check("order" not in reply and ("message" in reply or "code" in reply)); return _REJECTED_ORDER
    boxes = _boxes(reply); order, execution, slug = reply.get("order"), reply.get("execution"), _limitless_slug(boxes)
    listed = _limitless_match_list(boxes)
    if type(order) is not dict or type(execution) is not dict:
        check(not listed)  # Without an execution, nothing says how much the matches filled.
        return None if slug is None else {**reply, "marketId": slug}
    state, totals = execution.get("settlementStatus"), execution.get("totalsRaw"); check(type(totals) is dict)
    shares, cash = int(_uint_str(totals.get("contractsGross"))), int(_uint_str(totals.get("usdGross")))
    fields = {"orderId": order.get("id"), "marketId": slug, "clientOrderId": execution.get("clientOrderId"), **{k: order.get(k) for k in ("tokenId", "maker", "side", "salt", "signature", "price")}}
    if state in ("MATCHED", "MINED", "CONFIRMED"):
        check(shares > 0 and cash > 0 and execution.get("matched") is True)
        matches = _limitless_matches(listed, shares, cash)
        fill_id = execution.get("txHash") or execution.get("tradeEventId") or matches.only_id or order.get("id")
        # The submit parser adds the price, because it knows the signed limit.
        return {**fields, "signedLimitMatches": matches, "fills": [{"fillId": fill_id, "size": Fraction(shares, 10**6)}]}
    # RETRYING is a match that has not settled yet, so the order is accepted but has no fill to report.
    # An order that filled nothing cannot list a match.
    check(state == "RETRYING" or (state in ("UNMATCHED", "DELAYED", "CANCELED") and shares == 0 and not listed and execution.get("matched") is False))
    return {**fields, "status": "canceled" if state == "CANCELED" else "open"}

def read_limitless_cancel(reply: dict[str, Any], refused: bool, venue_order_id: str) -> bool | None:
    if not refused and reply.get("message") not in _LIMITLESS_CANCELED: return None
    check("message" in reply and reply.get("orderId", venue_order_id) == venue_order_id and reply.get("reason") != "UNKNOWN_ERROR")
    return not refused

def _opinion_code(reply: dict[str, Any], refused: bool) -> int | None:
    codes = [reply[k] for k in ("errno", "code") if k in reply]  # The venue documents both names.
    check(all(type(c) is int and c == codes[0] and not 500 <= c < 600 for c in codes) and (not refused or (codes and codes[0] != 0)))
    return codes[0] if codes else None

def _opinion_price(raw: Any) -> str:
    """Round the venue's price, for example 0.60000002400000096, to the 6 decimals that orders are signed with."""
    scaled = _parse_limit_px(raw) * _PX_SCALE; units = round(scaled)
    check(abs(scaled - units) < Fraction(1, 2))  # Exactly halfway could be either price.
    return f"{units // _PX_SCALE}.{units % _PX_SCALE:06d}"

def read_opinion_order(reply: dict[str, Any], refused: bool) -> dict[str, Any] | None:
    if (code := _opinion_code(reply, refused)) is None: return None
    result = reply.get("result")
    if code != 0: check(not result); return _REJECTED_ORDER
    check(type(result) is dict); data = result.get("orderData") or result.get("order_data"); check(type(data) is dict)
    # The cancel endpoint takes the transaction number. orderId can be a different, internal number.
    order_id, topic = data.get("transNo") or data.get("trans_no") or data.get("orderId"), data.get("topicId") or data.get("topic_id")
    side, state, filled = data.get("side"), data.get("status"), data.get("filled"); check(type(side) is int and side in (1, 2) and type(state) is int)
    fields = {"orderId": str(order_id) if type(order_id) is int else order_id, "side": "buy" if side == 1 else "sell", "marketId": str(topic) if topic else None}
    # The price must match the signed order before its venue ID is kept, or a later cancel could hit another order.
    if data.get("price") is not None: fields["price"] = _opinion_price(data["price"])
    # 1 is pending and 2 is finished. `filled` has no stated unit, so no fill is reported from it.
    if state == 1: return {**fields, "success": True}
    if state == 2: return {**fields, "success": True, "terminal": _TERMINAL_SUBMIT}
    check(state in (3, 4, 5) and type(filled) is str and quantity(filled.split("/")[0]) == 0)
    return {**fields, "status": "rejected" if state == 5 else "canceled"}

def read_opinion_cancel(reply: dict[str, Any], refused: bool, venue_order_id: str) -> bool | None:
    code, result = _opinion_code(reply, refused), reply.get("result")
    canceled = result.get("result") if type(result) is dict else None
    if code is not None and code != 0: check(canceled is not True); return False
    if code is None or type(canceled) is not bool: return None
    check(result.get("orderId", venue_order_id) == venue_order_id); return canceled

def _predictfun_refused(reply: dict[str, Any], refused: bool) -> bool:
    if not refused and reply.get("success") is not False: return False
    error = reply.get("error"); check(reply.get("success") is False and type(error) is str and error not in _PREDICTFUN_UNCLEAR); return True

def read_predictfun_order(reply: dict[str, Any], refused: bool) -> dict[str, Any] | None:
    if _predictfun_refused(reply, refused): return _REJECTED_ORDER
    data = reply.get("data")
    if type(data) is not dict or "orderHash" not in data: return None
    check(data.get("code") == "OK")  # The venue uses other codes, such as DUPLICATE, for orders it did not create.
    return {"success": reply.get("success"), "orderId": data.get("orderId"), "digest": data["orderHash"]}

def read_predictfun_cancel(reply: dict[str, Any], refused: bool, venue_order_id: str) -> bool | None:
    if _predictfun_refused(reply, refused): return False
    if not any(k in reply for k in ("removed", "noop", "rejected")): return None
    lists = [reply.get(k, []) for k in ("removed", "noop", "rejected")]
    check(reply.get("success") is True and all(type(ids) is list and all(type(item) is str and _valid_id(item, 512) for item in ids) for ids in lists))
    counts = [ids.count(venue_order_id) for ids in lists]; check(sum(counts) == 1); return counts[0] == 1
