"""Wave 3 Direct CTF-Exchange adapters: Limitless, Opinion, and Predict.fun (#118)."""
from __future__ import annotations

import base64, datetime as dt, hmac, importlib, math, re, threading
from collections.abc import Callable, Mapping
from dataclasses import replace
from decimal import Decimal
from fractions import Fraction
from typing import Any, Literal, TypeVar
from urllib.parse import quote, urlsplit

from ..native_signer import ABI_VERSION, RECORD_LEN, _wipe, keccak256
from . import _polymarket_signing as signing
from . import _predictfun_v2 as v2
from ._adapter import CachedSigner, check, protected, required_id, wire
from ._ctf_receipt import (
    _ALL_SET, _ALL_STATES, _CANCELED, _OC_KEYS, _PART_CANC, _PX_SCALE, _REFUSED_HTTP, _SET_CANC, _SET_KEYS, _TX_KEYS,
    BoundedOrderRegistry, SubmittedCtfOrderBinding, _bool_field, _boxes, _consistent, _norm_tx, _status_field,
    parse_ctf_cancel_receipt, parse_ctf_submit_receipt, read_limitless_cancel, read_limitless_order,
    read_opinion_cancel, read_opinion_order, read_predictfun_order, venue_reply,
)
from ._predictfun_v2 import (
    LEGACY_CTF_MIGRATOR as LEGACY_CTF_MIGRATOR, PREDICT_EXCHANGE as PREDICT_EXCHANGE, PREDICT_GATEWAY as PREDICT_GATEWAY,
    PredictFeeEstimate, PredictfunMarket, PredictOrderOptions,
    legacy_ctf_migrator_approval as legacy_ctf_migrator_approval, predict_usdt_approval as predict_usdt_approval,
)
from .drop_copy import _parse_lease_id
from .market_spec import MAX_SAFE_INTEGER, MarketExecutionSpecPayload, _is_uint
from .session import ActiveLease, OrderResult, VenueRequest, VenueResponse, VenueTransport
from .wal import DirectOrder, DirectWal, _collateral, _valid_id

ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
LIMITLESS_CHAIN_ID, LIMITLESS_DECIMALS = 8453, 6
LIMITLESS_DOMAIN_NAME, LIMITLESS_DOMAIN_VERSION, LIMITLESS_ORIGIN = "Limitless CTF Exchange", "1", "https://api.limitless.exchange"
OPINION_CHAIN_ID, OPINION_DECIMALS = 56, 18
OPINION_DOMAIN_NAME, OPINION_DOMAIN_VERSION, OPINION_ORIGIN = "OPINION CTF Exchange", "1", "https://openapi.opinion.trade"
OPINION_USDT = "0x55d398326f99059fF775485246999027B3197955"
PREDICTFUN_CHAIN_ID, PREDICTFUN_DECIMALS = 56, 18
PREDICTFUN_DOMAIN_NAME, PREDICTFUN_DOMAIN_VERSION, PREDICTFUN_ORIGIN = "predict.fun CTF Exchange", "1", "https://api.predict.fun"
PREDICTFUN_NO_EXPIRATION = 4_102_444_800  # The latest expiry the venue accepts (2100-01-01 UTC). It refuses 0.
PREDICTFUN_CTF_EXCHANGE = "0x8BC070BEdAB741406F4B1Eb65A72bee27894B689"
PREDICTFUN_NEG_RISK_CTF_EXCHANGE = "0x365fb81bd4A24D6303cd2F19c349dE6894D8d58A"
PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE = "0x6bEb5a40C032AFc305961162d8204CDA16DECFa5"
PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE = "0x8A289d458f5a134bA40015085A8F50Ffb681B41d"
PREDICTFUN_KNOWN_EXCHANGES = frozenset(a.lower() for a in (
    PREDICTFUN_CTF_EXCHANGE, PREDICTFUN_NEG_RISK_CTF_EXCHANGE,
    PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE, PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE,
))

