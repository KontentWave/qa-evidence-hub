# Backend Integration Map

> The filename is historical. This file maps the backend integration boundaries. The repository has no plugin system or hooks.

| Field | Value |
| --- | --- |
| Last updated | 2026-12-23T15:28 CET (+01:00) |
| Baseline | `17f3701` (`fix/p1-06-frontend-retry-navigation` atop `c9ca221`) |
| Inspection scope | `apps/api/src/**` modules, controllers, services, `common/http-exception.filter.ts`, `config/env.validation.ts`; `apps/api/prisma/schema.prisma` and migration index/trigger names through `20261218000000_finding_submission_idempotency`; `apps/web/src/components/{create-finding-form,evidence-picker}.tsx`; `apps/web/src/lib/{api,browser-csrf}.ts`; `packages/api-client/src/**`; `infra/nginx/default.conf`; `scripts/reconcile-evidence.ts` imports |
| Method | Direct source reads and local automated verification |
| Evidence level | **Inspected source + executed local tests** (Vitest, Cucumber.js, disposable PostgreSQL 19, fake storage, Nginx/Playwright; see audit `20261223T142804Z-17f3701`). Hosted (VPS/R2/live SMS) behavior is **unverified**. |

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

Sources: [auth.module.ts](../../apps/api/src/auth/auth.module.ts), [evidence.module.ts](../../apps/api/src/evidence/evidence.module.ts), [prisma.module.ts](../../apps/api/src/prisma/prisma.module.ts). `API_ENV` is a `Symbol` declared in [env.validation.ts](../../apps/api/src/config/env.validation.ts).

**Storage provider selection:** if `EVIDENCE_STORAGE_PROVIDER === 'fake'`, the factory returns `FakeEvidenceStorageAdapter({ storageDir: EVIDENCE_FAKE_STORAGE_DIR })`. Otherwise it returns `R2EvidenceStorageAdapter` built from `env.r2Config`. Validation defaults the provider to `r2` in production.

**Feature services never call each other through DI.** Each one talks directly to `PrismaService`. The only shared code is type imports (`AuthenticatedActor`) and DTO classes (see §7).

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
| evidence (root) | `POST evidence`, `POST evidence/operations/:operationId/retry`, `POST evidence/operations/:operationId/discard`, `GET projects/:projectId/evidence`, `GET evidence/:evidenceId`, `GET evidence/:evidenceId/content` | session + CSRF |
| `projects/:projectId/findings` | `POST /`, `GET /`, `GET :findingId`, `POST :findingId/evidence-links` | session + CSRF |

Modules listed in the coverage gate but **not present** at baseline: `observations`, `retests`, `reports`.

## 4. Synchronous and background work

There's no queue or message broker. All work runs in the request or inside the API process:

- `EvidenceService.onModuleInit` runs startup cleanup of staged uploads when `runStartupCleanup` is on (default true). Upload leases are renewed by a `setInterval` heartbeat that runs while an upload is active (`EVIDENCE_LEASE_*`). See [evidence.service.ts](../../apps/api/src/evidence/evidence.service.ts).
- An operator runs reconciliation out of process with [reconcile-evidence.ts](../../scripts/reconcile-evidence.ts). It loads the **compiled** `PrismaService` and `EvidenceService` from `dist` and calls `EvidenceService.reconcileUnresolvedOperations`. Procedure: [runbook.md](./runbook.md) "Operator Upload Reconciliation".
- Concurrency control uses PostgreSQL row and advisory locks. Login locks `owners WHERE singleton_key = true FOR UPDATE`. Upload reservation locks the owner row `FOR UPDATE` before quota and active-upload counts. `FindingsService.createFinding` acquires transaction-scoped `pg_advisory_xact_lock(hashtextextended(ownerId:submissionId, 0))` to serialize concurrent finding-creation replays per `(created_by, submission_id)` without blocking unrelated owner uploads, locks the active project, origin session, and sorted Ready evidence `FOR SHARE`, and loads the returned `FindingDetailDto` inside the same transaction via `tx.finding.findFirst` so a detail-read failure rolls back the entire creation.

## 5. Shared tables and constraints

Migrations: `20261118000000_baseline`, `20261121000000_owner_and_auth_sessions`, `20261123000000_engagement_context`, `20261129000000_evidence_and_upload_operations`, `20261215000000_findings_and_evidence_links`, `20261218000000_finding_submission_idempotency`. If you add one, update the migration and table lists in the tests named in the repository memory and checked by CI.

| Table | Written by | Also read by | Key FKs / constraints |
| --- | --- | --- | --- |
| `owners` | provisioning CLI, auth | evidence (lock), all FKs | singleton unique index, `login_identifier` unique (+lower) |
| `auth_sessions` | auth | guard | FK owner `CASCADE`; `token_digest` unique |
| `clients` | clients | projects, sessions, evidence, findings | — |
| `projects` | projects | sessions, evidence, findings (`status` checked before writes) | FK client `RESTRICT` |
| `test_sessions` | sessions | evidence, findings | unique `(project_id, id)` |
| `evidence` | evidence | findings (raw SQL) | composite FK `(project_id, session_id)` → session; unique `(project_id, id)`; partial unique `storage_key` |
| `evidence_upload_operations` / `_attempts` | evidence | reconcile script | immutability trigger; unique `evidence_id`, `storage_key`; attempts unique `(operation_id, generation)` |
| `findings` | findings | — | composite FK `(project_id, origin_session_id)`; unique `(project_id, id)`; unique `(created_by, submission_id)`; paired SHA-256 `submission_fingerprint` check; origin + submission immutability trigger |
| `finding_events` | findings | — | append-only trigger; one `created` event per finding |
| `evidence_links` | findings (raw SQL `INSERT`) | findings | composite FKs `(project_id, evidence_id)` and `(project_id, finding_id)`; unique `(finding_id, evidence_id)`; **insert trigger requires the evidence to be Ready**; immutable trigger |

