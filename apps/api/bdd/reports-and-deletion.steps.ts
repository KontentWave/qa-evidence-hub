import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Before, Given, Then, When } from '@cucumber/cucumber';
import pg from 'pg';
import request from 'supertest';
import type { Response } from 'supertest';
import { EVIDENCE_STORAGE_PORT } from '../src/evidence/evidence-storage.port';
import { EvidenceService } from '../src/evidence/evidence.service';
import type { FakeEvidenceStorageAdapter } from '../src/evidence/fake-evidence-storage.adapter';
import {
  DEFAULT_QUOTA_BYTES,
  type EvidenceBddRuntime,
  type EvidenceBddWorld,
  ensureEvidenceRuntime,
  ensureSyntheticFixtures,
  getEvidenceRuntime,
  provisionAndLoginForWorld,
  resetDbAndStorage,
  serializeCookieJar,
} from './evidence-upload.steps';

interface ReportDeletionBddWorld extends EvidenceBddWorld {
  reportClient?: { id: string; name: string };
  reportProject?: {
    id: string;
    name: string;
    description: string;
    testingContext: string;
    instructions: string;
  };
  reportSession?: {
    id: string;
    purpose: string;
    environment: string;
    browser: string;
    buildVersion: string;
  };
  reportEvidence?: {
    id: string;
    operationId: string | null;
    title: string;
    description: string;
    sanitizedUrl: string;
    storageKey: string;
    byteSize: number;
    sha256: string;
    bytes: Buffer;
  };
  reportFindingIds?: string[];
  reportFindingTitles?: string[];
  reportApiResponse?: Response;
  reportPageHtml?: string;
  reportPageHeaders?: {
    readonly status: number;
    readonly cacheControl: string | null;
    readonly contentTypeOptions: string | null;
    readonly setCookies: readonly string[];
  };
  deletionImpactResponse?: Response;
  deletionConfirmResponse?: Response;
  deletionRetryResponse?: Response;
  initialDeletionOperationId?: string;
  preDeleteQuota?: { usedBytes: number; reservedBytes: number };
  preCancelSnapshot?: {
    state: string;
    linkCount: number;
    storedKeys: string[];
    title: string | null;
  };
  directPageResponse?: {
    readonly status: number;
    readonly location: string | null;
    readonly cacheControl: string | null;
    readonly contentTypeOptions: string | null;
    readonly setCookies: readonly string[];
    readonly body: string;
  };
  protectedProjectMarker?: string;
}

const REPORTS_TAGS = '(@S1 and (@AC06 or @AC08)) or @P1-07';

const REPORT_FINDING_FIXTURE = {
  title: 'Checkout submit button freezes after coupon error',
  description: 'Submitting an invalid coupon leaves the checkout CTA permanently disabled.',
  severity: 'High',
  steps: 'Open checkout; enter EXPIRED10; submit coupon; attempt to place order',
  expectedResult: 'The error clears and the Place Order button remains enabled',
  actualResult: 'The Place Order button stays disabled until full page reload',
} as const;

function runtimeOrFail(): EvidenceBddRuntime {
  const runtime = getEvidenceRuntime();
  assert.ok(runtime, 'P1-07 BDD runtime is not initialised');
  return runtime;
}

function authed(world: ReportDeletionBddWorld, req: request.Test): request.Test {
  assert.ok(world.cookies && world.csrfToken);
  const runtime = runtimeOrFail();
  return req
    .set('Origin', runtime.webOrigin)
    .set('Cookie', serializeCookieJar(world.cookies))
    .set('X-CSRF-Token', world.csrfToken);
}

