# Audit Run `20261225T113048Z-70f65b7` — `P1-07` Corrective Follow-Up: Deletion Retries, Temporary Staging Files, and Printable Reports

## 1. Context and Reviewed Baseline

- **Run ID:** `20261225T113048Z-70f65b7`
- **Observation window:** `2026-12-25` local WSL2 real-PostgreSQL reproduction, implementation, separate `.github/docs/Audit.md` diff review, review-finding & benchmark remediation, and full local reverification (`2026-12-25T11:30:48Z` / `2026-12-25 12:30:48 CET (+01:00)`); exact-commit CI is observed separately on the open pull request after push.
- **Slice & scope:** Corrective follow-up to merged PR `#69` (`ff9f2bd`) for `P1-07` (`AC08` `@S1` deletion recovery & cross-process temporary-file coordination, `AC06` `@S1` printable report accuracy, privacy, and verified build metadata), preserving `AC07` and the existing synthetic `S1` journey. `P1-06` remains owner accepted; `P1-07` remains `Pending owner sign-off`; `P1-08`–`P1-13`, `F03`–`F04`, live R2, deployment, release publishing, and Google Drive sync remain excluded.
- **Reviewed baseline:** `70f65b79c18749bdcf668b684617266bb29ef66a` (`70f65b7`, comprising atomic code/test commits `bbac56c`, `5e214ec`, and `70f65b7`) on branch `fix/p1-07-deletion-and-print`, branched from `origin/main` `ff9f2bdbd5624279968dd9b5a38a7c1772d07916` (`ff9f2bd`). `git status --short` was clean during post-commit verification; this immutable audit run and directly related documentation are committed in a separate docs-only commit with zero code changes.
- **Environment & tool versions:** WSL2 Linux, Node.js `v24.21.0` (host; `v24.24.0` inside `runner` containers), `pnpm 12.21.0`, Docker `29.1.3` (`29.1.3-0ubuntu3~22.04.2`), Docker Compose `v5.8.0`, PostgreSQL `19.0` (disposable `qaeh_test_*` projects via `scripts/test-db.sh`), Prisma `7.10.1`, Next.js `16.5.3`, Vitest `5.1.2`, Playwright `1.66.1`, Cucumber.js `13.3.0`, Trivy `0.76.2` (`@sha256:8f6bb947...`), Gitleaks `v8.30.1` (`@sha256:c00b6bd0...`), Syft `v1.57.2` (`@sha256:e97e20b6...`). Synthetic data and `EVIDENCE_STORAGE_PROVIDER=fake` only.
- **Pinned container base/service digests (unchanged) & verified `70f65b7` production runner builds:**
  - `apps/api/Dockerfile` & `apps/web/Dockerfile` (`deps` and `runner`): `node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7`
  - `compose.yaml` & `compose.test.yaml`: `postgres:19-bookworm@sha256:f8b826440669ad283328d2ac8326682539eddd91867904ad5abf4ec19269d241`
  - `compose.yaml`: `nginx:1.31-alpine-slim@sha256:16e1ee2677b0d3bd86f318c5d92e53e77fd84ee60a51313f712b805367059865`
  - Fresh `--no-cache-filter runner` API image (`--build-arg APP_VERSION=sha-70f65b79c187 --build-arg VCS_REF=70f65b79c18749bdcf668b684617266bb29ef66a`): `sha256:247c17bafe6ad124f7590f5f4465c2df91883c10d4ca3d78a45adcd1be723861` (`713.5 MiB` / `748,162,444` bytes; baked `APP_VERSION=sha-70f65b79c187`, OCI labels `org.opencontainers.image.version` and `org.opencontainers.image.revision` verified).
  - Fresh `--no-cache-filter runner` Web image: `sha256:494cd84bbe3fd294cea358f3d70a9f801b00747a24c477b357862ad73b50fadb` (`283.4 MiB` / `297,153,517` bytes).
  - Local verification tags and fresh temporary Trivy cache directory were removed after verification.
- **Applicable Audit areas:** 01 (Security & Privacy), 03 (Data Access & Transactions), 04 (Reliability & Dependability), 05 (Performance & Scalability), 06 (Error Handling), 08 (Functional Usability & Accessibility), 09 (Data Integrity & Privacy Lifecycle), 11 (Build, Release & Supply Chain), 12 (Test Assurance).

## 2. Changed and Created Repository Paths (`29` code/test/config/workflow files across `bbac56c`..`70f65b7`, plus documentation)

