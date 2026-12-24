# Audit Run `20261224T144321Z-2243a86` — `P1-07`: Printable Project Report, Safe Ready Evidence Deletion, and S1 Synthetic Verification

## 1. Context and Reviewed Baseline

- **Run ID:** `20261224T144321Z-2243a86`
- **Observation window:** `2026-12-24` local WSL2 implementation, separate `.github/docs/Audit.md` diff review, blocker/high/medium remediation, and full local reverification (`2026-12-24T14:43:21Z` / `2026-12-24 15:43:21 CET (+01:00)`); exact-commit CI is observed separately on the open pull request after push.
- **Slice:** `P1-07` — Printable project report (`AC06` `@S1`), deliberate `Ready` evidence deletion (`AC08` `@S1`), private report-route protection (`AC07` `@P1-07`), and `S1` milestone verification on synthetic data. Stops after `P1-07`; `S2` filters, observations, retests, remaining evidence kinds, and `P1-08`–`P1-13` remain deferred.
- **Prior handoff recorded:** On `2026-12-24`, the owner explicitly accepted minor verification limitation `P106-RV-02`, confirmed manual accessibility check `VG-P106-01` (`PASS`), and recorded `P1-06` owner sign-off (`4709c24`, PR `#67`).
- **Reviewed baseline:** `2243a862238bbbf3a148dd0ac055a1032ae6e384` (`2243a86`, comprising code/test commits `52c1963`, `881e962`, and `2243a86`) on branch `feat/p1-07-project-report-evidence-deletion`, branched from `origin/main` `4709c249704c91c5529b86d2c4431d1486e49729` (`4709c24`). `git status --short` was clean during post-commit checks; this immutable audit directory and directly related docs are added in a separate docs-only commit with zero code change.
- **Environment & tool versions:** WSL2 Linux, Node.js `v24.21.0` (host; `v24.24.0` in `runner` containers), `pnpm 12.21.0`, Docker `29.1.3`, Docker Compose `v5.8.0`, PostgreSQL `19.0` (disposable `qaeh_test_*` projects via `scripts/test-db.sh`), Next.js `16.5.3`, Prisma `7.10.1`, Vitest `5.1.2`, Playwright `1.66.1` (Chromium `v1260`), Cucumber.js `13.3.0`, Trivy `0.76.2`, Gitleaks `v8.30.1`. Synthetic fixtures and `EVIDENCE_STORAGE_PROVIDER=fake` only; no live R2, no real client data, no deployment, no release publish, and no Google Drive sync.
- **Pinned container base/service image digests (unchanged):**
  - `apps/api/Dockerfile` & `apps/web/Dockerfile` (`deps` and `runner`): `node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7`
  - `compose.yaml` & `compose.test.yaml`: `postgres:19-bookworm@sha256:f8b826440669ad283328d2ac8326682539eddd91867904ad5abf4ec19269d241`
  - `compose.yaml`: `nginx:1.31-alpine-slim@sha256:16e1ee2677b0d3bd86f318c5d92e53e77fd84ee60a51313f712b805367059865`
  - Fresh `--no-cache-filter runner` local production images for `api` and `web` were built from `apps/api/Dockerfile` and `apps/web/Dockerfile` at the reviewed source tree, scanned with `TRIVY_CACHE_DIR=<fresh-empty-dir>`, verified against `f01-containers.test.mjs`, Playwright E2E, and the `500`/`2,000` Nginx benchmark, and cleaned up afterward.
- **Applicable Audit areas:** 01 (Security & Privacy), 02 (Architecture & Boundaries), 03 (Data Access & Transactions), 04 (Reliability & Dependability), 05 (Performance & Scalability), 06 (Error Handling), 08 (Functional Usability & Accessibility), 09 (Data Integrity & Privacy Lifecycle), 11 (Build, Release & Supply Chain), 12 (Test Assurance).

## 2. Changed and Created Repository Paths (`49` code/test/workflow files `+10,485/-114` across `52c1963`..`2243a86`, plus documentation)

