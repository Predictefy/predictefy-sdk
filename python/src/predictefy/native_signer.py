"""Opt-in Polymarket CLOB V2 order signer with a dark-flagged native backend (#118 Stage 2).

Isolated from ``ExecClient``, which stays pre-signed-artifacts-only. ``PREDICTEFY_RUST_SIGNER_MODE``
picks the backend: ``off`` (default) signs in Python, ``shadow`` signs natively first and then
returns the Python result after comparing both, and ``active`` returns the native result. The
native module ``predictefy_exec_core._native`` is optional and loaded lazily; it is never loaded
in ``off``. Any native signing error fails closed: it never falls back to Python signing.

Key hygiene: every call copies the key into a fresh ``bytearray`` that is wiped in ``finally``.
Errors carry static codes only, and are raised outside every ``except`` block, so neither
``__cause__`` nor ``__context__`` can carry an exception that saw key bytes (Codex P1 audit).
"""

from __future__ import annotations

import base64
import importlib
import logging
import os
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, Literal

from .errors import PredictefyError

MODE_ENV = "PREDICTEFY_RUST_SIGNER_MODE"
ABI_VERSION = 1
RECORD_LEN = 192
KEY_LEN = 32
OUT_LEN = 97  # digest (32 B) then r || s || v (65 B)
MAX_SAFE = 2**53 - 1
SignerMode = Literal["off", "shadow", "active"]
Backend = Literal["python", "python_fallback", "native"]
#: Validated record fields keyed like the 192-byte layout (ints, and raw bytes for addresses).
PackedRecordInput = dict[str, Any]
#: python_signer(message, domain, key) -> (digest, signature) as lowercase 0x hex. ``message`` is
#: the normalized EIP-712 Order (ints and 0x strings); ``key`` is wiped right after the call.
PythonSigner = Callable[[dict[str, Any], dict[str, Any], bytearray], tuple[str, str]]
#: Kalshi Python signer: (pem_buf, key_id, timestamp_ms, method, path) -> KALSHI-ACCESS-* headers.
KalshiPythonSigner = Callable[[bytearray, str, int, str, str], Mapping[str, str]]

KALSHI_ACCESS_KEY_HEADER = "KALSHI-ACCESS-KEY"
KALSHI_ACCESS_TIMESTAMP_HEADER = "KALSHI-ACCESS-TIMESTAMP"
KALSHI_ACCESS_SIGNATURE_HEADER = "KALSHI-ACCESS-SIGNATURE"
_KALSHI_HEADER_NAMES = (
    KALSHI_ACCESS_KEY_HEADER,
    KALSHI_ACCESS_TIMESTAMP_HEADER,
    KALSHI_ACCESS_SIGNATURE_HEADER,
)
_KALSHI_MAX_PEM_BYTES = 64 * 1024
_KALSHI_MAX_KEY_ID_LEN = 256
_KALSHI_MIN_RSA_BITS = 2048
_KALSHI_MAX_RSA_BITS = 4096
_KALSHI_MIN_SIG_BYTES = _KALSHI_MIN_RSA_BITS // 8  # 256 (RSA-2048)
_KALSHI_MAX_SIG_BYTES = _KALSHI_MAX_RSA_BITS // 8  # 512 (RSA-4096)
_KALSHI_ED25519_SIG_BYTES = 64
_PKCS8_PEM_RE = re.compile(rb"-{5}BEGIN PRIVATE KEY-{5}([A-Za-z0-9+/=\s]+)-{5}END PRIVATE KEY-{5}")
_ED25519_OID = bytes.fromhex("2b6570")  # DER contents of the object identifier 1.3.101.112
_KALSHI_KEY_ID_RE = re.compile(r"\A[\x21-\x7e]{1,256}\Z")
_KALSHI_METHOD_RE = re.compile(r"\A[A-Z]+\Z")
_KALSHI_PATH_RE = re.compile(r"\A/[\x21-\x7e]*\Z")
_STANDARD_B64_RE = re.compile(r"\A(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?\Z")

_LOG = logging.getLogger(__name__)
_MODES = ("off", "shadow", "active")
_EXCHANGES = {
    "0xe111180000d2663c0091e4f400237545b87b996b": 0,  # CTF Exchange
    "0xe2222d279d744050d28e00520010520000310f59": 1,  # NegRisk CTF Exchange
}
_DOMAIN = {"name": "Polymarket CTF Exchange", "version": "2"}
_ZERO_BYTES32 = "0x" + "00" * 32
_DEPOSIT_WALLET_DOMAIN_NAME = "DepositWallet"
_DEPOSIT_WALLET_DOMAIN_VERSION = "1"
_TYPED_DATA_SIGN_FIELDS = (
    ("contents", "Order"),
    ("name", "string"),
    ("version", "string"),
    ("chainId", "uint256"),
    ("verifyingContract", "address"),
    ("salt", "bytes32"),
)
_UINT256 = ("salt", "tokenId", "makerAmount", "takerAmount", "timestamp")
_ORDER_TYPES = {"maker": "address", "signer": "address", "side": "uint8", "signatureType": "uint8"}
_ORDER_TYPES.update({f: "uint256" for f in _UINT256}, metadata="bytes32", builder="bytes32")
_ORDER_FIELDS = (  # EIP-712 field order
    *("salt", "maker", "signer", "tokenId", "makerAmount", "takerAmount", "side"),
    *("signatureType", "timestamp", "metadata", "builder"),
)
_WIRE_ONLY = ("expiration", "postOnly")  # sent to the venue, never hashed or packed
_DOMAIN_FIELDS = ("name", "version", "chainId", "verifyingContract")
_DECIMAL = re.compile(r"\A[0-9]{1,78}\Z")  # ASCII only; 78 digits covers 2^256 - 1
_DIGIT = re.compile(r"\A[0-9]\Z")  # side and signatureType, like parse_small in exec-core
_ADDRESS = re.compile(r"\A0x[0-9a-fA-F]{40}\Z")
_BYTES32 = re.compile(r"\A0x[0-9a-fA-F]{64}\Z")
_HEX_OUT = (re.compile(r"\A0x[0-9a-f]{64}\Z"), re.compile(r"\A0x[0-9a-f]{130}\Z"))
_SECP256K1_N = bytes.fromhex("fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141")
# RecordError codes (crates/exec-core/src/packed_record.rs) with a specific meaning here.
_STATUS_CODES = {11: "INVALID_KEY", 12: "UNSUPPORTED_SIGNATURE_TYPE", 13: "SIGNER_MISMATCH"}


