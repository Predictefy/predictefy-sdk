"""Offline execution contracts. All keys are deterministic test fixtures."""

import base64
import hashlib
import json
import sys

import pytest

import predictefy as sdk
from helpers import err, make_client, ok

KEY_ID = "00000000-0000-4000-8000-000000000001"
SEED = bytes(range(32))
STAMP = 1758400800000
BODY = '{"price":"0.665", "qty":110}'
HEADERS = {
    "Novig-Key-Id": KEY_ID,
    "Novig-Timestamp": str(STAMP),
    "Novig-Signature": (
        "Xz+wZOdeCxUjZI5kfMAuAgtzkW97f/sPZ3kVZXDel3Op/7fFlGA5kQQIuraeyv1HjAvfQYtiquUcAd5A6lGUCQ=="
    ),
}


def _exec(handler):
    return make_client(handler, exec_base_url="https://exec.test").exec


@pytest.mark.parametrize("params", [
    None, {},
    {"accessToken": "transit-only-token", "owner": "0x" + "01" * 20, "signer": "0x" + "02" * 20},
])
def test_account_reads_keep_transit_fields_out_of_urls(params):
    def handler(request):
        assert request.url.host == "exec.test"
        assert not request.url.query
        assert "idempotency-key" not in request.headers
        if params is None:
            assert request.method == "GET" and not request.content
        else:
            assert request.method == "POST" and json.loads(request.content) == params
        if request.url.path == "/v1/exec/pred/positions":
            return ok([{"qty": 5}], meta={"source": "native"}, nextCursor="page2")
        assert request.url.path == "/v1/exec/pred/balance"
        return ok({"available": "0.00"})

    client = _exec(handler)
    positions = client.fetch_positions("pred", params)
    assert positions == [{"qty": 5}]
    assert positions.meta == {"source": "native"} and positions.next_cursor == "page2"
    assert client.fetch_balance("pred", params) == {"available": "0.00"}


@pytest.mark.parametrize("method, body", [
    ("POST", BODY), ("GET", None), ("DELETE", None), ("DELETE", '{"orderIds":["abc"]}'),
])
def test_caller_auth_round_trip(method, body):
    ed = pytest.importorskip("cryptography.hazmat.primitives.asymmetric.ed25519")
    purpose = "refresh" if method == "GET" else "submit"
    path = "/v3/orders"
    if method != "POST":
        path += "/batch" if body else "/" + KEY_ID
    digest = hashlib.sha256((body or "").encode()).hexdigest()
    description = {
        "venue": "novig", "purpose": purpose, "method": method, "path": path,
        "bodySha256": digest, "canonicalQuery": "", "headers": list(HEADERS),
    }
    if body:
        description["bodyString"] = body
    prefix = "/v1/exec/novig/orders/"
    seen = []

    def handler(request):
        assert request.url.host == "exec.test"
        assert request.headers["authorization"] == "Bearer testkey"
        if request.method == "GET":
            assert request.url.path == prefix + "exec1/caller-auth-request"
            assert dict(request.url.params) == {"purpose": purpose}
            return ok(description)
        assert request.method == "POST" and not request.url.query
        assert request.url.path == prefix + ("exec1/refresh" if method == "GET" else "submit")
        assert request.headers.get("idempotency-key") == (None if method == "GET" else "idem")
        assert {k: v for k, v in request.headers.items() if k.startswith("novig-")} == {
            k.lower(): v for k, v in headers.items()
        }
        assert SEED.hex() not in str(request.headers) + request.content.decode()
        seen.append(json.loads(request.content))
        return ok({"status": "acked"})

    client = _exec(handler)
    auth = client.caller_auth_request("novig", "exec1", purpose=purpose)
    headers = sdk.sign_novig_v3_headers(
        auth["method"], auth["path"], auth.get("bodyString"), KEY_ID, SEED, STAMP,
        canonical_query=auth["canonicalQuery"], body_sha256=auth["bodySha256"],
    )
    ed.Ed25519PrivateKey.from_private_bytes(SEED).public_key().verify(
        base64.b64decode(headers["Novig-Signature"], validate=True),
        f"NOVIG-V3\n{STAMP}\n{method}\n{path}\n\n{digest}".encode(),
    )
    if method == "GET":
        result = client.refresh_order_status("novig", "exec1", headers=headers, caller_auth_request=auth)
        assert seen == [{}]
    else:
        params = {"executionId": "exec1"}
        result = client.submit_order(
            "novig", params, headers=headers, caller_auth_request=auth, idempotency_key="idem"
        )
        assert params == {"executionId": "exec1"}
        assert seen == [{**params, **({"bodyString": body} if body else {})}]
    assert result["status"] == "acked"


