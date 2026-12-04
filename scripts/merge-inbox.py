#!/usr/bin/env python3
"""Merge pending Fossilize .foz uploads from R2 inbox into deduplicated pools."""

from __future__ import annotations

import collections
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

BASE_URL = os.environ["AMPHORA_CACHE_URL"].rstrip("/")
MERGE_TOKEN = os.environ["MERGE_TOKEN"].strip()
FOSSILIZE_MERGE = os.environ.get("FOSSILIZE_MERGE_DB", "fossilize-merge-db")
FOSSILIZE_LIST = os.environ.get("FOSSILIZE_LIST", "fossilize-list")


def api_request(
    method: str,
    path: str,
    data: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, bytes]:
    hdrs = {"Authorization": f"Bearer {MERGE_TOKEN}", "User-Agent": "amphora-cache-merger/1"}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(f"{BASE_URL}{path}", data=data, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as err:
        return err.code, err.read()


def validate_foz(path: pathlib.Path) -> bool:
    """Validate that a .foz archive is parseable by Valve's fossilize-list."""
    if not path.is_file() or path.stat().st_size < 64:
        return False
    res = subprocess.run(
        [FOSSILIZE_LIST, str(path)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        timeout=30,
    )
    if res.returncode != 0:
        print(f"  [reject] {path.name}: {res.stderr.decode(errors='replace').strip()}", file=sys.stderr)
        return False
    return True


def merge_group(bucket: str, game_id: str, items: list[dict]) -> list[str]:
    print(f"==> Merging {bucket}/{game_id} ({len(items)} inbox file(s))")
    processed_keys: list[str] = []
    exe_name = ""
    for item in items:
        meta = item.get("customMetadata") or {}
        if meta.get("exeName"):
            exe_name = meta["exeName"]
            break

    with tempfile.TemporaryDirectory(prefix="foz-merge-") as tmp:
        tmp_dir = pathlib.Path(tmp)
        inputs: list[pathlib.Path] = []

        # Fetch existing pool archive if present
        pool_key = f"pool/foz/{bucket}/{game_id}.foz"
        status, pool_bytes = api_request("GET", f"/internal/object?key={urllib.parse.quote(pool_key)}")
        if status == 200 and len(pool_bytes) >= 64:
            existing = tmp_dir / "existing.foz"
            existing.write_bytes(pool_bytes)
            if validate_foz(existing):
                inputs.append(existing)
                print(f"  loaded existing pool ({len(pool_bytes)} B)")

        # Fetch and validate inbox candidates
        valid_inbox = 0
        for idx, item in enumerate(items):
            key = item["key"]
            st, body = api_request("GET", f"/internal/object?key={urllib.parse.quote(key)}")
            if st != 200:
                print(f"  [warn] failed to fetch {key}: HTTP {st}", file=sys.stderr)
                continue
            cand = tmp_dir / f"inbox_{idx}.foz"
            cand.write_bytes(body)
            if validate_foz(cand):
                inputs.append(cand)
                valid_inbox += 1
            processed_keys.append(key)

        if valid_inbox == 0:
            print(f"  no valid inbox archives for {bucket}/{game_id}; dropping {len(processed_keys)} corrupt key(s)")
            return processed_keys

        merged = tmp_dir / "merged.foz"
        if len(inputs) == 1:
            shutil.copyfile(inputs[0], merged)
        else:
            cmd = [FOSSILIZE_MERGE, str(merged), *[str(p) for p in inputs]]
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
            if res.returncode != 0 or not merged.is_file():
                print(f"  [error] fossilize-merge-db failed: {res.stderr.strip()}", file=sys.stderr)
                return []

        merged_bytes = merged.read_bytes()
        put_headers = {
            "Content-Type": "application/octet-stream",
            "X-Amphora-Submissions": str(valid_inbox),
        }
        if exe_name:
            put_headers["X-Amphora-Exe"] = exe_name
        st, resp = api_request("PUT", f"/internal/pool/foz/{bucket}/{game_id}", data=merged_bytes, headers=put_headers)
        if st != 200:
            print(f"  [error] PUT pool failed ({st}): {resp.decode(errors='replace')}", file=sys.stderr)
            return []
        print(f"  published pool ({len(merged_bytes)} B, +{valid_inbox} valid submission(s))")
        return processed_keys


def main() -> int:
    status, body = api_request("GET", "/internal/inbox?prefix=inbox/foz/")
    if status != 200:
        print(f"ERROR: GET /internal/inbox failed ({status}): {body.decode(errors='replace')}", file=sys.stderr)
        return 1
    payload = json.loads(body)
    objects = payload.get("objects", [])
    if not objects:
        print("Inbox empty; nothing to merge.")
        return 0

    groups: dict[tuple[str, str], list[dict]] = collections.defaultdict(list)
    for obj in objects:
        parts = obj["key"].split("/")
        # inbox/foz/<bucket>/<gameId>/<sha>.foz
        if len(parts) != 5 or parts[0] != "inbox" or parts[1] != "foz":
            continue
        groups[(parts[2], parts[3])].append(obj)

    to_delete: list[str] = []
    for (bucket, game_id), items in sorted(groups.items()):
        to_delete.extend(merge_group(bucket, game_id, items))

    if to_delete:
        # Delete in chunks of 200 keys
        for i in range(0, len(to_delete), 200):
            chunk = to_delete[i : i + 200]
            st, resp = api_request(
                "DELETE",
                "/internal/inbox",
                data=json.dumps({"keys": chunk}).encode(),
                headers={"Content-Type": "application/json"},
            )
            if st != 200:
                print(f"ERROR: DELETE /internal/inbox failed ({st}): {resp.decode(errors='replace')}", file=sys.stderr)
                return 1
            print(f"Deleted {len(chunk)} processed inbox object(s).")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
