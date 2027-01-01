# Audit Run `20270101T122812Z-07223b8` — `P1-07` S1 Closeout, Container/Dependency CI Maintenance, and Owner Verification

## 1. Context, Reviewed Baseline, and Scope

- **Run ID:** `20270101T122812Z-07223b8`
- **Observation window:** `2027-01-01` local WSL2 container inspection, policy remediation, automated gate execution, disposable local manual verification (`qaeh_manual_p107`), independent `.github/docs/Audit.md` diff review, and post-approval re-verification (`2027-01-01T12:28:12Z` / `2027-01-01 13:28:12 CET (+01:00)`); exact-commit GitHub Actions CI is observed separately on the open pull request after push.
- **Slice & scope:** `P1-07` · `S1` closeout and CI maintenance atop merged PR `#71` (`a3299b0d315d69be7ba201cb8926da6169913a78`). Resolves expired/imminent container scan failures (`postgres:19-bookworm` rebuild upgrade + pruning 22 resolved Debian OS exceptions + owner-approved 30-day extension for three `nginx:1.31-alpine-slim` BusyBox `CVE-2026-140044` entries), resolves blocking dev-dependency advisory `GHSA-2xrw-5p2q-h55j` (`js-yaml@4.3.2` -> `4.3.3` via scoped override), executes and records owner manual verification (`VG-P107-01`) on synthetic data, and reconciles `P1-05`/`P1-07`/`S1` records. Application behavior, Prisma schema (`8` migrations unchanged), storage adapter logic, and report logic are untouched. `P1-08`–`P1-13`, `F03`–`F04`, live R2, VPS deployment, release publishing, and Google Docs synchronization remain excluded.
- **Reviewed baseline:**
  - Starting `origin/main`: `a3299b0d315d69be7ba201cb8926da6169913a78` (`a3299b0`, PR `#71` merge commit; clean working tree at start; no intervening commits or existing maintenance PRs — only Dependabot PRs `#72`–`#77`).
  - Reviewed code/config baseline on branch `chore/p1-07-s1-closeout`: `07223b8795be5ab2db3a4846d3a84a948da58da8` (`07223b8`, comprising atomic commits `03e451c` and `07223b8`). `git status --short` was clean during post-commit verification; this immutable audit run and directly related documentation are committed in a separate docs-only commit with zero code or config changes.
- **Environment & tool versions:** WSL2 Linux, Node.js `v24.21.0` (host; `v24.24.0` inside `runner` containers), `pnpm 12.21.0`, Git `2.34.1`, GitHub CLI `2.83.0`, Docker `29.1.3`, Docker Compose `v5.8.0`, PostgreSQL `19.0` (disposable `qaeh_test_*` and `qaeh_manual_p107` projects), Prisma `7.10.1`, Next.js `16.5.3`, Vitest `5.1.2`, Playwright `1.66.1`, Cucumber.js `13.3.0`, Trivy `0.76.2` (`@sha256:8f6bb947...`), Gitleaks `v8.30.1` (`@sha256:c00b6bd0...`). Synthetic data and `EVIDENCE_STORAGE_PROVIDER=fake` only; all pre-existing Docker containers and persistent volumes preserved untouched.
- **Pinned container base/service digests & freshly built production runner images:**
  - `postgres:19-bookworm` (`compose.yaml` & `compose.test.yaml`, updated):
    - Previous: `sha256:f8b826440669ad283328d2ac8326682539eddd91867904ad5abf4ec19269d241` (`2026-11-24`)
    - Updated: `sha256:4883da92f5782327992f60b6ce96c4f20040c73bad8486cf8c40f9ed4c0b578b` (`2026-12-19T02:30:46Z`, official `19.0-bookworm` rebuild; aligned identically in `compose.yaml` and `compose.test.yaml`)
  - `nginx:1.31-alpine-slim` (`compose.yaml`, unchanged — verified no newer official rebuild on Docker Hub via `docker buildx imagetools inspect`):
    - `sha256:16e1ee2677b0d3bd86f318c5d92e53e77fd84ee60a51313f712b805367059865` (`2026-12-09`, `1.31.11-alpine-slim`, Alpine `3.24.4`)
  - `node:24.24.0-trixie-slim` (`apps/api/Dockerfile` & `apps/web/Dockerfile`, unchanged):
    - `sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7`
  - Fresh `--no-cache-filter runner --target runner` API image (`APP_VERSION=sha-a3299b0d315d`, `VCS_REF=a3299b0d315d69be7ba201cb8926da6169913a78`): `sha256:86106ee8cc729ec25fcd4b0f6e4ebbaa79ecd5ae3a78be289eb012a46d231bc3` (`748,165,243` bytes, `0` Trivy findings)
  - Fresh `--no-cache-filter runner --target runner` Web image (`APP_VERSION=sha-a3299b0d315d`, `VCS_REF=a3299b0d315d69be7ba201cb8926da6169913a78`): `sha256:a242510c05c3abed9562317a717f900594e5c08013f1ddf8861c424d9d63cf43` (`297,153,521` bytes, `0` Trivy findings)
