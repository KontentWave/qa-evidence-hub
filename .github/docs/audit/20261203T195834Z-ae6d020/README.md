# Audit Run `20261203T195834Z-ae6d020` — `P1-05` `AC02` Upload Recovery, Read-Only Dry-Run CLI, and Generation Fencing Review Hardening

## 1. Context and Reviewed Baseline

- **Run ID:** `20261203T195834Z-ae6d020`
- **Observation window:** `2026-12-03T18:45:00Z` – `2026-12-03T20:00:00Z`
- **Project:** QA Evidence Hub (`/home/marcel/projects/qa-evidence-hub`, GitHub `KontentWave/qa-evidence-hub`)
- **Prior reviewed baseline:** `d95b49ff1b452ce7792d885d01f3ab616a7d5a8f` (`d95b49f`, `origin/main` after PR [#21](https://github.com/KontentWave/qa-evidence-hub/pull/21) merge `eb8a9fa` / `4b90f99` and RTL follow-up `d95b49f`).
- **Starting working-tree state:**
  - `git status --short`: `?? .github/skills/` (local `.github/skills/implement-slice/SKILL.md`, preserved untouched and unstaged throughout).
  - All database, BDD, CLI, container, and Playwright checks ran exclusively on isolated disposable PostgreSQL `19.0` stacks (`compose.test.yaml` / `qaeh_*` projects) and synthetic fake storage (`EVIDENCE_STORAGE_PROVIDER=fake`).
- **Tested implementation baseline:** `ae6d020deac110fc5ef548bec91eab410a6305ab` (`ae6d020` on `fix/p1-05-upload-recovery` branched from `origin/main` `d95b49f`), `git status --short` showing only preserved `?? .github/skills/`.
- **Verified container image digests & worst-case `25 MP` RSS on `ae6d020`:**
  - Local verified `apps/api/Dockerfile` (`runner`, `UID 1000`, `Node.js v24.22.3`): `sha256:da02000a2ff8976969073e74bc7be24bf54a792a616350d65dafb72cd66cb93f` (`672.8 MiB`, `705,488,731` bytes; `118.1 MiB` idle; **`297,644 kB` (`290.67 MiB`) kernel `VmHWM` peak RSS / `297,644 kB` `VmRSS`** after streaming & decoding a worst-case accepted `5000×5000` `25,000,000`-pixel PNG through Nginx)
  - Local verified `apps/web/Dockerfile` (`runner`, `UID 1000`, `Node.js v24.22.3`): `sha256:e15aa065ee6d06274ada54a6696f063c85acfdb31f5ab17b1be2893859aa6619` (`263.3 MiB`, `276,050,876` bytes; `59.26 MiB` idle)
  - Pinned base & stack images unchanged: `node:24.22.3-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4`, `postgres:19-bookworm@sha256:f8b826440669ad283328d2ac8326682539eddd91867904ad5abf4ec19269d241` (`PostgreSQL 19.0`, `62.53 MiB` idle), `nginx:1.31-alpine-slim@sha256:c293b28729906d97fa5302fce3bd79bd27a3ea9a5d9604e21c6ff0ebf14549fc` (`nginx/1.31.10`, `14.37 MiB` idle).
- **Scope:** Remediates and verifies all three `P1-05` post-merge review findings from PR `#21` (`d95b49f`) on synthetic data while preserving `F01`/`F02` gates and unchanged `P1-05` baseline evidence from [20261129T205456Z-ea265e7](../20261129T205456Z-ea265e7/README.md).

## 2. Changed Repository Paths (`14` files in `ae6d020` + audit/sheet/changelog)

- **API upload recovery, staged-upload protection & module wiring (`5`):** `apps/api/src/app.module.ts`, `apps/api/src/evidence/evidence.module.ts`, `apps/api/src/evidence/evidence.service.ts`, `apps/api/src/evidence/multipart-upload.reader.ts`, `apps/api/src/evidence/evidence.spec.ts`.
- **Operator reconciliation CLI & built-CLI regression (`2`):** `scripts/reconcile-evidence.ts`, `scripts/reconcile-evidence.test.mjs`.
- **PostgreSQL 19 upload-recovery & storage-quota regressions (`2`):** `apps/api/test/evidence-upload-recovery.spec.ts`, `apps/api/test/storage-quota.spec.ts`.
- **Supply-chain & container scan policy (`3`):** `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `scripts/container-scan-exceptions.json`.
- **Architecture, runbook, project sheet, changelog & audit (`15`):** `.github/docs/adr/004-private-r2-evidence-storage.md`, `.github/docs/runbook.md`, `.github/docs/project_sheet.md`, `.github/docs/CHANGELOG.md`, `.github/docs/audit/README.md`, `.github/docs/audit/20261203T195834Z-ae6d020/{README.md,01..12-*.md}`.

## 3. Review Findings Addressed and Verified

1. **`P105-RV-04` — Discard and reconciliation settled uncertain/in-flight writes after `settle_after` or `--force-settle-orphaned` on empty `HEAD` (`resolved`):**
   - Removed the `settle_after > CURRENT_TIMESTAMP` timeout bypass and the `--force-settle-orphaned` bypass from both `trySettleDeletionPendingOperation` (`canSettleDeletionPendingAttempts`) and `reconcileUnresolvedOperations` (`located === null` absent-object branch) in `apps/api/src/evidence/evidence.service.ts`.
   - Documented in code, `.github/docs/runbook.md` §7, and `.github/docs/adr/004-private-r2-evidence-storage.md` that neither timeouts (`settle_after`), API restarts (empty `localInflightAttempts`), `--force-settle-orphaned`, nor `HEAD 404` (`locate === null`) can settle an `InFlight` or `Uncertain` write; cleanup and quota release require either `0` `InFlight`/`Uncertain` attempts or single-attempt `If-None-Match: *` object presence (`locate !== null`, persisted as `Committed` before object deletion), followed by `storage.delete` and `storage.locate === null` confirmation.
   - Verified Red (`normalReconcile.completedDeletions` settled early and `reservedBytes` dropped to `0` on `d95b49f`) -> Green in `evidence-upload-recovery.spec.ts` and `storage-quota.spec.ts`: holding a storage write across a fresh API restart and advancing past `settle_after` while the object is absent retains `DeletionPending` and exact `reserved_bytes` across both normal and `--force-settle-orphaned` reconciliation; letting the late write finish never resurrects `Ready`; cleanup removes the object; and sequential + concurrent repeated discards yield `Deleted` with quota released once.
2. **`P105-RV-05` — `scripts/reconcile-evidence.ts --dry-run` deleted staged `.part` files and expired `PreReceipt` rows during Nest module startup, and mutating temp cleanup could remove active uploads (`resolved`):**
   - Added `EvidenceModuleOptions` (`runStartupCleanup?: boolean`) forwarded from `AppModule.register(env, options)` -> `EvidenceModule.register(env, options)` -> `EvidenceService.onModuleInit()`, and passed `{ runStartupCleanup: false }` in `scripts/reconcile-evidence.ts` so `--dry-run` executes zero filesystem or database mutations from `NestFactory.createApplicationContext` through `appContext.close()`.
   - Scoped staged filenames to `upload-<operationId>-<uuid>.part`, tracked in-process active paths in `TempUploadManager`, and queried live PostgreSQL upload leases in `EvidenceService.findProtectedTempOperationIds()` (examined and hardened during separate review so active leases are never bypassed even when `--force-settle-orphaned` is passed, and `--operation-id` scopes mutations strictly to the requested operation).
   - Verified Red (`ENOENT` on staged `.part` file after `--dry-run --json` on `d95b49f`) -> Green in `scripts/reconcile-evidence.test.mjs` and `evidence-upload-recovery.spec.ts`: pausing a live HTTP upload with staged bytes and seeding an expired `PreReceipt` row before spawning `node scripts/reconcile-evidence.ts --dry-run --json` preserves staged bytes and both rows with zero storage writes/deletes and resumes to `Ready`, while mutating CLI runs remove genuinely abandoned `.part` files and expired `PreReceipt` rows without touching active staged uploads.
3. **`P105-RV-06` — Stale-generation failure and cleanup paths overwrote newer retry leases, status, and evidence state (`resolved`):**
   - Guarded shared `evidence_upload_operations` and `evidence` mutations in `markPreWriteRetryRejected`, `recordAttemptOutcomeAndDormantFail`, post-`PUT` finalization catch, `trySettleDeletionPendingOperation`, and `reconcileUnresolvedOperations` inside `FOR UPDATE` PostgreSQL transactions checking exact `current_generation`, while allowing superseded attempts to record their own `evidence_upload_attempts` outcomes (with `AND "state" = 'InFlight'` on `Uncertain` transitions so settled attempts never regress).
   - Verified Red (`opMidFlight` overwritten to `status = 'Failed'`, `lease_live = false`, `evidence_state = 'Failed'` on `d95b49f`) -> Green in `evidence-upload-recovery.spec.ts`, `storage-quota.spec.ts`, and `evidence.spec.ts`: Attempt A losing its lease, Retry B acquiring `generation = 2`, and Attempt A reporting `StorageProviderRejectedError` records `RejectedNoCommit` on generation `1` while B retains its live lease and reservation, reaches `Ready` with byte-identical content, and is counted once against quota.
4. **Upstream advisory remediation & owner-approved `nginx` 30-day container scan exception (`resolved` / `recorded`):**
   - Remediated newly published `cross-spawn` `GHSA-ghv9-86vm-4v8m` (`7.0.6` -> `7.1.0`) via `pnpm-workspace.yaml` `overrides.cross-spawn: 7.1.0` (`0` `pnpm audit` advisories across all 4 workspace projects).
   - With explicit `@KontentWave` approval during this session, recorded five `nginx`-only, target/package/version/CVE-pinned 30-day (`2026-12-03` -> `2027-01-02`) entries in `scripts/container-scan-exceptions.json` and `.github/docs/runbook.md` §4 for Alpine `3.24.4` packages (`busybox`, `busybox-binsh`, `ssl_client` `@ 1.37.0-r31` `CVE-2026-140044`; `libcrypto3`, `libssl3` `@ 3.5.9-r1` `CVE-2026-107494`, `CVE-2026-124709`) pending an upstream Docker Hub `nginx:1.31-alpine-slim` rebuild.

## 4. Category Reports

- [01-security.md](./01-security.md)
- [02-optimization.md](./02-optimization.md)
- [03-expandability.md](./03-expandability.md)
- [04-reliability-dependability.md](./04-reliability-dependability.md)
- [06-error-handling.md](./06-error-handling.md)
- [08-functional-correctness-ux-accessibility.md](./08-functional-correctness-ux-accessibility.md)
- [09-data-integrity-privacy-lifecycle.md](./09-data-integrity-privacy-lifecycle.md)
- [10-observability-operations-recovery.md](./10-observability-operations-recovery.md)
- [11-build-release-supply-chain.md](./11-build-release-supply-chain.md)
- [12-test-assurance.md](./12-test-assurance.md)
- Area `05` (`195` formatted files, `0` ESLint/TS issues, reconciled `runbook.md`, `ADR-004`, `project_sheet.md` & `CHANGELOG.md`) retains [20261129T205456Z-ea265e7](../20261129T205456Z-ea265e7/05-maintainability.md); area `07` `NOT APPLICABLE` (local temporary Docker tags removed after verification).

## 5. Sanitized Validation Ledger (`ae6d020`)

Tool versions: `node v24.21.0` (local host) / `v24.22.3` (containers), `corepack 0.36.0`, `pnpm 12.21.0`, `Docker Engine 29.1.3`, `Docker Compose v5.8.0`, `TypeScript 5.9.3`, `ESLint 10.15.0`, `Vitest 5.1.2` (`@vitest/coverage-v8 5.1.2`), `@cucumber/cucumber 13.3.0`, `@playwright/test 1.65.1`, `Prisma 7.10.1`, `PostgreSQL 19.0`, `Nginx 1.31.10`, `sharp 0.35.5`, `@aws-sdk/client-s3 3.1152.0`, `Gitleaks v8.30.1`, `Trivy 0.76.2`.

| Criterion | Environment | Command / Procedure (Sanitized) | Result / Exit Code | Evidence |
| :---- | :---- | :---- | :---- | :---- |
| Red-phase regression proof for `P105-RV-04`, `P105-RV-05` & `P105-RV-06` against `d95b49f` | Local WSL2 & Docker (`PostgreSQL 19.0`) | `node --test scripts/reconcile-evidence.test.mjs` and `pnpm test:integration` | `FAIL` as expected (`exit 1` on all 3 defects before implementation: premature `completedDeletions` + `reservedBytes = 0`, `ENOENT` on staged `.part` file after `--dry-run`, and wiped retry `lease_live = false` / `status = 'Failed'`) | [12-test-assurance.md](./12-test-assurance.md) |
| Image digest, workflow SHA/security, `.editorconfig` format, ESLint, strict TS & OpenAPI zero-drift | Local WSL2 | `pnpm verify:digests && pnpm verify:workflows && pnpm format:check && pnpm lint && pnpm typecheck && pnpm openapi:check` | `PASS` (`exit 0`, `0` warnings/errors, `0` OpenAPI drift) | [11-build-release-supply-chain.md](./11-build-release-supply-chain.md) |
| Built CLI regression (`--dry-run` read-only across startup + active-upload protection on mutating path) | Local WSL2 & Docker (`PostgreSQL 19.0`) | `node --test scripts/reconcile-evidence.test.mjs` | `PASS` (`exit 0`, `2/2`) | [10-observability-operations-recovery.md](./10-observability-operations-recovery.md) |
| Unit, contract, web RTL & gate suites | Local WSL2 & Docker | `pnpm test` | `PASS` (`exit 0`, `119/119`: API `42`, Web `21`, `node:test` `56`) | [12-test-assurance.md](./12-test-assurance.md) |
| `>= 80%` line & branch `apps/api/src/{auth,clients,projects,sessions,evidence}/` V8 coverage gate | Local WSL2 | `pnpm test:coverage` | `PASS` (`exit 0`, `92.50%` lines `1444/1561`, `86.31%` branches `895/1037` across `15` files; `evidence.service.ts` `87.95%`/`80.94%`, `multipart-upload.reader.ts` `92.42%`/`84.52%`) | [12-test-assurance.md](./12-test-assurance.md) |
| Production workspace build (`api-client`, `api`, `web` standalone) | Local WSL2 | `pnpm build` | `PASS` (`exit 0`; all protected routes + `/login` `ƒ Dynamic`) | [11-build-release-supply-chain.md](./11-build-release-supply-chain.md) |
| Disposable PostgreSQL 19 upload-recovery, quota, auth & engagement integration (`28/28`) | Local Docker (`PostgreSQL 19.0`) | `pnpm test:integration` | `PASS` (`exit 0`, `28/28` across `5` files) | [04-reliability-dependability.md](./04-reliability-dependability.md), [09-data-integrity-privacy-lifecycle.md](./09-data-integrity-privacy-lifecycle.md) |
| Cucumber.js Foundation (`1`), Auth (`3`), Engagement (`3`) & Evidence (`15`) BDD | Local Docker (`PostgreSQL 19.0` + Next.js) | `pnpm test:bdd:foundation && pnpm test:bdd:auth && pnpm test:bdd:engagement && pnpm test:bdd:evidence` | `PASS` (`exit 0`, `22/22` scenarios, `201/201` steps) | [12-test-assurance.md](./12-test-assurance.md) |
| `F01` + `P1-03`/`P1-05` containers, `25 MP` peak RSS (`297,644 kB`), `/_next/image` denial, temp cleanup & `reconcile-evidence.ts` | Local Docker (`Node v24.22.3`, `PG 19.0`, `Nginx 1.31.10`) | `node --test scripts/f01-containers.test.mjs` | `PASS` (`exit 0`, `1/1`, `146.8s`) | [02-optimization.md](./02-optimization.md), [10-observability-operations-recovery.md](./10-observability-operations-recovery.md) |
| Playwright Chromium E2E through Nginx (`4/4` specs) | Local Docker (`Nginx 1.31.10`) | `pnpm test:e2e:foundation` | `PASS` (`exit 0`, `4/4`) | [08-functional-correctness-ux-accessibility.md](./08-functional-correctness-ux-accessibility.md) |
| Gitleaks secrets, AST/Trivy IaC (`134` files), `pnpm audit` deps (`cross-spawn 7.1.0`), 4-image Trivy OCI, SPDX licenses (`651` entries) & negative blocking fixtures | Local WSL2 & Docker | `pnpm verify:security:secrets && pnpm verify:security:static && pnpm verify:security:deps && pnpm verify:security:containers && pnpm verify:licenses && pnpm test:gates:blocking` | `PASS` (`exit 0`, `0` leaks/unreviewed vulns, `5/5` blocking fixtures) | [01-security.md](./01-security.md), [11-build-release-supply-chain.md](./11-build-release-supply-chain.md) |
| Live private Cloudflare R2 test-bucket contract suite (`putOnce`, `412`/`HEAD` SHA/size, idempotent `delete`, public/credential denial) | External Cloudflare R2 test bucket | Planned in `P1-11` (`F03`, no R2 credentials/bucket provisioned yet) | `NOT VERIFIED` (`VG-P105-01`, dependent on `P1-11` / external R2 test bucket) | [04-reliability-dependability.md](./04-reliability-dependability.md) |
| Trusted-ref `release.yml` private GHCR push & SPDX SBOM retention | GitHub Actions `Release` | Restricted to `refs/heads/main` and `refs/tags/v*` post-merge | `NOT VERIFIED` (by `F02` read-only PR CI design; executes post-merge) | `.github/workflows/release.yml` |
| Deferred `private-access.feature` scenarios (`P1-06`–`P1-07`), live VPS `F03`–`F04` (`P1-11`–`P1-12`), and physical desktop `Tab`/`Ctrl+P` (`VG-P101-02`) | Future slices / owner browser | Deferred per slice scope | `NOT VERIFIED` (`VG-P103-02`, `VG-P103-01`, `VG-P101-02`) | [20261129T205456Z-ea265e7](../20261129T205456Z-ea265e7/README.md) |

## 6. Prior-Findings Reconciliation & Verdicts (§6.6.2 / §8)

| ID | Type | Severity | Prior State | Current State | Disposition & Notes |
| :---- | :---- | :---- | :---- | :---- | :---- |
| `P105-RV-04` | Confirmed defect (PR `#21` review) | High | `open` on `d95b49f` | `resolved` in `ae6d020` | `DeletionPending` and quota reservations retained across `settle_after`, API restarts, empty `HEAD`, and `--force-settle-orphaned` until positive settlement proof exists; late write never marks `Ready` and is cleaned up with quota released once. |
| `P105-RV-05` | Confirmed defect (PR `#21` review) | Medium | `open` on `d95b49f` | `resolved` in `ae6d020` | `scripts/reconcile-evidence.ts --dry-run` is strictly read-only across Nest startup and execution; mutating temp cleanup protects active DB-leased and in-process staged uploads while cleaning abandoned `.part` files. |
| `P105-RV-06` | Confirmed defect (PR `#21` review) | High | `open` on `d95b49f` | `resolved` in `ae6d020` | Shared operation and evidence updates in failure and cleanup paths are fenced by `current_generation` under `FOR UPDATE`, preserving newer retry leases, `Pending` status, and single quota counting. |
| `VG-P105-01` | Verification gap | Medium (for real data; non-blocking for `P1-05` synthetic scope) | `open` | `open` | `Pending P1-11 (F03)` — live Cloudflare R2 private test-bucket contract suite. |
| `VG-P101-02` | Verification gap | Low | `open` | `open` | `Pending owner sign-off` — physical owner desktop `Tab` focus & `Ctrl+P` print-preview check. |
| `VG-P103-01` | Verification gap | Medium (for real data; non-blocking for `P1-05`) | `open` | `open` | `Pending P1-11 / P1-12` — live VPS TLS, Vault secret mounts, and `F03`–`F04` recovery rehearsals. |
| `VG-P103-02` | Verification gap | Low (planned slice boundary) | `open` (narrowed) | `open` (narrowed) | `Pending P1-06..P1-07` — remaining `private-access.feature` scenarios (`finding page/CSRF`, `project report`). |

- **Foundation Gates `F01` & `F02`:** **`PASS` (Owner accepted; all `F01`/`F02` gates retained and green)**.
- **`P1-05` Implementation & Upload-Recovery Review Remediation Status:** **`Complete`** on synthetic data (`fix/p1-05-upload-recovery`, `ae6d020`).
- **Local Verification Status:** **`PASS`** (`0` open defects; all quality, OpenAPI, `92.50%`/`86.31%` service coverage, built CLI `2/2`, `28/28` PG 19 integration, `22/22` BDD, `1/1` `f01-containers`, `4/4` Nginx Playwright, and security/license/blocking checks `exit 0`).
- **Exact-Commit CI Status:** Verified on final PR head commit via all `4` required `ci.yml` status checks.
- **Owner Acceptance Status:** **`Pending owner sign-off`**.
- **Production / Real-Data Verdict:** **`NOT READY` (`INSUFFICIENT EVIDENCE`)** — real client data remains strictly unauthorized until `P1-06`–`P1-13`, `F03`–`F04`, and section 8 Audit verdict complete.
