# Source maps

Upload your build's source maps so browser errors show original files, lines and function names, and group stably
across builds. Moooni never downloads maps from your site; you upload them from CI.

## 1. Set the release in the SDK
```ts
Monitor.init({ endpoint, apiKey, release: import.meta.env.VITE_RELEASE /* e.g. the git SHA */ });
```

## 2. Build with source maps
Vite: `build: { sourcemap: 'hidden' }` (maps are generated but not referenced from the bundle). webpack:
`devtool: 'hidden-source-map'`. Make sure `sourcesContent` is included (the default) so the dashboard can show code.

## 3. Upload from CI
Create an **Admin API key** (Organization → API keys) and store it as a CI secret.

```bash
npx @arshii/moooni-cli sourcemaps upload ./dist \
  --release "$GIT_SHA" \
  --url-prefix "~/" \
  --project "$MOOONI_PROJECT" --url "$MOOONI_URL" --api-key "$MOOONI_API_KEY" \
  --delete-after          # don't deploy the .map files publicly
```

`--url-prefix` is the URL path where the contents of the directory are served: with `./dist/assets/app-3f9a.js`
served at `https://shop.example.com/assets/app-3f9a.js`, upload `./dist` with `~/` (any host), or use a full URL
prefix such as `https://cdn.example.com/static/` for a CDN. Check with `--dry-run`.

Each map is matched to frames by **release + file URL** (query strings ignored). Uploading the same file for the same
release again replaces it. Manage uploads with `GET /api/v1/projects/:id/source-maps` and
`DELETE /api/v1/source-maps/:id`.

## Troubleshooting
- Frames still minified: the event's `release` differs from `--release`, the URL prefix doesn't match the script URL
  shown in the stack trace, or the error arrived before the upload (events are not reprocessed).
- Upload rejected with 400: the file is not a version 3 source map, or `name` is not `~/…` or an http(s) URL.
- Limits: `SOURCEMAP_MAX_BYTES` (default 50 MiB) per map.
