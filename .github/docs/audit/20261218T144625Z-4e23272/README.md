# Audit Run `20261218T144625Z-4e23272` — `P1-06` Follow-Up: Prevent Duplicate Findings on Retry

## 1. Context and Reviewed Baseline

- **Run ID:** `20261218T144625Z-4e23272`
- **Observation window:** `2026-12-18T13:35Z` – `2026-12-18T14:46Z` (`2026-12-18T14:35+01:00` – `2026-12-18T15:46+01:00` local CET); exact-commit CI is observed on the pull request after push and is kept distinct from this local ledger.
- **Slice:** `P1-06` follow-up (`AC03` `@S1`, `AC07` finding CSRF/auth boundary on replays) — retry-safe finding creation across browser, NestJS API, and PostgreSQL 19. `P1-07`–`P1-13` and milestone `S1` completion remain out of scope.
- **Reviewed baseline:** `4e232729e361e32b3dadb337fe12cdeac8f39a1b` (`4e23272`, commits `6d89e68`, `6b87b64`, `4e23272`) on branch `fix/p1-06-finding-creation-retries`, branched from `origin/main` `f007dece6790f4a6a5e9b301993d3899993958a0` (`f007dec`, after PRs `#56` `ed2ff22`, `#58` `fcb66c8`, and `#57` `f007dec`). `git status --short` was clean during verification and after committing the code/test changes; documentation in this run was committed afterward with zero code change.
- **Environment:** WSL2 Linux, Node `v24.21.0` (host; `v24.24.0` in `runner` containers via `node:24.24.0-trixie-slim@sha256:dba4ec11...`), `pnpm 12.21.0`, Docker `29.1.3`, Docker Compose `v5.8.0`, PostgreSQL `19.0` (`postgres:19-bookworm@sha256:f8b82644...`, disposable `qaeh_test_*` projects via `scripts/test-db.sh`), Cucumber.js `13.3.0`, Playwright `1.66.0`, Vitest `5.1.2`, Prisma `7.10.1`, Trivy `0.76.2`, Gitleaks `v8.30.1`. Synthetic fixtures and `EVIDENCE_STORAGE_PROVIDER=fake` only; no live R2, no client data, no deployment, no Google Drive sync. Existing local Docker volumes/containers were untouched.
- **Built runner image digests (fresh `--no-cache-filter runner` local scan build, removed on cleanup):** `api` `sha256:ef0f0a7194cb1c61f67333498826b0c38a30c2f82ba7df364b49370c177ad5f5`, `web` `sha256:2aecdd47ace3cf577a65679ba31fcb53928cd885c7c638625f25f692f067a411`; `f01-containers` run built ephemeral `api` `sha256:caf387b5ccf21ef57aea8e80a00e097a442c6c873b69377b1bdfda7c24c1ebdc` (`713.1 MiB`) and `web` `sha256:c5a4fb383b88973850238d72d337e3dd1f18ff962faff3b2bb72431ae49533dd` (`283.3 MiB`).
- **Applicable Audit areas:** 01, 04, 06, 08, 09, 11, 12 (reports below); 02/03/05/07/10 covered inside those reports (no new background worker, external dependency, or deployment script).

## 2. Changed Repository Paths (`17` code/test/migration files `+1,459/-112` in `6d89e68`..`4e23272`, plus documentation)

- **Database & Prisma:** `apps/api/prisma/migrations/20261218000000_finding_submission_idempotency/migration.sql`, `apps/api/prisma/schema.prisma`; migration inventories in `apps/api/test/health-readiness.integration.spec.ts` and `scripts/test-db-isolation.test.mjs`.
- **API & OpenAPI client:** `apps/api/src/common/http-exception.filter.ts`, `apps/api/src/findings/{findings.controller,findings.dto,findings.service,findings.spec}.ts`, `apps/api/openapi.json`, `packages/api-client/src/generated/openapi.ts`.
- **Web:** `apps/web/src/components/{create-finding-form,evidence-picker}.tsx`, `apps/web/src/app/findings.spec.tsx`.
- **Integration, BDD & E2E:** `apps/api/test/evidence-link.spec.ts`, `apps/api/bdd/finding-management.steps.ts`, `e2e/finding-management.spec.ts`.
- **Documentation:** this run directory, `.github/docs/audit/README.md`, `.github/docs/project_sheet.md`, `.github/docs/plugin_integration_map.md`, `.github/docs/runbook.md`, `.github/docs/CHANGELOG.md` (`0.6.1`). No ADR subject changed.

