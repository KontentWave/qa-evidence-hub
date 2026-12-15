'use client';

import type {
  EvidenceSummary,
  TestSessionListResponse,
  TestSessionSummary,
} from '@qa-evidence-hub/api-client';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import {
  fetchAuthenticatedCsrfToken,
  navigateBrowser,
  readApiErrorBody,
} from '../lib/browser-csrf';
import { formatUtcInTimeZone } from '../lib/timezone';
import { EvidencePicker } from './evidence-picker';

export const FINDING_SEVERITY_OPTIONS = [
  { value: 'Critical', hint: 'Core workflow unavailable or no practical workaround' },
  { value: 'High', hint: 'Major impact' },
  { value: 'Medium', hint: 'Limited impact or a workaround exists' },
  { value: 'Low', hint: 'Minor impact' },
] as const;

type FindingFieldId =
  | 'finding-origin-session'
  | 'finding-title'
  | 'finding-severity'
  | 'finding-description'
  | 'finding-steps'
  | 'finding-expected-result'
  | 'finding-actual-result'
  | 'finding-evidence';

interface FieldIssueLink {
  readonly fieldId: FindingFieldId;
  readonly message: string;
}

interface FindingFormErrorState {
  readonly summary: string;
  readonly fieldIssues: readonly FieldIssueLink[];
}

export interface CreateFindingFormProps {
  readonly clientId: string;
  readonly projectId: string;
  readonly ownerTimezone: string;
  readonly initialSessions: readonly TestSessionSummary[];
  readonly initialSessionsCursor: string | null;
  readonly defaultSessionId?: string;
  readonly initialEvidence: readonly EvidenceSummary[];
  readonly initialEvidenceCursor: string | null;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly onNavigate?: (targetPath: string) => void;
}

const API_FIELD_TO_CONTROL: Record<string, FieldIssueLink> = {
  originSessionId: {
    fieldId: 'finding-origin-session',
    message: 'Choose the test session in this project where you observed the finding.',
  },
  title: { fieldId: 'finding-title', message: 'Enter a title (1 to 200 characters).' },
  severity: { fieldId: 'finding-severity', message: 'Choose a severity: Critical, High, Medium or Low.' },
  description: {
    fieldId: 'finding-description',
    message: 'Enter a description (1 to 20,000 characters).',
  },
  steps: { fieldId: 'finding-steps', message: 'Enter the steps to reproduce (1 to 20,000 characters).' },
  expectedResult: {
    fieldId: 'finding-expected-result',
    message: 'Enter the expected result (1 to 20,000 characters).',
  },
  actualResult: {
    fieldId: 'finding-actual-result',
    message: 'Enter the actual result (1 to 20,000 characters).',
  },
  evidenceIds: {
    fieldId: 'finding-evidence',
    message: 'Select at least one Ready screenshot from this project.',
  },
};

const EVIDENCE_SELECTION_MAX = 50;
const TOO_MANY_EVIDENCE: FieldIssueLink = {
  fieldId: 'finding-evidence',
  message: `Select at most ${EVIDENCE_SELECTION_MAX} screenshots; deselect some and link the rest from the finding page.`,
};

const TEXT_FIELDS: ReadonlyArray<{
  readonly key: 'title' | 'description' | 'steps' | 'expectedResult' | 'actualResult';
  readonly max: number;
}> = [
  { key: 'title', max: 200 },
  { key: 'description', max: 20000 },
  { key: 'steps', max: 20000 },
  { key: 'expectedResult', max: 20000 },
  { key: 'actualResult', max: 20000 },
];

function mergeSessions(
  existing: readonly TestSessionSummary[],
  incoming: readonly TestSessionSummary[],
): TestSessionSummary[] {
  const seen = new Set(existing.map((s) => s.id));
  return [...existing, ...incoming.filter((s) => !seen.has(s.id))];
}

