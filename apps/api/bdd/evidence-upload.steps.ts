import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { After, AfterAll, Before, Given, setDefaultTimeout, Then, When } from '@cucumber/cucumber';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import sharp from 'sharp';
import request from 'supertest';
import type { Response } from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { validateApiEnv } from '../src/config/env.validation';
import { EVIDENCE_STORAGE_PORT } from '../src/evidence/evidence-storage.port';
import { EvidenceService } from '../src/evidence/evidence.service';
import { FakeEvidenceStorageAdapter } from '../src/evidence/fake-evidence-storage.adapter';
import { StorageProviderRejectedError } from '../src/evidence/r2-evidence-storage.adapter';
import { sanitizeEvidenceUrl, type EvidenceUrlMode } from '../src/evidence/url-sanitizer';

setDefaultTimeout(45_000);

interface SelectedFileFixture {
  readonly bytes: Buffer;
  readonly filename: string;
  readonly contentType: string;
}

export interface EvidenceBddWorld {
  databaseUrl?: string;
  origin?: string;
  ownerLogin?: string;
  ownerPassword?: string;
  ownerId?: string;
  cookies?: Map<string, string>;
  csrfToken?: string;
  signInForEvidence?: () => Promise<void>;
  projectsByName?: Map<string, { id: string; clientId: string; name: string }>;
  sessionsByName?: Map<string, { id: string; projectId: string; purpose: string }>;
  activeProjectId?: string;
  activeClientId?: string;
  activeSessionId?: string;
  selectedFile?: SelectedFileFixture;
  clipboardUnavailable?: boolean;
  captureFormHtml?: string;
  suppliedRawUrl?: string;
  selectedUrlMode?: EvidenceUrlMode;
  confirmedPreviewUrl?: string | null;
  outboundRequestedHosts?: string[];
  capturedLogs?: string[];
  lastResponse?: Response;
  lastEvidenceId?: string;
  lastOperationId?: string;
  originalPutCountAfterFirstAttempt?: number;
  originalOperationByteSnapshot?: {
    readonly sha256: string;
    readonly bytes: Buffer;
    readonly operationId: string;
    readonly evidenceId: string;
  };
  concurrentResponses?: Response[];
  configuredQuotaBudgetBytes?: number;
  seededDownloadEvidenceId?: string;
  seededDownloadBytes?: Buffer;
}

export interface EvidenceBddRuntime {
  app: NestExpressApplication;
  readonly apiPort: number;
  readonly webPort: number;
  readonly webOrigin: string;
  readonly webProcess: ChildProcess;
  readonly tmpRoot: string;
  readonly fakeStorageDir: string;
  readonly tempUploadDir: string;
  currentQuotaBytes: number;
}

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const PROVISION_SCRIPT = path.join(REPO_ROOT, 'scripts', 'provision-owner.ts');
const WEB_DIR = path.join(REPO_ROOT, 'apps', 'web');
const NEXT_BIN = path.join(WEB_DIR, 'node_modules', 'next', 'dist', 'bin', 'next');
export const DEFAULT_QUOTA_BYTES = 1024 * 1024 * 1024;

let evidenceRuntime: EvidenceBddRuntime | null = null;

export function getEvidenceRuntime(): EvidenceBddRuntime | null {
  return evidenceRuntime;
}
let cachedFixtures: {
  validPng: Buffer;
  validJpeg: Buffer;
  alternatePng: Buffer;
  pngOver10MiB: Buffer;
  pngOver25Mp: Buffer;
  png4MiB: Buffer;
} | null = null;

function padPngToExactSize(basePng: Buffer, targetBytes: number): Buffer {
  const iendOffset = basePng.length - 12;
  const payloadLen = targetBytes - basePng.length - 12;
  const keyword = Buffer.from('Comment\0', 'latin1');
  const filler = Buffer.alloc(payloadLen - keyword.length, 0x43);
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

export async function ensureSyntheticFixtures() {
  if (cachedFixtures) {
    return cachedFixtures;
  }
  const validPng = await sharp({
    create: { width: 64, height: 48, channels: 4, background: { r: 24, g: 120, b: 200, alpha: 1 } },
  })
    .png()
    .toBuffer();

  const validJpeg = await sharp({
    create: { width: 72, height: 54, channels: 3, background: { r: 190, g: 70, b: 40 } },
  })
    .jpeg({ quality: 90 })
    .toBuffer();

  const alternatePng = await sharp({
    create: { width: 40, height: 40, channels: 4, background: { r: 200, g: 10, b: 90, alpha: 1 } },
  })
    .png()
    .toBuffer();

  const pngOver10MiB = padPngToExactSize(validPng, 10_485_761);
  const png4MiB = padPngToExactSize(validPng, 4 * 1024 * 1024);
  const pngOver25Mp = await sharp({
    create: { width: 5001, height: 5000, channels: 3, background: { r: 15, g: 30, b: 45 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  cachedFixtures = {
    validPng,
    validJpeg,
    alternatePng,
    pngOver10MiB,
    pngOver25Mp,
    png4MiB,
  };
  return cachedFixtures;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Unable to allocate ephemeral port')));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on('error', reject);
  });
}

function updateCookieJar(
  jar: Map<string, string>,
  setCookieHeader: string | string[] | undefined,
): void {
  if (!setCookieHeader) return;
  const rawList = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const raw of rawList) {
    const [pair, ...attrs] = raw.split(';').map((part) => part.trim());
    if (!pair) continue;
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx);
    const value = pair.slice(eqIdx + 1);
    const isCleared = value === '' || attrs.some((attr) => /^max-age=0$/i.test(attr));
    if (isCleared) {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

export function serializeCookieJar(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function runProvisionCli(
  login: string,
  password: string,
  databaseUrl: string,
): Promise<{ code: number | null; stderr: string }> {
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
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
    child.stdin.end(`${password}\n`);
  });
}

async function createApiInstance(
  databaseUrl: string,
  apiPort: number,
  webOrigin: string,
  fakeStorageDir: string,
  tempUploadDir: string,
  quotaBytes: number,
): Promise<NestExpressApplication> {
  const env = validateApiEnv({
    NODE_ENV: 'test',
    API_PORT: String(apiPort),
    DATABASE_URL: databaseUrl,
    DATABASE_POOL_MAX: '5',
    POSTGRES_MAX_CONNECTIONS: '30',
    DATABASE_STATEMENT_TIMEOUT_MS: '5000',
    TRUST_PROXY: '127.0.0.1/32,::1/128',
    APP_ORIGIN: webOrigin,
    EVIDENCE_STORAGE_PROVIDER: 'fake',
    EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
    EVIDENCE_TEMP_DIR: tempUploadDir,
    EVIDENCE_QUOTA_BYTES: String(quotaBytes),
  });

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule.register(env)],
  }).compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
  configureApp(app, env, { mountSwaggerUi: false });
  await app.init();
  await app.listen(apiPort, '127.0.0.1');
  return app;
}

