import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NotFoundException } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { validateApiEnv } from '../src/config/env.validation';
import { EVIDENCE_STORAGE_PORT } from '../src/evidence/evidence-storage.port';
import { EvidenceService } from '../src/evidence/evidence.service';
import type { FakeEvidenceStorageAdapter } from '../src/evidence/fake-evidence-storage.adapter';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const PROVISION_SCRIPT = path.join(REPO_ROOT, 'scripts', 'provision-owner.ts');
const RECONCILE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'reconcile-evidence.ts');
const APP_ORIGIN = 'http://127.0.0.1:8080';
const OWNER_A_LOGIN = 'owner.p107.delete.a@synthetic.invalid';
const OWNER_PASSWORD = 'SyntheticP107Delete!2026#Pass';

function applySetCookies(jar: Map<string, string>, header: string | string[] | undefined): void {
  if (!header) return;
  for (const raw of Array.isArray(header) ? header : [header]) {
    const [pair, ...attrs] = raw.split(';').map((s) => s.trim());
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const value = pair.slice(eq + 1);
    if (value === '' || attrs.some((a) => /^max-age=0$/i.test(a))) {
      jar.delete(pair.slice(0, eq));
    } else {
      jar.set(pair.slice(0, eq), value);
    }
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function runCli(
  scriptPath: string,
  args: readonly string[],
  stdinText: string,
  extraEnv: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdinText);
  });
}

async function expectPgError(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error: unknown) {
    const pgError = error as { code?: string };
    expect(pgError.code).toBe(code);
    return;
  }
  throw new Error(`Expected PostgreSQL error ${code}`);
}

interface AuthSession {
  readonly jar: Map<string, string>;
  readonly csrfToken: string;
}

