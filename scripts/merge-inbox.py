#!/usr/bin/env python3
"""Merge pending Fossilize .foz uploads from R2 inbox into deduplicated pools."""

from __future__ import annotations

import collections
import datetime
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

BASE_URL = os.environ.get("AMPHORA_CACHE_URL", "https://cache.amphora.build").rstrip("/")
MERGE_TOKEN = os.environ.get("MERGE_TOKEN", "").strip()
FOSSILIZE_MERGE = os.environ.get("FOSSILIZE_MERGE_DB", "fossilize-merge-db")
FOSSILIZE_LIST = os.environ.get("FOSSILIZE_LIST", "fossilize-list")
# Fossilize resource tags (cli/fossilize_list.cpp):
# 0=applicationInfo (default when --tag is omitted), 4=shaderModule,
# 6=graphicsPipeline, 7=computePipeline, 9=raytracingPipeline.
FOZ_COUNT_TAGS = (4, 6, 7, 9)
MAX_SUBMISSION_ENTRIES = 200_000
MAX_SINGLE_PUT_BYTES = 80 * 1024 * 1024  # <= 80 MiB uses single PUT; > 80 MiB uses R2 multipart
MULTIPART_CHUNK_BYTES = 50 * 1024 * 1024  # 50 MiB per multipart chunk (< 100 MiB CF HTTP limit)
MAX_POOL_BYTES = 256 * 1024 * 1024  # 256 MiB cap per game pool (supports large DX12/UE5 AAA games)
MAX_TOTAL_POOL_BYTES = 8 * 1024 * 1024 * 1024  # 8 GiB total pool cap (< 10 GiB R2 free tier)

# Ed25519 pool signing (must match the :sdk verifier bit-for-bit)
SIGNING_DOMAIN = "amphora-foz-v1"
DEFAULT_KEY_ID = "amphora-cache-2026-12"
ED25519_SIGNATURE_BYTES = 64
OPENSSL_BIN = os.environ.get("OPENSSL_BIN", "openssl")  # needs OpenSSL >= 3.0 (LibreSSL lacks -rawin)
SIGNING_PRIVATE_KEY = os.environ.get("SIGNING_PRIVATE_KEY", "")
SIGNING_KEY_ID = os.environ.get("SIGNING_KEY_ID", "").strip() or DEFAULT_KEY_ID
TRUTHY = ("1", "true", "yes")
RESIGN_EXISTING = os.environ.get("RESIGN_EXISTING", "0").strip().lower() in TRUTHY
RESIGN_ALL = os.environ.get("RESIGN_ALL", "0").strip().lower() in TRUTHY  # re-sign even validly signed entries
RESIGN_BUCKETS = [b.strip() for b in os.environ.get("RESIGN_BUCKETS", "dxvk3-vkd3d3").split(",") if b.strip()]
SHA256_RE = re.compile(r"[0-9a-f]{64}")
SIGNATURE_RE = re.compile(r"[0-9a-f]{128}")


class SigningError(RuntimeError):
    pass


def utc_now_iso() -> str:
    """ISO-8601 UTC timestamp in the same shape as JS Date.toISOString(), e.g. 2026-12-05T06:13:00.123Z."""
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def canonical_pool_message(bucket: str, game_id: str, sha256: str, size: int, updated_at: str) -> bytes:
    """UTF-8 bytes of amphora-foz-v1\\n{bucket}\\n{gameId}\\n{sha256}\\n{size}\\n{updatedAt} (no trailing newline)."""
    sha = sha256.lower() if isinstance(sha256, str) else ""
    if not SHA256_RE.fullmatch(sha):
        raise ValueError(f"invalid sha256: {sha256!r}")
    if isinstance(size, bool) or not isinstance(size, int) or size < 0:
        raise ValueError(f"invalid size: {size!r}")
    for name, field in (("bucket", bucket), ("gameId", game_id), ("updatedAt", updated_at)):
        if not isinstance(field, str) or not field or "\n" in field or "\r" in field:
            raise ValueError(f"invalid {name}: {field!r}")
    return f"{SIGNING_DOMAIN}\n{bucket}\n{game_id}\n{sha}\n{size}\n{updated_at}".encode("utf-8")


