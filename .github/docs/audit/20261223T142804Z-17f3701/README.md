# Audit Run `20261223T142804Z-17f3701` — `P1-06` Follow-Up: Prevent Duplicate Findings After HTTP 408/429 and During Navigation

## 1. Context and Reviewed Baseline

- **Run ID:** `20261223T142804Z-17f3701`
- **Observation window:** `2026-12-23T13:18Z` – `2026-12-23T14:28Z` (`2026-12-23T14:18+01:00` – `2026-12-23T15:28+01:00` local CET); exact-commit CI is observed separately on the open pull request after push.
- **Slice:** `P1-06` frontend follow-up (`AC03` `@S1`) — close the two remaining browser duplicate-finding paths (HTTP `408`/`429` or unexpected fallback retry clearing the unresolved submission, and post-`201` form re-enabling during detail-page navigation). Existing API, database, migrations, storage, and dependency versions are unchanged. `P1-07`–`P1-13` and milestone `S1` completion remain out of scope.
- **Reviewed baseline:** `17f3701f45679b3e323dd24f544f9130570ed000` (`17f3701`) on branch `fix/p1-06-frontend-retry-navigation`, branched from `origin/main` `c9ca221f5271983e4f0415b6e82b14cddea88b88` (`c9ca221`, merge commit of PR `#59` on `2026-12-18`). `git status --short` was clean during all post-fix verification runs; documentation in this run is committed separately with zero code change.
- **Environment:** WSL2 Linux, Node `v24.21.0` (host; `v24.24.0` in `runner` containers via `node:24.24.0-trixie-slim@sha256:dba4ec11...`), `pnpm 12.21.0`, Docker `29.1.3`, Docker Compose `v5.8.0`, PostgreSQL `19.0` (`postgres:19-bookworm@sha256:f8b82644...`, disposable `qaeh_test_*` projects via `scripts/test-db.sh`), Cucumber.js `13.3.0`, Playwright `1.66.0`, Vitest `5.1.2`, Prisma `7.10.1`, Trivy `0.76.2`, Gitleaks `v8.30.1`. Synthetic fixtures and `EVIDENCE_STORAGE_PROVIDER=fake` only; no live R2, no client data, no deployment, no Google Drive sync.
- **Built runner image digests (fresh `--no-cache-filter runner` scan build & `f01-containers` run):** `api` `sha256:82232a5b49c89b0855390df5dcc373ddbb0dde18f376833da1327ec6f2b19ba6` (`713.1 MiB`), `web` `sha256:d46447b27afbf747e28099f29a5a50541a2cf5786b6c6647b28bf93dd5814505` (`283.3 MiB`); `25 MP` API RSS `VmHWM` `276,124 kB`.
- **Applicable Audit areas:** 01, 04, 06, 08, 09, 11, 12 (reports below); 02/03/05/07/10 covered inside those reports (no API, schema, worker, storage, or deployment change).

## 2. Changed Repository Paths (`3` code/test files `+1,077/-108` in `17f3701`, plus documentation)

- **Web component & unit/RTL tests:** `apps/web/src/components/create-finding-form.tsx`, `apps/web/src/app/findings.spec.tsx`.
- **Nginx Playwright E2E:** `e2e/finding-management.spec.ts`.
- **Documentation:** this run directory, `.github/docs/audit/README.md`, `.github/docs/project_sheet.md`, `.github/docs/plugin_integration_map.md`, `.github/docs/CHANGELOG.md` (`0.6.2`). No API, migration, OpenAPI, storage, workflow, Dockerfile, Compose, ADR, runbook, or dependency-manifest change.

## 3. As-Built Behavior and Deviations