def test_novig_ed25519_vector_and_clock(monkeypatch):
    pytest.importorskip("cryptography")
    args = ("post", "/v3/orders", BODY, KEY_ID, SEED)
    # Independent Node crypto Ed25519 vector, including whitespace and an escaped query.
    assert sdk.sign_novig_v3_headers(*args, STAMP, canonical_query="a=1&b=%2B") == HEADERS
    monkeypatch.setattr(sdk.signers.time, "time_ns", lambda: STAMP * 1_000_000)
    first = sdk.sign_novig_v3_headers(*args)
    second = sdk.sign_novig_v3_headers(*args)
    assert int(second["Novig-Timestamp"]) == int(first["Novig-Timestamp"]) + 1
    assert first["Novig-Signature"] != second["Novig-Signature"]


def test_novig_p256_der():
    ec = pytest.importorskip("cryptography.hazmat.primitives.asymmetric.ec")
    from cryptography.hazmat.primitives import hashes

    key = ec.derive_private_key(42, ec.SECP256R1())
    headers = sdk.sign_novig_v3_headers("GET", "/v3/orders", None, KEY_ID, key, STAMP)
    key.public_key().verify(
        base64.b64decode(headers["Novig-Signature"], validate=True),
        f"NOVIG-V3\n{STAMP}\nGET\n/v3/orders\n\n{hashlib.sha256(b'').hexdigest()}".encode(),
        ec.ECDSA(hashes.SHA256()),
    )


@pytest.mark.parametrize("bad", [
    {"api_key": " "}, {"method": None}, {"path": "/v3\n/orders"},
    {"canonical_query": "a\rb"}, {"timestamp_ms": True}, {"timestamp_ms": float("inf")},
    {"body_sha256": "0" * 64}, {"body": [None]}, {"private_key_or_secret": "bad-private-key"},
])
def test_invalid_novig_inputs_never_echo_keys(bad):
    args = dict(method="POST", path="/v3/orders", body=BODY, api_key=KEY_ID,
                private_key_or_secret=SEED, timestamp_ms=STAMP)
    with pytest.raises(ValueError) as caught:
        sdk.sign_novig_v3_headers(**{**args, **bad})
    assert "bad-private-key" not in str(caught.value)


def test_signed_requests_reject_credential_mixing_and_header_overrides():
    client = _exec(lambda request: pytest.fail("invalid request left the client"))
    for name in ("Authorization", "IDEMPOTENCY-KEY", "Novig-Private-Key"):
        with pytest.raises(ValueError):
            client.submit_order("novig", {"executionId": "e"}, headers={**HEADERS, name: "x"})
    with pytest.raises(ValueError):
        client.refresh_order_status("novig", "e", {"token": "transit"}, headers=HEADERS)
    with pytest.raises(ValueError):
        client.submit_order("novig", {"executionId": "e", "bodyString": BODY}, headers=HEADERS,
                            caller_auth_request={"venue": "novig", "purpose": "submit",
                                                 "bodyString": BODY + " "})


def test_transit_errors_redact_credentials():
    token = "transit-only-token"
    client = _exec(lambda request: err(400, "BAD_REQUEST", token))
    with pytest.raises(sdk.PredictefyError) as caught:
        client.fetch_balance("pred", {"accessToken": token})
    assert token not in str(caught.value)


