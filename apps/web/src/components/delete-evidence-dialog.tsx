'use client';

import type {
  DeleteEvidenceResponse,
  EvidenceDeletionImpact,
} from '@qa-evidence-hub/api-client';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  fetchAuthenticatedCsrfToken,
  navigateBrowser,
  readApiErrorBody,
} from '../lib/browser-csrf';

export interface ReadyEvidenceDeleteActionProps {
  readonly evidenceId: string;
  readonly projectId: string;
  readonly evidenceLabel: string;
  readonly returnPath: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly onNavigate?: (targetPath: string) => void;
}

export interface IncompleteDeletionControlsProps {
  readonly evidenceId: string;
  readonly projectId: string;
  readonly returnPath: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly onNavigate?: (targetPath: string) => void;
}

interface DeletionConflictPayload {
  readonly code?: string;
  readonly message?: string;
  readonly affectedFindingCount?: number;
  readonly affectedObservationCount?: number;
  readonly affectedRetestCount?: number;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector = [
    'button:not([disabled])',
    'a[href]',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(', ');
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => !el.hasAttribute('disabled') && el.tabIndex !== -1,
  );
}

export function ReadyEvidenceDeleteAction({
  evidenceId,
  projectId,
  evidenceLabel,
  returnPath,
  fetchImpl,
  onNavigate,
}: ReadyEvidenceDeleteActionProps) {
  const [open, setOpen] = useState(false);
  const [loadingImpact, setLoadingImpact] = useState(false);
  const [impact, setImpact] = useState<EvidenceDeletionImpact | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [incompleteDeletion, setIncompleteDeletion] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const errorSummaryRef = useRef<HTMLDivElement | null>(null);
  const submittingRef = useRef(submitting);
  const incompleteDeletionRef = useRef(incompleteDeletion);
  const titleId = useId();
  const descriptionId = useId();

  submittingRef.current = submitting;
  incompleteDeletionRef.current = incompleteDeletion;

  const requestFetch: typeof globalThis.fetch = useCallback(
    (input, init) => {
      const fn = fetchImpl ?? globalThis.fetch;
      return fn(input, init);
    },
    [fetchImpl],
  );

  const closeDialogAndRestoreFocus = useCallback(
    (shouldRefresh: boolean) => {
      setOpen(false);
      setErrorMessage(null);
      setStatusMessage(null);
      setImpact(null);
      setLoadingImpact(false);
      setSubmitting(false);
      setIncompleteDeletion(false);
      if (shouldRefresh) {
        navigateBrowser(returnPath, onNavigate);
        return;
      }
      window.setTimeout(() => {
        triggerRef.current?.focus();
      }, 0);
    },
    [onNavigate, returnPath],
  );

  useEffect(() => {
    if (!open) {
      return;
    }

    // Safe initial focus is placed on Cancel only when the dialog opens.
    cancelButtonRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!submittingRef.current) {
          event.preventDefault();
          closeDialogAndRestoreFocus(incompleteDeletionRef.current);
        }
        return;
      }

      if (event.key !== 'Tab' || !dialogRef.current) {
        return;
      }

      const focusables = getFocusableElements(dialogRef.current);
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || !dialogRef.current.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialogRef.current.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [closeDialogAndRestoreFocus, open]);

  useEffect(() => {
    if (open && errorMessage) {
      errorSummaryRef.current?.focus();
    }
  }, [errorMessage, open]);

  const loadDeletionImpact = async (): Promise<void> => {
    setLoadingImpact(true);
    setErrorMessage(null);
    setStatusMessage('Checking linked findings before deletion…');
    try {
      const response = await requestFetch(
        `/api/v1/evidence/${encodeURIComponent(evidenceId)}/deletion-impact`,
        {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
        },
      );

      if (response.status === 401) {
        navigateBrowser('/login', onNavigate);
        return;
      }

      if (!response.ok) {
        const err = await readApiErrorBody(response);
        setStatusMessage(null);
        setErrorMessage(err.message ?? 'Unable to load deletion impact right now.');
        return;
      }

      const payload = (await response.json()) as EvidenceDeletionImpact;
      setImpact(payload);
      setIncompleteDeletion(payload.state === 'DeletionPending');
      setStatusMessage(null);
    } catch {
      setStatusMessage(null);
      setErrorMessage('Network error while checking deletion impact.');
    } finally {
      setLoadingImpact(false);
    }
  };

  const handleOpen = (): void => {
    setOpen(true);
    setImpact(null);
    setIncompleteDeletion(false);
    setErrorMessage(null);
    void loadDeletionImpact();
  };

  const executeDeletion = async (isRetry: boolean): Promise<void> => {
    if (submitting) {
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    setStatusMessage(
      isRetry
        ? 'Retrying screenshot deletion and storage cleanup…'
        : 'Deleting screenshot and preserving linked findings…',
    );
    try {
      const csrfToken = await fetchAuthenticatedCsrfToken(requestFetch);
      const bodyPayload =
        !isRetry && impact && impact.state === 'Ready'
          ? {
              projectId,
              expectedFindingCount: impact.affectedFindingCount,
              expectedObservationCount: impact.affectedObservationCount,
              expectedRetestCount: impact.affectedRetestCount,
            }
          : { projectId };

      const response = await requestFetch(
        `/api/v1/evidence/${encodeURIComponent(evidenceId)}/delete`,
        {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-csrf-token': csrfToken,
          },
          body: JSON.stringify(bodyPayload),
        },
      );

      if (response.status === 401) {
        navigateBrowser('/login', onNavigate);
        return;
      }

      if (response.status === 409) {
        let conflict: DeletionConflictPayload | null = null;
        try {
          conflict = (await response.json()) as DeletionConflictPayload;
        } catch {
          conflict = null;
        }
        if (
          conflict?.code === 'DELETION_IMPACT_CHANGED' &&
          typeof conflict.affectedFindingCount === 'number'
        ) {
          setImpact((prev) =>
            prev
              ? {
                  ...prev,
                  affectedFindingCount: conflict.affectedFindingCount!,
                  affectedObservationCount:
                    conflict.affectedObservationCount ?? prev.affectedObservationCount,
                  affectedRetestCount: conflict.affectedRetestCount ?? prev.affectedRetestCount,
                }
              : prev,
          );
          setStatusMessage(null);
          setErrorMessage(
            'Affected links changed while this confirmation dialog was open. Review the updated counts and confirm again if you still want to delete this screenshot.',
          );
          return;
        }
        setStatusMessage(null);
        setErrorMessage(conflict?.message ?? 'Deletion could not proceed because the state changed.');
        return;
      }

      if (!response.ok) {
        const err = await readApiErrorBody(response);
        setStatusMessage(null);
        setErrorMessage(err.message ?? 'Unable to delete screenshot right now.');
        return;
      }

      const result = (await response.json()) as DeleteEvidenceResponse;
      if (result.state === 'Deleted') {
        setStatusMessage('Screenshot deleted. Linked findings and statuses were preserved.');
        setOpen(false);
        navigateBrowser(returnPath, onNavigate);
        return;
      }

      setIncompleteDeletion(true);
      setStatusMessage(null);
      setErrorMessage(
        'Deletion is incomplete because storage cleanup did not finish. Downloads and new links are blocked, and storage quota remains retained until deletion completes. Retry deletion when storage recovers.',
      );
    } catch {
      setStatusMessage(null);
      setErrorMessage('Network error while deleting screenshot.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="no-print">
      <button
        className="btn-secondary"
        data-delete-evidence-id={evidenceId}
        onClick={handleOpen}
        ref={triggerRef}
        type="button"
      >
        Delete screenshot
      </button>

      {open ? (
        <div
          className="modal-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget && !submitting) {
              closeDialogAndRestoreFocus(incompleteDeletion);
            }
          }}
        >
          <div
            aria-describedby={descriptionId}
            aria-labelledby={titleId}
            aria-modal="true"
            className="modal-dialog"
            ref={dialogRef}
            role="dialog"
          >
            <h2 className="modal-dialog__title" id={titleId}>
              {incompleteDeletion
                ? 'Incomplete screenshot deletion'
                : 'Delete saved screenshot?'}
            </h2>

            <p className="report-wrap" id={descriptionId}>
              Screenshot: <strong>{evidenceLabel}</strong>. Linked findings, their statuses, and
              their history will be preserved. The screenshot file and its metadata will be
              permanently removed, leaving a minimal Deleted tombstone.
            </p>

            {loadingImpact ? (
              <p aria-live="polite" className="status-detail" role="status">
                Loading deletion impact…
              </p>
            ) : null}

            {impact ? (
              <ul className="modal-impact-list" data-deletion-impact-list="true">
                <li>
                  Affected findings: <strong>{impact.affectedFindingCount}</strong>
                </li>
                <li>
                  Affected observations: <strong>{impact.affectedObservationCount}</strong>
                </li>
                <li>
                  Affected retests: <strong>{impact.affectedRetestCount}</strong>
                </li>
              </ul>
            ) : null}

            {impact && impact.state === 'Deleted' ? (
              <p className="status-detail" role="status">
                This screenshot has already been deleted. Linked findings and their statuses were
                preserved.
              </p>
            ) : null}

            <div aria-live="polite" role="status">
              {statusMessage ? <p className="status-detail">{statusMessage}</p> : null}
            </div>

            {errorMessage ? (
              <div
                className="error-summary"
                ref={errorSummaryRef}
                role="alert"
                tabIndex={-1}
              >
                <p className="error-summary__heading">{errorMessage}</p>
              </div>
            ) : null}

            <div className="button-row">
              <button
                className="btn-secondary"
                disabled={submitting}
                onClick={() =>
                  closeDialogAndRestoreFocus(incompleteDeletion || impact?.state === 'Deleted')
                }
                ref={cancelButtonRef}
                type="button"
              >
                {incompleteDeletion || impact?.state === 'Deleted' ? 'Close' : 'Cancel'}
              </button>

              {incompleteDeletion ? (
                <button
                  className="btn-danger"
                  data-confirm-retry-delete-id={evidenceId}
                  disabled={submitting}
                  onClick={() => void executeDeletion(true)}
                  type="button"
                >
                  {submitting ? 'Retrying deletion…' : 'Retry deletion'}
                </button>
              ) : impact?.state === 'Deleted' ? (
                <button
                  className="btn-primary"
                  onClick={() => closeDialogAndRestoreFocus(true)}
                  type="button"
                >
                  Refresh view
                </button>
              ) : !loadingImpact && !impact && errorMessage ? (
                <button
                  className="btn-secondary"
                  onClick={() => void loadDeletionImpact()}
                  type="button"
                >
                  Retry check
                </button>
              ) : (
                <button
                  className="btn-danger"
                  data-confirm-delete-evidence-id={evidenceId}
                  disabled={loadingImpact || submitting || !impact || !impact.canDelete}
                  onClick={() => void executeDeletion(false)}
                  type="button"
                >
                  {submitting ? 'Deleting…' : 'Confirm deletion'}
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function IncompleteDeletionControls({
  evidenceId,
  projectId,
  returnPath,
  fetchImpl,
  onNavigate,
}: IncompleteDeletionControlsProps) {
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const errorSummaryRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (errorMessage) {
      errorSummaryRef.current?.focus();
    }
  }, [errorMessage]);

  const requestFetch: typeof globalThis.fetch = (input, init) => {
    const fn = fetchImpl ?? globalThis.fetch;
    return fn(input, init);
  };

  const handleRetry = async (): Promise<void> => {
    if (busy) {
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage('Retrying incomplete screenshot deletion…');
    try {
      const csrfToken = await fetchAuthenticatedCsrfToken(requestFetch);
      const response = await requestFetch(
        `/api/v1/evidence/${encodeURIComponent(evidenceId)}/delete`,
        {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-csrf-token': csrfToken,
          },
          body: JSON.stringify({ projectId }),
        },
      );

      if (response.status === 401) {
        navigateBrowser('/login', onNavigate);
        return;
      }

      if (!response.ok) {
        const err = await readApiErrorBody(response);
        setStatusMessage(null);
        setErrorMessage(err.message ?? 'Unable to retry screenshot deletion right now.');
        return;
      }

      const payload = (await response.json()) as DeleteEvidenceResponse;
      if (payload.state === 'Deleted') {
        setStatusMessage('Screenshot deletion completed.');
        navigateBrowser(returnPath, onNavigate);
        return;
      }

      setStatusMessage(null);
      setErrorMessage(
        'Deletion is still incomplete because storage cleanup has not settled yet. Quota remains retained; retry again once storage is reachable.',
      );
    } catch {
      setStatusMessage(null);
      setErrorMessage('Network error while retrying screenshot deletion.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="recovery-panel no-print" data-incomplete-deletion-id={evidenceId}>
      <p className="report-warning__heading">Incomplete deletion</p>
      <p className="report-warning__detail">
        Downloads and new links are denied while deletion is pending, and storage quota remains
        retained until cleanup finishes.
      </p>

      <div aria-live="polite" role="status">
        {statusMessage ? <p className="status-detail">{statusMessage}</p> : null}
      </div>

      {errorMessage ? (
        <div className="error-summary" ref={errorSummaryRef} role="alert" tabIndex={-1}>
          <p className="error-summary__heading">{errorMessage}</p>
        </div>
      ) : null}

      <div className="button-row">
        <button
          className="btn-danger"
          data-retry-delete-evidence-id={evidenceId}
          disabled={busy}
          onClick={() => void handleRetry()}
          type="button"
        >
          {busy ? 'Retrying deletion…' : 'Retry deletion'}
        </button>
      </div>
    </div>
  );
}
