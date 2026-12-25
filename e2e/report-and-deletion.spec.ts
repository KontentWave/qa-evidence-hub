import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { type APIRequestContext, expect, test } from '@playwright/test';

const execFileAsync = promisify(execFile);

const ownerLogin = process.env.E2E_OWNER_LOGIN ?? 'owner@synthetic.invalid';
const ownerPassword = process.env.E2E_OWNER_PASSWORD ?? 'SyntheticOwnerPass!2026#Valid';
const composeProject = process.env.E2E_COMPOSE_PROJECT ?? '';
const expectedAppVersion = process.env.E2E_EXPECTED_APP_VERSION?.trim() || 'unknown';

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
    const delayedSuccessShotId = await upload('Delayed loading screenshot', [36, 160, 92]);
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
      delayedSuccessShotId,
      failingImgShotId,
    ]);
    const findingBetaId = await createFinding('Finding Beta Survives', [sharedShotId]);

    const reportPath = `/clients/${clientId}/projects/${projectId}/report`;
    const projectPath = `/clients/${clientId}/projects/${projectId}`;

    // 1. Hold both delayedSuccessShotId and failingImgShotId beyond the 5-second print-wait timeout
    // to prove automated print emulation (distinct from human OS print preview) hides the signed-in
    // login identifier, keeps verified build metadata + report details visible, and displays a
    // print-visible "Evidence still loading" notice beside each unresolved screenshot for both
    // Print report button and Ctrl+P beforeprint — then clears on success or switches to
    // "Evidence unavailable" on 503 with zero stale/double-counted warnings.
    await page.addInitScript(() => {
      const win = globalThis as unknown as {
        __qaehPrintSnapshots: Array<{
          loadingWarnings: number;
          unavailableWarnings: number;
          statusText: string;
        }>;
        print: () => void;
      };
      win.__qaehPrintSnapshots = [];
      win.print = () => {
        const g = globalThis as unknown as {
          document: {
            querySelector(sel: string): { textContent: string | null } | null;
            querySelectorAll(sel: string): ArrayLike<unknown>;
          };
        };
        win.__qaehPrintSnapshots.push({
          loadingWarnings: g.document.querySelectorAll('[data-evidence-warning="loading"]').length,
          unavailableWarnings: g.document.querySelectorAll('[data-evidence-warning="unavailable"]')
            .length,
          statusText: g.document.querySelector('.no-print [role="status"]')?.textContent ?? '',
        });
      };
    });

    let releaseDelayedSuccess!: () => void;
    const delayedSuccessGate = new Promise<void>((resolve) => {
      releaseDelayedSuccess = resolve;
    });
    let releaseDelayedFail!: () => void;
    const delayedFailGate = new Promise<void>((resolve) => {
      releaseDelayedFail = resolve;
    });

    const delayedSuccessRoute = `**/api/v1/evidence/${delayedSuccessShotId}/content`;
    const delayedFailRoute = `**/api/v1/evidence/${failingImgShotId}/content`;
    await page.route(delayedSuccessRoute, async (route) => {
      await delayedSuccessGate;
      await route.continue();
    });
    await page.route(delayedFailRoute, async (route) => {
      await delayedFailGate;
      await route.fulfill({ status: 503, body: 'unavailable' });
    });

    await page.goto(reportPath, { waitUntil: 'domcontentloaded' });

    await expect(page.getByRole('heading', { name: 'Finding Alpha Survives' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Finding Beta Survives' })).toBeVisible();

    // Screen mode preserves the normal signed-in owner header and shows verified build identity
    await expect(page.locator('.owner-meta')).toBeVisible();
    await expect(page.locator('.owner-meta')).toContainText(ownerLogin);
    await expect(page.getByText(`Build: ${expectedAppVersion} (production)`)).toBeVisible();
    expect(expectedAppVersion).not.toBe('0.1.0');
    await expect(page.getByText('v0.1.0')).toHaveCount(0);

    // Wait for both copies of sharedShotId (Finding Alpha & Finding Beta) to finish loading
    // while the two held screenshots remain pending
    const sharedImgs = page.locator(`img[data-evidence-id="${sharedShotId}"]`);
    await expect(sharedImgs).toHaveCount(2);
    await expect(sharedImgs.nth(0)).toHaveAttribute('data-load-state', 'loaded');
    await expect(sharedImgs.nth(1)).toHaveAttribute('data-load-state', 'loaded');

    // Trigger Print report button while both held images exceed the 5-second timeout
    await page.locator('#print-report-button').click();
    await expect(page.locator('.no-print [role="status"]')).toContainText(
      /2 screenshot\(s\) were still loading/i,
      { timeout: 15_000 },
    );

    const snapshotAtTimeout = await page.evaluate(
      () =>
        (
          globalThis as unknown as {
            __qaehPrintSnapshots: Array<{
              loadingWarnings: number;
              unavailableWarnings: number;
              statusText: string;
            }>;
          }
        ).__qaehPrintSnapshots[0],
    );
    expect(snapshotAtTimeout).toEqual({
      loadingWarnings: 2,
      unavailableWarnings: 0,
      statusText: expect.stringContaining('2 screenshot(s) were still loading'),
    });

    // Also verify browser Ctrl+P beforeprint path + @media print emulation (automated emulation,
    // distinct from human OS print preview)
    await page.evaluate(() => {
      (globalThis as unknown as { dispatchEvent(ev: Event): boolean }).dispatchEvent(
        new Event('beforeprint'),
      );
    });
    await page.emulateMedia({ media: 'print' });

    const printWhileHeld = await page.evaluate(
      ({ login, delayedId, sharedId }) => {
        const g = globalThis as unknown as {
          document: {
            querySelector(selector: string): {
              textContent: string | null;
              getAttribute(name: string): string | null;
            } | null;
            querySelectorAll(selector: string): ArrayLike<{ textContent: string | null }>;
          };
          getComputedStyle(el: unknown): { display: string };
        };
        const isVisible = (el: unknown): boolean => {
          let cur = el as { parentElement?: unknown } | null;
          while (cur) {
            if (g.getComputedStyle(cur).display === 'none') {
              return false;
            }
            cur = (cur.parentElement ?? null) as { parentElement?: unknown } | null;
          }
          return true;
        };
        const header = g.document.querySelector('.site-header');
        const noPrint = g.document.querySelector('.no-print');
        const ownerMeta = g.document.querySelector('.owner-meta');
        const h1 = g.document.querySelector('h1');
        const generatedTime = g.document.querySelector('time');
        const loadingNotice = g.document.querySelector(
          `[data-evidence-id="${delayedId}"][data-evidence-warning="loading"]`,
        );
        const loadingImg = g.document.querySelector(
          `img[data-evidence-id="${delayedId}"][data-load-state="loading"]`,
        );
        const loadedImg = g.document.querySelector(
          `img[data-evidence-id="${sharedId}"][data-load-state="loaded"]`,
        );
        const caption = g.document.querySelector('.evidence-caption');
        const visibleTextContainsLogin = Array.from(
          g.document.querySelectorAll('h1, h2, h3, p, dt, dd, li, figcaption, span, strong'),
        ).some((el) => isVisible(el) && (el.textContent ?? '').includes(login));
        return {
          headerDisplay: header ? g.getComputedStyle(header).display : null,
          noPrintDisplay: noPrint ? g.getComputedStyle(noPrint).display : null,
          ownerMetaDisplay: ownerMeta ? g.getComputedStyle(ownerMeta).display : null,
          h1Visible: h1 ? isVisible(h1) : false,
          generatedTimeVisible: generatedTime ? isVisible(generatedTime) : false,
          captionVisible: caption ? isVisible(caption) : false,
          loadingNoticeVisible: loadingNotice ? isVisible(loadingNotice) : false,
          loadingImgDisplay: loadingImg ? g.getComputedStyle(loadingImg).display : null,
          loadedImgVisible: loadedImg ? isVisible(loadedImg) : false,
          visibleTextContainsLogin,
        };
      },
      { login: ownerLogin, delayedId: delayedSuccessShotId, sharedId: sharedShotId },
    );

    expect(printWhileHeld.headerDisplay).toBe('none');
    expect(printWhileHeld.noPrintDisplay).toBe('none');
    expect(printWhileHeld.ownerMetaDisplay).toBe('none');
    expect(printWhileHeld.visibleTextContainsLogin).toBe(false);
    expect(printWhileHeld.h1Visible).toBe(true);
    expect(printWhileHeld.generatedTimeVisible).toBe(true);
    expect(printWhileHeld.captionVisible).toBe(true);
    expect(printWhileHeld.loadingNoticeVisible).toBe(true);
    expect(printWhileHeld.loadingImgDisplay).toBe('none');
    expect(printWhileHeld.loadedImgVisible).toBe(true);

    // Release delayedSuccessShotId (200 PNG) and delayedFailShotId (503) and verify clean state transitions
    await page.emulateMedia({ media: 'screen' });
    releaseDelayedSuccess();
    releaseDelayedFail();

    const delayedImg = page.locator(`img[data-evidence-id="${delayedSuccessShotId}"]`);
    await expect(delayedImg).toHaveAttribute('data-load-state', 'loaded');
    await expect(
      page.locator(`[data-evidence-id="${delayedSuccessShotId}"][data-evidence-warning="loading"]`),
    ).toHaveCount(0);

    const unavailableWarning = page.locator(
      `[data-evidence-id="${failingImgShotId}"][data-evidence-warning="unavailable"]`,
    );
    await expect(unavailableWarning).toBeVisible();
    await expect(unavailableWarning).toContainText('Evidence unavailable');
    await expect(page.locator('[data-evidence-warning="loading"]')).toHaveCount(0);

    // Print again after resolution: zero loading warnings, exact 1 unavailable warning, no double-counting
    await page.locator('#print-report-button').click();
    await expect(page.locator('.no-print [role="status"]')).toContainText(
      /1 linked screenshot\(s\) are unavailable/i,
    );
    const snapshotAfterResolution = await page.evaluate(
      () =>
        (
          globalThis as unknown as {
            __qaehPrintSnapshots: Array<{
              loadingWarnings: number;
              unavailableWarnings: number;
              statusText: string;
            }>;
          }
        ).__qaehPrintSnapshots[1],
    );
    expect(snapshotAfterResolution).toEqual({
      loadingWarnings: 0,
      unavailableWarnings: 1,
      statusText: expect.stringContaining('1 linked screenshot(s) are unavailable'),
    });

    // Under print emulation after resolution: loaded delayed screenshot + unavailable warning are visible
    await page.emulateMedia({ media: 'print' });
    const printAfterResolution = await page.evaluate(
      ({ delayedId, failedId }) => {
        const g = globalThis as unknown as {
          document: { querySelector(selector: string): unknown | null };
          getComputedStyle(el: unknown): { display: string };
        };
        const resolvedImg = g.document.querySelector(
          `img[data-evidence-id="${delayedId}"][data-load-state="loaded"]`,
        );
        const warning = g.document.querySelector(
          `[data-evidence-id="${failedId}"][data-evidence-warning="unavailable"]`,
        );
        const finding = g.document.querySelector('article');
        return {
          resolvedImgDisplay: resolvedImg ? g.getComputedStyle(resolvedImg).display : null,
          warningDisplay: warning ? g.getComputedStyle(warning).display : null,
          findingDisplay: finding ? g.getComputedStyle(finding).display : null,
        };
      },
      { delayedId: delayedSuccessShotId, failedId: failingImgShotId },
    );
    expect(printAfterResolution.resolvedImgDisplay).not.toBe('none');
    expect(printAfterResolution.warningDisplay).not.toBe('none');
    expect(printAfterResolution.findingDisplay).not.toBe('none');
    await page.emulateMedia({ media: 'screen' });
    await page.unroute(delayedSuccessRoute);
    await page.unroute(delayedFailRoute);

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
