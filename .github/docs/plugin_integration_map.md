# Backend Integration Map

> The filename is historical. This file maps the backend integration boundaries. The repository has no plugin system or hooks.

| Field | Value |
| --- | --- |
| Last updated | 2026-12-26T10:45 CET (+01:00) |
| Baseline | `186a90e` (`fix/p1-07-412-deletion-recovery` atop `db71ba9` PR `#70`) |
| Inspection scope | `apps/api/src/evidence/{evidence.service.ts,evidence.spec.ts,r2-evidence-storage.adapter.ts,fake-evidence-storage.adapter.ts}` (`executeProviderWriteAndFinalize`, `settleReconciledExistingAttempt`, `recordAttemptOutcomeAndDormantFail`, `markPreWriteRetryRejected`, `discardUploadOperation`, `canSettleDeletionPendingAttempts`, `reconcileUnresolvedOperations`), `apps/api/test/{evidence-deletion.spec.ts,evidence-upload-recovery.spec.ts}`, plus unchanged `apps/api/src/**`, `apps/web/**`, `packages/api-client/**`, `infra/nginx/default.conf`, `scripts/reconcile-evidence.ts` carried from `70f65b7`/`db71ba9` |
| Method | Direct source reads and local automated verification |
| Evidence level | **Inspected source + executed local tests** (Vitest, Cucumber.js, disposable PostgreSQL 19, fake storage, Nginx/Playwright, fresh-cache 4-image Trivy; see audit `20261226T094530Z-186a90e`). Hosted (VPS/R2/live SMS) behavior is **unverified**. |

Related ADRs: [001 Next/Nest/Postgres/VPS](./adr/001-next-nest-postgres-vps.md), [004 Private R2 evidence storage](./adr/004-private-r2-evidence-storage.md), [015 Phase 1 delivery profile](./adr/015-phase1-delivery-profile.md).

## 1. Runtime topology

```text
browser ──HTTPS──> nginx ──/api/v1/*──> api:3001 (NestJS) ──> PostgreSQL
                     │                         └──> EvidenceStoragePort ──> R2 (S3 API) | fake local dir
                     └──/ , /_next/*──> web:3000 (Next.js) ──SSR, INTERNAL_API_BASE_URL──> api:3001
```

- nginx routing ([default.conf](../../infra/nginx/default.conf)): `/api/v1/evidence` allows `client_max_body_size 11m` (10 MiB evidence plus the multipart envelope). `/api/v1/` and `/` allow `1m`. Static and image paths go to `web:3000`.
- The API sets the global prefix `api/v1`, a JSON body limit of `512kb`, a whitelist `ValidationPipe`, a global `HttpExceptionFilter`, and trust-proxy config from `TRUST_PROXY`. Swagger is mounted at `api/docs` outside production ([app.setup.ts](../../apps/api/src/app.setup.ts)).
- Bootstrap: `validateApiEnv(process.env)` → `AppModule.register(env)` → listen on `0.0.0.0:API_PORT` ([main.ts](../../apps/api/src/main.ts)).

## 2. Module and service-container bindings

`AppModule.register(env, options)` ([app.module.ts](../../apps/api/src/app.module.ts)) imports:

| Module | Providers / tokens | Exports | Depends on |
| --- | --- | --- | --- |
| `PrismaModule.register(env)` | `API_ENV` (useValue env), `PrismaService` | `API_ENV`, `PrismaService` | `DATABASE_*` env |
| `HealthModule` | `HealthService` | — | `PrismaService` |
| `AuthModule` | `AuthService`, `CsrfService`, `PasswordHasherService`, `LoginThrottlerService`, **`APP_GUARD` → `AuthAndCsrfGuard`** | the four services | `PrismaService`, `API_ENV` |
| `ClientsModule` | `ClientsService` | same | `PrismaService` |
| `ProjectsModule` | `ProjectsService` | same | `PrismaService` |
| `SessionsModule` | `SessionsService` | same | `PrismaService` |
| `EvidenceModule.register(env, options)` | `API_ENV` (re-provided), `EVIDENCE_MODULE_OPTIONS`, `EvidenceValidator` (factory), `TempUploadManager` (factory), **`EVIDENCE_STORAGE_PORT`** (factory), `EvidenceService` | `EvidenceService`, `EVIDENCE_STORAGE_PORT` | `PrismaService`, env |
| `FindingsModule` | `FindingsService` | same | `PrismaService` |
| `ReportsModule.register(env, options)` | `ReportBuilderService` | same | `PrismaService`, `EvidenceModule` (`EVIDENCE_STORAGE_PORT`), `API_ENV` |