export async function ensureEvidenceRuntime(
  databaseUrl: string,
  quotaBytes = DEFAULT_QUOTA_BYTES,
): Promise<EvidenceBddRuntime> {
  if (evidenceRuntime) {
    if (evidenceRuntime.currentQuotaBytes !== quotaBytes) {
      await evidenceRuntime.app.close();
      evidenceRuntime.app = await createApiInstance(
        databaseUrl,
        evidenceRuntime.apiPort,
        evidenceRuntime.webOrigin,
        evidenceRuntime.fakeStorageDir,
        evidenceRuntime.tempUploadDir,
        quotaBytes,
      );
      evidenceRuntime.currentQuotaBytes = quotaBytes;
    }
    return evidenceRuntime;
  }

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qaeh-bdd-p105-'));
  const fakeStorageDir = path.join(tmpRoot, 'fake-storage');
  const tempUploadDir = path.join(tmpRoot, 'tmp-uploads');
  await fs.mkdir(fakeStorageDir, { recursive: true });
  await fs.mkdir(tempUploadDir, { recursive: true });

  const apiPort = await getFreePort();
  const webPort = await getFreePort();
  const webOrigin = `http://127.0.0.1:${webPort}`;

  const app = await createApiInstance(
    databaseUrl,
    apiPort,
    webOrigin,
    fakeStorageDir,
    tempUploadDir,
    quotaBytes,
  );

  const webProcess = spawn(
    process.execPath,
    [NEXT_BIN, 'start', '--hostname', '127.0.0.1', '--port', String(webPort)],
    {
      cwd: WEB_DIR,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
        INTERNAL_API_BASE_URL: `http://127.0.0.1:${apiPort}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let ready = false;
  for (let i = 0; i < 60; i += 1) {
    try {
      const probe = await fetch(`${webOrigin}/login`, { redirect: 'manual' });
      if (probe.status === 200) {
        ready = true;
        break;
      }
    } catch {
      // Wait for Next.js port bind.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!ready) {
    webProcess.kill('SIGTERM');
    await app.close();
    throw new Error('Timed out waiting for Next.js server in P1-05 BDD');
  }

  evidenceRuntime = {
    app,
    apiPort,
    webPort,
    webOrigin,
    webProcess,
    tmpRoot,
    fakeStorageDir,
    tempUploadDir,
    currentQuotaBytes: quotaBytes,
  };
  return evidenceRuntime;
}

export async function resetDbAndStorage(databaseUrl: string, runtime: EvidenceBddRuntime): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(
      'TRUNCATE TABLE "evidence_upload_attempts", "evidence_upload_operations", "evidence", "test_sessions", "projects", "clients", "auth_sessions", "owners" CASCADE;',
    );
  } finally {
    await client.end();
  }
  await fs.rm(runtime.fakeStorageDir, { recursive: true, force: true });
  await fs.mkdir(runtime.fakeStorageDir, { recursive: true });
  await fs.rm(runtime.tempUploadDir, { recursive: true, force: true });
  await fs.mkdir(runtime.tempUploadDir, { recursive: true });
  runtime.app
    .get<FakeEvidenceStorageAdapter>(EVIDENCE_STORAGE_PORT)
    .resetStatsForTest();
}

export async function provisionAndLoginForWorld(
  world: EvidenceBddWorld,
  runtime: EvidenceBddRuntime,
): Promise<{ jar: Map<string, string>; csrfToken: string; ownerId: string }> {
  assert.ok(world.databaseUrl && world.ownerLogin && world.ownerPassword);
  const prov = await runProvisionCli(world.ownerLogin, world.ownerPassword, world.databaseUrl);
  assert.equal(prov.code, 0, `Expected owner provisioning to succeed: ${prov.stderr}`);

  const jar = new Map<string, string>();
  const csrfRes = await request(runtime.app.getHttpServer()).get('/api/v1/auth/csrf');
  assert.equal(csrfRes.status, 200);
  updateCookieJar(jar, csrfRes.headers['set-cookie']);

  const loginRes = await request(runtime.app.getHttpServer())
    .post('/api/v1/auth/login')
    .set('Origin', runtime.webOrigin)
    .set('Cookie', serializeCookieJar(jar))
    .set('X-CSRF-Token', (csrfRes.body as { csrfToken: string }).csrfToken)
    .send({
      loginIdentifier: world.ownerLogin,
      password: world.ownerPassword,
    });
  assert.equal(loginRes.status, 200);
  updateCookieJar(jar, loginRes.headers['set-cookie']);

  return {
    jar,
    csrfToken: (loginRes.body as { csrfToken: string }).csrfToken,
    ownerId: (loginRes.body as { owner: { id: string } }).owner.id,
  };
}

Before({ tags: '(@AC02 and @S1) or @P1-05' }, async function (this: EvidenceBddWorld) {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for P1-05 BDD scenarios');
  this.databaseUrl = process.env.DATABASE_URL;
  this.ownerLogin = 'owner.p105.bdd@synthetic.invalid';
  this.ownerPassword = 'SyntheticP105Bdd!2026#Valid';
  this.cookies = new Map();
  this.csrfToken = undefined;
  this.projectsByName = new Map();
  this.sessionsByName = new Map();
  this.outboundRequestedHosts = [];
  this.capturedLogs = [];
  this.suppliedRawUrl = undefined;
  this.selectedUrlMode = undefined;
  this.confirmedPreviewUrl = undefined;
  this.selectedFile = undefined;
  this.lastResponse = undefined;
  this.lastEvidenceId = undefined;
  this.lastOperationId = undefined;

  const runtime = await ensureEvidenceRuntime(this.databaseUrl, DEFAULT_QUOTA_BYTES);
  await resetDbAndStorage(this.databaseUrl, runtime);
  try {
    runtime.app.get(EvidenceService).setFaultHooksForTest(null);
  } catch {
    // Red phase before EvidenceModule registration.
  }

  this.origin = runtime.webOrigin;
  this.signInForEvidence = async () => {
    const authed = await provisionAndLoginForWorld(this, runtime);
    this.cookies = authed.jar;
    this.csrfToken = authed.csrfToken;
    this.ownerId = authed.ownerId;
  };
});

After({ tags: '(@AC02 and @S1) or @P1-05' }, async function () {
  if (evidenceRuntime) {
    try {
      evidenceRuntime.app.get(EvidenceService).setFaultHooksForTest(null);
    } catch {
      // Ignore in red phase.
    }
  }
});

AfterAll(async function () {
  if (!evidenceRuntime) {
    return;
  }
  const rt = evidenceRuntime;
  evidenceRuntime = null;
  if (rt.webProcess.exitCode === null) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        if (rt.webProcess.pid) process.kill(rt.webProcess.pid, 'SIGKILL');
        resolve();
      }, 5000);
      rt.webProcess.once('close', () => {
        clearTimeout(t);
        resolve();
      });
      rt.webProcess.kill('SIGTERM');
    });
  }
  await rt.app.close();
  await fs.rm(rt.tmpRoot, { recursive: true, force: true });
});

Given(
  'active project {string} has session {string}',
  async function (this: EvidenceBddWorld, projectName: string, sessionPurpose: string) {
    assert.ok(evidenceRuntime && this.cookies && this.csrfToken && this.projectsByName && this.sessionsByName);

    const clientRes = await request(evidenceRuntime.app.getHttpServer())
      .post('/api/v1/clients')
      .set('Origin', evidenceRuntime.webOrigin)
      .set('Cookie', serializeCookieJar(this.cookies))
      .set('X-CSRF-Token', this.csrfToken)
      .send({ name: 'BDD Evidence Client' });
    assert.equal(clientRes.status, 201);
    const clientId = (clientRes.body as { id: string }).id;

    const projectRes = await request(evidenceRuntime.app.getHttpServer())
      .post(`/api/v1/clients/${clientId}/projects`)
      .set('Origin', evidenceRuntime.webOrigin)
      .set('Cookie', serializeCookieJar(this.cookies))
      .set('X-CSRF-Token', this.csrfToken)
      .send({ name: projectName });
    assert.equal(projectRes.status, 201);
    const projectId = (projectRes.body as { id: string }).id;

    const sessionRes = await request(evidenceRuntime.app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/sessions`)
      .set('Origin', evidenceRuntime.webOrigin)
      .set('Cookie', serializeCookieJar(this.cookies))
      .set('X-CSRF-Token', this.csrfToken)
      .send({
        purpose: sessionPurpose,
        startedAt: '2026-11-29T09:00:00Z',
      });
    assert.equal(sessionRes.status, 201);
    const sessionId = (sessionRes.body as { id: string }).id;

    this.activeClientId = clientId;
    this.activeProjectId = projectId;
    this.activeSessionId = sessionId;
    this.projectsByName.set(projectName, { id: projectId, clientId, name: projectName });
    this.sessionsByName.set(sessionPurpose, { id: sessionId, projectId, purpose: sessionPurpose });
  },
);