## 3. As-Built Behavior, Reload Semantics, and Deviations

- **API & PostgreSQL (`POST /api/v1/projects/:projectId/findings`):**
  - Requires and validates `submissionId` (lowercase RFC UUID) separately from the server-generated `finding.id`.
  - Enforces authentication (`401`), `Origin` and `X-CSRF-Token` (`403`) on every initial and retry attempt via `AuthAndCsrfGuard` and `assertAuthorizedDomainActor`.
  - Computes an immutable SHA-256 hex `submission_fingerprint` over canonical JSON `['qaeh-finding-create-v1', projectId, originSessionId, title, description, severity, steps, expectedResult, actualResult, sortedEvidenceIds]`. Duplicate `evidenceIds` inside one request are still rejected before sorting (`400 evidenceIds arrayUnique`); mutable session attributes and later `evidence_links` are excluded.
  - Inside one PostgreSQL transaction: acquires `pg_advisory_xact_lock(hashtextextended(ownerId:submissionId, 0))`, locks the active project (`404` missing, `409 CONFLICT` archived), checks `(created_by, submission_id)` (returning the original `FindingDetailDto` on matching project + fingerprint with zero new writes, or throwing `FindingSubmissionConflictException` -> `409 FINDING_SUBMISSION_CONFLICT` with zero cross-project data leakage on any mismatch), and on the winning create locks the origin session and sorted Ready evidence `FOR SHARE`, inserts `findings`, `evidence_links`, and `finding_events`, and loads the returned `FindingDetailDto` via `tx.finding.findFirst` so an internal detail-read failure rolls back the entire transaction.
  - Migration `20261218000000_finding_submission_idempotency` adds nullable `submission_id` and `submission_fingerprint` to `findings` (preserving pre-migration rows as `NULL`/`NULL`), `UNIQUE (created_by, submission_id)`, paired nullability and `^[0-9a-f]{64}$` `CHECK` constraints, and extends `enforce_finding_origin_immutability()` so neither column can be updated after insert.
- **Browser (`CreateFindingForm`):**
  - Generates one Web Crypto UUID `submissionId` per logical save attempt once client validation passes.
  - Retains `submissionId` and the submitted field/screenshot snapshot across network failures/timeouts, `5xx` responses, and unreadable `201` bodies; explains the uncertain outcome, focuses `#finding-error-summary`, locks inputs and screenshot checkboxes against silent edits while unconfirmed, guards overlapping submits via synchronous `submittingRef`, and switches the primary button to `Retry saving finding`.
  - Unlocks inputs for correction on confirmed `400` validation rejections; clears `submissionId` on confirmed `201` so an intentional new finding gets a fresh `submissionId` even with identical content; distinguishes `409 FINDING_SUBMISSION_CONFLICT` (with explicit `"Start a new finding submission"` action) from archived-project `409 CONFLICT`.
  - **Reload behavior:** Sensitive drafts and `submissionId` stay strictly in React memory (`0` writes to `localStorage`, `sessionStorage`, cookies, URLs, or `console.*`). Reloading or closing the tab clears unsaved entries and the in-memory `submissionId`; the UI hint instructs the owner to check project Findings after a reload before re-entering.
- **Deviations:** None against the contract. `submission_id` and `submission_fingerprint` are nullable at the table level solely to preserve pre-migration rows without fabricating synthetic IDs or hashes; the paired `CHECK` constraint and required DTO/service validation enforce both values on every new API write.

## 4. Red → Green Evidence

