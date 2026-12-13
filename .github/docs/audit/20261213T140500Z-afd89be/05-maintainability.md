# 05 — Maintainability (`P1-05` R2 Write-Outcome Classification and Retry-of-a-Completed-Upload Follow-Up)

- **Run ID:** `20261213T140500Z-afd89be`
- **Reviewed baseline:** `afd89bedd9188a3375868601a579abc0bbed6422` (prior baseline `1a37bd4`)
- **Scope and limits:** the changed files, their tests and the documents that describe them. `evidence.service.ts` (`2,7xx` lines) was reviewed along the changed paths only.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| The classification is data, not control flow: one `DEFINITE_PRE_COMMIT_REJECTIONS` table (error code -> documented HTTP status, with the R2 documentation link in the comment) and one predicate replace the status-range checks; the unused `HTTP_GATEWAY_TIMEOUT` constant was removed with its only use | Static | `PASS` | `apps/api/src/evidence/r2-evidence-storage.adapter.ts` |
| The lease heartbeat and the new retry mark share one timer loop (`startHeartbeat`), so the in-flight-tick guard, `unref()` and awaited `stop()` cannot drift; `startLeaseHeartbeat` keeps its exact SQL and cadence, and its tests (`renews DB lease during slow storage`) still pass | Static + PostgreSQL 19 integration | `PASS` | `apps/api/src/evidence/evidence.service.ts`, `apps/api/test/evidence-upload-recovery.spec.ts` |
| Runbook §7, `ADR-004`, `CHANGELOG.md` `0.5.4` and `project_sheet.md` describe the same behavior as the code and tests (counts, run ID, PR number); the runbook's residual `VG-P105-03` gap was replaced by the as-built behavior | Documentation review | `PASS` | `.github/docs/runbook.md`, `.github/docs/adr/004-private-r2-evidence-storage.md`, `.github/docs/CHANGELOG.md`, `.github/docs/project_sheet.md` |
| `eslint .`, `.editorconfig` format check (`196` files) and strict TypeScript report `0` issues | Local WSL2 | `PASS` | `pnpm lint`, `pnpm format:check`, `pnpm typecheck` |

## Findings

- **`OPT-P105-03` (optional improvement, Informational, `open`):** the retry mark reuses `updated_at` because a `Completed` row cannot carry a lease without a schema change. The meaning is documented at the constant, in the runbook and in `ADR-004`, and the resolver clause requires `updated_at > completed_at`, but a dedicated nullable column (additive migration) would be clearer if this ever causes confusion. Not a defect.
- Maintenance note (not a finding): the definite-rejection list is stated in three places (adapter table, runbook §7, `ADR-004`) and the adapter spec pins a representative subset. Widening it means changing all three; the live contract suite in `P1-11` is the intended trigger.
