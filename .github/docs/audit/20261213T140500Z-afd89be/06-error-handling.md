# 06 — Error Handling and Exceptions (`P1-05` R2 Write-Outcome Classification and Retry-of-a-Completed-Upload Follow-Up)

- **Run ID:** `20261213T140500Z-afd89be`
- **Reviewed baseline:** `afd89bedd9188a3375868601a579abc0bbed6422` (prior baseline `1a37bd4`)
- **Scope and limits:** adapter error classification and the HTTP/CLI outcomes of the retry path. No error code, status or response shape was added or changed.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| A `502`, `504` or `524` surfaces as the existing structured `503 STORAGE_UNAVAILABLE` with the uncertain-status message ("Evidence storage transfer failed with uncertain status. Retry or discard this operation."), `operationId` and `evidenceId`, instead of the rejected-before-commit message the baseline returned for `502`/`524`; no provider detail is echoed | PostgreSQL 19 integration | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts` |
| A definite pre-commit rejection keeps its `RejectedNoCommit` path (generic "rejected before commit" `503 STORAGE_UNAVAILABLE`, reservation released when no other attempt is unsettled) | PostgreSQL 19 integration (fake adapter fault injection) + adapter unit cases | `PASS` | `apps/api/test/storage-quota.spec.ts`, `apps/api/src/evidence/r2-evidence-storage.adapter.spec.ts` |
| Changed bytes on a retry of a `Completed` upload still return `409 CONTENT_IDENTITY_MISMATCH` and leave the operation, quota and staging directory unchanged | `node --test` (real HTTP, PostgreSQL 19) + Vitest unit | `PASS` | `scripts/reconcile-evidence.test.mjs`, `apps/api/src/evidence/evidence.spec.ts` |
| Heartbeat failures are swallowed exactly like the lease heartbeat (`.catch(() => undefined)`), so a transient database error never fails an in-progress retry; if the initial mark itself fails (database unavailable), the request fails before its body is read, like the other database errors on this path | Static | `PASS` | `apps/api/src/evidence/evidence.service.ts` |

## Findings

None.
