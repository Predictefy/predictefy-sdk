"""Local signing only. Verify order details and the venue domain before signing.

The execution client accepts public headers and signed artifacts. Private keys
belong only here. Optional crypto libraries load on demand.
"""

from __future__ import annotations

import base64
import hashlib
import re
import threading
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from typing import Any

from ._signer_pascal import (
    PASCAL_CANCEL_COMMAND,
    PASCAL_CANCEL_PERMIT_LENGTH,
    PASCAL_MAX_RECV_WINDOW_MS,
    PASCAL_OFFCHAIN_FIELDS_DIGEST_HEX,
    PASCAL_PERMIT_VERSION,
    PASCAL_PLACE_COMMAND,
    PASCAL_PLACE_PERMIT_LENGTH,
    PASCAL_PRODUCTION_DEPLOYMENT_ID,
    PASCAL_SERVER_BUILD_VERSION,
    _b58_decode,
    _b58_encode,
    encode_pascal_cancel_permit,
    encode_pascal_place_permit,
    sign_pascal_permit,
)
from ._signer_primitives import _ed25519, _raw_key, _typed_data
from ._signer_xo_rain import (
    RAIN_ARBITRUM_CHAIN_ID,
    XO_CHAIN_ID,
    XO_EXCHANGE,
    XO_SMART_ACCOUNT_VALIDATOR,
    _XO_ORDER_TYPEHASH,
    _eip712_domain_separator,
    sign_rain_transaction,
    sign_xo_smart_account_order,
    wrap_xo_kernel_signature,
)
from .errors import PredictefyError, sanitize_error_detail

_NOVIG_HEADERS = ("Novig-Key-Id", "Novig-Timestamp", "Novig-Signature")
_KALSHI_HEADERS = ("KALSHI-ACCESS-KEY", "KALSHI-ACCESS-TIMESTAMP", "KALSHI-ACCESS-SIGNATURE")
_UUID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")

_clock_lock = threading.Lock()
_last_ms = 0


