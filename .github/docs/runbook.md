# QA Evidence Hub — Operational & CI Governance Runbook

- **Status:** Phase 1 Foundation (`F01`–`F02` accepted as of `v0.2.1` / `fbdaa55`), `P1-03` (`AC07` single-owner authentication, PostgreSQL session boundary, CSRF protection, and operator provisioning/reset CLI, accepted at `984ac57`), `P1-04` (`AC01` `@S1` engagement context and `AC07` project-page guard, accepted at `ab0f848`), `P1-05` (`AC02` `@S1` screenshot evidence capture, recovery, quota & discard, `AC07` private retrieval, and `scripts/reconcile-evidence.ts`), `P1-06` (`AC03` `@S1` findings & reusable evidence links, accepted `2026-12-24` at `4709c24`), and `P1-07` (`AC06` `@S1` printable project report, `AC08` `@S1` deliberate Ready evidence deletion, `AC07` `@P1-07` report guard, `Pending owner sign-off`) active on synthetic data; `F03`–`F04` VPS provisioning, TLS, live R2 bucket contract checks, deployment, backup, restore, rollback, and alerting procedures remain **planned for `P1-11`–`P1-12`**.
- **Real-data authorization:** **NOT AUTHORIZED.** Synthetic data only until `P1-11`–`P1-13` (`F03`–`F04` and section 8 Audit verdict) are completed and signed off by `@KontentWave`.
- **Related documents:** [project_sheet.md](./project_sheet.md) · [ADR-001](./adr/001-next-nest-postgres-vps.md) · [ADR-004](./adr/004-private-r2-evidence-storage.md) · [ADR-015](./adr/015-phase1-delivery-profile.md)

---

## 1. Local and CI Verification Commands (`F01`–`F02`)

Prerequisites: Node.js `>=24.0.0` (`v24.21+` LTS), `pnpm@12.21.0` via Corepack (`corepack enable pnpm`), Docker Engine with Compose v2 and Buildx, and Playwright Chromium (`pnpm exec playwright install chromium` locally; `--with-deps` on Ubuntu CI).

| Check | Command | Purpose & Gate Behavior |
| :---- | :---- | :---- |
| Locked install | `pnpm install --frozen-lockfile` | Enforces exact `pnpm-lock.yaml` resolution and `allowBuilds` postinstall policy |
| Digest & workflow pins | `pnpm verify:digests && pnpm verify:workflows` | Rejects unpinned Dockerfile/Compose/scanner images and unpinned or over-privileged GitHub Actions |
| Formatting & lint | `pnpm format:check && pnpm lint` | Enforces `.editorconfig` formatting and ESLint rules (including `apps/web` DB/storage import bans) |
| Strict types & OpenAPI | `pnpm typecheck && pnpm openapi:check` | Verifies strict TypeScript across all workspaces + `e2e/` and zero drift in `packages/api-client` |
| Unit & gate suites | `pnpm test` | Runs API/Web Vitest unit/contract tests plus digest, sync-sheet, format, workflow, coverage, license, and Cucumber-guard tests |
| API service coverage | `pnpm test:coverage` | Runs V8 coverage and enforces `>= 80%` line and `>= 80%` branch coverage on implemented API auth/domain services (`apps/api/src/{auth,clients,projects,sessions,evidence,findings,reports}/**` active through `P1-07`) |
| PostgreSQL integration | `pnpm test:integration` | Provisions disposable PostgreSQL (`scripts/test-db.sh`), runs `prisma migrate deploy`, and executes API DB, `auth-api`, `engagement-context`, `evidence-upload-recovery`, `storage-quota`, `evidence-link`, `report-snapshot`, and `evidence-deletion` integration suites |
| Foundation, Auth, Engagement, Evidence, Findings & Reports BDD | `pnpm test:bdd:foundation && pnpm test:bdd:auth && pnpm test:bdd:engagement && pnpm test:bdd:evidence && pnpm test:bdd:findings && pnpm test:bdd:reports` | Runs Cucumber.js `@foundation`, `@P1-03`, `(@AC01 and @S1) or @P1-04`, `(@AC02 and @S1) or @P1-05`, `(@AC03 and @S1) or @P1-06`, and `(@S1 and (@AC06 or @AC08)) or @P1-07` (`specs/features/{private-access,engagement-context,evidence-upload,finding-management,testing-report,evidence-deletion}.feature`) scenarios against migrated PostgreSQL and fails if `0` scenarios execute (`findings` requires `9`; `reports` requires `6`) |
| `F01` + `P1-03`/`P1-05` container suite | `node --test scripts/f01-containers.test.mjs` | Verifies non-root UID `1000`, internal-only DB/API/Web ports, operator CLI provisioning & reconciliation, anonymous `/` redirect, login/`Ready`/read-only SSR/logout, worst-case `25 MP` upload/RSS + `/_next/image` denial + temp cleanup (rejection, disconnect, restart), test-only HTTPS `Secure` cookie + HTTP downgrade rejection through Nginx, header overwrite/`413` caps, and volume survival |
| Browser Nginx smoke & `S1` journey | `pnpm test:e2e:foundation` | Boots production stack behind Nginx and verifies anonymous `/` -> `/login` redirect, engagement creation/pagination, screenshot capture/paste-fallback/URL-preview/retry/discard, findings creation/retry/navigation, `@S1 @smoke` login -> report -> print journey, `@browser` print layout/failed-image/deletion-dialog/retry/tombstone checks, and post-logout `/api/v1/evidence/:id/content` + `/_next/image` denial in headless Chromium (`11/11` specs); `node scripts/benchmark-report-html.mjs` separately benchmarks `500` findings / `2,000` evidence report HTML latency |
| Security & license gates | `pnpm verify:security:secrets && pnpm verify:security:static && pnpm verify:security:deps && pnpm verify:security:containers && pnpm verify:licenses` | Runs Gitleaks, AST SAST + Trivy IaC config, `pnpm audit`, Trivy OCI image scan, and SPDX license enforcement |
| Blocking fixture proof | `pnpm test:gates:blocking` | Exercises harmless negative fixtures proving every blocking gate exits non-zero on violations |

---

## 2. API Auth and Domain Service Coverage Policy

Enforced by `scripts/check-api-service-coverage.mjs` after `pnpm --filter @qa-evidence-hub/api test:coverage`:

- **Thresholds:** Minimum **`80%` line coverage** and **`80%` branch coverage** (enforced both per eligible file and in aggregate; unexecuted eligible files missing from `coverage-summary.json` fail automatically).
- **Eligible paths:** `apps/api/src/{auth,clients,projects,sessions,evidence,findings,observations,retests,reports}/**/*.ts`.
- **Documented exclusions:**
  - Declarative NestJS wiring, transport contracts, and tests: `*.spec.ts`, `*.dto.ts`, `*.module.ts`, `*.controller.ts`, `*.port.ts`, and barrel `index.ts` files (controllers, DTO allowlists, and storage ports are verified through HTTP/Cucumber/PostgreSQL integration and contract suites rather than line-percentage gaming).
  - Foundation bootstrap/infrastructure plumbing outside auth/domain directories: `src/main.ts`, `src/app.module.ts`, `src/app.setup.ts`, `src/common/**`, `src/config/**`, `src/health/**`, `src/openapi/**`, and `src/prisma/**`.
