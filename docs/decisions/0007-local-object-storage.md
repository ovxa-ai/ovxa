# 7. SeaweedFS for local object storage

**Status:** accepted, 2026-12-23

## Context

Recordings go to S3-compatible storage. The local stack needs a server that speaks S3. MinIO's community repository is archived and no longer gets updates.

## Decision

Run SeaweedFS in its single-process mode, pinned to an exact version. The API talks to it through the `object_store` crate and needs no local-only code.

## Alternatives

MinIO's last community image would work today but gets no security fixes. Files on disk would leave the S3 code path untested.

## Consequences

Local runs exercise the S3 client. AWS S3 itself has not been tested.

## Reconsider when

SeaweedFS and S3 behave differently in a way that matters here.
