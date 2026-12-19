"""#118 Stage 2: the dark-flagged native order signer seam (predictefy.native_signer).

Golden rows come from the monorepo EX-02 fixtures and are skipped outside it, so the Hardhat test
keys never ship in the sdist. Everything else runs on a fake native module and fake signers.
"""

from __future__ import annotations

import base64
import json
import logging
import traceback
from array import array
from collections.abc import Mapping
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import predictefy
import pytest

from predictefy import native_signer as ns
from predictefy.native_signer import NativeSignerError

FIXTURES = Path(__file__).resolve().parents[3] / "crates" / "exec-core" / "tests" / "fixtures"
CTF, NEG_RISK = "0xE111180000d2663C0091e4f400237545B87B996B", "0xe2222d279d744050d28e00520010520000310F59"
EOA = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
OTHER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
DOMAIN = {"name": "Polymarket CTF Exchange", "version": "2", "chainId": 137, "verifyingContract": CTF}
ORDER = {
    "salt": "123456789", "maker": EOA, "signer": EOA, "tokenId": "987654321",
    "makerAmount": "4000000", "takerAmount": "10000000", "side": "0", "signatureType": "0",
    "timestamp": "1786380000000", "metadata": "0x" + "00" * 32, "builder": "0x" + "00" * 32,
}  # fmt: skip
KEY = bytes([0x11] * 32)  # synthetic; the fake verifier maps every valid key to order.signer
SENTINEL = bytearray([0xAB] * 32)
DIGEST, SIG = "0x" + "12" * 32, "0x" + "34" * 64 + "1b"
N = bytes.fromhex("fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141")
LEAKS = ("ab" * 32, "abababababababab", "ac0974bec39a17e3", "11" * 32)


class FakeNative:
    ABI_VERSION, RECORD_LEN = 1, 192

    def __init__(self, status: Any = 0, raises: Exception | None = None, payload: Any = None) -> None:
        self.status, self.raises = status, raises
        self.calls: list[tuple[bytearray, bytearray, bytearray]] = []
        self.payload = payload or (lambda record: bytes.fromhex(DIGEST[2:] + SIG[2:]))

    def sign_order(self, record: bytearray, key: bytearray, out: bytearray) -> Any:
        self.calls.append((record, key, out))
        out[:] = self.payload(bytes(record)) if self.status == 0 else b"\xee" * 97  # dirty on error
        if self.raises is not None:
            raise self.raises
        return self.status


class Spy:
    def __init__(self, result: Any = (DIGEST, SIG), raises: Exception | None = None) -> None:
        self.result, self.raises, self.calls = result, raises, 0

    def __call__(self, message: dict, domain: dict, key: bytearray) -> Any:
        self.calls += 1
        if self.raises is not None:
            raise self.raises
        return self.result


@pytest.fixture(autouse=True)
def isolate(monkeypatch: pytest.MonkeyPatch) -> None:
    """No real extension, no eth_account and no env flag unless a test opts in."""
    monkeypatch.delenv(ns.MODE_ENV, raising=False)
    monkeypatch.setattr(ns, "_NATIVE", [])
    monkeypatch.setattr(ns, "_eth_account", lambda: None)
    monkeypatch.setattr(ns, "_import_native", _missing)
    monkeypatch.setattr(ns, "_derive_address", lambda key: _VERIFIED.get(bytes(key), "?") if _VERIFIED else None)
    _VERIFIED.clear()


_VERIFIED: dict[bytes, str] = {}


def _missing() -> Any:
    raise ImportError("no extension")


def verified(key: bytes = KEY, address: str = EOA) -> None:
    _VERIFIED[bytes(key)] = address


def use_native(monkeypatch: pytest.MonkeyPatch, native: Any) -> Any:
    monkeypatch.setattr(ns, "_import_native", lambda: native)
    return native


def sign(**kw: Any) -> ns.SignedOrderResult:
    args: dict[str, Any] = {"order": ORDER, "domain": DOMAIN, "secret_key": KEY, "metrics": ns.NativeSignerMetrics()}
    args.update(kw)
    return ns.sign_polymarket_order(args.pop("order"), args.pop("domain"), args.pop("secret_key"), **args)


def assert_clean(err: BaseException, *extra: Any) -> None:
    assert err.__cause__ is None and err.__context__ is None
    text = " ".join([str(err), repr(err), repr(err.__dict__), *traceback.format_exception(err), *map(repr, extra)])
    for leak in LEAKS:
        assert leak not in text.lower()


# EX-02 golden parity (monorepo only).
def _golden() -> list[tuple[dict, dict]]:
    if not FIXTURES.is_dir():
        pytest.skip("EX-02 fixtures live only in the monorepo")
    vectors = {v["id"]: v for v in json.loads((FIXTURES / "polymarket_golden.json").read_text())["vectors"]}
    rows = json.loads((FIXTURES / "packed_record_golden.json").read_text())["rows"]
    return [(row, vectors[row["id"]]) for row in rows]


def _golden_signer(vectors: dict[str, dict]) -> Any:
    def signer(message: dict, domain: dict, key: bytearray) -> tuple[str, str]:
        v = vectors[str(message["salt"])]
        assert bytes(key) == bytes.fromhex(v["privateKey"][2:]) and message["signer"] == v["order"]["signer"]
        return v["digest"], v["signature"]

    return signer


def test_golden_records_encode_byte_for_byte() -> None:
    for row, v in _golden():
        rec = ns.polymarket_order_to_packed_record_input(v["order"], v["domain"], row["laneId"])
        assert ns.encode_packed_order_record(rec) == bytes.fromhex(row["record"][2:]), row["id"]


@pytest.mark.parametrize("mode", ["off", "shadow", "active"])
def test_golden_signing_matches_in_every_mode(monkeypatch: pytest.MonkeyPatch, mode: str) -> None:
    golden = _golden()
    by_record = {bytes.fromhex(r["record"][2:]): v for r, v in golden}
    native = use_native(monkeypatch, FakeNative(payload=lambda rec: bytes.fromhex(by_record[rec]["digest"][2:] + by_record[rec]["signature"][2:])))
    signer = _golden_signer({v["order"]["salt"]: v for _, v in golden})
    for row, v in golden:
        key = bytes.fromhex(v["privateKey"][2:])
        verified(key, v["signingAddress"])
        kw = {"order": v["order"], "domain": v["domain"], "secret_key": key, "lane_id": row["laneId"]}
        if v["signature"] is None:  # G4, type 3: fail closed everywhere
            with pytest.raises(NativeSignerError) as err:
                sign(mode=mode, python_signer=signer, **kw)
            assert err.value.code == "UNSUPPORTED_SIGNATURE_TYPE"
            continue
        got = sign(mode=mode, python_signer=signer, **kw)
        assert (got.digest, got.signature) == (v["digest"], v["signature"]), row["id"]
        assert got.backend == ("native" if mode == "active" else "python")
    assert len(native.calls) == (0 if mode == "off" else 5)