- **Migration & API backend (`52c1963`):**
  - `apps/api/prisma/migrations/20261224000000_ready_evidence_deletion/migration.sql`
  - `apps/api/src/app.module.ts`, `apps/api/src/common/http-exception.filter.ts`
  - `apps/api/src/reports/{reports.module.ts,reports.controller.ts,reports.dto.ts,report-builder.service.ts}`
  - `apps/api/src/evidence/{evidence-storage.port.ts,evidence.controller.ts,evidence.dto.ts,evidence.module.ts,evidence.service.ts,fake-evidence-storage.adapter.ts,multipart-upload.reader.ts,r2-evidence-storage.adapter.ts}`
  - `apps/api/src/findings/{findings.dto.ts,findings.service.ts}`
  - `apps/api/openapi.json`, `packages/api-client/src/generated/openapi.ts`, `packages/api-client/src/index.ts`
- **Next.js web UI & print layout (`881e962`):**
  - `apps/web/app/clients/[clientId]/projects/[projectId]/report/page.tsx`
  - `apps/web/app/clients/[clientId]/projects/[projectId]/{page.tsx,findings/page.tsx,findings/[findingId]/page.tsx}`
  - `apps/web/app/globals.css`, `apps/web/src/lib/api.ts`
  - `apps/web/src/components/{delete-evidence-dialog.tsx,evidence-list.tsx,report-evidence-image.tsx,report-print-controls.tsx}`
- **Specs, BDD, unit/RTL, PostgreSQL integration, Playwright E2E, benchmark & CI (`2243a86`):**
  - `specs/features/private-access.feature` (tagged only the existing project-report Examples block with `@P1-07`)
  - `apps/api/cucumber.reports.mjs`, `apps/api/bdd/reports-and-deletion.steps.ts`, `apps/api/package.json`, `package.json`
  - `.github/workflows/ci.yml`, `.github/workflows/release.yml`
  - `apps/api/src/reports/report-builder.service.spec.ts`, `apps/api/src/evidence/{evidence.spec.ts,r2-evidence-storage.adapter.spec.ts}`
  - `apps/api/test/{report-snapshot.spec.ts,evidence-deletion.spec.ts,evidence-link.spec.ts,health-readiness.integration.spec.ts}`
  - `apps/web/src/app/{reports-and-deletion.spec.tsx,findings.spec.tsx}`
  - `e2e/report-and-deletion.spec.ts`, `scripts/benchmark-report-html.mjs`, `scripts/test-db-isolation.test.mjs`
- **Documentation (separate docs commit):** this immutable audit run, `.github/docs/audit/README.md`, `.github/docs/project_sheet.md`, `.github/docs/CHANGELOG.md`, `.github/docs/plugin_integration_map.md`, `.github/docs/runbook.md`, `.github/docs/adr/004-private-r2-evidence-storage.md`.

## 3. As-Built Behavior and Deviations

- **Printable project report (`AC06` `@S1`, `AC07` `@P1-07`):**
  - Authenticated endpoint `GET /api/v1/clients/:clientId/projects/:projectId/report` validates actor ownership and parent `(clientId, projectId)` hierarchy, sets `Cache-Control: private, no-store, no-transform` and `X-Content-Type-Options: nosniff`, and denies anonymous requests with `401` and no data.
  - `ReportBuilderService` executes all PostgreSQL metadata queries inside a single short `REPEATABLE READ READ ONLY` transaction per request (client, project, description, testing context, instructions, all sessions, all findings across sessions/statuses without list pagination limits, and all linked screenshots across all states without unlinked uploads). Each finding is counted once by canonical Phase 1 severity (`Critical`, `High`, `Medium`, `Low`) and canonical Phase 1 status (`Open`, `Awaiting Retest`, `Verified Fixed`, `Rejected`) even with multiple evidence links.
  - Storage availability probes run strictly outside the PostgreSQL transaction via `EvidenceStoragePort.locate(storageKey, { signal })` with a bounded per-probe timeout (`1.5 s`, `AbortController`) and overall probe budget (`2.5 s`). Missing, timed-out, or unreadable objects degrade honestly to `'unavailable'` without hanging the report or exposing provider internals (`storageProvider` is excluded from both the report DTO and HTML).
  - SSR Next.js page `/clients/[clientId]/projects/[projectId]/report` redirects anonymous users to `/login` without protected data, renders generation timestamp in the owner's timezone, project-wide scope, build/environment metadata, and a saved-state disclaimer, escapes all user text, renders only sanitized HTTP(S) `sourceUrl` links, loads screenshots exclusively via `/api/v1/evidence/:id/content` with meaningful alt text, handles image load failures even on `Ready` rows, shows `"Evidence unavailable"` for inaccessible files and distinct warnings for `DeletionPending` and `Deleted` evidence, and provides owner-initiated print controls (`ReportPrintControls`) with slow/failed image readiness accounting and `@media print` CSS. No PDF engine, saved report artifact, or background worker exists.