describe('evidence-deletion integration (P1-07 AC08/AC07)', () => {
  let databaseUrl: string;
  let tmpRoot: string;
  let fakeDir: string;
  let tempDir: string;
  let app: NestExpressApplication;
  let pgClient: pg.Client;
  let storage: FakeEvidenceStorageAdapter;
  let pngBytes: Buffer;
  let ownerA: AuthSession;

  const server = () => app.getHttpServer();

  const mutate = (session: AuthSession, req: request.Test) =>
    req
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(session.jar))
      .set('X-CSRF-Token', session.csrfToken);

  const read = (session: AuthSession, url: string) =>
    request(server()).get(url).set('Cookie', cookieHeader(session.jar));

  function buildEnv() {
    return validateApiEnv({
      NODE_ENV: 'test',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      TRUST_PROXY: 'false',
      APP_ORIGIN,
      EVIDENCE_STORAGE_PROVIDER: 'fake',
      EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
      EVIDENCE_TEMP_DIR: tempDir,
      AUTH_LOGIN_IP_LIMIT: '1000',
      AUTH_LOGIN_ACCOUNT_LIMIT: '1000',
    });
  }

  async function bootApp(): Promise<NestExpressApplication> {
    const env = buildEnv();
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.register(env)],
    }).compile();
    const instance = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
    configureApp(instance, env, { mountSwaggerUi: false });
    await instance.init();
    return instance;
  }

  async function signIn(login: string, targetApp: NestExpressApplication = app): Promise<AuthSession> {
    const jar = new Map<string, string>();
    const csrfRes = await request(targetApp.getHttpServer()).get('/api/v1/auth/csrf');
    expect(csrfRes.status).toBe(200);
    applySetCookies(jar, csrfRes.headers['set-cookie']);
    const res = await request(targetApp.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfRes.body.csrfToken as string)
      .send({ loginIdentifier: login, password: OWNER_PASSWORD });
    expect(res.status).toBe(200);
    applySetCookies(jar, res.headers['set-cookie']);
    return { jar, csrfToken: res.body.csrfToken as string };
  }

  async function provisionOwner(login: string): Promise<void> {
    const res = await runCli(
      PROVISION_SCRIPT,
      ['provision', '--login', login, '--password-stdin'],
      `${OWNER_PASSWORD}\n`,
      { DATABASE_URL: databaseUrl },
    );
    expect(res.code).toBe(0);
  }

  async function createProjectAndSession(
    session: AuthSession,
    label: string,
  ): Promise<{ clientId: string; projectId: string; sessionId: string }> {
    const client = await mutate(session, request(server()).post('/api/v1/clients')).send({
      name: `${label} Client`,
    });
    expect(client.status).toBe(201);
    const project = await mutate(
      session,
      request(server()).post(`/api/v1/clients/${client.body.id}/projects`),
    ).send({ name: `${label} Project` });
    expect(project.status).toBe(201);
    const sess = await mutate(
      session,
      request(server()).post(`/api/v1/projects/${project.body.id}/sessions`),
    ).send({ purpose: `${label} Session`, startedAt: '2026-12-01T09:00:00Z' });
    expect(sess.status).toBe(201);
    return {
      clientId: client.body.id as string,
      projectId: project.body.id as string,
      sessionId: sess.body.id as string,
    };
  }

  async function uploadReadyScreenshot(
    session: AuthSession,
    projectId: string,
    sessionId: string,
    title: string,
  ): Promise<{ evidenceId: string; operationId: string; storageKey: string; byteSize: number }> {
    const res = await mutate(session, request(server()).post('/api/v1/evidence'))
      .field('projectId', projectId)
      .field('sessionId', sessionId)
      .field('title', title)
      .field('description', 'Sensitive QA note that must be erased')
      .field('sourceLabel', 'Checkout screen')
      .field('sourceUrl', 'https://staging.example.invalid/orders/42')
      .field('urlMode', 'full_path')
      .field('confirmedSanitizedUrl', 'https://staging.example.invalid/orders/42')
      .attach('file', pngBytes, { filename: 'sensitive-shot.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    const opRes = await pgClient.query<{ id: string; storage_key: string; byte_size: number }>(
      `SELECT o."id", o."storage_key", e."byte_size"
       FROM "evidence" e
       JOIN "evidence_upload_operations" o ON o."evidence_id" = e."id"
       WHERE e."id" = $1::uuid`,
      [res.body.id],
    );
    return {
      evidenceId: res.body.id as string,
      operationId: opRes.rows[0]!.id,
      storageKey: opRes.rows[0]!.storage_key,
      byteSize: Number(opRes.rows[0]!.byte_size),
    };
  }

  async function createFinding(
    session: AuthSession,
    projectId: string,
    sessionId: string,
    title: string,
    evidenceIds: string[] = [],
  ): Promise<string> {
    const res = await mutate(
      session,
      request(server()).post(`/api/v1/projects/${projectId}/findings`),
    ).send({
      submissionId: crypto.randomUUID(),
      originSessionId: sessionId,
      title,
      description: `Description for ${title}`,
      severity: 'High',
      steps: '1. Open screen',
      expectedResult: 'Correct total',
      actualResult: 'Wrong total',
      ...(evidenceIds.length > 0 ? { evidenceIds } : {}),
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }

  async function queryOwnerQuotaUsedBytes(): Promise<number> {
    const res = await pgClient.query<{ used: string }>(
      `SELECT (
         COALESCE((SELECT SUM("byte_size") FROM "evidence" WHERE "state" = 'Ready'), 0) +
         COALESCE((SELECT SUM("reserved_bytes") FROM "evidence_upload_operations" WHERE "status" IN ('PreReceipt', 'Pending', 'Failed', 'DeletionPending')), 0)
       )::text AS "used"`,
    );
    return Number(res.rows[0]!.used);
  }

  beforeAll(async () => {
    databaseUrl = process.env.DATABASE_URL ?? '';
    expect(databaseUrl).toMatch(/^postgres(ql)?:\/\//);
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qaeh-p107-delete-'));
    fakeDir = path.join(tmpRoot, 'fake-storage');
    tempDir = path.join(tmpRoot, 'temp-uploads');

    pngBytes = await sharp({
      create: { width: 40, height: 30, channels: 4, background: { r: 220, g: 50, b: 60, alpha: 1 } },
    })
      .png()
      .toBuffer();

    app = await bootApp();
    storage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);

    pgClient = new pg.Client({ connectionString: databaseUrl });
    await pgClient.connect();
  });

  afterAll(async () => {
    await pgClient?.end();
    await app?.close();
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    storage.resetStatsForTest();
    await fs.rm(fakeDir, { recursive: true, force: true });
    await fs.rm(tempDir, { recursive: true, force: true });
    await fs.mkdir(fakeDir, { recursive: true });
    await fs.mkdir(tempDir, { recursive: true });
    await pgClient.query(
      `TRUNCATE TABLE
        "evidence_links",
        "finding_events",
        "findings",
        "evidence_upload_attempts",
        "evidence_upload_operations",
        "evidence",
        "test_sessions",
        "projects",
        "clients",
        "auth_sessions",
        "owners"
       RESTART IDENTITY CASCADE`,
    );
    await provisionOwner(OWNER_A_LOGIN);
    ownerA = await signIn(OWNER_A_LOGIN);
  });

  it('enforces anonymous 401 denial, Origin + CSRF checks, owner/project isolation, and unfinished-upload boundary', async () => {
    const { projectId, sessionId } = await createProjectAndSession(ownerA, 'AuthZ');
    const uploaded = await uploadReadyScreenshot(ownerA, projectId, sessionId, 'Protected shot');

    // Anonymous requests return 401 without protected content
    const anonImpact = await request(server()).get(
      `/api/v1/evidence/${uploaded.evidenceId}/deletion-impact`,
    );
    expect(anonImpact.status).toBe(401);
    expect(anonImpact.headers['cache-control']).toContain('no-store');
    expect(JSON.stringify(anonImpact.body)).not.toContain('Protected shot');

    const anonDelete = await request(server())
      .post(`/api/v1/evidence/${uploaded.evidenceId}/delete`)
      .set('Origin', APP_ORIGIN)
      .send({
        projectId,
        expectedFindingCount: 0,
        expectedObservationCount: 0,
        expectedRetestCount: 0,
      });
    expect(anonDelete.status).toBe(401);

    // Missing Origin or CSRF token rejected with 403
    const noOrigin = await request(server())
      .post(`/api/v1/evidence/${uploaded.evidenceId}/delete`)
      .set('Cookie', cookieHeader(ownerA.jar))
      .set('X-CSRF-Token', ownerA.csrfToken)
      .send({
        projectId,
        expectedFindingCount: 0,
        expectedObservationCount: 0,
        expectedRetestCount: 0,
      });
    expect(noOrigin.status).toBe(403);

    const noCsrf = await request(server())
      .post(`/api/v1/evidence/${uploaded.evidenceId}/delete`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(ownerA.jar))
      .send({
        projectId,
        expectedFindingCount: 0,
        expectedObservationCount: 0,
        expectedRetestCount: 0,
      });
    expect(noCsrf.status).toBe(403);

    // Wrong projectId returns 404
    const wrongProject = await mutate(
      ownerA,
      request(server()).post(`/api/v1/evidence/${uploaded.evidenceId}/delete`),
    ).send({
      projectId: crypto.randomUUID(),
      expectedFindingCount: 0,
      expectedObservationCount: 0,
      expectedRetestCount: 0,
    });
    expect(wrongProject.status).toBe(404);

    // Different owner receives NotFoundException (enforced even under single-owner DB)
    const evidenceService = app.get(EvidenceService);
    const otherActor = {
      ownerId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      loginIdentifier: 'other.owner@synthetic.invalid',
      timezone: 'UTC',
    };
    await expect(
      evidenceService.getEvidenceDeletionImpact(otherActor, uploaded.evidenceId),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      evidenceService.deleteEvidence(otherActor, uploaded.evidenceId, {
        projectId,
        expectedFindingCount: 0,
        expectedObservationCount: 0,
        expectedRetestCount: 0,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);

    // Unfinished (Failed) evidence rejects Ready-deletion endpoints with 409 EVIDENCE_NOT_READY_FOR_DELETION
    storage.injectFault({ failNextPutOnce: 1 });
    const failedUpload = await mutate(ownerA, request(server()).post('/api/v1/evidence'))
      .field('projectId', projectId)
      .field('title', 'Unfinished shot')
      .attach('file', pngBytes, { filename: 'fail.png', contentType: 'image/png' });
    expect(failedUpload.status).toBe(503);
    const failedEvidenceId = failedUpload.body.evidenceId as string;
    const unfinishedImpact = await read(
      ownerA,
      `/api/v1/evidence/${failedEvidenceId}/deletion-impact`,
    );
    expect(unfinishedImpact.status).toBe(409);
    expect(unfinishedImpact.body.code).toBe('EVIDENCE_NOT_READY_FOR_DELETION');
    const unfinishedDelete = await mutate(
      ownerA,
      request(server()).post(`/api/v1/evidence/${failedEvidenceId}/delete`),
    ).send({
      projectId,
      expectedFindingCount: 0,
      expectedObservationCount: 0,
      expectedRetestCount: 0,
    });
    expect(unfinishedDelete.status).toBe(409);
    expect(unfinishedDelete.body.code).toBe('EVIDENCE_NOT_READY_FOR_DELETION');

    // Ready screenshot remains untouched
    expect(await storage.locate(uploaded.storageKey)).not.toBeNull();
  });

  it('rejects stale confirmation with 409 DELETION_IMPACT_CHANGED and serializes concurrent linking cleanly', async () => {
    const { projectId, sessionId } = await createProjectAndSession(ownerA, 'StaleAndConcurrent');
    const uploaded = await uploadReadyScreenshot(ownerA, projectId, sessionId, 'Shared shot');
    const baselineShot = await uploadReadyScreenshot(ownerA, projectId, sessionId, 'Baseline shot');
    const finding1 = await createFinding(ownerA, projectId, sessionId, 'Finding One', [
      uploaded.evidenceId,
    ]);
    const finding2 = await createFinding(ownerA, projectId, sessionId, 'Finding Two', [
      baselineShot.evidenceId,
    ]);
    const finding3 = await createFinding(ownerA, projectId, sessionId, 'Finding Three', [
      baselineShot.evidenceId,
    ]);

    const impactBefore = await read(
      ownerA,
      `/api/v1/evidence/${uploaded.evidenceId}/deletion-impact`,
    );
    expect(impactBefore.status).toBe(200);
    expect(impactBefore.body.affectedFindingCount).toBe(1);
    expect(impactBefore.body.affectedObservationCount).toBe(0);
    expect(impactBefore.body.affectedRetestCount).toBe(0);

    // Link finding2 before confirmation -> stale count (1) must fail with 409 DELETION_IMPACT_CHANGED
    const linkRes = await mutate(
      ownerA,
      request(server()).post(`/api/v1/projects/${projectId}/findings/${finding2}/evidence-links`),
    ).send({ evidenceIds: [uploaded.evidenceId] });
    expect([200, 201]).toContain(linkRes.status);

    const staleRes = await mutate(
      ownerA,
      request(server()).post(`/api/v1/evidence/${uploaded.evidenceId}/delete`),
    ).send({
      projectId,
      expectedFindingCount: 1,
      expectedObservationCount: 0,
      expectedRetestCount: 0,
    });
    expect(staleRes.status).toBe(409);
    expect(staleRes.body.code).toBe('DELETION_IMPACT_CHANGED');
    expect(staleRes.body.affectedFindingCount).toBe(2);
    expect(staleRes.body.affectedObservationCount).toBe(0);
    expect(staleRes.body.affectedRetestCount).toBe(0);
    expect(await storage.locate(uploaded.storageKey)).not.toBeNull();

    // Concurrent link(finding3) + delete(expectedFindingCount=2): PostgreSQL locks serialize them
    // cleanly so EITHER link commits first and delete gets 409 DELETION_IMPACT_CHANGED,
    // OR delete enters DeletionPending/Deleted first and link is rejected (never attaching to non-Ready)!
    const [concurrentLink, concurrentDelete] = await Promise.all([
      mutate(
        ownerA,
        request(server()).post(`/api/v1/projects/${projectId}/findings/${finding3}/evidence-links`),
      ).send({
        evidenceIds: [uploaded.evidenceId],
      }),
      mutate(ownerA, request(server()).post(`/api/v1/evidence/${uploaded.evidenceId}/delete`)).send(
        {
          projectId,
          expectedFindingCount: 2,
          expectedObservationCount: 0,
          expectedRetestCount: 0,
        },
      ),
    ]);

    const evStateRow = await pgClient.query<{ state: string }>(
      `SELECT "state"::text AS "state" FROM "evidence" WHERE "id" = $1::uuid`,
      [uploaded.evidenceId],
    );
    const linksAfter = await pgClient.query<{ finding_id: string }>(
      `SELECT "finding_id" FROM "evidence_links" WHERE "evidence_id" = $1::uuid`,
      [uploaded.evidenceId],
    );
    const linkedIds = linksAfter.rows.map((r) => r.finding_id);
    expect(linkedIds).toContain(finding1);
    expect(linkedIds).toContain(finding2);

    if (concurrentLink.status === 200 || concurrentLink.status === 201) {
      expect(concurrentDelete.status).toBe(409);
      expect(concurrentDelete.body.code).toBe('DELETION_IMPACT_CHANGED');
      expect(concurrentDelete.body.affectedFindingCount).toBe(3);
      expect(evStateRow.rows[0]!.state).toBe('Ready');
      expect(linkedIds).toContain(finding3);
    } else {
      expect([400, 409]).toContain(concurrentLink.status);
      expect(concurrentDelete.status).toBe(200);
      expect(concurrentDelete.body.state).toBe('Deleted');
      expect(evStateRow.rows[0]!.state).toBe('Deleted');
      expect(linkedIds).not.toContain(finding3);
    }
  });

  it('denies access immediately on DeletionPending, keeps dry-run read-only, retries after restart, erases metadata, releases quota once, and blocks resurrection', async () => {
    const { projectId, sessionId } = await createProjectAndSession(ownerA, 'FailureAndRestart');
    const uploaded = await uploadReadyScreenshot(ownerA, projectId, sessionId, 'Failure shot');
    const keepShot = await uploadReadyScreenshot(ownerA, projectId, sessionId, 'Keep shot');
    const finding1 = await createFinding(ownerA, projectId, sessionId, 'Finding A', [
      uploaded.evidenceId,
    ]);
    const finding2 = await createFinding(ownerA, projectId, sessionId, 'Finding B', [
      uploaded.evidenceId,
    ]);
    const finding3 = await createFinding(ownerA, projectId, sessionId, 'Finding C', [
      keepShot.evidenceId,
    ]);

    const quotaBefore = await queryOwnerQuotaUsedBytes();
    expect(quotaBefore).toBe(uploaded.byteSize + keepShot.byteSize);

    // Create a leftover temp staging file for this operation to verify deletion removes temp copies too
    const tempStagingFile = path.join(tempDir, `${uploaded.operationId}-leftover.part`);
    await fs.writeFile(tempStagingFile, Buffer.from('staged-copy'), { mode: 0o600 });

    // Inject provider delete failure -> DeletionPending with quota retained
    storage.injectFault({ failNextDelete: 1 });
    const firstDelete = await mutate(
      ownerA,
      request(server()).post(`/api/v1/evidence/${uploaded.evidenceId}/delete`),
    ).send({
      projectId,
      expectedFindingCount: 2,
      expectedObservationCount: 0,
      expectedRetestCount: 0,
    });
    expect(firstDelete.status).toBe(200);
    expect(firstDelete.body.state).toBe('DeletionPending');
    expect(firstDelete.body.quotaReleased).toBe(false);
    expect(firstDelete.body.deletedAt).toBeNull();

    // Quota is STILL retained while DeletionPending
    expect(await queryOwnerQuotaUsedBytes()).toBe(uploaded.byteSize + keepShot.byteSize);
    expect(await storage.locate(uploaded.storageKey)).not.toBeNull();

    // Immediate access denial on content endpoint & immediate denial on new links
    const contentWhilePending = await read(
      ownerA,
      `/api/v1/evidence/${uploaded.evidenceId}/content`,
    );
    expect([404, 409, 410]).toContain(contentWhilePending.status);
    expect(contentWhilePending.headers['cache-control']).toContain('no-store');
    expect(contentWhilePending.body?.length ?? 0).toBe(0);

    const linkWhilePending = await mutate(
      ownerA,
      request(server()).post(`/api/v1/projects/${projectId}/findings/${finding3}/evidence-links`),
    ).send({ evidenceIds: [uploaded.evidenceId] });
    expect([400, 409]).toContain(linkWhilePending.status);

    // Reconcile --dry-run must be strictly read-only
    const dryRun = await runCli(RECONCILE_SCRIPT, ['--dry-run', '--json'], '', {
      DATABASE_URL: databaseUrl,
      EVIDENCE_STORAGE_PROVIDER: 'fake',
      EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
      EVIDENCE_TEMP_DIR: tempDir,
      APP_ORIGIN,
    });
    expect(dryRun.code).toBe(0);
    expect(await storage.locate(uploaded.storageKey)).not.toBeNull();
    const stateAfterDryRun = await pgClient.query<{ state: string }>(
      `SELECT "state"::text AS "state" FROM "evidence" WHERE "id" = $1::uuid`,
      [uploaded.evidenceId],
    );
    expect(stateAfterDryRun.rows[0]!.state).toBe('DeletionPending');

    // Simulate process restart: boot a fresh NestJS app against the same DB & fake storage dir,
    // then fire concurrent retries of DELETE with just { projectId }!
    const restartedApp = await bootApp();
    try {
      const restartedSession = await signIn(OWNER_A_LOGIN, restartedApp);
      const [retry1, retry2] = await Promise.all([
        request(restartedApp.getHttpServer())
          .post(`/api/v1/evidence/${uploaded.evidenceId}/delete`)
          .set('Origin', APP_ORIGIN)
          .set('Cookie', cookieHeader(restartedSession.jar))
          .set('X-CSRF-Token', restartedSession.csrfToken)
          .send({ projectId }),
        request(restartedApp.getHttpServer())
          .post(`/api/v1/evidence/${uploaded.evidenceId}/delete`)
          .set('Origin', APP_ORIGIN)
          .set('Cookie', cookieHeader(restartedSession.jar))
          .set('X-CSRF-Token', restartedSession.csrfToken)
          .send({ projectId }),
      ]);
      expect(retry1.status).toBe(200);
      expect(retry2.status).toBe(200);
      expect(retry1.body.state).toBe('Deleted');
      expect(retry2.body.state).toBe('Deleted');
      expect(retry1.body.quotaReleased).toBe(true);
      expect(retry2.body.quotaReleased).toBe(true);
      expect(retry1.body.deletedAt).toBeTruthy();
      expect(retry2.body.deletedAt).toBe(retry1.body.deletedAt);

      // Duplicate repeat call on already-Deleted item converges idempotently
      const repeat = await request(restartedApp.getHttpServer())
        .post(`/api/v1/evidence/${uploaded.evidenceId}/delete`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(restartedSession.jar))
        .set('X-CSRF-Token', restartedSession.csrfToken)
        .send({ projectId });
      expect(repeat.status).toBe(200);
      expect(repeat.body.state).toBe('Deleted');
      expect(repeat.body.deletedAt).toBe(retry1.body.deletedAt);
    } finally {
      await restartedApp.close();
    }

    // Object and temporary copy are gone
    expect(await storage.locate(uploaded.storageKey)).toBeNull();
    await expect(fs.access(tempStagingFile)).rejects.toThrow();

    // Quota released exactly once (back to keepShot.byteSize, never negative or double-released)
    expect(await queryOwnerQuotaUsedBytes()).toBe(keepShot.byteSize);

    // Inspect raw DB tombstone and upload operation: sensitive metadata erased cleanly
    const evRow = await pgClient.query(
      `SELECT "id", "project_id", "state"::text AS "state", "deleted_at",
              "session_id", "title", "description", "source_label", "tags", "captured_at",
              "sanitized_url", "page_title", "viewport", "tested_browser", "body",
              "storage_key", "provider_file_id", "original_filename", "mime_type",
              "byte_size", "sha256", "pixel_width", "pixel_height"
       FROM "evidence"
       WHERE "id" = $1::uuid`,
      [uploaded.evidenceId],
    );
    const tombstone = evRow.rows[0]!;
    expect(tombstone.id).toBe(uploaded.evidenceId);
    expect(tombstone.project_id).toBe(projectId);
    expect(tombstone.state).toBe('Deleted');
    expect(tombstone.deleted_at).not.toBeNull();
    for (const col of [
      'session_id',
      'title',
      'description',
      'source_label',
      'captured_at',
      'sanitized_url',
      'page_title',
      'viewport',
      'tested_browser',
      'body',
      'storage_key',
      'provider_file_id',
      'original_filename',
      'mime_type',
      'byte_size',
      'sha256',
      'pixel_width',
      'pixel_height',
    ]) {
      expect(tombstone[col]).toBeNull();
    }
    expect(tombstone.tags).toEqual([]);

    const opRow = await pgClient.query(
      `SELECT "status"::text AS "status", "deleted_at", "completed_at",
              "validated_sha256", "validated_byte_size", "validated_mime_type", "reserved_bytes"
       FROM "evidence_upload_operations"
       WHERE "id" = $1::uuid`,
      [uploaded.operationId],
    );
    expect(opRow.rows[0]!.status).toBe('Deleted');
    expect(opRow.rows[0]!.deleted_at).not.toBeNull();
    expect(opRow.rows[0]!.completed_at).toBeNull();
    expect(opRow.rows[0]!.validated_sha256).toBeNull();
    expect(opRow.rows[0]!.validated_byte_size).toBeNull();
    expect(opRow.rows[0]!.validated_mime_type).toBeNull();
    expect(Number(opRow.rows[0]!.reserved_bytes)).toBe(0);

    // Both linked findings, statuses, history, and links survive; API responses contain zero erased content
    const f1Res = await read(ownerA, `/api/v1/projects/${projectId}/findings/${finding1}`);
    const f2Res = await read(ownerA, `/api/v1/projects/${projectId}/findings/${finding2}`);
    expect(f1Res.status).toBe(200);
    expect(f2Res.status).toBe(200);
    expect(f1Res.body.status).toBe('Open');
    expect(f2Res.body.status).toBe('Open');
    expect(f1Res.body.evidenceLinks[0].evidence.state).toBe('Deleted');
    expect(f1Res.body.evidenceLinks[0].evidence.title).toBeNull();
    expect(JSON.stringify(f1Res.body)).not.toContain('Failure shot');
    expect(JSON.stringify(f1Res.body)).not.toContain('Sensitive QA note');
    expect(JSON.stringify(f1Res.body)).not.toContain('sensitive-shot.png');

    // Anti-resurrection DB trigger rejects transitioning Deleted back to Ready or DeletionPending
    await expectPgError(
      pgClient.query(
        `UPDATE "evidence" SET "state" = 'Ready'::"evidence_state", "deleted_at" = NULL, "title" = 'Resurrected'
         WHERE "id" = $1::uuid`,
        [uploaded.evidenceId],
      ),
      '23514',
    );
    await expectPgError(
      pgClient.query(
        `UPDATE "evidence_upload_operations" SET "status" = 'Completed'::"upload_operation_status"
         WHERE "id" = $1::uuid`,
        [uploaded.operationId],
      ),
      'P0001',
    );
  });

  it('refuses to settle DeletionPending on an empty lookup while a late write is Uncertain, then settles cleanly once the late write lands', async () => {
    const { projectId, sessionId } = await createProjectAndSession(ownerA, 'LateWrite');
    const uploaded = await uploadReadyScreenshot(ownerA, projectId, sessionId, 'Late write shot');
    await createFinding(ownerA, projectId, sessionId, 'Late Write Finding', [uploaded.evidenceId]);

    // Simulate a DeletionPending operation whose sole upload attempt is Uncertain AND object has not landed yet
    await storage.delete(uploaded.storageKey);
    expect(await storage.locate(uploaded.storageKey)).toBeNull();

    await pgClient.query(
      `UPDATE "evidence_upload_operations"
       SET "status" = 'DeletionPending'::"upload_operation_status",
           "canceled_at" = CURRENT_TIMESTAMP,
           "reserved_bytes" = $2,
           "completed_at" = NULL
       WHERE "id" = $1::uuid`,
      [uploaded.operationId, uploaded.byteSize],
    );
    await pgClient.query(
      `UPDATE "evidence"
       SET "state" = 'DeletionPending'::"evidence_state"
       WHERE "id" = $1::uuid`,
      [uploaded.evidenceId],
    );
    // Replace Committed attempt with an unsettled Uncertain attempt (sole non-RejectedNoCommit attempt)
    await pgClient.query(
      `DELETE FROM "evidence_upload_attempts" WHERE "operation_id" = $1::uuid`,
      [uploaded.operationId],
    );
    await pgClient.query(
      `INSERT INTO "evidence_upload_attempts" ("id", "operation_id", "generation", "state", "settle_after")
       VALUES ($1, $2, 1, 'Uncertain'::"upload_attempt_state", CURRENT_TIMESTAMP + INTERVAL '5 minutes')`,
      [crypto.randomUUID(), uploaded.operationId],
    );

    // Retry while object is absent (empty lookup) MUST NOT settle or release quota!
    const blockedRetry = await mutate(
      ownerA,
      request(server()).post(`/api/v1/evidence/${uploaded.evidenceId}/delete`),
    ).send({ projectId });
    expect(blockedRetry.status).toBe(200);
    expect(blockedRetry.body.state).toBe('DeletionPending');
    expect(blockedRetry.body.quotaReleased).toBe(false);
    expect(await queryOwnerQuotaUsedBytes()).toBe(uploaded.byteSize);

    // Reconcile CLI must also refuse to settle an Uncertain attempt on an empty lookup
    const blockedReconcile = await runCli(RECONCILE_SCRIPT, ['--json'], '', {
      DATABASE_URL: databaseUrl,
      EVIDENCE_STORAGE_PROVIDER: 'fake',
      EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
      EVIDENCE_TEMP_DIR: tempDir,
      APP_ORIGIN,
    });
    expect(blockedReconcile.code).toBe(0);
    const stillPending = await pgClient.query<{ state: string }>(
      `SELECT "state"::text AS "state" FROM "evidence" WHERE "id" = $1::uuid`,
      [uploaded.evidenceId],
    );
    expect(stillPending.rows[0]!.state).toBe('DeletionPending');

    // Now the late write lands in storage -> reconcile CLI observes it, proves it committed,
    // deletes it, confirms absence, erases metadata, and releases quota once!
    await storage.writeRawObjectForTest(uploaded.storageKey, pngBytes, {
      sha256: crypto.createHash('sha256').update(pngBytes).digest('hex'),
      byteSize: pngBytes.length,
      mimeType: 'image/png',
    });

    const settledReconcile = await runCli(RECONCILE_SCRIPT, ['--json'], '', {
      DATABASE_URL: databaseUrl,
      EVIDENCE_STORAGE_PROVIDER: 'fake',
      EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
      EVIDENCE_TEMP_DIR: tempDir,
      APP_ORIGIN,
    });
    expect(settledReconcile.code).toBe(0);
    expect(await storage.locate(uploaded.storageKey)).toBeNull();
    expect(await queryOwnerQuotaUsedBytes()).toBe(0);

    const finalState = await pgClient.query<{ state: string; title: string | null }>(
      `SELECT "state"::text AS "state", "title" FROM "evidence" WHERE "id" = $1::uuid`,
      [uploaded.evidenceId],
    );
    expect(finalState.rows[0]!.state).toBe('Deleted');
    expect(finalState.rows[0]!.title).toBeNull();
  });

  it('settles deletion cleanly after a screenshot reached Ready via retry recovery from an Uncertain first attempt', async () => {
    const { projectId, sessionId } = await createProjectAndSession(ownerA, 'RetryRecoverDelete');

    // Attempt 1 writes object to storage then raises an uncertain write error (e.g. 503 after commit).
    storage.injectFault({ uncertainNextPutOnce: 1 });
    const firstUpload = await mutate(ownerA, request(server()).post('/api/v1/evidence'))
      .field('projectId', projectId)
      .field('sessionId', sessionId)
      .field('title', 'Retry-recovered screenshot')
      .attach('file', pngBytes, { filename: 'retry-recovered.png', contentType: 'image/png' });
    expect(firstUpload.status).toBe(503);
    const operationId = firstUpload.body.operationId as string;
    const evidenceId = firstUpload.body.evidenceId as string;
    const storageKey = `evidence/${operationId}`;
    expect(await storage.locate(storageKey)).not.toBeNull();

    // Retry (generation 2) reconciles the existing object without a second PUT -> marks Attempt 2
    // RejectedNoCommit and settles sole prior Attempt 1 as Committed, leaving evidence Ready.
    const retryRes = await mutate(
      ownerA,
      request(server()).post(`/api/v1/evidence/operations/${operationId}/retry`),
    ).attach('file', pngBytes, { filename: 'retry-recovered.png', contentType: 'image/png' });
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.id).toBe(evidenceId);
    expect(retryRes.body.state).toBe('Ready');

    const attemptsBeforeDelete = await pgClient.query<{ generation: number; state: string }>(
      `SELECT "generation", "state"::text AS "state"
       FROM "evidence_upload_attempts"
       WHERE "operation_id" = $1::uuid
       ORDER BY "generation" ASC`,
      [operationId],
    );
    expect(attemptsBeforeDelete.rows).toEqual([
      { generation: 1, state: 'Committed' },
      { generation: 2, state: 'RejectedNoCommit' },
    ]);

    const findingId = await createFinding(ownerA, projectId, sessionId, 'Retry-Recovered Finding', [
      evidenceId,
    ]);

    // Deleting the retry-recovered Ready screenshot must NOT deadlock in DeletionPending!
    const deleteRes = await mutate(
      ownerA,
      request(server()).post(`/api/v1/evidence/${evidenceId}/delete`),
    ).send({
      projectId,
      expectedFindingCount: 1,
      expectedObservationCount: 0,
      expectedRetestCount: 0,
    });
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.state).toBe('Deleted');
    expect(deleteRes.body.quotaReleased).toBe(true);
    expect(deleteRes.body.deletedAt).toBeTruthy();

    expect(await storage.locate(storageKey)).toBeNull();
    expect(await queryOwnerQuotaUsedBytes()).toBe(0);

    const findingAfter = await read(ownerA, `/api/v1/projects/${projectId}/findings/${findingId}`);
    expect(findingAfter.status).toBe(200);
    expect(findingAfter.body.status).toBe('Open');
    expect(findingAfter.body.evidenceLinks[0].evidence.state).toBe('Deleted');
    expect(findingAfter.body.evidenceLinks[0].evidence.title).toBeNull();
  });
});
