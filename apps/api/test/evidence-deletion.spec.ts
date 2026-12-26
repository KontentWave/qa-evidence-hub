import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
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
import {
  StoragePreconditionFailedError,
  StorageUncertainWriteError,
} from '../src/evidence/r2-evidence-storage.adapter';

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

  function buildEnv(extra: Record<string, string> = {}) {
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
      ...extra,
    });
  }

  async function bootApp(extra: Record<string, string> = {}): Promise<NestExpressApplication> {
    const env = buildEnv(extra);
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

  it('recovers from a failed pre-write locate on retry after a definitively rejected upload without deadlocking deletion or reconciliation', async () => {
    const { projectId, sessionId } = await createProjectAndSession(ownerA, 'PreWriteLookupRejected');

    // 1. Definitively rejected initial upload (Attempt 1 -> RejectedNoCommit, quota released).
    storage.injectFault({ failNextPutOnce: 1 });
    const firstRes = await mutate(ownerA, request(server()).post('/api/v1/evidence'))
      .field('projectId', projectId)
      .field('sessionId', sessionId)
      .field('title', 'Sensitive rejected-then-lookup-failed shot')
      .field('description', 'Secret QA description')
      .attach('file', pngBytes, { filename: 'secret-shot.png', contentType: 'image/png' });
    expect(firstRes.status).toBe(503);
    const operationId = firstRes.body.operationId as string;
    const evidenceId = firstRes.body.evidenceId as string;
    const storageKey = `evidence/${operationId}`;
    expect(await storage.locate(storageKey)).toBeNull();

    // 2. Retry fails during pre-write storage.locate before any PUT is issued.
    storage.injectFault({ failNextLocate: 1 });
    const failedLocateRetry = await mutate(
      ownerA,
      request(server()).post(`/api/v1/evidence/operations/${operationId}/retry`),
    ).attach('file', pngBytes, { filename: 'secret-shot.png', contentType: 'image/png' });

    expect(failedLocateRetry.status).toBe(503);
    expect(failedLocateRetry.body.code).toBe('STORAGE_UNAVAILABLE');
    expect(failedLocateRetry.body.operationId).toBe(operationId);
    expect(failedLocateRetry.body.evidenceId).toBe(evidenceId);

    // Attempt 2 must be recorded as RejectedNoCommit (never stranded InFlight) and lease cleared immediately.
    const attemptsAfterLookupFail = await pgClient.query<{ generation: number; state: string }>(
      `SELECT "generation", "state"::text AS "state"
       FROM "evidence_upload_attempts"
       WHERE "operation_id" = $1::uuid
       ORDER BY "generation" ASC`,
      [operationId],
    );
    expect(attemptsAfterLookupFail.rows).toEqual([
      { generation: 1, state: 'RejectedNoCommit' },
      { generation: 2, state: 'RejectedNoCommit' },
    ]);

    const opAfterLookupFail = await pgClient.query<{
      status: string;
      lease_expires_at: Date | null;
      reserved_bytes: string;
    }>(
      `SELECT "status"::text AS "status", "lease_expires_at", "reserved_bytes"::text AS "reserved_bytes"
       FROM "evidence_upload_operations"
       WHERE "id" = $1::uuid`,
      [operationId],
    );
    expect(opAfterLookupFail.rows[0]!.status).toBe('Failed');
    expect(opAfterLookupFail.rows[0]!.lease_expires_at).toBeNull();
    expect(Number(opAfterLookupFail.rows[0]!.reserved_bytes)).toBe(0);

    // 3. Immediate retry (without waiting for lease expiry!) recovers the same screenshot to Ready.
    const recoveryRetry = await mutate(
      ownerA,
      request(server()).post(`/api/v1/evidence/operations/${operationId}/retry`),
    ).attach('file', pngBytes, { filename: 'secret-shot.png', contentType: 'image/png' });
    expect(recoveryRetry.status).toBe(200);
    expect(recoveryRetry.body.id).toBe(evidenceId);
    expect(recoveryRetry.body.state).toBe('Ready');
    expect(await queryOwnerQuotaUsedBytes()).toBe(pngBytes.length);

    // 4. Link finding and delete: must settle to Deleted cleanly (not stuck in DeletionPending!).
    const findingId = await createFinding(ownerA, projectId, sessionId, 'PreWrite Lookup Finding', [
      evidenceId,
    ]);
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

    // Single tombstone with sensitive metadata erased; finding & link preserved.
    const tombstoneCount = await pgClient.query<{ count: number; title: string | null; description: string | null }>(
      `SELECT COUNT(*)::int AS "count", MAX("title") AS "title", MAX("description") AS "description"
       FROM "evidence" WHERE "id" = $1::uuid AND "state" = 'Deleted'`,
      [evidenceId],
    );
    expect(tombstoneCount.rows[0]).toEqual({ count: 1, title: null, description: null });

    const findingAfter = await read(ownerA, `/api/v1/projects/${projectId}/findings/${findingId}`);
    expect(findingAfter.status).toBe(200);
    expect(findingAfter.body.evidenceLinks[0].evidence.state).toBe('Deleted');
    expect(JSON.stringify(findingAfter.body)).not.toContain('Sensitive rejected-then-lookup-failed');

    // Restart, repeated deletion, and reconciliation all stay clean and idempotent.
    const restartedApp = await bootApp();
    try {
      const restartedSession = await signIn(OWNER_A_LOGIN, restartedApp);
      const repeatDelete = await request(restartedApp.getHttpServer())
        .post(`/api/v1/evidence/${evidenceId}/delete`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(restartedSession.jar))
        .set('X-CSRF-Token', restartedSession.csrfToken)
        .send({ projectId });
      expect(repeatDelete.status).toBe(200);
      expect(repeatDelete.body.state).toBe('Deleted');
      expect(repeatDelete.body.deletedAt).toBe(deleteRes.body.deletedAt);
    } finally {
      await restartedApp.close();
    }

    const reconcileRes = await runCli(RECONCILE_SCRIPT, ['--json'], '', {
      DATABASE_URL: databaseUrl,
      EVIDENCE_STORAGE_PROVIDER: 'fake',
      EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
      EVIDENCE_TEMP_DIR: tempDir,
      APP_ORIGIN,
    });
    expect(reconcileRes.code).toBe(0);
    expect(await queryOwnerQuotaUsedBytes()).toBe(0);
  });

  it('recovers from a failed pre-write locate on retry after an original Uncertain write whose object exists, preserving Attempt 1 and its quota reservation', async () => {
    const { projectId, sessionId } = await createProjectAndSession(ownerA, 'PreWriteLookupUncertain');

    // 1. Original upload commits to storage then raises an Uncertain write error.
    storage.injectFault({ uncertainNextPutOnce: 1 });
    const firstRes = await mutate(ownerA, request(server()).post('/api/v1/evidence'))
      .field('projectId', projectId)
      .field('sessionId', sessionId)
      .field('title', 'Sensitive uncertain-then-lookup-failed shot')
      .attach('file', pngBytes, { filename: 'uncertain-shot.png', contentType: 'image/png' });
    expect(firstRes.status).toBe(503);
    const operationId = firstRes.body.operationId as string;
    const evidenceId = firstRes.body.evidenceId as string;
    const storageKey = `evidence/${operationId}`;
    expect(await storage.locate(storageKey)).not.toBeNull();
    expect(await queryOwnerQuotaUsedBytes()).toBe(pngBytes.length);

    // 2. Retry fails during pre-write storage.locate before any PUT is issued.
    storage.injectFault({ failNextLocate: 1 });
    const failedLocateRetry = await mutate(
      ownerA,
      request(server()).post(`/api/v1/evidence/operations/${operationId}/retry`),
    ).attach('file', pngBytes, { filename: 'uncertain-shot.png', contentType: 'image/png' });
    expect(failedLocateRetry.status).toBe(503);
    expect(failedLocateRetry.body.code).toBe('STORAGE_UNAVAILABLE');

    // Attempt 1 MUST stay Uncertain (failed lookup says nothing about earlier write!) AND quota reservation stays intact!
    // Only Attempt 2 is marked RejectedNoCommit, and its active lease is released promptly.
    const attemptsAfterLookupFail = await pgClient.query<{ generation: number; state: string }>(
      `SELECT "generation", "state"::text AS "state"
       FROM "evidence_upload_attempts"
       WHERE "operation_id" = $1::uuid
       ORDER BY "generation" ASC`,
      [operationId],
    );
    expect(attemptsAfterLookupFail.rows).toEqual([
      { generation: 1, state: 'Uncertain' },
      { generation: 2, state: 'RejectedNoCommit' },
    ]);

    const opAfterLookupFail = await pgClient.query<{
      lease_expires_at: Date | null;
      reserved_bytes: string;
    }>(
      `SELECT "lease_expires_at", "reserved_bytes"::text AS "reserved_bytes"
       FROM "evidence_upload_operations"
       WHERE "id" = $1::uuid`,
      [operationId],
    );
    expect(opAfterLookupFail.rows[0]!.lease_expires_at).toBeNull();
    expect(Number(opAfterLookupFail.rows[0]!.reserved_bytes)).toBe(pngBytes.length);
    expect(await queryOwnerQuotaUsedBytes()).toBe(pngBytes.length);

    // 3. Immediate retry reconciles existing object -> Attempt 1 Committed, Attempts 2 & 3 RejectedNoCommit -> Ready!
    const recoveryRetry = await mutate(
      ownerA,
      request(server()).post(`/api/v1/evidence/operations/${operationId}/retry`),
    ).attach('file', pngBytes, { filename: 'uncertain-shot.png', contentType: 'image/png' });
    expect(recoveryRetry.status).toBe(200);
    expect(recoveryRetry.body.id).toBe(evidenceId);
    expect(recoveryRetry.body.state).toBe('Ready');

    const attemptsWhenReady = await pgClient.query<{ generation: number; state: string }>(
      `SELECT "generation", "state"::text AS "state"
       FROM "evidence_upload_attempts"
       WHERE "operation_id" = $1::uuid
       ORDER BY "generation" ASC`,
      [operationId],
    );
    expect(attemptsWhenReady.rows).toEqual([
      { generation: 1, state: 'Committed' },
      { generation: 2, state: 'RejectedNoCommit' },
      { generation: 3, state: 'RejectedNoCommit' },
    ]);

    // 4. Deletion removes object, clears metadata, preserves finding, leaves one tombstone, releases quota once!
    const findingId = await createFinding(
      ownerA,
      projectId,
      sessionId,
      'Uncertain PreWrite Lookup Finding',
      [evidenceId],
    );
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
    expect(await storage.locate(storageKey)).toBeNull();
    expect(await queryOwnerQuotaUsedBytes()).toBe(0);

    const findingAfter = await read(ownerA, `/api/v1/projects/${projectId}/findings/${findingId}`);
    expect(findingAfter.status).toBe(200);
    expect(findingAfter.body.evidenceLinks[0].evidence.state).toBe('Deleted');
    expect(JSON.stringify(findingAfter.body)).not.toContain('Sensitive uncertain-then-lookup-failed');
  });

  it('prevents a delayed Completed-retry multipart stream (paused after admission, before first file part) from creating any temp file after Deleted', async () => {
    const liveApp = await bootApp({ EVIDENCE_LEASE_HEARTBEAT_MS: '50' });
    await liveApp.listen(0, '127.0.0.1');
    const addr = liveApp.getHttpServer().address() as { port: number };
    const session = await signIn(OWNER_A_LOGIN, liveApp);
    // Use a ~120 KiB PNG so sending the first half reliably flushes past TCP/busboy buffers onto disk
    const largePng = await sharp(crypto.randomBytes(200 * 200 * 3), {
      raw: { width: 200, height: 200, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();

    let req: http.ClientRequest | null = null;
    try {
      const client = await request(liveApp.getHttpServer())
        .post('/api/v1/clients')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(session.jar))
        .set('X-CSRF-Token', session.csrfToken)
        .send({ name: 'DelayedRetry Client' });
      expect(client.status).toBe(201);
      const project = await request(liveApp.getHttpServer())
        .post(`/api/v1/clients/${client.body.id}/projects`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(session.jar))
        .set('X-CSRF-Token', session.csrfToken)
        .send({ name: 'DelayedRetry Project' });
      expect(project.status).toBe(201);
      const projectId = project.body.id as string;

      const uploadRes = await request(liveApp.getHttpServer())
        .post('/api/v1/evidence')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(session.jar))
        .set('X-CSRF-Token', session.csrfToken)
        .field('projectId', projectId)
        .field('title', 'Delayed retry target')
        .attach('file', largePng, { filename: 'target.png', contentType: 'image/png' });
      expect(uploadRes.status).toBe(201);
      const evidenceId = uploadRes.body.id as string;
      const opRow = await pgClient.query<{ id: string }>(
        `SELECT "id" FROM "evidence_upload_operations" WHERE "evidence_id" = $1::uuid`,
        [evidenceId],
      );
      const operationId = opRow.rows[0]!.id;

      // Backdate completed_at & updated_at so we can deterministically observe post-admission entry
      await pgClient.query(
        `UPDATE "evidence_upload_operations"
         SET "completed_at" = CURRENT_TIMESTAMP - INTERVAL '5 minutes',
             "updated_at" = CURRENT_TIMESTAMP - INTERVAL '5 minutes'
         WHERE "id" = $1::uuid`,
        [operationId],
      );

      // Start a real streaming multipart retry and pause AFTER admission BEFORE sending the file part!
      const boundary = '----qaehDelayedRetryBoundary12345';
      let resolveResponse!: (res: { status: number; body: string }) => void;
      const retryResponsePromise = new Promise<{ status: number; body: string }>((resolve) => {
        resolveResponse = resolve;
      });

      req = http.request(
        {
          host: '127.0.0.1',
          port: addr.port,
          method: 'POST',
          path: `/api/v1/evidence/operations/${operationId}/retry`,
          headers: {
            Origin: APP_ORIGIN,
            Cookie: cookieHeader(session.jar),
            'X-CSRF-Token': session.csrfToken,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Transfer-Encoding': 'chunked',
            Connection: 'close',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            resolveResponse({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );
      req.on('error', () => {
        resolveResponse({ status: 0, body: 'socket-error' });
      });

      // Write only an RFC 2046 multipart preamble so headers flush and busboy waits before the first file part
      req.write('\r\n');

      // Controlled barrier: wait until retryUploadFromRequest has passed Completed admission
      let admitted = false;
      for (let i = 0; i < 80; i += 1) {
        const check = await pgClient.query<{ active: boolean }>(
          `SELECT ("updated_at" > "completed_at") AS "active"
           FROM "evidence_upload_operations"
           WHERE "id" = $1::uuid`,
          [operationId],
        );
        if (check.rows[0]?.active) {
          admitted = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(admitted).toBe(true);
      expect(await fs.readdir(tempDir)).toEqual([]);

      // Confirm deletion while the retry is paused after admission and before the first file part!
      const deleteRes = await request(liveApp.getHttpServer())
        .post(`/api/v1/evidence/${evidenceId}/delete`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(session.jar))
        .set('X-CSRF-Token', session.csrfToken)
        .send({
          projectId,
          expectedFindingCount: 0,
          expectedObservationCount: 0,
          expectedRetestCount: 0,
        });
      expect(deleteRes.status).toBe(200);
      expect(['Deleted', 'DeletionPending']).toContain(deleteRes.body.state);

      // Release the first half of the delayed file part and keep the stream open!
      const half = Math.floor(largePng.length / 2);
      const filePartHeader = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="delayed.png"\r\nContent-Type: image/png\r\n\r\n`,
        'utf8',
      );
      let sawTempFileAfterDeleted = false;
      const watcher = setInterval(() => {
        void fs.readdir(tempDir).then((entries) => {
          if (deleteRes.body.state === 'Deleted' && entries.length > 0) {
            sawTempFileAfterDeleted = true;
          }
        });
      }, 5);

      try {
        if (!req.destroyed) {
          req.write(Buffer.concat([filePartHeader, largePng.subarray(0, half)]));
        }
        await new Promise((r) => setTimeout(r, 200));

        // While the delayed stream is still open: if deletion already returned Deleted, ZERO temp files may exist!
        if (deleteRes.body.state === 'Deleted') {
          expect(await fs.readdir(tempDir)).toEqual([]);
        }

        // Send remaining bytes and close stream
        if (!req.destroyed) {
          req.end(
            Buffer.concat([largePng.subarray(half), Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')]),
          );
        }

        const retryOut = await retryResponsePromise;
        // A stale retry after deletion must never return Ready (200) or create files after Deleted
        expect(retryOut.status).not.toBe(200);
      } finally {
        clearInterval(watcher);
        if (!req.destroyed) {
          req.destroy();
        }
      }

      expect(sawTempFileAfterDeleted).toBe(false);
      expect(await fs.readdir(tempDir)).toEqual([]);
      expect(await queryOwnerQuotaUsedBytes()).toBe(0);

      // Downloads and new finding links are denied; no resurrection.
      const deniedDownload = await request(liveApp.getHttpServer())
        .get(`/api/v1/evidence/${evidenceId}/content`)
        .set('Cookie', cookieHeader(session.jar));
      expect([404, 409, 410]).toContain(deniedDownload.status);

      const deniedLink = await request(liveApp.getHttpServer())
        .post(`/api/v1/projects/${projectId}/findings`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(session.jar))
        .set('X-CSRF-Token', session.csrfToken)
        .send({
          title: 'Cannot link deleted evidence',
          severity: 'Medium',
          reproductionSteps: 'Attempt to link deleted evidence.',
          actualResult: 'Should fail.',
          evidenceIds: [evidenceId],
        });
      expect([400, 404, 409]).toContain(deniedLink.status);

      // Unrelated uploads remain completely unaffected.
      const unrelatedRes = await request(liveApp.getHttpServer())
        .post('/api/v1/evidence')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(session.jar))
        .set('X-CSRF-Token', session.csrfToken)
        .field('projectId', projectId)
        .field('title', 'Unrelated healthy upload')
        .attach('file', pngBytes, { filename: 'healthy.png', contentType: 'image/png' });
      expect(unrelatedRes.status).toBe(201);
      expect(unrelatedRes.body.state).toBe('Ready');

      // Restart and reconcile keep target Deleted, tempDir clean, and quota equal to only unrelatedRes.
      const restarted = await bootApp();
      try {
        const restartedSession = await signIn(OWNER_A_LOGIN, restarted);
        const stillDeleted = await request(restarted.getHttpServer())
          .post(`/api/v1/evidence/${evidenceId}/delete`)
          .set('Origin', APP_ORIGIN)
          .set('Cookie', cookieHeader(restartedSession.jar))
          .set('X-CSRF-Token', restartedSession.csrfToken)
          .send({ projectId });
        expect(stillDeleted.status).toBe(200);
        expect(stillDeleted.body.state).toBe('Deleted');
      } finally {
        await restarted.close();
      }

      const reconcileRes = await runCli(RECONCILE_SCRIPT, ['--json'], '', {
        DATABASE_URL: databaseUrl,
        EVIDENCE_STORAGE_PROVIDER: 'fake',
        EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
        EVIDENCE_TEMP_DIR: tempDir,
        APP_ORIGIN,
      });
      expect(reconcileRes.code).toBe(0);
      expect(await fs.readdir(tempDir)).toEqual([]);
      expect(await queryOwnerQuotaUsedBytes()).toBe(pngBytes.length);
    } finally {
      if (req && !req.destroyed) {
        req.destroy();
      }
      await liveApp.close();
    }
  });

  it('coordinates an already-open Completed-retry temp file with deletion from a second API instance sharing the staging directory', async () => {
    // Use a long heartbeat on instance A so the open-file check stays deterministically paused while B deletes.
    const instanceA = await bootApp({ EVIDENCE_LEASE_HEARTBEAT_MS: '5000' });
    const instanceB = await bootApp({ EVIDENCE_LEASE_HEARTBEAT_MS: '5000' });
    await instanceA.listen(0, '127.0.0.1');
    const addrA = instanceA.getHttpServer().address() as { port: number };
    const sessionA = await signIn(OWNER_A_LOGIN, instanceA);
    const sessionB = await signIn(OWNER_A_LOGIN, instanceB);
    const largePng = await sharp(crypto.randomBytes(200 * 200 * 3), {
      raw: { width: 200, height: 200, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();

    let req: http.ClientRequest | null = null;
    try {
      const client = await request(instanceA.getHttpServer())
        .post('/api/v1/clients')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(sessionA.jar))
        .set('X-CSRF-Token', sessionA.csrfToken)
        .send({ name: 'CrossProc Client' });
      const project = await request(instanceA.getHttpServer())
        .post(`/api/v1/clients/${client.body.id}/projects`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(sessionA.jar))
        .set('X-CSRF-Token', sessionA.csrfToken)
        .send({ name: 'CrossProc Project' });
      const projectId = project.body.id as string;

      const uploadRes = await request(instanceA.getHttpServer())
        .post('/api/v1/evidence')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(sessionA.jar))
        .set('X-CSRF-Token', sessionA.csrfToken)
        .field('projectId', projectId)
        .field('title', 'Cross-process open temp file shot')
        .attach('file', largePng, { filename: 'cross-proc.png', contentType: 'image/png' });
      expect(uploadRes.status).toBe(201);
      const evidenceId = uploadRes.body.id as string;
      const opRow = await pgClient.query<{ id: string }>(
        `SELECT "id" FROM "evidence_upload_operations" WHERE "evidence_id" = $1::uuid`,
        [evidenceId],
      );
      const operationId = opRow.rows[0]!.id;

      // Start a real multipart retry on instance A, send half of the file so the .part file IS OPEN on disk, then pause!
      const boundary = '----qaehCrossProcOpenBoundary67890';
      let resolveRetry!: (res: { status: number; body: string }) => void;
      const retryPromise = new Promise<{ status: number; body: string }>((resolve) => {
        resolveRetry = resolve;
      });

      req = http.request(
        {
          host: '127.0.0.1',
          port: addrA.port,
          method: 'POST',
          path: `/api/v1/evidence/operations/${operationId}/retry`,
          headers: {
            Origin: APP_ORIGIN,
            Cookie: cookieHeader(sessionA.jar),
            'X-CSRF-Token': sessionA.csrfToken,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Transfer-Encoding': 'chunked',
            Connection: 'close',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolveRetry({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      req.on('error', () => resolveRetry({ status: 0, body: 'socket-error' }));

      const half = Math.floor(largePng.length / 2);
      const headerPart = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cross-proc.png"\r\nContent-Type: image/png\r\n\r\n`,
        'utf8',
      );
      req.write(Buffer.concat([headerPart, largePng.subarray(0, half)]));

      // Barrier: wait until instance A has created and opened the staging file on disk
      let openTempFiles: string[] = [];
      for (let i = 0; i < 80; i += 1) {
        openTempFiles = (await fs.readdir(tempDir)).filter((f) => f.includes(operationId));
        if (openTempFiles.length > 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(openTempFiles.length).toBe(1);

      // Confirm deletion from instance B (different process/TempUploadManager sharing tempDir!) while A's file is open!
      const deleteFromB = await request(instanceB.getHttpServer())
        .post(`/api/v1/evidence/${evidenceId}/delete`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(sessionB.jar))
        .set('X-CSRF-Token', sessionB.csrfToken)
        .send({
          projectId,
          expectedFindingCount: 0,
          expectedObservationCount: 0,
          expectedRetestCount: 0,
        });
      expect(deleteFromB.status).toBe(200);
      // Must stay visibly DeletionPending with quota reserved while instance A still holds the open staging writer!
      expect(deleteFromB.body.state).toBe('DeletionPending');
      expect(deleteFromB.body.quotaReleased).toBe(false);
      expect(await queryOwnerQuotaUsedBytes()).toBe(largePng.length);

      // Immediate download and new-link denial while DeletionPending
      const deniedDownload = await request(instanceB.getHttpServer())
        .get(`/api/v1/evidence/${evidenceId}/content`)
        .set('Cookie', cookieHeader(sessionB.jar));
      expect([404, 409, 410]).toContain(deniedDownload.status);

      const deniedLink = await request(instanceB.getHttpServer())
        .post(`/api/v1/projects/${projectId}/findings`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(sessionB.jar))
        .set('X-CSRF-Token', sessionB.csrfToken)
        .send({
          title: 'Denied during DeletionPending',
          severity: 'Low',
          reproductionSteps: 'Link while DeletionPending.',
          actualResult: 'Must be rejected.',
          evidenceIds: [evidenceId],
        });
      expect([400, 404, 409]).toContain(deniedLink.status);

      // Unrelated upload succeeds undisturbed while this operation is DeletionPending.
      const unrelatedUpload = await request(instanceB.getHttpServer())
        .post('/api/v1/evidence')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(sessionB.jar))
        .set('X-CSRF-Token', sessionB.csrfToken)
        .field('projectId', projectId)
        .field('title', 'Unrelated concurrent shot')
        .attach('file', pngBytes, { filename: 'unrelated.png', contentType: 'image/png' });
      expect(unrelatedUpload.status).toBe(201);
      expect(unrelatedUpload.body.state).toBe('Ready');

      // Now finish streaming on instance A -> instance A cleans up its file and releases its staging lease
      if (!req.destroyed) {
        req.end(
          Buffer.concat([largePng.subarray(half), Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')]),
        );
      }
      const retryOut = await retryPromise;
      expect(retryOut.status).not.toBe(200);
      expect(await fs.readdir(tempDir)).toEqual([]);

      // Retry deletion from instance B now settles cleanly to Deleted, removes object, releases quota once!
      const settleFromB = await request(instanceB.getHttpServer())
        .post(`/api/v1/evidence/${evidenceId}/delete`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(sessionB.jar))
        .set('X-CSRF-Token', sessionB.csrfToken)
        .send({ projectId });
      expect(settleFromB.status).toBe(200);
      expect(settleFromB.body.state).toBe('Deleted');
      expect(settleFromB.body.quotaReleased).toBe(true);
      expect(await fs.readdir(tempDir)).toEqual([]);
      expect(await storage.locate(`evidence/${operationId}`)).toBeNull();
      // Only unrelatedUpload remains in owner quota!
      expect(await queryOwnerQuotaUsedBytes()).toBe(pngBytes.length);
    } finally {
      if (req && !req.destroyed) {
        req.destroy();
      }
      await instanceB.close();
      await instanceA.close();
    }
  });

  it('aborts a stalled open Completed-retry stream on deletion, cleans up after client disconnect, and settles cleanly after restart', async () => {
    const instanceA = await bootApp({ EVIDENCE_LEASE_HEARTBEAT_MS: '50' });
    const instanceB = await bootApp({ EVIDENCE_LEASE_HEARTBEAT_MS: '50' });
    await instanceA.listen(0, '127.0.0.1');
    const addrA = instanceA.getHttpServer().address() as { port: number };
    const sessionA = await signIn(OWNER_A_LOGIN, instanceA);
    const sessionB = await signIn(OWNER_A_LOGIN, instanceB);
    const largePng = await sharp(crypto.randomBytes(200 * 200 * 3), {
      raw: { width: 200, height: 200, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();

    let req: http.ClientRequest | null = null;
    try {
      const client = await request(instanceA.getHttpServer())
        .post('/api/v1/clients')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(sessionA.jar))
        .set('X-CSRF-Token', sessionA.csrfToken)
        .send({ name: 'StalledStream Client' });
      const project = await request(instanceA.getHttpServer())
        .post(`/api/v1/clients/${client.body.id}/projects`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(sessionA.jar))
        .set('X-CSRF-Token', sessionA.csrfToken)
        .send({ name: 'StalledStream Project' });
      const projectId = project.body.id as string;

      const uploadRes = await request(instanceA.getHttpServer())
        .post('/api/v1/evidence')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(sessionA.jar))
        .set('X-CSRF-Token', sessionA.csrfToken)
        .field('projectId', projectId)
        .field('title', 'Stalled stream shot')
        .attach('file', largePng, { filename: 'stalled.png', contentType: 'image/png' });
      expect(uploadRes.status).toBe(201);
      const evidenceId = uploadRes.body.id as string;
      const opRow = await pgClient.query<{ id: string }>(
        `SELECT "id" FROM "evidence_upload_operations" WHERE "evidence_id" = $1::uuid`,
        [evidenceId],
      );
      const operationId = opRow.rows[0]!.id;

      const boundary = '----qaehStalledAbortBoundary99999';
      let resolveRetry!: (res: { status: number; body: string }) => void;
      const retryPromise = new Promise<{ status: number; body: string }>((resolve) => {
        resolveRetry = resolve;
      });

      req = http.request(
        {
          host: '127.0.0.1',
          port: addrA.port,
          method: 'POST',
          path: `/api/v1/evidence/operations/${operationId}/retry`,
          headers: {
            Origin: APP_ORIGIN,
            Cookie: cookieHeader(sessionA.jar),
            'X-CSRF-Token': sessionA.csrfToken,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Transfer-Encoding': 'chunked',
            Connection: 'close',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolveRetry({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      req.on('error', () => resolveRetry({ status: 0, body: 'socket-error' }));

      const half = Math.floor(largePng.length / 2);
      const headerPart = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="stalled.png"\r\nContent-Type: image/png\r\n\r\n`,
        'utf8',
      );
      req.write(Buffer.concat([headerPart, largePng.subarray(0, half)]));

      // Barrier: wait until staging file exists on disk
      let staged = false;
      for (let i = 0; i < 80; i += 1) {
        if ((await fs.readdir(tempDir)).some((f) => f.includes(operationId))) {
          staged = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(staged).toBe(true);

      // Delete from instance B while client NEVER sends remaining bytes (stalled!)
      const del1 = await request(instanceB.getHttpServer())
        .post(`/api/v1/evidence/${evidenceId}/delete`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(sessionB.jar))
        .set('X-CSRF-Token', sessionB.csrfToken)
        .send({
          projectId,
          expectedFindingCount: 0,
          expectedObservationCount: 0,
          expectedRetestCount: 0,
        });
      expect(del1.status).toBe(200);
      expect(del1.body.state).toBe('DeletionPending');

      // Instance A's staging-lease heartbeat detects canceled_at and aborts the stalled writer promptly!
      const abortedOut = await retryPromise;
      expect(abortedOut.status).not.toBe(200);
      if (!req.destroyed) {
        req.destroy();
      }

      // Wait briefly for cleanup + staging lease release
      for (let i = 0; i < 40; i += 1) {
        const leases = await pgClient.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS "cnt" FROM "evidence_staging_leases" WHERE "operation_id" = $1::uuid`,
          [operationId],
        );
        if ((leases.rows[0]?.cnt ?? 0) === 0 && (await fs.readdir(tempDir)).length === 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(await fs.readdir(tempDir)).toEqual([]);

      // Simulate restart + reconciliation settling DeletionPending -> Deleted cleanly
      const reconcileRes = await runCli(RECONCILE_SCRIPT, ['--json'], '', {
        DATABASE_URL: databaseUrl,
        EVIDENCE_STORAGE_PROVIDER: 'fake',
        EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
        EVIDENCE_TEMP_DIR: tempDir,
        APP_ORIGIN,
      });
      expect(reconcileRes.code).toBe(0);
      const parsed = JSON.parse(reconcileRes.stdout) as { completedDeletions: string[] };
      expect(parsed.completedDeletions).toContain(operationId);
      expect(await fs.readdir(tempDir)).toEqual([]);
      expect(await storage.locate(`evidence/${operationId}`)).toBeNull();
      expect(await queryOwnerQuotaUsedBytes()).toBe(0);
    } finally {
      if (req && !req.destroyed) {
        req.destroy();
      }
      await instanceB.close();
      await instanceA.close();
    }
  });

  it('recovers and deletes cleanly after overlapping retries trigger HTTP 412 followed by a failed post-412 locate', async () => {
    const { projectId, sessionId } = await createProjectAndSession(ownerA, 'Overlap412LookupFail');

    // Keep an unrelated Ready screenshot so we prove quota is released exactly once (2x -> 1x).
    const baselineShot = await mutate(ownerA, request(server()).post('/api/v1/evidence'))
      .field('projectId', projectId)
      .field('sessionId', sessionId)
      .field('title', 'Unrelated baseline shot')
      .attach('file', pngBytes, { filename: 'baseline.png', contentType: 'image/png' });
    expect(baselineShot.status).toBe(201);
    expect(await queryOwnerQuotaUsedBytes()).toBe(pngBytes.length);

    // Step 1a: Begin with a definitively rejected upload (generation 1).
    storage.injectFault({ failNextPutOnce: 1 });
    const firstRes = await mutate(ownerA, request(server()).post('/api/v1/evidence'))
      .field('projectId', projectId)
      .field('sessionId', sessionId)
      .field('title', 'Sensitive 412 lookup-fail screenshot')
      .field('description', 'Confidential defect description for 412 test')
      .field('sourceUrl', 'https://synthetic.invalid/p1-07/412-case?token=secret')
      .field('urlMode', 'full_path')
      .field('confirmedSanitizedUrl', 'https://synthetic.invalid/p1-07/412-case')
      .field('pageTitle', 'Sensitive 412 Target Page')
      .field('tags', 'p1-07,sensitive-412')
      .attach('file', pngBytes, { filename: 'sensitive-412.png', contentType: 'image/png' });
    expect(firstRes.status).toBe(503);
    expect(firstRes.body.code).toBe('STORAGE_UNAVAILABLE');
    const operationId = firstRes.body.operationId as string;
    const evidenceId = firstRes.body.evidenceId as string;
    const storageKey = `evidence/${operationId}`;
    expect(await storage.locate(storageKey)).toBeNull();

    // Deterministic barriers and call counters around the real FakeEvidenceStorageAdapter.
    const origPutOnce = storage.putOnce.bind(storage);
    const origLocate = storage.locate.bind(storage);
    const origDelete = storage.delete.bind(storage);

    let putCalls = 0;
    let locateCalls = 0;
    let deleteCalls = 0;
    let failOnlyPost412Locate = false;
    let post412LocateFaultInjected = false;
    let observed412Count = 0;
    const locateTrace: Array<{ call: number; result: 'null' | 'found' | 'injected-error' }> = [];

    let markOlderPutPaused!: () => void;
    const olderPutPaused = new Promise<void>((r) => {
      markOlderPutPaused = r;
    });
    let releaseOlderPut!: () => void;
    const olderPutGate = new Promise<void>((r) => {
      releaseOlderPut = r;
    });

    let markNewerPutPaused!: () => void;
    const newerPutPaused = new Promise<void>((r) => {
      markNewerPutPaused = r;
    });
    let releaseNewerPut!: () => void;
    const newerPutGate = new Promise<void>((r) => {
      releaseNewerPut = r;
    });

    let targetPutOrdinal = 0;
    storage.putOnce = async (key, stream, mimeType, expectedSha256, options) => {
      if (key === storageKey) {
        putCalls += 1;
        targetPutOrdinal += 1;
        const ordinal = targetPutOrdinal;
        if (ordinal === 1) {
          markOlderPutPaused();
          await olderPutGate;
          return origPutOnce(key, stream, mimeType, expectedSha256, options);
        }
        if (ordinal === 2) {
          markNewerPutPaused();
          await newerPutGate;
          try {
            return await origPutOnce(key, stream, mimeType, expectedSha256, options);
          } catch (error: unknown) {
            if (error instanceof StoragePreconditionFailedError) {
              observed412Count += 1;
              failOnlyPost412Locate = true;
            }
            throw error;
          }
        }
      }
      return origPutOnce(key, stream, mimeType, expectedSha256, options);
    };

    storage.locate = async (key, options) => {
      if (key === storageKey) {
        locateCalls += 1;
        if (failOnlyPost412Locate) {
          failOnlyPost412Locate = false;
          post412LocateFaultInjected = true;
          locateTrace.push({ call: locateCalls, result: 'injected-error' });
          throw new StorageUncertainWriteError(
            'Injected post-412 lookup failure (raw provider detail must stay sanitized)',
          );
        }
        const located = await origLocate(key, options);
        locateTrace.push({ call: locateCalls, result: located ? 'found' : 'null' });
        return located;
      }
      return origLocate(key, options);
    };

    storage.delete = async (providerFileId: string) => {
      if (providerFileId === storageKey) {
        deleteCalls += 1;
      }
      return origDelete(providerFileId);
    };

    try {
      // Step 1b: Retry gen 2 with identical bytes; pause during conditional PUT before object exists.
      const olderRetryPromise = mutate(
        ownerA,
        request(server()).post(`/api/v1/evidence/operations/${operationId}/retry`),
      )
        .attach('file', pngBytes, { filename: 'sensitive-412.png', contentType: 'image/png' })
        .then((res) => res);
      await olderPutPaused;
      expect(await origLocate(storageKey)).toBeNull();
      expect(locateTrace).toEqual([{ call: 1, result: 'null' }]);

      // Step 2: Expire gen 2's upload lease while PUT is outstanding; start newer retry (gen 3).
      await pgClient.query(
        `UPDATE "evidence_upload_operations"
         SET "lease_expires_at" = CURRENT_TIMESTAMP - INTERVAL '5 seconds'
         WHERE "id" = $1::uuid`,
        [operationId],
      );

      const newerRetryPromise = mutate(
        ownerA,
        request(server()).post(`/api/v1/evidence/operations/${operationId}/retry`),
      )
        .attach('file', pngBytes, { filename: 'sensitive-412.png', contentType: 'image/png' })
        .then((res) => res);
      await newerPutPaused;

      // Pre-write lookup for gen 3 returned absent; gen 3 is paused before precondition check.
      expect(locateTrace).toEqual([
        { call: 1, result: 'null' },
        { call: 2, result: 'null' },
      ]);
      expect(await origLocate(storageKey)).toBeNull();

      // Step 3a: Release older PUT (gen 2) -> stores object, records Committed, fenced on finalize.
      releaseOlderPut();
      const olderRetryRes = await olderRetryPromise;
      expect(olderRetryRes.status).toBe(409);
      expect(olderRetryRes.body.code).toBe('UPLOAD_FENCED');
      expect(await origLocate(storageKey)).not.toBeNull();

      const stateAfterOlderPut = await pgClient.query<{
        status: string;
        current_generation: number;
        ev_state: string;
      }>(
        `SELECT o."status"::text AS "status", o."current_generation", e."state"::text AS "ev_state"
         FROM "evidence_upload_operations" o
         JOIN "evidence" e ON e."id" = o."evidence_id"
         WHERE o."id" = $1::uuid`,
        [operationId],
      );
      expect(stateAfterOlderPut.rows[0]).toEqual({
        status: 'Pending',
        current_generation: 3,
        ev_state: 'Pending',
      });

      // Step 3b & 4: Resume newer PUT (gen 3) -> receives HTTP 412, then ONLY post-412 locate fails.
      releaseNewerPut();
      const newerRetryRes = await newerRetryPromise;
      expect(observed412Count).toBe(1);
      expect(post412LocateFaultInjected).toBe(true);
      expect(newerRetryRes.status).toBe(503);
      expect(newerRetryRes.body.code).toBe('STORAGE_UNAVAILABLE');
      expect(newerRetryRes.body.operationId).toBe(operationId);
      expect(newerRetryRes.body.evidenceId).toBe(evidenceId);
      expect(newerRetryRes.body.state).toBe('Failed');
      expect(JSON.stringify(newerRetryRes.body)).not.toContain('raw provider detail');
      expect(locateTrace).toEqual([
        { call: 1, result: 'null' },
        { call: 2, result: 'null' },
        { call: 3, result: 'injected-error' },
      ]);
      expect(putCalls).toBe(2);

      const attemptsAfterStep4 = await pgClient.query<{
        generation: number;
        state: string;
        failure_code: string | null;
      }>(
        `SELECT "generation", "state"::text AS "state", "failure_code"
         FROM "evidence_upload_attempts"
         WHERE "operation_id" = $1::uuid
         ORDER BY "generation" ASC`,
        [operationId],
      );
      const opAfterStep4 = await pgClient.query<{
        status: string;
        current_generation: number;
        lease_expires_at: Date | null;
        reserved_bytes: string;
      }>(
        `SELECT "status"::text AS "status", "current_generation", "lease_expires_at",
                "reserved_bytes"::text AS "reserved_bytes"
         FROM "evidence_upload_operations"
         WHERE "id" = $1::uuid`,
        [operationId],
      );
      const quotaAfterStep4 = await queryOwnerQuotaUsedBytes();

      // Step 5: Restore healthy storage; retry with identical bytes -> original evidence reaches Ready.
      const recoveryRetry = await mutate(
        ownerA,
        request(server()).post(`/api/v1/evidence/operations/${operationId}/retry`),
      ).attach('file', pngBytes, { filename: 'sensitive-412.png', contentType: 'image/png' });
      expect(recoveryRetry.status).toBe(200);
      expect(recoveryRetry.body.id).toBe(evidenceId);
      expect(recoveryRetry.body.state).toBe('Ready');

      const attemptsAfterReady = await pgClient.query<{
        generation: number;
        state: string;
        failure_code: string | null;
      }>(
        `SELECT "generation", "state"::text AS "state", "failure_code"
         FROM "evidence_upload_attempts"
         WHERE "operation_id" = $1::uuid
         ORDER BY "generation" ASC`,
        [operationId],
      );

      const findingId = await createFinding(
        ownerA,
        projectId,
        sessionId,
        'Finding linked to 412-recovered evidence',
        [evidenceId],
      );

      const deleteRes = await mutate(
        ownerA,
        request(server()).post(`/api/v1/evidence/${evidenceId}/delete`),
      ).send({
        projectId,
        expectedFindingCount: 1,
        expectedObservationCount: 0,
        expectedRetestCount: 0,
      });

      const repeatDeleteRes = await mutate(
        ownerA,
        request(server()).post(`/api/v1/evidence/${evidenceId}/delete`),
      ).send({ projectId });

      const dryRunCli = await runCli(RECONCILE_SCRIPT, ['--dry-run', '--json'], '', {
        DATABASE_URL: databaseUrl,
        EVIDENCE_STORAGE_PROVIDER: 'fake',
        EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
        EVIDENCE_TEMP_DIR: tempDir,
        APP_ORIGIN,
      });
      const reconcileCli = await runCli(RECONCILE_SCRIPT, ['--json'], '', {
        DATABASE_URL: databaseUrl,
        EVIDENCE_STORAGE_PROVIDER: 'fake',
        EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
        EVIDENCE_TEMP_DIR: tempDir,
        APP_ORIGIN,
      });

      const opAfterDelete = await pgClient.query<{
        status: string;
        current_generation: number;
        reserved_bytes: string;
      }>(
        `SELECT "status"::text AS "status", "current_generation", "reserved_bytes"::text AS "reserved_bytes"
         FROM "evidence_upload_operations"
         WHERE "id" = $1::uuid`,
        [operationId],
      );
      const objectAfterDelete = await origLocate(storageKey);
      const quotaAfterDelete = await queryOwnerQuotaUsedBytes();

      // Post-fix expectations:
      expect(attemptsAfterStep4.rows).toEqual([
        { generation: 1, state: 'RejectedNoCommit', failure_code: 'PROVIDER_REJECTED' },
        { generation: 2, state: 'Committed', failure_code: null },
        { generation: 3, state: 'RejectedNoCommit', failure_code: 'PRECONDITION_412_LOOKUP_FAILED' },
      ]);
      expect(opAfterStep4.rows[0]!.status).toBe('Failed');
      expect(opAfterStep4.rows[0]!.current_generation).toBe(3);
      expect(opAfterStep4.rows[0]!.lease_expires_at).toBeNull();
      expect(Number(opAfterStep4.rows[0]!.reserved_bytes)).toBe(pngBytes.length);
      expect(quotaAfterStep4).toBe(pngBytes.length * 2);

      expect(attemptsAfterReady.rows).toEqual([
        { generation: 1, state: 'RejectedNoCommit', failure_code: 'PROVIDER_REJECTED' },
        { generation: 2, state: 'Committed', failure_code: null },
        { generation: 3, state: 'RejectedNoCommit', failure_code: 'PRECONDITION_412_LOOKUP_FAILED' },
        { generation: 4, state: 'RejectedNoCommit', failure_code: 'RECONCILED_EXISTING_OBJECT' },
      ]);

      expect(deleteRes.status).toBe(200);
      expect(deleteRes.body.state).toBe('Deleted');
      expect(deleteRes.body.quotaReleased).toBe(true);
      expect(deleteRes.body.deletedAt).toBeTruthy();
      expect(deleteCalls).toBe(1);
      expect(objectAfterDelete).toBeNull();
      expect(quotaAfterDelete).toBe(pngBytes.length);
      expect(opAfterDelete.rows[0]).toEqual({
        status: 'Deleted',
        current_generation: 5,
        reserved_bytes: '0',
      });

      expect(repeatDeleteRes.status).toBe(200);
      expect(repeatDeleteRes.body.state).toBe('Deleted');
      expect(repeatDeleteRes.body.deletedAt).toBe(deleteRes.body.deletedAt);

      expect(dryRunCli.code).toBe(0);
      expect(reconcileCli.code).toBe(0);
      const drySummary = JSON.parse(dryRunCli.stdout) as { deferredUncertain: string[] };
      const reconcileSummary = JSON.parse(reconcileCli.stdout) as { deferredUncertain: string[] };
      expect(drySummary.deferredUncertain).toEqual([]);
      expect(reconcileSummary.deferredUncertain).toEqual([]);

      // Verify single tombstone with sensitive metadata erased and finding/status/link preserved.
      const tombstone = await pgClient.query<{
        count: number;
        state: string;
        title: string | null;
        description: string | null;
        sanitized_url: string | null;
        page_title: string | null;
        tags: string[];
        storage_key: string | null;
        provider_file_id: string | null;
        original_filename: string | null;
        mime_type: string | null;
        byte_size: number | null;
        sha256: string | null;
        session_id: string | null;
      }>(
        `SELECT
           COUNT(*)::int AS "count",
           MAX("state"::text) AS "state",
           MAX("title") AS "title",
           MAX("description") AS "description",
           MAX("sanitized_url") AS "sanitized_url",
           MAX("page_title") AS "page_title",
           COALESCE(ARRAY_AGG("tags") FILTER (WHERE CARDINALITY("tags") > 0), ARRAY[]::text[]) AS "tags",
           MAX("storage_key") AS "storage_key",
           MAX("provider_file_id") AS "provider_file_id",
           MAX("original_filename") AS "original_filename",
           MAX("mime_type") AS "mime_type",
           MAX("byte_size") AS "byte_size",
           MAX("sha256") AS "sha256",
           MAX("session_id"::text) AS "session_id"
         FROM "evidence"
         WHERE "id" = $1::uuid`,
        [evidenceId],
      );
      expect(tombstone.rows[0]).toEqual({
        count: 1,
        state: 'Deleted',
        title: null,
        description: null,
        sanitized_url: null,
        page_title: null,
        tags: [],
        storage_key: null,
        provider_file_id: null,
        original_filename: null,
        mime_type: null,
        byte_size: null,
        sha256: null,
        session_id: null,
      });

      const findingAfter = await read(ownerA, `/api/v1/projects/${projectId}/findings/${findingId}`);
      expect(findingAfter.status).toBe(200);
      expect(findingAfter.body.status).toBe('Open');
      expect(findingAfter.body.evidenceLinks).toHaveLength(1);
      expect(findingAfter.body.evidenceLinks[0].evidence.id).toBe(evidenceId);
      expect(findingAfter.body.evidenceLinks[0].evidence.state).toBe('Deleted');
      expect(JSON.stringify(findingAfter.body)).not.toContain('Sensitive 412');
      expect(JSON.stringify(findingAfter.body)).not.toContain('Confidential defect');
      expect(JSON.stringify(findingAfter.body)).not.toContain('sensitive-412');

      // Fresh service instance remains Deleted and idempotent with quota released exactly once.
      const freshApp = await bootApp();
      try {
        const freshSession = await signIn(OWNER_A_LOGIN, freshApp);
        const freshRepeatDelete = await request(freshApp.getHttpServer())
          .post(`/api/v1/evidence/${evidenceId}/delete`)
          .set('Origin', APP_ORIGIN)
          .set('Cookie', cookieHeader(freshSession.jar))
          .set('X-CSRF-Token', freshSession.csrfToken)
          .send({ projectId });
        expect(freshRepeatDelete.status).toBe(200);
        expect(freshRepeatDelete.body.state).toBe('Deleted');
        expect(freshRepeatDelete.body.deletedAt).toBe(deleteRes.body.deletedAt);
      } finally {
        await freshApp.close();
      }
      expect(await queryOwnerQuotaUsedBytes()).toBe(pngBytes.length);
    } finally {
      storage.putOnce = origPutOnce;
      storage.locate = origLocate;
      storage.delete = origDelete;
    }
  });

  it('control: deletes cleanly when overlapping retries trigger HTTP 412 and the follow-up locate succeeds', async () => {
    const { projectId, sessionId } = await createProjectAndSession(ownerA, 'Overlap412Control');

    storage.injectFault({ failNextPutOnce: 1 });
    const firstRes = await mutate(ownerA, request(server()).post('/api/v1/evidence'))
      .field('projectId', projectId)
      .field('sessionId', sessionId)
      .field('title', 'Control 412 healthy lookup shot')
      .attach('file', pngBytes, { filename: 'control-412.png', contentType: 'image/png' });
    expect(firstRes.status).toBe(503);
    const operationId = firstRes.body.operationId as string;
    const evidenceId = firstRes.body.evidenceId as string;
    const storageKey = `evidence/${operationId}`;

    const origPutOnce = storage.putOnce.bind(storage);
    const origLocate = storage.locate.bind(storage);
    let markOlderPutPaused!: () => void;
    const olderPutPaused = new Promise<void>((r) => {
      markOlderPutPaused = r;
    });
    let releaseOlderPut!: () => void;
    const olderPutGate = new Promise<void>((r) => {
      releaseOlderPut = r;
    });
    let markNewerPutPaused!: () => void;
    const newerPutPaused = new Promise<void>((r) => {
      markNewerPutPaused = r;
    });
    let releaseNewerPut!: () => void;
    const newerPutGate = new Promise<void>((r) => {
      releaseNewerPut = r;
    });

    let targetPutOrdinal = 0;
    let observed412Count = 0;
    let locateCalls = 0;
    storage.putOnce = async (key, stream, mimeType, expectedSha256, options) => {
      if (key === storageKey) {
        targetPutOrdinal += 1;
        const ordinal = targetPutOrdinal;
        if (ordinal === 1) {
          markOlderPutPaused();
          await olderPutGate;
          return origPutOnce(key, stream, mimeType, expectedSha256, options);
        }
        if (ordinal === 2) {
          markNewerPutPaused();
          await newerPutGate;
          try {
            return await origPutOnce(key, stream, mimeType, expectedSha256, options);
          } catch (error: unknown) {
            if (error instanceof StoragePreconditionFailedError) {
              observed412Count += 1;
            }
            throw error;
          }
        }
      }
      return origPutOnce(key, stream, mimeType, expectedSha256, options);
    };
    storage.locate = async (key, options) => {
      if (key === storageKey) {
        locateCalls += 1;
      }
      return origLocate(key, options);
    };

    try {
      const olderRetryPromise = mutate(
        ownerA,
        request(server()).post(`/api/v1/evidence/operations/${operationId}/retry`),
      )
        .attach('file', pngBytes, { filename: 'control-412.png', contentType: 'image/png' })
        .then((res) => res);
      await olderPutPaused;

      await pgClient.query(
        `UPDATE "evidence_upload_operations"
         SET "lease_expires_at" = CURRENT_TIMESTAMP - INTERVAL '5 seconds'
         WHERE "id" = $1::uuid`,
        [operationId],
      );

      const newerRetryPromise = mutate(
        ownerA,
        request(server()).post(`/api/v1/evidence/operations/${operationId}/retry`),
      )
        .attach('file', pngBytes, { filename: 'control-412.png', contentType: 'image/png' })
        .then((res) => res);
      await newerPutPaused;

      releaseOlderPut();
      const olderRetryRes = await olderRetryPromise;
      expect(olderRetryRes.status).toBe(409);
      expect(olderRetryRes.body.code).toBe('UPLOAD_FENCED');

      releaseNewerPut();
      const newerRetryRes = await newerRetryPromise;
      expect(newerRetryRes.status).toBe(200);
      expect(observed412Count).toBe(1);
      expect(locateCalls).toBe(3);
      expect(newerRetryRes.body.id).toBe(evidenceId);
      expect(newerRetryRes.body.state).toBe('Ready');

      const attempts = await pgClient.query<{
        generation: number;
        state: string;
        failure_code: string | null;
      }>(
        `SELECT "generation", "state"::text AS "state", "failure_code"
         FROM "evidence_upload_attempts"
         WHERE "operation_id" = $1::uuid
         ORDER BY "generation" ASC`,
        [operationId],
      );
      expect(attempts.rows).toEqual([
        { generation: 1, state: 'RejectedNoCommit', failure_code: 'PROVIDER_REJECTED' },
        { generation: 2, state: 'Committed', failure_code: null },
        {
          generation: 3,
          state: 'RejectedNoCommit',
          failure_code: 'PRECONDITION_412_ALREADY_COMMITTED',
        },
      ]);

      const findingId = await createFinding(ownerA, projectId, sessionId, 'Control 412 Finding', [
        evidenceId,
      ]);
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
      expect(await origLocate(storageKey)).toBeNull();
      expect(await queryOwnerQuotaUsedBytes()).toBe(0);

      const findingAfter = await read(ownerA, `/api/v1/projects/${projectId}/findings/${findingId}`);
      expect(findingAfter.status).toBe(200);
      expect(findingAfter.body.evidenceLinks[0].evidence.state).toBe('Deleted');
    } finally {
      storage.putOnce = origPutOnce;
      storage.locate = origLocate;
    }
  });

  it('preserves a genuinely Uncertain earlier attempt when a later retry gets HTTP 412 + post-412 lookup failure, then settles and deletes cleanly once reconciled', async () => {
    const { projectId, sessionId } = await createProjectAndSession(ownerA, 'UncertainThen412Fail');

    const origPutOnce = storage.putOnce.bind(storage);
    const origLocate = storage.locate.bind(storage);
    let markA1Paused!: () => void;
    const a1Paused = new Promise<void>((r) => {
      markA1Paused = r;
    });
    let releaseA1!: () => void;
    const a1Gate = new Promise<void>((r) => {
      releaseA1 = r;
    });
    let markA2Paused!: () => void;
    const a2Paused = new Promise<void>((r) => {
      markA2Paused = r;
    });
    let releaseA2!: () => void;
    const a2Gate = new Promise<void>((r) => {
      releaseA2 = r;
    });

    let activeOpKey: string | null = null;
    let ordinal = 0;
    let failPost412 = false;
    let saw412 = false;

    storage.putOnce = async (key, stream, mimeType, expectedSha256, opts) => {
      if (activeOpKey === null) {
        activeOpKey = key;
      }
      if (key === activeOpKey) {
        ordinal += 1;
        const n = ordinal;
        if (n === 1) {
          markA1Paused();
          await a1Gate;
          // Commit object bytes to fake storage, then raise genuine StorageUncertainWriteError!
          const stored = await origPutOnce(key, stream, mimeType, expectedSha256, opts);
          expect(stored.providerFileId).toBe(key);
          throw new StorageUncertainWriteError('gateway timeout after provider commit');
        }
        if (n === 2) {
          markA2Paused();
          await a2Gate;
          try {
            return await origPutOnce(key, stream, mimeType, expectedSha256, opts);
          } catch (err: unknown) {
            if (err instanceof StoragePreconditionFailedError) {
              saw412 = true;
              failPost412 = true;
            }
            throw err;
          }
        }
      }
      return origPutOnce(key, stream, mimeType, expectedSha256, opts);
    };

    storage.locate = async (key, opts) => {
      if (key === activeOpKey && failPost412) {
        failPost412 = false;
        throw new StorageUncertainWriteError('post-412 locate failure');
      }
      return origLocate(key, opts);
    };

    try {
      const a1Promise = mutate(ownerA, request(server()).post('/api/v1/evidence'))
        .field('projectId', projectId)
        .field('sessionId', sessionId)
        .field('title', 'Concurrent Uncertain + 412 shot')
        .attach('file', pngBytes, { filename: 'conc-unc-412.png', contentType: 'image/png' })
        .then((res) => res);
      await a1Paused;
      expect(activeOpKey).toBeTruthy();
      const opId = activeOpKey!.replace(/^evidence\//, '');

      await pgClient.query(
        `UPDATE "evidence_upload_operations"
         SET "lease_expires_at" = CURRENT_TIMESTAMP - INTERVAL '5 seconds'
         WHERE "id" = $1::uuid`,
        [opId],
      );

      const a2Promise = mutate(
        ownerA,
        request(server()).post(`/api/v1/evidence/operations/${opId}/retry`),
      )
        .attach('file', pngBytes, { filename: 'conc-unc-412.png', contentType: 'image/png' })
        .then((res) => res);
      await a2Paused;

      // Release Attempt 1 -> writes object, records Uncertain (UNCERTAIN_WRITE), fenced on operation!
      releaseA1();
      const a1Res = await a1Promise;
      expect(a1Res.status).toBe(503);
      const evidenceId = a1Res.body.evidenceId as string;

      // Release Attempt 2 -> gets HTTP 412, post-412 locate fails -> Attempt 2 RejectedNoCommit, Attempt 1 stays Uncertain!
      releaseA2();
      const a2Res = await a2Promise;
      expect(saw412).toBe(true);
      expect(a2Res.status).toBe(503);

      const attemptsMid = await pgClient.query<{
        generation: number;
        state: string;
        failure_code: string | null;
      }>(
        `SELECT "generation", "state"::text AS "state", "failure_code"
         FROM "evidence_upload_attempts"
         WHERE "operation_id" = $1::uuid
         ORDER BY "generation" ASC`,
        [opId],
      );
      expect(attemptsMid.rows).toEqual([
        { generation: 1, state: 'Uncertain', failure_code: 'UNCERTAIN_WRITE' },
        { generation: 2, state: 'RejectedNoCommit', failure_code: 'PRECONDITION_412_LOOKUP_FAILED' },
      ]);

      // Healthy retry reconciles existing object: promotes sole remaining Attempt 1 -> Committed, Ready!
      const a3Res = await mutate(
        ownerA,
        request(server()).post(`/api/v1/evidence/operations/${opId}/retry`),
      ).attach('file', pngBytes, { filename: 'conc-unc-412.png', contentType: 'image/png' });
      expect(a3Res.status).toBe(200);
      expect(a3Res.body.id).toBe(evidenceId);
      expect(a3Res.body.state).toBe('Ready');

      const attemptsReady = await pgClient.query<{ generation: number; state: string }>(
        `SELECT "generation", "state"::text AS "state"
         FROM "evidence_upload_attempts"
         WHERE "operation_id" = $1::uuid
         ORDER BY "generation" ASC`,
        [opId],
      );
      expect(attemptsReady.rows).toEqual([
        { generation: 1, state: 'Committed' },
        { generation: 2, state: 'RejectedNoCommit' },
        { generation: 3, state: 'RejectedNoCommit' },
      ]);

      const delRes = await mutate(
        ownerA,
        request(server()).post(`/api/v1/evidence/${evidenceId}/delete`),
      ).send({
        projectId,
        expectedFindingCount: 0,
        expectedObservationCount: 0,
        expectedRetestCount: 0,
      });
      expect(delRes.status).toBe(200);
      expect(delRes.body.state).toBe('Deleted');
      expect(delRes.body.quotaReleased).toBe(true);
      expect(await origLocate(activeOpKey!)).toBeNull();
    } finally {
      releaseA1();
      releaseA2();
      storage.putOnce = origPutOnce;
      storage.locate = origLocate;
    }
  });
});
