"""Direct MarketExecutionSpec verifier and thread-safe cache (#118 Wave 2).

Matches ``packages/execution/src/direct/market-spec.ts``,
``packages/sdk/src/direct/market-spec-cache.ts``, and ``crates/exec-core/src/market_spec.rs``.
"""
from __future__ import annotations

import base64
import importlib
import json
import math
import re
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Literal, Optional, Union

from ..native_signer import ABI_VERSION, RECORD_LEN

MARKET_EXECUTION_SPEC_VERSION = 1
MARKET_EXECUTION_SPEC_DOMAIN = "predictefy.direct.market-spec.v1\n"
DEFAULT_MARKET_SPEC_TTL_MS = 5 * 60 * 1_000
MAX_MARKET_SPEC_TTL_MS = 15 * 60 * 1_000
DEFAULT_MAX_CLOCK_SKEW_MS = 30_000
MAX_SAFE_INTEGER = (1 << 53) - 1
MAX_FEE_RATE_BPS = 10_000
MAX_EXTRA_ENTRIES = 16
ED25519_PUBLIC_KEY_LEN = 32
ED25519_SIGNATURE_LEN = 64

ExtraValue = Union[None, bool, int, float, str]
VerificationCode = Literal["INVALID_SHAPE", "UNKNOWN_KID", "BAD_SIGNATURE", "EXPIRED", "NOT_YET_VALID"]
VerifierFn = Callable[[bytes, bytes, bytes], bool]
_CacheKey = tuple[str, str, str]

_PAYLOAD_FIELDS = frozenset((
    "version", "venue", "marketId", "outcomeId", "exchangeContract", "tickSize",
    "minOrderSize", "feeRateBps", "negRisk", "takerDelayMs", "issuedAtMs", "expiresAtMs", "specSeq",
))
_ENVELOPE_FIELDS = frozenset(("payload", "kid", "alg", "sig"))
_VERIFICATION_CODES: dict[str, VerificationCode] = {
    "INVALID_SHAPE": "INVALID_SHAPE",
    "UNKNOWN_KID": "UNKNOWN_KID",
    "BAD_SIGNATURE": "BAD_SIGNATURE",
    "EXPIRED": "EXPIRED",
    "NOT_YET_VALID": "NOT_YET_VALID",
}
_JS_WS = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_KID_RE = re.compile(r"\A[A-Za-z0-9._-]{1,64}\Z")
_B64_SIG_RE = re.compile(r"\A[A-Za-z0-9_-]{86}\Z")
_B64_KEY_RE = re.compile(r"\A[A-Za-z0-9_-]{43}\Z")
_POS_DEC_RE = re.compile(r"\A[0-9]+(?:\.[0-9]+)?\Z")
_NONZERO_RE = re.compile(r"[1-9]")
_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")
_BEARER_RE = re.compile(rf"\A[{_JS_WS}]*Bearer[{_JS_WS}]+[^{_JS_WS}]", re.IGNORECASE)
_PEM_RE = re.compile(r"-----BEGIN [A-Z ]*KEY-----")
_FORBIDDEN_KEY_RE = re.compile(
    r"(?:secret|passphrase|private|mnemonic|seed|password|credential|api[-_]?key|access[-_]?key)"
    r"|\A(?:callerAccessToken|keyId|clientId|oauthClientPair|authorization|proxy-authorization|"
    r"(?:set-)?cookie|(?:access|auth|refresh|session)[_-]?token)\Z",
    re.IGNORECASE,
)


class MarketSpecError(ValueError):
    def __init__(self, code: str, message: Optional[str] = None) -> None:
        super().__init__(message or code)
        self.code = code


@dataclass(frozen=True)
class MarketExecutionSpecPayload:
    version: int
    venue: str
    market_id: str
    outcome_id: str
    exchange_contract: Optional[str]
    tick_size: str
    min_order_size: str
    fee_rate_bps: int
    neg_risk: bool
    taker_delay_ms: int
    issued_at_ms: int
    expires_at_ms: int
    spec_seq: int
    extra: Optional[Mapping[str, ExtraValue]] = None


