import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CaptureEvidenceForm } from '../components/capture-evidence-form';
import { EvidenceList } from '../components/evidence-list';

const CLIENT_ID = '11111111-2222-4333-8444-555555555555';
const PROJECT_ID = '22222222-3333-4444-8555-666666666666';
const SESSION_ID = '33333333-4444-4555-8666-777777777777';
const OPERATION_ID = '44444444-5555-4666-8777-888888888888';
const EVIDENCE_ID = '55555555-6666-4777-8888-999999999999';

describe('P1-05 Next.js screenshot capture, URL preview, recovery, discard, and private image rendering', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows privacy reminder, confirms project/session context, falls back cleanly when clipboard read is unavailable, and previews/confirms sanitized URLs', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/v1/auth/csrf') {
        return new Response(JSON.stringify({ csrfToken: 'csrf-token-123' }), { status: 200 });
      }
      if (url === '/api/v1/evidence') {
        const body = init?.body as FormData;
        expect(body.get('projectId')).toBe(PROJECT_ID);
        expect(body.get('sessionId')).toBe(SESSION_ID);
        expect(body.get('title')).toBe('Checkout total screenshot');
        expect(body.get('urlMode')).toBe('origin_only');
        expect(body.get('confirmedSanitizedUrl')).toBe('https://example.test/');
        return new Response(
          JSON.stringify({
            id: EVIDENCE_ID,
            state: 'Ready',
          }),
          { status: 201 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const navigatedTo: string[] = [];

    render(
      <CaptureEvidenceForm
        clientId={CLIENT_ID}
        defaultSessionId={SESSION_ID}
        fetchImpl={fetchMock as unknown as typeof fetch}
        onNavigate={(p) => navigatedTo.push(p)}
        ownerTimezone="Europe/Bratislava"
        projectId={PROJECT_ID}
        projectName="Checkout QA"
        returnPath={`/clients/${CLIENT_ID}/projects/${PROJECT_ID}`}
        sessions={[{ id: SESSION_ID, purpose: 'Regression 1' }]}
      />,
    );

    expect(screen.getByText(/Privacy reminder:/i)).toBeTruthy();
    expect(screen.getByText('Checkout QA')).toBeTruthy();
    expect(screen.getAllByText('Regression 1').length).toBeGreaterThanOrEqual(1);

    await waitFor(() => {
      expect(
        screen.getByText(/Clipboard image read is unavailable in this browser/i),
      ).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText('Screenshot title'), {
      target: { value: 'Checkout total screenshot' },
    });

    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'checkout.png', {
      type: 'image/png',
    });
    fireEvent.change(
      screen.getByLabelText(/Choose screenshot file/i),
      { target: { files: [pngFile] } },
    );

    // Enter URL with credentials, sensitive path, query, and fragment
    fireEvent.change(screen.getByLabelText('Tested page URL (optional)'), {
      target: {
        value: 'https://user:secret@example.test/customers/private-person?token=abc#frag',
      },
    });
    expect(screen.getByText('Sanitized URL to save: https://example.test/customers/private-person')).toBeTruthy();

    // Switch to Origin only (/)
    fireEvent.click(screen.getByLabelText('Origin only (replace path with /)'));
    expect(screen.getByText('Sanitized URL to save: https://example.test/')).toBeTruthy();

    // Submitting before confirming sanitized URL focuses error summary
    fireEvent.click(screen.getByRole('button', { name: 'Upload screenshot' }));
    const errorSummary = await screen.findByRole('alert');
    await waitFor(() => {
      expect(document.activeElement).toBe(errorSummary);
    });
    expect(errorSummary.textContent).toMatch(/Confirm the sanitized URL preview/i);

    // Confirm preview and submit
    fireEvent.click(screen.getByLabelText('Confirm sanitized URL preview (https://example.test/)'));
    fireEvent.click(screen.getByRole('button', { name: 'Upload screenshot' }));

    await waitFor(() => {
      expect(navigatedTo).toEqual([`/clients/${CLIENT_ID}/projects/${PROJECT_ID}`]);
    });
  });

  it('preserves safe inputs while clearing raw URL on validation failure, and handles retry + discard on recoverable 503 storage failure', async () => {
    let uploadAttempt = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/v1/auth/csrf') {
        return new Response(JSON.stringify({ csrfToken: 'csrf-token-456' }), { status: 200 });
      }
      if (url === '/api/v1/evidence') {
        uploadAttempt += 1;
        if (uploadAttempt === 1) {
          return new Response(
            JSON.stringify({
              code: 'BAD_REQUEST',
              message: 'Request validation failed.',
              fieldErrors: [{ field: 'file', issues: ['Corrupt image'] }],
            }),
            { status: 400 },
          );
        }
        return new Response(
          JSON.stringify({
            code: 'STORAGE_UNAVAILABLE',
            message: 'Storage provider failed before commit.',
            operationId: OPERATION_ID,
            evidenceId: EVIDENCE_ID,
            state: 'Failed',
          }),
          { status: 503 },
        );
      }
      if (url === `/api/v1/evidence/operations/${OPERATION_ID}/retry`) {
        return new Response(JSON.stringify({ id: EVIDENCE_ID, state: 'Ready' }), { status: 200 });
      }
      if (url === `/api/v1/evidence/operations/${OPERATION_ID}/discard`) {
        return new Response(
          JSON.stringify({
            operationId: OPERATION_ID,
            evidenceId: EVIDENCE_ID,
            state: 'Deleted',
            quotaReleased: true,
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const navigatedTo: string[] = [];

    render(
      <CaptureEvidenceForm
        clientId={CLIENT_ID}
        fetchImpl={fetchMock as unknown as typeof fetch}
        onNavigate={(p) => navigatedTo.push(p)}
        ownerTimezone="Europe/Bratislava"
        projectId={PROJECT_ID}
        projectName="Checkout QA"
        returnPath={`/clients/${CLIENT_ID}/projects/${PROJECT_ID}`}
        sessions={[]}
      />,
    );

    fireEvent.change(screen.getByLabelText('Screenshot title'), {
      target: { value: 'Preserved Screenshot Title' },
    });
    fireEvent.change(screen.getByLabelText('Description (optional)'), {
      target: { value: 'Preserved description text' },
    });
    fireEvent.change(screen.getByLabelText('Tested browser (optional)'), {
      target: { value: 'Firefox 133' },
    });
    fireEvent.change(screen.getByLabelText('Tested page URL (optional)'), {
      target: { value: 'https://user:secret@example.test/checkout?token=1' },
    });
    fireEvent.click(
      screen.getByLabelText('Confirm sanitized URL preview (https://example.test/checkout)'),
    );

    const badFile = new File([new Uint8Array([1, 2, 3])], 'bad.png', { type: 'image/png' });
    fireEvent.change(screen.getByLabelText(/Choose screenshot file/i), {
      target: { files: [badFile] },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Upload screenshot' }));

    const alert1 = await screen.findByRole('alert');
    await waitFor(() => {
      expect(document.activeElement).toBe(alert1);
    });
    // Safe inputs remain preserved while raw URL was cleared!
    expect((screen.getByLabelText('Screenshot title') as HTMLInputElement).value).toBe(
      'Preserved Screenshot Title',
    );
    expect((screen.getByLabelText('Description (optional)') as HTMLTextAreaElement).value).toBe(
      'Preserved description text',
    );
    expect((screen.getByLabelText('Tested browser (optional)') as HTMLInputElement).value).toBe(
      'Firefox 133',
    );
    expect((screen.getByLabelText('Tested page URL (optional)') as HTMLInputElement).value).toBe(
      '',
    );

    // Reselect valid file via paste event and hit recoverable 503 storage failure
    const pastedFile = new File([new Uint8Array([137, 80, 78, 71])], 'pasted.png', {
      type: 'image/png',
    });
    fireEvent.paste(screen.getByLabelText('Screenshot title'), {
      clipboardData: {
        items: [
          {
            type: 'image/png',
            getAsFile: () => pastedFile,
          },
        ],
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Upload screenshot' }));

    await screen.findByRole('region', { name: 'Unfinished upload recovery' });
    expect(screen.getByRole('button', { name: 'Retry upload' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Discard upload' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry upload' }));

    await waitFor(() => {
      expect(navigatedTo).toContain(`/clients/${CLIENT_ID}/projects/${PROJECT_ID}`);
    });
  });

  it('renders Ready screenshots via direct /api/v1/evidence/:id/content <img> without /_next/image and supports list-level retry/discard', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/v1/auth/csrf') {
        return new Response(JSON.stringify({ csrfToken: 'csrf-list-789' }), { status: 200 });
      }
      if (url === `/api/v1/evidence/operations/${OPERATION_ID}/discard`) {
        return new Response(
          JSON.stringify({
            operationId: OPERATION_ID,
            evidenceId: '66666666-7777-4888-8999-aaaaaaaaaaaa',
            state: 'Deleted',
            quotaReleased: true,
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const navigated: string[] = [];

    render(
      <EvidenceList
        fetchImpl={fetchMock as unknown as typeof fetch}
        items={[
          {
            id: EVIDENCE_ID,
            operationId: null,
            projectId: PROJECT_ID,
            sessionId: SESSION_ID,
            kind: 'Screenshot',
            state: 'Ready',
            title: 'Payment form screenshot',
            description: 'Button clipped on 1280px viewport',
            sourceLabel: 'Desktop Linux',
            tags: ['checkout'],
            capturedAt: null,
            submittedAt: '2026-11-29T10:00:00.000Z',
            sanitizedUrl: 'https://example.test/checkout',
            pageTitle: 'Checkout',
            viewport: '1280x800',
            testedBrowser: 'Chromium',
            mimeType: 'image/png',
            byteSize: 2048,
            sha256: 'a'.repeat(64),
            pixelWidth: 800,
            pixelHeight: 600,
            contentPath: `/api/v1/evidence/${EVIDENCE_ID}/content`,
          },
          {
            id: '66666666-7777-4888-8999-aaaaaaaaaaaa',
            operationId: OPERATION_ID,
            projectId: PROJECT_ID,
            sessionId: null,
            kind: 'Screenshot',
            state: 'Failed',
            title: 'Interrupted screenshot',
            description: null,
            sourceLabel: null,
            tags: [],
            capturedAt: null,
            submittedAt: '2026-11-29T10:05:00.000Z',
            sanitizedUrl: null,
            pageTitle: null,
            viewport: null,
            testedBrowser: null,
            mimeType: 'image/png',
            byteSize: 1024,
            sha256: 'b'.repeat(64),
            pixelWidth: 400,
            pixelHeight: 300,
            contentPath: null,
          },
        ]}
        onNavigate={(p) => navigated.push(p)}
        ownerTimezone="Europe/Bratislava"
        returnPath={`/clients/${CLIENT_ID}/projects/${PROJECT_ID}`}
        sessionLabelsById={{ [SESSION_ID]: 'Regression 1' }}
      />,
    );

    const img = screen.getByRole('img', { name: 'Payment form screenshot' });
    expect(img.getAttribute('src')).toBe(`/api/v1/evidence/${EVIDENCE_ID}/content`);
    expect(img.getAttribute('src')).not.toContain('/_next/image');
    expect(screen.getByText('Status: Ready')).toBeTruthy();
    expect(screen.getByText('Status: Failed')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Discard upload' }));
    await waitFor(() => {
      expect(navigated).toEqual([`/clients/${CLIENT_ID}/projects/${PROJECT_ID}`]);
    });
  });
});
