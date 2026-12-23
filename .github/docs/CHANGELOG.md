# Changelog

All notable changes to QA Evidence Hub are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Pre-1.0 versions (`0.x.y`) reflect active Phase 1 development on synthetic data only; real client data remains unauthorized until `F03`–`F04` and the section 8 production audit verdict pass in `P1-13`.

## [0.6.3] - 2026-12-23

### Fixed (`P1-06` `AC03` Frontend Follow-Up — Prevent Duplicate Findings After HTTP 408/429 and During Navigation)

- Fixed `CreateFindingForm` (`apps/web/src/components/create-finding-form.tsx`) so HTTP `408` (Request Timeout), HTTP `429` (Too Many Requests), and unexpected non-validation fallback responses retain the original in-memory `submissionId` and exact submitted payload instead of clearing the unresolved save and allowing a later retry to issue a second submission ID (`A, A, B` → `A, A, A`). Form inputs and screenshot selections remain locked, an accessible alert (`#finding-error-summary`) receives focus with explicit manual retry (`Retry saving finding`), zero automatic retry loops run, drafts stay strictly in React memory, and existing CSRF refresh (`403`), expired login (`401`), confirmed `400` field-validation corrections, archived-project `409`, and distinct `409 FINDING_SUBMISSION_CONFLICT` recovery remain intact.
- Hardened post-`201` navigation in `CreateFindingForm`: once a valid finding `id` is returned, `confirmedFindingPathRef` is set synchronously and `flushSync` commits disabled controls, a disabled `Finding saved` button, and a focused high-contrast status banner (`#finding-saved-summary`, `role="status"`) with a keyboard-accessible `<a href={confirmedFindingPath}>Open saved finding</a>` link before calling `navigateBrowser` inside an isolated `try/catch`. Repeated clicks, `Enter`, direct DOM form submission, stalled navigation, navigation errors, and opening the saved-finding link can never repeat the `POST`; mounting a fresh form still generates a distinct `submissionId` for deliberate identical findings.

### Added

- Red-first web coverage in `apps/web/src/app/findings.spec.tsx` (`16/16` in file, `37/37` web total): separate HTTP `408` and `429` three-request replay tests (`A, A, A`, identical payload & screenshot IDs, locked controls, focused alerts, manual retry, zero storage/console writes), unexpected fallback (`422`) and `403` CSRF-refresh retry retention, synchronous post-`201` navigation guard (including pending/throwing navigation, repeated clicks/Enter/direct submits, keyboard-accessible saved-finding link, and fresh-form identical submission), plus independent `400` validation and `409` conflict-recovery tests.
- Nginx Playwright E2E coverage in `e2e/finding-management.spec.ts` (`9/9` Playwright specs): preserved the original lost-response test, added separate `408` and `429` three-request replay tests asserting identical `submissionId`/payload across all three requests and `1` finding / `1` `Created` event / `1` link per selected screenshot, and added a deterministic two-barrier delayed detail-page `GET` navigation-guard test with zero timing-dependent sleeps.
- Audit run [20261223T142804Z-17f3701](./audit/20261223T142804Z-17f3701/README.md); reconciled stale PR `#59` (`c9ca221`, merged `2026-12-18`) status in `.github/docs/project_sheet.md` while keeping PR `#67` separate, and updated `.github/docs/plugin_integration_map.md`.

### Security

- Kept existing API, database, migrations, storage, and dependency versions unchanged in the `P1-06` code commit (`17f3701`). The external dev-only `mysql2@3.24.4` advisory (`GHSA-f763-mv98-7rv9`, recorded as `P106-RV-04` at `17f3701`) was resolved on `main` in consolidated maintenance PR `#68` (`0.6.2`, `992f16c`) before updating and merging PR `#67`.

## [0.6.2] - 2026-12-23

### Changed (Weekly Dependency/Image Bumps)

- Applied consolidated weekly dependency and Compose image updates superseding Dependabot PRs `#60`–`#66`: `nginx:1.31-alpine-slim@sha256:16e1ee2677b0d3bd86f318c5d92e53e77fd84ee60a51313f712b805367059865` (`nginx/1.31.11`, `compose-images`), `@nestjs/{common,core,platform-express,testing}` `12.6.3` -> `12.7.2` (`nestjs`), `next` `16.5.1` -> `16.5.3` and `@types/react` `19.3.3` -> `19.3.4` (`next-and-react`), `@aws-sdk/client-s3` `3.1189.0` -> `3.1193.0` (`evidence-and-storage`), `@playwright/test` `1.66.0` -> `1.66.1` and `jsdom` `31.2.0` -> `31.3.0` (`vitest-and-testing`), `eslint` `10.16.0` -> `10.17.0` and `typescript-eslint` `8.75.0` -> `8.76.0` (`lint-and-types`), and `@swc/core` `1.16.30` -> `1.16.31`. No schema, migration, workflow, or OpenAPI change.

### Security

- Added `pnpm-workspace.yaml` `overrides.mysql2: 3.27.0` (`>=3.25.0`) and refreshed `pnpm-lock.yaml`, remediating HIGH advisory `GHSA-f763-mv98-7rv9` (dev-only transitive dependency of `prisma@7.10.1`) with `0` active npm dependency exceptions.
- Removed the obsolete `nginx` OpenSSL `3.5.9-r1` container scan exceptions (`libcrypto3` and `libssl3` for `CVE-2026-107494` and `CVE-2026-124709`) from `scripts/container-scan-exceptions.json` and `.github/docs/runbook.md` §4 after adopting `nginx/1.31.11` (`sha256:16e1ee26...`).

## [0.6.1] - 2026-12-18

### Fixed (`P1-06` `AC03` Follow-Up — Prevent Duplicate Findings on Retry)

