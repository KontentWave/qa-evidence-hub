import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = path.join(repoRoot, 'apps', 'api');
const apiRequire = createRequire(path.join(apiDir, 'package.json'));
const reconcileScript = path.join(repoRoot, 'scripts', 'reconcile-evidence.ts');
const provisionScript = path.join(repoRoot, 'scripts', 'provision-owner.ts');
const testDbScript = path.join(repoRoot, 'scripts', 'test-db.sh');
const cleanupBarrierPreload = path.join(repoRoot, 'scripts', 'reconcile-evidence.cleanup-barrier.mjs');
const tscBin = path.join(apiDir, 'node_modules', 'typescript', 'bin', 'tsc');

let apiBuild = null;
function buildApiOnce() {
  apiBuild ??= execFileAsync(process.execPath, [tscBin, '-p', 'tsconfig.build.json'], {
    cwd: apiDir,
  });
  return apiBuild;
}

function fileExists(filePath) {
  return fs.access(filePath).then(
    () => true,
    () => false,
  );
}

async function waitForFile(filePath, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fileExists(filePath)) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${path.basename(filePath)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function runReconcileCli(args, extraEnv = {}, nodeArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, reconcileScript, ...args], {
      cwd: repoRoot,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function runProvisionCli(login, password, databaseUrl) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [provisionScript, 'provision', '--login', login, '--password-stdin'],
      {
        cwd: repoRoot,
        env: { ...process.env, DATABASE_URL: databaseUrl },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`provision-owner exited ${code}: ${stderr}`));
    });
    child.stdin.end(`${password}\n`);
  });
}

