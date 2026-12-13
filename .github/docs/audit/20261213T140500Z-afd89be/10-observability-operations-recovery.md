# 10 — Observability, Operations, and Recovery (`P1-05` R2 Write-Outcome Classification and Retry-of-a-Completed-Upload Follow-Up)

- **Run ID:** `20261213T140500Z-afd89be`
- **Reviewed baseline:** `afd89bedd9188a3375868601a579abc0bbed6422` (prior baseline `1a37bd4`)
- **Scope and limits:** the operator reconciliation CLI, startup cleanup and the runbook. Alerting, backup freshness and restore are planned in `P1-12` and were not assessed.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Separate-process, unfiltered, mutating `node scripts/reconcile-evidence.ts --json` run beside a live API (shared database and staging directory) keeps the staged file of a retry of an upload completed a minute ago and removes another inactive operation's abandoned file in one pass; its JSON summary reports `cleanedTempFilesCount` `1` and sanitized counts only | `node --test scripts/reconcile-evidence.test.mjs` (`4/4`) | `PASS` | `scripts/reconcile-evidence.test.mjs` |
| `--dry-run --json` with that retry in flight reports `cleanedTempFilesCount` `0` and leaves both the active and the abandoned file in place; the existing read-only dry-run test (active staged upload, expired `PreReceipt` row, no storage directory created) passes unchanged | `node --test scripts/reconcile-evidence.test.mjs` | `PASS` | `scripts/reconcile-evidence.test.mjs` |
| `reconcile-evidence.ts` still runs inside the non-root `api` container and temp cleanup on rejection, disconnect and restart still passes | `node --test scripts/f01-containers.test.mjs` in CI on the exact commit | `PASS` | PR #48, run [49118904125](https://github.com/KontentWave/qa-evidence-hub/actions/runs/49118904125) |
| Runbook §7 documents the full outcome classification (definite-rejection list, everything else `Uncertain`), the cost of the conservative default (`deferredUncertain`, retained reservation until an identical retry or the object is observed) and the retry-of-`Completed` protection (mark, window, crash behavior) | Documentation review | `PASS` | `.github/docs/runbook.md` |

## Findings

- `LIM-P105-02` (retained reservation for an `Uncertain` attempt that never committed) is operator-visible only through `reconcile-evidence.ts --dry-run` output (`deferredUncertain`) and the owner quota snapshot; there is no alert. Alerting is planned in `P1-12` (`F04`).
- `OPT-P105-01` (startup skips staged-file cleanup silently when ownership cannot be resolved) is unchanged and `open`.
- `F04` backup, restore and post-restore `DeletionPending` rehearsals remain planned in `P1-12`.
