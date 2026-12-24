'use client';

import type { EvidenceSummary } from '@qa-evidence-hub/api-client';
import { type ChangeEvent, useEffect, useRef, useState } from 'react';
import {
  fetchAuthenticatedCsrfToken,
  navigateBrowser,
  readApiErrorBody,
} from '../lib/browser-csrf';
import { formatUtcInTimeZone } from '../lib/timezone';
import {
  IncompleteDeletionControls,
  ReadyEvidenceDeleteAction,
} from './delete-evidence-dialog';

export interface EvidenceListProps {
  readonly items: readonly EvidenceSummary[];
  readonly sessionLabelsById: Readonly<Record<string, string>>;
  readonly ownerTimezone: string;
  readonly returnPath: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly onNavigate?: (targetPath: string) => void;
}

function formatByteCount(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) {
    return 'Unknown size';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function statusPillClass(state: EvidenceSummary['state']): string {
  if (state === 'Ready') {
    return 'status-pill status-pill--active';
  }
  if (state === 'Pending' || state === 'DeletionPending') {
    return 'status-pill status-pill--pending';
  }
  return 'status-pill status-pill--failed';
}

function statusTextLabel(state: EvidenceSummary['state']): string {
  if (state === 'DeletionPending') {
    return 'Status: Deletion pending';
  }
  return `Status: ${state}`;
}

interface UnfinishedItemControlsProps {
  readonly item: EvidenceSummary;
  readonly returnPath: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly onNavigate?: (targetPath: string) => void;
}

function UnfinishedEvidenceControls({
  item,
  returnPath,
  fetchImpl,
  onNavigate,
}: UnfinishedItemControlsProps) {
  const [retryFile, setRetryFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const errorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (errorMessage && errorRef.current) {
      errorRef.current.focus();
    }
  }, [errorMessage]);

  if (!item.operationId) {
    return null;
  }

  const requestFetch: typeof globalThis.fetch = (input, init) => {
    const fn = fetchImpl ?? globalThis.fetch;
    return fn(input, init);
  };

  const fileInputId = `retry-file-${item.id}`;
  const canRetry = item.state === 'Pending' || item.state === 'Failed';

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>): void => {
    setRetryFile(e.target.files?.[0] ?? null);
  };

  const handleRetry = async (): Promise<void> => {
    if (!item.operationId || busy) {
      return;
    }
    if (!retryFile) {
      setErrorMessage('Choose the original PNG or JPEG file before retrying this upload.');
      return;
    }

    setBusy(true);
    setErrorMessage(null);
    setStatusMessage('Retrying screenshot upload…');
    try {
      const csrfToken = await fetchAuthenticatedCsrfToken(requestFetch);
      const formData = new FormData();
      formData.append('file', retryFile, retryFile.name || 'screenshot.png');

      const response = await requestFetch(
        `/api/v1/evidence/operations/${encodeURIComponent(item.operationId)}/retry`,
        {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: {
            accept: 'application/json',
            'x-csrf-token': csrfToken,
          },
          body: formData,
        },
      );

      if (response.ok) {
        setStatusMessage('Upload reconciled and marked Ready.');
        navigateBrowser(returnPath, onNavigate);
        return;
      }

      if (response.status === 401) {
        navigateBrowser('/login', onNavigate);
        return;
      }

      const errBody = await readApiErrorBody(response);
      setStatusMessage(null);
      setErrorMessage(
        errBody.message ??
          (response.status === 409
            ? 'Selected file does not match the original upload operation.'
            : 'Unable to complete retry right now.'),
      );
    } catch {
      setStatusMessage(null);
      setErrorMessage('Network error while retrying upload.');
    } finally {
      setBusy(false);
    }
  };

  const handleDiscard = async (): Promise<void> => {
    if (!item.operationId || busy) {
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage('Discarding unfinished upload…');
    try {
      const csrfToken = await fetchAuthenticatedCsrfToken(requestFetch);
      const response = await requestFetch(
        `/api/v1/evidence/operations/${encodeURIComponent(item.operationId)}/discard`,
        {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-csrf-token': csrfToken,
          },
          body: JSON.stringify({}),
        },
      );

      if (response.ok) {
        setStatusMessage('Unfinished upload discarded.');
        navigateBrowser(returnPath, onNavigate);
        return;
      }

      if (response.status === 401) {
        navigateBrowser('/login', onNavigate);
        return;
      }

      const errBody = await readApiErrorBody(response);
      setStatusMessage(null);
      setErrorMessage(errBody.message ?? 'Unable to discard upload operation right now.');
    } catch {
      setStatusMessage(null);
      setErrorMessage('Network error while discarding upload.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="recovery-panel no-print">
      <div aria-live="polite" role="status">
        {statusMessage ? <p className="status-detail">{statusMessage}</p> : null}
      </div>

      {errorMessage ? (
        <div className="error-summary" ref={errorRef} role="alert" tabIndex={-1}>
          <p className="error-summary__heading">{errorMessage}</p>
        </div>
      ) : null}

      {canRetry ? (
        <div className="form-field">
          <label className="form-label" htmlFor={fileInputId}>
            Select original file to retry ({item.title})
          </label>
          <input
            accept="image/png,image/jpeg"
            className="form-input"
            id={fileInputId}
            onChange={handleFileChange}
            type="file"
          />
        </div>
      ) : null}

      <div className="button-row">
        {canRetry ? (
          <button
            className="btn-primary"
            disabled={busy}
            onClick={() => void handleRetry()}
            type="button"
          >
            Retry upload
          </button>
        ) : null}
        <button
          className="btn-secondary"
          disabled={busy}
          onClick={() => void handleDiscard()}
          type="button"
        >
          Discard upload
        </button>
      </div>
    </div>
  );
}

export function EvidenceList({
  items,
  sessionLabelsById,
  ownerTimezone,
  returnPath,
  fetchImpl,
  onNavigate,
}: EvidenceListProps) {
  if (items.length === 0) {
    return <p className="empty-state">No screenshot evidence captured yet.</p>;
  }

  return (
    <ul className="record-list">
      {items.map((item) => {
        const sessionLabel = item.sessionId
          ? sessionLabelsById[item.sessionId] ?? 'Linked test session'
          : 'Project-wide (no session)';
        const contentHref = item.contentPath ?? `/api/v1/evidence/${item.id}/content`;

        return (
          <li className="record-item" key={item.id}>
            <div className="record-item__header">
              <span className="record-item__title">{item.title}</span>
              <span className={statusPillClass(item.state)}>{statusTextLabel(item.state)}</span>
            </div>

            <p className="record-item__meta">
              Kind: {item.kind} · Session: {sessionLabel} · Submitted{' '}
              <time dateTime={item.submittedAt}>
                {formatUtcInTimeZone(item.submittedAt, ownerTimezone)}
              </time>
              {item.capturedAt ? (
                <>
                  {' · '}Captured{' '}
                  <time dateTime={item.capturedAt}>
                    {formatUtcInTimeZone(item.capturedAt, ownerTimezone)}
                  </time>
                </>
              ) : null}
            </p>

            {item.sanitizedUrl ? (
              <p className="record-item__meta plain-text-block">
                Tested URL context: {item.sanitizedUrl}
              </p>
            ) : null}

            {item.description ? (
              <p className="plain-text-block">{item.description}</p>
            ) : null}

            {item.state === 'Ready' ? (
              <>
                <figure className="evidence-figure">
                  <img
                    alt={item.title}
                    className="evidence-preview-img"
                    decoding="async"
                    loading="lazy"
                    src={contentHref}
                  />
                  <figcaption className="evidence-caption">
                    {item.mimeType ?? 'image'} · {formatByteCount(item.byteSize)}
                    {item.pixelWidth && item.pixelHeight
                      ? ` · ${item.pixelWidth}×${item.pixelHeight} px`
                      : ''}
                    {item.sha256 ? ` · SHA-256 ${item.sha256}` : ''}
                    {' · '}
                    <a className="no-print" href={contentHref}>
                      Open original screenshot
                    </a>
                  </figcaption>
                </figure>
                <div className="button-row no-print">
                  <ReadyEvidenceDeleteAction
                    evidenceId={item.id}
                    evidenceLabel={item.title}
                    fetchImpl={fetchImpl}
                    onNavigate={onNavigate}
                    projectId={item.projectId}
                    returnPath={returnPath}
                  />
                </div>
              </>
            ) : item.state === 'DeletionPending' ? (
              <IncompleteDeletionControls
                evidenceId={item.id}
                fetchImpl={fetchImpl}
                onNavigate={onNavigate}
                projectId={item.projectId}
                returnPath={returnPath}
              />
            ) : item.state === 'Pending' || item.state === 'Failed' ? (
              <UnfinishedEvidenceControls
                fetchImpl={fetchImpl}
                item={item}
                onNavigate={onNavigate}
                returnPath={returnPath}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
