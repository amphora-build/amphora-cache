#!/usr/bin/env python3
"""Sign and publish an Amphora maintained per-game fixes bundle (v1.json) to amphora-cache.

Usage:
  SIGNING_PRIVATE_KEY=... MERGE_TOKEN=... python3 scripts/publish-fixes.py --bundle out/v1.json
  SIGNING_PRIVATE_KEY=... python3 scripts/publish-fixes.py --bundle out/v1.json --dry-run
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import pathlib
import sys
import urllib.error
import urllib.request

FIXES_SIGNING_DOMAIN = "amphora-fixes-v1"
FIXES_FORMAT = 1


def _load_merge_module():
    path = pathlib.Path(__file__).resolve().parent / "merge-inbox.py"
    spec = importlib.util.spec_from_file_location("amphora_merge_inbox", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"unable to load {path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def canonical_fixes_message(fmt: int, sha256: str, size: int, updated_at: str) -> bytes:
    """UTF-8 bytes of amphora-fixes-v1\\n{format}\\n{sha256_lower}\\n{size}\\n{updatedAt} (no trailing newline)."""
    mod = _load_merge_module()
    sha = sha256.lower() if isinstance(sha256, str) else ""
    if not mod.SHA256_RE.fullmatch(sha):
        raise ValueError(f"invalid sha256: {sha256!r}")
    if isinstance(fmt, bool) or not isinstance(fmt, int) or fmt != FIXES_FORMAT:
        raise ValueError(f"unsupported fixes format: {fmt!r}")
    if isinstance(size, bool) or not isinstance(size, int) or size < 2:
        raise ValueError(f"invalid size: {size!r}")
    if not isinstance(updated_at, str) or not updated_at or "\n" in updated_at or "\r" in updated_at:
        raise ValueError(f"invalid updated_at: {updated_at!r}")
    return f"{FIXES_SIGNING_DOMAIN}\n{fmt}\n{sha}\n{size}\n{updated_at}".encode("utf-8")


def sign_fixes_metadata(
    fmt: int,
    sha256: str,
    size: int,
    updated_at: str,
    private_key_pem: str,
    key_id: str | None = None,
    backend: str = "auto",
) -> dict[str, str]:
    mod = _load_merge_module()
    resolved_key_id = (key_id or mod.DEFAULT_KEY_ID).strip()
    message = canonical_fixes_message(fmt, sha256, size, updated_at)
    pem = mod.normalize_pem(private_key_pem)
    if mod._resolve_backend(backend) == "cryptography":
        from cryptography.hazmat.primitives.asymmetric import ed25519

        key = mod._cryptography_serialization().load_pem_private_key(pem, password=None)
        if not isinstance(key, ed25519.Ed25519PrivateKey):
            raise mod.SigningError("SIGNING_PRIVATE_KEY is not an Ed25519 key")
        sig = key.sign(message)
    else:
        rc, sig, err = mod._run_openssl(
            ["pkeyutl", "-sign", "-rawin", "-inkey", "{key_pem}", "-in", "{msg}", "-out", "{sig}"],
            {"key.pem": pem, "msg": message},
            "sig",
        )
        if rc != 0:
            raise mod.SigningError(f"openssl pkeyutl -sign -rawin failed ({rc}): {err} (requires OpenSSL >= 3.0)")
    if len(sig) != mod.ED25519_SIGNATURE_BYTES:
        raise mod.SigningError(f"unexpected signature length {len(sig)}")
    return {"signature": sig.hex(), "keyId": resolved_key_id}


def verify_fixes_signature(
    fmt: int,
    sha256: str,
    size: int,
    updated_at: str,
    signature_hex: str,
    public_key_pem: str,
    backend: str = "auto",
) -> bool:
    mod = _load_merge_module()
    if not mod.SIGNATURE_RE.fullmatch(signature_hex or ""):
        return False
    message = canonical_fixes_message(fmt, sha256, size, updated_at)
    sig = bytes.fromhex(signature_hex)
    pem = mod.normalize_pem(public_key_pem)
    if mod._resolve_backend(backend) == "cryptography":
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives.asymmetric import ed25519

        pub = mod._cryptography_serialization().load_pem_public_key(pem)
        if not isinstance(pub, ed25519.Ed25519PublicKey):
            return False
        try:
            pub.verify(sig, message)
            return True
        except InvalidSignature:
            return False
    rc, _, _ = mod._run_openssl(
        ["pkeyutl", "-verify", "-rawin", "-pubin", "-inkey", "{pub_pem}", "-in", "{msg}", "-sigfile", "{sig}"],
        {"pub.pem": pem, "msg": message, "sig": sig},
    )
    return rc == 0


def _bundle_from_fixes_dir(fixes_dir: pathlib.Path, updated_at: str) -> bytes:
    if not fixes_dir.is_dir():
        raise ValueError(f"fixes directory not found: {fixes_dir}")
    fixes = []
    for path in sorted(p for p in fixes_dir.glob("*.json") if p.is_file()):
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict) or not raw.get("match") or not raw.get("reason"):
            raise ValueError(f"invalid fix file: {path}")
        values = raw.get("values")
        if values is None:
            raw["values"] = {}
            values = {}
        if not isinstance(values, dict):
            raise ValueError(f"invalid fix values in {path}")
        has_action = any(raw.get(k) for k in ("registry", "iniPatches", "exeRewrite", "addons"))
        if not values and not has_action:
            raise ValueError(f"fix has neither values nor actions: {path}")
        fixes.append(raw)
    bundle = {"format": FIXES_FORMAT, "updatedAt": updated_at, "fixes": fixes}
    return (json.dumps(bundle, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description="Sign and publish Amphora per-game fixes bundle (v1.json).")
    src = parser.add_mutually_exclusive_group(required=True)
    src.add_argument("--bundle", type=pathlib.Path, help="Path to v1.json produced by sync-fixes.py --bundle")
    src.add_argument("--fixes-dir", type=pathlib.Path, help="Directory of per-game fixes/*.json to bundle and publish")
    parser.add_argument("--base-url", default=os.environ.get("AMPHORA_CACHE_URL", "https://cache.amphora.build"))
    parser.add_argument("--key-id", default=os.environ.get("SIGNING_KEY_ID", ""))
    parser.add_argument("--if-changed", action="store_true", help="Skip publish when live fixes array is already identical")
    parser.add_argument("--dry-run", action="store_true", help="Sign and print metadata without uploading")
    args = parser.parse_args()

    mod = _load_merge_module()
    raw_bytes = (
        args.bundle.read_bytes()
        if args.bundle is not None
        else _bundle_from_fixes_dir(args.fixes_dir, mod.utc_now_iso())
    )
    parsed = json.loads(raw_bytes.decode("utf-8"))
    if parsed.get("format") != FIXES_FORMAT or not isinstance(parsed.get("fixes"), list):
        print("ERROR: bundle must be JSON with format=1 and a fixes array", file=sys.stderr)
        return 1

    if args.if_changed:
        live_url = f"{args.base_url.rstrip('/')}/v1/fixes/v1.json"
        try:
            live_req = urllib.request.Request(live_url, headers={"User-Agent": "amphora-cache-publisher/1"})
            with urllib.request.urlopen(live_req, timeout=15) as resp:
                live = json.loads(resp.read().decode("utf-8"))
            if live.get("format") == FIXES_FORMAT and live.get("fixes") == parsed.get("fixes"):
                print(f"Unchanged ({len(parsed['fixes'])} fix(es) already live); skipping publish.")
                return 0
        except urllib.error.HTTPError as err:
            if err.code != 404:
                print(f"Note: live check returned HTTP {err.code}; proceeding with publish.")
        except Exception as err:
            print(f"Note: live check failed ({err}); proceeding with publish.")

    priv_pem = os.environ.get("SIGNING_PRIVATE_KEY", "").strip()
    if not priv_pem:
        print("ERROR: SIGNING_PRIVATE_KEY environment variable is required", file=sys.stderr)
        return 1
    updated_at = str(parsed.get("updatedAt") or mod.utc_now_iso())
    sha = hashlib.sha256(raw_bytes).hexdigest()
    sig = sign_fixes_metadata(FIXES_FORMAT, sha, len(raw_bytes), updated_at, priv_pem, key_id=args.key_id or None)

    meta = {
        "format": FIXES_FORMAT,
        "sha256": sha,
        "size": len(raw_bytes),
        "updatedAt": updated_at,
        **sig,
    }
    if args.dry_run:
        print(json.dumps(meta, indent=2))
        return 0

    token = os.environ.get("MERGE_TOKEN", "").strip()
    if not token:
        print("ERROR: MERGE_TOKEN environment variable is required for upload", file=sys.stderr)
        return 1

    url = f"{args.base_url.rstrip('/')}/internal/fixes/v1"
    req = urllib.request.Request(
        url,
        data=raw_bytes,
        method="PUT",
        headers={
            "Authorization": f"Bearer {token}",
            "User-Agent": "amphora-cache-publisher/1",
            "Content-Type": "application/json; charset=utf-8",
            "X-Content-Sha256": sha,
            "X-Amphora-Updated-At": updated_at,
            "X-Amphora-Signature": sig["signature"],
            "X-Amphora-Key-Id": sig["keyId"],
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            print(f"Published ({resp.status}): {body}")
            return 0
    except urllib.error.HTTPError as err:
        print(f"ERROR: upload failed ({err.code}): {err.read().decode('utf-8', errors='replace')}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
