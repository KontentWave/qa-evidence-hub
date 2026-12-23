import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';

const ownerLogin = process.env.E2E_OWNER_LOGIN ?? 'owner@synthetic.invalid';
const ownerPassword = process.env.E2E_OWNER_PASSWORD ?? 'SyntheticOwnerPass!2026#Valid';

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

async function csrfHeaders(api: APIRequestContext, origin: string): Promise<Record<string, string>> {
  const res = await api.get('/api/v1/auth/csrf');
  expect(res.status()).toBe(200);
  return { Origin: origin, 'X-CSRF-Token': ((await res.json()) as { csrfToken: string }).csrfToken };
}

async function seedFindingRetryFixture(
  page: Page,
  origin: string,
  label: string,
): Promise<{ clientId: string; projectId: string; sessionId: string; shotIds: string[] }> {
  await page.goto('/login');
  await page.getByLabel('Login identifier', { exact: true }).fill(ownerLogin);
  await page.getByLabel('Password', { exact: true }).fill(ownerPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((u) => u.pathname === '/');

  const headers = await csrfHeaders(page.request, origin);
  const clientRes = await page.request.post('/api/v1/clients', {
    headers,
    data: { name: `${label} E2E Client` },
  });
  expect(clientRes.status()).toBe(201);
  const clientId = ((await clientRes.json()) as { id: string }).id;

  const projectRes = await page.request.post(`/api/v1/clients/${clientId}/projects`, {
    headers,
    data: { name: `${label} Checkout QA` },
  });
  expect(projectRes.status()).toBe(201);
  const projectId = ((await projectRes.json()) as { id: string }).id;

  const sessionRes = await page.request.post(`/api/v1/projects/${projectId}/sessions`, {
    headers,
    data: {
      purpose: `${label} Regression Session`,
      startedAt: '2026-12-23T10:00:00Z',
      environment: 'staging',
      browser: `Chromium ${label} E2E`,
    },
  });
  expect(sessionRes.status()).toBe(201);
  const sessionId = ((await sessionRes.json()) as { id: string }).id;

  const shotIds: string[] = [];
  for (const [title, rgb] of [
    [`${label} screenshot alpha`, [210, 50, 50]],
    [`${label} screenshot beta`, [40, 150, 90]],
  ] as const) {
    const uploadRes = await page.request.post('/api/v1/evidence', {
      headers,
      multipart: {
        projectId,
        sessionId,
        title,
        file: {
          name: 'retry-shot.png',
          mimeType: 'image/png',
          buffer: syntheticPng(24, 24, [rgb[0], rgb[1], rgb[2]]),
        },
      },
    });
    expect(uploadRes.status()).toBe(201);
    shotIds.push(((await uploadRes.json()) as { id: string }).id);
  }

  return { clientId, projectId, sessionId, shotIds };
}

test.describe('@P1-06 @S1 @AC03 @AC07 @browser Nginx finding creation, revisit, evidence reuse and private access', () => {
  test('login → upload → create finding with keyboard-reachable errors and kept inputs → revisit detail → reuse screenshot → logout', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const origin = new URL(baseURL!).origin;
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // 1. Sign in and create client, project and a session with saved context.
    await page.goto('/login');
    await page.getByLabel('Login identifier', { exact: true }).fill(ownerLogin);
    await page.getByLabel('Password', { exact: true }).fill(ownerPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL((u) => u.pathname === '/');

    await page.getByRole('link', { name: 'Clients', exact: true }).click();
    await page.getByLabel('Client name', { exact: true }).fill('Findings E2E Client');
    await page.getByRole('button', { name: 'Create client' }).click();
    await page.waitForURL(/\/clients\/[0-9a-f-]{36}$/i);
    await page.getByLabel('Project name', { exact: true }).fill('Findings Checkout QA');
    await page.getByRole('button', { name: 'Create project' }).click();
    await page.waitForURL(/\/clients\/[0-9a-f-]{36}\/projects\/[0-9a-f-]{36}$/i);
    const projectPath = new URL(page.url()).pathname;
    const projectId = projectPath.split('/').pop()!;

    await page.getByLabel('Purpose', { exact: true }).fill('Finding Regression 1');
    await page.locator('#session-started-at').fill('2026-12-15T10:00');
    await page.getByLabel('Environment (optional)', { exact: true }).fill('staging');
    await page.getByLabel('Browser (optional)', { exact: true }).fill('Chromium E2E');
    await page.getByRole('button', { name: 'Create session' }).click();
    await expect(page.getByRole('link', { name: 'Finding Regression 1' })).toBeVisible();

    // 2. Upload the screenshot that will be reused; then seed 50 newer captures so it moves to page 2.
    await page.locator('#evidence-session').selectOption({ label: 'Finding Regression 1' });
    await page.getByLabel('Screenshot title', { exact: true }).fill('Reusable payment error');
    await page.locator('#evidence-file').setInputFiles({
      name: 'payment-error.png',
      mimeType: 'image/png',
      buffer: syntheticPng(32, 24, [200, 40, 40]),
    });
    await page.getByRole('button', { name: 'Upload screenshot' }).click();
    const reusableImg = page.getByRole('img', { name: 'Reusable payment error' });
    await expect(reusableImg).toBeVisible();
    const reusableSrc = (await reusableImg.getAttribute('src'))!;
    const reusableId = reusableSrc.split('/')[4]!;

    const headers = await csrfHeaders(page.request, origin);
    const bulkPng = syntheticPng(8, 8, [20, 120, 200]);
    for (let i = 0; i < 50; i += 1) {
      const res = await page.request.post('/api/v1/evidence', {
        headers,
        multipart: {
          projectId,
          title: `Bulk capture ${String(i).padStart(2, '0')}`,
          file: { name: 'bulk.png', mimeType: 'image/png', buffer: bulkPng },
        },
      });
      expect(res.status()).toBe(201);
    }

    // 3. Open the finding form from the session page so the origin session is preselected.
    await page.goto(projectPath);
    await page.getByRole('link', { name: 'Finding Regression 1' }).click();
    await page.getByRole('link', { name: 'Record a finding from this session' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Record a finding' })).toBeVisible();
    await expect(page.locator('#finding-origin-session option:checked')).toContainText('Finding Regression 1');

    await page.getByLabel('Finding title', { exact: true }).fill('Payment submission fails');
    await page.getByLabel('Severity', { exact: true }).selectOption('High');
    await page.getByLabel('Description', { exact: true }).fill('Submitting payment shows an error.');
    await page.getByLabel('Steps to reproduce', { exact: true }).fill('Open checkout; submit test card');
    await page.getByLabel('Actual result', { exact: true }).fill('An error appears');
    await page.getByRole('checkbox', { name: /Bulk capture 49/ }).check();
    await expect(page.getByRole('checkbox', { name: /Reusable payment error/ })).toHaveCount(0);
    await page.getByRole('button', { name: 'Load older evidence' }).click();
    await page.getByRole('checkbox', { name: /Reusable payment error/ }).check();
    await expect(page.getByRole('checkbox', { name: /Bulk capture 49/ })).toBeChecked();

    // Missing expected result: focused, linked error summary; inputs and selections retained; keyboard reaches the link.
    await page.getByRole('button', { name: 'Save finding' }).click();
    const summary = page.locator('#finding-error-summary');
    await expect(summary).toBeFocused();
    await expect(summary.getByRole('link')).toHaveAttribute('href', '#finding-expected-result');
    await page.keyboard.press('Tab');
    const errorLink = summary.getByRole('link');
    await expect(errorLink).toBeFocused();
    const outline = await errorLink.evaluate(
      (el) =>
        (globalThis as unknown as { getComputedStyle(e: unknown): { outlineStyle: string } }).getComputedStyle(el)
          .outlineStyle,
    );
    expect(outline).not.toBe('none');
    await expect(page.getByLabel('Finding title', { exact: true })).toHaveValue('Payment submission fails');
    await expect(page.getByLabel('Actual result', { exact: true })).toHaveValue('An error appears');
    await expect(page.getByRole('checkbox', { name: /Reusable payment error/ })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: /Bulk capture 49/ })).toBeChecked();

    await page.getByLabel('Expected result', { exact: true }).fill('An order confirmation appears');
    await page.getByRole('button', { name: 'Save finding' }).click();
    await page.waitForURL(/\/findings\/[0-9a-f-]{36}$/i);
    const firstFindingPath = new URL(page.url()).pathname;

    // 4. Revisit the detail page: Open status, saved snapshot, both private screenshots, origin session reachable.
    await page.goto(firstFindingPath);
    await expect(page.getByRole('heading', { level: 1, name: 'Payment submission fails' })).toBeVisible();
    await expect(page.getByText('Status: Open')).toBeVisible();
    await expect(page.getByText('Chromium E2E')).toBeVisible();
    const detailImg = page.getByRole('img', { name: 'Reusable payment error' });
    await expect(detailImg).toBeVisible();
    expect(await detailImg.getAttribute('src')).toBe(reusableSrc);
    expect(await detailImg.evaluate((el) => (el as unknown as { naturalWidth: number }).naturalWidth)).toBe(32);
    await expect(page.getByText(/Created as Open by/)).toBeVisible();
    await page.getByRole('link', { name: 'Finding Regression 1' }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: 'Finding Regression 1' })).toBeVisible();
    await page.goBack();

    // 5. Reuse the same screenshot on a second finding from its detail page.
    const sessionId = (await page.getByRole('link', { name: 'Finding Regression 1' }).first().getAttribute('href'))!
      .split('/')
      .pop()!;
    const listed = await page.request.get(`/api/v1/projects/${projectId}/evidence`);
    const newestId = ((await listed.json()) as { items: Array<{ id: string }> }).items[0]!.id;
    const second = await page.request.post(`/api/v1/projects/${projectId}/findings`, {
      headers: await csrfHeaders(page.request, origin),
      data: {
        submissionId: crypto.randomUUID(),
        originSessionId: sessionId,
        title: 'Receipt email missing',
        description: 'No receipt is sent.',
        severity: 'Medium',
        steps: 'Complete checkout',
        expectedResult: 'Receipt email arrives',
        actualResult: 'No email',
        evidenceIds: [newestId],
      },
    });
    expect(second.status()).toBe(201);
    const secondPath = `${projectPath}/findings/${((await second.json()) as { id: string }).id}`;
    await page.goto(secondPath);
    const linkForm = page.locator('#finding-link-evidence');
    await linkForm.getByRole('button', { name: 'Load older evidence' }).click();
    await linkForm.getByRole('checkbox', { name: /Reusable payment error/ }).check();
    await page.getByRole('button', { name: 'Link selected evidence' }).click();
    await expect(page.getByRole('img', { name: 'Reusable payment error' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Linked evidence (2)' })).toBeVisible();
    expect(await page.getByRole('img', { name: 'Reusable payment error' }).getAttribute('src')).toBe(reusableSrc);

    await page.goto(`${projectPath}/findings`);
    await expect(page.getByRole('link', { name: 'Payment submission fails' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Receipt email missing' })).toBeVisible();

    // 6. Sign out: the finding page redirects to login and the reused screenshot is no longer served.
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL((u) => u.pathname === '/login');
    const anonPage = await page.request.get(firstFindingPath, { maxRedirects: 0 });
    expect([302, 303, 307]).toContain(anonPage.status());
    expect(anonPage.headers()['location']).toMatch(/\/login$/);
    expect(await anonPage.text()).not.toContain('Payment submission fails');
    const anonImage = await page.request.get(`/api/v1/evidence/${reusableId}/content`);
    expect(anonImage.status()).toBe(401);
    expect(anonImage.headers()['cache-control']).toBe('private, no-store, no-transform');
    expect(pageErrors).toEqual([]);
  });

  test('forwards the first finding POST once, drops its 201 response, and retries from the same form without duplicating the finding, Created event or screenshot links', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const origin = new URL(baseURL!).origin;
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/login');
    await page.getByLabel('Login identifier', { exact: true }).fill(ownerLogin);
    await page.getByLabel('Password', { exact: true }).fill(ownerPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL((u) => u.pathname === '/');

    const headers = await csrfHeaders(page.request, origin);
    const clientRes = await page.request.post('/api/v1/clients', {
      headers,
      data: { name: 'Retry Safety E2E Client' },
    });
    expect(clientRes.status()).toBe(201);
    const clientId = ((await clientRes.json()) as { id: string }).id;

    const projectRes = await page.request.post(`/api/v1/clients/${clientId}/projects`, {
      headers,
      data: { name: 'Retry Safety Checkout QA' },
    });
    expect(projectRes.status()).toBe(201);
    const projectId = ((await projectRes.json()) as { id: string }).id;

    const sessionRes = await page.request.post(`/api/v1/projects/${projectId}/sessions`, {
      headers,
      data: {
        purpose: 'Retry Regression Session',
        startedAt: '2026-12-18T10:00:00Z',
        environment: 'staging',
        browser: 'Chromium Retry E2E',
      },
    });
    expect(sessionRes.status()).toBe(201);
    const sessionId = ((await sessionRes.json()) as { id: string }).id;

    const shotIds: string[] = [];
    for (const [title, rgb] of [
      ['Retry screenshot alpha', [210, 50, 50]],
      ['Retry screenshot beta', [40, 150, 90]],
    ] as const) {
      const uploadRes = await page.request.post('/api/v1/evidence', {
        headers,
        multipart: {
          projectId,
          sessionId,
          title,
          file: {
            name: 'retry-shot.png',
            mimeType: 'image/png',
            buffer: syntheticPng(24, 24, [rgb[0], rgb[1], rgb[2]]),
          },
        },
      });
      expect(uploadRes.status()).toBe(201);
      shotIds.push(((await uploadRes.json()) as { id: string }).id);
    }

    await page.goto(`/clients/${clientId}/projects/${projectId}/findings/new?sessionId=${sessionId}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Record a finding' })).toBeVisible();
    await page.getByLabel('Finding title', { exact: true }).fill('Lost response duplicate check');
    await page.getByLabel('Severity', { exact: true }).selectOption('Critical');
    await page.getByLabel('Description', { exact: true }).fill('Checkout hangs when network drops.');
    await page.getByLabel('Steps to reproduce', { exact: true }).fill('Submit checkout once; retry after drop');
    await page.getByLabel('Expected result', { exact: true }).fill('Exactly one finding is recorded');
    await page.getByLabel('Actual result', { exact: true }).fill('Response dropped before browser confirmation');
    await page.getByRole('checkbox', { name: /Retry screenshot alpha/ }).check();
    await page.getByRole('checkbox', { name: /Retry screenshot beta/ }).check();

    let postCount = 0;
    let firstCreatedFindingId: string | null = null;
    const postedSubmissionIds: string[] = [];
    await page.route(`**/api/v1/projects/${projectId}/findings`, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      postCount += 1;
      const bodyJson = route.request().postDataJSON() as { submissionId?: string };
      if (typeof bodyJson.submissionId === 'string') {
        postedSubmissionIds.push(bodyJson.submissionId);
      }
      if (postCount === 1) {
        const upstream = await route.fetch();
        expect(upstream.status()).toBe(201);
        const created = (await upstream.json()) as { id: string };
        firstCreatedFindingId = created.id;
        await upstream.dispose();
        await route.abort('connectionreset');
        return;
      }
      await route.continue();
    });

    await page.getByRole('button', { name: 'Save finding' }).click();
    const summary = page.locator('#finding-error-summary');
    await expect(summary).toBeFocused();
    await expect(summary).toContainText('same submission ID');
    await expect(page.getByLabel('Finding title', { exact: true })).toHaveValue('Lost response duplicate check');
    await expect(page.getByLabel('Finding title', { exact: true })).toBeDisabled();
    await expect(page.getByRole('checkbox', { name: /Retry screenshot alpha/ })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: /Retry screenshot beta/ })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: /Retry screenshot alpha/ })).toBeDisabled();
    expect(firstCreatedFindingId).toMatch(/^[0-9a-f-]{36}$/i);

    await page.getByRole('button', { name: 'Retry saving finding' }).click();
    await page.waitForURL(/\/findings\/[0-9a-f-]{36}$/i);
    expect(postCount).toBe(2);
    expect(postedSubmissionIds).toHaveLength(2);
    expect(postedSubmissionIds[0]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(postedSubmissionIds[1]).toBe(postedSubmissionIds[0]);
    expect(postedSubmissionIds[0]).not.toBe(firstCreatedFindingId);

    const openedFindingId = new URL(page.url()).pathname.split('/').pop()!;
    expect(openedFindingId).toBe(firstCreatedFindingId);

    const listRes = await page.request.get(`/api/v1/projects/${projectId}/findings`);
    expect(listRes.status()).toBe(200);
    const listBody = (await listRes.json()) as { items: Array<{ id: string }> };
    expect(listBody.items.map((item) => item.id)).toEqual([firstCreatedFindingId]);

    const detailRes = await page.request.get(
      `/api/v1/projects/${projectId}/findings/${firstCreatedFindingId!}`,
    );
    expect(detailRes.status()).toBe(200);
    const detailBody = (await detailRes.json()) as {
      id: string;
      events: Array<{ eventType: string }>;
      evidenceLinks: Array<{ evidence: { id: string } }>;
    };
    expect(detailBody.id).toBe(firstCreatedFindingId);
    expect(detailBody.events).toHaveLength(1);
    expect(detailBody.events[0]!.eventType).toBe('Created');
    expect(detailBody.evidenceLinks).toHaveLength(2);
    expect(detailBody.evidenceLinks.map((link) => link.evidence.id).sort()).toEqual([...shotIds].sort());
    expect(pageErrors).toEqual([]);
  });

  for (const retryStatus of [408, 429] as const) {
    test(`forwards the first finding POST once, drops its 201 response, preserves submissionId and payload across HTTP ${retryStatus} on retry, and opens the original finding on the third request`, async ({
      page,
      baseURL,
    }) => {
      test.setTimeout(180_000);
      const origin = new URL(baseURL!).origin;
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const label = `Retry HTTP ${retryStatus}`;
      const { clientId, projectId, sessionId, shotIds } = await seedFindingRetryFixture(
        page,
        origin,
        label,
      );

      await page.goto(`/clients/${clientId}/projects/${projectId}/findings/new?sessionId=${sessionId}`);
      await expect(page.getByRole('heading', { level: 1, name: 'Record a finding' })).toBeVisible();
      await page.getByLabel('Finding title', { exact: true }).fill(`Lost response ${retryStatus} check`);
      await page.getByLabel('Severity', { exact: true }).selectOption('Critical');
      await page.getByLabel('Description', { exact: true }).fill(`Checkout retry hits HTTP ${retryStatus}.`);
      await page
        .getByLabel('Steps to reproduce', { exact: true })
        .fill(`Submit once; drop 201; retry into ${retryStatus}; retry again`);
      await page.getByLabel('Expected result', { exact: true }).fill('Exactly one finding is recorded');
      await page
        .getByLabel('Actual result', { exact: true })
        .fill(`First 201 lost and second attempt returned HTTP ${retryStatus}`);
      await page.getByRole('checkbox', { name: new RegExp(`${label} screenshot alpha`) }).check();
      await page.getByRole('checkbox', { name: new RegExp(`${label} screenshot beta`) }).check();

      let postCount = 0;
      let firstCreatedFindingId: string | null = null;
      const postedPayloads: Array<Record<string, unknown>> = [];

      await page.route(`**/api/v1/projects/${projectId}/findings`, async (route) => {
        if (route.request().method() !== 'POST') {
          await route.continue();
          return;
        }
        postCount += 1;
        postedPayloads.push(route.request().postDataJSON() as Record<string, unknown>);
        if (postCount === 1) {
          const upstream = await route.fetch();
          expect(upstream.status()).toBe(201);
          const created = (await upstream.json()) as { id: string };
          firstCreatedFindingId = created.id;
          await upstream.dispose();
          await route.abort('connectionreset');
          return;
        }
        if (postCount === 2) {
          await route.fulfill({
            status: retryStatus,
            contentType: 'application/json',
            body: JSON.stringify(
              retryStatus === 408
                ? { code: 'REQUEST_TIMEOUT', message: 'Request timed out.' }
                : { code: 'TOO_MANY_REQUESTS', message: 'Too many requests.' },
            ),
          });
          return;
        }
        await route.continue();
      });

      // 1. First POST succeeds on API, then response is dropped before reaching Chromium.
      await page.getByRole('button', { name: 'Save finding' }).click();
      const summary = page.locator('#finding-error-summary');
      await expect(summary).toBeFocused();
      await expect(summary).toContainText('same submission ID');
      await expect(page.getByLabel('Finding title', { exact: true })).toBeDisabled();
      await expect(
        page.getByRole('checkbox', { name: new RegExp(`${label} screenshot alpha`) }),
      ).toBeDisabled();
      await expect(
        page.getByRole('checkbox', { name: new RegExp(`${label} screenshot beta`) }),
      ).toBeChecked();
      expect(firstCreatedFindingId).toMatch(/^[0-9a-f-]{36}$/i);

      // 2. Manual retry hits HTTP 408 or 429: form must remain locked with the same submission ID and offer manual retry.
      await page.getByRole('button', { name: 'Retry saving finding' }).click();
      await expect(summary).toBeFocused();
      await expect(summary).toContainText(
        retryStatus === 408 ? 'timed out' : 'Too many requests',
      );
      await expect(summary).toContainText('same submission ID');
      await expect(page.getByLabel('Finding title', { exact: true })).toHaveValue(
        `Lost response ${retryStatus} check`,
      );
      await expect(page.getByLabel('Finding title', { exact: true })).toBeDisabled();
      await expect(
        page.getByRole('checkbox', { name: new RegExp(`${label} screenshot alpha`) }),
      ).toBeChecked();
      await expect(
        page.getByRole('checkbox', { name: new RegExp(`${label} screenshot alpha`) }),
      ).toBeDisabled();
      await expect(
        page.getByRole('checkbox', { name: new RegExp(`${label} screenshot beta`) }),
      ).toBeChecked();
      await expect(page.getByRole('button', { name: 'Retry saving finding' })).toBeEnabled();
      expect(postCount).toBe(2);

      // 3. Third request forwards to Nginx/API and opens the original finding without duplicates.
      await page.getByRole('button', { name: 'Retry saving finding' }).click();
      await page.waitForURL(/\/findings\/[0-9a-f-]{36}$/i);
      await expect(
        page.getByRole('heading', { level: 1, name: `Lost response ${retryStatus} check` }),
      ).toBeVisible();

      expect(postCount).toBe(3);
      expect(postedPayloads).toHaveLength(3);
      const firstSubmissionId = postedPayloads[0]!.submissionId;
      expect(typeof firstSubmissionId).toBe('string');
      expect(firstSubmissionId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(firstSubmissionId).not.toBe(firstCreatedFindingId);
      expect(postedPayloads[1]).toEqual(postedPayloads[0]);
      expect(postedPayloads[2]).toEqual(postedPayloads[0]);

      const openedFindingId = new URL(page.url()).pathname.split('/').pop()!;
      expect(openedFindingId).toBe(firstCreatedFindingId);

      const listRes = await page.request.get(`/api/v1/projects/${projectId}/findings`);
      expect(listRes.status()).toBe(200);
      const listBody = (await listRes.json()) as { items: Array<{ id: string }> };
      expect(listBody.items.map((item) => item.id)).toEqual([firstCreatedFindingId]);

      const detailRes = await page.request.get(
        `/api/v1/projects/${projectId}/findings/${firstCreatedFindingId!}`,
      );
      expect(detailRes.status()).toBe(200);
      const detailBody = (await detailRes.json()) as {
        id: string;
        events: Array<{ eventType: string }>;
        evidenceLinks: Array<{ evidence: { id: string } }>;
      };
      expect(detailBody.id).toBe(firstCreatedFindingId);
      expect(detailBody.events).toHaveLength(1);
      expect(detailBody.events[0]!.eventType).toBe('Created');
      expect(detailBody.evidenceLinks).toHaveLength(2);
      expect(detailBody.evidenceLinks.map((link) => link.evidence.id).sort()).toEqual(
        [...shotIds].sort(),
      );
      expect(pageErrors).toEqual([]);
    });
  }

  test('holds detail-page navigation deterministically after 201, blocks repeated submits, and opens the saved finding via the keyboard-accessible link without repeating POST', async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const origin = new URL(baseURL!).origin;
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const label = 'Nav Guard';
    await page.setViewportSize({ width: 1280, height: 1600 });
    const { clientId, projectId, sessionId, shotIds } = await seedFindingRetryFixture(
      page,
      origin,
      label,
    );

    await page.goto(`/clients/${clientId}/projects/${projectId}/findings/new?sessionId=${sessionId}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Record a finding' })).toBeVisible();
    await page.getByLabel('Finding title', { exact: true }).fill('Navigation guard duplicate check');
    await page.getByLabel('Severity', { exact: true }).selectOption('High');
    await page.getByLabel('Description', { exact: true }).fill('Slow detail-page load after 201.');
    await page
      .getByLabel('Steps to reproduce', { exact: true })
      .fill('Save finding; attempt duplicate clicks while detail page GET is held');
    await page.getByLabel('Expected result', { exact: true }).fill('Form stays locked and navigates once');
    await page.getByLabel('Actual result', { exact: true }).fill('Detail page GET delayed deterministically');
    await page.getByRole('checkbox', { name: new RegExp(`${label} screenshot alpha`) }).check();
    await page.getByRole('checkbox', { name: new RegExp(`${label} screenshot beta`) }).check();

    let postCount = 0;
    let createdFindingId: string | null = null;
    await page.route(`**/api/v1/projects/${projectId}/findings`, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      postCount += 1;
      const upstream = await route.fetch();
      const rawBody = await upstream.text();
      if (postCount === 1) {
        expect(upstream.status()).toBe(201);
        createdFindingId = (JSON.parse(rawBody) as { id: string }).id;
      }
      await route.fulfill({
        status: upstream.status(),
        headers: upstream.headers(),
        body: rawBody,
      });
      await upstream.dispose();
    });

    let signalDetailGet1Started!: () => void;
    const detailGet1Started = new Promise<void>((resolve) => {
      signalDetailGet1Started = resolve;
    });
    let releaseDetailGet1!: () => void;
    const detailGet1Released = new Promise<void>((resolve) => {
      releaseDetailGet1 = resolve;
    });
    let signalDetailGet2Started!: () => void;
    const detailGet2Started = new Promise<void>((resolve) => {
      signalDetailGet2Started = resolve;
    });
    let releaseDetailGet2!: () => void;
    const detailGet2Released = new Promise<void>((resolve) => {
      releaseDetailGet2 = resolve;
    });
    let detailGetCount = 0;
    const detailGetUrls: string[] = [];

    await page.route(
      new RegExp(`/clients/${clientId}/projects/${projectId}/findings/[0-9a-f-]{36}$`, 'i'),
      async (route) => {
        if (route.request().method() !== 'GET') {
          await route.continue();
          return;
        }
        detailGetCount += 1;
        detailGetUrls.push(new URL(route.request().url()).pathname);
        if (detailGetCount === 1) {
          signalDetailGet1Started();
          await detailGet1Released;
          await route.continue().catch(() => {});
          return;
        }
        if (detailGetCount === 2) {
          signalDetailGet2Started();
          await detailGet2Released;
          await route.continue().catch(() => {});
          return;
        }
        await route.continue();
      },
    );

    try {
      const saveButton = page.getByRole('button', { name: 'Save finding' });
      const titleInput = page.getByLabel('Finding title', { exact: true });
      await saveButton.scrollIntoViewIfNeeded();
      const saveBox = await saveButton.boundingBox();
      const titleBox = await titleInput.boundingBox();
      expect(saveBox).not.toBeNull();
      expect(titleBox).not.toBeNull();

      await saveButton.click();
      await detailGet1Started;

      expect(postCount).toBe(1);
      expect(createdFindingId).toMatch(/^[0-9a-f-]{36}$/i);
      const expectedDetailPath = `/clients/${clientId}/projects/${projectId}/findings/${createdFindingId!}`;
      expect(detailGetUrls[0]).toBe(expectedDetailPath);

      // While GET #1 is held pending, #finding-saved-summary is synchronously focused; Enter must not submit again.
      await page.keyboard.press('Enter');
      expect(postCount).toBe(1);
      expect(detailGetCount).toBe(1);

      // Tab from the focused saved status banner lands on the keyboard-accessible link; Enter issues GET #2 (no POST).
      await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
      await detailGet2Started;
      expect(postCount).toBe(1);
      expect(detailGetCount).toBe(2);
      expect(detailGetUrls[1]).toBe(expectedDetailPath);

      // While GET #2 is held pending, real mouse clicks on the form/submit area and Enter cannot trigger another POST.
      await page.mouse.click(saveBox!.x + saveBox!.width / 2, saveBox!.y + saveBox!.height / 2);
      await page.mouse.click(saveBox!.x + saveBox!.width / 2, saveBox!.y + saveBox!.height / 2);
      await page.mouse.click(titleBox!.x + titleBox!.width / 2, titleBox!.y + titleBox!.height / 2);
      await page.keyboard.press('Enter');
      expect(postCount).toBe(1);

      // Release GET #2 so the detail page finishes loading through Nginx.
      releaseDetailGet2();
      await page.waitForURL(new RegExp(`/findings/${createdFindingId!}$`, 'i'));
      await expect(
        page.getByRole('heading', { level: 1, name: 'Navigation guard duplicate check' }),
      ).toBeVisible();
    } finally {
      releaseDetailGet1();
      releaseDetailGet2();
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }

    expect(postCount).toBe(1);
    expect(detailGetCount).toBe(2);

    const listRes = await page.request.get(`/api/v1/projects/${projectId}/findings`);
    expect(listRes.status()).toBe(200);
    const listBody = (await listRes.json()) as { items: Array<{ id: string }> };
    expect(listBody.items.map((item) => item.id)).toEqual([createdFindingId]);

    const detailRes = await page.request.get(
      `/api/v1/projects/${projectId}/findings/${createdFindingId!}`,
    );
    expect(detailRes.status()).toBe(200);
    const detailBody = (await detailRes.json()) as {
      id: string;
      events: Array<{ eventType: string }>;
      evidenceLinks: Array<{ evidence: { id: string } }>;
    };
    expect(detailBody.id).toBe(createdFindingId);
    expect(detailBody.events).toHaveLength(1);
    expect(detailBody.events[0]!.eventType).toBe('Created');
    expect(detailBody.evidenceLinks).toHaveLength(2);
    expect(detailBody.evidenceLinks.map((link) => link.evidence.id).sort()).toEqual(
      [...shotIds].sort(),
    );
    expect(pageErrors).toEqual([]);
  });
});
