# amphora-cache

> [!NOTE]
> Ongoing development lives under [`amphora-build`](https://github.com/amphora-build). The [`amphora-dev`](https://github.com/amphora-dev) organization is a frozen submission snapshot reserved for the **Kiroween 2026** hackathon.

Cloudflare Worker + R2 + GitHub Actions signed content & cache service (`https://cache.amphora.build`) for [Amphora](https://github.com/amphora-build/amphora).

## Architecture (3 Parallel Signed Channels)

All three public channels share one Cloudflare Worker, one R2 bucket (`amphora-cache`), one Ed25519 signing key (`amphora-cache-2026-12`), and one kill switch (`REMOTE_DISABLED`):

1. **Runtime Channel (`/v1/runtime/p:protocol.{meta.json,json}`)** — protocol-scoped Wine/FEX/DXVK/vkd3d/Turnip + Wine Mono manifests so compatible runtime updates ship independently of APK releases (`PUT /internal/runtime/p:protocol`, `scripts/publish-runtime.py`, `.github/workflows/publish-runtime.yml`).
   - Signing payload: `amphora-runtime-v1\n{protocol}\n{format}\n{sha256_lower}\n{size}\n{updatedAt}`
2. **Per-Game Fixes Channel (`/v1/fixes/v1.{meta.json,json}`)** — curated `SettingsCatalog` per-game overrides synced from `amphora-build/amphora/fixes/*.json` (`PUT /internal/fixes/v1`, `scripts/publish-fixes.py`, `.github/workflows/publish-fixes.yml`).
   - Signing payload: `amphora-fixes-v1\n{format}\n{sha256_lower}\n{size}\n{updatedAt}`
3. **Shader Cache Pool (`/v1/foz/:bucket/...`)** — crowdsourced GPU-agnostic Fossilize `.foz` databases (`index.json`, `:gameId.meta.json`, `:gameId.foz`, `POST :gameId/submit`), merged every 6 hours by `.github/workflows/merge.yml`.
   - Signing payload: `amphora-foz-v1\n{bucket}\n{gameId}\n{sha256_lower}\n{size}\n{updatedAt}`

- **Cloudflare Worker (`https://cache.amphora.build`)**:
  - `GET/HEAD /v1/runtime/p:protocol.meta.json` & `/v1/runtime/p:protocol.json`
  - `GET/HEAD /v1/fixes/v1.meta.json` & `/v1/fixes/v1.json`
  - `GET /v1/foz/:bucket/index.json` — bucket catalog
  - `GET /v1/foz/:bucket/:gameId.meta.json` — latest pool SHA-256, size, update timestamp, and Ed25519 `signature` / `keyId`
  - `GET /v1/foz/:bucket/:gameId.foz` — stream merged `.foz` (up to 256 MiB per game pool; `ETag` / `304`, `X-Content-Sha256`)
  - `POST /v1/foz/:bucket/:gameId/submit` — optional `X-Amphora-Device` (legacy `X-Amphora-Gpu` still accepted); validate `\x81FOSSILIZEDB` header, size (≤ 95 MiB zero-memory streaming via `FixedLengthStream` + R2 native SHA-256 with `X-Content-Sha256`, ≤ 16 MiB buffered fallback), SHA-256 dedupe, rate limit, and queue into R2 `inbox/`
  - `GET /internal/stats` & `REMOTE_DISABLED` / `SUBMIT_DISABLED` kill switches — R2 quota monitoring and instant service circuit-breaking
- **GitHub Actions (`.github/workflows/merge.yml`)**: periodically validates pending `inbox/` files with `fossilize-list`, merges & deduplicates via Valve's `fossilize-merge-db` (up to 256 MiB per pool via R2 multipart uploads, 8 GiB total pool cap), Ed25519-signs and publishes updated pools to R2, and cleans merged inbox entries.

## Pool Signing

Every published pool's `meta.json` and `index.json` entry carries `signature` (128-char lowercase hex) and `keyId` (`amphora-cache-2026-12`). The merger signs offline with the `SIGNING_PRIVATE_KEY` secret (PKCS#8 PEM Ed25519; the Worker never sees the private key). The Worker enforces server-side Ed25519 verification on all `/internal/*` signed publish routes (`PUT /internal/runtime/p:protocol`, `PUT /internal/fixes/v1`, and pool publish/resign) using the public keys configured in `wrangler.toml` `[vars]` (`SIGNING_PUBLIC_KEYS`, returning `503` if unset). The `:sdk` verifies RFC 8032 Ed25519 over the UTF-8 bytes of the following, with no trailing newline:

```text
amphora-foz-v1\n{bucket}\n{gameId}\n{sha256_lower}\n{size}\n{updatedAt}
```

`updatedAt` is the exact string stored in `meta.json` / `index.json`, supplied by the merger (`X-Amphora-Updated-At` on `PUT /internal/pool/foz/:bucket/:gameId`, `updatedAt` in the multipart `complete` body) together with `X-Amphora-Signature` / `X-Amphora-Key-Id` (or `signature` / `keyId`).

- Signing uses Python `cryptography` when installed, otherwise `openssl pkeyutl -sign -rawin` (OpenSSL >= 3.0; macOS LibreSSL lacks `-rawin`, so set `OPENSSL_BIN=/opt/homebrew/opt/openssl@3/bin/openssl`).
- Re-sign existing pools without re-uploading: run the **Merge Fossilize Inbox** workflow manually with `resign_existing: true` (`RESIGN_EXISTING=1`). It calls `POST /internal/pool/foz/:bucket/:gameId/resign` with `{ sha256, size, updatedAt, signature, keyId }` for every entry in `RESIGN_BUCKETS` (default `dxvk3-vkd3d3`) lacking a valid signature for the current `keyId` (`RESIGN_ALL=1` re-signs everything). The Worker rejects the call with `409` unless `sha256` / `size` match the published pool.
- Generate a key pair: `openssl genpkey -algorithm ed25519 -out signing.pem && openssl pkey -in signing.pem -pubout`.

## Bucketing

Buckets partition by translation-layer major versions only (e.g. `dxvk3-vkd3d3`), **not** by GPU model or Turnip version. Each Amphora device runs `fossilize-replay` locally against its own Turnip GPU driver before launch.

## Reusable GitHub Actions & Workflows (Event-Driven, No Polling)

Other repositories (such as `amphora-build/amphora` or third-party SDK hosts running their own `amphora-cache` Worker) can publish on `push` directly without cron polling, using either:

- **Composite Actions** (in your own job after `actions/checkout`):
  - `amphora-build/amphora-cache/.github/actions/publish-fixes@main` (`fixes-dir` or `bundle`)
  - `amphora-build/amphora-cache/.github/actions/publish-runtime@main` (`recipe` or `manifest`)
- **Reusable Workflows (`workflow_call`)**:
  - `amphora-build/amphora-cache/.github/workflows/publish-fixes.yml@main`
  - `amphora-build/amphora-cache/.github/workflows/publish-runtime.yml@main`
- **`repository_dispatch`** (`publish-fixes` / `publish-runtime`): when the signing key stays exclusively inside `amphora-cache` and the caller only holds a minimal dispatch token.

## Local Development

```bash
npm install
npm run typecheck
npm test
python3 -m unittest scripts/test_signing.py
```
