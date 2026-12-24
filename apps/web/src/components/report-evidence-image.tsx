'use client';

import { useEffect, useRef, useState } from 'react';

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
    }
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