Sources: [auth.module.ts](../../apps/api/src/auth/auth.module.ts), [evidence.module.ts](../../apps/api/src/evidence/evidence.module.ts), [prisma.module.ts](../../apps/api/src/prisma/prisma.module.ts), [reports.module.ts](../../apps/api/src/reports/reports.module.ts). `API_ENV` is a `Symbol` declared in [env.validation.ts](../../apps/api/src/config/env.validation.ts).

**Storage provider selection:** if `EVIDENCE_STORAGE_PROVIDER === 'fake'`, the factory returns `FakeEvidenceStorageAdapter({ storageDir: EVIDENCE_FAKE_STORAGE_DIR })`. Otherwise it returns `R2EvidenceStorageAdapter` built from `env.r2Config`. Validation defaults the provider to `r2` in production.

**Feature services never call each other through DI.** Each one talks directly to `PrismaService`; `ReportBuilderService` additionally injects `EVIDENCE_STORAGE_PORT` (exported by `EvidenceModule`) for read-only out-of-transaction object availability checks. The only other shared code is type imports (`AuthenticatedActor`) and DTO classes (see §7).

## 3. Routes and the global guard

Every route sits under `/api/v1`. The global `AuthAndCsrfGuard` ([auth.guard.ts](../../apps/api/src/auth/auth.guard.ts)) handles authentication and CSRF:

1. `@PublicHealth()` routes return early for GET, HEAD and OPTIONS, without setting cache headers.
2. Every other response gets `Cache-Control: private, no-store, no-transform` and `X-Content-Type-Options: nosniff`.
3. When `APP_ORIGIN` is `https://` and the request isn't secure, the guard rejects mutations, public routes, and anything from a trusted proxy with 403. Only internal SSR safe reads get through.
4. Non-`@Public()` routes require a valid `qaeh_session` cookie. Otherwise the guard returns 401. On success it sets `req.authenticatedActor` and `req.authenticatedSession`.
5. Mutations require `Origin` to equal `APP_ORIGIN` exactly and an `x-csrf-token` header. On pre-login CSRF routes the token is checked against the `qaeh_csrf_prelogin` cookie or an existing session. On all other routes it's checked against the session.

| Controller | Routes | Guard mode |
| --- | --- | --- |
| `auth` | `GET csrf`, `POST login`, `GET session`, `POST logout` | `csrf`/`login` are `@Public()` |
| `health` | `GET /`, `GET ready` | `@PublicHealth()` (class) |
| `clients` | `POST /`, `GET /`, `GET :clientId` | session + CSRF |
| `clients/:clientId/projects` | `POST /`, `GET /`, `GET :projectId` | session + CSRF |
| `projects/:projectId/sessions` | `POST /`, `GET /`, `GET :sessionId` | session + CSRF |
| evidence (root) | `POST evidence`, `POST evidence/operations/:operationId/retry`, `POST evidence/operations/:operationId/discard`, `GET projects/:projectId/evidence`, `GET evidence/:evidenceId`, `GET evidence/:evidenceId/content`, `GET evidence/:evidenceId/deletion-impact`, `POST evidence/:evidenceId/delete` | session + CSRF |
| `projects/:projectId/findings` | `POST /`, `GET /`, `GET :findingId`, `POST :findingId/evidence-links` | session + CSRF |
| `clients/:clientId/projects/:projectId/report` | `GET /` | session + CSRF |

