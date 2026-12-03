# @arshii/moooni-cli

Command line for Moooni. Currently: upload source maps from CI.

```bash
npx @arshii/moooni-cli sourcemaps upload ./dist --release "$GIT_SHA" --url-prefix "~/" \
  --project "$MOOONI_PROJECT" --url "$MOOONI_URL" --api-key "$MOOONI_API_KEY" --delete-after
```

Options and URL-prefix rules: [docs/guides/source-maps.md](../../docs/guides/source-maps.md). Exit code 1 when any
upload failed, 2 on usage errors. Uploads run 4 at a time and retry 5xx/429 responses.
