import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { validateApiEnv } from '../src/config/env.validation';
import { EVIDENCE_STORAGE_PORT } from '../src/evidence/evidence-storage.port';
import { EvidenceService } from '../src/evidence/evidence.service';
import type { FakeEvidenceStorageAdapter } from '../src/evidence/fake-evidence-storage.adapter';
import { PrismaService } from '../src/prisma/prisma.service';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const PROVISION_SCRIPT = path.join(REPO_ROOT, 'scripts', 'provision-owner.ts');
const APP_ORIGIN = 'http://127.0.0.1:8080';
const OWNER_LOGIN = 'owner.p106.links@synthetic.invalid';
const OWNER_PASSWORD = 'SyntheticP106Links!2026#Pass';

interface Fixture {
  ownerId: string;
  jar: Map<string, string>;
  csrfToken: string;
  projectA: string;
  sessionA1: string;
  sessionA2: string;
  projectB: string;
  sessionB1: string;
  readyA1: string;
  readyA2: string;
  readyAProjectWide: string;
  readyB: string;
}

const VALID_FINDING = {
  title: 'Checkout total is wrong',
  description: 'The order summary omits the shipping fee.',
  severity: 'High',
  steps: 'Add an item; choose express shipping; open the summary',
  expectedResult: 'The total includes shipping',
  actualResult: 'The total excludes shipping',
} as const;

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

function runProvision(databaseUrl: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [PROVISION_SCRIPT, 'provision', '--login', OWNER_LOGIN, '--password-stdin'],
      { cwd: REPO_ROOT, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`provision exited ${code}`))));
    child.stdin.end(`${OWNER_PASSWORD}\n`);
  });
}

async function expectPgError(promise: Promise<unknown>, code: string, constraint?: string): Promise<void> {
  try {
    await promise;
  } catch (error: unknown) {
    const pgError = error as { code?: string; constraint?: string };
    expect(pgError.code).toBe(code);
    if (constraint) {
      expect(pgError.constraint).toBe(constraint);
    }
    return;
  }
  throw new Error(`Expected PostgreSQL error ${code}`);
}