- **Active enforcement (`P1-03`+):** Beginning in `P1-03` (`apps/api/src/auth/**`), extended in `P1-04` (`apps/api/src/{clients,projects,sessions}/**`), `P1-05` (`apps/api/src/evidence/**`), `P1-06` (`apps/api/src/findings/**`), and `P1-07` (`apps/api/src/reports/**`), `scripts/check-api-service-coverage.mjs` enforces `>= 80%` line and `>= 80%` branch coverage per eligible file and in aggregate (`PASS` in `apps/api/coverage/service-coverage-gate.json` and the GitHub Actions job summary). Critical acceptance scenarios remain mandatory regardless of coverage percentage (`project_sheet.md` §6.0, §7).

---

## 3. License Compliance Policy and Reviewed Exceptions

Machine-enforced on every PR and release by `scripts/check-licenses.mjs` using `scripts/license-policy.json` across the full recursive workspace (`pnpm licenses list -r --json`).

### Allowed Permissive & Public-Domain SPDX Identifiers

Packages whose SPDX license expression resolves under standard SPDX `OR` / `AND` rules to the following identifiers are permitted without individual exception entries:

- `MIT`, `ISC`, `0BSD`, `BSD-2-Clause`, `BSD-3-Clause`, `Apache-2.0`, `BlueOak-1.0.0`, `CC0-1.0`, `PSF-2.0`, `Python-2.0`, `Unlicense`

### Default-Blocked Licenses

All strong or network copyleft licenses (`GPL-*`, `AGPL-*`, `SSPL-*`), source-available/commercial-restriction licenses (`BUSL-*`, `Elastic-2.0`), weak-copyleft licenses (`LGPL-*`, `MPL-*`, `EPL-*`, `EUPL-*`), Creative Commons attribution/non-commercial licenses (`CC-BY-*`, `CC-BY-NC-*`, `CC-BY-SA-*`), `UNLICENSED`, missing licenses, and unknown SPDX strings **block CI by default** unless an explicit, package-scoped, owner-reviewed exception is recorded in both `scripts/license-policy.json` and the table below.

### Reviewed License Exceptions

| Package Pattern | SPDX License | Scope | Reviewed Date | Reviewer | Rationale & Obligations |
| :---- | :---- | :---- | :---- | :---- | :---- |
| `@img/sharp-libvips-*` | `LGPL-3.0-or-later` | Runtime dynamic shared library | `2026-11-20` | `@KontentWave` | Unmodified prebuilt `libvips` `.so` dynamically linked by Next.js / Sharp inside private containers. QA Evidence Hub runs on a private single-owner VPS and never distributes modified `libvips` binaries. |
| `lightningcss*` | `MPL-2.0` | Build & standalone CSS | `2026-11-20` | `@KontentWave` | File-level weak-copyleft CSS compiler bundled unmodified by `next@16.5.3`; no MPL-2.0 source files are modified in this repository. |
| `elkjs` | `EPL-2.0` | Dev/CLI only | `2026-11-20` | `@KontentWave` | Transitive dependency of `prisma@7.10.1` CLI tooling; unmodified weak copyleft pruned from production `runner` images. |
| `caniuse-lite` | `CC-BY-4.0` | Build only | `2026-11-20` | `@KontentWave` | Browser compatibility dataset read during Next.js build; pruned from production runtime. |
| `spdx-exceptions` | `CC-BY-3.0` | Dev/build only | `2026-11-20` | `@KontentWave` | Canonical SPDX identifier list used by package-manifest normalization in dev/build tooling only. |

---

## 4. Dependency and Container Vulnerability Policy

Enforced by `scripts/security-scan.mjs` and `scripts/check-static-security.mjs`:

1. **Secrets (`pnpm verify:security:secrets`):** Gitleaks (`v8.30.1`, `@sha256:`-pinned) scans both full git commit history (`gitleaks git`) and the working tree (`gitleaks dir`). Any detected credential blocks CI; zero `.gitleaksignore` suppressions are active.
2. **Static analysis (`pnpm verify:security:static`):** TypeScript compiler AST security check (`eval`, `new Function`, `child_process.exec`/`execSync`, `$queryRawUnsafe`/`$executeRawUnsafe`, `dangerouslySetInnerHTML`, `rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED=0`) plus Trivy IaC `config` scan (`HIGH,CRITICAL`) across Dockerfiles and Compose manifests.
3. **Workspace npm dependencies (`pnpm verify:security:deps`):** `pnpm audit --json` runs across **both production and dev dependencies** and blocks any unresolved `HIGH` or `CRITICAL` advisory (`scripts/dependency-exceptions.json` currently contains **`0` active exceptions**):
   - **`VG-P101-03` (`picomatch <=4.0.7`, `GHSA-fc5q-39xc-vjpf`) reconciliation (`2026-11-20`):** Officially **withdrawn** in the GitHub Advisory Database (`withdrawn_at: 2026-11-18T15:38:56Z`, `updated_at: 2026-11-19T16:07:41Z`). Confirmed `0` advisories on `picomatch`.
   - **`GHSA-7589-6fvf-x4pw` (`effect <=3.22.0`, High) remediation (`2026-11-20`):** Remediated via `pnpm-workspace.yaml` `overrides.effect: 3.22.5` (`>=3.22.1`), yielding `0` vulnerabilities across all 4 workspace projects.
   - **`GHSA-ghv9-86vm-4v8m`, `GHSA-m6qr-m48x-3xhh`, and `GHSA-w3gc-668g-rf8f` (`cross-spawn >=7.0.0 <7.1.1`, High/Critical) remediation (`2026-12-03`, updated `2026-12-07`):** Remediated via `pnpm-workspace.yaml` `overrides.cross-spawn: 7.1.2` (`>=7.1.1`), yielding `0` unresolved `HIGH`/`CRITICAL` advisories across all 4 workspace projects.
   - **`GHSA-f763-mv98-7rv9` (`mysql2 <=3.24.6`, High) remediation (`2026-12-23`):** Remediated via `pnpm-workspace.yaml` `overrides.mysql2: 3.27.0` (`>=3.25.0`; transitive dev-only dependency of `prisma@7.10.1`), yielding `0` unresolved `HIGH`/`CRITICAL` advisories across all 4 workspace projects.
   - **Future temporary exception rule:** `scripts/security-scan.mjs` rejects any exception in `scripts/dependency-exceptions.json` if the package is in `dependencies` (prod), if an upstream patched version exists, or if `expiresOn` has passed (maximum 30-day review horizon).
