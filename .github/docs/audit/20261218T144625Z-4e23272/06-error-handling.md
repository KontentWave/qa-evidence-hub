# 06 — Error Handling and Exceptions (`P1-06` Finding-Creation Retry Safety)

- **Run ID:** `20261218T144625Z-4e23272`
- **Reviewed baseline:** `4e23272`
- **Scope and limits:** `FindingSubmissionConflictException` preservation in `HttpExceptionFilter` and client classification of recoverable vs terminal responses.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| `HttpExceptionFilter` preserves `FindingSubmissionConflictException` as `409 { code: "FINDING_SUBMISSION_CONFLICT", message: "This finding submission ID was already used with different finding details or in another project." }` with `no-store` and `nosniff`, while plain `ConflictException` (archived project) continues to return `409 { code: "CONFLICT", message: "Request conflicts with current resource state." }` | Unit + PostgreSQL 19 integration | `PASS` | `apps/api/src/common/http-exception.filter.ts`, `findings.spec.ts`, `evidence-link.spec.ts` |
| Missing or malformed `submissionId` returns `400 BAD_REQUEST` with `fieldErrors` on `submissionId` (`isUuid`) and zero database queries | Unit + PostgreSQL 19 integration | `PASS` | `findings.dto.ts`, `findings.service.ts`, `findings.spec.ts`, `evidence-link.spec.ts` |
| `CreateFindingForm` distinguishes uncertain outcomes (network drop, `>=500`, unreadable `201` -> retains `submissionId` + offers `Retry saving finding`), confirmed pre-write rejections (`400`, `404` -> unlocks fields for editing), CSRF expiry (`403` -> clears cached token), `401` (`-> /login`), `409 FINDING_SUBMISSION_CONFLICT` (distinct message + explicit `"Start a new finding submission"` button), and archived-project `409 CONFLICT` | RTL | `PASS` | `apps/web/src/components/create-finding-form.tsx`, `apps/web/src/app/findings.spec.tsx` |

## Findings

None open.
