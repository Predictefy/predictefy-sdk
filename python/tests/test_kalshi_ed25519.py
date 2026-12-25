"""Kalshi signing accepts Ed25519 and RSA keys, and refuses every other key type."""

from __future__ import annotations

import base64
import sys
from types import SimpleNamespace
from typing import Any

import pytest

pytest.importorskip("cryptography")
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed448, ed25519, padding, rsa, x25519

from predictefy import native_signer as ns
from predictefy.direct.kalshi_adapter import KalshiDirectAdapter

NOW = 1786380000000
PATH = "/trade-api/v2/portfolio/orders"
MODES = ("off", "shadow", "active")
SIGNATURE = "KALSHI-ACCESS-SIGNATURE"


def pem_of(key: Any) -> bytes:
    return key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )


ED25519_KEY = ed25519.Ed25519PrivateKey.generate()
RSA_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
ED25519_PEM, RSA_PEM = pem_of(ED25519_KEY), pem_of(RSA_KEY)
REFUSED = {
    "ec": pem_of(ec.generate_private_key(ec.SECP256R1())),
    "ed448": pem_of(ed448.Ed448PrivateKey.generate()),
    "x25519": pem_of(x25519.X25519PrivateKey.generate()),
    "rsa1024": pem_of(rsa.generate_private_key(public_exponent=65537, key_size=1024)),
    "truncated": ED25519_PEM.replace(ED25519_PEM.split(b"\n")[1], ED25519_PEM.split(b"\n")[1][:20]),
    "junk": b"SENSITIVE-MARKER",
}


def verify(key: Any, message: str, signature_b64: str) -> None:
    signature = base64.b64decode(signature_b64, validate=True)
    if key is ED25519_KEY:
        assert len(signature) == 64
        key.public_key().verify(signature, message.encode())
        return
    pss = padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=32)
    key.public_key().verify(signature, message.encode(), pss, hashes.SHA256())


def sign(pem: Any, **kwargs: Any) -> ns.SignedKalshiHeadersResult:
    kwargs.setdefault("metrics", ns.NativeSignerMetrics())
    return ns.sign_kalshi_request(pem, "key-id", NOW, "POST", PATH + "?x=1", **kwargs)


def tlv(tag: int, body: bytes, form: int | None = None) -> bytes:
    """One DER element. ``form`` forces that many long-form length bytes, even when not canonical."""
    size = len(body)
    if form is None:
        form = 0 if size < 0x80 else (size.bit_length() + 7) // 8
    length = bytes([size]) if form == 0 else bytes([0x80 | form]) + size.to_bytes(form, "big")
    return bytes([tag]) + length + body


def armor(der: bytes) -> bytes:
    head = b"-----BEGIN " + b"PRIVATE KEY-----\n"
    tail = b"-----END " + b"PRIVATE KEY-----\n"
    return head + base64.encodebytes(der) + tail


# The fields inside the outer SEQUENCE of ED25519_KEY: version, algorithm, private key.
ED25519_FIELDS = ED25519_KEY.private_bytes(
    serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
)[2:]


