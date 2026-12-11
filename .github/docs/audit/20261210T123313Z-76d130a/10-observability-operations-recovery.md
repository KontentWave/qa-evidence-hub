# 10 — Observability, Operations, and Recovery (`P1-05` R2 Gateway-Timeout Reservation and Live Staging-Cleanup Follow-Up)

- **Run ID:** `20261210T123313Z-76d130a`
- **Reviewed baseline:** `76d130a38cec6e752aa0714ad5e85b1d5e0421ac` (prior baseline `1b29eb0`)
- **Scope and limits:** the operator reconciliation CLI, startup cleanup and the runbook. Alerting, backup freshness and restore are planned in `P1-12` and were not assessed.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Separate-process, unfiltered, mutating `node scripts/reconcile-evidence.ts --json` run beside a live API (shared database and staging directory) keeps a newly staged upload and removes an abandoned file in one pass; its JSON summary reports `cleanedTempFilesCount` `1` and sanitized counts only | `node --test scripts/reconcile-evidence.test.mjs` (`3/3`) | `PASS` | `scripts/reconcile-evidence.test.mjs` |
| `--dry-run` stays read-only across startup and execution with an active staged upload and an expired `PreReceipt` row (existing test, unchanged) | `node --test scripts/reconcile-evidence.test.mjs` | `PASS` | `scripts/reconcile-evidence.test.mjs` |
| `reconcile-evidence.ts` still runs inside the non-root `api` container, and temp cleanup on rejection, disconnect and restart still passes | `node --test scripts/f01-containers.test.mjs` (`1/1`) | `PASS` | `scripts/f01-containers.test.mjs` |
| Runbook §7 now documents the provider outcome classification (`504` -> `Uncertain`), the scan-then-resolve cleanup, the behavior when ownership cannot be resolved (startup continues, the CLI exits non-zero) and the residual `VG-P105-03` gap | Documentation review | `PASS` | `.github/docs/runbook.md` |

## Findings

- **`OPT-P105-01` (optional improvement, Informational, `open`):** startup skips staged-file cleanup silently when the lease view cannot be read. The services do not log by project convention (raw submissions must stay out of logs) and the readiness endpoint already reports an unreachable database, so the practical effect is that orphaned files wait for the next pass. A single sanitized warning would make the skip visible. Not a blocker.
- `F04` backup, restore and post-restore `DeletionPending` rehearsals remain planned in `P1-12`.
