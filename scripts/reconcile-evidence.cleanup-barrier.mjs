// Test-only preload for scripts/reconcile-evidence.test.mjs (never shipped: .dockerignore excludes scripts/*).
// Loaded with `node --import` into the real CLI process. It holds staged-upload cleanup where it begins, before the
// staging directory is scanned, so the test can start an HTTP upload in that window and release cleanup afterwards.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const barrierDir = process.env.QAEH_TEST_CLEANUP_BARRIER_DIR;
if (!barrierDir) {
  throw new Error('QAEH_TEST_CLEANUP_BARRIER_DIR is required to use the cleanup barrier preload.');
}

const BARRIER_TIMEOUT_MS = 60_000;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apiRequire = createRequire(path.join(repoRoot, 'apps', 'api', 'package.json'));
apiRequire('reflect-metadata');
const { TempUploadManager } = apiRequire(
  path.join(repoRoot, 'apps', 'api', 'dist', 'evidence', 'multipart-upload.reader.js'),
);

const originalCleanup = TempUploadManager.prototype.cleanupOrphanedFiles;
TempUploadManager.prototype.cleanupOrphanedFiles = async function cleanupBehindBarrier(...args) {
  fs.writeFileSync(path.join(barrierDir, 'cleanup-started'), String(process.pid));
  const deadline = Date.now() + BARRIER_TIMEOUT_MS;
  while (!fs.existsSync(path.join(barrierDir, 'resume-cleanup'))) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for the test to release the cleanup barrier.');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return originalCleanup.apply(this, args);
};
