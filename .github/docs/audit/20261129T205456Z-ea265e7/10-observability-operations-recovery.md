# 10 — Observability, Operations, and Recovery (`P1-05`)

- **Run ID:** `20261129T205456Z-ea265e7`
- **Reviewed baseline:** `ea265e7`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Operator CLI `scripts/reconcile-evidence.ts` (`--operation-id`, `--dry-run`, `--force-settle-orphaned`, `--json`) bundled into non-root `api` runner image (`/app/scripts/reconcile-evidence.ts`) and verified against unresolved/uncertain operations through `EvidenceService` | `node:test` + PG 19 integration + `f01-containers` | `PASS` | `scripts/reconcile-evidence.ts`, `scripts/reconcile-evidence.test.mjs`, `apps/api/test/evidence-upload-recovery.spec.ts`, `scripts/f01-containers.test.mjs` |
| Private `0o700` temporary upload directory (`/tmp/qaeh-evidence-tmp`) verified clean (`0` leftover files) after validation rejection, mid-stream TCP disconnect through unbuffered Nginx, and `api` container restart (`OnModuleInit` cleanup) | Local Docker runtime (`f01-containers`) | `PASS` | `scripts/f01-containers.test.mjs`, `apps/api/src/evidence/multipart-upload.reader.ts` |
| `cucumber-evidence.json` retained in GitHub Actions `cucumber-bdd-reports` artifact; runbook updated with configuration, reconciliation, and additive schema rollback guidance | Static + `verify:workflows` | `PASS` | `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `.github/docs/runbook.md` |

## Findings

- `F04` backup, off-VPS restore, post-restore `DeletionPending` cleanup, and alerting remain planned for `P1-12`.