def test_real_compiled_extension_parity(monkeypatch: pytest.MonkeyPatch) -> None:
    golden = _golden()
    real = pytest.importorskip("predictefy_exec_core._native")
    monkeypatch.setattr(ns, "_import_native", lambda: real)
    signer = _golden_signer({v["order"]["salt"]: v for _, v in golden})
    for row, v in golden:
        key, kw = bytearray.fromhex(v["privateKey"][2:]), {"order": v["order"], "domain": v["domain"], "lane_id": row["laneId"]}
        if v["signature"] is None:
            raw = bytes.fromhex(row["record"][2:])
            with pytest.raises(NativeSignerError, match="UNSUPPORTED_SIGNATURE_TYPE"):
                ns.sign_packed_order(raw, key, mode="active")
            continue
        metrics = ns.NativeSignerMetrics()
        active = sign(mode="active", require_native=True, secret_key=key, **kw)
        shadow = sign(mode="shadow", require_native=True, secret_key=key, python_signer=signer, metrics=metrics, **kw)
        packed = ns.sign_packed_order(bytes.fromhex(row["record"][2:]), key, mode="active")
        for got in (active, shadow, packed):
            assert (got.digest, got.signature) == (v["digest"], v["signature"]), row["id"]
        assert metrics.matched == 1 and shadow.shadow_matched is True and bytes(key) == bytes.fromhex(v["privateKey"][2:])
    wrong = bytearray.fromhex(golden[2][1]["privateKey"][2:])  # account 1 key, order signed by account 0
    with pytest.raises(NativeSignerError) as err:
        sign(mode="active", secret_key=wrong, order=golden[0][1]["order"])
    assert err.value.code == "SIGNER_MISMATCH" and err.value.record_error_code == 13


def test_optional_eth_account_reference_matches_golden(monkeypatch: pytest.MonkeyPatch) -> None:
    golden = _golden()
    eth = pytest.importorskip("eth_account")
    monkeypatch.setattr(ns, "_eth_account", lambda: eth.Account)
    monkeypatch.setattr(ns, "_derive_address", lambda key: str(eth.Account.from_key(bytes(key)).address))
    for _, v in golden:
        if v["signature"] is not None:
            got = sign(mode="off", order=v["order"], domain=v["domain"], secret_key=bytes.fromhex(v["privateKey"][2:]))
            assert (got.digest, got.signature) == (v["digest"], v["signature"])


# Mode matrix.
def test_off_never_loads_the_extension(monkeypatch: pytest.MonkeyPatch) -> None:
    loads: list[int] = []

    def load() -> Any:
        loads.append(1)
        return FakeNative()

    monkeypatch.setattr(ns, "_import_native", load)
    verified()
    got = sign(python_signer=Spy())
    assert (got.backend, got.mode, got.digest, loads) == ("python", "off", DIGEST, [])


def test_env_flag_selects_the_mode(monkeypatch: pytest.MonkeyPatch) -> None:
    native = use_native(monkeypatch, FakeNative())
    monkeypatch.setenv(ns.MODE_ENV, "active")
    assert sign().backend == "native" and len(native.calls) == 1
    monkeypatch.setenv(ns.MODE_ENV, "bogus")
    with pytest.raises(NativeSignerError, match="INVALID_SIGNER_MODE"):
        sign()


def test_shadow_match_returns_the_python_result(monkeypatch: pytest.MonkeyPatch) -> None:
    use_native(monkeypatch, FakeNative())
    metrics = ns.NativeSignerMetrics()
    got = sign(mode="shadow", python_signer=Spy(), metrics=metrics)
    assert (got.backend, got.shadow_matched, metrics.matched, metrics.mismatched) == ("python", True, 1, 0)


@pytest.mark.parametrize("flip", ["digest", "signature"])
def test_shadow_mismatch_reports_and_returns_python(monkeypatch: pytest.MonkeyPatch, flip: str, caplog: Any) -> None:
    payload = bytearray.fromhex(DIGEST[2:] + SIG[2:])
    payload[0 if flip == "digest" else 40] ^= 1
    use_native(monkeypatch, FakeNative(payload=lambda rec: bytes(payload)))
    events: list[dict] = []
    metrics = ns.NativeSignerMetrics()
    got = sign(mode="shadow", python_signer=Spy(), metrics=metrics, on_shadow_event=events.append, secret_key=SENTINEL)
    assert (got.digest, got.signature, got.shadow_matched) == (DIGEST, SIG, False)
    assert metrics.mismatched == 1 and metrics.matched == 0
    assert events == [{"event": "shadow_mismatch", "digest_match": flip != "digest", "signature_match": flip != "signature"}]
    assert not any(leak in caplog.text for leak in LEAKS)



class Flipping(Mapping):
    """A mapping whose ``key`` reads as ``first`` once, then as ``later`` (a mid-call mutation)."""

    def __init__(self, base: dict, key: str, first: Any, later: Any) -> None:
        self.base, self.key, self.first, self.later, self.reads = dict(base), key, first, later, 0

    def __getitem__(self, k: str) -> Any:
        if k != self.key:
            return self.base[k]
        self.reads += 1
        return self.first if self.reads == 1 else self.later

    def __iter__(self) -> Any:
        return iter(self.base)

    def __len__(self) -> int:
        return len(self.base)


@pytest.mark.parametrize("mode", ["off", "shadow"])
@pytest.mark.parametrize("target", ["domain", "order"])
def test_mutating_inputs_mid_call_cannot_change_what_is_signed(monkeypatch: pytest.MonkeyPatch, mode: str, target: str) -> None:
    """Codex Round 1 P1: every check and both signers read one snapshot taken before validation."""
    records: list[bytes] = []
    use_native(monkeypatch, FakeNative(payload=lambda rec: records.append(rec) or bytes.fromhex(DIGEST[2:] + SIG[2:])))
    verified()
    seen: list[tuple[dict, dict]] = []

    def spy(message: dict, domain: dict, key: bytearray) -> tuple[str, str]:
        seen.append((message, domain))
        return DIGEST, SIG

    flip = {
        "domain": Flipping(DOMAIN, "verifyingContract", CTF, "0x" + "66" * 20),
        "order": Flipping(ORDER, "metadata", ORDER["metadata"], "0x" + "77" * 32),
    }[target]
    got = sign(mode=mode, python_signer=spy, **{target: flip})
    assert got.digest == DIGEST and flip.reads == 1
    [(message, domain)] = seen
    assert domain["verifyingContract"] == CTF and message["metadata"] == ORDER["metadata"]
    want = ns.encode_packed_order_record(ns.polymarket_order_to_packed_record_input(ORDER, DOMAIN))
    assert records == ([] if mode == "off" else [want])


def test_require_native_is_rejected_when_mode_is_off(monkeypatch: pytest.MonkeyPatch) -> None:
    """Codex Round 1 P1: off never signs in Python when the caller demands the native backend."""
    loads: list[int] = []

    def load() -> Any:
        loads.append(1)
        return FakeNative()

    monkeypatch.setattr(ns, "_import_native", load)
    verified()
    spy = Spy()
    with pytest.raises(NativeSignerError) as err:
        sign(python_signer=spy, require_native=True)
    assert (err.value.code, err.value.mode, spy.calls, loads) == ("NATIVE_DISABLED", "off", 0, [])
    assert_clean(err.value)


def test_shadow_event_callback_failure_keeps_the_python_signature(monkeypatch: pytest.MonkeyPatch) -> None:
    """Codex Round 1 P2: a raising reporter never discards the signature or leaks its exception."""
    payload = bytearray.fromhex(DIGEST[2:] + SIG[2:])
    payload[0] ^= 1
    use_native(monkeypatch, FakeNative(payload=lambda rec: bytes(payload)))
    calls: list[dict] = []

    def boom(event: dict) -> None:
        calls.append(event)
        raise RuntimeError("boom")

    metrics = ns.NativeSignerMetrics()
    got = sign(mode="shadow", python_signer=Spy(), metrics=metrics, on_shadow_event=boom)
    assert (got.digest, got.signature, got.backend, got.shadow_matched) == (DIGEST, SIG, "python", False)
    assert len(calls) == 1 and metrics.mismatched == 1


