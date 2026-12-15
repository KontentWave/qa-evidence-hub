# 01 — Security (`P1-06` Findings and Reusable Same-Project Evidence Links)

- **Run ID:** `20261215T140316Z-0d9fc40`
- **Reviewed baseline:** `0d9fc40` (branch `feat/p1-06-findings-evidence-links` atop `main` `282b6cb`)
- **Scope and limits:** the four new `findings` routes, the web pages that read them, the JSON body-limit change and the evidence-content access path reused by finding pages. Single-owner model; no production deployment is observed.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| The global default-deny `AuthAndCsrfGuard` covers every new route (no `@Public`): anonymous `GET` list/detail return `401 {UNAUTHORIZED}` without data; mutations without a token, with a forged token, with a disallowed `Origin` or with no `Origin` return `403` and write nothing | PostgreSQL 19 integration + BDD `@P1-06` | `PASS` | `apps/api/test/evidence-link.spec.ts` (`rejects mismatched route IDs ...`), `apps/api/bdd/finding-management.steps.ts` |
| Server derives `status`, `createdBy`, timestamps and the origin snapshot; client-supplied `status`/`createdBy` are rejected as undeclared fields (`forbidNonWhitelisted`) | Integration | `PASS` | `evidence-link.spec.ts` (`rejects invalid ... DTOs`) |
| Project scoping: a finding requested under another project, or links posted under another project, return `404`; evidence and sessions are re-checked inside the transaction (`project_id`, `created_by`, `Ready`) and by composite foreign keys | Integration + DB constraints | `PASS` | `evidence-link.spec.ts` |
| SQL is parameterised (`Prisma.sql`, `Prisma.join`, tagged `$queryRaw`/`$executeRaw`); no string concatenation of input | Static review + independent reviewer | `PASS` | `apps/api/src/findings/findings.service.ts` |
| Anonymous finding HTML redirects to `/login` with `private, no-store, no-transform`, `nosniff`, no `Set-Cookie` and no protected content; SSR reads forward only the session cookie and set no cookies | BDD `@P1-06` (production Next build), Playwright through Nginx | `PASS` | `finding-management.steps.ts`, `e2e/finding-management.spec.ts` |
| Finding pages render images only through `/api/v1/evidence/:id/content`; after logout the reused screenshot returns `401` | Playwright through Nginx | `PASS` | `e2e/finding-management.spec.ts` |
| Error bodies do not echo submitted text, other-project evidence titles or provider details | Integration + BDD | `PASS` | `evidence-link.spec.ts`, `finding-management.steps.ts` |
| JSON body limit raised from Express's `100 kB` default to `512 kB` (registered before Nest's default parser); Nginx still caps non-evidence routes at `1 MiB`; parsing precedes the guard as before, so unauthenticated parse cost rises to at most `512 kB` per request | Static + integration (mutation check: removing the change fails the multibyte test) | `PASS` (accepted trade-off) | `apps/api/src/app.setup.ts`, `infra/nginx/default.conf` |

## Findings

None open. Gitleaks, AST-SAST/Trivy config, dependency, container and license gates: see the README ledger.
