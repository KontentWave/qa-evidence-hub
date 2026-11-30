# 01 — Security (`P1-05`)

- **Run ID:** `20261129T205456Z-ea265e7`
- **Reviewed baseline:** commit `ea265e764bed0dbbe64709ab6754d3ba0289c4be` (`feat/p1-05-screenshot-evidence` atop `origin/main` `ef272d7`, `git status --short` showing only preserved `?? .github/skills/`)

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| `AuthAndCsrfGuard` executes before `readSingleFileMultipartRequest` on `POST /api/v1/evidence`, `/retry`, and `/discard`, rejecting anonymous (`401`) and missing/invalid `Origin` or `X-CSRF-Token` (`403`) with zero staged temp files | Static + PG 19 integration | `PASS` | `apps/api/src/auth/auth.guard.ts`, `apps/api/src/evidence/evidence.controller.ts`, `apps/api/test/evidence-upload-recovery.spec.ts` |
| `GET /api/v1/evidence/:id/content` authorizes owner session on every read, returns `401` JSON with zero image bytes when anonymous or signed out, never redirects to provider URLs, and sets `Cache-Control: private, no-store, no-transform` and `X-Content-Type-Options: nosniff` | Static + PG 19 integration + Cucumber BDD + Nginx Playwright + `f01-containers` | `PASS` | `apps/api/src/evidence/evidence.controller.ts`, `specs/features/private-access.feature` (`@P1-05`), `e2e/screenshot-evidence.spec.ts`, `scripts/f01-containers.test.mjs` |
| Private evidence kept out of `/_next/image` and shared proxy caches (`location ^~ /_next/image { return 404; }` in Nginx + `images: { unoptimized: true, localPatterns: [] }` in Next.js + ordinary `<img>` tags) | Static + `f01-containers` + Nginx Playwright | `PASS` | `infra/nginx/default.conf`, `apps/web/next.config.mjs`, `apps/web/src/components/evidence-list.tsx`, `e2e/screenshot-evidence.spec.ts` |
| URL sanitizer accepts explicit absolute `http://` and `https://` only, strips credentials/query/fragment, supports `origin_only` and `omit`, never fetches submitted URLs, and keeps raw URLs out of DB, error payloads, and logs | Static + Vitest unit + Cucumber BDD + Nginx Playwright | `PASS` | `apps/api/src/evidence/url-sanitizer.ts`, `apps/api/src/evidence/url-sanitizer.spec.ts`, `apps/api/bdd/evidence-upload.steps.ts` |
| Fail-closed `EVIDENCE_STORAGE_PROVIDER` validation: defaults to `r2` in `production`, blocks `fake` on non-loopback `production` origins, never echoes `R2_*` secrets, and keeps R2 SDK/credentials out of `apps/web` and `ci.yml` | Static + Vitest unit + ESLint + `check-workflows` | `PASS` | `apps/api/src/config/env.validation.ts`, `apps/api/src/config/env.validation.spec.ts`, `eslint.config.mjs`, `pnpm verify:workflows` |
| Gitleaks secret scan, AST SAST (`134` files) + Trivy IaC config scan, `pnpm audit` deps, SPDX licenses (`651` entries), and 4-image Trivy OCI scan | Local WSL2 & Docker | `PASS` | `pnpm verify:security:secrets`, `pnpm verify:security:static`, `pnpm verify:security:deps`, `pnpm verify:licenses`, `pnpm verify:security:containers` |

## Findings

- **Confirmed defects:** None open (`P105-RV-01` and `P105-RV-02` resolved prior to commit `ea265e7`).
- **Verification gaps:** `VG-P105-01` (live private R2 bucket credential/public-access denial check in `P1-11`); `VG-P103-01` (live VPS TLS/Vault in `P1-11`); `VG-P103-02` (narrowed to `P1-06`–`P1-07` finding/report routes).
- **Accepted limitations:** `LIM-P105-01` (owner-approved 30-day `postgres` `zlib1g` `CVE-2026-85091` window in `scripts/container-scan-exceptions.json`).
