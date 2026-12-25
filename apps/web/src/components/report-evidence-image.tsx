'use client';

import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

export const REPORT_IMAGE_SYNC_EVENT = 'qaeh:report-image-sync';

const printSyncSubscribers = new Set<() => void>();
let printSyncListenersAttached = false;

function handlePrintSyncEvent() {
  if (printSyncSubscribers.size === 0) {
    return;
  }
  flushSync(() => {
    for (const sync of printSyncSubscribers) {
      sync();
    }
  });
}

function subscribePrintSync(callback: () => void): () => void {
  printSyncSubscribers.add(callback);
  if (!printSyncListenersAttached && typeof window !== 'undefined') {
    window.addEventListener('beforeprint', handlePrintSyncEvent);
    window.addEventListener(REPORT_IMAGE_SYNC_EVENT, handlePrintSyncEvent);
    printSyncListenersAttached = true;
  }
  return () => {
    printSyncSubscribers.delete(callback);
    if (printSyncSubscribers.size === 0 && printSyncListenersAttached && typeof window !== 'undefined') {
      window.removeEventListener('beforeprint', handlePrintSyncEvent);
      window.removeEventListener(REPORT_IMAGE_SYNC_EVENT, handlePrintSyncEvent);
      printSyncListenersAttached = false;
    }
  };
}

export interface ReportEvidenceImageProps {
  readonly evidenceId: string;
  readonly src: string;
  readonly alt: string;
  readonly caption: string | null;
  readonly description: string | null;
  readonly sourceSessionLabel: string;
  readonly sanitizedUrl: string | null;
  readonly timestampsLabel: string;
}

type ImageLoadState = 'loading' | 'loaded' | 'failed';

export function ReportEvidenceImage({
  evidenceId,
  src,
  alt,
  caption,
  description,
  sourceSessionLabel,
  sanitizedUrl,
  timestampsLabel,
}: ReportEvidenceImageProps) {
  const [loadState, setLoadState] = useState<ImageLoadState>('loading');
  const imgRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    const img = imgRef.current;
    if (!img) {
      return;
    }
    if (img.complete) {
      setLoadState(img.naturalWidth > 0 ? 'loaded' : 'failed');
    } else {
      setLoadState('loading');
    }
  }, [src]);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const syncBeforePrint = () => {
      const img = imgRef.current;
      if (!img) {
        return;
      }
      const nextState: ImageLoadState = img.complete
        ? img.naturalWidth > 0
          ? 'loaded'
          : 'failed'
        : 'loading';
      if (img.dataset.loadState === nextState) {
        return;
      }
      setLoadState((current) => (current === nextState ? current : nextState));
    };

    return subscribePrintSync(syncBeforePrint);
  }, [src]);

  if (loadState === 'failed') {
    return (
      <div
        className="report-warning report-warning--unavailable"
        data-evidence-id={evidenceId}
        data-evidence-warning="unavailable"
        role="status"
      >
        <p className="report-warning__heading">Evidence unavailable</p>
        <p className="report-warning__detail">
          The linked screenshot could not be loaded from authenticated storage and was not placed in
          this report.
        </p>
        {caption ? <p className="report-warning__detail report-wrap">Caption: {caption}</p> : null}
        {description ? (
          <p className="report-warning__detail report-wrap">Description: {description}</p>
        ) : null}
        <p className="report-warning__detail report-wrap">
          Source session: {sourceSessionLabel} · {timestampsLabel}
        </p>
        {sanitizedUrl ? (
          <p className="report-warning__detail report-wrap">Tested URL context: {sanitizedUrl}</p>
        ) : null}
      </div>
    );
  }

  return (
    <figure className="report-evidence-figure" data-evidence-id={evidenceId}>
      <img
        alt={alt}
        className="report-evidence-img"
        data-evidence-id={evidenceId}
        data-load-state={loadState}
        data-report-evidence-image="true"
        decoding="sync"
        loading="eager"
        onError={() => setLoadState('failed')}
        onLoad={() => setLoadState('loaded')}
        ref={imgRef}
        src={src}
      />
      {loadState === 'loading' ? (
        <p
          className="report-warning report-warning--pending"
          data-evidence-id={evidenceId}
          data-evidence-warning="loading"
        >
          <strong className="report-warning__heading">Evidence still loading</strong>
          {' — '}This linked screenshot had not finished loading when prepared for print and may be
          omitted from printed output.
        </p>
      ) : null}
      <figcaption className="evidence-caption report-wrap">
        {caption ? (
          <>
            <strong>{caption}</strong>
            {' · '}
          </>
        ) : null}
        Source session: {sourceSessionLabel} · {timestampsLabel}
        {sanitizedUrl ? ` · Tested URL: ${sanitizedUrl}` : ''}
        {description ? ` — ${description}` : ''}
      </figcaption>
    </figure>
  );
}
