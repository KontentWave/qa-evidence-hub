# 06 — Error Handling and Exceptions (`P1-05`)

- **Run ID:** `20261129T205456Z-ea265e7`
- **Reviewed baseline:** `ea265e7`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Distinct non-sensitive HTTP outcomes (`400` field validation, `401` unauthenticated, `403` Origin/CSRF, `404` missing/deleted, `409` archived/lease/quota/identity/integrity conflict, `413` `>10 MiB`, `503` recoverable storage/finalization failure with `operationId` & `evidenceId`) without echoing raw URLs, credentials, or provider internals | Static + Vitest unit + PG 19 integration | `PASS` | `apps/api/src/common/http-exception.filter.ts`, `apps/api/src/evidence/evidence.service.ts`, `apps/api/test/evidence-upload-recovery.spec.ts` |
| Pre-commit bug `P105-RV-02` (`response.headersSent` guard in `HttpExceptionFilter` + clean stream destroy on client disconnect during `GET /api/v1/evidence/:id/content`) fixed and verified | Static + Vitest unit | `PASS` | `apps/api/src/common/http-exception.filter.ts`, `apps/api/src/evidence/evidence.controller.ts` |
| Next.js forms distinguish validation failure, `401` login expiry, `403` CSRF refresh, `409` conflict, `413` size limit, and `503` recoverable upload operations | Vitest RTL + Nginx Playwright | `PASS` | `apps/web/src/components/capture-evidence-form.tsx`, `apps/web/src/app/evidence-capture.spec.tsx`, `e2e/screenshot-evidence.spec.ts` |

## Findings

None open.
