# 06 — Error Handling and Exceptions (`P1-06` Frontend Retry & Post-Save Navigation Guard)

- **Run ID:** `20261223T142804Z-17f3701`
- **Reviewed baseline:** `17f3701`
- **Scope and limits:** HTTP status classification, safe user-facing messages, error-vs-confirmed boundary isolation, and retry recovery in `apps/web/src/components/create-finding-form.tsx`.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Explicit safe messages for `408` (timeout), `429` (too many requests / rate limit), `5xx`, unreadable `201`, connection loss, and unexpected fallback statuses all explain uncertainty, in-memory retention, and manual retry with the same submission ID | Static review + RTL + Playwright | `PASS` | `create-finding-form.tsx`, `findings.spec.tsx`, `e2e/finding-management.spec.ts` |
| Confirmed `400` field-validation errors unlock controls for correction; `409 FINDING_SUBMISSION_CONFLICT` stays distinct from archived-project `409 CONFLICT` with explicit `"Start a new finding submission"` recovery | Static review + RTL | `PASS` | `create-finding-form.tsx`, `findings.spec.tsx` |
| `navigateBrowser` calls on `201` and `401` are wrapped in isolated `try/catch` blocks so navigation errors never enter the POST `catch` block, never revert confirmed state to an error/retry state, and never swallow user guidance | Static review + RTL | `PASS` | `create-finding-form.tsx`, `findings.spec.tsx` |

## Findings

None open.
