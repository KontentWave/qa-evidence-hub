'use client';

import {
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  fetchAuthenticatedCsrfToken,
  navigateBrowser,
  type ParsedApiErrorBody,
  readApiErrorBody,
} from '../lib/browser-csrf';
import { localDateTimeToUtcIso, resolveSafeTimeZone } from '../lib/timezone';
import {
  type ClientUrlContextMode,
  computeSanitizedUrlPreview,
} from '../lib/url-preview';

export interface SessionOptionSummary {
  readonly id: string;
  readonly purpose: string;
}

export interface CaptureEvidenceFormProps {
  readonly clientId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly ownerTimezone: string;
  readonly sessions: readonly SessionOptionSummary[];
  readonly defaultSessionId?: string;
  readonly returnPath: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly onNavigate?: (targetPath: string) => void;
}

type EvidenceFieldId =
  | 'evidence-session'
  | 'evidence-title'
  | 'evidence-file'
  | 'evidence-description'
  | 'evidence-captured-at'
  | 'evidence-source-label'
  | 'evidence-tags'
  | 'evidence-source-url'
  | 'evidence-url-confirm'
  | 'evidence-page-title'
  | 'evidence-viewport'
  | 'evidence-tested-browser';

interface FieldIssueLink {
  readonly fieldId: EvidenceFieldId;
  readonly message: string;
}

interface FormErrorState {
  readonly summary: string;
  readonly fieldIssues: readonly FieldIssueLink[];
}

interface PendingRecoveryOperation {
  readonly operationId: string;
  readonly evidenceId?: string;
  readonly state?: string;
}

interface ErrorBodyWithOperation extends ParsedApiErrorBody {
  readonly operationId?: string;
  readonly evidenceId?: string;
  readonly state?: string;
}

const MAX_CLIENT_FILE_BYTES = 10_485_760;

