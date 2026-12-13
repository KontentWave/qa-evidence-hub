# 01 — Security (`P1-05` R2 Write-Outcome Classification and Retry-of-a-Completed-Upload Follow-Up)

- **Run ID:** `20261213T140500Z-afd89be`
- **Reviewed baseline:** `afd89bedd9188a3375868601a579abc0bbed6422` (prior baseline `1a37bd4`)
- **Scope and limits:** local runtime and static review on synthetic data. No authentication, CSRF, session, URL-sanitization or download-header code changed; those controls were not re-reviewed and their suites (`private-access.feature`, `auth-api`) were re-run unchanged. The adapter change decides when a quota reservation may be released; it grants no access and exposes no data.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| A delayed provider write after discard cannot resurrect evidence for any of `502`, `504` and `524`: the evidence stays `DeletionPending`, `GET /api/v1/evidence/:id/content` returns `404` while the late object exists, and the final state is a `Deleted` tombstone that never became `Ready` | PostgreSQL 19 integration | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts` |
| Staged evidence bytes stay in the private `0o700` directory as opaque `upload-<operationId>-<uuid>.part` files (`0o600`); the retry mark changes only `updated_at` on the operation row and never a path, mode, name, byte or log line; CLI output remains counts and operation UUIDs | Static + built CLI | `PASS` | `apps/api/src/evidence/evidence.service.ts`, `scripts/reconcile-evidence.test.mjs` |
| The one-off real-SDK probe used synthetic bytes and placeholder credentials against a loopback responder on `127.0.0.1` only; nothing was sent to R2 or any external host, and the script and its log are not committed | Local WSL2 | `PASS` | [04-reliability-dependability.md](./04-reliability-dependability.md) |
| Gitleaks (history and tree), AST SAST, Trivy IaC, dependency audit, SPDX license gate, negative blocking fixtures, container vulnerability gate | GitHub Actions `CI` on the exact commit | `PASS` (`Secrets, Static, Dependency, License & Blocking Fixtures` and the container-scan step of `F01 Containers, Nginx & Playwright Smoke` `success`) | PR #48, run [49118904125](https://github.com/KontentWave/qa-evidence-hub/actions/runs/49118904125) |

## Findings

No new security defect in first-party code. Treating unrecognized provider outcomes as uncertain is the fail-safe direction: it can only retain a quota reservation longer, never release one early (`LIM-P105-02` in [04-reliability-dependability.md](./04-reliability-dependability.md)).
