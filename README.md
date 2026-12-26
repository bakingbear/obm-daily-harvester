# obm-daily-harvester

A lightweight, zero-secret GitHub Actions harvester and object-storage archiver for public [Obsidian](https://obsidian.md) community plugins.

- Fetches official `community-plugins.json` and `community-plugin-stats.json`
- Diffs against an existing `data/catalog.json` stored in S3/COS-compatible object storage
- Archives `manifest.json`, `main.js`, `styles.css` (with multi-stage fallback: `releases/latest` -> version tag `releases/download/{tag}/` -> GitHub Releases API -> repo `HEAD`, plus immutable version snapshots)
- Keeps `oldCard.up`/`v` untouched when an updated plugin temporarily lacks `main.js` so the next run retries automatically
- Supports manual `repair-missing-main` workflow scope to rescue previously missing plugin bundles
- Mirrors README images across 5 syntaxes (inline Markdown, reference badges excluding footnotes, `<img>`, `<source srcset>`, Obsidian `![[img.png]]`), compressed to WebP via `sharp`
- Preserves any existing localized card fields (`d`, `s`, `zh`, `an`, `vers[].note`, `uiSig`) untouched and syncs upstream name/author changes
- Emits a compact change queue (`data/health/fui-audit-queue.json`) for downstream processing
- Mirrors the latest Linux Obsidian AppImage into object storage
- Sends an optional HMAC-SHA256 signed webhook notification on completion
- Includes a monthly `keepalive.yml` workflow so GitHub does not pause scheduled runs after 60 days without commits

## Configuration (Environment Variables / GitHub Secrets)

| Variable | Required | Description |
| --- | --- | --- |
| `COS_SECRET_ID` | Yes | Object storage secret ID |
| `COS_SECRET_KEY` | Yes | Object storage secret key |
| `COS_BUCKET` | Yes | Target bucket name |
| `COS_REGION` | Yes | Target bucket region (e.g. `ap-shanghai`) |
| `COS_ACCELERATE` | No | Set to `1` to enable global acceleration endpoint |
| `GITHUB_TOKEN` | No | Higher GitHub API rate limit (auto-provided in Actions) |
| `WEBHOOK_URL` | No | Optional completion webhook endpoint |
| `WEBHOOK_SECRET` | No | Optional HMAC-SHA256 signing secret |

## Usage

```bash
npm ci
npm test
node harvest-daily.js --dry-run --limit=5
node harvest-daily.js --apply --shard=0/2 --no-flush --conc=6 --delta-out=out/shard-delta-0.json
node harvest-daily.js --apply --merge-deltas=out
```

## License

MIT