@dataclass(frozen=True)
class MarketSpecVerification:
    ok: bool
    payload: Optional[MarketExecutionSpecPayload] = None
    code: Optional[VerificationCode] = None


def _is_uint(v: Any) -> bool:
    return type(v) is int and 0 <= v <= MAX_SAFE_INTEGER

def _is_valid_str(v: Any) -> bool:
    return type(v) is str and not _SURROGATE_RE.search(v) and not _BEARER_RE.match(v) and not _PEM_RE.search(v)

def _is_id(v: Any) -> bool:
    return _is_valid_str(v) and bool(v.strip(_JS_WS))

def _is_pos_dec(v: Any) -> bool:
    return type(v) is str and bool(_POS_DEC_RE.match(v)) and bool(_NONZERO_RE.search(v))

def _is_finite_num(v: Any) -> bool:
    if type(v) is int:
        try:
            f = float(v)
        except OverflowError:
            return False
        return math.isfinite(f) and int(f) == v
    return type(v) is float and math.isfinite(v)

def _decode_b64url(v: str, n: int, pat: re.Pattern[str]) -> Optional[bytes]:
    if not pat.match(v):
        return None
    raw = base64.urlsafe_b64decode(v + "=" * ((4 - len(v) % 4) % 4))
    return raw if len(raw) == n and base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii") == v else None

def _js_key_sort(k: str) -> tuple[int, int, bytes]:
    if 0 < len(k) <= 10 and k.isascii() and k.isdigit() and (len(k) == 1 or k[0] != "0") and int(k) < 0xFFFFFFFF:
        return (0, int(k), b"")
    return (1, 0, k.encode("utf-16-be"))

def _format_js_num(value: int | float) -> str:
    f = float(value)
    if f == 0.0:
        return "0"
    neg, s = f < 0.0, repr(abs(f)).lower()
    m, e_str = s.split("e") if "e" in s else (s, "0")
    dot = m.index(".") if "." in m else len(m)
    raw = m[:dot] + m[dot + 1 :]
    first = next(i for i, ch in enumerate(raw) if ch != "0")
    np, digits = dot - first + int(e_str), raw[first:].rstrip("0")
    k, pfx = len(digits), ("-" if neg else "")
    if k <= np <= 21:
        return pfx + digits + "0" * (np - k)
    if 0 < np <= 21:
        return f"{pfx}{digits[:np]}.{digits[np:]}"
    if -6 < np <= 0:
        return f"{pfx}0.{'0' * (-np)}{digits}"
    ev = np - 1
    return f"{pfx}{digits[0]}{'.' + digits[1:] if k > 1 else ''}e{'+' if ev >= 0 else ''}{ev}"

def canonical_json(value: Any) -> str:
    """Serialize plain JSON data with ECMA-262 key sorting and number formatting."""
    if value is None:
        return "null"
    if type(value) is bool:
        return "true" if value else "false"
    if type(value) in (int, float):
        if not _is_finite_num(value):
            raise MarketSpecError("INVALID_SHAPE")
        return _format_js_num(value)
    if type(value) is str:
        if _SURROGATE_RE.search(value) or _BEARER_RE.match(value):
            raise MarketSpecError("INVALID_SHAPE")
        return json.dumps(value, ensure_ascii=False)
    if type(value) is list:
        return "[" + ",".join(canonical_json(x) for x in value) + "]"
    if isinstance(value, Mapping):
        keys = list(value.keys())
        for k in keys:
            if not _is_valid_str(k) or k == "__proto__":
                raise MarketSpecError("INVALID_SHAPE")
        parts = [
            f"{json.dumps(k, ensure_ascii=False)}:{canonical_json(value[k])}"
            for k in sorted(keys, key=_js_key_sort)
        ]
        return "{" + ",".join(parts) + "}"
    raise MarketSpecError("INVALID_SHAPE")


