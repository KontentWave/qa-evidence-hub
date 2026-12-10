# 09 — Data Integrity, Privacy, and Lifecycle (`P1-05` R2 Gateway-Timeout Reservation and Live Staging-Cleanup Follow-Up)

- **Run ID:** `20261210T123313Z-76d130a`
- **Reviewed baseline:** `76d130a38cec6e752aa0714ad5e85b1d5e0421ac` (prior baseline `1b29eb0`)
- **Scope and limits:** quota reservation accounting, evidence deletion semantics and staged-byte lifecycle. Backups and provider retention are out of scope (`P1-12`).

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| After a `504` the reservation equals the exact validated byte size (`186` bytes in the test) in `evidence_upload_operations.reserved_bytes` and in the owner quota snapshot until positive settlement proof; it is released exactly once (`0`) after the object is confirmed removed, and repeated or concurrent discards leave the `Deleted` row unchanged including `updated_at` | PostgreSQL 19 integration | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts` |
| The `Deleted` tombstone is written only after confirmed object removal; the evidence never carried `completed_at` or the `Ready` state while the late object existed | PostgreSQL 19 integration | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts` |
| No schema, migration or constraint change; the four existing migrations apply cleanly and the immutability trigger and tombstone `CHECK`s are untouched | PostgreSQL 19 integration + `f01-containers` | `PASS` | `apps/api/prisma/migrations/`, `pnpm test:integration` |
| Staged evidence bytes are removed when abandoned and kept while an owning lease exists; when ownership cannot be resolved they remain on disk until the next successful pass (startup, `reconcile-evidence.ts`), so retention of staged private bytes can be longer but is bounded by the next pass and by the existing active-byte ceiling | Unit + built CLI + static | `PASS` | `apps/api/src/evidence/multipart-upload.reader.ts`, `scripts/reconcile-evidence.test.mjs` |

## Findings

`P105-RV-07` (reservation released and quota double-use possible while a delayed object could still land) is `resolved` locally; see [04-reliability-dependability.md](./04-reliability-dependability.md). No other data-integrity or privacy finding. Provider retention and backup handling remain `NOT VERIFIED` (`P1-11`–`P1-12`).