- **Commit `bbac56c` (`fix(evidence)` — pre-write retry lookup recovery & cross-process staging-lease coordination):**
  - `apps/api/prisma/migrations/20261225000000_evidence_staging_leases/migration.sql` (new)
  - `apps/api/prisma/schema.prisma`
  - `apps/api/src/evidence/{evidence.service.ts,multipart-upload.reader.ts,evidence.spec.ts}`
  - `apps/api/test/{evidence-upload-recovery.spec.ts,evidence-deletion.spec.ts,health-readiness.integration.spec.ts}`
  - `scripts/test-db-isolation.test.mjs`
- **Commit `5e214ec` (`fix(reports)` — verified `APP_VERSION` build metadata plumbing):**
  - `apps/api/src/config/{env.validation.ts,env.validation.spec.ts}`
  - `apps/api/src/reports/{report-builder.service.ts,report-builder.service.spec.ts}`
  - `apps/api/test/report-snapshot.spec.ts`
  - `apps/api/Dockerfile`, `compose.yaml`, `.env.example`
  - `.github/workflows/{ci.yml,release.yml}`
  - `scripts/{f01-containers.test.mjs,run-playwright-foundation-smoke.mjs,benchmark-report-html.mjs}`
- **Commit `70f65b7` (`fix(web)` — print-visible per-screenshot loading notices, print login privacy, and Nginx E2E):**
  - `apps/web/app/clients/[clientId]/projects/[projectId]/report/page.tsx`, `apps/web/app/globals.css`
  - `apps/web/src/components/{report-evidence-image.tsx,report-print-controls.tsx,workspace-header.tsx}`
  - `apps/web/src/app/reports-and-deletion.spec.tsx`, `e2e/report-and-deletion.spec.ts`
- **Documentation (separate docs commit):** this immutable audit run, `.github/docs/audit/README.md`, `.github/docs/project_sheet.md`, `.github/docs/CHANGELOG.md`, `.github/docs/plugin_integration_map.md`, `.github/docs/runbook.md`, `.github/docs/adr/004-private-r2-evidence-storage.md`.

## 3. Initial Reproduction (`ff9f2bd`) vs. Post-Fix Verification (`70f65b7`)

### Issue 1 — Failed Pre-Write Lookup on Upload Retry

- **Before (`ff9f2bd`, real PostgreSQL `19.0` + `FakeEvidenceStorageAdapter`):**
  1. Definitively rejected upload (`RejectedNoCommit`) retried with `failNextLocate: 1`: `retryUploadFromRequest` threw unhandled `500` instead of a sanitized retryable `503 STORAGE_UNAVAILABLE`, left retry attempt 2 stranded in `InFlight` without releasing its lease, and even after lease expiry and a subsequent retry reaching `Ready`, deletion and reconciliation stayed stuck in `DeletionPending` indefinitely.
  2. Uncertain original upload whose object actually existed in storage, retried with `failNextLocate: 1`: threw unhandled `500` and left retry attempt 2 stranded in `InFlight` alongside the earlier `Uncertain` attempt, blocking later reconciliation and deletion.
- **After (`70f65b7`):**
  - When pre-write `storage.locate` throws before any `PUT` is issued (or when `412` follow-up `locate` throws while proving no second write committed), `EvidenceService` stops the active lease heartbeat, marks **only** that failed retry attempt `RejectedNoCommit` (`PRE_WRITE_LOOKUP_FAILED` / `PRECONDITION_412_LOOKUP_FAILED`) guarded by `AND "state" = 'InFlight'`, releases its active lease promptly only when `current_generation` is still current, preserves newer generations, preserves earlier unresolved `InFlight`/`Uncertain` attempts and required `reserved_bytes`, and returns sanitized `503 STORAGE_UNAVAILABLE`.
  - Proven against real PostgreSQL `19.0` in `evidence-upload-recovery.spec.ts` and `evidence-deletion.spec.ts`: immediate retry recovers the same screenshot to `Ready`, deletion removes the object, clears sensitive metadata, preserves findings and links, leaves one minimal `Deleted` tombstone, and releases quota once across restarts, repeated deletion, and reconciliation, while existing late-write and read-only `--dry-run` invariants stay untouched.

### Issue 2 — Late Temporary Staging Files After Deletion