def _parse_extra(raw: Any) -> Mapping[str, ExtraValue]:
    if type(raw) is not dict or len(raw) > MAX_EXTRA_ENTRIES:
        raise MarketSpecError("INVALID_SHAPE")
    for k, v in raw.items():
        if not _is_valid_str(k) or k == "__proto__" or _FORBIDDEN_KEY_RE.search(k):
            raise MarketSpecError("INVALID_SHAPE")
        if v is not None and type(v) is not bool and not _is_valid_str(v) and not _is_finite_num(v):
            raise MarketSpecError("INVALID_SHAPE")
    return MappingProxyType(dict(raw))


def _parse_payload(raw: Any) -> tuple[MarketExecutionSpecPayload, dict[str, Any]]:
    if type(raw) is not dict or set(raw.keys()) != (_PAYLOAD_FIELDS | ({"extra"} if "extra" in raw else set())):
        raise MarketSpecError("INVALID_SHAPE")
    v = raw
    if not (
        type(v["version"]) is int and v["version"] == MARKET_EXECUTION_SPEC_VERSION
        and _is_id(v["venue"]) and _is_id(v["marketId"]) and _is_id(v["outcomeId"])
        and (v["exchangeContract"] is None or _is_id(v["exchangeContract"]))
        and _is_pos_dec(v["tickSize"]) and _is_pos_dec(v["minOrderSize"])
        and _is_uint(v["feeRateBps"]) and v["feeRateBps"] <= MAX_FEE_RATE_BPS
        and type(v["negRisk"]) is bool and _is_uint(v["takerDelayMs"])
        and _is_uint(v["issuedAtMs"]) and _is_uint(v["expiresAtMs"])
        and 0 < v["expiresAtMs"] - v["issuedAtMs"] <= MAX_MARKET_SPEC_TTL_MS and _is_uint(v["specSeq"])
    ):
        raise MarketSpecError("INVALID_SHAPE")
    extra = _parse_extra(v["extra"]) if "extra" in v else None
    wire: dict[str, Any] = {k: v[k] for k in _PAYLOAD_FIELDS} | ({"extra": extra} if extra is not None else {})
    return MarketExecutionSpecPayload(
        v["version"], v["venue"], v["marketId"], v["outcomeId"], v["exchangeContract"], v["tickSize"],
        v["minOrderSize"], v["feeRateBps"], v["negRisk"], v["takerDelayMs"], v["issuedAtMs"], v["expiresAtMs"], v["specSeq"], extra,
    ), wire


def encode_market_execution_spec_signing_bytes(payload: Mapping[str, Any]) -> bytes:
    """Validate a wire payload dict and encode domain-separated UTF-8 signing bytes."""
    _, wire = _parse_payload(payload)
    return (MARKET_EXECUTION_SPEC_DOMAIN + canonical_json(wire)).encode("utf-8")


def _load_native_bindings() -> tuple[Any, Any]:
    """Lazily load optional predictefy_exec_core market-spec bindings after ABI validation."""
    try:
        module = importlib.import_module("predictefy_exec_core")
    except (ImportError, OSError):
        return (None, None)
    abi_version = getattr(module, "ABI_VERSION", None)
    record_len = getattr(module, "RECORD_LEN", None)
    if (
        type(abi_version) is not int or abi_version != ABI_VERSION
        or type(record_len) is not int or record_len != RECORD_LEN
    ):
        return (None, None)
    verifier_cls = getattr(module, "MarketSpecVerifier", None)
    verify_fn = getattr(module, "verify_market_execution_spec", None)
    return (
        verifier_cls if callable(verifier_cls) else None,
        verify_fn if callable(verify_fn) else None,
    )


def _snapshot_key(key: Any, _depth: int = 0) -> Any:
    """Return an immutable snapshot for byte-buffer, mapping, and list key values."""
    if type(key) is bytes:
        return key
    if type(key) is bytearray:
        return bytes(key)
    if type(key) is memoryview:
        try:
            return key.tobytes()
        except ValueError:
            return None
    if _depth >= 8:
        return key
    if isinstance(key, Mapping):
        return MappingProxyType({k: _snapshot_key(v, _depth + 1) for k, v in key.items()})
    if type(key) is list:
        return tuple(_snapshot_key(v, _depth + 1) for v in key)
    return key