- **Unresolved save retention (`CreateFindingForm`):**
  - Retains the original in-memory `submissionId` and exact submitted payload (`originSessionId`, trimmed text fields, `severity`, `evidenceIds`) across HTTP `408`, HTTP `429`, HTTP `5xx`, network/connection failures after dispatch, unreadable `201` bodies, `403` CSRF refreshes, `401` redirects, and unexpected non-validation fallback responses (including unstructured `400` responses during a retry).
  - Never silently starts a new submission ID for an uncertain save, never writes drafts or `submissionId` to browser storage or console logs, and never triggers automatic retry loops.
  - Preserves confirmed `400` field-validation unlocking (when structured API `fieldErrors` are returned, or on an initial non-unresolved `400`), archived-project `409` handling, and distinct `409 FINDING_SUBMISSION_CONFLICT` recovery with explicit `"Start a new finding submission"` reset.
- **Post-`201` navigation guard (`CreateFindingForm`):**
  - On a valid `201` response with a non-empty `id`, encodes each path segment via `encodeURIComponent`, synchronously sets `confirmedFindingPathRef.current`, commits the locked form state and `#finding-saved-summary` status banner via `flushSync`, and focuses `#finding-saved-summary` before calling `navigateBrowser`.
  - Both `handleSubmit` and all form controls (`inputsLocked` / `isFormLockedSync`) remain locked for the remaining lifetime of that form instance even after `finally` clears `submitting`.
  - Navigation failures are isolated inside a dedicated `try/catch` around `navigateBrowser` so a navigation error never enters the POST failure catch path or unlocks retries; `#finding-saved-summary` (`role="status"`, `tabIndex={-1}`) displays a keyboard-accessible `<a href={confirmedFindingPath}>Open saved finding</a>` link that performs a normal `GET` navigation without repeating `POST`.
  - Mounting a fresh `CreateFindingForm` generates a distinct UUID `submissionId` so deliberate identical findings still save separately.
- **Deviations:** None against the contract. `flushSync` from `react-dom` is used inside the async `201` branch (outside render) so disabled controls and focused `#finding-saved-summary` commit to the DOM synchronously before `window.location.assign` starts the detail-page `GET`.

## 4. Red → Green Evidence

- **Red (`c9ca221` + new/updated tests in `apps/web/src/app/findings.spec.tsx`):** `pnpm --filter @qa-evidence-hub/web exec vitest run src/app/findings.spec.tsx` exited `1` (`4 failed | 12 passed` of `16`):
  - HTTP `408` retry test failed: fell into the generic fallback (`"Unable to save the finding. Check your input and try again."`), clearing `unresolvedSubmission` and unlocking the form so the next submit would issue a second submission ID (`A, A, B`).
  - HTTP `429` retry test failed identically: fell into the generic fallback and cleared `unresolvedSubmission`.
  - Unexpected retry fallback (`422`) test failed: unlocked the title input (`disabled === false`) and cleared `unresolvedSubmission`.
  - Post-`201` navigation guard test failed: `finally` unlocked the title input (`disabled === false`), checkbox, and submit button immediately after `201`, and a synchronous submit inside `onNavigate` triggered an unguarded second `POST`.
- **Green (`17f3701`):**
  - `pnpm --filter @qa-evidence-hub/web exec vitest run src/app/findings.spec.tsx`: `16/16` passed (`exit 0`, zero React warnings).
  - `pnpm --filter @qa-evidence-hub/web test`: `37/37` passed across `7` files (`exit 0`).
  - `pnpm test:e2e:foundation`: `9/9` Playwright specs passed through Nginx (`exit 0`), including the preserved lost-response test, separate `408` and `429` three-request replay tests (`A, A, A`, identical payload & screenshot IDs, `1` finding / `1` `Created` event / `2` screenshot links), and the deterministic delayed detail-page `GET` navigation-guard test with zero sleeps.

## 5. Review Findings and Dispositions

