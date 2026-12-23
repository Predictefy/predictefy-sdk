"""Unit and golden-vector parity tests for predictefy.direct.market_spec (#118 Wave 2)."""
from __future__ import annotations

import base64
from collections import defaultdict
import hashlib
import json
import math
import struct
import sys
import threading
import time
from types import MappingProxyType, SimpleNamespace
from typing import Any

import pytest

from predictefy.direct import (
    DEFAULT_MARKET_SPEC_TTL_MS,
    MAX_MARKET_SPEC_TTL_MS,
    MARKET_EXECUTION_SPEC_DOMAIN,
    MARKET_EXECUTION_SPEC_VERSION,
    MarketSpecCache,
    MarketSpecError,
    canonical_json,
    encode_market_execution_spec_signing_bytes,
    verify_market_execution_spec,
)

# Exact golden vectors from packages/execution/test/direct-market-spec.test.ts and
# crates/exec-core/tests/market_spec_parity.rs.
NOW_MS = 1_700_000_000_000
GOLDEN_KID = "active.2_a-x"
GOLDEN_JWK_X = "2oOH4nx-bSOIrNRQ-4r84rAKJCX9spxCLsSlC_b_WwU"
GOLDEN_SIG = (
    "t00KUOW7d-wB_GlVan1artY_QVh1ALGqYJmCHXXOTyDCGOubPB_VvSfj7wqw8u_Xm5Q9xdI4RWpJEISO9BymBw"
)
GOLDEN_MESSAGE = (
    "predictefy.direct.market-spec.v1\n"
    '{"exchangeContract":null,"expiresAtMs":1700000300000,'
    '"extra":{"a":0.25,"b":true,"c":null,"z":"é\\"✓"},"feeRateBps":12,'
    '"issuedAtMs":1700000000000,"marketId":"m1","minOrderSize":"2.50","negRisk":false,'
    '"outcomeId":"o1","specSeq":7,"takerDelayMs":100,"tickSize":"0.01","venue":"venue_a","version":1}'
)

TIE_JWK_X = "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg"
TIE_SIG = (
    "EDlbgRi6_Z6VA_lr3-IQMOFSGrjWoOBGCajM4XCHUWsu3HmxHIR0jl17wPbWdKiC65IIOF_oZtMTJXUoCSwgDQ"
)
TIE_MESSAGE = (
    "predictefy.direct.market-spec.v1\n"
    '{"exchangeContract":null,"expiresAtMs":1700000300000,'
    '"extra":{"a":1000000000000000.2,"b":-1000000000000000.2,"c":5e-324,"d":1e+21},'
    '"feeRateBps":12,"issuedAtMs":1700000000000,"marketId":"m1","minOrderSize":"2.50",'
    '"negRisk":false,"outcomeId":"o1","specSeq":7,"takerDelayMs":100,"tickSize":"0.01",'
    '"venue":"venue_a","version":1}'
)

try:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    _HAS_CRYPTO = True
except ImportError:
    _HAS_CRYPTO = False

