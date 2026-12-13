"""Tests for Ed25519 signing/verification of Amphora runtime channel manifests."""

from __future__ import annotations

import importlib.util
import pathlib
import unittest

SCRIPTS_DIR = pathlib.Path(__file__).resolve().parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS_DIR / filename)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


merge_mod = _load("test_rt_merge_mod", "merge-inbox.py")
rt_mod = _load("test_publish_runtime_mod", "publish-runtime.py")

TEST_PRIV_PEM = (
    "-----BEGIN PRIVATE KEY-----\n"
    "MC4CAQAwBQYDK2VwBCIEIJ1hsZ3v/VpgukSvSS7izEREnFaXsyapl3O6wDHKe/Zg\n"
    "-----END PRIVATE KEY-----\n"
)


class PublishRuntimeSigningTest(unittest.TestCase):
    def test_canonical_message_format(self) -> None:
        sha = "12" * 32
        msg = rt_mod.canonical_runtime_message(1, 1, sha.upper(), 789, "2026-12-10T07:00:00Z")
        self.assertEqual(msg, f"amphora-runtime-v1\n1\n1\n{sha}\n789\n2026-12-10T07:00:00Z".encode("utf-8"))

    def test_sign_and_verify_roundtrip(self) -> None:
        sha = "34" * 32
        size = 1024
        updated_at = "2026-12-10T07:00:00Z"
        pub_pem = merge_mod.public_key_from_private(TEST_PRIV_PEM)
        signed = rt_mod.sign_runtime_metadata(1, 1, sha, size, updated_at, TEST_PRIV_PEM)
        self.assertEqual(signed["keyId"], merge_mod.DEFAULT_KEY_ID)
        self.assertTrue(rt_mod.verify_runtime_signature(1, 1, sha, size, updated_at, signed["signature"], pub_pem))
        # Different protocol must fail verification
        self.assertFalse(rt_mod.verify_runtime_signature(2, 1, sha, size, updated_at, signed["signature"], pub_pem))

    def test_manifest_from_recipe_propagates_channel_seq(self) -> None:
        import json
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            recipe_path = pathlib.Path(tmp) / "recipe.json"
            recipe_path.write_text(
                json.dumps(
                    {
                        "format": 1,
                        "id": "2026.12-m3.29",
                        "channelSeq": 29,
                        "runtime": {
                            "name": "amphora-wine-test",
                            "url": "https://example.invalid/amphora-wine-test.tar.xz",
                            "sha256": "ab" * 32,
                            "size": 100,
                            "files": 10,
                            "bytes": 200,
                        },
                        "components": ["wine"],
                    }
                ),
                encoding="utf-8",
            )
            raw = rt_mod._manifest_from_recipe(recipe_path, 1, "2026-12-13T12:00:00Z", "Test notes")
            parsed = json.loads(raw.decode("utf-8"))
            self.assertEqual(parsed["channelSeq"], 29)
            self.assertEqual(parsed["notes"], "Test notes")


if __name__ == "__main__":
    unittest.main()