export function CreateFindingForm({
  clientId,
  projectId,
  ownerTimezone,
  initialSessions,
  initialSessionsCursor,
  defaultSessionId,
  initialEvidence,
  initialEvidenceCursor,
  fetchImpl,
  onNavigate,
}: CreateFindingFormProps) {
  const [sessions, setSessions] = useState<TestSessionSummary[]>(() =>
    mergeSessions([], initialSessions),
  );
  const [sessionsCursor, setSessionsCursor] = useState<string | null>(initialSessionsCursor);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionAnnouncement, setSessionAnnouncement] = useState('');

  const [originSessionId, setOriginSessionId] = useState(defaultSessionId ?? '');
  const [values, setValues] = useState({
    title: '',
    severity: '',
    description: '',
    steps: '',
    expectedResult: '',
    actualResult: '',
  });
  const [selectedEvidence, setSelectedEvidence] = useState<ReadonlySet<string>>(new Set());

  const [submitting, setSubmitting] = useState(false);
  const [errorState, setErrorState] = useState<FindingFormErrorState | null>(null);
  const [errorKey, setErrorKey] = useState(0);
  const errorSummaryRef = useRef<HTMLDivElement | null>(null);
  const csrfTokenRef = useRef<string | null>(null);

  const requestFetch: typeof globalThis.fetch = (input, init) => (fetchImpl ?? globalThis.fetch)(input, init);

  useEffect(() => {
    if (errorState && errorSummaryRef.current) {
      errorSummaryRef.current.focus();
    }
  }, [errorState, errorKey]);

  const reportError = (next: FindingFormErrorState): void => {
    setErrorState(next);
    setErrorKey((prev) => prev + 1);
  };

  const setValue = (key: keyof typeof values, value: string): void => {
    setValues((prev) => ({ ...prev, [key]: value }));
  };

  const toggleEvidence = (evidenceId: string, selected: boolean): void => {
    setSelectedEvidence((prev) => {
      const next = new Set(prev);
      if (selected) {
        next.add(evidenceId);
      } else {
        next.delete(evidenceId);
      }
      return next;
    });
  };

  const loadOlderSessions = async (): Promise<void> => {
    if (!sessionsCursor || sessionsLoading) {
      return;
    }
    setSessionsLoading(true);
    setSessionAnnouncement('Loading older test sessions…');
    try {
      const response = await requestFetch(
        `/api/v1/projects/${encodeURIComponent(projectId)}/sessions?cursor=${encodeURIComponent(sessionsCursor)}`,
        {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
        },
      );
      if (!response.ok) {
        setSessionAnnouncement('Unable to load older test sessions. Try again.');
        return;
      }
      const page = (await response.json()) as TestSessionListResponse;
      setSessions((prev) => mergeSessions(prev, page.items));
      setSessionsCursor(page.nextCursor);
      setSessionAnnouncement(`Loaded ${page.items.length} older test session(s) into the list.`);
    } catch {
      setSessionAnnouncement('Unable to reach the workspace service to load older sessions.');
    } finally {
      setSessionsLoading(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const trimmed = {
      title: values.title.trim(),
      description: values.description.trim(),
      steps: values.steps.trim(),
      expectedResult: values.expectedResult.trim(),
      actualResult: values.actualResult.trim(),
    };

    const fieldIssues: FieldIssueLink[] = [];
    if (!originSessionId) {
      fieldIssues.push(API_FIELD_TO_CONTROL.originSessionId!);
    }
    for (const { key, max } of TEXT_FIELDS) {
      if (key === 'title') {
        if (trimmed.title.length === 0 || trimmed.title.length > max) {
          fieldIssues.push(API_FIELD_TO_CONTROL.title!);
        }
        if (!values.severity) {
          fieldIssues.push(API_FIELD_TO_CONTROL.severity!);
        }
        continue;
      }
      if (trimmed[key].length === 0 || trimmed[key].length > max) {
        fieldIssues.push(API_FIELD_TO_CONTROL[key]!);
      }
    }
    if (selectedEvidence.size === 0) {
      fieldIssues.push(API_FIELD_TO_CONTROL.evidenceIds!);
    } else if (selectedEvidence.size > EVIDENCE_SELECTION_MAX) {
      fieldIssues.push(TOO_MANY_EVIDENCE);
    }

    if (fieldIssues.length > 0) {
      reportError({ summary: 'Correct the highlighted finding fields.', fieldIssues });
      return;
    }

    setSubmitting(true);
    try {
      if (!csrfTokenRef.current) {
        csrfTokenRef.current = await fetchAuthenticatedCsrfToken(requestFetch);
      }
      const response = await requestFetch(`/api/v1/projects/${encodeURIComponent(projectId)}/findings`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-csrf-token': csrfTokenRef.current,
        },
        body: JSON.stringify({
          originSessionId,
          ...trimmed,
          severity: values.severity,
          evidenceIds: [...selectedEvidence],
        }),
      });

      if (response.status === 201) {
        const created = (await response.json()) as { id: string };
        setErrorState(null);
        navigateBrowser(`/clients/${clientId}/projects/${projectId}/findings/${created.id}`, onNavigate);
        return;
      }
      if (response.status === 401) {
        navigateBrowser('/login', onNavigate);
        return;
      }
      if (response.status === 403) {
        csrfTokenRef.current = null;
        reportError({
          summary: 'Your browser security token expired or the origin check failed. Submit again to refresh it.',
          fieldIssues: [],
        });
        return;
      }
      if (response.status === 409) {
        reportError({ summary: 'This project is archived and cannot receive new findings.', fieldIssues: [] });
        return;
      }
      if (response.status === 404) {
        reportError({ summary: 'The project could not be found.', fieldIssues: [] });
        return;
      }

      const errorBody = await readApiErrorBody(response);
      const serverIssues: FieldIssueLink[] = [];
      for (const entry of errorBody.fieldErrors ?? []) {
        const mapped = API_FIELD_TO_CONTROL[entry.field];
        if (mapped && !serverIssues.some((issue) => issue.fieldId === mapped.fieldId)) {
          const isEvidence = entry.field === 'evidenceIds';
          serverIssues.push(
            isEvidence && entry.issues.some((issue) => issue.includes('"arrayMaxSize"'))
              ? TOO_MANY_EVIDENCE
              : isEvidence && entry.issues.some((issue) => issue.includes('readySameProjectEvidence'))
              ? {
                  fieldId: 'finding-evidence',
                  message:
                    'One or more selected screenshots are no longer Ready or do not belong to this project. Review the selection.',
                }
              : mapped,
          );
        }
      }
      reportError({
        summary:
          serverIssues.length > 0
            ? 'Correct the highlighted finding fields.'
            : 'Unable to save the finding. Check your input and try again.',
        fieldIssues: serverIssues,
      });
    } catch {
      reportError({
        summary: 'Unable to reach the workspace service. Your entries are kept; try again.',
        fieldIssues: [],
      });
    } finally {
      setSubmitting(false);
    }
  };

  const isInvalid = (fieldId: FindingFieldId): boolean =>
    errorState?.fieldIssues.some((issue) => issue.fieldId === fieldId) ?? false;
  const describedBy = errorState ? 'finding-error-summary' : undefined;
  const sessionLabelsById = Object.fromEntries(sessions.map((s) => [s.id, s.purpose]));

  const textArea = (
    fieldId: FindingFieldId,
    key: 'description' | 'steps' | 'expectedResult' | 'actualResult',
    label: string,
  ) => (
    <div className="form-field">
      <label className="form-label" htmlFor={fieldId}>
        {label}
      </label>
      <textarea
        aria-describedby={describedBy}
        aria-invalid={isInvalid(fieldId) ? 'true' : undefined}
        className="form-input form-textarea"
        id={fieldId}
        maxLength={20000}
        name={key}
        onChange={(e) => setValue(key, e.target.value)}
        required
        rows={4}
        value={values[key]}
      />
    </div>
  );

  return (
    <form className="domain-form" noValidate onSubmit={(e) => void handleSubmit(e)}>
      {errorState ? (
        <div
          aria-labelledby="finding-error-heading"
          className="error-summary"
          id="finding-error-summary"
          ref={errorSummaryRef}
          role="alert"
          tabIndex={-1}
        >
          <p className="error-summary__heading" id="finding-error-heading">
            Unable to save finding: {errorState.summary}
          </p>
          {errorState.fieldIssues.length > 0 ? (
            <ul className="error-summary__list">
              {errorState.fieldIssues.map((issue) => (
                <li key={issue.fieldId}>
                  <a href={`#${issue.fieldId}`}>{issue.message}</a>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <div className="form-field">
        <label className="form-label" htmlFor="finding-origin-session">
          Origin test session
        </label>
        <select
          aria-describedby={describedBy}
          aria-invalid={isInvalid('finding-origin-session') ? 'true' : undefined}
          className="form-input"
          id="finding-origin-session"
          name="originSessionId"
          onChange={(e) => setOriginSessionId(e.target.value)}
          required
          value={originSessionId}
        >
          <option value="">Choose a test session</option>
          {sessions.map((session) => (
            <option key={session.id} value={session.id}>
              {session.purpose} — started {formatUtcInTimeZone(session.startedAt, ownerTimezone)}
            </option>
          ))}
        </select>
        <p className="form-hint">
          The finding copies this session&apos;s environment, device, operating system, browser and
          build at creation; later session changes do not alter it.
        </p>
        {sessionsCursor ? (
          <button
            className="btn-secondary"
            disabled={sessionsLoading}
            onClick={() => void loadOlderSessions()}
            type="button"
          >
            {sessionsLoading ? 'Loading older sessions…' : 'Load older sessions'}
          </button>
        ) : null}
        <p aria-live="polite" className="form-hint" role="status">
          {sessionAnnouncement}
        </p>
      </div>

      <div className="form-grid-two">
        <div className="form-field">
          <label className="form-label" htmlFor="finding-title">
            Finding title
          </label>
          <input
            aria-describedby={describedBy}
            aria-invalid={isInvalid('finding-title') ? 'true' : undefined}
            className="form-input"
            id="finding-title"
            maxLength={200}
            name="title"
            onChange={(e) => setValue('title', e.target.value)}
            required
            type="text"
            value={values.title}
          />
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="finding-severity">
            Severity
          </label>
          <select
            aria-describedby={describedBy ? `${describedBy} finding-severity-hint` : 'finding-severity-hint'}
            aria-invalid={isInvalid('finding-severity') ? 'true' : undefined}
            className="form-input"
            id="finding-severity"
            name="severity"
            onChange={(e) => setValue('severity', e.target.value)}
            required
            value={values.severity}
          >
            <option value="">Choose severity</option>
            {FINDING_SEVERITY_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.value} — {option.hint}
              </option>
            ))}
          </select>
          <p className="form-hint" id="finding-severity-hint">
            Severity is your assessment of impact, not a release decision.
          </p>
        </div>
      </div>

      {textArea('finding-description', 'description', 'Description')}
      {textArea('finding-steps', 'steps', 'Steps to reproduce')}
      <div className="form-grid-two">
        {textArea('finding-expected-result', 'expectedResult', 'Expected result')}
        {textArea('finding-actual-result', 'actualResult', 'Actual result')}
      </div>

      <EvidencePicker
        describedBy={describedBy}
        fetchImpl={fetchImpl}
        fieldsetId="finding-evidence"
        initialItems={initialEvidence}
        initialNextCursor={initialEvidenceCursor}
        invalid={isInvalid('finding-evidence')}
        legend="Supporting screenshots (at least one)"
        onToggle={toggleEvidence}
        ownerTimezone={ownerTimezone}
        projectId={projectId}
        selectedIds={selectedEvidence}
        sessionLabelsById={sessionLabelsById}
      />

      <div className="form-actions">
        <button className="btn-primary" disabled={submitting} type="submit">
          {submitting ? 'Saving finding…' : 'Save finding'}
        </button>
      </div>
    </form>
  );
}
