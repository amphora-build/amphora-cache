"""Tests for Fossilize archive inspection and merge guards in merge-inbox.py."""

from __future__ import annotations

import importlib.util
import pathlib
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
FAKE_FOZ = b"\x81FOSSILIZEDB\x00\x00\x00\x06" + (b"\x42" * 128)


def _fake_list_factory(counts_by_name: dict[str, dict[int, int]], fail_on: set[str] | None = None):
    fail_on = fail_on or set()
    calls: list[list[str]] = []

    def fake_run(cmd, capture_output=True, text=True, timeout=30):
        calls.append(list(cmd))
        if cmd[0] == merge_inbox.FOSSILIZE_LIST:
            assert "--tag" in cmd, f"fossilize-list must specify --tag (got {cmd})"
            tag = int(cmd[cmd.index("--tag") + 1])
            path = pathlib.Path(cmd[-1])
            if path.name in fail_on:
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="corrupt db")
            n = counts_by_name.get(path.name, {}).get(tag, 0)
            stdout = "".join(f"{tag:02x}{i:014x}\n" for i in range(n))
            return subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")
        if cmd[0] == merge_inbox.FOSSILIZE_MERGE:
            out_path = pathlib.Path(cmd[1])
            out_path.write_bytes(FAKE_FOZ + b"\x01")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        raise AssertionError(f"unexpected subprocess call: {cmd}")

    return fake_run, calls


class InspectFozTest(unittest.TestCase):
    def test_counts_shaders_and_pipelines_across_resource_tags(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "sample.foz"
            p.write_bytes(FAKE_FOZ)
            fake_run, calls = _fake_list_factory({"sample.foz": {0: 1, 4: 120, 6: 350, 7: 15, 9: 2}})
            with mock.patch.object(merge_inbox.subprocess, "run", side_effect=fake_run):
                count = merge_inbox.inspect_foz(p)
        self.assertEqual(count, 487)
        queried_tags = [int(c[c.index("--tag") + 1]) for c in calls]
        self.assertEqual(queried_tags, list(merge_inbox.FOZ_COUNT_TAGS))

    def test_rejects_archive_with_only_application_info_and_zero_pipelines(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "empty_appinfo.foz"
            p.write_bytes(FAKE_FOZ)
            fake_run, _ = _fake_list_factory({"empty_appinfo.foz": {0: 1}})
            with mock.patch.object(merge_inbox.subprocess, "run", side_effect=fake_run), mock.patch("sys.stderr"):
                self.assertIsNone(merge_inbox.inspect_foz(p))

    def test_rejects_corrupt_or_undersized_archive(self):
        with tempfile.TemporaryDirectory() as tmp:
            tiny = pathlib.Path(tmp) / "tiny.foz"
            tiny.write_bytes(b"short")
            self.assertIsNone(merge_inbox.inspect_foz(tiny))

            bad = pathlib.Path(tmp) / "corrupt.foz"
            bad.write_bytes(FAKE_FOZ)
            fake_run, _ = _fake_list_factory({}, fail_on={"corrupt.foz"})
            with mock.patch.object(merge_inbox.subprocess, "run", side_effect=fake_run), mock.patch("sys.stderr"):
                self.assertIsNone(merge_inbox.inspect_foz(bad))


class MergeGroupGuardsTest(unittest.TestCase):
    def _run_merge(self, counts: dict[str, dict[int, int]], max_entries: int = 200_000):
        inbox_key = f"inbox/foz/{BUCKET}/{GAME_ID}/{'a' * 64}.foz"
        pool_key = f"pool/foz/{BUCKET}/{GAME_ID}.foz"
        published: list[tuple[str, str]] = []

        def fake_api(method, path, data=None, headers=None):
            if method == "GET" and path.startswith("/internal/object?key="):
                key = path.split("=", 1)[1].replace("%2F", "/")
                if key in (pool_key, inbox_key):
                    return 200, FAKE_FOZ
                return 404, b""
            if method == "PUT" and path.startswith("/internal/pool/"):
                published.append((method, path))
                return 200, b'{"ok":true}'
            raise AssertionError(f"unexpected {method} {path}")

        fake_run, _ = _fake_list_factory(counts)
        with (
            mock.patch.object(merge_inbox, "api_request", side_effect=fake_api),
            mock.patch.object(merge_inbox.subprocess, "run", side_effect=fake_run),
            mock.patch.object(merge_inbox, "MAX_SUBMISSION_ENTRIES", max_entries),
            mock.patch.object(merge_inbox, "SIGNING_PRIVATE_KEY", ""),
            mock.patch("sys.stdout"),
            mock.patch("sys.stderr"),
        ):
            processed = merge_inbox.merge_group(BUCKET, GAME_ID, [{"key": inbox_key}])
        return processed, published, inbox_key

    def test_anti_rollback_blocks_publish_when_merged_loses_entries(self):
        processed, published, inbox_key = self._run_merge(
            {
                "existing.foz": {4: 200, 6: 300},
                "inbox_0.foz": {4: 10, 6: 20},
                "merged.foz": {4: 150, 6: 250},
            }
        )
        self.assertEqual(processed, [inbox_key])
        self.assertEqual(published, [])

    def test_max_submission_entries_rejects_flood(self):
        processed, published, inbox_key = self._run_merge(
            {
                "existing.foz": {4: 100, 6: 100},
                "inbox_0.foz": {4: 600, 6: 500},
            },
            max_entries=1000,
        )
        self.assertEqual(processed, [inbox_key])
        self.assertEqual(published, [])

    def test_valid_merge_publishes_when_entries_grow(self):
        processed, published, inbox_key = self._run_merge(
            {
                "existing.foz": {4: 200, 6: 300},
                "inbox_0.foz": {4: 10, 6: 20},
                "merged.foz": {4: 210, 6: 320},
            }
        )
        self.assertEqual(processed, [inbox_key])
        self.assertEqual(published, [("PUT", f"/internal/pool/foz/{BUCKET}/{GAME_ID}")])


if __name__ == "__main__":
    unittest.main()