- **Red 1 — Browser dropped-response retry (`pnpm test:e2e:foundation`, `e2e/finding-management.spec.ts` at baseline `f007dec`):** first `POST` forwarded once to the real API (`201 Created`, `firstCreatedFindingId = 96444d68-f724-494d-bda3-59a4fd374ca0`), response aborted before reaching Chromium, owner retried from the same form → created a second finding `7c8103cd-6ddc-449a-856e-8c47c17d5521` (`exit 1`). **Green at `4e23272`:** `6/6` Playwright specs passed (`exit 0`); both POSTs sent the same `submissionId` (distinct from `finding.id`), opened the original finding ID, and left `1` finding, `1` `Created` event, and `2` screenshot links.
- **Red 2 — Server-side detail-read failure (`evidence-link.spec.ts` at baseline `f007dec`):** fault-injected failure in `finding.findFirst` returned `500 INTERNAL_ERROR` after the transaction had already committed `{ findings: 1, links: 2, events: 1 }` (`exit 1`). **Green at `4e23272`:** failed attempt rolled back to `{ findings: 0, links: 0, events: 0 }`, and retry with the same `submissionId` succeeded (`201`, `{ findings: 1, links: 2, events: 1 }`).

## 5. Review Findings and Dispositions

| ID | Area | Type | Severity | State | Summary |
| :---- | :---- | :---- | :---- | :---- | :---- |
| `P106-RV-01` | 08 | Confirmed defect | Minor | `resolved` (`0d9fc40`, retained) | Misleading error message above `50` selected screenshots remains fixed and covered. |
| `P106-RV-02` | 12 | Verification gap | Minor | `accepted limitation` — owner disposition pending | Unchanged from `20261215T140316Z-0d9fc40`: API-level Cucumber harness checks `fieldErrors` + SSR control IDs rather than rendered React state (covered by `findings.spec.tsx` and Playwright). Left for owner disposition. |
| `P106-RV-03` | 11 | Confirmed defect (third-party base image) | Medium | `open` — pending owner decision | Fresh Trivy DB scan (`2026-12-18`) flags two newly surfaced HIGH OS advisories in `nginx:1.31-alpine-slim` (`busybox`, `busybox-binsh`, `ssl_client` `@ 1.37.0-r31` in `/scan/nginx.tar (alpine 3.24.4)`): `CVE-2026-124747` (fixed `1.37.0-r35`, `wget` FTP resume) and `CVE-2026-38754` (fixed `1.37.0-r33`, `ash` `ifsbreakup()` DoS). Upstream Docker Hub `nginx:1.31-alpine-slim@sha256:16e1ee26...` (`1.31.11-alpine-slim`) still ships `busybox@1.37.0-r31`. Neither exception nor owner approval is recorded here. |
| `VG-P106-01` | 08 | Verification gap | — | `open` (owner) | Human keyboard, visual, and screen-reader QA of the finding pages remains `NOT VERIFIED`. |
| `OBS-P106-01` | 12 | Observation | — | `open` | Retained watch item from `20261215T140316Z-0d9fc40` (did not recur across 4 coverage runs in this session). |

`P1-05` disposition (`Pending owner sign-off`, `VG-P105-01`/`VG-P105-02` live R2 `NOT VERIFIED` until `P1-11` / `F03`) and `P1-06` disposition (`Pending owner sign-off`) are preserved unchanged.

## 6. Category Reports

- [01-security.md](./01-security.md) · [04-reliability-dependability.md](./04-reliability-dependability.md) · [06-error-handling.md](./06-error-handling.md) · [08-functional-usability-accessibility.md](./08-functional-usability-accessibility.md) · [09-data-integrity-privacy-lifecycle.md](./09-data-integrity-privacy-lifecycle.md) · [11-build-release-supply-chain.md](./11-build-release-supply-chain.md) · [12-test-assurance.md](./12-test-assurance.md)

## 7. Sanitized Validation Ledger (`4e23272`, local WSL2, `2026-12-18`)

