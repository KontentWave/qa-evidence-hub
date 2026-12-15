# 08 — Functional Correctness, Usability and Accessibility (`P1-06`)

- **Run ID:** `20261215T140316Z-0d9fc40`
- **Reviewed baseline:** `0d9fc40`
- **Scope and limits:** `AC03` `@S1` behavior and the new finding pages. Automated browser checks use headless Chromium through Nginx; no screen-reader or human visual review was performed in this run.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| `AC03` `@S1`: Open finding with copied origin context, reopenable evidence and origin session, one creation event with owner and time; four incomplete submissions rejected atomically with the identified field; cross-project evidence rejected; screenshot reused on two findings with repeated (including concurrent) requests leaving one link per pair and no new provider object | Cucumber.js `9/9` | `PASS` | `pnpm test:bdd:findings` |
| Validation: trimmed required text, `200`/`20,000` limits (`20,000` multibyte characters accepted), severity `Critical`/`High`/`Medium`/`Low` only, UUID and distinct-ID checks, `1..50` evidence IDs, stable `fieldErrors` | Integration + unit | `PASS` | `evidence-link.spec.ts`, `findings.spec.ts` |
| Ready screenshots from another session of the same project or project-wide are accepted; missing, foreign, `Failed` and `Pending` items reject the whole (mixed) selection on create and on add | Integration | `PASS` | `evidence-link.spec.ts` |
| Stable newest-first pagination (`50`/page, microsecond keyset cursor; a finding created after page one does not shift page two); older sessions and evidence reachable from the forms and the session page | Integration, RTL, Playwright (`51` captures, selection on page 2) | `PASS` | `evidence-link.spec.ts`, `findings.spec.tsx`, `e2e/finding-management.spec.ts` |
| Labels on every control; focused error summary whose links target the invalid controls (`#finding-*`), `aria-invalid` on them, keyboard `Tab` from the summary reaches the link with a visible (non-`none`) outline; entered values and selections across pages kept after client- and server-side failures; escaped text (`<script>` title renders as text); owner-local times (`Europe/Bratislava`) | RTL + Playwright | `PASS` | `findings.spec.tsx`, `e2e/finding-management.spec.ts` |
| Errors distinguish validation, expired login (`401` → `/login`), CSRF/origin refresh (`403`), archived project (`409`), missing project (`404`) and connectivity | RTL | `PASS` | `findings.spec.tsx` |

## Findings

| ID | Type | Severity | State | Summary |
| :---- | :---- | :---- | :---- | :---- |
| `P106-RV-01` | Confirmed defect | Minor | `resolved` (`0d9fc40`) | Selecting more than `50` screenshots produced a misleading "select at least one" / "not Ready" message. Both forms now block it client-side and map `arrayMaxSize` to "Select at most 50 screenshots". Regression test added. |
| `VG-P106-01` | Verification gap | — | `open` (owner) | Human keyboard, visual and screen-reader QA of the three finding pages is `NOT VERIFIED` in this run; automated headless checks only. |
