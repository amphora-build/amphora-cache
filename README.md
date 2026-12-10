# amphora-cache

> [!NOTE]
> Ongoing development lives under [`amphora-build`](https://github.com/amphora-build). The [`amphora-dev`](https://github.com/amphora-dev) organization is a frozen submission snapshot reserved for the **Kiroween 2026** hackathon.

Cloudflare Worker + R2 + GitHub Actions crowdsourced shader cache pool for [Amphora](https://github.com/amphora-build/amphora).

## Architecture

- **Cloudflare R2 (`amphora-cache`)**: stores merged GPU-agnostic Fossilize `.foz` pipeline databases (`pool/foz/<bucket>/<gameId>.foz`), per-game metadata, per-bucket `index.json`, and incoming user uploads (`inbox/foz/<bucket>/<gameId>/<sha256>.foz`).
- **Cloudflare Worker (`https://cache.amphora.build`)**:
  - `GET /v1/foz/:bucket/index.json` — bucket catalog
  - `GET /v1/foz/:bucket/:gameId.meta.json` — latest pool SHA-256, size, update timestamp, and Ed25519 `signature` / `keyId`
  - `GET /v1/foz/:bucket/:gameId.foz` — stream merged `.foz` (up to 256 MiB per game pool; `ETag` / `304`, `X-Content-Sha256`)
  - `POST /v1/foz/:bucket/:gameId/submit` — optional `X-Amphora-Device` (legacy `X-Amphora-Gpu` still accepted); validate `\x81FOSSILIZEDB` header, size (≤ 95 MiB zero-memory streaming via `FixedLengthStream` + R2 native SHA-256 with `X-Content-Sha256`, ≤ 16 MiB buffered fallback), SHA-256 dedupe, rate limit, and queue into R2 `inbox/`
  - `GET /v1/fixes/v1.meta.json` & `GET /v1/fixes/v1.json` — Ed25519-signed maintained per-game fixes catalog (`amphora-fixes-v1\n{format}\n{sha256_lower}\n{size}\n{updatedAt}`), published via `PUT /internal/fixes/v1` (`scripts/publish-fixes.py`)
  - `GET /internal/stats` & `REMOTE_DISABLED` / `SUBMIT_DISABLED` kill switches — R2 quota monitoring and instant service circuit-breaking
- **GitHub Actions (`.github/workflows/merge.yml`)**: periodically validates pending `inbox/` files with `fossilize-list`, merges & deduplicates via Valve's `fossilize-merge-db` (up to 256 MiB per pool via R2 multipart uploads, 8 GiB total pool cap), Ed25519-signs and publishes updated pools to R2, and cleans merged inbox entries.

## Pool Signing

Every published pool's `meta.json` and `index.json` entry carries `signature` (128-char lowercase hex) and `keyId` (`amphora-cache-2026-12`). The merger signs offline with the `SIGNING_PRIVATE_KEY` secret (PKCS#8 PEM Ed25519; the Worker never sees the private key). The `:sdk` verifies RFC 8032 Ed25519 over the UTF-8 bytes of the following, with no trailing newline:

```text
amphora-foz-v1\n{bucket}\n{gameId}\n{sha256_lower}\n{size}\n{updatedAt}
```

`updatedAt` is the exact string stored in `meta.json` / `index.json`, supplied by the merger (`X-Amphora-Updated-At` on `PUT /internal/pool/foz/:bucket/:gameId`, `updatedAt` in the multipart `complete` body) together with `X-Amphora-Signature` / `X-Amphora-Key-Id` (or `signature` / `keyId`).

- Signing uses Python `cryptography` when installed, otherwise `openssl pkeyutl -sign -rawin` (OpenSSL >= 3.0; macOS LibreSSL lacks `-rawin`, so set `OPENSSL_BIN=/opt/homebrew/opt/openssl@3/bin/openssl`).
- Re-sign existing pools without re-uploading: run the **Merge Fossilize Inbox** workflow manually with `resign_existing: true` (`RESIGN_EXISTING=1`). It calls `POST /internal/pool/foz/:bucket/:gameId/resign` with `{ sha256, size, updatedAt, signature, keyId }` for every entry in `RESIGN_BUCKETS` (default `dxvk3-vkd3d3`) lacking a valid signature for the current `keyId` (`RESIGN_ALL=1` re-signs everything). The Worker rejects the call with `409` unless `sha256` / `size` match the published pool.
- Generate a key pair: `openssl genpkey -algorithm ed25519 -out signing.pem && openssl pkey -in signing.pem -pubout`.

## Bucketing

Buckets partition by translation-layer major versions only (e.g. `dxvk3-vkd3d3`), **not** by GPU model or Turnip version. Each Amphora device runs `fossilize-replay` locally against its own Turnip GPU driver before launch.

## Local Development

```bash
npm install
npm run typecheck
npm test
python3 -m unittest scripts/test_signing.py
```
