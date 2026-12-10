# ADR-004: Private Cloudflare R2 Standard Evidence Storage, Conditional Writes, and Reconciliation

- **Status:** Accepted (`P1-05` implementation verified against synthetic data and fault-injected storage; live private R2 test-bucket contract verification scheduled for `P1-11` / `F03`)
- **Date:** 2026-11-29
- **Slice:** `P1-05` — Phase 1 Slice 5 (`AC02` `@S1` screenshot capture, recovery, quota & discard; `AC07` private retrieval)
- **Related specification:** [project_sheet.md](../project_sheet.md) (§§2–5, 6.2–6.4, 6.6) · [ADR-001](./001-next-nest-postgres-vps.md) · [ADR-015](./015-phase1-delivery-profile.md)

## Context

QA Evidence Hub stores exact user-submitted evidence bytes (beginning with PNG and JPEG screenshots up to `10 MiB` / `25,000,000` pixels in `P1-05`) alongside engagement metadata in PostgreSQL. Evidence storage must satisfy five constraints:

1. **No dependence on a personal collaboration account's OAuth lifecycle:** Google Drive holds project planning and handoff documents only; coupling application evidence storage to a personal Drive owner's OAuth refresh token risks service-wide outages, quota ambiguity, and sharing-policy drift.
2. **Private server-mediated retrieval (`AC07`):** Evidence objects must never be exposed via public bucket domains, `r2.dev`, presigned public sharing links, shared CDN caches, or Next.js `/_next/image` optimization caches. Every byte read must be authorized by NestJS against the active owner session.
3. **Immutable source identity and safe retry (`AC02`):** Retrying an interrupted upload must never overwrite an existing object with different bytes, silently merge distinct captures that happen to share a SHA-256 digest, or finalize `Ready` when stored object metadata is missing or mismatched.
4. **Transactions kept short and free of network I/O:** Object-storage transfers can stall, time out, or succeed right before a database disconnect; PostgreSQL transactions must never span provider HTTP calls.
5. **Cancellation and late-write safety:** Discarding a `Pending` or `Failed` upload while an earlier `PUT` is still in flight or uncertain must prevent late resurrection of `Ready` state, retain quota until write settlement and object removal are confirmed, and erase user metadata into a minimal `Deleted` tombstone.

## Decision

1. **Provider-independent `EvidenceStoragePort` (`apps/api/src/evidence/evidence-storage.port.ts`):**
   - NestJS injects `EVIDENCE_STORAGE_PORT` exposing `putOnce(storageKey, byteStream, mimeType, checksum, options)`, `locate(storageKey)`, `read(providerFileId)`, and idempotent `delete(providerFileId)`.
   - Each upload operation receives a server-generated UUID `operationId` and an immutable opaque storage key `evidence/<operationId>` (enforced by PostgreSQL `CHECK` constraints; supplied filenames are never used in storage paths or exposed in public DTOs).
2. **Private Cloudflare R2 Standard adapter (`apps/api/src/evidence/r2-evidence-storage.adapter.ts`):**
   - Uses `@aws-sdk/client-s3` against the account's HTTPS R2 S3 endpoint (`R2_ENDPOINT`, `R2_BUCKET`, `R2_REGION=auto`) with bucket-scoped Object Read & Write credentials (`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`) supplied exclusively to `apps/api`.
   - `putOnce` issues a single-object `PutObjectCommand` (`StorageClass: 'STANDARD'`, `IfNoneMatch: '*'`, `ContentLength`, `ContentType`) with server-computed lowercase SHA-256 stored in `x-amz-meta-sha256` (`Metadata.sha256`).
   - `412 Precondition Failed` maps to `StoragePreconditionFailedError`, triggering immediate `HeadObjectCommand` (`locate`) reconciliation that compares stored `x-amz-meta-sha256` and `ContentLength` against both the persisted `evidence_upload_operations` identity and, on retry, the freshly validated file bytes. Missing or mismatching metadata blocks `Ready` (`409 STORAGE_INTEGRITY_CONFLICT`) and retains the record for operator reconciliation. ETags are treated as opaque, and `HEAD 404` is treated strictly as current absence rather than proof that an uncertain in-flight `PUT` cannot still commit.
   - An HTTP `504` gateway timeout (and any failure without an HTTP response) maps to `StorageUncertainWriteError`: the gateway only stopped waiting, so the origin may still commit the conditional `PUT`. The attempt stays `Uncertain` and keeps the exact `reserved_bytes`. Only other definite pre-commit provider rejections (for example `400`, `403`, `503`) map to `StorageProviderRejectedError` and the `RejectedNoCommit` outcome. The mapping keys on `$metadata.httpStatusCode`; live R2 status behavior is verified in `P1-11` / `F03`.
   - `delete` treats `200`, `204`, and `404`/`NoSuchKey` as idempotent success.