Modules listed in the coverage gate but **not present** at baseline: `observations`, `retests`.

## 4. Synchronous and background work

There's no queue or message broker. All work runs in the request or inside the API process:

- `EvidenceService.onModuleInit` runs startup cleanup of staged uploads when `runStartupCleanup` is on (default true). Upload leases are renewed by a `setInterval` heartbeat that runs while an upload is active (`EVIDENCE_LEASE_*`). See [evidence.service.ts](../../apps/api/src/evidence/evidence.service.ts).
- An operator runs reconciliation out of process with [reconcile-evidence.ts](../../scripts/reconcile-evidence.ts). It loads the **compiled** `PrismaService` and `EvidenceService` from `dist` and calls `EvidenceService.reconcileUnresolvedOperations`. Procedure: [runbook.md](./runbook.md) "Operator Upload Reconciliation".
- Concurrency control uses PostgreSQL row, snapshot, and advisory locks. Login locks `owners WHERE singleton_key = true FOR UPDATE`. Upload reservation locks the owner row `FOR UPDATE` before quota and active-upload counts. `EvidenceService.settleReconciledExistingAttempt` locks `evidence_upload_operations FOR UPDATE` before updating `evidence_upload_attempts` (matching the global `owners -> projects -> evidence_upload_operations -> evidence_upload_attempts/evidence` lock hierarchy) and bounds prior-attempt promotion to `"generation" < $generation` so stale retries cannot promote newer `InFlight` attempts or deadlock on opposite row-lock order; all five quota-retention queries retain `reserved_bytes` for `PRECONDITION_412_ALREADY_COMMITTED`, `PRECONDITION_412_LOOKUP_FAILED`, `PRECONDITION_412_MISSING_HEAD`, `RECONCILED_EXISTING_OBJECT`, and `INTEGRITY_MISMATCH` alongside `InFlight`/`Uncertain`/`Committed`. `FindingsService.createFinding` acquires transaction-scoped `pg_advisory_xact_lock(hashtextextended(ownerId:submissionId, 0))` to serialize concurrent finding-creation replays per `(created_by, submission_id)` without blocking unrelated owner uploads, locks the active project, origin session, and sorted Ready evidence `FOR SHARE`, and loads the returned `FindingDetailDto` inside the same transaction via `tx.finding.findFirst` so a detail-read failure rolls back the entire creation. `EvidenceService.createRetryStagingFence` coordinates retry multipart staging and deletion across processes using two short `FOR SHARE` transactions on `evidence_upload_operations` around `fsPromises.open(..., 'wx', 0o600)` plus an `evidence_staging_leases` row renewed conditionally by heartbeat (aborting the stream immediately when `canceled_at` is set without extending canceled leases); no DB transaction is held across multipart streaming. `EvidenceService.deleteEvidence` locks the `evidence` row `FOR UPDATE` (serializing against `evidence_links` inserts that lock `evidence FOR SHARE`), rechecks ownership, project, state, and distinct impact counts before entering `DeletionPending` (returning `409 DELETION_IMPACT_CHANGED` if counts drifted), performs provider deletion and absence confirmation outside PostgreSQL transactions across both `storageKey` and `provider_file_id`, and verifies zero active `evidence_staging_leases`, in-process active files, and on-disk staging files inside the final `FOR UPDATE` settlement transaction before marking `Deleted`. `ReportBuilderService.buildProjectReport` reads client, project, sessions, findings, and linked evidence inside one `REPEATABLE READ READ ONLY` transaction and then probes storage object availability strictly outside the transaction using `EvidenceStoragePort.locate(storageKey, { signal })` bounded by a `1.5 s` per-item timeout and a `2.5 s` total budget.

## 5. Shared tables and constraints

Migrations: `20261118000000_baseline`, `20261121000000_owner_and_auth_sessions`, `20261123000000_engagement_context`, `20261129000000_evidence_and_upload_operations`, `20261215000000_findings_and_evidence_links`, `20261218000000_finding_submission_idempotency`, `20261224000000_ready_evidence_deletion`, `20261225000000_evidence_staging_leases`. If you add one, update the migration and table lists in the tests named in the repository memory and checked by CI.