def _to_native_key(key: Any) -> Optional[Union[bytes, str]]:
    """Convert supported public key inputs to immutable native-compatible bytes or b64url str."""
    if type(key) is bytes:
        return key if len(key) == ED25519_PUBLIC_KEY_LEN else None
    if type(key) is bytearray:
        return bytes(key) if len(key) == ED25519_PUBLIC_KEY_LEN else None
    if type(key) is str:
        return key if _decode_b64url(key, ED25519_PUBLIC_KEY_LEN, _B64_KEY_RE) is not None else None
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except ImportError:
        return None
    if not isinstance(key, Ed25519PublicKey):
        return None
    try:
        if hasattr(key, "public_bytes_raw"):
            raw = key.public_bytes_raw()
        else:
            from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
            raw = key.public_bytes(Encoding.Raw, PublicFormat.Raw)
        return raw if type(raw) is bytes and len(raw) == ED25519_PUBLIC_KEY_LEN else None
    except Exception:
        return None


def _serialize_envelope_json(kid: str, alg: str, sig: str, wire: Mapping[str, Any]) -> str:
    """Serialize a validated envelope snapshot strictly without NaN/Infinity."""
    wire_payload: dict[str, Any] = dict(wire)
    if "extra" in wire_payload and wire_payload["extra"] is not None:
        wire_payload["extra"] = dict(wire_payload["extra"])
    return json.dumps(
        {"payload": wire_payload, "kid": kid, "alg": alg, "sig": sig},
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
    )


def _payloads_match(expected: MarketExecutionSpecPayload, actual: MarketExecutionSpecPayload) -> bool:
    """Confirm a native-returned payload dict matches the validated input snapshot."""
    return (
        expected.version == actual.version
        and expected.venue == actual.venue
        and expected.market_id == actual.market_id
        and expected.outcome_id == actual.outcome_id
        and expected.exchange_contract == actual.exchange_contract
        and expected.tick_size == actual.tick_size
        and expected.min_order_size == actual.min_order_size
        and expected.fee_rate_bps == actual.fee_rate_bps
        and expected.neg_risk is actual.neg_risk
        and expected.taker_delay_ms == actual.taker_delay_ms
        and expected.issued_at_ms == actual.issued_at_ms
        and expected.expires_at_ms == actual.expires_at_ms
        and expected.spec_seq == actual.spec_seq
        and (
            (expected.extra is None and actual.extra is None)
            or (
                expected.extra is not None
                and actual.extra is not None
                and canonical_json(expected.extra) == canonical_json(actual.extra)
            )
        )
    )


def _interpret_native_result(
    raw: Any, expected: MarketExecutionSpecPayload, expected_kid: str
) -> MarketSpecVerification:
    """Interpret a native verification result dict fail-closed."""
    if type(raw) is not dict:
        return MarketSpecVerification(False, code="INVALID_SHAPE")
    ok = raw.get("ok")
    if ok is False:
        code = raw.get("code")
        mapped = _VERIFICATION_CODES.get(code) if type(code) is str else None
        return MarketSpecVerification(False, code=mapped or "INVALID_SHAPE")
    if ok is not True or raw.get("code") is not None:
        return MarketSpecVerification(False, code="INVALID_SHAPE")
    if "key_id" in raw and raw["key_id"] is not None and raw["key_id"] != expected_kid:
        return MarketSpecVerification(False, code="INVALID_SHAPE")
    if "payload_json" in raw and raw["payload_json"] is not None and type(raw["payload_json"]) is not str:
        return MarketSpecVerification(False, code="INVALID_SHAPE")
    raw_payload = raw.get("payload")
    if type(raw_payload) is not dict:
        return MarketSpecVerification(False, code="INVALID_SHAPE")
    try:
        parsed, _ = _parse_payload(raw_payload)
        if not _payloads_match(expected, parsed):
            return MarketSpecVerification(False, code="INVALID_SHAPE")
    except MarketSpecError:
        return MarketSpecVerification(False, code="INVALID_SHAPE")
    # Return the validated input snapshot so extra int/float types and ordering stay exact.
    return MarketSpecVerification(True, payload=expected)


