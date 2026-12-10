"""Tests for Ed25519 signing/verification of Amphora per-game fixes bundles."""

from __future__ import annotations

import importlib.util
import json
import pathlib
import tempfile
import unittest

SCRIPTS_DIR = pathlib.Path(__file__).resolve().parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS_DIR / filename)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


merge_mod = _load("test_merge_mod", "merge-inbox.py")
pub_mod = _load("test_publish_fixes_mod", "publish-fixes.py")

# Deterministic RFC 8032 test vector #1 PKCS#8 PEM (matches SDK Ed25519VerifierTest).
TEST_PRIV_PEM = (
    "-----BEGIN PRIVATE KEY-----\n"
    "MC4CAQAwBQYDK2VwBCIEIJ1hsZ3v/VpgukSvSS7izEREnFaXsyapl3O6wDHKe/Zg\n"
    "-----END PRIVATE KEY-----\n"
)


class PublishFixesSigningTest(unittest.TestCase):
    def test_canonical_message_format(self) -> None:
        sha = "ab" * 32
        msg = pub_mod.canonical_fixes_message(1, sha.upper(), 123, "2026-12-10T06:00:00Z")
        self.assertEqual(msg, f"amphora-fixes-v1\n1\n{sha}\n123\n2026-12-10T06:00:00Z".encode("utf-8"))

    def test_sign_and_verify_roundtrip(self) -> None:
        sha = "cd" * 32
        size = 456
        updated_at = "2026-12-10T06:00:00Z"
        pub_pem = merge_mod.public_key_from_private(TEST_PRIV_PEM)
        signed = pub_mod.sign_fixes_metadata(1, sha, size, updated_at, TEST_PRIV_PEM)
        self.assertEqual(signed["keyId"], merge_mod.DEFAULT_KEY_ID)
        self.assertTrue(pub_mod.verify_fixes_signature(1, sha, size, updated_at, signed["signature"], pub_pem))
        self.assertFalse(pub_mod.verify_fixes_signature(1, sha, size + 1, updated_at, signed["signature"], pub_pem))

    def test_bundle_from_fixes_dir_accepts_action_only_fixes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fixes_dir = pathlib.Path(tmp)
            (fixes_dir / "action-only.json").write_text(
                json.dumps(
                    {
                        "match": {"steamAppId": 250900},
                        "exeRewrite": {"from": "Launcher.exe", "to": "Game.exe"},
                        "reason": "Skip broken launcher",
                        "source": "test",
                    }
                ),
                encoding="utf-8",
            )
            raw_bundle = pub_mod._bundle_from_fixes_dir(fixes_dir, "2026-12-10T06:00:00Z").decode("utf-8")
            # Published OTA bundle stays compact (single-line JSON without indent whitespace).
            self.assertEqual(raw_bundle.count("\n"), 1)
            self.assertNotIn("\n  ", raw_bundle)
            bundle = json.loads(raw_bundle)
            self.assertEqual(len(bundle["fixes"]), 1)
            self.assertEqual(bundle["fixes"][0]["values"], {})
            self.assertEqual(bundle["fixes"][0]["exeRewrite"]["to"], "Game.exe")

            (fixes_dir / "empty.json").write_text(
                json.dumps({"match": {"steamAppId": 1}, "values": {}, "reason": "Empty", "source": "test"}),
                encoding="utf-8",
            )
            with self.assertRaises(ValueError):
                pub_mod._bundle_from_fixes_dir(fixes_dir, "2026-12-10T06:00:00Z")


if __name__ == "__main__":
    unittest.main()
