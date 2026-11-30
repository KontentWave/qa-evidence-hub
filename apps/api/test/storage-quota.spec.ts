import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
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
  StorageProviderRejectedError,
  StorageUncertainWriteError,
} from '../src/evidence/r2-evidence-storage.adapter';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const PROVISION_SCRIPT = path.join(REPO_ROOT, 'scripts', 'provision-owner.ts');
const APP_ORIGIN = 'http://127.0.0.1:8080';
const OWNER_LOGIN = 'owner.p105.quota@synthetic.invalid';
const OWNER_PASSWORD = 'SyntheticP105Quota!2026#Pass';

function padPngToExactSize(basePng: Buffer, targetBytes: number): Buffer {
  const iendOffset = basePng.length - 12;
  const payloadLen = targetBytes - basePng.length - 12;
  const keyword = Buffer.from('Comment\0', 'latin1');
  const filler = Buffer.alloc(payloadLen - keyword.length, 0x42);
  const chunkData = Buffer.concat([keyword, filler]);
  const chunkType = Buffer.from('tEXt', 'ascii');
  const typeAndData = Buffer.concat([chunkType, chunkData]);
  const lengthBuf = Buffer.alloc(4);
  lengthBuf.writeUInt32BE(chunkData.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(zlib.crc32(typeAndData) >>> 0, 0);
  return Buffer.concat([
    basePng.subarray(0, iendOffset),
    lengthBuf,
    typeAndData,
    crcBuf,
    basePng.subarray(iendOffset),
  ]);
}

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

function runProvision(databaseUrl: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [PROVISION_SCRIPT, 'provision', '--login', OWNER_LOGIN, '--password-stdin'],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, DATABASE_URL: databaseUrl },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`provision exited ${code}`)),
    );
    child.stdin.end(`${OWNER_PASSWORD}\n`);
  });
}