def _verify_ed25519(key: Any, msg: bytes, sig: bytes, verifier: Optional[VerifierFn]) -> bool:
    raw_key = (
        bytes(key) if type(key) in (bytes, bytearray) and len(key) == ED25519_PUBLIC_KEY_LEN
        else _decode_b64url(key, ED25519_PUBLIC_KEY_LEN, _B64_KEY_RE) if type(key) is str else None
    )
    if verifier is not None:
        if raw_key is None:
            raise MarketSpecError("INVALID_SHAPE")
        return bool(verifier(raw_key, msg, sig))
    try:
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except ImportError as exc:
        raise RuntimeError("Ed25519 requires optional 'cryptography' or a verifier callable") from exc
    pub = key if isinstance(key, Ed25519PublicKey) else (Ed25519PublicKey.from_public_bytes(raw_key) if raw_key else None)
    if pub is None:
        raise MarketSpecError("INVALID_SHAPE")
    try:
        pub.verify(sig, msg)
        return True
    except InvalidSignature:
        return False


def _verify_python(
    key: Any,
    payload: MarketExecutionSpecPayload,
    wire: Mapping[str, Any],
    sig_bytes: bytes,
    now_ms: int,
    max_clock_skew_ms: int,
    verifier: Optional[VerifierFn],
) -> MarketSpecVerification:
    msg = (MARKET_EXECUTION_SPEC_DOMAIN + canonical_json(wire)).encode("utf-8")
    if not _verify_ed25519(key, msg, sig_bytes, verifier):
        return MarketSpecVerification(False, code="BAD_SIGNATURE")
    if now_ms >= payload.expires_at_ms:
        return MarketSpecVerification(False, code="EXPIRED")
    if payload.issued_at_ms - now_ms > max_clock_skew_ms:
        return MarketSpecVerification(False, code="NOT_YET_VALID")
    return MarketSpecVerification(True, payload=payload)


def _validate_inputs(
    envelope: Any, keys_by_kid: Mapping[str, Any], now_ms: int, max_clock_skew_ms: int
) -> Union[
    tuple[str, str, str, MarketExecutionSpecPayload, dict[str, Any], Any, bytes],
    MarketSpecVerification,
]:
    if (type(envelope) is not dict or set(envelope.keys()) != _ENVELOPE_FIELDS
            or not _is_uint(now_ms) or not _is_uint(max_clock_skew_ms) or not isinstance(keys_by_kid, Mapping)):
        return MarketSpecVerification(False, code="INVALID_SHAPE")
    alg, kid, sig = envelope["alg"], envelope["kid"], envelope["sig"]
    if alg != "Ed25519" or type(kid) is not str or not _KID_RE.match(kid) or type(sig) is not str:
        return MarketSpecVerification(False, code="INVALID_SHAPE")
    payload, wire = _parse_payload(envelope["payload"])
    if kid not in keys_by_kid:
        return MarketSpecVerification(False, code="UNKNOWN_KID")
    try:
        key = keys_by_kid[kid]
    except KeyError:
        return MarketSpecVerification(False, code="UNKNOWN_KID")
    if type(key) is bytearray:
        key = bytes(key)
    sig_bytes = _decode_b64url(sig, ED25519_SIGNATURE_LEN, _B64_SIG_RE)
    if sig_bytes is None:
        return MarketSpecVerification(False, code="BAD_SIGNATURE")
    return (kid, alg, sig, payload, wire, key, sig_bytes)