| ID | Area | Type | Severity | State | Summary |
| :---- | :---- | :---- | :---- | :---- | :---- |
| `P106-RV-01` | 08 | Confirmed defect | Minor | `resolved` (`0d9fc40`, retained) | `>50`-screenshot selection limit messaging remains fixed and covered. |
| `P106-RV-02` | 12 | Verification gap | Minor | `accepted limitation` — owner disposition pending | Retained unchanged from `20261215T140316Z-0d9fc40`: API-level Cucumber harness checks `fieldErrors` + SSR control IDs rather than rendered React state (covered by `findings.spec.tsx` and Playwright). |
| `P106-RV-03` | 11 | Confirmed defect (third-party base image) | Medium | `accepted` (time-boxed `2026-12-18` → `2027-01-17`, retained) | Owner-approved `nginx`-only BusyBox exceptions (`7c436f4`, `20261218T151351Z-7c436f4`) remain valid today (`2026-12-23`); fresh no-cache 4-image container scan passed. |
| `P106-RV-04` | 11 | Confirmed defect (external dev dependency advisory) | Medium | `open` — pending owner decision | Newly published HIGH advisory `GHSA-f763-mv98-7rv9` against transitive dev-only `mysql2@3.24.4` (`apps__api>prisma>mysql2` and `apps__api>@prisma/client>prisma>mysql2`, patched `>=3.25.0`, SQL injection under MySQL `NO_BACKSLASH_ESCAPES`). Unreachable in QA Evidence Hub (PostgreSQL-only via `@prisma/adapter-pg` + `pg`; `prisma` is in `devDependencies` and pruned from production `runner` images). Dependency versions kept unchanged per owner confirmation (`2026-12-23`); `scripts/security-scan.mjs` rejects `dependency-exceptions.json` entries whenever an upstream patch exists, so `pnpm verify:security:deps` and CI job `Secrets, Static, Dependency, License & Blocking Fixtures` fail until resolved via `overrides.mysql2` or upstream Prisma update in a separate change. |
| `VG-P106-01` | 08 | Verification gap | — | `open` (owner) | Human keyboard, visual, and screen-reader QA of the finding pages (including `408`/`429` retry and post-`201` saved-finding fallback states) remains `NOT VERIFIED`. |
| `OBS-P106-01` | 12 | Observation | — | `open` | Retained watch item from `20261215T140316Z-0d9fc40` (did not recur in this run). |

`P1-05` disposition (`Pending owner sign-off`, `VG-P105-01`/`VG-P105-02` live R2 `NOT VERIFIED` until `P1-11` / `F03`) and `P1-06` disposition (`Pending owner sign-off`) are preserved unchanged.

## 6. Category Reports

- [01-security.md](./01-security.md) · [04-reliability-dependability.md](./04-reliability-dependability.md) · [06-error-handling.md](./06-error-handling.md) · [08-functional-usability-accessibility.md](./08-functional-usability-accessibility.md) · [09-data-integrity-privacy-lifecycle.md](./09-data-integrity-privacy-lifecycle.md) · [11-build-release-supply-chain.md](./11-build-release-supply-chain.md) · [12-test-assurance.md](./12-test-assurance.md)

## 7. Sanitized Validation Ledger (`17f3701`, local WSL2, `2026-12-23`)