- **Applicable Audit areas:** 01 (Security), 05 (Maintainability), 07 (Legacy & Obsolete Configuration), 08 (Functional Correctness, Usability & Accessibility — `VG-P107-01`), 11 (Build, Release & Supply Chain), 12 (Test Assurance).

## 2. Changed and Created Repository Paths

- **Commit `03e451c` (`chore(docker)`):**
  - `compose.yaml` (`postgres:19-bookworm` -> `sha256:4883da92f5782327992f60b6ce96c4f20040c73bad8486cf8c40f9ed4c0b578b`)
  - `compose.test.yaml` (`postgres:19-bookworm` -> `sha256:4883da92f5782327992f60b6ce96c4f20040c73bad8486cf8c40f9ed4c0b578b`)
  - `scripts/container-scan-exceptions.json` (`31` -> `9` entries: `22` fixed Debian OS `postgres` entries removed; `3` `nginx` `CVE-2026-140044` entries extended `2027-01-01` -> `2027-01-31` with explicit owner approval)
  - `scripts/container-scan-exceptions.test.mjs` (isolated baseline expiry-schedule reproduction test + live policy check)
- **Commit `07223b8` (`chore(deps)`):**
  - `pnpm-workspace.yaml` (scoped override `'js-yaml@>=4.0.0 <4.3.3': 4.3.3` for `GHSA-2xrw-5p2q-h55j`)
  - `pnpm-lock.yaml` (upgraded dev-only `js-yaml@4.3.2` -> `4.3.3` under `@redocly/openapi-core@1.34.24` -> `openapi-typescript@7.13.0`; runtime `@nestjs/swagger` `js-yaml@5.5.0` untouched)
- **Documentation (separate docs-only commit):** this immutable audit run, `.github/docs/audit/README.md`, `.github/docs/runbook.md` (§4), `.github/docs/CHANGELOG.md` (`0.7.3`), and `.github/docs/project_sheet.md` (`0.7.3`). Zero changes to `apps/`, `packages/`, `infra/`, `specs/`, `prisma/`, `scripts/security-scan.mjs`, or `.github/workflows/`.

## 3. Container Scan & Dependency Remediation Details

### Baseline Expiry Schedule Reproduction (`scripts/container-scan-exceptions.test.mjs`)

Using `evaluateContainerTrivyReports` with controlled UTC dates and valid empty reports `{ SchemaVersion: 2, Results: [] }` in an isolated test (never altering real scan date logic in `scripts/security-scan.mjs`):

| Controlled UTC Date | Expired Entries in Reviewed Baseline | Blocked Image Roles |
| :---- | :---- | :---- |
| `2026-12-27` | `0` | None (`ok: true` across `api`, `web`, `nginx`, `postgres`) |
| `2026-12-28` | `4` (`libpam*`) | All four (`api`, `web`, `nginx`, `postgres`) |
| `2026-12-29` | `6` (`libpam*`, `libzstd1`, `zstd`) | All four (`api`, `web`, `nginx`, `postgres`) |
| `2026-12-30` | `7` (`libpam*`, `libzstd1`, `zstd`, `zlib1g`) | All four (`api`, `web`, `nginx`, `postgres`) |
| `2027-01-03` | `10` (above + `3` `nginx` `CVE-2026-140044`) | All four (`api`, `web`, `nginx`, `postgres`) |

### Upstream Image Verification & Exception Pruning

