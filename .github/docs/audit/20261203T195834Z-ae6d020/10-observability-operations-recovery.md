# 10 — Observability, Operations, and Recovery (`P1-05` Upload-Recovery Review Hardening)

- **Run ID:** `20261203T195834Z-ae6d020`
- **Reviewed baseline:** `ae6d020deac110fc5ef548bec91eab410a6305ab`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Separate-process built CLI (`node scripts/reconcile-evidence.ts --dry-run --json`) verified to leave paused staged `.part` bytes and expired `PreReceipt` rows intact with zero storage writes or deletes | `node --test scripts/reconcile-evidence.test.mjs` + PG 19 integration | `PASS` | `scripts/reconcile-evidence.ts`, `scripts/reconcile-evidence.test.mjs`, `apps/api/test/evidence-upload-recovery.spec.ts` |
| Separate-process mutating CLI (`node scripts/reconcile-evidence.ts --json`) verified to prune expired `PreReceipt` rows and remove abandoned `.part` files while protecting concurrently staged active uploads, plus container restart orphan cleanup in `f01-containers` | `node --test scripts/reconcile-evidence.test.mjs` + `f01-containers.test.mjs` | `PASS` | `scripts/reconcile-evidence.test.mjs`, `scripts/f01-containers.test.mjs` |
| `.github/docs/runbook.md` §7 and `ADR-004` updated with exact write-settlement evidence rules, read-only `--dry-run` behavior, active-upload staging protection, and generation fencing | Static review | `PASS` | `.github/docs/runbook.md`, `.github/docs/adr/004-private-r2-evidence-storage.md` |

## Findings

None (`F04` backup/restore and post-restore `DeletionPending` rehearsals remain planned in `P1-12`).