_A = TypeVar("_A", bound="_BaseCtfDirectAdapter")
_U256, _U64 = (1 << 256) - 1, (1 << 64) - 1
_DOMAIN_KEYS = frozenset(("name", "version", "chainId", "verifyingContract"))
_ORDER_FIELDS = (
    ("salt", "uint256"), ("maker", "address"), ("signer", "address"), ("taker", "address"),
    ("tokenId", "uint256"), ("makerAmount", "uint256"), ("takerAmount", "uint256"),
    ("expiration", "uint256"), ("nonce", "uint256"), ("feeRateBps", "uint256"), ("side", "uint8"), ("signatureType", "uint8"),
)
_ORDER_KEYS, _UINT_FIELDS = frozenset(n for n, _ in _ORDER_FIELDS), ("salt", "tokenId", "makerAmount", "takerAmount", "expiration", "nonce", "feeRateBps")
_ETH_ORDER_TYPES = {"Order": [{"name": n, "type": t} for n, t in _ORDER_FIELDS]}
_KEY_HEX_RE, _UINT_RE = re.compile(r"\A(?:0x)?[0-9a-fA-F]{64}\Z"), re.compile(r"\A(?:0|[1-9][0-9]{0,77})\Z")
_DECIMAL_RE, _B64_RE = re.compile(r"\A[0-9]+(?:\.[0-9]+)?\Z"), re.compile(r"\A(?:[A-Za-z0-9+/]+|[A-Za-z0-9_-]+)={0,2}\Z")
_HEX32_RE, _HEX65_RE = re.compile(r"\A0x[0-9a-fA-F]{64}\Z"), re.compile(r"\A0x[0-9a-fA-F]{130}\Z")
_DOM_TYPEHASH = keccak256(b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
_ORD_TYPEHASH = keccak256(("Order(" + ",".join(f"{t} {n}" for n, t in _ORDER_FIELDS) + ")").encode("ascii"))

def predictfun_exchange_address(is_neg_risk: bool, is_yield_bearing: bool) -> str:
    """Return the verified BNB Mainnet CTF-Exchange address for Predict.fun."""
    check(type(is_neg_risk) is bool and type(is_yield_bearing) is bool)
    if is_neg_risk: return PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE if is_yield_bearing else PREDICTFUN_NEG_RISK_CTF_EXCHANGE
    return PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE if is_yield_bearing else PREDICTFUN_CTF_EXCHANGE

def _uint_str(v: Any, *, allow_zero: bool = True) -> str:
    if type(v) is int: check(0 <= v <= _U256 and (allow_zero or v > 0)); return str(v)
    if type(v) is str and _UINT_RE.fullmatch(v): check(0 <= int(v) <= _U256 and (allow_zero or int(v) > 0)); return v
    raise ValueError("Invalid uint256 field")

def _validate_domain(domain: Mapping[str, Any]) -> dict[str, Any]:
    check(isinstance(domain, Mapping)); s = dict(domain)
    check(set(s) == _DOMAIN_KEYS and type(s["name"]) is str and bool(s["name"]) and type(s["version"]) is str and bool(s["version"]) and type(s["chainId"]) is int and 0 < s["chainId"] <= _U64)
    c = signing.address(s["verifyingContract"]); check(int(c, 16) != 0)
    return {"name": s["name"], "version": s["version"], "chainId": s["chainId"], "verifyingContract": c}

def _validate_order(order: Mapping[str, Any]) -> dict[str, Any]:
    check(isinstance(order, Mapping)); s = dict(order); check(set(s) == _ORDER_KEYS)
    maker, signer, taker = signing.address(s["maker"]), signing.address(s["signer"]), signing.address(s["taker"])
    check(int(maker, 16) != 0 and maker == signer and type(s["side"]) is int and s["side"] in (0, 1) and type(s["signatureType"]) is int and s["signatureType"] == 0)
    return {
        "salt": _uint_str(s["salt"]), "maker": maker, "signer": signer, "taker": taker,
        "tokenId": _uint_str(s["tokenId"]), "makerAmount": _uint_str(s["makerAmount"], allow_zero=False),
        "takerAmount": _uint_str(s["takerAmount"], allow_zero=False), "expiration": _uint_str(s["expiration"]),
        "nonce": _uint_str(s["nonce"]), "feeRateBps": _uint_str(s["feeRateBps"]), "side": s["side"], "signatureType": 0,
    }

def ctf_order_digest(order: Mapping[str, Any], domain: Mapping[str, Any]) -> bytes:
    """Compute the EIP-712 digest for a 12-field CTF Exchange order."""
    d, o = _validate_domain(domain), _validate_order(order)
    sep = keccak256(_DOM_TYPEHASH + keccak256(d["name"].encode()) + keccak256(d["version"].encode()) + signing._word(d["chainId"]) + signing._word(int(d["verifyingContract"], 16)))
    body = b"".join((_ORD_TYPEHASH, signing._word(int(o["salt"])), signing._word(int(o["maker"], 16)), signing._word(int(o["signer"], 16)),
                     signing._word(int(o["taker"], 16)), signing._word(int(o["tokenId"])), signing._word(int(o["makerAmount"])),
                     signing._word(int(o["takerAmount"])), signing._word(int(o["expiration"])), signing._word(int(o["nonce"])),
                     signing._word(int(o["feeRateBps"])), signing._word(o["side"]), signing._word(o["signatureType"])))
    return keccak256(b"\x19\x01" + sep + keccak256(body))

def _check_origin(origin: Any) -> None:
    """Request paths hold the full API path, so an origin is only https and the host."""
    try: parts = urlsplit(origin); ok = origin == f"https://{parts.netloc}" and bool(parts.hostname) and "@" not in parts.netloc and parts.port != 0
    except (AttributeError, TypeError, ValueError): ok = False
    if not ok: raise ValueError("origin must be only https and the host, for example https://api.predict.fun")

def _check_predictfun_digits(order: DirectOrder) -> None:
    """The venue's own SDK cuts extra digits, which would sign a different order than the user asked for."""
    for name, value, limit in (("price", order.price, 3), ("size", order.size, 5)):
        digits = "".join(str(d) for d in Decimal(str(value)).as_tuple().digits).strip("0")
        if len(digits) > limit:
            raise ValueError(f"Predict.fun accepts at most {limit} significant digits in the {name}, but this order has {value}")

def _resolve_token_id(order: DirectOrder, spec: MarketExecutionSpecPayload) -> str:
    tok = _uint_str(order.outcome_id)
    if spec.extra:
        for key in ("token_id", "tokenId"):
            if key in spec.extra and spec.extra[key] is not None: check(_uint_str(spec.extra[key]) == tok)
    return tok

def _exact_amounts(order: DirectOrder, spec: MarketExecutionSpecPayload, venue: str, salt: int, decimals: int, *, legacy_digits: bool = True) -> tuple[int, int, Fraction, Fraction]:
    """Validate 6-decimal/tick price precision and exact scaled amounts without rounding."""
    check(type(order) is DirectOrder and type(spec) is MarketExecutionSpecPayload and order.side in ("buy", "sell") and _is_uint(salt))
    check(all(_valid_id(v, 512) for v in (order.id, order.market_id, order.outcome_id)) and type(spec.version) is int and spec.version == 1 and spec.venue == venue)
    check((spec.extra is None or isinstance(spec.extra, Mapping)) and spec.market_id == order.market_id and spec.outcome_id == order.outcome_id)
    check(type(spec.neg_risk) is bool and _is_uint(spec.fee_rate_bps) and spec.fee_rate_bps <= 10000 and _is_uint(spec.taker_delay_ms))
    check(type(order.price) in (int, float) and math.isfinite(order.price) and 0 < order.price < 1 and type(order.size) in (int, float) and math.isfinite(order.size) and 0 < order.size <= MAX_SAFE_INTEGER)
    if venue == "predictfun" and legacy_digits: _check_predictfun_digits(order)
    check(type(spec.tick_size) is str and len(spec.tick_size) <= 512 and bool(_DECIMAL_RE.fullmatch(spec.tick_size)) and type(spec.min_order_size) is str and len(spec.min_order_size) <= 512 and bool(_DECIMAL_RE.fullmatch(spec.min_order_size)))
    px_f, tick_f = Fraction(str(order.price)), Fraction(spec.tick_size)
    px_u, tick_u = px_f * _PX_SCALE, tick_f * _PX_SCALE
    check(px_u.denominator == 1 and tick_u.denominator == 1 and tick_u > 0 and px_u % tick_u == 0)
    size_f, min_f = Fraction(str(order.size)), Fraction(spec.min_order_size); check(min_f > 0 and size_f >= min_f)
    shares = size_f * (10**decimals); cash = shares * px_f
    check(shares.denominator == 1 and cash.denominator == 1)
    sh, ca = int(shares), int(cash); check(0 < ca < sh <= _U256 and Fraction(ca, sh) == px_f)
    return (ca, sh, px_f, size_f) if order.side == "buy" else (sh, ca, px_f, size_f)

def _opinion_topic_id(order: DirectOrder) -> int:
    """Opinion's topicId is the market's numeric id, so refuse any other kind of market_id."""
    if type(order) is DirectOrder and type(order.market_id) is str and _UINT_RE.fullmatch(order.market_id) and 0 < int(order.market_id) <= MAX_SAFE_INTEGER:
        return int(order.market_id)
    raise ValueError("Opinion orders need the numeric Opinion market id (topic id) as market_id, for example '813'")

def _iso_ms(epoch_ms: int) -> str:
    sec, rem = divmod(epoch_ms, 1000)
    return f"{dt.datetime.fromtimestamp(sec, tz=dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S')}.{rem:03d}Z"

def _opt_attr(module: str, attr: str, *, abi_check: bool = False) -> Any:
    try: mod = importlib.import_module(module)
    except (ImportError, OSError): return None
    if abi_check:
        abi, rlen = getattr(mod, "ABI_VERSION", None), getattr(mod, "RECORD_LEN", None)
        if type(abi) is not int or abi != ABI_VERSION or type(rlen) is not int or rlen != RECORD_LEN: return None
    return getattr(mod, attr, None)

def _eth_account_sign(account: Any, key: bytearray, ord_: dict[str, Any], dom: dict[str, Any], digest: bytes, pub: signing.Point) -> bytes:
    try:
        signed = account.sign_typed_data(bytes(key), dom, _ETH_ORDER_TYPES, {**ord_, **{k: int(ord_[k]) for k in _UINT_FIELDS}})
        raw_digest = getattr(signed, "message_hash", None)
        if raw_digest is None: raw_digest = signed.messageHash
        check(bytes(raw_digest) == digest)
        return signing.verified_signature(digest + bytes(signed.signature), digest, pub)
    except Exception: pass
    raise ValueError("CTF fallback signing failed")

def _header_token(value: Any, limit: int = 512) -> bool:
    return type(value) is str and _valid_id(value, limit) and all(0x21 <= ord(c) <= 0x7E for c in value)

class CtfDirectSigner:
    """Shared 12-field CTF signer with native PyO3 discovery and eth_account/Python fallback."""
    __slots__ = ("_key", "_address", "_public", "_native", "_owned", "_closed", "_lock")
    def __init__(self, private_key_hex: str, *, address: str | None = None, native_signer: Any = None) -> None:
        self._key, self._native, self._owned, self._closed = bytearray(), None, False, False
        self._public: signing.Point | None = None; self._address, self._lock = "", threading.RLock()
        init_failed = False
        try:
            check(type(private_key_hex) is str and bool(_KEY_HEX_RE.fullmatch(private_key_hex)))
            self._key = bytearray.fromhex(private_key_hex[-64:])
            scalar = int.from_bytes(self._key, "big"); check(0 < scalar < signing._N)
            pub = signing._multiply(scalar); derived = signing.address("0x" + keccak256(signing._word(pub[0]) + signing._word(pub[1]))[-20:].hex())
            check(address is None or signing.address(address) == derived); self._public, self._address = pub, derived
            if native_signer is not False:
                cand = _opt_attr("predictefy_exec_core", "CtfOrderSigner", abi_check=True) if native_signer is None else native_signer
                if cand is not None:
                    owned = callable(cand); inst = cand("0x" + self._key.hex()) if owned else cand
                    self._native, self._owned = inst, owned
                    check(inst is not None and callable(getattr(inst, "sign_order", None)) and (not owned or callable(getattr(inst, "close", None))))
                    naddr = getattr(inst, "address", None); check(naddr is None or signing.address(naddr) == self._address)
                    _wipe(self._key)
        except Exception:
            init_failed = True
        if init_failed:
            self.close()
            raise ValueError("Invalid CTF signer credentials")
    def __reduce__(self) -> Any: raise TypeError("Direct credentials cannot be serialized")
    @property
    def address(self) -> str: return self._address
    @property
    def uses_native(self) -> bool: return self._native is not None
    @property
    def is_closed(self) -> bool:
        if self._closed: return True
        fn = getattr(self._native, "is_closed", None) if self._native is not None else None
        return bool(fn()) if callable(fn) else False
    def sign_order(self, order: Mapping[str, Any], domain: Mapping[str, Any]) -> dict[str, str]:
        with self._lock:
            if self._closed or self._public is None: raise RuntimeError("CTF signer closed")
            pub, dom, ord_ = self._public, _validate_domain(domain), _validate_order(order)
            check(ord_["maker"] == self._address and ord_["signer"] == self._address)
            digest, native = ctf_order_digest(ord_, dom), self._native
            if native is not None:
                fn = getattr(native, "is_closed", None)
                if callable(fn) and fn(): raise RuntimeError("CTF signer closed")
                raw: Any = None
                native_failed = False
                try:
                    raw = native.sign_order(ord_, dom)
                except Exception:
                    native_failed = True
                if self._closed: raise RuntimeError("CTF signer closed")
                if native_failed: raise ValueError("CTF order signing failed")
                check(isinstance(raw, Mapping)); dh, sh = raw.get("digest"), raw.get("signature")
                check(type(dh) is str and bool(_HEX32_RE.fullmatch(dh)) and dh.lower() == "0x" + digest.hex() and type(sh) is str and bool(_HEX65_RE.fullmatch(sh)))
                sig = signing.verified_signature(digest + bytes.fromhex(sh[2:]), digest, pub)
            else:
                check(bool(self._key)); account = _opt_attr("eth_account", "Account")
                if account is not None:
                    sig = _eth_account_sign(account, self._key, ord_, dom, digest, pub)
                else:
                    sig_failed = False
                    sig = b""
                    try:
                        sig = signing.sign(self._key, digest)
                    except Exception:
                        sig_failed = True
                    if self._closed: raise RuntimeError("CTF signer closed")
                    if sig_failed: raise ValueError("CTF order signing failed")
                if self._closed: raise RuntimeError("CTF signer closed")
            return {"digest": "0x" + digest.hex(), "signature": "0x" + sig.hex()}
    def sign_predict_order(self, order: Mapping[str, Any]) -> dict[str, str]:
        """Sign an order for Predict.fun's `PREDICT` protocol. The native signer cannot, so this needs native_signer=False."""
        with self._lock:
            if self._closed: raise RuntimeError("CTF signer closed")
            digest = v2.predict_order_digest(order); check(bool(self._key) and self._native is None and signing.address(order["maker"]) == self._address)
            sig_failed = False
            sig = b""
            try:
                sig = signing.sign(self._key, digest)
            except Exception:
                sig_failed = True
            if self._closed: raise RuntimeError("CTF signer closed")
            if sig_failed: raise ValueError("CTF order signing failed")
            return {"digest": "0x" + digest.hex(), "signature": "0x" + sig.hex()}
    def close(self) -> None:
        close_failed = False
        with self._lock:
            if self._closed: return
            self._closed = True; _wipe(self._key); self._public = None
            signer, self._native = self._native, None
            if self._owned and signer is not None and callable(getattr(signer, "close", None)):
                try:
                    signer.close()
                except Exception:
                    close_failed = True
        if close_failed:
            raise ValueError("Venue signer close failed")
    def __enter__(self) -> CtfDirectSigner:
        if self._closed: raise RuntimeError("CTF signer closed")
        return self
    def __exit__(self, *args: object) -> None: self.close()

class _BaseCtfDirectAdapter(CachedSigner):
    venue: str = ""
    needs_order_ids = True  # These venues do not send every ID back, so DirectSession passes its own.
    _require_onchain_cancel: bool = False  # True: no cancel is final without on-chain proof.
    _unlisted_cancel_needs_proof: bool = False  # True: only replies in the venue's documented format are final without it.
    _cancel_refused_http = _REFUSED_HTTP
    _read_order: Callable[[dict[str, Any], bool], dict[str, Any] | None]
    _read_cancel: Callable[[dict[str, Any], bool, str], bool | None]
    __slots__ = ("_signer", "_maker", "_chain_id", "_domain_name", "_domain_version", "_decimals", "_default_contract", "_taker", "_fee_rate_bps", "_expiration", "_nonce", "_registry", "_lock")
    def __init__(self, *, private_key_hex: str, address: str | None, origin: str, chain_id: int, domain_name: str, domain_version: str, decimals: int, verifying_contract: str | None, taker: str = ZERO_ADDRESS, fee_rate_bps: int | None = None, expiration: int = 0, nonce: int = 0, max_pending_orders: int = 4096, native_signer: Any = None, now_ms: Callable[[], int] | None = None) -> None:
        _check_origin(origin); super().__init__(origin, now_ms)
        check(type(domain_name) is str and bool(domain_name) and type(domain_version) is str and bool(domain_version))
        check(type(chain_id) is int and 0 < chain_id <= _U64 and type(decimals) is int and 0 <= decimals <= 36)
        default_contract = signing.address(verifying_contract) if verifying_contract is not None else None
        check(default_contract is None or int(default_contract, 16) != 0); taker_addr = signing.address(taker)
        check((fee_rate_bps is None or (_is_uint(fee_rate_bps) and fee_rate_bps <= 10000)) and _is_uint(expiration) and _is_uint(nonce))
        registry = BoundedOrderRegistry(max_entries=max_pending_orders)
        self._lock, self._registry = threading.RLock(), registry
        self._signer = CtfDirectSigner(private_key_hex, address=address, native_signer=native_signer)
        try:
            self._maker, self._chain_id, self._decimals, self._domain_name, self._domain_version = self._signer.address, chain_id, decimals, domain_name, domain_version
            self._default_contract, self._taker = default_contract, taker_addr
            self._fee_rate_bps, self._expiration, self._nonce = fee_rate_bps, expiration, nonce
        except Exception:
            self._signer.close()
            raise
    @property
    def address(self) -> str: return self._maker
    @property
    def uses_native(self) -> bool: return self._signer.uses_native
    @property
    def registry(self) -> BoundedOrderRegistry: return self._registry
    def release_order(
        self,
        client_order_id: str,
        *,
        salt: int | str | None = None,
        venue_order_id: str | None = None,
        order: DirectOrder | None = None,
        digest: str | None = None,
        signature: str | None = None,
    ) -> None:
        self._registry.release(
            client_order_id,
            salt=salt,
            venue_order_id=venue_order_id,
            order=order,
            digest=digest,
            signature=signature,
            clear_pending_cancel=True,
        )
    def _release_unsent_order(self, order: DirectOrder, salt: int) -> bool:
        return self._registry.release(order.id, order=order, salt=salt, clear_pending_cancel=False) is not None
    def _prepare_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int, contract: str) -> tuple[dict[str, Any], dict[str, str]]:
        self._ready()
        maker_amt, taker_amt, px_f, size_f = _exact_amounts(order, spec, self.venue, salt, self._decimals)
        token_id = _resolve_token_id(order, spec)
        check(self._registry.get(order.id) is None and len(self._registry) < self._registry.max_entries)
        fee_bps = spec.fee_rate_bps if self._fee_rate_bps is None else self._fee_rate_bps
        o: dict[str, Any] = {
            "salt": str(salt), "maker": self._maker, "signer": self._maker, "taker": self._taker,
            "tokenId": token_id, "makerAmount": str(maker_amt), "takerAmount": str(taker_amt), "expiration": str(self._expiration),
            "nonce": str(self._nonce), "feeRateBps": str(fee_bps), "side": 0 if order.side == "buy" else 1, "signatureType": 0,
        }
        signed = self._signer.sign_order(o, {"name": self._domain_name, "version": self._domain_version, "chainId": self._chain_id, "verifyingContract": signing.address(contract)})
        self._ready()
        self._registry.register(SubmittedCtfOrderBinding(client_order_id=order.id, token_id=token_id, maker=self._maker, side=order.side, price=px_f, quantity=size_f, salt=o["salt"], signature=signed["signature"], market_id=order.market_id, digest=signed["digest"]))
        return o, signed
    def _finish_order(self, order_id: str, build: Callable[[], VenueRequest]) -> VenueRequest:
        try: self._ready(); req = build(); self._ready(); return req
        except Exception: self._registry.release(order_id, clear_pending_cancel=False); raise
    def _finish_cancel(self, vid: str, build: Callable[[str], VenueRequest]) -> VenueRequest:
        req = build(vid); self._ready(); self._registry.record_pending_cancel(vid); return req
    def _default_contract_for(self, spec: MarketExecutionSpecPayload) -> str:
        assert self._default_contract is not None; check(spec.exchange_contract is None or signing.address(spec.exchange_contract) == self._default_contract); return self._default_contract
    def parse_order(self, response: VenueResponse, *, expected_client_order_id: str | None = None, expected_order_id: str | None = None, binding: SubmittedCtfOrderBinding | None = None) -> OrderResult:
        reply, refused = venue_reply(response)
        if (fields := self._read_order(reply, refused)) is not None:
            check(fields.get("status") == "rejected" or not reply.get("error"))
            return parse_ctf_submit_receipt(fields, expected_client_order_id=expected_client_order_id, expected_order_id=expected_order_id, binding=binding, registry=self._registry)
        if self._require_onchain_cancel or self._unlisted_cancel_needs_proof:
            boxes = _boxes(reply)
            status = _status_field(boxes, ("status", "state"), _ALL_STATES)
            if status in _CANCELED | _PART_CANC:
                onchain_bool = _bool_field(boxes, _OC_KEYS)
                tx_hash = _consistent(boxes, _TX_KEYS, _norm_tx)
                set_status = _status_field(boxes, _SET_KEYS, _ALL_SET)
                check(onchain_bool is not False and (onchain_bool is True or (tx_hash is not None and set_status in _SET_CANC)))
        return parse_ctf_submit_receipt(response, expected_client_order_id=expected_client_order_id, expected_order_id=expected_order_id, binding=binding, registry=self._registry)
    def parse_cancel(self, response: VenueResponse, *, expected_order_id: str | None = None, binding: SubmittedCtfOrderBinding | None = None) -> bool:
        target = expected_order_id if expected_order_id is not None else self._registry.only_pending_cancel()
        if target is not None:
            reply, refused = venue_reply(response, self._cancel_refused_http)
            if (canceled := self._read_cancel(reply, refused, required_id(target))) is not None:
                check((not canceled or not reply.get("error")) and (binding is None or binding.venue_order_id in (None, target)))
                if not (canceled and self._require_onchain_cancel): self._registry.settle_cancel(target, canceled); return canceled
                expected_order_id = target  # The strict parser below settles this cancel only with on-chain proof.
        return parse_ctf_cancel_receipt(response, expected_order_id=expected_order_id, binding=binding, registry=self._registry, require_onchain_cancel_confirmation=self._require_onchain_cancel or self._unlisted_cancel_needs_proof)[0]
    def close(self) -> None:
        with self._lock:
            if not self._closed:
                self._closed = True; self._registry.clear()
                try: self._signer.close()
                finally: self._release()
    def __enter__(self: _A) -> _A:
        self._ready(); return self
    def __exit__(self, *args: object) -> None: self.close()