- **Safe deliberate `Ready` evidence deletion (`AC08` `@S1`):**
  - Separate Ready-evidence endpoints `GET /api/v1/evidence/:evidenceId/deletion-impact` and `POST /api/v1/evidence/:evidenceId/delete` (requiring allowed `Origin` + `X-CSRF-Token`) preserve the existing unfinished-upload `POST /api/v1/evidence/operations/:operationId/discard` contract unchanged.
  - Forward migration `20261224000000_ready_evidence_deletion` allows a `Completed` upload operation whose evidence is `Ready` to transition once into `DeletionPending` (`canceled_at` set, `current_generation` incremented) and then into `Deleted`, while preserving anti-resurrection invariants and `Deleted` tombstone constraints.
  - Before confirmation, `ReadyEvidenceDeleteAction` opens an accessible `role="dialog"` (`aria-modal="true"`) displaying distinct affected finding, observation (`0` in `S1`), and retest (`0` in `S1`) counts, explaining that findings and statuses survive, moving initial focus safely to Cancel, trapping Tab/Shift+Tab, supporting Escape/Cancel with zero writes, restoring focus to the trigger on close, focusing `.error-summary` on failure, and supporting `"Retry check"` / `"Refresh view"` edge cases.
  - On confirmation, `EvidenceService.deleteEvidence` locks the evidence row (`FOR UPDATE`), rechecks ownership, project, state, and distinct impact counts serialized against concurrent linking (`evidence_links` insert trigger locks `evidence FOR SHARE`), returns `409 DELETION_IMPACT_CHANGED` requiring fresh confirmation if impact counts changed, atomically transitions `Ready -> DeletionPending` (`canceled_at` set, `current_generation` bumped), denies new downloads and links immediately, retains quota until settlement, runs provider deletion and absence confirmation outside PostgreSQL transactions across both `storageKey` and `provider_file_id`, confirms all tracked writes settled, erases sensitive metadata (`title`, `source_url`, `caption`, `mime_type`, `byte_size`, `sha256`, `provider_file_id`, `storage_key`, upload-operation metadata), releases quota once, leaves a minimal `Deleted` tombstone (`id`, `project_id`, `state`, `deleted_at`), preserves links/findings/statuses/history, and converges idempotently across retries, restarts, and concurrent requests.
- **Deviations / tightened invariants:**
  - During the separate `.github/docs/Audit.md` diff review (`P107-RV-01`), retrying an upload when `locatedBeforePut === null` and a prior `'Uncertain'` attempt exists was tightened to fail closed (`503 STORAGE_WRITE_OUTCOME_UNCERTAIN`) rather than issuing a second competing conditional `PUT`, preventing two-writer `Ready` evidence that could never settle `DeletionPending` safely. If the prior write actually committed (`locatedBeforePut !== null` or `412`), identical retry reconciles it, marks the retry attempt `'RejectedNoCommit'`, promotes the sole prior attempt to `'Committed'`, and finalizes `Ready` cleanly so subsequent `Ready` deletion succeeds. Documented in `.github/docs/adr/004-private-r2-evidence-storage.md` and `.github/docs/runbook.md` §7.

## 4. Red → Green Evidence (Six Executable Acceptance Cases)

- **Red (before implementation):** `pnpm test:bdd:reports` bound all `6` scenarios across `testing-report.feature` (`2` `@S1` `AC06` cases), `evidence-deletion.feature` (`3` `@S1` `AC08` cases), and `private-access.feature` (`1` `@P1-07` `AC07` project-report case) and failed meaningfully before implementation (missing `/api/v1/clients/:clientId/projects/:projectId/report`, `/api/v1/evidence/:evidenceId/deletion-impact`, `/api/v1/evidence/:evidenceId/delete`, and SSR report route).
- **Green (`2243a86`):** `pnpm test:bdd:reports` exited `0` with **`6/6` scenarios (`56/56` steps)** verified by `scripts/verify-cucumber-executed.mjs --expect-scenarios 6`:
  1. `AC06` (`testing-report.feature`): capture-to-print project report journey with saved findings, screenshots, severity/status counts, generation timestamp, scope, and print view.
  2. `AC06` (`testing-report.feature`): inaccessible linked screenshot renders honest `"Evidence unavailable"` warning while keeping findings visible.
  3. `AC08` (`evidence-deletion.feature`): cancelling Ready evidence deletion writes nothing and leaves screenshot intact.
  4. `AC08` (`evidence-deletion.feature`): confirmed Ready deletion affecting two findings removes storage object, erases metadata into minimal `Deleted` tombstone, releases quota once, preserves both findings and statuses, and updates report/detail warnings.
  5. `AC08` (`evidence-deletion.feature`): provider failure leaves `DeletionPending` incomplete deletion warning and retains quota until retry succeeds and completes erasure/tombstone.
  6. `AC07` (`private-access.feature` `@P1-07`): anonymous access to the project report redirects to `/login` without exposing protected content.

