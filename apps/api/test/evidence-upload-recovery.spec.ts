import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type PutObjectCommandInput,
  S3ServiceException,
  type S3Client,
} from '@aws-sdk/client-s3';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { validateApiEnv } from '../src/config/env.validation';
import { EVIDENCE_STORAGE_PORT, type EvidenceStoragePort } from '../src/evidence/evidence-storage.port';
import { EvidenceValidator } from '../src/evidence/evidence-validator';
import { EvidenceService } from '../src/evidence/evidence.service';
import { FakeEvidenceStorageAdapter } from '../src/evidence/fake-evidence-storage.adapter';
import {
  R2EvidenceStorageAdapter,
  StoragePreconditionFailedError,
  StorageProviderRejectedError,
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

interface SimulatedR2Object {
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly etag: string;
}

// In-memory stand-in for the S3 transport under R2EvidenceStorageAdapter. The conditional PUT is answered with the
// error the AWS SDK raises for a gateway response with the configured 5xx status (status only in $metadata) while the
// origin keeps writing: the object only appears once landDelayedWrite() runs, and HEAD reports 404 until then.
class SimulatedR2Bucket {
  public readonly putInputs: PutObjectCommandInput[] = [];
  public deleteCalls = 0;
  private readonly objects = new Map<string, SimulatedR2Object>();
  private delayedWrite: { readonly key: string; readonly object: SimulatedR2Object } | null = null;

  public readonly client = {
    send: (command: unknown): Promise<unknown> => this.dispatch(command),
    destroy: (): void => undefined,
  } as unknown as Pick<S3Client, 'send' | 'destroy'>;

  constructor(private readonly putStatus: number) {}

  public objectKeys(): string[] {
    return [...this.objects.keys()].sort();
  }

  public landDelayedWrite(): string {
    const pending = this.delayedWrite;
    if (!pending) {
      throw new Error('No delayed write is pending in the simulated bucket.');
    }
    this.delayedWrite = null;
    this.objects.set(pending.key, pending.object);
    return pending.key;
  }

  private async dispatch(command: unknown): Promise<unknown> {
    if (command instanceof PutObjectCommand) {
      const input = command.input;
      this.putInputs.push(input);
      const chunks: Buffer[] = [];
      for await (const chunk of input.Body as Readable) {
        chunks.push(Buffer.from(chunk as Uint8Array));
      }
      this.delayedWrite = {
        key: input.Key ?? '',
        object: {
          bytes: Buffer.concat(chunks),
          sha256: input.Metadata?.sha256 ?? '',
          etag: `"simulated-${crypto.randomUUID()}"`,
        },
      };
      throw new S3ServiceException({
        name: 'Unknown',
        message: 'UnknownError',
        $fault: 'server',
        $metadata: { httpStatusCode: this.putStatus },
      });
    }
    if (command instanceof HeadObjectCommand) {
      const object = this.objects.get(command.input.Key ?? '');
      if (!object) {
        throw new S3ServiceException({
          name: 'NotFound',
          message: 'NotFound',
          $fault: 'client',
          $metadata: { httpStatusCode: 404 },
        });
      }
      return {
        ContentLength: object.bytes.length,
        Metadata: { sha256: object.sha256 },
        ETag: object.etag,
      };
    }
    if (command instanceof DeleteObjectCommand) {
      this.deleteCalls += 1;
      this.objects.delete(command.input.Key ?? '');
      return {};
    }
    throw new Error('Unsupported command for the simulated R2 bucket.');
  }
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

  async function createIsolatedApp(
    overrides: Record<string, string> = {},
    storageOverride?: EvidenceStoragePort,
  ): Promise<NestExpressApplication> {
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

    const moduleBuilder = Test.createTestingModule({
      imports: [AppModule.register(env)],
    });
    if (storageOverride) {
      moduleBuilder.overrideProvider(EVIDENCE_STORAGE_PORT).useValue(storageOverride);
    }
    const moduleRef = await moduleBuilder.compile();

    const nextApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nextApp, env, { mountSwaggerUi: false });
    await nextApp.init();
    return nextApp;
  }

  async function bootApp(
    overrides: Record<string, string> = {},
    storageOverride?: EvidenceStoragePort,
  ): Promise<void> {
    if (app) {
      await app.close();
    }
    app = await createIsolatedApp(overrides, storageOverride);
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

  it('retains DeletionPending and quota reservation across API restart and post-settle_after normal/forced reconciliation while object is absent, then cleans up late write without Ready resurrection', async () => {
    await bootApp({
      EVIDENCE_UNCERTAIN_WRITE_SETTLE_MS: '80',
      EVIDENCE_DISCARD_AWAIT_INFLIGHT_MS: '20',
    });

    const { jar, csrfToken, ownerId, projectId } = await setupAuthenticatedProject();
    const initialStorage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    const outOfBandStorageWriter = new FakeEvidenceStorageAdapter({ storageDir: fakeStorageDir });

    let notifyEnteredPut!: (captured: {
      readonly key: string;
      readonly bytes: Buffer;
      readonly sha256: string;
    }) => void;
    const enteredPut = new Promise<{
      readonly key: string;
      readonly bytes: Buffer;
      readonly sha256: string;
    }>((resolve) => {
      notifyEnteredPut = resolve;
    });

    let releaseHeldWrite!: () => void;
    const gateHeldWrite = new Promise<void>((resolve) => {
      releaseHeldWrite = resolve;
    });

    let notifyLateWriteCommitted!: () => void;
    const lateWriteCommitted = new Promise<void>((resolve) => {
      notifyLateWriteCommitted = resolve;
    });

    initialStorage.injectFault({
      onPutOnce: async (key: string, bytes: Buffer, sha256: string) => {
        notifyEnteredPut({ key, bytes, sha256 });
        await gateHeldWrite;
        await outOfBandStorageWriter.writeRawObjectForTest(key, bytes, {
          sha256,
          byteSize: bytes.length,
        });
        notifyLateWriteCommitted();
      },
    });

    let restartedApp: NestExpressApplication | null = null;
    let uploadPromise: Promise<request.Response | null> | null = null;

    try {
      uploadPromise = request(app.getHttpServer())
        .post('/api/v1/evidence')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .field('projectId', projectId)
        .field('title', 'Held across restart and discarded')
        .attach('file', validPng, { filename: 'held-restart.png', contentType: 'image/png' })
        .then((res) => res)
        .catch(() => null);

      const held = await enteredPut;
      const opId = held.key.replace(/^evidence\//, '');

      const discardRes = await request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opId}/discard`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .send({});
      expect(discardRes.status).toBe(200);
      expect(discardRes.body.state).toBe('DeletionPending');
      expect(discardRes.body.quotaReleased).toBe(false);
      const evidenceId = discardRes.body.evidenceId as string;

      // Boot a fresh API instance with empty in-memory attempt tracking sharing the same DB & storage.
      restartedApp = await createIsolatedApp({
        EVIDENCE_UNCERTAIN_WRITE_SETTLE_MS: '80',
        EVIDENCE_DISCARD_AWAIT_INFLIGHT_MS: '20',
      });

      const freshStorage = restartedApp.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
      const freshService = restartedApp.get(EvidenceService);
      const actor = {
        ownerId,
        sessionId: 'restart-reconcile-check',
        loginIdentifier: OWNER_LOGIN,
        timezone: 'Europe/Bratislava',
      };

      // Advance past settle_after in PostgreSQL while the storage write is still held and object is absent.
      for (let i = 0; i < 40; i += 1) {
        const check = await pgClient.query<{ elapsed: boolean }>(
          'SELECT (CURRENT_TIMESTAMP >= "settle_after") AS elapsed FROM "evidence_upload_attempts" WHERE "operation_id" = $1;',
          [opId],
        );
        if (check.rows[0]?.elapsed) {
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(await freshStorage.locate(held.key)).toBeNull();

      // Both normal and --force-settle-orphaned reconciliation must retain DeletionPending and reservation!
      const normalReconcile = await freshService.reconcileUnresolvedOperations(actor);
      expect(normalReconcile.completedDeletions).toEqual([]);
      expect(normalReconcile.deferredUncertain).toContain(opId);

      const forcedCliOut = await runCli(
        RECONCILE_SCRIPT,
        ['--operation-id', opId, '--force-settle-orphaned', '--json'],
        '',
        {
          DATABASE_URL: databaseUrl,
          EVIDENCE_STORAGE_PROVIDER: 'fake',
          EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
          EVIDENCE_TEMP_DIR: tempUploadDir,
        },
      );
      expect(forcedCliOut.code).toBe(0);
      const forcedSummary = JSON.parse(forcedCliOut.stdout) as {
        completedDeletions: string[];
        deferredUncertain: string[];
      };
      expect(forcedSummary.completedDeletions).toEqual([]);
      expect(forcedSummary.deferredUncertain).toContain(opId);

      const snapWhileAbsent = await freshService.getOwnerQuotaSnapshot(actor);
      expect(snapWhileAbsent.reservedBytes).toBe(validPng.length);
      expect(snapWhileAbsent.usedBytes).toBe(0);

      // Repeat discard on fresh API memory while object is still absent also keeps DeletionPending.
      const discardStillUncertain = await request(restartedApp.getHttpServer())
        .post(`/api/v1/evidence/operations/${opId}/discard`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .send({});
      expect(discardStillUncertain.status).toBe(200);
      expect(discardStillUncertain.body.state).toBe('DeletionPending');
      expect(discardStillUncertain.body.quotaReleased).toBe(false);

      // Let the late storage write finish committing to storage.
      releaseHeldWrite();
      await lateWriteCommitted;
      const fencedUploadRes = await uploadPromise;
      expect(fencedUploadRes?.status).toBe(409);

      // Even if the original process crashed before marking the attempt Committed in DB, simulate
      // an orphaned InFlight attempt with the committed object present in storage to verify storage-backed proof too.
      await pgClient.query(
        `UPDATE "evidence_upload_attempts"
         SET "state" = 'InFlight', "settled_at" = NULL
         WHERE "operation_id" = $1;`,
        [opId],
      );

      // Verify screenshot never became Ready after late write landed.
      const stateAfterLateCommit = await pgClient.query<{ state: string }>(
        'SELECT "state"::text AS state FROM "evidence" WHERE "id" = $1;',
        [evidenceId],
      );
      expect(stateAfterLateCommit.rows[0]?.state).toBe('DeletionPending');
      expect(await freshStorage.locate(held.key)).not.toBeNull();

      const deniedContentRes = await request(restartedApp.getHttpServer())
        .get(`/api/v1/evidence/${evidenceId}/content`)
        .set('Cookie', cookieHeader(jar));
      expect(deniedContentRes.status).toBe(404);

      // Reconciliation cleanup observes the committed single write, removes the object, and marks Deleted.
      const cleanupSummary = await freshService.reconcileUnresolvedOperations(actor, {
        operationId: opId,
      });
      expect(cleanupSummary.finalizedReady).toEqual([]);
      expect(cleanupSummary.completedDeletions).toEqual([opId]);
      expect(await freshStorage.locate(held.key)).toBeNull();

      // Repeated discard yields Deleted with quota released once.
      const repeatDiscard1 = await request(restartedApp.getHttpServer())
        .post(`/api/v1/evidence/operations/${opId}/discard`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .send({});
      expect(repeatDiscard1.status).toBe(200);
      expect(repeatDiscard1.body.state).toBe('Deleted');
      expect(repeatDiscard1.body.quotaReleased).toBe(true);

      const repeatDiscard2 = await request(restartedApp.getHttpServer())
        .post(`/api/v1/evidence/operations/${opId}/discard`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .send({});
      expect(repeatDiscard2.status).toBe(200);
      expect(repeatDiscard2.body.state).toBe('Deleted');
      expect(repeatDiscard2.body.quotaReleased).toBe(true);

      const finalSnap = await freshService.getOwnerQuotaSnapshot(actor);
      expect(finalSnap.reservedBytes).toBe(0);
      expect(finalSnap.usedBytes).toBe(0);
    } finally {
      releaseHeldWrite();
      if (uploadPromise) {
        await uploadPromise.catch(() => null);
      }
      if (restartedApp) {
        await restartedApp.close();
      }
    }
  });

  it('keeps --dry-run CLI read-only across startup and execution while an active upload is staged and an expired PreReceipt row exists', async () => {
    await bootApp();
    const { jar, csrfToken, ownerId, projectId } = await setupAuthenticatedProject();
    const fakeStorage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    const validator = app.get(EvidenceValidator);

    const origValidate = validator.validateScreenshotFile.bind(validator);
    let notifyStaged!: (filePath: string) => void;
    const stagedReached = new Promise<string>((resolve) => {
      notifyStaged = resolve;
    });
    let releaseStagedUpload!: () => void;
    const gateStagedUpload = new Promise<void>((resolve) => {
      releaseStagedUpload = resolve;
    });

    let interceptOnce = true;
    validator.validateScreenshotFile = async (filePath: string) => {
      if (interceptOnce) {
        interceptOnce = false;
        notifyStaged(filePath);
        await gateStagedUpload;
      }
      return origValidate(filePath);
    };

    let pausedUploadPromise: Promise<request.Response> | null = null;
    try {
      pausedUploadPromise = request(app.getHttpServer())
        .post('/api/v1/evidence')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .field('projectId', projectId)
        .field('title', 'Paused while staged for dry-run')
        .attach('file', validPng, { filename: 'staged.png', contentType: 'image/png' })
        .then((res) => res);

      const stagedFilePath = await stagedReached;
      expect(Buffer.compare(await fs.readFile(stagedFilePath), validPng)).toBe(0);

      const expiredPreReceiptId = crypto.randomUUID();
      await pgClient.query(
        `INSERT INTO "evidence_upload_operations" (
           "id", "owner_id", "storage_key", "status", "reserved_bytes",
           "current_generation", "lease_expires_at", "created_at", "updated_at"
         ) VALUES (
           $1::uuid, $2::uuid, $3, 'PreReceipt', 2048,
           1, CURRENT_TIMESTAMP - interval '10 minutes', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
         );`,
        [expiredPreReceiptId, ownerId, `evidence/${expiredPreReceiptId}`],
      );

      const preReceiptBefore = await pgClient.query<{ id: string }>(
        `SELECT "id" FROM "evidence_upload_operations" WHERE "status" = 'PreReceipt' ORDER BY "created_at" ASC;`,
      );
      expect(preReceiptBefore.rows).toHaveLength(2);

      // Run actual CLI with --dry-run --json in a separate process sharing tempUploadDir & DB.
      const dryCli = await runCli(RECONCILE_SCRIPT, ['--dry-run', '--json'], '', {
        DATABASE_URL: databaseUrl,
        EVIDENCE_STORAGE_PROVIDER: 'fake',
        EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
        EVIDENCE_TEMP_DIR: tempUploadDir,
      });
      expect(dryCli.code).toBe(0);
      const drySummary = JSON.parse(dryCli.stdout) as {
        prunedPreReceiptCount: number;
        cleanedTempFilesCount: number;
      };
      expect(drySummary.prunedPreReceiptCount).toBe(0);
      expect(drySummary.cleanedTempFilesCount).toBe(0);

      // Staged bytes and both PreReceipt rows must survive, and storage receives no writes or deletes.
      expect(Buffer.compare(await fs.readFile(stagedFilePath), validPng)).toBe(0);
      const preReceiptAfterDryRun = await pgClient.query<{ id: string }>(
        `SELECT "id" FROM "evidence_upload_operations" WHERE "status" = 'PreReceipt' ORDER BY "created_at" ASC;`,
      );
      expect(preReceiptAfterDryRun.rows.map((r) => r.id)).toEqual(
        preReceiptBefore.rows.map((r) => r.id),
      );
      expect(await fs.readdir(fakeStorageDir)).toEqual([]);
      expect(fakeStorage.getStatsForTest().putCalls).toBe(0);
      expect(fakeStorage.getStatsForTest().deleteCalls).toBe(0);

      // Resume paused upload and verify it completes to Ready.
      releaseStagedUpload();
      const uploadRes = await pausedUploadPromise;
      expect(uploadRes.status).toBe(201);
      expect(uploadRes.body.state).toBe('Ready');
    } finally {
      releaseStagedUpload();
      validator.validateScreenshotFile = origValidate;
      if (pausedUploadPromise) {
        await pausedUploadPromise.catch(() => null);
      }
    }
  });

  it('preserves newer retry lease and reservation when lease-expired earlier attempt reports failure', async () => {
    await bootApp({
      EVIDENCE_LEASE_DURATION_MS: '400',
      EVIDENCE_LEASE_HEARTBEAT_MS: '100',
    });

    const { jar, csrfToken, ownerId, projectId } = await setupAuthenticatedProject();
    const fakeStorage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    const evidenceService = app.get(EvidenceService);

    let notifyAttemptAInPut!: (key: string) => void;
    const attemptAInPut = new Promise<string>((resolve) => {
      notifyAttemptAInPut = resolve;
    });
    let releaseAttemptAFailure!: () => void;
    const gateAttemptAFailure = new Promise<void>((resolve) => {
      releaseAttemptAFailure = resolve;
    });

    let notifyAttemptBInPut!: () => void;
    const attemptBInPut = new Promise<void>((resolve) => {
      notifyAttemptBInPut = resolve;
    });
    let releaseAttemptBSuccess!: () => void;
    const gateAttemptBSuccess = new Promise<void>((resolve) => {
      releaseAttemptBSuccess = resolve;
    });

    let putAttemptNumber = 0;
    const origPutOnce = fakeStorage.putOnce.bind(fakeStorage);
    fakeStorage.putOnce = async (storageKey, byteStream, mimeType, checksum, options) => {
      putAttemptNumber += 1;
      if (putAttemptNumber === 1) {
        for await (const _chunk of byteStream) {
          // drain
        }
        notifyAttemptAInPut(storageKey);
        await gateAttemptAFailure;
        throw new StorageProviderRejectedError('Late provider failure from expired attempt A');
      }
      notifyAttemptBInPut();
      await gateAttemptBSuccess;
      return origPutOnce(storageKey, byteStream, mimeType, checksum, options);
    };

    let attemptAPromise: Promise<request.Response> | null = null;
    let attemptBPromise: Promise<request.Response> | null = null;
    try {
      attemptAPromise = request(app.getHttpServer())
        .post('/api/v1/evidence')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .field('projectId', projectId)
        .field('title', 'Retry survives stale failure')
        .attach('file', validPng, { filename: 'retry-race.png', contentType: 'image/png' })
        .then((res) => res);

      const storageKey = await attemptAInPut;
      const opId = storageKey.replace(/^evidence\//, '');

      // Deterministically expire Attempt A's DB lease so heartbeat stops renewing and A loses its lease.
      await pgClient.query(
        'UPDATE "evidence_upload_operations" SET "lease_expires_at" = CURRENT_TIMESTAMP - interval \'1 second\' WHERE "id" = $1;',
        [opId],
      );

      // Attempt B acquires generation 2 with a fresh live lease.
      attemptBPromise = request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opId}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'retry-race.png', contentType: 'image/png' })
        .then((res) => res);

      await attemptBInPut;

      // Stale Attempt A now reports failure while Attempt B owns generation 2.
      releaseAttemptAFailure();
      const attemptARes = await attemptAPromise;
      expect(attemptARes.status).toBe(503);

      // Attempt A recorded its own outcome, while B keeps its live lease, Pending state, and reservation!
      const attemptsMidFlight = await pgClient.query<{ generation: number; state: string }>(
        'SELECT "generation", "state"::text AS state FROM "evidence_upload_attempts" WHERE "operation_id" = $1 ORDER BY "generation" ASC;',
        [opId],
      );
      expect(attemptsMidFlight.rows).toEqual([
        { generation: 1, state: 'RejectedNoCommit' },
        { generation: 2, state: 'InFlight' },
      ]);

      const opMidFlight = await pgClient.query<{
        status: string;
        current_generation: number;
        lease_live: boolean;
        reserved_bytes: string;
        evidence_state: string;
      }>(
        `SELECT
           op."status"::text AS status,
           op."current_generation",
           (op."lease_expires_at" IS NOT NULL AND op."lease_expires_at" > CURRENT_TIMESTAMP) AS lease_live,
           op."reserved_bytes"::text AS reserved_bytes,
           e."state"::text AS evidence_state
         FROM "evidence_upload_operations" op
         JOIN "evidence" e ON e."id" = op."evidence_id"
         WHERE op."id" = $1;`,
        [opId],
      );
      expect(opMidFlight.rows[0]).toEqual({
        status: 'Pending',
        current_generation: 2,
        lease_live: true,
        reserved_bytes: String(validPng.length),
        evidence_state: 'Pending',
      });

      // Let Attempt B finish and finalize Ready.
      releaseAttemptBSuccess();
      const attemptBRes = await attemptBPromise;
      expect(attemptBRes.status).toBe(200);
      expect(attemptBRes.body.state).toBe('Ready');
      expect(attemptBRes.body.byteSize).toBe(validPng.length);

      const downloaded = await request(app.getHttpServer())
        .get(`/api/v1/evidence/${attemptBRes.body.id}/content`)
        .set('Cookie', cookieHeader(jar))
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      expect(downloaded.status).toBe(200);
      expect(Buffer.compare(downloaded.body as Buffer, validPng)).toBe(0);

      const quotaAfterReady = await evidenceService.getOwnerQuotaSnapshot({
        ownerId,
        sessionId: 'retry-quota-check',
        loginIdentifier: OWNER_LOGIN,
        timezone: 'Europe/Bratislava',
      });
      expect(quotaAfterReady.activeUploads).toBe(0);
      expect(quotaAfterReady.usedBytes).toBe(validPng.length);
      expect(quotaAfterReady.reservedBytes).toBe(0);
    } finally {
      releaseAttemptAFailure();
      releaseAttemptBSuccess();
      fakeStorage.putOnce = origPutOnce;
      if (attemptAPromise) {
        await attemptAPromise.catch(() => null);
      }
      if (attemptBPromise) {
        await attemptBPromise.catch(() => null);
      }
    }
  });

  it.each([502, 504, 524])('keeps the exact byte reservation after an ambiguous R2 PUT result (HTTP %i) and never marks Ready while the late write is unsettled', async (putStatus) => {
    const bucket = new SimulatedR2Bucket(putStatus);
    await bootApp(
      { EVIDENCE_UNCERTAIN_WRITE_SETTLE_MS: '80', EVIDENCE_DISCARD_AWAIT_INFLIGHT_MS: '20' },
      new R2EvidenceStorageAdapter({
        endpoint: 'https://synthetic-account.eu.r2.cloudflarestorage.com',
        region: 'auto',
        bucket: 'qaeh-private-test',
        accessKeyId: 'synthetic-key-id',
        secretAccessKey: 'synthetic-secret-key',
        client: bucket.client,
      }),
    );
    const { jar, csrfToken, ownerId, projectId } = await setupAuthenticatedProject();
    const evidenceService = app.get(EvidenceService);
    const actor = {
      ownerId,
      sessionId: 'ambiguous-put-check',
      loginIdentifier: OWNER_LOGIN,
      timezone: 'Europe/Bratislava',
    };

    const readAttempts = async (operationId: string) =>
      (
        await pgClient.query<{ generation: number; state: string; failure_code: string | null }>(
          'SELECT "generation", "state"::text AS state, "failure_code" FROM "evidence_upload_attempts" WHERE "operation_id" = $1 ORDER BY "generation" ASC;',
          [operationId],
        )
      ).rows;
    const observedEvidenceStates = new Set<string>();
    const readOperation = async (operationId: string) => {
      const row = (
        await pgClient.query<{
          status: string;
          evidence_state: string;
          reserved_bytes: string;
          completed_at: Date | null;
          deleted_at: Date | null;
          updated_at: Date;
        }>(
          `SELECT
             op."status"::text AS status,
             e."state"::text AS evidence_state,
             op."reserved_bytes"::text AS reserved_bytes,
             op."completed_at",
             op."deleted_at",
             op."updated_at"
           FROM "evidence_upload_operations" op
           JOIN "evidence" e ON e."id" = op."evidence_id"
           WHERE op."id" = $1;`,
          [operationId],
        )
      ).rows[0]!;
      observedEvidenceStates.add(row.evidence_state);
      return row;
    };
    const discard = (operationId: string) =>
      request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${operationId}/discard`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .send({});

    // 1. One upload attempt ends in an ambiguous 5xx: the write is Uncertain, so the exact reservation stays held.
    const uploadRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', `R2 ambiguous PUT ${putStatus}`)
      .attach('file', validPng, { filename: 'ambiguous-put.png', contentType: 'image/png' });
    expect(uploadRes.status).toBe(503);
    expect(uploadRes.body.code).toBe('STORAGE_UNAVAILABLE');
    const opId = uploadRes.body.operationId as string;
    const evidenceId = uploadRes.body.evidenceId as string;
    expect(bucket.putInputs).toHaveLength(1);
    expect(bucket.putInputs[0]).toMatchObject({ Key: `evidence/${opId}`, IfNoneMatch: '*' });

    // Soft so a regression reports the attempt outcome and the released reservation together.
    expect.soft(await readAttempts(opId)).toEqual([
      { generation: 1, state: 'Uncertain', failure_code: 'UNCERTAIN_WRITE' },
    ]);
    expect.soft(await readOperation(opId)).toMatchObject({
      status: 'Failed',
      evidence_state: 'Failed',
      reserved_bytes: String(validPng.length),
      completed_at: null,
    });
    expect.soft(await evidenceService.getOwnerQuotaSnapshot(actor)).toMatchObject({
      usedBytes: 0,
      reservedBytes: validPng.length,
    });
    expect(uploadRes.body.message).toMatch(/uncertain/i);

    // 2. Discard keeps DeletionPending and the same reservation.
    const discardRes = await discard(opId);
    expect(discardRes.status).toBe(200);
    expect(discardRes.body).toMatchObject({ evidenceId, state: 'DeletionPending', quotaReleased: false });
    expect(await readOperation(opId)).toMatchObject({
      status: 'DeletionPending',
      evidence_state: 'DeletionPending',
      reserved_bytes: String(validPng.length),
    });
    expect((await readAttempts(opId)).map((attempt) => attempt.state)).toEqual(['Uncertain']);

    // 3. HEAD returns nothing and settle_after has passed: normal and forced reconciliation still wait for proof.
    let settleAfterElapsed = false;
    for (let i = 0; i < 40 && !settleAfterElapsed; i += 1) {
      const check = await pgClient.query<{ elapsed: boolean }>(
        'SELECT (CURRENT_TIMESTAMP >= "settle_after") AS elapsed FROM "evidence_upload_attempts" WHERE "operation_id" = $1;',
        [opId],
      );
      settleAfterElapsed = check.rows[0]?.elapsed === true;
      if (!settleAfterElapsed) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    expect(settleAfterElapsed).toBe(true);
    expect(bucket.objectKeys()).toEqual([]);

    const normalReconcile = await evidenceService.reconcileUnresolvedOperations(actor);
    expect(normalReconcile.completedDeletions).toEqual([]);
    expect(normalReconcile.deferredUncertain).toContain(opId);
    const forcedReconcile = await evidenceService.reconcileUnresolvedOperations(actor, {
      forceSettleOrphaned: true,
    });
    expect(forcedReconcile.completedDeletions).toEqual([]);
    expect(forcedReconcile.deferredUncertain).toContain(opId);
    expect(bucket.deleteCalls).toBe(0);
    expect(await readOperation(opId)).toMatchObject({
      status: 'DeletionPending',
      evidence_state: 'DeletionPending',
      reserved_bytes: String(validPng.length),
    });
    expect(await evidenceService.getOwnerQuotaSnapshot(actor)).toMatchObject({
      usedBytes: 0,
      reservedBytes: validPng.length,
    });

    // 4. The delayed write lands: the evidence stays DeletionPending and its bytes stay unreachable.
    expect(bucket.landDelayedWrite()).toBe(`evidence/${opId}`);
    expect(bucket.objectKeys()).toEqual([`evidence/${opId}`]);
    expect(await readOperation(opId)).toMatchObject({
      status: 'DeletionPending',
      evidence_state: 'DeletionPending',
      completed_at: null,
    });
    const deniedContent = await request(app.getHttpServer())
      .get(`/api/v1/evidence/${evidenceId}/content`)
      .set('Cookie', cookieHeader(jar));
    expect(deniedContent.status).toBe(404);

    // 5. Cleanup observes the committed single write, removes the object, and only then releases the reservation.
    const cleanup = await evidenceService.reconcileUnresolvedOperations(actor, { operationId: opId });
    expect(cleanup.finalizedReady).toEqual([]);
    expect(cleanup.completedDeletions).toEqual([opId]);
    expect(bucket.objectKeys()).toEqual([]);
    expect(bucket.deleteCalls).toBeGreaterThanOrEqual(1);
    const settled = await readOperation(opId);
    expect(settled).toMatchObject({
      status: 'Deleted',
      evidence_state: 'Deleted',
      reserved_bytes: '0',
      completed_at: null,
    });
    expect(settled.deleted_at).not.toBeNull();
    expect((await readAttempts(opId)).map((attempt) => attempt.state)).toEqual(['Committed']);

    // 6. Repeated discard stays Deleted without touching the settled row again, so the quota is released exactly once.
    const repeatedDiscards = [await discard(opId), ...(await Promise.all([discard(opId), discard(opId)]))];
    for (const repeated of repeatedDiscards) {
      expect(repeated.status).toBe(200);
      expect(repeated.body).toMatchObject({ evidenceId, state: 'Deleted', quotaReleased: true });
    }
    expect(await readOperation(opId)).toEqual(settled);
    expect(await evidenceService.getOwnerQuotaSnapshot(actor)).toMatchObject({
      usedBytes: 0,
      reservedBytes: 0,
    });

    // The evidence never became Ready at any observed step, so no byte was ever charged as used.
    expect([...observedEvidenceStates]).not.toContain('Ready');
    const readyRows = await pgClient.query<{ ready: string }>(
      `SELECT COUNT(*)::text AS ready FROM "evidence" WHERE "state" = 'Ready';`,
    );
    expect(readyRows.rows[0]?.ready).toBe('0');
  });

  it('renews the mark of a retry of a completed upload while it runs, so another instance leaves its staged file alone, and stops once the retry ends', async () => {
    await bootApp({ EVIDENCE_LEASE_HEARTBEAT_MS: '50' });
    const { jar, csrfToken, ownerId, projectId } = await setupAuthenticatedProject();
    const uploaded = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Completed capture')
      .attach('file', validPng, { filename: 'completed.png', contentType: 'image/png' });
    expect(uploaded.status).toBe(201);
    const evidenceId = uploaded.body.id as string;
    const operationId = (
      await pgClient.query<{ id: string }>(
        'SELECT "id" FROM "evidence_upload_operations" WHERE "evidence_id" = $1;',
        [evidenceId],
      )
    ).rows[0]!.id;
    // Completed ten minutes ago: far outside the completed window and the protection window of a retry.
    await pgClient.query(
      `UPDATE "evidence_upload_operations"
          SET "completed_at" = CURRENT_TIMESTAMP - interval '10 minutes',
              "updated_at" = CURRENT_TIMESTAMP - interval '10 minutes'
        WHERE "id" = $1;`,
      [operationId],
    );
    const readUpdatedAtMs = async () =>
      (
        await pgClient.query<{ updated_at: Date }>(
          'SELECT "updated_at" FROM "evidence_upload_operations" WHERE "id" = $1;',
          [operationId],
        )
      ).rows[0]!.updated_at.getTime();
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const actor = {
      ownerId,
      sessionId: 'completed-retry-mark-check',
      loginIdentifier: OWNER_LOGIN,
      timezone: 'Europe/Bratislava',
    };

    // The staging directory and database are shared with a second instance, which stands in for another process.
    const otherInstance = await createIsolatedApp({ EVIDENCE_LEASE_HEARTBEAT_MS: '50' });
    const validator = app.get(EvidenceValidator);
    const originalValidate = validator.validateScreenshotFile.bind(validator);
    let notifyStaged!: (filePath: string) => void;
    const stagedReached = new Promise<string>((resolve) => {
      notifyStaged = resolve;
    });
    let releaseValidation!: () => void;
    const validationGate = new Promise<void>((resolve) => {
      releaseValidation = resolve;
    });
    let paused = false;
    validator.validateScreenshotFile = async (filePath: string) => {
      if (!paused) {
        paused = true;
        notifyStaged(filePath);
        await validationGate;
      }
      return originalValidate(filePath);
    };

    try {
      const retryPromise = request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${operationId}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'completed.png', contentType: 'image/png' })
        .then((res) => res);
      const stagedPath = await Promise.race([
        stagedReached,
        retryPromise.then((res) => {
          throw new Error(`Retry ended with HTTP ${res.status} before its file was staged`);
        }),
      ]);

      // While the retry runs its mark is renewed, and the other instance's cleanup keeps the staged file.
      const firstMark = await readUpdatedAtMs();
      let renewedMark = firstMark;
      for (let i = 0; i < 60 && renewedMark === firstMark; i += 1) {
        await sleep(50);
        renewedMark = await readUpdatedAtMs();
      }
      expect(renewedMark).toBeGreaterThan(firstMark);
      const duringRetry = await otherInstance
        .get(EvidenceService)
        .reconcileUnresolvedOperations(actor);
      expect(duringRetry.cleanedTempFilesCount).toBe(0);
      expect(Buffer.compare(await fs.readFile(stagedPath), validPng)).toBe(0);

      releaseValidation();
      const retryRes = await retryPromise;
      expect(retryRes.status).toBe(200);
      expect(retryRes.body.id).toBe(evidenceId);
      expect(await fs.readdir(tempUploadDir)).toEqual([]);

      // Once the retry ends nothing renews the mark, and an older mark protects nothing.
      const endedMark = await readUpdatedAtMs();
      await sleep(300);
      expect(await readUpdatedAtMs()).toBe(endedMark);
      const leftover = path.join(tempUploadDir, `upload-${operationId}-${crypto.randomUUID()}.part`);
      await fs.writeFile(leftover, 'abandoned-partial-bytes', { mode: 0o600 });
      await pgClient.query(
        `UPDATE "evidence_upload_operations"
            SET "updated_at" = CURRENT_TIMESTAMP - interval '2 minutes'
          WHERE "id" = $1;`,
        [operationId],
      );
      const afterRetry = await otherInstance.get(EvidenceService).reconcileUnresolvedOperations(actor);
      expect(afterRetry.cleanedTempFilesCount).toBe(1);
      expect(await fs.readdir(tempUploadDir)).toEqual([]);
    } finally {
      releaseValidation();
      validator.validateScreenshotFile = originalValidate;
      await otherInstance.close();
    }
  });

  it('pre-write locate failure on retry marks only that attempt RejectedNoCommit, preserves earlier Uncertain attempts and newer generations, and never auto-clears Uncertain writes on empty lookup or force flag', async () => {
    const { jar, csrfToken, ownerId, projectId } = await setupAuthenticatedProject();
    const storage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    // Part A: Original Uncertain write whose object is absent -> retry fails pre-write locate ->
    // Attempt 1 stays Uncertain with quota reserved; Attempt 2 is RejectedNoCommit; lease released promptly;
    // forceSettleOrphaned + elapsed time + empty locate NEVER clear Attempt 1.
    storage.injectFault({
      onPutOnce: async () => {
        throw new StorageUncertainWriteError('simulated dropped connection without commit');
      },
    });
    const uncertainRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Uncertain absent object')
      .attach('file', validPng, { filename: 'absent.png', contentType: 'image/png' });
    expect(uncertainRes.status).toBe(503);
    const uncertainOpId = uncertainRes.body.operationId as string;

    storage.injectFault({ failNextLocate: 1 });
    const failedLookup = await request(app.getHttpServer())
      .post(`/api/v1/evidence/operations/${uncertainOpId}/retry`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .attach('file', validPng, { filename: 'absent.png', contentType: 'image/png' });
    expect(failedLookup.status).toBe(503);
    expect(failedLookup.body.code).toBe('STORAGE_UNAVAILABLE');

    const uncertainAttempts = await pgClient.query<{
      generation: number;
      state: string;
      failure_code: string | null;
    }>(
      `SELECT "generation", "state"::text AS "state", "failure_code"
       FROM "evidence_upload_attempts"
       WHERE "operation_id" = $1::uuid
       ORDER BY "generation" ASC;`,
      [uncertainOpId],
    );
    expect(uncertainAttempts.rows).toEqual([
      { generation: 1, state: 'Uncertain', failure_code: 'UNCERTAIN_WRITE' },
      { generation: 2, state: 'RejectedNoCommit', failure_code: 'PRE_WRITE_LOOKUP_FAILED' },
    ]);

    const uncertainOp = await pgClient.query<{
      lease_expires_at: Date | null;
      reserved_bytes: string;
    }>(
      `SELECT "lease_expires_at", "reserved_bytes"::text AS "reserved_bytes"
       FROM "evidence_upload_operations"
       WHERE "id" = $1::uuid;`,
      [uncertainOpId],
    );
    expect(uncertainOp.rows[0]!.lease_expires_at).toBeNull();
    expect(Number(uncertainOp.rows[0]!.reserved_bytes)).toBe(validPng.length);

    // Advance settle_after into the past and run reconcile with forceSettleOrphaned -> MUST remain deferred!
    await pgClient.query(
      `UPDATE "evidence_upload_attempts"
       SET "settle_after" = CURRENT_TIMESTAMP - interval '1 hour'
       WHERE "operation_id" = $1::uuid;`,
      [uncertainOpId],
    );
    const actor = {
      ownerId,
      sessionId: 'uncertain-force-check',
      loginIdentifier: OWNER_LOGIN,
      timezone: 'Europe/Bratislava',
    };
    const forcedReconcile = await app.get(EvidenceService).reconcileUnresolvedOperations(actor, {
      operationId: uncertainOpId,
      forceSettleOrphaned: true,
    });
    expect(forcedReconcile.deferredUncertain).toContain(uncertainOpId);
    expect(forcedReconcile.releasedDormantFailed).not.toContain(uncertainOpId);

    // Part B: Newer-generation preservation when an older retry's pre-write locate fails after lease expiry!
    storage.injectFault({
      onPutOnce: async () => {
        throw new StorageProviderRejectedError('definitive reject before newer-gen test');
      },
    });
    const rejRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Newer gen preservation')
      .attach('file', validPng, { filename: 'gen.png', contentType: 'image/png' });
    expect(rejRes.status).toBe(503);
    const genOpId = rejRes.body.operationId as string;

    const origLocate = storage.locate.bind(storage);
    let notifyGen2Locate!: () => void;
    const gen2LocateReached = new Promise<void>((resolve) => {
      notifyGen2Locate = resolve;
    });
    let releaseGen2Locate!: () => void;
    const gen2LocateGate = new Promise<void>((resolve) => {
      releaseGen2Locate = resolve;
    });
    let interceptedGen2 = false;
    storage.locate = async (key, opts) => {
      if (!interceptedGen2 && key === `evidence/${genOpId}`) {
        interceptedGen2 = true;
        notifyGen2Locate();
        await gen2LocateGate;
        throw new StorageUncertainWriteError('late pre-write locate failure for generation 2');
      }
      return origLocate(key, opts);
    };

    try {
      const gen2Promise = request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${genOpId}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'gen.png', contentType: 'image/png' })
        .then((res) => res);

      await gen2LocateReached;

      // Expire gen 2's lease so gen 3 can take over and complete to Ready while gen 2 is still paused in locate!
      await pgClient.query(
        `UPDATE "evidence_upload_operations"
         SET "lease_expires_at" = CURRENT_TIMESTAMP - interval '1 minute'
         WHERE "id" = $1::uuid;`,
        [genOpId],
      );

      const gen3Res = await request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${genOpId}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'gen.png', contentType: 'image/png' });
      expect(gen3Res.status).toBe(200);
      expect(gen3Res.body.state).toBe('Ready');

      // Now release gen 2's failed locate -> MUST NOT clobber gen 3's Completed/Ready state or generation!
      releaseGen2Locate();
      const gen2Res = await gen2Promise;
      expect(gen2Res.status).toBe(503);
      expect(gen2Res.body.code).toBe('STORAGE_UNAVAILABLE');

      const finalOp = await pgClient.query<{ status: string; current_generation: number }>(
        `SELECT "status"::text AS "status", "current_generation"
         FROM "evidence_upload_operations"
         WHERE "id" = $1::uuid;`,
        [genOpId],
      );
      expect(finalOp.rows[0]).toEqual({ status: 'Completed', current_generation: 3 });

      const finalAttempts = await pgClient.query<{ generation: number; state: string }>(
        `SELECT "generation", "state"::text AS "state"
         FROM "evidence_upload_attempts"
         WHERE "operation_id" = $1::uuid
         ORDER BY "generation" ASC;`,
        [genOpId],
      );
      expect(finalAttempts.rows).toEqual([
        { generation: 1, state: 'RejectedNoCommit' },
        { generation: 2, state: 'RejectedNoCommit' },
        { generation: 3, state: 'Committed' },
      ]);
    } finally {
      releaseGen2Locate();
      storage.locate = origLocate;
    }
  });

  it('handles PRECONDITION_412_MISSING_HEAD safely without establishing Ready or releasing quota on absent or conflicting metadata, then recovers and deletes once healthy metadata matches', async () => {
    const { jar, csrfToken, ownerId, projectId } = await setupAuthenticatedProject();
    const storage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    const validSha = crypto.createHash('sha256').update(validPng).digest('hex');

    storage.injectFault({ failNextPutOnce: 1 });
    const firstRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', '412 Missing Head Recovery')
      .attach('file', validPng, { filename: 'missing-head.png', contentType: 'image/png' });
    expect(firstRes.status).toBe(503);
    const opId = firstRes.body.operationId as string;
    const evidenceId = firstRes.body.evidenceId as string;
    const storageKey = `evidence/${opId}`;

    const origPutOnce = storage.putOnce.bind(storage);
    const origLocate = storage.locate.bind(storage);

    let markGen2Paused!: () => void;
    const gen2Paused = new Promise<void>((r) => {
      markGen2Paused = r;
    });
    let releaseGen2!: () => void;
    const gen2Gate = new Promise<void>((r) => {
      releaseGen2 = r;
    });
    let markGen3Paused!: () => void;
    const gen3Paused = new Promise<void>((r) => {
      markGen3Paused = r;
    });
    let releaseGen3!: () => void;
    const gen3Gate = new Promise<void>((r) => {
      releaseGen3 = r;
    });

    let putOrdinal = 0;
    let forceMissingHead = false;
    let observed412 = false;

    storage.putOnce = async (key, stream, mimeType, expectedSha256, opts) => {
      if (key === storageKey) {
        putOrdinal += 1;
        const n = putOrdinal;
        if (n === 1) {
          markGen2Paused();
          await gen2Gate;
          return origPutOnce(key, stream, mimeType, expectedSha256, opts);
        }
        if (n === 2) {
          markGen3Paused();
          await gen3Gate;
          try {
            return await origPutOnce(key, stream, mimeType, expectedSha256, opts);
          } catch (err: unknown) {
            if (err instanceof StoragePreconditionFailedError) {
              observed412 = true;
              forceMissingHead = true;
            }
            throw err;
          }
        }
      }
      return origPutOnce(key, stream, mimeType, expectedSha256, opts);
    };

    storage.locate = async (key, opts) => {
      if (key === storageKey && forceMissingHead) {
        return null;
      }
      return origLocate(key, opts);
    };

    try {
      const gen2Promise = request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opId}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'missing-head.png', contentType: 'image/png' })
        .then((res) => res);
      await gen2Paused;

      await pgClient.query(
        `UPDATE "evidence_upload_operations"
         SET "lease_expires_at" = CURRENT_TIMESTAMP - interval '5 seconds'
         WHERE "id" = $1::uuid;`,
        [opId],
      );

      const gen3Promise = request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opId}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'missing-head.png', contentType: 'image/png' })
        .then((res) => res);
      await gen3Paused;

      releaseGen2();
      const gen2Res = await gen2Promise;
      expect(gen2Res.status).toBe(409);
      expect(gen2Res.body.code).toBe('UPLOAD_FENCED');

      releaseGen3();
      const gen3Res = await gen3Promise;
      expect(observed412).toBe(true);
      expect(gen3Res.status).toBe(503);
      expect(gen3Res.body.code).toBe('STORAGE_UNAVAILABLE');
      expect(gen3Res.body.state).toBe('Failed');

      const attemptsAfterMissingHead = await pgClient.query<{
        generation: number;
        state: string;
        failure_code: string | null;
      }>(
        `SELECT "generation", "state"::text AS "state", "failure_code"
         FROM "evidence_upload_attempts"
         WHERE "operation_id" = $1::uuid
         ORDER BY "generation" ASC;`,
        [opId],
      );
      expect(attemptsAfterMissingHead.rows).toEqual([
        { generation: 1, state: 'RejectedNoCommit', failure_code: 'PROVIDER_REJECTED' },
        { generation: 2, state: 'Committed', failure_code: null },
        { generation: 3, state: 'RejectedNoCommit', failure_code: 'PRECONDITION_412_MISSING_HEAD' },
      ]);

      // Quota stays reserved and evidence is NOT Ready.
      const opAfterMissingHead = await pgClient.query<{
        status: string;
        reserved_bytes: string;
        lease_expires_at: Date | null;
      }>(
        `SELECT "status"::text AS "status", "reserved_bytes"::text AS "reserved_bytes", "lease_expires_at"
         FROM "evidence_upload_operations"
         WHERE "id" = $1::uuid;`,
        [opId],
      );
      expect(opAfterMissingHead.rows[0]!.status).toBe('Failed');
      expect(Number(opAfterMissingHead.rows[0]!.reserved_bytes)).toBe(validPng.length);
      expect(opAfterMissingHead.rows[0]!.lease_expires_at).toBeNull();

      // Absent HEAD during reconcile (even via direct service call where locate returns null)
      // must NOT release quota or finalize Ready.
      const service = app.get(EvidenceService);
      const actor = {
        ownerId,
        sessionId: 'missing-head-reconcile-check',
        loginIdentifier: OWNER_LOGIN,
        timezone: 'Europe/Bratislava',
      };
      const dryAbsent = await service.reconcileUnresolvedOperations(actor, {
        operationId: opId,
        dryRun: true,
      });
      expect(dryAbsent.deferredUncertain).toContain(opId);
      expect(dryAbsent.releasedDormantFailed).toEqual([]);
      expect(dryAbsent.finalizedReady).toEqual([]);

      const liveAbsent = await service.reconcileUnresolvedOperations(actor, {
        operationId: opId,
      });
      expect(liveAbsent.deferredUncertain).toContain(opId);
      expect(liveAbsent.releasedDormantFailed).toEqual([]);
      expect(liveAbsent.finalizedReady).toEqual([]);

      // Conflicting or missing stored checksum/size must NOT establish Ready or release quota.
      forceMissingHead = false;
      await storage.writeRawObjectForTest(storageKey, validPng, {
        sha256: null,
        byteSize: validPng.length,
      });

      const conflictRetry = await request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opId}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'missing-head.png', contentType: 'image/png' });
      expect(conflictRetry.status).toBe(409);
      expect(conflictRetry.body.code).toBe('STORAGE_INTEGRITY_CONFLICT');
      expect(conflictRetry.body.state).toBe('Failed');

      const conflictReconcile = await service.reconcileUnresolvedOperations(actor, {
        operationId: opId,
      });
      expect(conflictReconcile.integrityConflicts).toContain(opId);
      expect(conflictReconcile.finalizedReady).toEqual([]);

      const opAfterConflict = await pgClient.query<{ reserved_bytes: string }>(
        `SELECT "reserved_bytes"::text AS "reserved_bytes" FROM "evidence_upload_operations" WHERE "id" = $1::uuid;`,
        [opId],
      );
      expect(Number(opAfterConflict.rows[0]!.reserved_bytes)).toBe(validPng.length);

      // Wrong byte size with valid sha256 also rejected.
      await storage.writeRawObjectForTest(storageKey, validPng, {
        sha256: validSha,
        byteSize: validPng.length + 1,
      });
      const sizeMismatchRetry = await request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opId}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'missing-head.png', contentType: 'image/png' });
      expect(sizeMismatchRetry.status).toBe(409);
      expect(sizeMismatchRetry.body.code).toBe('STORAGE_INTEGRITY_CONFLICT');

      // Restore exact matching sha256 and byteSize -> retry recovers to Ready and deletes cleanly!
      await storage.writeRawObjectForTest(storageKey, validPng, {
        sha256: validSha,
        byteSize: validPng.length,
      });
      const readyRetry = await request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opId}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'missing-head.png', contentType: 'image/png' });
      expect(readyRetry.status).toBe(200);
      expect(readyRetry.body.id).toBe(evidenceId);
      expect(readyRetry.body.state).toBe('Ready');

      const delRes = await request(app.getHttpServer())
        .post(`/api/v1/evidence/${evidenceId}/delete`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .send({
          projectId,
          expectedFindingCount: 0,
          expectedObservationCount: 0,
          expectedRetestCount: 0,
        });
      expect(delRes.status).toBe(200);
      expect(delRes.body.state).toBe('Deleted');
      expect(delRes.body.quotaReleased).toBe(true);
      expect(await origLocate(storageKey)).toBeNull();
    } finally {
      storage.putOnce = origPutOnce;
      storage.locate = origLocate;
    }
  });

  it('retains quota on sole-attempt PRECONDITION_412_MISSING_HEAD across empty-HEAD reconcile and protects newer generations when a stale attempt hits 412 lookup failure', async () => {
    const { jar, csrfToken, projectId } = await setupAuthenticatedProject();
    const storage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);

    // Part A: Sole-attempt 412 + missing HEAD must retain quota across reconcile AND later lookup failure.
    storage.injectFault({
      onPutOnce: async () => {
        throw new StoragePreconditionFailedError();
      },
    });
    const soleRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Sole 412 Missing Head')
      .attach('file', validPng, { filename: 'sole-412.png', contentType: 'image/png' });
    expect(soleRes.status).toBe(503);
    const soleOpId = soleRes.body.operationId as string;

    const soleReconcile = await runCli(RECONCILE_SCRIPT, ['--operation-id', soleOpId, '--json'], '', {
      DATABASE_URL: databaseUrl,
      EVIDENCE_STORAGE_PROVIDER: 'fake',
      EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
      EVIDENCE_TEMP_DIR: tempUploadDir,
      APP_ORIGIN,
    });
    expect(soleReconcile.code).toBe(0);
    const soleSummary = JSON.parse(soleReconcile.stdout) as {
      deferredUncertain: string[];
      releasedDormantFailed: string[];
    };
    expect(soleSummary.deferredUncertain).toContain(soleOpId);
    expect(soleSummary.releasedDormantFailed).toEqual([]);

    // Even if a subsequent retry fails pre-write lookup, quota MUST stay reserved!
    storage.injectFault({ failNextLocate: 1 });
    const preWriteFailRetry = await request(app.getHttpServer())
      .post(`/api/v1/evidence/operations/${soleOpId}/retry`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .attach('file', validPng, { filename: 'sole-412.png', contentType: 'image/png' });
    expect(preWriteFailRetry.status).toBe(503);
    const soleOpAfter = await pgClient.query<{ reserved_bytes: string }>(
      `SELECT "reserved_bytes"::text AS "reserved_bytes" FROM "evidence_upload_operations" WHERE "id" = $1::uuid;`,
      [soleOpId],
    );
    expect(Number(soleOpAfter.rows[0]!.reserved_bytes)).toBe(validPng.length);

    // Explicit discard confirms deletion and releases quota once.
    const soleDiscard = await request(app.getHttpServer())
      .post(`/api/v1/evidence/operations/${soleOpId}/discard`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({});
    expect(soleDiscard.status).toBe(200);
    expect(soleDiscard.body.state).toBe('Deleted');
    expect(soleDiscard.body.quotaReleased).toBe(true);

    // Part B: Stale attempt hits 412 + post-412 lookup failure AFTER generation 4 already took over ->
    // MUST NOT clear generation 4's live lease or overwrite settled rows!
    storage.injectFault({ failNextPutOnce: 1 });
    const seedRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Newer Gen Protected 412')
      .attach('file', validPng, { filename: 'newer-gen.png', contentType: 'image/png' });
    expect(seedRes.status).toBe(503);
    const opId = seedRes.body.operationId as string;
    const evidenceId = seedRes.body.evidenceId as string;
    const storageKey = `evidence/${opId}`;

    const origPutOnce = storage.putOnce.bind(storage);
    const origLocate = storage.locate.bind(storage);

    let markGen2Paused!: () => void;
    const gen2Paused = new Promise<void>((r) => {
      markGen2Paused = r;
    });
    let releaseGen2!: () => void;
    const gen2Gate = new Promise<void>((r) => {
      releaseGen2 = r;
    });
    let markGen3Paused!: () => void;
    const gen3Paused = new Promise<void>((r) => {
      markGen3Paused = r;
    });
    let releaseGen3!: () => void;
    const gen3Gate = new Promise<void>((r) => {
      releaseGen3 = r;
    });
    let markGen3Post412LocatePaused!: () => void;
    const gen3Post412LocatePaused = new Promise<void>((r) => {
      markGen3Post412LocatePaused = r;
    });
    let releaseGen3Post412Locate!: () => void;
    const gen3Post412LocateGate = new Promise<void>((r) => {
      releaseGen3Post412Locate = r;
    });
    let markGen4LocatePaused!: () => void;
    const gen4LocatePaused = new Promise<void>((r) => {
      markGen4LocatePaused = r;
    });
    let releaseGen4Locate!: () => void;
    const gen4LocateGate = new Promise<void>((r) => {
      releaseGen4Locate = r;
    });

    let putOrdinal = 0;
    let locateOrdinal = 0;
    storage.putOnce = async (key, stream, mimeType, expectedSha256, opts) => {
      if (key === storageKey) {
        putOrdinal += 1;
        const n = putOrdinal;
        if (n === 1) {
          markGen2Paused();
          await gen2Gate;
          return origPutOnce(key, stream, mimeType, expectedSha256, opts);
        }
        if (n === 2) {
          markGen3Paused();
          await gen3Gate;
          return origPutOnce(key, stream, mimeType, expectedSha256, opts);
        }
      }
      return origPutOnce(key, stream, mimeType, expectedSha256, opts);
    };

    storage.locate = async (key, opts) => {
      if (key === storageKey) {
        locateOrdinal += 1;
        const n = locateOrdinal;
        if (n === 3) {
          // Gen 3's post-412 locate: pause so gen 4 can acquire generation 4 with a live lease!
          markGen3Post412LocatePaused();
          await gen3Post412LocateGate;
          throw new StorageUncertainWriteError('stale gen 3 post-412 locate failure');
        }
        if (n === 4) {
          // Gen 4's pre-write locate: pause while gen 3's stale failure records its outcome!
          markGen4LocatePaused();
          await gen4LocateGate;
          return origLocate(key, opts);
        }
      }
      return origLocate(key, opts);
    };

    try {
      const gen2Promise = request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opId}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'newer-gen.png', contentType: 'image/png' })
        .then((res) => res);
      await gen2Paused;

      await pgClient.query(
        `UPDATE "evidence_upload_operations"
         SET "lease_expires_at" = CURRENT_TIMESTAMP - interval '5 seconds'
         WHERE "id" = $1::uuid;`,
        [opId],
      );

      const gen3Promise = request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opId}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'newer-gen.png', contentType: 'image/png' })
        .then((res) => res);
      await gen3Paused;

      releaseGen2();
      const gen2Res = await gen2Promise;
      expect(gen2Res.status).toBe(409);

      releaseGen3();
      await gen3Post412LocatePaused;

      // Expire gen 3's lease and start gen 4 (which acquires current_generation = 4 and a live lease).
      await pgClient.query(
        `UPDATE "evidence_upload_operations"
         SET "lease_expires_at" = CURRENT_TIMESTAMP - interval '5 seconds'
         WHERE "id" = $1::uuid;`,
        [opId],
      );
      const gen4Promise = request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opId}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'newer-gen.png', contentType: 'image/png' })
        .then((res) => res);
      await gen4LocatePaused;

      // Release stale gen 3's post-412 lookup failure -> MUST NOT clear gen 4's live lease or status!
      releaseGen3Post412Locate();
      const gen3Res = await gen3Promise;
      expect(gen3Res.status).toBe(503);

      const opWhileGen4Active = await pgClient.query<{
        status: string;
        current_generation: number;
        lease_live: boolean;
      }>(
        `SELECT
           "status"::text AS "status",
           "current_generation",
           ("lease_expires_at" IS NOT NULL AND "lease_expires_at" > CURRENT_TIMESTAMP) AS "lease_live"
         FROM "evidence_upload_operations"
         WHERE "id" = $1::uuid;`,
        [opId],
      );
      expect(opWhileGen4Active.rows[0]).toEqual({
        status: 'Pending',
        current_generation: 4,
        lease_live: true,
      });

      // Now release gen 4 -> recovers cleanly to Ready and deletes cleanly!
      releaseGen4Locate();
      const gen4Res = await gen4Promise;
      expect(gen4Res.status).toBe(200);
      expect(gen4Res.body.id).toBe(evidenceId);
      expect(gen4Res.body.state).toBe('Ready');

      const attemptsFinal = await pgClient.query<{
        generation: number;
        state: string;
        failure_code: string | null;
      }>(
        `SELECT "generation", "state"::text AS "state", "failure_code"
         FROM "evidence_upload_attempts"
         WHERE "operation_id" = $1::uuid
         ORDER BY "generation" ASC;`,
        [opId],
      );
      expect(attemptsFinal.rows).toEqual([
        { generation: 1, state: 'RejectedNoCommit', failure_code: 'PROVIDER_REJECTED' },
        { generation: 2, state: 'Committed', failure_code: null },
        { generation: 3, state: 'RejectedNoCommit', failure_code: 'PRECONDITION_412_LOOKUP_FAILED' },
        { generation: 4, state: 'RejectedNoCommit', failure_code: 'RECONCILED_EXISTING_OBJECT' },
      ]);

      const delRes = await request(app.getHttpServer())
        .post(`/api/v1/evidence/${evidenceId}/delete`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .send({
          projectId,
          expectedFindingCount: 0,
          expectedObservationCount: 0,
          expectedRetestCount: 0,
        });
      expect(delRes.status).toBe(200);
      expect(delRes.body.state).toBe('Deleted');
      expect(delRes.body.quotaReleased).toBe(true);
    } finally {
      releaseGen2();
      releaseGen3();
      releaseGen3Post412Locate();
      releaseGen4Locate();
      storage.putOnce = origPutOnce;
      storage.locate = origLocate;
    }
  });

  it('preserves safeguards for genuinely uncertain PUTs (timeout/restart/empty lookup/forced reconcile) and never bypasses or bulk-reclassifies historically stranded rows', async () => {
    const { jar, csrfToken, projectId } = await setupAuthenticatedProject();
    const storage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    const validSha = crypto.createHash('sha256').update(validPng).digest('hex');

    // Part A: Genuine Uncertain PUT (no object yet in storage) stays DeletionPending across restart,
    // dry-run, empty HEAD, and --force-settle-orphaned until the late write is actually observed.
    storage.injectFault({
      onPutOnce: async () => {
        throw new StorageUncertainWriteError('Simulated gateway timeout without confirmed write');
      },
    });
    const uncRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Genuine Uncertain Timeout')
      .attach('file', validPng, { filename: 'unc-timeout.png', contentType: 'image/png' });
    expect(uncRes.status).toBe(503);
    const uncOpId = uncRes.body.operationId as string;

    const discardRes = await request(app.getHttpServer())
      .post(`/api/v1/evidence/operations/${uncOpId}/discard`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({});
    expect(discardRes.status).toBe(200);
    expect(discardRes.body.state).toBe('DeletionPending');
    expect(discardRes.body.quotaReleased).toBe(false);

    const forcedReconcile = await runCli(
      RECONCILE_SCRIPT,
      ['--operation-id', uncOpId, '--force-settle-orphaned', '--json'],
      '',
      {
        DATABASE_URL: databaseUrl,
        EVIDENCE_STORAGE_PROVIDER: 'fake',
        EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
        EVIDENCE_TEMP_DIR: tempUploadDir,
        APP_ORIGIN,
      },
    );
    expect(forcedReconcile.code).toBe(0);
    const forcedSummary = JSON.parse(forcedReconcile.stdout) as {
      deferredUncertain: string[];
      completedDeletions: string[];
    };
    expect(forcedSummary.deferredUncertain).toContain(uncOpId);
    expect(forcedSummary.completedDeletions).toEqual([]);

    // Once the late write lands in storage, reconciliation observes it, deletes the object, and settles Deleted.
    await storage.writeRawObjectForTest(`evidence/${uncOpId}`, validPng, {
      sha256: validSha,
      byteSize: validPng.length,
    });
    const settledReconcile = await runCli(RECONCILE_SCRIPT, ['--operation-id', uncOpId, '--json'], '', {
      DATABASE_URL: databaseUrl,
      EVIDENCE_STORAGE_PROVIDER: 'fake',
      EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
      EVIDENCE_TEMP_DIR: tempUploadDir,
      APP_ORIGIN,
    });
    expect(settledReconcile.code).toBe(0);
    const settledSummary = JSON.parse(settledReconcile.stdout) as { completedDeletions: string[] };
    expect(settledSummary.completedDeletions).toContain(uncOpId);
    expect(await storage.locate(`evidence/${uncOpId}`)).toBeNull();

    // Part B: Historical pre-fix stranded row (Committed + Uncertain/PRECONDITION_412_LOOKUP_FAILED)
    // is NEVER bypassed or bulk-reclassified automatically.
    const normalRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Historical Stranded Guard Check')
      .attach('file', validPng, { filename: 'historical.png', contentType: 'image/png' });
    expect(normalRes.status).toBe(201);
    const histEvidenceId = normalRes.body.id as string;
    const histOpRow = await pgClient.query<{ id: string }>(
      `SELECT "id" FROM "evidence_upload_operations" WHERE "evidence_id" = $1::uuid;`,
      [histEvidenceId],
    );
    const histOpId = histOpRow.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO "evidence_upload_attempts" ("id", "operation_id", "generation", "state", "settle_after", "failure_code")
       VALUES ($1::uuid, $2::uuid, 2, 'Uncertain'::"upload_attempt_state", CURRENT_TIMESTAMP - interval '1 hour', 'PRECONDITION_412_LOOKUP_FAILED');`,
      [crypto.randomUUID(), histOpId],
    );

    const histDel = await request(app.getHttpServer())
      .post(`/api/v1/evidence/${histEvidenceId}/delete`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({
        projectId,
        expectedFindingCount: 0,
        expectedObservationCount: 0,
        expectedRetestCount: 0,
      });
    expect(histDel.status).toBe(200);
    expect(histDel.body.state).toBe('DeletionPending');
    expect(histDel.body.quotaReleased).toBe(false);

    const histReconcile = await runCli(
      RECONCILE_SCRIPT,
      ['--operation-id', histOpId, '--force-settle-orphaned', '--json'],
      '',
      {
        DATABASE_URL: databaseUrl,
        EVIDENCE_STORAGE_PROVIDER: 'fake',
        EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
        EVIDENCE_TEMP_DIR: tempUploadDir,
        APP_ORIGIN,
      },
    );
    expect(histReconcile.code).toBe(0);
    const histSummary = JSON.parse(histReconcile.stdout) as {
      deferredUncertain: string[];
      completedDeletions: string[];
    };
    expect(histSummary.deferredUncertain).toContain(histOpId);
    expect(histSummary.completedDeletions).toEqual([]);

    const histAttempt2 = await pgClient.query<{ state: string; failure_code: string | null }>(
      `SELECT "state"::text AS "state", "failure_code"
       FROM "evidence_upload_attempts"
       WHERE "operation_id" = $1::uuid AND "generation" = 2;`,
      [histOpId],
    );
    expect(histAttempt2.rows[0]).toEqual({
      state: 'Uncertain',
      failure_code: 'PRECONDITION_412_LOOKUP_FAILED',
    });
    expect(await storage.locate(`evidence/${histOpId}`)).not.toBeNull();
  });

  it('bounds settleReconciledExistingAttempt to earlier generations and retains quota after PRECONDITION_412_ALREADY_COMMITTED finalization failure', async () => {
    const { jar, csrfToken, ownerId, projectId } = await setupAuthenticatedProject();
    const storage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    const validSha = crypto.createHash('sha256').update(validPng).digest('hex');
    const origPutOnce = storage.putOnce.bind(storage);
    const origLocate = storage.locate.bind(storage);

    // Part A (P107-412-01): Stale gen-2 settleReconciledExistingAttempt MUST NOT promote a newer
    // InFlight gen-3 attempt to Committed.
    storage.injectFault({
      onPutOnce: async () => {
        throw new StoragePreconditionFailedError();
      },
    });
    const seedRes = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Generation Bound Reconcile Test')
      .attach('file', validPng, { filename: 'gen-bound.png', contentType: 'image/png' });
    expect(seedRes.status).toBe(503);
    const opA = seedRes.body.operationId as string;
    const evA = seedRes.body.evidenceId as string;
    const keyA = `evidence/${opA}`;

    await storage.writeRawObjectForTest(keyA, validPng, {
      sha256: validSha,
      byteSize: validPng.length,
    });

    let markGen2LocatePaused!: () => void;
    const gen2LocatePaused = new Promise<void>((r) => {
      markGen2LocatePaused = r;
    });
    let releaseGen2Locate!: () => void;
    const gen2LocateGate = new Promise<void>((r) => {
      releaseGen2Locate = r;
    });
    let markGen3LocatePaused!: () => void;
    const gen3LocatePaused = new Promise<void>((r) => {
      markGen3LocatePaused = r;
    });
    let releaseGen3Locate!: () => void;
    const gen3LocateGate = new Promise<void>((r) => {
      releaseGen3Locate = r;
    });

    let locateAOrdinal = 0;
    storage.locate = async (key, opts) => {
      if (key === keyA) {
        locateAOrdinal += 1;
        const n = locateAOrdinal;
        if (n === 1) {
          markGen2LocatePaused();
          await gen2LocateGate;
          return origLocate(key, opts);
        }
        if (n === 2) {
          markGen3LocatePaused();
          await gen3LocateGate;
          return origLocate(key, opts);
        }
      }
      return origLocate(key, opts);
    };

    try {
      const gen2Promise = request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opA}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'gen-bound.png', contentType: 'image/png' })
        .then((res) => res);
      await gen2LocatePaused;

      await pgClient.query(
        `UPDATE "evidence_upload_operations"
         SET "lease_expires_at" = CURRENT_TIMESTAMP - interval '5 seconds'
         WHERE "id" = $1::uuid;`,
        [opA],
      );

      const gen3Promise = request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opA}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'gen-bound.png', contentType: 'image/png' })
        .then((res) => res);
      await gen3LocatePaused;

      // Release stale gen-2 while gen-3 is InFlight -> gen-2 must NOT promote gen-3 to Committed!
      releaseGen2Locate();
      const gen2Res = await gen2Promise;
      expect(gen2Res.status).toBe(409);
      expect(gen2Res.body.code).toBe('UPLOAD_FENCED');

      const attemptsMidRace = await pgClient.query<{
        generation: number;
        state: string;
        failure_code: string | null;
      }>(
        `SELECT "generation", "state"::text AS "state", "failure_code"
         FROM "evidence_upload_attempts"
         WHERE "operation_id" = $1::uuid
         ORDER BY "generation" ASC;`,
        [opA],
      );
      expect(attemptsMidRace.rows).toEqual([
        { generation: 1, state: 'RejectedNoCommit', failure_code: 'PRECONDITION_412_MISSING_HEAD' },
        { generation: 2, state: 'RejectedNoCommit', failure_code: 'RECONCILED_EXISTING_OBJECT' },
        { generation: 3, state: 'InFlight', failure_code: null },
      ]);

      releaseGen3Locate();
      const gen3Res = await gen3Promise;
      expect(gen3Res.status).toBe(200);
      expect(gen3Res.body.id).toBe(evA);
      expect(gen3Res.body.state).toBe('Ready');

      const delA = await request(app.getHttpServer())
        .post(`/api/v1/evidence/${evA}/delete`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .send({
          projectId,
          expectedFindingCount: 0,
          expectedObservationCount: 0,
          expectedRetestCount: 0,
        });
      expect(delA.status).toBe(200);
      expect(delA.body.state).toBe('Deleted');
      expect(delA.body.quotaReleased).toBe(true);

      // Part B (P107-412-02): Sole-attempt PRECONDITION_412_ALREADY_COMMITTED whose Ready
      // finalization is fenced MUST retain reserved_bytes across subsequent pre-write retry
      // failures and transient empty-HEAD reconcile until explicit discard removes the object.
      let markB1LocatePaused!: () => void;
      const b1LocatePaused = new Promise<void>((r) => {
        markB1LocatePaused = r;
      });
      let releaseB1Locate!: () => void;
      const b1LocateGate = new Promise<void>((r) => {
        releaseB1Locate = r;
      });
      let markB2LocatePaused!: () => void;
      const b2LocatePaused = new Promise<void>((r) => {
        markB2LocatePaused = r;
      });
      let releaseB2Locate!: () => void;
      const b2LocateGate = new Promise<void>((r) => {
        releaseB2Locate = r;
      });

      let opBKey: string | null = null;
      let opBLocateOrdinal = 0;
      let forceEmptyHeadB = false;

      storage.putOnce = async (key, stream, mimeType, expectedSha256, opts) => {
        if (!opBKey && key !== keyA) {
          opBKey = key;
          await storage.writeRawObjectForTest(key, validPng, {
            sha256: validSha,
            byteSize: validPng.length,
          });
          throw new StoragePreconditionFailedError();
        }
        return origPutOnce(key, stream, mimeType, expectedSha256, opts);
      };

      storage.locate = async (key, opts) => {
        if (opBKey && key === opBKey) {
          if (forceEmptyHeadB) {
            return null;
          }
          opBLocateOrdinal += 1;
          const n = opBLocateOrdinal;
          if (n === 1) {
            // Gen 1's post-412 locate: pause so gen 2 can fence gen 1 before Ready finalization.
            markB1LocatePaused();
            await b1LocateGate;
            return origLocate(key, opts);
          }
          if (n === 2) {
            // Gen 2's pre-write locate: pause until gen 1 finishes, then fail pre-write locate.
            markB2LocatePaused();
            await b2LocateGate;
            throw new StorageUncertainWriteError('transient pre-write locate outage');
          }
        }
        return origLocate(key, opts);
      };

      const b1Promise = request(app.getHttpServer())
        .post('/api/v1/evidence')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .field('projectId', projectId)
        .field('title', 'Already Committed Quota Retention')
        .attach('file', validPng, { filename: 'already-committed.png', contentType: 'image/png' })
        .then((res) => res);
      await b1LocatePaused;

      const opBId = opBKey!.slice('evidence/'.length);
      await pgClient.query(
        `UPDATE "evidence_upload_operations"
         SET "lease_expires_at" = CURRENT_TIMESTAMP - interval '5 seconds'
         WHERE "id" = $1::uuid;`,
        [opBId],
      );

      const b2Promise = request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opBId}/retry`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .attach('file', validPng, { filename: 'already-committed.png', contentType: 'image/png' })
        .then((res) => res);
      await b2LocatePaused;

      // Gen 1 settles PRECONDITION_412_ALREADY_COMMITTED then hits UPLOAD_FENCED (409).
      releaseB1Locate();
      const b1Res = await b1Promise;
      expect(b1Res.status).toBe(409);
      expect(b1Res.body.code).toBe('UPLOAD_FENCED');

      // Gen 2 fails pre-write locate -> markPreWriteRetryRejected MUST retain reserved_bytes!
      releaseB2Locate();
      const b2Res = await b2Promise;
      expect(b2Res.status).toBe(503);
      expect(b2Res.body.code).toBe('STORAGE_UNAVAILABLE');

      const opBAfterPreWriteFail = await pgClient.query<{
        status: string;
        reserved_bytes: string;
      }>(
        `SELECT "status"::text AS "status", "reserved_bytes"::text AS "reserved_bytes"
         FROM "evidence_upload_operations"
         WHERE "id" = $1::uuid;`,
        [opBId],
      );
      expect(opBAfterPreWriteFail.rows[0]).toEqual({
        status: 'Failed',
        reserved_bytes: String(validPng.length),
      });

      // Transient empty HEAD during reconcile MUST also retain reserved_bytes (deferredUncertain).
      forceEmptyHeadB = true;
      const actor = {
        ownerId,
        sessionId: 'already-committed-retention-check',
        loginIdentifier: OWNER_LOGIN,
        timezone: 'Europe/Bratislava',
      };
      const emptyReconcile = await app.get(EvidenceService).reconcileUnresolvedOperations(actor, {
        operationId: opBId,
      });
      expect(emptyReconcile.deferredUncertain).toContain(opBId);
      expect(emptyReconcile.releasedDormantFailed).toEqual([]);

      const opBAfterEmptyReconcile = await pgClient.query<{ reserved_bytes: string }>(
        `SELECT "reserved_bytes"::text AS "reserved_bytes"
         FROM "evidence_upload_operations"
         WHERE "id" = $1::uuid;`,
        [opBId],
      );
      expect(Number(opBAfterEmptyReconcile.rows[0]!.reserved_bytes)).toBe(validPng.length);

      // Explicit discard deletes the object, confirms absence, and releases quota once.
      forceEmptyHeadB = false;
      const bDiscard = await request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${opBId}/discard`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .send({});
      expect(bDiscard.status).toBe(200);
      expect(bDiscard.body.state).toBe('Deleted');
      expect(bDiscard.body.quotaReleased).toBe(true);
      expect(await origLocate(opBKey!)).toBeNull();
    } finally {
      releaseGen2Locate();
      releaseGen3Locate();
      storage.putOnce = origPutOnce;
      storage.locate = origLocate;
    }
  });
});
