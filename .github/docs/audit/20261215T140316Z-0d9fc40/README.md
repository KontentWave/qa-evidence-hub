# Audit Run `20261215T140316Z-0d9fc40` — `P1-06` Findings and Reusable Same-Project Evidence Links

## 1. Context and Reviewed Baseline

- **Run ID:** `20261215T140316Z-0d9fc40`
- **Observation window:** `2026-12-15T13:26Z` – `2026-12-15T14:17Z` (local); exact-commit CI is observed on the pull request and is deliberately not embedded here.
- **Slice:** `P1-06` — `AC03` (`@S1`), `AC07` (finding page + finding CSRF scenario); milestone `S1` remains incomplete (`P1-07`).
- **Reviewed baseline:** `0d9fc40a31f5119119b595d28a82cafd7fbf4935` on `feat/p1-06-findings-evidence-links`, branched from `origin/main` `282b6cb` (after PRs `#48` and `#55`; no intervening `main` commits, no prior `P1-06` branch or PR). Working tree during verification: only the untracked, unrelated `.github/skills/` (preserved, not committed). Documentation for this run was committed after verification and contains no code change.
- **Environment:** WSL2 Ubuntu 22.04, 4 vCPU / 7 GiB; Node `v24.21.0` (host), `pnpm 12.21.0`, Docker `29.1.3`, Compose `v5.8.0`, PostgreSQL `19` (`postgres:19-bookworm@sha256:f8b82644...`, disposable `qaeh_test_*` projects via `scripts/test-db.sh`), Cucumber.js `13.3.0`, Playwright `1.66.0`, Vitest `5.1.2`, Prisma `7.10.1`. Fake evidence storage only; no live R2, no client data, no deployment, no Google Drive sync. The developer's database container and volumes were not touched.
- **Image digests:** the local `f01-containers` and Playwright runs build `--target runner` images and remove them afterwards, so no local digest is retained (`NOT RECORDED`); CI records the tested digests.
- **Applicable Audit areas:** 01, 08, 09, 12 (reports below); 04/06 reviewed inside 09/12 (transactions, rollback, error mapping); 02 via §5 timings; 03, 05, 07, 10, 11 limited to the CI wiring below (no new operational surface).

## 2. Changed Repository Paths (`38` code files `+6,337/-23` in `11fc42d`…`0d9fc40`, plus documentation)

- **Acceptance:** `specs/features/private-access.feature` (`@P1-06` finding-page Examples block and CSRF tag), `apps/api/cucumber.findings.mjs`, `apps/api/bdd/finding-management.steps.ts`, `apps/api/bdd/evidence-upload.steps.ts` (exports shared runtime helpers only), `scripts/verify-cucumber-executed.mjs` (+ test, `--expect-scenarios`), `package.json`, `apps/api/package.json`.
- **Database:** `apps/api/prisma/migrations/20261215000000_findings_and_evidence_links/migration.sql`, `apps/api/prisma/schema.prisma`; migration lists in `apps/api/test/health-readiness.integration.spec.ts`, `scripts/f01-containers.test.mjs`, `scripts/test-db-isolation.test.mjs`.
- **API:** `apps/api/src/findings/{findings.controller,findings.dto,findings.module,findings.service,findings.spec}.ts`, `apps/api/src/app.module.ts`, `apps/api/src/app.setup.ts` (JSON limit `512 kB`), `apps/api/openapi.json`, `packages/api-client/src/{index.ts,generated/openapi.ts}`.
- **Web:** `apps/web/app/clients/[clientId]/projects/[projectId]/findings/{page,new/page,[findingId]/page}.tsx`, project and session pages, `apps/web/src/components/{create-finding-form,evidence-picker,link-finding-evidence-form}.tsx`, `apps/web/src/lib/api.ts`, `apps/web/app/globals.css`, `apps/web/src/app/findings.spec.tsx`.
- **Tests/CI:** `apps/api/test/evidence-link.spec.ts`, `e2e/finding-management.spec.ts`, `.github/workflows/{ci,release}.yml`.
- **Docs:** this run, `.github/docs/audit/README.md`, `.github/docs/project_sheet.md`, `.github/docs/CHANGELOG.md` (`0.6.0`), `.github/docs/runbook.md` (BDD command row). No ADR change: the slice implements existing ADR-001/004/015 decisions.