- **Before (`ff9f2bd`, real PostgreSQL `19.0` + controlled multipart stream barriers):**
  1. Multipart retry of an already `Completed`/`Ready` upload paused after admission before the first file part: `POST /api/v1/evidence/:id/delete` returned `200 { state: 'Deleted', quotaReleased: true }`; releasing the delayed bytes then created `upload-<operationId>-<uuid>.part` on disk **after** `Deleted`.
  2. Completed retry with an open `.part` file deleted from a second `EvidenceService` instance sharing `EVIDENCE_TEMP_DIR`: instance B returned `200 { state: 'Deleted', quotaReleased: true }` immediately instead of holding `DeletionPending` with quota reserved until the writer stopped and cleaned up.
- **After (`70f65b7`):**
  - Forward migration `20261225000000_evidence_staging_leases` adds `evidence_staging_leases` (`operation_id` FK `RESTRICT`, `lease_expires_at`, partial/composite lookup index).
  - `EvidenceService.createRetryStagingFence` coordinates retry file creation and deletion across processes using two short (`< 1 ms`) `FOR SHARE` transactions around `fsPromises.open(tempFilePath, 'wx', 0o600)` (no long DB transactions during multipart streaming): stale retries on canceled/deleted operations are rejected (`409 OPERATION_NOT_RETRYABLE`) **before** any file is opened; active writers hold a live staging lease renewed on heartbeat (conditionally — never extended once `canceled_at IS NOT NULL`) that triggers immediate `AbortController` stream abort on cancellation.
  - `trySettleDeletionPendingOperation` checks active staging leases, in-process active files, and on-disk staging files both before provider cleanup and again inside the final `FOR UPDATE` settlement transaction, keeping deletion visibly `DeletionPending` with quota reserved and downloads/new links denied immediately until writers have stopped and cleanup is confirmed.
  - Proven against real PostgreSQL `19.0` in `evidence-deletion.spec.ts` (delayed-before-first-part stream, open-file cross-instance deletion, client disconnect, restart, repeated deletion, reconciliation, zero transient temp files after `Deleted`, single quota release, no resurrection, unrelated uploads unaffected).

### Issue 3 — Printable Report Accuracy, Privacy, and Verified Build Metadata

- **Before (`ff9f2bd`):**
  1. Five-second image-timeout warning rendered only inside `.no-print`, leaving unresolved screenshots unmarked in printed output and uncovered for native `Ctrl+P` (`beforeprint`).
  2. Signed-in login identifier (`Signed in as <login>`) in `WorkspaceHeader` remained visible in `@media print`.
  3. `ReportBuilderService` fell back to `process.env.npm_package_version ?? '0.1.0'`, reporting misleading `0.1.0` inside built API containers.
- **After (`70f65b7`):**
  - `ReportEvidenceImage` renders a print-visible `[data-evidence-warning="loading"]` ("Evidence still loading") notice beside each unresolved screenshot (hiding the unloaded `<img>` in `@media print`), clears it immediately on `onLoad`, transitions cleanly to `[data-evidence-warning="unavailable"]` on `onError`, and synchronizes state via a single shared module-level `beforeprint` / `qaeh:report-image-sync` listener wrapped in one `flushSync` call so both `Print report` and native `Ctrl+P` render accurate print DOM with zero stale or double-counted messages.
  - `WorkspaceHeader` marks `.owner-meta` as `.no-print` and `globals.css` hides `.owner-meta` in `@media print` while preserving screen display and printed report title, owner-timezone timestamp, scope, findings, and captions.
  - `validateApiEnv` validates optional `APP_VERSION` (`appVersion: string | null`); `ReportBuilderService` emits `env.appVersion ?? 'unknown'` (never `0.1.0` or `npm_package_version`); `apps/api/Dockerfile`, `ci.yml`, `release.yml`, `f01-containers.test.mjs`, `run-playwright-foundation-smoke.mjs`, and `benchmark-report-html.mjs` pass `APP_VERSION` and `VCS_REF`, and `compose.yaml` preserves image-baked `APP_VERSION`.
  - Automated Playwright print emulation (`page.emulateMedia({ media: 'print' })`) through production Nginx verified held screenshots beyond 5 s, `Print report` and `beforeprint` snapshots, post-load clearing and post-503 unavailable transition, hidden login identifier, and baked `sha-70f65b79c187` build identity (`11/11` specs). Human browser/OS print preview remains separately tracked under `VG-P107-01`.

## 4. Separate `.github/docs/Audit.md` Review Findings and Dispositions