class LimitlessDirectAdapter(_BaseCtfDirectAdapter):
    """Direct Base mainnet (chainId 8453) CTF-Exchange adapter for Limitless."""
    venue = "limitless"
    _cancel_refused_http = _REFUSED_HTTP | {409}  # A held order that is being released cannot be cancelled yet.
    _read_order, _read_cancel = staticmethod(read_limitless_order), staticmethod(read_limitless_cancel)
    __slots__ = ("_api_key", "_api_secret", "_owner_id")
    def __init__(self, *, private_key_hex: str, verifying_contract: str, api_key: str, api_secret: str, owner_id: int, address: str | None = None, domain_name: str = LIMITLESS_DOMAIN_NAME, domain_version: str = LIMITLESS_DOMAIN_VERSION, chain_id: int = LIMITLESS_CHAIN_ID, origin: str = LIMITLESS_ORIGIN, fee_rate_bps: int | None = None, expiration: int = 0, nonce: int = 0, max_pending_orders: int = 4096, native_signer: Any = None, now_ms: Callable[[], int] | None = None) -> None:
        check(type(verifying_contract) is str and bool(verifying_contract) and _header_token(api_key, 512) and type(api_secret) is str and bool(_B64_RE.fullmatch(api_secret)))
        if not (_is_uint(owner_id) and owner_id > 0): raise ValueError("owner_id must be your numeric Limitless profile id (the id field of GET /profiles/me)")
        padded = api_secret if api_secret.endswith("=") else api_secret + "=" * (-len(api_secret) % 4)
        secret_buf: bytearray | None = None
        try:
            secret_buf = bytearray(base64.b64decode(padded, altchars=b"-_", validate=True))
        except Exception:
            pass
        if secret_buf is None:
            raise ValueError("Invalid Limitless credentials")
        try:
            check(bool(secret_buf))
            super().__init__(private_key_hex=private_key_hex, address=address, origin=origin, chain_id=chain_id, domain_name=domain_name, domain_version=domain_version, decimals=LIMITLESS_DECIMALS, verifying_contract=verifying_contract, fee_rate_bps=fee_rate_bps, expiration=expiration, nonce=nonce, max_pending_orders=max_pending_orders, native_signer=native_signer, now_ms=now_ms)
            self._api_key, self._api_secret, self._owner_id = api_key, secret_buf, owner_id
        except Exception:
            _wipe(secret_buf)
            if (s := getattr(self, "_signer", None)) is not None: s.close()
            raise
    @protected("Limitless request signing failed")
    def _hmac_request(self, method: Literal["POST", "DELETE"], path: str, body: str | None = None) -> VenueRequest:
        self._ready(); check(bool(self._api_secret) and bool(self._api_key)); stamp = _iso_ms(self._timestamp())
        sig = base64.b64encode(hmac.digest(self._api_secret, f"{stamp}\n{method}\n{path}\n{body or ''}".encode(), "sha256")).decode("ascii")
        headers = {"Accept": "application/json", "lmts-api-key": self._api_key, "lmts-timestamp": stamp, "lmts-signature": sig}
        if body is not None: headers["Content-Type"] = "application/json"
        self._ready(); return VenueRequest(method, path, headers, body)
    def sign_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
        with self._lock:
            self._ready(); o, signed = self._prepare_order(order, spec, salt, self._default_contract_for(spec))
            wire_o = {**o, "salt": int(o["salt"]), "makerAmount": int(o["makerAmount"]), "takerAmount": int(o["takerAmount"]), "nonce": int(o["nonce"]), "feeRateBps": int(o["feeRateBps"]), "price": order.price, "signature": signed["signature"]}
            # Optional Limitless POST /orders idempotency key (echoed in execution.clientOrderId;
            # matches hosted packages/execution/src/lanes/limitless/lane.ts and test_direct_order_examples.py).
            body = wire({"order": wire_o, "orderType": "GTC", "marketSlug": order.market_id, "ownerId": self._owner_id, "clientOrderId": order.id})
            return self._finish_order(order.id, lambda: self._hmac_request("POST", "/orders", body))
    def sign_cancel(self, venue_order_id: str) -> VenueRequest:
        with self._lock:
            self._ready(); vid = required_id(venue_order_id); check(vid not in (".", ".."))
            return self._finish_cancel(vid, lambda v: self._hmac_request("DELETE", f"/orders/{quote(v, safe='')}"))
    def close(self) -> None:
        with self._lock:
            if not self._closed: _wipe(self._api_secret); self._api_key = ""; super().close()

