# 06 — Error Handling and Exceptions (`P1-05` R2 Gateway-Timeout Reservation and Live Staging-Cleanup Follow-Up)

- **Run ID:** `20261210T123313Z-76d130a`
- **Reviewed baseline:** `76d130a38cec6e752aa0714ad5e85b1d5e0421ac` (prior baseline `1b29eb0`)
- **Scope and limits:** adapter error classification, the new typed cleanup error and its HTTP/CLI/process outcomes.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| A `504` surfaces as the existing structured `503 STORAGE_UNAVAILABLE` with the uncertain-status message ("Evidence storage transfer failed with uncertain status. Retry or discard this operation."), `operationId` and `evidenceId`, instead of the rejected-before-commit message; no provider detail is echoed | PostgreSQL 19 integration | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts` |
| `StagedUploadOwnershipUnresolvedError` carries the original cause and adds meaning: startup tolerates it and continues (files wait for a later pass), while `reconcile-evidence.ts` and `reconcileUnresolvedOperations` still fail instead of reporting a clean pass (non-zero exit with the existing generic sanitized message); by static reading, other errors (for example file-system failures) still propagate at startup | Vitest units (`3` cases) + static | `PASS` | `apps/api/src/evidence/evidence.spec.ts`, `apps/api/src/evidence/evidence.service.ts` |
| Startup no longer converts an unreadable lease view into an empty protected set (the baseline `.catch(() => new Set())`, which deleted every staged file) | Vitest unit (red on baseline) | `PASS` | `apps/api/src/evidence/evidence.spec.ts` |

## Findings

None new. The intentional silent tolerance at startup is recorded as `OPT-P105-01` in [10-observability-operations-recovery.md](./10-observability-operations-recovery.md).