| ID | Area | Type | Severity | State | Summary & Resolution |
| :---- | :---- | :---- | :---- | :---- | :---- |
| `P107-FU-01` | 04 | Confirmed defect | Medium | `resolved` (`bbac56c`) | In `multipart-upload.reader.ts`, if `fileStream` already reached `readableEnded` or `destroyed` during async `beforeCreateFile`, `attachWriteStream` could wait indefinitely on `'end'`. Added explicit `readableEnded \|\| destroyed` check calling `ws.end()` immediately. |
| `P107-FU-02` | 04 / 09 | Confirmed defect | Medium | `resolved` (`bbac56c`) | In `evidence.service.ts`, the staging-lease heartbeat unconditionally extended `lease_expires_at` before inspecting `canceled_at`, which could unnecessarily extend a dead lease by `60 s` if the writer crashed right before `release()`. Replaced with conditional SQL `CASE` renewal only while `canceled_at IS NULL` and operation state/generation remain eligible. |
| `P107-FU-03` | 05 / 08 | Confirmed defect | High | `resolved` (`70f65b7`) | First `500`-finding / `2,000`-evidence benchmark on `e12f339` hit `browserDomContentLoadedMs = 5342.6 ms` (`> 5000 ms` target) because 2,000 per-figure `role="status"` live regions, 3-node warnings, and 4,000 `window` listeners added ~300 KB of HTML, ARIA live-region churn, and 2,000 separate `flushSync` calls on print. Refactored `ReportEvidenceImage` to one shared module-level `window` listener registry with a single `flushSync` and a compact `<p>` loading notice without per-figure `role="status"`. Re-benchmark dropped `browserDomContentLoadedMs` to **`3932.6 ms`** (`< 5000 ms`, `PASS`). |
| `VG-P107-01` | 08 | Verification gap | — | `open` (owner) | Human keyboard navigation, screen-reader announcement check, visual layout review, and real browser/OS print-preview check remain `NOT VERIFIED` by automated Playwright print emulation (`P1-07` remains `Pending owner sign-off`). |

Existing container-scan exception expiry dates in `scripts/container-scan-exceptions.json` were preserved without modification (`postgres` earliest expiry `2026-12-27`; `nginx` BusyBox expiries `2027-01-02` and `2027-01-17`).

## 5. Verification Evidence Matrix (`70f65b7`, Local Runtime / Static)

