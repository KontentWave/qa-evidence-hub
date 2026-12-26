# Audit Run `20261226T094530Z-186a90e` — `P1-07` AC08 Follow-Up: Post-HTTP-412 Evidence Deletion Recovery

## 1. Context, Reviewed Baseline, and Audit Correction

- **Run ID:** `20261226T094530Z-186a90e`
- **Observation window:** `2026-12-26` local WSL2 disposable PostgreSQL `19.0` reproduction, implementation, independent `.github/docs/Audit.md` diff review, High-blocker remediation (`P107-412-01` & `P107-412-02`), follow-up independent review (`PASS`), and full local gate verification (`2026-12-26T09:45:30Z` / `2026-12-26 10:45:30 CET (+01:00)`); exact-commit GitHub Actions CI is observed separately on the open pull request after push.
- **Slice & scope:** Focused `P1-07` `AC08` follow-up atop merged PR `#70` (`db71ba96134bf59f0e9f582de5a5ea1d902be5f0`). Fixes stuck `DeletionPending` evidence deletion after overlapping upload retries receive HTTP `412 Precondition Failed` followed by a failed or empty post-`412` `HEAD`/`locate` lookup (`PRECONDITION_412_LOOKUP_FAILED` / `PRECONDITION_412_MISSING_HEAD`) or stored-metadata conflict (`INTEGRITY_MISMATCH`), while preserving the working pre-write lookup fix (`PRE_WRITE_LOOKUP_FAILED`), cross-process `evidence_staging_leases` temporary-file fix, print fixes, and all genuine uncertain-write safeguards. `P1-07` remains `Pending owner sign-off` (`VG-P107-01` remains `open`); `P1-08`–`P1-13`, `F03`–`F04`, live R2, VPS deployment, release publishing, and Google Drive sync remain excluded.
- **Correction to prior immutable audit [`20261225T113048Z-70f65b7/README.md`](../20261225T113048Z-70f65b7/README.md) §3 (original preserved untouched):**
  - Section 3 of `20261225T113048Z-70f65b7/README.md` stated that `70f65b7` already marked a failed `412` follow-up `locate` (`PRECONDITION_412_LOOKUP_FAILED`) as `RejectedNoCommit`.
  - Direct inspection of merged commit `db71ba9` (PR `#70`) and real-PostgreSQL reproduction proved that claim was inaccurate: `70f65b7`/`db71ba9` only handled pre-write `storage.locate` errors (`PRE_WRITE_LOOKUP_FAILED`) as `RejectedNoCommit`, while its `StoragePreconditionFailedError` handler in `EvidenceService.executeProviderWriteAndFinalize` still recorded `PRECONDITION_412_LOOKUP_FAILED` and `PRECONDITION_412_MISSING_HEAD` as `Uncertain` (and `INTEGRITY_MISMATCH` as `Committed`).
  - That prior immutable audit directory remains byte-for-byte unchanged; this run records the corrected behavior verified on `186a90e`.
- **Reviewed baseline:** `186a90eaf8c5959b161903db970ae5946b5ff6e3` (`186a90e`, comprising atomic code and test commits `878c1e3` and `186a90e`) on branch `fix/p1-07-412-deletion-recovery`, branched from `origin/main` `db71ba96134bf59f0e9f582de5a5ea1d902be5f0` (`db71ba9`). `git status --short` was clean during post-commit verification; this immutable audit run and directly related documentation are committed in a separate docs-only commit with zero code changes.
- **Environment & tool versions:** WSL2 Linux, Node.js `v24.21.0` (host; `v24.24.0` inside `runner` containers), `pnpm 12.21.0`, Git `2.34.1`, Docker `29.1.3` (`29.1.3-0ubuntu3~22.04.2`), Docker Compose `v5.8.0`, PostgreSQL `19.0` (disposable `qaeh_test_*` projects via `scripts/test-db.sh`), Prisma `7.10.1`, Next.js `16.5.3`, Vitest `5.1.2`, Playwright `1.66.1`, Cucumber.js `13.3.0`, Trivy `0.76.2` (`@sha256:8f6bb947...`), Gitleaks `v8.30.1` (`@sha256:c00b6bd0...`). Synthetic data and `EVIDENCE_STORAGE_PROVIDER=fake` only.
- **Pinned container base/service digests (unchanged) & freshly built `186a90e` production runner images:**
  - `apps/api/Dockerfile` & `apps/web/Dockerfile` (`deps` and `runner`): `node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7`
  - `compose.yaml` & `compose.test.yaml`: `postgres:19-bookworm@sha256:f8b826440669ad283328d2ac8326682539eddd91867904ad5abf4ec19269d241`
  - `compose.yaml`: `nginx:1.31-alpine-slim@sha256:16e1ee2677b0d3bd86f318c5d92e53e77fd84ee60a51313f712b805367059865`
  - Fresh `--no-cache-filter runner --target runner` API image (`APP_VERSION=sha-186a90eaf8c5`, `VCS_REF=186a90eaf8c5959b161903db970ae5946b5ff6e3`): `sha256:a79f117206a3de8583f97f784c69e6d9c5f03214af1d434307b9cacd08d290ec`
  - Fresh `--no-cache-filter runner --target runner` Web image (`APP_VERSION=sha-186a90eaf8c5`, `VCS_REF=186a90eaf8c5959b161903db970ae5946b5ff6e3`): `sha256:d553c5985969918b3b4855f0acf3f47364d8f58cf82cfa6aa1d6923e27ecdd0e`
  - Temporary local verification tags and empty `TRIVY_CACHE_DIR` directories were removed after verification.
