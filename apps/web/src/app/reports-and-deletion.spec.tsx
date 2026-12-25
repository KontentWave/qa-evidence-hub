// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ProjectReportPage from '../../app/clients/[clientId]/projects/[projectId]/report/page';
import {
  IncompleteDeletionControls,
  ReadyEvidenceDeleteAction,
} from '../components/delete-evidence-dialog';
import { ReportEvidenceImage } from '../components/report-evidence-image';
import { ReportPrintControls } from '../components/report-print-controls';
import * as apiModule from '../lib/api';

const OWNER = {
  id: '11111111-1111-4111-8111-111111111111',
  loginIdentifier: 'owner@synthetic.invalid',
  timezone: 'Europe/Bratislava',
};

const CLIENT_ID = '22222222-2222-4222-8222-222222222222';
const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const EVIDENCE_ID = '44444444-4444-4444-8444-444444444444';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ReportEvidenceImage & ReportPrintControls (P1-07)', () => {
  it('renders a print-visible loading notice beside the finding, clears it on load, and switches cleanly to Evidence unavailable on error', () => {
    const { container } = render(
      <ReportEvidenceImage
        alt="Screenshot for Checkout bug: Disabled CTA"
        caption="Disabled CTA"
        description="Captured on checkout"
        evidenceId={EVIDENCE_ID}
        sanitizedUrl="https://staging.example.invalid/checkout"
        sourceSessionLabel="Sprint 14"
        src={`/api/v1/evidence/${EVIDENCE_ID}/content`}
        timestampsLabel="Submitted 2026-12-24 13:00 (Europe/Bratislava)"
      />,
    );

    // While loading, print-visible notice is rendered outside .no-print (covers both Print button and Ctrl+P)
    const loadingNotice = container.querySelector('[data-evidence-warning="loading"]');
    expect(loadingNotice).toBeTruthy();
    expect(loadingNotice?.closest('.no-print')).toBeNull();
    expect(screen.getByText('Evidence still loading')).toBeTruthy();

    const img = screen.getByRole('img', { name: /Disabled CTA/i });
    expect(img.getAttribute('loading')).toBe('eager');
    expect(img.getAttribute('data-load-state')).toBe('loading');

    // Successful load clears the loading notice completely
    fireEvent.load(img);
    expect(container.querySelector('[data-evidence-warning="loading"]')).toBeNull();
    expect(img.getAttribute('data-load-state')).toBe('loaded');

    // Subsequent error replaces the figure with Evidence unavailable (no stale loading warning)
    fireEvent.error(img);
    expect(container.querySelector('[data-evidence-warning="loading"]')).toBeNull();
    expect(container.querySelector('[data-evidence-warning="unavailable"]')).toBeTruthy();
    expect(screen.getByText('Evidence unavailable')).toBeTruthy();
    expect(screen.getByText(/Caption: Disabled CTA/)).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('syncs image state synchronously on native Ctrl+P beforeprint event', () => {
    const { container } = render(
      <ReportEvidenceImage
        alt="Screenshot for Ctrl+P test"
        caption="Ctrl+P shot"
        description={null}
        evidenceId={EVIDENCE_ID}
        sanitizedUrl={null}
        sourceSessionLabel="Sprint 14"
        src={`/api/v1/evidence/${EVIDENCE_ID}/content`}
        timestampsLabel="Submitted 2026-12-24 13:00 (Europe/Bratislava)"
      />,
    );

    const img = screen.getByRole('img', { name: /Ctrl\+P test/i });
    Object.defineProperty(img, 'complete', { value: false, configurable: true });
    window.dispatchEvent(new Event('beforeprint'));
    expect(container.querySelector('[data-evidence-warning="loading"]')).toBeTruthy();

    // If image completed before Ctrl+P, beforeprint clears loading notice synchronously
    Object.defineProperty(img, 'complete', { value: true, configurable: true });
    Object.defineProperty(img, 'naturalWidth', { value: 64, configurable: true });
    window.dispatchEvent(new Event('beforeprint'));
    expect(container.querySelector('[data-evidence-warning="loading"]')).toBeNull();
    expect(img.getAttribute('data-load-state')).toBe('loaded');

    // If image failed before Ctrl+P, beforeprint switches to Evidence unavailable synchronously
    Object.defineProperty(img, 'naturalWidth', { value: 0, configurable: true });
    window.dispatchEvent(new Event('beforeprint'));
    expect(container.querySelector('[data-evidence-warning="loading"]')).toBeNull();
    expect(container.querySelector('[data-evidence-warning="unavailable"]')).toBeTruthy();
  });

  it('commits print-visible notices and accurate counts before invoking window.print without double-counting failed images', async () => {
    let observedStatusDuringPrint = '';
    let observedLoadingWarningsDuringPrint = 0;
    let observedUnavailableWarningsDuringPrint = 0;

    const onPrint = vi.fn(() => {
      observedStatusDuringPrint =
        document.querySelector('.no-print [role="status"]')?.textContent ?? '';
      observedLoadingWarningsDuringPrint = document.querySelectorAll(
        '[data-evidence-warning="loading"]',
      ).length;
      observedUnavailableWarningsDuringPrint = document.querySelectorAll(
        '[data-evidence-warning="unavailable"]',
      ).length;
    });

    const slowId = '44444444-4444-4444-8444-444444444441';
    const failId = '44444444-4444-4444-8444-444444444442';

    render(
      <div>
        <ReportEvidenceImage
          alt="Slow shot"
          caption="Slow shot"
          description={null}
          evidenceId={slowId}
          sanitizedUrl={null}
          sourceSessionLabel="Sprint 14"
          src={`/api/v1/evidence/${slowId}/content`}
          timestampsLabel="Submitted 2026-12-24 13:00"
        />
        <ReportEvidenceImage
          alt="Failing shot"
          caption="Failing shot"
          description={null}
          evidenceId={failId}
          sanitizedUrl={null}
          sourceSessionLabel="Sprint 14"
          src={`/api/v1/evidence/${failId}/content`}
          timestampsLabel="Submitted 2026-12-24 13:00"
        />
        <ReportPrintControls expectedImageCount={2} imageWaitTimeoutMs={30} onPrint={onPrint} />
      </div>,
    );

    const slowImg = screen.getByRole('img', { name: 'Slow shot' });
    const failImg = screen.getByRole('img', { name: 'Failing shot' });
    Object.defineProperty(slowImg, 'complete', { value: false, configurable: true });
    Object.defineProperty(failImg, 'complete', { value: false, configurable: true });

    // Start print while both are loading; failImg errors before timeout while slowImg remains pending
    fireEvent.click(screen.getByRole('button', { name: /Print report/i }));
    Object.defineProperty(failImg, 'complete', { value: true, configurable: true });
    Object.defineProperty(failImg, 'naturalWidth', { value: 0, configurable: true });
    fireEvent.error(failImg);

    await waitFor(() => expect(onPrint).toHaveBeenCalledTimes(1));

    // Verified INSIDE onPrint (before window.print blocks): exact DOM & counts, zero double-counting
    expect(observedLoadingWarningsDuringPrint).toBe(1);
    expect(observedUnavailableWarningsDuringPrint).toBe(1);
    expect(observedStatusDuringPrint).toContain('1 screenshot(s) were still loading');
    expect(observedStatusDuringPrint).toContain('1 were unavailable');

    // Now slowImg finishes loading -> loading notice clears and subsequent Print reports only 1 unavailable
    Object.defineProperty(slowImg, 'complete', { value: true, configurable: true });
    Object.defineProperty(slowImg, 'naturalWidth', { value: 120, configurable: true });
    fireEvent.load(slowImg);
    expect(document.querySelectorAll('[data-evidence-warning="loading"]').length).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: /Print report/i }));
    await waitFor(() => expect(onPrint).toHaveBeenCalledTimes(2));
    expect(observedLoadingWarningsDuringPrint).toBe(0);
    expect(observedUnavailableWarningsDuringPrint).toBe(1);
    expect(observedStatusDuringPrint).toContain('1 linked screenshot(s) are unavailable');
  });

  it('calls window.print only when initiated by the owner and accurately totals unavailable warnings plus failed images', async () => {
    const onPrint = vi.fn();
    render(
      <div>
        <div data-evidence-warning="unavailable">Evidence unavailable</div>
        <img alt="Failed loaded shot" data-report-evidence-image="true" src="/api/v1/evidence/x/content" />
        <ReportPrintControls expectedImageCount={2} imageWaitTimeoutMs={50} onPrint={onPrint} />
      </div>,
    );

    const img = screen.getByRole('img', { name: 'Failed loaded shot' });
    Object.defineProperty(img, 'complete', { value: true, configurable: true });
    Object.defineProperty(img, 'naturalWidth', { value: 0, configurable: true });

    expect(onPrint).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Print report/i }));

    await waitFor(() => expect(onPrint).toHaveBeenCalledTimes(1));
    expect(
      screen.getByText(/2 linked screenshot\(s\) are unavailable and marked with an Evidence unavailable warning/i),
    ).toBeTruthy();
  });
});