| Gate / Command | Environment | Result | Exit Code | Key Observed Output |
| :---- | :---- | :---- | :---- | :---- |
| `pnpm format:check` | Static | `PASS` | `0` | `232` files clean |
| `pnpm lint` | Static | `PASS` | `0` | `eslint .` clean |
| `pnpm typecheck` | Static | `PASS` | `0` | `api-client`, `api`, `web`, `e2e` clean |
| `pnpm openapi:check` | Static | `PASS` | `0` | Zero OpenAPI / generated client drift |
| `pnpm verify:digests && pnpm verify:workflows` | Static | `PASS` | `0` | All image digests & SHA-pinned workflows clean |
| `pnpm test` | Local runtime | `PASS` | `0` | API `14` files / `89` tests, Web `8` files / `46` tests, Scripts `59` tests (`reconcile-evidence.test.mjs` `4/4`) |
| `pnpm test:coverage` | Local runtime | `PASS` | `0` | `92.01%` lines / `86.28%` branches across `17` files (`evidence.service.ts` `86.84%`/`80.29%`, `multipart-upload.reader.ts` `88.52%`/`82.00%`, `report-builder.service.ts` `100%`/`89.36%`) |
| `pnpm build` | Local runtime | `PASS` | `0` | `api-client`, `api`, Next.js `16.5.3` production build |
| `pnpm test:integration` | Local PG `19.0` | `PASS` | `0` | `8` files / `62` tests (`8` migrations applied incl. `20261225000000_evidence_staging_leases`) |
| `pnpm test:bdd:foundation` | Local PG `19.0` | `PASS` | `0` | `1/1` scenario (`7` steps) |
| `pnpm test:bdd:auth` | Local PG `19.0` | `PASS` | `0` | `3/3` scenarios (`24` steps) |
| `pnpm test:bdd:engagement` | Local PG `19.0` | `PASS` | `0` | `3/3` scenarios (`21` steps) |
| `pnpm test:bdd:evidence` | Local PG `19.0` | `PASS` | `0` | `15/15` scenarios (`149` steps) |
| `pnpm test:bdd:findings` | Local PG `19.0` | `PASS` | `0` | `9/9` scenarios (`73` steps) |
| `pnpm test:bdd:reports` | Local PG `19.0` | `PASS` | `0` | `6/6` scenarios (`56` steps; `--expect-scenarios 6`) |
| `pnpm test:infra` (`PREBUILT_*` from `--no-cache-filter runner`) | Local Docker/Nginx | `PASS` | `0` | `verify:digests`, `test-db-isolation` `3/3`, `f01-containers` `1/1` (`25 MP` `VmHWM` `272,596 kB`; idle `api=126.8 MiB`, `web=56.74 MiB`, `postgres=58.79 MiB`, `nginx=6.016 MiB`) |
| `pnpm test:e2e:foundation` (`PREBUILT_*`) | Local Nginx/Chromium | `PASS` | `0` | `11/11` Playwright specs (incl. print emulation & `E2E_EXPECTED_APP_VERSION=sha-70f65b79c187`) |
| `node scripts/benchmark-report-html.mjs` (`PREBUILT_*`) | Local Nginx/Chromium | `PASS` | `0` | `500` findings / `2,000` evidence: `apiReportJsonMs=[2629.4, 537.1, 524.6]`, `ssrMetadataHtmlMs=[1985.7, 1874.7, 1744.1]` (`6,239,534` B), `browserDomContentLoadedMs=3932.6` (`< 5000 ms`), `browserImageLoadingSeparateMs=8550.9` (recorded separately) |
| `pnpm verify:security:secrets` | Local Gitleaks | `PASS` | `0` | `0` leaks across git history + worktree (re-verified on final docs commit) |
| `pnpm verify:security:static` | Local AST + Trivy IaC | `PASS` | `0` | `0` HIGH/CRITICAL findings |
| `pnpm verify:security:deps` | Local `pnpm audit` | `PASS` | `0` | `0` unresolved HIGH/CRITICAL advisories |
| `TRIVY_CACHE_DIR=<empty> pnpm verify:security:containers` | Local Trivy `0.76.2` | `PASS` | `0` | Clean across `api`, `web`, `nginx`, `postgres`; zero modified exception expiry dates |
| `pnpm verify:licenses` | Local SPDX gate | `PASS` | `0` | `651` workspace packages, `6` reviewed exceptions unchanged |
| `pnpm test:gates:blocking` | Local negative fixtures | `PASS` | `0` | `5/5` blocking-gate proofs passed |
| Exact-commit GitHub Actions CI (`4` required jobs) | GitHub Actions | `NOT VERIFIED` *(at commit write time; observed on PR after push)* | — | Verified on PR head commit immediately after push |
| Live Cloudflare R2 private bucket, VPS deployment, human print preview (`VG-P107-01`), real client data | Hosted / Manual | `NOT VERIFIED` | — | Deferred to `P1-11`/`P1-12`/`P1-13` (`F03`–`F04`) and owner manual `VG-P107-01` check |

## 6. Safe Operator Handling of Pre-Existing Ambiguous Rows

Upgrading from pre-`0.7.1` builds never automatically clears pre-existing `InFlight` or `Uncertain` rows in `evidence_upload_attempts` based on elapsed time, an empty `HEAD`/`locate`, or `--force-settle-orphaned`. If an operation already experienced a pre-write lookup error on a pre-`0.7.1` build (leaving a stranded `InFlight` retry attempt that blocks `DeletionPending` settlement):
1. Run read-only `node scripts/reconcile-evidence.ts --dry-run --operation-id <id> --json` and inspect `evidence_upload_attempts` (`generation`, `state`, `failure_code`, `created_at`, `updated_at`), `evidence_upload_operations`, API logs, and R2 bucket state (`HeadObject` + `x-amz-meta-sha256` / `ContentLength`).
2. Confirm from positive operator evidence (application/R2 access logs showing no `PUT` reached storage for that attempt's generation, and no live API writer process holding the operation) that the stranded row never issued a `PUT`.
3. Never bulk-clear `InFlight` or `Uncertain` rows, never infer absence from an empty `HEAD` alone, and require explicit owner-approved database intervention with a pre-change backup (`runbook.md` §7) before re-running `reconcile-evidence.ts --operation-id <id> --json`.

## 7. Status Separation (`project_sheet.md` §6.6.2)

- **Implementation:** Complete on `fix/p1-07-deletion-and-print` (`70f65b7`).
- **Local verification:** `PASS` across all local gates and `500`/`2,000` benchmark (synthetic data).
- **Exact-commit CI:** Observed on the open pull request after push.
- **Owner acceptance:** `Pending owner sign-off` (`VG-P107-01` open).
- **Production / real-data readiness:** `NOT READY` (`INSUFFICIENT EVIDENCE` until `F03`–`F04` and §8 Audit verdict).