# Minimal RFC 8032 Ed25519 verifier oracle used ONLY in tests so golden vectors run
# cryptographically even in the minimal CI venv without optional 'cryptography'.
_Q = 2**255 - 19
_L = 2**252 + 27742317777372353535851937790883648493
_D = (-121665 * pow(121666, _Q - 2, _Q)) % _Q
_I = pow(2, (_Q - 1) // 4, _Q)


def _ed_recover_x(y: int, sign: int) -> int | None:
    if y >= _Q:
        return None
    x2 = (y * y - 1) * pow(_D * y * y + 1, _Q - 2, _Q) % _Q
    if x2 == 0:
        return 0 if sign == 0 else None
    x = pow(x2, (_Q + 3) // 8, _Q)
    if (x * x - x2) % _Q != 0:
        x = (x * _I) % _Q
    if (x * x - x2) % _Q != 0:
        return None
    if (x & 1) != sign:
        x = _Q - x
    return x


def _ed_add(p: tuple[int, int, int, int], q: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
    x1, y1, z1, t1 = p
    x2, y2, z2, t2 = q
    a = (y1 - x1) * (y2 - x2) % _Q
    b = (y1 + x1) * (y2 + x2) % _Q
    c = 2 * t1 * t2 * _D % _Q
    d = 2 * z1 * z2 % _Q
    e, f, g, h = (b - a) % _Q, (d - c) % _Q, (d + c) % _Q, (b + a) % _Q
    return (e * f % _Q, g * h % _Q, f * g % _Q, e * h % _Q)


def _ed_mul(p: tuple[int, int, int, int], s: int) -> tuple[int, int, int, int]:
    r = (0, 1, 1, 0)
    while s > 0:
        if s & 1:
            r = _ed_add(r, p)
        p = _ed_add(p, p)
        s >>= 1
    return r


def _ed_decode(b: bytes) -> tuple[int, int, int, int] | None:
    y = int.from_bytes(b, "little")
    sign, y = y >> 255, y & ((1 << 255) - 1)
    x = _ed_recover_x(y, sign)
    return None if x is None else (x, y, 1, x * y % _Q)


def _ed_encode(p: tuple[int, int, int, int]) -> bytes:
    zi = pow(p[2], _Q - 2, _Q)
    x, y = p[0] * zi % _Q, p[1] * zi % _Q
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


_BY = 4 * pow(5, _Q - 2, _Q) % _Q
_BX = _ed_recover_x(_BY, 0)
assert _BX is not None
_B = (_BX, _BY, 1, _BX * _BY % _Q)


def _rfc8032_verify(pubkey: bytes, msg: bytes, sig: bytes) -> bool:
    if len(pubkey) != 32 or len(sig) != 64:
        return False
    s_int = int.from_bytes(sig[32:], "little")
    if s_int >= _L:
        return False
    a_pt = _ed_decode(pubkey)
    r_pt = _ed_decode(sig[:32])
    if a_pt is None or r_pt is None:
        return False
    k = int.from_bytes(hashlib.sha512(sig[:32] + pubkey + msg).digest(), "little") % _L
    lhs = _ed_encode(_ed_mul(_B, s_int))
    rhs = _ed_encode(_ed_add(r_pt, _ed_mul(a_pt, k)))
    return lhs == rhs


def _rfc8032_sign(seed: bytes, msg: bytes) -> tuple[bytes, bytes]:
    assert len(seed) == 32
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    pub = _ed_encode(_ed_mul(_B, a))
    r = int.from_bytes(hashlib.sha512(h[32:] + msg).digest(), "little") % _L
    r_bytes = _ed_encode(_ed_mul(_B, r))
    k = int.from_bytes(hashlib.sha512(r_bytes + pub + msg).digest(), "little") % _L
    s = (r + k * a) % _L
    return pub, r_bytes + s.to_bytes(32, "little")


def _sign_ed25519_envelope(seed: bytes, payload: dict[str, Any], kid: str) -> tuple[str, dict[str, Any]]:
    msg = encode_market_execution_spec_signing_bytes(payload)
    pub, sig = _rfc8032_sign(seed, msg)
    pub_b64 = base64.urlsafe_b64encode(pub).rstrip(b"=").decode("ascii")
    sig_b64 = base64.urlsafe_b64encode(sig).rstrip(b"=").decode("ascii")
    return pub_b64, {"payload": payload, "kid": kid, "alg": "Ed25519", "sig": sig_b64}


def _f64_from_bits(bits: int) -> float:
    return struct.unpack("<d", struct.pack("<Q", bits))[0]


def _golden_payload(**overrides: Any) -> dict[str, Any]:
    p: dict[str, Any] = {
        "version": MARKET_EXECUTION_SPEC_VERSION,
        "venue": "venue_a",
        "marketId": "m1",
        "outcomeId": "o1",
        "exchangeContract": None,
        "tickSize": "0.01",
        "minOrderSize": "2.50",
        "feeRateBps": 12,
        "negRisk": False,
        "takerDelayMs": 100,
        "issuedAtMs": NOW_MS,
        "expiresAtMs": NOW_MS + DEFAULT_MARKET_SPEC_TTL_MS,
        "specSeq": 7,
        "extra": {"z": 'é"✓', "b": True, "c": None, "a": 0.25},
    }
    p.update(overrides)
    return p


def _golden_envelope() -> dict[str, Any]:
    return {"payload": _golden_payload(), "kid": GOLDEN_KID, "alg": "Ed25519", "sig": GOLDEN_SIG}


def _sign_fake_factory() -> tuple[bytes, Any]:
    """Deterministic stub signer/verifier pair for cache unit tests."""
    key = b"\x11" * 32

    def sign_env(payload: dict[str, Any], kid: str = GOLDEN_KID) -> dict[str, Any]:
        msg = encode_market_execution_spec_signing_bytes(payload)
        sig64 = hashlib.sha512(key + msg).digest()
        sig = base64.urlsafe_b64encode(sig64).rstrip(b"=").decode("ascii")
        return {"payload": payload, "kid": kid, "alg": "Ed25519", "sig": sig}

    def verify(pub: bytes, msg: bytes, sig: bytes) -> bool:
        return pub == key and sig == hashlib.sha512(key + msg).digest()

    return key, (sign_env, verify)


def test_golden_vector_canonicalization_and_signature_parity() -> None:
    msg = encode_market_execution_spec_signing_bytes(_golden_payload())
    assert msg == GOLDEN_MESSAGE.encode("utf-8")
    assert msg.startswith(MARKET_EXECUTION_SPEC_DOMAIN.encode("utf-8"))

    res = verify_market_execution_spec(
        _golden_envelope(), {GOLDEN_KID: GOLDEN_JWK_X}, NOW_MS, verifier=_rfc8032_verify
    )
    assert res.ok and res.payload is not None
    assert res.payload.venue == "venue_a"
    assert res.payload.market_id == "m1"
    assert res.payload.outcome_id == "o1"
    assert res.payload.spec_seq == 7
    assert res.payload.extra == {"a": 0.25, "b": True, "c": None, "z": 'é"✓'}
    with pytest.raises(TypeError):
        res.payload.extra["a"] = 1.0  # type: ignore[index]

    if _HAS_CRYPTO:
        res_crypto = verify_market_execution_spec(_golden_envelope(), {GOLDEN_KID: GOLDEN_JWK_X}, NOW_MS)
        assert res_crypto.ok and res_crypto.payload == res.payload


def test_golden_vector_tie_breaking_and_extreme_floats() -> None:
    payload = _golden_payload(
        extra={
            "d": _f64_from_bits(0x444B_1AE4_D6E2_EF50),  # 1e+21
            "b": _f64_from_bits(0xC30C_6BF5_2634_0002),  # -1000000000000000.2
            "c": _f64_from_bits(0x0000_0000_0000_0001),  # 5e-324
            "a": _f64_from_bits(0x430C_6BF5_2634_0002),  # 1000000000000000.2
        }
    )
    assert encode_market_execution_spec_signing_bytes(payload) == TIE_MESSAGE.encode("utf-8")
    env = {"payload": payload, "kid": GOLDEN_KID, "alg": "Ed25519", "sig": TIE_SIG}
    res = verify_market_execution_spec(env, {GOLDEN_KID: TIE_JWK_X}, NOW_MS, verifier=_rfc8032_verify)
    assert res.ok
    if _HAS_CRYPTO:
        assert verify_market_execution_spec(env, {GOLDEN_KID: TIE_JWK_X}, NOW_MS).ok


def test_canonical_json_key_sorting_and_number_rules() -> None:
    assert canonical_json({"b": 1, "10": 2, "2": 3, "a": -0.0, "0": 4}) == '{"0":4,"2":3,"10":2,"a":0,"b":1}'
    assert canonical_json(1e20) == "100000000000000000000"
    assert canonical_json(1e21) == "1e+21"
    assert canonical_json(1e-6) == "0.000001"
    assert canonical_json(1e-7) == "1e-7"
    assert canonical_json(_f64_from_bits(0x430C_6BF5_2634_0001)) == "1000000000000000.1"
    for bad in (float("nan"), float("inf"), float("-inf"), "\ud800", "Bearer secret.tok"):
        with pytest.raises(MarketSpecError):
            canonical_json(bad)


def test_verify_expiry_clock_skew_unknown_kid_and_tampering() -> None:
    keys = {GOLDEN_KID: GOLDEN_JWK_X}
    env = _golden_envelope()

    assert verify_market_execution_spec(env, keys, NOW_MS - 30_000, verifier=_rfc8032_verify).ok
    res = verify_market_execution_spec(env, keys, NOW_MS - 30_001, verifier=_rfc8032_verify)
    assert not res.ok and res.code == "NOT_YET_VALID"

    res = verify_market_execution_spec(env, keys, NOW_MS - 1, max_clock_skew_ms=0, verifier=_rfc8032_verify)
    assert not res.ok and res.code == "NOT_YET_VALID"

    res = verify_market_execution_spec(env, keys, NOW_MS + DEFAULT_MARKET_SPEC_TTL_MS, verifier=_rfc8032_verify)
    assert not res.ok and res.code == "EXPIRED"

    for bad_kid in ("missing", "constructor", "__proto__"):
        res = verify_market_execution_spec({**env, "kid": bad_kid}, {}, NOW_MS, verifier=_rfc8032_verify)
        assert not res.ok and res.code == "UNKNOWN_KID"

    # Tampered payload, padded sig, and trailing-bit alias must all fail.
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    alias = GOLDEN_SIG[:-1] + alphabet[alphabet.index(GOLDEN_SIG[-1]) + 1]
    for tampered in (
        {**env, "payload": _golden_payload(tickSize="0.02")},
        {**env, "sig": GOLDEN_SIG + "=="},
        {**env, "sig": alias},
    ):
        res = verify_market_execution_spec(tampered, keys, NOW_MS, verifier=_rfc8032_verify)
        assert not res.ok and res.code == "BAD_SIGNATURE"

    if _HAS_CRYPTO:
        priv = Ed25519PrivateKey.generate()
        res = verify_market_execution_spec(env, {GOLDEN_KID: priv}, NOW_MS)
        assert not res.ok and res.code == "INVALID_SHAPE"


def test_verify_adversarial_boundary_inputs() -> None:
    keys = {GOLDEN_KID: GOLDEN_JWK_X}
    env = _golden_envelope()
    for bad_env in (
        None,
        [],
        "str",
        {**env, "alg": "HS256"},
        {**env, "extraField": 1},
        {**env, "kid": "bad kid!"},
    ):
        res = verify_market_execution_spec(bad_env, keys, NOW_MS, verifier=_rfc8032_verify)
        assert not res.ok and res.code == "INVALID_SHAPE"

    bad_payloads = [
        None,
        [],
        _golden_payload(version=2),
        _golden_payload(venue="   "),
        _golden_payload(marketId="Bearer tok_123"),
        _golden_payload(outcomeId="bad\ud800id"),
        _golden_payload(tickSize="0.0"),
        _golden_payload(tickSize="1e-2"),
        _golden_payload(minOrderSize="-1"),
        _golden_payload(feeRateBps=10_001),
        _golden_payload(feeRateBps=True),
        _golden_payload(negRisk=0),
        _golden_payload(takerDelayMs=-1),
        _golden_payload(specSeq=2**53),
        _golden_payload(expiresAtMs=NOW_MS),
        _golden_payload(expiresAtMs=NOW_MS + 900_001),
        _golden_payload(extra={"apiKey": "x"}),
        _golden_payload(extra={"Authorization": "x"}),
        _golden_payload(extra={"__proto__": "x"}),
        _golden_payload(extra={"a": math.inf}),
        _golden_payload(extra={"a": math.nan}),
        _golden_payload(extra={"a": "-----BEGIN " + "PRIVATE KEY-----"}),
        _golden_payload(extra={f"k{i}": i for i in range(17)}),
    ]
    for p in bad_payloads:
        res = verify_market_execution_spec({**env, "payload": p}, keys, NOW_MS, verifier=_rfc8032_verify)
        assert not res.ok and res.code == "INVALID_SHAPE", f"accepted bad payload: {p!r}"

    for bad_now in (-1, True, 1.5, 2**53):
        res = verify_market_execution_spec(env, keys, bad_now, verifier=_rfc8032_verify)  # type: ignore[arg-type]
        assert not res.ok and res.code == "INVALID_SHAPE"


def test_cache_anti_rollback_eviction_ttl_and_single_flight() -> None:
    key, (sign_env, verify) = _sign_fake_factory()
    clock = [NOW_MS]
    calls = 0
    gate = threading.Event()
    seq_map: dict[tuple[str, str, str], int] = {}

    def fetch(venue: str, market_id: str, outcome_id: str) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        gate.wait(timeout=2.0)
        seq = seq_map.get((venue, market_id, outcome_id), 10)
        return sign_env(
            _golden_payload(
                venue=venue,
                marketId=market_id,
                outcomeId=outcome_id,
                specSeq=seq,
                issuedAtMs=clock[0],
                expiresAtMs=clock[0] + 10_000,
            )
        )

    cache = MarketSpecCache({GOLDEN_KID: key}, fetch, now_ms=lambda: clock[0], max_entries=2, verifier=verify)

    # Single-flight coalescing across 16 concurrent threads.
    results: list[Any] = []
    threads = [threading.Thread(target=lambda: results.append(cache.get("v", "m", "o1"))) for _ in range(16)]
    for t in threads:
        t.start()
    time.sleep(0.02)
    gate.set()
    for t in threads:
        t.join()
    assert calls == 1
    assert len(results) == 16
    assert all(r is results[0] for r in results)

    # TTL expiry triggers refresh; specSeq rollback is rejected!
    clock[0] += 10_000
    seq_map[("v", "m", "o1")] = 9
    with pytest.raises(MarketSpecError) as exc_info:
        cache.get("v", "m", "o1")
    assert exc_info.value.code == "SPEC_ROLLBACK"

    # Equal specSeq allowed on re-signed refresh; higher allowed.
    seq_map[("v", "m", "o1")] = 10
    assert cache.get("v", "m", "o1").spec_seq == 10
    clock[0] += 10_000
    seq_map[("v", "m", "o1")] = 11
    assert cache.get("v", "m", "o1").spec_seq == 11

    # Distinct outcomes and colon-containing IDs do not collide; LRU eviction holds max_entries=2.
    calls = 0
    cache.get("v", "m", "o2")  # cache holds: (v,m,o1), (v,m,o2)
    cache.get("v", "m", "o1")  # touch o1 -> o2 is LRU
    cache.get("v:a", "b", "c")  # evicts o2
    assert calls == 2
    cache.get("v", "m", "o1")  # still cached
    assert calls == 2
    cache.get("v", "m", "o2")  # refetched because evicted
    assert calls == 3

    cache.close()
    with pytest.raises(MarketSpecError) as closed_exc:
        cache.get("v", "m", "o1")
    assert closed_exc.value.code == "CACHE_CLOSED"


def test_cache_rejects_mismatched_key() -> None:
    key, (sign_env, verify) = _sign_fake_factory()
    cache = MarketSpecCache(
        {GOLDEN_KID: key},
        lambda v, m, o: sign_env(_golden_payload(venue="other", marketId=m, outcomeId=o)),
        now_ms=lambda: NOW_MS,
        verifier=verify,
    )
    with pytest.raises(MarketSpecError) as exc_info:
        cache.get("venue_a", "m1", "o1")
    assert exc_info.value.code == "SPEC_MISMATCH"


def test_rejects_unsafe_integers_in_extra_and_canonical_json() -> None:
    keys = {GOLDEN_KID: GOLDEN_JWK_X}
    env = _golden_envelope()
    for safe in (-(2**53 - 1), 0, 2**53 - 1, 10**20):
        assert canonical_json(safe) == str(safe)
        msg = encode_market_execution_spec_signing_bytes(_golden_payload(extra={"n": safe}))
        assert f'"extra":{{"n":{safe}}}' in msg.decode("utf-8")

    for unsafe in (2**53 + 1, -(2**53 + 1), 10**23, 10**400):
        with pytest.raises(MarketSpecError) as exc_info:
            canonical_json(unsafe)
        assert exc_info.value.code == "INVALID_SHAPE"
        res = verify_market_execution_spec(
            {**env, "payload": _golden_payload(extra={"n": unsafe})},
            keys,
            NOW_MS,
            verifier=_rfc8032_verify,
        )
        assert not res.ok and res.code == "INVALID_SHAPE"

    # Lone surrogates in object keys raise MarketSpecError (not UnicodeEncodeError).
    with pytest.raises(MarketSpecError) as exc_info:
        canonical_json({"\ud800": 1})
    assert exc_info.value.code == "INVALID_SHAPE"

    # IEEE-754 floats remain allowed in canonical_json and extra.
    assert canonical_json(1e21) == "1e+21"


def test_cache_hit_refreshes_max_seq_lru_against_rollback() -> None:
    key, (sign_env, verify) = _sign_fake_factory()
    clock = [NOW_MS]
    seq_map: dict[tuple[str, str, str], int] = {
        ("v", "m", "k1"): 10,
        ("v", "m", "k2"): 1,
        ("v", "m", "k3"): 1,
    }

    def fetch(venue: str, market_id: str, outcome_id: str) -> dict[str, Any]:
        return sign_env(
            _golden_payload(
                venue=venue,
                marketId=market_id,
                outcomeId=outcome_id,
                specSeq=seq_map[(venue, market_id, outcome_id)],
                issuedAtMs=clock[0],
                expiresAtMs=clock[0] + 10_000,
            )
        )

    cache = MarketSpecCache({GOLDEN_KID: key}, fetch, now_ms=lambda: clock[0], max_entries=2, verifier=verify)
    assert cache.get("v", "m", "k1").spec_seq == 10
    assert cache.get("v", "m", "k2").spec_seq == 1
    # Touch k1 on cache hit so k2 is LRU in both _entries and _max_seq.
    assert cache.get("v", "m", "k1").spec_seq == 10
    # Inserting k3 must evict k2, NOT k1's max_seq watermark.
    assert cache.get("v", "m", "k3").spec_seq == 1
    # Expire k1 and attempt to replay an older specSeq=9.
    clock[0] += 10_000
    seq_map[("v", "m", "k1")] = 9
    with pytest.raises(MarketSpecError) as exc_info:
        cache.get("v", "m", "k1")
    assert exc_info.value.code == "SPEC_ROLLBACK"


def test_cache_rechecks_expiry_after_verify_and_on_waiter_wake() -> None:
    key, (sign_env, _verify) = _sign_fake_factory()
    clock = [NOW_MS]

    def slow_verify(pub: bytes, msg: bytes, sig: bytes) -> bool:
        ok = _verify(pub, msg, sig)
        clock[0] = NOW_MS + 10_000  # Advance past expires_at_ms during verification.
        return ok

    fetch_count = 0

    def fetch_once(venue: str, market_id: str, outcome_id: str) -> dict[str, Any]:
        nonlocal fetch_count
        fetch_count += 1
        return sign_env(
            _golden_payload(
                venue=venue,
                marketId=market_id,
                outcomeId=outcome_id,
                issuedAtMs=NOW_MS,
                expiresAtMs=NOW_MS + 10_000,
            )
        )

    cache = MarketSpecCache({GOLDEN_KID: key}, fetch_once, now_ms=lambda: clock[0], verifier=slow_verify)
    with pytest.raises(MarketSpecError) as exc_info:
        cache.get("v", "m", "o1")
    assert exc_info.value.code == "EXPIRED"
    assert ("v", "m", "o1") not in cache._entries
    assert fetch_count == 1

    # Single-flight waiter waking after expiry must reject instead of returning the stale spec.
    clock2 = [NOW_MS]
    in_fetch = threading.Event()
    release_fetch = threading.Event()

    def gated_fetch(venue: str, market_id: str, outcome_id: str) -> dict[str, Any]:
        in_fetch.set()
        release_fetch.wait(timeout=2.0)
        return sign_env(
            _golden_payload(
                venue=venue,
                marketId=market_id,
                outcomeId=outcome_id,
                issuedAtMs=NOW_MS,
                expiresAtMs=NOW_MS + 10_000,
            )
        )

    # First clock read on waiter wake sees expired; owner still sees NOW_MS.
    waiter_tid: list[int] = []
    owner_tid: list[int] = []
    owner_res: list[Any] = []
    waiter_err: list[BaseException] = []

    def clock_fn() -> int:
        if waiter_tid and threading.get_ident() == waiter_tid[0]:
            return NOW_MS + 10_000
        return clock2[0]

    cache2 = MarketSpecCache({GOLDEN_KID: key}, gated_fetch, now_ms=clock_fn, verifier=_verify)

    def run_owner() -> None:
        owner_tid.append(threading.get_ident())
        owner_res.append(cache2.get("v", "m", "o2"))

    def run_waiter() -> None:
        waiter_tid.append(threading.get_ident())
        try:
            cache2.get("v", "m", "o2")
        except BaseException as exc:
            waiter_err.append(exc)

    t_owner = threading.Thread(target=run_owner)
    t_owner.start()
    assert in_fetch.wait(timeout=2.0)
    t_waiter = threading.Thread(target=run_waiter)
    t_waiter.start()
    time.sleep(0.02)
    release_fetch.set()
    t_owner.join()
    t_waiter.join()
    assert len(owner_res) == 1
    assert len(waiter_err) == 1
    assert isinstance(waiter_err[0], MarketSpecError) and waiter_err[0].code == "EXPIRED"
    assert ("v", "m", "o2") not in cache2._entries


def test_cache_max_seq_never_evicts_retained_entry_when_sibling_refresh_fails() -> None:
    key, (sign_env, verify) = _sign_fake_factory()
    clock = [NOW_MS]
    ttl_map = {
        ("v", "m", "A"): 20_000,
        ("v", "m", "B"): 10_000,
        ("v", "m", "C"): 20_000,
    }
    seq_map = {
        ("v", "m", "A"): 10,
        ("v", "m", "B"): 1,
        ("v", "m", "C"): 1,
    }
    fail_keys: set[tuple[str, str, str]] = set()
    fetches: list[tuple[str, str, str]] = []

    def fetch(venue: str, market_id: str, outcome_id: str) -> dict[str, Any]:
        k = (venue, market_id, outcome_id)
        fetches.append(k)
        if k in fail_keys:
            raise RuntimeError("refresh failed")
        return sign_env(
            _golden_payload(
                venue=venue,
                marketId=market_id,
                outcomeId=outcome_id,
                specSeq=seq_map[k],
                issuedAtMs=clock[0],
                expiresAtMs=clock[0] + ttl_map[k],
            )
        )

    cache = MarketSpecCache({GOLDEN_KID: key}, fetch, now_ms=lambda: clock[0], max_entries=2, verifier=verify)
    assert cache.get("v", "m", "A").spec_seq == 10
    assert cache.get("v", "m", "B").spec_seq == 1

    # B expires before A; B's refresh fails, leaving A retained in _entries while A is oldest in _max_seq.
    clock[0] += 10_000
    fail_keys.add(("v", "m", "B"))
    with pytest.raises(RuntimeError, match="refresh failed"):
        cache.get("v", "m", "B")
    assert ("v", "m", "A") in cache._entries
    assert ("v", "m", "B") not in cache._entries

    # Fetching C leaves A retained in _entries and preserves watermarks for A, B, and C.
    assert cache.get("v", "m", "C").spec_seq == 1
    assert set(cache._entries.keys()) == {("v", "m", "A"), ("v", "m", "C")}
    assert set(cache._max_seq.keys()) == {("v", "m", "A"), ("v", "m", "B"), ("v", "m", "C")}
    assert cache._max_seq[("v", "m", "A")][0] == 10

    # A is still a valid cache hit.
    fetches_before_hit = len(fetches)
    assert cache.get("v", "m", "A").spec_seq == 10
    assert len(fetches) == fetches_before_hit

    # Once A expires, a lower specSeq=9 must still be rejected as SPEC_ROLLBACK.
    clock[0] += 10_000
    seq_map[("v", "m", "A")] = 9
    with pytest.raises(MarketSpecError) as exc_info:
        cache.get("v", "m", "A")
    assert exc_info.value.code == "SPEC_ROLLBACK"


def test_cache_keeps_watermark_across_eviction_and_bounds_ceiling() -> None:
    key, (sign_env, verify) = _sign_fake_factory()
    clock = [NOW_MS]
    ttl_map: dict[tuple[str, str, str], int] = {}
    seq_map: dict[tuple[str, str, str], int] = {
        ("v", "m", "A"): 10,
        ("v", "m", "B"): 1,
        ("v", "m", "C"): 1,
    }
    fail_keys: set[tuple[str, str, str]] = set()

    def fetch(venue: str, market_id: str, outcome_id: str) -> dict[str, Any]:
        k = (venue, market_id, outcome_id)
        if k in fail_keys:
            raise RuntimeError("refresh failed")
        return sign_env(
            _golden_payload(
                venue=venue,
                marketId=market_id,
                outcomeId=outcome_id,
                specSeq=seq_map[k],
                issuedAtMs=clock[0],
                expiresAtMs=clock[0] + ttl_map.get(k, 10_000),
            )
        )

    # Even with max_entries=1, evicting A under heavy pressure must NEVER drop A's watermark while live.
    cache = MarketSpecCache({GOLDEN_KID: key}, fetch, now_ms=lambda: clock[0], max_entries=1, verifier=verify)
    cache._max_watermark_entries = 2
    assert cache.get("v", "m", "A").spec_seq == 10
    assert cache.get("v", "m", "B").spec_seq == 1
    assert cache.get("v", "m", "C").spec_seq == 1
    assert ("v", "m", "A") not in cache._entries
    assert cache._max_seq[("v", "m", "A")][0] == 10

    seq_map[("v", "m", "A")] = 9
    with pytest.raises(MarketSpecError) as exc_info:
        cache.get("v", "m", "A")
    assert exc_info.value.code == "SPEC_ROLLBACK"

    seq_map[("v", "m", "A")] = 10
    assert cache.get("v", "m", "A").spec_seq == 10

    # Larger max_entries scales the watermark ceiling to max_entries * 16.
    big_cache = MarketSpecCache({GOLDEN_KID: key}, fetch, now_ms=lambda: clock[0], max_entries=512, verifier=verify)
    assert big_cache._max_watermark_entries == 512 * 16

    # Once a watermark's MAX_MARKET_SPEC_TTL_MS window has elapsed, non-cached watermarks are pruned.
    ttl_map[("v", "m", "A")] = 20_000
    ttl_map[("v", "m", "B")] = 10_000
    ttl_map[("v", "m", "C")] = 20_000
    bounded = MarketSpecCache({GOLDEN_KID: key}, fetch, now_ms=lambda: clock[0], max_entries=2, verifier=verify)
    bounded._max_watermark_entries = 2
    assert bounded.get("v", "m", "A").spec_seq == 10
    assert bounded.get("v", "m", "B").spec_seq == 1
    clock[0] += MAX_MARKET_SPEC_TTL_MS
    fail_keys.add(("v", "m", "B"))
    with pytest.raises(RuntimeError, match="refresh failed"):
        bounded.get("v", "m", "B")
    assert bounded.get("v", "m", "A").spec_seq == 10
    assert bounded.get("v", "m", "C").spec_seq == 1
    assert set(bounded._entries.keys()) == {("v", "m", "A"), ("v", "m", "C")}
    assert set(bounded._max_seq.keys()) == {("v", "m", "A"), ("v", "m", "C")}
    assert bounded._max_seq[("v", "m", "A")][0] == 10


def _make_fake_native_module(
    *,
    abi_version: Any = 1,
    record_len: Any = 192,
    verify_result_fn: Any = None,
    init_error: Exception | None = None,
) -> tuple[SimpleNamespace, dict[str, Any]]:
    stats: dict[str, Any] = {
        "init_calls": [],
        "verifier_calls": [],
        "fn_calls": [],
        "close_tids": [],
        "creator_tid": None,
        "instances": [],
    }

    def default_result(envelope_json: str, kid: str) -> dict[str, Any]:
        env = json.loads(envelope_json)
        return {
            "ok": True,
            "code": None,
            "payload": env["payload"],
            "payload_json": json.dumps(env["payload"]),
            "key_id": kid,
        }

    class FakeMarketSpecVerifier:
        def __init__(self, keys_by_kid: dict[str, Any]) -> None:
            if init_error is not None:
                raise init_error
            stats["creator_tid"] = threading.get_ident()
            stats["init_calls"].append(dict(keys_by_kid))
            stats["instances"].append(self)
            self._keys = dict(keys_by_kid)
            self._closed = False

        def verify(self, envelope_json: str, now_ms: int, max_clock_skew_ms: int | None = None) -> Any:
            tid = threading.get_ident()
            stats["verifier_calls"].append((tid, envelope_json, now_ms, max_clock_skew_ms))
            assert tid == stats["creator_tid"], "MarketSpecVerifier.verify called off creator thread!"
            if self._closed:
                raise RuntimeError("VERIFIER_CLOSED")
            env = json.loads(envelope_json)
            if verify_result_fn is not None:
                return verify_result_fn("verifier", envelope_json, env["kid"], now_ms, max_clock_skew_ms)
            return default_result(envelope_json, env["kid"])

        def close(self) -> None:
            tid = threading.get_ident()
            stats["close_tids"].append(tid)
            assert tid == stats["creator_tid"], "MarketSpecVerifier.close called off creator thread!"
            self._closed = True

        @property
        def is_closed(self) -> bool:
            return self._closed

    def fake_verify_fn(
        envelope_json: str, keys_by_kid: dict[str, Any], now_ms: int, max_clock_skew_ms: int | None = None
    ) -> Any:
        tid = threading.get_ident()
        stats["fn_calls"].append((tid, envelope_json, dict(keys_by_kid), now_ms, max_clock_skew_ms))
        env = json.loads(envelope_json)
        if verify_result_fn is not None:
            return verify_result_fn("fn", envelope_json, env["kid"], now_ms, max_clock_skew_ms)
        return default_result(envelope_json, env["kid"])

    module = SimpleNamespace(
        ABI_VERSION=abi_version,
        RECORD_LEN=record_len,
        MarketSpecVerifier=FakeMarketSpecVerifier,
        verify_market_execution_spec=fake_verify_fn,
    )
    return module, stats


def test_native_auto_discovery_cache_thread_safety_and_close(monkeypatch: pytest.MonkeyPatch) -> None:
    module, stats = _make_fake_native_module()
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", module)

    env = _golden_envelope()
    res = verify_market_execution_spec(env, {GOLDEN_KID: GOLDEN_JWK_X}, NOW_MS)
    assert res.ok and res.payload is not None
    assert len(stats["fn_calls"]) == 1
    assert list(stats["fn_calls"][0][2].keys()) == [GOLDEN_KID]

    # use_native=False bypasses native completely.
    if _HAS_CRYPTO:
        res_py = verify_market_execution_spec(env, {GOLDEN_KID: GOLDEN_JWK_X}, NOW_MS, use_native=False)
        assert res_py.ok and len(stats["fn_calls"]) == 1

    # Custom verifier always bypasses native in both standalone and cache paths.
    _, (sign_env, fake_verify) = _sign_fake_factory()
    custom_key = b"\x11" * 32
    custom_env = sign_env(_golden_payload())
    assert verify_market_execution_spec(
        custom_env, {GOLDEN_KID: custom_key}, NOW_MS, verifier=fake_verify
    ).ok
    assert len(stats["fn_calls"]) == 1

    custom_cache = MarketSpecCache(
        {GOLDEN_KID: custom_key}, lambda *_: custom_env, now_ms=lambda: NOW_MS, verifier=fake_verify
    )
    assert custom_cache.get("venue_a", "m1", "o1").spec_seq == 7
    assert len(stats["init_calls"]) == 0
    assert len(stats["verifier_calls"]) == 0
    custom_cache.close()

    # MarketSpecCache uses cached MarketSpecVerifier on creator thread and function on worker thread.
    def fetch(venue: str, market_id: str, outcome_id: str) -> dict[str, Any]:
        return {"payload": _golden_payload(venue=venue, marketId=market_id, outcomeId=outcome_id), "kid": GOLDEN_KID, "alg": "Ed25519", "sig": GOLDEN_SIG}

    cache = MarketSpecCache({GOLDEN_KID: GOLDEN_JWK_X}, fetch, now_ms=lambda: NOW_MS)
    creator_tid = threading.get_ident()
    assert len(stats["init_calls"]) == 1
    assert stats["creator_tid"] == creator_tid

    assert cache.get("venue_a", "m1", "o1").spec_seq == 7
    assert len(stats["verifier_calls"]) == 1
    assert stats["verifier_calls"][0][0] == creator_tid
    assert len(stats["fn_calls"]) == 1  # unchanged from standalone call above

    worker_res: list[Any] = []
    worker_err: list[BaseException] = []

    def worker_get() -> None:
        try:
            worker_res.append(cache.get("venue_a", "m2", "o2"))
        except BaseException as exc:
            worker_err.append(exc)

    t = threading.Thread(target=worker_get)
    t.start()
    t.join()
    assert not worker_err and len(worker_res) == 1
    assert worker_res[0].market_id == "m2"
    assert len(stats["verifier_calls"]) == 1  # never called off creator thread
    assert len(stats["fn_calls"]) == 2
    assert stats["fn_calls"][1][0] != creator_tid

    # Closing from a worker thread must NOT call or drop the unsendable native verifier off-thread.
    worker_close_thread = threading.Thread(target=cache.close)
    worker_close_thread.start()
    worker_close_thread.join()
    assert stats["close_tids"] == []
    assert cache._native_verifier is not None
    with pytest.raises(MarketSpecError) as closed_exc:
        cache.get("venue_a", "m3", "o3")
    assert closed_exc.value.code == "CACHE_CLOSED"

    # Creator-thread close releases the native verifier once.
    cache.close()
    cache.close()
    assert stats["close_tids"] == [creator_tid]
    assert cache._native_verifier is None


def test_native_incompatible_abi_and_custom_verifier_and_key_conversion(monkeypatch: pytest.MonkeyPatch) -> None:
    env = _golden_envelope()

    # Incompatible ABI falls back to pure Python cleanly.
    for bad_mod in (
        _make_fake_native_module(abi_version=2)[0],
        _make_fake_native_module(abi_version=True)[0],
        _make_fake_native_module(record_len=191)[0],
        _make_fake_native_module(record_len=True)[0],
    ):
        monkeypatch.setitem(sys.modules, "predictefy_exec_core", bad_mod)
        res = verify_market_execution_spec(env, {GOLDEN_KID: GOLDEN_JWK_X}, NOW_MS, verifier=_rfc8032_verify)
        assert res.ok
        if _HAS_CRYPTO:
            assert verify_market_execution_spec(env, {GOLDEN_KID: GOLDEN_JWK_X}, NOW_MS).ok
        cache = MarketSpecCache({GOLDEN_KID: GOLDEN_JWK_X}, lambda *_: env, now_ms=lambda: NOW_MS)
        assert cache._native_verifier is None and cache._native_verify_fn is None
        cache.close()

    # Invalid use_native fails closed.
    assert verify_market_execution_spec(env, {GOLDEN_KID: GOLDEN_JWK_X}, NOW_MS, use_native=1).code == "INVALID_SHAPE"  # type: ignore[arg-type]
    with pytest.raises(MarketSpecError) as exc_info:
        MarketSpecCache({GOLDEN_KID: GOLDEN_JWK_X}, lambda *_: env, use_native="false")  # type: ignore[arg-type]
    assert exc_info.value.code == "INVALID_SHAPE"

    # bytearray keys are copied to immutable bytes; unsupported JWK dicts fall back cleanly without crashing.
    module, stats = _make_fake_native_module()
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", module)
    raw_key = base64.urlsafe_b64decode(GOLDEN_JWK_X + "=")
    mutable_key = bytearray(raw_key)
    mixed_keys: dict[str, Any] = {GOLDEN_KID: mutable_key, "jwk_kid": {"kty": "OKP", "x": GOLDEN_JWK_X}}
    cache = MarketSpecCache(mixed_keys, lambda *_: env, now_ms=lambda: NOW_MS)
    mutable_key[:] = b"\x00" * 32
    assert len(stats["init_calls"]) == 1
    assert list(stats["init_calls"][0].keys()) == [GOLDEN_KID]
    assert isinstance(stats["init_calls"][0][GOLDEN_KID], bytes)
    assert stats["init_calls"][0][GOLDEN_KID] == raw_key
    assert cache.get("venue_a", "m1", "o1").spec_seq == 7
    cache.close()

    # Ed25519PublicKey converts to raw 32 bytes for native verification when cryptography is installed.
    if _HAS_CRYPTO:
        pub = Ed25519PrivateKey.generate().public_key()
        assert verify_market_execution_spec(env, {GOLDEN_KID: pub}, NOW_MS).ok
        assert isinstance(stats["fn_calls"][-1][2][GOLDEN_KID], bytes)
        assert len(stats["fn_calls"][-1][2][GOLDEN_KID]) == 32

        # Non-native key (e.g. JWK dict) skips native and fails closed in pure Python.
        fn_count_before = len(stats["fn_calls"])
        res_jwk = verify_market_execution_spec(env, {GOLDEN_KID: {"kty": "OKP"}}, NOW_MS)
        assert not res_jwk.ok and res_jwk.code == "INVALID_SHAPE"
        assert len(stats["fn_calls"]) == fn_count_before

    # Broken MarketSpecVerifier constructor falls back to verify_market_execution_spec seamlessly.
    broken_mod, broken_stats = _make_fake_native_module(init_error=RuntimeError("boom"))
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", broken_mod)
    cache2 = MarketSpecCache({GOLDEN_KID: GOLDEN_JWK_X}, lambda *_: env, now_ms=lambda: NOW_MS)
    assert cache2._native_verifier is None
    assert cache2.get("venue_a", "m1", "o1").spec_seq == 7
    assert len(broken_stats["fn_calls"]) == 1
    cache2.close()


def test_native_fail_closed_malformed_results_errors_and_inputs(monkeypatch: pytest.MonkeyPatch) -> None:
    env = _golden_envelope()
    malformed_returns: list[Any] = [
        None,
        [],
        "ok",
        {},
        {"ok": True},
        {"ok": 1, "payload": env["payload"]},
        {"ok": "true", "payload": env["payload"]},
        {"ok": True, "payload": None},
        {"ok": True, "payload": {}},
        {"ok": True, "payload": _golden_payload(tickSize="0.99")},
        {"ok": True, "payload": env["payload"], "code": "EXPIRED"},
        {"ok": True, "payload": env["payload"], "key_id": "other_kid"},
        {"ok": True, "payload": env["payload"], "payload_json": 123},
        {"ok": False},
        {"ok": False, "code": "NOT_A_REAL_CODE"},
        {"ok": False, "code": 42},
    ]
    for bad_ret in malformed_returns:
        module, _ = _make_fake_native_module(verify_result_fn=lambda *_a, r=bad_ret: r)
        monkeypatch.setitem(sys.modules, "predictefy_exec_core", module)
        res = verify_market_execution_spec(env, {GOLDEN_KID: GOLDEN_JWK_X}, NOW_MS)
        assert not res.ok and res.code == "INVALID_SHAPE", f"accepted malformed native dict: {bad_ret!r}"

    # Valid native error codes pass through directly.
    for code in ("INVALID_SHAPE", "UNKNOWN_KID", "BAD_SIGNATURE", "EXPIRED", "NOT_YET_VALID"):
        module, _ = _make_fake_native_module(
            verify_result_fn=lambda *_a, c=code: {"ok": False, "code": c}
        )
        monkeypatch.setitem(sys.modules, "predictefy_exec_core", module)
        res = verify_market_execution_spec(env, {GOLDEN_KID: GOLDEN_JWK_X}, NOW_MS)
        assert not res.ok and res.code == code

    # NaN / Infinity / bool-as-int / float-as-now_ms / str envelope fail closed before calling native.
    module, stats = _make_fake_native_module()
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", module)
    for bad_env in (
        "str",
        json.dumps(env),
        {**env, "payload": _golden_payload(extra={"a": float("nan")})},
        {**env, "payload": _golden_payload(extra={"a": float("inf")})},
        {**env, "payload": _golden_payload(specSeq=True)},
        {**env, "payload": _golden_payload(feeRateBps=1.0)},
    ):
        assert verify_market_execution_spec(bad_env, {GOLDEN_KID: GOLDEN_JWK_X}, NOW_MS).code == "INVALID_SHAPE"
    for bad_clock in (True, 1.5, -1, 2**53):
        assert verify_market_execution_spec(env, {GOLDEN_KID: GOLDEN_JWK_X}, bad_clock).code == "INVALID_SHAPE"  # type: ignore[arg-type]
        assert verify_market_execution_spec(env, {GOLDEN_KID: GOLDEN_JWK_X}, NOW_MS, max_clock_skew_ms=bad_clock).code == "INVALID_SHAPE"  # type: ignore[arg-type]
    assert stats["fn_calls"] == []

    # VERIFIER_CLOSED / VERIFIER_BUSY map to MarketSpecError codes and never leak RuntimeError.
    def raise_closed(*_a: Any) -> Any:
        raise RuntimeError("VERIFIER_CLOSED")

    closed_mod, _ = _make_fake_native_module(verify_result_fn=raise_closed)
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", closed_mod)
    cache_closed = MarketSpecCache({GOLDEN_KID: GOLDEN_JWK_X}, lambda *_: env, now_ms=lambda: NOW_MS)
    with pytest.raises(MarketSpecError) as closed_err:
        cache_closed.get("venue_a", "m1", "o1")
    assert closed_err.value.code == "CACHE_CLOSED"
    cache_closed.close()

    def raise_busy(*_a: Any) -> Any:
        raise RuntimeError("VERIFIER_BUSY")

    busy_mod, _ = _make_fake_native_module(verify_result_fn=raise_busy)
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", busy_mod)
    cache_busy = MarketSpecCache({GOLDEN_KID: GOLDEN_JWK_X}, lambda *_: env, now_ms=lambda: NOW_MS)
    with pytest.raises(MarketSpecError) as busy_err:
        cache_busy.get("venue_a", "m1", "o1")
    assert busy_err.value.code == "CACHE_BUSY"
    cache_busy.close()

    # Worker close() while creator thread is blocked inside native verify() must not deadlock.
    in_verify = threading.Event()
    release_verify = threading.Event()

    def blocked_verify(*_a: Any) -> Any:
        in_verify.set()
        release_verify.wait(timeout=2.0)
        raise RuntimeError("VERIFIER_BUSY")

    race_mod, race_stats = _make_fake_native_module(verify_result_fn=blocked_verify)
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", race_mod)
    race_cache = MarketSpecCache({GOLDEN_KID: GOLDEN_JWK_X}, lambda *_: env, now_ms=lambda: NOW_MS)
    creator_tid = threading.get_ident()

    def close_from_worker() -> None:
        assert in_verify.wait(timeout=2.0)
        race_cache.close()
        release_verify.set()

    closer = threading.Thread(target=close_from_worker)
    closer.start()
    with pytest.raises(MarketSpecError) as race_err:
        race_cache.get("venue_a", "m1", "o1")
    closer.join()
    assert race_err.value.code == "CACHE_CLOSED"
    assert race_stats["close_tids"] == []
    race_cache.close()
    assert race_stats["close_tids"] == [creator_tid]

    # Unexpected native invocation exception falls back to pure Python cleanly.
    if _HAS_CRYPTO:
        def raise_unexpected(*_a: Any) -> Any:
            raise ValueError("unexpected")

        err_mod, _ = _make_fake_native_module(verify_result_fn=raise_unexpected)
        monkeypatch.setitem(sys.modules, "predictefy_exec_core", err_mod)
        assert verify_market_execution_spec(env, {GOLDEN_KID: GOLDEN_JWK_X}, NOW_MS).ok


def test_native_live_rust_parity() -> None:
    pytest.importorskip("predictefy_exec_core")
    env = _golden_envelope()
    res = verify_market_execution_spec(env, {GOLDEN_KID: GOLDEN_JWK_X}, NOW_MS, use_native=True)
    assert res.ok and res.payload is not None
    assert res.payload.spec_seq == 7

    tie_payload = _golden_payload(
        extra={
            "d": _f64_from_bits(0x444B_1AE4_D6E2_EF50),
            "b": _f64_from_bits(0xC30C_6BF5_2634_0002),
            "c": _f64_from_bits(0x0000_0000_0000_0001),
            "a": _f64_from_bits(0x430C_6BF5_2634_0002),
        }
    )
    tie_env = {"payload": tie_payload, "kid": GOLDEN_KID, "alg": "Ed25519", "sig": TIE_SIG}
    tie_res = verify_market_execution_spec(tie_env, {GOLDEN_KID: TIE_JWK_X}, NOW_MS, use_native=True)
    assert tie_res.ok

    worker_kid = "worker.ed25519"
    worker_pub_b64, worker_env = _sign_ed25519_envelope(
        b"\x42" * 32,
        _golden_payload(venue="venue_a", marketId="m2", outcomeId="o2"),
        worker_kid,
    )

    def fetch(venue: str, market_id: str, outcome_id: str) -> dict[str, Any]:
        if (venue, market_id, outcome_id) == ("venue_a", "m1", "o1"):
            return env
        if (venue, market_id, outcome_id) == ("venue_a", "m2", "o2"):
            return worker_env
        raise AssertionError(f"unexpected market fetch: {(venue, market_id, outcome_id)}")

    cache = MarketSpecCache(
        {GOLDEN_KID: GOLDEN_JWK_X, worker_kid: worker_pub_b64},
        fetch,
        now_ms=lambda: NOW_MS,
        use_native=True,
    )
    assert cache._native_verifier is not None
    assert cache.get("venue_a", "m1", "o1").spec_seq == 7
    worker_err: list[BaseException] = []

    def worker() -> None:
        try:
            assert cache.get("venue_a", "m2", "o2").market_id == "m2"
        except BaseException as exc:
            worker_err.append(exc)

    t = threading.Thread(target=worker)
    t.start()
    t.join()
    assert not worker_err
    cache.close()


def test_defaultdict_unknown_kid_rejected_on_native_and_python(monkeypatch: pytest.MonkeyPatch) -> None:
    module, stats = _make_fake_native_module()
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", module)

    unknown_env = {**_golden_envelope(), "kid": "unknown.kid"}
    dd_empty: defaultdict[str, str] = defaultdict(lambda: GOLDEN_JWK_X)

    # Standalone native path must reject unknown kid without invoking native binding.
    res_native = verify_market_execution_spec(unknown_env, dd_empty, NOW_MS, use_native=True)
    assert not res_native.ok and res_native.code == "UNKNOWN_KID"
    assert stats["fn_calls"] == []
    assert "unknown.kid" not in dd_empty

    # Standalone pure-Python path must reject unknown kid too.
    res_py = verify_market_execution_spec(
        unknown_env, dd_empty, NOW_MS, verifier=_rfc8032_verify, use_native=False
    )
    assert not res_py.ok and res_py.code == "UNKNOWN_KID"
    assert "unknown.kid" not in dd_empty
    if _HAS_CRYPTO:
        res_crypto = verify_market_execution_spec(unknown_env, dd_empty, NOW_MS, use_native=False)
        assert not res_crypto.ok and res_crypto.code == "UNKNOWN_KID"
        assert "unknown.kid" not in dd_empty

    # Explicitly present kid in defaultdict still verifies normally.
    dd_with_known: defaultdict[str, str] = defaultdict(lambda: GOLDEN_JWK_X)
    dd_with_known[GOLDEN_KID] = GOLDEN_JWK_X
    assert verify_market_execution_spec(
        _golden_envelope(), dd_with_known, NOW_MS, verifier=_rfc8032_verify, use_native=False
    ).ok
    assert verify_market_execution_spec(unknown_env, dd_with_known, NOW_MS, use_native=True).code == "UNKNOWN_KID"
    assert stats["fn_calls"] == []

    # MarketSpecCache with defaultdict must reject unknown kid on both native and pure-Python paths.
    cache_native = MarketSpecCache(dd_with_known, lambda *_: unknown_env, now_ms=lambda: NOW_MS, use_native=True)
    with pytest.raises(MarketSpecError) as native_err:
        cache_native.get("venue_a", "m1", "o1")
    assert native_err.value.code == "UNKNOWN_KID"
    assert stats["verifier_calls"] == []
    assert stats["fn_calls"] == []
    cache_native.close()

    cache_py = MarketSpecCache(
        dd_with_known, lambda *_: unknown_env, now_ms=lambda: NOW_MS, verifier=_rfc8032_verify, use_native=False
    )
    with pytest.raises(MarketSpecError) as py_err:
        cache_py.get("venue_a", "m1", "o1")
    assert py_err.value.code == "UNKNOWN_KID"
    cache_py.close()


def test_cache_key_snapshot_immutable_across_native_and_python(monkeypatch: pytest.MonkeyPatch) -> None:
    env = _golden_envelope()
    raw_key = base64.urlsafe_b64decode(GOLDEN_JWK_X + "=")

    # Mutating caller-owned bytearray after construction must not affect native or pure-Python fallback.
    mutable_buf = bytearray(raw_key)
    mutable_mv = memoryview(bytearray(raw_key))
    nested_list = ["a", "b"]
    mutable_jwk: dict[str, Any] = {"kty": "OKP", "x": GOLDEN_JWK_X, "nested": nested_list}

    module, stats = _make_fake_native_module()
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", module)

    cache_native = MarketSpecCache(
        {GOLDEN_KID: mutable_buf, "mv_kid": mutable_mv, "jwk_kid": mutable_jwk},
        lambda *_: env,
        now_ms=lambda: NOW_MS,
        use_native=True,
    )
    mutable_buf[:] = b"\x00" * 32
    bytearray_mv_backing = mutable_mv.obj
    assert isinstance(bytearray_mv_backing, bytearray)
    bytearray_mv_backing[:] = b"\x00" * 32
    mutable_jwk["x"] = "mutated"
    nested_list.append("mutated")

    assert type(cache_native._keys[GOLDEN_KID]) is bytes
    assert cache_native._keys[GOLDEN_KID] == raw_key
    assert stats["init_calls"][0][GOLDEN_KID] is cache_native._keys[GOLDEN_KID]
    assert type(cache_native._keys["mv_kid"]) is bytes
    assert cache_native._keys["mv_kid"] == raw_key
    assert stats["init_calls"][0]["mv_kid"] is cache_native._keys["mv_kid"]
    assert isinstance(cache_native._keys["jwk_kid"], MappingProxyType)
    assert cache_native._keys["jwk_kid"]["x"] == GOLDEN_JWK_X
    assert cache_native._keys["jwk_kid"]["nested"] == ("a", "b")
    assert cache_native.get("venue_a", "m1", "o1").spec_seq == 7
    cache_native.close()

    # Pure-Python custom verifier and fallback on unexpected native error see the same immutable snapshot.
    mutable_buf2 = bytearray(raw_key)
    cache_py = MarketSpecCache(
        {GOLDEN_KID: mutable_buf2},
        lambda *_: env,
        now_ms=lambda: NOW_MS,
        verifier=_rfc8032_verify,
        use_native=False,
    )
    mutable_buf2[:] = b"\x00" * 32
    assert cache_py.get("venue_a", "m1", "o1").spec_seq == 7
    cache_py.close()

    if _HAS_CRYPTO:
        def raise_boom(*_a: Any) -> Any:
            raise ValueError("native boom")

        boom_mod, _ = _make_fake_native_module(verify_result_fn=raise_boom)
        monkeypatch.setitem(sys.modules, "predictefy_exec_core", boom_mod)
        mutable_buf3 = bytearray(raw_key)
        cache_fb = MarketSpecCache({GOLDEN_KID: mutable_buf3}, lambda *_: env, now_ms=lambda: NOW_MS)
        mutable_buf3[:] = b"\x00" * 32
        assert cache_fb.get("venue_a", "m1", "o1").spec_seq == 7
        cache_fb.close()

        mutable_buf4 = bytearray(raw_key)
        cache_py_crypto = MarketSpecCache(
            {GOLDEN_KID: mutable_buf4}, lambda *_: env, now_ms=lambda: NOW_MS, use_native=False
        )
        mutable_buf4[:] = b"\x00" * 32
        assert cache_py_crypto.get("venue_a", "m1", "o1").spec_seq == 7
        cache_py_crypto.close()

    # Recycled thread ID (same get_ident(), different Thread object after creator exited)
    # must not touch the unsendable creator-thread MarketSpecVerifier.
    tid_mod, tid_stats = _make_fake_native_module()
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", tid_mod)
    real_get_ident = threading.get_ident
    created: list[tuple[int, MarketSpecCache]] = []

    def create_cache_on_thread() -> None:
        c = MarketSpecCache({GOLDEN_KID: GOLDEN_JWK_X}, lambda *_: env, now_ms=lambda: NOW_MS)
        created.append((real_get_ident(), c))

    ct = threading.Thread(target=create_cache_on_thread)
    ct.start()
    ct.join()
    creator_tid, tid_cache = created[0]
    assert isinstance(tid_cache._creator_thread, threading.Thread)
    assert tid_cache._creator_thread is ct
    assert not ct.is_alive()

    worker_err: list[BaseException] = []

    def spoofed_tid_worker() -> None:
        monkeypatch.setattr(threading, "get_ident", lambda: creator_tid)
        try:
            assert tid_cache.get("venue_a", "m1", "o1").spec_seq == 7
            tid_cache.close()
        except BaseException as exc:
            worker_err.append(exc)
        finally:
            monkeypatch.setattr(threading, "get_ident", real_get_ident)

    wt = threading.Thread(target=spoofed_tid_worker)
    wt.start()
    wt.join()
    assert not worker_err
    assert tid_stats["verifier_calls"] == []
    assert len(tid_stats["fn_calls"]) == 1
    assert tid_stats["close_tids"] == []
    assert tid_cache._native_verifier is not None