4. **Container images (`pnpm verify:security:containers`):**
   - `apps/api` and `apps/web` production `runner` stages (`node:24.24.0-trixie-slim@sha256:dba4ec11...`) apply `apt-get upgrade -y` and strip unused global `/usr/local/lib/node_modules/{npm,corepack}` and `/opt/yarn*` CLI bundles. Trivy scans exported OCI tarballs (without mounting `docker.sock` into the scanner container) across **all four** stack images (`api`, `web`, `nginx`, `postgres`), running **both**:
     - `--scanners vuln,secret --pkg-types library --severity HIGH,CRITICAL --format json` (blocking all unreviewed language/binary vulnerabilities, even if unfixed, and all unreviewed embedded secrets across every image).
     - `--scanners vuln --pkg-types os --severity HIGH,CRITICAL --ignore-unfixed --format json` (blocking all fixable OS package vulnerabilities across every image).
   - **Dependabot baseline alignment (`.github/dependabot.yml`):** Weekly updates run across `npm` (grouped into lockstep `nestjs`, `prisma`, `next-and-react`, `evidence-and-storage`, `vitest-and-testing`, and `lint-and-types` PRs), `github-actions`, `docker` (unified across `directories: ["/apps/api", "/apps/web"]` under `node-base`), and `docker-compose` (`compose-images`), with `version-update:semver-major` ignores on `node` (Dockerfiles), `@types/node`, `typescript`, and `prisma`/`@prisma/*` so Phase 1 stays aligned on Node.js 24 LTS, TypeScript `5.9.x`, and Prisma `7.x` while still receiving minor, patch, and security updates.
   - **Individually reviewed container scan exceptions (`scripts/container-scan-exceptions.json`):**
     - `api` and `web` carry **`0` exceptions** (`0` findings). (Upstream Debian `trixie` unfixed base advisories with `FixedVersion: ""` are tracked via `--ignore-unfixed` on `os` packages and weekly Dependabot `docker` updates.)
     - `nginx` (`nginx:1.31-alpine-slim@sha256:16e1ee26...`, `1.31.11-alpine-slim`, Alpine `3.24.4`, `2026-12-09` Docker Hub build; remediated the earlier `libcrypto3`/`libssl3` OpenSSL `3.5.9-r1` advisories `CVE-2026-107494` and `CVE-2026-124709`, whose exceptions were removed on `2026-12-23`) carries owner-approved, target/package/version/CVE-pinned 30-day entries pending an upstream Docker Hub `nginx:1.31-alpine-slim` rebuild with fixed BusyBox:
       1. `/scan/nginx.tar (alpine 3.24.4)` (`busybox`, `busybox-binsh`, `ssl_client` `@ 1.37.0-r31`, `CVE-2026-140044`, owner-approved 30-day window `2026-12-03` -> `2027-01-02`): upstream `nginx:1.31-alpine-slim` has not yet rebuilt against Alpine `1.37.0-r32`; Phase 1 runs on synthetic data only with no live VPS deployment, and these entries are to be removed as soon as upstream `nginx:1.31-alpine-slim` ships `1.37.0-r32`.
       2. `/scan/nginx.tar (alpine 3.24.4)` (`busybox`, `busybox-binsh`, `ssl_client` `@ 1.37.0-r31`, `CVE-2026-124747`, `CVE-2026-38754`, owner-approved 30-day window `2026-12-18` -> `2027-01-17`, `P106-RV-03`): BusyBox `wget` FTP resume heap overflow (`CVE-2026-124747`, fixed in `1.37.0-r35`) and `ash` `ifsbreakup()` heap overflow DoS (`CVE-2026-38754`, fixed in `1.37.0-r33`). Upstream Docker Hub `nginx:1.31-alpine-slim` (`sha256:16e1ee26...`, `1.31.11-alpine-slim`) still ships `busybox 1.37.0-r31`. Nginx runs static reverse-proxy config without FTP `wget` downloads or untrusted shell input on synthetic data only, and these three entries are to be removed as soon as upstream `nginx:1.31-alpine-slim` ships `busybox >= 1.37.0-r35`.
     - `postgres` (`postgres:19-bookworm@sha256:f8b82644...`) carries **only** target-, package/rule-, and expiry-bounded entries in `scripts/container-scan-exceptions.json` — any new CVE ID, binary/library target, secret path, or role mismatch fails closed:
       1. `usr/local/bin/gosu` (`stdlib@v1.24.6`, 27 individually listed Go stdlib CVE IDs, `expiresOn: 2027-02-19`): upstream `gosu` only executes local `setuid`/`setgid`/`execve` privilege drops at container startup on `internal: true` `data_net` and never invokes Go TLS/HTTP/mail/MIME/XML packages.
       2. `/etc/ssl/private/ssl-cert-snakeoil.key` (`RuleID: private-key`, `expiresOn: 2027-02-19`): stock Debian `ssl-cert` placeholder snakeoil key baked into official `debian:bookworm` / `postgres:19-bookworm` base layers, unused by our internal `data_net` PostgreSQL service.
       3. `/scan/postgres.tar (debian 12.15)` (`libpam-modules`, `libpam-modules-bin`, `libpam-runtime`, `libpam0g` `@ 1.5.2-6+deb12u2`, `CVE-2025-6020`, owner-approved 30-day window `2026-11-27` -> `2026-12-27`): upstream Docker Hub `postgres:19-bookworm` has not yet rebuilt against `linux-pam 1.5.2-6+deb12u3` (`pam_namespace` symlink traversal); PostgreSQL runs unexposed on `internal: true` `data_net` using `gosu` without PAM/`pam_namespace` or interactive user sessions, and these entries are to be removed as soon as upstream `postgres:19-bookworm` ships `1.5.2-6+deb12u3`.
       4. `/scan/postgres.tar (debian 12.15)` (`libzstd1`, `zstd` `@ 1.5.4+dfsg2-5`, `CVE-2026-124851`, owner-approved 30-day window `2026-11-28` -> `2026-12-28`): upstream Docker Hub `postgres:19-bookworm` (`2026-11-24` build) has not yet rebuilt against `1.5.4+dfsg2-5+deb12u1`; PostgreSQL runs unexposed on `internal: true` `data_net` on synthetic data only without decompressing untrusted external `zstd` archives, and these entries are to be removed as soon as upstream `postgres:19-bookworm` ships `1.5.4+dfsg2-5+deb12u1`.
       5. `/scan/postgres.tar (debian 12.15)` (`zlib1g` `@ 1:1.2.13.dfsg-1`, `CVE-2026-85091`, owner-approved 30-day window `2026-11-29` -> `2026-12-29`): upstream Docker Hub `postgres:19-bookworm` (`2026-11-24` build) has not yet rebuilt against `1:1.2.13.dfsg-1+deb12u1`; PostgreSQL runs unexposed on `internal: true` `data_net` on synthetic data only, and this entry is to be removed as soon as upstream `postgres:19-bookworm` ships `1:1.2.13.dfsg-1+deb12u1`.
       6. `/scan/postgres.tar (debian 12.15)` (`bsdutils` `@ 1:2.38.1-5+deb12u3`; `libblkid1`, `libfdisk1`, `libmount1`, `libsmartcols1`, `libuuid1`, `mount`, `util-linux`, `util-linux-extra` `@ 2.38.1-5+deb12u3`, `CVE-2026-53613`, owner-approved 30-day window `2026-12-10` -> `2027-01-09`, `P105-RV-09`): upstream Docker Hub `postgres:19-bookworm` (`2026-11-24` build; tag digest and `debian:bookworm-slim` base unchanged when rechecked on `2026-12-10`) has not yet rebuilt against `util-linux 2.38.1-5+deb12u4` (`mount` time-of-check/time-of-use that needs a local user authorized by an `/etc/fstab` `user`/`users` entry; local-privilege-escalation class); PostgreSQL runs unexposed on `internal: true` `data_net` on synthetic data only, and these nine entries are to be removed as soon as upstream `postgres:19-bookworm` ships `util-linux 2.38.1-5+deb12u4`.
       7. `/scan/postgres.tar (debian 12.15)` (`libc-bin`, `libc-l10n`, `libc6`, `locales` `@ 2.36-9+deb12u14`, `CVE-2026-136270`, owner-approved 30-day window `2026-12-10` -> `2027-01-09`, `P105-RV-09`): upstream Docker Hub `postgres:19-bookworm` has not yet rebuilt against `glibc 2.36-9+deb12u15` (`OUTPUT_CHARSET` not sanitized for `AT_SECURE` programs, published `2026-12-08`; local-privilege-escalation class that needs control of the environment of a setuid program); PostgreSQL runs unexposed on `internal: true` `data_net` on synthetic data only, and these four entries are to be removed as soon as upstream `postgres:19-bookworm` ships `glibc 2.36-9+deb12u15`.
       8. `usr/local/bin/gosu` (`stdlib@v1.24.6`, `CVE-2026-97044`, `CVE-2026-97047`, `CVE-2026-97048`, `CVE-2026-97049`, `CVE-2026-97053`, owner-approved 30-day window `2026-12-16` -> `2027-01-15`, separate entry from item 1): Go stdlib advisories published `2026-12-10` (IDNA hostname conversion, `net/http` `ReverseProxy` trailers, `mime/multipart`/`Content-Disposition` parsing, `net/http` client HTTPS-proxy connection pooling). Upstream `postgres:19-bookworm` still ships `gosu` built with Go `1.24.6`, including the `2026-12-16` rebuild (`sha256:6ce69b5c...`) checked with the pinned Trivy and a fresh database. `gosu` never invokes these code paths (see item 1), and this entry is to be removed as soon as upstream ships `gosu` built with Go `>= 1.26.12`.
       9. `/scan/postgres.tar (debian 12.15)` (`login`, `passwd` `@ 1:4.13+dfsg1-1+deb12u2`, `CVE-2026-150246`, owner-approved 30-day window `2026-12-16` -> `2027-01-15`): `shadow-utils` `--prefix` argument confusion (published `2026-12-15`; local-privilege-escalation class that needs a privileged process to pass an attacker-controlled argument to account-management utilities). Upstream `postgres:19-bookworm` has not yet rebuilt against `shadow 1:4.13.1+dfsg1-0+deb12u1`, including the `2026-12-16` rebuild. The container runs no account-management utilities or AccountsService at runtime, PostgreSQL runs unexposed on `internal: true` `data_net` on synthetic data only, and these two entries are to be removed as soon as upstream `postgres:19-bookworm` ships the fixed `shadow` packages.
     - **Expiry behavior (fail-closed):** `scripts/security-scan.mjs` validates every entry on every scan, so one expired entry turns the gate red for all four roles from the next UTC day. The earliest `postgres` expiries are `2026-12-27` (`libpam*`; red from `2026-12-28`), `2026-12-28` (`libzstd1`/`zstd`) and `2026-12-29` (`zlib1g`), and the earliest `nginx` expiry is `2027-01-02` (`nginx` item 1), all before the `2027-01-09` (`postgres` items 6–7), `2027-01-15` (`postgres` items 8–9), and `2027-01-17` (`nginx` item 2) expiries. Recheck upstream before each date (`docker buildx imagetools inspect postgres:19-bookworm` and `docker buildx imagetools inspect nginx:1.31-alpine-slim`) and remove every entry that a rebuild fixes. Extending any entry needs a new, explicit owner approval; newer items do not imply one.

