# 04 — Reliability and Dependability (`P1-05` Upload-Recovery Review Hardening)

- **Run ID:** `20261203T195834Z-ae6d020`
- **Reviewed baseline:** `ae6d020deac110fc5ef548bec91eab410a6305ab`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| `DeletionPending` and `Pending`/`Failed` absent-object reconciliation retain reservations across `settle_after` timeouts, API restarts, empty `HEAD` (`locate === null`), and `--force-settle-orphaned` until positive settlement proof exists (`0` `InFlight`/`Uncertain` attempts or single-attempt `If-None-Match: *` object presence persisted as `Committed` before delete) | PG 19 integration + built CLI | `PASS` | `apps/api/src/evidence/evidence.service.ts`, `apps/api/test/evidence-upload-recovery.spec.ts`, `apps/api/test/storage-quota.spec.ts` |
| Shared `evidence_upload_operations` and `evidence` updates on pre-write retry rejection, provider write failure, post-`PUT` finalization catch, discard settlement, and reconciliation are fenced by `current_generation` under `FOR UPDATE` | Vitest unit + PG 19 integration | `PASS` | `apps/api/src/evidence/evidence.service.ts`, `apps/api/src/evidence/evidence.spec.ts`, `apps/api/test/evidence-upload-recovery.spec.ts` |
| `scripts/reconcile-evidence.ts --dry-run --json` is strictly read-only across startup and execution while mutating runs protect active staged uploads | Built CLI + PG 19 integration | `PASS` | `scripts/reconcile-evidence.ts`, `scripts/reconcile-evidence.test.mjs` |

## Verification Gaps

- `VG-P105-01`: Live Cloudflare R2 private test-bucket contract verification remains scheduled for `P1-11` (`F03`).
