"""Local Pascal Ed25519 binary permit encoders, artifact verification, and signing."""

from __future__ import annotations

import base64
import re
import struct
from collections.abc import Mapping
from decimal import Decimal
from typing import Any

from ._signer_primitives import _ed25519, _raw_key

_UINT_RE = re.compile(r"\A(?:0|[1-9][0-9]*)\Z")
_MICROS_RE = re.compile(r"\A([0-9]+)(?:\.([0-9]{1,6}))?\Z")
_B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
_B58_INDEX = {ch: idx for idx, ch in enumerate(_B58_ALPHABET)}
_UINT64_MAX = (1 << 64) - 1

PASCAL_SERVER_BUILD_VERSION = 1
PASCAL_PERMIT_VERSION = 1
PASCAL_PRODUCTION_DEPLOYMENT_ID = 3
PASCAL_PLACE_COMMAND = 1
PASCAL_CANCEL_COMMAND = 2
PASCAL_PLACE_PERMIT_LENGTH = 232
PASCAL_CANCEL_PERMIT_LENGTH = 96
PASCAL_MAX_RECV_WINDOW_MS = 60_000
PASCAL_OFFCHAIN_FIELDS_DIGEST_HEX = (
    "dcaf53738f1d5f06164660498a75888e7f0c78ed5f1bc17be1dd1cb3ccf53ce3"
)

_PASCAL_AUTH_KEYS = frozenset(("client_ts_ms", "recv_window_ms", "owner", "signer", "signature"))
_PASCAL_REQUIRED_AUTH_KEYS = frozenset(("client_ts_ms", "recv_window_ms", "owner", "signer"))
_PASCAL_REQUEST_FORBIDDEN_AUTH_KEYS = frozenset((
    "client_ts_ms", "recv_window_ms", "clientTsMs", "recvWindowMs", "owner", "signer",
))
_PASCAL_PLACE_REQUEST_KEYS = frozenset((
    "client_order_id", "replace_client_order_id", "symbol", "side", "price",
    "size", "order_type", "tif", "post_only", "reduce_only",
    "allow_missing_replace", "replace_with_open_size", "expires_ts_ms", "auth",
))
_PASCAL_CANCEL_REQUEST_KEYS = frozenset(("client_order_id", "order_id", "auth"))


def _pick_alias(params: Mapping[str, Any], keys: tuple[str, ...], field: str, default: Any = None) -> Any:
    present = [k for k in keys if k in params]
    if len(present) > 1:
        raise ValueError(f"Conflicting Pascal {field} fields")
    return params[present[0]] if present else default


def _b58_encode(raw: bytes) -> str:
    number = int.from_bytes(raw, "big")
    encoded = ""
    while number:
        number, digit = divmod(number, 58)
        encoded = _B58_ALPHABET[digit] + encoded
    return "1" * (len(raw) - len(raw.lstrip(b"\0"))) + encoded