---

## 5. Solo-Owner Branch Protection and Private GHCR Release Procedure

### Branch & Tag Enforcement (`KontentWave/qa-evidence-hub`)

- **`main` branch protection:** Requires pull requests before merging (`required_approving_review_count: 0` for solo-owner compatibility, `required_conversation_resolution: true`), enforces all rules on administrators (`enforce_admins: true`), blocks force-pushes and branch deletion, and requires strict up-to-date `PASS` on all four `ci.yml` status checks:
  1. `Quality, Types, OpenAPI & Coverage`
  2. `PostgreSQL Integration & Foundation BDD`
  3. `F01 Containers, Nginx & Playwright Smoke`
  4. `Secrets, Static, Dependency, License & Blocking Fixtures`
- **`refs/tags/v*` tag ruleset:** Restricts creation, update, and deletion of `v*` release tags to repository admin (`@KontentWave`) and blocks non-fast-forward tag rewrites.

### Private GHCR Release & SBOM Traceability (`.github/workflows/release.yml`)

1. Triggered automatically on pushes to `main`, pushes of protected `v*` SemVer tags, or `workflow_dispatch` on `main`, serialized per commit via `concurrency.group: release-${{ github.sha }}`.
2. Job `verify-and-test` runs full quality, OpenAPI, unit/coverage, PostgreSQL integration, Foundation BDD, secret, static, dependency, and license gates.
3. Job `build-scan-smoke-publish` runs `scripts/verify-ghcr-privacy.mjs pre-push` **before** building or pushing (requiring authenticated `tags/list` `HTTP 200` and conclusive `401`/`403` OCI error JSON on unauthenticated/anonymous probes). If `sha-<12>` already exists in private GHCR for `${GITHUB_SHA}` (e.g., when tagging `vX.Y.Z` on an already-merged `main` commit), it pulls and re-verifies that exact `@sha256:` artifact without rebuilding or mutating `sha-<12>`, and aliases `:vX.Y.Z` to the identical manifest bytes via OCI v2 `PUT /manifests/<tag>` (`scripts/verify-ghcr-privacy.mjs alias-tag`). Otherwise it builds `api` and `web` **once**, scans all four stack images with Trivy, generates SPDX 2.3 JSON SBOMs with Syft, smoke-tests behind Nginx (`f01-containers.test.mjs` + Playwright), pushes to private GHCR, runs `scripts/verify-ghcr-privacy.mjs post-push` (requiring authenticated `200` + exact digest parity across all tags and conclusive `401`/`403` OCI error JSON on anonymous access — failing closed on `200`, `404`, or `5xx` outages), and retains `release-sboms-and-provenance-<sha>-<run_id>` for 90 days.
4. **Package visibility verification & recreation procedure (as-built `private`):** Both `ghcr.io/kontentwave/qa-evidence-hub-api` and `ghcr.io/kontentwave/qa-evidence-hub-web` are provisioned under `@KontentWave` with `"visibility": "private"` (unlinked from public-repository permission inheritance) and explicit repository-scoped **Manage Actions access → Write** granted to `KontentWave/qa-evidence-hub`. Every `release.yml` run enforces both `pre-push` and `post-push` privacy gates (`scripts/verify-ghcr-privacy.mjs`), rejecting `200` (public leak) as well as `404`/`5xx` (missing manifest or registry outage). If a package ever needs to be recreated from scratch while `KontentWave/qa-evidence-hub` remains a `public` repository (used on GitHub Free for `main` branch protection), do **not** let `GITHUB_TOKEN` create the initial package (which defaults to `public` and cannot be switched back on personal accounts); instead:
   - Seed the initial `private` package from CLI (`gh auth token | docker login ghcr.io -u KontentWave --password-stdin` and `docker push ghcr.io/kontentwave/qa-evidence-hub-{api,web}:bootstrap` without `org.opencontainers.image.source`).
   - In GitHub UI *Package settings → Manage Actions access*, add repository `KontentWave/qa-evidence-hub` with Role **Write** (leaving repository permission inheritance off), then verify via `gh api /user/packages/container/qa-evidence-hub-{api,web} --jq '.visibility'` (`"private"`).

---

## 6. Operator Owner Provisioning and Password Reset (`P1-03`)

QA Evidence Hub enforces **strictly one owner account** in Phase 1 (`owners.singleton_key = true` unique constraint in PostgreSQL) with **zero public self-registration or email recovery**. Account provisioning and password rotation are operator-only actions executed via `scripts/provision-owner.ts` (bundled into the non-root `api` production container at `/app/scripts/provision-owner.ts`).

