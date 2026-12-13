# 09 — Data Integrity, Privacy, and Lifecycle (`P1-05` R2 Write-Outcome Classification and Retry-of-a-Completed-Upload Follow-Up)

- **Run ID:** `20261213T140500Z-afd89be`
- **Reviewed baseline:** `afd89bedd9188a3375868601a579abc0bbed6422` (prior baseline `1a37bd4`)
- **Scope and limits:** quota reservation accounting, evidence deletion semantics, the `Completed` operation row and staged-byte lifecycle. Backups and provider retention are out of scope (`P1-12`).

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| After a `502`, `504` or `524` the reservation equals the exact validated byte size (`186` bytes in the test) in `evidence_upload_operations.reserved_bytes` and in the owner quota snapshot until positive settlement proof; it is released exactly once (`0`) after the object is confirmed removed, and repeated or concurrent discards leave the `Deleted` row unchanged including `updated_at` | PostgreSQL 19 integration | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts` |
| The `Deleted` tombstone is written only after confirmed object removal; the evidence never carried `completed_at` or the `Ready` state while the late object existed | PostgreSQL 19 integration | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts` |
| A retry of a `Completed` upload changes only `updated_at` of the operation row: `status`, `completed_at`, `reserved_bytes`, `lease_expires_at`, `current_generation`, the attempts, used bytes (one charge), reserved bytes (`0`), evidence rows, provider `PUT` count and stored object keys are identical before and after | Built CLI + PostgreSQL 19 | `PASS` | `scripts/reconcile-evidence.test.mjs` |
| The retry mark is accepted by the schema: `evidence_upload_operations_terminal_consistency_check` (`Completed` requires `completed_at IS NOT NULL`, `reserved_bytes = 0`, `lease_expires_at IS NULL`) and `enforce_upload_operation_immutability()` do not constrain `updated_at`; no schema, migration or constraint change | Static + PostgreSQL 19 integration | `PASS` | `apps/api/prisma/migrations/20261129000000_evidence_and_upload_operations/migration.sql` |
| Staged evidence bytes are kept while an operation is active (lease, completed window or live retry mark) and removed when abandoned: a crashed retry's file is removed by the next pass at most `60` seconds after the last renewal | PostgreSQL 19 integration + built CLI | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts`, `scripts/reconcile-evidence.test.mjs` |

## Findings

- `VG-P105-02` (reservation released while a delayed object could still land, for `5xx` other than `504`) is `resolved` on synthetic data; see [04-reliability-dependability.md](./04-reliability-dependability.md).
- `LIM-P105-02` (conservative reservation retention, up to `10 MiB` per attempt that never committed) and the clock-step condition on `updated_at > completed_at` are recorded there too. `updated_at` of a `Completed` operation now also records the last retry activity; no consumer reads it for anything else.
- No other data-integrity or privacy finding. Provider retention and backup handling remain `NOT VERIFIED` (`P1-11`–`P1-12`).
