import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { type APIRequestContext, expect, test } from '@playwright/test';

const execFileAsync = promisify(execFile);

const ownerLogin = process.env.E2E_OWNER_LOGIN ?? 'owner@synthetic.invalid';
const ownerPassword = process.env.E2E_OWNER_PASSWORD ?? 'SyntheticOwnerPass!2026#Valid';
const composeProject = process.env.E2E_COMPOSE_PROJECT ?? '';

function pngChunk(type: string, data: Buffer): Buffer {
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typeAndData) >>> 0, 0);
  return Buffer.concat([len, typeAndData, crc]);
}

function syntheticPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = 1 + width * 3;
  const raw = Buffer.alloc(row * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      raw.set(rgb, y * row + 1 + x * 3);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function csrfHeaders(
  api: APIRequestContext,
  origin: string,
): Promise<Record<string, string>> {
  const res = await api.get('/api/v1/auth/csrf');
  expect(res.status()).toBe(200);
  return {
    Origin: origin,
    'X-CSRF-Token': ((await res.json()) as { csrfToken: string }).csrfToken,
  };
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

test.describe('@P1-07 @S1 @smoke Nginx S1 capture-to-print smoke journey', () => {
  test('login → client → active project → session → upload → High/Open finding → printable report → print', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      const win = globalThis as unknown as {
        __qaehPrintCalls: number;
        print: () => void;
      };
      win.__qaehPrintCalls = 0;
      win.print = () => {
        win.__qaehPrintCalls += 1;
      };
    });

    // 1. Login as owner through Nginx
    await page.goto('/login');
    await page.getByLabel('Login identifier', { exact: true }).fill(ownerLogin);
    await page.getByLabel('Password', { exact: true }).fill(ownerPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL((u) => u.pathname === '/');

    // 2. Create synthetic client -> active project -> test session
    await page.getByRole('link', { name: 'Clients', exact: true }).click();
    await page.waitForURL((u) => u.pathname === '/clients');
    await page.getByLabel('Client name', { exact: true }).fill('S1 Smoke Client');
    await page.getByRole('button', { name: 'Create client' }).click();
    await page.waitForURL(/\/clients\/[0-9a-f-]{36}$/i);

    await page.getByLabel('Project name', { exact: true }).fill('S1 Smoke Checkout QA');
    await page
      .getByLabel('Description (optional)', { exact: true })
      .fill('End-to-end S1 smoke verification');
    await page.getByRole('button', { name: 'Create project' }).click();
    await page.waitForURL(/\/clients\/[0-9a-f-]{36}\/projects\/[0-9a-f-]{36}$/i);
    const projectUrl = new URL(page.url()).pathname;

    await page.getByLabel('Purpose', { exact: true }).fill('S1 Smoke Regression');
    await page.locator('#session-started-at').fill('2026-12-24T09:00');
    await page.getByLabel('Environment (optional)', { exact: true }).fill('staging-s1');
    await page.getByLabel('Browser (optional)', { exact: true }).fill('Chromium S1 Smoke');
    await page.getByRole('button', { name: 'Create session' }).click();
    await page.getByRole('link', { name: 'S1 Smoke Regression' }).click();
    await page.waitForURL(/\/sessions\/[0-9a-f-]{36}$/i);

    // 3. Upload valid PNG screenshot
    await page.getByLabel('Screenshot title', { exact: true }).fill('S1 smoke checkout screenshot');
    await page.locator('#evidence-file').setInputFiles({
      name: 's1-smoke.png',
      mimeType: 'image/png',
      buffer: syntheticPng(48, 32, [34, 122, 204]),
    });
    await page.getByRole('button', { name: 'Upload screenshot' }).click();
    await expect(page.getByText('S1 smoke checkout screenshot')).toBeVisible();

    // 4. Create High / Open finding linked to the uploaded screenshot from the session page
    await page.getByRole('link', { name: 'Record a finding from this session' }).click();
    await page.waitForURL(/\/findings\/new/i);
    await page
      .getByLabel('Finding title', { exact: true })
      .fill('Checkout total omits shipping fee');
    await page
      .getByLabel('Description', { exact: true })
      .fill('Order summary omits express shipping in S1 smoke check.');
    await page.getByLabel('Severity', { exact: true }).selectOption('High');
    await page.getByLabel('Steps to reproduce', { exact: true }).fill('1. Add item\n2. Open summary');
    await page.getByLabel('Expected result', { exact: true }).fill('Total includes shipping.');
    await page.getByLabel('Actual result', { exact: true }).fill('Total excludes shipping.');
    await page.getByRole('checkbox', { name: /S1 smoke checkout screenshot/i }).check();
    await page.getByRole('button', { name: 'Save finding' }).click();
    await page.waitForURL(/\/findings\/[0-9a-f-]{36}$/i);
    await expect(page.getByRole('heading', { name: 'Checkout total omits shipping fee' })).toBeVisible();

    // 5. Open printable project report and verify metadata, screenshot load, and owner-initiated print
    await page.getByRole('link', { name: 'Printable report' }).click();
    await page.waitForURL(`${projectUrl}/report`);

    await expect(page.getByRole('heading', { name: /S1 Smoke Checkout QA/i })).toBeVisible();
    await expect(page.locator('strong', { hasText: 'S1 Smoke Client' })).toBeVisible();
    await expect(page.getByText('Project-wide across all sessions and statuses')).toBeVisible();
    await expect(
      page.getByText('Reflects saved project state at report generation time.'),
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Checkout total omits shipping fee' })).toBeVisible();
    await expect(page.getByText('Chromium S1 Smoke').first()).toBeVisible();

    const reportImg = page.locator('img[data-report-evidence-image="true"]').first();
    await expect(reportImg).toBeVisible();
    const imgMeta = await reportImg.evaluate((el) => {
      const img = el as unknown as {
        getAttribute(name: string): string | null;
        complete: boolean;
        naturalWidth: number;
      };
      return {
        src: img.getAttribute('src') ?? '',
        alt: img.getAttribute('alt') ?? '',
        complete: img.complete,
        naturalWidth: img.naturalWidth,
      };
    });
    expect(imgMeta.src).toMatch(/^\/api\/v1\/evidence\/[0-9a-f-]{36}\/content$/i);
    expect(imgMeta.alt).toContain('S1 smoke checkout screenshot');
    expect(imgMeta.complete).toBe(true);
    expect(imgMeta.naturalWidth).toBeGreaterThan(0);

    await page.locator('#print-report-button').click();
    await expect(page.getByRole('status')).toContainText(/Print dialog opened/i);
    const printCalls = await page.evaluate(
      () => (globalThis as unknown as { __qaehPrintCalls: number }).__qaehPrintCalls,
    );
    expect(printCalls).toBe(1);
    expect(pageErrors).toEqual([]);
  });
});

test.describe('@P1-07 @S1 @AC06 @AC07 @AC08 @browser Print layout, failed images, deletion dialog, failure retry, preserved findings, and logout denial', () => {
  test('verifies print media emulation, Ready image failure fallback, dialog focus/Escape/Cancel, deletion failure + retry, surviving findings, and post-logout denial', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const origin = new URL(baseURL!).origin;
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // Sign in and seed a project with two findings sharing one screenshot plus one extra screenshot
    // whose image content request will be aborted to verify Ready runtime failure handling.
    await page.goto('/login');
    await page.getByLabel('Login identifier', { exact: true }).fill(ownerLogin);
    await page.getByLabel('Password', { exact: true }).fill(ownerPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL((u) => u.pathname === '/');

    const headers = await csrfHeaders(page.request, origin);
    const clientRes = await page.request.post('/api/v1/clients', {
      headers,
      data: { name: 'Browser Report & Delete Client' },
    });
    expect(clientRes.status()).toBe(201);
    const clientId = ((await clientRes.json()) as { id: string }).id;

    const projectRes = await page.request.post(`/api/v1/clients/${clientId}/projects`, {
      headers,
      data: {
        name: 'Browser Report & Delete Project',
        description: 'Verifies print CSS, failed image fallback, and safe evidence deletion.',
      },
    });
    expect(projectRes.status()).toBe(201);
    const projectId = ((await projectRes.json()) as { id: string }).id;

    const sessionRes = await page.request.post(`/api/v1/projects/${projectId}/sessions`, {
      headers,
      data: {
        purpose: 'Browser Verification Session',
        startedAt: '2026-12-24T10:30:00Z',
        environment: 'staging',
        browser: 'Chromium Desktop',
      },
    });
    expect(sessionRes.status()).toBe(201);
    const sessionId = ((await sessionRes.json()) as { id: string }).id;

    const upload = async (title: string, rgb: [number, number, number]): Promise<string> => {
      const res = await page.request.post('/api/v1/evidence', {
        headers,
        multipart: {
          projectId,
          sessionId,
          title,
          file: {
            name: 'shot.png',
            mimeType: 'image/png',
            buffer: syntheticPng(36, 24, rgb),
          },
        },
      });
      expect(res.status()).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };

    const sharedShotId = await upload('Shared checkout screenshot', [200, 60, 60]);
    const failingImgShotId = await upload('Runtime failing screenshot', [50, 140, 210]);

    const createFinding = async (title: string, evidenceIds: string[]): Promise<string> => {
      const res = await page.request.post(`/api/v1/projects/${projectId}/findings`, {
        headers,
        data: {
          submissionId: crypto.randomUUID(),
          originSessionId: sessionId,
          title,
          description: `Description for ${title}`,
          severity: 'High',
          steps: '1. Reproduce defect',
          expectedResult: 'Expected result',
          actualResult: 'Actual defect',
          evidenceIds,
        },
      });
      expect(res.status()).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };

    const findingAlphaId = await createFinding('Finding Alpha Survives', [
      sharedShotId,
      failingImgShotId,
    ]);
    const findingBetaId = await createFinding('Finding Beta Survives', [sharedShotId]);

    const reportPath = `/clients/${clientId}/projects/${projectId}/report`;
    const projectPath = `/clients/${clientId}/projects/${projectId}`;

    // 1. Intercept failingImgShotId content with 503 to prove Ready rows still degrade to
    // "Evidence unavailable" in-browser AND remain visible under @media print emulation.
    const abortRoute = `**/api/v1/evidence/${failingImgShotId}/content`;
    await page.route(abortRoute, (route) => route.fulfill({ status: 503, body: 'unavailable' }));
    await page.goto(reportPath);

    await expect(page.getByRole('heading', { name: 'Finding Alpha Survives' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Finding Beta Survives' })).toBeVisible();
    const unavailableWarning = page.locator('[data-evidence-warning="unavailable"]').first();
    await expect(unavailableWarning).toBeVisible();
    await expect(unavailableWarning).toContainText('Evidence unavailable');

    // Emulate print media (distinct from human OS print preview) to check @media print CSS
    await page.emulateMedia({ media: 'print' });
    const printStyles = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { querySelector(selector: string): unknown | null };
        getComputedStyle(el: unknown): { display: string };
      };
      const header = g.document.querySelector('.site-header');
      const noPrint = g.document.querySelector('.no-print');
      const warning = g.document.querySelector('[data-evidence-warning="unavailable"]');
      const finding = g.document.querySelector('article');
      return {
        headerDisplay: header ? g.getComputedStyle(header).display : null,
        noPrintDisplay: noPrint ? g.getComputedStyle(noPrint).display : null,
        warningDisplay: warning ? g.getComputedStyle(warning).display : null,
        findingDisplay: finding ? g.getComputedStyle(finding).display : null,
      };
    });
    expect(printStyles.headerDisplay).toBe('none');
    expect(printStyles.noPrintDisplay).toBe('none');
    expect(printStyles.warningDisplay).not.toBe('none');
    expect(printStyles.findingDisplay).not.toBe('none');
    await page.emulateMedia({ media: 'screen' });
    await page.unroute(abortRoute);

    // 2. Deletion dialog accessibility: safe initial focus on Cancel, Tab/Shift+Tab trap,
    // Escape and Cancel zero-write close + focus restoration back to trigger button.
    await page.goto(projectPath);
    const deleteTrigger = page.locator(`button[data-delete-evidence-id="${sharedShotId}"]`);
    await expect(deleteTrigger).toBeVisible();
    await deleteTrigger.click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const cancelBtn = dialog.getByRole('button', { name: 'Cancel' });
    const confirmBtn = dialog.locator(`button[data-confirm-delete-evidence-id="${sharedShotId}"]`);

    // Wait for impact counts to load and verify distinct counts + survival notice
    await expect(dialog.locator('[data-deletion-impact-list="true"]')).toContainText(
      'Affected findings: 2',
    );
    await expect(dialog.locator('[data-deletion-impact-list="true"]')).toContainText(
      'Affected observations: 0',
    );
    await expect(dialog.locator('[data-deletion-impact-list="true"]')).toContainText(
      'Affected retests: 0',
    );
    await expect(dialog).toContainText(/Linked findings, their statuses, and their history will be preserved/i);

    // Safe initial focus on Cancel (not destructive Confirm button)
    await expect(cancelBtn).toBeFocused();

    // Keyboard containment: Tab cycles Cancel -> Confirm -> Cancel; Shift+Tab cycles back
    await page.keyboard.press('Tab');
    await expect(confirmBtn).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(cancelBtn).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(confirmBtn).toBeFocused();

    // Escape closes dialog without writing and restores focus to trigger button
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(deleteTrigger).toBeFocused();

    // Cancel button also closes without writing and restores focus to trigger
    await deleteTrigger.click();
    await expect(dialog).toBeVisible();
    await expect(confirmBtn).toBeEnabled();
    await cancelBtn.click();
    await expect(dialog).toHaveCount(0);
    await expect(deleteTrigger).toBeFocused();

    // Screenshot content is still readable after both cancellations
    const contentAfterCancel = await page.request.get(`/api/v1/evidence/${sharedShotId}/content`);
    expect(contentAfterCancel.status()).toBe(200);

    // 3. Inject provider delete failure -> confirm -> DeletionPending + immediate access denial -> Retry -> Deleted
    await writeFakeStorageFaultPlan({ failNextDelete: 1 });
    await deleteTrigger.click();
    await expect(dialog).toBeVisible();
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();

    // Dialog stays open in incomplete-deletion state with Retry deletion
    await expect(dialog.getByRole('heading', { name: /Incomplete screenshot deletion/i })).toBeVisible();
    const retryBtn = dialog.locator(`button[data-confirm-retry-delete-id="${sharedShotId}"]`);
    await expect(retryBtn).toBeVisible();

    // Content download is immediately blocked while DeletionPending
    const contentWhilePending = await page.request.get(`/api/v1/evidence/${sharedShotId}/content`);
    expect([404, 409, 410]).toContain(contentWhilePending.status());

    // Retry deletion inside the dialog -> completes cleanly and navigates back to project page
    await retryBtn.click();
    await expect(dialog).toHaveCount(0);

    // 4. Verify BOTH findings survive intact and report shows Deleted evidence tombstone without erased title
    await page.goto(reportPath);
    await expect(page.getByRole('heading', { name: 'Finding Alpha Survives' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Finding Beta Survives' })).toBeVisible();
    const deletedWarnings = page.locator('[data-evidence-warning="deleted"]');
    expect(await deletedWarnings.count()).toBe(2);
    await expect(deletedWarnings.first()).toContainText('Deleted evidence');
    await expect(page.getByText('Shared checkout screenshot')).toHaveCount(0);

    // Check individual finding detail pages too
    await page.goto(`/clients/${clientId}/projects/${projectId}/findings/${findingAlphaId}`);
    await expect(page.getByRole('heading', { name: 'Finding Alpha Survives' })).toBeVisible();
    await expect(page.getByText('Status: Open')).toBeVisible();
    await page.goto(`/clients/${clientId}/projects/${projectId}/findings/${findingBetaId}`);
    await expect(page.getByRole('heading', { name: 'Finding Beta Survives' })).toBeVisible();
    await expect(page.getByText('Status: Open')).toBeVisible();

    // 5. Logout and verify private access denial (SSR redirect to /login without protected content + API 401)
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL((u) => u.pathname === '/login');

    await page.goto(reportPath);
    await page.waitForURL((u) => u.pathname === '/login');
    await expect(page.getByText('Finding Alpha Survives')).toHaveCount(0);
    await expect(page.getByText('Browser Report & Delete Project')).toHaveCount(0);

    const anonReportApi = await page.request.get(
      `/api/v1/clients/${clientId}/projects/${projectId}/report`,
    );
    expect(anonReportApi.status()).toBe(401);
    expect(anonReportApi.headers()['cache-control'] ?? '').toContain('no-store');
    expect(await anonReportApi.text()).not.toContain('Finding Alpha Survives');

    const anonImpactApi = await page.request.get(
      `/api/v1/evidence/${failingImgShotId}/deletion-impact`,
    );
    expect(anonImpactApi.status()).toBe(401);

    const anonContentApi = await page.request.get(`/api/v1/evidence/${failingImgShotId}/content`);
    expect(anonContentApi.status()).toBe(401);

    expect(pageErrors).toEqual([]);
  });
});