class OpinionDirectAdapter(_BaseCtfDirectAdapter):
    """Direct BNB Chain (chainId 56) CTF-Exchange adapter for Opinion."""
    venue = "opinion"
    _read_order, _read_cancel = staticmethod(read_opinion_order), staticmethod(read_opinion_cancel)
    __slots__ = ("_api_key", "_user_api_key")
    def __init__(self, *, private_key_hex: str, verifying_contract: str, api_key: str, user_api_key: str | None = None, address: str | None = None, origin: str = OPINION_ORIGIN, expiration: int = 0, nonce: int = 0, max_pending_orders: int = 4096, native_signer: Any = None, now_ms: Callable[[], int] | None = None) -> None:
        check(type(verifying_contract) is str and bool(verifying_contract) and _header_token(api_key, 512) and (user_api_key is None or _header_token(user_api_key, 512)))
        super().__init__(private_key_hex=private_key_hex, address=address, origin=origin, chain_id=OPINION_CHAIN_ID, domain_name=OPINION_DOMAIN_NAME, domain_version=OPINION_DOMAIN_VERSION, decimals=OPINION_DECIMALS, verifying_contract=verifying_contract, fee_rate_bps=0, expiration=expiration, nonce=nonce, max_pending_orders=max_pending_orders, native_signer=native_signer, now_ms=now_ms)
        self._api_key, self._user_api_key = api_key, user_api_key
    def sign_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
        with self._lock:
            self._ready(); topic_id = _opinion_topic_id(order); o, signed = self._prepare_order(order, spec, salt, self._default_contract_for(spec))
            # This is the flat body of the venue's own order endpoint. The nested builder body is for partners only.
            return self._finish_order(order.id, lambda: self._post("/openapi/order", {
                **o, "topicId": topic_id, "side": str(o["side"]), "signatureType": str(o["signatureType"]),
                "signature": signed["signature"], "sign": signed["signature"], "contractAddress": "", "currencyAddress": OPINION_USDT,
                "price": format(Decimal(str(order.price)), "f"), "tradingMethod": 2, "timestamp": self._timestamp() // 1000,
                "safeRate": "0", "orderExpTime": o["expiration"], "postOnly": False,
            }))
    def sign_cancel(self, venue_order_id: str) -> VenueRequest:
        with self._lock:
            self._ready(); vid = required_id(venue_order_id)
            return self._finish_cancel(vid, lambda v: self._post("/openapi/order/cancel", {"orderId": v}))
    def _post(self, path: str, body: dict[str, Any]) -> VenueRequest:
        key = self._user_api_key if self._user_api_key is not None else self._api_key; check(bool(key))
        return VenueRequest("POST", path, {"Accept": "application/json", "Content-Type": "application/json", "apikey": key}, wire(body))
    def close(self) -> None:
        with self._lock:
            if not self._closed: self._api_key, self._user_api_key = "", None; super().close()