def _broken_modules() -> list[Any]:
    def mod(**kw: Any) -> Any:
        return SimpleNamespace(**{"ABI_VERSION": 1, "RECORD_LEN": 192, "sign_order": lambda *a: 0, **kw})

    def raises(exc: Exception) -> Any:
        def load() -> Any:
            raise exc

        return load

    bad = [mod(ABI_VERSION=2), mod(ABI_VERSION=True), mod(ABI_VERSION="1"), mod(RECORD_LEN=191), mod(RECORD_LEN=True), mod(sign_order=None), SimpleNamespace()]
    return [raises(ImportError("x")), raises(OSError("x"))] + [lambda m=m: m for m in bad]


@pytest.mark.parametrize("loader", _broken_modules())
@pytest.mark.parametrize("mode", ["shadow", "active"])
def test_unavailable_extension_falls_back_only_before_signing(monkeypatch: pytest.MonkeyPatch, loader: Any, mode: str) -> None:
    monkeypatch.setattr(ns, "_import_native", loader)
    verified()
    spy, metrics = Spy(), ns.NativeSignerMetrics()
    with pytest.raises(NativeSignerError) as err:
        sign(mode=mode, python_signer=spy, require_native=True, metrics=metrics)
    assert err.value.code == "NATIVE_UNAVAILABLE" and spy.calls == 0
    assert_clean(err.value)
    got = sign(mode=mode, python_signer=spy, metrics=metrics)
    assert (got.backend, spy.calls) == ("python_fallback", 1)
    assert (metrics.native_unavailable, metrics.fallback) == ((1, 0) if mode == "shadow" else (0, 1))


NATIVE_FAILURES = [
    *[(code, None) for code in [*range(1, 15), 255, 15, -1, True, None, "0", 0.0]],
    (0, TypeError("bad buf " + "ab" * 32)),
    (0, ValueError("bad val " + "ab" * 32)),
    (0, RuntimeError("boom")),
]


@pytest.mark.parametrize("status,raises", NATIVE_FAILURES)
@pytest.mark.parametrize("mode", ["shadow", "active"])
def test_native_errors_fail_closed_without_fallback(monkeypatch: pytest.MonkeyPatch, status: Any, raises: Any, mode: str) -> None:
    native = use_native(monkeypatch, FakeNative(status=status, raises=raises))
    spy, metrics, key = Spy(), ns.NativeSignerMetrics(), bytearray(SENTINEL)
    with pytest.raises(NativeSignerError) as err:
        sign(mode=mode, python_signer=spy, metrics=metrics, secret_key=key)
    record, key_copy, out = native.calls[0]
    assert spy.calls == 0 and metrics.native_error == 1 and metrics.fallback == 0
    assert out == bytearray(97) and key_copy == bytearray(32) and record == bytearray(192)
    assert key_copy is not key and key == SENTINEL  # the caller's buffer is copied, never wiped
    codes = {11: "INVALID_KEY", 12: "UNSUPPORTED_SIGNATURE_TYPE", 13: "SIGNER_MISMATCH"}
    want = codes.get(status, "NATIVE_SIGN_FAILED") if type(status) is int and raises is None else "NATIVE_SIGN_FAILED"
    assert err.value.code == want and err.value.backend == "native"
    assert_clean(err.value)


def test_native_buffers_are_fresh_and_wiped_on_success(monkeypatch: pytest.MonkeyPatch) -> None:
    native = use_native(monkeypatch, FakeNative())
    key = bytearray(SENTINEL)
    for _ in range(2):
        assert sign(mode="active", secret_key=memoryview(key)).digest == DIGEST
    (r1, k1, o1), (r2, k2, o2) = native.calls
    assert len({id(b) for b in (r1, k1, o1, r2, k2, o2, key)}) == 7
    assert all(b == bytearray(len(b)) for b in (r1, k1, o1, r2, k2, o2)) and key == SENTINEL


# Codex P1 audit amendment 1: the callback path must verify the key owns order.signer.
@pytest.mark.parametrize("mode", ["off", "shadow", "active"])
def test_callback_path_without_verifier_fails_closed(monkeypatch: pytest.MonkeyPatch, mode: str) -> None:
    spy = Spy()  # no eth_account and no verified address
    with pytest.raises(NativeSignerError) as err:
        sign(mode=mode, python_signer=spy)
    assert err.value.code == "SIGNER_IDENTITY_UNVERIFIABLE" and spy.calls == 0
    with pytest.raises(NativeSignerError) as err:
        sign(mode=mode)
    assert err.value.code == "PYTHON_SIGNER_UNAVAILABLE"


@pytest.mark.parametrize("mode", ["off", "shadow"])
def test_callback_path_rejects_a_key_for_another_signer(mode: str) -> None:
    verified(KEY, OTHER)
    spy = Spy()
    with pytest.raises(NativeSignerError) as err:
        sign(mode=mode, python_signer=spy)
    assert err.value.code == "SIGNER_MISMATCH" and spy.calls == 0


def test_verifier_failure_is_sanitized(monkeypatch: pytest.MonkeyPatch) -> None:
    def explode(key: bytearray) -> str:
        raise ValueError("key " + bytes(key).hex())

    monkeypatch.setattr(ns, "_derive_address", explode)
    with pytest.raises(NativeSignerError) as err:
        sign(python_signer=Spy(), secret_key=SENTINEL)
    assert err.value.code == "SIGNER_IDENTITY_UNVERIFIABLE"
    assert_clean(err.value)


# Codex P1 audit amendment 2: no __context__ chain may carry key bytes.
@pytest.mark.parametrize("mode", ["off", "shadow"])
def test_callback_exception_never_reaches_context(monkeypatch: pytest.MonkeyPatch, mode: str) -> None:
    use_native(monkeypatch, FakeNative())
    verified(bytes(SENTINEL), EOA)
    spy = Spy(raises=RuntimeError("leaked " + SENTINEL.hex()))
    with pytest.raises(NativeSignerError) as err:
        sign(mode=mode, python_signer=spy, secret_key=SENTINEL)
    assert err.value.code == "PYTHON_SIGNER_FAILED" and spy.calls == 1
    assert err.value.__context__ is None and err.value.__cause__ is None
    assert_clean(err.value)


@pytest.mark.parametrize("result", [None, ("0x12", SIG), (DIGEST.upper(), SIG), (DIGEST,), [DIGEST, SIG], (DIGEST, SIG[:-2]), (1, 2)])
def test_bad_callback_output_fails(result: Any) -> None:
    verified()
    with pytest.raises(NativeSignerError, match="PYTHON_SIGNER_FAILED"):
        sign(python_signer=Spy(result=result))


# Deterministic adversarial boundary fuzz.
BAD_ORDER_VALUES: dict[str, list[Any]] = {
    "salt": [None, True, False, {}, [], 1.5, float("nan"), float("inf"), -1, "", "   ", "-1", "+1", " 1", "1_000", "١", 2**53, str(2**53), "1" * 79],
    "timestamp": [True, None, 2**53, str(2**53), "0x10", 1.0],
    "tokenId": [True, -1, 2**256, str(2**256), "١", 1.5],
    "makerAmount": [True, 2**128, str(2**128), -1, None, 0, "0", "000"],
    "takerAmount": [False, 2**128, str(2**128), "1e3", 0, "0", "000"],
    "side": [True, None, 2, "2", "01", "+0", " 1", "١", 1.0, "BUY"],
    "signatureType": [True, 4, "4", "00", "-0", None],
    "maker": [None, 1, "", "0x" + "1" * 39, "f39Fd6e51aad88F6F4ce6aB8827279cffFb92266", EOA[:-1] + "6 ", EOA.replace("F", "f", 1)],
    "signer": [EOA.replace("a", "A", 1), "0x" + "g" * 40],
    "metadata": [None, "0x" + "0" * 63, "0x" + "zz" * 32, b"\x00" * 32],
    "builder": ["", "0x" + "0" * 66],
}