function applySetCookies(jar, setCookieHeaders) {
  for (const raw of setCookieHeaders) {
    const [pair, ...attrs] = raw.split(';').map((s) => s.trim());
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const key = pair.slice(0, eq);
    const val = pair.slice(eq + 1);
    if (val === '' || attrs.some((a) => /^max-age=0$/i.test(a))) {
      jar.delete(key);
    } else {
      jar.set(key, val);
    }
  }
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

test('reconcile-evidence.ts prints usage on --help and rejects invalid flags or malformed UUIDs', async () => {
  const helpOut = await runReconcileCli(['--help']);
  assert.equal(helpOut.code, 1);
  assert.match(helpOut.stderr, /Usage:\s+node scripts\/reconcile-evidence\.ts/);

  const badFlag = await runReconcileCli(['--unknown-option']);
  assert.equal(badFlag.code, 1);
  assert.match(badFlag.stderr, /Unrecognized CLI option/);

  const badUuid = await runReconcileCli(['--operation-id', 'not-a-uuid']);
  assert.equal(badUuid.code, 1);
  assert.match(badUuid.stderr, /--operation-id requires a valid UUID/);

  const missingDb = await runReconcileCli(['--dry-run'], { DATABASE_URL: '' });
  assert.equal(missingDb.code, 1);
  assert.match(missingDb.stderr, /DATABASE_URL/);
});

// Boots the built API against a disposable PostgreSQL, a private staging directory and fake storage, and signs in.
async function startCliHarness(t) {
  await buildApiOnce();

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qaeh-rec-cli-'));
  const tempUploadDir = path.join(tmpRoot, 'staging');
  const fakeStorageDir = path.join(tmpRoot, 'fake-storage');
  await fs.mkdir(tempUploadDir, { recursive: true, mode: 0o700 });

  const pg = apiRequire('pg');
  const sharp = apiRequire('sharp');
  apiRequire('reflect-metadata');
  const { NestFactory } = apiRequire('@nestjs/core');
  const { AppModule } = apiRequire(path.join(apiDir, 'dist/app.module.js'));
  const { configureApp } = apiRequire(path.join(apiDir, 'dist/app.setup.js'));
  const { validateApiEnv } = apiRequire(path.join(apiDir, 'dist/config/env.validation.js'));
  const { EvidenceValidator } = apiRequire(path.join(apiDir, 'dist/evidence/evidence-validator.js'));
  const { EVIDENCE_STORAGE_PORT } = apiRequire(
    path.join(apiDir, 'dist/evidence/evidence-storage.port.js'),
  );

  let databaseUrl = process.env.DATABASE_URL ?? '';
  let managedRunId = null;

  let app = null;
  let pgClient = null;
  t.after(async () => {
    if (app) {
      await app.close().catch(() => undefined);
    }
    if (pgClient) {
      await pgClient.end().catch(() => undefined);
    }
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    if (managedRunId) {
      await execFileAsync('bash', [testDbScript, 'down'], {
        cwd: repoRoot,
        env: { ...process.env, TEST_RUN_ID: managedRunId },
      }).catch(() => undefined);
    }
  });

  if (!databaseUrl) {
    managedRunId = `reccli_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    await execFileAsync('bash', [testDbScript, 'up'], {
      cwd: repoRoot,
      env: { ...process.env, TEST_RUN_ID: managedRunId },
    });
    const resetOut = await execFileAsync('bash', [testDbScript, 'reset'], {
      cwd: repoRoot,
      env: { ...process.env, TEST_RUN_ID: managedRunId },
    });
    databaseUrl = resetOut.stdout.trim();
  } else {
    const prismaBin = path.join(apiDir, 'node_modules', 'prisma', 'build', 'index.js');
    await execFileAsync(process.execPath, [prismaBin, 'migrate', 'deploy'], {
      cwd: apiDir,
      env: { ...process.env, DATABASE_URL: databaseUrl },
    });
  }

  pgClient = new pg.Client({ connectionString: databaseUrl });
  pgClient.on('error', () => undefined);
  await pgClient.connect();
  await pgClient.query(
    'TRUNCATE TABLE "evidence_upload_attempts", "evidence_upload_operations", "evidence", "test_sessions", "projects", "clients", "auth_sessions", "owners" CASCADE;',
  );

  const ownerLogin = 'owner.reconcile.cli@synthetic.invalid';
  const ownerPassword = 'SyntheticCliReconcile!2026#Pass';
  await runProvisionCli(ownerLogin, ownerPassword, databaseUrl);

  const appOrigin = 'http://127.0.0.1:8080';
  const env = validateApiEnv({
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    DATABASE_POOL_MAX: '4',
    POSTGRES_MAX_CONNECTIONS: '30',
    DATABASE_STATEMENT_TIMEOUT_MS: '5000',
    TRUST_PROXY: '127.0.0.1/32,::1/128',
    APP_ORIGIN: appOrigin,
    EVIDENCE_STORAGE_PROVIDER: 'fake',
    EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
    EVIDENCE_TEMP_DIR: tempUploadDir,
  });

  app = await NestFactory.create(AppModule.register(env), { logger: false });
  configureApp(app, env, { mountSwaggerUi: false });
  await app.listen(0, '127.0.0.1');
  const addr = app.getHttpServer().address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const jar = new Map();
  const csrfRes = await fetch(`${baseUrl}/api/v1/auth/csrf`);
  applySetCookies(jar, csrfRes.headers.getSetCookie());
  const { csrfToken: preLoginCsrf } = await csrfRes.json();

  const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: appOrigin,
      cookie: cookieHeader(jar),
      'x-csrf-token': preLoginCsrf,
    },
    body: JSON.stringify({ loginIdentifier: ownerLogin, password: ownerPassword }),
  });
  assert.equal(loginRes.status, 200);
  applySetCookies(jar, loginRes.headers.getSetCookie());
  const loginBody = await loginRes.json();
  const csrfToken = loginBody.csrfToken;
  const ownerId = loginBody.owner.id;

  const clientRes = await fetch(`${baseUrl}/api/v1/clients`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: appOrigin,
      cookie: cookieHeader(jar),
      'x-csrf-token': csrfToken,
    },
    body: JSON.stringify({ name: 'CLI Reconcile Client' }),
  });
  const { id: clientId } = await clientRes.json();

  const projectRes = await fetch(`${baseUrl}/api/v1/clients/${clientId}/projects`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: appOrigin,
      cookie: cookieHeader(jar),
      'x-csrf-token': csrfToken,
    },
    body: JSON.stringify({ name: 'CLI Reconcile Project' }),
  });
  const { id: projectId } = await projectRes.json();

  const validPng = await sharp({
    create: { width: 40, height: 30, channels: 4, background: { r: 22, g: 130, b: 88, alpha: 1 } },
  })
    .png()
    .toBuffer();

  const validator = app.get(EvidenceValidator);
  const origValidate = validator.validateScreenshotFile.bind(validator);
  const storage = app.get(EVIDENCE_STORAGE_PORT);

  return {
    tmpRoot,
    tempUploadDir,
    fakeStorageDir,
    databaseUrl,
    pgClient,
    appOrigin,
    baseUrl,
    jar,
    csrfToken,
    ownerId,
    projectId,
    validPng,
    validator,
    origValidate,
    storage,
  };
}

test('built reconcile-evidence.ts keeps --dry-run read-only across startup and protects active staged uploads on mutating runs', async (t) => {
  const {
    tempUploadDir,
    fakeStorageDir,
    databaseUrl,
    pgClient,
    appOrigin,
    baseUrl,
    jar,
    csrfToken,
    ownerId,
    projectId,
    validPng,
    validator,
    origValidate,
  } = await startCliHarness(t);

  // 1. Pause synthetic upload #1 with staged bytes, seed an expired PreReceipt row, and run CLI with --dry-run --json.
  let notifyStaged1;
  const staged1Reached = new Promise((resolve) => {
    notifyStaged1 = resolve;
  });
  let releaseStaged1;
  const gateStaged1 = new Promise((resolve) => {
    releaseStaged1 = resolve;
  });

  let pauseNextValidation = true;
  validator.validateScreenshotFile = async (filePath) => {
    if (pauseNextValidation) {
      pauseNextValidation = false;
      notifyStaged1(filePath);
      await gateStaged1;
    }
    return origValidate(filePath);
  };

  const form1 = new FormData();
  form1.append('projectId', projectId);
  form1.append('title', 'Dry-run staged screenshot');
  form1.append('file', new Blob([validPng], { type: 'image/png' }), 'staged1.png');

  let upload1Promise = null;
  try {
    upload1Promise = fetch(`${baseUrl}/api/v1/evidence`, {
      method: 'POST',
      headers: {
        origin: appOrigin,
        cookie: cookieHeader(jar),
        'x-csrf-token': csrfToken,
      },
      body: form1,
    });

    const stagedPath1 = await staged1Reached;
    assert.equal(Buffer.compare(await fs.readFile(stagedPath1), validPng), 0);

    const expiredPreReceiptId = crypto.randomUUID();
    await pgClient.query(
      `INSERT INTO "evidence_upload_operations" (
         "id", "owner_id", "storage_key", "status", "reserved_bytes",
         "current_generation", "lease_expires_at", "created_at", "updated_at"
       ) VALUES (
         $1::uuid, $2::uuid, $3, 'PreReceipt', 4096,
         1, CURRENT_TIMESTAMP - interval '15 minutes', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
       );`,
      [expiredPreReceiptId, ownerId, `evidence/${expiredPreReceiptId}`],
    );

    const preReceiptRowsBefore = await pgClient.query(
      `SELECT "id" FROM "evidence_upload_operations" WHERE "status" = 'PreReceipt' ORDER BY "created_at" ASC;`,
    );
    assert.equal(preReceiptRowsBefore.rows.length, 2);

    const dryRunOut = await runReconcileCli(['--dry-run', '--json'], {
      NODE_ENV: 'test',
      APP_ORIGIN: appOrigin,
      DATABASE_URL: databaseUrl,
      EVIDENCE_STORAGE_PROVIDER: 'fake',
      EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
      EVIDENCE_TEMP_DIR: tempUploadDir,
    });
    assert.equal(dryRunOut.code, 0, `Expected exit 0, stderr=${dryRunOut.stderr}`);
    const drySummary = JSON.parse(dryRunOut.stdout.trim());
    assert.equal(drySummary.prunedPreReceiptCount, 0);
    assert.equal(drySummary.cleanedTempFilesCount, 0);

    // Staged bytes and both PreReceipt rows survive, and fakeStorageDir was not even created or written to!
    assert.equal(Buffer.compare(await fs.readFile(stagedPath1), validPng), 0);
    const preReceiptRowsAfterDry = await pgClient.query(
      `SELECT "id" FROM "evidence_upload_operations" WHERE "status" = 'PreReceipt' ORDER BY "created_at" ASC;`,
    );
    assert.deepEqual(
      preReceiptRowsAfterDry.rows.map((r) => r.id),
      preReceiptRowsBefore.rows.map((r) => r.id),
    );
    const storageExistsAfterDry = await fs
      .access(fakeStorageDir)
      .then(() => true)
      .catch(() => false);
    assert.equal(storageExistsAfterDry, false, 'Dry-run must not write or touch storage');

    releaseStaged1();
    const upload1Res = await upload1Promise;
    assert.equal(upload1Res.status, 201);
    const upload1Body = await upload1Res.json();
    assert.equal(upload1Body.state, 'Ready');
  } finally {
    releaseStaged1();
    if (upload1Promise) {
      await upload1Promise.catch(() => null);
    }
  }

  // 2. Pause active upload #2, then seed an expired PreReceipt row + genuinely abandoned file, and run MUTATING CLI.
  let notifyStaged2;
  const staged2Reached = new Promise((resolve) => {
    notifyStaged2 = resolve;
  });
  let releaseStaged2;
  const gateStaged2 = new Promise((resolve) => {
    releaseStaged2 = resolve;
  });

  pauseNextValidation = true;
  validator.validateScreenshotFile = async (filePath) => {
    if (pauseNextValidation) {
      pauseNextValidation = false;
      notifyStaged2(filePath);
      await gateStaged2;
    }
    return origValidate(filePath);
  };

  const form2 = new FormData();
  form2.append('projectId', projectId);
  form2.append('title', 'Mutating CLI protects active upload');
  form2.append('file', new Blob([validPng], { type: 'image/png' }), 'staged2.png');

  let upload2Promise = null;
  try {
    upload2Promise = fetch(`${baseUrl}/api/v1/evidence`, {
      method: 'POST',
      headers: {
        origin: appOrigin,
        cookie: cookieHeader(jar),
        'x-csrf-token': csrfToken,
      },
      body: form2,
    });

    const stagedPath2 = await staged2Reached;

    const expiredPreReceiptId2 = crypto.randomUUID();
    await pgClient.query(
      `INSERT INTO "evidence_upload_operations" (
         "id", "owner_id", "storage_key", "status", "reserved_bytes",
         "current_generation", "lease_expires_at", "created_at", "updated_at"
       ) VALUES (
         $1::uuid, $2::uuid, $3, 'PreReceipt', 4096,
         1, CURRENT_TIMESTAMP - interval '15 minutes', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
       );`,
      [expiredPreReceiptId2, ownerId, `evidence/${expiredPreReceiptId2}`],
    );
    const abandonedPath = path.join(tempUploadDir, 'upload-abandoned-crash.part');
    await fs.writeFile(abandonedPath, 'abandoned-partial-bytes', { mode: 0o600 });

    const liveCliOut = await runReconcileCli(['--json'], {
      NODE_ENV: 'test',
      APP_ORIGIN: appOrigin,
      DATABASE_URL: databaseUrl,
      EVIDENCE_STORAGE_PROVIDER: 'fake',
      EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
      EVIDENCE_TEMP_DIR: tempUploadDir,
    });
    assert.equal(liveCliOut.code, 0, `Expected exit 0, stderr=${liveCliOut.stderr}`);
    const liveSummary = JSON.parse(liveCliOut.stdout.trim());
    assert.equal(liveSummary.prunedPreReceiptCount, 1);
    assert.equal(liveSummary.cleanedTempFilesCount, 1);

    const abandonedStillExists = await fs
      .access(abandonedPath)
      .then(() => true)
      .catch(() => false);
    assert.equal(abandonedStillExists, false, 'Abandoned temp file must be removed on mutating path');
    assert.equal(Buffer.compare(await fs.readFile(stagedPath2), validPng), 0);

    releaseStaged2();
    const upload2Res = await upload2Promise;
    assert.equal(upload2Res.status, 201);
    const upload2Body = await upload2Res.json();
    assert.equal(upload2Body.state, 'Ready');
  } finally {
    releaseStaged2();
    validator.validateScreenshotFile = origValidate;
    if (upload2Promise) {
      await upload2Promise.catch(() => null);
    }
  }
});

test('mutating reconcile-evidence.ts keeps a staged upload that begins after live cleanup started, removes abandoned files in the same pass, and lets the upload reach Ready', async (t) => {
  const {
    tmpRoot,
    tempUploadDir,
    fakeStorageDir,
    databaseUrl,
    appOrigin,
    baseUrl,
    jar,
    csrfToken,
    projectId,
    validPng,
    validator,
    origValidate,
  } = await startCliHarness(t);

  // The CLI stops where staged-upload cleanup begins (before it scans the staging directory) until the test resumes it.
  const barrierDir = path.join(tmpRoot, 'cleanup-barrier');
  await fs.mkdir(barrierDir);
  const cleanupStartedMarker = path.join(barrierDir, 'cleanup-started');
  const resumeCleanupMarker = path.join(barrierDir, 'resume-cleanup');
  const exists = (filePath) =>
    fs.access(filePath).then(
      () => true,
      () => false,
    );

  // A genuinely abandoned upload: staged bytes whose operation no longer exists.
  const abandonedPath = path.join(
    tempUploadDir,
    `upload-${crypto.randomUUID()}-${crypto.randomUUID()}.part`,
  );
  await fs.writeFile(abandonedPath, 'abandoned-partial-bytes', { mode: 0o600 });

  let notifyStaged;
  const stagedReached = new Promise((resolve) => {
    notifyStaged = resolve;
  });
  let releaseUpload;
  const gateUpload = new Promise((resolve) => {
    releaseUpload = resolve;
  });
  let pauseNextValidation = true;
  validator.validateScreenshotFile = async (filePath) => {
    if (pauseNextValidation) {
      pauseNextValidation = false;
      notifyStaged(filePath);
      await gateUpload;
    }
    return origValidate(filePath);
  };

  const form = new FormData();
  form.append('projectId', projectId);
  form.append('title', 'Upload that starts during live cleanup');
  form.append('file', new Blob([validPng], { type: 'image/png' }), 'during-cleanup.png');

  let cliPromise = null;
  let uploadPromise = null;
  try {
    // 1. The unfiltered, mutating CLI starts cleanup and waits at the barrier.
    cliPromise = runReconcileCli(
      ['--json'],
      {
        NODE_ENV: 'test',
        APP_ORIGIN: appOrigin,
        DATABASE_URL: databaseUrl,
        EVIDENCE_STORAGE_PROVIDER: 'fake',
        EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
        EVIDENCE_TEMP_DIR: tempUploadDir,
        QAEH_TEST_CLEANUP_BARRIER_DIR: barrierDir,
      },
      ['--import', cleanupBarrierPreload],
    );
    await waitForFile(cleanupStartedMarker);

    // 2. A new HTTP upload takes its lease and stages its file; its validation stays paused.
    uploadPromise = fetch(`${baseUrl}/api/v1/evidence`, {
      method: 'POST',
      headers: {
        origin: appOrigin,
        cookie: cookieHeader(jar),
        'x-csrf-token': csrfToken,
      },
      body: form,
    });
    const stagedPath = await Promise.race([
      stagedReached,
      uploadPromise.then((res) => {
        throw new Error(`Upload ended with HTTP ${res.status} before its file was staged`);
      }),
    ]);
    assert.equal(Buffer.compare(await fs.readFile(stagedPath), validPng), 0);

    // 3. Cleanup resumes while that upload is mid-flight.
    await fs.writeFile(resumeCleanupMarker, '');
    const cliOut = await cliPromise;
    assert.equal(cliOut.code, 0, `Expected exit 0, stderr=${cliOut.stderr}`);
    const summary = JSON.parse(cliOut.stdout.trim());

    assert.equal(
      await exists(stagedPath),
      true,
      'The staged file of an upload that began after cleanup started must survive',
    );
    assert.equal(Buffer.compare(await fs.readFile(stagedPath), validPng), 0);
    assert.equal(
      await exists(abandonedPath),
      false,
      'A genuinely abandoned file must be removed in the same pass',
    );
    assert.equal(summary.cleanedTempFilesCount, 1);

    // 4. The upload resumes and reaches Ready with the original bytes.
    releaseUpload();
    const uploadRes = await uploadPromise;
    assert.equal(uploadRes.status, 201);
    const uploaded = await uploadRes.json();
    assert.equal(uploaded.state, 'Ready');
    const content = await fetch(`${baseUrl}/api/v1/evidence/${uploaded.id}/content`, {
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(content.status, 200);
    assert.equal(Buffer.compare(Buffer.from(await content.arrayBuffer()), validPng), 0);
  } finally {
    releaseUpload();
    await fs.writeFile(resumeCleanupMarker, '').catch(() => undefined);
    validator.validateScreenshotFile = origValidate;
    if (uploadPromise) {
      await uploadPromise.catch(() => null);
    }
    if (cliPromise) {
      await cliPromise.catch(() => null);
    }
  }
});

test('mutating reconcile-evidence.ts keeps the staged file of a retry of an upload completed a minute ago, removes the abandoned file of another inactive operation, and the retry returns the original Ready evidence with one quota charge and no second provider write', async (t) => {
  const {
    tempUploadDir,
    fakeStorageDir,
    databaseUrl,
    pgClient,
    appOrigin,
    baseUrl,
    jar,
    csrfToken,
    ownerId,
    projectId,
    validPng,
    validator,
    origValidate,
    storage,
  } = await startCliHarness(t);
  const sharp = apiRequire('sharp');
  const otherPng = await sharp({
    create: { width: 52, height: 52, channels: 4, background: { r: 99, g: 11, b: 201, alpha: 1 } },
  })
    .png()
    .toBuffer();

  const authHeaders = { origin: appOrigin, cookie: cookieHeader(jar), 'x-csrf-token': csrfToken };
  const uploadPng = async (title, bytes) => {
    const form = new FormData();
    form.append('projectId', projectId);
    form.append('title', title);
    form.append('file', new Blob([bytes], { type: 'image/png' }), `${title}.png`);
    const res = await fetch(`${baseUrl}/api/v1/evidence`, {
      method: 'POST',
      headers: authHeaders,
      body: form,
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.state, 'Ready');
    const { rows } = await pgClient.query(
      'SELECT "id" FROM "evidence_upload_operations" WHERE "evidence_id" = $1::uuid;',
      [body.id],
    );
    return { evidenceId: body.id, operationId: rows[0].id };
  };
  const retryPng = (operationId, bytes) => {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: 'image/png' }), 'retry.png');
    return fetch(`${baseUrl}/api/v1/evidence/operations/${operationId}/retry`, {
      method: 'POST',
      headers: authHeaders,
      body: form,
    });
  };

  // 1. Two completed uploads, both finished a minute ago: neither is inside the 30-second completed window.
  const original = await uploadPng('Original capture', validPng);
  const other = await uploadPng('Other capture', otherPng);
  await pgClient.query(
    `UPDATE "evidence_upload_operations"
        SET "completed_at" = CURRENT_TIMESTAMP - interval '1 minute',
            "updated_at" = CURRENT_TIMESTAMP - interval '1 minute'
      WHERE "id" = ANY($1::uuid[]);`,
    [[original.operationId, other.operationId]],
  );
  const snapshot = async () => {
    const operation = (
      await pgClient.query(
        `SELECT "status"::text AS status, "reserved_bytes"::text AS reserved_bytes,
                "lease_expires_at", "completed_at", "current_generation"
           FROM "evidence_upload_operations" WHERE "id" = $1::uuid;`,
        [original.operationId],
      )
    ).rows[0];
    const attempts = (
      await pgClient.query(
        'SELECT COUNT(*)::int AS count FROM "evidence_upload_attempts" WHERE "operation_id" = $1::uuid;',
        [original.operationId],
      )
    ).rows[0].count;
    const totals = (
      await pgClient.query(
        `SELECT
           (SELECT COALESCE(SUM("byte_size"), 0) FROM "evidence"
             WHERE "created_by" = $1::uuid AND "state" = 'Ready')::text AS used_bytes,
           (SELECT COALESCE(SUM("reserved_bytes"), 0) FROM "evidence_upload_operations"
             WHERE "owner_id" = $1::uuid)::text AS reserved_bytes,
           (SELECT COUNT(*) FROM "evidence")::int AS evidence_rows;`,
        [ownerId],
      )
    ).rows[0];
    return {
      operation,
      attempts,
      totals,
      providerPutCalls: storage.getStatsForTest().putCalls,
      storedKeys: await storage.listStoredKeysForTest(),
    };
  };
  const before = await snapshot();
  assert.equal(before.operation.status, 'Completed');
  assert.deepEqual(before.totals, {
    used_bytes: String(validPng.length + otherPng.length),
    reserved_bytes: '0',
    evidence_rows: 2,
  });
  assert.equal(before.providerPutCalls, 2);

  // Staged bytes left behind by an earlier retry of the other operation, which nobody is working on any more.
  const abandonedPath = path.join(
    tempUploadDir,
    `upload-${other.operationId}-${crypto.randomUUID()}.part`,
  );
  await fs.writeFile(abandonedPath, 'abandoned-partial-bytes', { mode: 0o600 });

  let notifyStaged;
  const stagedReached = new Promise((resolve) => {
    notifyStaged = resolve;
  });
  let releaseValidation;
  const gateValidation = new Promise((resolve) => {
    releaseValidation = resolve;
  });
  let pauseNextValidation = true;
  validator.validateScreenshotFile = async (filePath) => {
    if (pauseNextValidation) {
      pauseNextValidation = false;
      notifyStaged(filePath);
      await gateValidation;
    }
    return origValidate(filePath);
  };
  const cliEnv = {
    NODE_ENV: 'test',
    APP_ORIGIN: appOrigin,
    DATABASE_URL: databaseUrl,
    EVIDENCE_STORAGE_PROVIDER: 'fake',
    EVIDENCE_FAKE_STORAGE_DIR: fakeStorageDir,
    EVIDENCE_TEMP_DIR: tempUploadDir,
  };

  let retryPromise = null;
  try {
    // 2. The owner retries the identical bytes; the retry's file is staged and its validation stays paused.
    retryPromise = retryPng(original.operationId, validPng);
    const stagedPath = await Promise.race([
      stagedReached,
      retryPromise.then((res) => {
        throw new Error(`Retry ended with HTTP ${res.status} before its file was staged`);
      }),
    ]);
    assert.match(path.basename(stagedPath), new RegExp(`^upload-${original.operationId}-`));
    assert.equal(Buffer.compare(await fs.readFile(stagedPath), validPng), 0);

    // 3. A read-only dry run touches no staged file.
    const dryRun = await runReconcileCli(['--dry-run', '--json'], cliEnv);
    assert.equal(dryRun.code, 0, `Expected exit 0, stderr=${dryRun.stderr}`);
    assert.equal(JSON.parse(dryRun.stdout.trim()).cleanedTempFilesCount, 0);
    assert.equal(await fileExists(stagedPath), true);
    assert.equal(await fileExists(abandonedPath), true);

    // 4. The unfiltered, mutating CLI runs in its own process against the same database and staging directory.
    const cli = await runReconcileCli(['--json'], cliEnv);
    assert.equal(cli.code, 0, `Expected exit 0, stderr=${cli.stderr}`);
    const summary = JSON.parse(cli.stdout.trim());

    assert.equal(
      await fileExists(stagedPath),
      true,
      'The staged file of a retry in flight must survive cleanup whatever the age of the original upload',
    );
    assert.equal(Buffer.compare(await fs.readFile(stagedPath), validPng), 0);
    assert.equal(
      await fileExists(abandonedPath),
      false,
      'The abandoned file of another inactive operation must be removed in the same pass',
    );
    assert.equal(summary.cleanedTempFilesCount, 1);

    // 5. The retry resumes and returns the original evidence and bytes.
    releaseValidation();
    const retryRes = await retryPromise;
    assert.equal(retryRes.status, 200);
    const retried = await retryRes.json();
    assert.equal(retried.id, original.evidenceId);
    assert.equal(retried.state, 'Ready');
    const content = await fetch(`${baseUrl}/api/v1/evidence/${original.evidenceId}/content`, {
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(content.status, 200);
    assert.equal(Buffer.compare(Buffer.from(await content.arrayBuffer()), validPng), 0);

    // One quota charge, no second provider PUT, the completion time and attempts of the operation untouched.
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await fs.readdir(tempUploadDir), []);

    // 6. Bytes that differ from the original are still rejected with 409.
    const changed = await retryPng(original.operationId, otherPng);
    assert.equal(changed.status, 409);
    assert.equal((await changed.json()).code, 'CONTENT_IDENTITY_MISMATCH');
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await fs.readdir(tempUploadDir), []);
  } finally {
    releaseValidation();
    validator.validateScreenshotFile = origValidate;
    if (retryPromise) {
      await retryPromise.catch(() => null);
    }
  }
});
