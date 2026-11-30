# 09 — Data Integrity, Privacy, and Lifecycle (`P1-05`)

- **Run ID:** `20261129T205456Z-ea265e7`
- **Reviewed baseline:** `ea265e7`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| PostgreSQL 19 composite FK `(project_id, session_id) -> test_sessions(project_id, id)` enforces same-project session membership while permitting `session_id IS NULL`; `FOR SHARE` project check rejects `Archived` projects (`409`) | PG 19 integration | `PASS` | `apps/api/prisma/migrations/20261129000000_evidence_and_upload_operations/migration.sql`, `apps/api/test/evidence-upload-recovery.spec.ts` |
| Trigger `enforce_upload_operation_immutability()` prevents mutating `storage_key`, `owner_id`, bound `(validated_sha256, validated_byte_size, validated_mime_type)`, or decreasing `current_generation`; retries with different bytes reject with `409` | PG 19 integration + Cucumber BDD | `PASS` | `apps/api/prisma/migrations/20261129000000_evidence_and_upload_operations/migration.sql`, `apps/api/test/evidence-upload-recovery.spec.ts`, `specs/features/evidence-upload.feature` |
| Separate captures with identical SHA-256 retain distinct `evidence.id`, `operation_id`, and `storage_key` records | PG 19 integration | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts` |
| `Deleted` tombstones erase `title`, `description`, `source_label`, `tags`, `captured_at`, `sanitized_url`, `page_title`, `viewport`, `tested_browser`, `original_filename`, `storage_key`, `provider_file_id`, `mime_type`, `byte_size`, `sha256`, and pixel dimensions (enforced by `evidence_lifecycle_tombstone_check`) | PG 19 integration | `PASS` | `apps/api/prisma/migrations/20261129000000_evidence_and_upload_operations/migration.sql`, `apps/api/test/evidence-upload-recovery.spec.ts` |

## Findings

None.
