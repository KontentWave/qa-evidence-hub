import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const reconcileScript = path.join(repoRoot, 'scripts', 'reconcile-evidence.ts');

function runReconcileCli(args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [reconcileScript, ...args], {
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