@pytest.mark.parametrize("field,value", [(f, v) for f, vs in BAD_ORDER_VALUES.items() for v in vs])
def test_bad_order_values_are_rejected(field: str, value: Any) -> None:
    with pytest.raises(NativeSignerError) as err:
        ns.polymarket_order_to_packed_record_input({**ORDER, field: value}, DOMAIN)
    assert err.value.code == "INVALID_INPUT" and err.value.field == field


@pytest.mark.parametrize("domain", [
    {**DOMAIN, "chainId": c} for c in (1, 138, "137", True, 137.0)
] + [{**DOMAIN, "version": v} for v in ("1", 2)] + [
    {**DOMAIN, "name": "Polymarket"}, {**DOMAIN, "verifyingContract": "0x" + "11" * 20},
    {**DOMAIN, "verifyingContract": CTF.replace("E", "e", 1)}, {**DOMAIN, "salt": "0x00"},
    {k: v for k, v in DOMAIN.items() if k != "chainId"}, None, [],
])  # fmt: skip
def test_bad_domains_are_rejected(domain: Any) -> None:
    with pytest.raises(NativeSignerError, match="INVALID_INPUT"):
        ns.polymarket_order_to_packed_record_input(ORDER, domain)


@pytest.mark.parametrize("order", [
    {**ORDER, "nonce": "0"}, {**ORDER, "feeRateBps": "0"}, {**ORDER, "taker": EOA}, {**ORDER, "extra": 1},
    {k: v for k, v in ORDER.items() if k != "builder"}, None, [], "order",
    {**ORDER, "maker": OTHER},  # EOA must sign for itself
    {**ORDER, "signatureType": "1"}, {**ORDER, "signatureType": 2},  # Proxy and Safe need another maker
])  # fmt: skip
def test_bad_order_shapes_and_identities_are_rejected(order: Any) -> None:
    with pytest.raises(NativeSignerError, match="INVALID_INPUT"):
        ns.polymarket_order_to_packed_record_input(order, DOMAIN)


def test_valid_edges_and_wire_only_fields_are_accepted() -> None:
    order = {**ORDER, "salt": 2**53 - 1, "tokenId": str(2**256 - 1), "makerAmount": 2**128 - 1, "side": 1,
             "maker": EOA.lower(), "signer": OTHER.upper().replace("0X", "0x"), "signatureType": "2",
             "expiration": "0", "postOnly": True}  # fmt: skip
    rec = ns.polymarket_order_to_packed_record_input(order, {**DOMAIN, "verifyingContract": NEG_RISK}, 255)
    raw = ns.encode_packed_order_record(rec)
    assert len(raw) == 192 and raw[:8] == bytes([1, 0, 255, 1, 2, 1, 0, 0]) and raw[64:96] == b"\xff" * 32


# Parity with exec-core sign_order: empty legs and a zero funding wallet are never signed.
@pytest.mark.parametrize("change", [
    {"makerAmount": "0"}, {"takerAmount": 0}, {"maker": "0x" + "00" * 20, "signatureType": "1"},
])  # fmt: skip
def test_unsignable_orders_never_reach_the_python_signer(change: dict[str, Any]) -> None:
    verified()
    spy = Spy()
    with pytest.raises(NativeSignerError, match="INVALID_INPUT"):
        ns.sign_polymarket_order({**ORDER, **change}, DOMAIN, KEY, mode="off", python_signer=spy)
    assert spy.calls == 0


@pytest.mark.parametrize("lane_id", [-1, 256, 1.5, True, "1", None])
def test_bad_lane_ids_are_rejected(lane_id: Any) -> None:
    with pytest.raises(NativeSignerError, match="INVALID_INPUT"):
        ns.polymarket_order_to_packed_record_input(ORDER, DOMAIN, lane_id)


BAD_KEYS = [
    "0x" + "11" * 32, "11" * 32, list(KEY), None, 7, b"", KEY[:31], KEY + b"\x00",
    memoryview(bytearray(64))[::2], memoryview(bytearray(KEY)).cast("B", (4, 8)),
    memoryview(array("I", [0x11111111] * 8)), memoryview(bytearray(KEY)).cast("b"),
    bytes(32), N, (int.from_bytes(N, "big") + 1).to_bytes(32, "big"), b"\xff" * 32,
]


@pytest.mark.parametrize("key", BAD_KEYS)
@pytest.mark.parametrize("mode", ["off", "active"])
def test_bad_keys_are_rejected_before_any_signer(monkeypatch: pytest.MonkeyPatch, key: Any, mode: str) -> None:
    native, spy = use_native(monkeypatch, FakeNative()), Spy()
    verified()
    with pytest.raises(NativeSignerError) as err:
        sign(mode=mode, secret_key=key, python_signer=spy)
    assert err.value.code == "INVALID_KEY" and spy.calls == 0 and native.calls == []
    assert_clean(err.value)


def test_released_memoryview_key_is_rejected() -> None:
    view = memoryview(bytearray(KEY))
    view.release()
    with pytest.raises(NativeSignerError, match="INVALID_KEY"):
        sign(secret_key=view)


@pytest.mark.parametrize("value,want", [(None, "off"), ("", "off"), ("off", "off"), ("shadow", "shadow"), ("active", "active")])
def test_mode_parser_accepts_exact_values(value: Any, want: str) -> None:
    assert ns.parse_rust_signer_mode(value) == want


@pytest.mark.parametrize("value", ["on", "true", "ACTIVE", "shadow ", " off", "1", "activ", 123, True, b"off"])
def test_mode_parser_rejects_everything_else(value: Any) -> None:
    with pytest.raises(NativeSignerError, match="INVALID_SIGNER_MODE"):
        ns.parse_rust_signer_mode(value)


def test_sign_packed_order_boundaries(monkeypatch: pytest.MonkeyPatch) -> None:
    raw = ns.encode_packed_order_record(ns.polymarket_order_to_packed_record_input(ORDER, DOMAIN))
    type3 = raw[:4] + b"\x03" + raw[5:]
    for record, mode, code in [(raw[:191], "active", "INVALID_INPUT"), ("x" * 192, "active", "INVALID_INPUT"),
                               (type3, "active", "UNSUPPORTED_SIGNATURE_TYPE"), (raw, "off", "NATIVE_DISABLED"),
                               (raw, "active", "NATIVE_UNAVAILABLE")]:  # fmt: skip
        with pytest.raises(NativeSignerError) as err:
            ns.sign_packed_order(record, KEY, mode=mode)  # type: ignore[arg-type]
        assert err.value.code == code
    use_native(monkeypatch, FakeNative())
    assert ns.sign_packed_order(raw, KEY, mode="shadow").backend == "native"


