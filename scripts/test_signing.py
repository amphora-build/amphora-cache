"""Tests for Ed25519 pool signing in merge-inbox.py (run: python3 -m unittest scripts/test_signing.py)."""

from __future__ import annotations

import importlib.util
import json
import pathlib
import re
import stat
import subprocess
import tempfile
import unittest
from unittest import mock

SCRIPT = pathlib.Path(__file__).resolve().with_name("merge-inbox.py")
_spec = importlib.util.spec_from_file_location("merge_inbox", SCRIPT)
merge_inbox = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(merge_inbox)

BUCKET = "dxvk3-vkd3d3"
GAME_ID = "20b0a083a72444ac3d5b55216b21ac83ea4e3837860b87d988859dc4a3d224aa"
SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
SIZE = 1048576
UPDATED_AT = "2026-12-05T06:13:00.123Z"
ARGS = (BUCKET, GAME_ID, SHA, SIZE, UPDATED_AT)

# RFC 8032 section 7.1 TEST 2 secret key (public test vector, not a real secret) wrapped as PKCS#8 PEM.
RFC8032_PEM = (
    "-----BEGIN PRIVATE KEY-----\n"
    "MC4CAQAwBQYDK2VwBCIEIEzNCJso/5banbbDRuwRTg9bijGfNaumJNqM9u1PuKb7\n"
    "-----END PRIVATE KEY-----\n"
)
RFC8032_PUBLIC_DER_B64 = "MCowBQYDK2VwAyEAPUAXw+hDiVqStwqnTRt+vJyYLM8uxJaMwM1V8Sr0Zgw="
# Cross-checked against OpenSSL 3/4 `pkeyutl -sign -rawin`, Python cryptography, and Node WebCrypto Ed25519.
KNOWN_SIGNATURE = (
    "ba429708aca7cc6634b7838b92a76ae7cd7fdeeeb41f117a887e2d9ec329abfa"
    "7ff0be17423b716b08355d6cfe5c5b511bccf9491512fd9a52916a8f9bef660b"
)


def _has_cryptography() -> bool:
    return merge_inbox._cryptography_serialization() is not None


def _openssl_supports_rawin() -> bool:
    with tempfile.TemporaryDirectory() as tmp:
        key = pathlib.Path(tmp) / "k.pem"
        msg = pathlib.Path(tmp) / "m"
        msg.write_bytes(b"probe")
        try:
            gen = subprocess.run(
                [merge_inbox.OPENSSL_BIN, "genpkey", "-algorithm", "ed25519", "-out", str(key)], capture_output=True
            )
            sign = subprocess.run(
                [merge_inbox.OPENSSL_BIN, "pkeyutl", "-sign", "-rawin", "-inkey", str(key), "-in", str(msg)],
                capture_output=True,
            )
        except FileNotFoundError:
            return False
        return gen.returncode == 0 and sign.returncode == 0


OPENSSL_OK = _openssl_supports_rawin()
NEEDS_OPENSSL = unittest.skipUnless(OPENSSL_OK, "OpenSSL >= 3.0 with `pkeyutl -rawin` required (set OPENSSL_BIN)")