def verify_market_execution_spec(
    envelope: Any, keys_by_kid: Mapping[str, Any], now_ms: int,
    max_clock_skew_ms: int = DEFAULT_MAX_CLOCK_SKEW_MS, *, verifier: Optional[VerifierFn] = None,
    use_native: Optional[bool] = None,
) -> MarketSpecVerification:
    """Verify a signed Direct market execution spec envelope fail-closed."""
    try:
        if use_native is not None and type(use_native) is not bool:
            return MarketSpecVerification(False, code="INVALID_SHAPE")
        validated = _validate_inputs(envelope, keys_by_kid, now_ms, max_clock_skew_ms)
        if isinstance(validated, MarketSpecVerification):
            return validated
        kid, alg, sig, payload, wire, key, sig_bytes = validated
        if verifier is None and use_native is not False:
            _, native_verify_fn = _load_native_bindings()
            native_key = _to_native_key(key) if native_verify_fn is not None else None
            if native_verify_fn is not None and native_key is not None:
                envelope_json = _serialize_envelope_json(kid, alg, sig, wire)
                try:
                    raw_result = native_verify_fn(envelope_json, {kid: native_key}, now_ms, max_clock_skew_ms)
                except Exception:
                    # Only fall back on unexpected addon invocation errors, not malformed returns.
                    return _verify_python(key, payload, wire, sig_bytes, now_ms, max_clock_skew_ms, None)
                return _interpret_native_result(raw_result, payload, kid)
        return _verify_python(key, payload, wire, sig_bytes, now_ms, max_clock_skew_ms, verifier)
    except (MarketSpecError, TypeError, ValueError):
        return MarketSpecVerification(False, code="INVALID_SHAPE")


class _Inflight:
    __slots__ = ("event", "result", "error")

    def __init__(self) -> None:
        self.event = threading.Event()
        self.result: Optional[MarketExecutionSpecPayload] = None
        self.error: Optional[BaseException] = None