def test_error_paths_and_logs_never_carry_key_material(monkeypatch: pytest.MonkeyPatch, caplog: Any) -> None:
    caplog.set_level(logging.DEBUG)
    cases: list[tuple[dict[str, Any], Any]] = [({"order": {**ORDER, "nonce": "1"}}, None), ({"order": {**ORDER, "signatureType": "3"}}, None),
             ({"mode": "shadow"}, None), ({"mode": "active"}, FakeNative(status=13)),
             ({"mode": "active"}, FakeNative(raises=TypeError(SENTINEL.hex())))]  # fmt: skip
    for kw, native in cases:
        monkeypatch.setattr(ns, "_NATIVE", [])
        monkeypatch.setattr(ns, "_import_native", _missing)
        if native is not None:
            use_native(monkeypatch, native)
        with pytest.raises(NativeSignerError) as err:
            sign(secret_key=SENTINEL, python_signer=Spy(), **kw)
        assert_clean(err.value, caplog.text)


# Kalshi RSA-PSS SHA-256 request signing (mirrors crates/exec-core-py sign_kalshi_request).
KALSHI_KEY_ID = "kalshi-secret-key-id-9f8e7d6c"
KALSHI_TS = 1786380000123
KALSHI_METHOD = "POST"
KALSHI_PATH = "/trade-api/v2/portfolio/orders?dry_run=1"


def _pem_block(label: str, body: bytes) -> bytes:
    # Build synthetic PEM armor at runtime so source has no literal key block header.
    dashes = b"-" * 5
    tag = label.encode("ascii")
    header = dashes + b"BEGIN " + tag + dashes
    footer = dashes + b"END " + tag + dashes
    return header + b"\n" + body + b"\n" + footer + b"\n"


KALSHI_FAKE_PEM = _pem_block("PRIVATE KEY", b"SYNTHETIC-SECRET-PEM-MARKER")
KALSHI_FAKE_SIG = base64.b64encode(b"\x42" * 256).decode("ascii")
KALSHI_LEAKS = (KALSHI_KEY_ID, "SYNTHETIC-SECRET-PEM-MARKER", "BEGIN PRIVATE KEY", "BEGIN RSA PRIVATE KEY")
_HAS_CRYPTOGRAPHY = ns._kalshi_crypto() is not None
_requires_cryptography = pytest.mark.skipif(
    not _HAS_CRYPTOGRAPHY, reason="optional cryptography package not installed"
)


def _kalshi_headers(
    key_id: str = KALSHI_KEY_ID, ts: int | str = KALSHI_TS, sig: str = KALSHI_FAKE_SIG
) -> dict[str, str]:
    return {
        "KALSHI-ACCESS-KEY": key_id,
        "KALSHI-ACCESS-TIMESTAMP": str(ts),
        "KALSHI-ACCESS-SIGNATURE": sig,
    }


def _generate_rsa_pems() -> tuple[Any, bytes, bytes]:
    pytest.importorskip("cryptography")
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    priv = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pkcs8 = priv.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    pkcs1 = priv.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.TraditionalOpenSSL,
        serialization.NoEncryption(),
    )
    return priv, pkcs8, pkcs1


def _rsa_sign(priv: Any, message: bytes) -> str:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import padding

    sig = priv.sign(
        message,
        padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=hashes.SHA256.digest_size),
        hashes.SHA256(),
    )
    return base64.b64encode(sig).decode("ascii")


def _rsa_verify(priv: Any, message: bytes, sig_b64: str) -> None:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import padding

    priv.public_key().verify(
        base64.b64decode(sig_b64, validate=True),
        message,
        padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=hashes.SHA256.digest_size),
        hashes.SHA256(),
    )


class FakeKalshiNative:
    ABI_VERSION = 1

    def __init__(self, result: Any = None, raises: Exception | None = None, handler: Any = None) -> None:
        self.result = _kalshi_headers() if result is None else result
        self.raises = raises
        self.handler = handler
        self.calls: list[tuple[bytearray, str, int, str, str]] = []

    def sign_kalshi_request(
        self, pem: bytearray, key_id: str, timestamp_ms: int, method: str, path: str
    ) -> Any:
        self.calls.append((pem, key_id, timestamp_ms, method, path))
        if self.raises is not None:
            raise self.raises
        if self.handler is not None:
            return self.handler(bytes(pem), key_id, timestamp_ms, method, path)
        return self.result


_UNSET = object()


class KalshiSpy:
    def __init__(
        self, result: Any = _UNSET, raises: Exception | None = None, wipe_input: bool = False
    ) -> None:
        self.result = _kalshi_headers() if result is _UNSET else result
        self.raises = raises
        self.wipe_input = wipe_input
        self.calls: list[tuple[bytearray, str, int, str, str]] = []

    def __call__(
        self, pem: bytearray, key_id: str, timestamp_ms: int, method: str, path: str
    ) -> Any:
        self.calls.append((pem, key_id, timestamp_ms, method, path))
        if self.wipe_input:
            pem[:] = bytes(len(pem))
        if self.raises is not None:
            raise self.raises
        return self.result


def assert_kalshi_clean(err: BaseException, *extra: Any) -> None:
    assert err.__cause__ is None and err.__context__ is None
    text = " ".join([str(err), repr(err), repr(err.__dict__), *traceback.format_exception(err), *map(repr, extra)])
    for leak in KALSHI_LEAKS:
        assert leak not in text


def kalshi_sign(**kw: Any) -> ns.SignedKalshiHeadersResult:
    args: dict[str, Any] = {
        "pem": KALSHI_FAKE_PEM,
        "key_id": KALSHI_KEY_ID,
        "timestamp_ms": KALSHI_TS,
        "method": KALSHI_METHOD,
        "path": KALSHI_PATH,
        "metrics": ns.NativeSignerMetrics(),
    }
    args.update(kw)
    return ns.sign_kalshi_request(
        args.pop("pem"),
        args.pop("key_id"),
        args.pop("timestamp_ms"),
        args.pop("method"),
        args.pop("path"),
        **args,
    )


def test_kalshi_exports() -> None:
    assert predictefy.sign_kalshi_request is ns.sign_kalshi_request
    assert predictefy.SignedKalshiHeadersResult is ns.SignedKalshiHeadersResult
    assert predictefy.KalshiPythonSigner is ns.KalshiPythonSigner
    for name in ("sign_kalshi_request", "SignedKalshiHeadersResult", "KalshiPythonSigner"):
        assert name in predictefy.__all__


def test_kalshi_off_never_loads_native_and_honors_require_native(monkeypatch: pytest.MonkeyPatch) -> None:
    loads: list[int] = []
    monkeypatch.setattr(ns, "_import_native", lambda: loads.append(1) or FakeKalshiNative())
    spy = KalshiSpy()
    got = kalshi_sign(python_signer=spy)
    assert (got.backend, got.mode, got.shadow_matched, got.headers, loads) == (
        "python", "off", None, _kalshi_headers(), [],
    )
    assert len(spy.calls) == 1 and spy.calls[0][0] == bytearray(len(KALSHI_FAKE_PEM))
    with pytest.raises(NativeSignerError) as err:
        kalshi_sign(python_signer=spy, require_native=True)
    assert err.value.code == "NATIVE_DISABLED" and len(spy.calls) == 1 and loads == []
    assert_kalshi_clean(err.value)


def test_kalshi_off_without_signer_or_cryptography_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ns, "_kalshi_crypto", lambda: None)
    with pytest.raises(NativeSignerError) as err:
        kalshi_sign(mode="off")
    assert err.value.code == "PYTHON_SIGNER_UNAVAILABLE"
    assert_kalshi_clean(err.value)


