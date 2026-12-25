#!/usr/bin/env node
/**
 * P1-07 Performance Verification Benchmark:
 * Measures printable project report metadata HTML generation time through Nginx
 * against the 5,000 ms target at 500 findings and 2,000 linked evidence items,
 * while recording browser image loading time separately.
 *
 * Uses a disposable production Docker Compose stack (same compose.yaml + Nginx +
 * PostgreSQL + fake storage as scripts/run-playwright-foundation-smoke.mjs) and
 * cleans up all containers/volumes/images on exit.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { chromium } from '@playwright/test';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const composeFile = path.join(repoRoot, 'compose.yaml');

const TARGET_FINDINGS = 500;
const TARGET_EVIDENCE = 2000;
const METADATA_HTML_TARGET_MS = 5000;

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Unable to allocate ephemeral TCP port')));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on('error', reject);
  });
}

function pngChunk(type, data) {
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typeAndData) >>> 0, 0);
  return Buffer.concat([len, typeAndData, crc]);
}

function buildTinyPng() {
  const width = 8;
  const height = 8;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = 1 + width * 3;
  const raw = Buffer.alloc(row * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      raw.set([40, 120, 200], y * row + 1 + x * 3);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function execWithStdin(cmd, args, stdinText, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${cmd} exited ${code}: ${stderr || stdout}`));
        return;
      }
      resolve({ stdout, stderr });
    });
    child.stdin.end(stdinText);
  });
}

async function main() {
  const runId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const project = `qaeh_bench_${runId}`;
  const prebuiltApi = process.env.PREBUILT_API_IMAGE?.trim() ?? '';
  const prebuiltWeb = process.env.PREBUILT_WEB_IMAGE?.trim() ?? '';
  const usingPrebuilt = Boolean(prebuiltApi && prebuiltWeb);
  const apiTag = prebuiltApi || `qaeh-bench-api:${runId}`;
  const webTag = prebuiltWeb || `qaeh-bench-web:${runId}`;
  const nginxPort = await getFreePort();
  const pgUser = 'qaeh_bench_user';
  const pgPassword = `qaeh_bench_${runId}`;
  const pgDb = 'qaeh_bench_db';
  const ownerLogin = `owner.bench.${runId}@synthetic.invalid`;
  const ownerPassword = `SyntheticBenchPass!2026#${runId}`;
  const baseOrigin = `http://127.0.0.1:${nginxPort}`;
  const internalDbUrl = `postgresql://${pgUser}:${pgPassword}@postgres:5432/${pgDb}?schema=public`;

  let apiImageId = '';
  let webImageId = '';

  const composeEnv = () => ({
    ...process.env,
    COMPOSE_PROJECT_NAME: project,
    POSTGRES_USER: pgUser,
    POSTGRES_PASSWORD: pgPassword,
    POSTGRES_DB: pgDb,
    DATABASE_URL: internalDbUrl,
    API_IMAGE: apiImageId || 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
    WEB_IMAGE: webImageId || 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
    NGINX_BIND_ADDRESS: '127.0.0.1',
    NGINX_HTTP_PORT: String(nginxPort),
    APP_ORIGIN: baseOrigin,
    TRUST_PROXY: 'nginx',
    EVIDENCE_STORAGE_PROVIDER: 'fake',
  });

  const compose = (args) =>
    execFileAsync('docker', ['compose', '-p', project, '-f', composeFile, ...args], {
      cwd: repoRoot,
      env: composeEnv(),
      maxBuffer: 20 * 1024 * 1024,
    });

  try {
    if (!usingPrebuilt) {
      let appVersionArg = '';
      let vcsRefArg = '';
      try {
        const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot });
        const fullSha = stdout.trim();
        if (/^[0-9a-f]{40}$/i.test(fullSha)) {
          vcsRefArg = fullSha.toLowerCase();
          appVersionArg = `sha-${vcsRefArg.slice(0, 12)}`;
        }
      } catch {
        // Non-git export leaves APP_VERSION empty so the API explicitly reports "unknown".
      }
      await Promise.all([
        execFileAsync(
          'docker',
          [
            'build',
            '--target',
            'runner',
            '-f',
            'apps/api/Dockerfile',
            ...(appVersionArg ? ['--build-arg', `APP_VERSION=${appVersionArg}`] : []),
            ...(vcsRefArg ? ['--build-arg', `VCS_REF=${vcsRefArg}`] : []),
            '-t',
            apiTag,
            '.',
          ],
          { cwd: repoRoot, maxBuffer: 20 * 1024 * 1024 },
        ),
        execFileAsync(
          'docker',
          ['build', '--target', 'runner', '-f', 'apps/web/Dockerfile', '-t', webTag, '.'],
          { cwd: repoRoot, maxBuffer: 20 * 1024 * 1024 },
        ),
      ]);
    }

    const [apiInspectOut, webInspectOut] = await Promise.all([
      execFileAsync('docker', ['image', 'inspect', apiTag, '--format', '{{.Id}}']),
      execFileAsync('docker', ['image', 'inspect', webTag, '--format', '{{.Id}}']),
    ]);
    apiImageId = apiInspectOut.stdout.trim();
    webImageId = webInspectOut.stdout.trim();

    await compose(['up', '-d', '--wait']);

    await execFileAsync(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        `${project}_data_net`,
        '-v',
        `${repoRoot}:/workspace:ro`,
        '-w',
        '/workspace/apps/api',
        '-e',
        `DATABASE_URL=${internalDbUrl}`,
        '-e',
        'HOME=/tmp',
        '-e',
        'JITI_FS_CACHE=0',
        apiImageId,
        './node_modules/.bin/prisma',
        'migrate',
        'deploy',
      ],
      { cwd: repoRoot, maxBuffer: 20 * 1024 * 1024 },
    );

    await execWithStdin(
      'docker',
      [
        'compose',
        '-p',
        project,
        '-f',
        composeFile,
        'exec',
        '-T',
        'api',
        'node',
        '/app/scripts/provision-owner.ts',
        'provision',
        '--login',
        ownerLogin,
        '--password-stdin',
      ],
      `${ownerPassword}\n`,
      { cwd: repoRoot, env: composeEnv() },
    );

    // Seed 1 client, 1 project, 10 sessions, 500 findings, 2,000 Ready screenshots + 2,000 links
    // (4 screenshots linked to each of the 500 findings) directly in PostgreSQL + fake storage dir.
    const pngBytes = buildTinyPng();
    const pngSha = crypto.createHash('sha256').update(pngBytes).digest('hex');
    const pngBase64 = pngBytes.toString('base64');

    const seedSql = `
WITH owner_row AS (
  SELECT "id" FROM "owners" LIMIT 1
),
client_ins AS (
  INSERT INTO "clients" ("id", "name", "notes", "created_at", "updated_at")
  VALUES (gen_random_uuid(), 'Benchmark Client', 'Synthetic 500/2000 report benchmark', now(), now())
  RETURNING "id"
),
project_ins AS (
  INSERT INTO "projects" ("id", "client_id", "name", "status", "description", "testing_context", "instructions", "created_at", "updated_at")
  SELECT gen_random_uuid(), client_ins."id", 'Benchmark Project 500x2000', 'Active'::"project_status",
         'Benchmark project with 500 findings and 2,000 evidence items',
         'Production-mode Nginx + Next.js + NestJS + PostgreSQL',
         'Measure HTML report metadata time separately from browser image loading',
         now(), now()
  FROM client_ins
  RETURNING "id", "client_id"
),
sessions_ins AS (
  INSERT INTO "test_sessions" ("id", "project_id", "purpose", "started_at", "environment", "device", "os", "browser", "build_version", "created_at", "updated_at")
  SELECT gen_random_uuid(), project_ins."id", 'Bench Session ' || gs,
         TIMESTAMPTZ '2026-12-01T09:00:00Z' + (gs || ' hours')::interval,
         'staging', 'Desktop', 'Linux', 'Chromium 135', '1.0.' || gs,
         now(), now()
  FROM project_ins
  CROSS JOIN generate_series(1, 10) AS gs
  RETURNING "id"
),
sessions_numbered AS (
  SELECT "id", row_number() OVER () AS rn FROM sessions_ins
),
findings_ins AS (
  INSERT INTO "findings" (
    "id", "project_id", "origin_session_id", "created_by",
    "title", "description", "severity", "status",
    "steps", "expected_result", "actual_result",
    "origin_environment", "origin_device", "origin_os", "origin_browser", "origin_build_version",
    "created_at", "updated_at"
  )
  SELECT gen_random_uuid(), project_ins."id", s."id", owner_row."id",
         'Benchmark Finding #' || gs,
         'Synthetic finding description #' || gs || ' validating report metadata HTML generation speed.',
         (ARRAY['Critical','High','Medium','Low'])[1 + (gs % 4)]::"finding_severity",
         'Open'::"finding_status",
         '1. Open view ' || gs || E'\\n2. Trigger action',
         'Expected state for finding #' || gs,
         'Observed defect for finding #' || gs,
         'staging', 'Desktop', 'Linux', 'Chromium 135', '1.0.0',
         now(), now()
  FROM project_ins
  CROSS JOIN owner_row
  CROSS JOIN generate_series(1, ${TARGET_FINDINGS}) AS gs
  JOIN sessions_numbered s ON s.rn = 1 + ((gs - 1) % 10)
  RETURNING "id"
),
findings_numbered AS (
  SELECT "id", row_number() OVER () AS rn FROM findings_ins
),
evidence_gen AS (
  SELECT
    gs,
    gen_random_uuid() AS ev_id,
    'evidence/00000000-0000-4000-8000-' || lpad(to_hex(gs), 12, '0') AS storage_key,
    1 + ((gs - 1) % ${TARGET_FINDINGS}) AS finding_rn,
    1 + ((gs - 1) % 10) AS session_rn
  FROM generate_series(1, ${TARGET_EVIDENCE}) AS gs
),
evidence_ins AS (
  INSERT INTO "evidence" (
    "id", "project_id", "session_id", "created_by", "kind", "state",
    "title", "description", "sanitized_url",
    "storage_key", "provider_file_id", "original_filename",
    "mime_type", "byte_size", "sha256", "pixel_width", "pixel_height",
    "submitted_at", "updated_at"
  )
  SELECT eg.ev_id, project_ins."id", s."id", owner_row."id",
         'Screenshot'::"evidence_kind", 'Ready'::"evidence_state",
         'Benchmark Screenshot #' || eg.gs,
         'Synthetic caption for item #' || eg.gs,
         'https://staging.example.invalid/bench/' || eg.gs,
         eg.storage_key, eg.storage_key, 'bench-' || eg.gs || '.png',
         'image/png', ${pngBytes.length}, '${pngSha}', 8, 8,
         now(), now()
  FROM project_ins
  CROSS JOIN owner_row
  CROSS JOIN evidence_gen eg
  JOIN sessions_numbered s ON s.rn = eg.session_rn
  RETURNING "id"
),
links_ins AS (
  INSERT INTO "evidence_links" ("id", "project_id", "finding_id", "evidence_id", "created_by", "created_at")
  SELECT gen_random_uuid(), project_ins."id", f."id", eg.ev_id, owner_row."id", now()
  FROM project_ins
  CROSS JOIN owner_row
  CROSS JOIN evidence_gen eg
  JOIN findings_numbered f ON f.rn = eg.finding_rn
  JOIN evidence_ins ei ON ei."id" = eg.ev_id
  RETURNING "id"
)
SELECT
  (SELECT "client_id" FROM project_ins) AS client_id,
  (SELECT "id" FROM project_ins) AS project_id,
  (SELECT count(*) FROM findings_ins) AS findings_count,
  (SELECT count(*) FROM evidence_ins) AS evidence_count,
  (SELECT count(*) FROM links_ins) AS links_count;
`;

    const sqlOut = await execWithStdin(
      'docker',
      [
        'compose',
        '-p',
        project,
        '-f',
        composeFile,
        'exec',
        '-T',
        'postgres',
        'psql',
        '-v',
        'ON_ERROR_STOP=1',
        '-U',
        pgUser,
        '-d',
        pgDb,
        '-t',
        '-A',
        '-F',
        '|',
      ],
      seedSql,
      { cwd: repoRoot, env: composeEnv() },
    );

    const [clientId, projectId, findingsCountStr, evidenceCountStr, linksCountStr] = sqlOut.stdout
      .trim()
      .split('\n')
      .pop()
      .split('|');
    assert.equal(Number(findingsCountStr), TARGET_FINDINGS);
    assert.equal(Number(evidenceCountStr), TARGET_EVIDENCE);
    assert.equal(Number(linksCountStr), TARGET_EVIDENCE);

    // Populate the 2,000 fake-storage objects inside the api container so every storage.locate()
    // and /api/v1/evidence/:id/content request exercises real stored files.
    const apiCidOut = await execFileAsync('docker', [
      'ps',
      '-q',
      '--filter',
      `label=com.docker.compose.project=${project}`,
      '--filter',
      'label=com.docker.compose.service=api',
    ]);
    const apiCid = apiCidOut.stdout.trim().split(/\r?\n/)[0];
    const seedFilesScript = `
      const fs = require("node:fs");
      const path = require("node:path");
      const dir = "/tmp/qaeh-fake-storage";
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const bytes = Buffer.from(${JSON.stringify(pngBase64)}, "base64");
      for (let i = 1; i <= ${TARGET_EVIDENCE}; i++) {
        const key = "evidence/00000000-0000-4000-8000-" + i.toString(16).padStart(12, "0");
        const enc = Buffer.from(key, "utf8").toString("base64url");
        fs.writeFileSync(path.join(dir, enc + ".bin"), bytes, { mode: 0o600 });
        fs.writeFileSync(
          path.join(dir, enc + ".meta.json"),
          JSON.stringify({ key, sha256: ${JSON.stringify(pngSha)}, byteSize: bytes.length, mimeType: "image/png", etag: '"bench-' + i + '"' }),
          { mode: 0o600 }
        );
      }
    `;
    await execFileAsync('docker', ['exec', apiCid, 'node', '-e', seedFilesScript]);

    // Authenticate via Nginx and measure:
    // (A) Direct JSON API report endpoint time
    // (B) Direct SSR HTML report metadata response time (TTFB + full HTML bytes, NO image fetch)
    // (C) Browser DOMContentLoaded time vs separate full browser image load time across 2,000 <img> tags
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ baseURL: baseOrigin });
      const page = await context.newPage();

      await page.goto('/login');
      await page.getByLabel('Login identifier', { exact: true }).fill(ownerLogin);
      await page.getByLabel('Password', { exact: true }).fill(ownerPassword);
      await page.getByRole('button', { name: 'Sign in' }).click();
      await page.waitForURL((u) => u.pathname === '/');

      const reportApiPath = `/api/v1/clients/${clientId}/projects/${projectId}/report`;
      const reportHtmlPath = `/clients/${clientId}/projects/${projectId}/report`;

      // Warm + measured runs for JSON API and SSR HTML metadata response
      const apiSamples = [];
      const htmlSamples = [];
      let htmlByteLength = 0;

      for (let run = 1; run <= 3; run += 1) {
        const apiStart = performance.now();
        const apiRes = await page.request.get(reportApiPath);
        assert.equal(apiRes.status(), 200);
        const apiJson = await apiRes.json();
        const apiMs = performance.now() - apiStart;
        assert.equal(apiJson.findings.length, TARGET_FINDINGS);
        assert.equal(apiJson.summary.linkedEvidenceLinkCount, TARGET_EVIDENCE);
        apiSamples.push(Number(apiMs.toFixed(1)));

        const htmlStart = performance.now();
        const htmlRes = await page.request.get(reportHtmlPath);
        assert.equal(htmlRes.status(), 200);
        const htmlBody = await htmlRes.text();
        const htmlMs = performance.now() - htmlStart;
        htmlByteLength = Buffer.byteLength(htmlBody, 'utf8');
        assert.ok(htmlBody.includes('Benchmark Finding #500'));
        assert.ok(htmlBody.includes('Benchmark Screenshot #2000'));
        htmlSamples.push(Number(htmlMs.toFixed(1)));
      }

      // Browser measurement: record DOMContentLoaded (metadata HTML ready) separately from all 2,000 images loaded
      const navStart = performance.now();
      await page.goto(reportHtmlPath, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const domContentLoadedMs = Number((performance.now() - navStart).toFixed(1));

      const imageLoadStart = performance.now();
      await page.waitForFunction(
        (expected) => {
          const imgs = Array.from(
            globalThis.document.querySelectorAll('img[data-report-evidence-image="true"]'),
          );
          return (
            imgs.length === expected && imgs.every((img) => img.complete && img.naturalWidth > 0)
          );
        },
        TARGET_EVIDENCE,
        { timeout: 120_000 },
      );
      const imageLoadingMs = Number((performance.now() - imageLoadStart).toFixed(1));
      const totalBrowserMs = Number((performance.now() - navStart).toFixed(1));

      const maxHtmlMs = Math.max(...htmlSamples);
      const result = {
        findings: TARGET_FINDINGS,
        evidenceItems: TARGET_EVIDENCE,
        targetMetadataHtmlMs: METADATA_HTML_TARGET_MS,
        apiReportJsonMs: apiSamples,
        ssrMetadataHtmlMs: htmlSamples,
        ssrMetadataHtmlBytes: htmlByteLength,
        browserDomContentLoadedMs: domContentLoadedMs,
        browserImageLoadingSeparateMs: imageLoadingMs,
        browserTotalWithImagesMs: totalBrowserMs,
        metadataHtmlPassedTarget: maxHtmlMs < METADATA_HTML_TARGET_MS && domContentLoadedMs < METADATA_HTML_TARGET_MS,
      };
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      assert.ok(
        result.metadataHtmlPassedTarget,
        `Report metadata HTML exceeded ${METADATA_HTML_TARGET_MS}ms target: maxHtmlMs=${maxHtmlMs}, domContentLoadedMs=${domContentLoadedMs}`,
      );
    } finally {
      await browser.close();
    }
  } finally {
    await compose(['down', '-v', '--remove-orphans']).catch(() => undefined);
    if (!usingPrebuilt) {
      await execFileAsync('docker', ['rmi', '-f', apiTag, webTag]).catch(() => undefined);
    }
  }
}

await main();