## 5. Separate `.github/docs/Audit.md` Review Findings and Dispositions

| ID | Area | Type | Severity | State | Summary & Resolution |
| :---- | :---- | :---- | :---- | :---- | :---- |
| `P107-RV-01` | 04 / 09 | Confirmed defect | Blocker | `resolved` (`52c1963` / `2243a86`) | Retry-recovered `Ready` evidence could retain an unsettled prior `'Uncertain'`/`'InFlight'` attempt, deadlocking later `DeletionPending` settlement; `reconcileUnresolvedOperations` could also mis-promote competing attempts. Fixed via `settleReconciledExistingAttempt`, single-attempt `COUNT(*) FILTER (WHERE state <> 'RejectedNoCommit') = 1` guards, fail-closed `503 STORAGE_WRITE_OUTCOME_UNCERTAIN` when retrying with an absent object and prior `'Uncertain'` attempt, and new PostgreSQL integration test in `evidence-deletion.spec.ts`. |
| `P107-RV-02` | 04 / 05 | Confirmed defect | High | `resolved` (`52c1963` / `2243a86`) | Report storage availability probes had no per-probe timeout or `AbortSignal`, allowing a stalled storage `HEAD` to block report rendering past the 5 s target. Added `LocateOptions { signal?: AbortSignal }` on `EvidenceStoragePort.locate`, `abortSignal` in `R2EvidenceStorageAdapter.locate`, and bounded per-item (`1.5 s`) / total (`2.5 s`) probe timeouts degrading cleanly to `'unavailable'`. |
| `P107-RV-03` | 08 / 09 | Confirmed defect | High | `resolved` (`52c1963` / `881e962` / `2243a86`) | Report status counts used non-canonical labels (`Fixed`/`Verified`/`Reopened`/`Closed`) instead of canonical Phase 1 statuses (`Open`, `Awaiting Retest`, `Verified Fixed`, `Rejected`). Fixed across DTO, `ReportBuilderService`, OpenAPI/client, SSR report page, and specs. |
| `P107-RV-04` | 09 | Confirmed defect | High | `resolved` (`52c1963` / `2243a86`) | `trySettleDeletionPendingOperation` could skip deleting/verifying `provider_file_id` when invoked without it (e.g., from reconciliation/discard). Resolved `"provider_file_id"` from `"evidence"` inside `trySettleDeletionPendingOperation` so every settlement path deletes and verifies absence of both keys. |
| `P107-RV-05` | 01 | Confirmed defect | Medium | `resolved` (`52c1963` / `881e962`) | Report DTO and HTML exposed internal `storageProvider` (`fake`/`r2`). Removed `storageProvider` from `ReportEnvironmentDto`, `ReportBuilderService`, OpenAPI, and rendered HTML. |
| `P107-RV-06` | 08 | Confirmed defect | Medium | `resolved` (`881e962` / `2243a86`) | Deletion dialog re-ran focus effect on dependency updates, did not focus `.error-summary`, did not guard Confirm with `impact.canDelete`, and lacked `Deleted` / impact-load-failure recovery controls. Fixed in `delete-evidence-dialog.tsx` with regression tests in `reports-and-deletion.spec.tsx`. |
| `P107-RV-07` | 08 | Confirmed defect | Medium | `resolved` (`881e962` / `2243a86`) | Print controls under-counted combined runtime image errors + server-reported unavailable warnings (`Math.max` instead of sum). Changed to `failed + unavailableWarnings` with unit regression test. |
| `VG-P107-01` | 08 | Verification gap | — | `open` (owner) | Human keyboard navigation, screen-reader announcement verification, visual layout inspection, and real browser/OS print-preview review of the report page and Ready evidence deletion dialog remain `NOT VERIFIED` (Playwright print emulation is not a substitute for human print preview). |
| `P106-RV-02` | 12 | Verification gap | Minor | `accepted limitation` (`2026-12-24`) | Explicitly accepted by owner `@KontentWave` on `2026-12-24` (Cucumber checks API/SSR control IDs; component and Playwright tests cover rendered React state). |
| `VG-P106-01` | 08 | Verification gap | — | `resolved` (`PASS`, `2026-12-24`) | Manual accessibility/UX verification of `P1-06` finding pages explicitly confirmed `PASS` with `P1-06` owner sign-off on `2026-12-24`. |