async function withDb<T>(databaseUrl: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function fetchSsrPage(
  world: ReportDeletionBddWorld,
  pagePath: string,
  cookieOverride?: Map<string, string>,
): Promise<{
  status: number;
  location: string | null;
  cacheControl: string | null;
  contentTypeOptions: string | null;
  setCookies: string[];
  body: string;
}> {
  const runtime = runtimeOrFail();
  const jar = cookieOverride ?? world.cookies;
  const cookieHeader = jar ? serializeCookieJar(jar) : '';
  const headers: Record<string, string> = {};
  if (cookieHeader) {
    headers.cookie = cookieHeader;
  }
  const res = await fetch(`${runtime.webOrigin}${pagePath}`, {
    redirect: 'manual',
    headers,
  });
  return {
    status: res.status,
    location: res.headers.get('location'),
    cacheControl: res.headers.get('cache-control'),
    contentTypeOptions: res.headers.get('x-content-type-options'),
    setCookies: typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [],
    body: await res.text(),
  };
}

async function seedProjectSessionAndScreenshot(
  world: ReportDeletionBddWorld,
  options: {
    clientName: string;
    projectName: string;
    sessionPurpose: string;
    evidenceTitle: string;
    cookies?: Map<string, string>;
    csrfToken?: string;
  },
): Promise<{
  clientId: string;
  projectId: string;
  sessionId: string;
  evidenceId: string;
  operationId: string | null;
  storageKey: string;
  byteSize: number;
  sha256: string;
  bytes: Buffer;
}> {
  const runtime = runtimeOrFail();
  const cookies = options.cookies ?? world.cookies!;
  const csrfToken = options.csrfToken ?? world.csrfToken!;
  const server = runtime.app.getHttpServer();
  const cookieHeader = serializeCookieJar(cookies);

  const clientRes = await request(server)
    .post('/api/v1/clients')
    .set('Origin', runtime.webOrigin)
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfToken)
    .send({ name: options.clientName, notes: 'Synthetic client for P1-07 report and deletion verification.' });
  assert.equal(clientRes.status, 201, JSON.stringify(clientRes.body));
  const clientId = clientRes.body.id as string;

  const projectDescription = 'Checkout & billing verification release candidate.';
  const testingContext = 'Staging store with synthetic test cards and Bratislava owner timezone.';
  const instructions = 'Capture screenshots before confirming defects; keep findings intact.';

  const projectRes = await request(server)
    .post(`/api/v1/clients/${clientId}/projects`)
    .set('Origin', runtime.webOrigin)
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfToken)
    .send({
      name: options.projectName,
      description: projectDescription,
      testingContext,
      instructions,
    });
  assert.equal(projectRes.status, 201, JSON.stringify(projectRes.body));
  const projectId = projectRes.body.id as string;

  const sessionRes = await request(server)
    .post(`/api/v1/projects/${projectId}/sessions`)
    .set('Origin', runtime.webOrigin)
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfToken)
    .send({
      purpose: options.sessionPurpose,
      startedAt: '2026-10-12T08:30:00.000Z',
      endedAt: '2026-10-12T09:45:00.000Z',
      environment: 'staging',
      device: 'Desktop',
      os: 'Linux',
      browser: 'Chromium 140',
      buildVersion: '2.7.0-rc1',
      notes: 'Synthetic regression session.',
    });
  assert.equal(sessionRes.status, 201, JSON.stringify(sessionRes.body));
  const sessionId = sessionRes.body.id as string;

  const fixtures = await ensureSyntheticFixtures();
  const evidenceDescription = 'Sensitive capture note: coupon box froze on staging checkout.';
  const rawUrl = 'https://staging.example.invalid/checkout/summary?token=secret-token#step-2';
  const confirmedSanitizedUrl = 'https://staging.example.invalid/checkout/summary';
  const uploadRes = await request(server)
    .post('/api/v1/evidence')
    .set('Origin', runtime.webOrigin)
    .set('Cookie', cookieHeader)
    .set('X-CSRF-Token', csrfToken)
    .field('projectId', projectId)
    .field('sessionId', sessionId)
    .field('title', options.evidenceTitle)
    .field('description', evidenceDescription)
    .field('sourceUrl', rawUrl)
    .field('urlMode', 'full_path')
    .field('confirmedSanitizedUrl', confirmedSanitizedUrl)
    .field('capturedAt', '2026-10-12T08:45:00.000Z')
    .attach('file', fixtures.validPng, {
      filename: 'sensitive-checkout-capture.png',
      contentType: 'image/png',
    });
  assert.equal(uploadRes.status, 201, JSON.stringify(uploadRes.body));
  const evidenceId = uploadRes.body.id as string;

  const dbRow = await withDb(world.databaseUrl!, (client) =>
    client.query<{ storage_key: string; operation_id: string | null }>(
      `SELECT e."storage_key", op."id" AS "operation_id"
       FROM "evidence" e
       LEFT JOIN "evidence_upload_operations" op ON op."evidence_id" = e."id"
       WHERE e."id" = $1::uuid`,
      [evidenceId],
    ),
  );
  const storageKey = dbRow.rows[0]?.storage_key;
  assert.ok(storageKey, 'Expected storage_key on Ready evidence row');

  world.reportClient = { id: clientId, name: options.clientName };
  world.reportProject = {
    id: projectId,
    name: options.projectName,
    description: projectDescription,
    testingContext,
    instructions,
  };
  world.reportSession = {
    id: sessionId,
    purpose: options.sessionPurpose,
    environment: 'staging',
    browser: 'Chromium 140',
    buildVersion: '2.7.0-rc1',
  };
  world.reportEvidence = {
    id: evidenceId,
    operationId: dbRow.rows[0]?.operation_id ?? null,
    title: options.evidenceTitle,
    description: evidenceDescription,
    sanitizedUrl: 'https://staging.example.invalid/checkout/summary',
    storageKey,
    byteSize: uploadRes.body.byteSize as number,
    sha256: uploadRes.body.sha256 as string,
    bytes: fixtures.validPng,
  };

  return {
    clientId,
    projectId,
    sessionId,
    evidenceId,
    operationId: dbRow.rows[0]?.operation_id ?? null,
    storageKey,
    byteSize: uploadRes.body.byteSize as number,
    sha256: uploadRes.body.sha256 as string,
    bytes: fixtures.validPng,
  };
}

async function createFindingLinkedToEvidence(
  world: ReportDeletionBddWorld,
  params: {
    projectId: string;
    sessionId: string;
    evidenceId: string;
    title: string;
    severity?: 'Critical' | 'High' | 'Medium' | 'Low';
    cookies?: Map<string, string>;
    csrfToken?: string;
  },
): Promise<string> {
  const runtime = runtimeOrFail();
  const cookies = params.cookies ?? world.cookies!;
  const csrfToken = params.csrfToken ?? world.csrfToken!;
  const res = await request(runtime.app.getHttpServer())
    .post(`/api/v1/projects/${params.projectId}/findings`)
    .set('Origin', runtime.webOrigin)
    .set('Cookie', serializeCookieJar(cookies))
    .set('X-CSRF-Token', csrfToken)
    .send({
      submissionId: crypto.randomUUID(),
      originSessionId: params.sessionId,
      ...REPORT_FINDING_FIXTURE,
      title: params.title,
      severity: params.severity ?? REPORT_FINDING_FIXTURE.severity,
      evidenceIds: [params.evidenceId],
    });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.id as string;
}

Before({ tags: REPORTS_TAGS }, async function (this: ReportDeletionBddWorld) {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for P1-07 BDD scenarios');
  this.databaseUrl = process.env.DATABASE_URL;
  this.ownerLogin = 'owner.p107.bdd@synthetic.invalid';
  this.ownerPassword = 'SyntheticP107Bdd!2026#Valid';
  this.cookies = new Map();
  this.csrfToken = undefined;
  this.reportFindingIds = [];
  this.reportFindingTitles = [];

  const runtime = await ensureEvidenceRuntime(this.databaseUrl, DEFAULT_QUOTA_BYTES);
  await resetDbAndStorage(this.databaseUrl, runtime);
  runtime.app.get(EvidenceService).setFaultHooksForTest(null);

  this.origin = runtime.webOrigin;
  this.signInForEvidence = async () => {
    const auth = await provisionAndLoginForWorld(this, runtime);
    this.cookies = auth.jar;
    this.csrfToken = auth.csrfToken;
    this.ownerId = auth.ownerId;
  };
});

// ---------------------------------------------------------------------------
// AC06 — Printable project report
// ---------------------------------------------------------------------------