3. **Explicit storage selection and fail-closed production guard (`apps/api/src/config/env.validation.ts`):**
   - `EVIDENCE_STORAGE_PROVIDER` defaults to `'r2'` in `NODE_ENV=production` (failing closed at startup if `R2_*` settings are missing) and rejects `'fake'` for any non-loopback production `APP_ORIGIN`.
   - Local development, CI, and container smoke suites explicitly set `EVIDENCE_STORAGE_PROVIDER=fake` (`FakeEvidenceStorageAdapter`), providing deterministic conditional-create (`link` atomicity), metadata-tamper, delay, rejection, and uncertain-write fault injection without network secrets in PR CI.
4. **Lease, generation fencing, quota reservation, discard, and operator reconciliation (`apps/api/src/evidence/evidence.service.ts`, `scripts/reconcile-evidence.ts`):**
   - Before multipart bytes are written to private `0o700` temporary storage, `EvidenceService` serializes on the owner row (`FOR UPDATE`), enforces `EVIDENCE_MAX_ACTIVE_UPLOADS_PER_OWNER` (default `1`) and `EVIDENCE_QUOTA_BYTES` (`used + reserved <= 1 GiB` default), creates a `PreReceipt` reservation with a `60s` PostgreSQL `CURRENT_TIMESTAMP` lease renewed every `15s` throughout receipt, full Sharp `25,000,000`-pixel streaming decode, and storage `PUT`, then binds immutable `(validated_sha256, validated_byte_size, validated_mime_type)` and reconciles `reserved_bytes` to exact `validated_byte_size` before the first provider write.
   - Finalization, failure, and cleanup transactions lock `evidence_upload_operations` (`FOR UPDATE`) and check non-cancellation plus exact `current_generation` before updating shared `evidence_upload_operations` or `evidence` rows; a lease-expired older attempt still records its own `evidence_upload_attempts` outcome without clobbering a newer retry's live lease or reservation. Clean pre-commit rejections (`RejectedNoCommit` across all attempts) release both lease and reservation (reacquired on retry); `InFlight`/`Uncertain` writes or post-`PUT` DB failures release only the active lease (if current generation) while retaining `reserved_bytes`.
   - `discard` (`POST /api/v1/evidence/operations/:operationId/discard`) atomically sets `canceled_at`, increments `current_generation` on entry to `DeletionPending`, and retains `DeletionPending` + `reserved_bytes` while any tracked write can still commit. Neither `settle_after` expiry, API restart, `--force-settle-orphaned`, nor `HEAD 404` (`locate === null`) settles an `InFlight` or `Uncertain` attempt; cleanup and quota release require either `0` `InFlight`/`Uncertain` attempts or single-attempt `If-None-Match: *` object presence (`locate !== null`, persisted as `Committed` before delete), followed by `delete` + `locate === null` confirmation. `scripts/reconcile-evidence.ts` boots with `runStartupCleanup: false` so `--dry-run` is strictly read-only across startup and execution. API startup and mutating runs scan the staging directory first and resolve active upload leases afterwards (a new upload and a retry of an unfinished operation commit their lease before they stage their file), then remove genuinely abandoned `.part` files without touching protected staged files; when ownership cannot be resolved, nothing is removed and every file is left for a later pass.

## Alternatives Considered

- **Google Drive API with personal owner OAuth credentials:** Rejected due to personal OAuth token expiration/revocation coupling, lack of S3 `If-None-Match: *` conditional single-key semantics, and risk of conflating collaboration document sharing with private client evidence storage.
- **Browser direct-to-R2 presigned `PUT`/`GET` URLs:** Rejected in Phase 1 because server-authoritative pre-storage Sharp full-pixel validation, SHA-256 binding, and immediate post-logout / post-discard access revocation (`AC07`/`AC08`) are simpler and stronger when `10 MiB` files stream through unbuffered Nginx to NestJS.
- **Holding open PostgreSQL transactions across object-storage uploads:** Rejected because slow or stalled network transfers would exhaust the bounded API connection pool (`DATABASE_POOL_MAX < POSTGRES_MAX_CONNECTIONS`) and hold row locks across external I/O.

## Consequences

- **Positive:**
  - Storage credentials stay confined to `apps/api`; `GET /api/v1/evidence/:id/content` enforces session authorization, `Cache-Control: private, no-store, no-transform`, and `X-Content-Type-Options: nosniff` on every read, while Nginx and `next.config.mjs` block `/_next/image`.
  - Interrupted uploads recover deterministically without duplicating objects or permitting silent source-byte replacement (`409`).
- **Trade-offs and limitations:**
  - `apps/api` streams both upload validation and authenticated image reads (`297,420 kB` / `290.45 MiB` observed container `VmHWM` peak RSS on a worst-case `5000×5000` `25 MP` PNG). Full-stack VPS memory/CPU/latency under `P1-12` workloads and live Cloudflare R2 private test-bucket contract checks (`P1-11` / `F03`) remain required gates before storing real client data.
