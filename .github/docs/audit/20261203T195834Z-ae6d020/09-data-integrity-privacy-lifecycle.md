# 09 — Data Integrity, Privacy, and Lifecycle (`P1-05` Upload-Recovery Review Hardening)

- **Run ID:** `20261203T195834Z-ae6d020`
- **Reviewed baseline:** `ae6d020deac110fc5ef548bec91eab410a6305ab`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Single-attempt late write observed during `DeletionPending` cleanup persists `state = 'Committed'` in PostgreSQL before calling `storage.delete(storageKey)` so transient post-delete DB failures cannot lose settlement proof | Static + PG 19 integration | `PASS` | `apps/api/src/evidence/evidence.service.ts`, `apps/api/test/evidence-upload-recovery.spec.ts` |
| `Deleted` tombstone erasure removes `title`, `sanitized_url`, `storage_key`, `provider_file_id`, `original_filename`, `sha256`, and dimensions only after confirmed object removal (`locate === null`), and idempotent repeat discards preserve single quota release | PG 19 integration | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts`, `apps/api/test/storage-quota.spec.ts` |
| Zero Prisma schema/migration changes required; existing `20261129000000_evidence_and_upload_operations` constraints and triggers remain intact | PG 19 integration + `f01-containers` | `PASS` | `apps/api/prisma/schema.prisma` |

## Findings

None.