## 3. As-Built Behavior and Deviations

- API: `POST/GET /api/v1/projects/:projectId/findings`, `GET …/:findingId`, `POST …/:findingId/evidence-links` (`200`, idempotent). Origin-session mismatch → `400 originSessionId sameProjectSession`; missing/foreign/non-Ready evidence → `400 evidenceIds readySameProjectEvidence`; archived project → `409`; route mismatch → `404`.
- Deviations from working defaults (none contradict the contract): `finding_status` has only `Open` (`P1-09` adds the rest with `ALTER TYPE`); `evidence_links.finding_id` is `NOT NULL` with a plain unique constraint until `P1-08`/`P1-09` add other targets; adding evidence to an existing finding writes no `FindingEvent` (the link row records creator and time); evidence selection is capped at `50` IDs per request; the JSON body limit is `512 kB`.

## 4. Review Findings and Dispositions

| ID | Area | Type | Severity | State | Summary |
| :---- | :---- | :---- | :---- | :---- | :---- |
| `P106-RV-01` | 08 | Confirmed defect | Minor | `resolved` (`0d9fc40`, retested) | Misleading message when more than `50` screenshots were selected. |
| `P106-RV-02` | 12 | Verification gap | Minor | `accepted limitation` — owner disposition pending | Two BDD outline `Then` steps check the API and SSR markup, not the rendered form's kept values; covered by RTL and Playwright. |
| `VG-P106-01` | 08 | Verification gap | — | `open` (owner) | Human keyboard/visual/screen-reader QA `NOT VERIFIED`. |
| `OBS-P106-01` | 12 | Observation | — | `open` | One transient `15 s` timeout of an unchanged `P1-05` unit test under coverage. |

No blockers. The independent review (separate agent, Audit areas 01/04/06/08/09/12) confirmed trigger/lock semantics, atomicity, parameterised SQL and the body-limit sizing. `P1-05`'s recorded disposition (`Pending owner sign-off`, `VG-P105-01`/`-02` live R2 `NOT VERIFIED`) is unchanged.

## 5. Category Reports

- [01-security.md](./01-security.md) · [08-functional-usability-accessibility.md](./08-functional-usability-accessibility.md) · [09-data-integrity-privacy-lifecycle.md](./09-data-integrity-privacy-lifecycle.md) (includes migration recovery notes) · [12-test-assurance.md](./12-test-assurance.md)

## 6. Coverage Matrix

| Requirement | Evidence | Result |
| :---- | :---- | :---- |
| `AC03` `@S1` (7 cases after outline expansion) | `pnpm test:bdd:findings` | `PASS` |
| `AC07` finding page anonymous redirect + finding CSRF (2 cases) | `pnpm test:bdd:findings`, `evidence-link.spec.ts`, Playwright | `PASS` |
| Composite FKs, uniqueness, Ready trigger, tombstone compatibility, rollback, snapshot stability, concurrency, quota/object counts | `evidence-link.spec.ts` (`11` cases) | `PASS` |
| Accessibility, kept inputs, older selections, owner-local time, escaping | `findings.spec.tsx` (`9` cases), `e2e/finding-management.spec.ts` | `PASS` (automated); human QA `NOT VERIFIED` |
| §5 timings (`500` findings / `2,000` evidence / `2,000` links) | one-off harness (below) | `PASS` (< `2 s`) |
| Exact-commit CI (four required checks) | PR | `NOT VERIFIED` here — observed on the PR |

## 7. Sanitized Validation Ledger (`0d9fc40`, local, `2026-12-15`)