def _b58_decode(text: str, field: str) -> bytes:
    if type(text) is not str or not text:
        raise ValueError(f"{field} must be a nonempty base58 string")
    leading = 0
    while leading < len(text) and text[leading] == "1":
        leading += 1
    number = 0
    for ch in text:
        val = _B58_INDEX.get(ch)
        if val is None:
            raise ValueError(f"{field} contains an invalid base58 character")
        number = number * 58 + val
    body = b"" if number == 0 else number.to_bytes((number.bit_length() + 7) // 8, "big")
    return (b"\x00" * leading) + body


def _ed25519_public_bytes(key: Any) -> bytes:
    if isinstance(key, (bytes, bytearray, str)):
        key = _raw_key(key)
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    except ImportError:
        Ed25519PrivateKey = None
        Encoding = PublicFormat = None

    if Ed25519PrivateKey is not None:
        if isinstance(key, Ed25519PrivateKey):
            return key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        if isinstance(key, bytes):
            return Ed25519PrivateKey.from_private_bytes(key).public_key().public_bytes(
                Encoding.Raw, PublicFormat.Raw
            )

    try:
        from nacl.signing import SigningKey
    except ImportError:
        if Ed25519PrivateKey is None:
            raise ImportError("Install cryptography or PyNaCl for Ed25519 signing") from None
        raise ValueError("Expected an Ed25519 private key") from None
    signer = key if isinstance(key, SigningKey) else SigningKey(_raw_key(key))
    return bytes(signer.verify_key)


def _u64(value: Any, field: str, *, allow_max: bool = False) -> int:
    if type(value) is bool:
        raise ValueError(f"{field} must be an unsigned 64-bit integer")
    if type(value) is int:
        parsed = value
    elif type(value) is str and _UINT_RE.fullmatch(value.strip()):
        parsed = int(value.strip())
    else:
        raise ValueError(f"{field} must be an unsigned 64-bit integer")
    limit = _UINT64_MAX if allow_max else _UINT64_MAX - 1
    if not 0 <= parsed <= limit:
        raise ValueError(f"{field} is out of uint64 range")
    return parsed


def _pascal_price_micros(value: Any) -> int:
    if type(value) is bool:
        raise ValueError("Pascal price must be a decimal with at most 6 places")
    if type(value) is int:
        text = str(value)
    elif type(value) is float:
        text = format(Decimal(str(value)), "f")
    elif type(value) is str:
        text = value.strip()
    else:
        raise ValueError("Pascal price must be a decimal with at most 6 places")
    match = _MICROS_RE.fullmatch(text)
    if match is None:
        raise ValueError("Pascal price must be a decimal with at most 6 places")
    whole = int(match.group(1))
    frac = (match.group(2) or "").ljust(6, "0")
    micros = whole * 1_000_000 + int(frac)
    if micros >= _UINT64_MAX:
        raise ValueError("Pascal priceMicros is out of range")
    return micros


def _pascal_pubkey(value: Any, field: str) -> bytes:
    if type(value) is not str:
        raise ValueError(f"{field} must be a base58 Ed25519 public key")
    decoded = _b58_decode(value, field)
    if len(decoded) != 32:
        raise ValueError(f"{field} must decode to a 32-byte Ed25519 public key")
    return decoded


def _pascal_write_header(buf: bytearray, command: int, params: Mapping[str, Any]) -> None:
    recv_raw = _pick_alias(params, ("recvWindowMs", "recv_window_ms"), "recvWindowMs")
    recv_window = _u64(recv_raw, "recvWindowMs", allow_max=True)
    if not 1 <= recv_window <= PASCAL_MAX_RECV_WINDOW_MS:
        raise ValueError(f"recvWindowMs must be in 1..{PASCAL_MAX_RECV_WINDOW_MS}")
    client_ts = _u64(_pick_alias(params, ("clientTsMs", "client_ts_ms"), "clientTsMs"), "clientTsMs", allow_max=True)
    owner = _pascal_pubkey(params.get("owner"), "owner")
    signer = _pascal_pubkey(params.get("signer"), "signer")
    buf[0] = PASCAL_PERMIT_VERSION
    buf[1] = command
    buf[2] = PASCAL_PRODUCTION_DEPLOYMENT_ID
    struct.pack_into("<IQ", buf, 4, recv_window, client_ts)
    buf[16:48] = owner
    buf[48:80] = signer


def encode_pascal_place_permit(params: Mapping[str, Any]) -> bytes:
    """Encode Pascal's exact 232-byte little-endian PlaceOrderPermit."""
    if not isinstance(params, Mapping):
        raise ValueError("Expected a mapping of Pascal place permit fields")
    buf = bytearray(PASCAL_PLACE_PERMIT_LENGTH)
    _pascal_write_header(buf, PASCAL_PLACE_COMMAND, params)
    size = _u64(params.get("size"), "size")
    present_price = [k for k in ("price", "priceMicros", "price_micros") if k in params]
    if len(present_price) > 1:
        raise ValueError("Conflicting Pascal price fields")
    if present_price and present_price[0] != "price":
        price_micros = _u64(params[present_price[0]], "priceMicros")
    else:
        price_micros = _pascal_price_micros(params.get("price"))
    client_order_id = _u64(_pick_alias(params, ("clientOrderId", "client_order_id"), "clientOrderId"), "clientOrderId")
    replace_raw = _pick_alias(params, ("replaceClientOrderId", "replace_client_order_id"), "replaceClientOrderId")
    replace_id = _UINT64_MAX if replace_raw is None else _u64(replace_raw, "replaceClientOrderId")
    expires_raw = _pick_alias(params, ("expiresAtMs", "expires_ts_ms"), "expiresAtMs")
    expires_at = 0 if expires_raw is None else _u64(expires_raw, "expiresAtMs", allow_max=True)
    struct.pack_into("<QQQQQ", buf, 80, size, price_micros, client_order_id, replace_id, expires_at)

    symbol = params.get("symbol")
    if type(symbol) is not str:
        raise ValueError("symbol must be 1..32 non-NUL UTF-8 bytes")
    symbol_bytes = symbol.encode("utf-8")
    if not 1 <= len(symbol_bytes) <= 32 or b"\x00" in symbol_bytes:
        raise ValueError("symbol must be 1..32 non-NUL UTF-8 bytes")
    buf[152 : 152 + len(symbol_bytes)] = symbol_bytes
    buf[188:220] = bytes.fromhex(PASCAL_OFFCHAIN_FIELDS_DIGEST_HEX)

    side = params.get("side")
    order_type = _pick_alias(params, ("orderType", "order_type"), "orderType", "LIMIT")
    tif = params.get("tif")
    side_map = {"BID": 0, "ASK": 1}
    type_map = {"LIMIT": 0, "MARKET": 1}
    tif_map = {"GTC": 0, "GTT": 1, "IOC": 2}
    if side not in side_map:
        raise ValueError("side must be BID or ASK")
    if order_type not in type_map:
        raise ValueError("orderType must be LIMIT or MARKET")
    if tif not in tif_map:
        raise ValueError("tif must be GTC, GTT, or IOC")

    post_only = _pick_alias(params, ("postOnly", "post_only"), "postOnly", False)
    reduce_only = _pick_alias(params, ("reduceOnly", "reduce_only"), "reduceOnly", False)
    allow_missing = _pick_alias(params, ("allowMissingReplace", "allow_missing_replace"), "allowMissingReplace", False)
    replace_open = _pick_alias(params, ("replaceWithOpenSize", "replace_with_open_size"), "replaceWithOpenSize", False)
    if not all(type(flag) is bool for flag in (post_only, reduce_only, allow_missing, replace_open)):
        raise ValueError("Pascal permit flags must be booleans")
    if allow_missing and replace_open:
        raise ValueError("allowMissingReplace and replaceWithOpenSize are incompatible")
    if (allow_missing or replace_open) and replace_raw is None:
        raise ValueError("replace flags require replaceClientOrderId")
    if (tif == "GTT" and expires_at == 0) or (tif != "GTT" and expires_at != 0):
        raise ValueError("expiresAtMs is required for GTT and forbidden for other TIF values")

    buf[221] = side_map[side]
    buf[222] = type_map[order_type]
    buf[223] = tif_map[tif]
    buf[224] = (
        (1 if post_only else 0)
        | (2 if reduce_only else 0)
        | (4 if allow_missing else 0)
        | (8 if replace_open else 0)
    )
    return bytes(buf)


def encode_pascal_cancel_permit(params: Mapping[str, Any]) -> bytes:
    """Encode Pascal's exact 96-byte little-endian CancelOrderPermit."""
    if not isinstance(params, Mapping):
        raise ValueError("Expected a mapping of Pascal cancel permit fields")
    buf = bytearray(PASCAL_CANCEL_PERMIT_LENGTH)
    _pascal_write_header(buf, PASCAL_CANCEL_COMMAND, params)
    cancel_by = _pick_alias(params, ("cancelBy", "cancel_by"), "cancelBy")
    cancel_id_raw = _pick_alias(params, ("id", "client_order_id", "order_id"), "cancel id")
    if cancel_by is None:
        if "client_order_id" in params:
            cancel_by = "CLIENT_ORDER_ID"
        elif "order_id" in params:
            cancel_by = "EXCHANGE_ORDER_ID"
        else:
            raise ValueError("cancelBy must be CLIENT_ORDER_ID or EXCHANGE_ORDER_ID")
    if cancel_by not in ("CLIENT_ORDER_ID", "EXCHANGE_ORDER_ID"):
        raise ValueError("cancelBy must be CLIENT_ORDER_ID or EXCHANGE_ORDER_ID")
    buf[80] = 0 if cancel_by == "CLIENT_ORDER_ID" else 1
    struct.pack_into("<Q", buf, 88, _u64(cancel_id_raw, "cancel id"))
    return bytes(buf)


def _decode_pascal_artifact_permit(unsigned: Mapping[str, Any]) -> tuple[bytes, str]:
    if unsigned.get("venue") != "pascal":
        raise ValueError("Pascal unsigned artifact must declare venue 'pascal'")
    if unsigned.get("buildVersion") != PASCAL_SERVER_BUILD_VERSION:
        raise ValueError("Pascal unsigned artifact has incompatible buildVersion")
    if unsigned.get("permitVersion") != PASCAL_PERMIT_VERSION:
        raise ValueError("Pascal unsigned artifact has incompatible permitVersion")
    if unsigned.get("deploymentId") != PASCAL_PRODUCTION_DEPLOYMENT_ID:
        raise ValueError("Pascal unsigned artifact has incompatible deploymentId")
    command = unsigned.get("commandType")
    if type(command) is not int or command not in (PASCAL_PLACE_COMMAND, PASCAL_CANCEL_COMMAND):
        raise ValueError("Pascal unsigned artifact commandType must be 1 (place) or 2 (cancel)")
    permit_b64 = unsigned.get("permit")
    if type(permit_b64) is not str or not permit_b64:
        raise ValueError("Pascal unsigned artifact is missing base64 permit")
    try:
        permit_bytes = base64.b64decode(permit_b64.encode("ascii"), validate=True)
    except Exception:
        raise ValueError("Pascal unsigned artifact permit must be canonical base64") from None
    if base64.b64encode(permit_bytes).decode("ascii") != permit_b64:
        raise ValueError("Pascal unsigned artifact permit must be canonical base64")
    expected_len = (
        PASCAL_PLACE_PERMIT_LENGTH if command == PASCAL_PLACE_COMMAND else PASCAL_CANCEL_PERMIT_LENGTH
    )
    if len(permit_bytes) != expected_len:
        raise ValueError(f"Pascal permit length must be {expected_len} bytes")
    message_hex = unsigned.get("message")
    if message_hex is not None:
        if type(message_hex) is not str or message_hex.lower() != permit_bytes.hex():
            raise ValueError("Pascal unsigned artifact message hex does not match permit bytes")
    envelope = unsigned.get("envelope")
    request = unsigned.get("request")
    if not isinstance(envelope, Mapping) or not isinstance(request, Mapping):
        raise ValueError("Pascal unsigned artifact requires envelope and request objects")
    if not set(envelope.keys()) <= _PASCAL_AUTH_KEYS:
        raise ValueError("Pascal envelope may contain only authentication fields")
    if not _PASCAL_REQUIRED_AUTH_KEYS <= set(envelope.keys()):
        raise ValueError("Pascal envelope is missing required authentication fields")
    auth = request.get("auth")
    if not isinstance(auth, Mapping):
        raise ValueError("Pascal unsigned artifact request.auth is required")
    if not set(auth.keys()) <= _PASCAL_AUTH_KEYS:
        raise ValueError("Pascal request.auth may contain only authentication fields")
    if not _PASCAL_REQUIRED_AUTH_KEYS <= set(auth.keys()):
        raise ValueError("Pascal request.auth is missing required authentication fields")
    for key in ("client_ts_ms", "recv_window_ms", "owner", "signer"):
        env_val, auth_val = envelope[key], auth[key]
        if type(env_val) is bool or type(auth_val) is bool or env_val is None or auth_val is None:
            raise ValueError("Pascal request.auth does not match envelope")
        if str(auth_val) != str(env_val):
            raise ValueError("Pascal request.auth does not match envelope")
    if envelope.get("signature") is not None or auth.get("signature") is not None:
        raise ValueError("Pascal unsigned artifact already carries a signature")
    if _PASCAL_REQUEST_FORBIDDEN_AUTH_KEYS & set(request.keys()):
        raise ValueError("Pascal request must place auth fields inside request.auth only")
    allowed_req = _PASCAL_PLACE_REQUEST_KEYS if command == PASCAL_PLACE_COMMAND else _PASCAL_CANCEL_REQUEST_KEYS
    if not set(request.keys()) <= allowed_req:
        raise ValueError("Pascal request contains noncanonical fields")
    permit_input: dict[str, Any] = {
        **{k: v for k, v in request.items() if k != "auth"},
        "client_ts_ms": envelope["client_ts_ms"],
        "recv_window_ms": envelope["recv_window_ms"],
        "owner": envelope["owner"],
        "signer": envelope["signer"],
    }
    expected_bytes = (
        encode_pascal_place_permit(permit_input)
        if command == PASCAL_PLACE_COMMAND
        else encode_pascal_cancel_permit(permit_input)
    )
    if permit_bytes != expected_bytes:
        raise ValueError("Pascal permit bytes do not match envelope and request fields")
    signer = envelope["signer"]
    if type(signer) is not str:
        raise ValueError("Pascal envelope signer must be a string")
    return permit_bytes, signer


def sign_pascal_permit(
    payload_bytes: bytes | Mapping[str, Any] | None = None,
    ed25519_private_key: Any = None,
    *,
    unsigned: bytes | Mapping[str, Any] | None = None,
) -> str:
    """Sign verified Pascal binary permit bytes or an unsigned Pascal artifact with Ed25519.

    Accepts either raw permit bytes (232B place / 96B cancel or exact caller-verified bytes)
    or a Pascal unsigned artifact / permit-input mapping via ``payload_bytes`` (positional or
    keyword, preserving backwards compatibility) or ``unsigned=``, validates the little-endian
    binary layout against the structured fields, verifies signer identity, and returns Pascal's
    Base58-encoded 64-byte Ed25519 signature.
    """
    if payload_bytes is not None and unsigned is not None:
        raise ValueError("Pass either payload_bytes or unsigned, not both")
    target = unsigned if payload_bytes is None else payload_bytes
    if ed25519_private_key is None:
        raise ValueError("ed25519_private_key is required")
    if isinstance(target, bytes):
        if not target:
            raise ValueError("Expected nonempty binary Pascal permit bytes")
        signature = _ed25519(target, ed25519_private_key)
        return _b58_encode(signature)
    if not isinstance(target, Mapping):
        raise ValueError("Expected nonempty binary Pascal permit bytes or Pascal permit mapping")

    if "permit" in target or "venue" in target:
        raw_permit, expected_signer = _decode_pascal_artifact_permit(target)
    else:
        is_cancel = (
            target.get("commandType") == PASCAL_CANCEL_COMMAND
            or "cancelBy" in target
            or "cancel_by" in target
            or ("order_id" in target and "symbol" not in target)
        )
        raw_permit = (
            encode_pascal_cancel_permit(target) if is_cancel else encode_pascal_place_permit(target)
        )
        expected_signer = str(target.get("signer", ""))

    derived_pubkey = _ed25519_public_bytes(ed25519_private_key)
    if _pascal_pubkey(expected_signer, "signer") != derived_pubkey:
        raise ValueError("Pascal permit signer does not match the Ed25519 private key")
    signature = _ed25519(raw_permit, ed25519_private_key)
    return _b58_encode(signature)