| Command | Exit | Duration | Result |
| :---- | :---- | :---- | :---- |
| `pnpm verify:digests` | `0` | `<1 s` | `PASS` |
| `pnpm verify:workflows` | `0` | `<1 s` | `PASS` |
| `pnpm format:check` | `0` | `<1 s` | `PASS` (`214` files) |
| `pnpm lint` | `0` | `9 s` | `PASS` |
| `pnpm typecheck` | `0` | `12 s` | `PASS` |
| `pnpm openapi:generate && pnpm openapi:check` | `0` | `4 s` | `PASS` (`0` client drift) |
| `pnpm test` | `0` | `83 s` | `PASS` — API `77/77`, web `32/32`, `node:test` `59/59` (`168` total) |
| `pnpm test:coverage` | `0` | `13 s` | `PASS` — `93.35%` lines / `87.59%` branches across `16` service files; `findings.service.ts` `99.28%` lines / `100%` branches |
| `pnpm build` | `0` | `7 s` | `PASS` (`api-client`, `api`, `web` production build) |
| `pnpm test:integration` | `0` | `61 s` | `PASS` — `47/47` in `6` files against PostgreSQL `19.0` (`evidence-link.spec.ts` `15/15`, `health-readiness.integration.spec.ts` `6` migrations) |
| `pnpm test:bdd:foundation` / `auth` / `engagement` / `evidence` | `0` each | `35`/`38`/`37`/`46 s` | `PASS` — `1` / `3` / `3` / `15` scenarios |
| `pnpm test:bdd:findings` | `0` | `38 s` | `PASS` — `9/9` scenarios (`73/73` steps, `--expect-scenarios 9`) |
| `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma` | `0` | `3 s` | `PASS` — only pre-existing `updated_at` default convention |
| `pnpm test:infra` | `0` | `157 s` | `PASS` — digests, `test-db-isolation` `3/3` (`6` migrations), `f01-containers` `1/1` (`25 MP` `VmHWM` `267,668 kB`) |
| `pnpm test:e2e:foundation` | `0` | `54 s` | `PASS` — `6/6` Playwright specs through Nginx with production runner images |
| `pnpm verify:security:secrets` | `0` | `5 s` | `PASS` (Gitleaks history + working tree `0` leaks) |
| `pnpm verify:security:static` | `0` | `6 s` | `PASS` (AST SAST `151` files + Trivy IaC `0` HIGH/CRITICAL) |
| `pnpm verify:security:deps` | `0` | `3 s` | `PASS` (`0` unresolved HIGH/CRITICAL across prod + dev) |
| `pnpm verify:licenses` | `0` | `<1 s` | `PASS` (`653` entries, `6` reviewed exceptions) |
| `pnpm test:gates:blocking` | `0` | `9 s` | `PASS` (`5/5` negative blocking suites) |
| `TRIVY_CACHE_DIR=<fresh> PREBUILT_API_IMAGE=... PREBUILT_WEB_IMAGE=... pnpm verify:security:containers` | `1` | `95 s` | `api`, `web`, `postgres` `PASS`; `nginx` `FAIL` on third-party BusyBox `CVE-2026-124747` & `CVE-2026-38754` (`P106-RV-03`, `open` pending owner decision) |
| Human keyboard/visual/screen-reader QA | — | — | `NOT VERIFIED` (`VG-P106-01`, owner manual check) |
| Live private R2 contract & VPS/TLS/backup checks | — | — | `NOT VERIFIED` (`P1-11`–`P1-12` / `F03`–`F04`) |

## 8. Status Separation

- **Implementation:** complete for `P1-06` finding-creation retry protection; `P1-07`+ excluded.
- **Local verification:** `PASS` across all application, database, BDD, Nginx/Playwright, coverage, secret, static, dependency, and license checks; third-party `nginx` container scan blocked by `P106-RV-03` pending owner exception decision or upstream Alpine rebuild.
- **Exact-commit CI:** observed on the open PR after push (reported in the PR handoff).
- **Owner acceptance:** `Pending owner sign-off`.
- **Production / real-data readiness:** `NOT READY` (`INSUFFICIENT EVIDENCE` until `F03`–`F04` and §8 Audit verdict).