Existing container scan exceptions (`scripts/container-scan-exceptions.json`) were preserved with zero modified expiry dates (earliest `postgres` exception expires `2026-12-27`; `nginx` BusyBox exceptions expire `2027-01-02` and `2027-01-17`). `VG-P105-01`/`VG-P105-02` (live R2 contract checks in `P1-11` / `F03`) and `VG-P101-02` remain open.

## 6. Synthetic `S1` End-to-End Coverage Map

| `S1` Journey Stage | Acceptance / Slice | Verified Automated Evidence (Local, Synthetic Data) | Status |
| :---- | :---- | :---- | :---- |
| Single-owner auth, session boundary, CSRF & logout | `AC07` (`P1-03`) | `pnpm test:bdd:auth` (`3/3`), `apps/api/test/auth-api.spec.ts`, `scripts/f01-containers.test.mjs`, `e2e/foundation-smoke.spec.ts` | `PASS` |
| Client, active project & test session setup + pagination | `AC01` (`P1-04`) | `pnpm test:bdd:engagement` (`3/3`), `apps/api/test/engagement-context.spec.ts`, `e2e/engagement-context.spec.ts` | `PASS` |
| PNG/JPEG screenshot capture, paste fallback, URL sanitization, upload recovery, quota & discard | `AC02`, `AC07` (`P1-05`) | `pnpm test:bdd:evidence` (`15/15`), `evidence-upload-recovery.spec.ts`, `storage-quota.spec.ts`, `scripts/reconcile-evidence.test.mjs`, `f01-containers.test.mjs` (`25 MP` + `/_next/image`), `e2e/evidence-upload.spec.ts` | `PASS` (synthetic; live R2 in `P1-11`) |
| Open findings, copied origin context, retry-safe creation & reusable evidence links | `AC03`, `AC07` (`P1-06`) | `pnpm test:bdd:findings` (`9/9`), `apps/api/test/evidence-link.spec.ts`, `apps/web/src/app/findings.spec.tsx`, `e2e/finding-management.spec.ts` | `PASS` (owner signed off `2026-12-24`) |
| Printable project report (consistent snapshot, counts, unavailable/pending/deleted warnings, print emulation, `500`/`2,000` HTML `< 5 s`) | `AC06`, `AC07` (`P1-07`) | `pnpm test:bdd:reports` (`6/6`), `apps/api/test/report-snapshot.spec.ts`, `report-builder.service.spec.ts`, `reports-and-deletion.spec.tsx`, `e2e/report-and-deletion.spec.ts` (`@S1 @smoke` + `@browser`), `scripts/benchmark-report-html.mjs` | `PASS` (local synthetic; human print preview `NOT VERIFIED`) |
| Deliberate Ready evidence deletion (dialog focus, cancel, impact recheck, concurrent link serialization, failure + retry, erasure, quota once, tombstone, post-logout denial) | `AC08`, `AC07` (`P1-07`) | `pnpm test:bdd:reports` (`6/6`), `apps/api/test/evidence-deletion.spec.ts`, `apps/api/src/evidence/evidence.spec.ts`, `reports-and-deletion.spec.tsx`, `e2e/report-and-deletion.spec.ts` (`@browser`) | `PASS` (local synthetic; human keyboard/SR `NOT VERIFIED`) |

## 7. Production-Nginx Benchmark (`500` Findings / `2,000` Evidence Items)

Executed with `node scripts/benchmark-report-html.mjs` against production Docker Compose (`api` + `web` + `nginx` + `postgres`, `EVIDENCE_STORAGE_PROVIDER=fake`) seeded with `500` synthetic findings and `2,000` linked synthetic PNG evidence items:

