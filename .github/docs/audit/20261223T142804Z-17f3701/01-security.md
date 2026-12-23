# 01 — Security (`P1-06` Frontend Retry & Post-Save Navigation Guard)

- **Run ID:** `20261223T142804Z-17f3701`
- **Reviewed baseline:** `17f3701`
- **Scope and limits:** client-side path construction, CSRF refresh preservation, expired-login handling, and in-memory-only draft privacy in `apps/web/src/components/create-finding-form.tsx`. API auth/CSRF guards (`apps/api/src/auth/`) and Nginx config (`infra/nginx/default.conf`) are unchanged.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Post-`201` navigation target builds a relative same-origin path with `encodeURIComponent` on `clientId`, `projectId`, and trimmed `createdId`, preventing path traversal or open redirect | Static review + RTL + Playwright | `PASS` | `create-finding-form.tsx`, `findings.spec.tsx`, `e2e/finding-management.spec.ts` |
| `401` preserves expired-login redirect to `/login` (with isolated `try/catch`); `403` clears the cached CSRF token and refreshes it on the next submit while preserving any unresolved `submissionId` | Static review + RTL | `PASS` | `create-finding-form.tsx`, `findings.spec.tsx` |
| Draft values and `submissionId` stay strictly in React memory with zero writes to `localStorage`/`sessionStorage` (`Storage.prototype.setItem`) and zero `console.log`/`warn`/`error` calls across `5xx`, network drop, unreadable `201`, `408`, and `429` | Static review + RTL | `PASS` | `findings.spec.tsx` |
| `pnpm verify:security:secrets` (Gitleaks git history + working tree) and `pnpm verify:security:static` (AST SAST + Trivy IaC) | Local Docker + static | `PASS` | `0` leaks, `0` HIGH/CRITICAL findings |

## Findings

None open in Area 01.
