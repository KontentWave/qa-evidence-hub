import type { EvidenceSummary, FindingDetail } from '@qa-evidence-hub/api-client';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import FindingDetailPage from '../../app/clients/[clientId]/projects/[projectId]/findings/[findingId]/page';
import NewFindingPage from '../../app/clients/[clientId]/projects/[projectId]/findings/new/page';
import FindingListPage from '../../app/clients/[clientId]/projects/[projectId]/findings/page';
import { CreateFindingForm } from '../components/create-finding-form';
import { LinkFindingEvidenceForm } from '../components/link-finding-evidence-form';
import * as apiModule from '../lib/api';

const OWNER = {
  id: '11111111-2222-4333-8444-555555555555',
  loginIdentifier: 'owner@synthetic.invalid',
  timezone: 'Europe/Bratislava',
};
const CLIENT_ID = '22222222-3333-4444-8555-666666666666';
const PROJECT_ID = '33333333-4444-4555-8666-777777777777';
const SESSION_ID = '44444444-5555-4666-8777-888888888888';
const OLD_SESSION_ID = '44444444-5555-4666-8777-888888888880';
const FINDING_ID = '55555555-6666-4777-8888-999999999999';
const EVIDENCE_NEW = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const EVIDENCE_OLD = '66666666-7777-4888-8999-aaaaaaaaaaab';
const EVIDENCE_DELETED = '66666666-7777-4888-8999-aaaaaaaaaaac';

function evidence(id: string, title: string, sessionId: string | null = SESSION_ID): EvidenceSummary {
  return {
    id,
    operationId: null,
    projectId: PROJECT_ID,
    sessionId,
    kind: 'Screenshot',
    state: 'Ready',
    title,
    description: null,
    sourceLabel: null,
    tags: [],
    capturedAt: null,
    submittedAt: '2026-12-01T09:00:00.000Z',
    sanitizedUrl: null,
    pageTitle: null,
    viewport: null,
    testedBrowser: null,
    mimeType: 'image/png',
    byteSize: 100,
    sha256: 'a'.repeat(64),
    pixelWidth: 10,
    pixelHeight: 10,
    contentPath: `/api/v1/evidence/${id}/content`,
  };
}

const SESSION = {
  id: SESSION_ID,
  projectId: PROJECT_ID,
  purpose: 'Regression 1',
  startedAt: '2026-12-01T09:00:00.000Z',
  endedAt: null,
  environment: 'staging',
  device: null,
  os: null,
  browser: 'Firefox',
  buildVersion: null,
  notes: null,
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-01T09:00:00.000Z',
};

const DETAIL: FindingDetail = {
  id: FINDING_ID,
  projectId: PROJECT_ID,
  originSessionId: SESSION_ID,
  title: '<script>alert(1)</script> Payment fails',
  severity: 'High',
  status: 'Open',
  evidenceCount: 2,
  createdBy: OWNER.id,
  createdAt: '2026-12-01T09:30:00.000Z',
  updatedAt: '2026-12-01T09:30:00.000Z',
  description: 'Submitting payment shows an error',
  steps: 'Open checkout\nSubmit',
  expectedResult: 'Order confirmed',
  actualResult: 'Error shown',
  originContext: { environment: 'staging', device: null, os: null, browser: 'Firefox', buildVersion: null },
  originSession: { id: SESSION_ID, purpose: 'Regression 1', startedAt: '2026-12-01T09:00:00.000Z' },
  evidenceLinks: [
    {
      id: 'link-1',
      linkedAt: '2026-12-01T09:30:00.000Z',
      evidence: {
        id: EVIDENCE_NEW,
        kind: 'Screenshot',
        state: 'Ready',
        title: 'Payment error',
        sessionId: null,
        sessionPurpose: null,
        submittedAt: '2026-12-01T09:00:00.000Z',
        deletedAt: null,
        mimeType: 'image/png',
        pixelWidth: 10,
        pixelHeight: 10,
        contentPath: `/api/v1/evidence/${EVIDENCE_NEW}/content`,
      },
    },
    {
      id: 'link-2',
      linkedAt: '2026-12-01T09:31:00.000Z',
      evidence: {
        id: EVIDENCE_DELETED,
        kind: 'Screenshot',
        state: 'Deleted',
        title: null,
        sessionId: null,
        sessionPurpose: null,
        submittedAt: '2026-12-01T09:00:00.000Z',
        deletedAt: '2026-12-01T09:35:00.000Z',
        mimeType: null,
        pixelWidth: null,
        pixelHeight: null,
        contentPath: null,
      },
    },
  ],
  events: [{ id: 'event-1', eventType: 'Created', actorId: OWNER.id, occurredAt: '2026-12-01T09:30:00.000Z' }],
};

