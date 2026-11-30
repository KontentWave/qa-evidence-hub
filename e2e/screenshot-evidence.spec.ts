import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { expect, test } from '@playwright/test';

const execFileAsync = promisify(execFile);

const ownerLogin = process.env.E2E_OWNER_LOGIN ?? 'owner@synthetic.invalid';
const ownerPassword = process.env.E2E_OWNER_PASSWORD ?? 'SyntheticOwnerPass!2026#Valid';
const composeProject = process.env.E2E_COMPOSE_PROJECT ?? '';

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const typeAndData = Buffer.concat([typeBuf, data]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(zlib.crc32(typeAndData) >>> 0, 0);
  return Buffer.concat([lenBuf, typeAndData, crcBuf]);
}

function buildValidSyntheticPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB truecolor
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const rowLen = 1 + width * 3;
  const rawScanlines = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowLen;
    rawScanlines[rowStart] = 0; // filter type None
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      rawScanlines[px] = rgb[0];
      rawScanlines[px + 1] = rgb[1];
      rawScanlines[px + 2] = rgb[2];
    }
  }

  const compressed = zlib.deflateSync(rawScanlines);
  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function writeFakeStorageFaultPlan(plan: Record<string, unknown>): Promise<void> {
  if (!composeProject) {
    throw new Error('E2E_COMPOSE_PROJECT is required to inject fake-storage fault plan');
  }
  const { stdout } = await execFileAsync('docker', [
    'ps',
    '-q',
    '--filter',
    `label=com.docker.compose.project=${composeProject}`,
    '--filter',
    'label=com.docker.compose.service=api',
  ]);
  const apiCid = stdout.trim().split(/\r?\n/)[0];
  if (!apiCid) {
    throw new Error(`Unable to find api container for project ${composeProject}`);
  }
  const script = [
    'const fs = require("node:fs");',
    'fs.mkdirSync("/tmp/qaeh-fake-storage", { recursive: true, mode: 0o700 });',
    `fs.writeFileSync("/tmp/qaeh-fake-storage/_fault-plan.json", ${JSON.stringify(JSON.stringify(plan))}, { mode: 0o600 });`,
  ].join(' ');
  await execFileAsync('docker', ['exec', apiCid, 'node', '-e', script]);
}

