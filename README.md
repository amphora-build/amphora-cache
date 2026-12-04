# amphora-cache

> [!NOTE]
> Ongoing development lives under [`amphora-build`](https://github.com/amphora-build). The [`amphora-dev`](https://github.com/amphora-dev) organization is a frozen submission snapshot reserved for the **Kiroween 2026** hackathon.

Cloudflare Worker + R2 + GitHub Actions crowdsourced shader cache pool for [Amphora](https://github.com/amphora-build/amphora).

## Architecture

- **Cloudflare R2 (`amphora-cache`)**: stores merged GPU-agnostic Fossilize `.foz` pipeline databases (`pool/foz/<bucket>/<gameId>.foz`), per-game metadata, per-bucket `index.json`, and incoming user uploads (`inbox/foz/<bucket>/<gameId>/<sha256>.foz`).
- **Cloudflare Worker (`https://cache.amphora.build`)**:
  - `GET /v1/foz/:bucket/index.json` — bucket catalog
  - `GET /v1/foz/:bucket/:gameId.meta.json` — latest pool SHA-256, size, and update timestamp
  - `GET /v1/foz/:bucket/:gameId.foz` — stream merged `.foz` (up to 256 MiB per game pool; `ETag` / `304`, `X-Content-Sha256`)
  - `POST /v1/foz/:bucket/:gameId/submit` — validate `\x81FOSSILIZEDB` header, size (≤ 95 MiB zero-memory streaming via `FixedLengthStream` + R2 native SHA-256 with `X-Content-Sha256`, ≤ 16 MiB buffered fallback), SHA-256 dedupe, rate limit, and queue into R2 `inbox/`
  - `GET /internal/stats` & `REMOTE_DISABLED` / `SUBMIT_DISABLED` kill switches — R2 quota monitoring and instant service circuit-breaking
- **GitHub Actions (`.github/workflows/merge.yml`)**: periodically validates pending `inbox/` files with `fossilize-list`, merges & deduplicates via Valve's `fossilize-merge-db` (up to 256 MiB per pool via R2 multipart uploads, 8 GiB total pool cap), publishes updated pools to R2, and cleans merged inbox entries.

## Bucketing

Buckets partition by translation-layer major versions only (e.g. `dxvk3-vkd3d3`), **not** by GPU model or Turnip version. Each Amphora device runs `fossilize-replay` locally against its own Turnip GPU driver before launch.

## Local Development

```bash
npm install
npm run typecheck
npm test
```
