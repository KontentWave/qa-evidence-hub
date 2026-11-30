# 04 — Reliability and Dependability (`P1-05`)

- **Run ID:** `20261129T205456Z-ea265e7`
- **Reviewed baseline:** `ea265e7`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Provider I/O (`putOnce`, `locate`, `read`, `delete`) executes strictly outside PostgreSQL transactions; DB transactions remain short and bounded | Static + PG 19 integration | `PASS` | `apps/api/src/evidence/evidence.service.ts`, `apps/api/test/evidence-upload-recovery.spec.ts` |
| Conditional `If-None-Match: *` + `x-amz-meta-sha256` reconciliation on `412`, uncertain `PUT`, and post-`PUT` DB finalization failure; missing or mismatching metadata blocks `Ready` (`409`) | Vitest unit + PG 19 integration + Cucumber BDD | `PASS` | `apps/api/src/evidence/r2-evidence-storage.adapter.spec.ts`, `apps/api/test/evidence-upload-recovery.spec.ts`, `apps/api/bdd/evidence-upload.steps.ts` |
| Renewable `60s` upload lease with `15s` heartbeat using PostgreSQL `CURRENT_TIMESTAMP`, plus generation, live-lease, and `canceled_at` fencing on finalization | PG 19 integration | `PASS` | `apps/api/src/evidence/evidence.service.ts`, `apps/api/test/evidence-upload-recovery.spec.ts` |
| Late-`PUT`-after-discard safety: `discard` enters `DeletionPending` and retains quota while in-flight/uncertain writes remain unsettled (`HEAD 404` treated as current absence only), fences late completion, and marks `Deleted` + releases quota only after settlement and confirmed object removal | PG 19 integration | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts`, `apps/api/test/storage-quota.spec.ts` |
| Pre-commit bug `P105-RV-01` (resuming `busboy` `fileStream` after early size/quota/temp abort) fixed and verified | Vitest unit | `PASS` | `apps/api/src/evidence/multipart-upload.reader.ts`, `apps/api/src/evidence/evidence.spec.ts` |

## Verification Gaps

- `VG-P105-01`: Live Cloudflare R2 private test-bucket conditional-write and deletion contract suite remains scheduled for `P1-11` (`F03`).
