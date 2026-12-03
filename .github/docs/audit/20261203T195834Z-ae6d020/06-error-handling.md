# 06 — Error Handling and Exceptions (`P1-05` Upload-Recovery Review Hardening)

- **Run ID:** `20261203T195834Z-ae6d020`
- **Reviewed baseline:** `ae6d020deac110fc5ef548bec91eab410a6305ab`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Concurrent retry arriving after operation completion/cancellation inside `FOR UPDATE` returns structured `409 OPERATION_NOT_RETRYABLE` (`EvidenceOperationException`) rather than hitting raw trigger exceptions | Static + unit/integration | `PASS` | `apps/api/src/evidence/evidence.service.ts` |
| `Uncertain` attempt updates guard `AND "state" = 'InFlight'` so an attempt already settled as `Committed` by concurrent storage-backed cleanup cannot violate `evidence_upload_attempts_settlement_check` | Static + PG 19 integration | `PASS` | `apps/api/src/evidence/evidence.service.ts`, `apps/api/prisma/migrations/20261129000000_evidence_and_upload_operations/migration.sql` |

## Findings

None.
