# ADR 0011 — Source maps: upload-only artifacts, symbolicated in the worker before grouping

- Status: Accepted
- Date: 2026-12-04

## Context
Minified browser stacks (`app-3f9a.js:1:48213`, function `k`) are unreadable and group badly: names and columns
change with every build, so the same bug becomes a new issue per release. Phase 3 requires source-map upload (API +
CLI), storage, and symbolication, with fixture tests proving frames resolve correctly.

## Decision
- **Upload only.** Maps reach Moooni through `POST /projects/:id/source-maps?release=&name=` (raw body, validated as
  a v3 map, `release:manage` = DEVELOPER+ or an Admin API key) and the `moooni-cli sourcemaps upload` command. The
  server **never fetches** `sourceMappingURL` or scripts from the internet (no SSRF surface, no dependency on public maps).
- **Naming.** An artifact is keyed by `(project, release, name)`; `name` is the URL of the minified file:
  `~/assets/app.js` (any host) or a full URL. Query strings and fragments are ignored on both sides. Re-uploading
  replaces the map.
- **Storage.** Metadata in PostgreSQL (`source_map_artifacts`); bytes in an `ArtifactStore` (`packages/telemetry-storage`).
  The first implementation is the local filesystem (`ARTIFACTS_DIR`, atomic writes, content-addressed by SHA-256 per
  project, deleted with the project/organization). An S3-compatible store implements the same interface later.
- **Symbolication in the worker, before fingerprinting** (`SourceMapSymbolicator`, `@jridgewell/trace-mapping`):
  frames get the original file, line, column, `in_app` (false for `node_modules` sources) and source context from
  `sourcesContent`. A frame's function name is taken from its **caller's** call-site token (the minifier keeps the
  callee's original name there); an outermost frame without a mapped caller drops a minified-looking name. Grouping
  then uses original files and functions, so issues survive rebuilds.
- **Bounded cost.** Parsed maps are cached (LRU, 20 per worker); `(project, release, name)` lookups, including misses,
  are cached for 60 s so errors without maps do not hit the database per event. Symbolication failure never loses an
  error: the minified frames are stored.

## Consequences
- Events must carry `release`, and it must match the upload's `--release`.
- Errors received before their maps were uploaded stay minified (no reprocessing yet), and group separately from
  symbolicated ones.
- One `ARTIFACTS_DIR` per deployment: multi-node deployments need a shared volume until the S3 store exists.