- **Applicable Audit areas:** 01 (Security & Privacy), 03 (Data Access & Transactions), 04 (Reliability & Dependability), 06 (Error Handling), 09 (Data Integrity & Privacy Lifecycle), 11 (Build, Release & Supply Chain), 12 (Test Assurance).

## 2. Changed and Created Repository Paths (`4` code/test files across `878c1e3`..`186a90e`, plus documentation)

- **Commit `878c1e3` (`fix(evidence)`):**
  - `apps/api/src/evidence/evidence.service.ts`
  - `apps/api/src/evidence/evidence.spec.ts`
- **Commit `186a90e` (`test(evidence)`):**
  - `apps/api/test/evidence-deletion.spec.ts`
  - `apps/api/test/evidence-upload-recovery.spec.ts`
- **Documentation (separate docs-only commit):** this immutable audit run, `.github/docs/audit/README.md`, `.github/docs/runbook.md` (§7), `.github/docs/adr/004-private-r2-evidence-storage.md`, `.github/docs/plugin_integration_map.md`, `.github/docs/CHANGELOG.md`, and `.github/docs/project_sheet.md`. Zero schema or migration changes (`8` migrations unchanged); zero exception expiry or coverage threshold changes.

## 3. Baseline Reproduction (`db71ba9`) vs. Post-Fix Verification (`186a90e`)

### Five-Step Overlapping-Retry HTTP `412` Failure (Disposable PostgreSQL `19.0` + `FakeEvidenceStorageAdapter`)