class PredictfunDirectAdapter(_BaseCtfDirectAdapter):
    """Direct BNB Chain (chainId 56) adapter for Predict.fun's `LEGACY` and `PREDICT` protocols.

    Predict.fun moves markets from `LEGACY` to `PREDICT` from 4 January 2027. Pass `market_transport`, such as
    the transport of your DirectSession, to trade both: the adapter then reads the market's protocol from the
    venue before every order. The adapter does not close it. Without it, every order is a legacy order, which
    the venue refuses on a `PREDICT` market.

    On `PREDICT` markets a buy also pays its fee in USDT on top of `price * size`, and DirectSession does not
    count that fee. So `market_transport` also needs the `lease` and `wal` of your DirectSession. The adapter
    then asks the venue for the fee before it signs a buy, and refuses an order that is over the lease's limits
    with fees. After a restart, it counts earlier buys with a 10% fee, the most the venue's contract allows.
    Use `estimate_predict_fee` to see what a buy must hold.
    Without `expiration`, a GTD order there expires after 30 days, the longest the venue allows, and an IOC or
    FOK order after 5 minutes.
    """
    venue, _unlisted_cancel_needs_proof = "predictfun", True
    _read_order, _read_cancel = staticmethod(read_predictfun_order), staticmethod(v2.read_any_predictfun_cancel)
    __slots__ = ("_api_key", "_auth_token", "_is_yield_bearing", "_require_onchain_cancel", "_market_transport", "_predict_options", "_predict_signer", "_predict_orders", "_lease", "_wal", "_fee_rates")
    # WHY (2026-12-25): /v1/orders/remove only takes the order off the book and never returns on-chain proof.
    # So by default a `removed` reply is a cancel, as in the hosted mapPredictfunCancelAck, and the signed
    # order stays valid on-chain. require_onchain_cancel=True keeps such a cancel unknown until there is proof.
    def __init__(self, *, private_key_hex: str, api_key: str, auth_token: str, is_yield_bearing: bool = False, address: str | None = None, origin: str = PREDICTFUN_ORIGIN, expiration: int = PREDICTFUN_NO_EXPIRATION, nonce: int = 0, max_pending_orders: int = 4096, native_signer: Any = None, now_ms: Callable[[], int] | None = None, require_onchain_cancel: bool = False, market_transport: VenueTransport | None = None, predict_options: PredictOrderOptions | None = None, lease: ActiveLease | None = None, wal: DirectWal | None = None) -> None:
        check(_header_token(api_key, 512) and _header_token(auth_token, 4096) and type(is_yield_bearing) is bool and type(require_onchain_cancel) is bool)
        if expiration == 0: raise ValueError("Predict.fun refuses expiration 0; leave it out for no expiration, or pass a future unix time in seconds")
        if market_transport is not None and not callable(getattr(market_transport, "send", None)): raise ValueError("market_transport must be a VenueTransport")
        if market_transport is not None and not (type(lease) is ActiveLease and lease.venue == self.venue and callable(getattr(wal, "snapshot", None))):
            raise ValueError("market_transport needs the lease and wal of your DirectSession, so that USDT fees count toward the lease's limits")
        if predict_options is not None and type(predict_options) is not PredictOrderOptions: raise ValueError("predict_options must be PredictOrderOptions")
        token_buf = bytearray(auth_token.encode("utf-8"))
        try:
            super().__init__(private_key_hex=private_key_hex, address=address, origin=origin, chain_id=PREDICTFUN_CHAIN_ID, domain_name=PREDICTFUN_DOMAIN_NAME, domain_version=PREDICTFUN_DOMAIN_VERSION, decimals=PREDICTFUN_DECIMALS, verifying_contract=None, fee_rate_bps=None, expiration=expiration, nonce=nonce, max_pending_orders=max_pending_orders, native_signer=native_signer, now_ms=now_ms)
            self._api_key, self._auth_token, self._is_yield_bearing, self._require_onchain_cancel = api_key, token_buf, is_yield_bearing, require_onchain_cancel
            self._market_transport, self._predict_options = market_transport, predict_options or PredictOrderOptions()
            self._predict_orders: set[str] = set()  # The client IDs of orders signed for the PREDICT protocol.
            # DirectSession journals the lease ID in lower case.
            self._lease, self._wal = replace(lease, lease_id=_parse_lease_id(lease.lease_id)) if lease is not None else None, wal
            self._fee_rates: dict[str, Fraction] = {}  # Client ID to the highest USDT fee, as a share of the order's spend.
            # A native signer only knows the legacy order and wipes the shared key, so Predict orders need their own signer.
            self._predict_signer = CtfDirectSigner(private_key_hex, address=address, native_signer=False) if market_transport is not None and self._signer.uses_native else self._signer
        except Exception:
            _wipe(token_buf)
            if (s := getattr(self, "_signer", None)) is not None: s.close()
            raise
    def _select_contract(self, spec: MarketExecutionSpecPayload) -> str:
        check(type(spec.neg_risk) is bool)
        raw_yb = spec.extra.get("isYieldBearing") if spec.extra else None
        raw_ybs = spec.extra.get("is_yield_bearing") if spec.extra else None
        check((raw_yb is None or type(raw_yb) is bool) and (raw_ybs is None or type(raw_ybs) is bool) and (raw_yb is None or raw_ybs is None or raw_yb == raw_ybs))
        contract = predictfun_exchange_address(spec.neg_risk, self._is_yield_bearing if (raw_yb is None and raw_ybs is None) else bool(raw_yb if raw_yb is not None else raw_ybs))
        if spec.exchange_contract is not None:
            checked = signing.address(spec.exchange_contract); check(checked.lower() in PREDICTFUN_KNOWN_EXCHANGES and checked == contract)
        return contract
    def _headers(self) -> dict[str, str]:
        self._ready(); check(bool(self._api_key) and bool(self._auth_token))
        return {"Content-Type": "application/json", "x-api-key": self._api_key, "Authorization": f"Bearer {self._auth_token.decode('utf-8')}"}
    def _read(self, path: str, headers: dict[str, str]) -> VenueResponse:
        self._ready()
        if self._market_transport is None: raise ValueError("Pass market_transport to PredictfunDirectAdapter to read Predict.fun markets")
        reply: VenueResponse | None = None
        try:
            reply = self._market_transport.send(self.origin, VenueRequest("GET", path, {"Accept": "application/json", **headers}))
        except Exception:
            pass
        if reply is None:
            raise ValueError("Predict.fun market request failed")
        return reply
    def read_market(self, market_id: str) -> PredictfunMarket:
        """Read a market's protocol and current outcome IDs from the venue. Do not keep the answer, because markets migrate."""
        mid, key = v2.path_id(market_id), {"x-api-key": self._api_key}
        market, slug = v2.read_category_slug(self._read(f"/v1/markets/{quote(mid, safe='')}", key), mid)
        # A market that migrates between these reads leaves an old position ID here, which the venue refuses.
        protocol = v2.read_protocol(self._read(f"/v1/categories/{quote(slug, safe='')}", key), slug)
        return v2.read_predict_market(mid, market) if protocol == "PREDICT" else PredictfunMarket(mid, "LEGACY")
    def estimate_predict_fee(self, order: DirectOrder, spec: MarketExecutionSpecPayload) -> PredictFeeEstimate:
        """Ask the venue what an order on a `PREDICT` market can be charged. This does not place the order."""
        _exact_amounts(order, spec, self.venue, 0, self._decimals, legacy_digits=False); market = self.read_market(order.market_id)
        if market.protocol != "PREDICT": raise ValueError("Only markets on the PREDICT protocol have a fee estimate")
        return self._estimate_fee(order, spec, market)
    def _estimate_fee(self, order: DirectOrder, spec: MarketExecutionSpecPayload, market: PredictfunMarket) -> PredictFeeEstimate:
        maker_amt, taker_amt, px, _ = _exact_amounts(order, spec, self.venue, 0, self._decimals, legacy_digits=False)
        price, shares = v2.order_price(px, self._predict_options, market), taker_amt if order.side == "buy" else maker_amt
        path = v2.fee_estimate_path(market.position_id(_resolve_token_id(order, spec)), order.side, price, shares, self._predict_options)
        return v2.read_fee_estimate(
            self._read(path, self._headers()), order.side, price, shares, is_post_only=self._predict_options.is_post_only,
        )
    def _check_fresh(self, spec: MarketExecutionSpecPayload) -> None:
        """Market reads and signing can outlast the spec."""
        if self._market_transport is not None and not (_is_uint(spec.expires_at_ms) and self._timestamp() < spec.expires_at_ms):
            raise ValueError("The market spec expired while the order was prepared")
    def _release_unsent_order(self, order: DirectOrder, salt: int) -> bool:
        with self._lock:
            if not super()._release_unsent_order(order, salt):
                return False
            self._fee_rates.pop(order.id, None)
            self._predict_orders.discard(order.id)
            return True
    def _checked_fee_rate(self, order: DirectOrder, fee: Fraction) -> Fraction:
        """Check limits before signing, but store the rate only once the request is ready."""
        assert self._lease is not None and self._wal is not None
        state = self._wal.snapshot()
        # A used client ID must not overwrite the fee of its first order. The registry forgets orders that ended or
        # were placed before a restart, but the journal keeps every ID that was sent.
        check(self._registry.get(order.id) is None and order.id not in state.consumed_order_ids and len(self._registry) < self._registry.max_entries)
        v2.check_collateral_limits(order, fee, self._lease, state, self._fee_rates)
        return fee / _collateral(order, self.venue)
    def _order_request(self, path: str, body: str, spec: MarketExecutionSpecPayload) -> VenueRequest:
        self._check_fresh(spec)  # Signing takes time too. _finish_order releases the order when this raises.
        return VenueRequest("POST", path, {"Accept": "application/json", **self._headers()}, body)
    def _sign_predict_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int, market: PredictfunMarket, fee: Fraction) -> VenueRequest:
        with self._lock:
            self._ready(); maker_amt, taker_amt, px, size = _exact_amounts(order, spec, self.venue, salt, self._decimals, legacy_digits=False)
            outcome_id, options = _resolve_token_id(order, spec), self._predict_options
            v2.check_trading_status(market, options); v2.check_order_minimums(order.side, maker_amt, taker_amt, options)
            check(spec.exchange_contract is None or signing.address(spec.exchange_contract) == PREDICT_EXCHANGE)
            price = v2.order_price(px, options, market)
            expiration = v2.order_expiration(None if self._expiration == PREDICTFUN_NO_EXPIRATION else self._expiration, options, self._timestamp() // 1000)
            terms = v2.order_terms(salt=salt, maker=self._maker, position_id=market.position_id(outcome_id), maker_amount=maker_amt, taker_amount=taker_amt, side=order.side, expiration=expiration, options=options)
            self._check_fresh(spec); rate = self._checked_fee_rate(order, fee)
            signed = self._predict_signer.sign_predict_order(terms); body = wire(v2.order_body(terms, signed, price, options))
            self._registry.register(SubmittedCtfOrderBinding(client_order_id=order.id, token_id=outcome_id, maker=self._maker, side=order.side, price=px, quantity=size, salt=terms["salt"], signature=signed["signature"], market_id=order.market_id, digest=signed["digest"]))
            request = self._finish_order(order.id, lambda: self._order_request("/v2/orders", body, spec))
            self._fee_rates[order.id] = rate
            if len(self._predict_orders) >= self._registry.max_entries: self._predict_orders = {cid for cid in self._predict_orders if self._registry.get(cid) is not None}
            self._predict_orders.add(order.id)
            return request
    def sign_order(self, order: DirectOrder, spec: MarketExecutionSpecPayload, salt: int) -> VenueRequest:
        if self._market_transport is not None:
            check(type(order) is DirectOrder); market = self.read_market(order.market_id)
            if market.protocol == "PREDICT":
                maker_amt, taker_amt, _, _ = _exact_amounts(order, spec, self.venue, salt, self._decimals, legacy_digits=False)
                v2.check_trading_status(market, self._predict_options)
                v2.check_order_minimums(order.side, maker_amt, taker_amt, self._predict_options)
                # Only a bid pays its fee on top of its spend. An ask pays from what it receives.
                fee = Fraction(self._estimate_fee(order, spec, market).max_fee, 10**PREDICTFUN_DECIMALS) if order.side == "buy" else Fraction(0)
                return self._sign_predict_order(order, spec, salt, market, fee)
        with self._lock:
            self._ready(); contract = self._select_contract(spec)  # Refuse a wrong contract before any fee is stored.
            # A legacy fee comes out of what the order receives, but the lease can already hold PREDICT fees.
            rate = None
            if self._market_transport is not None:
                self._check_fresh(spec); _exact_amounts(order, spec, self.venue, salt, self._decimals)
                rate = self._checked_fee_rate(order, Fraction(0))
            self._ready(); o, signed = self._prepare_order(order, spec, salt, contract)
            self._predict_orders.discard(order.id)  # A released client ID can come back for a legacy order.
            px_wei = int(Fraction(str(order.price)) * 10**PREDICTFUN_DECIMALS)
            body = wire({"data": {"pricePerShare": str(px_wei), "strategy": "LIMIT", "order": {**o, "signature": signed["signature"]}}})
            request = self._finish_order(order.id, lambda: self._order_request("/v1/orders", body, spec))
            if rate is not None: self._fee_rates[order.id] = rate
            return request
    def parse_order(self, response: VenueResponse, *, expected_client_order_id: str | None = None, expected_order_id: str | None = None, binding: SubmittedCtfOrderBinding | None = None) -> OrderResult:
        known = binding or (self._registry.get_by_venue_id(expected_order_id) if expected_order_id is not None else None)
        if (known.client_order_id if known is not None else expected_client_order_id) not in self._predict_orders:
            return super().parse_order(response, expected_client_order_id=expected_client_order_id, expected_order_id=expected_order_id, binding=binding)
        fields = v2.read_predict_order(*venue_reply(response))
        return parse_ctf_submit_receipt(fields, expected_client_order_id=expected_client_order_id, expected_order_id=expected_order_id, binding=binding, registry=self._registry)
    def _order_protocol(self, vid: str) -> v2.Protocol:
        """Return the protocol an order was signed for. After a restart only the size of its ID can tell."""
        if (known := self._registry.get_by_venue_id(vid)) is not None: is_predict = known.client_order_id in self._predict_orders
        else: is_predict = self._market_transport is not None and v2.is_predict_order_id(vid)
        return "PREDICT" if is_predict else "LEGACY"
    def sign_cancel(self, venue_order_id: str, *, protocol: v2.Protocol | None = None) -> VenueRequest:
        """Remove an order from the book. Pass `protocol` only to overrule the adapter's own routing."""
        with self._lock:
            self._ready(); vid = required_id(venue_order_id); check(protocol in (None, "LEGACY", "PREDICT"))
            if (protocol or self._order_protocol(vid)) == "PREDICT":
                return self._finish_cancel(vid, lambda v: VenueRequest("POST", "/v2/orders/remove", self._headers(), wire({"ids": [v]})))
            return self._finish_cancel(vid, lambda v: VenueRequest("POST", "/v1/orders/remove", self._headers(), wire({"data": {"ids": [v]}})))
    def close(self) -> None:
        with self._lock:
            if not self._closed: _wipe(self._auth_token); self._api_key = ""; self._predict_signer.close(); super().close()