function mockProjectContext(status: 'Active' | 'Archived' = 'Active') {
  vi.spyOn(apiModule, 'requireAuthenticatedOwner').mockResolvedValue(OWNER);
  vi.spyOn(apiModule, 'getRawSessionCookie').mockResolvedValue('a'.repeat(43));
  vi.spyOn(apiModule, 'fetchClientDetailForOwner').mockResolvedValue({
    kind: 'ok',
    data: { id: CLIENT_ID, name: 'Example Client', notes: null, createdAt: SESSION.createdAt, updatedAt: SESSION.createdAt },
  });
  vi.spyOn(apiModule, 'fetchClientProjectDetailForOwner').mockResolvedValue({
    kind: 'ok',
    data: {
      id: PROJECT_ID,
      clientId: CLIENT_ID,
      name: 'Checkout QA',
      status,
      description: null,
      testingContext: null,
      instructions: null,
      createdAt: SESSION.createdAt,
      updatedAt: SESSION.createdAt,
    },
  });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function renderCreateForm(fetchImpl: typeof globalThis.fetch, onNavigate = vi.fn()) {
  render(
    <CreateFindingForm
      clientId={CLIENT_ID}
      defaultSessionId={SESSION_ID}
      fetchImpl={fetchImpl}
      initialEvidence={[evidence(EVIDENCE_NEW, 'Newest capture')]}
      initialEvidenceCursor="evidence_cursor_1"
      initialSessions={[SESSION]}
      initialSessionsCursor="session_cursor_1"
      onNavigate={onNavigate}
      ownerTimezone="Europe/Bratislava"
      projectId={PROJECT_ID}
    />,
  );
  return onNavigate;
}

function fillRequiredText(): void {
  fireEvent.change(screen.getByLabelText('Finding title'), { target: { value: 'Payment fails' } });
  fireEvent.change(screen.getByLabelText('Severity'), { target: { value: 'High' } });
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Error shown' } });
  fireEvent.change(screen.getByLabelText('Steps to reproduce'), { target: { value: 'Submit' } });
  fireEvent.change(screen.getByLabelText('Expected result'), { target: { value: 'Order confirmed' } });
  fireEvent.change(screen.getByLabelText('Actual result'), { target: { value: 'Error' } });
}

describe('P1-06 finding pages and accessible forms', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('redirects anonymous finding list, form and detail requests before fetching protected data', async () => {
    vi.spyOn(apiModule, 'requireAuthenticatedOwner').mockImplementation(async () => {
      throw new Error('NEXT_REDIRECT:/login');
    });
    const detailSpy = vi.spyOn(apiModule, 'fetchProjectFindingDetailForOwner');
    const listSpy = vi.spyOn(apiModule, 'fetchProjectFindingsForOwner');
    const params = Promise.resolve({ clientId: CLIENT_ID, projectId: PROJECT_ID });
    await expect(FindingListPage({ params })).rejects.toThrow('NEXT_REDIRECT:/login');
    await expect(NewFindingPage({ params })).rejects.toThrow('NEXT_REDIRECT:/login');
    await expect(
      FindingDetailPage({ params: Promise.resolve({ clientId: CLIENT_ID, projectId: PROJECT_ID, findingId: FINDING_ID }) }),
    ).rejects.toThrow('NEXT_REDIRECT:/login');
    expect(detailSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('renders the saved snapshot, origin session, private images, tombstones and history as escaped text in owner time', async () => {
    mockProjectContext();
    vi.spyOn(apiModule, 'fetchProjectFindingDetailForOwner').mockResolvedValue({ kind: 'ok', data: DETAIL });
    vi.spyOn(apiModule, 'fetchProjectSessionsForOwner').mockResolvedValue({
      kind: 'ok',
      data: { items: [SESSION], nextCursor: null },
    });
    vi.spyOn(apiModule, 'fetchProjectEvidenceForOwner').mockResolvedValue({
      kind: 'ok',
      data: { items: [evidence(EVIDENCE_NEW, 'Payment error'), evidence(EVIDENCE_OLD, 'Unlinked capture')], nextCursor: null },
    });

    const { container } = render(
      await FindingDetailPage({
        params: Promise.resolve({ clientId: CLIENT_ID, projectId: PROJECT_ID, findingId: FINDING_ID }),
      }),
    );
    expect(container.querySelector('script')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(DETAIL.title);
    expect(screen.getAllByRole('link', { name: 'Regression 1' })[0]!.getAttribute('href')).toBe(
      `/clients/${CLIENT_ID}/projects/${PROJECT_ID}/sessions/${SESSION_ID}`,
    );
    expect(screen.getByText('Firefox')).toBeTruthy();
    expect(screen.getAllByText('Not recorded in the origin session')).toHaveLength(3);
    expect(screen.getByRole('img', { name: 'Payment error' }).getAttribute('src')).toBe(
      `/api/v1/evidence/${EVIDENCE_NEW}/content`,
    );
    expect(screen.getByText(/Deleted — the screenshot was removed/)).toBeTruthy();
    expect(screen.getByText(/Created as Open by owner@synthetic.invalid/)).toBeTruthy();
    // 09:30Z is 10:30 CET in Europe/Bratislava.
    expect(screen.getAllByText('2026-12-01 10:30 (Europe/Bratislava)').length).toBeGreaterThan(0);
    // Already-linked evidence is not offered again.
    expect(screen.queryByLabelText(/Screenshot: Payment error/)).toBeNull();
    expect(screen.getByRole('checkbox', { name: /Unlinked capture/ })).toBeTruthy();
  });

  it('lists findings with stable older/newest pagination links', async () => {
    mockProjectContext();
    const listSpy = vi.spyOn(apiModule, 'fetchProjectFindingsForOwner').mockResolvedValue({
      kind: 'ok',
      data: { items: [{ ...DETAIL }], nextCursor: 'older_cursor' },
    });
    render(
      await FindingListPage({
        params: Promise.resolve({ clientId: CLIENT_ID, projectId: PROJECT_ID }),
        searchParams: Promise.resolve({ cursor: 'current_cursor' }),
      }),
    );
    expect(listSpy).toHaveBeenCalledWith(PROJECT_ID, 'a'.repeat(43), { cursor: 'current_cursor' });
    const base = `/clients/${CLIENT_ID}/projects/${PROJECT_ID}`;
    expect(screen.getByRole('link', { name: DETAIL.title }).getAttribute('href')).toBe(`${base}/findings/${FINDING_ID}`);
    expect(screen.getByRole('link', { name: 'Older findings' }).getAttribute('href')).toBe(
      `${base}/findings?cursor=older_cursor`,
    );
    expect(screen.getByRole('link', { name: 'Newest findings' }).getAttribute('href')).toBe(`${base}/findings`);
    expect(screen.getByText(/Severity: High · Evidence links: 2/)).toBeTruthy();
  });

  it('preselects an older origin session requested from a session page and blocks archived projects', async () => {
    mockProjectContext();
    vi.spyOn(apiModule, 'fetchProjectSessionsForOwner').mockResolvedValue({
      kind: 'ok',
      data: { items: [SESSION], nextCursor: null },
    });
    vi.spyOn(apiModule, 'fetchProjectEvidenceForOwner').mockResolvedValue({ kind: 'ok', data: { items: [], nextCursor: null } });
    vi.spyOn(apiModule, 'fetchProjectSessionDetailForOwner').mockResolvedValue({
      kind: 'ok',
      data: { ...SESSION, id: OLD_SESSION_ID, purpose: 'Old regression' },
    });
    render(
      await NewFindingPage({
        params: Promise.resolve({ clientId: CLIENT_ID, projectId: PROJECT_ID }),
        searchParams: Promise.resolve({ sessionId: OLD_SESSION_ID }),
      }),
    );
    expect((screen.getByLabelText('Origin test session') as HTMLSelectElement).value).toBe(OLD_SESSION_ID);
    cleanup();

    mockProjectContext('Archived');
    render(await NewFindingPage({ params: Promise.resolve({ clientId: CLIENT_ID, projectId: PROJECT_ID }) }));
    expect(screen.getByText(/archived and read-only/)).toBeTruthy();
    expect(screen.queryByLabelText('Finding title')).toBeNull();
  });

  it('focuses a linked error summary on invalid input and keeps entered values and selections', async () => {
    const fetchImpl = vi.fn<typeof globalThis.fetch>();
    renderCreateForm(fetchImpl);
    fireEvent.change(screen.getByLabelText('Finding title'), { target: { value: 'Draft title' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));

    const summary = await screen.findByRole('alert');
    expect(document.activeElement).toBe(summary);
    const links = [...summary.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toEqual([
      '#finding-severity',
      '#finding-description',
      '#finding-steps',
      '#finding-expected-result',
      '#finding-actual-result',
      '#finding-evidence',
    ]);
    expect((screen.getByLabelText('Finding title') as HTMLInputElement).value).toBe('Draft title');
    expect(screen.getByLabelText('Finding title').getAttribute('aria-invalid')).toBeNull();
    expect(screen.getByLabelText('Description').getAttribute('aria-invalid')).toBe('true');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('keeps selections across older evidence and session pages, maps server field errors, and navigates after creation', async () => {
    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes('/evidence?cursor=evidence_cursor_1')) {
        return jsonResponse(200, { items: [evidence(EVIDENCE_OLD, 'Older capture', OLD_SESSION_ID)], nextCursor: null });
      }
      if (url.includes('/sessions?cursor=session_cursor_1')) {
        return jsonResponse(200, { items: [{ ...SESSION, id: OLD_SESSION_ID, purpose: 'Old regression' }], nextCursor: null });
      }
      if (url === '/api/v1/auth/csrf') {
        return jsonResponse(200, { csrfToken: 'csrf-token' });
      }
      if (url.endsWith('/findings') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as {
          submissionId: string;
          title: string;
          evidenceIds: string[];
        };
        expect(body.submissionId).toMatch(/^[0-9a-f-]{36}$/i);
        expect(body.evidenceIds).toEqual([EVIDENCE_NEW, EVIDENCE_OLD]);
        if (body.title === 'Rejected title') {
          return jsonResponse(400, {
            code: 'BAD_REQUEST',
            message: 'Request validation failed.',
            fieldErrors: [{ field: 'evidenceIds', issues: ['Property "evidenceIds" failed "readySameProjectEvidence" validation.'] }],
          });
        }
        return jsonResponse(201, { id: FINDING_ID });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const onNavigate = renderCreateForm(fetchImpl);

    fireEvent.click(screen.getByRole('checkbox', { name: /Newest capture/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Load older evidence' }));
    const older = await screen.findByRole('checkbox', { name: /Older capture/ });
    expect((screen.getByRole('checkbox', { name: /Newest capture/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/Earlier selections are kept/)).toBeTruthy();
    fireEvent.click(older);
    expect(screen.queryByRole('button', { name: 'Load older evidence' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Load older sessions' }));
    await screen.findByRole('option', { name: /Old regression/ });
    expect(screen.getByText(/Older capture/).textContent).toBeTruthy();

    fillRequiredText();
    fireEvent.change(screen.getByLabelText('Finding title'), { target: { value: 'Rejected title' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    const summary = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(summary));
    expect(summary.textContent).toContain('no longer Ready or do not belong to this project');
    expect((screen.getByLabelText('Actual result') as HTMLTextAreaElement).value).toBe('Error');
    expect((older as HTMLInputElement).checked).toBe(true);

    fireEvent.change(screen.getByLabelText('Finding title'), { target: { value: 'Payment fails' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    });
    await waitFor(() =>
      expect(onNavigate).toHaveBeenCalledWith(`/clients/${CLIENT_ID}/projects/${PROJECT_ID}/findings/${FINDING_ID}`),
    );
  });

  it('blocks selections above the 50-item server limit with an actionable message', async () => {
    const fetchImpl = vi.fn<typeof globalThis.fetch>();
    const many = Array.from({ length: 51 }, (_, i) =>
      evidence(`66666666-7777-4888-8999-${String(i).padStart(12, '0')}`, `Bulk ${i}`),
    );
    render(
      <CreateFindingForm
        clientId={CLIENT_ID}
        defaultSessionId={SESSION_ID}
        fetchImpl={fetchImpl}
        initialEvidence={many}
        initialEvidenceCursor={null}
        initialSessions={[SESSION]}
        initialSessionsCursor={null}
        ownerTimezone="Europe/Bratislava"
        projectId={PROJECT_ID}
      />,
    );
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    fillRequiredText();
    fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Select at most 50 screenshots');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('distinguishes expired login, CSRF refresh, archived projects and connectivity failures', async () => {
    const statuses = [401, 403, 409, 404];
    let call = 0;
    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input) => {
      if (String(input) === '/api/v1/auth/csrf') return jsonResponse(200, { csrfToken: 'csrf-token' });
      const status = statuses[call++];
      if (status === undefined) throw new TypeError('network down');
      return jsonResponse(status, { code: 'X', message: 'x' });
    });
    const onNavigate = renderCreateForm(fetchImpl);
    fireEvent.click(screen.getByRole('checkbox', { name: /Newest capture/ }));
    fillRequiredText();
    const submit = async () =>
      act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
      });
    await submit();
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('/login'));
    await submit();
    expect((await screen.findByRole('alert')).textContent).toContain('security token expired');
    await submit();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('archived'));
    await submit();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('could not be found'));
    await submit();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('entries are kept'));
    expect((screen.getByLabelText('Finding title') as HTMLInputElement).value).toBe('Payment fails');
  });

  it('links additional existing evidence from the detail page and reports atomic rejection with focus', async () => {
    const posted: string[][] = [];
    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input) === '/api/v1/auth/csrf') return jsonResponse(200, { csrfToken: 'csrf-token' });
      const body = JSON.parse(String(init?.body)) as { evidenceIds: string[] };
      posted.push(body.evidenceIds);
      return posted.length === 1
        ? jsonResponse(400, { code: 'BAD_REQUEST', fieldErrors: [{ field: 'evidenceIds', issues: ['x'] }] })
        : jsonResponse(200, DETAIL);
    });
    const onNavigate = vi.fn();
    render(
      <LinkFindingEvidenceForm
        fetchImpl={fetchImpl}
        findingId={FINDING_ID}
        initialEvidence={[evidence(EVIDENCE_NEW, 'Already linked'), evidence(EVIDENCE_OLD, 'Reusable capture', null)]}
        initialEvidenceCursor={null}
        linkedEvidenceIds={[EVIDENCE_NEW]}
        onNavigate={onNavigate}
        ownerTimezone="Europe/Bratislava"
        projectId={PROJECT_ID}
        returnPath="/back"
        sessionLabelsById={{}}
      />,
    );
    expect(screen.queryByRole('checkbox', { name: /Already linked/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Link selected evidence' }));
    expect(document.activeElement).toBe(await screen.findByRole('alert'));
    expect(fetchImpl).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('checkbox', { name: /Reusable capture/ }));
    expect(screen.getByText(/Project-wide \(no session\)/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Link selected evidence' }));
    });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Nothing was linked'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Link selected evidence' }));
    });
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('/back'));
    expect(posted).toEqual([[EVIDENCE_OLD], [EVIDENCE_OLD]]);
  });

  it('reuses one submissionId across network drops, 5xx errors and unreadable 201 responses, blocks overlapping submits and silent edits while unresolved, and keeps drafts out of storage and logs', async () => {
    const localSetSpy = vi.spyOn(Storage.prototype, 'setItem');
    const logSpy = vi.spyOn(console, 'log');
    const warnSpy = vi.spyOn(console, 'warn');
    const errorSpy = vi.spyOn(console, 'error');

    let resolveFirstPost!: (res: Response) => void;
    const firstPostGate = new Promise<Response>((resolve) => {
      resolveFirstPost = resolve;
    });

    const postedBodies: Array<{
      submissionId: string;
      title: string;
      evidenceIds: string[];
    }> = [];
    let attempt = 0;

    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input) === '/api/v1/auth/csrf') {
        return jsonResponse(200, { csrfToken: 'csrf-token' });
      }
      attempt += 1;
      postedBodies.push(
        JSON.parse(String(init?.body)) as {
          submissionId: string;
          title: string;
          evidenceIds: string[];
        },
      );
      if (attempt === 1) {
        return firstPostGate;
      }
      if (attempt === 2) {
        throw new TypeError('connection reset');
      }
      if (attempt === 3) {
        return new Response('{"truncated":', {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      return jsonResponse(201, { id: FINDING_ID });
    });

    const onNavigate = renderCreateForm(fetchImpl);
    fireEvent.click(screen.getByRole('checkbox', { name: /Newest capture/ }));
    fillRequiredText();

    const form = screen.getByRole('button', { name: 'Save finding' }).closest('form')!;
    // Fire two synchronous submits while attempt 1 is in flight; only one POST may dispatch.
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(postedBodies).toHaveLength(1));

    await act(async () => {
      resolveFirstPost(jsonResponse(503, { code: 'SERVICE_UNAVAILABLE', message: 'Busy' }));
    });

    const summaryAfter503 = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(summaryAfter503));
    expect(summaryAfter503.textContent).toContain('uncertain');
    expect(summaryAfter503.textContent).toContain('same submission ID');
    expect(summaryAfter503.textContent).toContain('reloading clears them');
    expect(screen.getByRole('button', { name: 'Retry saving finding' })).toBeTruthy();

    // Inputs and checkboxes are locked while unresolved; synthetic change events must not mutate retained payload.
    const titleInput = screen.getByLabelText('Finding title') as HTMLInputElement;
    const newestCheckbox = screen.getByRole('checkbox', { name: /Newest capture/ }) as HTMLInputElement;
    expect(titleInput.disabled).toBe(true);
    expect(newestCheckbox.disabled).toBe(true);
    fireEvent.change(titleInput, { target: { value: 'Silent mutation attempt' } });
    fireEvent.click(newestCheckbox);
    expect(titleInput.value).toBe('Payment fails');
    expect(newestCheckbox.checked).toBe(true);

    // Retry 2: network drop -> still retains same submissionId and payload.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry saving finding' }));
    });
    expect(screen.getByRole('alert').textContent).toContain('connection to the workspace service was lost');

    // Retry 3: unreadable 201 body -> still retains same submissionId and payload.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry saving finding' }));
    });
    expect(screen.getByRole('alert').textContent).toContain('unreadable confirmation');

    // Retry 4: valid 201 -> navigates to original finding detail.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry saving finding' }));
    });
    await waitFor(() =>
      expect(onNavigate).toHaveBeenCalledWith(
        `/clients/${CLIENT_ID}/projects/${PROJECT_ID}/findings/${FINDING_ID}`,
      ),
    );

    expect(postedBodies).toHaveLength(4);
    const firstSubmissionId = postedBodies[0]!.submissionId;
    expect(firstSubmissionId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(postedBodies.map((b) => b.submissionId)).toEqual([
      firstSubmissionId,
      firstSubmissionId,
      firstSubmissionId,
      firstSubmissionId,
    ]);
    expect(postedBodies.every((b) => b.title === 'Payment fails')).toBe(true);
    expect(postedBodies.every((b) => b.evidenceIds[0] === EVIDENCE_NEW)).toBe(true);

    expect(localSetSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('retains the original submissionId and exact payload across HTTP 408 on retry after a lost confirmation', async () => {
    const localSetSpy = vi.spyOn(Storage.prototype, 'setItem');
    const logSpy = vi.spyOn(console, 'log');
    const warnSpy = vi.spyOn(console, 'warn');
    const errorSpy = vi.spyOn(console, 'error');

    type SubmittedFindingBody = {
      submissionId: string;
      originSessionId: string;
      title: string;
      description: string;
      severity: string;
      steps: string;
      expectedResult: string;
      actualResult: string;
      evidenceIds: string[];
    };

    const postedBodies: SubmittedFindingBody[] = [];
    let postAttempt = 0;

    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input) === '/api/v1/auth/csrf') {
        return jsonResponse(200, { csrfToken: 'csrf-token' });
      }
      postAttempt += 1;
      postedBodies.push(JSON.parse(String(init?.body)) as SubmittedFindingBody);
      if (postAttempt === 1) {
        // First POST succeeded server-side, but its 201 confirmation was lost in transit.
        throw new TypeError('connection reset');
      }
      if (postAttempt === 2) {
        return jsonResponse(408, { code: 'REQUEST_TIMEOUT', message: 'Request timed out.' });
      }
      return jsonResponse(201, { id: FINDING_ID });
    });

    const onNavigate = vi.fn();
    render(
      <CreateFindingForm
        clientId={CLIENT_ID}
        defaultSessionId={SESSION_ID}
        fetchImpl={fetchImpl}
        initialEvidence={[
          evidence(EVIDENCE_NEW, 'Newest capture'),
          evidence(EVIDENCE_OLD, 'Second capture', OLD_SESSION_ID),
        ]}
        initialEvidenceCursor={null}
        initialSessions={[SESSION]}
        initialSessionsCursor={null}
        onNavigate={onNavigate}
        ownerTimezone="Europe/Bratislava"
        projectId={PROJECT_ID}
      />,
    );

    const firstBox = screen.getByRole('checkbox', { name: /Newest capture/ }) as HTMLInputElement;
    const secondBox = screen.getByRole('checkbox', { name: /Second capture/ }) as HTMLInputElement;
    fireEvent.click(firstBox);
    fireEvent.click(secondBox);
    fillRequiredText();

    // Attempt 1: confirmation lost -> form locks and retains submissionId A.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    });
    expect(postedBodies).toHaveLength(1);
    const lostAlert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(lostAlert));
    expect(screen.getByRole('button', { name: 'Retry saving finding' })).toBeTruthy();

    // Attempt 2: manual retry receives HTTP 408 -> must stay locked with submissionId A and not auto-retry.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry saving finding' }));
    });
    expect(postedBodies).toHaveLength(2);
    const timeoutAlert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(timeoutAlert));
    expect(timeoutAlert.textContent).toContain('timed out');
    expect(timeoutAlert.textContent).toContain('same submission ID');

    const titleInput = screen.getByLabelText('Finding title') as HTMLInputElement;
    const severitySelect = screen.getByLabelText('Severity') as HTMLSelectElement;
    const descriptionInput = screen.getByLabelText('Description') as HTMLTextAreaElement;
    expect(titleInput.disabled).toBe(true);
    expect(severitySelect.disabled).toBe(true);
    expect(descriptionInput.disabled).toBe(true);
    expect(firstBox.disabled).toBe(true);
    expect(secondBox.disabled).toBe(true);
    expect(firstBox.checked).toBe(true);
    expect(secondBox.checked).toBe(true);

    // Locked controls must ignore synthetic edit attempts.
    fireEvent.change(titleInput, { target: { value: 'Edited after 408' } });
    fireEvent.click(firstBox);
    expect(titleInput.value).toBe('Payment fails');
    expect(firstBox.checked).toBe(true);

    // No automatic retry loop; manual retry button remains enabled and explicit.
    const retryButton = screen.getByRole('button', { name: 'Retry saving finding' }) as HTMLButtonElement;
    expect(retryButton.disabled).toBe(false);
    expect(postedBodies).toHaveLength(2);

    // Attempt 3: manual retry succeeds with 201 and reuses submissionId A and exact payload.
    await act(async () => {
      fireEvent.click(retryButton);
    });
    await waitFor(() =>
      expect(onNavigate).toHaveBeenCalledWith(
        `/clients/${CLIENT_ID}/projects/${PROJECT_ID}/findings/${FINDING_ID}`,
      ),
    );

    expect(postedBodies).toHaveLength(3);
    const firstSubmissionId = postedBodies[0]!.submissionId;
    expect(firstSubmissionId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(postedBodies.map((b) => b.submissionId)).toEqual([
      firstSubmissionId,
      firstSubmissionId,
      firstSubmissionId,
    ]);
    expect(postedBodies[1]).toEqual(postedBodies[0]);
    expect(postedBodies[2]).toEqual(postedBodies[0]);
    expect(postedBodies[0]!.evidenceIds).toEqual([EVIDENCE_NEW, EVIDENCE_OLD]);

    expect(localSetSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('retains the original submissionId and exact payload across HTTP 429 on retry after a lost confirmation', async () => {
    const localSetSpy = vi.spyOn(Storage.prototype, 'setItem');
    const logSpy = vi.spyOn(console, 'log');
    const warnSpy = vi.spyOn(console, 'warn');
    const errorSpy = vi.spyOn(console, 'error');

    type SubmittedFindingBody = {
      submissionId: string;
      originSessionId: string;
      title: string;
      description: string;
      severity: string;
      steps: string;
      expectedResult: string;
      actualResult: string;
      evidenceIds: string[];
    };

    const postedBodies: SubmittedFindingBody[] = [];
    let postAttempt = 0;

    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input) === '/api/v1/auth/csrf') {
        return jsonResponse(200, { csrfToken: 'csrf-token' });
      }
      postAttempt += 1;
      postedBodies.push(JSON.parse(String(init?.body)) as SubmittedFindingBody);
      if (postAttempt === 1) {
        // First POST succeeded server-side, but its 201 confirmation was lost in transit.
        throw new TypeError('connection reset');
      }
      if (postAttempt === 2) {
        return jsonResponse(429, { code: 'TOO_MANY_REQUESTS', message: 'Too many requests.' });
      }
      return jsonResponse(201, { id: FINDING_ID });
    });

    const onNavigate = vi.fn();
    render(
      <CreateFindingForm
        clientId={CLIENT_ID}
        defaultSessionId={SESSION_ID}
        fetchImpl={fetchImpl}
        initialEvidence={[
          evidence(EVIDENCE_NEW, 'Newest capture'),
          evidence(EVIDENCE_OLD, 'Second capture', OLD_SESSION_ID),
        ]}
        initialEvidenceCursor={null}
        initialSessions={[SESSION]}
        initialSessionsCursor={null}
        onNavigate={onNavigate}
        ownerTimezone="Europe/Bratislava"
        projectId={PROJECT_ID}
      />,
    );

    const firstBox = screen.getByRole('checkbox', { name: /Newest capture/ }) as HTMLInputElement;
    const secondBox = screen.getByRole('checkbox', { name: /Second capture/ }) as HTMLInputElement;
    fireEvent.click(firstBox);
    fireEvent.click(secondBox);
    fillRequiredText();

    // Attempt 1: confirmation lost -> form locks and retains submissionId A.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    });
    expect(postedBodies).toHaveLength(1);
    const lostAlert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(lostAlert));

    // Attempt 2: manual retry receives HTTP 429 -> must stay locked with submissionId A and not auto-retry.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry saving finding' }));
    });
    expect(postedBodies).toHaveLength(2);
    const rateLimitAlert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(rateLimitAlert));
    expect(rateLimitAlert.textContent).toMatch(/rate[- ]limit|too many requests/i);
    expect(rateLimitAlert.textContent).toContain('same submission ID');

    const titleInput = screen.getByLabelText('Finding title') as HTMLInputElement;
    const stepsInput = screen.getByLabelText('Steps to reproduce') as HTMLTextAreaElement;
    expect(titleInput.disabled).toBe(true);
    expect(stepsInput.disabled).toBe(true);
    expect(firstBox.disabled).toBe(true);
    expect(secondBox.disabled).toBe(true);
    expect(firstBox.checked).toBe(true);
    expect(secondBox.checked).toBe(true);

    // Locked controls must ignore synthetic edit attempts.
    fireEvent.change(titleInput, { target: { value: 'Edited after 429' } });
    fireEvent.click(secondBox);
    expect(titleInput.value).toBe('Payment fails');
    expect(secondBox.checked).toBe(true);

    // No automatic retry loop; manual retry button remains enabled and explicit.
    const retryButton = screen.getByRole('button', { name: 'Retry saving finding' }) as HTMLButtonElement;
    expect(retryButton.disabled).toBe(false);
    expect(postedBodies).toHaveLength(2);

    // Attempt 3: manual retry succeeds with 201 and reuses submissionId A and exact payload.
    await act(async () => {
      fireEvent.click(retryButton);
    });
    await waitFor(() =>
      expect(onNavigate).toHaveBeenCalledWith(
        `/clients/${CLIENT_ID}/projects/${PROJECT_ID}/findings/${FINDING_ID}`,
      ),
    );

    expect(postedBodies).toHaveLength(3);
    const firstSubmissionId = postedBodies[0]!.submissionId;
    expect(firstSubmissionId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(postedBodies.map((b) => b.submissionId)).toEqual([
      firstSubmissionId,
      firstSubmissionId,
      firstSubmissionId,
    ]);
    expect(postedBodies[1]).toEqual(postedBodies[0]);
    expect(postedBodies[2]).toEqual(postedBodies[0]);
    expect(postedBodies[0]!.evidenceIds).toEqual([EVIDENCE_NEW, EVIDENCE_OLD]);

    expect(localSetSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('retains an unresolved submission across unexpected retry failures and CSRF refresh without starting a new submission ID', async () => {
    const postedSubmissionIds: string[] = [];
    let csrfCalls = 0;
    let postAttempt = 0;

    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input) === '/api/v1/auth/csrf') {
        csrfCalls += 1;
        return jsonResponse(200, { csrfToken: `csrf-token-${csrfCalls}` });
      }
      postAttempt += 1;
      const body = JSON.parse(String(init?.body)) as { submissionId: string };
      postedSubmissionIds.push(body.submissionId);
      if (postAttempt === 1) {
        throw new TypeError('connection reset');
      }
      if (postAttempt === 2) {
        return jsonResponse(422, { code: 'UNPROCESSABLE', message: 'Unexpected intermediary status.' });
      }
      if (postAttempt === 3) {
        return jsonResponse(403, { code: 'FORBIDDEN', message: 'CSRF expired.' });
      }
      return jsonResponse(201, { id: FINDING_ID });
    });

    const onNavigate = renderCreateForm(fetchImpl);
    fireEvent.click(screen.getByRole('checkbox', { name: /Newest capture/ }));
    fillRequiredText();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry saving finding' }));
    });
    expect((screen.getByLabelText('Finding title') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Retry saving finding' })).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry saving finding' }));
    });
    expect(screen.getByRole('alert').textContent).toContain('security token expired');
    expect((screen.getByLabelText('Finding title') as HTMLInputElement).disabled).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry saving finding' }));
    });
    await waitFor(() =>
      expect(onNavigate).toHaveBeenCalledWith(
        `/clients/${CLIENT_ID}/projects/${PROJECT_ID}/findings/${FINDING_ID}`,
      ),
    );
    expect(csrfCalls).toBe(2);
    expect(postedSubmissionIds).toHaveLength(4);
    expect(new Set(postedSubmissionIds).size).toBe(1);
  });

  it('guards the form synchronously before navigation on 201, blocks repeated clicks, Enter and direct submits while navigation is pending or fails, shows a keyboard-accessible saved-finding link, and issues a fresh submissionId on a newly mounted form', async () => {
    const expectedPath = `/clients/${CLIENT_ID}/projects/${PROJECT_ID}/findings/${FINDING_ID}`;
    const firstFormPosts: string[] = [];
    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input) === '/api/v1/auth/csrf') {
        return jsonResponse(200, { csrfToken: 'csrf-token' });
      }
      const parsed = JSON.parse(String(init?.body)) as { submissionId: string };
      firstFormPosts.push(parsed.submissionId);
      return jsonResponse(201, { id: FINDING_ID });
    });

    let formRef: HTMLFormElement | null = null;
    // Hold navigation pending (does not unmount) AND attempt a synchronous submit right inside onNavigate.
    const onNavigate = vi.fn((targetPath: string) => {
      expect(targetPath).toBe(expectedPath);
      if (formRef) {
        fireEvent.submit(formRef);
      }
    });

    renderCreateForm(fetchImpl, onNavigate);
    fireEvent.click(screen.getByRole('checkbox', { name: /Newest capture/ }));
    fillRequiredText();
    formRef = screen.getByRole('button', { name: 'Save finding' }).closest('form')!;

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    });

    await waitFor(() => expect(onNavigate).toHaveBeenCalledTimes(1));
    expect(firstFormPosts).toHaveLength(1);

    // Form controls and submit button remain permanently locked while navigation is pending.
    const titleInput = screen.getByLabelText('Finding title') as HTMLInputElement;
    const newestCheckbox = screen.getByRole('checkbox', { name: /Newest capture/ }) as HTMLInputElement;
    const submitButton = formRef.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(titleInput.disabled).toBe(true);
    expect(newestCheckbox.disabled).toBe(true);
    expect(submitButton.disabled).toBe(true);

    // Repeated clicks, Enter, and direct form submission must not trigger another POST.
    await act(async () => {
      fireEvent.click(submitButton);
      fireEvent.click(submitButton);
      fireEvent.keyDown(titleInput, { key: 'Enter', code: 'Enter' });
      fireEvent.keyDown(formRef!, { key: 'Enter', code: 'Enter' });
      fireEvent.submit(formRef!);
    });
    expect(firstFormPosts).toHaveLength(1);

    // Stalled/pending navigation displays a focused status banner with a keyboard-accessible link to the saved finding.
    const savedStatus = await screen.findByRole('status', { name: /finding saved/i });
    await waitFor(() => expect(document.activeElement).toBe(savedStatus));
    const savedLink = screen.getByRole('link', { name: /open saved finding/i });
    expect(savedLink.getAttribute('href')).toBe(expectedPath);

    // Opening the saved-finding link must never repeat the POST.
    await act(async () => {
      fireEvent.click(savedLink);
    });
    expect(onNavigate).toHaveBeenCalledTimes(2);
    expect(onNavigate).toHaveBeenLastCalledWith(expectedPath);
    expect(firstFormPosts).toHaveLength(1);

    // Navigation throwing synchronously must also stay confirmed (never falling into retry/error state).
    cleanup();
    const failNavPosts: string[] = [];
    const failNavFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input) === '/api/v1/auth/csrf') {
        return jsonResponse(200, { csrfToken: 'csrf-token' });
      }
      failNavPosts.push((JSON.parse(String(init?.body)) as { submissionId: string }).submissionId);
      return jsonResponse(201, { id: FINDING_ID });
    });
    let shouldThrowNav = true;
    const throwingNavigate = vi.fn(() => {
      if (shouldThrowNav) {
        shouldThrowNav = false;
        throw new Error('navigation blocked');
      }
    });
    renderCreateForm(failNavFetch, throwingNavigate);
    fireEvent.click(screen.getByRole('checkbox', { name: /Newest capture/ }));
    fillRequiredText();
    const failedNavForm = screen.getByRole('button', { name: 'Save finding' }).closest('form')!;

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry saving finding' })).toBeNull();
    expect((failedNavForm.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    const fallbackLink = screen.getByRole('link', { name: /open saved finding/i });
    expect(fallbackLink.getAttribute('href')).toBe(expectedPath);
    await act(async () => {
      fireEvent.submit(failedNavForm);
      fireEvent.click(fallbackLink);
    });
    expect(throwingNavigate).toHaveBeenCalledTimes(2);
    expect(failNavPosts).toHaveLength(1);

    // Mounting a fresh form for a deliberate identical finding generates a distinct submissionId.
    cleanup();
    const freshFormPosts: string[] = [];
    const freshFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input) === '/api/v1/auth/csrf') {
        return jsonResponse(200, { csrfToken: 'csrf-token' });
      }
      freshFormPosts.push((JSON.parse(String(init?.body)) as { submissionId: string }).submissionId);
      return jsonResponse(201, { id: '55555555-6666-4777-8888-999999999990' });
    });
    const freshNavigate = vi.fn();
    renderCreateForm(freshFetch, freshNavigate);
    fireEvent.click(screen.getByRole('checkbox', { name: /Newest capture/ }));
    fillRequiredText();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    });
    await waitFor(() =>
      expect(freshNavigate).toHaveBeenCalledWith(
        `/clients/${CLIENT_ID}/projects/${PROJECT_ID}/findings/55555555-6666-4777-8888-999999999990`,
      ),
    );
    expect(freshFormPosts).toHaveLength(1);
    expect(freshFormPosts[0]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(freshFormPosts[0]).not.toBe(firstFormPosts[0]);
  });

  it('unlocks editing after confirmed 400 validation rejection without locking out subsequent save', async () => {
    const seenSubmissionIds: string[] = [];
    let attempt = 0;

    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input) === '/api/v1/auth/csrf') {
        return jsonResponse(200, { csrfToken: 'csrf-token' });
      }
      attempt += 1;
      const parsed = JSON.parse(String(init?.body)) as { submissionId: string; title: string };
      seenSubmissionIds.push(parsed.submissionId);
      if (attempt === 1) {
        return jsonResponse(400, {
          code: 'BAD_REQUEST',
          message: 'Request validation failed.',
          fieldErrors: [{ field: 'title', issues: ['Property "title" failed "minLength" validation.'] }],
        });
      }
      return jsonResponse(201, { id: FINDING_ID });
    });

    const onNavigate = renderCreateForm(fetchImpl);
    fireEvent.click(screen.getByRole('checkbox', { name: /Newest capture/ }));
    fillRequiredText();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    });
    const validationAlert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(validationAlert));
    const titleInput = screen.getByLabelText('Finding title') as HTMLInputElement;
    expect(titleInput.disabled).toBe(false);
    fireEvent.change(titleInput, { target: { value: 'Corrected payment failure' } });
    expect(titleInput.value).toBe('Corrected payment failure');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    });
    expect(onNavigate).toHaveBeenCalledWith(
      `/clients/${CLIENT_ID}/projects/${PROJECT_ID}/findings/${FINDING_ID}`,
    );
    expect(seenSubmissionIds).toHaveLength(2);
    expect(seenSubmissionIds[1]).not.toBe(seenSubmissionIds[0]);
  });

  it('distinguishes FINDING_SUBMISSION_CONFLICT from archived-project 409 with explicit reset and focus independently of a completed form', async () => {
    const seenSubmissionIds: string[] = [];
    let mode: 'subConflict' | 'archivedConflict' | 'ok' = 'subConflict';

    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (String(input) === '/api/v1/auth/csrf') {
        return jsonResponse(200, { csrfToken: 'csrf-token' });
      }
      const parsed = JSON.parse(String(init?.body)) as { submissionId: string };
      seenSubmissionIds.push(parsed.submissionId);

      switch (mode) {
        case 'subConflict':
          return jsonResponse(409, {
            code: 'FINDING_SUBMISSION_CONFLICT',
            message:
              'This finding submission ID was already used with different finding details or in another project.',
          });
        case 'archivedConflict':
          return jsonResponse(409, {
            code: 'CONFLICT',
            message: 'Request conflicts with current resource state.',
          });
        case 'ok':
          return jsonResponse(201, { id: '55555555-6666-4777-8888-999999999991' });
      }
    });

    const onNavigate = renderCreateForm(fetchImpl);
    fireEvent.click(screen.getByRole('checkbox', { name: /Newest capture/ }));
    fillRequiredText();

    // 1. FINDING_SUBMISSION_CONFLICT (409) focuses a distinct conflict message and requires explicit reset.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    });
    const conflictAlert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(conflictAlert));
    expect(conflictAlert.textContent).toContain('submission ID was already used with different finding details');
    expect(conflictAlert.textContent).not.toContain('archived');
    expect((screen.getByRole('button', { name: 'Save finding' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Start a new finding submission' }));
    expect((screen.getByRole('button', { name: 'Save finding' }) as HTMLButtonElement).disabled).toBe(false);

    // 2. Archived-project 409 (CONFLICT) shows the archived-project message without the submission-conflict reset button.
    mode = 'archivedConflict';
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    });
    const archivedAlert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(archivedAlert));
    expect(archivedAlert.textContent).toContain('This project is archived and cannot receive new findings.');
    expect(screen.queryByRole('button', { name: 'Start a new finding submission' })).toBeNull();

    // 3. Subsequent save on the unconfirmed form succeeds with a distinct submissionId.
    mode = 'ok';
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save finding' }));
    });
    expect(onNavigate).toHaveBeenCalledWith(
      `/clients/${CLIENT_ID}/projects/${PROJECT_ID}/findings/55555555-6666-4777-8888-999999999991`,
    );
    expect(seenSubmissionIds).toHaveLength(3);
    expect(new Set(seenSubmissionIds).size).toBe(3);
  });
});