When(
  'I create a client, an active project and a test session',
  async function (this: ReportDeletionBddWorld) {
    const runtime = runtimeOrFail();
    const clientRes = await authed(this, request(runtime.app.getHttpServer()).post('/api/v1/clients')).send({
      name: 'Acme Retail QA',
      notes: 'Synthetic retail client.',
    });
    assert.equal(clientRes.status, 201, JSON.stringify(clientRes.body));

    const projectRes = await authed(
      this,
      request(runtime.app.getHttpServer()).post(`/api/v1/clients/${clientRes.body.id as string}/projects`),
    ).send({
      name: 'Checkout Release 2.7',
      description: 'End-to-end checkout QA before go-live.',
      testingContext: 'Synthetic staging store.',
      instructions: 'Verify all payment and coupon paths.',
    });
    assert.equal(projectRes.status, 201, JSON.stringify(projectRes.body));

    const sessionRes = await authed(
      this,
      request(runtime.app.getHttpServer()).post(`/api/v1/projects/${projectRes.body.id as string}/sessions`),
    ).send({
      purpose: 'Sprint 14 checkout regression',
      startedAt: '2026-10-12T08:30:00.000Z',
      endedAt: '2026-10-12T09:45:00.000Z',
      environment: 'staging',
      device: 'Desktop',
      os: 'Linux',
      browser: 'Chromium 140',
      buildVersion: '2.7.0-rc1',
    });
    assert.equal(sessionRes.status, 201, JSON.stringify(sessionRes.body));

    this.reportClient = { id: clientRes.body.id as string, name: 'Acme Retail QA' };
    this.reportProject = {
      id: projectRes.body.id as string,
      name: 'Checkout Release 2.7',
      description: 'End-to-end checkout QA before go-live.',
      testingContext: 'Synthetic staging store.',
      instructions: 'Verify all payment and coupon paths.',
    };
    this.reportSession = {
      id: sessionRes.body.id as string,
      purpose: 'Sprint 14 checkout regression',
      environment: 'staging',
      browser: 'Chromium 140',
      buildVersion: '2.7.0-rc1',
    };
  },
);

