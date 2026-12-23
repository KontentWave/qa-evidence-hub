# 12 — Test Assurance and Validation Quality (`P1-06` Frontend Retry & Post-Save Navigation Guard)

- **Run ID:** `20261223T142804Z-17f3701`
- **Reviewed baseline:** `17f3701` (prior baseline `c9ca221`)
- **Scope and limits:** Red → Green verification of HTTP `408`/`429`/fallback retention and post-`201` navigation locking across RTL unit/component tests and deterministic Nginx Playwright tests without timing-dependent sleeps.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| **Red before fix (`c9ca221` + new tests):** `pnpm --filter @qa-evidence-hub/web exec vitest run src/app/findings.spec.tsx` failed `4/16` (`408` retry, `429` retry, `422` fallback retry, post-`201` navigation lock); **Green (`17f3701`):** `16/16` in `findings.spec.tsx` and `37/37` across `7` web test files | Vitest + RTL | `PASS` | `apps/web/src/app/findings.spec.tsx` |
| Separate HTTP `408` and HTTP `429` Nginx E2E tests: forward 1st POST once (capture real `201` + finding ID), drop response, fulfil 2nd with `408`/`429`, forward 3rd; assert identical `submissionId` (`A, A, A`), identical payload & screenshot IDs across all 3 requests, original finding opened, `1` finding, `1` `Created` event, `2` screenshot links | Playwright + Nginx + PG `19.0` | `PASS` | `e2e/finding-management.spec.ts` (`9/9` suite) |
| Deterministic delayed detail-page `GET` barrier (two promise-gated route barriers, zero `waitForTimeout`/sleeps): proves focused `#finding-saved-summary`, keyboard `Tab` → `Enter` opening `<a href={detailPath}>Open saved finding</a>` via `GET` (`detailGetCount === 2`), repeated mouse clicks + Enter during held navigation producing `postCount === 1`, and single finding/event/links in DB | Playwright + Nginx + PG `19.0` | `PASS` | `e2e/finding-management.spec.ts` |
| Preserved original lost-response test, `9/9` `pnpm test:bdd:findings` (`--expect-scenarios 9`), `47/47` PostgreSQL `19.0` integration tests, `77/77` API unit tests (`93.35%`/`87.59%` coverage), `59/59` script tests, `3/3` DB isolation, `1/1` `f01-containers` | Vitest + Cucumber + Playwright + `node:test` | `PASS` | Local validation ledger (`README.md` §7) |

## Findings

| ID | Type | Severity | State | Summary |
| :---- | :---- | :---- | :---- | :---- |
| `P106-RV-02` | Verification gap | Minor | `accepted limitation` — owner disposition pending | Retained unchanged from `20261215T140316Z-0d9fc40` for owner disposition. |
| `OBS-P106-01` | Observation | — | `open` | Retained watch item from `20261215T140316Z-0d9fc40`; did not recur in this run. |