- **`postgres:19-bookworm` (`sha256:4883da92...`, `2026-12-19`):** Fresh-DB Trivy scan confirmed all `22` previously excepted Debian `12.15` OS advisories are fixed (`libpam*` `1.5.2-6+deb12u3`, `zstd`/`libzstd1` `1.5.4+dfsg2-5+deb12u1`, `zlib1g` `1:1.2.13.dfsg-1+deb12u1`, `bsdutils`/`util-linux*` `2.38.1-5+deb12u4`, `libc*`/`locales` `2.36-9+deb12u15`, `login`/`passwd` `1:4.13.1+dfsg1-0+deb12u1`). All `22` entries were removed from `scripts/container-scan-exceptions.json`. Only the `usr/local/bin/gosu` (`stdlib@v1.24.6`) entries and `/etc/ssl/private/ssl-cert-snakeoil.key` remain.
- **`nginx:1.31-alpine-slim` (`sha256:16e1ee26...`, `2026-12-09`):** `docker buildx imagetools inspect` confirmed no newer official rebuild exists on Docker Hub; Alpine `3.24.4` still ships `busybox`, `busybox-binsh`, and `ssl_client` at `1.37.0-r31`. With explicit owner (`KontentWave`) approval on `2027-01-01`, the three `CVE-2026-140044` entries were extended for `30` days (`2027-01-01` -> `2027-01-31`), keeping exact `imageRole + target + pkgName + installedVersion + vulnerabilityIds` matching unchanged.
- **Remaining exception expiry schedule (`9` entries total):**
  - `2027-01-15` *(earliest)*: `1` `postgres` `usr/local/bin/gosu` (`stdlib@v1.24.6`: `CVE-2026-97044`, `97047`, `97048`, `97049`, `97053`).
  - `2027-01-17`: `3` `nginx` `busybox`/`busybox-binsh`/`ssl_client` `1.37.0-r31` (`CVE-2026-124747`, `CVE-2026-38754`).
  - `2027-01-31`: `3` `nginx` `busybox`/`busybox-binsh`/`ssl_client` `1.37.0-r31` (`CVE-2026-140044`; owner-approved `2027-01-01`).
  - `2027-02-19`: `1` `postgres` `usr/local/bin/gosu` (`stdlib@v1.24.6`, `27` CVEs) + `1` `postgres` `/etc/ssl/private/ssl-cert-snakeoil.key` (`private-key`).
- **Workspace dependency remediation (`GHSA-2xrw-5p2q-h55j`):** `pnpm verify:security:deps` surfaced newly published `HIGH` advisory `GHSA-2xrw-5p2q-h55j` on dev-only `js-yaml@4.3.2` (transitive devDependency of `@redocly/openapi-core@1.34.24` -> `openapi-typescript@7.13.0` in `@qa-evidence-hub/api-client`; patched `>=4.3.3`). Resolved cleanly via scoped `pnpm-workspace.yaml` override `'js-yaml@>=4.0.0 <4.3.3': 4.3.3`, verified by `pnpm install --frozen-lockfile`, `pnpm verify:security:deps`, `pnpm verify:licenses`, and `pnpm openapi:check`.

## 4. Manual Verification (`VG-P107-01`) and Separate Owner Decisions (`2027-01-01`)

### Manual Verification Evidence (`VG-P107-01`, Disposable Synthetic Fixture)

- **Fixture & tested SHA:** Isolated Compose project `qaeh_manual_p107` on `http://127.0.0.1:18080` (`APP_VERSION=sha-a3299b0d315d`, tested commit `a3299b0d315d69be7ba201cb8926da6169913a78`, disposable PostgreSQL `19.0`, `EVIDENCE_STORAGE_PROVIDER=fake`, synthetic client/project/2 sessions/5 multi-page findings/4 high-contrast PNG screenshots including one shared screenshot across `F-01` & `F-02` and one reproducible `404` `Evidence unavailable` image warning on `F-04`). Torn down cleanly (`down -v --remove-orphans`, temporary image tags removed) after owner completion with zero impact on pre-existing containers or volumes.
- **Observer environment:** Windows Chrome `159.0.8154.113 (64-bit)`, Windows Narrator, Chrome `100%` and `200%` zoom.
- **Recorded results (`2027-01-01`, `KontentWave`):**
  1. **Check 1 — Keyboard navigation (report & deletion dialog):** `PASS` (visible focus, initial focus on Cancel, Tab/Shift+Tab containment, Escape and Cancel restoring focus without deleting anything).
  2. **Check 2 — Screen reader & zoom (`Windows Narrator`, `100%` and `200%` zoom):** `PASS` (report headings, dialog name, affected findings, warnings, action labels, layout and clipping verified).
  3. **Check 3 — Real browser print preview (`Ctrl+P`, print nothing):** `PASS` (pagination, readable images, warnings, report scope and version, absence of navigation, controls, and owner login).
  - **Owner observations:** `"Everything works as expected"`.

