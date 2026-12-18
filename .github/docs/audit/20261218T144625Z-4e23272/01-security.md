# 01 — Security (`P1-06` Finding-Creation Retry Safety)

- **Run ID:** `20261218T144625Z-4e23272`
- **Reviewed baseline:** `4e23272` (`fix/p1-06-finding-creation-retries` atop `origin/main` `f007dec`)
- **Scope and limits:** `submissionId` validation, authorization/CSRF on replays, cross-project isolation, fingerprint collision resistance, sanitized conflict errors, and browser draft privacy.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Authentication (`401`), exact `Origin` (`403`), and session-bound `X-CSRF-Token` (`403`) enforced on every replay of an already-committed `submissionId` before touching `FindingsService` | PostgreSQL 19 integration | `PASS` | `apps/api/test/evidence-link.spec.ts` (`rejects conflicting payloads, cross-project submissionId reuse, unauthenticated/CSRF-invalid replays...`) |
| Cross-project isolation: reusing a `submissionId` committed in `projectA` against `POST /api/v1/projects/:projectB/findings` returns `409 FINDING_SUBMISSION_CONFLICT` with static message and zero `projectA` IDs/titles; nonexistent `:projectId` returns `404` before checking `submission_id` | PostgreSQL 19 integration + unit | `PASS` | `evidence-link.spec.ts`, `findings.spec.ts` |
| Uniqueness is scoped to `(created_by, submission_id)` (`findings_created_by_submission_id_key`) while keeping server-generated `finding.id` separate from client-supplied `submissionId` | Migration + PostgreSQL 19 integration + Playwright | `PASS` | `20261218000000_finding_submission_idempotency/migration.sql`, `evidence-link.spec.ts`, `e2e/finding-management.spec.ts` |
| Canonical JSON-array SHA-256 fingerprint (`['qaeh-finding-create-v1', ...]`) prevents field-boundary delimiter collisions (`'a\|b','c'` vs `'a','b\|c'`); `submissionId` generated via Web Crypto (`crypto.randomUUID` / `crypto.getRandomValues`) | Unit + static inspection | `PASS` | `findings.service.ts`, `findings.spec.ts`, `create-finding-form.tsx` |
| All SQL remains parameterized (`tx.$executeRaw` / `tx.$queryRaw` tagged templates); AST SAST (`151` files) and Gitleaks (`0` leaks) clean | Automated gates + static review | `PASS` | `pnpm verify:security:static`, `pnpm verify:security:secrets` |
| Browser keeps finding drafts and `submissionId` strictly in React memory (`0` writes to `localStorage`, `sessionStorage`, cookies, URLs, or `console.*`) | RTL unit test + static review | `PASS` | `apps/web/src/app/findings.spec.tsx`, `create-finding-form.tsx` |

## Findings

None open in Area 01 (for third-party `nginx` BusyBox CVEs see Area 11 `P106-RV-03`).