| Command | Exit | Duration | Result |
| :---- | :---- | :---- | :---- |
| `pnpm verify:digests` | `0` | `0 s` | `PASS` |
| `pnpm verify:workflows` | `0` | `1 s` | `PASS` |
| `pnpm format:check` | `0` | `0 s` | `PASS` |
| `pnpm lint` | `0` | `11 s` | `PASS` |
| `pnpm typecheck` | `0` | `14 s` | `PASS` |
| `pnpm openapi:check` | `0` | `18 s` | `PASS` (zero client drift) |
| `pnpm test` | `0` | `83 s` | `PASS` — API `76`, web `30`, `node:test` `59` |
| `pnpm test:coverage` | `0` | `15 s` | `PASS` — `93.27%` lines / `87.46%` branches across `16` files; `findings.service.ts` `99.15%` / `100%` |
| `pnpm build` | `0` | `27 s` | `PASS` |
| `pnpm test:integration` | `0` | `117 s` | `PASS` — `43/43` in `6` files (`evidence-link.spec.ts` `11/11`) |
| `pnpm test:bdd:foundation` / `auth` / `engagement` / `evidence` | `0` each | `34`/`28`/`37`/`49 s` | `PASS` — `1`/`3`/`3`/`15` |
| `pnpm test:bdd:findings` | `0` | `39 s` | `PASS` — exactly `9/9` (`73` steps) |
| `pnpm test:infra` | `0` | `167 s` | `PASS` — digests, `test-db-isolation` `3/3`, `f01-containers` `1/1` (new tables present) |
| `pnpm test:e2e:foundation` | `0` | `63 s` | `PASS` — `5/5` through Nginx with production images (finding journey `12.5 s`) |
| `pnpm verify:security:secrets` | `0` | `13 s` | `PASS` (Gitleaks `0` leaks) |
| `pnpm verify:security:static` | `0` | `11 s` | `PASS` (`151` files, `0` HIGH/CRITICAL) |
| `pnpm verify:security:deps` | `0` | `3 s` | `PASS` |
| `pnpm verify:security:containers` | `0` | `92 s` | `PASS` (api, web, nginx, postgres); local Trivy cache/layers may lag — CI's fresh scan is authoritative |
| `pnpm verify:licenses` | `0` | `0 s` | `PASS` (`653` entries, `6` reviewed exceptions) |
| `pnpm test:gates:blocking` | `0` | `8 s` | `PASS` (`5/5`) |
| Red phase `pnpm test:bdd:findings` before implementation | `1` | — | `FAIL` as expected (`9` failed) |
| `prisma migrate diff --from-config-datasource --to-schema` | `0` | — | only pre-existing `updated_at` default convention |

**§5 timings** (local production Next build + Nest API, warm median of 5 / max; seeded `500` findings, `2,000` Ready evidence, `2,000` links): API findings list page 1 `14.3`/`18.3 ms`, page 10 `13.3`/`28.4 ms`, finding detail `8.9`/`21.9 ms`, evidence list `13.5`/`16.7 ms`; SSR findings list `45.5`/`110.7 ms`, finding detail `124.7`/`152.8 ms`, new-finding form `94.3`/`113.1 ms`, project page `104.9`/`121.0 ms`. Workstation figures, not VPS measurements; image loading and R2 transfer not measured.

**Manual QA:** no human session was run by the implementer. Keyboard focus to the error summary, `Tab` to the linked field reference with a visible outline, input and selection retention, older-evidence selection and logout denial were exercised by Playwright. Owner keyboard/visual/screen-reader check remains `VG-P106-01`.

## 8. Status Separation

- **Implementation:** complete for `P1-06` scope; excluded: reports, deliberate deletion, observations, retests, lifecycle changes, editing, advanced retrieval.
- **Local verification:** `PASS` (this ledger).
- **Exact-commit CI:** observed on the PR, not recorded here.
- **Owner acceptance:** `Pending owner sign-off`.
- **Production / real-data readiness:** `NOT READY` (`INSUFFICIENT EVIDENCE` until `F03`–`F04` and the §8 Audit verdict). `S1` is not complete.