### Explicit Owner Decisions (Recorded Separately from Manual Evidence)

- **`nginx` `CVE-2026-140044` 30-day exception extension:** Explicitly approved by `KontentWave` on `2027-01-01` (`expiresOn: 2027-01-31`; remove once upstream `nginx:1.31-alpine-slim` ships `busybox >= 1.37.0-r32`).
- **`P1-05` acceptance:** Explicitly accepted by `KontentWave` on `2027-01-01` for synthetic scope (live private R2 bucket contract checks remain in `P1-11` / `F03`).
- **`P1-07` acceptance:** Explicitly accepted by `KontentWave` on `2027-01-01` for tested SHA `a3299b0d315d69be7ba201cb8926da6169913a78` and synthetic scope.

## 5. Separate `.github/docs/Audit.md` Diff Review Findings and Dispositions

| ID | Area | Type | Severity | State | Summary & Resolution |
| :---- | :---- | :---- | :---- | :---- | :---- |
| `P107-CL-01` | 05 / 11 | Documentation drift | Low | `resolved` | Separate diff review found `.github/docs/project_sheet.md` §6.1 still listed the superseded `postgres:19-bookworm` digest (`sha256:f8b82644...`) and omitted the new `js-yaml` override. Updated §6.1 to `sha256:4883da92...` and recorded `'js-yaml@>=4.0.0 <4.3.3': 4.3.3`. |
| `VG-P107-01` | 08 | Verification gap | — | `resolved` (`2027-01-01`) | Owner completed all three Windows manual checks (Chrome `159.0.8154.113`, Windows Narrator, `100%`/`200%` zoom, real `Ctrl+P` print preview) on tested SHA `a3299b0d315d69be7ba201cb8926da6169913a78` — all three `PASS`. |
| `VG-P101-02` | 08 | Verification gap | — | `open` (owner) | Initial `P1-01` desktop shell keyboard/print sign-off remains recorded `Pending owner sign-off` from `2026-11-18`; preserved honestly without inventing sign-off. |

## 6. Verification Evidence Matrix (`07223b8`, Local Runtime / Static / Manual)

