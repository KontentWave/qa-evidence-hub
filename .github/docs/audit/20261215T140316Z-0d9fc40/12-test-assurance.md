# 12 — Test Assurance and Validation Quality (`P1-06`)

- **Run ID:** `20261215T140316Z-0d9fc40`
- **Reviewed baseline:** `0d9fc40` (prior baseline `282b6cb`)
- **Scope and limits:** the new and changed tests, their Red → Green history and the required local checks. Coverage is reported, not treated as proof.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| **Red** before any production change (steps, feature split, config and verifier committed first as `11fc42d`): `pnpm test:bdd:findings` → `9 scenarios (9 failed)`, `73 steps (47 passed, 17 skipped, 9 failed)`; failures were `404 NOT_FOUND` from the missing findings routes and assertion failures on missing tables | Cucumber.js + PostgreSQL 19 | `FAIL` as expected (`exit 1`) | local log |
| **Green**: `9 scenarios (9 passed)`, `73 steps (73 passed)`; the verifier now requires exactly `9` executed scenarios (`--expect-scenarios 9`) so a silently skipped example fails the gate; earlier suites unchanged (Foundation `1`, Auth `3`, Engagement `3`, Evidence `15`) | Cucumber.js | `PASS` | `pnpm test:bdd:*` |
| Mutation checks: removing `useBodyParser('json', { limit })` fails the multibyte `20,000`-character test (`413`); removing the trigger's `FOR SHARE` fails the concurrency test; both reverted | PostgreSQL 19 integration | `PASS` (tests discriminate) | `evidence-link.spec.ts` |
| Independent code review of the branch diff (separate agent, Audit areas 01/04/06/08/09/12): no blockers; two minor findings (`P106-RV-01`, `P106-RV-02`) | Static review | `PASS` | this record |
| Coverage gate `>= 80%`: see README ledger (`findings.service.ts` `99.15%` lines / `100%` branches) | `pnpm test:coverage` | `PASS` | README |

## Findings

| ID | Type | Severity | State | Summary |
| :---- | :---- | :---- | :---- | :---- |
| `P106-RV-02` | Verification gap (test assurance) | Minor | `accepted limitation` (pending owner disposition) | In the `Reject an incomplete finding atomically` outline, "the form identifies the missing requirement" proves the API `fieldErrors` entry and the presence of the matching control id in the SSR form, and "non-sensitive entered values remain available" compares the test's own draft copies; the API-level Cucumber harness cannot render React. Kept inputs, `aria-invalid`, focus and summary links are proven instead by `apps/web/src/app/findings.spec.tsx` and `e2e/finding-management.spec.ts`. Same pattern as the accepted `P1-04` session steps. A browser-level binding would close it. |
| `OBS-P106-01` | Observation | — | `open` | One `pnpm test:coverage` run timed out the unchanged `P1-05` test `evidence.spec.ts > covers EvidenceService upload ...` at `15 s`; it passed in `1.5–2 s` alone and in every later full run. Not caused by this slice (no `evidence/` source change); watch for recurrence. |
