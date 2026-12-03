# 02 — Optimization and Resource Efficiency (`P1-05` Upload-Recovery Review Hardening)

- **Run ID:** `20261203T195834Z-ae6d020`
- **Reviewed baseline:** `ae6d020deac110fc5ef548bec91eab410a6305ab`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Quota reservations remain bounded under `EVIDENCE_QUOTA_BYTES` across unsettled late writes, restarts, and retries: unresolved `DeletionPending` writes hold exact `validated_byte_size`, repeated/concurrent discards release `reserved_bytes` once without underflow, and superseded retries are counted once | PG 19 integration (`6 MiB` budget) | `PASS` | `apps/api/test/storage-quota.spec.ts`, `apps/api/src/evidence/evidence.service.ts` |
| `TempUploadManager` preserves accurate in-process `activeBytes` accounting when cleaning abandoned `.part` files alongside active uploads; worst-case `5000×5000` (`25 MP`) PNG container peak RSS measured at `VmHWM = 297,644 kB` (`290.67 MiB`) | Vitest unit + `f01-containers.test.mjs` | `PASS` | `apps/api/src/evidence/multipart-upload.reader.ts`, `scripts/f01-containers.test.mjs` |

## Findings

None.