def normalize_pem(pem: str) -> bytes:
    """Accept PEM pasted with literal \\n escapes (common in CI secrets) and ensure a trailing newline."""
    pem = pem.strip()
    if "\\n" in pem and "\n" not in pem:
        pem = pem.replace("\\n", "\n")
    return (pem + "\n").encode("ascii")


def _cryptography_serialization():
    try:
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric import ed25519  # noqa: F401
    except ImportError:
        return None
    return serialization


def _resolve_backend(backend: str) -> str:
    if backend == "auto":
        return "cryptography" if _cryptography_serialization() else "openssl"
    if backend not in ("cryptography", "openssl"):
        raise ValueError(f"unknown signing backend: {backend}")
    return backend


def _write_private_file(path: pathlib.Path, data: bytes) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as fh:
        fh.write(data)


def _run_openssl(args: list[str], inputs: dict[str, bytes], output: str | None = None) -> tuple[int, bytes, str]:
    """Run `openssl <args>` where `{name}` placeholders refer to 0600 temp files (removed in `finally`)."""
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="amphora-sign-"))  # mkdtemp creates the directory with mode 0700
    try:
        for name, data in inputs.items():
            _write_private_file(tmp / name, data)
        names = [*inputs, *([output] if output else [])]
        argv = [OPENSSL_BIN, *[a.format(**{n.replace(".", "_"): str(tmp / n) for n in names}) for a in args]]
        try:
            res = subprocess.run(argv, capture_output=True, timeout=30)
        except FileNotFoundError as err:
            raise SigningError(f"{OPENSSL_BIN} not found; install OpenSSL >= 3.0 or set OPENSSL_BIN") from err
        stderr = res.stderr.decode(errors="replace").strip().splitlines()
        out = (tmp / output).read_bytes() if output and res.returncode == 0 and (tmp / output).is_file() else b""
        return res.returncode, out, stderr[0] if stderr else ""
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def public_key_from_private(private_key_pem: str, backend: str = "auto") -> str:
    pem = normalize_pem(private_key_pem)
    if _resolve_backend(backend) == "cryptography":
        serialization = _cryptography_serialization()
        key = serialization.load_pem_private_key(pem, password=None)
        return key.public_key().public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
        ).decode("ascii")
    rc, out, err = _run_openssl(["pkey", "-in", "{key_pem}", "-pubout", "-out", "{pub_pem}"], {"key.pem": pem}, "pub.pem")
    if rc != 0 or not out:
        raise SigningError(f"openssl pkey -pubout failed ({rc}): {err} (requires OpenSSL >= 3.0)")
    return out.decode("ascii")


def sign_pool_metadata(
    bucket: str,
    game_id: str,
    sha256: str,
    size: int,
    updated_at: str,
    private_key_pem: str,
    key_id: str = DEFAULT_KEY_ID,
    backend: str = "auto",
) -> dict[str, str]:
    """Ed25519-sign the canonical pool message; returns {"signature": <128 lowercase hex>, "keyId": key_id}."""
    message = canonical_pool_message(bucket, game_id, sha256, size, updated_at)
    pem = normalize_pem(private_key_pem)
    if _resolve_backend(backend) == "cryptography":
        from cryptography.hazmat.primitives.asymmetric import ed25519

        key = _cryptography_serialization().load_pem_private_key(pem, password=None)
        if not isinstance(key, ed25519.Ed25519PrivateKey):
            raise SigningError("SIGNING_PRIVATE_KEY is not an Ed25519 key")
        sig = key.sign(message)
    else:
        rc, sig, err = _run_openssl(
            ["pkeyutl", "-sign", "-rawin", "-inkey", "{key_pem}", "-in", "{msg}", "-out", "{sig}"],
            {"key.pem": pem, "msg": message},
            "sig",
        )
        if rc != 0:
            raise SigningError(f"openssl pkeyutl -sign -rawin failed ({rc}): {err} (requires OpenSSL >= 3.0)")
    if len(sig) != ED25519_SIGNATURE_BYTES:
        raise SigningError(f"unexpected signature length {len(sig)} (is SIGNING_PRIVATE_KEY an Ed25519 key?)")
    return {"signature": sig.hex(), "keyId": key_id}