class CanonicalMessageTest(unittest.TestCase):
    def test_exact_bytes_without_trailing_newline(self):
        msg = merge_inbox.canonical_pool_message(BUCKET, GAME_ID, SHA.upper(), SIZE, UPDATED_AT)
        self.assertEqual(
            msg,
            f"amphora-foz-v1\n{BUCKET}\n{GAME_ID}\n{SHA}\n{SIZE}\n{UPDATED_AT}".encode("utf-8"),
        )
        self.assertFalse(msg.endswith(b"\n"))

    def test_rejects_malformed_fields(self):
        bad = [
            (BUCKET, GAME_ID, "z" * 64, SIZE, UPDATED_AT),
            (BUCKET, GAME_ID, SHA[:-1], SIZE, UPDATED_AT),
            (BUCKET, GAME_ID, SHA, -1, UPDATED_AT),
            (BUCKET, GAME_ID, SHA, True, UPDATED_AT),
            (BUCKET, GAME_ID, SHA, "1", UPDATED_AT),
            (BUCKET + "\n", GAME_ID, SHA, SIZE, UPDATED_AT),
            (BUCKET, GAME_ID, SHA, SIZE, UPDATED_AT + "\n"),
            (BUCKET, GAME_ID, SHA, SIZE, ""),
        ]
        for args in bad:
            with self.subTest(args=args), self.assertRaises(ValueError):
                merge_inbox.canonical_pool_message(*args)

    def test_utc_now_iso_matches_js_to_iso_string_shape(self):
        self.assertRegex(merge_inbox.utc_now_iso(), r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")

    def test_normalize_pem_accepts_escaped_newlines(self):
        escaped = RFC8032_PEM.strip().replace("\n", "\\n")
        self.assertEqual(merge_inbox.normalize_pem(escaped), RFC8032_PEM.encode())
        self.assertEqual(merge_inbox.normalize_pem(RFC8032_PEM.strip()), RFC8032_PEM.encode())


@NEEDS_OPENSSL
class OpenSSLSigningTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix="amphora-sign-test-")
        tmp = pathlib.Path(cls.tmp.name)
        cls.key_path = tmp / "ephemeral.pem"
        cls.pub_path = tmp / "ephemeral.pub.pem"
        openssl = merge_inbox.OPENSSL_BIN
        subprocess.run([openssl, "genpkey", "-algorithm", "ed25519", "-out", str(cls.key_path)], check=True)
        subprocess.run([openssl, "pkey", "-in", str(cls.key_path), "-pubout", "-out", str(cls.pub_path)], check=True)
        cls.private_pem = cls.key_path.read_text()
        cls.public_pem = cls.pub_path.read_text()

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def _openssl_cli_verify(self, message: bytes, signature_hex: str) -> bool:
        with tempfile.TemporaryDirectory() as tmp:
            msg = pathlib.Path(tmp) / "msg"
            sig = pathlib.Path(tmp) / "sig"
            msg.write_bytes(message)
            sig.write_bytes(bytes.fromhex(signature_hex))
            res = subprocess.run(
                [merge_inbox.OPENSSL_BIN, "pkeyutl", "-verify", "-rawin", "-pubin", "-inkey", str(self.pub_path),
                 "-in", str(msg), "-sigfile", str(sig)],
                capture_output=True,
            )
            return res.returncode == 0

    def test_ephemeral_key_sign_and_verify_with_openssl_cli(self):
        signed = merge_inbox.sign_pool_metadata(*ARGS, self.private_pem, "test-key", backend="openssl")
        self.assertEqual(signed["keyId"], "test-key")
        self.assertRegex(signed["signature"], r"^[0-9a-f]{128}$")
        message = merge_inbox.canonical_pool_message(*ARGS)
        self.assertTrue(self._openssl_cli_verify(message, signed["signature"]))
        self.assertFalse(self._openssl_cli_verify(message + b"\n", signed["signature"]))
        self.assertTrue(
            merge_inbox.verify_pool_signature(*ARGS, signed["signature"], self.public_pem, backend="openssl")
        )

    def test_verify_rejects_tampering(self):
        sig = merge_inbox.sign_pool_metadata(*ARGS, self.private_pem, backend="openssl")["signature"]
        flipped = ("0" if sig[0] != "0" else "1") + sig[1:]
        tampered = [
            ((BUCKET, GAME_ID, SHA, SIZE + 1, UPDATED_AT), sig),
            ((BUCKET, GAME_ID, SHA, SIZE, "2026-12-05T06:13:00.124Z"), sig),
            (("other-bucket", GAME_ID, SHA, SIZE, UPDATED_AT), sig),
            ((BUCKET, GAME_ID, "0" * 64, SIZE, UPDATED_AT), sig),
            (ARGS, flipped),
            (ARGS, sig.upper()),
            (ARGS, sig[:-2]),
        ]
        for args, signature in tampered:
            with self.subTest(args=args, signature=signature[:8]):
                self.assertFalse(merge_inbox.verify_pool_signature(*args, signature, self.public_pem, backend="openssl"))

    def test_rfc8032_key_known_answer(self):
        pub = merge_inbox.public_key_from_private(RFC8032_PEM, backend="openssl")
        self.assertIn(RFC8032_PUBLIC_DER_B64, pub)
        signed = merge_inbox.sign_pool_metadata(*ARGS, RFC8032_PEM, backend="openssl")
        self.assertEqual(signed, {"signature": KNOWN_SIGNATURE, "keyId": "amphora-cache-2026-12"})
        self.assertTrue(merge_inbox.verify_pool_signature(*ARGS, KNOWN_SIGNATURE, pub, backend="openssl"))

    @unittest.skipUnless(_has_cryptography(), "cryptography not installed")
    def test_cryptography_backend_matches_openssl(self):
        for pem in (RFC8032_PEM, self.private_pem):
            a = merge_inbox.sign_pool_metadata(*ARGS, pem, backend="openssl")
            b = merge_inbox.sign_pool_metadata(*ARGS, pem, backend="cryptography")
            self.assertEqual(a, b)
            pub = merge_inbox.public_key_from_private(pem, backend="cryptography")
            self.assertTrue(merge_inbox.verify_pool_signature(*ARGS, a["signature"], pub, backend="openssl"))
            self.assertTrue(merge_inbox.verify_pool_signature(*ARGS, a["signature"], pub, backend="cryptography"))

    def test_key_temp_file_is_0600_and_removed(self):
        seen: dict[str, object] = {}
        real_run = subprocess.run

        def spy(argv, **kwargs):
            key = pathlib.Path(argv[argv.index("-inkey") + 1])
            seen["dir"] = key.parent
            seen["key_mode"] = stat.S_IMODE(key.stat().st_mode)
            seen["dir_mode"] = stat.S_IMODE(key.parent.stat().st_mode)
            return real_run(argv, **kwargs)

        with mock.patch.object(merge_inbox.subprocess, "run", side_effect=spy):
            merge_inbox.sign_pool_metadata(*ARGS, self.private_pem, backend="openssl")
        self.assertEqual(seen["key_mode"], 0o600)
        self.assertEqual(seen["dir_mode"], 0o700)
        self.assertFalse(seen["dir"].exists())

        def boom(argv, **kwargs):
            seen["dir"] = pathlib.Path(argv[argv.index("-inkey") + 1]).parent
            raise subprocess.TimeoutExpired(argv, 30)

        with mock.patch.object(merge_inbox.subprocess, "run", side_effect=boom), self.assertRaises(
            subprocess.TimeoutExpired
        ):
            merge_inbox.sign_pool_metadata(*ARGS, self.private_pem, backend="openssl")
        self.assertFalse(seen["dir"].exists(), "temp key dir must be removed in finally")

    def test_signing_errors_are_explicit(self):
        with mock.patch.object(merge_inbox, "OPENSSL_BIN", "/nonexistent/openssl"):
            with self.assertRaisesRegex(merge_inbox.SigningError, "not found"):
                merge_inbox.sign_pool_metadata(*ARGS, self.private_pem, backend="openssl")
        with self.assertRaises(merge_inbox.SigningError):
            merge_inbox.sign_pool_metadata(*ARGS, "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----", backend="openssl")

    def test_self_test_and_publish_fields(self):
        self.assertIn(RFC8032_PUBLIC_DER_B64, merge_inbox.signing_self_test(RFC8032_PEM, "k"))
        with mock.patch.object(merge_inbox, "SIGNING_PRIVATE_KEY", ""):
            self.assertEqual(merge_inbox.pool_signing_fields(*ARGS), {"updatedAt": UPDATED_AT})
        with mock.patch.object(merge_inbox, "SIGNING_PRIVATE_KEY", RFC8032_PEM), mock.patch.object(
            merge_inbox, "SIGNING_KEY_ID", "amphora-cache-2026-12"
        ):
            self.assertEqual(
                merge_inbox.pool_signing_fields(*ARGS),
                {"updatedAt": UPDATED_AT, "signature": KNOWN_SIGNATURE, "keyId": "amphora-cache-2026-12"},
            )

    def test_needs_resign(self):
        pub = merge_inbox.public_key_from_private(RFC8032_PEM, backend="openssl")
        key_id = "amphora-cache-2026-12"
        signed = {"sha256": SHA, "size": SIZE, "updatedAt": UPDATED_AT, "signature": KNOWN_SIGNATURE, "keyId": key_id}
        unsigned = {"sha256": SHA, "size": SIZE, "updatedAt": UPDATED_AT}
        nr = merge_inbox.needs_resign
        self.assertFalse(nr(BUCKET, GAME_ID, signed, dict(signed), pub, key_id))
        self.assertTrue(nr(BUCKET, GAME_ID, signed, dict(signed), pub, key_id, resign_all=True))
        self.assertTrue(nr(BUCKET, GAME_ID, unsigned, dict(unsigned), pub, key_id))
        self.assertTrue(nr(BUCKET, GAME_ID, signed, dict(signed), pub, "amphora-cache-2027-01"))
        self.assertTrue(nr(BUCKET, GAME_ID, signed, unsigned, pub, key_id), "index.json entry lacks signature")
        self.assertTrue(nr(BUCKET, "f" * 64, signed, dict(signed), pub, key_id), "signature bound to another game")
        forged = {**signed, "signature": "ab" * 64}
        self.assertTrue(nr(BUCKET, GAME_ID, forged, dict(forged), pub, key_id))

    def test_resign_existing_posts_only_entries_needing_signatures(self):
        key_id = "amphora-cache-2026-12"
        pub = merge_inbox.public_key_from_private(RFC8032_PEM, backend="openssl")
        other = "c" * 64
        other_meta = {"gameId": other, "bucket": BUCKET, "sha256": "d" * 64, "size": 4096,
                      "updatedAt": "2026-11-30T00:00:00.000Z", "submissions": 3}
        signed_meta = {"gameId": GAME_ID, "bucket": BUCKET, "sha256": SHA, "size": SIZE, "updatedAt": UPDATED_AT,
                       "submissions": 1, "signature": KNOWN_SIGNATURE, "keyId": key_id}
        strip = lambda m: {k: m[k] for k in ("sha256", "size", "updatedAt", "signature", "keyId") if k in m}  # noqa: E731
        objects = {
            f"pool/foz/{BUCKET}/index.json": {"format": 1, "bucket": BUCKET, "games": {
                GAME_ID: strip(signed_meta), other: strip(other_meta)}},
            f"pool/foz/{BUCKET}/{GAME_ID}.meta.json": signed_meta,
            f"pool/foz/{BUCKET}/{other}.meta.json": other_meta,
        }
        posted: list[tuple[str, dict]] = []

        def fake_api(method, path, data=None, headers=None):
            if method == "GET" and path.startswith("/internal/object?key="):
                key = path.split("=", 1)[1].replace("%2F", "/")
                return (200, json.dumps(objects[key]).encode()) if key in objects else (404, b"{}")
            if method == "POST" and path.endswith("/resign"):
                posted.append((path, json.loads(data)))
                return 200, b'{"ok":true}'
            raise AssertionError(f"unexpected {method} {path}")

        with mock.patch.object(merge_inbox, "api_request", side_effect=fake_api), mock.patch.object(
            merge_inbox, "SIGNING_PRIVATE_KEY", RFC8032_PEM
        ), mock.patch.object(merge_inbox, "SIGNING_KEY_ID", key_id), mock.patch("sys.stdout"):
            rc = merge_inbox.resign_existing([BUCKET, "missing-bucket"], pub)

        self.assertEqual(rc, 0)
        self.assertEqual(len(posted), 1)
        path, body = posted[0]
        self.assertEqual(path, f"/internal/pool/foz/{BUCKET}/{other}/resign")
        self.assertEqual(
            {k: body[k] for k in ("sha256", "size", "updatedAt", "keyId")},
            {"sha256": "d" * 64, "size": 4096, "updatedAt": "2026-11-30T00:00:00.000Z", "keyId": key_id},
        )
        self.assertTrue(re.fullmatch(r"[0-9a-f]{128}", body["signature"]))
        self.assertTrue(
            merge_inbox.verify_pool_signature(
                BUCKET, other, body["sha256"], body["size"], body["updatedAt"], body["signature"], pub, backend="openssl"
            )
        )


class ModuleImportTest(unittest.TestCase):
    def test_import_does_not_require_merge_env(self):
        self.assertTrue(merge_inbox.BASE_URL.startswith("https://"))
        self.assertEqual(merge_inbox.DEFAULT_KEY_ID, "amphora-cache-2026-12")


if __name__ == "__main__":
    unittest.main()
