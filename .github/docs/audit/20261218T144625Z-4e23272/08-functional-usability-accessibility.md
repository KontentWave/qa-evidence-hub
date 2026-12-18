# 08 — Functional Correctness, Usability, and Accessibility (`P1-06` Finding-Creation Retry Safety)

- **Run ID:** `20261218T144625Z-4e23272`
- **Reviewed baseline:** `4e23272`
- **Scope and limits:** `AC03` `@S1` scenarios, `CreateFindingForm` retry/conflict UX, keyboard focus management, and reload guidance.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| All `9` existing `P1-06` Cucumber scenarios (`7` `AC03` `@S1` + `2` `AC07` `@P1-06`) execute and pass unchanged (`73/73` steps) | Cucumber.js + PostgreSQL 19 | `PASS` | `pnpm test:bdd:findings` |
| Focus moves to `#finding-error-summary` (`role="alert"`, `tabIndex={-1}`) on uncertain save outcomes, `400` validation rejections, `409 FINDING_SUBMISSION_CONFLICT`, and archived-project `409`; submit button references `#finding-draft-storage-hint` via `aria-describedby` | RTL + Nginx Playwright | `PASS` | `findings.spec.tsx`, `e2e/finding-management.spec.ts` |
| Draft text and screenshot selections across paginated evidence remain intact on uncertain outcomes, locked against accidental edits until confirmed, and unlocked immediately after a confirmed `400` rejection | RTL + Nginx Playwright | `PASS` | `findings.spec.tsx`, `e2e/finding-management.spec.ts` |
| Reload behavior stated explicitly in UI hint (`#finding-draft-storage-hint`) and documentation: unsaved drafts and `submissionId` live in memory only and clear on reload; check project Findings after a reload before re-entering | RTL + static review | `PASS` | `create-finding-form.tsx`, `findings.spec.tsx` |
| Human keyboard, visual, and screen-reader review of the finding list, creation (including retry/conflict states), and detail pages | Manual | `NOT VERIFIED` | Tracked under `VG-P106-01` |

## Findings

| ID | Type | Severity | State | Summary |
| :---- | :---- | :---- | :---- | :---- |
| `P106-RV-01` | Confirmed defect | Minor | `resolved` (`0d9fc40`, retained) | `>50`-screenshot selection limit messaging verified intact in `findings.spec.tsx`. |
| `VG-P106-01` | Verification gap | — | `open` (owner) | Human keyboard, visual, and screen-reader QA remains `NOT VERIFIED` until performed by the owner. |
