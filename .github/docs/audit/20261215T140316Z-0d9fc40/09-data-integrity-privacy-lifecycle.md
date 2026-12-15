# 09 — Data Integrity, Privacy and Lifecycle (`P1-06`)

- **Run ID:** `20261215T140316Z-0d9fc40`
- **Reviewed baseline:** `0d9fc40`
- **Scope and limits:** migration `20261215000000_findings_and_evidence_links`, the creation/link transactions and their interaction with the `P1-05` evidence lifecycle. Deletion itself is `P1-07`.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Composite FKs enforced directly in PostgreSQL: finding → `(project_id, origin_session_id)` rejects another project's session (`23503 findings_project_id_origin_session_id_fkey`); link → `(project_id, evidence_id)` and `(project_id, finding_id)` reject cross-project evidence and findings; `NULL` project/evidence/finding rejected (`23502`) | Integration (raw SQL) | `PASS` | `evidence-link.spec.ts` |
| `UNIQUE(finding_id, evidence_id)`; plain duplicate `23505`, `ON CONFLICT DO NOTHING` inserts `0` rows; `8` concurrent API link requests and repeats leave one row per pair | Integration | `PASS` | `evidence-link.spec.ts` |
| Ready-only insertion: BEFORE INSERT trigger locks the evidence row `FOR SHARE`; `Failed` evidence rejected (`23514`); an uncommitted state change blocks a concurrent link insert, which then sees `DeletionPending` and fails; a link insert in flight blocks a concurrent state change (`55P03` under `lock_timeout`). Mutation check: removing `FOR SHARE` fails the lock test | Integration (two connections) | `PASS` | `evidence-link.spec.ts` |
| Later tombstones are not prevented: a linked item updated to a minimal `Deleted` tombstone keeps its link (detail shows `Deleted`, `title: null`, no `contentPath`) and cannot receive new links | Integration | `PASS` | `evidence-link.spec.ts` |
| One transaction for finding + links + exactly one `Created` event (same `CURRENT_TIMESTAMP`); an injected failure on the last statement (temporary trigger on `finding_events`) returns `500` and leaves no finding or link | Integration | `PASS` | `evidence-link.spec.ts` |
| Origin snapshot copied including `NULL` values and unchanged after the session row is updated; DB trigger forbids changing project, origin session, creator, creation time or snapshot; events are append-only with one `Created` per finding; links are immutable | Integration | `PASS` | `evidence-link.spec.ts` |
| Reuse copies no bytes: provider `PUT` count, stored object count, used and reserved quota unchanged by creation and linking; equal-hash captures remain separate records and separate links | Integration + BDD | `PASS` | `evidence-link.spec.ts`, `finding-management.steps.ts` |
| Prisma schema vs migrated database: `prisma migrate diff --from-config-datasource --to-schema` reports only the repository-wide `updated_at` DB defaults (existing convention); triggers and the partial unique index are SQL-only by design | Disposable PostgreSQL 19 | `PASS` | local run |

## Migration Recovery Notes

- Forward-only migration; it creates three tables, three enums, five trigger functions and their triggers, and no change to existing tables or data. Pre-`P1-06` application images ignore the new tables, so an application rollback with the schema left in place is compatible.
- Before any real data exists, the schema can be removed in reverse dependency order (`DROP TABLE evidence_links, finding_events, findings; DROP FUNCTION enforce_evidence_link_ready_on_insert, reject_evidence_link_update, reject_finding_event_mutation, enforce_finding_origin_immutability; DROP TYPE finding_event_type, finding_status, finding_severity;` and delete the `_prisma_migrations` row). Once findings exist, restore from the pre-release backup instead (`F04`, `P1-12`); do not drop tables holding findings.
- `P1-08`/`P1-09` must make `evidence_links.finding_id` nullable, add the `num_nonnulls` CHECK and partial unique indexes, and extend the Ready trigger's already-linked shortcut to the new targets.

## Findings

None open.