class NativeSignerError(PredictefyError):
    """Signing failed. Carries static fields only, never key bytes or raw input values."""

    def __init__(
        self, code: str, *, field: str | None = None, record_error_code: int | None = None,
        mode: str | None = None, backend: str | None = None,
    ) -> None:  # fmt: skip
        where = f" ({field})" if field else ""
        super().__init__(status=0, code=code, message=f"order signing failed: {code}{where}")
        self.field, self.record_error_code = field, record_error_code
        self.mode, self.backend = mode, backend


@dataclass
class NativeSignerMetrics:
    matched: int = 0
    mismatched: int = 0
    native_error: int = 0
    native_unavailable: int = 0
    fallback: int = 0


@dataclass(frozen=True)
class SignedOrderResult:
    digest: str
    signature: str
    backend: Backend
    mode: SignerMode
    shadow_matched: bool | None = None


@dataclass(frozen=True)
class SignedKalshiHeadersResult:
    headers: dict[str, str]
    backend: Backend
    mode: SignerMode
    shadow_matched: bool | None = None


#: Process-wide counters used when a call passes no ``metrics``.
METRICS = NativeSignerMetrics()


# Keccak-256 (Ethereum padding 0x01, not NIST SHA3 0x06). Hashes public addresses only (EIP-55).
def _rol(v: int, n: int) -> int:
    return ((v << n) | (v >> (64 - n))) & 0xFFFFFFFFFFFFFFFF


def _round_constants() -> list[int]:
    out, r = [], 1
    for _ in range(24):
        rc = 0
        for j in range(7):
            r = ((r << 1) ^ ((r >> 7) * 0x71)) & 0xFF
            if r & 2:
                rc ^= 1 << ((1 << j) - 1)
        out.append(rc)
    return out


_RC = _round_constants()