Given(
  'I select a valid {word} screenshot within the byte and pixel limits',
  async function (this: EvidenceBddWorld, format: string) {
    const fixtures = await ensureSyntheticFixtures();
    if (format === 'PNG') {
      this.selectedFile = {
        bytes: fixtures.validPng,
        filename: 'checkout-screen.png',
        contentType: 'image/png',
      };
    } else if (format === 'JPEG') {
      this.selectedFile = {
        bytes: fixtures.validJpeg,
        filename: 'checkout-screen.jpg',
        contentType: 'image/jpeg',
      };
    } else {
      throw new Error(`Unsupported format in step: ${format}`);
    }
  },
);

When(
  'I upload it to {string} and {string}',
  async function (this: EvidenceBddWorld, projectName: string, sessionPurpose: string) {
    assert.ok(
      evidenceRuntime &&
        this.cookies &&
        this.csrfToken &&
        this.selectedFile &&
        this.projectsByName &&
        this.sessionsByName,
    );
    const project = this.projectsByName.get(projectName);
    const session = this.sessionsByName.get(sessionPurpose);
    assert.ok(project && session);

    const res = await request(evidenceRuntime.app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', evidenceRuntime.webOrigin)
      .set('Referer', `${evidenceRuntime.webOrigin}/clients/${project.clientId}/projects/${project.id}`)
      .set('User-Agent', 'HubBrowserMustNotBeCopied/1.0')
      .set('Cookie', serializeCookieJar(this.cookies))
      .set('X-CSRF-Token', this.csrfToken)
      .field('projectId', project.id)
      .field('sessionId', session.id)
      .field('title', `${projectName} screenshot`)
      .attach('file', this.selectedFile.bytes, {
        filename: this.selectedFile.filename,
        contentType: this.selectedFile.contentType,
      });

    this.lastResponse = res;
    this.lastEvidenceId = (res.body as { id?: string }).id;
    this.lastOperationId = (res.body as { operationId?: string }).operationId;
  },
);

Then(
  'one Ready evidence record is created with kind {string}',
  async function (this: EvidenceBddWorld, expectedKind: string) {
    assert.ok(this.lastResponse && this.databaseUrl && this.activeProjectId);
    assert.equal(this.lastResponse.status, 201, `Expected 201, got ${this.lastResponse.status}`);
    assert.equal(this.lastResponse.body.state, 'Ready');
    assert.equal(this.lastResponse.body.kind, expectedKind);

    const client = new pg.Client({ connectionString: this.databaseUrl });
    await client.connect();
    try {
      const count = await client.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM "evidence" WHERE "project_id" = $1 AND "state" = 'Ready' AND "kind"::text = $2;`,
        [this.activeProjectId, expectedKind],
      );
      assert.equal(count.rows[0]?.cnt, 1);
    } finally {
      await client.end();
    }
  },
);

Then('retrieving the file returns the submitted bytes', async function (this: EvidenceBddWorld) {
  assert.ok(evidenceRuntime && this.cookies && this.lastEvidenceId && this.selectedFile);
  const res = await request(evidenceRuntime.app.getHttpServer())
    .get(`/api/v1/evidence/${this.lastEvidenceId}/content`)
    .set('Cookie', serializeCookieJar(this.cookies))
    .buffer(true)
    .parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });

  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'private, no-store, no-transform');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(Buffer.compare(res.body as Buffer, this.selectedFile.bytes), 0);
});

Then(
  'its checksum equals the SHA-256 of those submitted bytes',
  function (this: EvidenceBddWorld) {
    assert.ok(this.lastResponse && this.selectedFile);
    const expectedSha = crypto.createHash('sha256').update(this.selectedFile.bytes).digest('hex');
    assert.equal(this.lastResponse.body.sha256, expectedSha);
  },
);

Then('its project and session are retained', function (this: EvidenceBddWorld) {
  assert.ok(this.lastResponse && this.activeProjectId && this.activeSessionId);
  assert.equal(this.lastResponse.body.projectId, this.activeProjectId);
  assert.equal(this.lastResponse.body.sessionId, this.activeSessionId);
});

Then(
  'no tested-page URL or tested-browser value is invented',
  function (this: EvidenceBddWorld) {
    assert.ok(this.lastResponse);
    assert.equal(this.lastResponse.body.sanitizedUrl, null);
    assert.equal(this.lastResponse.body.pageTitle, null);
    assert.equal(this.lastResponse.body.testedBrowser, null);
  },
);

Given('clipboard image paste is unavailable in my browser', function (this: EvidenceBddWorld) {
  this.clipboardUnavailable = true;
});

When('I open the evidence capture form', async function (this: EvidenceBddWorld) {
  assert.ok(evidenceRuntime && this.cookies && this.activeClientId && this.activeProjectId);
  const pageRes = await fetch(
    `${evidenceRuntime.webOrigin}/clients/${this.activeClientId}/projects/${this.activeProjectId}`,
    {
      redirect: 'manual',
      headers: {
        cookie: `qaeh_session=${this.cookies.get('qaeh_session') ?? ''}`,
      },
    },
  );
  assert.equal(pageRes.status, 200);
  this.captureFormHtml = await pageRes.text();
});

Then('I can select and upload an image file', async function (this: EvidenceBddWorld) {
  assert.ok(
    evidenceRuntime &&
      this.captureFormHtml &&
      this.cookies &&
      this.csrfToken &&
      this.activeProjectId,
  );
  // Server-rendered HTML exposes the ordinary file chooser input even without Clipboard API.
  assert.match(this.captureFormHtml, /id="evidence-file"/);
  assert.match(this.captureFormHtml, /type="file"/);

  const fixtures = await ensureSyntheticFixtures();
  const res = await request(evidenceRuntime.app.getHttpServer())
    .post('/api/v1/evidence')
    .set('Origin', evidenceRuntime.webOrigin)
    .set('Cookie', serializeCookieJar(this.cookies))
    .set('X-CSRF-Token', this.csrfToken)
    .field('projectId', this.activeProjectId)
    .field('title', 'Fallback file chooser screenshot')
    .attach('file', fixtures.validPng, { filename: 'chooser.png', contentType: 'image/png' });

  assert.equal(res.status, 201);
  assert.equal(res.body.state, 'Ready');
});

Given('I select a PNG larger than 10485760 bytes', async function (this: EvidenceBddWorld) {
  const fixtures = await ensureSyntheticFixtures();
  this.selectedFile = {
    bytes: fixtures.pngOver10MiB,
    filename: 'too-large.png',
    contentType: 'image/png',
  };
});

Given(
  'I select a PNG whose decoded image exceeds 25 megapixels',
  async function (this: EvidenceBddWorld) {
    const fixtures = await ensureSyntheticFixtures();
    this.selectedFile = {
      bytes: fixtures.pngOver25Mp,
      filename: 'too-many-pixels.png',
      contentType: 'image/png',
    };
  },
);

Given(
  'I select an HTML file renamed with a .png extension',
  function (this: EvidenceBddWorld) {
    this.selectedFile = {
      bytes: Buffer.from('<!DOCTYPE html><html><body>not an image</body></html>', 'utf8'),
      filename: 'disguised.png',
      contentType: 'image/png',
    };
  },
);

Given('I select an SVG image', function (this: EvidenceBddWorld) {
  this.selectedFile = {
    bytes: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>',
      'utf8',
    ),
    filename: 'diagram.svg',
    contentType: 'image/svg+xml',
  };
});

Given('I select a file containing invalid image bytes', function (this: EvidenceBddWorld) {
  this.selectedFile = {
    bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xde, 0xad]),
    filename: 'corrupt.png',
    contentType: 'image/png',
  };
});

When('I submit it as screenshot evidence', async function (this: EvidenceBddWorld) {
  assert.ok(
    evidenceRuntime &&
      this.cookies &&
      this.csrfToken &&
      this.activeProjectId &&
      this.selectedFile,
  );
  this.lastResponse = await request(evidenceRuntime.app.getHttpServer())
    .post('/api/v1/evidence')
    .set('Origin', evidenceRuntime.webOrigin)
    .set('Cookie', serializeCookieJar(this.cookies))
    .set('X-CSRF-Token', this.csrfToken)
    .field('projectId', this.activeProjectId)
    .field('title', 'Rejected invalid screenshot')
    .attach('file', this.selectedFile.bytes, {
      filename: this.selectedFile.filename,
      contentType: this.selectedFile.contentType,
    });
});

Then('validation rejects the submission with a useful error', function (this: EvidenceBddWorld) {
  assert.ok(this.lastResponse);
  assert.ok(
    this.lastResponse.status === 400 || this.lastResponse.status === 413,
    `Expected 400 or 413 validation failure, got ${this.lastResponse.status}`,
  );
  assert.equal(typeof this.lastResponse.body.code, 'string');
  assert.equal(typeof this.lastResponse.body.message, 'string');
  assert.ok(this.lastResponse.body.message.length > 0);
});

Then('no provider upload is started', function (this: EvidenceBddWorld) {
  assert.ok(evidenceRuntime);
  const fakeStorage = evidenceRuntime.app.get<
    FakeEvidenceStorageAdapter & { getStatsForTest?: () => { putCalls: number } }
  >(EVIDENCE_STORAGE_PORT);
  assert.ok(typeof fakeStorage.getStatsForTest === 'function');
  assert.equal(fakeStorage.getStatsForTest().putCalls, 0);
});

Then('no Ready evidence record is created', async function (this: EvidenceBddWorld) {
  assert.ok(this.databaseUrl && this.activeProjectId);
  const client = new pg.Client({ connectionString: this.databaseUrl });
  await client.connect();
  try {
    const res = await client.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM "evidence" WHERE "project_id" = $1 AND "state" = 'Ready';`,
      [this.activeProjectId],
    );
    assert.equal(res.rows[0]?.cnt, 0);
  } finally {
    await client.end();
  }
});