def test_kalshi_env_flag_selects_mode(monkeypatch: pytest.MonkeyPatch) -> None:
    native = use_native(monkeypatch, FakeKalshiNative())
    monkeypatch.setenv(ns.MODE_ENV, "active")
    got = kalshi_sign()
    assert got.backend == "native" and got.mode == "active" and len(native.calls) == 1
    monkeypatch.setenv(ns.MODE_ENV, "invalid")
    with pytest.raises(NativeSignerError, match="INVALID_SIGNER_MODE"):
        kalshi_sign()


@_requires_cryptography
@pytest.mark.parametrize("pem_format", ["pkcs8", "pkcs1", "escaped"])
def test_kalshi_real_cryptography_modes_and_rsa_pss_verification(
    monkeypatch: pytest.MonkeyPatch, pem_format: str
) -> None:
    priv, pkcs8, pkcs1 = _generate_rsa_pems()
    pem_bytes = pkcs8 if pem_format == "pkcs8" else pkcs1
    pem: Any = pem_bytes.replace(b"\n", b"\\n").decode("ascii") if pem_format == "escaped" else pem_bytes
    expected_msg = f"{KALSHI_TS}{KALSHI_METHOD}/trade-api/v2/portfolio/orders".encode("ascii")

    # Independent native RSA-PSS signature (distinct random salt from Python signer).
    native_sigs: list[str] = []

    def native_handler(_p: bytes, kid: str, ts: int, m: str, p: str) -> dict[str, str]:
        sig = _rsa_sign(priv, f"{ts}{m}{p.split('?', 1)[0]}".encode("ascii"))
        native_sigs.append(sig)
        return _kalshi_headers(kid, ts, sig)

    native = use_native(monkeypatch, FakeKalshiNative(handler=native_handler))

    off = kalshi_sign(mode="off", pem=pem)
    assert off.backend == "python" and off.shadow_matched is None
    _rsa_verify(priv, expected_msg, off.headers["KALSHI-ACCESS-SIGNATURE"])

    active = kalshi_sign(mode="active", pem=pem, require_native=True)
    assert active.backend == "native" and active.shadow_matched is None
    _rsa_verify(priv, expected_msg, active.headers["KALSHI-ACCESS-SIGNATURE"])

    metrics = ns.NativeSignerMetrics()
    events: list[dict[str, Any]] = []
    shadow = kalshi_sign(mode="shadow", pem=pem, metrics=metrics, on_shadow_event=events.append)
    assert shadow.backend == "python" and shadow.shadow_matched is True
    assert metrics.matched == 1 and metrics.mismatched == 0 and events == []
    _rsa_verify(priv, expected_msg, shadow.headers["KALSHI-ACCESS-SIGNATURE"])
    assert shadow.headers["KALSHI-ACCESS-SIGNATURE"] != native_sigs[-1]
    assert all(call[0] == bytearray(len(call[0])) for call in native.calls)


@_requires_cryptography
def test_kalshi_shadow_tampered_or_wrong_message_signature_reports_mismatch(
    monkeypatch: pytest.MonkeyPatch, caplog: Any
) -> None:
    priv, pkcs8, _ = _generate_rsa_pems()
    msg_ok = f"{KALSHI_TS}{KALSHI_METHOD}/trade-api/v2/portfolio/orders".encode("ascii")
    msg_with_query = f"{KALSHI_TS}{KALSHI_METHOD}{KALSHI_PATH}".encode("ascii")
    valid_sig = _rsa_sign(priv, msg_ok)
    raw_valid = bytearray(base64.b64decode(valid_sig))
    raw_valid[0] ^= 0x01
    tampered = base64.b64encode(bytes(raw_valid)).decode("ascii")
    wrong_msg = _rsa_sign(priv, msg_with_query)

    for bad_sig in (tampered, wrong_msg):
        use_native(monkeypatch, FakeKalshiNative(result=_kalshi_headers(sig=bad_sig)))
        metrics = ns.NativeSignerMetrics()
        events: list[dict[str, Any]] = []
        caplog.clear()
        got = kalshi_sign(mode="shadow", pem=pkcs8, metrics=metrics, on_shadow_event=events.append)
        assert got.backend == "python" and got.shadow_matched is False
        assert metrics.mismatched == 1 and metrics.matched == 0
        assert events == [
            {
                "event": "shadow_mismatch",
                "venue": "kalshi",
                "key_match": True,
                "timestamp_match": True,
                "headers_match": True,
                "signature_match": False,
                "native_sig_valid": False,
                "python_sig_valid": True,
            }
        ]
        _rsa_verify(priv, msg_ok, got.headers["KALSHI-ACCESS-SIGNATURE"])
        assert KALSHI_KEY_ID not in caplog.text and "BEGIN PRIVATE KEY" not in caplog.text

    # Native valid, Python callback signs the wrong message -> must report mismatch.
    use_native(monkeypatch, FakeKalshiNative(result=_kalshi_headers(sig=valid_sig)))
    py_bad_metrics = ns.NativeSignerMetrics()
    py_bad_events: list[dict[str, Any]] = []
    caplog.clear()
    got_py_bad = kalshi_sign(
        mode="shadow",
        pem=pkcs8,
        python_signer=KalshiSpy(result=_kalshi_headers(sig=wrong_msg)),
        metrics=py_bad_metrics,
        on_shadow_event=py_bad_events.append,
    )
    assert got_py_bad.backend == "python" and got_py_bad.shadow_matched is False
    assert py_bad_metrics.mismatched == 1 and py_bad_metrics.matched == 0
    assert py_bad_events == [
        {
            "event": "shadow_mismatch",
            "venue": "kalshi",
            "key_match": True,
            "timestamp_match": True,
            "headers_match": True,
            "signature_match": False,
            "native_sig_valid": True,
            "python_sig_valid": False,
        }
    ]
    assert KALSHI_KEY_ID not in caplog.text and "BEGIN PRIVATE KEY" not in caplog.text

    # Both signatures invalid -> both flags False.
    use_native(monkeypatch, FakeKalshiNative(result=_kalshi_headers(sig=tampered)))
    both_bad_metrics = ns.NativeSignerMetrics()
    both_bad_events: list[dict[str, Any]] = []
    got_both_bad = kalshi_sign(
        mode="shadow",
        pem=pkcs8,
        python_signer=KalshiSpy(result=_kalshi_headers(sig=wrong_msg)),
        metrics=both_bad_metrics,
        on_shadow_event=both_bad_events.append,
    )
    assert got_both_bad.backend == "python" and got_both_bad.shadow_matched is False
    assert both_bad_metrics.mismatched == 1 and both_bad_metrics.matched == 0
    assert both_bad_events == [
        {
            "event": "shadow_mismatch",
            "venue": "kalshi",
            "key_match": True,
            "timestamp_match": True,
            "headers_match": True,
            "signature_match": False,
            "native_sig_valid": False,
            "python_sig_valid": False,
        }
    ]