| Table | Written by | Also read by | Key FKs / constraints |
| --- | --- | --- | --- |
| `owners` | provisioning CLI, auth | evidence (lock), all FKs | singleton unique index, `login_identifier` unique (+lower) |
| `auth_sessions` | auth | guard | FK owner `CASCADE`; `token_digest` unique |
| `clients` | clients | projects, sessions, evidence, findings, reports | — |
| `projects` | projects | sessions, evidence, findings, reports (`status` checked before writes) | FK client `RESTRICT` |
| `test_sessions` | sessions | evidence, findings, reports | unique `(project_id, id)` |
| `evidence` | evidence | findings (raw SQL), reports | composite FK `(project_id, session_id)` → session; unique `(project_id, id)`; partial unique `storage_key`; `20261224000000` permits controlled `Ready -> DeletionPending -> Deleted` transitions while enforcing minimal `Deleted` tombstones |
| `evidence_upload_operations` / `_attempts` | evidence | reconcile script | immutability trigger (`20261224000000` allows one-way `Completed -> DeletionPending -> Deleted` for Ready deletion); unique `evidence_id`, `storage_key`; attempts unique `(operation_id, generation)` |
| `evidence_staging_leases` | evidence | reconcile script | FK `operation_id` → `evidence_upload_operations` (`RESTRICT`); index `(operation_id, lease_expires_at)`; coordinates cross-process retry file creation vs `DeletionPending -> Deleted` settlement |
| `findings` | findings | reports | composite FK `(project_id, origin_session_id)`; unique `(project_id, id)`; unique `(created_by, submission_id)`; paired SHA-256 `submission_fingerprint` check; origin + submission immutability trigger |
| `finding_events` | findings | — | append-only trigger; one `created` event per finding |
| `evidence_links` | findings (raw SQL `INSERT`) | findings, evidence (impact counts), reports | composite FKs `(project_id, evidence_id)` and `(project_id, finding_id)`; unique `(finding_id, evidence_id)`; **insert trigger requires the evidence to be Ready** (`FOR SHARE`); immutable trigger |

Every FK except `auth_sessions.owner` uses `onDelete: Restrict`. The composite `(project_id, …)` FKs are what stop cross-project linking at the database level.

## 6. Configuration keys (API)

Validated in [env.validation.ts](../../apps/api/src/config/env.validation.ts):

- **Core:** `NODE_ENV`, `API_PORT`, `APP_ORIGIN`, `TRUST_PROXY`, `APP_VERSION` *(optional verified build label baked into `apps/api/Dockerfile` via `--build-arg APP_VERSION=...`; preserved by `compose.yaml`; report builder outputs `'unknown'` when absent)*
- **Database:** `DATABASE_URL`, `DATABASE_POOL_MAX`, `DATABASE_STATEMENT_TIMEOUT_MS`, `POSTGRES_MAX_CONNECTIONS`
- **Auth:** `AUTH_SESSION_TTL_SECONDS`, `AUTH_PASSWORD_SCRYPT_LN`, `AUTH_LOGIN_MAX_ATTEMPTS`, `AUTH_LOGIN_WINDOW_SECONDS`, `AUTH_LOGIN_BLOCK_SECONDS`, `AUTH_THROTTLE_MAX_KEYS`
- **Evidence:** `EVIDENCE_STORAGE_PROVIDER` (`r2`|`fake`), `EVIDENCE_FAKE_STORAGE_DIR`, `EVIDENCE_MAX_BYTES`, `EVIDENCE_MAX_PIXELS`, `EVIDENCE_DECODER_CONCURRENCY`, `EVIDENCE_TEMP_DIR`, `EVIDENCE_TEMP_MAX_BYTES`, `EVIDENCE_QUOTA_BYTES`, `EVIDENCE_MAX_ACTIVE_UPLOADS_PER_OWNER`, `EVIDENCE_LEASE_DURATION_MS`, `EVIDENCE_LEASE_HEARTBEAT_MS`, `EVIDENCE_DISCARD_AWAIT_INFLIGHT_MS`, `EVIDENCE_UNCERTAIN_WRITE_SETTLE_MS`
- **R2** (required when the provider is `r2`): `R2_ENDPOINT`, `R2_REGION`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`

Web: `INTERNAL_API_BASE_URL`. It's required in production and must be a bare http(s) origin. The dev default is `http://127.0.0.1:3001` ([api.ts](../../apps/web/src/lib/api.ts)).

