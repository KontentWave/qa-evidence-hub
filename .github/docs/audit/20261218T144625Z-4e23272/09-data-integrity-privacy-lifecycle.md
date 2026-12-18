# 09 — Data Integrity, Privacy, and Lifecycle (`P1-06` Finding-Creation Retry Safety)

- **Run ID:** `20261218T144625Z-4e23272`
- **Reviewed baseline:** `4e23272`
- **Scope and limits:** forward migration `20261218000000_finding_submission_idempotency`, PostgreSQL constraints/triggers, snapshot & quota invariants, and rollback compatibility.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Pre-migration rows (`submission_id IS NULL AND submission_fingerprint IS NULL`) are preserved without backfill fabrication, coexist with multiple `NULL` rows under PostgreSQL `UNIQUE (created_by, submission_id)`, and remain readable via `listFindings` and `getFinding` | PostgreSQL 19 integration | `PASS` | `apps/api/test/evidence-link.spec.ts` (`preserves legacy pre-migration NULL submission rows...`) |
| Direct PostgreSQL constraints reject duplicate `(created_by, submission_id)` (`23505 findings_created_by_submission_id_key`), unpaired `submission_id`/`submission_fingerprint` (`23514 findings_submission_metadata_paired_check`), and non-hex `submission_fingerprint` (`23514 findings_submission_fingerprint_sha256_check`) | PostgreSQL 19 integration | `PASS` | `evidence-link.spec.ts` |
| `enforce_finding_origin_immutability()` rejects `UPDATE` to `submission_id` or `submission_fingerprint` (including `NULL` -> non-`NULL` on legacy rows) with `23514` | PostgreSQL 19 integration | `PASS` | `20261218000000_finding_submission_idempotency/migration.sql`, `evidence-link.spec.ts` |
| Replay after mutable `test_sessions` updates and later `POST .../evidence-links` additions succeeds (`201`) using the immutable creation fingerprint, preserves the original `originContext` snapshot and single `Created` event, and leaves storage object count, `putCalls`, `usedBytes`, and `reservedBytes` unchanged | PostgreSQL 19 integration | `PASS` | `evidence-link.spec.ts` |
| `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma` reports zero drift on `findings` columns/indexes beyond the existing `updated_at` convention | Disposable PostgreSQL 19 | `PASS` | local run |

## Migration Compatibility and Rollback Notes (`20261218000000_finding_submission_idempotency`)

- **Forward migration compatibility:** `ALTER TABLE "findings"` adds nullable `submission_id UUID` and `submission_fingerprint VARCHAR(64)` plus `UNIQUE ("created_by", "submission_id")`, two lightweight `CHECK` constraints, and `CREATE OR REPLACE FUNCTION "enforce_finding_origin_immutability"()`. Existing rows require no rewrite and keep `NULL` in both columns.
- **Application rollback compatibility:** Because both new columns are nullable and paired-`NULL` rows satisfy `findings_submission_metadata_paired_check` and `findings_created_by_submission_id_key`, reverting `api` and `web` images to the prior `0.6.0` (`ed2ff22`) digest remains compatible with the migrated schema (any finding inserted by `0.6.0` during rollback inserts `NULL`/`NULL`, while already-populated rows retain their immutable metadata).
- **Schema rollback policy:** Never run destructive column/table drops against environments holding real or needed engagement findings; use pre-release encrypted backups and isolated restore (`P1-12` / `F04`). In a purely synthetic disposable environment, reverting requires restoring `enforce_finding_origin_immutability()` to its `20261215000000` definition and dropping `findings_submission_fingerprint_sha256_check`, `findings_submission_metadata_paired_check`, `findings_created_by_submission_id_key`, `submission_fingerprint`, and `submission_id`.

## Findings

None open.
