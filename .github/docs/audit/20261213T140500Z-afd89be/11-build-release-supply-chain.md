# 11 — Build, Release, Configuration, and Supply Chain (`P1-05` R2 Write-Outcome Classification and Retry-of-a-Completed-Upload Follow-Up)

- **Run ID:** `20261213T140500Z-afd89be`
- **Reviewed baseline:** `afd89bedd9188a3375868601a579abc0bbed6422` (prior baseline `1a37bd4`)
- **Scope and limits:** local static and build gates plus the exact-commit CI result. Release workflow, GHCR push and SBOM retention run only after merge. No advisory data was refreshed by this run; the container scan result is CI's.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| `@sha256:` image digests, 40-character workflow action SHAs, locked `pnpm-lock.yaml`, `.editorconfig` format (`196` files), ESLint, strict TypeScript, OpenAPI zero drift, `pnpm build` | Local WSL2 (pristine worktree, `pnpm install --frozen-lockfile --offline`) | `PASS` | `pnpm verify:digests`, `pnpm verify:workflows`, `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm openapi:check`, `pnpm build` |
| Dependency manifests, lockfile, Dockerfiles, Compose files, workflows, container-scan exceptions, Prisma schema and migrations are unchanged by this change (`git diff 1a37bd4..afd89be --stat`: `5` files, all under `apps/api/src/evidence/`, `apps/api/test/` and `scripts/reconcile-evidence.test.mjs`) | Static | `PASS` | `git diff --stat 1a37bd4 afd89be` |
| The test-only cleanup-barrier preload stays excluded from images and was not touched; the new CLI test needs no new fixture or script | Static | `PASS` | `.dockerignore`, `scripts/reconcile-evidence.test.mjs` |
| All four required `ci.yml` checks on `afd89be`: `Quality, Types, OpenAPI & Coverage`, `PostgreSQL Integration & Foundation BDD`, `F01 Containers, Nginx & Playwright Smoke` (including the container vulnerability scan with the existing owner-approved exceptions) and `Secrets, Static, Dependency, License & Blocking Fixtures` | GitHub Actions `CI` (ubuntu-latest, fresh Docker builds, fresh Trivy database) | `PASS` (all `success`) | run [49118904125](https://github.com/KontentWave/qa-evidence-hub/actions/runs/49118904125), PR #48 |
| Trusted-ref `release.yml` private GHCR push and SPDX SBOM retention | GitHub Actions `Release` | `NOT VERIFIED` | Runs only on `refs/heads/main` and `refs/tags/v*` after merge by `F02` design |

## Findings

- No new build, release or supply-chain finding. Expiry watch carried over unchanged from [20261210T151759Z-92b3746](../20261210T151759Z-92b3746/README.md): the earlier `postgres` exceptions expire `2026-12-27`–`29` (the container gate turns red from `2026-12-28` unless the upstream image is rebuilt or the owner approves new entries); nothing in this change touches them.
- `VG-P105-01` and the live part of `VG-P105-02` (live R2) and the post-merge `release.yml` run remain `NOT VERIFIED` as described in the run index.