Given('I supply URL {string}', function (this: EvidenceBddWorld, rawUrl: string) {
  this.suppliedRawUrl = rawUrl;
  this.selectedUrlMode = 'full_path';
});

async function submitValidScreenshotWithCurrentUrlContext(world: EvidenceBddWorld): Promise<void> {
  assert.ok(
    evidenceRuntime &&
      world.cookies &&
      world.csrfToken &&
      world.activeProjectId &&
      world.activeSessionId &&
      world.outboundRequestedHosts &&
      world.capturedLogs,
  );
  const fixtures = await ensureSyntheticFixtures();

  const origFetch = globalThis.fetch;
  const origHttpReq = http.request;
  const origHttpsReq = https.request;

  const recordTarget = (target: unknown) => {
    const str =
      target instanceof URL
        ? target.hostname
        : typeof target === 'string'
          ? (() => {
              try {
                return new URL(target).hostname;
              } catch {
                return target;
              }
            })()
          : typeof target === 'object' && target !== null && 'hostname' in target
            ? String((target as { hostname?: unknown }).hostname ?? '')
            : '';
    if (str && str !== '127.0.0.1' && str !== 'localhost') {
      world.outboundRequestedHosts!.push(str);
    }
  };

  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    recordTarget(typeof input === 'string' || input instanceof URL ? input : input.url);
    return origFetch(input, init);
  }) as typeof fetch;
  (http as { request: typeof http.request }).request = ((...args: unknown[]) => {
    recordTarget(args[0]);
    return (origHttpReq as (...a: unknown[]) => ReturnType<typeof http.request>)(...args);
  }) as typeof http.request;
  (https as { request: typeof https.request }).request = ((...args: unknown[]) => {
    recordTarget(args[0]);
    return (origHttpsReq as (...a: unknown[]) => ReturnType<typeof https.request>)(...args);
  }) as typeof https.request;

  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    world.capturedLogs!.push(String(chunk));
    return (origStdoutWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    world.capturedLogs!.push(String(chunk));
    return (origStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;

  try {
    const req = request(evidenceRuntime.app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', evidenceRuntime.webOrigin)
      .set('Cookie', serializeCookieJar(world.cookies))
      .set('X-CSRF-Token', world.csrfToken)
      .field('projectId', world.activeProjectId)
      .field('sessionId', world.activeSessionId)
      .field('title', 'Context screenshot');

    if (world.suppliedRawUrl) {
      req.field('sourceUrl', world.suppliedRawUrl);
      req.field('urlMode', world.selectedUrlMode ?? 'full_path');
      if (world.confirmedPreviewUrl) {
        req.field('confirmedSanitizedUrl', world.confirmedPreviewUrl);
      }
    }

    req.attach('file', fixtures.validPng, {
      filename: 'context.png',
      contentType: 'image/png',
    });

    world.lastResponse = await req;
    world.lastEvidenceId = (world.lastResponse.body as { id?: string }).id;
  } finally {
    globalThis.fetch = origFetch;
    (http as { request: typeof http.request }).request = origHttpReq;
    (https as { request: typeof https.request }).request = origHttpsReq;
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
  }
}

When('I confirm the preview and upload a valid screenshot', async function (this: EvidenceBddWorld) {
  assert.ok(this.suppliedRawUrl);
  this.confirmedPreviewUrl = sanitizeEvidenceUrl(
    this.suppliedRawUrl,
    this.selectedUrlMode ?? 'full_path',
  );
  await submitValidScreenshotWithCurrentUrlContext(this);
});

When('I choose origin-only context and confirm the preview', function (this: EvidenceBddWorld) {
  assert.ok(this.suppliedRawUrl);
  this.selectedUrlMode = 'origin_only';
  this.confirmedPreviewUrl = sanitizeEvidenceUrl(this.suppliedRawUrl, 'origin_only');
});

When('I upload a valid screenshot', async function (this: EvidenceBddWorld) {
  await submitValidScreenshotWithCurrentUrlContext(this);
});

Then('the saved URL is {string}', async function (this: EvidenceBddWorld, expectedUrl: string) {
  assert.ok(this.lastResponse && this.databaseUrl && this.lastEvidenceId);
  assert.equal(this.lastResponse.status, 201);
  assert.equal(this.lastResponse.body.sanitizedUrl, expectedUrl);

  const client = new pg.Client({ connectionString: this.databaseUrl });
  await client.connect();
  try {
    const row = await client.query<{ sanitized_url: string | null }>(
      'SELECT "sanitized_url" FROM "evidence" WHERE "id" = $1;',
      [this.lastEvidenceId],
    );
    assert.equal(row.rows[0]?.sanitized_url, expectedUrl);
  } finally {
    await client.end();
  }
});

Then(
  'the username, password, query and fragment are absent from stored context and logs',
  async function (this: EvidenceBddWorld) {
    assert.ok(this.databaseUrl && this.lastEvidenceId && this.capturedLogs && this.lastResponse);
    const client = new pg.Client({ connectionString: this.databaseUrl });
    await client.connect();
    try {
      const dbDump = await client.query('SELECT * FROM "evidence" WHERE "id" = $1;', [
        this.lastEvidenceId,
      ]);
      const combined = `${JSON.stringify(dbDump.rows)} ${JSON.stringify(this.lastResponse.body)} ${this.capturedLogs.join(' ')}`;
      for (const forbidden of ['user:secret', 'token=secret', 'customer=123', '#session']) {
        assert.equal(
          combined.includes(forbidden),
          false,
          `Forbidden URL part "${forbidden}" leaked into persistence or logs`,
        );
      }
    } finally {
      await client.end();
    }
  },
);

Then(
  'the sensitive path is absent from stored context and logs',
  async function (this: EvidenceBddWorld) {
    assert.ok(this.databaseUrl && this.lastEvidenceId && this.capturedLogs && this.lastResponse);
    const client = new pg.Client({ connectionString: this.databaseUrl });
    await client.connect();
    try {
      const dbDump = await client.query('SELECT * FROM "evidence" WHERE "id" = $1;', [
        this.lastEvidenceId,
      ]);
      const combined = `${JSON.stringify(dbDump.rows)} ${JSON.stringify(this.lastResponse.body)} ${this.capturedLogs.join(' ')}`;
      assert.equal(combined.includes('private-person'), false);
      assert.equal(combined.includes('/customers/'), false);
    } finally {
      await client.end();
    }
  },
);

Then('the source URL is not fetched', function (this: EvidenceBddWorld) {
  assert.ok(this.outboundRequestedHosts);
  assert.deepEqual(this.outboundRequestedHosts, []);
});

Given('the storage provider will reject the first upload attempt', function () {
  assert.ok(evidenceRuntime);
  const fakeStorage = evidenceRuntime.app.get<
    FakeEvidenceStorageAdapter & {
      injectFault: (plan: { failNextPutOnce?: number }) => void;
    }
  >(EVIDENCE_STORAGE_PORT);
  fakeStorage.injectFault({ failNextPutOnce: 1 });
});

When('I submit a valid screenshot', async function (this: EvidenceBddWorld) {
  assert.ok(evidenceRuntime && this.cookies && this.csrfToken && this.activeProjectId);
  const fixtures = await ensureSyntheticFixtures();
  this.selectedFile = {
    bytes: fixtures.validPng,
    filename: 'recoverable.png',
    contentType: 'image/png',
  };
  const res = await request(evidenceRuntime.app.getHttpServer())
    .post('/api/v1/evidence')
    .set('Origin', evidenceRuntime.webOrigin)
    .set('Cookie', serializeCookieJar(this.cookies))
    .set('X-CSRF-Token', this.csrfToken)
    .field('projectId', this.activeProjectId)
    .field('title', 'Recoverable screenshot')
    .attach('file', fixtures.validPng, {
      filename: 'recoverable.png',
      contentType: 'image/png',
    });

  this.lastResponse = res;
  this.lastEvidenceId = (res.body as { evidenceId?: string; id?: string }).evidenceId ?? res.body.id;
  this.lastOperationId = (res.body as { operationId?: string }).operationId;
});

Then('the evidence is not Ready or linkable', async function (this: EvidenceBddWorld) {
  assert.ok(this.lastResponse && this.databaseUrl && this.lastEvidenceId);
  assert.equal(this.lastResponse.status, 503);
  const client = new pg.Client({ connectionString: this.databaseUrl });
  await client.connect();
  try {
    const row = await client.query<{ state: string }>(
      'SELECT "state"::text AS state FROM "evidence" WHERE "id" = $1;',
      [this.lastEvidenceId],
    );
    assert.ok(row.rows[0]?.state === 'Failed' || row.rows[0]?.state === 'Pending');
  } finally {
    await client.end();
  }
});

Then('I see a retry action', async function (this: EvidenceBddWorld) {
  assert.ok(
    evidenceRuntime &&
      this.lastOperationId &&
      this.cookies &&
      this.activeClientId &&
      this.activeProjectId,
  );
  // Operation ID is returned by the API AND rendered in the Next.js project page recovery list!
  assert.match(this.lastOperationId, /^[0-9a-f-]{36}$/i);

  const pageRes = await fetch(
    `${evidenceRuntime.webOrigin}/clients/${this.activeClientId}/projects/${this.activeProjectId}`,
    {
      redirect: 'manual',
      headers: {
        cookie: `qaeh_session=${this.cookies.get('qaeh_session') ?? ''}`,
      },
    },
  );
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.match(html, /Retry upload/i);
});

When(
  'storage becomes available and I retry the same operation with the same file',
  async function (this: EvidenceBddWorld) {
    assert.ok(
      evidenceRuntime &&
        this.cookies &&
        this.csrfToken &&
        this.lastOperationId &&
        this.selectedFile,
    );
    this.lastResponse = await request(evidenceRuntime.app.getHttpServer())
      .post(`/api/v1/evidence/operations/${this.lastOperationId}/retry`)
      .set('Origin', evidenceRuntime.webOrigin)
      .set('Cookie', serializeCookieJar(this.cookies))
      .set('X-CSRF-Token', this.csrfToken)
      .attach('file', this.selectedFile.bytes, {
        filename: this.selectedFile.filename,
        contentType: this.selectedFile.contentType,
      });
  },
);

Then(
  'exactly one Ready evidence record and one stored file exist for that operation',
  async function (this: EvidenceBddWorld) {
    assert.ok(evidenceRuntime && this.databaseUrl && this.lastOperationId && this.lastResponse);
    assert.equal(this.lastResponse.status, 200);
    assert.equal(this.lastResponse.body.state, 'Ready');

    const client = new pg.Client({ connectionString: this.databaseUrl });
    await client.connect();
    try {
      const rows = await client.query<{
        evidence_id: string;
        storage_key: string;
        state: string;
      }>(
        `SELECT op."evidence_id", op."storage_key", e."state"::text AS state
         FROM "evidence_upload_operations" op
         JOIN "evidence" e ON e."id" = op."evidence_id"
         WHERE op."id" = $1;`,
        [this.lastOperationId],
      );
      assert.equal(rows.rows.length, 1);
      assert.equal(rows.rows[0]?.state, 'Ready');

      const allEvidence = await client.query<{ cnt: number }>(
        'SELECT count(*)::int AS cnt FROM "evidence";',
      );
      assert.equal(allEvidence.rows[0]?.cnt, 1);

      const fakeStorage = evidenceRuntime.app.get<
        FakeEvidenceStorageAdapter & { listStoredKeysForTest?: () => Promise<string[]> }
      >(EVIDENCE_STORAGE_PORT);
      assert.ok(typeof fakeStorage.listStoredKeysForTest === 'function');
      const storedKeys = await fakeStorage.listStoredKeysForTest();
      assert.deepEqual(storedKeys, [rows.rows[0]!.storage_key]);
    } finally {
      await client.end();
    }
  },
);

Given('the provider will store the file but the first database finalization will fail', function () {
  assert.ok(evidenceRuntime);
  const evidenceService = evidenceRuntime.app.get(EvidenceService);
  let failOnce = true;
  evidenceService.setFaultHooksForTest({
    onBeforeFinalizeReady: () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('Simulated DB finalization failure');
      }
    },
  });
});

