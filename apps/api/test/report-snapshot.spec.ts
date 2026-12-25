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
import type { FakeEvidenceStorageAdapter } from '../src/evidence/fake-evidence-storage.adapter';
import { ReportBuilderService } from '../src/reports/report-builder.service';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const PROVISION_SCRIPT = path.join(REPO_ROOT, 'scripts', 'provision-owner.ts');
const APP_ORIGIN = 'http://127.0.0.1:8080';
const OWNER_A_LOGIN = 'owner.p107.report.a@synthetic.invalid';
const OWNER_PASSWORD = 'SyntheticP107Report!2026#Pass';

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

function runProvision(databaseUrl: string, login: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [PROVISION_SCRIPT, 'provision', '--login', login, '--password-stdin'],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, DATABASE_URL: databaseUrl },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`provision exited ${code}: ${stderr.trim()}`)),
    );
    child.stdin.end(`${OWNER_PASSWORD}\n`);
  });
}

interface AuthSession {
  readonly ownerId: string;
  readonly jar: Map<string, string>;
  readonly csrfToken: string;
}

describe('report-snapshot integration (P1-07 AC06/AC07)', () => {
  let databaseUrl: string;
  let tmpRoot: string;
  let fakeDir: string;
  let app: NestExpressApplication;
  let pgClient: pg.Client;
  let storage: FakeEvidenceStorageAdapter;
  let reportBuilder: ReportBuilderService;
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

  async function signIn(login: string): Promise<AuthSession> {
    const jar = new Map<string, string>();
    const csrfRes = await request(server()).get('/api/v1/auth/csrf');
    expect(csrfRes.status).toBe(200);
    applySetCookies(jar, csrfRes.headers['set-cookie']);
    const res = await request(server())
      .post('/api/v1/auth/login')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', csrfRes.body.csrfToken as string)
      .send({ loginIdentifier: login, password: OWNER_PASSWORD });
    expect(res.status).toBe(200);
    applySetCookies(jar, res.headers['set-cookie']);
    return {
      ownerId: res.body.owner.id as string,
      jar,
      csrfToken: res.body.csrfToken as string,
    };
  }

  async function createProject(
    session: AuthSession,
    name: string,
    opts?: {
      description?: string;
      testingContext?: string;
      instructions?: string;
      sessionCount?: number;
    },
  ): Promise<{ clientId: string; projectId: string; sessions: string[] }> {
    const client = await mutate(session, request(server()).post('/api/v1/clients')).send({
      name: `${name} Client`,
      notes: `${name} notes`,
    });
    expect(client.status).toBe(201);
    const clientId = client.body.id as string;

    const project = await mutate(
      session,
      request(server()).post(`/api/v1/clients/${clientId}/projects`),
    ).send({
      name: `${name} Project`,
      description: opts?.description ?? `${name} description`,
      testingContext: opts?.testingContext ?? `${name} staging context`,
      instructions: opts?.instructions ?? `${name} test instructions`,
    });
    expect(project.status).toBe(201);
    const projectId = project.body.id as string;

    const sessions: string[] = [];
    const total = opts?.sessionCount ?? 2;
    for (let i = 1; i <= total; i += 1) {
      const s = await mutate(
        session,
        request(server()).post(`/api/v1/projects/${projectId}/sessions`),
      ).send({
        purpose: `${name} Session ${i}`,
        startedAt: `2026-12-0${i}T09:00:00Z`,
        environment: `Staging ${i}`,
        device: 'Desktop',
        os: 'Linux',
        browser: 'Chromium 135',
        buildVersion: `1.0.${i}`,
      });
      expect(s.status).toBe(201);
      sessions.push(s.body.id as string);
    }
    return { clientId, projectId, sessions };
  }

  async function uploadScreenshot(
    session: AuthSession,
    projectId: string,
    title: string,
    opts?: {
      sessionId?: string;
      sourceUrl?: string;
      confirmedSanitizedUrl?: string;
      description?: string;
    },
  ): Promise<string> {
    const req = mutate(session, request(server()).post('/api/v1/evidence'))
      .field('projectId', projectId)
      .field('title', title);
    if (opts?.sessionId) req.field('sessionId', opts.sessionId);
    if (opts?.sourceUrl) {
      req.field('sourceUrl', opts.sourceUrl);
      req.field('urlMode', 'full_path');
      req.field('confirmedSanitizedUrl', opts.confirmedSanitizedUrl ?? opts.sourceUrl);
    }
    if (opts?.description) req.field('description', opts.description);
    const res = await req.attach('file', pngBytes, {
      filename: 'screenshot.png',
      contentType: 'image/png',
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }

  async function createFinding(
    session: AuthSession,
    projectId: string,
    sessionId: string,
    overrides: Partial<{
      title: string;
      description: string;
      severity: 'Critical' | 'High' | 'Medium' | 'Low';
      steps: string;
      expectedResult: string;
      actualResult: string;
      evidenceIds: string[];
    }> = {},
  ): Promise<string> {
    const res = await mutate(
      session,
      request(server()).post(`/api/v1/projects/${projectId}/findings`),
    ).send({
      submissionId: crypto.randomUUID(),
      originSessionId: sessionId,
      title: overrides.title ?? 'Synthetic defect',
      description: overrides.description ?? 'Synthetic defect description',
      severity: overrides.severity ?? 'High',
      steps: overrides.steps ?? '1. Open page\n2. Click action',
      expectedResult: overrides.expectedResult ?? 'Expected outcome',
      actualResult: overrides.actualResult ?? 'Actual defect',
      ...(overrides.evidenceIds ? { evidenceIds: overrides.evidenceIds } : {}),
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }

  beforeAll(async () => {
    databaseUrl = process.env.DATABASE_URL ?? '';
    expect(databaseUrl).toMatch(/^postgres(ql)?:\/\//);
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qaeh-p107-report-'));
    fakeDir = path.join(tmpRoot, 'fake-storage');
    const tempDir = path.join(tmpRoot, 'temp-uploads');

    pngBytes = await sharp({
      create: { width: 32, height: 24, channels: 4, background: { r: 28, g: 112, b: 196, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const env = validateApiEnv({
      NODE_ENV: 'test',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      TRUST_PROXY: 'false',
      APP_ORIGIN,
      APP_VERSION: '1.0.7-test',
      APP_ENVIRONMENT: 'integration-test',
      EVIDENCE_STORAGE_PROVIDER: 'fake',
      EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
      EVIDENCE_TEMP_DIR: tempDir,
      AUTH_LOGIN_IP_LIMIT: '1000',
      AUTH_LOGIN_ACCOUNT_LIMIT: '1000',
    });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.register(env)],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
    configureApp(app, env, { mountSwaggerUi: false });
    await app.init();

    storage = app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    reportBuilder = app.get(ReportBuilderService);

    pgClient = new pg.Client({ connectionString: databaseUrl });
    await pgClient.connect();
  });

  afterAll(async () => {
    reportBuilder?.setSnapshotTestHooksForTest(null);
    await pgClient?.end();
    await app?.close();
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    reportBuilder.setSnapshotTestHooksForTest(null);
    storage.resetStatsForTest();
    await fs.rm(fakeDir, { recursive: true, force: true });
    await fs.mkdir(fakeDir, { recursive: true });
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
    await runProvision(databaseUrl, OWNER_A_LOGIN);
    ownerA = await signIn(OWNER_A_LOGIN);
  });

  it('assembles all report metadata from one REPEATABLE READ snapshot despite concurrent mutations', async () => {
    const { clientId, projectId, sessions } = await createProject(ownerA, 'Snapshot Alpha', {
      description: 'Original project description',
      testingContext: 'Original context',
      instructions: 'Original instructions',
      sessionCount: 1,
    });
    const session1 = sessions[0]!;

    const shotKeep = await uploadScreenshot(ownerA, projectId, 'Shot before snapshot', {
      sessionId: session1,
      sourceUrl: 'https://staging.example.invalid/checkout?token=secret#frag',
      confirmedSanitizedUrl: 'https://staging.example.invalid/checkout',
    });
    const finding1 = await createFinding(ownerA, projectId, session1, {
      title: 'Original Finding Title',
      severity: 'High',
      evidenceIds: [shotKeep],
    });

    let hookRan = false;
    let concurrentFindingId = '';
    let concurrentShotId = '';

    reportBuilder.setSnapshotTestHooksForTest({
      onAfterProjectRead: async () => {
        hookRan = true;
        // Concurrent mutations committed on separate connections while the report transaction is open:
        // 1. Update project metadata directly in PostgreSQL
        await pgClient.query(
          `UPDATE "projects" SET "description" = 'Mutated AFTER snapshot began', "updated_at" = CURRENT_TIMESTAMP
           WHERE "id" = $1::uuid`,
          [projectId],
        );

        // 2. Edit existing finding title and severity directly in PostgreSQL
        await pgClient.query(
          `UPDATE "findings"
           SET "title" = 'Mutated Finding Title',
               "severity" = 'Critical'::"finding_severity",
               "updated_at" = CURRENT_TIMESTAMP
           WHERE "id" = $1::uuid`,
          [finding1],
        );

        // 3. Add a second screenshot and a brand-new finding + link via HTTP
        concurrentShotId = await uploadScreenshot(ownerA, projectId, 'Shot added mid-report', {
          sessionId: session1,
        });
        concurrentFindingId = await createFinding(ownerA, projectId, session1, {
          title: 'Concurrent Finding Added Mid-Snapshot',
          severity: 'Low',
          evidenceIds: [concurrentShotId],
        });

        // 4. Delete shotKeep while the snapshot transaction is still open
        const delRes = await mutate(
          ownerA,
          request(server()).post(`/api/v1/evidence/${shotKeep}/delete`),
        ).send({
          projectId,
          expectedFindingCount: 1,
          expectedObservationCount: 0,
          expectedRetestCount: 0,
        });
        expect(delRes.status).toBe(200);
        expect(delRes.body.state).toBe('Deleted');
      },
    });

    const snapshotRes = await read(
      ownerA,
      `/api/v1/clients/${clientId}/projects/${projectId}/report`,
    );
    expect(hookRan).toBe(true);
    expect(snapshotRes.status).toBe(200);
    expect(snapshotRes.headers['cache-control']).toContain('no-store');

    // Report must reflect the consistent pre-mutation snapshot (zero torn reads)
    expect(snapshotRes.body.project.description).toBe('Original project description');
    expect(snapshotRes.body.summary.totalFindings).toBe(1);
    expect(snapshotRes.body.summary.linkedEvidenceLinkCount).toBe(1);
    expect(snapshotRes.body.summary.countsBySeverity).toEqual({
      Critical: 0,
      High: 1,
      Medium: 0,
      Low: 0,
    });
    expect(snapshotRes.body.summary.countsByStatus).toEqual({
      Open: 1,
      'Awaiting Retest': 0,
      'Verified Fixed': 0,
      Rejected: 0,
    });
    expect(snapshotRes.body.findings).toHaveLength(1);
    expect(snapshotRes.body.findings[0].id).toBe(finding1);
    expect(snapshotRes.body.findings[0].title).toBe('Original Finding Title');
    expect(snapshotRes.body.findings[0].severity).toBe('High');
    expect(snapshotRes.body.findings[0].status).toBe('Open');
    // Note: shotKeep was still Ready in the DB snapshot, while the post-snapshot storage probe
    // observes that storage deleted it -> availability accurately reports 'unavailable' rather than
    // claiming an unloaded image is embedded!
    expect(snapshotRes.body.findings[0].evidenceLinks).toHaveLength(1);
    expect(snapshotRes.body.findings[0].evidenceLinks[0].evidence.state).toBe('Ready');
    expect(snapshotRes.body.findings[0].evidenceLinks[0].evidence.availability).toBe('unavailable');
    expect(snapshotRes.body.findings[0].evidenceLinks[0].evidence.sanitizedUrl).toBe(
      'https://staging.example.invalid/checkout',
    );
    expect(snapshotRes.body.findings[0].evidenceLinks[0].evidence.contentPath).toBeNull();
    // Provider storage internals must never leak in the response JSON
    const serialized = JSON.stringify(snapshotRes.body);
    expect(serialized).not.toContain(fakeDir);
    expect(serialized).not.toContain('r2.cloudflarestorage');

    // Clear hook: a subsequent request sees the new committed snapshot cleanly
    reportBuilder.setSnapshotTestHooksForTest(null);
    const nextRes = await read(ownerA, `/api/v1/clients/${clientId}/projects/${projectId}/report`);
    expect(nextRes.status).toBe(200);
    expect(nextRes.body.project.description).toBe('Mutated AFTER snapshot began');
    expect(nextRes.body.summary.totalFindings).toBe(2);
    expect(nextRes.body.summary.countsBySeverity).toEqual({
      Critical: 1,
      High: 0,
      Medium: 0,
      Low: 1,
    });
    expect(nextRes.body.summary.countsByStatus).toEqual({
      Open: 2,
      'Awaiting Retest': 0,
      'Verified Fixed': 0,
      Rejected: 0,
    });
    const postFinding1 = nextRes.body.findings.find(
      (f: { id: string }) => f.id === finding1,
    );
    const postFinding2 = nextRes.body.findings.find(
      (f: { id: string }) => f.id === concurrentFindingId,
    );
    expect(postFinding1.evidenceLinks[0].evidence.state).toBe('Deleted');
    expect(postFinding1.evidenceLinks[0].evidence.availability).toBe('deleted');
    expect(postFinding1.evidenceLinks[0].evidence.caption).toBeNull();
    expect(postFinding1.evidenceLinks[0].evidence.contentPath).toBeNull();
    expect(postFinding2.evidenceLinks[0].evidence.id).toBe(concurrentShotId);
    expect(postFinding2.evidenceLinks[0].evidence.availability).toBe('ready');
    expect(postFinding2.evidenceLinks[0].evidence.contentPath).toBe(
      `/api/v1/evidence/${concurrentShotId}/content`,
    );
  });

  it('includes all findings across pagination boundaries (>50) and statuses, excludes unlinked uploads, and counts multi-link findings once', async () => {
    const { clientId, projectId, sessions } = await createProject(ownerA, 'Pagination Beta', {
      sessionCount: 3,
    });

    // Two linked screenshots + one unlinked screenshot (must be excluded)
    const linkedShot1 = await uploadScreenshot(ownerA, projectId, 'Linked Shot 1', {
      sessionId: sessions[0],
    });
    const linkedShot2 = await uploadScreenshot(ownerA, projectId, 'Linked Shot 2', {
      sessionId: sessions[1],
    });
    const unlinkedShot = await uploadScreenshot(ownerA, projectId, 'Unlinked Orphan Upload', {
      sessionId: sessions[2],
    });

    // Insert 65 findings (> 50 list-page default) across all 3 sessions and all 4 severities
    const severities: Array<'Critical' | 'High' | 'Medium' | 'Low'> = [
      'Critical',
      'High',
      'Medium',
      'Low',
    ];

    const ownerId = ownerA.ownerId;

    const firstFindingId = await createFinding(ownerA, projectId, sessions[0]!, {
      title: 'Multi-link Finding #1',
      severity: 'Critical',
      evidenceIds: [linkedShot1, linkedShot2],
    });

    const expectedSeverity = { Critical: 1, High: 0, Medium: 0, Low: 0 };
    const expectedStatus = { Open: 65, 'Awaiting Retest': 0, 'Verified Fixed': 0, Rejected: 0 };

    for (let i = 1; i < 65; i += 1) {
      const sev = severities[i % severities.length]!;
      const sessionId = sessions[i % sessions.length]!;
      expectedSeverity[sev] += 1;
      const fid = crypto.randomUUID();
      await pgClient.query(
        `INSERT INTO "findings" (
          "id", "project_id", "origin_session_id", "created_by",
          "title", "description", "severity", "status",
          "steps", "expected_result", "actual_result",
          "origin_environment", "origin_device", "origin_os", "origin_browser", "origin_build_version"
        ) VALUES ($1,$2,$3,$4,$5,$6,$7::"finding_severity",'Open'::"finding_status",$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          fid,
          projectId,
          sessionId,
          ownerId,
          `Finding #${i + 1}`,
          `Description ${i + 1}`,
          sev,
          'Step 1',
          'Expected',
          'Actual',
          'Staging',
          'Desktop',
          'Linux',
          'Chromium',
          '1.0.0',
        ],
      );
      if (i % 10 === 0) {
        await pgClient.query(
          `INSERT INTO "evidence_links" ("id", "project_id", "finding_id", "evidence_id", "created_by")
           VALUES ($1, $2, $3, $4, $5)`,
          [crypto.randomUUID(), projectId, fid, linkedShot1, ownerId],
        );
      }
    }

    const res = await read(ownerA, `/api/v1/clients/${clientId}/projects/${projectId}/report`);
    expect(res.status).toBe(200);
    expect(res.body.sessions).toHaveLength(3);
    expect(res.body.findings).toHaveLength(65);
    expect(res.body.summary.totalFindings).toBe(65);
    expect(res.body.summary.countsBySeverity).toEqual(expectedSeverity);
    expect(res.body.summary.countsByStatus).toEqual(expectedStatus);
    // Multi-link finding counts once in totalFindings/countsBySeverity/countsByStatus, while its 2 links are both present
    const multiLinkFinding = res.body.findings.find(
      (f: { id: string }) => f.id === firstFindingId,
    );
    expect(multiLinkFinding.evidenceLinks).toHaveLength(2);
    // 2 links on firstFindingId + 6 links on i = 10, 20, 30, 40, 50, 60 = 8 total links
    expect(res.body.summary.linkedEvidenceLinkCount).toBe(8);
    // Unlinked upload must never appear in the project report
    expect(JSON.stringify(res.body)).not.toContain(unlinkedShot);
    expect(JSON.stringify(res.body)).not.toContain('Unlinked Orphan Upload');
  });

  it('enforces cross-project isolation, parent-ID validation, owner isolation, and anonymous 401 denial', async () => {
    const projectA = await createProject(ownerA, 'Isolated Alpha', { sessionCount: 1 });
    const projectB = await createProject(ownerA, 'Isolated Beta', { sessionCount: 1 });

    const shotA = await uploadScreenshot(ownerA, projectA.projectId, 'Alpha Secret Shot', {
      sessionId: projectA.sessions[0],
    });
    const shotB = await uploadScreenshot(ownerA, projectB.projectId, 'Beta Secret Shot', {
      sessionId: projectB.sessions[0],
    });
    await createFinding(ownerA, projectA.projectId, projectA.sessions[0]!, {
      title: 'Alpha Only Finding',
      evidenceIds: [shotA],
    });
    await createFinding(ownerA, projectB.projectId, projectB.sessions[0]!, {
      title: 'Beta Only Finding',
      evidenceIds: [shotB],
    });

    // 1. Anonymous request returns 401 with no-store and zero protected content
    const anonRes = await request(server()).get(
      `/api/v1/clients/${projectA.clientId}/projects/${projectA.projectId}/report`,
    );
    expect(anonRes.status).toBe(401);
    expect(anonRes.headers['cache-control']).toContain('no-store');
    expect(JSON.stringify(anonRes.body)).not.toContain('Alpha Only Finding');

    // 2. Project A report contains only Project A entities (zero Project B leakage)
    const resA = await read(
      ownerA,
      `/api/v1/clients/${projectA.clientId}/projects/${projectA.projectId}/report`,
    );
    expect(resA.status).toBe(200);
    expect(JSON.stringify(resA.body)).toContain('Alpha Only Finding');
    expect(JSON.stringify(resA.body)).toContain('Alpha Secret Shot');
    expect(JSON.stringify(resA.body)).not.toContain('Beta Only Finding');
    expect(JSON.stringify(resA.body)).not.toContain('Beta Secret Shot');

    // 3. Mismatched clientId/projectId pair returns 404 without leaking Project B
    const mismatchRes = await read(
      ownerA,
      `/api/v1/clients/${projectA.clientId}/projects/${projectB.projectId}/report`,
    );
    expect(mismatchRes.status).toBe(404);
    expect(JSON.stringify(mismatchRes.body)).not.toContain('Beta Only Finding');

    // 4. Malformed UUID fails runtime validation with 400
    const invalidRes = await read(
      ownerA,
      `/api/v1/clients/not-a-uuid/projects/${projectA.projectId}/report`,
    );
    expect(invalidRes.status).toBe(400);

    // 5. Distinct actor ownerId receives NotFoundException (enforced even under single-owner DB)
    await expect(
      reportBuilder.buildProjectReport(
        {
          ownerId: crypto.randomUUID(),
          sessionId: crypto.randomUUID(),
          loginIdentifier: 'other.owner@synthetic.invalid',
          timezone: 'UTC',
        },
        projectA.clientId,
        projectA.projectId,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    // 6. Logged-out / revoked session immediately receives 401 without data
    const logoutRes = await mutate(ownerA, request(server()).post('/api/v1/auth/logout')).send({});
    expect([200, 204]).toContain(logoutRes.status);
    const afterLogout = await read(
      ownerA,
      `/api/v1/clients/${projectA.clientId}/projects/${projectA.projectId}/report`,
    );
    expect(afterLogout.status).toBe(401);
    expect(JSON.stringify(afterLogout.body)).not.toContain('Alpha Only Finding');
  });

  it('returns supplied APP_VERSION through the HTTP report endpoint and explicit unknown when APP_VERSION is absent', async () => {
    const project = await createProject(ownerA, 'Build Metadata Project', { sessionCount: 1 });

    const suppliedRes = await read(
      ownerA,
      `/api/v1/clients/${project.clientId}/projects/${project.projectId}/report`,
    );
    expect(suppliedRes.status).toBe(200);
    expect(suppliedRes.body.environment).toEqual({
      applicationName: 'QA Evidence Hub',
      applicationVersion: '1.0.7-test',
      nodeEnv: 'test',
    });

    // Spin up a second Nest app without APP_VERSION while npm_package_version is 0.1.0 to prove
    // real HTTP output reports explicit "unknown" instead of "0.1.0".
    const prevNpmVersion = process.env.npm_package_version;
    process.env.npm_package_version = '0.1.0';
    let unversionedApp: NestExpressApplication | null = null;
    try {
      const envWithoutVersion = validateApiEnv({
        NODE_ENV: 'test',
        PORT: '0',
        DATABASE_URL: databaseUrl,
        TRUST_PROXY: 'false',
        APP_ORIGIN,
        EVIDENCE_STORAGE_PROVIDER: 'fake',
        EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
        EVIDENCE_TEMP_DIR: path.join(tmpRoot, 'temp-uploads-unversioned'),
        AUTH_LOGIN_IP_LIMIT: '1000',
        AUTH_LOGIN_ACCOUNT_LIMIT: '1000',
      });
      const mod = await Test.createTestingModule({
        imports: [AppModule.register(envWithoutVersion)],
      }).compile();
      unversionedApp = mod.createNestApplication<NestExpressApplication>({ logger: false });
      configureApp(unversionedApp, envWithoutVersion, { mountSwaggerUi: false });
      await unversionedApp.init();

      const missingRes = await request(unversionedApp.getHttpServer())
        .get(`/api/v1/clients/${project.clientId}/projects/${project.projectId}/report`)
        .set('Cookie', cookieHeader(ownerA.jar));
      expect(missingRes.status).toBe(200);
      expect(missingRes.body.environment).toEqual({
        applicationName: 'QA Evidence Hub',
        applicationVersion: 'unknown',
        nodeEnv: 'test',
      });
    } finally {
      await unversionedApp?.close();
      if (prevNpmVersion === undefined) {
        delete process.env.npm_package_version;
      } else {
        process.env.npm_package_version = prevNpmVersion;
      }
    }
  });
});