When('I upload a valid screenshot to that session', async function (this: ReportDeletionBddWorld) {
  assert.ok(this.reportProject && this.reportSession && this.databaseUrl);
  const runtime = runtimeOrFail();
  const fixtures = await ensureSyntheticFixtures();
  const res = await authed(this, request(runtime.app.getHttpServer()).post('/api/v1/evidence'))
    .field('projectId', this.reportProject.id)
    .field('sessionId', this.reportSession.id)
    .field('title', 'Disabled checkout submit button')
    .field('description', 'Captured immediately after invalid coupon alert.')
    .field('sourceUrl', 'https://staging.example.invalid/checkout/payment?session=redacted#pay')
    .field('urlMode', 'full_path')
    .field('confirmedSanitizedUrl', 'https://staging.example.invalid/checkout/payment')
    .field('capturedAt', '2026-10-12T08:40:00.000Z')
    .attach('file', fixtures.validPng, { filename: 'checkout-freeze.png', contentType: 'image/png' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.state, 'Ready');

  const dbRow = await withDb(this.databaseUrl, (client) =>
    client.query<{ storage_key: string; operation_id: string | null }>(
      `SELECT e."storage_key", op."id" AS "operation_id"
       FROM "evidence" e
       LEFT JOIN "evidence_upload_operations" op ON op."evidence_id" = e."id"
       WHERE e."id" = $1::uuid`,
      [res.body.id as string],
    ),
  );
  this.reportEvidence = {
    id: res.body.id as string,
    operationId: dbRow.rows[0]?.operation_id ?? null,
    title: 'Disabled checkout submit button',
    description: 'Captured immediately after invalid coupon alert.',
    sanitizedUrl: 'https://staging.example.invalid/checkout/payment',
    storageKey: dbRow.rows[0]!.storage_key,
    byteSize: res.body.byteSize as number,
    sha256: res.body.sha256 as string,
    bytes: fixtures.validPng,
  };
});

When(
  'I create a complete High severity finding linked to the screenshot',
  async function (this: ReportDeletionBddWorld) {
    assert.ok(this.reportProject && this.reportSession && this.reportEvidence);
    const findingId = await createFindingLinkedToEvidence(this, {
      projectId: this.reportProject.id,
      sessionId: this.reportSession.id,
      evidenceId: this.reportEvidence.id,
      title: REPORT_FINDING_FIXTURE.title,
      severity: 'High',
    });
    this.reportFindingIds = [findingId];
    this.reportFindingTitles = [REPORT_FINDING_FIXTURE.title];
  },
);

Given(
  'a project finding has a linked screenshot whose provider file is inaccessible',
  async function (this: ReportDeletionBddWorld) {
    const seeded = await seedProjectSessionAndScreenshot(this, {
      clientName: 'Unavailable Evidence Client',
      projectName: 'Unavailable Evidence Project',
      sessionPurpose: 'Storage outage check',
      evidenceTitle: 'Missing provider screenshot',
    });
    const findingId = await createFindingLinkedToEvidence(this, {
      projectId: seeded.projectId,
      sessionId: seeded.sessionId,
      evidenceId: seeded.evidenceId,
      title: 'Finding with missing provider file',
      severity: 'High',
    });
    this.reportFindingIds = [findingId];
    this.reportFindingTitles = ['Finding with missing provider file'];

    // Remove the underlying provider file while leaving the database row Ready to simulate inaccessible storage.
    const runtime = runtimeOrFail();
    const fake = runtime.app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    await fake.delete(seeded.storageKey);
    assert.equal(await fake.locate(seeded.storageKey), null);
  },
);

When("I open the project's report", async function (this: ReportDeletionBddWorld) {
  assert.ok(this.reportClient && this.reportProject && this.cookies);
  const runtime = runtimeOrFail();

  this.reportApiResponse = await request(runtime.app.getHttpServer())
    .get(`/api/v1/clients/${this.reportClient.id}/projects/${this.reportProject.id}/report`)
    .set('Cookie', serializeCookieJar(this.cookies));

  assert.equal(
    this.reportApiResponse.status,
    200,
    `Expected 200 from project report API, got ${this.reportApiResponse.status}: ${JSON.stringify(this.reportApiResponse.body)}`,
  );
  assert.equal(
    this.reportApiResponse.headers['cache-control'],
    'private, no-store, no-transform',
  );
  assert.equal(this.reportApiResponse.headers['x-content-type-options'], 'nosniff');

  const page = await fetchSsrPage(
    this,
    `/clients/${this.reportClient.id}/projects/${this.reportProject.id}/report`,
  );
  assert.equal(page.status, 200, `Expected 200 from report SSR page, got ${page.status}`);
  assert.equal(page.cacheControl, 'private, no-store, no-transform');
  assert.equal(page.contentTypeOptions, 'nosniff');
  assert.equal(page.setCookies.length, 0);

  this.reportPageHtml = page.body;
  this.reportPageHeaders = {
    status: page.status,
    cacheControl: page.cacheControl,
    contentTypeOptions: page.contentTypeOptions,
    setCookies: page.setCookies,
  };
});

Then(
  'it contains the client, project and session information',
  function (this: ReportDeletionBddWorld) {
    assert.ok(this.reportApiResponse && this.reportPageHtml && this.reportClient && this.reportProject && this.reportSession);
    const body = this.reportApiResponse.body;
    assert.equal(body.client.name, this.reportClient.name);
    assert.equal(body.project.name, this.reportProject.name);
    assert.equal(body.project.description, this.reportProject.description);
    assert.equal(body.project.testingContext, this.reportProject.testingContext);
    assert.equal(body.project.instructions, this.reportProject.instructions);
    assert.equal(body.sessions.length, 1);
    assert.equal(body.sessions[0].purpose, this.reportSession.purpose);

    assert.ok(this.reportPageHtml.includes(this.reportClient.name));
    assert.ok(this.reportPageHtml.includes(this.reportProject.name));
    assert.ok(this.reportPageHtml.includes(this.reportProject.description));
    assert.ok(this.reportPageHtml.includes(this.reportProject.testingContext));
    assert.ok(this.reportPageHtml.includes(this.reportProject.instructions));
    assert.ok(this.reportPageHtml.includes(this.reportSession.purpose));
  },
);

Then(
  "it contains the finding's steps, expected result, actual result and Open status",
  function (this: ReportDeletionBddWorld) {
    assert.ok(this.reportApiResponse && this.reportPageHtml);
    const body = this.reportApiResponse.body;
    assert.equal(body.summary.totalFindings, 1);
    assert.equal(body.summary.countsBySeverity.High, 1);
    assert.equal(body.summary.countsByStatus.Open, 1);
    assert.equal(body.findings.length, 1);
    const finding = body.findings[0];
    assert.equal(finding.severity, 'High');
    assert.equal(finding.status, 'Open');
    assert.equal(finding.steps, REPORT_FINDING_FIXTURE.steps);
    assert.equal(finding.expectedResult, REPORT_FINDING_FIXTURE.expectedResult);
    assert.equal(finding.actualResult, REPORT_FINDING_FIXTURE.actualResult);
    assert.equal(finding.originContext.browser, 'Chromium 140');
    assert.equal(finding.originContext.buildVersion, '2.7.0-rc1');

    assert.ok(this.reportPageHtml.includes(REPORT_FINDING_FIXTURE.title));
    assert.ok(this.reportPageHtml.includes(REPORT_FINDING_FIXTURE.steps));
    assert.ok(this.reportPageHtml.includes(REPORT_FINDING_FIXTURE.expectedResult));
    assert.ok(this.reportPageHtml.includes(REPORT_FINDING_FIXTURE.actualResult));
    assert.ok(this.reportPageHtml.includes('Open'));
    assert.ok(this.reportPageHtml.includes('High'));
  },
);

Then(
  'it displays the screenshot with its caption and source context',
  async function (this: ReportDeletionBddWorld) {
    assert.ok(this.reportApiResponse && this.reportPageHtml && this.reportEvidence && this.reportSession && this.cookies);
    const finding = this.reportApiResponse.body.findings[0];
    assert.equal(finding.evidenceLinks.length, 1);
    const linked = finding.evidenceLinks[0].evidence;
    const expectedPath = `/api/v1/evidence/${this.reportEvidence.id}/content`;
    assert.equal(linked.availability, 'ready');
    assert.equal(linked.caption, this.reportEvidence.title);
    assert.equal(linked.sessionPurpose, this.reportSession.purpose);
    assert.equal(linked.sanitizedUrl, this.reportEvidence.sanitizedUrl);
    assert.equal(linked.contentPath, expectedPath);

    assert.ok(this.reportPageHtml.includes(this.reportEvidence.title));
    assert.ok(this.reportPageHtml.includes(expectedPath));
    assert.ok(this.reportPageHtml.includes(this.reportEvidence.sanitizedUrl));
    assert.equal(this.reportPageHtml.includes('session=redacted'), false);

    // Verify authenticated content endpoint serves the exact bytes with private, no-store headers.
    const runtime = runtimeOrFail();
    const contentRes = await request(runtime.app.getHttpServer())
      .get(expectedPath)
      .set('Cookie', serializeCookieJar(this.cookies))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    assert.equal(contentRes.status, 200);
    assert.equal(contentRes.headers['cache-control'], 'private, no-store, no-transform');
    assert.equal(Buffer.compare(contentRes.body as Buffer, this.reportEvidence.bytes), 0);
  },
);

Then('it shows its generation time and project-wide scope', function (this: ReportDeletionBddWorld) {
  assert.ok(this.reportApiResponse && this.reportPageHtml);
  const body = this.reportApiResponse.body;
  assert.ok(typeof body.generatedAt === 'string' && !Number.isNaN(Date.parse(body.generatedAt)));
  assert.equal(body.ownerTimezone, 'Europe/Bratislava');
  assert.equal(body.scope.type, 'project');
  assert.match(body.scope.label, /project-wide/i);
  assert.match(body.snapshotNote, /saved.*state/i);
  assert.ok(typeof body.environment?.applicationVersion === 'string');
  assert.ok(typeof body.environment?.nodeEnv === 'string');

  assert.ok(this.reportPageHtml.includes('Europe/Bratislava'));
  assert.match(this.reportPageHtml, /project-wide/i);
  assert.match(this.reportPageHtml, /saved.*state/i);
});

Then(
  'I can open the browser print view without application navigation',
  async function (this: ReportDeletionBddWorld) {
    assert.ok(this.reportPageHtml);
    // Report page must expose an owner-initiated print control and mark application navigation with .no-print.
    assert.match(this.reportPageHtml, /Print report/i);
    assert.match(this.reportPageHtml, /class="[^"]*workspace-section-nav[^"]*no-print[^"]*"/);
    assert.match(this.reportPageHtml, /class="[^"]*breadcrumb-nav[^"]*no-print[^"]*"/);

    // Verify the compiled stylesheet defines @media print rules hiding .no-print and preserving findings/warnings.
    const cssPath = path.resolve(__dirname, '../../../web/app/globals.css');
    const css = await fs.readFile(cssPath, 'utf8');
    assert.match(css, /@media\s+print\s*\{[\s\S]*\.no-print[\s\S]*display:\s*none\s*!important/);
  },
);

Then('the finding remains in the report', function (this: ReportDeletionBddWorld) {
  assert.ok(this.reportApiResponse && this.reportPageHtml && this.reportFindingTitles);
  assert.equal(this.reportApiResponse.body.findings.length, 1);
  assert.equal(this.reportApiResponse.body.findings[0].title, this.reportFindingTitles[0]);
  assert.ok(this.reportPageHtml.includes(this.reportFindingTitles[0]!));
});

Then('its evidence area shows "Evidence unavailable"', function (this: ReportDeletionBddWorld) {
  assert.ok(this.reportApiResponse && this.reportPageHtml);
  const linked = this.reportApiResponse.body.findings[0].evidenceLinks[0].evidence;
  assert.equal(linked.availability, 'unavailable');
  assert.equal(linked.warningMessage, 'Evidence unavailable');
  assert.equal(linked.contentPath, null);
  assert.ok(this.reportPageHtml.includes('Evidence unavailable'));
});

Then(
  'no public provider link or successful-embedding claim is substituted',
  function (this: ReportDeletionBddWorld) {
    assert.ok(this.reportApiResponse && this.reportPageHtml && this.reportEvidence);
    const jsonText = JSON.stringify(this.reportApiResponse.body);
    assert.equal(jsonText.includes(this.reportEvidence.storageKey), false);
    assert.equal(jsonText.includes('r2.cloudflarestorage.com'), false);
    assert.equal(jsonText.includes('X-Amz-Signature'), false);
    assert.equal(this.reportPageHtml.includes(this.reportEvidence.storageKey), false);
    assert.equal(this.reportPageHtml.includes('r2.cloudflarestorage.com'), false);
    assert.equal(this.reportPageHtml.includes('X-Amz-Signature'), false);
    assert.equal(/successfully embedded|embedded screenshot/i.test(this.reportPageHtml), false);
    assert.equal(
      this.reportPageHtml.includes(`/api/v1/evidence/${this.reportEvidence.id}/content`),
      false,
    );
  },
);

// ---------------------------------------------------------------------------
// AC08 — Deliberate evidence deletion with impact warnings and tombstones
// ---------------------------------------------------------------------------

Given('an evidence item is linked to two findings', async function (this: ReportDeletionBddWorld) {
  const seeded = await seedProjectSessionAndScreenshot(this, {
    clientName: 'Deletion Impact Client',
    projectName: 'Deletion Impact Project',
    sessionPurpose: 'Evidence deletion verification session',
    evidenceTitle: 'Shared checkout error screenshot',
  });
  const firstId = await createFindingLinkedToEvidence(this, {
    projectId: seeded.projectId,
    sessionId: seeded.sessionId,
    evidenceId: seeded.evidenceId,
    title: 'Primary checkout error finding',
    severity: 'High',
  });
  const secondId = await createFindingLinkedToEvidence(this, {
    projectId: seeded.projectId,
    sessionId: seeded.sessionId,
    evidenceId: seeded.evidenceId,
    title: 'Secondary payment warning finding',
    severity: 'Medium',
  });
  this.reportFindingIds = [firstId, secondId];
  this.reportFindingTitles = [
    'Primary checkout error finding',
    'Secondary payment warning finding',
  ];

  const runtime = runtimeOrFail();
  this.preDeleteQuota = await runtime.app.get(EvidenceService).getOwnerQuotaSnapshot({
    ownerId: this.ownerId!,
    sessionId: crypto.randomUUID(),
    loginIdentifier: this.ownerLogin!,
    timezone: 'Europe/Bratislava',
  });
});

When('I request deletion of the evidence item', async function (this: ReportDeletionBddWorld) {
  assert.ok(this.reportEvidence && this.cookies && this.databaseUrl);
  const runtime = runtimeOrFail();
  const fake = runtime.app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);

  const linkCountRow = await withDb(this.databaseUrl, (client) =>
    client.query<{ state: string; title: string | null; cnt: number }>(
      `SELECT e."state"::text AS "state", e."title",
              (SELECT count(*)::int FROM "evidence_links" l WHERE l."evidence_id" = e."id") AS "cnt"
       FROM "evidence" e WHERE e."id" = $1::uuid`,
      [this.reportEvidence!.id],
    ),
  );
  this.preCancelSnapshot = {
    state: linkCountRow.rows[0]!.state,
    title: linkCountRow.rows[0]!.title,
    linkCount: linkCountRow.rows[0]!.cnt,
    storedKeys: await fake.listStoredKeysForTest(),
  };

  this.deletionImpactResponse = await request(runtime.app.getHttpServer())
    .get(`/api/v1/evidence/${this.reportEvidence.id}/deletion-impact`)
    .set('Cookie', serializeCookieJar(this.cookies));
});

Then(
  'the confirmation identifies two affected findings',
  async function (this: ReportDeletionBddWorld) {
    assert.ok(this.deletionImpactResponse && this.reportClient && this.reportProject && this.reportEvidence);
    assert.equal(
      this.deletionImpactResponse.status,
      200,
      `Expected 200 from deletion-impact endpoint, got ${this.deletionImpactResponse.status}: ${JSON.stringify(this.deletionImpactResponse.body)}`,
    );
    assert.equal(
      this.deletionImpactResponse.headers['cache-control'],
      'private, no-store, no-transform',
    );
    assert.equal(this.deletionImpactResponse.body.evidenceId, this.reportEvidence.id);
    assert.equal(this.deletionImpactResponse.body.projectId, this.reportProject.id);
    assert.equal(this.deletionImpactResponse.body.affectedFindingCount, 2);
    assert.equal(this.deletionImpactResponse.body.affectedObservationCount, 0);
    assert.equal(this.deletionImpactResponse.body.affectedRetestCount, 0);

    // Verify SSR project page exposes the Ready-evidence deletion trigger without mutating anything.
    const page = await fetchSsrPage(
      this,
      `/clients/${this.reportClient.id}/projects/${this.reportProject.id}`,
    );
    assert.equal(page.status, 200);
    assert.match(page.body, /Delete screenshot/i);
  },
);

When('I cancel the confirmation', async function (this: ReportDeletionBddWorld) {
  // Canceling the confirmation dialog performs zero mutation requests.
  assert.ok(this.deletionImpactResponse && this.deletionImpactResponse.status === 200);
});

Then('the evidence and its links remain unchanged', async function (this: ReportDeletionBddWorld) {
  assert.ok(this.reportEvidence && this.preCancelSnapshot && this.databaseUrl && this.cookies);
  const runtime = runtimeOrFail();
  const fake = runtime.app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);

  const afterRow = await withDb(this.databaseUrl, (client) =>
    client.query<{ state: string; title: string | null; cnt: number }>(
      `SELECT e."state"::text AS "state", e."title",
              (SELECT count(*)::int FROM "evidence_links" l WHERE l."evidence_id" = e."id") AS "cnt"
       FROM "evidence" e WHERE e."id" = $1::uuid`,
      [this.reportEvidence!.id],
    ),
  );
  assert.equal(afterRow.rows[0]?.state, this.preCancelSnapshot.state);
  assert.equal(afterRow.rows[0]?.title, this.preCancelSnapshot.title);
  assert.equal(afterRow.rows[0]?.cnt, this.preCancelSnapshot.linkCount);
  assert.deepEqual(await fake.listStoredKeysForTest(), this.preCancelSnapshot.storedKeys);

  const contentRes = await request(runtime.app.getHttpServer())
    .get(`/api/v1/evidence/${this.reportEvidence.id}/content`)
    .set('Cookie', serializeCookieJar(this.cookies));
  assert.equal(contentRes.status, 200);
});

