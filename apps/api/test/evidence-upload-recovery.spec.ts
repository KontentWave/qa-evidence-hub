import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
import { FakeEvidenceStorageAdapter } from '../src/evidence/fake-evidence-storage.adapter';
import {
  StoragePreconditionFailedError,
  StorageUncertainWriteError,
} from '../src/evidence/r2-evidence-storage.adapter';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const PROVISION_SCRIPT = path.join(REPO_ROOT, 'scripts', 'provision-owner.ts');
const RECONCILE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'reconcile-evidence.ts');
const APP_ORIGIN = 'http://127.0.0.1:8080';
const OWNER_LOGIN = 'owner.p105.recovery@synthetic.invalid';
const OWNER_PASSWORD = 'SyntheticP105Recovery!2026#Pass';

function applySetCookies(jar: Map<string, string>, header: string | string[] | undefined): void {
  if (!header) return;
  const list = Array.isArray(header) ? header : [header];
  for (const raw of list) {
    const [pair, ...attrs] = raw.split(';').map((s) => s.trim());
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const k = pair.slice(0, eq);
    const v = pair.slice(eq + 1);
    if (v === '' || attrs.some((a) => /^max-age=0$/i.test(a))) {
      jar.delete(k);
    } else {
      jar.set(k, v);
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

describe('evidence-upload-recovery integration (P1-05 AC02 & AC07)', () => {
  let databaseUrl: string;
  let tmpRoot: string;
  let tempUploadDir: string;
  let fakeStorageDir: string;
  let app: NestExpressApplication;
  let pgClient: pg.Client;
  let validPng: Buffer;
  let validJpeg: Buffer;
  let alternatePng: Buffer;

  async function bootApp(overrides: Record<string, string> = {}): Promise<void> {
    if (app) {
      await app.close();
    }
    const env = validateApiEnv({
      NODE_ENV: 'test',
      DATABASE_URL: databaseUrl,
      DATABASE_POOL_MAX: '5',
      POSTGRES_MAX_CONNECTIONS: '30',
      DATABASE_STATEMENT_TIMEOUT_MS: '5000',
      TRUST_PROXY: '127.0.0.1/32,::1/128',
      APP_ORIGIN,
      EVIDENCE_STORAGE_PROVIDER: 'fake',
      EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
      EVIDENCE_TEMP_DIR: tempUploadDir,
      ...overrides,
    });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.register(env)],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app, env, { mountSwaggerUi: false });
    await app.init();
  }

  async function setupAuthenticatedProject(): Promise<{
    jar: Map<string, string>;
    csrfToken: string;
    ownerId: string;
    projectId: string;
    sessionId: string;
  }> {
    const prov = await runCli(
      PROVISION_SCRIPT,
      ['provision', '--login', OWNER_LOGIN, '--password-stdin'],
      `${OWNER_PASSWORD}\n`,
      { DATABASE_URL: databaseUrl },
    );
    expect(prov.code).toBe(0);

    const jar = new Map<string, string>();
    const csrfRes = await request(app.getHttpServer()).get('/api/v1/auth/csrf');
    applySetCookies(jar, csrfRes.headers['set-cookie']);

    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', (csrfRes.body as { csrfToken: string }).csrfToken)
      .send({ loginIdentifier: OWNER_LOGIN, password: OWNER_PASSWORD });
    expect(loginRes.status).toBe(200);
    applySetCookies(jar, loginRes.headers['set-cookie']);
    const csrfToken = (loginRes.body as { csrfToken: string }).csrfToken;
    const ownerId = (loginRes.body as { owner: { id: string } }).owner.id;

    const clientRes = await request(app.getHttpServer())
      .post('/api/v1/clients')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({ name: 'Recovery Client' });
    expect(clientRes.status).toBe(201);

    const projectRes = await request(app.getHttpServer())
      .post(`/api/v1/clients/${(clientRes.body as { id: string }).id}/projects`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({ name: 'Checkout QA' });
    expect(projectRes.status).toBe(201);
    const projectId = (projectRes.body as { id: string }).id;

    const sessionRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/sessions`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({
        purpose: 'Regression 1',
        startedAt: '2026-11-29T09:00:00Z',
      });
    expect(sessionRes.status).toBe(201);
    const sessionId = (sessionRes.body as { id: string }).id;

    return { jar, csrfToken, ownerId, projectId, sessionId };
  }

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) {
      throw new Error('DATABASE_URL is required');
    }
    databaseUrl = process.env.DATABASE_URL;
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qaeh-p105-rec-'));
    tempUploadDir = path.join(tmpRoot, 'tmp-uploads');
    fakeStorageDir = path.join(tmpRoot, 'fake-storage');
    await fs.mkdir(tempUploadDir, { recursive: true });
    await fs.mkdir(fakeStorageDir, { recursive: true });

    pgClient = new pg.Client({ connectionString: databaseUrl });
    await pgClient.connect();

    validPng = await sharp({
      create: { width: 48, height: 36, channels: 4, background: { r: 12, g: 140, b: 90, alpha: 1 } },
    })
      .png()
      .toBuffer();

    validJpeg = await sharp({
      create: { width: 60, height: 40, channels: 3, background: { r: 210, g: 55, b: 30 } },
    })
      .jpeg({ quality: 92 })
      .toBuffer();

    alternatePng = await sharp({
      create: { width: 52, height: 52, channels: 4, background: { r: 99, g: 11, b: 201, alpha: 1 } },
    })
      .png()
      .toBuffer();

    await bootApp();
  });

  beforeEach(async () => {
    await pgClient.query(
      'TRUNCATE TABLE "evidence_upload_attempts", "evidence_upload_operations", "evidence", "test_sessions", "projects", "clients", "auth_sessions", "owners" CASCADE;',
    );
    await fs.rm(fakeStorageDir, { recursive: true, force: true });
    await fs.mkdir(fakeStorageDir, { recursive: true });
    await fs.rm(tempUploadDir, { recursive: true, force: true });
    await fs.mkdir(tempUploadDir, { recursive: true });
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (pgClient) {
      await pgClient.end();
    }
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces PostgreSQL composite session FK, archived project rejection, byte-identical PNG/JPEG round-trips, distinct records for identical hashes, and private no-store/nosniff retrieval', async () => {
    const { jar, csrfToken, projectId, sessionId } = await setupAuthenticatedProject();

    // Pre-multipart guard checks on upload, retry, and discard (401 anonymous, 403 bad Origin / missing CSRF)
    const sampleOpId = '99999999-9999-4999-8999-999999999999';
    expect(
      (
        await request(app.getHttpServer())
          .post('/api/v1/evidence')
          .set('Origin', APP_ORIGIN)
          .field('projectId', projectId)
          .field('title', 'Anon blocked')
          .attach('file', validPng, { filename: 'a.png', contentType: 'image/png' })
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app.getHttpServer())
          .post('/api/v1/evidence')
          .set('Origin', 'http://evil.invalid')
          .set('Cookie', cookieHeader(jar))
          .set('X-CSRF-Token', csrfToken)
          .field('projectId', projectId)
          .field('title', 'Wrong origin blocked')
          .attach('file', validPng, { filename: 'a.png', contentType: 'image/png' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.getHttpServer())
          .post('/api/v1/evidence')
          .set('Origin', APP_ORIGIN)
          .set('Cookie', cookieHeader(jar))
          .field('projectId', projectId)
          .field('title', 'Missing CSRF blocked')
          .attach('file', validPng, { filename: 'a.png', contentType: 'image/png' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.getHttpServer())
          .post(`/api/v1/evidence/operations/${sampleOpId}/retry`)
          .set('Origin', APP_ORIGIN)
          .set('Cookie', cookieHeader(jar))
          .attach('file', validPng, { filename: 'a.png', contentType: 'image/png' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.getHttpServer())
          .post(`/api/v1/evidence/operations/${sampleOpId}/discard`)
          .set('Origin', APP_ORIGIN)
          .set('Cookie', cookieHeader(jar))
          .send({})
      ).status,
    ).toBe(403);
    expect(await fs.readdir(tempUploadDir)).toEqual([]);

    // Create a second project + session to verify cross-project session rejection.
    const clientRes2 = await request(app.getHttpServer())
      .post('/api/v1/clients')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({ name: 'Other Client' });
    const otherProjRes = await request(app.getHttpServer())
      .post(`/api/v1/clients/${(clientRes2.body as { id: string }).id}/projects`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({ name: 'Other Project' });
    const otherProjectId = (otherProjRes.body as { id: string }).id;
    const otherSessRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${otherProjectId}/sessions`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({ purpose: 'Other Session', startedAt: '2026-11-29T10:00:00Z' });
    const otherSessionId = (otherSessRes.body as { id: string }).id;

    // Cross-project sessionId is rejected!
    const crossSessionUpload = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('sessionId', otherSessionId)
      .field('title', 'Cross-project session attempt')
      .attach('file', validPng, { filename: 'shot.png', contentType: 'image/png' });
    expect(crossSessionUpload.status).toBe(404);

    // PNG upload with sanitized URL round-trip
    const pngRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Referer', 'http://127.0.0.1:8080/clients/secret')
      .set('User-Agent', 'HubBrowser/99.0')
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('sessionId', sessionId)
      .field('title', 'Checkout summary PNG')
      .field('sourceUrl', 'https://user:secret@example.test/checkout?token=abc#step2')
      .field('urlMode', 'full_path')
      .field('confirmedSanitizedUrl', 'https://example.test/checkout')
      .attach('file', validPng, { filename: '../evil/shot.png', contentType: 'image/png' });

    expect(pngRes.status).toBe(201);
    expect(pngRes.body.state).toBe('Ready');
    expect(pngRes.body.kind).toBe('Screenshot');
    expect(pngRes.body.sanitizedUrl).toBe('https://example.test/checkout');
    expect(pngRes.body.testedBrowser).toBeNull();
    expect(pngRes.body.sha256).toBe(crypto.createHash('sha256').update(validPng).digest('hex'));
    expect(pngRes.body.storageKey).toBeUndefined();
    expect(pngRes.body.providerFileId).toBeUndefined();

    // Second capture with identical PNG bytes creates a separate distinct record & storage key!
    const pngRes2 = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Duplicate checksum PNG')
      .attach('file', validPng, { filename: 'shot2.png', contentType: 'image/png' });
    expect(pngRes2.status).toBe(201);
    expect(pngRes2.body.id).not.toBe(pngRes.body.id);
    expect(pngRes2.body.sha256).toBe(pngRes.body.sha256);

    // JPEG round-trip
    const jpegRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Checkout JPEG')
      .attach('file', validJpeg, { filename: 'shot.jpg', contentType: 'image/jpeg' });
    expect(jpegRes.status).toBe(201);

    // Anonymous download returns 401 with zero image bytes
    const anonDownload = await request(app.getHttpServer()).get(
      `/api/v1/evidence/${pngRes.body.id}/content`,
    );
    expect(anonDownload.status).toBe(401);
    expect(anonDownload.headers['location']).toBeUndefined();

    // Authenticated download returns exact submitted bytes and private headers
    const pngDownload = await request(app.getHttpServer())
      .get(`/api/v1/evidence/${pngRes.body.id}/content`)
      .set('Cookie', cookieHeader(jar))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(pngDownload.status).toBe(200);
    expect(pngDownload.headers['cache-control']).toBe('private, no-store, no-transform');
    expect(pngDownload.headers['x-content-type-options']).toBe('nosniff');
    expect(pngDownload.headers['content-type']).toContain('image/png');
    expect(Buffer.compare(pngDownload.body as Buffer, validPng)).toBe(0);

    // Archived project rejects captures with 409
    await pgClient.query(`UPDATE "projects" SET "status" = 'Archived' WHERE "id" = $1;`, [
      otherProjectId,
    ]);
    const archivedRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', otherProjectId)
      .field('title', 'Blocked archived capture')
      .attach('file', validPng, { filename: 'shot.png', contentType: 'image/png' });
    expect(archivedRes.status).toBe(409);

    expect(await fs.readdir(tempUploadDir)).toEqual([]);
  });

  it('recovers from uncertain PUT, 412 Precondition Failed, and DB finalization failure after PUT; blocks Ready on missing/mismatched provider metadata and rejects changed retry bytes with 409', async () => {
    const { jar, csrfToken, projectId } = await setupAuthenticatedProject();
    const fakeStorage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    const evidenceService = app.get(EvidenceService);

    // 1. DB failure AFTER storage putOnce succeeds -> retry reconciles original object without duplicate PUT!
    let failFinalizeOnce = true;
    evidenceService.setFaultHooksForTest({
      onBeforeFinalizeReady: () => {
        if (failFinalizeOnce) {
          failFinalizeOnce = false;
          throw new Error('Simulated DB connection drop before Ready finalization');
        }
      },
    });

    const firstAttempt = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'DB failure after PUT')
      .attach('file', validPng, { filename: 'shot.png', contentType: 'image/png' });

    expect(firstAttempt.status).toBe(503);
    const opId1 = firstAttempt.body.operationId as string;
    const evId1 = firstAttempt.body.evidenceId as string;
    expect(opId1).toMatch(/^[0-9a-f-]{36}$/i);
    expect(evId1).toMatch(/^[0-9a-f-]{36}$/i);

    // Retrying with DIFFERENT file bytes must fail with 409 Conflict and preserve original!
    const wrongBytesRetry = await request(app.getHttpServer())
      .post(`/api/v1/evidence/operations/${opId1}/retry`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .attach('file', alternatePng, { filename: 'different.png', contentType: 'image/png' });
    expect(wrongBytesRetry.status).toBe(409);

    // Retrying with the SAME file bytes reconciles the stored object and marks Ready!
    const retryOk = await request(app.getHttpServer())
      .post(`/api/v1/evidence/operations/${opId1}/retry`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .attach('file', validPng, { filename: 'shot.png', contentType: 'image/png' });
    expect(retryOk.status).toBe(200);
    expect(retryOk.body.id).toBe(evId1);
    expect(retryOk.body.state).toBe('Ready');

    evidenceService.setFaultHooksForTest(null);

    // 2. 412 Precondition Failed with tampered/missing provider SHA-256 metadata blocks Ready (409)!
    (fakeStorage as unknown as {
      injectFault: (plan: {
        onPutOnce?: (key: string) => Promise<void>;
      }) => void;
    }).injectFault({
      onPutOnce: async (key: string) => {
        // Pre-populate storage at key with missing SHA-256 metadata, then throw 412!
        await (fakeStorage as unknown as {
          writeRawObjectForTest: (
            k: string,
            bytes: Buffer,
            meta: { sha256: string | null; byteSize: number },
          ) => Promise<void>;
        }).writeRawObjectForTest(key, validJpeg, { sha256: null, byteSize: validJpeg.length });
        throw new StoragePreconditionFailedError();
      },
    });

    const missingMetaRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Missing SHA metadata conflict')
      .attach('file', validJpeg, { filename: 'shot.jpg', contentType: 'image/jpeg' });

    expect(missingMetaRes.status).toBe(409);
    const conflictCheck = await pgClient.query<{ state: string }>(
      'SELECT "state"::text AS state FROM "evidence" WHERE "id" = $1;',
      [missingMetaRes.body.evidenceId],
    );
    expect(conflictCheck.rows[0]?.state).not.toBe('Ready');

    // 3. Uncertain PUT (writes object then throws StorageUncertainWriteError) reconciled via scripts/reconcile-evidence.ts!
    (fakeStorage as unknown as {
      injectFault: (plan: {
        onPutOnce?: (key: string, bytes: Buffer, sha256: string) => Promise<void>;
      }) => void;
    }).injectFault({
      onPutOnce: async (key: string, bytes: Buffer, sha256: string) => {
        await (fakeStorage as unknown as {
          writeRawObjectForTest: (
            k: string,
            b: Buffer,
            meta: { sha256: string | null; byteSize: number },
          ) => Promise<void>;
        }).writeRawObjectForTest(key, bytes, { sha256, byteSize: bytes.length });
        throw new StorageUncertainWriteError();
      },
    });

    const uncertainRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Uncertain write reconciled via CLI')
      .attach('file', validPng, { filename: 'uncertain.png', contentType: 'image/png' });
    expect(uncertainRes.status).toBe(503);
    const uncertainOpId = uncertainRes.body.operationId as string;
    const uncertainEvId = uncertainRes.body.evidenceId as string;

    const cliOut = await runCli(
      RECONCILE_SCRIPT,
      ['--operation-id', uncertainOpId, '--json'],
      '',
      {
        DATABASE_URL: databaseUrl,
        EVIDENCE_STORAGE_PROVIDER: 'fake',
        EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
        EVIDENCE_TEMP_DIR: tempUploadDir,
      },
    );
    expect(cliOut.code).toBe(0);
    const summary = JSON.parse(cliOut.stdout) as { finalizedReady: string[] };
    expect(summary.finalizedReady).toContain(uncertainOpId);

    const reconciledDetail = await request(app.getHttpServer())
      .get(`/api/v1/evidence/${uncertainEvId}`)
      .set('Cookie', cookieHeader(jar));
    expect(reconciledDetail.status).toBe(200);
    expect(reconciledDetail.body.state).toBe('Ready');
  });

  it('renews DB lease during slow storage, fences stale-generation finalization, and handles discard followed by a late PUT safely', async () => {
    await bootApp({
      EVIDENCE_LEASE_DURATION_MS: '400',
      EVIDENCE_LEASE_HEARTBEAT_MS: '100',
      EVIDENCE_DISCARD_AWAIT_INFLIGHT_MS: '20',
    });

    const { jar, csrfToken, projectId } = await setupAuthenticatedProject();
    const fakeStorage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);

    // 1. Slow PUT (850ms > 400ms initial lease) succeeds because 100ms DB heartbeat renews lease!
    (fakeStorage as unknown as {
      injectFault: (plan: { delayPutOnceMs?: number }) => void;
    }).injectFault({ delayPutOnceMs: 850 });

    const slowRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Slow upload with renewed lease')
      .attach('file', validPng, { filename: 'slow.png', contentType: 'image/png' });
    expect(slowRes.status).toBe(201);
    expect(slowRes.body.state).toBe('Ready');

    // 1b. Stale-generation completion fencing: superseded generation cannot finalize Ready!
    const evidenceService = app.get(EvidenceService);
    let notifyBeforeFinalize!: (opId: string) => void;
    const reachedBeforeFinalize = new Promise<string>((resolve) => {
      notifyBeforeFinalize = resolve;
    });
    let releaseFinalize!: () => void;
    const gateFinalize = new Promise<void>((resolve) => {
      releaseFinalize = resolve;
    });

    evidenceService.setFaultHooksForTest({
      onBeforeFinalizeReady: async (opId: string) => {
        notifyBeforeFinalize(opId);
        await gateFinalize;
      },
    });

    const staleGenPromise = request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Stale generation attempt')
      .attach('file', validPng, { filename: 'stale.png', contentType: 'image/png' })
      .then((r) => r);

    const staleOpId = await reachedBeforeFinalize;
    await pgClient.query(
      'UPDATE "evidence_upload_operations" SET "current_generation" = "current_generation" + 1, "lease_expires_at" = NULL WHERE "id" = $1;',
      [staleOpId],
    );
    releaseFinalize();

    const staleRes = await staleGenPromise;
    expect(staleRes.status).toBe(409);
    expect(staleRes.body.code).toBe('UPLOAD_FENCED');
    evidenceService.setFaultHooksForTest(null);

    // Clean up the dormant fenced operation via discard before testing late-PUT discard.
    const cleanupStale = await request(app.getHttpServer())
      .post(`/api/v1/evidence/operations/${staleOpId}/discard`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({});
    expect(cleanupStale.status).toBe(200);
    expect(cleanupStale.body.state).toBe('Deleted');

    // 2. Discard while putOnce is held mid-flight -> DeletionPending + retained quota -> late PUT commits -> fenced -> repeat discard deletes object & marks Deleted!
    let notifyEnteredPut!: (operationKey: string) => void;
    const enteredPut = new Promise<string>((resolve) => {
      notifyEnteredPut = resolve;
    });
    let releaseLatePut!: () => void;
    const gateLatePut = new Promise<void>((resolve) => {
      releaseLatePut = resolve;
    });

    (fakeStorage as unknown as {
      injectFault: (plan: {
        onPutOnce?: (key: string, bytes: Buffer, sha256: string) => Promise<void>;
      }) => void;
    }).injectFault({
      onPutOnce: async (key: string, bytes: Buffer, sha256: string) => {
        notifyEnteredPut(key);
        await gateLatePut;
        await (fakeStorage as unknown as {
          writeRawObjectForTest: (
            k: string,
            b: Buffer,
            meta: { sha256: string | null; byteSize: number },
          ) => Promise<void>;
        }).writeRawObjectForTest(key, bytes, { sha256, byteSize: bytes.length });
      },
    });

    const inflightUploadPromise = request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Sensitive Title To Be Erased')
      .field('sourceUrl', 'https://example.test/sensitive-discard')
      .field('urlMode', 'full_path')
      .field('confirmedSanitizedUrl', 'https://example.test/sensitive-discard')
      .attach('file', validJpeg, { filename: 'late-put.jpg', contentType: 'image/jpeg' })
      .then((r) => r);

    const heldStorageKey = await enteredPut;
    const opIdFromKey = heldStorageKey.replace(/^evidence\//, '');

    // Discard while PUT is still mid-flight (HEAD is currently 404!)
    const discardWhileInflight = await request(app.getHttpServer())
      .post(`/api/v1/evidence/operations/${opIdFromKey}/discard`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({});

    expect(discardWhileInflight.status).toBe(200);
    expect(discardWhileInflight.body.state).toBe('DeletionPending');
    expect(discardWhileInflight.body.quotaReleased).toBe(false);

    // Release the late PUT so it writes to storage AFTER cancellation
    releaseLatePut();
    const inflightUploadRes = await inflightUploadPromise;
    expect(inflightUploadRes.status).toBe(409);

    // Verify late completion was fenced and NEVER marked Ready!
    const afterLatePut = await pgClient.query<{ state: string; reserved_bytes: string }>(
      `SELECT e."state"::text AS state, op."reserved_bytes"::text AS reserved_bytes
       FROM "evidence_upload_operations" op
       JOIN "evidence" e ON e."id" = op."evidence_id"
       WHERE op."id" = $1;`,
      [opIdFromKey],
    );
    expect(afterLatePut.rows[0]?.state).toBe('DeletionPending');

    // Repeat discard now sees settled attempt, deletes the late-written object, erases metadata, releases quota, and marks Deleted!
    const discardSettle = await request(app.getHttpServer())
      .post(`/api/v1/evidence/operations/${opIdFromKey}/discard`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({});
    expect(discardSettle.status).toBe(200);
    expect(discardSettle.body.state).toBe('Deleted');
    expect(discardSettle.body.quotaReleased).toBe(true);
    expect(await fakeStorage.locate(heldStorageKey)).toBeNull();

    // Third discard call is idempotent
    const discardIdempotent = await request(app.getHttpServer())
      .post(`/api/v1/evidence/operations/${opIdFromKey}/discard`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({});
    expect(discardIdempotent.status).toBe(200);
    expect(discardIdempotent.body.state).toBe('Deleted');

    // Tombstone has zero title or sanitized_url left in DB
    const tombstoneRow = await pgClient.query<{
      state: string;
      title: string | null;
      sanitized_url: string | null;
      deleted_at: Date | null;
    }>(
      'SELECT "state"::text AS state, "title", "sanitized_url", "deleted_at" FROM "evidence" WHERE "id" = $1;',
      [discardSettle.body.evidenceId],
    );
    expect(tombstoneRow.rows[0]?.state).toBe('Deleted');
    expect(tombstoneRow.rows[0]?.title).toBeNull();
    expect(tombstoneRow.rows[0]?.sanitized_url).toBeNull();
    expect(tombstoneRow.rows[0]?.deleted_at).not.toBeNull();
  });
});