- Made finding creation (`POST /api/v1/projects/:projectId/findings`) retry-safe across lost responses, network drops, server errors, and concurrent replays: required and validated `CreateFindingDto.submissionId` (UUID, kept separate from the server-generated `finding.id`), added forward migration `20261218000000_finding_submission_idempotency` (`UNIQUE (created_by, submission_id)`, paired SHA-256 `submission_fingerprint` checks, and `enforce_finding_origin_immutability()` guarding both columns while preserving pre-migration `NULL`/`NULL` rows), serialized concurrent replays per `(ownerId, submissionId)` via `pg_advisory_xact_lock`, built the returned `FindingDetailDto` inside the creation transaction (`tx.finding.findFirst`) so an internal detail-read failure rolls back the finding, links, and `Created` event, returned the original finding on an identical replay (including reordered `evidenceIds`, updated session fields, or later `evidence_links`) without new writes, and rejected changed-content or cross-project `submissionId` reuse with `409 { code: "FINDING_SUBMISSION_CONFLICT", ... }` preserved by `HttpExceptionFilter` without leaking cross-project data.
- Updated `CreateFindingForm` (`apps/web/src/components/create-finding-form.tsx`) and `EvidencePicker` (`apps/web/src/components/evidence-picker.tsx`) to generate one Web Crypto UUID `submissionId` per save attempt, retain `submissionId` and the submitted field/screenshot snapshot strictly in memory across network drops, `5xx` responses, and unreadable `201` bodies (reloading clears unsaved drafts; browser storage and logs are never used), lock inputs against silent changes and block overlapping submits while an outcome is unconfirmed, unlock fields after confirmed `400` validation rejections, generate a fresh `submissionId` for intentional separate findings even with identical content, and distinguish `409 FINDING_SUBMISSION_CONFLICT` from archived-project `409 CONFLICT`.

### Added

- Red-first regressions and coverage: Nginx/Playwright dropped-`201` retry test in `e2e/finding-management.spec.ts`, server-side `finding.findFirst` rollback + retry and `8`-way concurrent/reordered/conflicting/cross-project/legacy-row PostgreSQL 19 tests in `apps/api/test/evidence-link.spec.ts` (`15/15`), unit fingerprint/filter tests in `apps/api/src/findings/findings.spec.ts` (`99.28%` lines / `100%` branches on `findings.service.ts`), focused RTL form tests in `apps/web/src/app/findings.spec.tsx`, migration inventory updates in `apps/api/test/health-readiness.integration.spec.ts` and `scripts/test-db-isolation.test.mjs`, and audit run [20261218T144625Z-4e23272](./audit/20261218T144625Z-4e23272/README.md).

### Changed

- Regenerated `apps/api/openapi.json` and `packages/api-client/src/generated/openapi.ts` for required `CreateFindingDto.submissionId`, reconciled stale PR `#56` (`ed2ff22`, `0.6.0` on `2026-12-15`) status in `.github/docs/project_sheet.md` while keeping PR `#59` separate, and updated `.github/docs/plugin_integration_map.md` and `.github/docs/runbook.md` §4, §7–§8.

### Security

- Recorded owner-approved, `nginx`-only, target/package/installedVersion/CVE-pinned 30-day (`2026-12-18` -> `2027-01-17`) container scan exceptions in `scripts/container-scan-exceptions.json` and `.github/docs/runbook.md` §4 (`busybox`, `busybox-binsh`, `ssl_client` `@ 1.37.0-r31` in `/scan/nginx.tar (alpine 3.24.4)`: `CVE-2026-124747` BusyBox `wget` FTP resume overflow, fixed in `1.37.0-r35`, and `CVE-2026-38754` BusyBox `ash` `ifsbreakup()` DoS, fixed in `1.37.0-r33`; `7c436f4`, finding `P106-RV-03`). Upstream Docker Hub `nginx:1.31-alpine-slim` (`sha256:16e1ee26...`, `1.31.11-alpine-slim`, checked `2026-12-18`) still ships `busybox 1.37.0-r31`; remove once upstream ships `>= 1.37.0-r35`. Earlier `postgres` (`2026-12-27`–`2026-12-29`) and `nginx` (`2027-01-02`) expiries were not extended; recorded in audit run [20261218T151351Z-7c436f4](./audit/20261218T151351Z-7c436f4/README.md).

## [0.6.0] - 2026-12-15

### Added (`P1-06` — Findings and Reusable Same-Project Evidence Links)

- Migration `20261215000000_findings_and_evidence_links`: `findings` (origin session composite FK `(project_id, origin_session_id)`, `UNIQUE(project_id, id)`, trimmed/length CHECKs, `Critical`/`High`/`Medium`/`Low` severity, `Open` status, copied `origin_*` session context fixed by trigger), append-only `finding_events` (one `Created` per finding) and `evidence_links` (NOT NULL project/evidence/finding, composite FKs to finding and evidence, `UNIQUE(finding_id, evidence_id)`, immutable rows, and a BEFORE INSERT trigger that locks the evidence row `FOR SHARE` and admits only `Ready` evidence without blocking later tombstones).
- `apps/api/src/findings/`: `POST`/`GET /api/v1/projects/:projectId/findings` (`50`/page newest-first keyset cursor), `GET .../findings/:findingId` and idempotent `POST .../findings/:findingId/evidence-links`. Creation validates the actor, active project, same-project origin session and `1`–`50` distinct Ready same-project screenshots (any session or project-wide), then writes the finding, links and one creation event in one transaction; mixed selections with missing, foreign or non-Ready items are rejected atomically; reuse copies no bytes and does not touch storage or quota. OpenAPI and `packages/api-client` regenerated.
- Next.js finding list, creation and detail pages under `/clients/[clientId]/projects/[projectId]/findings`, links from project and session pages, older-evidence pagination on the session page, and an evidence picker that loads older pages while keeping selections; focused, linked error summary and kept inputs on failure.
- `pnpm test:bdd:findings` (`9/9`: `7` `AC03` `@S1` + `2` `@P1-06` `AC07`), wired into `ci.yml` (report retained) and `release.yml`; `scripts/verify-cucumber-executed.mjs --expect-scenarios`; `apps/api/test/evidence-link.spec.ts`, `findings.spec.ts`, `findings.spec.tsx` and `e2e/finding-management.spec.ts`. Audit run [20261215T140316Z-0d9fc40](./audit/20261215T140316Z-0d9fc40/README.md).

### Changed