def verify_pool_signature(
    bucket: str,
    game_id: str,
    sha256: str,
    size: int,
    updated_at: str,
    signature: str,
    public_key_pem: str,
    backend: str = "auto",
) -> bool:
    try:
        message = canonical_pool_message(bucket, game_id, sha256, size, updated_at)
    except ValueError:
        return False
    if not isinstance(signature, str) or not SIGNATURE_RE.fullmatch(signature):
        return False
    sig = bytes.fromhex(signature)
    pem = normalize_pem(public_key_pem)
    if _resolve_backend(backend) == "cryptography":
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives.asymmetric import ed25519

        key = _cryptography_serialization().load_pem_public_key(pem)
        if not isinstance(key, ed25519.Ed25519PublicKey):
            return False
        try:
            key.verify(sig, message)
        except InvalidSignature:
            return False
        return True
    rc, _, _ = _run_openssl(
        ["pkeyutl", "-verify", "-rawin", "-pubin", "-inkey", "{pub_pem}", "-in", "{msg}", "-sigfile", "{sig}"],
        {"pub.pem": pem, "msg": message, "sig": sig},
    )
    return rc == 0


def signing_self_test(private_key_pem: str, key_id: str) -> str:
    """Sign and verify a probe payload so a broken key or OpenSSL fails the job before anything is published."""
    public_key_pem = public_key_from_private(private_key_pem)
    probe = ("self-test", "0" * 16, "0" * 64, 0, utc_now_iso())
    signed = sign_pool_metadata(*probe, private_key_pem, key_id)
    if not verify_pool_signature(*probe, signed["signature"], public_key_pem):
        raise SigningError("signature self-test failed to verify")
    return public_key_pem


def pool_signing_fields(bucket: str, game_id: str, sha256: str, size: int, updated_at: str) -> dict[str, str]:
    fields = {"updatedAt": updated_at}
    if SIGNING_PRIVATE_KEY:
        fields.update(sign_pool_metadata(bucket, game_id, sha256, size, updated_at, SIGNING_PRIVATE_KEY, SIGNING_KEY_ID))
    return fields