### Security and Credential Handling Rules

- **Never pass passwords on the command line:** `--password` and `-p` flags are explicitly rejected so credentials never appear in `ps` process listings or shell history.
- **Accepted password channels:** Interactive hidden TTY prompt (echo disabled, double-entry confirmation) or `--password-stdin` (single-line stdin pipe, e.g., from an operator password manager or protected root/owner secret file).
- **Password policy & adaptive KDF:** Minimum `12` characters (maximum `256` characters / `1,024` UTF-8 bytes), non-whitespace, no ASCII control characters, and distinct from `--login`. Hashed using salted OpenSSL/Node `scrypt` (`$scrypt$ln=16,r=8,p=1$<salt>$<hash>`, `N = 65,536`, `16`-byte CSPRNG salt, `64`-byte key, `128 MiB` per-hash `maxmem`). In `apps/api` (forwarded via `services.api.environment` in `compose.yaml` and documented in `.env.example`), `AUTH_PASSWORD_SCRYPT_LN` defaults to `16`, accepts `14`–`16`, and rejects `17` and `18` during startup environment validation; existing CLI-provisioned PHC hashes always verify using their stored `ln,r,p` parameters.
- **Per-IP login admission & in-flight throttling:** Before any database owner lookup or `scrypt` check, `LoginThrottlerService` reserves a per-IP attempt and enforces `failures + inFlight < AUTH_LOGIN_MAX_ATTEMPTS` (default `5`, forwarded via `services.api.environment` in `compose.yaml` and documented in `.env.example`; returning `429` with `Retry-After` when blocked or saturated), settling each reservation exactly once on `success`, `invalid_credentials`, or `error` while preserving concurrent reservations across successes and `AUTH_THROTTLE_MAX_KEYS` bucket evictions.
- **Zero-secret logging:** `scripts/provision-owner.ts` and `apps/api` never write raw passwords, password hashes, session cookies, session digests, CSRF tokens, or `DATABASE_URL` credentials to stdout, stderr, or container logs.

### Initial Single-Owner Provisioning

Inside the running Compose stack (`api` container as non-root `UID 1000`, after `prisma migrate deploy` has applied migrations):

```bash
# Interactive hidden TTY prompt (prompts twice with echo disabled):
docker compose exec api node /app/scripts/provision-owner.ts provision \
  --login owner@example.test \
  --timezone Europe/Bratislava

# Non-interactive stdin pipe (e.g., from secret store / password manager):
secret-tool lookup service qaeh-owner | docker compose exec -T api \
  node /app/scripts/provision-owner.ts provision \
  --login owner@example.test \
  --timezone Europe/Bratislava \
  --password-stdin
```

Against a direct local/test `DATABASE_URL`:

```bash
DATABASE_URL="postgresql://..." node scripts/provision-owner.ts provision \
  --login owner@example.test \
  --timezone Europe/Bratislava
```

- `--timezone` defaults to `Europe/Bratislava` when omitted and must be a valid IANA timezone identifier.
- If an owner row already exists (including under concurrent `provision` invocations), PostgreSQL enforces `owners_singleton_key_key` and the command exits non-zero (`exit 1`) without modifying the existing owner.

### Operator Password Reset and Session Revocation

Rotating the owner password updates `owners.password_hash` and **atomically revokes all active `auth_sessions` rows** (`revoked_at = NOW()`, `revoke_reason = 'password_reset'`) inside one PostgreSQL transaction:

```bash
# Interactive hidden TTY prompt inside the running api container:
docker compose exec api node /app/scripts/provision-owner.ts reset-password \
  --login owner@example.test

# Non-interactive stdin pipe:
secret-tool lookup service qaeh-owner-rotated | docker compose exec -T api \
  node /app/scripts/provision-owner.ts reset-password \
  --login owner@example.test \
  --password-stdin
```

- Optional `--login` verifies that the operator is targeting the expected provisioned owner identifier before rotating credentials; mismatches abort and roll back.
- `AuthService.login` keeps `scrypt` verification outside the database transaction and locks the same singleton `owners` row (`SELECT ... FROM "owners" WHERE "singleton_key" = true FOR UPDATE`) inside its session transaction, verifying the locked `password_hash` still matches the verified hash before revoking prior sessions, evicting oldest sessions above the `20`-session cap, or inserting a new session (returning generic `401` with no cookie if `reset-password` rotated the hash first).
- Immediately after `reset-password` commits, every session authorized by the old password is revoked and unusable (`401` on API routes and `307 -> /login` on Next.js SSR pages), and only the rotated password can establish new sessions.

---

## 7. Evidence Storage Configuration, Reconciliation, and Rollback (`P1-05`)

### API Storage and Quota Runtime Configuration

Configured on `apps/api` only (never forwarded to `apps/web` or `NEXT_PUBLIC_*`):

| Variable | Default | Purpose & Validation Rules |
| :---- | :---- | :---- |
| `EVIDENCE_STORAGE_PROVIDER` | `r2` in `production`; `fake` in `development`/`test` | Selects private Cloudflare R2 Standard (`r2`) or explicit local/CI fake (`fake`). `fake` is rejected on non-loopback `production` origins. |
| `R2_ENDPOINT` | *(required when `r2`)* | Bare `https://` R2 S3 origin (`https://<account-id>.eu.r2.cloudflarestorage.com`) without credentials, path, query, or trailing slash. |
| `R2_BUCKET` | *(required when `r2`)* | Private Cloudflare R2 Standard bucket name (`3..63` lowercase chars; public `r2.dev` / custom-domain access must remain disabled). |
| `R2_REGION` | `auto` | Cloudflare R2 S3 signing region. |
| `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | *(required when `r2`)* | Bucket-scoped **Object Read & Write** S3 API token credentials (never account-admin keys; never echoed in startup errors or logs). |
| `EVIDENCE_TEMP_DIR` | `/tmp/qaeh-evidence-tmp` | Private `0o700` staging directory for incoming `0o600` `upload-<operationId>-<uuid>.part` files; cleaned on success, rejection, disconnect, API startup, and mutating reconciliation. Startup and mutating cleanup scan the directory first, then resolve PostgreSQL leases and in-process uploads, and leave files whose ownership cannot be resolved for a later pass. |
| `EVIDENCE_TEMP_MAX_BYTES` | `67108864` (`64 MiB`) | Total concurrent staged byte ceiling in `EVIDENCE_TEMP_DIR`. |
| `EVIDENCE_MAX_BYTES` | `10485760` (`10 MiB`) | Per-upload file byte ceiling. |
| `EVIDENCE_MAX_PIXELS` | `25000000` (`25 MP`) | Full Sharp streaming pixel-decode ceiling (`limitInputPixels`, `sequentialRead: true`, `failOn: 'error'`, `sharp.cache(false)`). |
| `EVIDENCE_QUOTA_BYTES` | `1073741824` (`1 GiB`) | Owner storage budget covering `Ready` bytes plus active/`DeletionPending`/unresolved `reserved_bytes`. |
| `EVIDENCE_MAX_ACTIVE_UPLOADS_PER_OWNER` | `1` | Concurrent active upload lease cap per owner. |
| `EVIDENCE_LEASE_DURATION_MS` / `EVIDENCE_LEASE_HEARTBEAT_MS` | `60000` / `15000` | PostgreSQL `CURRENT_TIMESTAMP` upload lease (`60s`) and renewal heartbeat (`15s`). |
| `EVIDENCE_DECODER_CONCURRENCY` | `2` | Maximum concurrent Sharp decoders inside `apps/api`. |
| `APP_VERSION` | *(optional; baked by image build, else report shows `unknown`)* | Verified release/commit build label (`^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$`) baked into `apps/api` Docker image via `--build-arg APP_VERSION=...` (CI passes `sha-<12>`, releases pass the Git tag); `compose.yaml` preserves the image-baked value unless explicitly overridden, and `ReportBuilderService` reports `'unknown'` when absent instead of a hardcoded version fallback. |

### Operator Upload Reconciliation (`scripts/reconcile-evidence.ts`)

Unfinished `Pending`, `Failed`, or `DeletionPending` upload operations (for example after an upstream timeout, DB disconnect after `PUT`, crash/restart, or late `PUT` after cancellation) are reconciled through `EvidenceService.reconcileUnresolvedOperations` using `scripts/reconcile-evidence.ts` (bundled into `api` at `/app/scripts/reconcile-evidence.ts`):

```bash
# Dry-run inspection inside the running api container (zero mutations):
docker compose exec -T api node /app/scripts/reconcile-evidence.ts --dry-run --json

