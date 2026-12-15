'use client';

import type { EvidenceSummary } from '@qa-evidence-hub/api-client';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import {
  fetchAuthenticatedCsrfToken,
  navigateBrowser,
  readApiErrorBody,
} from '../lib/browser-csrf';
import { EvidencePicker } from './evidence-picker';

export interface LinkFindingEvidenceFormProps {
  readonly projectId: string;
  readonly findingId: string;
  readonly linkedEvidenceIds: readonly string[];
  readonly initialEvidence: readonly EvidenceSummary[];
  readonly initialEvidenceCursor: string | null;
  readonly sessionLabelsById: Readonly<Record<string, string>>;
  readonly ownerTimezone: string;
  readonly returnPath: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly onNavigate?: (targetPath: string) => void;
}

export function LinkFindingEvidenceForm({
  projectId,
  findingId,
  linkedEvidenceIds,
  initialEvidence,
  initialEvidenceCursor,
  sessionLabelsById,
  ownerTimezone,
  returnPath,
  fetchImpl,
  onNavigate,
}: LinkFindingEvidenceFormProps) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState(0);
  const [status, setStatus] = useState('');
  const errorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (errorMessage && errorRef.current) {
      errorRef.current.focus();
    }
  }, [errorMessage, errorKey]);

  const fail = (message: string): void => {
    setStatus('');
    setErrorMessage(message);
    setErrorKey((prev) => prev + 1);
  };

  const toggle = (evidenceId: string, isSelected: boolean): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (isSelected) {
        next.add(evidenceId);
      } else {
        next.delete(evidenceId);
      }
      return next;
    });
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    if (selected.size === 0) {
      fail('Select at least one Ready screenshot to link.');
      return;
    }
    if (selected.size > 50) {
      fail('Select at most 50 screenshots per request; deselect some and link the rest afterwards.');
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    setStatus('Linking selected evidence…');
    try {
      const requestFetch: typeof globalThis.fetch = (input, init) =>
        (fetchImpl ?? globalThis.fetch)(input, init);
      const csrfToken = await fetchAuthenticatedCsrfToken(requestFetch);
      const response = await requestFetch(
        `/api/v1/projects/${encodeURIComponent(projectId)}/findings/${encodeURIComponent(findingId)}/evidence-links`,
        {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-csrf-token': csrfToken,
          },
          body: JSON.stringify({ evidenceIds: [...selected] }),
        },
      );
      if (response.ok) {
        setStatus('Evidence linked.');
        navigateBrowser(returnPath, onNavigate);
        return;
      }
      if (response.status === 401) {
        navigateBrowser('/login', onNavigate);
        return;
      }
      if (response.status === 409) {
        fail('This project is archived and read-only.');
        return;
      }
      const body = await readApiErrorBody(response);
      fail(
        body.fieldErrors?.some((entry) => entry.field === 'evidenceIds')
          ? 'One or more selected screenshots are no longer Ready or do not belong to this project. Nothing was linked.'
          : 'Unable to link the selected evidence. Nothing was linked; try again.',
      );
    } catch {
      fail('Unable to reach the workspace service. Nothing was linked; try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form className="domain-form" noValidate onSubmit={(e) => void handleSubmit(e)}>
      {errorMessage ? (
        <div
          className="error-summary"
          id="link-evidence-error-summary"
          ref={errorRef}
          role="alert"
          tabIndex={-1}
        >
          <p className="error-summary__heading">Unable to link evidence: {errorMessage}</p>
          <ul className="error-summary__list">
            <li>
              <a href="#finding-link-evidence">Review the selected screenshots.</a>
            </li>
          </ul>
        </div>
      ) : null}
      <EvidencePicker
        describedBy={errorMessage ? 'link-evidence-error-summary' : undefined}
        excludedIds={new Set(linkedEvidenceIds)}
        fetchImpl={fetchImpl}
        fieldsetId="finding-link-evidence"
        initialItems={initialEvidence}
        initialNextCursor={initialEvidenceCursor}
        invalid={Boolean(errorMessage)}
        legend="Link existing screenshots"
        onToggle={toggle}
        ownerTimezone={ownerTimezone}
        projectId={projectId}
        selectedIds={selected}
        sessionLabelsById={sessionLabelsById}
      />
      <p aria-live="polite" className="form-hint" role="status">
        {status}
      </p>
      <div className="form-actions">
        <button className="btn-primary" disabled={submitting} type="submit">
          {submitting ? 'Linking…' : 'Link selected evidence'}
        </button>
      </div>
    </form>
  );
}
