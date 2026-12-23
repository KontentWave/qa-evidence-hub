# 08 — Functional Correctness, Usability, and Accessibility (`P1-06` Frontend Retry & Post-Save Navigation Guard)

- **Run ID:** `20261223T142804Z-17f3701`
- **Reviewed baseline:** `17f3701`
- **Scope and limits:** `AC03` `@S1` browser retry UX (`408`/`429`/fallback), post-`201` confirmed state, keyboard focus management, and reload guidance.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| All `9/9` existing `P1-06` Cucumber scenarios (`7` `AC03` `@S1` + `2` `AC07` `@P1-06`, `73/73` steps) execute and pass unchanged | Cucumber.js + PostgreSQL `19.0` | `PASS` | `pnpm test:bdd:findings` |
| On HTTP `408`, HTTP `429`, and unexpected fallback responses, focus moves to `#finding-error-summary` (`role="alert"`, `tabIndex={-1}`), inputs and screenshot checkboxes remain locked with selections intact, and `"Retry saving finding"` provides safe manual retry | RTL + Nginx Playwright | `PASS` | `findings.spec.tsx`, `e2e/finding-management.spec.ts` |
| On valid `201`, `#finding-saved-summary` (`role="status"`, `aria-labelledby="finding-saved-heading"`, `tabIndex={-1}`, high-contrast `.status-banner--ready`) is committed and focused synchronously before navigation; `Tab` lands directly on `<a href={confirmedFindingPath}>Open saved finding</a>`, and `Enter` navigates via `GET` without repeating `POST` | RTL + Nginx Playwright | `PASS` | `create-finding-form.tsx`, `findings.spec.tsx`, `e2e/finding-management.spec.ts` |
| Human keyboard, visual, and screen-reader QA of finding pages (including retry, conflict, and saved-finding navigation fallback states) | Manual | `NOT VERIFIED` | Tracked under `VG-P106-01` (open for owner) |

## Findings

| ID | Type | Severity | State | Summary |
| :---- | :---- | :---- | :---- | :---- |
| `P106-RV-01` | Confirmed defect | Minor | `resolved` (`0d9fc40`, retained) | `>50`-screenshot selection limit messaging remains verified intact in `findings.spec.tsx`. |
| `VG-P106-01` | Verification gap | — | `open` (owner) | Human keyboard, visual, and screen-reader QA remains `NOT VERIFIED` until recorded by the owner. |