async function submitEvidenceDeletionConfirmation(
  world: ReportDeletionBddWorld,
): Promise<Response> {
  assert.ok(world.reportEvidence && world.reportProject && world.cookies);
  const runtime = runtimeOrFail();
  const impactRes = await request(runtime.app.getHttpServer())
    .get(`/api/v1/evidence/${world.reportEvidence.id}/deletion-impact`)
    .set('Cookie', serializeCookieJar(world.cookies));
  assert.equal(
    impactRes.status,
    200,
    `Expected 200 from deletion-impact before confirm, got ${impactRes.status}: ${JSON.stringify(impactRes.body)}`,
  );
  world.deletionImpactResponse = impactRes;

  return authed(
    world,
    request(runtime.app.getHttpServer()).post(`/api/v1/evidence/${world.reportEvidence.id}/delete`),
  ).send({
    projectId: world.reportProject.id,
    expectedFindingCount: impactRes.body.affectedFindingCount,
    expectedObservationCount: impactRes.body.affectedObservationCount,
    expectedRetestCount: impactRes.body.affectedRetestCount,
  });
}

When('I confirm deletion of the evidence item', async function (this: ReportDeletionBddWorld) {
  this.deletionConfirmResponse = await submitEvidenceDeletionConfirmation(this);
});