describe('ReadyEvidenceDeleteAction & IncompleteDeletionControls (P1-07)', () => {
  it('opens accessible dialog with safe initial focus on Cancel, traps Tab, closes on Escape without writes, and restores focus', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/deletion-impact')) {
        return new Response(
          JSON.stringify({
            evidenceId: EVIDENCE_ID,
            projectId: PROJECT_ID,
            state: 'Ready',
            canDelete: true,
            affectedFindingCount: 2,
            affectedObservationCount: 0,
            affectedRetestCount: 0,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected write request: ${url}`);
    });

    render(
      <ReadyEvidenceDeleteAction
        evidenceId={EVIDENCE_ID}
        evidenceLabel="Checkout error shot"
        fetchImpl={fetchMock as typeof globalThis.fetch}
        projectId={PROJECT_ID}
        returnPath={`/clients/${CLIENT_ID}/projects/${PROJECT_ID}`}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'Delete screenshot' });
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog');
    const cancelButton = screen.getByRole('button', { name: 'Cancel' });
    expect(document.activeElement).toBe(cancelButton);

    await waitFor(() => {
      expect(screen.getByText(/Affected findings:/i)).toBeTruthy();
      expect(screen.getByText(/Affected observations:/i)).toBeTruthy();
      expect(screen.getByText(/Affected retests:/i)).toBeTruthy();
    });
    const confirmButton = screen.getByRole('button', { name: 'Confirm deletion' });
    expect(confirmButton.hasAttribute('disabled')).toBe(false);

    // Tab containment wraps cleanly within dialog
    confirmButton.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(cancelButton);
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(confirmButton);
    expect(dialog).toBeTruthy();

    // Escape closes with zero writes and restores focus to trigger
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('refreshes counts on 409 DELETION_IMPACT_CHANGED and handles DeletionPending -> Retry deletion', async () => {
    const onNavigate = vi.fn();
    let deleteAttempt = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/deletion-impact')) {
        return new Response(
          JSON.stringify({
            evidenceId: EVIDENCE_ID,
            projectId: PROJECT_ID,
            state: 'Ready',
            canDelete: true,
            affectedFindingCount: 1,
            affectedObservationCount: 0,
            affectedRetestCount: 0,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/auth/csrf')) {
        return new Response(JSON.stringify({ csrfToken: 'tok-123' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/delete')) {
        deleteAttempt += 1;
        if (deleteAttempt === 1) {
          return new Response(
            JSON.stringify({
              code: 'DELETION_IMPACT_CHANGED',
              message: 'Affected finding count changed',
              affectedFindingCount: 2,
              affectedObservationCount: 0,
              affectedRetestCount: 0,
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          );
        }
        if (deleteAttempt === 2) {
          return new Response(
            JSON.stringify({
              evidenceId: EVIDENCE_ID,
              operationId: 'op-1',
              state: 'DeletionPending',
              quotaReleased: false,
              deletedAt: null,
              affectedFindingCount: 2,
              affectedObservationCount: 0,
              affectedRetestCount: 0,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            evidenceId: EVIDENCE_ID,
            operationId: 'op-1',
            state: 'Deleted',
            quotaReleased: true,
            deletedAt: '2026-12-24T12:15:00.000Z',
            affectedFindingCount: 2,
            affectedObservationCount: 0,
            affectedRetestCount: 0,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    render(
      <ReadyEvidenceDeleteAction
        evidenceId={EVIDENCE_ID}
        evidenceLabel="Checkout error shot"
        fetchImpl={fetchMock as typeof globalThis.fetch}
        onNavigate={onNavigate}
        projectId={PROJECT_ID}
        returnPath={`/clients/${CLIENT_ID}/projects/${PROJECT_ID}`}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Delete screenshot' }));
    const confirmBtn = await waitFor(() => {
      const btn = screen.getByRole('button', { name: 'Confirm deletion' });
      expect(btn.hasAttribute('disabled')).toBe(false);
      return btn;
    });

    // 1st attempt -> 409 impact changed updates count from 1 to 2 and focuses error summary
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      const alert = screen.getByRole('alert');
      expect(alert.textContent).toContain('Affected links changed');
      expect(document.activeElement).toBe(alert);
      expect(screen.getByText('2')).toBeTruthy();
    });

    // 2nd attempt -> DeletionPending shows incomplete deletion + Retry deletion button and focuses error summary
    fireEvent.click(screen.getByRole('button', { name: 'Confirm deletion' }));
    const retryBtn = await screen.findByRole('button', { name: 'Retry deletion' });
    const pendingAlert = screen.getByRole('alert');
    expect(pendingAlert.textContent).toContain('Deletion is incomplete');
    expect(document.activeElement).toBe(pendingAlert);

    // 3rd attempt -> retry completes deletion and navigates back
    fireEvent.click(retryBtn);
    await waitFor(() =>
      expect(onNavigate).toHaveBeenCalledWith(`/clients/${CLIENT_ID}/projects/${PROJECT_ID}`),
    );
  });

  it('offers Retry check when impact fails to load and handles already-deleted impact without Confirm deletion', async () => {
    let impactCalls = 0;
    const onNavigate = vi.fn();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/deletion-impact')) {
        impactCalls += 1;
        if (impactCalls === 1) {
          return new Response(JSON.stringify({ message: 'Transient backend error' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            evidenceId: EVIDENCE_ID,
            projectId: PROJECT_ID,
            state: 'Deleted',
            canDelete: false,
            affectedFindingCount: 1,
            affectedObservationCount: 0,
            affectedRetestCount: 0,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    render(
      <ReadyEvidenceDeleteAction
        evidenceId={EVIDENCE_ID}
        evidenceLabel="Checkout error shot"
        fetchImpl={fetchMock as typeof globalThis.fetch}
        onNavigate={onNavigate}
        projectId={PROJECT_ID}
        returnPath={`/clients/${CLIENT_ID}/projects/${PROJECT_ID}`}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Delete screenshot' }));
    const retryCheckBtn = await screen.findByRole('button', { name: 'Retry check' });
    expect(document.activeElement).toBe(screen.getByRole('alert'));

    fireEvent.click(retryCheckBtn);
    const refreshBtn = await screen.findByRole('button', { name: 'Refresh view' });
    expect(screen.queryByRole('button', { name: 'Confirm deletion' })).toBeNull();
    expect(screen.getByText(/already been deleted/i)).toBeTruthy();

    fireEvent.click(refreshBtn);
    expect(onNavigate).toHaveBeenCalledWith(`/clients/${CLIENT_ID}/projects/${PROJECT_ID}`);
  });

  it('retries incomplete deletion from standalone IncompleteDeletionControls and focuses error summary on failure', async () => {
    const onNavigate = vi.fn();
    let attempt = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v1/auth/csrf')) {
        return new Response(JSON.stringify({ csrfToken: 'tok-123' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      attempt += 1;
      if (attempt === 1) {
        return new Response(
          JSON.stringify({
            evidenceId: EVIDENCE_ID,
            operationId: 'op-1',
            state: 'DeletionPending',
            quotaReleased: false,
            deletedAt: null,
            affectedFindingCount: 1,
            affectedObservationCount: 0,
            affectedRetestCount: 0,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          evidenceId: EVIDENCE_ID,
          operationId: 'op-1',
          state: 'Deleted',
          quotaReleased: true,
          deletedAt: '2026-12-24T12:15:00.000Z',
          affectedFindingCount: 1,
          affectedObservationCount: 0,
          affectedRetestCount: 0,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    render(
      <IncompleteDeletionControls
        evidenceId={EVIDENCE_ID}
        fetchImpl={fetchMock as typeof globalThis.fetch}
        onNavigate={onNavigate}
        projectId={PROJECT_ID}
        returnPath={`/clients/${CLIENT_ID}/projects/${PROJECT_ID}`}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Retry deletion' }));
    await waitFor(() => {
      const alert = screen.getByRole('alert');
      expect(alert.textContent).toContain('Deletion is still incomplete');
      expect(document.activeElement).toBe(alert);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Retry deletion' }));
    await waitFor(() =>
      expect(onNavigate).toHaveBeenCalledWith(`/clients/${CLIENT_ID}/projects/${PROJECT_ID}`),
    );
  });
});

describe('ProjectReportPage SSR rendering (P1-07)', () => {
  it('renders project report metadata, counts, and distinct warnings for unavailable, deletion_pending, and deleted evidence', async () => {
    vi.spyOn(apiModule, 'requireAuthenticatedOwner').mockResolvedValue(OWNER);
    vi.spyOn(apiModule, 'fetchProjectReportForOwner').mockResolvedValue({
      kind: 'ok',
      data: {
        generatedAt: '2026-12-24T12:00:00.000Z',
        ownerTimezone: 'Europe/Bratislava',
        scope: {
          type: 'project',
          label: 'Project-wide across all sessions and statuses',
          includesUnlinkedEvidence: false,
        },
        snapshotNote: 'Reflects saved project state at report generation time.',
        environment: {
          applicationName: 'QA Evidence Hub',
          applicationVersion: 'sha-ff9f2bdbd562',
          nodeEnv: 'test',
        },
        client: { id: CLIENT_ID, name: 'Acme Retail', notes: 'Synthetic notes' },
        project: {
          id: PROJECT_ID,
          clientId: CLIENT_ID,
          name: 'Release 2.7',
          status: 'Active',
          description: 'Checkout QA',
          testingContext: 'Staging',
          instructions: 'Verify checkout',
          createdAt: '2026-12-20T10:00:00.000Z',
          updatedAt: '2026-12-20T10:00:00.000Z',
        },
        summary: {
          totalFindings: 1,
          totalSessions: 1,
          distinctLinkedEvidenceCount: 3,
          linkedEvidenceLinkCount: 3,
          countsBySeverity: { Critical: 0, High: 1, Medium: 0, Low: 0 },
          countsByStatus: { Open: 1, 'Awaiting Retest': 0, 'Verified Fixed': 0, Rejected: 0 },
        },
        sessions: [
          {
            id: '55555555-5555-4555-8555-555555555555',
            purpose: 'Regression pass',
            environment: 'staging',
            device: 'Desktop',
            os: 'Linux',
            browser: 'Chromium',
            buildVersion: '2.7.0',
            notes: null,
            startedAt: '2026-12-24T10:00:00.000Z',
            createdAt: '2026-12-24T10:00:00.000Z',
          },
        ],
        findings: [
          {
            id: '66666666-6666-4666-8666-666666666666',
            projectId: PROJECT_ID,
            title: 'Checkout freeze <script>alert(1)</script>',
            severity: 'High',
            status: 'Open',
            description: 'Button freezes',
            steps: 'Submit coupon',
            expectedResult: 'Button enabled',
            actualResult: 'Button disabled',
            originSessionId: '55555555-5555-4555-8555-555555555555',
            originSessionPurpose: 'Regression pass',
            originSessionStartedAt: '2026-12-24T10:00:00.000Z',
            originContext: {
              environment: 'staging',
              device: 'Desktop',
              os: 'Linux',
              browser: 'Chromium',
              buildVersion: '2.7.0',
            },
            createdAt: '2026-12-24T10:30:00.000Z',
            updatedAt: '2026-12-24T10:30:00.000Z',
            evidenceLinks: [
              {
                linkId: 'l-unavail',
                linkedAt: '2026-12-24T10:31:00.000Z',
                evidence: {
                  id: 'e-1',
                  kind: 'Screenshot',
                  state: 'Ready',
                  availability: 'unavailable',
                  warningMessage: 'Evidence unavailable',
                  caption: 'Missing shot',
                  description: null,
                  sanitizedUrl: 'https://staging.example.invalid/checkout',
                  sessionId: null,
                  sessionPurpose: null,
                  mimeType: 'image/png',
                  pixelWidth: 10,
                  pixelHeight: 10,
                  capturedAt: null,
                  submittedAt: '2026-12-24T10:15:00.000Z',
                  deletedAt: null,
                  contentPath: null,
                },
              },
              {
                linkId: 'l-pending',
                linkedAt: '2026-12-24T10:32:00.000Z',
                evidence: {
                  id: 'e-2',
                  kind: 'Screenshot',
                  state: 'DeletionPending',
                  availability: 'deletion_pending',
                  warningMessage: 'Evidence deletion is pending',
                  caption: 'Deleting shot',
                  description: null,
                  sanitizedUrl: null,
                  sessionId: null,
                  sessionPurpose: null,
                  mimeType: 'image/png',
                  pixelWidth: 10,
                  pixelHeight: 10,
                  capturedAt: null,
                  submittedAt: '2026-12-24T10:16:00.000Z',
                  deletedAt: null,
                  contentPath: null,
                },
              },
              {
                linkId: 'l-deleted',
                linkedAt: '2026-12-24T10:33:00.000Z',
                evidence: {
                  id: 'e-3',
                  kind: 'Screenshot',
                  state: 'Deleted',
                  availability: 'deleted',
                  warningMessage: 'Evidence was permanently deleted',
                  caption: null,
                  description: null,
                  sanitizedUrl: null,
                  sessionId: null,
                  sessionPurpose: null,
                  mimeType: null,
                  pixelWidth: null,
                  pixelHeight: null,
                  capturedAt: null,
                  submittedAt: '2026-12-24T10:17:00.000Z',
                  deletedAt: '2026-12-24T11:00:00.000Z',
                  contentPath: null,
                },
              },
            ],
          },
        ],
      },
    });

    const element = await ProjectReportPage({
      params: Promise.resolve({ clientId: CLIENT_ID, projectId: PROJECT_ID }),
    });
    const { container } = render(element);

    expect(screen.getByText('Evidence unavailable')).toBeTruthy();
    expect(screen.getByText('Evidence deletion pending')).toBeTruthy();
    expect(screen.getByText('Deleted evidence')).toBeTruthy();
    expect(screen.getByText(/Checkout freeze <script>alert\(1\)<\/script>/)).toBeTruthy();
    expect(container.querySelector('script')).toBeNull();

    // Signed-in login identifier stays visible on screen but is marked .no-print for printed reports,
    // while report title, timestamp, scope, and verified build identity stay print-visible.
    const ownerMeta = container.querySelector('.owner-meta');
    expect(ownerMeta).toBeTruthy();
    expect(ownerMeta?.classList.contains('no-print')).toBe(true);
    expect(ownerMeta?.textContent).toContain(OWNER.loginIdentifier);

    const printableClone = container.cloneNode(true) as HTMLElement;
    for (const hidden of printableClone.querySelectorAll('.no-print, .owner-meta')) {
      hidden.remove();
    }
    expect(printableClone.textContent).not.toContain(OWNER.loginIdentifier);
    expect(printableClone.textContent).toContain('Project report — Release 2.7');
    expect(printableClone.textContent).toContain('Europe/Bratislava');
    expect(printableClone.textContent).toContain('Project-wide across all sessions and statuses');
    expect(printableClone.textContent).toContain('QA Evidence Hub · Build: sha-ff9f2bdbd562 (test)');
    expect(container.textContent).not.toContain('v0.1.0');
  });
});