def pkcs8_attributes(size: int) -> bytes:
    """The optional PKCS#8 ``[0]`` attributes field: one friendlyName of ``size`` bytes."""
    friendly_name = bytes.fromhex("06092a864886f70d010914")
    return tlv(0xA0, tlv(0x30, friendly_name + tlv(0x31, tlv(0x1E, b"\x00k" * (size // 2)))))


LONG_FORM_PEMS = {
    prefix: armor(tlv(0x30, ED25519_FIELDS + pkcs8_attributes(size)))
    for prefix, size in (("3081", 100), ("3082", 300))
}


class RsaOnlyNative:
    """Behaves like the real native module, which loads RSA keys only."""

    ABI_VERSION, RECORD_LEN = 1, 192

    def __init__(self) -> None:
        self.calls = 0

    def sign_kalshi_request(self, *_args: Any) -> Any:
        self.calls += 1
        raise ValueError("BAD_PEM")

    def KalshiSigner(self, _pem: Any) -> Any:  # noqa: N802 - native class name
        self.calls += 1
        raise ValueError("BAD_PEM")


@pytest.mark.parametrize("key", [ED25519_KEY, RSA_KEY], ids=["ed25519", "rsa"])
@pytest.mark.parametrize("escaped", [False, True])
def test_request_signer_supports_both_key_types(key: Any, escaped: bool) -> None:
    pem: Any = pem_of(key)
    if escaped:
        pem = pem.decode().replace("\n", "\\n")
    headers = sign(pem, mode="off").headers
    assert headers["KALSHI-ACCESS-KEY"] == "key-id" and headers["KALSHI-ACCESS-TIMESTAMP"] == str(NOW)
    verify(key, f"{NOW}POST{PATH}", headers[SIGNATURE])
    with pytest.raises(InvalidSignature):
        verify(key, f"{NOW}POST{PATH}?x=1", headers[SIGNATURE])


@pytest.mark.parametrize("mode", MODES)
def test_ed25519_never_reaches_the_rsa_only_native_signer(
    monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    native, metrics = RsaOnlyNative(), ns.NativeSignerMetrics()
    monkeypatch.setattr(ns, "_NATIVE", [native])
    result = sign(ED25519_PEM, mode=mode, metrics=metrics)
    assert (result.backend, result.mode, result.shadow_matched) == ("python", mode, None)
    verify(ED25519_KEY, f"{NOW}POST{PATH}", result.headers[SIGNATURE])
    assert native.calls == 0 and metrics == ns.NativeSignerMetrics()


@pytest.mark.parametrize("prefix", LONG_FORM_PEMS)
@pytest.mark.parametrize("mode", MODES)
def test_ed25519_with_a_long_form_der_length_signs_in_python(
    monkeypatch: pytest.MonkeyPatch, mode: str, prefix: str
) -> None:
    pem, native = LONG_FORM_PEMS[prefix], RsaOnlyNative()
    assert base64.b64decode(b"".join(pem.split(b"\n")[1:-2])).hex().startswith(prefix)
    assert ns._is_ed25519_pem(bytearray(pem))
    monkeypatch.setattr(ns, "_NATIVE", [native])
    result = sign(pem, mode=mode)
    verify(ED25519_KEY, f"{NOW}POST{PATH}", result.headers[SIGNATURE])
    module = SimpleNamespace(ABI_VERSION=1, RECORD_LEN=192, KalshiSigner=native.KalshiSigner)
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", module)
    direct = adapter(pem)
    verify(ED25519_KEY, f"{NOW}DELETE/trade-api/v2/portfolio/events/orders/abc", direct.sign_cancel("abc").headers[SIGNATURE])
    direct.close()
    assert result.backend == "python" and native.calls == 0


def test_ed25519_detection_reads_the_optional_public_key_field() -> None:
    public_key = tlv(0x81, b"\x00" + ED25519_KEY.public_key().public_bytes_raw())
    fields = b"\x02\x01\x01" + ED25519_FIELDS[3:] + pkcs8_attributes(100) + public_key
    assert ns._is_ed25519_pem(bytearray(armor(tlv(0x30, fields))))


LONG_FIELDS = ED25519_FIELDS + pkcs8_attributes(100)
VERSION, X25519_ALGORITHM = ED25519_FIELDS[:3], tlv(0x30, bytes.fromhex("06032b656e"))
NOT_ED25519 = {
    "empty": b"",
    "no-length": b"\x30",
    "no-long-length-bytes": b"\x30\x81",
    "cut-long-length": b"\x30\x82\x01",
    "indefinite-length": b"\x30\x80" + ED25519_FIELDS + b"\x00\x00",
    "reserved-length": b"\x30\xff" + ED25519_FIELDS,
    "long-form-below-128": tlv(0x30, ED25519_FIELDS, form=1),
    "leading-zero-length": tlv(0x30, LONG_FIELDS, form=2),
    "five-length-bytes": tlv(0x30, LONG_FIELDS, form=5),
    "cut-outer-sequence": tlv(0x30, LONG_FIELDS)[:-1],
    "no-algorithm": tlv(0x30, VERSION),
    "algorithm-overruns-parent": tlv(0x30, VERSION + b"\x30\x7f\x06\x03\x2b\x65\x70"),
    "oid-overruns-parent": tlv(0x30, VERSION + tlv(0x30, b"\x06\x7f\x2b\x65\x70")),
    "no-version": tlv(0x30, ED25519_FIELDS[3:]),
    "wrong-outer-tag": tlv(0x31, ED25519_FIELDS),
    "x25519": tlv(0x30, VERSION + X25519_ALGORITHM + ED25519_FIELDS[10:]),
}


@pytest.mark.parametrize("name", NOT_ED25519)
def test_malformed_or_other_der_is_not_detected_as_ed25519(name: str) -> None:
    assert ns._is_ed25519_pem(bytearray(armor(NOT_ED25519[name]))) is False


def test_ed25519_with_require_native_is_refused() -> None:
    with pytest.raises(ns.NativeSignerError) as err:
        sign(ED25519_PEM, mode="active", require_native=True)
    assert err.value.code == "NATIVE_UNAVAILABLE"


@pytest.mark.parametrize("name", REFUSED)
def test_unsupported_keys_are_refused(name: str) -> None:
    with pytest.raises(ns.NativeSignerError) as err:
        sign(REFUSED[name], mode="off")
    assert err.value.code == "PYTHON_SIGNER_FAILED"
    assert err.value.__cause__ is None and err.value.__context__ is None
    assert "SENSITIVE" not in repr(err.value)
    with pytest.raises(ValueError, match="^Invalid Kalshi credentials$"):
        adapter(REFUSED[name], native_signer=False)


def test_signature_length_must_match_the_key_type() -> None:
    def signer(length: int) -> Any:
        encoded = base64.b64encode(b"\x42" * length).decode()
        return lambda _pem, key_id, ts, _method, _path: {
            "KALSHI-ACCESS-KEY": key_id, "KALSHI-ACCESS-TIMESTAMP": str(ts), SIGNATURE: encoded,
        }

    assert sign(ED25519_PEM, mode="off", python_signer=signer(64)).backend == "python"
    for pem, length in ((ED25519_PEM, 256), (ED25519_PEM, 63), (RSA_PEM, 64)):
        with pytest.raises(ns.NativeSignerError):
            sign(pem, mode="off", python_signer=signer(length))


def adapter(pem: bytes, **kwargs: Any) -> KalshiDirectAdapter:
    return KalshiDirectAdapter(api_key_id="key-id", private_key_pem=pem, now_ms=lambda: NOW, **kwargs)


@pytest.mark.parametrize("key", [ED25519_KEY, RSA_KEY], ids=["ed25519", "rsa"])
def test_direct_adapter_supports_both_key_types(key: Any) -> None:
    direct = adapter(pem_of(key), native_signer=False)
    request = direct.sign_cancel("abc", "KXTEST")
    verify(key, f"{NOW}DELETE/trade-api/v2/portfolio/events/orders/abc", request.headers[SIGNATURE])
    direct.close()


def test_direct_adapter_skips_the_auto_loaded_native_signer_for_ed25519(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    native = RsaOnlyNative()
    module = SimpleNamespace(ABI_VERSION=1, RECORD_LEN=192, KalshiSigner=native.KalshiSigner)
    monkeypatch.setitem(sys.modules, "predictefy_exec_core", module)
    direct = adapter(ED25519_PEM)
    verify(ED25519_KEY, f"{NOW}DELETE/trade-api/v2/portfolio/events/orders/abc", direct.sign_cancel("abc").headers[SIGNATURE])
    direct.close()
    assert native.calls == 0
    # Without cryptography there is no Ed25519 backend, and the error says what to install.
    monkeypatch.setattr("predictefy.direct.kalshi_adapter._kalshi_crypto", lambda: None)
    with pytest.raises(RuntimeError, match="cryptography"):
        adapter(ED25519_PEM)