describe('evidence-link integration (P1-06 AC03/AC07)', () => {
  let databaseUrl: string;
  let tmpRoot: string;
  let app: NestExpressApplication;
  let pgClient: pg.Client;
  let pngA: Buffer;
  let pngB: Buffer;
  let fx: Fixture;

  const server = () => app.getHttpServer();
  const mutate = (req: request.Test) =>
    req.set('Origin', APP_ORIGIN).set('Cookie', cookieHeader(fx.jar)).set('X-CSRF-Token', fx.csrfToken);
  const read = (url: string) => request(server()).get(url).set('Cookie', cookieHeader(fx.jar));

  async function counts(): Promise<{ findings: number; links: number; events: number }> {
    const res = await pgClient.query<{ findings: number; links: number; events: number }>(
      `SELECT (SELECT count(*)::int FROM "findings") AS "findings",
              (SELECT count(*)::int FROM "evidence_links") AS "links",
              (SELECT count(*)::int FROM "finding_events") AS "events"`,
    );
    return res.rows[0]!;
  }

  async function upload(projectId: string, title: string, bytes: Buffer, sessionId?: string): Promise<string> {
    const req = mutate(request(server()).post('/api/v1/evidence')).field('projectId', projectId).field('title', title);
    if (sessionId) req.field('sessionId', sessionId);
    const res = await req.attach('file', bytes, { filename: 'shot.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }

  async function createProject(name: string): Promise<{ projectId: string; sessions: string[] }> {
    const client = await mutate(request(server()).post('/api/v1/clients')).send({ name: `${name} Client` });
    expect(client.status).toBe(201);
    const project = await mutate(request(server()).post(`/api/v1/clients/${client.body.id as string}/projects`)).send({
      name,
    });
    expect(project.status).toBe(201);
    const sessions: string[] = [];
    for (const [purpose, startedAt, browser] of [
      ['Regression 1', '2026-12-01T09:00:00Z', 'Firefox 133'],
      ['Regression 2', '2026-12-02T09:00:00Z', null],
    ] as const) {
      const session = await mutate(request(server()).post(`/api/v1/projects/${project.body.id as string}/sessions`)).send({
        purpose,
        startedAt,
        environment: 'staging',
        browser,
        buildVersion: '2026.12.1',
      });
      expect(session.status).toBe(201);
      sessions.push(session.body.id as string);
    }
    return { projectId: project.body.id as string, sessions };
  }

  async function createFinding(overrides: Record<string, unknown> = {}, projectId = fx.projectA) {
    return mutate(request(server()).post(`/api/v1/projects/${projectId}/findings`)).send({
      submissionId: crypto.randomUUID(),
      originSessionId: fx.sessionA1,
      ...VALID_FINDING,
      evidenceIds: [fx.readyA1],
      ...overrides,
    });
  }

  async function insertSyntheticEvidence(projectId: string, state: 'Failed' | 'Pending'): Promise<string> {
    const id = crypto.randomUUID();
    await pgClient.query(
      `INSERT INTO "evidence" ("id", "project_id", "kind", "state", "title", "created_by")
       VALUES ($1, $2, 'Screenshot', $3, 'Synthetic unfinished upload', $4)`,
      [id, projectId, state, fx.ownerId],
    );
    return id;
  }

  async function storageAndQuota() {
    const fake = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    const quota = await app.get(EvidenceService).getOwnerQuotaSnapshot({
      ownerId: fx.ownerId,
      sessionId: 'integration',
      loginIdentifier: OWNER_LOGIN,
      timezone: 'Europe/Bratislava',
    });
    return {
      putCalls: fake.getStatsForTest().putCalls,
      objects: (await fake.listStoredKeysForTest()).length,
      usedBytes: quota.usedBytes,
      reservedBytes: quota.reservedBytes,
    };
  }

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) {
      throw new Error('DATABASE_URL is required');
    }
    databaseUrl = process.env.DATABASE_URL;
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qaeh-p106-links-'));
    const env = validateApiEnv({
      NODE_ENV: 'test',
      DATABASE_URL: databaseUrl,
      DATABASE_POOL_MAX: '8',
      POSTGRES_MAX_CONNECTIONS: '30',
      DATABASE_STATEMENT_TIMEOUT_MS: '5000',
      TRUST_PROXY: '127.0.0.1/32,::1/128',
      APP_ORIGIN,
      EVIDENCE_STORAGE_PROVIDER: 'fake',
      EVIDENCE_FAKE_STORAGE_DIR: path.join(tmpRoot, 'fake-storage'),
      EVIDENCE_TEMP_DIR: path.join(tmpRoot, 'tmp-uploads'),
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule.register(env)] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
    configureApp(app, env, { mountSwaggerUi: false });
    await app.init();

    pgClient = new pg.Client({ connectionString: databaseUrl });
    await pgClient.connect();
    pngA = await sharp({ create: { width: 30, height: 20, channels: 3, background: { r: 10, g: 90, b: 160 } } })
      .png()
      .toBuffer();
    pngB = await sharp({ create: { width: 24, height: 24, channels: 3, background: { r: 160, g: 30, b: 30 } } })
      .png()
      .toBuffer();
  });

  beforeEach(async () => {
    await pgClient.query(
      'TRUNCATE TABLE "evidence_links", "finding_events", "findings", "evidence_upload_attempts", "evidence_upload_operations", "evidence", "test_sessions", "projects", "clients", "auth_sessions", "owners" CASCADE;',
    );
    await runProvision(databaseUrl);
    const jar = new Map<string, string>();
    const csrf = await request(server()).get('/api/v1/auth/csrf');
    applySetCookies(jar, csrf.headers['set-cookie']);
    const login = await request(server())
      .post('/api/v1/auth/login')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrf.body.csrfToken as string)
      .send({ loginIdentifier: OWNER_LOGIN, password: OWNER_PASSWORD });
    expect(login.status).toBe(200);
    applySetCookies(jar, login.headers['set-cookie']);
    fx = { ownerId: login.body.owner.id, jar, csrfToken: login.body.csrfToken } as Fixture;

    const a = await createProject('Checkout QA');
    const b = await createProject('Other QA');
    fx.projectA = a.projectId;
    [fx.sessionA1, fx.sessionA2] = a.sessions as [string, string];
    fx.projectB = b.projectId;
    fx.sessionB1 = b.sessions[0]!;
    fx.readyA1 = await upload(fx.projectA, 'Payment error', pngA, fx.sessionA1);
    fx.readyA2 = await upload(fx.projectA, 'Session two capture', pngB, fx.sessionA2);
    fx.readyAProjectWide = await upload(fx.projectA, 'Project-wide capture', pngA);
    fx.readyB = await upload(fx.projectB, 'Private other project', pngB, fx.sessionB1);
  });

  afterAll(async () => {
    await app?.close();
    await pgClient?.end();
    if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('creates one Open finding, its links and exactly one creation event in one transaction, copying the session snapshot including missing values', async () => {
    const before = await storageAndQuota();
    const res = await createFinding({
      originSessionId: fx.sessionA2,
      evidenceIds: [fx.readyA1, fx.readyA2, fx.readyAProjectWide],
    });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('private, no-store, no-transform');
    expect(res.body).toMatchObject({
      status: 'Open',
      severity: 'High',
      createdBy: fx.ownerId,
      originSessionId: fx.sessionA2,
      evidenceCount: 3,
      originContext: { environment: 'staging', device: null, os: null, browser: null, buildVersion: '2026.12.1' },
    });
    expect(res.body.events).toHaveLength(1);
    expect(res.body.events[0]).toMatchObject({ eventType: 'Created', actorId: fx.ownerId });

    const rows = await pgClient.query<{ created_at: Date; occurred_at: Date; link_created: Date }>(
      `SELECT f."created_at", e."occurred_at", min(l."created_at") AS "link_created"
       FROM "findings" f JOIN "finding_events" e ON e."finding_id" = f."id"
       JOIN "evidence_links" l ON l."finding_id" = f."id" GROUP BY f."created_at", e."occurred_at"`,
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.occurred_at.getTime()).toBe(rows.rows[0]!.created_at.getTime());
    expect(await counts()).toEqual({ findings: 1, links: 3, events: 1 });
    expect(await storageAndQuota()).toEqual(before);
  });

  it('keeps the copied snapshot unchanged when the origin session fixture is updated later', async () => {
    const created = await createFinding();
    expect(created.status).toBe(201);
    await pgClient.query(
      `UPDATE "test_sessions" SET "environment" = 'production', "browser" = 'Chrome 140', "device" = 'Phone' WHERE "id" = $1`,
      [fx.sessionA1],
    );
    const detail = await read(`/api/v1/projects/${fx.projectA}/findings/${created.body.id as string}`);
    expect(detail.status).toBe(200);
    expect(detail.body.originContext).toEqual({
      environment: 'staging',
      device: null,
      os: null,
      browser: 'Firefox 133',
      buildVersion: '2026.12.1',
    });
    await expectPgError(
      pgClient.query(`UPDATE "findings" SET "origin_browser" = 'Chrome 140' WHERE "id" = $1`, [created.body.id]),
      '23514',
    );
  });

  it('rolls back the finding and links when a late statement in the transaction fails', async () => {
    await pgClient.query(`
      CREATE OR REPLACE FUNCTION "p106_test_fail_event"() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected late failure'; END; $$;
      CREATE TRIGGER "p106_test_fail_event_trg" BEFORE INSERT ON "finding_events"
        FOR EACH ROW EXECUTE FUNCTION "p106_test_fail_event"();
    `);
    const sharedSubmissionId = crypto.randomUUID();
    try {
      const res = await createFinding({
        submissionId: sharedSubmissionId,
        evidenceIds: [fx.readyA1, fx.readyA2],
      });
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' });
      expect(await counts()).toEqual({ findings: 0, links: 0, events: 0 });
    } finally {
      await queryDrop();
    }
    const retried = await createFinding({
      submissionId: sharedSubmissionId,
      evidenceIds: [fx.readyA1, fx.readyA2],
    });
    expect(retried.status).toBe(201);
    expect(await counts()).toEqual({ findings: 1, links: 2, events: 1 });

    async function queryDrop() {
      await pgClient.query(`
        DROP TRIGGER IF EXISTS "p106_test_fail_event_trg" ON "finding_events";
        DROP FUNCTION IF EXISTS "p106_test_fail_event"();
      `);
    }
  });

  it('rolls back the finding, links and Created event when the detail read inside createFinding fails, then succeeds cleanly on retry', async () => {
    const prisma = app.get(PrismaService);
    let failNextDetailRead = true;
    const origFindFirst = prisma.client.finding.findFirst.bind(prisma.client.finding);
    const findFirstSpy = vi.spyOn(prisma.client.finding, 'findFirst').mockImplementation(((
      ...args: Parameters<typeof origFindFirst>
    ) => {
      if (failNextDetailRead) {
        failNextDetailRead = false;
        return Promise.reject(new Error('simulated post-insert detail-read failure'));
      }
      return origFindFirst(...args);
    }) as typeof origFindFirst);

    const origTransaction = prisma.client.$transaction.bind(prisma.client);
    const txSpy = vi.spyOn(prisma.client, '$transaction').mockImplementation((async (
      fn: unknown,
      options?: unknown,
    ) => {
      if (typeof fn !== 'function') {
        return origTransaction(fn as never, options as never);
      }
      return origTransaction(async (tx) => {
        const txProxy = new Proxy(tx, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (prop === 'finding' && val && typeof val === 'object') {
              return new Proxy(val, {
                get(fTarget, fProp, fReceiver) {
                  const fVal = Reflect.get(fTarget, fProp, fReceiver);
                  if (fProp === 'findFirst' && typeof fVal === 'function') {
                    return (...fArgs: unknown[]) => {
                      if (failNextDetailRead) {
                        failNextDetailRead = false;
                        return Promise.reject(new Error('simulated post-insert detail-read failure'));
                      }
                      return Reflect.apply(fVal, fTarget, fArgs);
                    };
                  }
                  return fVal;
                },
              });
            }
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
        return (fn as (t: typeof tx) => Promise<unknown>)(txProxy);
      }, options as never);
    }) as typeof origTransaction);

    const sharedSubmissionId = crypto.randomUUID();
    try {
      const failedAttempt = await createFinding({
        submissionId: sharedSubmissionId,
        evidenceIds: [fx.readyA1, fx.readyA2],
      });
      expect(failedAttempt.status).toBe(500);
      expect(failedAttempt.body).toEqual({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred.',
      });
      expect(await counts()).toEqual({ findings: 0, links: 0, events: 0 });

      const retryAttempt = await createFinding({
        submissionId: sharedSubmissionId,
        evidenceIds: [fx.readyA1, fx.readyA2],
      });
      expect(retryAttempt.status).toBe(201);
      expect(retryAttempt.body.id).not.toBe(sharedSubmissionId);
      expect(await counts()).toEqual({ findings: 1, links: 2, events: 1 });
    } finally {
      findFirstSpy.mockRestore();
      txSpy.mockRestore();
    }
  });

  it('rejects missing, foreign and non-Ready evidence atomically even in mixed selections, while allowing other-session and project-wide Ready evidence', async () => {
    const failed = await insertSyntheticEvidence(fx.projectA, 'Failed');
    const pending = await insertSyntheticEvidence(fx.projectA, 'Pending');
    for (const bad of [fx.readyB, crypto.randomUUID(), failed, pending]) {
      const res = await createFinding({ evidenceIds: [fx.readyA1, bad] });
      expect(res.status).toBe(400);
      expect(res.body.fieldErrors).toEqual([
        { field: 'evidenceIds', issues: ['Property "evidenceIds" failed "readySameProjectEvidence" validation.'] },
      ]);
      expect(JSON.stringify(res.body)).not.toContain('Private other project');
    }
    expect(await counts()).toEqual({ findings: 0, links: 0, events: 0 });

    const created = await createFinding({ evidenceIds: [fx.readyA2, fx.readyAProjectWide] });
    expect(created.status).toBe(201);
    const findingId = created.body.id as string;
    for (const bad of [fx.readyB, crypto.randomUUID(), failed]) {
      const res = await mutate(
        request(server()).post(`/api/v1/projects/${fx.projectA}/findings/${findingId}/evidence-links`),
      ).send({ evidenceIds: [fx.readyA1, bad] });
      expect(res.status).toBe(400);
    }
    expect(await counts()).toEqual({ findings: 1, links: 2, events: 1 });
  });

  it('rejects invalid, foreign or missing origin sessions and invalid DTOs with stable field errors', async () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ submissionId: undefined }, 'submissionId', 'isUuid'],
      [{ submissionId: 'not-a-uuid' }, 'submissionId', 'isUuid'],
      [{ submissionId: '   ' }, 'submissionId', 'isUuid'],
      [{ originSessionId: fx.sessionB1 }, 'originSessionId', 'sameProjectSession'],
      [{ originSessionId: crypto.randomUUID() }, 'originSessionId', 'sameProjectSession'],
      [{ originSessionId: 'not-a-uuid' }, 'originSessionId', 'isUuid'],
      [{ title: '   ' }, 'title', 'minLength'],
      [{ title: 'x'.repeat(201) }, 'title', 'maxLength'],
      [{ steps: 's'.repeat(20_001) }, 'steps', 'maxLength'],
      [{ severity: 'Blocker' }, 'severity', 'isIn'],
      [{ evidenceIds: [] }, 'evidenceIds', 'arrayMinSize'],
      [{ evidenceIds: [fx.readyA1, fx.readyA1.toUpperCase()] }, 'evidenceIds', 'arrayUnique'],
      [{ evidenceIds: Array.from({ length: 51 }, () => crypto.randomUUID()) }, 'evidenceIds', 'arrayMaxSize'],
    ];
    for (const [overrides, field, rule] of cases) {
      const res = await createFinding(overrides);
      expect(res.status, `${field}/${rule}`).toBe(400);
      const fieldErrors = res.body.fieldErrors as Array<{ field: string; issues: string[] }>;
      expect(fieldErrors.map((e) => e.field)).toContain(field);
      expect(fieldErrors.find((e) => e.field === field)!.issues.join(' ')).toContain(`"${rule}"`);
    }
    const protectedFields = await createFinding({ status: 'Verified Fixed', createdBy: crypto.randomUUID() });
    expect(protectedFields.status).toBe(400);
    expect((protectedFields.body.fieldErrors as Array<{ field: string }>).map((e) => e.field).sort()).toEqual([
      'createdBy',
      'status',
    ]);
    expect(await counts()).toEqual({ findings: 0, links: 0, events: 0 });
  });

  it('accepts four 20,000-character multibyte long-text fields and a 200-character title', async () => {
    const long = 'ž'.repeat(20_000);
    const res = await createFinding({
      title: 'Ť'.repeat(200),
      description: long,
      steps: long,
      expectedResult: long,
      actualResult: long,
    });
    expect(res.status).toBe(201);
    expect(res.body.description).toHaveLength(20_000);
  });

  it('rejects mismatched route IDs, archived projects, anonymous reads and invalid CSRF or Origin without writing', async () => {
    const created = await createFinding();
    const findingId = created.body.id as string;
    expect((await read(`/api/v1/projects/${fx.projectB}/findings/${findingId}`)).status).toBe(404);
    expect((await read(`/api/v1/projects/${fx.projectA}/findings/not-a-uuid`)).status).toBe(400);
    const crossLink = await mutate(
      request(server()).post(`/api/v1/projects/${fx.projectB}/findings/${findingId}/evidence-links`),
    ).send({ evidenceIds: [fx.readyB] });
    expect(crossLink.status).toBe(404);

    for (const url of [
      `/api/v1/projects/${fx.projectA}/findings`,
      `/api/v1/projects/${fx.projectA}/findings/${findingId}`,
    ]) {
      const anonymous = await request(server()).get(url);
      expect(anonymous.status).toBe(401);
      expect(anonymous.body).toEqual({ code: 'UNAUTHORIZED', message: 'Authentication is required.' });
    }

    const url = `/api/v1/projects/${fx.projectA}/findings`;
    const body = {
      submissionId: crypto.randomUUID(),
      originSessionId: fx.sessionA1,
      ...VALID_FINDING,
      evidenceIds: [fx.readyA2],
    };
    const cookie = cookieHeader(fx.jar);
    const rejected = await Promise.all([
      request(server()).post(url).send(body),
      request(server()).post(url).set('Origin', APP_ORIGIN).set('Cookie', cookie).send(body),
      request(server())
        .post(url)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookie)
        .set('X-CSRF-Token', crypto.randomBytes(32).toString('base64url'))
        .send(body),
      request(server())
        .post(url)
        .set('Origin', 'https://attacker.invalid')
        .set('Cookie', cookie)
        .set('X-CSRF-Token', fx.csrfToken)
        .send(body),
      request(server()).post(url).set('Cookie', cookie).set('X-CSRF-Token', fx.csrfToken).send(body),
      request(server())
        .post(`${url}/${findingId}/evidence-links`)
        .set('Origin', APP_ORIGIN)
        .set('Cookie', cookie)
        .send({ evidenceIds: [fx.readyA2] }),
    ]);
    expect(rejected.map((r) => r.status)).toEqual([401, 403, 403, 403, 403, 403]);
    expect(await counts()).toEqual({ findings: 1, links: 1, events: 1 });

    await pgClient.query(`UPDATE "projects" SET "status" = 'Archived' WHERE "id" = $1`, [fx.projectA]);
    expect((await createFinding()).status).toBe(409);
    const archivedLink = await mutate(
      request(server()).post(`/api/v1/projects/${fx.projectA}/findings/${findingId}/evidence-links`),
    ).send({ evidenceIds: [fx.readyA2] });
    expect(archivedLink.status).toBe(409);
    expect(await counts()).toEqual({ findings: 1, links: 1, events: 1 });
  });

  it('keeps concurrent and repeated link requests idempotent without copying bytes, touching quota or merging equal-hash captures', async () => {
    const duplicateBytes = await upload(fx.projectA, 'Same bytes, separate capture', pngA, fx.sessionA2);
    const first = await createFinding();
    const second = await createFinding({ title: 'Second finding' });
    const baseline = await storageAndQuota();

    const linkTo = (findingId: string, evidenceIds: string[]) =>
      mutate(request(server()).post(`/api/v1/projects/${fx.projectA}/findings/${findingId}/evidence-links`)).send({
        evidenceIds,
      });
    const concurrent = await Promise.all(
      Array.from({ length: 8 }, (_, i) => linkTo(i % 2 === 0 ? first.body.id : second.body.id, [fx.readyA2])),
    );
    expect(concurrent.every((r) => r.status === 200)).toBe(true);
    expect((await linkTo(first.body.id as string, [fx.readyA2, fx.readyA1])).status).toBe(200);
    const withDuplicate = await linkTo(first.body.id as string, [duplicateBytes]);
    expect(withDuplicate.status).toBe(200);

    const pairs = await pgClient.query<{ finding_id: string; evidence_id: string; cnt: number }>(
      `SELECT "finding_id", "evidence_id", count(*)::int AS "cnt" FROM "evidence_links"
       GROUP BY "finding_id", "evidence_id"`,
    );
    expect(pairs.rows.every((r) => r.cnt === 1)).toBe(true);
    expect(pairs.rows).toHaveLength(5);
    const linkedToFirst = (withDuplicate.body.evidenceLinks as Array<{ evidence: { id: string } }>).map(
      (l) => l.evidence.id,
    );
    expect(linkedToFirst).toEqual([fx.readyA1, fx.readyA2, duplicateBytes]);
    const hashes = await pgClient.query<{ id: string; sha256: string }>(
      `SELECT "id", "sha256" FROM "evidence" WHERE "id" IN ($1, $2)`,
      [fx.readyA1, duplicateBytes],
    );
    expect(new Set(hashes.rows.map((r) => r.sha256)).size).toBe(1);
    expect(await storageAndQuota()).toEqual(baseline);
  });

  it('pages findings newest-first with a stable keyset cursor and rejects malformed cursors', async () => {
    const ids: string[] = [];
    for (const title of ['Oldest', 'Middle', 'Newest']) {
      const res = await createFinding({ title });
      ids.push(res.body.id as string);
    }
    const page1 = await read(`/api/v1/projects/${fx.projectA}/findings?limit=2`);
    expect(page1.status).toBe(200);
    expect(page1.body.items.map((f: { title: string }) => f.title)).toEqual(['Newest', 'Middle']);
    expect(page1.body.items[0].evidenceCount).toBe(1);
    expect(page1.body.nextCursor).toEqual(expect.any(String));
    await createFinding({ title: 'Created after page one' });
    const page2 = await read(
      `/api/v1/projects/${fx.projectA}/findings?limit=2&cursor=${encodeURIComponent(page1.body.nextCursor as string)}`,
    );
    expect(page2.body.items.map((f: { title: string }) => f.title)).toEqual(['Oldest']);
    expect(page2.body.nextCursor).toBeNull();
    expect((await read(`/api/v1/projects/${fx.projectA}/findings?cursor=bm90LWEtY3Vyc29y`)).status).toBe(400);
    expect((await read(`/api/v1/projects/${fx.projectA}/findings?limit=51`)).status).toBe(400);
    expect((await read(`/api/v1/projects/${crypto.randomUUID()}/findings`)).status).toBe(404);
  });

  it('enforces same-project composite keys, required link IDs, uniqueness, immutability and Ready-only insertion directly in PostgreSQL', async () => {
    const created = await createFinding();
    const findingA = created.body.id as string;
    const insertFinding = (projectId: string, sessionId: string) =>
      pgClient.query(
        `INSERT INTO "findings" ("id", "project_id", "origin_session_id", "title", "description", "severity",
           "steps", "expected_result", "actual_result", "created_by")
         VALUES ($1, $2, $3, 'T', 'D', 'Low', 'S', 'E', 'A', $4)`,
        [crypto.randomUUID(), projectId, sessionId, fx.ownerId],
      );
    await expectPgError(insertFinding(fx.projectA, fx.sessionB1), '23503', 'findings_project_id_origin_session_id_fkey');

    const insertLink = (projectId: string | null, evidenceId: string | null, findingId: string | null) =>
      pgClient.query(
        `INSERT INTO "evidence_links" ("id", "project_id", "evidence_id", "finding_id", "created_by")
         VALUES ($1, $2, $3, $4, $5)`,
        [crypto.randomUUID(), projectId, evidenceId, findingId, fx.ownerId],
      );
    await expectPgError(insertLink(fx.projectA, fx.readyB, findingA), '23503', 'evidence_links_project_id_evidence_id_fkey');
    await expectPgError(insertLink(fx.projectB, fx.readyB, findingA), '23503', 'evidence_links_project_id_finding_id_fkey');
    await expectPgError(insertLink(null, fx.readyA2, findingA), '23502');
    await expectPgError(insertLink(fx.projectA, null, findingA), '23502');
    await expectPgError(insertLink(fx.projectA, fx.readyA2, null), '23502');
    await expectPgError(insertLink(fx.projectA, fx.readyA1, findingA), '23505', 'evidence_links_finding_id_evidence_id_key');
    const noOp = await pgClient.query(
      `INSERT INTO "evidence_links" ("id", "project_id", "evidence_id", "finding_id", "created_by")
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT ("finding_id", "evidence_id") DO NOTHING`,
      [crypto.randomUUID(), fx.projectA, fx.readyA1, findingA, fx.ownerId],
    );
    expect(noOp.rowCount).toBe(0);

    const failed = await insertSyntheticEvidence(fx.projectA, 'Failed');
    await expectPgError(insertLink(fx.projectA, failed, findingA), '23514');

    await expectPgError(
      pgClient.query(`UPDATE "evidence_links" SET "created_at" = now() WHERE "finding_id" = $1`, [findingA]),
      '23514',
    );
    await expectPgError(
      pgClient.query(`DELETE FROM "finding_events" WHERE "finding_id" = $1`, [findingA]),
      '23514',
    );
    await expectPgError(
      pgClient.query(
        `INSERT INTO "finding_events" ("id", "finding_id", "actor_id", "event_type") VALUES ($1, $2, $3, 'Created')`,
        [crypto.randomUUID(), findingA, fx.ownerId],
      ),
      '23505',
      'finding_events_one_created_per_finding_key',
    );

    // A linked Ready item can still become a tombstone; the link stays and no new link may target it.
    await pgClient.query(
      `UPDATE "evidence" SET "state" = 'Deleted', "deleted_at" = now(), "session_id" = NULL, "title" = NULL, "description" = NULL,
         "source_label" = NULL, "tags" = ARRAY[]::text[], "captured_at" = NULL, "sanitized_url" = NULL,
         "page_title" = NULL, "viewport" = NULL, "tested_browser" = NULL, "body" = NULL, "storage_key" = NULL,
         "provider_file_id" = NULL, "original_filename" = NULL, "mime_type" = NULL, "byte_size" = NULL,
         "sha256" = NULL, "pixel_width" = NULL, "pixel_height" = NULL
       WHERE "id" = $1`,
      [fx.readyA1],
    );
    const second = await createFinding({ evidenceIds: [fx.readyA2] });
    await expectPgError(insertLink(fx.projectA, fx.readyA1, second.body.id as string), '23514');
    const detail = await read(`/api/v1/projects/${fx.projectA}/findings/${findingA}`);
    expect(detail.body.evidenceLinks[0].evidence).toMatchObject({
      id: fx.readyA1,
      state: 'Deleted',
      title: null,
      contentPath: null,
    });
  });

  it('serialises link insertion with concurrent evidence state changes through the Ready check lock', async () => {
    const created = await createFinding();
    const findingId = created.body.id as string;
    const other = new pg.Client({ connectionString: databaseUrl });
    await other.connect();
    try {
      await pgClient.query('BEGIN');
      await pgClient.query(
        `INSERT INTO "evidence_links" ("id", "project_id", "evidence_id", "finding_id", "created_by")
         VALUES ($1, $2, $3, $4, $5)`,
        [crypto.randomUUID(), fx.projectA, fx.readyA2, findingId, fx.ownerId],
      );
      await other.query(`SET lock_timeout = '300ms'`);
      await expectPgError(
        other.query(`UPDATE "evidence" SET "state" = 'DeletionPending' WHERE "id" = $1`, [fx.readyA2]),
        '55P03',
      );
      await pgClient.query('COMMIT');

      await other.query(`SET lock_timeout = 0`);
      await other.query('BEGIN');
      await other.query(`UPDATE "evidence" SET "state" = 'DeletionPending' WHERE "id" = $1`, [fx.readyAProjectWide]);
      const pendingInsert = pgClient.query(
        `INSERT INTO "evidence_links" ("id", "project_id", "evidence_id", "finding_id", "created_by")
         VALUES ($1, $2, $3, $4, $5)`,
        [crypto.randomUUID(), fx.projectA, fx.readyAProjectWide, findingId, fx.ownerId],
      );
      await new Promise((r) => setTimeout(r, 150));
      await other.query('COMMIT');
      await expectPgError(pendingInsert, '23514');
    } finally {
      await pgClient.query('ROLLBACK').catch(() => undefined);
      await other.end();
    }
    expect(await counts()).toEqual({ findings: 1, links: 2, events: 1 });
  });

  it('resolves simultaneous and sequential submissionId retries with reordered selections, session edits and later links without new writes, while allowing intentional identical findings under distinct submissionIds', async () => {
    const before = await storageAndQuota();
    const submissionId = crypto.randomUUID();

    const simultaneous = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        createFinding({
          submissionId: idx % 2 === 0 ? submissionId : submissionId.toUpperCase(),
          title: idx % 3 === 0 ? `  ${VALID_FINDING.title}  ` : VALID_FINDING.title,
          evidenceIds: idx % 2 === 0 ? [fx.readyA1, fx.readyA2] : [fx.readyA2, fx.readyA1],
        }),
      ),
    );
    expect(simultaneous.every((res) => res.status === 201)).toBe(true);
    const returnedIds = new Set(simultaneous.map((res) => res.body.id as string));
    expect(returnedIds.size).toBe(1);
    const findingId = [...returnedIds][0]!;
    expect(findingId).not.toBe(submissionId);
    expect(await counts()).toEqual({ findings: 1, links: 2, events: 1 });

    const initialMeta = await pgClient.query<{
      submission_id: string;
      submission_fingerprint: string;
    }>(
      `SELECT "submission_id", "submission_fingerprint" FROM "findings" WHERE "id" = $1`,
      [findingId],
    );
    expect(initialMeta.rows[0]!.submission_id).toBe(submissionId);
    expect(initialMeta.rows[0]!.submission_fingerprint).toMatch(/^[0-9a-f]{64}$/);

    // Mutate the origin session and add a later evidence link; an identical creation replay must still succeed without writing.
    await pgClient.query(
      `UPDATE "test_sessions"
       SET "environment" = 'production', "browser" = 'Safari 18', "build_version" = '2026.12.99'
       WHERE "id" = $1`,
      [fx.sessionA1],
    );
    const extraLinkRes = await mutate(
      request(server()).post(`/api/v1/projects/${fx.projectA}/findings/${findingId}/evidence-links`),
    ).send({ evidenceIds: [fx.readyAProjectWide] });
    expect(extraLinkRes.status).toBe(200);
    expect(await counts()).toEqual({ findings: 1, links: 3, events: 1 });

    const replayAfterChanges = await createFinding({
      submissionId,
      evidenceIds: [fx.readyA2, fx.readyA1],
    });
    expect(replayAfterChanges.status).toBe(201);
    expect(replayAfterChanges.body.id).toBe(findingId);
    expect(replayAfterChanges.body.originContext).toEqual({
      environment: 'staging',
      device: null,
      os: null,
      browser: 'Firefox 133',
      buildVersion: '2026.12.1',
    });
    expect(replayAfterChanges.body.events).toHaveLength(1);
    expect(replayAfterChanges.body.evidenceCount).toBe(3);
    expect(await counts()).toEqual({ findings: 1, links: 3, events: 1 });

    const afterReplayMeta = await pgClient.query<{ submission_fingerprint: string }>(
      `SELECT "submission_fingerprint" FROM "findings" WHERE "id" = $1`,
      [findingId],
    );
    expect(afterReplayMeta.rows[0]!.submission_fingerprint).toBe(
      initialMeta.rows[0]!.submission_fingerprint,
    );

    // Two intentional identical findings under different submissionIds must never deduplicate by content alone.
    const intentionalOne = await createFinding({
      submissionId: crypto.randomUUID(),
      evidenceIds: [fx.readyA1, fx.readyA2],
    });
    const intentionalTwo = await createFinding({
      submissionId: crypto.randomUUID(),
      evidenceIds: [fx.readyA1, fx.readyA2],
    });
    expect(intentionalOne.status).toBe(201);
    expect(intentionalTwo.status).toBe(201);
    expect(intentionalOne.body.id).not.toBe(findingId);
    expect(intentionalTwo.body.id).not.toBe(findingId);
    expect(intentionalTwo.body.id).not.toBe(intentionalOne.body.id);
    expect(await counts()).toEqual({ findings: 3, links: 7, events: 3 });
    expect(await storageAndQuota()).toEqual(before);
  });

  it('rejects conflicting payloads, cross-project submissionId reuse, unauthenticated/CSRF-invalid replays and archived projects with distinct 409 codes and zero writes', async () => {
    const before = await storageAndQuota();
    const submissionId = crypto.randomUUID();
    const created = await createFinding({
      submissionId,
      evidenceIds: [fx.readyA1, fx.readyA2],
    });
    expect(created.status).toBe(201);
    const findingId = created.body.id as string;
    expect(await counts()).toEqual({ findings: 1, links: 2, events: 1 });

    const conflictingVariations: Array<Record<string, unknown>> = [
      { title: 'Changed title on retry' },
      { description: 'Changed description on retry' },
      { severity: 'Low' },
      { steps: 'Changed steps on retry' },
      { expectedResult: 'Changed expected result on retry' },
      { actualResult: 'Changed actual result on retry' },
      { originSessionId: fx.sessionA2 },
      { evidenceIds: [fx.readyA1] },
      { evidenceIds: [fx.readyA1, fx.readyAProjectWide] },
    ];
    for (const variation of conflictingVariations) {
      const conflictRes = await createFinding({
        submissionId,
        evidenceIds: [fx.readyA1, fx.readyA2],
        ...variation,
      });
      expect(conflictRes.status).toBe(409);
      expect(conflictRes.body).toEqual({
        code: 'FINDING_SUBMISSION_CONFLICT',
        message:
          'This finding submission ID was already used with different finding details or in another project.',
      });
      expect(JSON.stringify(conflictRes.body)).not.toContain(findingId);
    }

    // Cross-project reuse must never return projectA's finding or data.
    const crossProjectConflict = await createFinding(
      {
        submissionId,
        originSessionId: fx.sessionB1,
        evidenceIds: [fx.readyB],
      },
      fx.projectB,
    );
    expect(crossProjectConflict.status).toBe(409);
    expect(crossProjectConflict.body).toEqual({
      code: 'FINDING_SUBMISSION_CONFLICT',
      message:
        'This finding submission ID was already used with different finding details or in another project.',
    });
    expect(JSON.stringify(crossProjectConflict.body)).not.toContain(findingId);
    expect(JSON.stringify(crossProjectConflict.body)).not.toContain('Checkout QA');

    // Nonexistent project route still returns 404 without leaking submissionId existence.
    const missingProjectReplay = await createFinding({ submissionId }, crypto.randomUUID());
    expect(missingProjectReplay.status).toBe(404);

    // Authentication, Origin and CSRF are still enforced on every replay attempt.
    const replayUrl = `/api/v1/projects/${fx.projectA}/findings`;
    const replayPayload = {
      submissionId,
      originSessionId: fx.sessionA1,
      ...VALID_FINDING,
      evidenceIds: [fx.readyA1, fx.readyA2],
    };
    const cookie = cookieHeader(fx.jar);
    const guardRejections = await Promise.all([
      request(server()).post(replayUrl).send(replayPayload),
      request(server()).post(replayUrl).set('Origin', APP_ORIGIN).set('Cookie', cookie).send(replayPayload),
      request(server())
        .post(replayUrl)
        .set('Origin', 'https://evil.synthetic.invalid')
        .set('Cookie', cookie)
        .set('X-CSRF-Token', fx.csrfToken)
        .send(replayPayload),
    ]);
    expect(guardRejections.map((r) => r.status)).toEqual([401, 403, 403]);
    expect(await counts()).toEqual({ findings: 1, links: 2, events: 1 });

    // Simultaneous conflicting requests on a fresh submissionId: exactly one 201 winner and one 409 FINDING_SUBMISSION_CONFLICT.
    const racedSubmissionId = crypto.randomUUID();
    const raced = await Promise.all([
      createFinding({ submissionId: racedSubmissionId, title: 'Concurrent candidate alpha' }),
      createFinding({ submissionId: racedSubmissionId, title: 'Concurrent candidate beta' }),
    ]);
    expect(raced.map((r) => r.status).sort()).toEqual([201, 409]);
    const racedLoser = raced.find((r) => r.status === 409)!;
    expect(racedLoser.body.code).toBe('FINDING_SUBMISSION_CONFLICT');
    expect(await counts()).toEqual({ findings: 2, links: 3, events: 2 });

    // Archived project returns code CONFLICT (distinct from FINDING_SUBMISSION_CONFLICT).
    await pgClient.query(`UPDATE "projects" SET "status" = 'Archived' WHERE "id" = $1`, [fx.projectB]);
    const archivedRes = await createFinding(
      {
        submissionId: crypto.randomUUID(),
        originSessionId: fx.sessionB1,
        evidenceIds: [fx.readyB],
      },
      fx.projectB,
    );
    expect(archivedRes.status).toBe(409);
    expect(archivedRes.body).toEqual({
      code: 'CONFLICT',
      message: 'Request conflicts with current resource state.',
    });
    expect(await counts()).toEqual({ findings: 2, links: 3, events: 2 });
    expect(await storageAndQuota()).toEqual(before);
  });

  it('preserves legacy pre-migration NULL submission rows while enforcing PostgreSQL uniqueness, paired SHA-256 checks and immutability on submission columns', async () => {
    const legacyIdOne = crypto.randomUUID();
    const legacyIdTwo = crypto.randomUUID();
    for (const [legacyId, title] of [
      [legacyIdOne, 'Legacy finding one'],
      [legacyIdTwo, 'Legacy finding two'],
    ] as const) {
      await pgClient.query(
        `INSERT INTO "findings" ("id", "project_id", "origin_session_id", "title", "description", "severity",
           "steps", "expected_result", "actual_result", "created_by")
         VALUES ($1, $2, $3, $4, 'Legacy desc', 'Medium', 'Legacy steps', 'Legacy exp', 'Legacy act', $5)`,
        [legacyId, fx.projectA, fx.sessionA1, title, fx.ownerId],
      );
      await pgClient.query(
        `INSERT INTO "finding_events" ("id", "finding_id", "actor_id", "event_type")
         VALUES ($1, $2, $3, 'Created')`,
        [crypto.randomUUID(), legacyId, fx.ownerId],
      );
    }

    const legacyDetail = await read(`/api/v1/projects/${fx.projectA}/findings/${legacyIdOne}`);
    expect(legacyDetail.status).toBe(200);
    expect(legacyDetail.body.title).toBe('Legacy finding one');

    const submissionId = crypto.randomUUID();
    const created = await createFinding({ submissionId });
    expect(created.status).toBe(201);

    const listRes = await read(`/api/v1/projects/${fx.projectA}/findings`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.items).toHaveLength(3);

    // Direct PostgreSQL uniqueness on (created_by, submission_id).
    await expectPgError(
      pgClient.query(
        `INSERT INTO "findings" ("id", "project_id", "origin_session_id", "submission_id", "submission_fingerprint",
           "title", "description", "severity", "steps", "expected_result", "actual_result", "created_by")
         VALUES ($1, $2, $3, $4, $5, 'Dup', 'D', 'Low', 'S', 'E', 'A', $6)`,
        [crypto.randomUUID(), fx.projectA, fx.sessionA1, submissionId, 'a'.repeat(64), fx.ownerId],
      ),
      '23505',
      'findings_created_by_submission_id_key',
    );

    // Paired check and SHA-256 hex check.
    await expectPgError(
      pgClient.query(
        `INSERT INTO "findings" ("id", "project_id", "origin_session_id", "submission_id", "submission_fingerprint",
           "title", "description", "severity", "steps", "expected_result", "actual_result", "created_by")
         VALUES ($1, $2, $3, $4, NULL, 'Unpaired', 'D', 'Low', 'S', 'E', 'A', $5)`,
        [crypto.randomUUID(), fx.projectA, fx.sessionA1, crypto.randomUUID(), fx.ownerId],
      ),
      '23514',
      'findings_submission_metadata_paired_check',
    );
    await expectPgError(
      pgClient.query(
        `INSERT INTO "findings" ("id", "project_id", "origin_session_id", "submission_id", "submission_fingerprint",
           "title", "description", "severity", "steps", "expected_result", "actual_result", "created_by")
         VALUES ($1, $2, $3, $4, 'not-a-sha256', 'BadHash', 'D', 'Low', 'S', 'E', 'A', $5)`,
        [crypto.randomUUID(), fx.projectA, fx.sessionA1, crypto.randomUUID(), fx.ownerId],
      ),
      '23514',
      'findings_submission_fingerprint_sha256_check',
    );

    // Immutability trigger blocks updates to submission_id and submission_fingerprint.
    await expectPgError(
      pgClient.query(`UPDATE "findings" SET "submission_id" = $1 WHERE "id" = $2`, [
        crypto.randomUUID(),
        created.body.id,
      ]),
      '23514',
    );
    await expectPgError(
      pgClient.query(`UPDATE "findings" SET "submission_fingerprint" = $1 WHERE "id" = $2`, [
        'b'.repeat(64),
        created.body.id,
      ]),
      '23514',
    );
    await expectPgError(
      pgClient.query(
        `UPDATE "findings" SET "submission_id" = $1, "submission_fingerprint" = $2 WHERE "id" = $3`,
        [crypto.randomUUID(), 'c'.repeat(64), legacyIdOne],
      ),
      '23514',
    );
  });
});