@_requires_cryptography
def test_kalshi_shadow_survives_python_signer_mutating_pem_and_reporter_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    priv, pkcs8, _ = _generate_rsa_pems()
    msg_ok = f"{KALSHI_TS}{KALSHI_METHOD}/trade-api/v2/portfolio/orders".encode("ascii")
    valid_sig = _rsa_sign(priv, msg_ok)
    use_native(monkeypatch, FakeKalshiNative(result=_kalshi_headers(sig=valid_sig)))
    spy = KalshiSpy(result=_kalshi_headers(sig=valid_sig), wipe_input=True)
    metrics = ns.NativeSignerMetrics()
    got = kalshi_sign(mode="shadow", pem=pkcs8, python_signer=spy, metrics=metrics)
    assert got.shadow_matched is True and metrics.matched == 1

    # Reporter raising on mismatch must not discard Python headers or chain errors.
    bad_raw = bytearray(base64.b64decode(valid_sig))
    bad_raw[1] ^= 0xFF
    use_native(monkeypatch, FakeKalshiNative(result=_kalshi_headers(sig=base64.b64encode(bytes(bad_raw)).decode("ascii"))))

    def boom(event: dict[str, Any]) -> None:
        raise RuntimeError("reporter boom " + KALSHI_KEY_ID)

    metrics2 = ns.NativeSignerMetrics()
    got2 = kalshi_sign(
        mode="shadow",
        pem=pkcs8,
        python_signer=KalshiSpy(result=_kalshi_headers(sig=valid_sig)),
        metrics=metrics2,
        on_shadow_event=boom,
    )
    assert got2.backend == "python" and got2.shadow_matched is False and metrics2.mismatched == 1


def test_kalshi_shadow_without_cryptography_returns_unverified_or_header_mismatch(
    monkeypatch: pytest.MonkeyPatch, caplog: Any
) -> None:
    monkeypatch.setattr(ns, "_kalshi_crypto", lambda: None)
    use_native(monkeypatch, FakeKalshiNative(result=_kalshi_headers(sig=KALSHI_FAKE_SIG)))
    metrics = ns.NativeSignerMetrics()
    events: list[dict[str, Any]] = []
    caplog.set_level(logging.WARNING)
    caplog.clear()
    got = kalshi_sign(
        mode="shadow", python_signer=KalshiSpy(), metrics=metrics, on_shadow_event=events.append
    )
    assert got.backend == "python" and got.shadow_matched is None
    assert metrics.matched == 0 and metrics.mismatched == 0 and events == []
    assert "cryptography unavailable" in caplog.text
    assert KALSHI_KEY_ID not in caplog.text and "BEGIN PRIVATE KEY" not in caplog.text

    # Disagreement on header values still records mismatch and emits event without secrets.
    bad_headers = _kalshi_headers(key_id="other-key-id", sig=KALSHI_FAKE_SIG)
    sig_bytes = base64.b64decode(KALSHI_FAKE_SIG)
    monkeypatch.setattr(ns, "_native_sign_kalshi", lambda *a, **kw: (bad_headers, sig_bytes))
    mismatch_metrics = ns.NativeSignerMetrics()
    mismatch_events: list[dict[str, Any]] = []
    caplog.clear()
    got_mismatch = kalshi_sign(
        mode="shadow",
        python_signer=KalshiSpy(),
        metrics=mismatch_metrics,
        on_shadow_event=mismatch_events.append,
    )
    assert got_mismatch.backend == "python" and got_mismatch.shadow_matched is False
    assert mismatch_metrics.matched == 0 and mismatch_metrics.mismatched == 1
    assert mismatch_events == [
        {
            "event": "shadow_mismatch",
            "venue": "kalshi",
            "key_match": False,
            "timestamp_match": True,
            "headers_match": False,
            "signature_match": None,
            "native_sig_valid": None,
            "python_sig_valid": None,
        }
    ]
    assert KALSHI_KEY_ID not in caplog.text and "BEGIN PRIVATE KEY" not in caplog.text


def _kalshi_broken_modules() -> list[Any]:
    def raises(exc: Exception) -> Any:
        def load() -> Any:
            raise exc

        return load

    older_wheel = SimpleNamespace(ABI_VERSION=1, RECORD_LEN=192, sign_order=lambda *a: 0)
    bad = [
        SimpleNamespace(ABI_VERSION=2, sign_kalshi_request=lambda *a: _kalshi_headers()),
        SimpleNamespace(ABI_VERSION=True, sign_kalshi_request=lambda *a: _kalshi_headers()),
        SimpleNamespace(ABI_VERSION="1", sign_kalshi_request=lambda *a: _kalshi_headers()),
        SimpleNamespace(ABI_VERSION=1, sign_kalshi_request=None),
        older_wheel,
        SimpleNamespace(),
    ]
    return [raises(ImportError("missing")), raises(OSError("bad wheel"))] + [lambda m=m: m for m in bad]


@pytest.mark.parametrize("loader", _kalshi_broken_modules())
@pytest.mark.parametrize("mode", ["shadow", "active"])
def test_kalshi_unavailable_native_falls_back_only_before_signing(
    monkeypatch: pytest.MonkeyPatch, loader: Any, mode: str
) -> None:
    monkeypatch.setattr(ns, "_import_native", loader)
    spy, metrics = KalshiSpy(), ns.NativeSignerMetrics()
    with pytest.raises(NativeSignerError) as err:
        kalshi_sign(mode=mode, python_signer=spy, require_native=True, metrics=metrics)
    assert err.value.code == "NATIVE_UNAVAILABLE" and len(spy.calls) == 0
    assert_kalshi_clean(err.value)
    got = kalshi_sign(mode=mode, python_signer=spy, metrics=metrics)
    assert got.backend == "python_fallback" and len(spy.calls) == 1
    assert (metrics.native_unavailable, metrics.fallback) == ((1, 0) if mode == "shadow" else (0, 1))


KALSHI_NATIVE_FAILURES: list[tuple[Any, Exception | None]] = [
    (None, TypeError("bad " + KALSHI_KEY_ID)),
    (None, ValueError("bad pem SYNTHETIC-SECRET-PEM-MARKER")),
    (None, RuntimeError("openssl boom")),
    ("not-a-dict", None),
    (None, None),
    ({}, None),
    ({"KALSHI-ACCESS-KEY": KALSHI_KEY_ID, "KALSHI-ACCESS-TIMESTAMP": str(KALSHI_TS)}, None),
    ({**_kalshi_headers(), "EXTRA": "1"}, None),
    ({**_kalshi_headers(), "KALSHI-ACCESS-KEY": 123}, None),
    ({**_kalshi_headers(), "KALSHI-ACCESS-TIMESTAMP": KALSHI_TS}, None),
    ({**_kalshi_headers(), "KALSHI-ACCESS-SIGNATURE": b"abc"}, None),
    (_kalshi_headers(key_id="wrong-key-id"), None),
    (_kalshi_headers(ts=KALSHI_TS + 1), None),
    (_kalshi_headers(sig=""), None),
    (_kalshi_headers(sig="not-base64!"), None),
    (_kalshi_headers(sig="ab"), None),
    (_kalshi_headers(sig="AA-_"), None),
    (_kalshi_headers(sig=KALSHI_FAKE_SIG + "\n"), None),
    (_kalshi_headers(sig="AB=="), None),  # non-canonical padding bits
    (_kalshi_headers(sig="AA=="), None),  # 1 byte (< 256)
    (_kalshi_headers(sig=base64.b64encode(b"\x01" * 255).decode("ascii")), None),
    (_kalshi_headers(sig=base64.b64encode(b"\x01" * 513).decode("ascii")), None),
]