def _keccak_f(a: list[int]) -> list[int]:
    for rc in _RC:
        c = [a[x] ^ a[x + 5] ^ a[x + 10] ^ a[x + 15] ^ a[x + 20] for x in range(5)]
        d = [c[(x - 1) % 5] ^ _rol(c[(x + 1) % 5], 1) for x in range(5)]
        a = [v ^ d[i % 5] for i, v in enumerate(a)]
        x, y, cur = 1, 0, a[1]
        for t in range(24):  # rho and pi
            x, y = y, (2 * x + 3 * y) % 5
            cur, a[x + 5 * y] = a[x + 5 * y], _rol(cur, ((t + 1) * (t + 2) // 2) % 64)
        a = [a[i] ^ (~a[(i + 1) % 5 + i - i % 5] & a[(i + 2) % 5 + i - i % 5]) for i in range(25)]
        a[0] ^= rc
    return a


def keccak256(data: bytes) -> bytes:
    rate = 136
    padded = bytearray(data) + b"\x01" + bytes(-(len(data) + 1) % rate)
    padded[-1] |= 0x80
    a = [0] * 25
    for off in range(0, len(padded), rate):
        for i in range(rate // 8):
            a[i] ^= int.from_bytes(padded[off + 8 * i : off + 8 * i + 8], "little")
        a = _keccak_f(a)
    return b"".join(v.to_bytes(8, "little") for v in a[:4])


_DOMAIN_TYPE_HASH = keccak256(
    b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
)
_ORDER_TYPE_STR = "Order(" + ",".join(f"{_ORDER_TYPES[f]} {f}" for f in _ORDER_FIELDS) + ")"
_ORDER_TYPE_BYTES = _ORDER_TYPE_STR.encode("utf-8")
_ORDER_TYPE_HASH = keccak256(_ORDER_TYPE_BYTES)
_ORDER_TYPE_SUFFIX = _ORDER_TYPE_BYTES + len(_ORDER_TYPE_BYTES).to_bytes(2, "big")
_TYPED_DATA_SIGN_TYPE_STR = (
    "TypedDataSign("
    + ",".join(f"{t} {n}" for n, t in _TYPED_DATA_SIGN_FIELDS)
    + ")"
    + _ORDER_TYPE_STR
)
_TYPED_DATA_SIGN_TYPE_HASH = keccak256(_TYPED_DATA_SIGN_TYPE_STR.encode("utf-8"))
_DOMAIN_NAME_HASH = keccak256(_DOMAIN["name"].encode("utf-8"))
_DOMAIN_VERSION_HASH = keccak256(_DOMAIN["version"].encode("utf-8"))
_DEPOSIT_WALLET_NAME_HASH = keccak256(_DEPOSIT_WALLET_DOMAIN_NAME.encode("utf-8"))
_DEPOSIT_WALLET_VERSION_HASH = keccak256(_DEPOSIT_WALLET_DOMAIN_VERSION.encode("utf-8"))


def _u256(value: int) -> bytes:
    return value.to_bytes(32, "big")


def _addr_word(raw_addr: bytes) -> bytes:
    return bytes(12) + raw_addr


def _exchange_domain_hash(chain_id: int, contract_bytes: bytes) -> bytes:
    return keccak256(
        _DOMAIN_TYPE_HASH
        + _DOMAIN_NAME_HASH
        + _DOMAIN_VERSION_HASH
        + _u256(chain_id)
        + _addr_word(contract_bytes)
    )


def _order_struct_hash(rec: PackedRecordInput) -> bytes:
    return keccak256(
        _ORDER_TYPE_HASH
        + _u256(rec["salt"])
        + _addr_word(rec["maker"])
        + _addr_word(rec["signer"])
        + _u256(rec["tokenId"])
        + _u256(rec["makerAmount"])
        + _u256(rec["takerAmount"])
        + _u256(rec["side"])
        + _u256(rec["signatureType"])
        + _u256(rec["timestampMs"])
        + rec["metadata"]
        + rec["builder"]
    )


def _deposit_wallet_inner_digest_bytes(
    rec: PackedRecordInput, chain_id: int, contract_bytes: bytes
) -> bytes:
    domain_hash = _exchange_domain_hash(chain_id, contract_bytes)
    order_hash = _order_struct_hash(rec)
    tds_struct_hash = keccak256(
        _TYPED_DATA_SIGN_TYPE_HASH
        + order_hash
        + _DEPOSIT_WALLET_NAME_HASH
        + _DEPOSIT_WALLET_VERSION_HASH
        + _u256(chain_id)
        + _addr_word(rec["maker"])
        + bytes(32)
    )
    return keccak256(b"\x19\x01" + domain_hash + tds_struct_hash)


def _deposit_wallet_suffix_bytes(
    rec: PackedRecordInput, chain_id: int, contract_bytes: bytes
) -> bytes:
    domain_hash = _exchange_domain_hash(chain_id, contract_bytes)
    order_hash = _order_struct_hash(rec)
    return domain_hash + order_hash + _ORDER_TYPE_SUFFIX


def _checksum_ok(addr: str) -> bool:
    body = addr[2:]
    if body == body.lower() or body == body.upper():
        return True  # single-case addresses carry no checksum
    h = keccak256(body.lower().encode()).hex()
    return all(c == (c.upper() if int(h[i], 16) >= 8 else c.lower()) for i, c in enumerate(body))


# Strict boundary parsing. Every rejection raises INVALID_INPUT naming the field, never its value.
def _bad(field: str) -> NativeSignerError:
    return NativeSignerError("INVALID_INPUT", field=field)


def _uint(v: object, field: str, limit: int, digits: re.Pattern[str] = _DECIMAL) -> int:
    if type(v) is int and 0 <= v <= limit:
        return v
    if type(v) is str and digits.match(v) and int(v) <= limit:
        return int(v)
    raise _bad(field)


def _leg(v: object, field: str) -> int:
    """An order amount. exec-core refuses to sign an empty leg, so both backends must."""
    amount = _uint(v, field, 2**128 - 1)
    if amount == 0:
        raise _bad(field)
    return amount


def _hex(v: object, field: str, shape: re.Pattern[str] = _ADDRESS) -> bytes:
    if not (type(v) is str and shape.match(v) and (shape is _BYTES32 or _checksum_ok(v))):
        raise _bad(field)
    return bytes.fromhex(v[2:])


def _domain_id(domain: object) -> int:
    if not isinstance(domain, Mapping) or set(domain) != set(_DOMAIN_FIELDS):
        raise _bad("domain")
    if any(type(domain[k]) is not str or domain[k] != v for k, v in _DOMAIN.items()):
        raise _bad("domain")
    if type(domain["chainId"]) is not int or domain["chainId"] != 137:
        raise _bad("domain.chainId")
    contract = _hex(domain["verifyingContract"], "domain.verifyingContract")
    domain_id = _EXCHANGES.get("0x" + contract.hex())
    if domain_id is None:
        raise _bad("domain.verifyingContract")
    return domain_id


def _snapshot(value: object, field: str) -> dict[str, Any]:
    """One plain-dict copy, so later reads cannot see a mid-call mutation (Codex Round 1 P1)."""
    if not isinstance(value, Mapping):
        raise _bad(field)
    return dict(value)


def polymarket_order_to_packed_record_input(
    order: Mapping[str, Any], domain: Mapping[str, Any], lane_id: int = 0
) -> PackedRecordInput:
    """Validates a CLOB V2 order and domain; V1 and unknown fields fail closed."""
    order, domain = _snapshot(order, "order"), _snapshot(domain, "domain")
    if not set(_ORDER_FIELDS) <= set(order):
        raise _bad("order")
    if set(order) - set(_ORDER_FIELDS) - set(_WIRE_ONLY):
        raise _bad("order")  # V1 nonce, feeRateBps, taker, or any unknown field
    if type(lane_id) is not int or not 0 <= lane_id <= 255:
        raise _bad("lane_id")
    rec: PackedRecordInput = {"laneId": lane_id, "domainId": _domain_id(domain)}
    rec["side"] = _uint(order["side"], "side", 1, _DIGIT)
    rec["signatureType"] = _uint(order["signatureType"], "signatureType", 3, _DIGIT)
    rec["salt"] = _uint(order["salt"], "salt", MAX_SAFE)
    rec["timestampMs"] = _uint(order["timestamp"], "timestamp", MAX_SAFE)
    rec["maker"], rec["signer"] = _hex(order["maker"], "maker"), _hex(order["signer"], "signer")
    rec["tokenId"] = _uint(order["tokenId"], "tokenId", 2**256 - 1)
    rec["makerAmount"] = _leg(order["makerAmount"], "makerAmount")
    rec["takerAmount"] = _leg(order["takerAmount"], "takerAmount")
    rec["metadata"] = _hex(order["metadata"], "metadata", _BYTES32)
    rec["builder"] = _hex(order["builder"], "builder", _BYTES32)
    if not any(rec["maker"]):  # exec-core refuses the zero funding wallet
        raise _bad("maker")
    same, sig_type = rec["maker"] == rec["signer"], rec["signatureType"]
    if (sig_type in (0, 3) and not same) or (sig_type in (1, 2) and same):
        raise _bad("signer")  # EOA and Deposit Wallet use maker == signer; Proxy and Safe differ
    return rec


def _validated_deposit_wallet_inputs(
    order: Mapping[str, Any], domain: Mapping[str, Any]
) -> tuple[PackedRecordInput, int, bytes]:
    order_snap, domain_snap = _snapshot(order, "order"), _snapshot(domain, "domain")
    rec = polymarket_order_to_packed_record_input(order_snap, domain_snap)
    if rec["signatureType"] != 3:
        raise _bad("signatureType")
    contract = _hex(domain_snap["verifyingContract"], "domain.verifyingContract")
    return rec, domain_snap["chainId"], contract


def polymarket_deposit_wallet_inner_digest(
    order: Mapping[str, Any], domain: Mapping[str, Any]
) -> bytes:
    """EIP-712 ERC-7739 TypedDataSign digest signed by the Deposit Wallet's EOA owner."""
    rec, chain_id, contract = _validated_deposit_wallet_inputs(order, domain)
    return _deposit_wallet_inner_digest_bytes(rec, chain_id, contract)


def polymarket_deposit_wallet_signature_suffix(
    order: Mapping[str, Any], domain: Mapping[str, Any]
) -> str:
    """0x-prefixed ERC-7739 suffix appended after the 65-byte EOA inner signature."""
    rec, chain_id, contract = _validated_deposit_wallet_inputs(order, domain)
    return "0x" + _deposit_wallet_suffix_bytes(rec, chain_id, contract).hex()


def encode_packed_order_record(rec: PackedRecordInput) -> bytes:
    """Packs a validated record into the 192-byte little-endian ABI v1 layout."""
    head = bytes([1, 0, rec["laneId"], rec["side"], rec["signatureType"], rec["domainId"], 0, 0])
    nums = rec["salt"].to_bytes(8, "little") + rec["timestampMs"].to_bytes(8, "little")
    amounts = rec["makerAmount"].to_bytes(16, "little") + rec["takerAmount"].to_bytes(16, "little")
    token = rec["tokenId"].to_bytes(32, "little")
    parts = (head, nums, rec["maker"], rec["signer"], token, amounts, rec["metadata"], rec["builder"])
    return b"".join(parts)


def parse_rust_signer_mode(value: object) -> SignerMode:
    if value is None or value == "":
        return "off"
    if type(value) is str and value in _MODES:
        return value  # type: ignore[return-value]
    raise NativeSignerError("INVALID_SIGNER_MODE", field=MODE_ENV)


def _import_native() -> Any:
    return importlib.import_module("predictefy_exec_core._native")


_NATIVE: list[Any] = []  # the one checked module, once loaded


def load_native_signer_module() -> Any:
    """The checked native module, or None when it is missing or its ABI does not match."""
    if _NATIVE:
        return _NATIVE[0]
    try:
        mod = _import_native()
    except (ImportError, OSError):
        return None
    abi, length = getattr(mod, "ABI_VERSION", None), getattr(mod, "RECORD_LEN", None)
    ok = type(abi) is int and abi == ABI_VERSION and type(length) is int and length == RECORD_LEN
    if not (ok and callable(getattr(mod, "sign_order", None))):
        return None
    _NATIVE.append(mod)
    return mod


def _wipe(buf: bytearray) -> None:
    buf[:] = bytes(len(buf))


def _copy_key(secret_key: object, mode: str) -> bytearray:
    """Copies a 32-byte 1-D C-contiguous 'B' buffer holding a valid secp256k1 scalar."""
    key, ok = bytearray(KEY_LEN), False
    if isinstance(secret_key, (bytes, bytearray, memoryview)):
        try:
            with memoryview(secret_key) as view:
                ok = view.format == "B" and view.ndim == 1 and view.c_contiguous
                ok = ok and view.nbytes == KEY_LEN
                if ok:
                    key[:] = view
        except ValueError:  # a released memoryview
            ok = False
    if ok and any(key) and key < _SECP256K1_N:
        return key
    _wipe(key)
    raise NativeSignerError("INVALID_KEY", field="secret_key", mode=mode)


def _guarded(code: str, mode: str, fn: Callable[..., Any], *args: Any) -> Any:
    """Calls fn; any exception becomes a static NativeSignerError raised outside the handler."""
    try:
        return fn(*args)
    except Exception:  # noqa: BLE001, S110 - any callback error must be dropped
        pass  # the original exception may hold key bytes; it is dropped with the except block
    raise NativeSignerError(code, mode=mode, backend="python")


def _eth_account() -> Any:
    try:
        return importlib.import_module("eth_account").Account
    except ImportError:
        return None  # optional: never a runtime dependency of this SDK


def _derive_address(key: bytearray) -> str | None:
    """Public address of key via eth_account, or None when eth_account is not installed."""
    account = _eth_account()
    return None if account is None else str(account.from_key(bytes(key)).address)


def _eth_account_signer(
    message: dict[str, Any], domain: dict[str, Any], key: bytearray
) -> tuple[str, str]:
    types = {"Order": [{"name": f, "type": _ORDER_TYPES[f]} for f in _ORDER_FIELDS]}
    # eth_account takes immutable bytes, so this one copy of the key cannot be wiped.
    signed = _eth_account().sign_typed_data(bytes(key), domain, types, message)
    digest = getattr(signed, "message_hash", None) or signed.messageHash
    return "0x" + bytes(digest).hex(), "0x" + bytes(signed.signature).hex()


def _deposit_wallet_typed_data_message(
    message: dict[str, Any], domain: dict[str, Any]
) -> dict[str, Any]:
    return {
        "contents": dict(message),
        "name": _DEPOSIT_WALLET_DOMAIN_NAME,
        "version": _DEPOSIT_WALLET_DOMAIN_VERSION,
        "chainId": domain["chainId"],
        "verifyingContract": message["maker"],
        "salt": _ZERO_BYTES32,
    }


def _eth_account_deposit_wallet_signer(
    message: dict[str, Any], domain: dict[str, Any], key: bytearray
) -> tuple[str, str]:
    types = {
        "TypedDataSign": [{"name": n, "type": t} for n, t in _TYPED_DATA_SIGN_FIELDS],
        "Order": [{"name": f, "type": _ORDER_TYPES[f]} for f in _ORDER_FIELDS],
    }
    # eth_account takes immutable bytes, so this one copy of the key cannot be wiped.
    signed = _eth_account().sign_typed_data(bytes(key), domain, types, message)
    digest = getattr(signed, "message_hash", None) or signed.messageHash
    return "0x" + bytes(digest).hex(), "0x" + bytes(signed.signature).hex()


def _message(order: Mapping[str, Any], rec: PackedRecordInput) -> dict[str, Any]:
    msg = {f: rec[f] for f in ("salt", "tokenId", "makerAmount", "takerAmount", "side")}
    msg["signatureType"] = rec["signatureType"]
    msg.update({f: order[f] for f in ("maker", "signer", "metadata", "builder")})
    return dict(msg, timestamp=rec["timestampMs"])


def _python_sign_deposit_wallet(
    message: dict[str, Any], domain: dict[str, Any], rec: PackedRecordInput,
    key: bytearray, python_signer: PythonSigner | None, mode: str,
    owner_bytes: bytes | None,
) -> tuple[str, str]:  # fmt: skip
    if python_signer is None and _eth_account() is None:
        raise NativeSignerError("PYTHON_SIGNER_UNAVAILABLE", mode=mode, backend="python")
    address = _guarded("SIGNER_IDENTITY_UNVERIFIABLE", mode, _derive_address, key)
    if address is None or not (type(address) is str and _ADDRESS.match(address)):
        raise NativeSignerError("SIGNER_IDENTITY_UNVERIFIABLE", mode=mode, backend="python")
    addr_bytes = bytes.fromhex(address[2:])
    if addr_bytes == rec["maker"]:
        raise NativeSignerError("SIGNER_MISMATCH", field="signer", mode=mode)
    if owner_bytes is not None and addr_bytes != owner_bytes:
        raise NativeSignerError("SIGNER_MISMATCH", field="owner", mode=mode)
    contract = bytes.fromhex(domain["verifyingContract"][2:])
    expected_digest = "0x" + _deposit_wallet_inner_digest_bytes(rec, domain["chainId"], contract).hex()
    suffix_hex = _deposit_wallet_suffix_bytes(rec, domain["chainId"], contract).hex()
    typed_msg = _deposit_wallet_typed_data_message(message, domain)
    signer = python_signer or _eth_account_deposit_wallet_signer
    out = _guarded("PYTHON_SIGNER_FAILED", mode, signer, typed_msg, dict(domain), key)
    ok = isinstance(out, tuple) and len(out) == 2 and all(type(v) is str for v in out)
    if not (ok and _HEX_OUT[0].match(out[0]) and _HEX_OUT[1].match(out[1]) and out[0] == expected_digest):
        raise NativeSignerError("PYTHON_SIGNER_FAILED", mode=mode, backend="python")
    return out[0], out[1] + suffix_hex


def _python_sign(
    message: dict[str, Any], domain: dict[str, Any], key: bytearray,
    python_signer: PythonSigner | None, mode: str, verify_signer: bool,
) -> tuple[str, str]:  # fmt: skip
    if python_signer is None and _eth_account() is None:
        raise NativeSignerError("PYTHON_SIGNER_UNAVAILABLE", mode=mode, backend="python")
    if verify_signer:  # an injected callback cannot vouch for its own key (Codex P1 audit)
        address = _guarded("SIGNER_IDENTITY_UNVERIFIABLE", mode, _derive_address, key)
        if address is None:
            raise NativeSignerError("SIGNER_IDENTITY_UNVERIFIABLE", mode=mode, backend="python")
        if address.lower() != message["signer"].lower():
            raise NativeSignerError("SIGNER_MISMATCH", field="signer", mode=mode)
    signer = python_signer or _eth_account_signer
    out = _guarded("PYTHON_SIGNER_FAILED", mode, signer, dict(message), dict(domain), key)
    ok = isinstance(out, tuple) and len(out) == 2 and all(type(v) is str for v in out)
    if not (ok and _HEX_OUT[0].match(out[0]) and _HEX_OUT[1].match(out[1])):
        raise NativeSignerError("PYTHON_SIGNER_FAILED", mode=mode, backend="python")
    return out[0], out[1]


def _native_sign(
    native: Any, record: bytes, key: bytearray, metrics: NativeSignerMetrics, mode: str
) -> tuple[str, str]:
    """Signs on fresh disjoint buffers. Every failure wipes them and raises (no fallback)."""
    rec, out = bytearray(record), bytearray(OUT_LEN)
    status: object = None
    result: tuple[str, str] | None = None
    try:
        status = native.sign_order(rec, key, out)
        if type(status) is int and status == 0:
            result = "0x" + out[:32].hex(), "0x" + out[32:].hex()
    except Exception:  # noqa: BLE001 - every native exception fails closed
        status = None  # TypeError, ValueError or anything else fails closed below
    finally:
        _wipe(out)
        _wipe(rec)
    if result is not None:
        return result
    metrics.native_error += 1
    if type(status) is not int:  # an exception, None, bool or any other non-int return
        raise NativeSignerError("NATIVE_SIGN_FAILED", mode=mode, backend="native")
    code = _STATUS_CODES.get(status, "NATIVE_SIGN_FAILED")
    raise NativeSignerError(code, record_error_code=status, mode=mode, backend="native")


def _mode(mode: str | None) -> SignerMode:
    return parse_rust_signer_mode(os.environ.get(MODE_ENV) if mode is None else mode)


def sign_packed_order(
    record: bytes, secret_key: Any, *, mode: str | None = None,
    metrics: NativeSignerMetrics | None = None,
) -> SignedOrderResult:  # fmt: skip
    """Signs a packed 192-byte record natively. Raw records have no Python fallback."""
    m = _mode(mode)
    if not isinstance(record, (bytes, bytearray)) or len(record) != RECORD_LEN:
        raise _bad("record")
    if record[4] == 3:
        raise NativeSignerError("UNSUPPORTED_SIGNATURE_TYPE", field="signatureType", mode=m)
    if m == "off":
        raise NativeSignerError("NATIVE_DISABLED", field=MODE_ENV, mode=m)
    native = load_native_signer_module()
    if native is None:
        raise NativeSignerError("NATIVE_UNAVAILABLE", mode=m, backend="native")
    key = _copy_key(secret_key, m)
    try:
        digest, signature = _native_sign(native, bytes(record), key, metrics or METRICS, m)
    finally:
        _wipe(key)
    return SignedOrderResult(digest, signature, "native", m)


def sign_polymarket_order(
    order: Mapping[str, Any], domain: Mapping[str, Any], secret_key: Any, *,
    lane_id: int = 0, mode: str | None = None, python_signer: PythonSigner | None = None,
    require_native: bool = False, metrics: NativeSignerMetrics | None = None,
    on_shadow_event: Callable[[dict[str, Any]], None] | None = None,
    owner: str | None = None,
) -> SignedOrderResult:  # fmt: skip
    """Signs a Polymarket CLOB V2 order: lowercase 0x digest and signature.

    Signature types 0, 1, and 2 return the Order EIP-712 digest and a 65-byte r || s || v
    signature. Signature type 3 (Deposit Wallet / POLY_1271) always signs in Python using the
    ERC-7739 TypedDataSign wrap and appends the 252-byte suffix (317 bytes total); ``require_native``
    refuses type 3 because the native extension only supports types 0..2.
    """
    m, stats = _mode(mode), metrics or METRICS
    if require_native and m == "off":  # off never loads native, so it cannot honor the demand
        raise NativeSignerError("NATIVE_DISABLED", field=MODE_ENV, mode=m)
    # Validation, packing, the identity check and both signers all read these snapshots only.
    order, domain = _snapshot(order, "order"), _snapshot(domain, "domain")
    rec = polymarket_order_to_packed_record_input(order, domain, lane_id)
    owner_bytes: bytes | None = None
    if owner is not None:
        owner_bytes = _hex(owner, "owner")
        if not any(owner_bytes):
            raise _bad("owner")
        if rec["signatureType"] == 3 and owner_bytes == rec["maker"]:
            raise _bad("owner")
        if rec["signatureType"] != 3 and owner_bytes != rec["signer"]:
            raise _bad("owner")
    message, domain_msg = _message(order, rec), {f: domain[f] for f in _DOMAIN_FIELDS}
    key = _copy_key(secret_key, m)
    try:
        if rec["signatureType"] == 3:
            if require_native:
                raise NativeSignerError("NATIVE_UNAVAILABLE", mode=m, backend="native")
            d, s = _python_sign_deposit_wallet(
                message, domain_msg, rec, key, python_signer, m, owner_bytes
            )
            return SignedOrderResult(d, s, "python", m)
        if m == "off":
            d, s = _python_sign(message, domain_msg, key, python_signer, m, True)
            return SignedOrderResult(d, s, "python", m)
        native = load_native_signer_module()
        if native is None:  # pre-signing unavailability is the only fallback trigger
            if require_native:
                raise NativeSignerError("NATIVE_UNAVAILABLE", mode=m, backend="native")
            if m == "shadow":
                stats.native_unavailable += 1
            else:
                stats.fallback += 1
            _LOG.warning("predictefy native signer unavailable; Python signer used (mode=%s)", m)
            d, s = _python_sign(message, domain_msg, key, python_signer, m, True)
            return SignedOrderResult(d, s, "python_fallback", m)
        nd, ns = _native_sign(native, encode_packed_order_record(rec), key, stats, m)
        if m == "active":
            return SignedOrderResult(nd, ns, "native", m)
        # Shadow: native signing succeeded, so Rust already proved the key matches order.signer.
        d, s = _python_sign(message, domain_msg, key, python_signer, m, False)
        if nd == d and ns == s:
            stats.matched += 1
            return SignedOrderResult(d, s, "python", m, shadow_matched=True)
        stats.mismatched += 1
        event = {"event": "shadow_mismatch", "digest_match": nd == d, "signature_match": ns == s}
        _LOG.warning("predictefy native signer shadow mismatch: %s", event)
        if on_shadow_event is not None:
            try:  # a failing reporter must not discard the completed Python signature
                on_shadow_event(event)
            except Exception:  # noqa: BLE001, S110 - reporting is best effort
                pass  # dropped with the except block, so nothing chains onto the result
        return SignedOrderResult(d, s, "python", m, shadow_matched=False)
    finally:
        _wipe(key)


# Kalshi request signing. RSA keys use RSA-PSS SHA-256 (mirrors crates/exec-core-py
# sign_kalshi_request); Ed25519 keys sign the message itself and always use Python, because the
# native module loads RSA keys only.
def _validate_kalshi_params(key_id: object, timestamp_ms: object, method: object, path: object) -> str:
    if (
        type(key_id) is not str
        or not (1 <= len(key_id) <= _KALSHI_MAX_KEY_ID_LEN)
        or not _KALSHI_KEY_ID_RE.match(key_id)
    ):
        raise _bad("key_id")
    if type(timestamp_ms) is not int or not (1 <= timestamp_ms <= MAX_SAFE):
        raise _bad("timestamp_ms")
    if type(method) is not str or not _KALSHI_METHOD_RE.match(method):
        raise _bad("method")
    if type(path) is not str or not _KALSHI_PATH_RE.match(path):
        raise _bad("path")
    if ".." in path.split("?", 1)[0].split("/"):
        raise _bad("path")
    return str(timestamp_ms)


def _copy_kalshi_pem(pem: object, mode: str) -> bytearray:
    """Copies UTF-8 PEM (str, bytes, bytearray, or 1-D C-contiguous memoryview) into a bytearray."""
    buf: bytearray | None = None
    ok = False
    if type(pem) is str:
        if 1 <= len(pem) <= _KALSHI_MAX_PEM_BYTES:
            try:
                encoded = pem.encode("utf-8", errors="strict")
                if 1 <= len(encoded) <= _KALSHI_MAX_PEM_BYTES:
                    buf = bytearray(encoded)
                    ok = True
            except UnicodeEncodeError:
                ok = False
    elif isinstance(pem, (bytes, bytearray, memoryview)):
        try:
            with memoryview(pem) as view:
                if (
                    view.format == "B"
                    and view.ndim == 1
                    and view.c_contiguous
                    and 1 <= view.nbytes <= _KALSHI_MAX_PEM_BYTES
                ):
                    buf = bytearray(view.nbytes)
                    buf[:] = view
                    ok = True
        except (ValueError, TypeError):
            ok = False
    if ok and buf is not None and b"\x00" not in buf:
        utf8_ok = False
        try:
            buf.decode("utf-8", errors="strict")
            utf8_ok = True
        except UnicodeDecodeError:
            utf8_ok = False
        if utf8_ok:
            return buf
    if buf is not None:
        _wipe(buf)
    raise NativeSignerError("INVALID_INPUT", field="pem", mode=mode)


def _load_kalshi_native_module() -> Any:
    """Checked native module exposing sign_kalshi_request with matching ABI, or None."""
    mod = _NATIVE[0] if _NATIVE else None
    if mod is None:
        try:
            mod = _import_native()
        except (ImportError, OSError):
            return None
    abi = getattr(mod, "ABI_VERSION", None)
    if type(abi) is int and abi == ABI_VERSION and callable(getattr(mod, "sign_kalshi_request", None)):
        return mod
    return None


def _decode_standard_b64(value: object) -> bytes | None:
    if type(value) is not str or not value or not _STANDARD_B64_RE.match(value):
        return None
    try:
        raw = base64.b64decode(value, validate=True)
    except ValueError:
        return None
    if not raw or base64.b64encode(raw).decode("ascii") != value:
        return None
    return raw


def _validate_kalshi_headers(
    raw: object, expected_key_id: str, expected_timestamp: str, ed25519: bool = False
) -> tuple[dict[str, str], bytes] | None:
    if not isinstance(raw, Mapping) or set(raw.keys()) != set(_KALSHI_HEADER_NAMES):
        return None
    access_key = raw[KALSHI_ACCESS_KEY_HEADER]
    timestamp = raw[KALSHI_ACCESS_TIMESTAMP_HEADER]
    signature = raw[KALSHI_ACCESS_SIGNATURE_HEADER]
    if type(access_key) is not str or type(timestamp) is not str or type(signature) is not str:
        return None
    if access_key != expected_key_id or timestamp != expected_timestamp:
        return None
    sig_bytes = _decode_standard_b64(signature)
    if sig_bytes is None:
        return None
    if ed25519:
        if len(sig_bytes) != _KALSHI_ED25519_SIG_BYTES:
            return None
    elif not (_KALSHI_MIN_SIG_BYTES <= len(sig_bytes) <= _KALSHI_MAX_SIG_BYTES):
        return None
    return (
        {
            KALSHI_ACCESS_KEY_HEADER: access_key,
            KALSHI_ACCESS_TIMESTAMP_HEADER: timestamp,
            KALSHI_ACCESS_SIGNATURE_HEADER: signature,
        },
        sig_bytes,
    )


def _kalshi_message(timestamp_str: str, method: str, path: str) -> bytes:
    return f"{timestamp_str}{method}{path.split('?', 1)[0]}".encode("ascii")


def _kalshi_crypto() -> Any:
    """Optional cryptography primitives, or None when cryptography is not installed."""
    try:
        hashes = importlib.import_module("cryptography.hazmat.primitives.hashes")
        padding = importlib.import_module("cryptography.hazmat.primitives.asymmetric.padding")
        rsa = importlib.import_module("cryptography.hazmat.primitives.asymmetric.rsa")
        ser = importlib.import_module("cryptography.hazmat.primitives.serialization")
        ed = importlib.import_module("cryptography.hazmat.primitives.asymmetric.ed25519")
    except ImportError:
        return None
    return hashes, padding, rsa, ser, ed


def _normalized_kalshi_pem(pem_buf: bytearray) -> bytes:
    raw = bytes(pem_buf)
    if b"\\n" in raw and b"\n" not in raw:
        raw = raw.replace(b"\\n", b"\n")
    return raw


def _der_contents(der: bytes, start: int, end: int, tag: int) -> tuple[int, int]:
    """Bounds of the contents of the DER element at ``start``, which must fit before ``end``."""
    if end - start < 2 or der[start] != tag:
        raise ValueError("unexpected DER element")
    size, body = der[start + 1], start + 2
    if size >= 0x80:  # Long form: the low bits count the length bytes that follow.
        count = size & 0x7F
        if not 1 <= count <= 4 or end - body < count:
            raise ValueError("unsupported DER length")
        size = int.from_bytes(der[body : body + count], "big")
        if size < 0x80 or size >> (8 * (count - 1)) == 0:
            raise ValueError("non-canonical DER length")
        body += count
    if size > end - body:
        raise ValueError("truncated DER element")
    return body, body + size


def _is_ed25519_pem(pem_buf: bytearray) -> bool:
    """Read the PKCS#8 algorithm id. Works without cryptography, so routing never depends on it."""
    match = _PKCS8_PEM_RE.search(_normalized_kalshi_pem(pem_buf))
    if match is None:
        return False
    try:
        der = base64.b64decode(b"".join(match[1].split()), validate=True)
        # PKCS#8 is SEQUENCE { INTEGER version, SEQUENCE { OID algorithm, ... }, key, ... }.
        start, end = _der_contents(der, 0, len(der), 0x30)
        _, version_end = _der_contents(der, start, end, 0x02)
        start, end = _der_contents(der, version_end, end, 0x30)
        start, end = _der_contents(der, start, end, 0x06)
    except ValueError:
        return False
    return der[start:end] == _ED25519_OID


def _load_kalshi_private_key(crypto: Any, pem_buf: bytearray) -> Any:
    """Load an Ed25519 key or a 2048 to 4096 bit RSA key. Every other key type is refused."""
    _hashes, _padding, rsa, ser, ed = crypto
    key = ser.load_pem_private_key(_normalized_kalshi_pem(pem_buf), password=None)
    if isinstance(key, ed.Ed25519PrivateKey):
        return key
    if (
        not isinstance(key, rsa.RSAPrivateKey)
        or not (_KALSHI_MIN_RSA_BITS <= key.key_size <= _KALSHI_MAX_RSA_BITS)
    ):
        raise ValueError("unsupported key")
    return key


def _sign_kalshi_message(crypto: Any, private_key: Any, message: bytes) -> bytes:
    hashes, padding, _rsa, _ser, ed = crypto
    if isinstance(private_key, ed.Ed25519PrivateKey):
        return bytes(private_key.sign(message))
    pss = padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=hashes.SHA256.digest_size)
    return bytes(private_key.sign(message, pss, hashes.SHA256()))


def _cryptography_kalshi_sign(
    crypto: Any, pem_buf: bytearray, key_id: str, timestamp_ms: int, method: str, path: str
) -> dict[str, str]:
    private_key = _load_kalshi_private_key(crypto, pem_buf)
    timestamp_str = str(timestamp_ms)
    sig = _sign_kalshi_message(crypto, private_key, _kalshi_message(timestamp_str, method, path))
    return {
        KALSHI_ACCESS_KEY_HEADER: key_id,
        KALSHI_ACCESS_TIMESTAMP_HEADER: timestamp_str,
        KALSHI_ACCESS_SIGNATURE_HEADER: base64.b64encode(sig).decode("ascii"),
    }


def _verify_kalshi_rsa_pss(
    crypto: Any, pem_buf: bytearray, message: bytes, signature_bytes: bytes
) -> bool:
    hashes, padding, _rsa, _ser, _ed = crypto
    try:
        private_key = _load_kalshi_private_key(crypto, pem_buf)
        private_key.public_key().verify(
            signature_bytes,
            message,
            padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=hashes.SHA256.digest_size),
            hashes.SHA256(),
        )
        return True
    except Exception:  # noqa: BLE001 - any verification failure counts as a mismatch
        return False


def _python_sign_kalshi(
    pem_buf: bytearray, key_id: str, timestamp_ms: int, method: str, path: str,
    timestamp_str: str, python_signer: KalshiPythonSigner | None, crypto: Any, mode: str,
) -> tuple[dict[str, str], bytes]:  # fmt: skip
    if python_signer is None and crypto is None:
        raise NativeSignerError("PYTHON_SIGNER_UNAVAILABLE", mode=mode, backend="python")
    pem_call = bytearray(pem_buf)
    try:
        if python_signer is not None:
            raw = _guarded(
                "PYTHON_SIGNER_FAILED", mode, python_signer, pem_call, key_id, timestamp_ms, method, path
            )
        else:
            raw = _guarded(
                "PYTHON_SIGNER_FAILED", mode, _cryptography_kalshi_sign, crypto,
                pem_call, key_id, timestamp_ms, method, path,
            )  # fmt: skip
    finally:
        _wipe(pem_call)
    validated = _validate_kalshi_headers(raw, key_id, timestamp_str, _is_ed25519_pem(pem_buf))
    if validated is None:
        raise NativeSignerError("PYTHON_SIGNER_FAILED", mode=mode, backend="python")
    return validated


def _native_sign_kalshi(
    native: Any, pem_buf: bytearray, key_id: str, timestamp_ms: int, method: str, path: str,
    timestamp_str: str, metrics: NativeSignerMetrics, mode: str,
) -> tuple[dict[str, str], bytes]:  # fmt: skip
    """Calls native sign_kalshi_request on a fresh PEM copy; any failure fails closed."""
    pem_copy = bytearray(pem_buf)
    raw: object = None
    failed = False
    try:
        raw = native.sign_kalshi_request(pem_copy, key_id, timestamp_ms, method, path)
    except Exception:  # noqa: BLE001 - every native exception fails closed
        failed = True
    finally:
        _wipe(pem_copy)
    if failed:
        metrics.native_error += 1
        raise NativeSignerError("NATIVE_SIGN_FAILED", mode=mode, backend="native")
    validated = _validate_kalshi_headers(raw, key_id, timestamp_str)
    if validated is None:
        metrics.native_error += 1
        raise NativeSignerError("NATIVE_SIGN_FAILED", mode=mode, backend="native")
    return validated


def sign_kalshi_request(
    pem: Any, key_id: str, timestamp_ms: int, method: str, path: str, *,
    mode: str | None = None, python_signer: KalshiPythonSigner | None = None,
    require_native: bool = False, metrics: NativeSignerMetrics | None = None,
    on_shadow_event: Callable[[dict[str, Any]], None] | None = None,
) -> SignedKalshiHeadersResult:  # fmt: skip
    """Signs a Kalshi REST request and returns the KALSHI-ACCESS-* headers.

    RSA keys use RSA-PSS SHA-256. Ed25519 keys sign the message itself, always in Python: the native
    module loads RSA keys only, so ``require_native`` refuses an Ed25519 key.
    """
    m, stats = _mode(mode), metrics or METRICS
    if require_native and m == "off":
        raise NativeSignerError("NATIVE_DISABLED", field=MODE_ENV, mode=m)
    timestamp_str = _validate_kalshi_params(key_id, timestamp_ms, method, path)
    pem_buf = _copy_kalshi_pem(pem, m)
    try:
        ed25519 = _is_ed25519_pem(pem_buf)
        if ed25519 and require_native:
            raise NativeSignerError("NATIVE_UNAVAILABLE", mode=m, backend="native")
        if m == "off" or ed25519:
            crypto = _kalshi_crypto() if python_signer is None else None
            headers, _ = _python_sign_kalshi(
                pem_buf, key_id, timestamp_ms, method, path, timestamp_str, python_signer, crypto, m
            )
            return SignedKalshiHeadersResult(headers, "python", m)
        native = _load_kalshi_native_module()
        if native is None:
            if require_native:
                raise NativeSignerError("NATIVE_UNAVAILABLE", mode=m, backend="native")
            if m == "shadow":
                stats.native_unavailable += 1
            else:
                stats.fallback += 1
            _LOG.warning("predictefy native kalshi signer unavailable; Python signer used (mode=%s)", m)
            crypto = _kalshi_crypto() if python_signer is None else None
            headers, _ = _python_sign_kalshi(
                pem_buf, key_id, timestamp_ms, method, path, timestamp_str, python_signer, crypto, m
            )
            return SignedKalshiHeadersResult(headers, "python_fallback", m)
        native_headers, native_sig_bytes = _native_sign_kalshi(
            native, pem_buf, key_id, timestamp_ms, method, path, timestamp_str, stats, m
        )
        if m == "active":
            return SignedKalshiHeadersResult(native_headers, "native", m)
        crypto = _kalshi_crypto()
        py_headers, py_sig_bytes = _python_sign_kalshi(
            pem_buf, key_id, timestamp_ms, method, path, timestamp_str, python_signer, crypto, m
        )
        key_match = native_headers[KALSHI_ACCESS_KEY_HEADER] == py_headers[KALSHI_ACCESS_KEY_HEADER]
        ts_match = (
            native_headers[KALSHI_ACCESS_TIMESTAMP_HEADER]
            == py_headers[KALSHI_ACCESS_TIMESTAMP_HEADER]
        )
        headers_match = key_match and ts_match
        if crypto is None:
            if headers_match:
                _LOG.warning(
                    "predictefy native kalshi signer shadow verification skipped; "
                    "cryptography unavailable"
                )
                return SignedKalshiHeadersResult(py_headers, "python", m, shadow_matched=None)
            native_sig_valid: bool | None = None
            python_sig_valid: bool | None = None
            sig_match: bool | None = None
        else:
            message = _kalshi_message(timestamp_str, method, path)
            native_sig_valid = _verify_kalshi_rsa_pss(crypto, pem_buf, message, native_sig_bytes)
            python_sig_valid = _verify_kalshi_rsa_pss(crypto, pem_buf, message, py_sig_bytes)
            sig_match = native_sig_valid and python_sig_valid
            if headers_match and sig_match:
                stats.matched += 1
                return SignedKalshiHeadersResult(py_headers, "python", m, shadow_matched=True)
        stats.mismatched += 1
        event: dict[str, Any] = {
            "event": "shadow_mismatch",
            "venue": "kalshi",
            "key_match": key_match,
            "timestamp_match": ts_match,
            "headers_match": headers_match,
            "signature_match": sig_match,
            "native_sig_valid": native_sig_valid,
            "python_sig_valid": python_sig_valid,
        }
        _LOG.warning("predictefy native kalshi signer shadow mismatch: %s", event)
        if on_shadow_event is not None:
            try:
                on_shadow_event(event)
            except Exception:  # noqa: BLE001, S110 - reporting is best effort
                pass
        return SignedKalshiHeadersResult(py_headers, "python", m, shadow_matched=False)
    finally:
        _wipe(pem_buf)
