# 11 — Build, Release, Configuration, and Supply Chain (`P1-06` Frontend Retry & Post-Save Navigation Guard)

- **Run ID:** `20261223T142804Z-17f3701`
- **Reviewed baseline:** `17f3701`
- **Scope and limits:** local static, build, license, dependency, secret, and fresh-DB container vulnerability gates. Existing dependency versions and container digests are unchanged. `release.yml` GHCR push and SPDX SBOM provenance execute only post-merge.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| `@sha256:` image pins, 40-char workflow SHAs, `.editorconfig` format (`214` files), ESLint, strict TypeScript (`api-client`, `api`, `web`, `tsconfig.e2e.json`), OpenAPI zero drift, `pnpm build` | Local WSL2 | `PASS` | `pnpm verify:digests`, `pnpm verify:workflows`, `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm openapi:check`, `pnpm build` |
| Gitleaks (`0` leaks), AST SAST (`151` files) + Trivy IaC (`0` HIGH/CRITICAL), SPDX licenses (`653` entries, `6` reviewed exceptions), `5/5` negative blocking fixtures | Local WSL2 + Docker | `PASS` | `pnpm verify:security:{secrets,static}`, `pnpm verify:licenses`, `pnpm test:gates:blocking` |
| Fresh `--no-cache-filter runner` builds of `api` (`sha256:82232a5b...`) and `web` (`sha256:d46447b2...`) plus pinned `nginx` and `postgres` against fresh empty `TRIVY_CACHE_DIR` (`Trivy 0.76.2`, `2026-12-23`) | Local Docker (`Trivy 0.76.2`) | `PASS` | `pnpm verify:security:containers` (`0` unreviewed HIGH/CRITICAL findings across all 4 roles; earlier `postgres` exceptions remain valid until `2026-12-27`, `nginx` `P106-RV-03` exceptions until `2027-01-17`) |
| Workspace npm dependency audit (`pnpm verify:security:deps`) | Local runtime (`pnpm audit`) | `FAIL` | Newly surfaced HIGH advisory `GHSA-f763-mv98-7rv9` in transitive dev-only `mysql2@3.24.4` (`patched >=3.25.0`); see `P106-RV-04` |
| Post-merge `release.yml` private GHCR push and SPDX SBOM provenance | GitHub Actions `Release` | `NOT VERIFIED` | Runs only on `refs/heads/main` and `refs/tags/v*` after merge |

## Findings

- **`P106-RV-03` (third-party base image, Medium, `accepted` time-boxed `2026-12-18` → `2027-01-17`, retained):** Owner-approved `nginx`-only BusyBox exceptions (`7c436f4`, `20261218T151351Z-7c436f4`) remain valid today; note earlier `postgres` `libpam*` exceptions expire `2026-12-27` (4 days ahead).
- **`P106-RV-04` (confirmed external dev-dependency advisory, Medium, `open`, `Pending owner decision`):** `pnpm audit` (`2026-12-23`) flags newly published HIGH advisory `GHSA-f763-mv98-7rv9` (`mysql2: SQL injection under the server's NO_BACKSLASH_ESCAPES SQL mode`, vulnerable `<=3.24.6`, patched `>=3.25.0`) on `mysql2@3.24.4`, pulled solely as a transitive `dev: true` dependency of `prisma@7.10.1` (`apps__api>prisma>mysql2` and `apps__api>@prisma/client>prisma>mysql2`). QA Evidence Hub uses PostgreSQL exclusively (`@prisma/adapter-pg` + `pg`) and prunes `prisma` devDependencies from production `runner` images, so the vulnerable MySQL path is unreachable at runtime. Per owner confirmation (`2026-12-23`), dependency versions remain unchanged in this PR. Because `scripts/security-scan.mjs` rejects `scripts/dependency-exceptions.json` entries whenever an upstream patch exists (`>=3.25.0`), `pnpm verify:security:deps` and CI job `Secrets, Static, Dependency, License & Blocking Fixtures` fail until resolved via a targeted `pnpm-workspace.yaml` `overrides.mysql2: "3.25.0"` (plus lockfile refresh) or an upstream Prisma maintenance bump in a separate change.