1. Seeded a definitively rejected upload (Gen 1 `RejectedNoCommit` / `PROVIDER_REJECTED`, synthetic `320`-byte PNG).
2. Retried with identical bytes (Gen 2) and paused inside conditional `putOnce` before the object existed; expired Gen 2's DB upload lease; started a newer retry (Gen 3), let Gen 3's pre-write `locate` return `null`, and paused Gen 3 right before its conditional `putOnce` precondition check.
3. Released Gen 2's `putOnce` so it stored `evidence/<operationId>` and recorded Gen 2 `Committed`, then hit `409 UPLOAD_FENCED` because `current_generation` was already `3`. Resumed Gen 3's conditional `putOnce`, receiving HTTP `412` (`StoragePreconditionFailedError`).
4. Injected a fault into **only the post-`412` `locate` call** (leaving Gen 3's pre-write `locate` untouched); Gen 3 returned sanitized `503 STORAGE_UNAVAILABLE`.
5. Restored healthy storage, retried with identical bytes (Gen 4) so the original `evidenceId` reached `Ready`, linked it to a finding, and issued `POST /api/v1/evidence/:evidenceId/delete`.

| Metric / Assertion | Before (`db71ba9`, Failed) | Passing Control (`db71ba9`, Healthy Post-`412` `locate`) | After (`186a90e`, Fixed) |
| :---- | :---- | :---- | :---- |
| Attempt states before delete | Gen 1 `RejectedNoCommit` (`PROVIDER_REJECTED`), Gen 2 `Committed`, **Gen 3 `Uncertain` (`PRECONDITION_412_LOOKUP_FAILED`)**, Gen 4 `RejectedNoCommit` (`RECONCILED_EXISTING_OBJECT`) | Gen 1 `RejectedNoCommit`, Gen 2 `Committed`, Gen 3 `RejectedNoCommit` (`PRECONDITION_412_ALREADY_COMMITTED`) | Gen 1 `RejectedNoCommit` (`PROVIDER_REJECTED`), Gen 2 `Committed`, **Gen 3 `RejectedNoCommit` (`PRECONDITION_412_LOOKUP_FAILED`)**, Gen 4 `RejectedNoCommit` (`RECONCILED_EXISTING_OBJECT`) |
| `POST /delete` result | `200 { state: 'DeletionPending', quotaReleased: false }` (`expected 'DeletionPending' to be 'Deleted'`) | `200 { state: 'Deleted', quotaReleased: true }` | `200 { state: 'Deleted', quotaReleased: true }` |
| `storage.delete` calls / object presence | `0` calls; object still present in storage | `1` call; `locate === null` | `1` call; `locate === null` |
| Owner quota (`used + reserved`) after delete | `320` bytes still reserved (`reserved_bytes = 320`) | `0` bytes | `0` bytes (released exactly once across repeated delete, fresh `EvidenceService` instance, dry-run & normal reconcile) |
| `reconcile-evidence.ts` result | Operation stuck in `deferredUncertain`, `completedDeletions: []` | Already `Deleted` | Clean no-op on `Deleted` tombstone; finding, status, and `evidence_links` row preserved intact |

### Adjacent Cases Verified Against PostgreSQL `19.0` (`186a90e`)

- **`PRECONDITION_412_MISSING_HEAD` & metadata conflicts (`INTEGRITY_MISMATCH`):** Both record only the current attempt as `RejectedNoCommit` while retaining `reserved_bytes` across subsequent pre-write retry failures, `PROVIDER_REJECTED` failures, empty-`HEAD` reconciliation, and discard until healthy matching `(sha256, byteSize)` metadata reaches `Ready` or confirmed deletion (`Deleted`). Absent or conflicting metadata never establishes `Ready` (`409 STORAGE_INTEGRITY_CONFLICT` / `503 STORAGE_UNAVAILABLE`) or releases quota early.
- **Concurrent genuine `Uncertain` attempt preservation:** When an earlier attempt is genuinely `Uncertain` (`UNCERTAIN_WRITE`) and a later retry receives HTTP `412` + post-`412` `locate` failure, only the `412` retry is marked `RejectedNoCommit`; the earlier `Uncertain` attempt and its quota reservation remain intact until reconciled, after which `Ready` and `Deleted` settle cleanly.
- **Genuine `Uncertain` safeguards & non-bypass of historical stranded rows:** Gateway timeouts, restarts, empty `HEAD` lookups, and `--force-settle-orphaned` never clear genuine `Uncertain` or historically stranded `Uncertain` (`PRECONDITION_412_LOOKUP_FAILED`) rows; no bulk reclassification exists.

## 4. Separate `.github/docs/Audit.md` Review Findings and Dispositions

| ID | Area | Type | Severity | State | Summary & Resolution |
| :---- | :---- | :---- | :---- | :---- | :---- |
| `P107-412-01` | 03 / 04 | Confirmed defect | High | `resolved` (`878c1e3`, verified `186a90e`) | Independent review found `settleReconciledExistingAttempt` lacked `SELECT "id" FROM "evidence_upload_operations" WHERE "id" = $1::uuid FOR UPDATE` and omitted `AND "generation" < $generation` on its promotion `UPDATE`. Under concurrency, a stale Gen 2 observing an existing object could falsely promote a newer `InFlight` Gen 3 to `Committed` or deadlock on opposite row-lock order (`40P01`). Fixed by locking `evidence_upload_operations FOR UPDATE` first (matching global lock hierarchy), passing `params.generation` from both call sites, and adding `AND "generation" < ${generation}` to the promotion `UPDATE`; proven by PostgreSQL `19.0` regression test in `evidence-upload-recovery.spec.ts` and verified `PASS` on follow-up independent review. |
| `P107-412-02` | 04 / 09 | Confirmed defect | High | `resolved` (`878c1e3`, verified `186a90e`) | Independent review found all five quota-retention queries omitted `'PRECONDITION_412_ALREADY_COMMITTED'` and `'RECONCILED_EXISTING_OBJECT'`. If a sole Gen 1 attempt reconciled an existing object via `412` + matching `HEAD` (recording `RejectedNoCommit` with no prior row to promote) and `Ready` finalization was then fenced or failed, a subsequent pre-write failure or transient empty-`HEAD` reconcile could release `reserved_bytes` to `0` while the object remained in storage. Fixed by adding both codes to all five retention predicates (`markPreWriteRetryRejected`, `recordAttemptOutcomeAndDormantFail`, `discardUploadOperation`, and both `reconcileUnresolvedOperations` queries); proven by PostgreSQL `19.0` regression test in `evidence-upload-recovery.spec.ts` and verified `PASS` on follow-up independent review. |
| `VG-P107-01` | 08 | Verification gap | — | `open` (owner) | Human keyboard navigation, screen-reader announcement check, visual layout review, and real browser/OS print-preview check remain `NOT VERIFIED` by automated suites (`P1-07` remains `Pending owner sign-off`). |

Existing container-scan exception expiry dates in `scripts/container-scan-exceptions.json` were preserved unchanged (`postgres` earliest expiry `2026-12-27`; `nginx` BusyBox expiries `2027-01-02` and `2027-01-17`).

## 5. Verification Evidence Matrix (`186a90e`, Local Runtime / Static)

| Gate / Command | Environment | Result | Exit Code | Key Observed Output |
| :---- | :---- | :---- | :---- | :---- |
| `pnpm verify:digests` | Static | `PASS` | `0` | All Dockerfile and Compose image digests verified |
| `pnpm verify:workflows` | Static | `PASS` | `0` | SHA-pinning & `contents: read` verified (`ci.yml`, `release.yml`) |
| `pnpm format:check` | Static | `PASS` | `0` | `232` files clean (re-verified after docs commit) |
| `pnpm lint` | Static | `PASS` | `0` | `eslint .` clean |
| `pnpm typecheck` | Static | `PASS` | `0` | `api-client`, `api`, `web`, `e2e` clean |
| `pnpm openapi:check` | Static | `PASS` | `0` | Zero OpenAPI / generated client drift |
| `pnpm test` | Local runtime | `PASS` | `0` | API `14` files / `89` tests, Web `8` files / `46` tests, Scripts `59/59` (`reconcile-evidence.test.mjs` `4/4`) |
| `pnpm test:coverage` | Local runtime | `PASS` | `0` | `91.98%` lines / `86.28%` branches across `17` files (`evidence.service.ts` `86.80%` lines / `80.29%` branches) |
| `pnpm build` | Local runtime | `PASS` | `0` | `api-client`, `api`, Next.js `16.5.3` production build |
| `pnpm test:integration` | Local PG `19.0` | `PASS` | `0` | `8` files / `69` tests (`evidence-deletion.spec.ts` `13/13`, `evidence-upload-recovery.spec.ts` `15/15`; `8` migrations applied) |
| `pnpm test:bdd:foundation` | Local PG `19.0` | `PASS` | `0` | `1/1` scenario passed |
| `pnpm test:bdd:auth` | Local PG `19.0` | `PASS` | `0` | `3/3` scenarios passed |
| `pnpm test:bdd:engagement` | Local PG `19.0` | `PASS` | `0` | `3/3` scenarios passed |
| `pnpm test:bdd:evidence` | Local PG `19.0` | `PASS` | `0` | `15/15` scenarios passed |
| `pnpm test:bdd:findings` | Local PG `19.0` | `PASS` | `0` | `9/9` scenarios passed (`--expect-scenarios 9`) |
| `pnpm test:bdd:reports` | Local PG `19.0` | `PASS` | `0` | `6/6` scenarios passed (`--expect-scenarios 6`) |
| `pnpm test:infra` (`PREBUILT_*` from `--no-cache-filter runner`) | Local Docker/Nginx | `PASS` | `0` | `verify:digests`, `test-db-isolation` `3/3`, `f01-containers` `1/1` (`25 MP` API `VmHWM` `273,624 kB`) |
| `pnpm test:e2e:foundation` (`PREBUILT_*`) | Local Nginx/Chromium | `PASS` | `0` | `11/11` Playwright specs passed |
| `pnpm verify:security:secrets` | Local Gitleaks `v8.30.1` | `PASS` | `0` | `0` leaks across git history + worktree (re-verified on final docs commit) |
| `pnpm verify:security:static` | Local AST + Trivy IaC | `PASS` | `0` | `167` files AST + Trivy IaC clean (`0` HIGH/CRITICAL) |
| `pnpm verify:security:deps` | Local `pnpm audit` | `PASS` | `0` | `0` unresolved HIGH/CRITICAL advisories |
| `TRIVY_CACHE_DIR=<empty> pnpm verify:security:containers` | Local Trivy `0.76.2` | `PASS` | `0` | Clean across `api`, `web`, `nginx`, `postgres`; zero exception expiries changed |
| `pnpm verify:licenses` | Local SPDX gate | `PASS` | `0` | `651` package entries verified (`6` reviewed exceptions unchanged) |
| `pnpm test:gates:blocking` | Local negative fixtures | `PASS` | `0` | `5/5` blocking-gate proofs passed |
| `node scripts/benchmark-report-html.mjs` | Local Nginx/Chromium | `NOT VERIFIED` | — | Report builder, web report page, and print assets were untouched since `70f65b7` (prior `3.93 s` `< 5 s` benchmark recorded in `20261225T113048Z-70f65b7`) |
| Exact-commit GitHub Actions CI (`4` required jobs) | GitHub Actions | `NOT VERIFIED` *(at commit write time; observed on PR after push)* | — | Verified on final PR head commit immediately after push |
| Live Cloudflare R2 private bucket, VPS deployment, human print preview (`VG-P107-01`), real client data | Hosted / Manual | `NOT VERIFIED` | — | Deferred to `P1-11`/`P1-12`/`P1-13` (`F03`–`F04`) and owner manual `VG-P107-01` confirmation |

## 6. Safe Operator Handling of Already-Stranded Historical Rows

Upgrading to `0.7.2` prevents new HTTP `412` post-lookup failures (`PRECONDITION_412_LOOKUP_FAILED` / `PRECONDITION_412_MISSING_HEAD`) from stranding an `Uncertain` attempt row, but it **never** bypasses deletion guards or bulk-reclassifies pre-existing `InFlight` or `Uncertain` rows in `evidence_upload_attempts`. If an operation already recorded an `Uncertain` row with `failure_code IN ('PRECONDITION_412_LOOKUP_FAILED', 'PRECONDITION_412_MISSING_HEAD')` on a prior build and remains stuck in `DeletionPending`:

1. Run read-only `docker compose exec -T api node /app/scripts/reconcile-evidence.ts --dry-run --operation-id <operation-id> --json` and confirm the operation stays under `deferredUncertain`.
2. Inspect `evidence_upload_attempts` (`id`, `generation`, `state`, `failure_code`, `created_at`, `settled_at`), `evidence_upload_operations`, API logs, and private bucket state (`HeadObject` including `x-amz-meta-sha256` and `ContentLength`) for `evidence/<operation-id>`.
3. Verify from positive operator evidence (application logs and storage access logs showing that specific generation received HTTP `412 Precondition Failed` without committing a write, and that no active API process is executing it) that the row did not commit an object. Never bulk-update `Uncertain` rows and never infer non-commit from an empty `HEAD` alone.
4. Take a PostgreSQL backup before applying an owner-approved single-row correction targeting that exact attempt UUID (`SET "state" = 'RejectedNoCommit'::"upload_attempt_state", "settled_at" = COALESCE("settled_at", CURRENT_TIMESTAMP) WHERE "id" = '<attempt-id>'::uuid AND "operation_id" = '<operation-id>'::uuid AND "state" = 'Uncertain' AND "failure_code" IN ('PRECONDITION_412_LOOKUP_FAILED', 'PRECONDITION_412_MISSING_HEAD')`), then run `docker compose exec -T api node /app/scripts/reconcile-evidence.ts --operation-id <operation-id> --json` to confirm object removal, metadata erasure, `Deleted` tombstone settlement, and single quota release.

## 7. Status Separation & Remaining Limitations

- **Implementation:** Complete for the `P1-07` AC08 post-HTTP-`412` deletion-recovery follow-up (`878c1e3`..`186a90e`).
- **Local verification:** `PASS` across all static, unit, coverage, build, PostgreSQL `19.0` integration (`69/69`), Cucumber.js BDD (`37/37` incl. `6/6` reports), infrastructure, Playwright Nginx smoke (`11/11`), security, fresh-Trivy container, license, and blocking gates on `186a90e` (synthetic data + `fake` storage).
- **Exact-commit CI:** Observed separately on the open PR after push (all four required checks).
- **Owner acceptance:** `Pending owner sign-off` (`VG-P107-01` remains `open`).
- **Production / real-data readiness:** `NOT READY` (`INSUFFICIENT EVIDENCE` until `P1-08`–`P1-13`, `F03`–`F04`, and the §8 Audit verdict pass).
- **Google Docs synchronization:** Repository docs are at `0.7.2`; Google Docs was at `0.7.0` during review and requires separate explicit operator synchronization.