def test_signed_error_redacts_echoed_headers():
    def handler(request):
        return err(400, "INVALID_SIGNATURE", KEY_ID + " " + HEADERS["Novig-Signature"])

    with pytest.raises(sdk.PredictefyError) as caught:
        _exec(handler).refresh_order_status("novig", "e", headers=HEADERS)
    assert KEY_ID not in str(caught.value)
    assert HEADERS["Novig-Signature"] not in repr(caught.value)


ORDER = {
    "domain": {"name": "Test Exchange", "version": "1", "chainId": 1,
               "verifyingContract": "0x" + "11" * 20},
    "types": {"Order": [{"name": "qty", "type": "uint256"}]},
    "primaryType": "Order",
    "message": {"qty": 21},
}


def test_clob_typed_data_and_prehashed_message():
    account = pytest.importorskip("eth_account").Account
    from eth_account.messages import encode_typed_data

    msg = sdk.build_eip712_signable_message({"typedData": ORDER})
    assert msg == encode_typed_data(full_message=ORDER)
    assert msg.version == b"\x01" and len(msg.header) == len(msg.body) == 32
    sig = sdk.sign_clob_order({"typedData": ORDER}, SEED)
    assert sig == sdk.sign_clob_order(ORDER, SEED)
    assert account.recover_message(msg, signature=sig) == account.from_key(SEED).address
    for invalid in (
        {**ORDER, "primaryType": "Permit"},
        {**ORDER, "message": {"qty": 21, "ignored": 1}},
        {**ORDER, "types": {"Order": [None]}},
        {**ORDER, "venue": "predictfun"},
        {"typedData": {**ORDER, "typedData": ORDER}},
    ):
        with pytest.raises(ValueError):
            sdk.sign_clob_order(invalid, SEED)


@pytest.mark.parametrize("v, normalized", [(0, 27), (1, 28), (27, 27), (28, 28)])
def test_xo_prefix_and_recovery_id(v, normalized):
    raw = bytes(range(64)) + bytes([v])
    expected = "0x01845adb2c711129d4f3966735ed98a9f09fc4ce57" + raw[:64].hex() + f"{normalized:02x}"
    assert sdk.wrap_xo_kernel_signature(raw) == expected
    assert sdk.wrap_xo_kernel_signature("0x" + raw.hex()) == expected


@pytest.mark.parametrize("bad", [None, "0x01", bytes(64), bytes(64) + b"\x02", [None] * 65])
def test_xo_rejects_bad_signatures(bad):
    with pytest.raises(ValueError):
        sdk.wrap_xo_kernel_signature(bad)


def test_pascal_signs_exact_binary_permit_with_either_backend(monkeypatch):
    pytest.importorskip("nacl.signing")
    payload = bytes([0, 255, 17, 1, 0, 0, 128])
    expected = "2jRwNWQHqdn1WuRxNczmkvg1YHsbosSvTWx6GSxxWEYZL1psnwqm1dXfzKUcmNHZXKgK5GsatLV5uVTfyGYJUcpL"
    assert sdk.sign_pascal_permit(payload, SEED) == expected
    with pytest.raises(ValueError):
        sdk.sign_pascal_permit("not binary", SEED)
    monkeypatch.setitem(sys.modules, "cryptography.hazmat.primitives.asymmetric.ed25519", None)
    assert sdk.sign_pascal_permit(payload, SEED) == expected


def test_missing_optional_dependencies(monkeypatch):
    monkeypatch.setitem(sys.modules, "eth_account", None)
    monkeypatch.setitem(sys.modules, "cryptography.hazmat.primitives.asymmetric.ed25519", None)
    monkeypatch.setitem(sys.modules, "nacl.signing", None)
    with pytest.raises(ImportError, match="eth-account"):
        sdk.sign_clob_order(ORDER, SEED)
    with pytest.raises(ImportError, match="cryptography.*PyNaCl"):
        sdk.sign_pascal_permit(b"permit", SEED)
