"""Direct Hyperliquid L1 zero-hop EIP-712 adapter with fail-closed parsing (#118 Wave 3)."""
from __future__ import annotations

import threading
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from fractions import Fraction
from typing import Any, Literal

from ..native_signer import _wipe, keccak256
from . import _hyperliquid_signing as hl
from . import _polymarket_signing as signing
from ._adapter import CachedSigner, check, protected, receipt, wire
from ._hyperliquid_signing import (
    HYPERLIQUID_L1_CHAIN_ID,
    HYPERLIQUID_L1_CONTRACT,
    HYPERLIQUID_OUTCOME_ASSET_BASE,
    derive_hyperliquid_cloid,
    hyperliquid_action_hash,
    hyperliquid_l1_digest,
    outcome_asset_id,
)
from .market_spec import MarketExecutionSpecPayload, _is_uint
from .session import OrderResult, VenueRequest, VenueResponse
from .wal import DirectOrder, _valid_id

HYPERLIQUID_MAINNET_ORIGIN = "https://api.hyperliquid.xyz"
HYPERLIQUID_TESTNET_ORIGIN = "https://api.hyperliquid-testnet.xyz"
HYPERLIQUID_EXCHANGE_ENDPOINT = "/exchange"
_MAX_ACTIVE = 4096
_TIFS = frozenset(("Alo", "Ioc", "Gtc"))

__all__ = [
    "HYPERLIQUID_EXCHANGE_ENDPOINT",
    "HYPERLIQUID_L1_CHAIN_ID",
    "HYPERLIQUID_L1_CONTRACT",
    "HYPERLIQUID_MAINNET_ORIGIN",
    "HYPERLIQUID_OUTCOME_ASSET_BASE",
    "HYPERLIQUID_TESTNET_ORIGIN",
    "HyperliquidDirectAdapter",
    "derive_hyperliquid_cloid",
    "hyperliquid_action_hash",
    "hyperliquid_l1_digest",
    "outcome_asset_id",
]


@dataclass(slots=True)
class _TrackedOrder:
    cloid: str
    asset: int
    side: Literal["buy", "sell"]
    limit_price: Fraction
    order_size: Fraction
    tif: str
    order_id: str
    sig_bytes: bytes
    coin: str | None = None
    oid: int | None = None
    filled_size: Fraction = Fraction(0)
    seen_fill_ids: set[str] = field(default_factory=set)
    accepted: bool = False
    in_flight_submit: bool = False


@dataclass(slots=True)
class _PendingCancel:
    key: str
    cloid: str
    asset: int
    action_type: Literal["cancel", "cancelByCloid"]
    sig_bytes: bytes
    oid: int | None = None