- `private-access.feature`: the `finding page` example is its own `@P1-06` Examples block and the finding CSRF scenario is tagged `@P1-06`; scenario names are unchanged.
- The API JSON body limit is `512 kB` (was Express's `100 kB` default) so four `20,000`-character multibyte fields fit; Nginx limits are unchanged.

## [0.5.5] - 2026-12-14

### Changed (Weekly Dependency/Image Bumps)

- Applied consolidated weekly dependency and container base-image updates superseding Dependabot PRs `#49`–`#54`: `next` `16.5.0` -> `16.5.1` (`next-and-react`), `@aws-sdk/client-s3` `3.1184.0` -> `3.1189.0` (`evidence-and-storage`), `@playwright/test` `1.65.2` -> `1.66.0` and `jsdom` `31.0.1` -> `31.2.0` (`vitest-and-testing`), `@types/node` `24.19.4` -> `24.19.5` and `typescript-eslint` `8.74.0` -> `8.75.0` (`lint-and-types`), `@swc/core` `1.16.22` -> `1.16.30`, and `node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7` across `apps/api/Dockerfile` and `apps/web/Dockerfile`. The upstream Docker Hub `postgres:19-bookworm` digest is unchanged; `nginx:1.31-alpine-slim` has a newer upstream digest (`sha256:16e1ee26...`) that is not adopted here. No schema, migration, workflow, Compose or OpenAPI change.

## [0.5.4] - 2026-12-13

### Fixed (`P1-05` `AC02` Follow-Up — R2 Write Outcomes and Retry of a Completed Upload)

- Classified every HTTP `5xx` and every unrecognized outcome of `R2EvidenceStorageAdapter.putOnce` (`apps/api/src/evidence/r2-evidence-storage.adapter.ts`) as `StorageUncertainWriteError`, so the attempt is recorded `Uncertain` and keeps its exact `reserved_bytes` until positive settlement proof exists; `0.5.3` had fixed only the `504` case, while `500`, `502`, `503`, `524` and any other `5xx` still released the reservation and let `discard` settle while a delayed conditional `PUT` could recreate an untracked private object (`VG-P105-02`). Only documented, definite pre-commit rejections — an R2 error code from Cloudflare's R2 error-code reference together with its documented HTTP status, for example `400 InvalidDigest` and `403 AccessDenied` — still raise `StorageProviderRejectedError` and the `RejectedNoCommit` outcome. The conditional `PUT` (`If-None-Match: *`) and the `412` `HEAD` reconciliation are unchanged.
- Kept the staged file of a retry of an already `Completed` upload safe from staged-upload cleanup in other processes (API startup and the mutating `scripts/reconcile-evidence.ts`) for the whole retry, whatever the age of the original upload: before it stages its file the retry moves `updated_at` past `completed_at` (a `Completed` row cannot hold a lease), renews that mark every heartbeat, and `EvidenceService.findProtectedTempOperationIds` treats such an operation as active for `60` seconds after the last renewal. Previously only the `30`-second completed window protected the file, so a retry validating a file for an upload older than that failed when another process cleaned (`VG-P105-03`). `completed_at`, quota and attempts are untouched and changed bytes still return `409`.

### Added

- Red-first regressions: SDK-shaped `500`, `502`, `503`, `504`, `524` and an unlisted `599` plus documented and undocumented `4xx` cases in `apps/api/src/evidence/r2-evidence-storage.adapter.spec.ts` (the existing `503` expectation now expects an uncertain write); the PostgreSQL 19 delayed-write flow in `apps/api/test/evidence-upload-recovery.spec.ts` now runs for `502`, `504` and `524` over the in-memory simulated S3 transport (`Uncertain` attempt and exact reservation before discard, `DeletionPending` and the reservation kept across an empty `HEAD` and normal and forced reconciliation, late write removed by cleanup, never `Ready`, quota released once by repeated discards); a PostgreSQL 19 test with a second instance showing the retry mark is renewed while the retry runs and stops afterwards; and a test in `scripts/reconcile-evidence.test.mjs` that runs the unfiltered mutating `reconcile-evidence.ts --json` in a separate process while a retry of an upload completed a minute ago is paused after its `.part` file is staged (the active file survives, the abandoned file of another inactive operation is removed, the retry returns the original `Ready` evidence and bytes with one quota charge and no second provider `PUT`, changed bytes still return `409`).

### Changed

- Updated `.github/docs/runbook.md` §7 (provider outcome classification with the documented definite-rejection list, the retry-of-`Completed` staging protection replacing the residual `VG-P105-03` gap) and `.github/docs/adr/004-private-r2-evidence-storage.md`; live private R2 verification of `5xx` behavior remains in `P1-11` / `F03` (`VG-P105-01`, `VG-P105-02`). No schema, migration, dependency, Dockerfile, Compose, workflow or OpenAPI change.

## [0.5.3] - 2026-12-10

### Fixed (`P1-05` `AC02` Follow-Up — R2 Gateway-Timeout Reservation and Live Staging Cleanup)

- Classified an HTTP `504` from `R2EvidenceStorageAdapter.putOnce` (`apps/api/src/evidence/r2-evidence-storage.adapter.ts`) as `StorageUncertainWriteError` instead of `StorageProviderRejectedError`, so the attempt is recorded `Uncertain` and keeps its exact `reserved_bytes` until positive settlement proof exists; discard, normal/forced reconciliation, a late write, and repeated discard now follow the existing `DeletionPending` rules instead of releasing quota and marking `Deleted` while a delayed `PUT` can still recreate an untracked private object (`P105-RV-07`). The conditional `PUT` (`If-None-Match: *`), the `412` `HEAD` reconciliation, and definite pre-commit rejections (`400`, `403`, `503`) are unchanged.
- Made API startup and mutating `scripts/reconcile-evidence.ts` cleanup safe for uploads that begin while cleanup runs: `TempUploadManager.cleanupOrphanedFiles` (`apps/api/src/evidence/multipart-upload.reader.ts`) now scans the staging directory first and resolves PostgreSQL lease ownership afterwards through `EvidenceService.findProtectedTempOperationIds` (a new upload and a retry of an unfinished operation commit their lease before they stage their file), and when ownership cannot be resolved it removes nothing and raises `StagedUploadOwnershipUnresolvedError` — API startup tolerates it, whereas startup previously deleted every staged file when the lease query failed (`P105-RV-08`).

### Added

- Red-first regressions: an SDK-shaped `504` case in `apps/api/src/evidence/r2-evidence-storage.adapter.spec.ts`; a PostgreSQL 19 flow in `apps/api/test/evidence-upload-recovery.spec.ts` that drives the real adapter through an in-memory simulated S3 client (`Uncertain` attempt and exact reservation before discard, `DeletionPending` across empty `HEAD` with normal and forced reconciliation, late write, cleanup, never `Ready`, repeated discard releasing once); three startup-cleanup cases in `apps/api/src/evidence/evidence.spec.ts`; and a barrier-driven test in `scripts/reconcile-evidence.test.mjs` that runs the unfiltered mutating `reconcile-evidence.ts --json` beside a live API sharing the database and staging directory, using the test-only `node --import` preload `scripts/reconcile-evidence.cleanup-barrier.mjs` (excluded from container images by `.dockerignore`).

### Changed

- Updated `.github/docs/runbook.md` §7 (provider outcome classification, scan-then-resolve staging cleanup, uncertain-ownership behavior, residual retry-of-`Completed` gap `VG-P105-03`) and `.github/docs/adr/004-private-r2-evidence-storage.md`; live private R2 verification of `500`/`502`/`504` behavior remains in `P1-11` / `F03` (`VG-P105-02`).

### Security

- Recorded owner-approved, `postgres`-only, target/package/installedVersion/CVE-pinned 30-day (`2026-12-10` -> `2027-01-09`) container scan exceptions in `scripts/container-scan-exceptions.json` and `.github/docs/runbook.md` §4 for `CVE-2026-53613` (util-linux `mount` time-of-check/time-of-use; `bsdutils` `@ 1:2.38.1-5+deb12u3`, `libblkid1`, `libfdisk1`, `libmount1`, `libsmartcols1`, `libuuid1`, `mount`, `util-linux`, `util-linux-extra` `@ 2.38.1-5+deb12u3`) and `CVE-2026-136270` (glibc `OUTPUT_CHARSET` not sanitized for `AT_SECURE` programs; `libc-bin`, `libc-l10n`, `libc6`, `locales` `@ 2.36-9+deb12u14`) in the unmodified third-party `postgres:19-bookworm` image (`92b3746`, finding `P105-RV-09`). The upstream tag and its `debian:bookworm-slim` base were unchanged when rechecked on `2026-12-10`, so no rebuilt image could be adopted; the exceptions are removed once upstream ships `util-linux 2.38.1-5+deb12u4` and `glibc 2.36-9+deb12u15`. The earlier `postgres` exceptions (`libpam*` `2026-12-27`, `libzstd1`/`zstd` `2026-12-28`, `zlib1g` `2026-12-29`) were not extended and expire first; recorded in audit run [20261210T151759Z-92b3746](./audit/20261210T151759Z-92b3746/README.md).

## [0.5.2] - 2026-12-07

### Changed (Dependabot Grouping & Weekly Dependency/Image Bumps)

- Added the `evidence-and-storage` lockstep group (`sharp`, `@aws-sdk/*`, `busboy`, `@types/busboy`) in `.github/dependabot.yml` alongside `nestjs`, `prisma`, `next-and-react`, `vitest-and-testing`, and `lint-and-types`, and updated `scripts/f01-containers.test.mjs` to assert exact runtime Node.js version parity with the `node:<semver>-trixie-slim@sha256:` `runner` pin in `apps/api/Dockerfile` (`^v24\.\d+\.\d+$`).
- Applied consolidated weekly dependency, GitHub Actions, and container base-image updates superseding Dependabot PRs `#38`–`#45`: `actions/setup-node` `v7.1.0` -> `v7.2.0` (`8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`), `next` `16.4.6` -> `16.5.0`, `@playwright/test` `1.65.1` -> `1.65.2`, `eslint` `10.15.0` -> `10.16.0`, `globals` `17.14.0` -> `17.15.0`, `@types/busboy` `1.5.4` -> `1.5.5`, `@aws-sdk/client-s3` `3.1152.0` -> `3.1184.0`, `sharp` `0.35.5` -> `0.35.6`, and `node:24.23.0-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143` across `apps/api/Dockerfile` and `apps/web/Dockerfile` (upstream Docker Hub `nginx:1.31-alpine-slim` and `postgres:19-bookworm` digests remain unchanged since `2026-11-23` / `2026-11-24`).

### Security

- Updated `pnpm-workspace.yaml` `overrides.cross-spawn` from `7.1.0` to `7.1.2` (`>=7.1.1`) and refreshed `pnpm-lock.yaml`, remediating `GHSA-w3gc-668g-rf8f` alongside `GHSA-ghv9-86vm-4v8m` and `GHSA-m6qr-m48x-3xhh` (`0` active npm dependency exceptions).

## [0.5.1] - 2026-12-03

### Fixed (`P1-05` `AC02` Upload-Recovery Review Hardening — PR `#21` Follow-Up)

- Retained `DeletionPending` (and unresolved `Pending`/`Failed`) state and `reserved_bytes` quota reservations in `EvidenceService` (`apps/api/src/evidence/evidence.service.ts`) while any tracked upload attempt can still commit across `settle_after` timeouts, API restarts (empty in-memory attempt map), empty `HEAD` (`locate === null`), and `--force-settle-orphaned`; documented in `.github/docs/runbook.md` §7 and `ADR-004` that cleanup and quota release require either `0` `InFlight`/`Uncertain` attempts or single-attempt `If-None-Match: *` object presence (`locate !== null`, persisted as `Committed` before delete) plus confirmed removal (`locate === null`).
- Made `scripts/reconcile-evidence.ts --dry-run` strictly read-only throughout the CLI lifecycle (`AppModule.register(env, { runStartupCleanup: false })` skips startup `PreReceipt` pruning and temp-file removal, and `reconcileUnresolvedOperations(..., { dryRun: true })` performs zero DB or storage writes/deletes), while scoping staged filenames (`upload-<operationId>-<uuid>.part`) and live-lease checks (`TempUploadManager`, `EvidenceService`) so mutating reconciliation and API startup remove genuinely abandoned `.part` files without touching active uploads.
- Guarded shared `evidence_upload_operations` and `evidence` updates across pre-write retry rejection, provider write failure, post-`PUT` finalization catch, discard settlement, and reconciliation inside `FOR UPDATE` transactions checking exact `current_generation`, allowing lease-expired older attempts to record their own `evidence_upload_attempts` outcomes without clearing a newer retry's live lease, `Pending` status, or single quota reservation; verified in `evidence-upload-recovery.spec.ts`, `storage-quota.spec.ts`, `reconcile-evidence.test.mjs`, and audit run [20261203T195834Z-ae6d020](./audit/20261203T195834Z-ae6d020/README.md).

### Security

- Remediated `cross-spawn` `GHSA-ghv9-86vm-4v8m` (`7.0.6` -> `7.1.0`) via `pnpm-workspace.yaml` `overrides.cross-spawn: 7.1.0` (`0` active npm dependency exceptions) and recorded owner-approved, `nginx`-only, target/package/version/CVE-pinned 30-day (`2026-12-03` -> `2027-01-02`) container scan exceptions in `scripts/container-scan-exceptions.json` and `.github/docs/runbook.md` §4 (`busybox`, `busybox-binsh`, `ssl_client` `@ 1.37.0-r31` `CVE-2026-140044`; `libcrypto3`, `libssl3` `@ 3.5.9-r1` `CVE-2026-107494`, `CVE-2026-124709`) pending an upstream Docker Hub `nginx:1.31-alpine-slim` rebuild.

## [0.5.0] - 2026-11-30

### Added (`P1-05` — Screenshot evidence capture, storage recovery, discard, and private retrieval)

- Added additive Prisma models (`Evidence`, `EvidenceUploadOperation`, `EvidenceUploadAttempt`) and PostgreSQL 19 migration (`20261129000000_evidence_and_upload_operations`) enforcing opaque `evidence/<operationId>` storage keys, same-project optional session membership (`FOREIGN KEY (project_id, session_id) REFERENCES test_sessions (project_id, id)`), `UNIQUE (project_id, id)` on `evidence`, URL/byte/pixel/tombstone `CHECK` constraints, and `enforce_upload_operation_immutability()` preventing mutation of bound `(validated_sha256, validated_byte_size, validated_mime_type)`.
- Implemented `apps/api/src/evidence/` (`evidence-storage.port.ts`, `r2-evidence-storage.adapter.ts` using conditional `If-None-Match: *` + `x-amz-meta-sha256` on R2 Standard, explicit `fake-evidence-storage.adapter.ts`, `url-sanitizer.ts`, `evidence-validator.ts` with `10 MiB` / `25,000,000`-pixel full Sharp streaming decode to a bounded sink, `multipart-upload.reader.ts` with private `0o700` staging, `evidence.service.ts`, `evidence.controller.ts`, `evidence.module.ts`), operator CLI `scripts/reconcile-evidence.ts` (bundled into `apps/api/Dockerfile` at `/app/scripts/reconcile-evidence.ts`), [ADR-004](./adr/004-private-r2-evidence-storage.md), and regenerated `@qa-evidence-hub/api-client` OpenAPI types (`92.88%` lines / `86.47%` branches V8 coverage across `15` eligible service files).
- Implemented `POST /api/v1/evidence`, `POST /api/v1/evidence/operations/:operationId/retry`, `POST /api/v1/evidence/operations/:operationId/discard`, `GET /api/v1/projects/:projectId/evidence` (50/page newest-first microsecond keyset cursor pagination + optional `sessionId` filter), `GET /api/v1/evidence/:evidenceId`, and `GET /api/v1/evidence/:evidenceId/content` (`Cache-Control: private, no-store, no-transform`, `X-Content-Type-Options: nosniff`, `401` anonymous denial with zero bytes, pre-multipart `AuthAndCsrfGuard`, `60s`/`15s` PostgreSQL-time lease heartbeat, `1 GiB` owner quota reservations, `409` changed-byte retry rejection, and `DeletionPending` -> `Deleted` late-PUT-safe discard).
- Built accessible Next.js screenshot capture, clipboard paste + file-chooser fallback, live sanitized URL preview (`full_path`, `origin_only`, `omit`) + confirmation, error-summary focus, safe input preservation, and retry/discard UI (`apps/web/src/components/{capture-evidence-form,evidence-list}.tsx`, `apps/web/src/lib/url-preview.ts`, `apps/web/app/clients/[clientId]/projects/[projectId]/**`), disabled Next.js image optimization (`images: { unoptimized: true, localPatterns: [] }`), and blocked `/_next/image` at `infra/nginx/default.conf`.
- Added `url-sanitizer.spec.ts`, `evidence-validator.spec.ts`, `r2-evidence-storage.adapter.spec.ts`, `evidence.spec.ts`, `evidence-upload-recovery.spec.ts`, `storage-quota.spec.ts`, `reconcile-evidence.test.mjs`, `evidence-capture.spec.tsx`, `e2e/screenshot-evidence.spec.ts`, and Cucumber BDD runner `apps/api/cucumber.evidence.mjs` + `apps/api/bdd/evidence-upload.steps.ts` (`15/15` scenarios: `14` `@S1` in `evidence-upload.feature` + `1` `@P1-05` in `private-access.feature`, wired into `ci.yml` and `release.yml`), recorded worst-case `5000×5000` (`25 MP`) container `VmHWM` peak RSS (`297,420 kB` / `290.45 MiB`), and recorded audit run [20261129T205456Z-ea265e7](./audit/20261129T205456Z-ea265e7/README.md).

## [0.4.2] - 2026-11-30

### Changed (Dependabot Grouping & Weekly Dependency/Image Bumps — PR `#36`)

- Grouped `.github/dependabot.yml` lockstep ecosystems (`nestjs`, `prisma`, `next-and-react`, `vitest-and-testing`, `lint-and-types`, `github-actions`, `node-base` across `directories: ["/apps/api", "/apps/web"]`, and `compose-images`) and added `version-update:semver-major` ignores for `prisma`/`@prisma/*` alongside `node`, `@types/node`, and `typescript`.
- Applied consolidated weekly dependency and container digest updates superseding Dependabot PRs `#22`–`#35`: `@nestjs/{common,core,platform-express,testing}` `12.5.1` -> `12.6.3`, `@nestjs/swagger` `12.1.2` -> `12.1.3`, `@nestjs/cli` `12.0.13` -> `12.0.15`, `vitest` & `@vitest/coverage-v8` `5.1.1` -> `5.1.2`, `@types/react` `19.3.0` -> `19.3.3`, `@types/node` `24.19.2` -> `24.19.4`, `typescript-eslint` `8.73.0` -> `8.74.0`, `node:24.22.3-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4`, `postgres:19-bookworm@sha256:f8b826440669ad283328d2ac8326682539eddd91867904ad5abf4ec19269d241`, and `nginx:1.31-alpine-slim@sha256:c293b28729906d97fa5302fce3bd79bd27a3ea9a5d9604e21c6ff0ebf14549fc` (`nginx/1.31.10`).

### Security

- Recorded owner-approved, `postgres`-only, target/package/version/CVE-pinned 30-day (`2026-11-28` -> `2026-12-28` and `2026-11-29` -> `2026-12-29`) container scan exceptions in `scripts/container-scan-exceptions.json` and `.github/docs/runbook.md` for `CVE-2026-124851` (`libzstd1`/`zstd 1.5.4+dfsg2-5`, `71252e9`) and `CVE-2026-85091` (`zlib1g 1:1.2.13.dfsg-1`) on unexposed `internal: true` `data_net` pending upstream Docker Hub `postgres:19-bookworm` rebuilds.

## [0.4.1] - 2026-11-27

### Fixed (`P1-04` `AC01` Review Hardening — PR `#18` Follow-Up)

- Added bounded keyset cursor pagination (`cursor` `1..256` chars, `limit` `1..200`, default `200`, plus `nextCursor: string | null`) to `GET /api/v1/projects/{projectId}/sessions` (`apps/api/src/sessions/{sessions.dto,sessions.controller,sessions.service}.ts`), preserving `items: SessionDto[]`, `(startedAt DESC, createdAt DESC, id DESC)` ordering, authentication (`401`), parent-project scoping (`404`), and `private, no-store, no-transform` headers while encoding full 6-digit microsecond UTC timestamps (`TIMESTAMPTZ(6)`) + UUIDs so tied start times and sub-millisecond `createdAt` rows page with zero gaps or duplicates.
- Regenerated `apps/api/openapi.json` and `@qa-evidence-hub/api-client`, updated SSR `fetchProjectSessionsForOwner` (`apps/web/src/lib/api.ts`), and added keyboard-accessible `Older sessions` (and `Newest sessions` on older pages) pagination links on `/clients/[clientId]/projects/[projectId]` (`apps/web/app/clients/[clientId]/projects/[projectId]/page.tsx`), verified in Vitest/RTL, PostgreSQL 19 integration, and Playwright through Nginx (`200` fixture-seeded newer sessions + backdated `201`st session created through form, reached via keyboard `Older sessions`, opened, and reloaded).
- Added `parseStrictIsoInstant` (`apps/api/src/common/validation.util.ts`) and updated `SessionsService.createSession` (`apps/api/src/sessions/sessions.service.ts`) to compare normalized microsecond UTC instants (`epochMicros`) across `Z` and `±HH:MM` offsets with up to `6` fractional digits before JavaScript `Date` conversion, rejecting sub-millisecond reversed time ranges (`2026-11-27T10:00:00.123100Z < 2026-11-27T10:00:00.123900Z`) with HTTP `400` `fieldErrors` on `endedAt` and `0` persisted rows while keeping swapped values, equal instants across offsets, and optional `endedAt` working; recorded audit run [20261127T162909Z-05c38bf](./audit/20261127T162909Z-05c38bf/README.md).

### Security

- Recorded an owner-approved, `postgres`-only, target/package/version/CVE-pinned 30-day (`2026-11-27` -> `2026-12-27`) container scan exception in `scripts/container-scan-exceptions.json` and `.github/docs/runbook.md` for `CVE-2025-6020` (`libpam* 1.5.2-6+deb12u2` in Debian `12.15`, where `postgres` uses `gosu` without PAM/`pam_namespace` on unexposed `internal: true` `data_net`) pending an upstream Docker Hub `postgres:19-bookworm` rebuild containing `1.5.2-6+deb12u3`.

## [0.4.0] - 2026-11-23

### Added (`P1-04` — Engagement context: clients, projects, and test sessions)

- Added additive Prisma models (`Client`, `Project`, `TestSession`, `ProjectStatus`) and PostgreSQL 19 migration (`20261123000000_engagement_context`) enforcing non-null `clients -> projects -> test_sessions` foreign keys (`ON DELETE RESTRICT ON UPDATE RESTRICT`), trimmed nonblank text `CHECK` constraints, `Active` project creation default, `UNIQUE (project_id, id)` on `test_sessions` for downstream same-project composite foreign keys, `CHECK (ended_at IS NULL OR ended_at >= started_at)`, and parent-scoped B-tree indexes while keeping `test_sessions` strictly separate from `auth_sessions`.
- Implemented authenticated, parent-scoped create, list, and detail endpoints under `/api/v1` in `apps/api/src/{clients,projects,sessions}/` (`POST/GET /api/v1/clients`, `GET /api/v1/clients/:clientId`, `POST/GET /api/v1/clients/:clientId/projects`, `GET /api/v1/clients/:clientId/projects/:projectId`, `POST/GET /api/v1/projects/:projectId/sessions`, `GET /api/v1/projects/:projectId/sessions/:sessionId`) with explicit `AuthenticatedActor` checks, strict calendar-validated ISO-8601 UTC/offset parsing, allowlisted DTOs + `fieldErrors`, `FOR SHARE` active-project status verification during session creation, `404` rejection on missing or mismatched parents, `100%` line and `100%` branch V8 service coverage across all three new domain services (`98.36%` lines / `95.02%` branches aggregate across `9` eligible files), and regenerated `@qa-evidence-hub/api-client` OpenAPI types.
- Built linked Next.js App Router pages and accessible client forms (`apps/web/app/clients/**`, `apps/web/src/components/{workspace-header,create-client-form,create-project-form,create-session-form}.tsx`, `apps/web/src/lib/{timezone,browser-csrf,api}.ts`) featuring owner-timezone (`Europe/Bratislava`) display and DST-safe `datetime-local` conversion, read-only `qaeh_session`-only `private, no-store` SSR forwarding, anonymous HTML redirect (`307`) to `/login` without private content, direct same-origin `/api/v1/*` browser mutations with `Origin` and `X-CSRF-Token`, and keyboard-focused `#session-error-summary` linked to `#session-ended-at` while preserving all non-sensitive entered fields when `endedAt` precedes `startedAt`.
- Added `apps/api/test/engagement-context.integration.spec.ts`, Cucumber BDD runner `apps/api/cucumber.engagement.mjs` + `apps/api/bdd/engagement-context.steps.ts` binding both `@S1` scenarios in `specs/features/engagement-context.feature` and the `@P1-04` `project page` example in `specs/features/private-access.feature` (`pnpm test:bdd:engagement` wired into `.github/workflows/ci.yml` and `.github/workflows/release.yml`), Playwright Nginx E2E verification (`e2e/engagement-context.spec.ts`), updated schema assertions in `apps/api/test/health-readiness.integration.spec.ts`, `scripts/f01-containers.test.mjs`, and `scripts/test-db-isolation.test.mjs`, and recorded audit run [20261123T173817Z-d5fac14](./audit/20261123T173817Z-d5fac14/README.md).

## [0.3.1] - 2026-11-23

### Changed (Dependencies & Container Baselines)

- Upgraded `@testing-library/jest-dom` from `7.0.1` to `8.0.0` (PR `#14`), `nginx` from `1.30-alpine-slim` to `1.31-alpine-slim@sha256:5bfced78d24d644270bedb0a9968697042e38d5c03fb6354603df025279c1cbe` (`nginx/1.31.9`, PR `#16`), and `postgres` from `17-bookworm` to `19-bookworm@sha256:f4859caf96de494e38efa69ed703b08a5bbd9605e152e604f2daec8841c87c41` (`PostgreSQL 19.0`, PR `#15`), updating the Compose volume mount target in `compose.yaml` and `compose.test.yaml` to `/var/lib/postgresql` for PostgreSQL 18+ `PGDATA` cluster layout compatibility.

### Fixed (`P1-03` Compose Auth Overrides)

- Forwarded `AUTH_PASSWORD_SCRYPT_LN: "${AUTH_PASSWORD_SCRYPT_LN:-16}"` and `AUTH_LOGIN_MAX_ATTEMPTS: "${AUTH_LOGIN_MAX_ATTEMPTS:-5}"` beside `TRUST_PROXY` under `services.api.environment` in `compose.yaml`, and added `AUTH_LOGIN_MAX_ATTEMPTS=5` beside `AUTH_PASSWORD_SCRYPT_LN=16` in `.env.example`, preserving existing API defaults while enabling operator `docker compose --env-file` overrides.
- Extended `scripts/f01-containers.test.mjs` to exercise `compose.yaml` and the production API image through `docker compose --env-file` with inherited process environment copies cleared, verifying rendered defaults (`16` and `5`), healthy API startup and validated runtime `passwordScryptLn = 14` with `AUTH_PASSWORD_SCRYPT_LN=14`, bounded non-zero startup validation failure on `AUTH_PASSWORD_SCRYPT_LN=17` (`14`–`16`), and per-IP `401`/`401`/`429` (`Retry-After > 0`) login throttling through Nginx with `AUTH_LOGIN_MAX_ATTEMPTS=2`.

## [0.3.0] - 2026-11-22

### Security & Fixed (`P1-03` Review Hardening)

- Serialized `AuthService.login` session mutations with `scripts/provision-owner.ts reset-password` (`apps/api/src/auth/auth.service.ts`, `apps/api/test/auth-api.integration.spec.ts`): kept expensive `scrypt` verification outside the database transaction, acquired `SELECT ... FROM "owners" WHERE "singleton_key" = true FOR UPDATE` before mutating sessions, compared the locked row's `password_hash` with the verified hash (returning generic `401` with zero cookies if rotated), and held the row lock through prior-session revocation, `20`-session cap eviction, and new session insertion.
- Counted in-flight per-IP login reservations alongside recorded failures against `AUTH_LOGIN_MAX_ATTEMPTS` before any asynchronous owner lookup or `scrypt` verification (`apps/api/src/auth/login-throttler.service.ts`, `apps/api/src/auth/auth.service.ts`), settling each reservation once on `success`, `invalid_credentials`, or `error` while preserving active reservations across concurrent successes and bounded `maxKeys` bucket eviction.
- Aligned `AUTH_PASSWORD_SCRYPT_LN` validation and runtime bounds (`apps/api/src/config/env.validation.ts`, `apps/api/src/auth/password-hasher.service.ts`, `scripts/f01-containers.test.mjs`, `.env.example`) with the `128 MiB` per-hash `scrypt` limit on Node `24.22.3`: kept default `16`, accepted `14`–`16`, rejected `17` and `18` at startup validation with a clear configuration error, and preserved stored-parameter verification for CLI-provisioned PHC hashes.

### Added (`P1-03` — Single-owner authentication, session boundary, and CSRF protection)

- Added Prisma models and SQL migration (`20261121000000_owner_and_auth_sessions`) for `owners` (PostgreSQL `singleton_key` unique constraint enforcing a single owner even under concurrent provisioning) and `auth_sessions` (storing SHA-256 `token_digest` values, per-session CSRF salts, expiry timestamps, and revocation metadata).
- Added operator-only provisioning and password-reset CLI (`scripts/provision-owner.ts`, bundled at `/app/scripts/provision-owner.ts` in `apps/api/Dockerfile` and tested in `scripts/provision-owner.test.mjs` + `apps/api/test/auth-api.integration.spec.ts`) using salted adaptive `scrypt`, hidden TTY or `--password-stdin` input, CLI `--password` rejection, atomic session revocation on password reset, and zero-secret output.
- Implemented `apps/api/src/auth/` (`PasswordHasherService`, `CsrfService`, `LoginThrottlerService`, `AuthService`, `AuthAndCsrfGuard`, `AuthController`) with default-deny `APP_GUARD` authorization, generic `401` login failures, bounded per-IP login throttling (`429` + `Retry-After`) and bounded hashing queue, host-only `HttpOnly; Secure; SameSite=Lax; Path=/` cookies, browser-bound pre-login and session-bound post-login `X-CSRF-Token` + exact `Origin` checks before multipart processing, read-only `GET /api/v1/auth/session` (`private, no-store, no-transform`, zero `Set-Cookie`), and regenerated `@qa-evidence-hub/api-client` OpenAPI types.
- Built accessible Next.js `/login` and protected `/` UI (`apps/web/app/login/page.tsx`, `apps/web/src/components/login-form.tsx`, `apps/web/src/components/logout-button.tsx`, `apps/web/src/lib/api.ts`) with explicit labels, keyboard navigation, visible error-summary focus on validation/`401` failures, direct `/api/v1/auth/*` browser mutations, and read-only `qaeh_session`-only SSR forwarding.
- Added `apps/api/test/auth-api.integration.spec.ts`, `@P1-03` Cucumber BDD steps (`specs/features/private-access.feature`, `apps/api/bdd/private-access.steps.ts`, `pnpm test:bdd:auth`), adapted `scripts/f01-containers.test.mjs` (including test-only HTTPS `Secure` cookie and HTTP-downgrade proof through Nginx) and `e2e/foundation-smoke.spec.ts`, and wired auth BDD + `>= 80%` `auth/` service coverage into `.github/workflows/ci.yml` and `.github/workflows/release.yml`.

### Security & Changed (`P1-03`)

- Tightened `TRUST_PROXY` validation and Express proxy resolution (`apps/api/src/config/env.validation.ts`, `apps/api/src/config/trusted-proxy.ts`, `compose.yaml`) to trust forwarded headers **only** from the configured single-hop Nginx ingress (`false`, `loopback`, explicit IP/CIDR, or `nginx` service hostname), rejecting numeric hop counts and broad `uniquelocal`/`linklocal` ranges so sibling internal containers (`web`) cannot spoof `X-Forwarded-*` headers.
- Enforced exact `APP_ORIGIN` configuration in production (requiring `https://` for non-loopback production origins) and rejected non-HTTPS requests at `AuthAndCsrfGuard` whenever an `https://` origin is configured.

## [0.2.1] - 2026-11-21

### Security & Fixed (`P1-02` `F02` Review Hardening)

- Hardened GHCR privacy verification (`scripts/verify-ghcr-privacy.mjs` + `scripts/verify-ghcr-privacy.test.mjs` + `.github/workflows/release.yml`): verify package existence (`HTTP 200`) and private OCI denial (`401`/`403` `UNAUTHORIZED`/`DENIED` JSON) **before** building/pushing, and require authenticated `HTTP 200` digest/tag parity plus conclusive `401`/`403` OCI error JSON on unauthenticated/anonymous pulls **after** publishing (failing closed on `200`, `404`, and `5xx` outages).
- Enabled full Trivy `library` + embedded `secret` scanning (`--scanners vuln,secret --pkg-types library`) alongside `os` scanning on `postgres:17-bookworm` (`scripts/security-scan.mjs`), replacing the broad `checkAllLibrary: false` skip with an expiry-bounded, target/package/CVE/rule-pinned allowlist (`scripts/container-scan-exceptions.json` + `scripts/container-scan-exceptions.test.mjs`) and adding an OCI embedded-secret negative fixture in `scripts/security-gates-blocking.test.mjs`.
- Preserved immutable `sha-<12>` commit tags across `main` and `v*` release runs (`concurrency.group: release-${{ github.sha }}` + reusing existing `sha-<12>` GHCR digests and promoting `:vX.Y.Z` via OCI v2 manifest aliasing so commit and version tags resolve to the identical `@sha256:` digest).

## [0.2.0] - 2026-11-21

### Added (`P1-02` — CI pipeline, repository controls, and `F01`/`F02` gate completion)

- Added SHA-pinned, read-only pull-request CI workflow (`.github/workflows/ci.yml`) running formatting, ESLint boundary rules, strict TypeScript, OpenAPI drift check, Vitest unit/contract tests, 80% line/branch API auth/domain coverage gate (`N/A` until `P1-03`), disposable PostgreSQL integration + isolation checks, Cucumber.js Foundation BDD (`specs/foundation/health-readiness.feature` with zero-scenario failure guard), production builds, `F01` container/Nginx/persistence suite, Playwright browser smoke (`e2e/foundation-smoke.spec.ts`), security/license scans, and blocking-fixture verification.
- Added trusted-ref release workflow (`.github/workflows/release.yml`) that builds `api` and `web` production images once, scans and smoke-tests those exact artifacts behind Nginx, generates SPDX 2.3 JSON SBOMs (`syft`), publishes to private GHCR packages (`ghcr.io/kontentwave/qa-evidence-hub-api` and `ghcr.io/kontentwave/qa-evidence-hub-web`), verifies private package visibility / anonymous pull denial (`HTTP 401`), and retains `release-provenance.json` + SBOM artifacts.
- Added `.github/CODEOWNERS`, `.github/pull_request_template.md`, and `.github/dependabot.yml` across `npm`, `github-actions`, `docker`, and `docker-compose` (with `version-update:semver-major` ignores keeping `node` base images and `@types/node` on Node 24 LTS and `typescript` on `5.x` during Phase 1).
- Added executable gate scripts and negative-fixture tests: `scripts/check-format*`, `scripts/check-workflows*`, `scripts/check-api-service-coverage*`, `scripts/check-licenses*` + `scripts/license-policy.json`, `scripts/check-static-security.mjs`, `scripts/security-scan.mjs` + `scripts/dependency-exceptions.json`, `scripts/verify-cucumber-executed*`, `scripts/run-playwright-foundation-smoke.mjs`, and `scripts/security-gates-blocking.test.mjs`.
- Added [ADR-015](./adr/015-phase1-delivery-profile.md) and initial [runbook.md](./runbook.md) documenting delivery simplifications, coverage exclusions, SPDX license policy and reviewed exceptions, vulnerability gating, solo-owner branch protection, and private GHCR provenance.

### Security & Changed (`P1-02`)

- Updated pinned container base images to `node:24.22.3-trixie-slim@sha256:af02d57b57719b9657a45199a79264a9437940cd55b3c7b3fc99615654f124a0`, `nginx:1.30-alpine-slim@sha256:8c950211a641ec5b23f265450517001f6bcca533666120ebe36cb4cff3d00a55` (`nginx/1.30.7` minimal image without unused XSLT/`libxml2` modules, remediating `CVE-2026-113425` and `CVE-2026-86144`), and `postgres:17-bookworm@sha256:837bed18782820fe967067cb5328b02b0d9992c1be9a37ee0c9c492cfc03af3b`.
- Hardened `apps/api/Dockerfile` and `apps/web/Dockerfile` `runner` stages with `apt-get upgrade -y` (`zlib1g` fix) and removal of unused global `npm`, `npx`, `corepack`, and `yarn` CLI bundles.
- Added `pnpm-workspace.yaml` `overrides.effect: 3.22.5` remediating `GHSA-7589-6fvf-x4pw` (`0` vulnerabilities in `pnpm audit` across prod and dev); reconciled upstream withdrawal of `picomatch` `GHSA-fc5q-39xc-vjpf` (`VG-P101-03`).

## [0.1.0] - 2026-11-18

### Added (`P1-01` — Repository and local container foundation)

- Initialized locked `pnpm@12.21.0` TypeScript monorepo (`apps/api`, `apps/web`, `packages/api-client`), baseline Prisma migration plumbing (`_prisma_migrations` only), OpenAPI export/client generation, digest-pinned multi-stage non-root Dockerfiles, `compose.yaml` / `compose.dev.yaml` / `compose.test.yaml`, Nginx single-origin reverse proxy (`infra/nginx/default.conf`), `scripts/test-db.sh`, `scripts/check-digests.mjs`, `scripts/f01-containers.test.mjs`, relocated unchanged `specs/features/*.feature` (`AC01`–`AC08`), [ADR-001](./adr/001-next-nest-postgres-vps.md), and audit run `20261118T162641Z-2d67a0c`.