## 7. API, signature and client contracts

- **OpenAPI → client:** [openapi.json](../../apps/api/openapi.json) feeds `openapi-typescript`, which generates `packages/api-client/src/generated/openapi.ts`, used through `openapi-fetch`. `pnpm --filter @qa-evidence-hub/api-client check` fails when the generated client drifts from the spec.
- **Web SSR:** [api.ts](../../apps/web/src/lib/api.ts) calls `INTERNAL_API_BASE_URL` with typed `client.GET('/api/v1/...')`. It forwards only `qaeh_session` as the `cookie` header. These are safe reads over internal HTTP.
- **Browser mutations** go same-origin through nginx. [browser-csrf.ts](../../apps/web/src/lib/browser-csrf.ts) fetches `/api/v1/auth/csrf` (`credentials: 'same-origin'`), then sends the result as `x-csrf-token`. Finding creation (`POST /api/v1/projects/:projectId/findings`) requires client-generated `CreateFindingDto.submissionId` (UUID, distinct from server-generated `finding.id`). `CreateFindingForm` ([create-finding-form.tsx](../../apps/web/src/components/create-finding-form.tsx)) retains `submissionId` and the submitted field/screenshot snapshot in React memory across HTTP `408`, HTTP `429`, network failures, `5xx` responses, unreadable `201` bodies, `403` CSRF refreshes, and unexpected non-validation retry responses (locking inputs against silent edits while unconfirmed and requiring explicit manual retry without automatic loops; reloading clears unsaved drafts because browser storage and logs are never used). On a valid `201`, `CreateFindingForm` marks the save confirmed synchronously (`confirmedFindingPathRef` + `flushSync`) before starting navigation, keeps the submit handler and all controls locked for that form instance's lifetime even if navigation stalls or fails, and focuses `#finding-saved-summary` with a keyboard-accessible `GET` link (`Open saved finding`) that never repeats the `POST`; `HttpExceptionFilter` ([http-exception.filter.ts](../../apps/api/src/common/http-exception.filter.ts)) preserves `FindingSubmissionConflictException` as `409 { code: 'FINDING_SUBMISSION_CONFLICT', ... }` distinct from archived-project `409 { code: 'CONFLICT', ... }`.
- **Storage port** ([evidence-storage.port.ts](../../apps/api/src/evidence/evidence-storage.port.ts)): `putOnce(storageKey, stream, mimeType, checksum, {byteSize, signal}) → StoredFile`, `locate(storageKey, options?: { signal?: AbortSignal })`, `read(providerFileId)`, `delete(providerFileId)`. Storage keys look like `evidence/<operationId>`. R2 error mapping is described in ADR 004 and the adapter spec.
- **Report & Ready deletion contracts:** `GET /api/v1/clients/:clientId/projects/:projectId/report` returns canonical Phase 1 severity/status counts (`Open`, `Awaiting Retest`, `Verified Fixed`, `Rejected`), verified `environment.applicationVersion` (`APP_VERSION` or explicit `'unknown'`), full project sessions/findings, and linked evidence availability (`available`, `unavailable`, `deletion_pending`, `deleted`) without exposing provider internals. `ReportEvidenceImage` ([report-evidence-image.tsx](../../apps/web/src/components/report-evidence-image.tsx)) and `ReportPrintControls` ([report-print-controls.tsx](../../apps/web/src/components/report-print-controls.tsx)) coordinate via a single shared `window` listener registry (`beforeprint` + `qaeh:report-image-sync`) and synchronous `flushSync` so unresolved screenshots display a print-visible `Evidence still loading` notice for both `Print report` and `Ctrl+P`, clear on load, and switch cleanly to `Evidence unavailable` on error without double-counting; `WorkspaceHeader` ([workspace-header.tsx](../../apps/web/src/components/workspace-header.tsx)) hides `.owner-meta` in print via `.no-print` and `@media print`. `GET /api/v1/evidence/:evidenceId/deletion-impact` returns distinct finding/observation/retest counts and `canDelete`; `POST /api/v1/evidence/:evidenceId/delete` requires confirmed counts and returns `409 { code: 'DELETION_IMPACT_CHANGED', ... }` (preserved by `HttpExceptionFilter`) if counts changed under lock.
- **Shared DTOs across modules:** `EmptyQueryDto` (from `health`) is used by auth, clients, projects, sessions, evidence, findings, and reports. `ProjectIdParamDto` (from `sessions`) is used by evidence and findings. `ClientIdParamDto` (from `clients`) is used by projects.

