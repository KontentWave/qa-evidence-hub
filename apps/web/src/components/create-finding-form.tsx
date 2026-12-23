'use client';

import type {
  EvidenceSummary,
  TestSessionListResponse,
  TestSessionSummary,
} from '@qa-evidence-hub/api-client';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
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

interface FindingSubmissionPayload {
  readonly originSessionId: string;
  readonly title: string;
  readonly description: string;
  readonly severity: string;
  readonly steps: string;
  readonly expectedResult: string;
  readonly actualResult: string;
  readonly evidenceIds: readonly string[];
}

interface UnresolvedFindingSubmission {
  readonly submissionId: string;
  readonly payload: FindingSubmissionPayload;
}

const FINDING_SUBMISSION_CONFLICT_CODE = 'FINDING_SUBMISSION_CONFLICT';

function generateSubmissionId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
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
  const [unresolvedSubmission, setUnresolvedSubmission] =
    useState<UnresolvedFindingSubmission | null>(null);
  const [conflictSubmissionId, setConflictSubmissionId] = useState<string | null>(null);
  const [confirmedFindingPath, setConfirmedFindingPath] = useState<string | null>(null);
  const [navigationFailed, setNavigationFailed] = useState(false);
  const [errorState, setErrorState] = useState<FindingFormErrorState | null>(null);
  const [errorKey, setErrorKey] = useState(0);
  const errorSummaryRef = useRef<HTMLDivElement | null>(null);
  const savedStatusRef = useRef<HTMLDivElement | null>(null);
  const csrfTokenRef = useRef<string | null>(null);
  const submittingRef = useRef(false);
  const unresolvedSubmissionRef = useRef<UnresolvedFindingSubmission | null>(null);
  const conflictSubmissionIdRef = useRef<string | null>(null);
  const confirmedFindingPathRef = useRef<string | null>(null);

  const requestFetch: typeof globalThis.fetch = (input, init) => (fetchImpl ?? globalThis.fetch)(input, init);

  const updateUnresolvedSubmission = (next: UnresolvedFindingSubmission | null): void => {
    unresolvedSubmissionRef.current = next;
    setUnresolvedSubmission(next);
  };

  const updateConflictSubmissionId = (next: string | null): void => {
    conflictSubmissionIdRef.current = next;
    setConflictSubmissionId(next);
  };

  const isFormLockedSync = (): boolean =>
    submittingRef.current ||
    unresolvedSubmissionRef.current !== null ||
    conflictSubmissionIdRef.current !== null ||
    confirmedFindingPathRef.current !== null;

  const inputsLocked =
    submitting ||
    unresolvedSubmission !== null ||
    conflictSubmissionId !== null ||
    confirmedFindingPath !== null;

  useEffect(() => {
    if (errorState && errorSummaryRef.current) {
      errorSummaryRef.current.focus();
    }
  }, [errorState, errorKey]);

  useEffect(() => {
    if (confirmedFindingPath && savedStatusRef.current) {
      savedStatusRef.current.focus();
    }
  }, [confirmedFindingPath]);

  const reportError = (next: FindingFormErrorState): void => {
    setErrorState(next);
    setErrorKey((prev) => prev + 1);
  };

  const handleOriginSessionChange = (nextSessionId: string): void => {
    if (isFormLockedSync()) {
      return;
    }
    setOriginSessionId(nextSessionId);
  };

  const setValue = (key: keyof typeof values, value: string): void => {
    if (isFormLockedSync()) {
      return;
    }
    setValues((prev) => ({ ...prev, [key]: value }));
  };

  const toggleEvidence = (evidenceId: string, selected: boolean): void => {
    if (isFormLockedSync()) {
      return;
    }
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

  const startFreshSubmissionFromCurrentDraft = (): void => {
    if (submittingRef.current || confirmedFindingPathRef.current !== null) {
      return;
    }
    updateUnresolvedSubmission(null);
    updateConflictSubmissionId(null);
    setErrorState(null);
  };

  const loadOlderSessions = async (): Promise<void> => {
    if (!sessionsCursor || sessionsLoading || inputsLocked || isFormLockedSync()) {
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
    if (
      submittingRef.current ||
      submitting ||
      confirmedFindingPathRef.current !== null ||
      confirmedFindingPath !== null
    ) {
      return;
    }
    if (conflictSubmissionIdRef.current !== null || conflictSubmissionId !== null) {
      reportError({
        summary:
          'This submission ID conflicted with an earlier save. Check Findings first, then choose "Start a new finding submission" if you still intend to record a separate finding.',
        fieldIssues: [],
      });
      return;
    }

    const hadUnresolvedSubmission = unresolvedSubmissionRef.current !== null;
    let activeAttempt = unresolvedSubmissionRef.current;
    if (!activeAttempt) {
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

      activeAttempt = {
        submissionId: generateSubmissionId(),
        payload: {
          originSessionId,
          ...trimmed,
          severity: values.severity,
          evidenceIds: [...selectedEvidence],
        },
      };
    }

    let postDispatched = hadUnresolvedSubmission;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      if (!csrfTokenRef.current) {
        csrfTokenRef.current = await fetchAuthenticatedCsrfToken(requestFetch);
      }
      postDispatched = true;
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
          submissionId: activeAttempt.submissionId,
          ...activeAttempt.payload,
        }),
      });

      if (response.status === 201) {
        let createdId: string | null = null;
        try {
          const created = (await response.json()) as { id?: unknown };
          if (typeof created?.id === 'string' && created.id.trim().length > 0) {
            createdId = created.id.trim();
          }
        } catch {
          createdId = null;
        }
        if (!createdId) {
          updateUnresolvedSubmission(activeAttempt);
          reportError({
            summary:
              'The workspace service returned an unreadable confirmation, so the save outcome is uncertain. Your entries are kept in memory (reloading clears them); retry saving safely with the same submission ID.',
            fieldIssues: [],
          });
          return;
        }
        const targetPath = `/clients/${encodeURIComponent(clientId)}/projects/${encodeURIComponent(projectId)}/findings/${encodeURIComponent(createdId)}`;
        // Mark confirmed and commit disabled controls + saved-finding link synchronously before navigation starts.
        confirmedFindingPathRef.current = targetPath;
        flushSync(() => {
          setConfirmedFindingPath(targetPath);
          setNavigationFailed(false);
          updateUnresolvedSubmission(null);
          updateConflictSubmissionId(null);
          setErrorState(null);
        });
        savedStatusRef.current?.focus();
        try {
          navigateBrowser(targetPath, onNavigate);
        } catch {
          setNavigationFailed(true);
        }
        return;
      }
      if (response.status === 401) {
        try {
          navigateBrowser('/login', onNavigate);
        } catch {
          reportError({
            summary: 'Your session expired. Sign in again before retrying.',
            fieldIssues: [],
          });
        }
        return;
      }
      if (response.status === 403) {
        csrfTokenRef.current = null;
        reportError({
          summary: hadUnresolvedSubmission
            ? 'Your browser security token expired or the origin check failed before confirming the earlier save. Retry saving to refresh it with the same submission ID.'
            : 'Your browser security token expired or the origin check failed. Submit again to refresh it.',
          fieldIssues: [],
        });
        return;
      }
      if (response.status === 409) {
        const conflictBody = await readApiErrorBody(response);
        if (conflictBody.code === FINDING_SUBMISSION_CONFLICT_CODE) {
          updateUnresolvedSubmission(null);
          updateConflictSubmissionId(activeAttempt.submissionId);
          reportError({
            summary:
              'This submission ID was already used with different finding details or in another project. Your entries are kept in memory; check Findings before starting a new finding submission.',
            fieldIssues: [],
          });
          return;
        }
        if (hadUnresolvedSubmission) {
          updateUnresolvedSubmission(activeAttempt);
          reportError({
            summary:
              'This project is archived and cannot receive new findings. Check Findings to confirm whether your earlier save completed before leaving this page.',
            fieldIssues: [],
          });
          return;
        }
        updateUnresolvedSubmission(null);
        updateConflictSubmissionId(null);
        reportError({ summary: 'This project is archived and cannot receive new findings.', fieldIssues: [] });
        return;
      }
      if (response.status === 404) {
        if (hadUnresolvedSubmission) {
          updateUnresolvedSubmission(activeAttempt);
          reportError({
            summary:
              'The project could not be found, so the earlier save outcome remains uncertain. Your entries are kept in memory (reloading clears them); check Findings or retry saving safely with the same submission ID.',
            fieldIssues: [],
          });
          return;
        }
        updateUnresolvedSubmission(null);
        updateConflictSubmissionId(null);
        reportError({ summary: 'The project could not be found.', fieldIssues: [] });
        return;
      }
      if (response.status === 408) {
        updateUnresolvedSubmission(activeAttempt);
        reportError({
          summary:
            'The request timed out before confirming whether this finding was saved, so the outcome is uncertain. Your entries are kept in memory (reloading clears them); retry saving safely with the same submission ID.',
          fieldIssues: [],
        });
        return;
      }
      if (response.status === 429) {
        updateUnresolvedSubmission(activeAttempt);
        reportError({
          summary:
            'Too many requests were sent before confirming whether this finding was saved, so the outcome is uncertain. Wait a moment, then retry saving safely with the same submission ID; your entries stay in memory only (reloading clears them).',
          fieldIssues: [],
        });
        return;
      }
      if (response.status >= 500) {
        updateUnresolvedSubmission(activeAttempt);
        reportError({
          summary:
            'The workspace service returned a server error before confirming whether this finding was saved, so the outcome is uncertain. Your entries are kept in memory (reloading clears them); retry saving safely with the same submission ID.',
          fieldIssues: [],
        });
        return;
      }

      if (response.status === 400) {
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
        if (serverIssues.length > 0) {
          updateUnresolvedSubmission(null);
          updateConflictSubmissionId(null);
          reportError({
            summary: 'Correct the highlighted finding fields.',
            fieldIssues: serverIssues,
          });
          return;
        }
        if (!hadUnresolvedSubmission) {
          updateUnresolvedSubmission(null);
          updateConflictSubmissionId(null);
          reportError({
            summary: 'Unable to save the finding. Check your input and try again.',
            fieldIssues: [],
          });
          return;
        }
      }

      // A failed or unexpected retry response cannot prove an earlier save failed; retain submissionId and payload.
      updateUnresolvedSubmission(activeAttempt);
      reportError({
        summary:
          'The workspace service returned an unexpected response before confirming whether this finding was saved, so the outcome is uncertain. Your entries are kept in memory (reloading clears them); retry saving safely with the same submission ID.',
        fieldIssues: [],
      });
    } catch {
      if (postDispatched) {
        updateUnresolvedSubmission(activeAttempt);
        reportError({
          summary:
            'Unable to confirm whether the finding was saved because the connection to the workspace service was lost. Your entries are kept in memory (reloading clears them); retry saving safely with the same submission ID.',
          fieldIssues: [],
        });
      } else {
        reportError({
          summary: 'Unable to reach the workspace service. Your entries are kept; try again.',
          fieldIssues: [],
        });
      }
    } finally {
      submittingRef.current = false;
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
        disabled={inputsLocked}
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
      {confirmedFindingPath ? (
        <div
          aria-labelledby="finding-saved-heading"
          className="status-banner status-banner--ready"
          id="finding-saved-summary"
          ref={savedStatusRef}
          role="status"
          tabIndex={-1}
        >
          <p className="status-heading" id="finding-saved-heading">
            Finding saved
          </p>
          <p className="status-detail">
            {navigationFailed
              ? 'Automatic navigation did not complete. Open the saved finding below without submitting again.'
              : 'Opening the finding detail page. If navigation stalls, open the saved finding below without submitting again.'}
          </p>
          <p className="status-detail">
            <a
              href={confirmedFindingPath}
              onClick={
                onNavigate
                  ? (event) => {
                      event.preventDefault();
                      try {
                        navigateBrowser(confirmedFindingPath, onNavigate);
                      } catch {
                        setNavigationFailed(true);
                      }
                    }
                  : undefined
              }
            >
              Open saved finding
            </a>
          </p>
        </div>
      ) : null}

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
          disabled={inputsLocked}
          id="finding-origin-session"
          name="originSessionId"
          onChange={(e) => handleOriginSessionChange(e.target.value)}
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
            disabled={sessionsLoading || inputsLocked}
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
            disabled={inputsLocked}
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
            disabled={inputsLocked}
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
        disabled={inputsLocked}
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

      <p className="form-hint" id="finding-draft-storage-hint">
        {confirmedFindingPath
          ? 'This finding has been saved and this form is locked to prevent duplicate submissions. Use the saved finding link above if navigation has not completed.'
          : unresolvedSubmission
            ? 'Fields and screenshot selections are locked while this save is unconfirmed so retrying with the same submission ID cannot silently change your finding or create a duplicate. Drafts stay in memory only and are cleared on page reload; after a reload, check Findings before re-entering.'
            : 'Unsaved finding drafts stay in browser memory only and are never written to browser storage; reloading this page clears unsaved entries.'}
      </p>

      <div className="form-actions">
        <button
          aria-describedby="finding-draft-storage-hint"
          className="btn-primary"
          disabled={submitting || conflictSubmissionId !== null || confirmedFindingPath !== null}
          type="submit"
        >
          {confirmedFindingPath
            ? 'Finding saved'
            : unresolvedSubmission
              ? submitting
                ? 'Retrying finding…'
                : 'Retry saving finding'
              : submitting
                ? 'Saving finding…'
                : 'Save finding'}
        </button>
        {conflictSubmissionId && !confirmedFindingPath ? (
          <button
            className="btn-secondary"
            disabled={submitting}
            onClick={startFreshSubmissionFromCurrentDraft}
            type="button"
          >
            Start a new finding submission
          </button>
        ) : null}
      </div>
    </form>
  );
}