Every FK except `auth_sessions.owner` uses `onDelete: Restrict`. The composite `(project_id, …)` FKs are what stop cross-project linking at the database level.

## 6. Configuration keys (API)

Validated in [env.validation.ts](../../apps/api/src/config/env.validation.ts):

- **Core:** `NODE_ENV`, `API_PORT`, `APP_ORIGIN`, `TRUST_PROXY`
- **Database:** `DATABASE_URL`, `DATABASE_POOL_MAX`, `DATABASE_STATEMENT_TIMEOUT_MS`, `POSTGRES_MAX_CONNECTIONS`
- **Auth:** `AUTH_SESSION_TTL_SECONDS`, `AUTH_PASSWORD_SCRYPT_LN`, `AUTH_LOGIN_MAX_ATTEMPTS`, `AUTH_LOGIN_WINDOW_SECONDS`, `AUTH_LOGIN_BLOCK_SECONDS`, `AUTH_THROTTLE_MAX_KEYS`
- **Evidence:** `EVIDENCE_STORAGE_PROVIDER` (`r2`|`fake`), `EVIDENCE_FAKE_STORAGE_DIR`, `EVIDENCE_MAX_BYTES`, `EVIDENCE_MAX_PIXELS`, `EVIDENCE_DECODER_CONCURRENCY`, `EVIDENCE_TEMP_DIR`, `EVIDENCE_TEMP_MAX_BYTES`, `EVIDENCE_QUOTA_BYTES`, `EVIDENCE_MAX_ACTIVE_UPLOADS_PER_OWNER`, `EVIDENCE_LEASE_DURATION_MS`, `EVIDENCE_LEASE_HEARTBEAT_MS`, `EVIDENCE_DISCARD_AWAIT_INFLIGHT_MS`, `EVIDENCE_UNCERTAIN_WRITE_SETTLE_MS`
- **R2** (required when the provider is `r2`): `R2_ENDPOINT`, `R2_REGION`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`

Web: `INTERNAL_API_BASE_URL`. It's required in production and must be a bare http(s) origin. The dev default is `http://127.0.0.1:3001` ([api.ts](../../apps/web/src/lib/api.ts)).

## 7. API, signature and client contracts

- **OpenAPI → client:** [openapi.json](../../apps/api/openapi.json) feeds `openapi-typescript`, which generates `packages/api-client/src/generated/openapi.ts`, used through `openapi-fetch`. `pnpm --filter @qa-evidence-hub/api-client check` fails when the generated client drifts from the spec.
- **Web SSR:** [api.ts](../../apps/web/src/lib/api.ts) calls `INTERNAL_API_BASE_URL` with typed `client.GET('/api/v1/...')`. It forwards only `qaeh_session` as the `cookie` header. These are safe reads over internal HTTP.
- **Browser mutations** go same-origin through nginx. [browser-csrf.ts](../../apps/web/src/lib/browser-csrf.ts) fetches `/api/v1/auth/csrf` (`credentials: 'same-origin'`), then sends the result as `x-csrf-token`. Finding creation (`POST /api/v1/projects/:projectId/findings`) requires client-generated `CreateFindingDto.submissionId` (UUID, distinct from server-generated `finding.id`). `CreateFindingForm` ([create-finding-form.tsx](../../apps/web/src/components/create-finding-form.tsx)) retains `submissionId` and the submitted field/screenshot snapshot in React memory across HTTP `408`, HTTP `429`, network failures, `5xx` responses, unreadable `201` bodies, `403` CSRF refreshes, and unexpected non-validation retry responses (locking inputs against silent edits while unconfirmed and requiring explicit manual retry without automatic loops; reloading clears unsaved drafts because browser storage and logs are never used). On a valid `201`, `CreateFindingForm` marks the save confirmed synchronously (`confirmedFindingPathRef` + `flushSync`) before starting navigation, keeps the submit handler and all controls locked for that form instance's lifetime even if navigation stalls or fails, and focuses `#finding-saved-summary` with a keyboard-accessible `GET` link (`Open saved finding`) that never repeats the `POST`; `HttpExceptionFilter` ([http-exception.filter.ts](../../apps/api/src/common/http-exception.filter.ts)) preserves `FindingSubmissionConflictException` as `409 { code: 'FINDING_SUBMISSION_CONFLICT', ... }` distinct from archived-project `409 { code: 'CONFLICT', ... }`.
- **Storage port** ([evidence-storage.port.ts](../../apps/api/src/evidence/evidence-storage.port.ts)): `putOnce(storageKey, stream, mimeType, checksum, {byteSize, signal}) → StoredFile`, `locate(storageKey)`, `read(providerFileId)`, `delete(providerFileId)`. Storage keys look like `evidence/<operationId>`. R2 error mapping is described in ADR 004 and the adapter spec.
- **Shared DTOs across modules:** `EmptyQueryDto` (from `health`) is used by auth, clients, projects, sessions, evidence and findings. `ProjectIdParamDto` (from `sessions`) is used by evidence and findings. `ClientIdParamDto` (from `clients`) is used by projects.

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