- **API JSON snapshot (`GET /api/v1/clients/:c/projects/:p/report`):** `[2695.3, 584.1, 573.0]` ms (3 runs; first run cold).
- **SSR report metadata HTML (`GET /clients/:c/projects/:p/report`, `5,565,448` bytes):** `[2295.7, 2307.8, 1927.8]` ms — **`PASS` (all `< 5,000 ms` target)**.
- **Browser HTML `DOMContentLoaded` (Playwright Chromium through Nginx):** `3923.0` ms — **`PASS` (`< 5,000 ms` target)**.
- **Browser image loading (measured separately, `2,000` authenticated `/api/v1/evidence/:id/content` requests):** `10339.5` ms (`14262.5` ms total page load with all images).
- **Print emulation vs human print preview:** `e2e/report-and-deletion.spec.ts` verifies CSS `@media print` rules via Playwright `page.emulateMedia({ media: 'print' })` (navigation/controls hidden, findings/warnings visible). Real browser/OS print-preview pagination, margins, and printer/PDF output remain a manual check (`VG-P107-01`, `NOT VERIFIED`).

## 8. Sanitized Validation Ledger (`2243a86`, local WSL2, `2026-12-24`)

| Command | Environment | Exit | Result |
| :---- | :---- | :---- | :---- |
| `pnpm verify:digests` | Local static | `0` | `PASS` |
| `pnpm verify:workflows` | Local static | `0` | `PASS` (`ci.yml`, `release.yml`) |
| `pnpm openapi:check` | Local static | `0` | `PASS` (`0` client drift) |
| `pnpm format:check` | Local static | `0` | `PASS` (`231` files) |
| `pnpm lint` | Local static | `0` | `PASS` |
| `pnpm typecheck` | Local static | `0` | `PASS` (`api-client`, `api`, `web`, `tsconfig.e2e.json`) |
| `pnpm test` | Local runtime (`Vitest 5.1.2`, `node:test`) | `0` | `PASS` — API `14` files / `86` tests, Web `8` files / `44` tests, scripts `59/59` (including `reconcile-evidence.test.mjs`) |
| `pnpm test:coverage` | Local runtime (`V8`) | `0` | `PASS` — **`93.37%` lines / `87.23%` branches** across `17` eligible files; every file `>= 80%` (`evidence.service.ts` `88.34%`/`81.19%`, `report-builder.service.ts` `98.98%`/`86.27%`, `r2-evidence-storage.adapter.ts` `95.31%`/`86.36%`) |
| `pnpm build` | Local runtime | `0` | `PASS` (`api-client`, `api`, `web` standalone) |
| `pnpm test:integration` | Local runtime (PG `19.0`, fake storage) | `0` | `PASS` — `8/8` files, **`55/55` tests** (including `report-snapshot.spec.ts` and `evidence-deletion.spec.ts`) |
| `pnpm test:bdd:foundation && pnpm test:bdd:auth && pnpm test:bdd:engagement && pnpm test:bdd:evidence && pnpm test:bdd:findings && pnpm test:bdd:reports` | Local runtime (PG `19.0`, fake storage, `Cucumber 13.3.0`) | `0` | `PASS` — **`37/37` scenarios** (`foundation` `1/1`, `auth` `3/3`, `engagement` `3/3`, `evidence` `15/15`, `findings` `9/9` `--expect-scenarios 9`, `reports` `6/6` `--expect-scenarios 6`, `56/56` steps) |
| `pnpm test:infra` | Local runtime (Docker Compose + PG `19.0` + Nginx) | `0` | `PASS` (`test-db-isolation.test.mjs` `3/3`, `f01-containers.test.mjs` `1/1`) |
| `pnpm test:e2e:foundation` | Local runtime (Production Docker Compose + Nginx + Playwright `1.66.1`) | `0` | `PASS` — **`11/11` specs** (includes `@S1 @smoke` journey and `@browser` print emulation, failed image, dialog focus, cancel, retry, two-finding preservation, and post-logout denial) |
| `node scripts/benchmark-report-html.mjs` | Local runtime (Production Docker Compose + Nginx + Playwright `1.66.1`) | `0` | `PASS` — SSR HTML `[2295.7, 2307.8, 1927.8]` ms (`< 5 s`), `DOMContentLoaded` `3923.0` ms (`< 5 s`), separate image load `10339.5` ms |
| `pnpm verify:licenses` | Local static | `0` | `PASS` (`651` entries, `6` reviewed exceptions) |
| `pnpm verify:security:static` | Local static + Docker (`Trivy 0.76.2`) | `0` | `PASS` (`167` files AST SAST + Trivy IaC `0` HIGH/CRITICAL) |
| `pnpm verify:security:deps` | Local runtime (`pnpm audit`) | `0` | `PASS` (`0` HIGH/CRITICAL advisories) |
| `pnpm verify:security:secrets` | Local Docker (`Gitleaks v8.30.1`) | `0` | `PASS` (`0` leaks across git history and working tree) |
| `TRIVY_CACHE_DIR=<fresh> PREBUILT_API_IMAGE=... PREBUILT_WEB_IMAGE=... pnpm verify:security:containers` | Local Docker (`--no-cache-filter runner`, `Trivy 0.76.2`) | `0` | `PASS` across `api`, `web`, `nginx`, `postgres` (`0` unreviewed HIGH/CRITICAL findings; existing exception expiry dates preserved) |
| Exact-commit PR CI (`4` required jobs on final PR head) | GitHub Actions | — | `NOT VERIFIED` at time of writing this audit file; observed and reported separately on the open PR after push |
| Post-merge `release.yml` GHCR publish & SBOM provenance | GitHub Actions `Release` | — | `NOT VERIFIED` (executes only after merge to `main` or `v*` tag) |
| Human keyboard, screen-reader, visual & real OS print-preview QA | Manual | — | `NOT VERIFIED` (`VG-P107-01`, open for owner sign-off) |
| Live private R2 contract checks & VPS/TLS/backup/restore checks | Sandbox / Production | — | `NOT VERIFIED` (`P1-11`–`P1-12` / `F03`–`F04`) |

