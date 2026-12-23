"""CLOB V2 typed data and deterministic secp256k1 signing.

Python integer arithmetic is variable-time. Prefer the native signer where available.
"""
from __future__ import annotations

import hmac
import re
from typing import Any

from ..native_signer import _DOMAIN, _ORDER_FIELDS, _ORDER_TYPES, _SECP256K1_N, keccak256
from ._adapter import check

_P = 2**256 - 2**32 - 977
_N = int.from_bytes(_SECP256K1_N, "big")
_G = (
    0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798,
    0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8,
)
_DOMAIN_TYPE = keccak256(b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
_ORDER_TYPE = keccak256(("Order(" + ",".join(f"{_ORDER_TYPES[k]} {k}" for k in _ORDER_FIELDS) + ")").encode())
_DOMAIN_PREFIX = _DOMAIN_TYPE + keccak256(_DOMAIN["name"].encode()) + keccak256(_DOMAIN["version"].encode())
Point = tuple[int, int]


def _word(value: int) -> bytes:
    return value.to_bytes(32, "big")


def digest(message: dict[str, Any], chain_id: int, contract: str) -> bytes:
    domain = keccak256(_DOMAIN_PREFIX + _word(chain_id) + _word(int(contract, 16)))
    fields = b"".join(_word(int(str(message[k]), 0)) for k in _ORDER_FIELDS)
    return keccak256(b"\x19\x01" + domain + keccak256(_ORDER_TYPE + fields))


def address(value: str) -> str:
    check(type(value) is str and re.fullmatch(r"0x[0-9a-fA-F]{40}", value))
    lower = value[2:].lower()
    hashed = keccak256(lower.encode()).hex()
    result = "0x" + "".join(c.upper() if int(hashed[i], 16) >= 8 else c for i, c in enumerate(lower))
    check(value in ("0x" + lower, "0x" + lower.upper(), result))
    return result


def _multiply(k: int, public: Point = _G, l: int = 0) -> Point:
    """Compute kG + lQ in Jacobian coordinates with one final field inversion."""
    x, y, z = 0, 1, 0
    for bit in range(255, -1, -1):
        if z:
            a = 4 * x * y**2 % _P
            b = 3 * x**2 % _P
            x = (b**2 - 2 * a) % _P
            z = 2 * y * z % _P
            y = (b * (a - x) - 8 * y**4) % _P
        for scalar, (px, py) in ((k, _G), (l, public)):
            if not (scalar >> bit) & 1:
                continue
            if not z:
                x, y, z = px, py, 1
                continue
            dx = (px * z**2 - x) % _P
            dy = (py * z**3 - y) % _P
            if not dx:
                if dy:
                    z = 0
                    continue
                # Equal points can occur during simultaneous verification.
                dx, dy = 2 * y % _P, 3 * x**2 % _P
                delta = 0
            else:
                delta = dx**3 % _P
            a = x * dx**2 % _P
            x = (dy**2 - delta - 2 * a) % _P
            y = (dy * (a - x) - y * dx**3) % _P
            z = z * dx % _P
    check(z)
    inv = pow(z, -1, _P)
    return x * inv**2 % _P, y * inv**3 % _P


def public_key(key: bytearray, signer: str) -> Point:
    scalar = int.from_bytes(key, "big")
    check(0 < scalar < _N)
    x, y = _multiply(scalar)
    check(keccak256(_word(x) + _word(y))[-20:] == bytes.fromhex(signer[2:]))
    return x, y


def sign(key: bytearray, hashed: bytes) -> bytes:
    """RFC 6979 SHA-256 with Ethereum low-s normalization and recovery parity."""
    scalar = int.from_bytes(key, "big")
    check(0 < scalar < _N)
    z = int.from_bytes(hashed, "big") % _N
    v, k = b"\x01" * 32, bytes(32)
    for marker in (b"\x00", b"\x01"):
        k = hmac.digest(k, v + marker + key + _word(z), "sha256")
        v = hmac.digest(k, v, "sha256")
    while True:
        v = hmac.digest(k, v, "sha256")
        nonce = int.from_bytes(v, "big")
        if 0 < nonce < _N:
            r, y = _multiply(nonce)
            s = (z + r * scalar) * pow(nonce, -1, _N) % _N
            if 0 < r < _N and s:
                parity = (y & 1) ^ (s > _N // 2)
                return _word(r) + _word(min(s, _N - s)) + bytes([27 + parity])
        k = hmac.digest(k, v + b"\x00", "sha256")
        v = hmac.digest(k, v, "sha256")


def verified_signature(output: bytes, hashed: bytes, public: Point) -> bytes:
    check(type(output) is bytes and len(output) == 97 and output[:32] == hashed)
    r = int.from_bytes(output[32:64], "big")
    s = int.from_bytes(output[64:96], "big")
    check(0 < r < _N and 0 < s <= _N // 2)
    inverse = pow(s, -1, _N)
    x, y = _multiply(int.from_bytes(hashed, "big") * inverse % _N, public, r * inverse % _N)
    check(x == r and output[96] == 27 + (y & 1))
    return output[32:]