def needs_resign(
    bucket: str, game_id: str, meta: dict, entry: dict, public_key_pem: str, key_id: str, resign_all: bool = False
) -> bool:
    """True unless meta.json and its index.json entry already carry the same valid signature for `key_id`."""
    if resign_all:
        return True
    fields = ("sha256", "size", "updatedAt", "signature", "keyId")
    if meta.get("keyId") != key_id or any(meta.get(f) != entry.get(f) for f in fields):
        return True
    return not verify_pool_signature(
        bucket, game_id, meta.get("sha256"), meta.get("size"), meta.get("updatedAt"), meta.get("signature"), public_key_pem
    )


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
    """Validate that a .foz archive is parseable by fossilize-list and return its shader/pipeline entry count."""
    if not path.is_file() or path.stat().st_size < 64:
        return None
    total = 0
    for tag in FOZ_COUNT_TAGS:
        res = subprocess.run(
            [FOSSILIZE_LIST, "--tag", str(tag), str(path)],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if res.returncode != 0:
            print(f"  [reject] {path.name} (tag {tag}): {res.stderr.strip()}", file=sys.stderr)
            return None
        total += sum(1 for line in res.stdout.splitlines() if line.strip())
    if total <= 0:
        print(f"  [reject] {path.name}: 0 shader/pipeline entries", file=sys.stderr)
        return None
    return total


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
        try:
            signing = pool_signing_fields(bucket, game_id, merged_sha, len(merged_bytes), utc_now_iso())
        except (SigningError, ValueError) as err:
            print(f"  [error] signing failed: {err}", file=sys.stderr)
            return []
        if len(merged_bytes) <= MAX_SINGLE_PUT_BYTES:
            put_headers = {
                "Content-Type": "application/octet-stream",
                "Content-Length": str(len(merged_bytes)),
                "X-Content-Sha256": merged_sha,
                "X-Amphora-Submissions": str(valid_inbox),
                "X-Amphora-Updated-At": signing["updatedAt"],
            }
            if exe_name:
                put_headers["X-Amphora-Exe"] = exe_name
            if "signature" in signing:
                put_headers["X-Amphora-Signature"] = signing["signature"]
                put_headers["X-Amphora-Key-Id"] = signing["keyId"]
            st, resp = api_request("PUT", f"/internal/pool/foz/{bucket}/{game_id}", data=merged_bytes, headers=put_headers)
            if st != 200:
                print(f"  [error] PUT pool failed ({st}): {resp.decode(errors='replace')}", file=sys.stderr)
                return []
        else:
            start_headers = {"X-Content-Sha256": merged_sha, "X-Amphora-Updated-At": signing["updatedAt"]}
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
                        **signing,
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
        signed_note = f", signed keyId={signing['keyId']}" if "keyId" in signing else ", unsigned"
        print(f"  published pool ({len(merged_bytes)} B, {merged_entries} entries, +{valid_inbox} valid submission(s){signed_note})")
        return processed_keys


def resign_existing(buckets: list[str], public_key_pem: str) -> int:
    """Sign already-published pools in place via POST /internal/pool/foz/<bucket>/<gameId>/resign."""
    failures = signed = skipped = 0
    for bucket in buckets:
        index_key = f"pool/foz/{bucket}/index.json"
        st, body = api_request("GET", f"/internal/object?key={urllib.parse.quote(index_key)}")
        if st == 404:
            print(f"==> Re-sign {bucket}: no index.json; skipping")
            continue
        if st != 200:
            print(f"  [error] GET {index_key} failed ({st}): {body.decode(errors='replace')}", file=sys.stderr)
            failures += 1
            continue
        games = json.loads(body).get("games", {})
        print(f"==> Re-sign {bucket}: {len(games)} pool(s)")
        for game_id, entry in sorted(games.items()):
            meta_key = f"pool/foz/{bucket}/{game_id}.meta.json"
            st, mbody = api_request("GET", f"/internal/object?key={urllib.parse.quote(meta_key)}")
            if st != 200:
                print(f"  [error] GET {meta_key} failed ({st})", file=sys.stderr)
                failures += 1
                continue
            meta = json.loads(mbody)
            if not needs_resign(bucket, game_id, meta, entry, public_key_pem, SIGNING_KEY_ID, RESIGN_ALL):
                skipped += 1
                continue
            try:
                # Keep the pool's existing updatedAt: the .foz content is unchanged, only the signature is added.
                fields = {"sha256": meta["sha256"], "size": meta["size"], "updatedAt": meta["updatedAt"]}
                fields.update(
                    sign_pool_metadata(
                        bucket, game_id, fields["sha256"], fields["size"], fields["updatedAt"], SIGNING_PRIVATE_KEY, SIGNING_KEY_ID
                    )
                )
            except (KeyError, ValueError, SigningError) as err:
                print(f"  [error] cannot sign {bucket}/{game_id}: {err}", file=sys.stderr)
                failures += 1
                continue
            st, resp = api_request(
                "POST",
                f"/internal/pool/foz/{bucket}/{game_id}/resign",
                data=json.dumps(fields).encode(),
                headers={"Content-Type": "application/json"},
            )
            if st != 200:
                print(f"  [error] resign {bucket}/{game_id} failed ({st}): {resp.decode(errors='replace')}", file=sys.stderr)
                failures += 1
                continue
            signed += 1
            print(f"  re-signed {game_id[:16]} (keyId={SIGNING_KEY_ID})")
    print(f"Re-sign done: {signed} signed, {skipped} already valid, {failures} failure(s).")
    return 1 if failures else 0


def merge_inbox() -> int:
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


def main() -> int:
    if not MERGE_TOKEN:
        print("ERROR: MERGE_TOKEN is not set", file=sys.stderr)
        return 1
    public_key_pem = ""
    if SIGNING_PRIVATE_KEY:
        try:
            public_key_pem = signing_self_test(SIGNING_PRIVATE_KEY, SIGNING_KEY_ID)
        except Exception as err:  # bad PEM, wrong key type, or OpenSSL without -rawin: fail before publishing
            print(f"ERROR: Ed25519 signing self-test failed: {err}", file=sys.stderr)
            return 1
        print(f"Ed25519 pool signing enabled (keyId={SIGNING_KEY_ID}).")
    elif RESIGN_EXISTING:
        print("ERROR: RESIGN_EXISTING=1 requires SIGNING_PRIVATE_KEY", file=sys.stderr)
        return 1
    else:
        print("[warn] SIGNING_PRIVATE_KEY not set; publishing unsigned pools.", file=sys.stderr)

    rc = merge_inbox()
    if RESIGN_EXISTING:
        rc = resign_existing(RESIGN_BUCKETS, public_key_pem) or rc
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
