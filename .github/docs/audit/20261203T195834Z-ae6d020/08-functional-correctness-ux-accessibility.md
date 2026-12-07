# 08 — Functional Correctness, Usability, and Accessibility (`P1-05` Upload-Recovery Review Hardening)

- **Run ID:** `20261203T195834Z-ae6d020`
- **Reviewed baseline:** `ae6d020deac110fc5ef548bec91eab410a6305ab`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Retried upload after lease loss and concurrent stale-attempt failure reaches `Ready` with byte-identical PNG content and private `no-store`/`nosniff` retrieval | PG 19 integration + Cucumber BDD (`15/15`) | `PASS` | `apps/api/test/evidence-upload-recovery.spec.ts`, `pnpm test:bdd:evidence` |
| Browser screenshot capture, paste fallback, sanitized URL preview/confirm, retry/discard controls, and post-logout `/_next/image` + content denial remain green behind Nginx | Vitest/RTL (`21/21`) + Playwright Chromium (`4/4`) | `PASS` | `apps/web/src/app/evidence-capture.spec.tsx`, `e2e/screenshot-evidence.spec.ts` |

## Verification Gaps

- `VG-P101-02`: Physical owner desktop `Tab` focus & `Ctrl+P` print-preview confirmation remains `Pending owner sign-off`.
