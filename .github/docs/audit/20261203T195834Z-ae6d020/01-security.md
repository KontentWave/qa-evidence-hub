# 01 — Security (`P1-05` Upload-Recovery Review Hardening)

- **Run ID:** `20261203T195834Z-ae6d020`
- **Reviewed baseline:** `ae6d020deac110fc5ef548bec91eab410a6305ab`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Late provider write after discard cannot resurrect canceled evidence into `Ready` or expose `/api/v1/evidence/:id/content` (`404` while `DeletionPending` and after `Deleted` tombstone erasure) | PG 19 integration | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts` |
| Private `0o700` staging directory uses opaque `upload-<operationId>-<uuid>.part` filenames (`0o600`) without supplied filenames; sanitized CLI outputs emit counts and operation UUIDs only | Static + built CLI integration | `PASS` | `apps/api/src/evidence/multipart-upload.reader.ts`, `scripts/reconcile-evidence.ts`, `scripts/reconcile-evidence.test.mjs` |
| `cross-spawn` `GHSA-ghv9-86vm-4v8m` patched via `7.1.0` override (`0` npm advisories); Gitleaks (`0` leaks), AST SAST + Trivy IaC (`134` files, `0` findings), and 4-image Trivy OCI scan (with owner-approved 30-day `nginx` & `postgres` OS pins) pass cleanly | Local WSL2 & Docker | `PASS` | `pnpm-workspace.yaml`, `scripts/container-scan-exceptions.json`, `.github/docs/runbook.md` |

## Findings

None (`VG-P103-01` and `VG-P103-02` remain planned for `P1-06`–`P1-07` and `P1-11`–`P1-12`).