When(
  'I retry the same operation after database recovery',
  async function (this: EvidenceBddWorld) {
    assert.ok(evidenceRuntime && this.cookies && this.csrfToken);
    // Note: prior step `When I upload a valid screenshot` submitted the initial attempt and hit the DB failure.
    assert.ok(this.lastResponse);
    assert.equal(this.lastResponse.status, 503);
    const opId = (this.lastResponse.body as { operationId?: string }).operationId;
    assert.ok(opId);
    this.lastOperationId = opId;

    const fakeStorage = evidenceRuntime.app.get<
      FakeEvidenceStorageAdapter & { getStatsForTest?: () => { putCalls: number } }
    >(EVIDENCE_STORAGE_PORT);
    this.originalPutCountAfterFirstAttempt = fakeStorage.getStatsForTest?.().putCalls ?? 0;

    const fixtures = await ensureSyntheticFixtures();
    this.lastResponse = await request(evidenceRuntime.app.getHttpServer())
      .post(`/api/v1/evidence/operations/${opId}/retry`)
      .set('Origin', evidenceRuntime.webOrigin)
      .set('Cookie', serializeCookieJar(this.cookies))
      .set('X-CSRF-Token', this.csrfToken)
      .attach('file', fixtures.validPng, {
        filename: 'context.png',
        contentType: 'image/png',
      });
  },
);

