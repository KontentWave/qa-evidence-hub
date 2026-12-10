# 01 — Security (`P1-05` R2 Gateway-Timeout Reservation and Live Staging-Cleanup Follow-Up)

- **Run ID:** `20261210T123313Z-76d130a`
- **Reviewed baseline:** `76d130a38cec6e752aa0714ad5e85b1d5e0421ac` (prior baseline `1b29eb0`)
- **Scope and limits:** local runtime and static review on synthetic data. No authentication, CSRF, session, URL-sanitization or download-header code changed; those controls were not re-reviewed and their suites (`private-access.feature`, `auth-api`) were re-run unchanged.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| A delayed provider write after discard cannot resurrect evidence: the evidence stays `DeletionPending`, `GET /api/v1/evidence/:id/content` returns `404` while the late object exists, and the final state is a `Deleted` tombstone that never became `Ready` | PostgreSQL 19 integration | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts` |
| Staged evidence bytes stay in the private `0o700` directory as opaque `upload-<operationId>-<uuid>.part` files (`0o600`); the cleanup change alters only when a file is removed, never its path, mode or name; CLI output remains counts and operation UUIDs | Static + built CLI | `PASS` | `apps/api/src/evidence/multipart-upload.reader.ts`, `scripts/reconcile-evidence.ts`, `scripts/reconcile-evidence.test.mjs` |
| The test-only `node --import` preload cannot ship: `.dockerignore` excludes `scripts/*` except the two operator CLIs, and the file is absent from the freshly built `api` image (`/app/scripts` lists only `provision-owner.ts` and `reconcile-evidence.ts`); the preload refuses to load without `QAEH_TEST_CLEANUP_BARRIER_DIR` | Static + local Docker | `PASS` | `.dockerignore`, `scripts/reconcile-evidence.cleanup-barrier.mjs` |
| Gitleaks (history and working tree) `0` leaks; AST SAST (`135` files) and Trivy IaC clean; `pnpm audit` `0` unresolved HIGH/CRITICAL; SPDX license gate `653` entries; `5/5` negative blocking fixtures | Local WSL2 + Docker | `PASS` | `pnpm verify:security:{secrets,static,deps}`, `pnpm verify:licenses`, `pnpm test:gates:blocking` |
| Container vulnerability gate | Local Docker (`Trivy 0.76.2`) | `FAIL` | See `P105-RV-09` in [11-build-release-supply-chain.md](./11-build-release-supply-chain.md) |

## Findings

No new security defect in first-party code. `P105-RV-07` (a late-written object could outlive a `Deleted` tombstone) is recorded under reliability and data lifecycle; `P105-RV-09` is recorded under build and supply chain.
