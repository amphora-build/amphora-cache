#!/usr/bin/env python3
"""Merge pending Fossilize .foz uploads from R2 inbox into deduplicated pools."""

from __future__ import annotations

import collections
import hashlib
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
MAX_SUBMISSION_ENTRIES = 200_000
MAX_SINGLE_PUT_BYTES = 80 * 1024 * 1024  # <= 80 MiB uses single PUT; > 80 MiB uses R2 multipart
MULTIPART_CHUNK_BYTES = 50 * 1024 * 1024  # 50 MiB per multipart chunk (< 100 MiB CF HTTP limit)
MAX_POOL_BYTES = 256 * 1024 * 1024  # 256 MiB cap per game pool (supports large DX12/UE5 AAA games)
MAX_TOTAL_POOL_BYTES = 8 * 1024 * 1024 * 1024  # 8 GiB total pool cap (< 10 GiB R2 free tier)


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


def inspect_foz(path: pathlib.Path) -> int | None:
    """Validate that a .foz archive is parseable by fossilize-list and return its entry count."""
    if not path.is_file() or path.stat().st_size < 64:
        return None
    res = subprocess.run(
        [FOSSILIZE_LIST, str(path)],
        capture_output=True,
        text=True,
        timeout=30,
    )
    if res.returncode != 0:
        print(f"  [reject] {path.name}: {res.stderr.strip()}", file=sys.stderr)
        return None
    entries = sum(1 for line in res.stdout.splitlines() if line.strip())
    if entries <= 0:
        print(f"  [reject] {path.name}: 0 entries", file=sys.stderr)
        return None
    return entries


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
        existing_entries = 0
        pool_key = f"pool/foz/{bucket}/{game_id}.foz"
        status, pool_bytes = api_request("GET", f"/internal/object?key={urllib.parse.quote(pool_key)}")
        if status == 200 and len(pool_bytes) >= 64:
            existing = tmp_dir / "existing.foz"
            existing.write_bytes(pool_bytes)
            cnt = inspect_foz(existing)
            if cnt is not None:
                existing_entries = cnt
                inputs.append(existing)
                print(f"  loaded existing pool ({len(pool_bytes)} B, {cnt} entries)")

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
            cnt = inspect_foz(cand)
            if cnt is not None and cnt <= MAX_SUBMISSION_ENTRIES:
                inputs.append(cand)
                valid_inbox += 1
            elif cnt is not None:
                print(f"  [reject] {key}: {cnt} entries exceeds limit {MAX_SUBMISSION_ENTRIES}", file=sys.stderr)
            processed_keys.append(key)

        if valid_inbox == 0:
            print(f"  no valid inbox archives for {bucket}/{game_id}; dropping {len(processed_keys)} rejected key(s)")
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

        merged_entries = inspect_foz(merged)
        if merged_entries is None or merged_entries < existing_entries:
            print(
                f"  [reject] anti-rollback triggered: merged={merged_entries} < existing={existing_entries}",
                file=sys.stderr,
            )
            return processed_keys

        merged_bytes = merged.read_bytes()
        if len(merged_bytes) > MAX_POOL_BYTES:
            print(f"  [reject] merged pool {len(merged_bytes)} B exceeds {MAX_POOL_BYTES} B cap", file=sys.stderr)
            return processed_keys
        merged_sha = hashlib.sha256(merged_bytes).hexdigest()
        if len(merged_bytes) <= MAX_SINGLE_PUT_BYTES:
            put_headers = {
                "Content-Type": "application/octet-stream",
                "Content-Length": str(len(merged_bytes)),
                "X-Content-Sha256": merged_sha,
                "X-Amphora-Submissions": str(valid_inbox),
            }
            if exe_name:
                put_headers["X-Amphora-Exe"] = exe_name
            st, resp = api_request("PUT", f"/internal/pool/foz/{bucket}/{game_id}", data=merged_bytes, headers=put_headers)
            if st != 200:
                print(f"  [error] PUT pool failed ({st}): {resp.decode(errors='replace')}", file=sys.stderr)
                return []
        else:
            start_headers = {"X-Content-Sha256": merged_sha}
            if exe_name:
                start_headers["X-Amphora-Exe"] = exe_name
            st, resp = api_request(
                "POST",
                f"/internal/pool/foz/{bucket}/{game_id}/multipart/start",
                data=b"",
                headers=start_headers,
            )
            if st != 200:
                print(f"  [error] multipart start failed ({st}): {resp.decode(errors='replace')}", file=sys.stderr)
                return []
            upload_id = json.loads(resp)["uploadId"]
            parts: list[dict] = []
            try:
                part_no = 1
                for off in range(0, len(merged_bytes), MULTIPART_CHUNK_BYTES):
                    chunk = merged_bytes[off : off + MULTIPART_CHUNK_BYTES]
                    qs = urllib.parse.urlencode({"uploadId": upload_id, "partNumber": part_no})
                    pst, presp = api_request(
                        "PUT",
                        f"/internal/pool/foz/{bucket}/{game_id}/multipart/part?{qs}",
                        data=chunk,
                        headers={
                            "Content-Type": "application/octet-stream",
                            "Content-Length": str(len(chunk)),
                        },
                    )
                    if pst != 200:
                        raise RuntimeError(f"part {part_no} HTTP {pst}: {presp.decode(errors='replace')}")
                    parts.append(json.loads(presp))
                    part_no += 1
                complete_body = json.dumps(
                    {
                        "uploadId": upload_id,
                        "parts": parts,
                        "sha256": merged_sha,
                        "size": len(merged_bytes),
                        "submissions": valid_inbox,
                        **({"exeName": exe_name} if exe_name else {}),
                    }
                ).encode()
                cst, cresp = api_request(
                    "POST",
                    f"/internal/pool/foz/{bucket}/{game_id}/multipart/complete",
                    data=complete_body,
                    headers={"Content-Type": "application/json"},
                )
                if cst != 200:
                    raise RuntimeError(f"complete HTTP {cst}: {cresp.decode(errors='replace')}")
            except Exception as err:
                print(f"  [error] multipart pool upload failed: {err}", file=sys.stderr)
                qs = urllib.parse.urlencode({"uploadId": upload_id})
                api_request("DELETE", f"/internal/pool/foz/{bucket}/{game_id}/multipart/abort?{qs}")
                return []
        print(f"  published pool ({len(merged_bytes)} B, +{valid_inbox} valid submission(s))")
        return processed_keys


def main() -> int:
    st_stats, stats_body = api_request("GET", "/internal/stats")
    if st_stats == 200:
        stats = json.loads(stats_body)
        if stats.get("poolBytes", 0) >= MAX_TOTAL_POOL_BYTES:
            print(f"Pool total {stats['poolBytes']} B reached {MAX_TOTAL_POOL_BYTES} B cap; skipping publish.")
            return 0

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