| Command | Environment | Exit | Result |
| :---- | :---- | :---- | :---- |
| `pnpm verify:digests` | Local static | `0` | `PASS` |
| `pnpm verify:workflows` | Local static | `0` | `PASS` (`ci.yml`, `release.yml`) |
| `pnpm format:check` | Local static | `0` | `PASS` (`214` files) |
| `pnpm lint` | Local static | `0` | `PASS` |
| `pnpm typecheck` | Local static | `0` | `PASS` (`api-client`, `api`, `web`, `tsconfig.e2e.json`) |
| `pnpm openapi:check` | Local static | `0` | `PASS` (`0` client drift) |
| `pnpm --filter @qa-evidence-hub/web exec vitest run src/app/findings.spec.tsx` | Local runtime (`Vitest 5.1.2`) | `0` | `PASS` (`16/16`; Red before fix: `4 failed | 12 passed`, exit `1`) |
| `pnpm test` | Local runtime | `0` | `PASS` — API `77/77`, web `37/37`, `node:test` `59/59` (`173/173` total) |
| `pnpm test:coverage` | Local runtime (`V8`) | `0` | `PASS` — `93.35%` lines / `87.59%` branches across `16` service files (`findings.service.ts` `99.28%` / `100%`) |
| `pnpm build` | Local runtime | `0` | `PASS` (`api-client`, `api`, `web` standalone) |
| `pnpm test:bdd:findings` | Local runtime (PG `19.0`, fake storage) | `0` | `PASS` — `9/9` scenarios (`73/73` steps, `--expect-scenarios 9`) |
| `pnpm test:integration` | Local runtime (PG `19.0`, fake storage) | `0` | `PASS` — `47/47` across `6` files |
| `node --test scripts/test-db-isolation.test.mjs` | Local runtime (Docker PG `19.0`) | `0` | `PASS` (`3/3`) |
| `node --test scripts/f01-containers.test.mjs` | Local runtime (Docker Compose + Nginx) | `0` | `PASS` (`1/1`, `api` `713.1 MiB`, `web` `283.3 MiB`, `25 MP` `VmHWM` `276,124 kB`) |
| `pnpm test:e2e:foundation` | Local runtime (Docker Compose + Nginx + Chromium `1.66.0`) | `0` | `PASS` — `9/9` Playwright specs |
| `pnpm verify:security:secrets` | Local Docker (`Gitleaks v8.30.1`) | `0` | `PASS` (`0` leaks across git history + working tree) |
| `pnpm verify:security:static` | Local static + Docker (`Trivy 0.76.2`) | `0` | `PASS` (AST SAST `151` files + Trivy IaC `0` HIGH/CRITICAL) |
| `pnpm verify:security:deps` | Local runtime (`pnpm audit`) | `1` | `FAIL` — external HIGH advisory `GHSA-f763-mv98-7rv9` in dev-only `mysql2@3.24.4` (`P106-RV-04`, `open`) |
| `pnpm verify:licenses` | Local static | `0` | `PASS` (`653` entries, `6` reviewed exceptions) |
| `pnpm test:gates:blocking` | Local runtime + Docker | `0` | `PASS` (`5/5` negative blocking suites) |
| `TRIVY_CACHE_DIR=<fresh> PREBUILT_API_IMAGE=... PREBUILT_WEB_IMAGE=... pnpm verify:security:containers` | Local Docker (`--no-cache-filter runner`, `Trivy 0.76.2`) | `0` | `PASS` across `api`, `web`, `nginx`, `postgres` (`0` unreviewed HIGH/CRITICAL findings) |
| Non-finding BDD suites (`foundation`, `auth`, `engagement`, `evidence`) | Local runtime | — | `NOT VERIFIED` locally (unchanged API/auth/engagement/evidence code; verified in exact-commit CI job `PostgreSQL Integration & Foundation BDD`) |
| Post-merge `release.yml` GHCR push & SBOM provenance | GitHub Actions `Release` | — | `NOT VERIFIED` (executes only after merge to `main` or `v*` tag) |
| Human keyboard, visual, and screen-reader QA | Manual | — | `NOT VERIFIED` (`VG-P106-01`, open for owner sign-off) |
| Live private R2 contract & VPS/TLS/backup checks | Production / sandbox | — | `NOT VERIFIED` (`P1-11`–`P1-12` / `F03`–`F04`) |

## 8. Status Separation

- **Implementation:** complete for the `P1-06` frontend retry (`408`/`429`/fallback) and post-`201` navigation-guard follow-up; `P1-07`+ excluded.
- **Local verification:** `PASS` across all application, unit/RTL (`173/173`), coverage (`93.35%`/`87.59%`), PostgreSQL integration (`47/47`), findings BDD (`9/9`), F01 containers (`1/1`), Nginx/Playwright E2E (`9/9`), secret, static, license, blocking-fixture, and fresh no-cache 4-image container checks; `pnpm verify:security:deps` `FAIL` solely on external dev-only `mysql2@3.24.4` advisory `GHSA-f763-mv98-7rv9` (`P106-RV-04`, `open` per owner decision to keep dependency versions unchanged in this PR).
- **Exact-commit CI:** observed separately on the open PR after push and reported in the PR handoff.
- **Owner acceptance:** `Pending owner sign-off`.
- **Production / real-data readiness:** `NOT READY` (`INSUFFICIENT EVIDENCE` until `F03`–`F04` and §8 Audit verdict).