class HyperliquidDirectAdapter(CachedSigner):
    """Sign Hyperliquid L1 actions with native PyO3 signer or pure-Python fallback."""

    venue = "hyperliquid"
    needs_order_ids = True  # The venue's replies name no order, so DirectSession passes its own IDs.
    __slots__ = (
        "_is_mainnet", "_chain", "_vault_address", "_expires_after", "_tif", "_reduce_only",
        "_key", "_address", "_public", "_last_nonce", "_max_active", "_lock",
        "_orders_by_cloid", "_cloid_by_oid", "_pending_cancels",
    )

    def __init__(
        self, *, private_key_hex: str, is_mainnet: bool = True, address: str | None = None,
        vault_address: str | None = None, expires_after: int | None = None,
        time_in_force: Literal["Alo", "Ioc", "Gtc"] = "Gtc", reduce_only: bool = False,
        origin: str | None = None, max_active_orders: int = _MAX_ACTIVE,
        native_signer: Any = None, now_ms: Callable[[], int] | None = None,
    ) -> None:
        check(type(is_mainnet) is bool)
        resolved = origin if origin is not None else (
            HYPERLIQUID_MAINNET_ORIGIN if is_mainnet else HYPERLIQUID_TESTNET_ORIGIN
        )
        check(type(resolved) is str and bool(hl.ORIGIN_RE.fullmatch(resolved)))
        super().__init__(resolved, now_ms)
        self._is_mainnet = is_mainnet
        self._chain = "Mainnet" if is_mainnet else "Testnet"
        self._key, self._address = bytearray(), ""
        self._public: signing.Point | None = None
        self._vault_address: str | None = None
        self._expires_after: int | None = None
        self._tif, self._reduce_only, self._last_nonce, self._max_active = "Gtc", False, 0, _MAX_ACTIVE
        self._lock = threading.Lock()
        self._orders_by_cloid: dict[str, _TrackedOrder] = {}
        self._cloid_by_oid: dict[int, str] = {}
        # Every signed cancel waits for its own reply, oldest first, under "oid:<number>" or "cloid:<lower case>".
        self._pending_cancels: dict[str, deque[_PendingCancel]] = {}
        self._init(
            private_key_hex, address, vault_address, expires_after,
            time_in_force, reduce_only, max_active_orders, native_signer,
        )

    @protected("Invalid Hyperliquid credentials")
    def _init(
        self, private_key_hex: str, address: str | None, vault_address: str | None,
        expires_after: int | None, time_in_force: str, reduce_only: bool,
        max_active_orders: int, native_signer: Any,
    ) -> None:
        try:
            check(type(private_key_hex) is str and bool(hl.KEY_HEX_RE.fullmatch(private_key_hex)))
            self._key = bytearray.fromhex(private_key_hex[-64:])
            scalar = int.from_bytes(self._key, "big")
            check(0 < scalar < hl.SECP_N)
            x, y = signing._multiply(scalar)
            derived = signing.address("0x" + keccak256(signing._word(x) + signing._word(y))[-20:].hex())
            check(address is None or signing.address(address).lower() == derived.lower())
            self._address, self._public = derived, (x, y)
            self._vault_address = signing.address(vault_address) if vault_address is not None else None
            check(expires_after is None or (_is_uint(expires_after) and expires_after > 0))
            self._expires_after = expires_after
            check(type(time_in_force) is str and time_in_force in _TIFS and type(reduce_only) is bool)
            check(type(max_active_orders) is int and 1 <= max_active_orders <= _MAX_ACTIVE)
            self._tif, self._reduce_only, self._max_active = time_in_force, reduce_only, max_active_orders
            self._load(native_signer, "HyperliquidSigner", "sign_l1_action", self._key)
            if self._native is not None:
                check(not self._owned or callable(getattr(self._native, "close", None)))
                na = getattr(self._native, "address", None)
                check(na is None or (type(na) is str and signing.address(na).lower() == derived.lower()))
                _wipe(self._key)
        except Exception:
            self.close()
            raise

    @property
    def is_mainnet(self) -> bool:
        return self._is_mainnet

    @property
    def is_closed(self) -> bool:
        return self._closed

    @property
    def address(self) -> str:
        return self._address

    def _next_nonce(self) -> int:
        try:
            ts = self._timestamp()
        except ValueError:
            self._ready()
            raise
        with self._lock:
            self._ready()
            nonce = max(ts, self._last_nonce + 1)
            check(_is_uint(nonce) and nonce > 0)
            self._last_nonce = nonce
            return nonce

    def _sign_checked(self, action: dict[str, Any], nonce: int) -> tuple[bytes, dict[str, Any]]:
        try:
            sig = self._sign_action(action, nonce)
        except ValueError:
            self._ready()
            raise
        self._ready()
        return sig

    @protected("Hyperliquid signing failed")
    def _sign_action(self, action: dict[str, Any], nonce: int) -> tuple[bytes, dict[str, Any]]:
        signer, public = self._native, self._public
        check(not self._closed and public is not None and (signer is not None or bool(self._key)))
        assert public is not None
        conn_id = hyperliquid_action_hash(action, nonce, self._vault_address, self._expires_after)
        digest = hyperliquid_l1_digest(self._is_mainnet, conn_id)
        if signer is None:
            sig = signing.sign(self._key, digest)
        else:
            out = signer.sign_l1_action(action, self._chain, nonce, self._vault_address, self._expires_after)
            check(
                not self._closed and isinstance(out, Mapping)
                and set(out.keys()) >= {"connection_id", "digest", "r", "s", "v"}
            )
            check(type(out["connection_id"]) is str and out["connection_id"].lower() == "0x" + conn_id.hex())
            check(type(out["digest"]) is str and out["digest"].lower() == "0x" + digest.hex())
            sig_raw = hl.sig_bytes({"r": out["r"], "s": out["s"], "v": out["v"]})
            sig = signing.verified_signature(digest + sig_raw, digest, public)
        return sig, {"r": "0x" + sig[:32].hex(), "s": "0x" + sig[32:64].hex(), "v": sig[64]}

    def _envelope_body(self, action: dict[str, Any], nonce: int, sig: dict[str, Any]) -> str:
        payload: dict[str, Any] = {"action": action, "nonce": nonce, "signature": sig}
        if self._vault_address is not None:
            payload["vaultAddress"] = self._vault_address
        if self._expires_after is not None:
            payload["expiresAfter"] = self._expires_after
        return wire(payload)

    def _resolve_asset(self, order: DirectOrder, spec: MarketExecutionSpecPayload) -> int:
        asset: int | None = None
        if spec.extra and spec.extra.get("asset") is not None:
            asset = hl.parse_asset(spec.extra["asset"])
        if spec.extra and spec.extra.get("outcome") is not None:
            raw_out, raw_side = spec.extra["outcome"], spec.extra.get("outcomeSide", 0)
            check(type(raw_out) is int and type(raw_side) is int)
            assert type(raw_out) is int and type(raw_side) is int
            derived = outcome_asset_id(raw_out, raw_side)
            check(asset is None or asset == derived)
            asset = derived
        if order.outcome_id.isdigit():
            oid_asset = hl.parse_asset(int(order.outcome_id))
            check(asset is None or asset == oid_asset)
            asset = oid_asset
        check(asset is not None)
        assert asset is not None
        return asset

    def _resolve_coin(self, spec: MarketExecutionSpecPayload, asset: int) -> str | None:
        raw = spec.extra.get("coin") if spec.extra else None
        if raw is None:
            return None
        parsed = hl.parse_coin(raw)
        if type(parsed) is int:
            check(parsed == asset)
            return None
        assert type(parsed) is str
        return parsed

    def _remove_order(self, order: _TrackedOrder) -> None:
        self._orders_by_cloid.pop(order.cloid.lower(), None)
        self._release_alias(order.cloid.lower())

    def _release_alias(self, cloid: str) -> None:
        """Forget an order's venue ID, but only when the order is gone and none of its cancels is pending."""
        if cloid in self._orders_by_cloid or any(
            self._cancel_cloid(p) == cloid for queue in self._pending_cancels.values() for p in queue
        ):
            return
        for oid in [oid for oid, mapped in self._cloid_by_oid.items() if mapped == cloid]:
            del self._cloid_by_oid[oid]

    def _check_cancel_capacity(self) -> None:
        check(sum(map(len, self._pending_cancels.values())) < self._max_active)

    def _release_unsent_order(self, order: DirectOrder, salt: int) -> bool:
        if type(order) is not DirectOrder or not _valid_id(order.id, 512) or not _is_uint(salt):
            return False
        with self._lock:
            if self._closed or not self._address:
                return False
            cloid_key = derive_hyperliquid_cloid(self._address, order.id).lower()
            tracked = self._orders_by_cloid.get(cloid_key)
            if (
                tracked is None
                or tracked.order_id != order.id
                or not tracked.in_flight_submit
                or tracked.accepted
                or tracked.oid is not None
                or tracked.filled_size != 0
            ):
                return False
            self._remove_order(tracked)
            return True

    def sign_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
        self._ready()
        check(type(order) is DirectOrder and type(spec) is MarketExecutionSpecPayload and _is_uint(salt))
        check(all(_valid_id(v, 512) for v in (order.id, order.market_id, order.outcome_id)))
        check(order.side in ("buy", "sell") and type(spec.version) is int and spec.version == 1 and spec.venue == self.venue)
        check((spec.extra is None or isinstance(spec.extra, Mapping)) and (spec.market_id, spec.outcome_id) == (order.market_id, order.outcome_id))
        asset = self._resolve_asset(order, spec)
        coin = self._resolve_coin(spec, asset)
        px_str, px_frac = hl.wire_decimal(order.price, max_one=True)
        sz_str, sz_frac = hl.wire_decimal(order.size, max_one=False)
        check(px_frac % hl.wire_decimal(spec.tick_size, max_one=True)[1] == 0)
        check(sz_frac >= hl.wire_decimal(spec.min_order_size, max_one=False)[1])
        cloid = derive_hyperliquid_cloid(self._address, order.id)
        cloid_key = cloid.lower()
        tracked = _TrackedOrder(cloid, asset, order.side, px_frac, sz_frac, self._tif, order.id, b"", coin=coin)
        with self._lock:
            self._ready()
            check(len(self._orders_by_cloid) < self._max_active and cloid_key not in self._orders_by_cloid)
            self._orders_by_cloid[cloid_key] = tracked
        action = {
            "type": "order",
            "orders": [{
                "a": asset, "b": order.side == "buy", "p": px_str, "s": sz_str,
                "r": self._reduce_only, "t": {"limit": {"tif": self._tif}}, "c": cloid,
            }],
            "grouping": "na",
        }
        try:
            nonce = self._next_nonce()
            sig_raw, sig_dict = self._sign_checked(action, nonce)
            body = self._envelope_body(action, nonce, sig_dict)
            with self._lock:
                self._ready()
                check(self._orders_by_cloid.get(cloid_key) is tracked)
                tracked.sig_bytes = sig_raw
                tracked.in_flight_submit = True
        except BaseException:
            with self._lock:
                if self._orders_by_cloid.get(cloid_key) is tracked:
                    self._orders_by_cloid.pop(cloid_key, None)
            raise
        return VenueRequest("POST", HYPERLIQUID_EXCHANGE_ENDPOINT, {"Content-Type": "application/json"}, body)

    def sign_cancel(self, venue_order_id: str, *, cloid: str | None = None, asset: int | None = None) -> VenueRequest:
        self._ready()
        check(type(venue_order_id) is str and bool(venue_order_id))
        parsed_cloid = hl.parse_cloid(cloid) if cloid is not None else None
        oid: int | None = None
        if hl.CLOID_RE.fullmatch(venue_order_id):
            check(parsed_cloid is None or parsed_cloid.lower() == venue_order_id.lower())
            parsed_cloid = venue_order_id
        else:
            oid = hl.parse_oid(venue_order_id)
        check(asset is None or hl.parse_asset(asset) >= 0)
        with self._lock:
            self._ready()
            tracked: _TrackedOrder | None = None
            if oid is not None and oid in self._cloid_by_oid:
                mapped = self._cloid_by_oid[oid]
                check(parsed_cloid is None or parsed_cloid.lower() == mapped)
                tracked = self._orders_by_cloid.get(mapped)
            if parsed_cloid is not None and parsed_cloid.lower() in self._orders_by_cloid:
                by_cloid = self._orders_by_cloid[parsed_cloid.lower()]
                check((oid is None or by_cloid.oid is None or by_cloid.oid == oid) and (tracked is None or tracked is by_cloid))
                tracked = by_cloid
            if tracked is not None:
                check(bool(tracked.sig_bytes) and (asset is None or asset == tracked.asset))
                r_asset, r_cloid, r_oid = tracked.asset, tracked.cloid, (oid if oid is not None else tracked.oid)
            else:
                check(asset is not None)
                assert asset is not None
                r_asset, r_cloid, r_oid = asset, (parsed_cloid or ""), oid
            if r_oid is not None:
                key, action_type = f"oid:{r_oid}", "cancel"
                action: dict[str, Any] = {"type": "cancel", "cancels": [{"a": r_asset, "o": r_oid}]}
            else:
                check(bool(r_cloid))
                key, action_type = f"cloid:{r_cloid.lower()}", "cancelByCloid"
                action = {"type": "cancelByCloid", "cancels": [{"asset": r_asset, "cloid": r_cloid}]}
            self._check_cancel_capacity()
        nonce = self._next_nonce()
        sig_raw, sig_dict = self._sign_checked(action, nonce)
        body = self._envelope_body(action, nonce, sig_dict)
        with self._lock:
            self._ready()
            self._check_cancel_capacity()
            pending = _PendingCancel(key, r_cloid, r_asset, action_type, sig_raw, r_oid)  # type: ignore[arg-type]
            self._pending_cancels.setdefault(key, deque()).append(pending)
        return VenueRequest("POST", HYPERLIQUID_EXCHANGE_ENDPOINT, {"Content-Type": "application/json"}, body)

    def _check_identity(
        self, echoes: dict[str, Any], order: _TrackedOrder, want_oid: int | None, bind_oid: int | None = None,
    ) -> None:
        hl.check_order_identity(
            echoes, cloid_low=order.cloid.lower(), asset=order.asset, coin=order.coin,
            side=order.side, sig_bytes_val=order.sig_bytes, order_oid=order.oid,
            cloid_by_oid=self._cloid_by_oid, want_oid=want_oid, bind_oid=bind_oid,
        )

    def _match_order(self, echoes: dict[str, Any], expected_cloid: str | None, want_oid: int | None) -> _TrackedOrder:
        if expected_cloid is not None:
            order = self._orders_by_cloid.get(hl.parse_cloid(expected_cloid).lower())
        elif "cloid" in echoes:
            order = self._orders_by_cloid.get(echoes["cloid"])
        elif "oid" in echoes and echoes["oid"] in self._cloid_by_oid:
            order = self._orders_by_cloid.get(self._cloid_by_oid[echoes["oid"]])
        else:
            in_flight = [o for o in self._orders_by_cloid.values() if o.in_flight_submit]
            check(len(in_flight) == 1)
            order = in_flight[0]
        check(order is not None and bool(order.sig_bytes))
        assert order is not None
        self._check_identity(echoes, order, want_oid)
        return order

    def parse_order(
        self, response: VenueResponse, expected_cloid: str | None = None, expected_order_id: str | None = None,
        expected_client_order_id: str | None = None,
    ) -> OrderResult:
        self._ready()
        data = receipt(response)
        if expected_client_order_id is not None:
            own_cloid = derive_hyperliquid_cloid(self._address, expected_client_order_id)
            check(expected_cloid is None or hl.parse_cloid(expected_cloid).lower() == own_cloid)
            expected_cloid = own_cloid
        want_oid = hl.parse_oid(expected_order_id) if expected_order_id is not None else None
        if data.get("status") == "err":
            echoes = hl.extract_echoes(hl.err_levels(data))
            with self._lock:
                self._ready()
                order = self._match_order(echoes, expected_cloid, want_oid)
                check(not order.accepted and order.oid is None and order.filled_size == 0)
                order.in_flight_submit = False
                self._remove_order(order)
                return OrderResult(False)
        resp, inner, row = hl.ok_row(data, (None, "order"), no_cancel=True)
        check(type(row) is dict and row.get("canceled") is not True and row.get("cancelled") is not True)
        claims = [k for k in ("resting", "filled", "error") if k in row and row[k] is not None]
        check(len(claims) == 1)
        kind = claims[0]
        if kind == "error":
            hl.safe_error(row["error"])
            check(row.get("fills") in (None, []))
            echoes = hl.extract_echoes((data, resp, inner, row))
            with self._lock:
                self._ready()
                order = self._match_order(echoes, expected_cloid, want_oid)
                check(not order.accepted and order.oid is None and order.filled_size == 0)
                order.in_flight_submit = False
                self._remove_order(order)
                return OrderResult(False)
        hl.no_refusal(row)
        sub = row[kind]
        check(type(sub) is dict and sub.get("canceled") is not True and sub.get("cancelled") is not True)
        hl.no_refusal(sub)
        echoes = hl.extract_echoes((data, resp, inner, row, sub))
        oid = hl.parse_oid(sub.get("oid"))
        check(want_oid is None or oid == want_oid)
        with self._lock:
            self._ready()
            order = self._match_order(echoes, expected_cloid, want_oid)
            check((order.oid is None or order.oid == oid) and self._cloid_by_oid.get(oid) in (None, order.cloid.lower()))
            if kind == "resting":
                check(sub.get("fills") in (None, []) and row.get("fills") in (None, []) and sub.get("totalSz") in (None, "", "0", 0))
                order.oid, self._cloid_by_oid[oid] = oid, order.cloid.lower()
                order.accepted, order.in_flight_submit = True, False
                return OrderResult(True, str(oid), ())
            fills, delta, new_fids = hl.parse_fills(
                oid, sub, cloid_low=order.cloid.lower(), asset=order.asset, coin=order.coin,
                side=order.side, sig_bytes_val=order.sig_bytes, limit_price=order.limit_price,
                remaining=order.order_size - order.filled_size, filled_size=order.filled_size,
                seen_fill_ids=order.seen_fill_ids, order_oid=order.oid,
                cloid_by_oid=self._cloid_by_oid, want_oid=want_oid,
            )
            order.oid, self._cloid_by_oid[oid] = oid, order.cloid.lower()
            order.accepted, order.in_flight_submit = True, False
            order.seen_fill_ids.update(new_fids)
            order.filled_size += delta
            if order.filled_size >= order.order_size or order.tif == "Ioc":
                self._remove_order(order)
            return OrderResult(True, str(oid), fills)

    def _cancel_cloid(self, pending: _PendingCancel) -> str:
        """The client ID of the order that a signed cancel names, or "" while it is unknown."""
        return pending.cloid.lower() or (self._cloid_by_oid.get(pending.oid, "") if pending.oid is not None else "")

    def _find_cancels(self, oid: int | None, cloid: str | None) -> deque[_PendingCancel] | None:
        """Find the queue signed under exactly this ID, or else under the other ID of the same order."""
        supplied = f"oid:{oid}" if oid is not None else f"cloid:{cloid}"
        if (exact := self._pending_cancels.get(supplied)) is not None:
            return exact
        cloid = cloid or (self._cloid_by_oid.get(oid) if oid is not None else None)
        if not cloid:
            return None
        oids = {p.oid for queue in self._pending_cancels.values() for p in queue if self._cancel_cloid(p) == cloid}
        oids = (oids | {oid}) - {None}
        check(len(oids) <= 1)  # One client ID must name one order.
        other = f"cloid:{cloid}" if oid is not None else f"oid:{next(iter(oids), None)}"
        return self._pending_cancels.get(other)

    def _cancel_matches(self, pending: _PendingCancel, echoes: dict[str, Any]) -> bool:
        cloid = self._cancel_cloid(pending)
        order = self._orders_by_cloid.get(cloid)
        return (
            ("oid" not in echoes or pending.oid is None or echoes["oid"] == pending.oid)
            and (order is None or order.oid is None or "oid" not in echoes or echoes["oid"] == order.oid)
            and ("oid" not in echoes or self._cloid_by_oid.get(echoes["oid"]) in (None, cloid))
            and ("cloid" not in echoes or not cloid or echoes["cloid"] == cloid)
            and ("asset" not in echoes or echoes["asset"] == pending.asset)
            and ("sig" not in echoes or echoes["sig"] == pending.sig_bytes)
            and (order is None or "side" not in echoes or echoes["side"] == order.side)
        )

    def _match_cancel(self, echoes: dict[str, Any], expected_order_id: str | None) -> _PendingCancel:
        """Pick the oldest signed cancel that agrees with the reply. This does not consume it."""
        has_id = "oid" in echoes or "cloid" in echoes
        if expected_order_id is not None:
            want_oid = None if hl.CLOID_RE.fullmatch(expected_order_id) else hl.parse_oid(expected_order_id)
            want_cloid = expected_order_id.lower() if want_oid is None else None
            check(
                (want_oid is None or "oid" not in echoes or echoes["oid"] == want_oid)
                and (want_cloid is None or "cloid" not in echoes or echoes["cloid"] == want_cloid)
            )
            queue = self._find_cancels(want_oid, want_cloid)
        elif has_id:
            queue = self._find_cancels(echoes.get("oid"), echoes.get("cloid"))
        else:
            check(len(self._pending_cancels) == 1)  # Without any ID, all the signed cancels must share one key.
            queue = next(iter(self._pending_cancels.values()))
        target = next((p for p in queue or () if self._cancel_matches(p, echoes)), None)
        check(target is not None)
        assert target is not None
        check(expected_order_id is not None or not ("oid" in echoes and "cloid" in echoes) or self._cancel_cloid(target) == echoes["cloid"])
        return target

    def _finish_cancel(self, pending: _PendingCancel, *, canceled: bool) -> bool:
        """Consume one signed cancel. The order's other cancels stay pending."""
        cloid = self._cancel_cloid(pending)
        queue = self._pending_cancels[pending.key]
        queue.remove(pending)
        if not queue:
            del self._pending_cancels[pending.key]
        order = self._orders_by_cloid.get(cloid)
        if canceled and order is not None:
            self._remove_order(order)
        else:
            self._release_alias(cloid)
        return canceled

    def parse_cancel(self, response: VenueResponse, expected_order_id: str | None = None) -> bool:
        self._ready()
        data = receipt(response)
        if data.get("status") == "err":
            echoes = hl.extract_echoes(hl.err_levels(data))
            with self._lock:
                self._ready()
                return self._finish_cancel(self._match_cancel(echoes, expected_order_id), canceled=False)
        resp, inner, row = hl.ok_row(data, (None, "cancel", "cancelByCloid"), no_cancel=False)
        if row == "success":
            hl.check_cancel_flags((data, resp, inner), expect_true=True)
            echoes = hl.extract_echoes((data, resp, inner))
            with self._lock:
                self._ready()
                pending = self._match_cancel(echoes, expected_order_id)
                check(resp.get("type") in (None, "cancel", pending.action_type))
                return self._finish_cancel(pending, canceled=True)
        check(type(row) is dict and row.get("resting") is None and row.get("filled") is None and row.get("fills") in (None, []))
        echoes = hl.extract_echoes((data, resp, inner, row))
        with self._lock:
            self._ready()
            pending = self._match_cancel(echoes, expected_order_id)
            check(resp.get("type") in (None, "cancel", pending.action_type))
            if "error" in row and row["error"] is not None:
                hl.check_cancel_flags((data, resp, inner, row), expect_true=False)
                hl.safe_error(row["error"])
                return self._finish_cancel(pending, canceled=False)
            hl.no_refusal(row)
            hl.check_cancel_flags((data, resp, inner, row), expect_true=True)
            check(row.get("status") in (None, "canceled") and (row.get("canceled") is True or row.get("status") == "canceled"))
            return self._finish_cancel(pending, canceled=True)

    def __enter__(self) -> HyperliquidDirectAdapter:
        self._ready()
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    def close(self) -> None:
        with self._lock:
            if not self._closed:
                _wipe(self._key)
                self._public = None
                self._orders_by_cloid.clear()
                self._cloid_by_oid.clear()
                self._pending_cancels.clear()
                self._release()
