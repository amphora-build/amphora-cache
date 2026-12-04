# amphora-cache

Cloudflare Worker + R2 + GitHub Actions crowdsourced shader cache pool for [Amphora](https://github.com/amphora-dev/amphora).

## Architecture

- **Cloudflare R2 (`amphora-cache`)**: stores merged GPU-agnostic Fossilize `.foz` pipeline databases (`pool/foz/<bucket>/<gameId>.foz`), per-game metadata, per-bucket `index.json`, and incoming user uploads (`inbox/foz/<bucket>/<gameId>/<sha256>.foz`).
- **Cloudflare Worker (`https://amphora-cache.512.pub`)**:
  - `GET /v1/foz/:bucket/index.json` — bucket catalog
  - `GET /v1/foz/:bucket/:gameId.meta.json` — latest pool SHA-256, size, and update timestamp
  - `GET /v1/foz/:bucket/:gameId.foz` — stream merged `.foz` (`ETag` / `304`, `X-Content-Sha256`)
  - `POST /v1/foz/:bucket/:gameId/submit` — validate `\x81FOSSILIZEDB` header, size (≤ 20 MiB), SHA-256 dedupe, rate limit, and queue into R2 `inbox/`
- **GitHub Actions (`.github/workflows/merge.yml`)**: periodically validates pending `inbox/` files with `fossilize-list`, merges & deduplicates via Valve's `fossilize-merge-db`, publishes updated pools to R2, and cleans merged inbox entries.

## Bucketing

Buckets partition by translation-layer major versions only (e.g. `dxvk3-vkd3d3`), **not** by GPU model or Turnip version. Each Amphora device runs `fossilize-replay` locally against its own Turnip GPU driver before launch.

## Local Development

```bash
npm install
npm run typecheck
npm test
```