## 9. Risks, Schema Compatibility and Rollback Notes

- **Forward migration `20261224000000_ready_evidence_deletion`:** Updates trigger and check constraints on `evidence` and `evidence_upload_operations` to allow controlled `Ready -> DeletionPending -> Deleted` transitions while preserving anti-resurrection invariants and `Deleted` tombstones. No destructive column/table drops are executed.
- **Application rollback before real data:** Reverting `api`/`web` to `4709c24` leaves `P1-01`–`P1-06` endpoints intact for untouched `Ready` rows, though any row already placed in `DeletionPending` via Ready deletion should be settled with `scripts/reconcile-evidence.ts` before rolling back. Never run destructive down-migrations; full backup/restore procedures are delivered in `P1-12` (`F04`).
- **Open operational/time-boxed risks:**
  - Earliest container scan exception in `scripts/container-scan-exceptions.json` (`postgres:19-bookworm` `libpam` entries) expires **`2026-12-27`**; CI container gate will fail after that date unless upstream `postgres:19-bookworm` ships a patched build or the owner explicitly renews/updates exceptions.
  - Large projects (`2,000+` screenshots) stream full images through `apps/api` (`~10.3 s` for `2,000` images in local Nginx benchmark); `S1` HTML metadata meets the `< 5 s` target (`~2.0–2.3 s` SSR / `3.9 s` DOMContentLoaded), while VPS capacity and live R2 latency remain unverified until `P1-11`–`P1-12`.

## 10. Status Separation

- **Implementation:** Complete for `P1-07` (`AC06` `@S1`, `AC08` `@S1`, `AC07` `@P1-07`, and `S1` synthetic verification); `P1-08`–`P1-13` excluded.
- **Local verification:** `PASS` across all unit/RTL, coverage (`93.37%`/`87.23%`), PostgreSQL integration (`55/55`), all 6 BDD suites (`37/37` including `6/6` `test:bdd:reports`), infra (`f01-containers` + `test-db-isolation`), Nginx Playwright (`11/11`), `500`/`2,000` HTML benchmark, license, static, dependency, secret, and fresh no-cache 4-image container gates.
- **Exact-commit CI:** Observed separately on the open PR head after push.
- **Owner acceptance:** `Pending owner sign-off` (`VG-P107-01` manual keyboard/screen-reader/visual/real-OS-print-preview QA remaining).
- **Production / real-data readiness:** **`NOT READY`** (`INSUFFICIENT EVIDENCE` until `P1-08`–`P1-13`, `F03`–`F04`, and section 8 Audit verdict).
