# 08 — Functional Correctness, Usability, and Accessibility (`P1-05`)

- **Run ID:** `20261129T205456Z-ea265e7`
- **Reviewed baseline:** `ea265e7`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Exact byte-for-byte PNG & JPEG storage and private retrieval, exact `10,485,760`-byte and `25,000,000`-pixel boundaries, and rejection of SVG/HTML/ELF/PDF/truncated/corrupt images before provider write | Vitest unit + PG 19 integration + Cucumber BDD (`14/14` `@S1`) | `PASS` | `apps/api/src/evidence/evidence-validator.spec.ts`, `apps/api/bdd/evidence-upload.steps.ts`, `specs/features/evidence-upload.feature` |
| File selection + clipboard paste (`onPaste` & `navigator.clipboard.read`) with ordinary file-chooser fallback when Clipboard API is unavailable | Vitest RTL + Cucumber BDD + Nginx Playwright | `PASS` | `apps/web/src/components/capture-evidence-form.tsx`, `apps/web/src/app/evidence-capture.spec.tsx`, `e2e/screenshot-evidence.spec.ts` |
| Privacy reminder, target project/session confirmation, live URL preview (`full_path`, `origin_only`, `omit`) + confirmation, `Europe/Bratislava` timestamps, and zero invented tested URL/browser values | Vitest RTL + Cucumber BDD + Nginx Playwright | `PASS` | `apps/web/src/components/{capture-evidence-form,evidence-list}.tsx`, `apps/api/bdd/evidence-upload.steps.ts`, `e2e/screenshot-evidence.spec.ts` |
| Accessible labels, `role="status" aria-live="polite"` upload/recovery announcements, `#evidence-error-summary` (`role="alert" tabIndex={-1}`) focus on failure, preserved safe inputs, cleared raw URLs on failure, and `@media print` `break-inside: avoid` figures | Vitest RTL + Nginx Playwright | `PASS` | `apps/web/app/globals.css`, `apps/web/src/app/evidence-capture.spec.tsx`, `e2e/screenshot-evidence.spec.ts` |

## Verification Gaps

- `VG-P101-02`: Physical owner desktop `Tab` & `Ctrl+P` print-preview confirmation remains `Pending owner sign-off`.