test.describe('@P1-05 @S1 @AC02 @AC07 @browser Nginx screenshot capture, recovery, discard, and private image denial', () => {
  test('exercises clipboard paste fallback, sanitized URL preview confirmation, retry and discard after storage failure, and post-logout image + /_next/image denial', async ({
    page,
  }) => {
    // Simulate a browser environment where navigator.clipboard.read is unavailable to prove chooser fallback.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        get: () => undefined,
      });
    });

    const pngPrimary = buildValidSyntheticPng(32, 24, [24, 118, 210]);
    const pngPrimarySha = crypto.createHash('sha256').update(pngPrimary).digest('hex');
    const pngRetry = buildValidSyntheticPng(28, 20, [46, 160, 67]);
    const pngDiscard = buildValidSyntheticPng(20, 20, [198, 40, 40]);

    // 1. Sign in as provisioned owner through Nginx.
    await page.goto('/login');
    await page.getByLabel('Login identifier', { exact: true }).fill(ownerLogin);
    await page.getByLabel('Password', { exact: true }).fill(ownerPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL((u) => u.pathname === '/');

    // 2. Create synthetic client, active project, and test session.
    await page.getByRole('link', { name: 'Clients', exact: true }).click();
    await page.waitForURL((u) => u.pathname === '/clients');
    await page.getByLabel('Client name', { exact: true }).fill('Evidence E2E Client');
    await page.getByRole('button', { name: 'Create client' }).click();
    await page.waitForURL(/\/clients\/[0-9a-f-]{36}$/i);

    await page.getByLabel('Project name', { exact: true }).fill('Evidence Checkout QA');
    await page.getByRole('button', { name: 'Create project' }).click();
    await page.waitForURL(/\/clients\/[0-9a-f-]{36}\/projects\/[0-9a-f-]{36}$/i);

    await page.getByLabel('Purpose', { exact: true }).fill('Browser Regression 1');
    await page.locator('#session-started-at').fill('2026-11-29T10:00');
    await page.getByRole('button', { name: 'Create session' }).click();
    await expect(page.getByRole('link', { name: 'Browser Regression 1' })).toBeVisible();

    // 3. Verify privacy reminder & clipboard unavailable fallback note, preview origin-only URL, confirm, and upload.
    await expect(page.getByText(/Privacy reminder:/)).toBeVisible();
    await expect(
      page.getByText(/Clipboard image read is unavailable in this browser/i),
    ).toBeVisible();

    await page.locator('#evidence-session').selectOption({ label: 'Browser Regression 1' });
    await page.getByLabel('Screenshot title', { exact: true }).fill('Checkout Summary PNG');
    await page.locator('#evidence-file').setInputFiles({
      name: 'checkout-summary.png',
      mimeType: 'image/png',
      buffer: pngPrimary,
    });
    await page
      .getByLabel('Tested page URL (optional)', { exact: true })
      .fill('https://user:secret@example.test/customers/private-person?token=secret#frag');

    await expect(page.locator('#evidence-url-preview')).toContainText(
      'https://example.test/customers/private-person',
    );
    await page.getByLabel('Origin only (replace path with /)').check();
    await expect(page.locator('#evidence-url-preview')).toContainText('https://example.test/');
    await page.getByLabel('Confirm sanitized URL preview (https://example.test/)').check();

    await page.getByRole('button', { name: 'Upload screenshot' }).click();

    // Verify Ready screenshot renders via direct /api/v1/evidence/:id/content <img> (never /_next/image) and matches SHA-256!
    const primaryImg = page.getByRole('img', { name: 'Checkout Summary PNG' });
    await expect(primaryImg).toBeVisible();
    const imgSrc = await primaryImg.getAttribute('src');
    expect(imgSrc).toMatch(/^\/api\/v1\/evidence\/[0-9a-f-]{36}\/content$/i);
    expect(imgSrc).not.toContain('/_next/image');

    const naturalWidth = await primaryImg.evaluate(
      (el) => (el as unknown as { naturalWidth: number }).naturalWidth,
    );
    expect(naturalWidth).toBe(32);
    await expect(page.getByText(`SHA-256 ${pngPrimarySha}`)).toBeVisible();
    await expect(page.getByText('Tested URL context: https://example.test/')).toBeVisible();
    await expect(page.locator('body')).not.toContainText('private-person');
    await expect(page.locator('body')).not.toContainText('token=secret');

    // Verify authenticated byte-identical fetch through Nginx
    const authedImgRes = await page.request.get(imgSrc!);
    expect(authedImgRes.status()).toBe(200);
    expect(authedImgRes.headers()['cache-control']).toBe('private, no-store, no-transform');
    expect(authedImgRes.headers()['x-content-type-options']).toBe('nosniff');
    expect(Buffer.compare(await authedImgRes.body(), pngPrimary)).toBe(0);

    // 4. Fault-inject storage failure -> verify error focus & Retry upload through Nginx!
    if (composeProject) {
      await writeFakeStorageFaultPlan({ failNextPutOnce: 1 });
      await page.getByLabel('Screenshot title', { exact: true }).fill('Recovered Retry PNG');
      await page.locator('#evidence-file').setInputFiles({
        name: 'retry-shot.png',
        mimeType: 'image/png',
        buffer: pngRetry,
      });
      await page.getByRole('button', { name: 'Upload screenshot' }).click();

      const errorSummary = page.locator('#evidence-error-summary');
      await expect(errorSummary).toBeVisible();
      await expect(errorSummary).toBeFocused();
      await expect(page.getByRole('button', { name: 'Retry upload' }).first()).toBeVisible();

      // Retry the same operation with the retained file selection
      await page.getByRole('button', { name: 'Retry upload' }).first().click();
      await expect(page.getByRole('img', { name: 'Recovered Retry PNG' })).toBeVisible();

      // 5. Fault-inject storage failure -> Discard upload through Nginx!
      await writeFakeStorageFaultPlan({ failNextPutOnce: 1 });
      await page.getByLabel('Screenshot title', { exact: true }).fill('Discarded Upload PNG');
      await page.locator('#evidence-file').setInputFiles({
        name: 'discard-shot.png',
        mimeType: 'image/png',
        buffer: pngDiscard,
      });
      await page.getByRole('button', { name: 'Upload screenshot' }).click();

      await expect(page.getByRole('button', { name: 'Discard upload' }).first()).toBeVisible();
      await page.getByRole('button', { name: 'Discard upload' }).first().click();

      await expect(page.getByText('Discarded Upload PNG')).toHaveCount(0);
    }

    // 6. Sign out and verify BOTH direct content endpoint AND /_next/image optimizer path deny access with zero bytes!
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL((u) => u.pathname === '/login');

    const postLogoutContentRes = await page.request.get(imgSrc!);
    expect(postLogoutContentRes.status()).toBe(401);
    expect(postLogoutContentRes.headers()['cache-control']).toBe('private, no-store, no-transform');
    expect(postLogoutContentRes.headers()['x-content-type-options']).toBe('nosniff');
    const postLogoutBody = await postLogoutContentRes.body();
    expect(postLogoutBody.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      false,
    );

    const postLogoutOptimizerRes = await page.request.get(
      `/_next/image?url=${encodeURIComponent(imgSrc!)}&w=640&q=75`,
    );
    expect(postLogoutOptimizerRes.status()).toBe(404);
    expect(postLogoutOptimizerRes.headers()['cache-control']).toBe(
      'private, no-store, no-transform',
    );
    expect(postLogoutOptimizerRes.headers()['x-content-type-options']).toBe('nosniff');
    const optimizerBody = await postLogoutOptimizerRes.body();
    expect(optimizerBody.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      false,
    );
  });
});
