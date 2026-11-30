# 02 — Optimization and Resource Efficiency (`P1-05`)

- **Run ID:** `20261129T205456Z-ea265e7`
- **Reviewed baseline:** `ea265e7`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Full Sharp pixel validation (`limitInputPixels: 25_000_000`, `sequentialRead: true`, `failOn: 'error'`, `sharp.cache(false)`, `sharp.concurrency(1)`) streams raw output into a bounded `64 KiB` discarding `Writable` sink without allocating a 100 MB raw-pixel `Buffer` | Static + Vitest unit + `f01-containers` | `PASS` | `apps/api/src/evidence/evidence-validator.ts`, `apps/api/src/evidence/evidence-validator.spec.ts` |
| Recorded peak RSS on worst-case accepted `5000×5000` (`25,000,000`-pixel) PNG upload through Nginx into production `api` container (`Node v24.22.3`): kernel `VmHWM = 297,420 kB` (`290.45 MiB`), `VmRSS = 297,180 kB` (`290.21 MiB`); settled idle `api` `121.3 MiB`, `web` `58.85 MiB`, `postgres` `56.59 MiB`, `nginx` `5.129 MiB` | Local Docker runtime (`f01-containers`) | `PASS` | `scripts/f01-containers.test.mjs` |
| Bounded decoder concurrency (`EVIDENCE_DECODER_CONCURRENCY=2`), bounded `0o700` temp workspace (`EVIDENCE_TEMP_MAX_BYTES=64 MiB`), `10 MiB` per-file streaming cutoff, and `1 GiB` owner storage budget (`EVIDENCE_QUOTA_BYTES`) | Static + Vitest unit + PG 19 integration | `PASS` | `apps/api/src/evidence/evidence-validator.ts`, `apps/api/src/evidence/multipart-upload.reader.ts`, `apps/api/test/storage-quota.spec.ts` |
| Composite PostgreSQL B-tree indexes (`evidence_project_id_submitted_at_id_idx`, `evidence_project_id_session_id_submitted_at_idx`, `evidence_upload_ops_owner_lease_idx`) and 50-per-page microsecond keyset cursor pagination | Static + PG 19 integration | `PASS` | `apps/api/prisma/migrations/20261129000000_evidence_and_upload_operations/migration.sql`, `apps/api/src/evidence/evidence.service.ts` |

## Findings

- Full-stack multi-record VPS latency and memory measurements (`500` findings / `2,000` evidence items, `project_sheet.md` §5) remain scheduled for `P1-10` and `P1-12`.