describe('storage-quota integration (P1-05 AC02)', () => {
  const SIX_MIB = 6 * 1024 * 1024;
  const FOUR_MIB = 4 * 1024 * 1024;

  let databaseUrl: string;
  let tmpRoot: string;
  let tempUploadDir: string;
  let fakeStorageDir: string;
  let app: NestExpressApplication;
  let pgClient: pg.Client;
  let png4MiB: Buffer;
  let png3MiB: Buffer;

  async function bootApp(quotaBytes: number, maxActiveUploads = 2): Promise<void> {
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
      EVIDENCE_QUOTA_BYTES: String(quotaBytes),
      EVIDENCE_MAX_ACTIVE_UPLOADS_PER_OWNER: String(maxActiveUploads),
    });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.register(env)],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app, env, { mountSwaggerUi: false });
    await app.init();
  }

  async function loginAndCreateProject(): Promise<{
    jar: Map<string, string>;
    csrfToken: string;
    ownerId: string;
    sessionId: string;
    projectId: string;
  }> {
    await runProvision(databaseUrl);
    const jar = new Map<string, string>();
    const csrfRes = await request(app.getHttpServer()).get('/api/v1/auth/csrf');
    applySetCookies(jar, csrfRes.headers['set-cookie']);
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', (csrfRes.body as { csrfToken: string }).csrfToken)
      .send({ loginIdentifier: OWNER_LOGIN, password: OWNER_PASSWORD });
    applySetCookies(jar, loginRes.headers['set-cookie']);
    const csrfToken = (loginRes.body as { csrfToken: string }).csrfToken;
    const ownerId = (loginRes.body as { owner: { id: string } }).owner.id;

    const clientRes = await request(app.getHttpServer())
      .post('/api/v1/clients')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({ name: 'Quota Client' });
    const projectRes = await request(app.getHttpServer())
      .post(`/api/v1/clients/${(clientRes.body as { id: string }).id}/projects`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .send({ name: 'Quota Project' });

    return {
      jar,
      csrfToken,
      ownerId,
      sessionId: 'quota-test-session',
      projectId: (projectRes.body as { id: string }).id,
    };
  }

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) {
      throw new Error('DATABASE_URL is required');
    }
    databaseUrl = process.env.DATABASE_URL;
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qaeh-p105-quota-'));
    tempUploadDir = path.join(tmpRoot, 'tmp-uploads');
    fakeStorageDir = path.join(tmpRoot, 'fake-storage');
    await fs.mkdir(tempUploadDir, { recursive: true });
    await fs.mkdir(fakeStorageDir, { recursive: true });

    pgClient = new pg.Client({ connectionString: databaseUrl });
    await pgClient.connect();

    const basePng = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 40, b: 60 } },
    })
      .png()
      .toBuffer();

    png4MiB = padPngToExactSize(basePng, FOUR_MIB);
    png3MiB = padPngToExactSize(basePng, 3 * 1024 * 1024);

    await bootApp(SIX_MIB, 2);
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

  it('enforces the storage budget under overlapping concurrent requests and reconciles reservation to exact validated size', async () => {
    await bootApp(SIX_MIB, 2); // Even with 2 active slots, 6 MiB budget blocks second 4 MiB upload!
    const { jar, csrfToken, ownerId, projectId } = await loginAndCreateProject();
    const evidenceService = app.get(EvidenceService);

    const [resA, resB] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/evidence')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .field('projectId', projectId)
        .field('title', 'Concurrent 4 MiB #1')
        .attach('file', png4MiB, { filename: 'a.png', contentType: 'image/png' }),
      request(app.getHttpServer())
        .post('/api/v1/evidence')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .field('projectId', projectId)
        .field('title', 'Concurrent 4 MiB #2')
        .attach('file', png4MiB, { filename: 'b.png', contentType: 'image/png' }),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([201, 409]);

    const snapshot = await evidenceService.getOwnerQuotaSnapshot({
      ownerId,
      sessionId: 'spec-check',
      loginIdentifier: OWNER_LOGIN,
      timezone: 'Europe/Bratislava',
    });
    expect(snapshot.usedBytes).toBe(FOUR_MIB);
    expect(snapshot.reservedBytes).toBe(0);
    expect(snapshot.usedBytes + snapshot.reservedBytes).toBeLessThanOrEqual(SIX_MIB);
  });

  it('releases active slot on dormant failures, reacquires released capacity on retry after clean rejection, and retains reservations for unresolved writes', async () => {
    await bootApp(SIX_MIB, 1); // Default 1 active upload per owner!
    const { jar, csrfToken, ownerId, projectId } = await loginAndCreateProject();
    const fakeStorage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    const evidenceService = app.get(EvidenceService);

    // 1. Deterministic pre-commit provider rejection (503) releases BOTH active lease AND reservation!
    (fakeStorage as unknown as {
      injectFault: (plan: { onPutOnce?: () => Promise<void> }) => void;
    }).injectFault({
      onPutOnce: async () => {
        throw new StorageProviderRejectedError();
      },
    });

    const cleanFail = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Clean 4 MiB failure')
      .attach('file', png4MiB, { filename: 'clean-fail.png', contentType: 'image/png' });
    expect(cleanFail.status).toBe(503);
    const cleanFailOpId = cleanFail.body.operationId as string;

    const snapAfterCleanFail = await evidenceService.getOwnerQuotaSnapshot({
      ownerId,
      sessionId: 'spec-check',
      loginIdentifier: OWNER_LOGIN,
      timezone: 'Europe/Bratislava',
    });
    expect(snapAfterCleanFail.activeUploads).toBe(0);
    expect(snapAfterCleanFail.reservedBytes).toBe(0);

    // Upload a 3 MiB file while the 4 MiB operation is dormant -> succeeds (3 MiB used of 6 MiB)!
    const threeMibOk = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', '3 MiB fits in remaining 6 MiB')
      .attach('file', png3MiB, { filename: '3mib.png', contentType: 'image/png' });
    expect(threeMibOk.status).toBe(201);

    // Retrying the 4 MiB failed operation MUST attempt to reacquire 4 MiB and fail (3 + 4 = 7 > 6 MiB)!
    const retryOverBudget = await request(app.getHttpServer())
      .post(`/api/v1/evidence/operations/${cleanFailOpId}/retry`)
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .attach('file', png4MiB, { filename: 'clean-fail.png', contentType: 'image/png' });
    expect(retryOverBudget.status).toBe(409);

    // 2. Uncertain write failure (3 MiB) releases active lease so owner isn't stuck, WHILE retaining 3 MiB reservation!
    (fakeStorage as unknown as {
      injectFault: (plan: { onPutOnce?: () => Promise<void> }) => void;
    }).injectFault({
      onPutOnce: async () => {
        throw new StorageUncertainWriteError();
      },
    });

    const uncertain3MiB = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Uncertain 3 MiB retains reservation')
      .attach('file', png3MiB, { filename: 'uncertain-3mib.png', contentType: 'image/png' });
    expect(uncertain3MiB.status).toBe(503);

    const snapAfterUncertain = await evidenceService.getOwnerQuotaSnapshot({
      ownerId,
      sessionId: 'spec-check',
      loginIdentifier: OWNER_LOGIN,
      timezone: 'Europe/Bratislava',
    });
    expect(snapAfterUncertain.activeUploads).toBe(0);
    expect(snapAfterUncertain.usedBytes).toBe(3 * 1024 * 1024);
    expect(snapAfterUncertain.reservedBytes).toBe(3 * 1024 * 1024);
    expect(snapAfterUncertain.usedBytes + snapAfterUncertain.reservedBytes).toBe(SIX_MIB);
  });
});