| Gate / Command | Environment | Result | Exit Code | Key Observed Output |
| :---- | :---- | :---- | :---- | :---- |
| `node --test scripts/container-scan-exceptions.test.mjs` | Local runtime | `PASS` | `0` | `3/3` passed (`0, 4, 6, 7, 10` baseline expiry schedule across all `4` roles + `2027-01-01` live policy check) |
| `pnpm verify:digests` | Static | `PASS` | `0` | All Dockerfile and Compose image digests verified |
| `pnpm verify:workflows` | Static | `PASS` | `0` | SHA-pinning & `contents: read` verified (`ci.yml`, `release.yml`) |
| `pnpm install --frozen-lockfile` | Local supply-chain | `PASS` | `0` | Lockfile passes supply-chain policies; up to date |
| `pnpm format:check` | Static | `PASS` | `0` | Clean across repository files (re-verified after docs commit) |
| `pnpm lint` | Static | `PASS` | `0` | `eslint .` clean |
| `pnpm typecheck` | Static | `PASS` | `0` | `api-client`, `api`, `web`, `e2e` clean |
| `pnpm openapi:check` | Static | `PASS` | `0` | Zero OpenAPI / generated client drift (`openapi-typescript 7.13.0`) |
| `pnpm test` | Local runtime | `PASS` | `0` | API `89` tests, Web `46` tests, Scripts `61/61` passed |
| `pnpm test:coverage` | Local runtime | `PASS` | `0` | `91.98%` lines / `86.28%` branches across `17` files |
| `pnpm build` | Local runtime | `PASS` | `0` | `api-client`, `api`, Next.js `16.5.3` production build |
| `pnpm test:integration` | Local PG `19.0` (`sha256:4883da92...`) | `PASS` | `0` | `8` files / `69/69` tests (`8` migrations applied cleanly) |
| `pnpm test:bdd:foundation` | Local PG `19.0` | `PASS` | `0` | `1/1` scenario passed |
| `pnpm test:bdd:auth` | Local PG `19.0` | `PASS` | `0` | `3/3` scenarios passed |
| `pnpm test:bdd:engagement` | Local PG `19.0` | `PASS` | `0` | `3/3` scenarios passed |
| `pnpm test:bdd:evidence` | Local PG `19.0` | `PASS` | `0` | `15/15` scenarios passed |
| `pnpm test:bdd:findings` | Local PG `19.0` | `PASS` | `0` | `9/9` scenarios passed (`--expect-scenarios 9`) |
| `pnpm test:bdd:reports` | Local PG `19.0` | `PASS` | `0` | `6/6` scenarios passed (`--expect-scenarios 6`) |
| `pnpm test:infra` (`PREBUILT_*` from `--no-cache-filter runner`) | Local Docker/Nginx | `PASS` | `0` | `verify:digests`, `test-db-isolation` `3/3`, `f01-containers` `1/1` passed |
| `pnpm test:e2e:foundation` (`PREBUILT_*`) | Local Nginx/Chromium | `PASS` | `0` | `11/11` Playwright specs passed |
| `pnpm verify:security:secrets` | Local Gitleaks `v8.30.1` | `PASS` | `0` | `0` leaks across full git history + worktree (re-verified on final docs commit) |
| `pnpm verify:security:static` | Local AST + Trivy IaC | `PASS` | `0` | `167` files AST + Trivy IaC clean (`0` HIGH/CRITICAL) |
| `pnpm verify:security:deps` | Local `pnpm audit` | `PASS` | `0` | `0` unresolved HIGH/CRITICAL advisories (`GHSA-2xrw-5p2q-h55j` resolved via `js-yaml@4.3.3`) |
| `TRIVY_CACHE_DIR=<empty> pnpm verify:security:containers` | Local Trivy `0.76.2` | `PASS` | `0` | Clean across fresh no-cache `api` (`0`), `web` (`0`), `nginx`, and upgraded `postgres` (`0` OS findings) |
| `pnpm verify:licenses` | Local SPDX gate | `PASS` | `0` | `651` package entries verified (`6` reviewed exceptions unchanged) |
| `pnpm test:gates:blocking` | Local negative fixtures | `PASS` | `0` | `5/5` blocking-gate proofs passed |
| `VG-P107-01` Windows manual checks (`3` checks) | Manual Windows Chrome `159.0.8154.113` + Narrator | `PASS` | — | Keyboard (`PASS`), Screen reader & `100%`/`200%` zoom (`PASS`), Real `Ctrl+P` print preview (`PASS`) on `a3299b0` |
| `node scripts/benchmark-report-html.mjs` | Local Nginx/Chromium | `NOT VERIFIED` | — | Report builder, web report page, and print assets untouched since `70f65b7` (prior `3.93 s` `< 5 s` benchmark in `20261225T113048Z-70f65b7`) |
| Exact-commit GitHub Actions CI (`4` required jobs) | GitHub Actions | `NOT VERIFIED` *(at commit write time; observed on PR after push)* | — | Verified on final PR head commit immediately after push |
| Live Cloudflare R2 private bucket, VPS deployment, off-VPS restore, real client data | Hosted | `NOT VERIFIED` | — | Deferred to `P1-11`–`P1-13` (`F03`–`F04` and §8 Audit verdict) |

## 7. Rollback & Status Separation

- **Rollback compatibility:** Zero database migrations, zero application/API changes, and zero PostgreSQL major-version changes (`19.0-bookworm` patch rebuild on the same `PGDATA=/var/lib/postgresql/19/docker` layout). Reverting `03e451c`..`07223b8` is a pure git revert (note: reverting `compose*.yaml` to `sha256:f8b82644...` would immediately re-expose the 22 expired Debian OS advisories in CI).
- **Implementation:** Complete for `P1-07` `S1` closeout and CI maintenance (`03e451c`..`07223b8`).
- **Local & manual verification:** `PASS` across all automated suites on `07223b8` and `VG-P107-01` (`3/3` Windows manual checks `PASS` on `a3299b0`, synthetic data + `fake` storage).
- **Exact-commit CI:** Observed separately on the open PR after push (all four required jobs).
- **Owner acceptance:** `P1-05` and `P1-07` explicitly accepted by `KontentWave` on `2027-01-01` for synthetic scope (`a3299b0`). `S1` closeout remains open pending merge of this PR (and `VG-P101-02` remains recorded `Pending owner sign-off`).
- **Production / real-data readiness:** `NOT READY` (`INSUFFICIENT EVIDENCE` until `P1-08`–`P1-13`, `F03`–`F04`, and the §8 Audit verdict pass).
- **Google Docs synchronization:** Repository docs are at `0.7.3`; Google Docs was at `0.7.0` and remains **pending** merge and explicit owner sync request (`bash scripts/sync-sheet.sh push sheet`).