class MarketSpecCache:
    """Thread-safe LRU cache keyed by (venue, market_id, outcome_id) with anti-rollback."""

    def __init__(
        self, keys_by_kid: Mapping[str, Any], fetch_spec: Callable[[str, str, str], Any], *,
        now_ms: Optional[Callable[[], int]] = None, max_clock_skew_ms: int = DEFAULT_MAX_CLOCK_SKEW_MS,
        max_entries: int = 2048, verifier: Optional[VerifierFn] = None,
        use_native: Optional[bool] = None,
    ) -> None:
        if (not _is_uint(max_clock_skew_ms) or not _is_uint(max_entries) or max_entries < 1
                or (use_native is not None and type(use_native) is not bool)):
            raise MarketSpecError("INVALID_SHAPE", "Invalid cache configuration")
        self._keys: Mapping[str, Any] = MappingProxyType(
            {k: _snapshot_key(v) for k, v in keys_by_kid.items()}
        )
        self._fetch, self._verifier = fetch_spec, verifier
        self._now_ms = now_ms or (lambda: int(time.time() * 1000))
        self._skew, self._limit, self._closed = max_clock_skew_ms, max_entries, False
        self._max_watermark_entries = max(self._limit * 16, 4096)
        self._lock = threading.Lock()
        # Lock order is always _native_lock -> _lock. Worker-thread close() only takes _lock
        # so an unsendable PyO3 MarketSpecVerifier is never touched or dropped off-thread.
        self._native_lock = threading.Lock()
        self._creator_thread = threading.current_thread()
        self._native_verifier: Any = None
        self._native_verify_fn: Any = None
        self._native_keys: dict[str, Union[bytes, str]] = {}
        self._native_key_refs: dict[str, Any] = {}
        if verifier is None and use_native is not False:
            verifier_cls, verify_fn = _load_native_bindings()
            if verifier_cls is not None or verify_fn is not None:
                native_keys: dict[str, Union[bytes, str]] = {}
                native_key_refs: dict[str, Any] = {}
                for kid, raw_key in self._keys.items():
                    if type(kid) is str and _KID_RE.match(kid):
                        converted = _to_native_key(raw_key)
                        if converted is not None:
                            native_keys[kid] = converted
                            native_key_refs[kid] = raw_key
                self._native_verify_fn = verify_fn
                self._native_keys = native_keys
                self._native_key_refs = native_key_refs
                if verifier_cls is not None and native_keys:
                    try:
                        self._native_verifier = verifier_cls(dict(native_keys))
                    except Exception:
                        self._native_verifier = None
        self._entries: OrderedDict[_CacheKey, MarketExecutionSpecPayload] = OrderedDict()
        # Maps key -> (max_spec_seq, retain_until_ms). Watermarks are never pruned while their
        # TTL window (issued_at_ms + MAX_MARKET_SPEC_TTL_MS) is still live, so cache pressure
        # can never re-admit a still-valid lower-sequence spec.
        self._max_seq: OrderedDict[_CacheKey, tuple[int, int]] = OrderedDict()
        self._inflight: dict[_CacheKey, _Inflight] = {}

    def _verify_envelope(self, envelope: Any, now_ms: int) -> MarketSpecVerification:
        if self._verifier is not None or (self._native_verifier is None and self._native_verify_fn is None):
            return verify_market_execution_spec(
                envelope, self._keys, now_ms, max_clock_skew_ms=self._skew,
                verifier=self._verifier, use_native=False,
            )
        try:
            validated = _validate_inputs(envelope, self._keys, now_ms, self._skew)
            if isinstance(validated, MarketSpecVerification):
                return validated
            kid, alg, sig, payload, wire, key, sig_bytes = validated
            native_key = self._native_keys.get(kid)
            if native_key is None or self._native_key_refs.get(kid) is not key:
                return _verify_python(key, payload, wire, sig_bytes, now_ms, self._skew, None)
            envelope_json = _serialize_envelope_json(kid, alg, sig, wire)
            if threading.current_thread() is self._creator_thread:
                with self._native_lock:
                    with self._lock:
                        if self._closed:
                            raise MarketSpecError("CACHE_CLOSED", "Market spec cache closed")
                        native_verifier = self._native_verifier
                    if native_verifier is not None:
                        try:
                            raw_result = native_verifier.verify(envelope_json, now_ms, self._skew)
                        except RuntimeError as exc:
                            with self._lock:
                                is_closed = self._closed
                            msg = str(exc)
                            if is_closed or msg == "VERIFIER_CLOSED":
                                raise MarketSpecError("CACHE_CLOSED", "Market spec cache closed") from None
                            if msg == "VERIFIER_BUSY":
                                raise MarketSpecError("CACHE_BUSY", "Market spec cache busy") from None
                            return _verify_python(key, payload, wire, sig_bytes, now_ms, self._skew, None)
                        except Exception:
                            with self._lock:
                                if self._closed:
                                    raise MarketSpecError("CACHE_CLOSED", "Market spec cache closed") from None
                            return _verify_python(key, payload, wire, sig_bytes, now_ms, self._skew, None)
                        return _interpret_native_result(raw_result, payload, kid)
            with self._lock:
                if self._closed:
                    raise MarketSpecError("CACHE_CLOSED", "Market spec cache closed")
            if self._native_verify_fn is not None:
                try:
                    raw_result = self._native_verify_fn(envelope_json, {kid: native_key}, now_ms, self._skew)
                except Exception:
                    return _verify_python(key, payload, wire, sig_bytes, now_ms, self._skew, None)
                return _interpret_native_result(raw_result, payload, kid)
            return _verify_python(key, payload, wire, sig_bytes, now_ms, self._skew, None)
        except MarketSpecError as exc:
            if exc.code in ("CACHE_CLOSED", "CACHE_BUSY"):
                raise
            return MarketSpecVerification(False, code="INVALID_SHAPE")
        except (TypeError, ValueError):
            return MarketSpecVerification(False, code="INVALID_SHAPE")

    def get(self, venue: str, market_id: str, outcome_id: str) -> MarketExecutionSpecPayload:
        if not (_is_id(venue) and _is_id(market_id) and _is_id(outcome_id)):
            raise MarketSpecError("INVALID_SHAPE", "Invalid market identifier")
        key: _CacheKey = (venue, market_id, outcome_id)
        with self._lock:
            if self._closed:
                raise MarketSpecError("CACHE_CLOSED", "Market spec cache closed")
            cached = self._entries.get(key)
            if cached is not None:
                now = self._now_ms()
                if not _is_uint(now):
                    raise MarketSpecError("INVALID_SHAPE", "Invalid clock reading")
                if now < cached.expires_at_ms and cached.issued_at_ms - now <= self._skew:
                    self._entries.move_to_end(key)
                    if key in self._max_seq:
                        self._max_seq.move_to_end(key)
                    return cached
                self._entries.pop(key, None)
            call = self._inflight.get(key)
            owner = call is None
            if owner:
                if len(self._inflight) >= self._limit:
                    raise MarketSpecError("CACHE_BUSY", "Market spec cache busy")
                call = self._inflight.setdefault(key, _Inflight())
        assert call is not None
        if not owner:
            call.event.wait()
            if call.error is not None:
                raise call.error
            assert call.result is not None
            with self._lock:
                now_wake = self._now_ms()
                if not _is_uint(now_wake):
                    raise MarketSpecError("INVALID_SHAPE", "Invalid clock reading")
                if now_wake >= call.result.expires_at_ms:
                    if self._entries.get(key) is call.result:
                        self._entries.pop(key, None)
                    raise MarketSpecError("EXPIRED")
                if call.result.issued_at_ms - now_wake > self._skew:
                    raise MarketSpecError("NOT_YET_VALID")
                prev_seq = self._max_seq.get(key)
                if prev_seq is not None and call.result.spec_seq < prev_seq[0]:
                    raise MarketSpecError("SPEC_ROLLBACK", "Market spec sequence rollback rejected")
            return call.result
        try:
            ver = self._verify_envelope(self._fetch(venue, market_id, outcome_id), self._now_ms())
            if not ver.ok or ver.payload is None:
                raise MarketSpecError(ver.code or "INVALID_SHAPE")
            p = ver.payload
            if (p.venue, p.market_id, p.outcome_id) != key:
                raise MarketSpecError("SPEC_MISMATCH", "Market spec key mismatch")
            with self._lock:
                now_after = self._now_ms()
                if not _is_uint(now_after):
                    raise MarketSpecError("INVALID_SHAPE", "Invalid clock reading")
                if now_after >= p.expires_at_ms:
                    raise MarketSpecError("EXPIRED")
                if p.issued_at_ms - now_after > self._skew:
                    raise MarketSpecError("NOT_YET_VALID")
                prev = self._max_seq.get(key)
                if prev is not None and p.spec_seq < prev[0]:
                    raise MarketSpecError("SPEC_ROLLBACK", "Market spec sequence rollback rejected")
                prev_retain = prev[1] if prev is not None else 0
                retain_until = max(prev_retain, p.issued_at_ms + MAX_MARKET_SPEC_TTL_MS, p.expires_at_ms)
                self._max_seq[key] = (p.spec_seq, retain_until)
                self._max_seq.move_to_end(key)
                if not self._closed:
                    if key not in self._entries and len(self._entries) >= self._limit:
                        self._entries.popitem(last=False)
                    self._entries[key] = p
                    self._entries.move_to_end(key)
                if len(self._max_seq) > self._max_watermark_entries:
                    excess = len(self._max_seq) - self._max_watermark_entries
                    to_evict = []
                    for old_key, (_, old_retain_until) in self._max_seq.items():
                        if old_key not in self._entries and old_retain_until <= now_after:
                            to_evict.append(old_key)
                            if len(to_evict) >= excess:
                                break
                    for old_key in to_evict:
                        self._max_seq.pop(old_key, None)
            call.result = p
            return p
        except BaseException as exc:
            call.error = exc
            raise
        finally:
            with self._lock:
                self._inflight.pop(key, None)
            call.event.set()

    def close(self) -> None:
        if threading.current_thread() is self._creator_thread:
            with self._native_lock:
                with self._lock:
                    self._closed = True
                    self._entries.clear()
                    native_to_close = self._native_verifier
                    self._native_verifier = None
                if native_to_close is not None:
                    try:
                        native_to_close.close()
                    except Exception:
                        pass
            return
        with self._lock:
            self._closed = True
            self._entries.clear()