When('the storage provider confirms file removal', async function (this: ReportDeletionBddWorld) {
  assert.ok(this.deletionConfirmResponse && this.reportEvidence);
  assert.equal(
    this.deletionConfirmResponse.status,
    200,
    `Expected 200 from evidence deletion, got ${this.deletionConfirmResponse.status}: ${JSON.stringify(this.deletionConfirmResponse.body)}`,
  );
  assert.equal(this.deletionConfirmResponse.body.state, 'Deleted');
  const runtime = runtimeOrFail();
  const fake = runtime.app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
  assert.equal(await fake.locate(this.reportEvidence.storageKey), null);
});

Then(
  'the source file and any temporary copies or previews are removed from active application storage',
  async function (this: ReportDeletionBddWorld) {
    assert.ok(this.reportEvidence && this.cookies);
    const runtime = runtimeOrFail();
    const fake = runtime.app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    assert.equal(await fake.locate(this.reportEvidence.storageKey), null);
    assert.deepEqual(await fake.listStoredKeysForTest(), []);

    const tempEntries = await fs.readdir(runtime.tempUploadDir);
    assert.deepEqual(tempEntries, []);

    const contentRes = await request(runtime.app.getHttpServer())
      .get(`/api/v1/evidence/${this.reportEvidence.id}/content`)
      .set('Cookie', serializeCookieJar(this.cookies));
    assert.equal(contentRes.status, 404);
  },
);

Then('sensitive evidence metadata is erased', async function (this: ReportDeletionBddWorld) {
  assert.ok(this.reportEvidence && this.databaseUrl);
  const rows = await withDb(this.databaseUrl, (client) =>
    client.query<{
      state: string;
      deleted_at: Date | null;
      session_id: string | null;
      title: string | null;
      description: string | null;
      source_label: string | null;
      tags: string[];
      captured_at: Date | null;
      sanitized_url: string | null;
      page_title: string | null;
      viewport: string | null;
      tested_browser: string | null;
      body: string | null;
      storage_key: string | null;
      provider_file_id: string | null;
      original_filename: string | null;
      mime_type: string | null;
      byte_size: number | null;
      sha256: string | null;
      pixel_width: number | null;
      pixel_height: number | null;
      op_status: string | null;
      op_reserved_bytes: string | null;
      op_sha256: string | null;
      op_byte_size: number | null;
      op_mime_type: string | null;
    }>(
      `SELECT
         e."state"::text AS "state", e."deleted_at", e."session_id", e."title", e."description",
         e."source_label", e."tags", e."captured_at", e."sanitized_url", e."page_title",
         e."viewport", e."tested_browser", e."body", e."storage_key", e."provider_file_id",
         e."original_filename", e."mime_type", e."byte_size", e."sha256",
         e."pixel_width", e."pixel_height",
         op."status"::text AS "op_status", op."reserved_bytes"::text AS "op_reserved_bytes",
         op."validated_sha256" AS "op_sha256", op."validated_byte_size" AS "op_byte_size",
         op."validated_mime_type" AS "op_mime_type"
       FROM "evidence" e
       LEFT JOIN "evidence_upload_operations" op ON op."evidence_id" = e."id"
       WHERE e."id" = $1::uuid`,
      [this.reportEvidence!.id],
    ),
  );
  const row = rows.rows[0]!;
  assert.equal(row.state, 'Deleted');
  assert.ok(row.deleted_at instanceof Date);
  assert.equal(row.session_id, null);
  assert.equal(row.title, null);
  assert.equal(row.description, null);
  assert.equal(row.source_label, null);
  assert.deepEqual(row.tags, []);
  assert.equal(row.captured_at, null);
  assert.equal(row.sanitized_url, null);
  assert.equal(row.page_title, null);
  assert.equal(row.viewport, null);
  assert.equal(row.tested_browser, null);
  assert.equal(row.body, null);
  assert.equal(row.storage_key, null);
  assert.equal(row.provider_file_id, null);
  assert.equal(row.original_filename, null);
  assert.equal(row.mime_type, null);
  assert.equal(row.byte_size, null);
  assert.equal(row.sha256, null);
  assert.equal(row.pixel_width, null);
  assert.equal(row.pixel_height, null);
  assert.equal(row.op_status, 'Deleted');
  assert.equal(row.op_reserved_bytes, '0');
  assert.equal(row.op_sha256, null);
  assert.equal(row.op_byte_size, null);
  assert.equal(row.op_mime_type, null);
});

