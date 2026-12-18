'use client';

import type { EvidenceListResponse, EvidenceSummary } from '@qa-evidence-hub/api-client';
import { useState } from 'react';
import { formatUtcInTimeZone } from '../lib/timezone';

export interface EvidencePickerProps {
  readonly fieldsetId: string;
  readonly legend: string;
  readonly projectId: string;
  readonly initialItems: readonly EvidenceSummary[];
  readonly initialNextCursor: string | null;
  readonly selectedIds: ReadonlySet<string>;
  readonly onToggle: (evidenceId: string, selected: boolean) => void;
  readonly excludedIds?: ReadonlySet<string>;
  readonly sessionLabelsById: Readonly<Record<string, string>>;
  readonly ownerTimezone: string;
  readonly invalid?: boolean;
  readonly disabled?: boolean;
  readonly describedBy?: string;
  readonly fetchImpl?: typeof globalThis.fetch;
}

function mergeById(
  existing: readonly EvidenceSummary[],
  incoming: readonly EvidenceSummary[],
): EvidenceSummary[] {
  const seen = new Set(existing.map((item) => item.id));
  return [...existing, ...incoming.filter((item) => !seen.has(item.id))];
}

export function EvidencePicker({
  fieldsetId,
  legend,
  projectId,
  initialItems,
  initialNextCursor,
  selectedIds,
  onToggle,
  excludedIds,
  sessionLabelsById,
  ownerTimezone,
  invalid,
  disabled = false,
  describedBy,
  fetchImpl,
}: EvidencePickerProps) {
  const [items, setItems] = useState<EvidenceSummary[]>(() => mergeById([], initialItems));
  const [nextCursor, setNextCursor] = useState<string | null>(initialNextCursor);
  const [loading, setLoading] = useState(false);
  const [announcement, setAnnouncement] = useState('');

  const selectable = items.filter(
    (item) => item.state === 'Ready' && !(excludedIds?.has(item.id) ?? false),
  );

  const loadOlder = async (): Promise<void> => {
    if (!nextCursor || loading || disabled) {
      return;
    }
    setLoading(true);
    setAnnouncement('Loading older evidence…');
    try {
      const fn = fetchImpl ?? globalThis.fetch;
      const response = await fn(
        `/api/v1/projects/${encodeURIComponent(projectId)}/evidence?cursor=${encodeURIComponent(nextCursor)}`,
        {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
        },
      );
      if (!response.ok) {
        setAnnouncement(
          response.status === 401
            ? 'Your session expired. Sign in again to load older evidence.'
            : 'Unable to load older evidence. Try again.',
        );
        return;
      }
      const page = (await response.json()) as EvidenceListResponse;
      setItems((prev) => mergeById(prev, page.items));
      setNextCursor(page.nextCursor);
      setAnnouncement(
        `Loaded ${page.items.length} older evidence item${page.items.length === 1 ? '' : 's'}. Earlier selections are kept.`,
      );
    } catch {
      setAnnouncement('Unable to reach the workspace service to load older evidence.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <fieldset
      aria-describedby={describedBy}
      aria-invalid={invalid ? 'true' : undefined}
      className="evidence-picker"
      disabled={disabled}
      id={fieldsetId}
      tabIndex={-1}
    >
      <legend className="form-label">{legend}</legend>
      <p className="form-hint">
        Only Ready screenshots from this project are listed. A screenshot may come from any
        session; selecting it links the existing file without copying it.
        {selectedIds.size > 0 ? ` Selected: ${selectedIds.size}.` : ''}
      </p>
      {selectable.length === 0 ? (
        <p className="empty-state">
          {nextCursor
            ? 'No selectable Ready screenshots on this page. Load older evidence to continue.'
            : 'No Ready screenshots are available to link. Capture one first.'}
        </p>
      ) : (
        <ul className="evidence-choice-list">
          {selectable.map((item) => {
            const inputId = `${fieldsetId}-${item.id}`;
            const sessionLabel = item.sessionId
              ? (sessionLabelsById[item.sessionId] ?? 'Another test session')
              : 'Project-wide (no session)';
            return (
              <li className="evidence-choice" key={item.id}>
                <input
                  checked={selectedIds.has(item.id)}
                  disabled={disabled}
                  id={inputId}
                  name="evidenceIds"
                  onChange={(e) => {
                    if (!disabled) {
                      onToggle(item.id, e.target.checked);
                    }
                  }}
                  type="checkbox"
                  value={item.id}
                />
                <label className="choice-label" htmlFor={inputId}>
                  <img
                    alt={`Screenshot: ${item.title}`}
                    className="evidence-choice__thumb"
                    decoding="async"
                    loading="lazy"
                    src={item.contentPath ?? `/api/v1/evidence/${item.id}/content`}
                  />
                  <span>
                    <span className="record-item__title">{item.title}</span>
                    <span className="record-item__meta">
                      {' '}
                      · {sessionLabel} · Submitted{' '}
                      <time dateTime={item.submittedAt}>
                        {formatUtcInTimeZone(item.submittedAt, ownerTimezone)}
                      </time>
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {nextCursor ? (
        <button
          className="btn-secondary"
          disabled={loading || disabled}
          onClick={() => void loadOlder()}
          type="button"
        >
          {loading ? 'Loading older evidence…' : 'Load older evidence'}
        </button>
      ) : null}
      <p aria-live="polite" className="form-hint" role="status">
        {announcement}
      </p>
    </fieldset>
  );
}