## 8. External dependencies

- **PostgreSQL** (`postgres:19-bookworm` in compose) through Prisma, plus raw SQL in auth, evidence and findings.
- **Cloudflare R2** through the S3-compatible API in `R2EvidenceStorageAdapter`. The bucket is private, and content is served only through `GET evidence/:evidenceId/content`. Live bucket contract checks are planned for P1-11/P1-12 and are **unverified**.
- **nginx** acts as the TLS and body-size front door. TLS and VPS hosting are planned (runbook) and **unverified**.

## 9. Risky couplings

1. **Findings bypass `EvidenceService`.** `FindingsService` reads `evidence` and inserts `evidence_links` with raw SQL. Link validity (Ready state, same project) is enforced only by database triggers and composite FKs, so changes to evidence states or the trigger must be checked against findings.
2. **Duplicated cookie name.** `SESSION_COOKIE_NAME = 'qaeh_session'` is defined separately in the API ([csrf.service.ts](../../apps/api/src/auth/csrf.service.ts)) and the web app ([api.ts](../../apps/web/src/lib/api.ts)). Renaming one breaks SSR authentication without any error.
3. **Body-size limits live in three places.** nginx allows `11m` for evidence and `1m` elsewhere, the API JSON limit is `512kb`, and `EVIDENCE_MAX_BYTES` plus the multipart envelope sets the upload limit. They must stay consistent.
4. **The reconcile script depends on compiled internals.** `scripts/reconcile-evidence.ts` loads `dist` `PrismaService` and `EvidenceService`. Renaming or changing the signature of `reconcileUnresolvedOperations` breaks the operator tool.
5. **DTO coupling across modules.** Controllers import parameter and query DTOs from sibling modules (§7). Moving or renaming those DTOs changes validation in several modules.
6. **`API_ENV` is provided twice.** Both `PrismaModule` and `EvidenceModule` provide it with the same `env` object. That's harmless today, but it diverges if either module is ever registered with a different env.
7. **HTTPS enforcement depends on `APP_ORIGIN` plus trust proxy.** An incorrect `TRUST_PROXY` setting can block valid traffic or treat a public proxy as an internal SSR peer.
8. **Ready evidence deletion serialization depends on the `evidence_links` trigger.** `EvidenceService.deleteEvidence` locks `evidence FOR UPDATE` while `evidence_links` inserts acquire `FOR SHARE` on `evidence` inside the DB trigger; modifying or removing that trigger breaks concurrent-link serialization and stale-impact detection (`409 DELETION_IMPACT_CHANGED`).
9. **ReportsModule reads across domain tables and probes `EVIDENCE_STORAGE_PORT`.** Schema changes to `clients`, `projects`, `test_sessions`, `findings`, `evidence_links`, or `evidence` affect `ReportBuilderService`'s repeatable-read snapshot queries directly.