Then(
  'a minimal Deleted tombstone explains the existing links',
  async function (this: ReportDeletionBddWorld) {
    assert.ok(this.reportEvidence && this.reportProject && this.reportFindingIds && this.cookies && this.databaseUrl);
    const linkRows = await withDb(this.databaseUrl, (client) =>
      client.query<{ finding_id: string }>(
        `SELECT "finding_id" FROM "evidence_links" WHERE "evidence_id" = $1::uuid ORDER BY "finding_id"`,
        [this.reportEvidence!.id],
      ),
    );
    assert.deepEqual(
      linkRows.rows.map((r) => r.finding_id).sort(),
      [...this.reportFindingIds].sort(),
    );

    const runtime = runtimeOrFail();
    for (const findingId of this.reportFindingIds) {
      const detail: Response = await request(runtime.app.getHttpServer())
        .get(`/api/v1/projects/${this.reportProject.id}/findings/${findingId}`)
        .set('Cookie', serializeCookieJar(this.cookies));
      assert.equal(detail.status, 200);
      assert.equal(detail.body.evidenceLinks.length, 1);
      const ev = detail.body.evidenceLinks[0].evidence;
      assert.equal(ev.id, this.reportEvidence.id);
      assert.equal(ev.state, 'Deleted');
      assert.equal(ev.title, null);
      assert.equal(ev.contentPath, null);
      assert.ok(typeof ev.deletedAt === 'string');
      assert.equal(JSON.stringify(detail.body).includes(this.reportEvidence.title), false);
      assert.equal(JSON.stringify(detail.body).includes('sensitive-checkout-capture.png'), false);
    }
  },
);

Then(
  'both findings remain with their prior statuses',
  async function (this: ReportDeletionBddWorld) {
    assert.ok(this.reportProject && this.reportFindingIds && this.reportFindingTitles && this.cookies);
    const runtime = runtimeOrFail();
    for (let i = 0; i < this.reportFindingIds.length; i += 1) {
      const detail: Response = await request(runtime.app.getHttpServer())
        .get(`/api/v1/projects/${this.reportProject.id}/findings/${this.reportFindingIds[i]}`)
        .set('Cookie', serializeCookieJar(this.cookies));
      assert.equal(detail.status, 200);
      assert.equal(detail.body.title, this.reportFindingTitles[i]);
      assert.equal(detail.body.status, 'Open');
      assert.equal(detail.body.steps, REPORT_FINDING_FIXTURE.steps);
    }
  },
);

Then(
  'their reports state that the linked evidence was deleted',
  async function (this: ReportDeletionBddWorld) {
    assert.ok(this.reportClient && this.reportProject && this.reportEvidence && this.reportFindingTitles && this.cookies);
    const runtime = runtimeOrFail();
    const apiRes = await request(runtime.app.getHttpServer())
      .get(`/api/v1/clients/${this.reportClient.id}/projects/${this.reportProject.id}/report`)
      .set('Cookie', serializeCookieJar(this.cookies));
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.body.summary.totalFindings, 2);
    for (const finding of apiRes.body.findings as Array<{
      evidenceLinks: Array<{ evidence: { state: string; availability: string; contentPath: string | null; deletedAt: string | null; warningMessage: string | null } }>;
    }>) {
      const ev = finding.evidenceLinks[0]!.evidence;
      assert.equal(ev.state, 'Deleted');
      assert.equal(ev.availability, 'deleted');
      assert.equal(ev.contentPath, null);
      assert.ok(typeof ev.deletedAt === 'string');
      assert.match(ev.warningMessage ?? '', /deleted/i);
    }
    const apiJson = JSON.stringify(apiRes.body);
    assert.equal(apiJson.includes(this.reportEvidence.title), false);
    assert.equal(apiJson.includes(this.reportEvidence.description), false);
    assert.equal(apiJson.includes(this.reportEvidence.sanitizedUrl), false);

    const page = await fetchSsrPage(
      this,
      `/clients/${this.reportClient.id}/projects/${this.reportProject.id}/report`,
    );
    assert.equal(page.status, 200);
    for (const title of this.reportFindingTitles) {
      assert.ok(page.body.includes(title));
    }
    assert.match(page.body, /deleted evidence/i);
    assert.equal(page.body.includes(this.reportEvidence.title), false);
  },
);

Then(
  'I cannot create a new link to the deleted evidence',
  async function (this: ReportDeletionBddWorld) {
    assert.ok(this.reportProject && this.reportSession && this.reportEvidence);
    const runtime = runtimeOrFail();
    const res = await authed(
      this,
      request(runtime.app.getHttpServer()).post(`/api/v1/projects/${this.reportProject.id}/findings`),
    ).send({
      submissionId: crypto.randomUUID(),
      originSessionId: this.reportSession.id,
      ...REPORT_FINDING_FIXTURE,
      title: 'Attempt linking tombstone',
      evidenceIds: [this.reportEvidence.id],
    });
    assert.equal(res.status, 400);
    assert.deepEqual(
      (res.body.fieldErrors as Array<{ field: string }>).map((e) => e.field),
      ['evidenceIds'],
    );
  },
);

Given(
  'the storage provider will fail the first deletion attempt',
  function (this: ReportDeletionBddWorld) {
    const runtime = runtimeOrFail();
    const fake = runtime.app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    fake.injectFault({ failNextDelete: 1 });
  },
);

When('I confirm evidence deletion', async function (this: ReportDeletionBddWorld) {
  this.deletionConfirmResponse = await submitEvidenceDeletionConfirmation(this);
  this.initialDeletionOperationId = this.deletionConfirmResponse.body?.operationId as
    | string
    | undefined;
});