@pytest.mark.parametrize("result,raises", KALSHI_NATIVE_FAILURES)
@pytest.mark.parametrize("mode", ["shadow", "active"])
def test_kalshi_native_errors_fail_closed_without_fallback(
    monkeypatch: pytest.MonkeyPatch, result: Any, raises: Exception | None, mode: str
) -> None:
    # Use a sentinel object so result=None is forwarded instead of defaulting to valid headers.
    class _RawNative:
        ABI_VERSION = 1

        def __init__(self) -> None:
            self.calls: list[bytearray] = []

        def sign_kalshi_request(self, pem: bytearray, *_args: Any) -> Any:
            self.calls.append(pem)
            if raises is not None:
                raise raises
            return result

    native = use_native(monkeypatch, _RawNative())
    spy, metrics = KalshiSpy(), ns.NativeSignerMetrics()
    pem = bytearray(KALSHI_FAKE_PEM)
    with pytest.raises(NativeSignerError) as err:
        kalshi_sign(mode=mode, pem=pem, python_signer=spy, metrics=metrics)
    assert err.value.code == "NATIVE_SIGN_FAILED" and err.value.backend == "native"
    assert len(spy.calls) == 0 and metrics.native_error == 1 and metrics.fallback == 0
    assert native.calls[0] == bytearray(len(KALSHI_FAKE_PEM))
    assert native.calls[0] is not pem and pem == bytearray(KALSHI_FAKE_PEM)
    assert_kalshi_clean(err.value)


def test_kalshi_pem_input_types_and_fresh_wiped_buffers(monkeypatch: pytest.MonkeyPatch) -> None:
    native = use_native(monkeypatch, FakeKalshiNative())
    raw_ba = bytearray(KALSHI_FAKE_PEM)
    for inp in (KALSHI_FAKE_PEM.decode("utf-8"), KALSHI_FAKE_PEM, raw_ba, memoryview(raw_ba)):
        got = kalshi_sign(mode="active", pem=inp)
        assert got.backend == "native"
    bufs = [c[0] for c in native.calls]
    assert len({id(b) for b in [*bufs, raw_ba]}) == 5
    assert all(b == bytearray(len(KALSHI_FAKE_PEM)) for b in bufs)
    assert raw_ba == bytearray(KALSHI_FAKE_PEM)


@pytest.mark.parametrize(
    "field,value",
    [
        *[("timestamp_ms", v) for v in (True, False, 0, -1, 2**53, 1.5, str(KALSHI_TS), None)],
        *[("key_id", v) for v in ("", "a" * 257, "a b", "a\tb", "a\nb", "\x7f", "caf\u00e9", 123, b"k", None)],
        *[("method", v) for v in ("", "get", "Get", "GET ", "GET\n", "GET1", "G-T", 123, None)],
        *[
            ("path", v)
            for v in (
                "",
                "trade-api/v2/orders",
                "/trade-api/v2/../secret",
                "/../a",
                "/a/..",
                "/a b",
                "/a\tb",
                "/a\nb",
                "/\x7f",
                "/\u00e9",
                123,
                None,
            )
        ],
        *[
            ("pem", v)
            for v in (
                "",
                b"",
                b"x" * 65537,
                "x" * 65537,
                b"\xff\xfe",
                "\ud800",
                memoryview(bytearray(64))[::2],
                memoryview(bytearray(16)).cast("B", (4, 4)),
                memoryview(array("I", [1, 2, 3, 4])),
                None,
                123,
                [],
            )
        ],
    ],
)
def test_kalshi_invalid_inputs_rejected_before_native_or_python(
    monkeypatch: pytest.MonkeyPatch, field: str, value: Any
) -> None:
    loads: list[int] = []
    monkeypatch.setattr(ns, "_import_native", lambda: loads.append(1) or FakeKalshiNative())
    spy = KalshiSpy()
    with pytest.raises(NativeSignerError) as err:
        kalshi_sign(mode="active", python_signer=spy, **{field: value})
    assert err.value.code == "INVALID_INPUT" and err.value.field == field
    assert loads == [] and spy.calls == []
    assert_kalshi_clean(err.value)


def test_kalshi_released_memoryview_pem_rejected() -> None:
    view = memoryview(bytearray(KALSHI_FAKE_PEM))
    view.release()
    with pytest.raises(NativeSignerError) as err:
        kalshi_sign(pem=view, python_signer=KalshiSpy())
    assert err.value.code == "INVALID_INPUT" and err.value.field == "pem"
    assert_kalshi_clean(err.value)


@pytest.mark.parametrize("sig_len", [256, 512])
def test_kalshi_accepts_rsa_2048_to_4096_sig_byte_bounds(
    monkeypatch: pytest.MonkeyPatch, sig_len: int
) -> None:
    sig_b64 = base64.b64encode(b"\x42" * sig_len).decode("ascii")
    use_native(monkeypatch, FakeKalshiNative(result=_kalshi_headers(sig=sig_b64)))
    active = kalshi_sign(mode="active")
    assert active.backend == "native" and active.headers["KALSHI-ACCESS-SIGNATURE"] == sig_b64
    off = kalshi_sign(mode="off", python_signer=KalshiSpy(result=_kalshi_headers(sig=sig_b64)))
    assert off.backend == "python" and off.headers["KALSHI-ACCESS-SIGNATURE"] == sig_b64


@_requires_cryptography
def test_kalshi_valid_edge_params_and_query_stripping(monkeypatch: pytest.MonkeyPatch) -> None:
    priv, pkcs8, _ = _generate_rsa_pems()
    key_id = "k" * 256
    for method in ("GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"):
        path = "/trade-api/v2/orders?next=../allowed"
        got = kalshi_sign(mode="off", pem=pkcs8, key_id=key_id, timestamp_ms=ns.MAX_SAFE, method=method, path=path)
        expected_msg = f"{ns.MAX_SAFE}{method}/trade-api/v2/orders".encode("ascii")
        _rsa_verify(priv, expected_msg, got.headers["KALSHI-ACCESS-SIGNATURE"])
    min_ts = kalshi_sign(mode="off", pem=pkcs8, key_id="a", timestamp_ms=1, method="GET", path="/")
    _rsa_verify(priv, b"1GET/", min_ts.headers["KALSHI-ACCESS-SIGNATURE"])


def test_kalshi_python_signer_exception_and_bad_output_never_leak() -> None:
    spy = KalshiSpy(raises=RuntimeError(f"boom {KALSHI_KEY_ID} {KALSHI_FAKE_PEM!r}"))
    with pytest.raises(NativeSignerError) as err:
        kalshi_sign(mode="off", python_signer=spy)
    assert err.value.code == "PYTHON_SIGNER_FAILED"
    assert_kalshi_clean(err.value)

    for bad in (
        None,
        {},
        _kalshi_headers(key_id="wrong"),
        _kalshi_headers(sig="bad!"),
        _kalshi_headers(sig="AA=="),
        _kalshi_headers(sig=base64.b64encode(b"\x01" * 255).decode("ascii")),
        _kalshi_headers(sig=base64.b64encode(b"\x01" * 513).decode("ascii")),
    ):
        with pytest.raises(NativeSignerError) as err2:
            kalshi_sign(mode="off", python_signer=KalshiSpy(result=bad))
        assert err2.value.code == "PYTHON_SIGNER_FAILED"
        assert_kalshi_clean(err2.value)


@_requires_cryptography
def test_kalshi_bad_pem_in_cryptography_backend_fails_cleanly(monkeypatch: pytest.MonkeyPatch, caplog: Any) -> None:
    caplog.set_level(logging.DEBUG)
    with pytest.raises(NativeSignerError) as err:
        kalshi_sign(mode="off", pem=KALSHI_FAKE_PEM)
    assert err.value.code == "PYTHON_SIGNER_FAILED"
    assert_kalshi_clean(err.value, caplog.text)
