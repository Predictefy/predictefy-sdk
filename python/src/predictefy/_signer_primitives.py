"""Shared local key parsing, Ed25519 backend dispatch, and EIP-712 envelope validation."""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any


def _raw_key(key: Any) -> bytes:
    if isinstance(key, str) and re.fullmatch(r"(?:0x)?[0-9a-fA-F]{64}", key):
        return bytes.fromhex(key.removeprefix("0x"))
    if isinstance(key, (bytes, bytearray)) and len(key) == 32:
        return bytes(key)
    raise ValueError("Expected a 32-byte private key or its hex encoding")


def _ed25519(payload: bytes, key: Any) -> bytes:
    if isinstance(key, (bytes, bytearray, str)):
        key = _raw_key(key)
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    except ImportError:
        Ed25519PrivateKey = None

    if Ed25519PrivateKey is not None:
        if isinstance(key, Ed25519PrivateKey):
            return key.sign(payload)
        if isinstance(key, bytes):
            return Ed25519PrivateKey.from_private_bytes(key).sign(payload)

    try:
        from nacl.signing import SigningKey
    except ImportError:
        if Ed25519PrivateKey is None:
            raise ImportError("Install cryptography or PyNaCl for Ed25519 signing") from None
        raise ValueError("Expected an Ed25519 private key") from None
    signer = key if isinstance(key, SigningKey) else SigningKey(_raw_key(key))
    return signer.sign(payload).signature


def _typed_data(envelope: Mapping[str, Any]) -> Mapping[str, Any]:
    if not isinstance(envelope, Mapping):
        raise ValueError("Expected an EIP-712 envelope")
    data = envelope.get("typedData", envelope)
    if not isinstance(data, Mapping) or "typedData" in data or not all(
        isinstance(data.get(k), Mapping) for k in ("types", "domain", "message")
    ):
        raise ValueError("Expected EIP-712 types, domain and message")
    primary = data.get("primaryType")
    if not isinstance(primary, str) or not primary.strip() or primary not in data["types"]:
        raise ValueError("EIP-712 types must define primaryType")
    return data