const API_FIELD_MAP: Record<string, { fieldId: EvidenceFieldId; message: string }> = {
  sessionId: {
    fieldId: 'evidence-session',
    message: 'Select a valid test session belonging to this project.',
  },
  title: {
    fieldId: 'evidence-title',
    message: 'Enter a screenshot title (1 to 200 characters).',
  },
  file: {
    fieldId: 'evidence-file',
    message: 'Select a valid PNG or JPEG screenshot within 10 MiB and 25 megapixels.',
  },
  description: {
    fieldId: 'evidence-description',
    message: 'Description must be 20,000 characters or fewer.',
  },
  capturedAt: {
    fieldId: 'evidence-captured-at',
    message: 'Enter a valid capture date and time.',
  },
  sourceLabel: {
    fieldId: 'evidence-source-label',
    message: 'Source label must be 200 characters or fewer.',
  },
  tags: {
    fieldId: 'evidence-tags',
    message: 'Enter up to 20 tags (100 characters or fewer each).',
  },
  sourceUrl: {
    fieldId: 'evidence-source-url',
    message: 'Re-enter an absolute http:// or https:// URL (2,048 characters or fewer) and confirm its sanitized preview.',
  },
  urlMode: {
    fieldId: 'evidence-source-url',
    message: 'Choose a valid URL sanitization mode and reconfirm the preview.',
  },
  confirmedSanitizedUrl: {
    fieldId: 'evidence-url-confirm',
    message: 'Re-enter the tested page URL and confirm the sanitized preview before uploading.',
  },
  pageTitle: {
    fieldId: 'evidence-page-title',
    message: 'Tested page title must be 200 characters or fewer.',
  },
  viewport: {
    fieldId: 'evidence-viewport',
    message: 'Viewport must be 200 characters or fewer.',
  },
  testedBrowser: {
    fieldId: 'evidence-tested-browser',
    message: 'Tested browser must be 200 characters or fewer.',
  },
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function CaptureEvidenceForm({
  projectId,
  projectName,
  ownerTimezone,
  sessions,
  defaultSessionId,
  returnPath,
  fetchImpl,
  onNavigate,
}: CaptureEvidenceFormProps) {
  const safeTimezone = resolveSafeTimeZone(ownerTimezone);

  const [sessionId, setSessionId] = useState(defaultSessionId ?? '');
  const [title, setTitle] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [fileSelectionNotice, setFileSelectionNotice] = useState<string | null>(null);
  const [clipboardReadSupported, setClipboardReadSupported] = useState<boolean | null>(null);

  const [sourceUrl, setSourceUrl] = useState('');
  const [urlMode, setUrlMode] = useState<ClientUrlContextMode>('full_path');
  const [urlConfirmed, setUrlConfirmed] = useState(false);

  const [description, setDescription] = useState('');
  const [capturedAt, setCapturedAt] = useState('');
  const [sourceLabel, setSourceLabel] = useState('');
  const [tags, setTags] = useState('');
  const [pageTitle, setPageTitle] = useState('');
  const [viewport, setViewport] = useState('');
  const [testedBrowser, setTestedBrowser] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [liveStatus, setLiveStatus] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<FormErrorState | null>(null);
  const [errorKey, setErrorKey] = useState(0);
  const [pendingRecovery, setPendingRecovery] = useState<PendingRecoveryOperation | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const errorSummaryRef = useRef<HTMLDivElement | null>(null);
  const csrfTokenRef = useRef<string | null>(null);
  const csrfInflightRef = useRef<Promise<string> | null>(null);

  const requestFetch: typeof globalThis.fetch = (input, init) => {
    const fn = fetchImpl ?? globalThis.fetch;
    return fn(input, init);
  };

  const ensureCsrf = async (): Promise<string> => {
    if (csrfTokenRef.current) {
      return csrfTokenRef.current;
    }
    if (!csrfInflightRef.current) {
      csrfInflightRef.current = fetchAuthenticatedCsrfToken(requestFetch)
        .then((token) => {
          csrfTokenRef.current = token;
          return token;
        })
        .finally(() => {
          csrfInflightRef.current = null;
        });
    }
    return csrfInflightRef.current;
  };

  useEffect(() => {
    const supported =
      typeof navigator !== 'undefined' &&
      typeof navigator.clipboard?.read === 'function';
    setClipboardReadSupported(supported);
    void ensureCsrf().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (errorState && errorSummaryRef.current) {
      errorSummaryRef.current.focus();
    }
  }, [errorState, errorKey]);

  const reportError = (next: FormErrorState): void => {
    setErrorState(next);
    setErrorKey((prev) => prev + 1);
  };

  const clearRawUrlOnFailure = (): string | null => {
    if (sourceUrl.trim().length > 0) {
      setSourceUrl('');
      setUrlConfirmed(false);
      return 'Raw tested page URL was cleared for privacy; re-enter and confirm the sanitized preview if needed.';
    }
    return null;
  };

  const resetFileInputForReselection = (): void => {
    setSelectedFile(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    setFileSelectionNotice('Reselect or paste your PNG or JPEG screenshot file before submitting again.');
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0] ?? null;
    setSelectedFile(file);
    setFileSelectionNotice(
      file ? `Selected file: ${file.name} (${formatBytes(file.size)})` : null,
    );
  };

  const handleClipboardPasteEvent = (event: ClipboardEvent<HTMLElement>): void => {
    const items = event.clipboardData?.items;
    if (!items) {
      return;
    }
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && (item.type === 'image/png' || item.type === 'image/jpeg')) {
        const pasted = item.getAsFile();
        if (pasted) {
          event.preventDefault();
          const ext = item.type === 'image/jpeg' ? 'jpg' : 'png';
          const namedFile =
            pasted.name && pasted.name.trim().length > 0
              ? pasted
              : new File([pasted], `pasted-screenshot.${ext}`, { type: item.type });
          setSelectedFile(namedFile);
          setFileSelectionNotice(
            `Pasted image from clipboard: ${namedFile.name} (${formatBytes(namedFile.size)})`,
          );
          setLiveStatus(`Ready to upload pasted screenshot (${formatBytes(namedFile.size)}).`);
          return;
        }
      }
    }
  };

  const handleClipboardButtonClick = async (): Promise<void> => {
    if (typeof navigator === 'undefined' || typeof navigator.clipboard?.read !== 'function') {
      setClipboardReadSupported(false);
      reportError({
        summary: 'Clipboard image read is unavailable in this browser. Choose a file below instead.',
        fieldIssues: [
          {
            fieldId: 'evidence-file',
            message: 'Use the screenshot file chooser to select a PNG or JPEG image.',
          },
        ],
      });
      return;
    }

    try {
      const clipboardItems = await navigator.clipboard.read();
      for (const item of clipboardItems) {
        const matchedType = item.types.find((t) => t === 'image/png' || t === 'image/jpeg');
        if (matchedType) {
          const blob = await item.getType(matchedType);
          const ext = matchedType === 'image/jpeg' ? 'jpg' : 'png';
          const file = new File([blob], `clipboard-screenshot.${ext}`, { type: matchedType });
          setSelectedFile(file);
          setFileSelectionNotice(
            `Pasted image from clipboard: ${file.name} (${formatBytes(file.size)})`,
          );
          setLiveStatus(`Pasted screenshot (${formatBytes(file.size)}) ready to upload.`);
          return;
        }
      }

      reportError({
        summary: 'No PNG or JPEG image was found on the clipboard.',
        fieldIssues: [
          {
            fieldId: 'evidence-file',
            message: 'Copy a PNG or JPEG screenshot first, or choose an image file directly.',
          },
        ],
      });
    } catch {
      reportError({
        summary: 'Clipboard access was denied or unavailable. Use the file chooser instead.',
        fieldIssues: [
          {
            fieldId: 'evidence-file',
            message: 'Choose a PNG or JPEG screenshot file from disk.',
          },
        ],
      });
    }
  };

  const urlPreview = computeSanitizedUrlPreview(sourceUrl, urlMode);
  const selectedSessionLabel =
    sessions.find((s) => s.id === sessionId)?.purpose ?? 'No specific session (project-wide)';

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const trimmedTitle = title.trim();
    const trimmedDesc = description.trim();
    const trimmedCaptured = capturedAt.trim();
    const trimmedSourceLabel = sourceLabel.trim();
    const trimmedTags = tags.trim();
    const trimmedPageTitle = pageTitle.trim();
    const trimmedViewport = viewport.trim();
    const trimmedTestedBrowser = testedBrowser.trim();

    const fieldIssues: FieldIssueLink[] = [];

    if (trimmedTitle.length === 0) {
      fieldIssues.push({
        fieldId: 'evidence-title',
        message: 'Enter a screenshot title.',
      });
    } else if (trimmedTitle.length > 200) {
      fieldIssues.push({
        fieldId: 'evidence-title',
        message: 'Screenshot title must be 200 characters or fewer.',
      });
    }

    if (!selectedFile) {
      fieldIssues.push({
        fieldId: 'evidence-file',
        message: 'Select or paste one PNG or JPEG screenshot file.',
      });
    } else if (selectedFile.size === 0) {
      fieldIssues.push({
        fieldId: 'evidence-file',
        message: 'Selected screenshot file is empty.',
      });
    } else if (selectedFile.size > MAX_CLIENT_FILE_BYTES) {
      fieldIssues.push({
        fieldId: 'evidence-file',
        message: 'Screenshot file exceeds the 10 MiB (10,485,760-byte) limit.',
      });
    }

    let capturedUtcIso: string | null = null;
    if (trimmedCaptured.length > 0) {
      capturedUtcIso = localDateTimeToUtcIso(trimmedCaptured, safeTimezone);
      if (!capturedUtcIso) {
        fieldIssues.push({
          fieldId: 'evidence-captured-at',
          message: `Enter a valid capture date and time in ${safeTimezone}.`,
        });
      }
    }

    if (urlPreview.kind === 'invalid') {
      fieldIssues.push({
        fieldId: 'evidence-source-url',
        message: urlPreview.reason,
      });
    } else if (urlPreview.kind === 'valid' && !urlConfirmed) {
      fieldIssues.push({
        fieldId: 'evidence-url-confirm',
        message: 'Confirm the sanitized URL preview before uploading, or choose Omit URL context.',
      });
    }

    if (trimmedDesc.length > 20_000) {
      fieldIssues.push({
        fieldId: 'evidence-description',
        message: 'Description must be 20,000 characters or fewer.',
      });
    }
    if (trimmedSourceLabel.length > 200) {
      fieldIssues.push({
        fieldId: 'evidence-source-label',
        message: 'Source label must be 200 characters or fewer.',
      });
    }
    if (trimmedPageTitle.length > 200) {
      fieldIssues.push({
        fieldId: 'evidence-page-title',
        message: 'Tested page title must be 200 characters or fewer.',
      });
    }
    if (trimmedViewport.length > 200) {
      fieldIssues.push({
        fieldId: 'evidence-viewport',
        message: 'Viewport must be 200 characters or fewer.',
      });
    }
    if (trimmedTestedBrowser.length > 200) {
      fieldIssues.push({
        fieldId: 'evidence-tested-browser',
        message: 'Tested browser must be 200 characters or fewer.',
      });
    }

    if (fieldIssues.length > 0 || !selectedFile) {
      const urlClearedMsg =
        urlPreview.kind === 'invalid' ? clearRawUrlOnFailure() : null;
      reportError({
        summary: urlClearedMsg
          ? `Correct the highlighted evidence fields. ${urlClearedMsg}`
          : 'Correct the highlighted evidence fields before uploading.',
        fieldIssues,
      });
      return;
    }

    setSubmitting(true);
    setLiveStatus('Uploading and validating screenshot…');
    try {
      const csrfToken = await ensureCsrf();
      const formData = new FormData();
      formData.append('projectId', projectId);
      if (sessionId.trim().length > 0) {
        formData.append('sessionId', sessionId.trim());
      }
      formData.append('title', trimmedTitle);
      if (trimmedDesc.length > 0) {
        formData.append('description', trimmedDesc);
      }
      if (trimmedSourceLabel.length > 0) {
        formData.append('sourceLabel', trimmedSourceLabel);
      }
      if (trimmedTags.length > 0) {
        formData.append('tags', trimmedTags);
      }
      if (capturedUtcIso) {
        formData.append('capturedAt', capturedUtcIso);
      }
      if (urlPreview.kind === 'valid') {
        formData.append('sourceUrl', sourceUrl.trim());
        formData.append('urlMode', urlMode);
        formData.append('confirmedSanitizedUrl', urlPreview.sanitizedUrl);
      } else if (urlMode === 'omit') {
        formData.append('urlMode', 'omit');
      }
      if (trimmedPageTitle.length > 0) {
        formData.append('pageTitle', trimmedPageTitle);
      }
      if (trimmedViewport.length > 0) {
        formData.append('viewport', trimmedViewport);
      }
      if (trimmedTestedBrowser.length > 0) {
        formData.append('testedBrowser', trimmedTestedBrowser);
      }
      formData.append('file', selectedFile, selectedFile.name || 'screenshot.png');

      const response = await requestFetch('/api/v1/evidence', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          accept: 'application/json',
          'x-csrf-token': csrfToken,
        },
        body: formData,
      });

      if (response.status === 201 || response.ok) {
        setErrorState(null);
        setPendingRecovery(null);
        setTitle('');
        setDescription('');
        setSourceUrl('');
        setUrlConfirmed(false);
        setSelectedFile(null);
        if (fileInputRef.current) {
          fileInputRef.current.value = '';
        }
        setFileSelectionNotice(null);
        setLiveStatus('Screenshot uploaded and verified Ready.');
        navigateBrowser(returnPath, onNavigate);
        return;
      }

      if (response.status === 401) {
        navigateBrowser('/login', onNavigate);
        return;
      }

      if (response.status === 403) {
        csrfTokenRef.current = null;
        setLiveStatus(null);
        reportError({
          summary:
            'Browser security token expired or origin check failed. Submit again to refresh.',
          fieldIssues: [],
        });
        return;
      }

      const errorBody = (await readApiErrorBody(response)) as ErrorBodyWithOperation;

      if (errorBody.operationId) {
        setPendingRecovery({
          operationId: errorBody.operationId,
          evidenceId: errorBody.evidenceId,
          state: errorBody.state,
        });
        setLiveStatus(null);
        reportError({
          summary:
            errorBody.message ??
            'Storage upload did not finalize. Retry this upload operation with the same file or discard it.',
          fieldIssues: [],
        });
        return;
      }

      const urlNote = clearRawUrlOnFailure();
      if (response.status === 413) {
        resetFileInputForReselection();
        setLiveStatus(null);
        reportError({
          summary: [
            'Screenshot file exceeds the 10 MiB (10,485,760-byte) limit. Reselect a smaller PNG or JPEG image.',
            urlNote,
          ]
            .filter(Boolean)
            .join(' '),
          fieldIssues: [
            {
              fieldId: 'evidence-file',
              message: 'Choose a PNG or JPEG file that is 10,485,760 bytes or smaller.',
            },
          ],
        });
        return;
      }

      if (response.status === 409) {
        setLiveStatus(null);
        reportError({
          summary: [
            errorBody.message ??
              'Upload could not proceed because the project is archived, another upload is active, or storage quota is full.',
            urlNote,
          ]
            .filter(Boolean)
            .join(' '),
          fieldIssues: [],
        });
        return;
      }

      const serverIssues: FieldIssueLink[] = [];
      for (const issue of errorBody.fieldErrors ?? []) {
        const mapped = API_FIELD_MAP[issue.field];
        if (mapped) {
          serverIssues.push(mapped);
        }
      }
      if (serverIssues.some((i) => i.fieldId === 'evidence-file')) {
        resetFileInputForReselection();
      }
      setLiveStatus(null);
      reportError({
        summary: [
          serverIssues.length > 0
            ? 'Correct the highlighted evidence fields before uploading.'
            : errorBody.message ?? 'Unable to upload screenshot. Check the file and try again.',
          urlNote,
        ]
          .filter(Boolean)
          .join(' '),
        fieldIssues: serverIssues,
      });
    } catch {
      setLiveStatus(null);
      reportError({
        summary: 'Unable to reach the workspace API during upload. Check connectivity and retry.',
        fieldIssues: [],
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryRecovery = async (): Promise<void> => {
    if (!pendingRecovery || submitting) {
      return;
    }
    if (!selectedFile) {
      reportError({
        summary: 'Reselect the original screenshot file before retrying this upload operation.',
        fieldIssues: [
          {
            fieldId: 'evidence-file',
            message: 'Choose the exact original PNG or JPEG file to retry.',
          },
        ],
      });
      return;
    }

    setSubmitting(true);
    setLiveStatus('Retrying unfinished screenshot upload…');
    try {
      const csrfToken = await ensureCsrf();
      const formData = new FormData();
      formData.append('file', selectedFile, selectedFile.name || 'screenshot.png');

      const response = await requestFetch(
        `/api/v1/evidence/operations/${encodeURIComponent(pendingRecovery.operationId)}/retry`,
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
        setErrorState(null);
        setPendingRecovery(null);
        setSelectedFile(null);
        if (fileInputRef.current) {
          fileInputRef.current.value = '';
        }
        setLiveStatus('Retried screenshot upload reconciled and marked Ready.');
        navigateBrowser(returnPath, onNavigate);
        return;
      }

      if (response.status === 401) {
        navigateBrowser('/login', onNavigate);
        return;
      }

      if (response.status === 403) {
        csrfTokenRef.current = null;
        setLiveStatus(null);
        reportError({
          summary: 'Security token expired. Click Retry upload again.',
          fieldIssues: [],
        });
        return;
      }

      const body = (await readApiErrorBody(response)) as ErrorBodyWithOperation;
      setLiveStatus(null);
      reportError({
        summary:
          body.message ??
          (response.status === 409
            ? 'Retried file did not match the original operation or conflicted with storage state.'
            : 'Storage remained unavailable during retry. Try again or discard.'),
        fieldIssues: [],
      });
    } catch {
      setLiveStatus(null);
      reportError({
        summary: 'Network error while retrying upload. Try again.',
        fieldIssues: [],
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleDiscardRecovery = async (): Promise<void> => {
    if (!pendingRecovery || submitting) {
      return;
    }
    setSubmitting(true);
    setLiveStatus('Discarding unfinished upload operation…');
    try {
      const csrfToken = await ensureCsrf();
      const response = await requestFetch(
        `/api/v1/evidence/operations/${encodeURIComponent(pendingRecovery.operationId)}/discard`,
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
        setErrorState(null);
        setPendingRecovery(null);
        setSelectedFile(null);
        if (fileInputRef.current) {
          fileInputRef.current.value = '';
        }
        setLiveStatus('Unfinished upload discarded.');
        navigateBrowser(returnPath, onNavigate);
        return;
      }

      if (response.status === 401) {
        navigateBrowser('/login', onNavigate);
        return;
      }

      const body = await readApiErrorBody(response);
      setLiveStatus(null);
      reportError({
        summary: body.message ?? 'Unable to discard upload operation right now.',
        fieldIssues: [],
      });
    } catch {
      setLiveStatus(null);
      reportError({
        summary: 'Unable to reach workspace API to discard upload.',
        fieldIssues: [],
      });
    } finally {
      setSubmitting(false);
    }
  };

  const isInvalid = (fieldId: EvidenceFieldId): boolean =>
    errorState?.fieldIssues.some((issue) => issue.fieldId === fieldId) ?? false;

  return (
    <form
      className="domain-form"
      noValidate
      onPaste={handleClipboardPasteEvent}
      onSubmit={(e) => void handleSubmit(e)}
    >
      <p className="privacy-notice">
        <strong>Privacy reminder:</strong> Remove secrets, credentials, tokens, and personal data
        from screenshots and URLs before uploading. Redaction is performed before submission, and
        the hub never infers tested URLs or browser details from your workspace tab.
      </p>

      <div aria-live="polite" role="status">
        {liveStatus ? <p className="live-announcement">{liveStatus}</p> : null}
      </div>

      {errorState ? (
        <div
          aria-labelledby="evidence-error-heading"
          className="error-summary"
          id="evidence-error-summary"
          ref={errorSummaryRef}
          role="alert"
          tabIndex={-1}
        >
          <p className="error-summary__heading" id="evidence-error-heading">
            Unable to capture screenshot: {errorState.summary}
          </p>
          {errorState.fieldIssues.length > 0 ? (
            <ul className="error-summary__list">
              {errorState.fieldIssues.map((issue, idx) => (
                <li key={`${issue.fieldId}-${idx}`}>
                  <a href={`#${issue.fieldId}`}>{issue.message}</a>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {pendingRecovery ? (
        <div className="recovery-panel" role="region" aria-label="Unfinished upload recovery">
          <p className="status-heading">
            Interrupted upload operation ({pendingRecovery.operationId})
          </p>
          <p className="status-detail">
            Retry with the exact same PNG or JPEG file to reconcile storage, or discard this
            unfinished upload.
          </p>
          <div className="button-row">
            <button
              className="btn-primary"
              disabled={submitting}
              onClick={() => void handleRetryRecovery()}
              type="button"
            >
              Retry upload
            </button>
            <button
              className="btn-secondary"
              disabled={submitting}
              onClick={() => void handleDiscardRecovery()}
              type="button"
            >
              Discard upload
            </button>
          </div>
        </div>
      ) : null}

      <div className="context-confirm-box">
        <strong>Target context:</strong> Project <span>{projectName}</span> · Session{' '}
        <span>{selectedSessionLabel}</span>
      </div>

      <div className="form-grid-two">
        <div className="form-field">
          <label className="form-label" htmlFor="evidence-session">
            Test session (optional)
          </label>
          <select
            aria-describedby={errorState ? 'evidence-error-summary' : undefined}
            aria-invalid={isInvalid('evidence-session') ? 'true' : undefined}
            className="form-input"
            id="evidence-session"
            name="sessionId"
            onChange={(e) => setSessionId(e.target.value)}
            value={sessionId}
          >
            <option value="">No specific session (project-wide)</option>
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.purpose}
              </option>
            ))}
          </select>
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="evidence-title">
            Screenshot title
          </label>
          <input
            aria-describedby={errorState ? 'evidence-error-summary' : undefined}
            aria-invalid={isInvalid('evidence-title') ? 'true' : undefined}
            className="form-input"
            id="evidence-title"
            maxLength={200}
            name="title"
            onChange={(e) => setTitle(e.target.value)}
            required
            type="text"
            value={title}
          />
        </div>
      </div>

      <div className="paste-zone">
        <div className="form-field">
          <label className="form-label" htmlFor="evidence-file">
            Choose screenshot file (PNG or JPEG, max 10 MiB / 25 MP)
          </label>
          <input
            accept="image/png,image/jpeg"
            aria-describedby={errorState ? 'evidence-error-summary' : 'evidence-file-hint'}
            aria-invalid={isInvalid('evidence-file') ? 'true' : undefined}
            className="form-input"
            id="evidence-file"
            name="file"
            onChange={handleFileInputChange}
            ref={fileInputRef}
            type="file"
          />
        </div>

        <div className="button-row">
          {clipboardReadSupported !== false ? (
            <button
              className="btn-secondary"
              disabled={submitting}
              onClick={() => void handleClipboardButtonClick()}
              type="button"
            >
              Paste image from clipboard
            </button>
          ) : (
            <p className="form-hint" id="evidence-clipboard-fallback">
              Clipboard image read is unavailable in this browser; use Choose screenshot file above.
            </p>
          )}
          <p className="form-hint" id="evidence-file-hint">
            {fileSelectionNotice ??
              'Select a PNG or JPEG file from disk, or press Ctrl+V / Cmd+V in this form where clipboard paste is supported.'}
          </p>
        </div>
      </div>

      <fieldset className="url-fieldset">
        <legend>Optional tested page URL context</legend>
        <p className="form-hint">
          Accepts absolute HTTP or HTTPS URLs only. Credentials, query parameters, and fragments
          are always stripped. Paths and hostnames can still be sensitive—use Origin only or Omit
          when needed.
        </p>

        <div className="form-field">
          <label className="form-label" htmlFor="evidence-source-url">
            Tested page URL (optional)
          </label>
          <input
            aria-describedby={errorState ? 'evidence-error-summary' : 'evidence-url-preview'}
            aria-invalid={isInvalid('evidence-source-url') ? 'true' : undefined}
            autoComplete="off"
            className="form-input"
            disabled={urlMode === 'omit'}
            id="evidence-source-url"
            maxLength={2048}
            name="sourceUrl"
            onChange={(e) => {
              setSourceUrl(e.target.value);
              setUrlConfirmed(false);
            }}
            placeholder="https://example.test/checkout"
            type="url"
            value={sourceUrl}
          />
        </div>

        <div className="radio-group" role="radiogroup" aria-label="URL persistence option">
          <label className="choice-label" htmlFor="evidence-url-mode-full">
            <input
              checked={urlMode === 'full_path'}
              id="evidence-url-mode-full"
              name="urlMode"
              onChange={() => {
                setUrlMode('full_path');
                setUrlConfirmed(false);
              }}
              type="radio"
              value="full_path"
            />
            <span>Save scheme, host, optional port, and path</span>
          </label>

          <label className="choice-label" htmlFor="evidence-url-mode-origin">
            <input
              checked={urlMode === 'origin_only'}
              id="evidence-url-mode-origin"
              name="urlMode"
              onChange={() => {
                setUrlMode('origin_only');
                setUrlConfirmed(false);
              }}
              type="radio"
              value="origin_only"
            />
            <span>Origin only (replace path with /)</span>
          </label>

          <label className="choice-label" htmlFor="evidence-url-mode-omit">
            <input
              checked={urlMode === 'omit'}
              id="evidence-url-mode-omit"
              name="urlMode"
              onChange={() => {
                setUrlMode('omit');
                setUrlConfirmed(false);
              }}
              type="radio"
              value="omit"
            />
            <span>Omit URL context</span>
          </label>
        </div>

        <div aria-live="polite" className="url-preview-box" id="evidence-url-preview">
          {urlPreview.kind === 'valid'
            ? `Sanitized URL to save: ${urlPreview.sanitizedUrl}`
            : urlPreview.kind === 'invalid'
              ? `Invalid URL: ${urlPreview.reason}`
              : 'Sanitized URL to save: None (no URL will be stored)'}
        </div>

        {urlPreview.kind === 'valid' ? (
          <label className="choice-label" htmlFor="evidence-url-confirm">
            <input
              aria-invalid={isInvalid('evidence-url-confirm') ? 'true' : undefined}
              checked={urlConfirmed}
              id="evidence-url-confirm"
              onChange={(e) => setUrlConfirmed(e.target.checked)}
              type="checkbox"
            />
            <span>Confirm sanitized URL preview ({urlPreview.sanitizedUrl})</span>
          </label>
        ) : null}
      </fieldset>

      <div className="form-grid-two">
        <div className="form-field">
          <label className="form-label" htmlFor="evidence-captured-at">
            Capture time ({safeTimezone}, optional)
          </label>
          <input
            aria-invalid={isInvalid('evidence-captured-at') ? 'true' : undefined}
            className="form-input"
            id="evidence-captured-at"
            name="capturedAt"
            onChange={(e) => setCapturedAt(e.target.value)}
            type="datetime-local"
            value={capturedAt}
          />
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="evidence-source-label">
            Supplied source label (optional)
          </label>
          <input
            aria-invalid={isInvalid('evidence-source-label') ? 'true' : undefined}
            className="form-input"
            id="evidence-source-label"
            maxLength={200}
            name="sourceLabel"
            onChange={(e) => setSourceLabel(e.target.value)}
            type="text"
            value={sourceLabel}
          />
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="evidence-tags">
            Tags (comma-separated, optional)
          </label>
          <input
            aria-invalid={isInvalid('evidence-tags') ? 'true' : undefined}
            className="form-input"
            id="evidence-tags"
            maxLength={500}
            name="tags"
            onChange={(e) => setTags(e.target.value)}
            type="text"
            value={tags}
          />
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="evidence-page-title">
            Tested page title (optional)
          </label>
          <input
            aria-invalid={isInvalid('evidence-page-title') ? 'true' : undefined}
            className="form-input"
            id="evidence-page-title"
            maxLength={200}
            name="pageTitle"
            onChange={(e) => setPageTitle(e.target.value)}
            type="text"
            value={pageTitle}
          />
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="evidence-viewport">
            Viewport (optional)
          </label>
          <input
            aria-invalid={isInvalid('evidence-viewport') ? 'true' : undefined}
            className="form-input"
            id="evidence-viewport"
            maxLength={200}
            name="viewport"
            onChange={(e) => setViewport(e.target.value)}
            type="text"
            value={viewport}
          />
        </div>

        <div className="form-field">
          <label className="form-label" htmlFor="evidence-tested-browser">
            Tested browser (optional)
          </label>
          <input
            aria-invalid={isInvalid('evidence-tested-browser') ? 'true' : undefined}
            className="form-input"
            id="evidence-tested-browser"
            maxLength={200}
            name="testedBrowser"
            onChange={(e) => setTestedBrowser(e.target.value)}
            type="text"
            value={testedBrowser}
          />
        </div>
      </div>

      <div className="form-field">
        <label className="form-label" htmlFor="evidence-description">
          Description (optional)
        </label>
        <textarea
          aria-invalid={isInvalid('evidence-description') ? 'true' : undefined}
          className="form-input form-textarea"
          id="evidence-description"
          maxLength={20000}
          name="description"
          onChange={(e) => setDescription(e.target.value)}
          rows={3}
          value={description}
        />
      </div>

      <div className="form-actions">
        <button className="btn-primary" disabled={submitting} type="submit">
          {submitting ? 'Uploading screenshot…' : 'Upload screenshot'}
        </button>
      </div>
    </form>
  );
}