def _next_timestamp() -> int:
    # Identical Ed25519 requests in the same millisecond would look like a replay.
    global _last_ms
    with _clock_lock:
        _last_ms = max(time.time_ns() // 1_000_000, _last_ms + 1)
        return _last_ms


def _novig_signature(payload: bytes, key: Any) -> bytes:
    if isinstance(key, str) and key.startswith("-----BEGIN"):
        key = key.encode()
    if isinstance(key, bytes) and len(key) != 32 and key.startswith(b"-----BEGIN"):
        try:
            from cryptography.hazmat.primitives.serialization import load_pem_private_key
        except ImportError:
            raise ImportError("Install cryptography for PEM signing keys") from None
        try:
            key = load_pem_private_key(key, password=None)
        except (ValueError, TypeError):
            raise ValueError("Invalid Novig private key PEM") from None
    if not isinstance(key, (bytes, bytearray, str)):
        try:
            from cryptography.hazmat.primitives import hashes
            from cryptography.hazmat.primitives.asymmetric import ec
        except ImportError:
            return _ed25519(payload, key)
        if isinstance(key, ec.EllipticCurvePrivateKey):
            if not isinstance(key.curve, ec.SECP256R1):
                raise ValueError("Novig ECDSA requires P-256")
            # cryptography returns the DER sequence required by Novig.
            try:
                algorithm = ec.ECDSA(hashes.SHA256(), deterministic_signing=True)
            except TypeError:  # cryptography before 43
                algorithm = ec.ECDSA(hashes.SHA256())
            return key.sign(payload, algorithm)
    return _ed25519(payload, key)


def _body_hash(body: str | bytes | None, expected: str | None) -> str:
    if body is None:
        body = b""
    if isinstance(body, str):
        body = body.encode("utf-8")
    if not isinstance(body, bytes):
        raise ValueError("Sign the exact bodyString or raw bytes, or None for no body")
    digest = hashlib.sha256(body).hexdigest()
    if expected is not None and digest != expected:
        raise ValueError("Novig bodySha256 does not match bodyString")
    return digest


def sign_novig_v3_headers(
    method: str,
    path: str,
    body: str | bytes | None,
    api_key: str,
    private_key_or_secret: Any,
    timestamp_ms: int | None = None,
    *,
    canonical_query: str = "",
    body_sha256: str | None = None,
) -> dict[str, str]:
    """Sign the method, path, bodyString and canonicalQuery from caller_auth_request.

    Pass the public key UUID as api_key. Use an Ed25519 seed (raw or hex),
    Ed25519 or P-256 key object, or unencrypted private key PEM. Supply
    body_sha256 to check the exact bytes. Pass None for a bodyless request.
    """
    if not isinstance(api_key, str) or not _UUID.fullmatch(api_key):
        raise ValueError("Novig api_key must be the public key UUID")
    if not isinstance(method, str) or method.strip().upper() not in ("GET", "POST", "DELETE"):
        raise ValueError("Novig requires GET, POST or DELETE")
    if not isinstance(path, str) or not path.startswith("/") or re.search(r"[\r\n?#]", path):
        raise ValueError("Expected the Novig path without query or fragment")
    if not isinstance(canonical_query, str) or re.search(r"[\r\n]", canonical_query):
        raise ValueError("Expected a single-line Novig canonical query")
    digest = _body_hash(body, body_sha256)
    stamp = _next_timestamp() if timestamp_ms is None else timestamp_ms
    if type(stamp) is not int or not 0 < stamp < 2**53:
        raise ValueError("Novig timestamp_ms must be a positive safe integer")
    message = "\n".join(("NOVIG-V3", str(stamp), method.strip().upper(), path, canonical_query, digest))
    signature = _novig_signature(message.encode("utf-8"), private_key_or_secret)
    return {
        "Novig-Key-Id": api_key,
        "Novig-Timestamp": str(stamp),
        "Novig-Signature": base64.b64encode(signature).decode("ascii"),
    }


@contextmanager
def _caller_auth(
    venue: str,
    purpose: str,
    params: Mapping[str, Any],
    headers: Mapping[str, str] | None,
    request: Mapping[str, Any] | None,
) -> Iterator[tuple[dict[str, Any], dict[str, str]]]:
    """Keep venue authorization separate from platform headers and transit credentials."""
    body = dict(params)
    if headers is None and request is None:
        yield body, {}
        return

    names = {"novig": _NOVIG_HEADERS, "kalshi": _KALSHI_HEADERS}.get(venue)
    if not names or not isinstance(headers, Mapping) or len(headers) != len(names):
        raise ValueError("Supply the complete caller-signed headers for this venue")
    values = {k.lower(): v for k, v in headers.items() if isinstance(k, str)}
    auth = {}
    for name in names:
        value = values.get(name.lower())
        if not isinstance(value, str) or not re.fullmatch(r"[!-~]+", value):
            raise ValueError("Missing or invalid caller-signed header")
        auth[name] = value
    if request is not None:
        if (not isinstance(request, Mapping) or request.get("venue") != venue
                or request.get("purpose") != purpose):
            raise ValueError("caller_auth_request does not match the venue and purpose")

    if venue == "novig":
        allowed = {"executionId", "bodyString"} if purpose == "submit" else set()
        if body.keys() - allowed:
            raise ValueError("Unexpected fields for caller-signed Novig request")
        if purpose == "submit":
            execution_id = body.get("executionId")
            if not isinstance(execution_id, str) or not execution_id.strip():
                raise ValueError("Novig submit requires an executionId")
            if "bodyString" in body and not isinstance(body["bodyString"], str):
                raise ValueError("Novig bodyString must be a string")
        if request is not None:
            raw = request.get("bodyString")
            _body_hash(raw, request.get("bodySha256"))
            if body.get("bodyString", raw) != raw:
                raise ValueError("Submit bodyString differs from caller_auth_request")
            if raw is not None:
                if purpose != "submit" or not isinstance(raw, str):
                    raise ValueError("Only Novig submits can carry a bodyString")
                body["bodyString"] = raw

    try:
        yield body, auth
    except PredictefyError as error:
        # The shared transport does not recognize Novig headers as sensitive.
        if venue == "novig":
            detail: dict[str, Any] = sanitize_error_detail(
                {**vars(error), "requestId": error.request_id}, auth["Novig-Key-Id"],
                error.status, extra_secrets=(auth["Novig-Signature"],),
            ) or {}
            error.code = str(detail.get("code", f"HTTP_{error.status}"))
            error.message = str(detail.get("message", error.code))
            error.args = (error.message,)
            error.request_id = detail.get("requestId")
            error.details = detail.get("details")
            error.exchange = detail.get("exchange")
        raise


def build_eip712_signable_message(envelope: Mapping[str, Any]) -> Any:
    """Return eth_account's SignableMessage with hashed domain and message fields.

    Accept the four EIP-712 fields directly or inside typedData. No personal
    message prefix or extra hashing is applied to the component hashes.
    """
    try:
        from eth_account.messages import encode_typed_data
    except ImportError:
        raise ImportError("Install eth-account with encode_typed_data for EIP-712 signing") from None
    return encode_typed_data(full_message=dict(_typed_data(envelope)))


# Predict.fun needs its own signing flow even when an artifact omits the venue.
_PREDICTFUN_EXCHANGES = {
    "0x8bc070bedab741406f4b1eb65a72bee27894b689",
    "0x365fb81bd4a24d6303cd2f19c349de6894d8d58a",
    "0x6beb5a40c032afc305961162d8204cda16decfa5",
    "0x8a289d458f5a134ba40015085a8f50ffb681b41d",
}


def sign_clob_order(envelope: Mapping[str, Any], private_key: bytes | str) -> str:
    """Return a 0x-prefixed signature for a caller-verified standard EIP-712 Order.

    Check the exchange, chain, order fields and intended amounts independently.
    Smart account wrappers and deposit wallets require their own signing flows.
    """
    try:
        from eth_account import Account
    except ImportError:
        raise ImportError("Install eth-account for EIP-712 order signing") from None
    data = _typed_data(envelope)
    if data["primaryType"] != "Order":
        raise ValueError("Only standard EIP-712 Order envelopes are supported")
    if (any(obj.get("venue") in ("xo", "predictfun") for obj in (envelope, data))
            or str(data["domain"].get("verifyingContract")).lower() in _PREDICTFUN_EXCHANGES):
        raise ValueError("This venue requires a dedicated signing flow")
    order = data["message"]
    fields = data["types"]["Order"]
    if not isinstance(fields, list) or not fields or not all(
        isinstance(field, Mapping) and isinstance(field.get("name"), str)
        and isinstance(field.get("type"), str) for field in fields
    ):
        raise ValueError("Invalid EIP-712 Order fields")
    # eth-account ignores undeclared message fields. Never show a different order than we sign.
    if len(fields) != len(order) or {field["name"] for field in fields} != order.keys():
        raise ValueError("Order fields do not match the EIP-712 message")
    if order.get("signatureType") in (3, "3"):
        raise ValueError("Smart accounts require a dedicated signing flow")
    message = build_eip712_signable_message(data)
    try:
        account = Account.from_key(_raw_key(private_key))
    except (TypeError, ValueError, OverflowError):
        raise ValueError("Invalid EVM private key") from None
    owner = account.address.lower()
    for field in ("signer", "trader"):
        if field in order and str(order[field]).lower() != owner:
            raise ValueError("Order signer does not match the signing account")
    for field in ("taker", "beneficiary"):
        if field in order and str(order[field]).lower() not in (owner, "0x" + "00" * 20):
            raise ValueError("Unsupported third-party order address")
    signed = account.sign_message(message)
    return "0x" + bytes(signed.signature).hex()


__all__ = [
    "PASCAL_CANCEL_COMMAND",
    "PASCAL_CANCEL_PERMIT_LENGTH",
    "PASCAL_MAX_RECV_WINDOW_MS",
    "PASCAL_OFFCHAIN_FIELDS_DIGEST_HEX",
    "PASCAL_PERMIT_VERSION",
    "PASCAL_PLACE_COMMAND",
    "PASCAL_PLACE_PERMIT_LENGTH",
    "PASCAL_PRODUCTION_DEPLOYMENT_ID",
    "PASCAL_SERVER_BUILD_VERSION",
    "RAIN_ARBITRUM_CHAIN_ID",
    "XO_CHAIN_ID",
    "XO_EXCHANGE",
    "XO_SMART_ACCOUNT_VALIDATOR",
    "build_eip712_signable_message",
    "encode_pascal_cancel_permit",
    "encode_pascal_place_permit",
    "sign_clob_order",
    "sign_novig_v3_headers",
    "sign_pascal_permit",
    "sign_rain_transaction",
    "sign_xo_smart_account_order",
    "wrap_xo_kernel_signature",
]