Then('the original provider file is reconciled', function (this: EvidenceBddWorld) {
  assert.ok(evidenceRuntime && this.originalPutCountAfterFirstAttempt !== undefined);
  const fakeStorage = evidenceRuntime.app.get<
    FakeEvidenceStorageAdapter & {
      getStatsForTest?: () => { putCalls: number; locateCalls: number };
    }
  >(EVIDENCE_STORAGE_PORT);
  const stats = fakeStorage.getStatsForTest!();
  // Retry located and reconciled the already-uploaded object without performing a second PUT!
  assert.equal(stats.putCalls, this.originalPutCountAfterFirstAttempt);
  assert.ok(stats.locateCalls >= 1);
});

Given(
  'an upload operation was created for one screenshot',
  async function (this: EvidenceBddWorld) {
    assert.ok(evidenceRuntime && this.cookies && this.csrfToken && this.activeProjectId);
    const fixtures = await ensureSyntheticFixtures();
    const fakeStorage = evidenceRuntime.app.get<
      FakeEvidenceStorageAdapter & {
        injectFault: (plan: { onPutOnce?: () => Promise<void> }) => void;
      }
    >(EVIDENCE_STORAGE_PORT);

    // Fail first DB finalization so a stored file + Pending/Failed operation exist for that screenshot!
    let failOnce = true;
    evidenceRuntime.app.get(EvidenceService).setFaultHooksForTest({
      onBeforeFinalizeReady: () => {
        if (failOnce) {
          failOnce = false;
          throw new Error('Simulated DB failure leaving stored file');
        }
      },
    });
    void fakeStorage;

    const res = await request(evidenceRuntime.app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', evidenceRuntime.webOrigin)
      .set('Cookie', serializeCookieJar(this.cookies))
      .set('X-CSRF-Token', this.csrfToken)
      .field('projectId', this.activeProjectId)
      .field('title', 'Original immutable screenshot')
      .attach('file', fixtures.validPng, {
        filename: 'original.png',
        contentType: 'image/png',
      });

    assert.equal(res.status, 503);
    this.originalOperationByteSnapshot = {
      sha256: crypto.createHash('sha256').update(fixtures.validPng).digest('hex'),
      bytes: fixtures.validPng,
      operationId: res.body.operationId as string,
      evidenceId: res.body.evidenceId as string,
    };
  },
);

When(
  'I retry its operation ID with different file bytes',
  async function (this: EvidenceBddWorld) {
    assert.ok(
      evidenceRuntime &&
        this.cookies &&
        this.csrfToken &&
        this.originalOperationByteSnapshot,
    );
    const fixtures = await ensureSyntheticFixtures();
    this.lastResponse = await request(evidenceRuntime.app.getHttpServer())
      .post(`/api/v1/evidence/operations/${this.originalOperationByteSnapshot.operationId}/retry`)
      .set('Origin', evidenceRuntime.webOrigin)
      .set('Cookie', serializeCookieJar(this.cookies))
      .set('X-CSRF-Token', this.csrfToken)
      .attach('file', fixtures.alternatePng, {
        filename: 'different.png',
        contentType: 'image/png',
      });
  },
);

Then('the retry is rejected', function (this: EvidenceBddWorld) {
  assert.ok(this.lastResponse);
  assert.equal(this.lastResponse.status, 409);
  assert.equal(this.lastResponse.body.code, 'CONTENT_IDENTITY_MISMATCH');
});

Then(
  'the original operation and file remain unchanged',
  async function (this: EvidenceBddWorld) {
    assert.ok(
      evidenceRuntime &&
        this.databaseUrl &&
        this.originalOperationByteSnapshot,
    );
    const client = new pg.Client({ connectionString: this.databaseUrl });
    await client.connect();
    try {
      const opRow = await client.query<{
        validated_sha256: string;
        validated_byte_size: number;
        storage_key: string;
      }>(
        'SELECT "validated_sha256", "validated_byte_size", "storage_key" FROM "evidence_upload_operations" WHERE "id" = $1;',
        [this.originalOperationByteSnapshot.operationId],
      );
      assert.equal(opRow.rows[0]?.validated_sha256, this.originalOperationByteSnapshot.sha256);
      assert.equal(
        opRow.rows[0]?.validated_byte_size,
        this.originalOperationByteSnapshot.bytes.length,
      );

      const fakeStorage = evidenceRuntime.app.get<FakeEvidenceStorageAdapter>(
        EVIDENCE_STORAGE_PORT,
      );
      const stream = await fakeStorage.read(opRow.rows[0]!.storage_key);
      const chunks: Buffer[] = [];
      for await (const c of stream) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      assert.equal(Buffer.compare(Buffer.concat(chunks), this.originalOperationByteSnapshot.bytes), 0);
    } finally {
      await client.end();
    }
  },
);

Given(
  'only 6 MiB of the configured storage budget remains unreserved',
  async function (this: EvidenceBddWorld) {
    assert.ok(this.databaseUrl);
    const sixMiB = 6 * 1024 * 1024;
    this.configuredQuotaBudgetBytes = sixMiB;
    const runtime = await ensureEvidenceRuntime(this.databaseUrl, sixMiB);

    // Re-authenticate against restarted API instance while preserving seeded DB state.
    const jar = new Map<string, string>();
    const csrfRes = await request(runtime.app.getHttpServer()).get('/api/v1/auth/csrf');
    updateCookieJar(jar, csrfRes.headers['set-cookie']);
    const loginRes = await request(runtime.app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', runtime.webOrigin)
      .set('Cookie', serializeCookieJar(jar))
      .set('X-CSRF-Token', (csrfRes.body as { csrfToken: string }).csrfToken)
      .send({
        loginIdentifier: this.ownerLogin,
        password: this.ownerPassword,
      });
    assert.equal(loginRes.status, 200);
    updateCookieJar(jar, loginRes.headers['set-cookie']);
    this.cookies = jar;
    this.csrfToken = (loginRes.body as { csrfToken: string }).csrfToken;
  },
);

When('two uploads of 4 MiB are submitted concurrently', async function (this: EvidenceBddWorld) {
  assert.ok(evidenceRuntime && this.cookies && this.csrfToken && this.activeProjectId);
  const fixtures = await ensureSyntheticFixtures();

  const [res1, res2] = await Promise.all([
    request(evidenceRuntime.app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', evidenceRuntime.webOrigin)
      .set('Cookie', serializeCookieJar(this.cookies))
      .set('X-CSRF-Token', this.csrfToken)
      .field('projectId', this.activeProjectId)
      .field('title', 'Concurrent 4 MiB upload A')
      .attach('file', fixtures.png4MiB, { filename: '4mib-a.png', contentType: 'image/png' }),
    request(evidenceRuntime.app.getHttpServer())
      .post('/api/v1/evidence')
      .set('Origin', evidenceRuntime.webOrigin)
      .set('Cookie', serializeCookieJar(this.cookies))
      .set('X-CSRF-Token', this.csrfToken)
      .field('projectId', this.activeProjectId)
      .field('title', 'Concurrent 4 MiB upload B')
      .attach('file', fixtures.png4MiB, { filename: '4mib-b.png', contentType: 'image/png' }),
  ]);

  this.concurrentResponses = [res1, res2];
});

Then('no more than one upload reserves space and proceeds', function (this: EvidenceBddWorld) {
  assert.ok(this.concurrentResponses && this.concurrentResponses.length === 2);
  const succeeded = this.concurrentResponses.filter((r) => r.status === 201);
  assert.ok(succeeded.length <= 1, `Expected <= 1 success, got ${succeeded.length}`);
  assert.equal(succeeded.length, 1);
});

Then(
  'the other receives a quota or in-flight-operation error',
  function (this: EvidenceBddWorld) {
    assert.ok(this.concurrentResponses);
    const failed = this.concurrentResponses.filter((r) => r.status !== 201);
    assert.equal(failed.length, 1);
    assert.ok(
      failed[0]!.status === 409 || failed[0]!.status === 413 || failed[0]!.status === 429,
      `Expected 409/413/429 quota or in-flight error, got ${failed[0]!.status}`,
    );
  },
);

Then(
  'used storage plus reservations does not exceed the budget',
  async function (this: EvidenceBddWorld) {
    assert.ok(evidenceRuntime && this.ownerId && this.configuredQuotaBudgetBytes);
    const snapshot = await evidenceRuntime.app.get(EvidenceService).getOwnerQuotaSnapshot({
      ownerId: this.ownerId,
      sessionId: 'bdd-check',
      loginIdentifier: this.ownerLogin!,
      timezone: 'Europe/Bratislava',
    });
    assert.ok(snapshot.usedBytes + snapshot.reservedBytes <= this.configuredQuotaBudgetBytes);
    assert.equal(snapshot.usedBytes, 4 * 1024 * 1024);
  },
);

When('I request a valid private evidence download URL', async function (this: EvidenceBddWorld) {
  assert.ok(evidenceRuntime && this.databaseUrl);
  const fixtures = await ensureSyntheticFixtures();

  // Seed a real Ready screenshot as the owner, then request its content anonymously.
  const ownerAuth = await provisionAndLoginForWorld(this, evidenceRuntime);
  const clientRes = await request(evidenceRuntime.app.getHttpServer())
    .post('/api/v1/clients')
    .set('Origin', evidenceRuntime.webOrigin)
    .set('Cookie', serializeCookieJar(ownerAuth.jar))
    .set('X-CSRF-Token', ownerAuth.csrfToken)
    .send({ name: 'Confidential Evidence Client' });
  assert.equal(clientRes.status, 201);

  const projectRes = await request(evidenceRuntime.app.getHttpServer())
    .post(`/api/v1/clients/${(clientRes.body as { id: string }).id}/projects`)
    .set('Origin', evidenceRuntime.webOrigin)
    .set('Cookie', serializeCookieJar(ownerAuth.jar))
    .set('X-CSRF-Token', ownerAuth.csrfToken)
    .send({ name: 'Confidential Evidence Project' });
  assert.equal(projectRes.status, 201);

  const uploadRes = await request(evidenceRuntime.app.getHttpServer())
    .post('/api/v1/evidence')
    .set('Origin', evidenceRuntime.webOrigin)
    .set('Cookie', serializeCookieJar(ownerAuth.jar))
    .set('X-CSRF-Token', ownerAuth.csrfToken)
    .field('projectId', (projectRes.body as { id: string }).id)
    .field('title', 'Private screenshot')
    .attach('file', fixtures.validPng, { filename: 'private.png', contentType: 'image/png' });
  assert.equal(uploadRes.status, 201);

  this.seededDownloadEvidenceId = uploadRes.body.id as string;
  this.seededDownloadBytes = fixtures.validPng;

  // Anonymous request with empty cookie jar!
  this.lastResponse = await request(evidenceRuntime.app.getHttpServer()).get(
    `/api/v1/evidence/${this.seededDownloadEvidenceId}/content`,
  );
  void StorageProviderRejectedError;
});

Then(
  'I receive an unauthorized response with no evidence bytes',
  function (this: EvidenceBddWorld) {
    assert.ok(this.lastResponse && this.seededDownloadBytes);
    assert.equal(this.lastResponse.status, 401);
    assert.deepEqual(this.lastResponse.body, {
      code: 'UNAUTHORIZED',
      message: 'Authentication is required.',
    });
    assert.equal(this.lastResponse.headers['cache-control'], 'private, no-store, no-transform');
    assert.equal(this.lastResponse.headers['x-content-type-options'], 'nosniff');
    const rawText = this.lastResponse.text ?? '';
    assert.equal(rawText.includes('PNG'), false);
  },
);

Then(
  'I am not redirected to a publicly accessible provider file',
  function (this: EvidenceBddWorld) {
    assert.ok(this.lastResponse);
    assert.equal(this.lastResponse.headers['location'], undefined);
    assert.ok(this.lastResponse.status < 300 || this.lastResponse.status >= 400);
    const serialized = JSON.stringify(this.lastResponse.body);
    assert.equal(serialized.includes('r2.cloudflarestorage.com'), false);
    assert.equal(serialized.includes('r2.dev'), false);
  },
);
