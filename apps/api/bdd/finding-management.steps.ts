import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Before, type DataTable, Given, Then, When } from '@cucumber/cucumber';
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

interface FindingDraft {
  submissionId?: string;
  originSessionId?: string;
  title: string;
  description: string;
  severity: string;
  steps: string;
  expectedResult: string;
  actualResult: string;
  evidenceIds: string[];
}

interface FindingBddWorld extends EvidenceBddWorld {
  evidenceByTitle?: Map<string, { id: string; projectId: string; bytes: Buffer }>;
  findingDraft?: FindingDraft;
  preservedDraft?: FindingDraft;
  expectedInvalidField?: string;
  createdFindingId?: string;
  submittedAtWindow?: { before: number; after: number };
  findingIds?: string[];
  linkResponses?: Response[];
  storageBaseline?: { putCalls: number; storedKeys: number; usedBytes: number; reservedBytes: number };
  csrfRejections?: Response[];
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

const FINDINGS_TAGS = '(@AC03 and @S1) or @P1-06';

const COMPLETE_FINDING_VALUES = {
  title: 'Checkout total is wrong',
  description: 'The order summary omits the shipping fee.',
  severity: 'Medium',
  steps: 'Add one item; choose express shipping; open the summary',
  expectedResult: 'The total includes the shipping fee',
  actualResult: 'The total excludes the shipping fee',
} as const;

function runtimeOrFail(): EvidenceBddRuntime {
  const runtime = getEvidenceRuntime();
  assert.ok(runtime, 'P1-06 BDD runtime is not initialised');
  return runtime;
}

function authed(world: FindingBddWorld, req: request.Test): request.Test {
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

async function countFindingRecords(
  databaseUrl: string,
): Promise<{ findings: number; links: number; events: number }> {
  return withDb(databaseUrl, async (client) => {
    const res = await client.query<{ findings: number; links: number; events: number }>(
      `SELECT
         (SELECT count(*)::int FROM "findings") AS "findings",
         (SELECT count(*)::int FROM "evidence_links") AS "links",
         (SELECT count(*)::int FROM "finding_events") AS "events"`,
    );
    return res.rows[0]!;
  });
}

async function uploadReadyScreenshot(
  world: FindingBddWorld,
  cookies: Map<string, string>,
  csrfToken: string,
  projectId: string,
  title: string,
  bytes: Buffer,
): Promise<string> {
  const runtime = runtimeOrFail();
  const res = await request(runtime.app.getHttpServer())
    .post('/api/v1/evidence')
    .set('Origin', runtime.webOrigin)
    .set('Cookie', serializeCookieJar(cookies))
    .set('X-CSRF-Token', csrfToken)
    .field('projectId', projectId)
    .field('title', title)
    .attach('file', bytes, { filename: 'finding-support.png', contentType: 'image/png' });
  assert.equal(res.status, 201, `Expected Ready screenshot upload, got ${res.status}`);
  assert.equal(res.body.state, 'Ready');
  const id = res.body.id as string;
  world.evidenceByTitle!.set(title, { id, projectId, bytes });
  return id;
}

async function createProjectWithSession(
  cookies: Map<string, string>,
  csrfToken: string,
  projectName: string,
): Promise<{ clientId: string; projectId: string; sessionId: string }> {
  const runtime = runtimeOrFail();
  const server = runtime.app.getHttpServer();
  const headers = (req: request.Test) =>
    req
      .set('Origin', runtime.webOrigin)
      .set('Cookie', serializeCookieJar(cookies))
      .set('X-CSRF-Token', csrfToken);
  const clientRes = await headers(request(server).post('/api/v1/clients')).send({
    name: `${projectName} Client`,
  });
  assert.equal(clientRes.status, 201);
  const projectRes = await headers(
    request(server).post(`/api/v1/clients/${clientRes.body.id as string}/projects`),
  ).send({ name: projectName });
  assert.equal(projectRes.status, 201);
  const sessionRes = await headers(
    request(server).post(`/api/v1/projects/${projectRes.body.id as string}/sessions`),
  ).send({ purpose: `${projectName} session`, startedAt: '2026-12-01T09:00:00Z' });
  assert.equal(sessionRes.status, 201);
  return {
    clientId: clientRes.body.id as string,
    projectId: projectRes.body.id as string,
    sessionId: sessionRes.body.id as string,
  };
}

async function postFinding(world: FindingBddWorld, projectId: string, draft: FindingDraft): Promise<Response> {
  const runtime = runtimeOrFail();
  return authed(world, request(runtime.app.getHttpServer()).post(`/api/v1/projects/${projectId}/findings`)).send({
    submissionId: draft.submissionId ?? crypto.randomUUID(),
    ...draft,
  });
}

async function fetchWebPage(
  world: FindingBddWorld,
  pagePath: string,
): Promise<{ status: number; html: string; setCookies: string[] }> {
  const runtime = runtimeOrFail();
  const res = await fetch(`${runtime.webOrigin}${pagePath}`, {
    redirect: 'manual',
    headers: { cookie: `qaeh_session=${world.cookies?.get('qaeh_session') ?? ''}` },
  });
  return {
    status: res.status,
    html: await res.text(),
    setCookies: typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [],
  };
}

Before({ tags: FINDINGS_TAGS }, async function (this: FindingBddWorld) {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for P1-06 BDD scenarios');
  this.databaseUrl = process.env.DATABASE_URL;
  this.ownerLogin = 'owner.p106.bdd@synthetic.invalid';
  this.ownerPassword = 'SyntheticP106Bdd!2026#Valid';
  this.cookies = new Map();
  this.csrfToken = undefined;
  this.projectsByName = new Map();
  this.sessionsByName = new Map();
  this.evidenceByTitle = new Map();
  this.findingIds = [];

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

Given(
  'Ready screenshot {string} belongs to {string}',
  async function (this: FindingBddWorld, title: string, projectName: string) {
    const project = this.projectsByName?.get(projectName);
    assert.ok(project && this.cookies && this.csrfToken);
    const fixtures = await ensureSyntheticFixtures();
    await uploadReadyScreenshot(this, this.cookies, this.csrfToken, project.id, title, fixtures.validPng);
  },
);

Given(
  'Ready screenshot {string} belongs to project {string}',
  async function (this: FindingBddWorld, title: string, projectName: string) {
    assert.ok(this.cookies && this.csrfToken && this.projectsByName);
    const other = await createProjectWithSession(this.cookies, this.csrfToken, projectName);
    this.projectsByName.set(projectName, { id: other.projectId, clientId: other.clientId, name: projectName });
    const fixtures = await ensureSyntheticFixtures();
    await uploadReadyScreenshot(this, this.cookies, this.csrfToken, other.projectId, title, fixtures.alternatePng);
  },
);

When(
  'I submit a finding from {string} linked to {string} with the following values:',
  async function (this: FindingBddWorld, sessionPurpose: string, evidenceTitle: string, table: DataTable) {
    const session = this.sessionsByName?.get(sessionPurpose);
    const evidence = this.evidenceByTitle?.get(evidenceTitle);
    assert.ok(session && evidence && this.databaseUrl);

    // Synthetic saved session context that the finding must copy at creation time.
    await withDb(this.databaseUrl, (client) =>
      client.query(
        `UPDATE "test_sessions"
         SET "environment" = 'staging', "device" = 'Desktop', "os" = 'Linux',
             "browser" = 'Firefox 133', "build_version" = NULL
         WHERE "id" = $1`,
        [session.id],
      ),
    );

    const values = table.rowsHash();
    const draft: FindingDraft = {
      originSessionId: session.id,
      title: values.title!,
      description: values.description!,
      severity: values.severity!,
      steps: values.steps!,
      expectedResult: values.expected_result!,
      actualResult: values.actual_result!,
      evidenceIds: [evidence.id],
    };
    this.findingDraft = draft;
    const before = Date.now();
    this.lastResponse = await postFinding(this, session.projectId, draft);
    this.submittedAtWindow = { before, after: Date.now() };
    if (this.lastResponse.status === 201) {
      this.createdFindingId = this.lastResponse.body.id as string;
    }
  },
);

Then('the finding is saved as {string}', async function (this: FindingBddWorld, status: string) {
  assert.ok(this.lastResponse && this.databaseUrl && this.findingDraft);
  assert.equal(this.lastResponse.status, 201, JSON.stringify(this.lastResponse.body));
  assert.equal(this.lastResponse.body.status, status);
  assert.equal(this.lastResponse.body.title, this.findingDraft.title);
  assert.equal(this.lastResponse.body.severity, this.findingDraft.severity);
  const rows = await withDb(this.databaseUrl, (client) =>
    client.query<{ status: string; title: string }>(
      'SELECT "status"::text AS "status", "title" FROM "findings" WHERE "id" = $1',
      [this.createdFindingId],
    ),
  );
  assert.equal(rows.rows[0]?.status, status);
});

Then('its evidence and origin session can be reopened', async function (this: FindingBddWorld) {
  assert.ok(this.createdFindingId && this.cookies && this.activeProjectId && this.activeClientId);
  const runtime = runtimeOrFail();
  const server = runtime.app.getHttpServer();
  const evidence = this.evidenceByTitle!.get('Payment error')!;
  const session = this.sessionsByName!.get('Regression 1')!;

  const detail = await request(server)
    .get(`/api/v1/projects/${this.activeProjectId}/findings/${this.createdFindingId}`)
    .set('Cookie', serializeCookieJar(this.cookies));
  assert.equal(detail.status, 200);
  assert.equal(detail.headers['cache-control'], 'private, no-store, no-transform');
  assert.equal(detail.body.originSession.id, session.id);
  assert.equal(detail.body.originSession.purpose, 'Regression 1');
  assert.deepEqual(detail.body.originContext, {
    environment: 'staging',
    device: 'Desktop',
    os: 'Linux',
    browser: 'Firefox 133',
    buildVersion: null,
  });
  assert.equal(detail.body.evidenceLinks.length, 1);
  const link = detail.body.evidenceLinks[0];
  assert.equal(link.evidence.id, evidence.id);
  assert.equal(link.evidence.contentPath, `/api/v1/evidence/${evidence.id}/content`);

  const content = await request(server)
    .get(link.evidence.contentPath as string)
    .set('Cookie', serializeCookieJar(this.cookies))
    .buffer(true)
    .parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
  assert.equal(content.status, 200);
  assert.equal(Buffer.compare(content.body as Buffer, evidence.bytes), 0);

  const base = `/clients/${this.activeClientId}/projects/${this.activeProjectId}`;
  const findingPage = await fetchWebPage(this, `${base}/findings/${this.createdFindingId}`);
  assert.equal(findingPage.status, 200);
  assert.equal(findingPage.setCookies.length, 0);
  assert.ok(findingPage.html.includes('Payment submission fails'));
  assert.ok(findingPage.html.includes(`href="${base}/sessions/${session.id}"`));
  assert.ok(findingPage.html.includes(`src="/api/v1/evidence/${evidence.id}/content"`));
  assert.ok(findingPage.html.includes('Firefox 133'));

  const sessionPage = await fetchWebPage(this, `${base}/sessions/${session.id}`);
  assert.equal(sessionPage.status, 200);
  assert.ok(sessionPage.html.includes('Regression 1'));

  const listPage = await fetchWebPage(this, `${base}/findings`);
  assert.equal(listPage.status, 200);
  assert.ok(listPage.html.includes(`href="${base}/findings/${this.createdFindingId}"`));
});

Then('a creation event records the owner and timestamp', async function (this: FindingBddWorld) {
  assert.ok(this.createdFindingId && this.databaseUrl && this.ownerId && this.submittedAtWindow);
  const events = await withDb(this.databaseUrl, (client) =>
    client.query<{ event_type: string; actor_id: string; occurred_at: Date }>(
      'SELECT "event_type"::text AS "event_type", "actor_id", "occurred_at" FROM "finding_events" WHERE "finding_id" = $1',
      [this.createdFindingId],
    ),
  );
  assert.equal(events.rows.length, 1);
  const event = events.rows[0]!;
  assert.equal(event.event_type, 'Created');
  assert.equal(event.actor_id, this.ownerId);
  const occurred = event.occurred_at.getTime();
  assert.ok(occurred >= this.submittedAtWindow.before - 2000 && occurred <= this.submittedAtWindow.after + 2000);

  const created = this.lastResponse!.body as { createdBy: string; events: Array<{ eventType: string; actorId: string }> };
  assert.equal(created.createdBy, this.ownerId);
  assert.deepEqual(
    created.events.map((e) => [e.eventType, e.actorId]),
    [['Created', this.ownerId]],
  );
});

Given('a finding draft is otherwise valid', async function (this: FindingBddWorld) {
  const project = this.projectsByName?.get('Checkout QA');
  const session = this.sessionsByName?.get('Regression 1');
  assert.ok(project && session && this.cookies && this.csrfToken);
  const fixtures = await ensureSyntheticFixtures();
  const evidenceId = await uploadReadyScreenshot(
    this,
    this.cookies,
    this.csrfToken,
    project.id,
    'Draft support',
    fixtures.validPng,
  );
  this.findingDraft = {
    originSessionId: session.id,
    ...COMPLETE_FINDING_VALUES,
    evidenceIds: [evidenceId],
  };
});

When(
  /^I submit it with (an empty title|an empty expected result|no ready evidence link|no origin session)$/,
  async function (this: FindingBddWorld, missing: string) {
    assert.ok(this.findingDraft && this.activeProjectId);
    const draft: FindingDraft = { ...this.findingDraft, evidenceIds: [...this.findingDraft.evidenceIds] };
    switch (missing) {
      case 'an empty title':
        draft.title = '   ';
        this.expectedInvalidField = 'title';
        break;
      case 'an empty expected result':
        draft.expectedResult = '';
        this.expectedInvalidField = 'expectedResult';
        break;
      case 'no ready evidence link':
        draft.evidenceIds = [];
        this.expectedInvalidField = 'evidenceIds';
        break;
      default:
        delete draft.originSessionId;
        this.expectedInvalidField = 'originSessionId';
    }
    this.lastResponse = await postFinding(this, this.activeProjectId, draft);
    this.preservedDraft = { ...draft, evidenceIds: [...draft.evidenceIds] };
  },
);

Then('no finding, evidence link or creation event is saved', async function (this: FindingBddWorld) {
  assert.ok(this.lastResponse && this.databaseUrl);
  assert.equal(this.lastResponse.status, 400);
  assert.equal(this.lastResponse.body.code, 'BAD_REQUEST');
  assert.deepEqual(await countFindingRecords(this.databaseUrl), { findings: 0, links: 0, events: 0 });
});

const FIELD_TO_CONTROL_ID: Record<string, string> = {
  title: 'finding-title',
  expectedResult: 'finding-expected-result',
  evidenceIds: 'finding-evidence',
  originSessionId: 'finding-origin-session',
};

Then('the form identifies the missing requirement', async function (this: FindingBddWorld) {
  assert.ok(this.lastResponse && this.expectedInvalidField && this.activeClientId && this.activeProjectId);
  const fieldErrors = (this.lastResponse.body.fieldErrors ?? []) as Array<{ field: string; issues: string[] }>;
  assert.deepEqual(
    fieldErrors.map((e) => e.field),
    [this.expectedInvalidField],
  );
  const page = await fetchWebPage(
    this,
    `/clients/${this.activeClientId}/projects/${this.activeProjectId}/findings/new`,
  );
  assert.equal(page.status, 200);
  assert.match(page.html, new RegExp(`id="${FIELD_TO_CONTROL_ID[this.expectedInvalidField]}"`));
});

Then('non-sensitive entered values remain available', async function (this: FindingBddWorld) {
  assert.ok(this.preservedDraft && this.findingDraft && this.expectedInvalidField);
  for (const field of ['title', 'description', 'severity', 'steps', 'expectedResult', 'actualResult'] as const) {
    if (field === this.expectedInvalidField) continue;
    assert.equal(this.preservedDraft[field], this.findingDraft[field]);
  }
  const serialized = JSON.stringify(this.lastResponse!.body);
  assert.equal(serialized.includes(COMPLETE_FINDING_VALUES.description), false);
});

When(
  'I submit a finding for {string} referencing {string}',
  async function (this: FindingBddWorld, projectName: string, evidenceTitle: string) {
    const project = this.projectsByName?.get(projectName);
    const foreign = this.evidenceByTitle?.get(evidenceTitle);
    const session = this.sessionsByName?.get('Regression 1');
    assert.ok(project && foreign && session && this.cookies && this.csrfToken);
    const fixtures = await ensureSyntheticFixtures();
    const localId = await uploadReadyScreenshot(
      this,
      this.cookies,
      this.csrfToken,
      project.id,
      'Local support',
      fixtures.validPng,
    );
    this.lastResponse = await postFinding(this, project.id, {
      originSessionId: session.id,
      ...COMPLETE_FINDING_VALUES,
      evidenceIds: [localId, foreign.id],
    });
  },
);

Then('the server rejects the cross-project relationship', function (this: FindingBddWorld) {
  assert.ok(this.lastResponse);
  assert.equal(this.lastResponse.status, 400);
  assert.deepEqual(
    (this.lastResponse.body.fieldErrors as Array<{ field: string }>).map((e) => e.field),
    ['evidenceIds'],
  );
  assert.equal(JSON.stringify(this.lastResponse.body).includes('Private other project'), false);
});

Then('no partial finding or evidence link is saved', async function (this: FindingBddWorld) {
  assert.ok(this.databaseUrl);
  assert.deepEqual(await countFindingRecords(this.databaseUrl), { findings: 0, links: 0, events: 0 });
});

Given('two findings in {string} exist', async function (this: FindingBddWorld, projectName: string) {
  const project = this.projectsByName?.get(projectName);
  const session = this.sessionsByName?.get('Regression 1');
  assert.ok(project && session && this.cookies && this.csrfToken);
  const fixtures = await ensureSyntheticFixtures();
  const supportId = await uploadReadyScreenshot(
    this,
    this.cookies,
    this.csrfToken,
    project.id,
    'Initial support',
    fixtures.validJpeg,
  );
  for (const title of ['First reuse finding', 'Second reuse finding']) {
    const res = await postFinding(this, project.id, {
      originSessionId: session.id,
      ...COMPLETE_FINDING_VALUES,
      title,
      evidenceIds: [supportId],
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    this.findingIds!.push(res.body.id as string);
  }
});

async function snapshotStorage(world: FindingBddWorld) {
  const runtime = runtimeOrFail();
  const fake = runtime.app.get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT);
  const quota = await runtime.app.get(EvidenceService).getOwnerQuotaSnapshot({
    ownerId: world.ownerId!,
    sessionId: 'bdd-check',
    loginIdentifier: world.ownerLogin!,
    timezone: 'Europe/Bratislava',
  });
  return {
    putCalls: fake.getStatsForTest().putCalls,
    storedKeys: (await fake.listStoredKeysForTest()).length,
    usedBytes: quota.usedBytes,
    reservedBytes: quota.reservedBytes,
  };
}

When('I link that screenshot to both findings', async function (this: FindingBddWorld) {
  const evidence = this.evidenceByTitle?.get('Payment error');
  assert.ok(evidence && this.findingIds?.length === 2 && this.activeProjectId);
  this.storageBaseline = await snapshotStorage(this);
  const runtime = runtimeOrFail();
  this.linkResponses = [];
  for (const findingId of this.findingIds) {
    const res: Response = await authed(
      this,
      request(runtime.app.getHttpServer()).post(
        `/api/v1/projects/${this.activeProjectId}/findings/${findingId}/evidence-links`,
      ),
    ).send({ evidenceIds: [evidence.id] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    this.linkResponses.push(res);
  }
});

When('I repeat one of those link requests', async function (this: FindingBddWorld) {
  const evidence = this.evidenceByTitle?.get('Payment error');
  assert.ok(evidence && this.findingIds && this.activeProjectId);
  const runtime = runtimeOrFail();
  const repeat = () =>
    authed(
      this,
      request(runtime.app.getHttpServer()).post(
        `/api/v1/projects/${this.activeProjectId}/findings/${this.findingIds![0]}/evidence-links`,
      ),
    ).send({ evidenceIds: [evidence.id] });
  const responses = await Promise.all([repeat(), repeat()]);
  for (const res of responses) {
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  this.linkResponses!.push(...responses);
});

Then('each finding has exactly one link to the screenshot', async function (this: FindingBddWorld) {
  const evidence = this.evidenceByTitle?.get('Payment error');
  assert.ok(evidence && this.findingIds && this.databaseUrl && this.cookies);
  const rows = await withDb(this.databaseUrl, (client) =>
    client.query<{ finding_id: string; cnt: number }>(
      `SELECT "finding_id", count(*)::int AS "cnt" FROM "evidence_links"
       WHERE "evidence_id" = $1 GROUP BY "finding_id" ORDER BY "finding_id"`,
      [evidence.id],
    ),
  );
  assert.deepEqual(
    rows.rows.map((r) => [r.finding_id, r.cnt]),
    [...this.findingIds].sort().map((id) => [id, 1]),
  );
  const runtime = runtimeOrFail();
  for (const findingId of this.findingIds) {
    const detail: Response = await request(runtime.app.getHttpServer())
      .get(`/api/v1/projects/${this.activeProjectId}/findings/${findingId}`)
      .set('Cookie', serializeCookieJar(this.cookies));
    const linkedIds: string[] = (detail.body.evidenceLinks as Array<{ evidence: { id: string } }>).map((l) => l.evidence.id);
    assert.equal(linkedIds.filter((id) => id === evidence.id).length, 1);
  }
});

Then('the provider file count has not increased', async function (this: FindingBddWorld) {
  assert.ok(this.storageBaseline);
  assert.deepEqual(await snapshotStorage(this), this.storageBaseline);
});

When('I request the finding page directly', async function (this: FindingBddWorld) {
  assert.ok(this.databaseUrl);
  const runtime = runtimeOrFail();
  const owner = await provisionAndLoginForWorld(this, runtime);
  const seeded = await createProjectWithSession(owner.jar, owner.csrfToken, 'Confidential Finding Project');
  const fixtures = await ensureSyntheticFixtures();
  this.evidenceByTitle = new Map();
  const evidenceId = await uploadReadyScreenshot(
    this,
    owner.jar,
    owner.csrfToken,
    seeded.projectId,
    'Confidential finding screenshot',
    fixtures.validPng,
  );
  const marker = 'Confidential Finding Marker P106';
  const created = await request(runtime.app.getHttpServer())
    .post(`/api/v1/projects/${seeded.projectId}/findings`)
    .set('Origin', runtime.webOrigin)
    .set('Cookie', serializeCookieJar(owner.jar))
    .set('X-CSRF-Token', owner.csrfToken)
    .send({
      submissionId: crypto.randomUUID(),
      originSessionId: seeded.sessionId,
      ...COMPLETE_FINDING_VALUES,
      title: marker,
      evidenceIds: [evidenceId],
    });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  this.protectedProjectMarker = marker;

  const anonymousApi = await request(runtime.app.getHttpServer()).get(
    `/api/v1/projects/${seeded.projectId}/findings/${created.body.id as string}`,
  );
  assert.equal(anonymousApi.status, 401);
  assert.deepEqual(anonymousApi.body, { code: 'UNAUTHORIZED', message: 'Authentication is required.' });

  const headers: Record<string, string> = {};
  const cookieHeader = this.cookies ? serializeCookieJar(this.cookies) : '';
  if (cookieHeader) headers.cookie = cookieHeader;
  const pageRes = await fetch(
    `${runtime.webOrigin}/clients/${seeded.clientId}/projects/${seeded.projectId}/findings/${created.body.id as string}`,
    { redirect: 'manual', headers },
  );
  this.directPageResponse = {
    status: pageRes.status,
    location: pageRes.headers.get('location'),
    cacheControl: pageRes.headers.get('cache-control'),
    contentTypeOptions: pageRes.headers.get('x-content-type-options'),
    setCookies: typeof pageRes.headers.getSetCookie === 'function' ? pageRes.headers.getSetCookie() : [],
    body: await pageRes.text(),
  };
  assert.equal(this.directPageResponse.body.includes(COMPLETE_FINDING_VALUES.actualResult), false);
});

When(
  'I submit an otherwise valid finding creation request without a valid anti-CSRF token',
  async function (this: FindingBddWorld) {
    assert.ok(this.cookies && this.csrfToken && this.databaseUrl);
    const runtime = runtimeOrFail();
    const seeded = await createProjectWithSession(this.cookies, this.csrfToken, 'CSRF Finding Project');
    const fixtures = await ensureSyntheticFixtures();
    this.evidenceByTitle = new Map();
    const evidenceId = await uploadReadyScreenshot(
      this,
      this.cookies,
      this.csrfToken,
      seeded.projectId,
      'CSRF support',
      fixtures.validPng,
    );
    const body = {
      submissionId: crypto.randomUUID(),
      originSessionId: seeded.sessionId,
      ...COMPLETE_FINDING_VALUES,
      evidenceIds: [evidenceId],
    };
    const url = `/api/v1/projects/${seeded.projectId}/findings`;
    const server = runtime.app.getHttpServer();
    const cookie = serializeCookieJar(this.cookies);
    const forgedToken = crypto.randomBytes(32).toString('base64url');
    this.csrfRejections = await Promise.all([
      request(server).post(url).set('Origin', runtime.webOrigin).set('Cookie', cookie).send(body),
      request(server)
        .post(url)
        .set('Origin', runtime.webOrigin)
        .set('Cookie', cookie)
        .set('X-CSRF-Token', forgedToken)
        .send(body),
    ]);
  },
);

Then('the request is rejected without creating records', async function (this: FindingBddWorld) {
  assert.ok(this.csrfRejections && this.databaseUrl);
  for (const res of this.csrfRejections) {
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { code: 'FORBIDDEN', message: 'Access denied.' });
  }
  assert.deepEqual(await countFindingRecords(this.databaseUrl), { findings: 0, links: 0, events: 0 });
});
