# 12 — Test Assurance and Validation Quality (`P1-06` Finding-Creation Retry Safety)

- **Run ID:** `20261218T144625Z-4e23272`
- **Reviewed baseline:** `4e23272` (prior baseline `f007dec`)
- **Scope and limits:** Red → Green verification of both failure modes, real PostgreSQL 19 concurrency/conflict/rollback coverage, RTL form tests, and production-container Playwright through Nginx.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| **Red 1 (browser):** intercepted first `POST /api/v1/projects/:projectId/findings` in `e2e/finding-management.spec.ts`, forwarded once to real API (`201`, `96444d68-f724-494d-bda3-59a4fd374ca0`), aborted response (`connectionreset`), retried from same form → failed at `f007dec` with duplicate finding `7c8103cd-6ddc-449a-856e-8c47c17d5521`; **Green at `4e23272`:** `6/6` specs `PASS` | Playwright + Nginx + PostgreSQL 19 | `PASS` | `e2e/finding-management.spec.ts` |
| **Red 2 (server detail read):** fault-injected `finding.findFirst` failure in `evidence-link.spec.ts` failed at `f007dec` (`500` after committing `{ findings: 1, links: 2, events: 1 }`); **Green at `4e23272`:** rolled back to `{ 0, 0, 0 }` and succeeded on same-`submissionId` retry (`{ 1, 2, 1 }`) | Vitest + PostgreSQL 19 | `PASS` | `apps/api/test/evidence-link.spec.ts` |
| Real PostgreSQL 19 cases in `evidence-link.spec.ts` (`15/15`): `8`-way simultaneous retries with reordered `evidenceIds`, sequential replay after session edits and later `evidence_links`, conflicting field/session/evidence variations (`409 FINDING_SUBMISSION_CONFLICT`), simultaneous conflicting race (`1` `201` + `1` `409`), cross-project isolation (`409`) and missing project (`404`), `401`/`403` guard checks on replay, archived-project `409 CONFLICT`, late trigger + detail-read rollbacks followed by same-ID retry, intentional identical findings under distinct `submissionId`s, legacy `NULL` row preservation, and direct DB `23505`/`23514` constraint/trigger checks | Vitest + PostgreSQL 19 | `PASS` | `apps/api/test/evidence-link.spec.ts` |
| Focused RTL form tests (`findings.spec.tsx`, `11/11` in file, `32/32` web total): `submissionId` reuse across `503`, network drop, and unreadable `201`, overlapping-submit suppression, locked inputs/checkboxes while unresolved, unlocked edits after `400`, distinct `submissionId` for intentional identical save, `409 FINDING_SUBMISSION_CONFLICT` vs archived `409 CONFLICT` with `#finding-error-summary` focus, and zero `Storage.prototype.setItem` / `console.*` calls | Vitest + RTL | `PASS` | `apps/web/src/app/findings.spec.tsx` |
| API unit & V8 coverage gate: `77/77` unit tests, `93.35%` lines / `87.59%` branches across `16` service files (`findings.service.ts` `99.28%` lines / `100%` branches); migration inventories updated in `health-readiness.integration.spec.ts` and `test-db-isolation.test.mjs` | Vitest + `node:test` | `PASS` | `pnpm test:coverage`, `pnpm test:infra` |

## Findings

| ID | Type | Severity | State | Summary |
| :---- | :---- | :---- | :---- | :---- |
| `P106-RV-02` | Verification gap | Minor | `accepted limitation` — owner disposition pending | Retained unchanged from `20261215T140316Z-0d9fc40` for owner disposition. |
| `OBS-P106-01` | Observation | — | `open` | Retained watch item from `20261215T140316Z-0d9fc40`; did not recur in this run. |