# Live reconciliation of all unresolved operations:
docker compose exec -T api node /app/scripts/reconcile-evidence.ts --json

# Reconcile one specific operation UUID:
docker compose exec -T api node /app/scripts/reconcile-evidence.ts \
  --operation-id 11111111-2222-4333-8444-555555555555 --json

# Inspect operations with orphaned DB leases immediately ONLY after confirming API upload writers are drained/restarted:
docker compose exec -T api node /app/scripts/reconcile-evidence.ts \
  --force-settle-orphaned --json
```

#### Read-Only `--dry-run`, Active-Upload Protection, and Generation Fencing

- **Read-only `--dry-run` lifecycle:** `scripts/reconcile-evidence.ts` boots `AppModule.register(env, { runStartupCleanup: false })` so `EvidenceService.onModuleInit` never deletes staged `.part` files or `PreReceipt` rows during CLI startup. With `--dry-run`, reconciliation executes strictly read-only SQL `SELECT` queries and `storage.locate` checks — performing zero database mutations, zero `storage.putOnce` or `storage.delete` calls, and zero filesystem modifications in `EVIDENCE_TEMP_DIR`.
- **Active-upload protection on mutating runs:** On API server startup (`onModuleInit`) and mutating reconciliation (`--dry-run` omitted without `--operation-id`), `TempUploadManager.cleanupOrphanedFiles` lists the staging directory **first** and only then resolves ownership from PostgreSQL through `EvidenceService.findProtectedTempOperationIds` (operations with `lease_expires_at > CURRENT_TIMESTAMP`, active `evidence_staging_leases` rows with `lease_expires_at > CURRENT_TIMESTAMP`, operations completed within the last `30` seconds, `Completed` operations whose retry mark is younger than `60` seconds, and in-process attempts; in-process staged paths are also skipped). Genuinely abandoned files (no operation row, expired lease, or an unparseable name) are removed in the same pass; staged files whose operation is protected stay. If ownership cannot be resolved (for example the lease query fails), nothing is removed and `StagedUploadOwnershipUnresolvedError` is raised: API startup continues with every file left for a later pass, while `reconcile-evidence.ts` exits non-zero as it did before, and `cleanedTempFilesCount` counts removed files only.
- **Cross-process retry staging fence (`20261225000000_evidence_staging_leases`):** Retries of both already-`Completed` and unfinished uploads use `EvidenceService.createRetryStagingFence` before creating any `.part` file in `EVIDENCE_TEMP_DIR`: two short `FOR SHARE` transactions on `evidence_upload_operations` register and verify an `evidence_staging_leases` row around `fsPromises.open(..., 'wx', 0o600)` (never holding DB transactions across multipart streaming). Stale retries on canceled or deleted operations fail (`409 OPERATION_NOT_RETRYABLE`) before any temporary file can be created; active writers renew their staging lease conditionally on heartbeat (never extending a canceled operation's lease and aborting the multipart stream immediately when `canceled_at` is set). `trySettleDeletionPendingOperation` checks active staging leases, in-process active files, and on-disk staging files both before provider cleanup and inside the final `FOR UPDATE` settlement transaction, keeping deletion visibly `DeletionPending` with quota reserved and downloads/new links denied immediately until writers stop and staging cleanup is confirmed. `Completed` retries also continue updating `updated_at > completed_at` while active for cross-process compatibility.
- **Generation-fenced failure and cleanup transactions:** Every failure, reconciliation, and cleanup path (`markPreWriteRetryRejected`, `settleReconciledExistingAttempt`, `recordAttemptOutcomeAndDormantFail`, post-`PUT` finalization catch, `trySettleDeletionPendingOperation`, and `reconcileUnresolvedOperations`) locks `evidence_upload_operations` `FOR UPDATE` first and verifies `current_generation` before mutating shared `evidence_upload_operations` or `evidence` rows. An expired/superseded attempt still records its own `evidence_upload_attempts` outcome (`RejectedNoCommit`, `Uncertain`, or `Committed`) guarded by `AND "state" = 'InFlight'` without clobbering a newer retry's live lease, `Pending` status, or quota reservation, and `settleReconciledExistingAttempt` bounds prior-attempt promotion to earlier generations (`AND "generation" < $generation`) only when a single non-`RejectedNoCommit` attempt remains across the operation. When a retry fails pre-write `storage.locate` before any `PUT` is issued (`PRE_WRITE_LOOKUP_FAILED`), or when a conditional `PUT` receives HTTP `412 Precondition Failed` and the follow-up `locate` throws (`PRECONDITION_412_LOOKUP_FAILED`), returns absent (`PRECONDITION_412_MISSING_HEAD`), or observes conflicting stored metadata (`INTEGRITY_MISMATCH`), the service stops its heartbeat before DB writes, marks only that attempt `RejectedNoCommit`, releases its active lease only when `current_generation` is still current, retains `reserved_bytes` across all five quota-retention checks (`PRECONDITION_412_ALREADY_COMMITTED`, `PRECONDITION_412_LOOKUP_FAILED`, `PRECONDITION_412_MISSING_HEAD`, `RECONCILED_EXISTING_OBJECT`, `INTEGRITY_MISMATCH`), preserves earlier unresolved attempts and newer generations, and returns sanitized `503 STORAGE_UNAVAILABLE` (or `409 STORAGE_INTEGRITY_CONFLICT` on metadata mismatch).

#### Provider Write Outcome Classification (`putOnce`)

`R2EvidenceStorageAdapter.putOnce` issues one conditional `PUT` (`If-None-Match: *`, `x-amz-meta-sha256`) and maps its result to the attempt outcome that decides whether `reserved_bytes` may be released. The mapping keys on `$metadata.httpStatusCode` and, for a rejection, on the S3 error code in the SDK error `name` (a non-XML gateway response surfaces as `name: "Unknown"` with the status only in `$metadata`). Only a documented, definite pre-commit rejection may release the reservation; every other outcome stays undecided:

| Provider result | Adapter error | Attempt outcome | Reservation |
| :---- | :---- | :---- | :---- |
| `2xx` | *(none)* | `Committed` | Converted to `Ready` usage on finalization |
| `412 Precondition Failed` | `StoragePreconditionFailedError` | Current attempt did not write and is recorded `RejectedNoCommit`; follow-up `HEAD` compared with persisted SHA-256/size: match -> `PRECONDITION_412_ALREADY_COMMITTED` (promoting sole earlier non-`RejectedNoCommit` attempt with `generation < attemptGeneration` to `Committed` before finalizing `Ready`); mismatch -> `INTEGRITY_MISMATCH` (`409 STORAGE_INTEGRITY_CONFLICT`, blocked for inspection); follow-up `HEAD` error -> `PRECONDITION_412_LOOKUP_FAILED` (`503`); object absent -> `PRECONDITION_412_MISSING_HEAD` (`503`) | **Retained** until `Ready` or confirmed `Deleted` across all five quota-retention checks |
| A documented, definite pre-commit rejection: an R2 error code from the list below **together with** its documented HTTP status (for example `400 InvalidDigest`, `403 AccessDenied`) | `StorageProviderRejectedError` | `RejectedNoCommit` (`PROVIDER_REJECTED`) | Released only when no other attempt for the operation is `InFlight`, `Uncertain`, or `Committed` and no attempt carries a `412`/reconciled/integrity retention `failure_code` |
| Everything else: **every** `5xx` (`500`, `502`, `503`, `504`, `524`, and any unlisted status), any other `4xx` status or error code (for example `408`, `429`, `ClientDisconnect`, an undocumented code, a documented code with another status, or a non-XML `403` from a gateway), and no HTTP response (socket reset, timeout, abort) | `StorageUncertainWriteError` | `Uncertain` (`UNCERTAIN_WRITE`) | **Retained** at the exact validated byte size; the lease is released so the owner can retry or discard |

The documented definite pre-commit rejections come from Cloudflare's [R2 error-code reference](https://developers.cloudflare.com/r2/api/error-codes/) (read on `2026-12-13`) and are limited to requests R2 refuses while authenticating, authorizing or validating them: `400` `InvalidDigest`, `BadDigest`, `InvalidBucketName`, `InvalidObjectName`, `EntityTooLarge`, `MetadataTooLarge`; `401` `Unauthorized`; `403` `AccessDenied`, `ExpiredRequest`, `SignatureDoesNotMatch`, `NotEntitled`; `404` `NoSuchBucket`; `411` `MissingContentLength`.

A `5xx` only proves that the gateway or the origin stopped answering: the origin may still commit the object later (`504` was recorded as `Uncertain` in `P105-RV-07`; every other `5xx` and any unrecognized outcome follows it under `VG-P105-02`). Recording such a response as a definite rejection would let `discard` mark the evidence `Deleted` and release quota while a late write recreates an untracked private object, so an `Uncertain` attempt follows the settlement rules below. This was exercised on synthetic data only: the real adapter with SDK-shaped errors for `500`, `502`, `503`, `504`, `524` and an unlisted `5xx`, and a PostgreSQL 19 flow over the in-memory S3 transport for `502`, `504` and `524` (attempt `Uncertain` and the exact reservation held before discard, `DeletionPending` and the reservation kept across an empty `HEAD` and normal and forced reconciliation, late write removed by cleanup, never `Ready`, quota released once). Live R2 behavior for these statuses is `NOT VERIFIED` until the private test-bucket contract suite in `P1-11` (`F03`). Cost of the conservative default: an `Uncertain` attempt that never actually committed (for example an R2 error code that is not on the list) keeps its reserved bytes until the object is observed (an identical retry checks `HEAD` first: if the object is present with matching SHA-256 and byte size, the retry marks itself `RejectedNoCommit` and promotes the sole prior `Uncertain` attempt to `Committed` before finalizing `Ready`; if `HEAD` returns absent while a prior `Uncertain` attempt exists, the retry fails closed with `503 STORAGE_WRITE_OUTCOME_UNCERTAIN` rather than issuing a second competing conditional `PUT` that could leave `Ready` evidence undeletable later); `reconcile-evidence.ts` reports unresolved operations under `deferredUncertain`. Add an error code to the list only after the live contract suite shows that R2 refuses it before committing.

#### Evidence Required Before Cleanup and Quota Release

A client/server timeout (`settle_after` expiry), an ambiguous provider response (any `5xx` such as a `504` gateway timeout, or any unrecognized outcome, recorded as `Uncertain`), an API process restart (empty in-memory `localInflightAttempts`), `--force-settle-orphaned`, or an empty `HEAD` (`storage.locate(storageKey) === null` / `404`) **never** proves that an `InFlight` or `Uncertain` provider write will not commit later. Both `discard` (`POST /api/v1/evidence/operations/:operationId/discard`), deliberate `Ready` evidence deletion (`POST /api/v1/evidence/:evidenceId/delete`), and `reconcile-evidence.ts` (including `--force-settle-orphaned`) retain `DeletionPending` (or unresolved `Pending`/`Failed`) and `reserved_bytes` until positive settlement evidence exists:

1. **Zero local in-process execution:** No local stream/attempt for the operation remains in `localInflightAttempts`.
2. **Positive tracked-attempt settlement proof (one of):**
   - **Writer-recorded terminal outcomes:** Zero rows in `evidence_upload_attempts` remain in `InFlight` or `Uncertain` (every tracked attempt recorded `RejectedNoCommit` before commit or `Committed` after its provider round-trip finished).
   - **Single-attempt conditional-create storage proof:** Exactly one non-`RejectedNoCommit` attempt exists for the operation (`1` in `InFlight`/`Uncertain` and `0` in `Committed`) and `storage.locate(storageKey)` observes the object at `evidence/<operationId>`. Because `putOnce` issues a single conditional `PUT` (`If-None-Match: *`) to the operation's unique key, observing that object proves the sole tracked attempt has already committed at storage; `EvidenceService` persists `state = 'Committed'` on that attempt before deleting the object. (If multiple non-`RejectedNoCommit` attempts exist and at least one remains `InFlight` or `Uncertain` after a crash/timeout, `DeletionPending` and `reserved_bytes` stay held so a delayed second `If-None-Match: *` `PUT` cannot recreate the object after deletion.)
3. **Confirmed object removal (`DeletionPending` -> `Deleted`):** `storage.delete(...)` succeeds and a follow-up `storage.locate(...)` returns `null` for both `storageKey` and any distinct `provider_file_id` before erasing sensitive metadata into the minimal `Deleted` tombstone (`id`, `project_id`, `state`, `deleted_at`) and setting `reserved_bytes = 0` once. Existing `evidence_links`, findings, statuses, and history survive intact.

Reconciliation outcomes (sanitized counts and operation UUIDs only — never raw URLs, filenames, or credentials):
- **`finalizedReady`:** Located existing object at `evidence/<operationId>` with matching `x-amz-meta-sha256` and `ContentLength`, finalized `evidence.state = 'Ready'`, and converted `reserved_bytes` into `Ready` usage.
- **`completedDeletions`:** Verified positive tracked-write settlement for a `DeletionPending` operation, confirmed object deletion (`locate === null`), erased metadata into a minimal `Deleted` tombstone, and released `reserved_bytes`.
- **`releasedDormantFailed`:** Confirmed object absence (`locate === null`) when zero tracked attempts remain `InFlight`, `Uncertain`, or `Committed` and zero attempts carry a `412`/reconciled/integrity retention `failure_code`, marking `Failed` and releasing `reserved_bytes`.
- **`integrityConflicts`:** Detected missing or mismatching stored object `sha256`/byte size; blocked `Ready`, retained `Failed` + `reserved_bytes` for explicit operator inspection/discard.
- **`deferredUncertain`:** Retained reservation because an active DB lease is held, a concurrent generation superseded the snapshot, an `InFlight`/`Uncertain` write lacks positive settlement proof, or a `412`/reconciled/integrity retention code requires confirming or discarding the existing object before releasing quota.

#### Safe Handling of Pre-Existing Ambiguous Upload Attempt Rows

Upgrading to `0.7.1`/`0.7.2` prevents new pre-write lookup failures (`PRE_WRITE_LOOKUP_FAILED`) and post-`412` lookup failures (`PRECONDITION_412_LOOKUP_FAILED` / `PRECONDITION_412_MISSING_HEAD`) from stranding `InFlight` or `Uncertain` retry rows, but it **never** bypasses deletion guards or automatically clears pre-existing `InFlight` or `Uncertain` rows in `evidence_upload_attempts` based on elapsed time, an empty `HEAD`/`locate`, or `--force-settle-orphaned`. If an operation on an earlier build already left a stranded `InFlight` attempt (pre-`0.7.1` pre-write lookup error) or a stranded `Uncertain` attempt with `failure_code IN ('PRECONDITION_412_LOOKUP_FAILED', 'PRECONDITION_412_MISSING_HEAD')` (pre-`0.7.2` post-`412` lookup failure) blocking `DeletionPending` settlement:

1. Run read-only `docker compose exec -T api node /app/scripts/reconcile-evidence.ts --dry-run --operation-id <operation-id> --json` and confirm the operation stays under `deferredUncertain`.
2. Inspect `evidence_upload_attempts` (`id`, `generation`, `state`, `failure_code`, `created_at`, `settled_at`), `evidence_upload_operations`, API logs, and private bucket state (`HeadObject` including `x-amz-meta-sha256` and `ContentLength`) for `evidence/<operation-id>`.
3. Verify from positive external evidence (application and storage access logs proving that specific generation either failed before issuing a `PUT` or received HTTP `412 Precondition Failed` without committing a write, plus confirmation that no API process still executes that attempt) whether a write could have committed. Never infer write non-commit from an empty `HEAD` alone and never bulk-clear `InFlight`/`Uncertain` rows.
4. Take a PostgreSQL backup before applying an owner-approved single-row correction targeting that exact attempt UUID (`SET "state" = 'RejectedNoCommit'::"upload_attempt_state", "settled_at" = COALESCE("settled_at", CURRENT_TIMESTAMP)` — with `failure_code = 'PRE_WRITE_LOOKUP_FAILED'` for a stranded `InFlight` pre-write row, or matching `state = 'Uncertain' AND failure_code IN ('PRECONDITION_412_LOOKUP_FAILED', 'PRECONDITION_412_MISSING_HEAD')` for a stranded `412` row), then re-run `docker compose exec -T api node /app/scripts/reconcile-evidence.ts --operation-id <operation-id> --json` to confirm deletion settlement and single quota release.

### Schema Compatibility and Rollback Notes (`20261129000000_evidence_and_upload_operations`)

- Migration `20261129000000_evidence_and_upload_operations` is **strictly additive**: it creates enums (`evidence_kind`, `evidence_state`, `upload_operation_status`, `upload_attempt_state`), tables (`evidence`, `evidence_upload_operations`, `evidence_upload_attempts`), indexes, and `enforce_upload_operation_immutability()` without altering or dropping any `P1-01`–`P1-04` column or constraint on `owners`, `auth_sessions`, `clients`, `projects`, or `test_sessions`.
- **Application rollback before real data:** Reverting `api` and `web` images to the prior `P1-04` digest leaves the additive `evidence*` tables dormant without breaking `P1-03` auth or `P1-04` client/project/session queries, provided no `evidence` rows hold `ON DELETE RESTRICT` references to rows being deleted (and Phase 1 forbids destructive client/project/session deletion). Never run destructive `DROP TABLE` down-migrations on environments holding evidence; full backup/restore and post-restore `DeletionPending` cleanup procedures are delivered and rehearsed in `P1-12` (`F04`).

### Schema Compatibility and Rollback Notes (`20261215000000_findings_and_evidence_links` & `20261218000000_finding_submission_idempotency`)

- Migration `20261215000000_findings_and_evidence_links` creates `findings`, `finding_events`, and `evidence_links` plus their immutability and `FOR SHARE` Ready-check triggers without altering `P1-01`–`P1-05` tables.
- Migration `20261218000000_finding_submission_idempotency` is **additive and backward-compatible with existing rows**: it adds nullable `submission_id UUID` and `submission_fingerprint VARCHAR(64)` to `findings`, `UNIQUE (created_by, submission_id)`, `CHECK ((submission_id IS NULL) = (submission_fingerprint IS NULL))`, `CHECK (submission_fingerprint IS NULL OR submission_fingerprint ~ '^[0-9a-f]{64}$')`, and extends `enforce_finding_origin_immutability()` so neither column can be modified after insert. Pre-migration rows keep `NULL`/`NULL` without rewrite.
- **Application rollback before real data:** Reverting `api` and `web` images from `0.6.1` to `0.6.0` (`ed2ff22`) remains compatible with the `20261218000000` schema because both columns are nullable and paired `NULL` values satisfy all constraints. Never run destructive `DROP COLUMN` or `DROP TABLE` statements on environments holding engagement findings; use pre-release backups and isolated restore (`P1-12` / `F04`).

### Schema Compatibility and Rollback Notes (`20261224000000_ready_evidence_deletion` & `20261225000000_evidence_staging_leases`)

- Migration `20261224000000_ready_evidence_deletion` updates trigger and `CHECK` constraints on `evidence` and `evidence_upload_operations` so a `Completed` upload operation whose evidence is `Ready` can transition once into `DeletionPending` (`canceled_at` set, `current_generation` incremented) and then into `Deleted`, while preserving anti-resurrection invariants and minimal `Deleted` tombstone constraints. No tables or columns are dropped.
- Migration `20261225000000_evidence_staging_leases` is **strictly additive**: it adds `evidence_staging_leases` (`id`, `operation_id` FK `RESTRICT` to `evidence_upload_operations`, `lease_expires_at`, `created_at`, `updated_at`) and its lookup index without altering existing columns or constraints.
- **Application rollback before real data:** Before reverting `api` and `web` images from `0.7.1` to `0.7.0` (`ff9f2bd`) or `0.6.3` (`4709c24`), wait for active uploads/retries to drain and run `scripts/reconcile-evidence.ts --json` so any `DeletionPending` rows settle to `Deleted` and no active `evidence_staging_leases` rows remain. Never run destructive down-migrations on environments holding evidence; use pre-release backups and isolated restore (`P1-12` / `F04`).

---

## 8. Deferred Operational Sections (`P1-11`–`P1-12` — Not Yet Implemented)

The following production runbook sections remain **unimplemented** at the end of `P1-07` and must be delivered and rehearsed before any real client data enters the system:

- **`P1-11` (`F03`):** Ansible VPS provisioning (`infra/ansible/site.yml`), Vault key custody, TLS renewal, host Compose secret-file rotation, and live private Cloudflare R2 bucket configuration & contract verification.
- **`P1-12` (`F04`):** Digest-pinned VPS deployment (`scripts/deploy.sh`, `scripts/smoke.sh`), encrypted off-VPS backups (`scripts/backup.sh`), isolated restore and post-restore deletion cleanup (`scripts/restore.sh`), rehearsed rollback (`scripts/rollback.sh`), resource limits, RTO/RPO targets, and external HTTPS/host alert thresholds.
