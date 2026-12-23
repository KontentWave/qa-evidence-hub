# 04 — Reliability and Dependability (`P1-06` Frontend Retry & Post-Save Navigation Guard)

- **Run ID:** `20261223T142804Z-17f3701`
- **Reviewed baseline:** `17f3701`
- **Scope and limits:** browser duplicate-submission prevention across HTTP `408`, `429`, `5xx`, network drops, unreadable `201`, unexpected fallback responses, and slow/stalled/failing post-`201` navigation. Existing API and PostgreSQL idempotency guarantees (`c9ca221`) are unchanged and reverified via integration and BDD suites.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| First POST succeeds (`201`) server-side with lost confirmation, manual retry receives HTTP `408`, second manual retry forwards to API: all three browser requests send identical `submissionId` (`A, A, A`), identical form fields, and identical `evidenceIds`; original finding opens with `1` finding, `1` `Created` event, and `2` screenshot links | RTL + Nginx Playwright + PG `19.0` | `PASS` | `findings.spec.tsx`, `e2e/finding-management.spec.ts` |
| Same three-request replay sequence for HTTP `429` (`A, A, A`, identical payload & screenshot IDs, `1` finding, `1` `Created` event, `2` links) | RTL + Nginx Playwright + PG `19.0` | `PASS` | `findings.spec.tsx`, `e2e/finding-management.spec.ts` |
| Unexpected retry fallback responses (e.g., `422`, unstructured `400` on retry, `403` CSRF refresh during retry) retain the original `submissionId` and exact payload instead of clearing unresolved state; zero automatic retry loops | Static review + RTL | `PASS` | `create-finding-form.tsx`, `findings.spec.tsx` |
| Valid `201` sets `confirmedFindingPathRef.current` and commits disabled controls via `flushSync` synchronously before `navigateBrowser`; `finally` does not unlock Save; synchronous submit inside `onNavigate`, repeated clicks, Enter, and direct DOM form submission cannot trigger a second `POST` | RTL + Nginx Playwright | `PASS` | `create-finding-form.tsx`, `findings.spec.tsx`, `e2e/finding-management.spec.ts` |
| Navigation stalling or throwing synchronously leaves the form permanently confirmed and shows `<a href={confirmedFindingPath}>Open saved finding</a>`; opening the link issues `GET` only and never repeats `POST` | RTL + Nginx Playwright | `PASS` | `findings.spec.tsx`, `e2e/finding-management.spec.ts` |
| Mounting a fresh `CreateFindingForm` for a deliberate identical finding issues a distinct UUID `submissionId` | RTL | `PASS` | `findings.spec.tsx` |

## Findings

None open.
