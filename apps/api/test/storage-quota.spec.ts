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

  async function createIsolatedQuotaApp(
    quotaBytes: number,
    maxActiveUploads = 2,
    extraEnv: Record<string, string> = {},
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
      EVIDENCE_QUOTA_BYTES: String(quotaBytes),
      EVIDENCE_MAX_ACTIVE_UPLOADS_PER_OWNER: String(maxActiveUploads),
      ...extraEnv,
    });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.register(env)],
    }).compile();

    const nextApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nextApp, env, { mountSwaggerUi: false });
    await nextApp.init();
    return nextApp;
  }

  async function bootApp(
    quotaBytes: number,
    maxActiveUploads = 2,
    extraEnv: Record<string, string> = {},
  ): Promise<void> {
    if (app) {
      await app.close();
    }
    app = await createIsolatedQuotaApp(quotaBytes, maxActiveUploads, extraEnv);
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

  it('retains DeletionPending quota across restart and forced reconcile until late write cleanup, releases reservation once on repeated discard, and counts retried upload once after stale failure', async () => {
    const THREE_MIB = 3 * 1024 * 1024;
    await bootApp(SIX_MIB, 1, {
      EVIDENCE_UNCERTAIN_WRITE_SETTLE_MS: '80',
      EVIDENCE_DISCARD_AWAIT_INFLIGHT_MS: '20',
      EVIDENCE_LEASE_DURATION_MS: '400',
      EVIDENCE_LEASE_HEARTBEAT_MS: '100',
    });

    const { jar, csrfToken, ownerId, projectId } = await loginAndCreateProject();
    const actor = {
      ownerId,
      sessionId: 'quota-review-regressions',
      loginIdentifier: OWNER_LOGIN,
      timezone: 'Europe/Bratislava',
    };

    // Seed 3 MiB Ready screenshot so 3 MiB of the 6 MiB budget is already used.
    const readyBaseline = await request(app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfToken)
      .field('projectId', projectId)
      .field('title', 'Baseline 3 MiB Ready')
      .attach('file', png3MiB, { filename: 'base-3mib.png', contentType: 'image/png' });
    expect(readyBaseline.status).toBe(201);

    const initialStorage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    const outOfBandWriter = new FakeEvidenceStorageAdapter({ storageDir: fakeStorageDir });

    let notifyHeldPut!: (info: { key: string; bytes: Buffer; sha256: string }) => void;
    const heldPutEntered = new Promise<{ key: string; bytes: Buffer; sha256: string }>((resolve) => {
      notifyHeldPut = resolve;
    });
    let releaseHeldPut!: () => void;
    const gateHeldPut = new Promise<void>((resolve) => {
      releaseHeldPut = resolve;
    });
    let notifyHeldCommitted!: () => void;
    const heldCommitted = new Promise<void>((resolve) => {
      notifyHeldCommitted = resolve;
    });

    initialStorage.injectFault({
      onPutOnce: async (key: string, bytes: Buffer, sha256: string) => {
        notifyHeldPut({ key, bytes, sha256 });
        await gateHeldPut;
        await outOfBandWriter.writeRawObjectForTest(key, bytes, {
          sha256,
          byteSize: bytes.length,
        });
        notifyHeldCommitted();
      },
    });

    let restartedApp: NestExpressApplication | null = null;
    let heldUploadPromise: Promise<request.Response | null> | null = null;
    try {
      heldUploadPromise = request(app.getHttpServer())
        .post('/api/v1/evidence')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .field('projectId', projectId)
        .field('title', 'Discarded 3 MiB held write')
        .attach('file', png3MiB, { filename: 'held-3mib.png', contentType: 'image/png' })
        .then((res) => res)
        .catch(() => null);

      const heldInfo = await heldPutEntered;
      const heldOpId = heldInfo.key.replace(/^evidence\//, '');

      const discardHeld = await request(app.getHttpServer())
        .post(`/api/v1/evidence/operations/${heldOpId}/discard`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .send({});
      expect(discardHeld.status).toBe(200);
      expect(discardHeld.body.state).toBe('DeletionPending');

      // Fresh API memory sharing the same DB & storage while write remains held and object is absent.
      restartedApp = await createIsolatedQuotaApp(SIX_MIB, 1, {
        EVIDENCE_UNCERTAIN_WRITE_SETTLE_MS: '80',
        EVIDENCE_DISCARD_AWAIT_INFLIGHT_MS: '20',
        EVIDENCE_LEASE_DURATION_MS: '400',
        EVIDENCE_LEASE_HEARTBEAT_MS: '100',
      });

      for (let i = 0; i < 40; i += 1) {
        const check = await pgClient.query<{ elapsed: boolean }>(
          'SELECT (CURRENT_TIMESTAMP >= "settle_after") AS elapsed FROM "evidence_upload_attempts" WHERE "operation_id" = $1;',
          [heldOpId],
        );
        if (check.rows[0]?.elapsed) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const restartedService = restartedApp.get(EvidenceService);
      const restartedStorage = restartedApp.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);

      await restartedService.reconcileUnresolvedOperations(actor);
      await restartedService.reconcileUnresolvedOperations(actor, { forceSettleOrphaned: true });

      // Reservation (3 MiB) + Ready (3 MiB) = 6 MiB full budget -> another 3 MiB upload must reject with 409!
      const snapBeforeFinish = await restartedService.getOwnerQuotaSnapshot(actor);
      expect(snapBeforeFinish.usedBytes).toBe(THREE_MIB);
      expect(snapBeforeFinish.reservedBytes).toBe(THREE_MIB);

      const blockedByHeldReservation = await request(restartedApp.getHttpServer())
        .post('/api/v1/evidence')
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookieHeader(jar))
        .set('X-CSRF-Token', csrfToken)
        .field('projectId', projectId)
        .field('title', 'Blocked while late write still unsettled')
        .attach('file', png3MiB, { filename: 'blocked.png', contentType: 'image/png' });
      expect(blockedByHeldReservation.status).toBe(409);

      // Let late write finish, then settle and run concurrent + sequential repeated discards.
      releaseHeldPut();
      await heldCommitted;
      await heldUploadPromise;

      const [discardA, discardB] = await Promise.all([
        request(restartedApp.getHttpServer())
          .post(`/api/v1/evidence/operations/${heldOpId}/discard`)
          .set('Origin', APP_ORIGIN)
          .set('Cookie', cookieHeader(jar))
          .set('X-CSRF-Token', csrfToken)
          .send({}),
        request(restartedApp.getHttpServer())
          .post(`/api/v1/evidence/operations/${heldOpId}/discard`)
          .set('Origin', APP_ORIGIN)
          .set('Cookie', cookieHeader(jar))
          .set('X-CSRF-Token', csrfToken)
          .send({}),
      ]);
      expect(discardA.status).toBe(200);
      expect(discardB.status).toBe(200);
      expect(discardA.body.state).toBe('Deleted');
      expect(discardB.body.state).toBe('Deleted');
      expect(await restartedStorage.locate(heldInfo.key)).toBeNull();

      const snapAfterCleanup = await restartedService.getOwnerQuotaSnapshot(actor);
      expect(snapAfterCleanup.usedBytes).toBe(THREE_MIB);
      expect(snapAfterCleanup.reservedBytes).toBe(0);

      // 2. Attempt A (3 MiB) loses lease -> Retry B acquires gen 2 -> A fails -> B reaches Ready counted once (3 + 3 = 6 MiB).
      let notifyGen1!: (key: string) => void;
      const gen1Entered = new Promise<string>((resolve) => {
        notifyGen1 = resolve;
      });
      let releaseGen1Fail!: () => void;
      const gateGen1Fail = new Promise<void>((resolve) => {
        releaseGen1Fail = resolve;
      });
      let notifyGen2!: () => void;
      const gen2Entered = new Promise<void>((resolve) => {
        notifyGen2 = resolve;
      });
      let releaseGen2Ok!: () => void;
      const gateGen2Ok = new Promise<void>((resolve) => {
        releaseGen2Ok = resolve;
      });

      let putSeq = 0;
      const origPut = restartedStorage.putOnce.bind(restartedStorage);
      restartedStorage.putOnce = async (storageKey, byteStream, mimeType, checksum, options) => {
        putSeq += 1;
        if (putSeq === 1) {
          for await (const _chunk of byteStream) {
            // drain
          }
          notifyGen1(storageKey);
          await gateGen1Fail;
          throw new StorageProviderRejectedError('Stale gen 1 failure');
        }
        notifyGen2();
        await gateGen2Ok;
        return origPut(storageKey, byteStream, mimeType, checksum, options);
      };

      let gen1Req: Promise<request.Response> | null = null;
      let gen2Req: Promise<request.Response> | null = null;
      try {
        gen1Req = request(restartedApp.getHttpServer())
          .post('/api/v1/evidence')
          .set('Origin', APP_ORIGIN)
          .set('Cookie', cookieHeader(jar))
          .set('X-CSRF-Token', csrfToken)
          .field('projectId', projectId)
          .field('title', '3 MiB retry quota check')
          .attach('file', png3MiB, { filename: 'retry-3mib.png', contentType: 'image/png' })
          .then((res) => res);

        const retryKey = await gen1Entered;
        const retryOpId = retryKey.replace(/^evidence\//, '');

        await pgClient.query(
          'UPDATE "evidence_upload_operations" SET "lease_expires_at" = CURRENT_TIMESTAMP - interval \'1 second\' WHERE "id" = $1;',
          [retryOpId],
        );

        gen2Req = request(restartedApp.getHttpServer())
          .post(`/api/v1/evidence/operations/${retryOpId}/retry`)
          .set('Origin', APP_ORIGIN)
          .set('Cookie', cookieHeader(jar))
          .set('X-CSRF-Token', csrfToken)
          .attach('file', png3MiB, { filename: 'retry-3mib.png', contentType: 'image/png' })
          .then((res) => res);

        await gen2Entered;

        releaseGen1Fail();
        expect((await gen1Req).status).toBe(503);

        const snapDuringGen2 = await restartedService.getOwnerQuotaSnapshot(actor);
        expect(snapDuringGen2.activeUploads).toBe(1);
        expect(snapDuringGen2.usedBytes).toBe(THREE_MIB);
        expect(snapDuringGen2.reservedBytes).toBe(THREE_MIB);

        releaseGen2Ok();
        const gen2Res = await gen2Req;
        expect(gen2Res.status).toBe(200);
        expect(gen2Res.body.state).toBe('Ready');

        const snapFinal = await restartedService.getOwnerQuotaSnapshot(actor);
        expect(snapFinal.activeUploads).toBe(0);
        expect(snapFinal.usedBytes).toBe(SIX_MIB);
        expect(snapFinal.reservedBytes).toBe(0);
      } finally {
        releaseGen1Fail();
        releaseGen2Ok();
        restartedStorage.putOnce = origPut;
        if (gen1Req) await gen1Req.catch(() => null);
        if (gen2Req) await gen2Req.catch(() => null);
      }
    } finally {
      releaseHeldPut();
      if (heldUploadPromise) await heldUploadPromise.catch(() => null);
      if (restartedApp) await restartedApp.close();
    }
  });
});
