# ADR 0024 — S3 artifact store

- Status: Accepted
- Date: 2026-12-04

## Context

Source maps (ADR 0011) are stored by `FsArtifactStore` in a directory that the API (upload) and the workers
(symbolication) must share. In the production compose that is one Docker volume, which only works when every API and
worker container runs on the same host.

## Decision

- `S3ArtifactStore` implements the same `ArtifactStore` interface on S3 or any S3-compatible service, with the AWS SDK
  v3 S3 client. Selected with `ARTIFACTS_DRIVER=s3` and `ARTIFACTS_S3_*` (bucket, region, optional endpoint for
  S3-compatible services, optional static keys — otherwise the AWS default credential chain —, optional key prefix so
  several installations can share a bucket). The filesystem store stays the default.
- Keys are validated exactly as in the filesystem store (no `..`, no empty segments), so the namespace guarantees are the
  same. `deletePrefix` lists and batch-deletes page by page and treats a prefix as a path segment (`org1/proj1/` never
  matches `org1/proj10/`).
- One contract test suite runs against both stores (`tests/integration/artifact-store.contract.int.test.ts`).

## Consequences

- API and workers can run on different hosts without a shared volume.
- Source maps leave the database host: the bucket must be private, ideally with server-side encryption, and the
  credentials limited to that bucket (or prefix).
- No migration tool between drivers: switching moves no existing files (re-upload, or copy the directory to the bucket
  with the same keys).