Then(
  'the evidence is DeletionPending and unavailable through application downloads',
  async function (this: ReportDeletionBddWorld) {
    assert.ok(this.deletionConfirmResponse && this.reportEvidence && this.reportProject && this.reportSession && this.cookies && this.preDeleteQuota);
    assert.equal(
      this.deletionConfirmResponse.status,
      200,
      `Expected 200 incomplete DeletionPending response, got ${this.deletionConfirmResponse.status}: ${JSON.stringify(this.deletionConfirmResponse.body)}`,
    );
    assert.equal(this.deletionConfirmResponse.body.state, 'DeletionPending');
    assert.equal(this.deletionConfirmResponse.body.quotaReleased, false);

    const runtime = runtimeOrFail();
    const contentRes = await request(runtime.app.getHttpServer())
      .get(`/api/v1/evidence/${this.reportEvidence.id}/content`)
      .set('Cookie', serializeCookieJar(this.cookies));
    assert.equal(contentRes.status, 404);

    // New links must also be rejected immediately while DeletionPending.
    const linkRes = await authed(
      this,
      request(runtime.app.getHttpServer()).post(`/api/v1/projects/${this.reportProject.id}/findings`),
    ).send({
      submissionId: crypto.randomUUID(),
      originSessionId: this.reportSession.id,
      ...REPORT_FINDING_FIXTURE,
      title: 'Attempt linking DeletionPending item',
      evidenceIds: [this.reportEvidence.id],
    });
    assert.equal(linkRes.status, 400);

    // Quota must remain retained while DeletionPending.
    const quotaNow = await runtime.app.get(EvidenceService).getOwnerQuotaSnapshot({
      ownerId: this.ownerId!,
      sessionId: crypto.randomUUID(),
      loginIdentifier: this.ownerLogin!,
      timezone: 'Europe/Bratislava',
    });
    assert.equal(
      quotaNow.usedBytes + quotaNow.reservedBytes,
      this.preDeleteQuota.usedBytes + this.preDeleteQuota.reservedBytes,
    );
  },
);

Then(
  'I see that deletion is incomplete with a retry action',
  async function (this: ReportDeletionBddWorld) {
    assert.ok(this.reportClient && this.reportProject);
    const projectPage = await fetchSsrPage(
      this,
      `/clients/${this.reportClient.id}/projects/${this.reportProject.id}`,
    );
    assert.equal(projectPage.status, 200);
    assert.match(projectPage.body, /Deletion pending|Incomplete deletion/i);
    assert.match(projectPage.body, /Retry deletion/i);

    const reportPage = await fetchSsrPage(
      this,
      `/clients/${this.reportClient.id}/projects/${this.reportProject.id}/report`,
    );
    assert.equal(reportPage.status, 200);
    assert.match(reportPage.body, /deletion is pending|deletion pending/i);
  },
);

When('the provider recovers and I retry deletion', async function (this: ReportDeletionBddWorld) {
  assert.ok(this.reportEvidence && this.reportProject);
  const runtime = runtimeOrFail();
  const fake = runtime.app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
  fake.injectFault(null);

  this.deletionRetryResponse = await authed(
    this,
    request(runtime.app.getHttpServer()).post(`/api/v1/evidence/${this.reportEvidence.id}/delete`),
  ).send({
    projectId: this.reportProject.id,
    expectedFindingCount: 2,
    expectedObservationCount: 0,
    expectedRetestCount: 0,
  });
});

Then('the same deletion operation completes', function (this: ReportDeletionBddWorld) {
  assert.ok(this.deletionRetryResponse && this.initialDeletionOperationId);
  assert.equal(this.deletionRetryResponse.status, 200);
  assert.equal(this.deletionRetryResponse.body.state, 'Deleted');
  assert.equal(this.deletionRetryResponse.body.quotaReleased, true);
  assert.equal(this.deletionRetryResponse.body.operationId, this.initialDeletionOperationId);
});

Then(
  'the evidence becomes Deleted without duplicate tombstones',
  async function (this: ReportDeletionBddWorld) {
    assert.ok(this.reportEvidence && this.reportProject && this.databaseUrl);
    const runtime = runtimeOrFail();
    const fake = runtime.app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
    assert.equal(await fake.locate(this.reportEvidence.storageKey), null);

    const counts = await withDb(this.databaseUrl, (client) =>
      client.query<{ ev_cnt: number; op_cnt: number; state: string }>(
        `SELECT
           (SELECT count(*)::int FROM "evidence" WHERE "project_id" = $1::uuid) AS "ev_cnt",
           (SELECT count(*)::int FROM "evidence_upload_operations" WHERE "evidence_id" = $2::uuid) AS "op_cnt",
           (SELECT "state"::text FROM "evidence" WHERE "id" = $2::uuid) AS "state"`,
        [this.reportProject!.id, this.reportEvidence!.id],
      ),
    );
    assert.equal(counts.rows[0]?.ev_cnt, 1);
    assert.equal(counts.rows[0]?.op_cnt, 1);
    assert.equal(counts.rows[0]?.state, 'Deleted');

    const quotaAfter = await runtime.app.get(EvidenceService).getOwnerQuotaSnapshot({
      ownerId: this.ownerId!,
      sessionId: crypto.randomUUID(),
      loginIdentifier: this.ownerLogin!,
      timezone: 'Europe/Bratislava',
    });
    assert.equal(quotaAfter.usedBytes, 0);
    assert.equal(quotaAfter.reservedBytes, 0);
  },
);

// ---------------------------------------------------------------------------
// AC07 (@P1-07) — Private access guard on project report HTML page & API
// ---------------------------------------------------------------------------

When('I request the project report directly', async function (this: ReportDeletionBddWorld) {
  assert.ok(this.databaseUrl);
  const runtime = runtimeOrFail();
  const owner = await provisionAndLoginForWorld(this, runtime);
  const marker = 'Confidential Report Marker P107';
  this.protectedProjectMarker = marker;

  const seeded = await seedProjectSessionAndScreenshot(this, {
    clientName: 'Confidential Report Client P107',
    projectName: marker,
    sessionPurpose: 'Confidential report session',
    evidenceTitle: 'Confidential report screenshot',
    cookies: owner.jar,
    csrfToken: owner.csrfToken,
  });
  await createFindingLinkedToEvidence(this, {
    projectId: seeded.projectId,
    sessionId: seeded.sessionId,
    evidenceId: seeded.evidenceId,
    title: 'Confidential report finding P107',
    severity: 'High',
    cookies: owner.jar,
    csrfToken: owner.csrfToken,
  });

  // Anonymous API report request must return 401 without protected content.
  const anonymousApi = await request(runtime.app.getHttpServer()).get(
    `/api/v1/clients/${seeded.clientId}/projects/${seeded.projectId}/report`,
  );
  assert.equal(anonymousApi.status, 401);
  assert.deepEqual(anonymousApi.body, {
    code: 'UNAUTHORIZED',
    message: 'Authentication is required.',
  });

  // Anonymous HTML request must redirect to /login without leaking protected content.
  const page = await fetchSsrPage(
    this,
    `/clients/${seeded.clientId}/projects/${seeded.projectId}/report`,
    this.cookies,
  );
  this.directPageResponse = page;
  assert.equal(page.body.includes('Confidential report finding P107'), false);
  assert.equal(page.body.includes('Confidential report screenshot'), false);
});
