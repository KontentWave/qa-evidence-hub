'use client';

import { useState } from 'react';

export interface ReportPrintControlsProps {
  readonly expectedImageCount: number;
  readonly imageWaitTimeoutMs?: number;
  readonly onPrint?: () => void;
}

function waitForReportImages(timeoutMs: number): Promise<{
  readonly loaded: number;
  readonly failed: number;
  readonly timedOut: number;
}> {
  if (typeof document === 'undefined') {
    return Promise.resolve({ loaded: 0, failed: 0, timedOut: 0 });
  }

  const images = Array.from(
    document.querySelectorAll<HTMLImageElement>('img[data-report-evidence-image="true"]'),
  );
  const pending = images.filter((img) => !img.complete);

  const summarize = () => {
    const currentImages = Array.from(
      document.querySelectorAll<HTMLImageElement>('img[data-report-evidence-image="true"]'),
    );
    let loaded = 0;
    let failed = 0;
    let timedOut = 0;
    for (const img of currentImages) {
      if (!img.complete) {
        timedOut += 1;
      } else if (img.naturalWidth > 0) {
        loaded += 1;
      } else {
        failed += 1;
      }
    }
    const unavailableWarnings = document.querySelectorAll(
      '[data-evidence-warning="unavailable"]',
    ).length;
    return {
      loaded,
      failed: failed + unavailableWarnings,
      timedOut,
    };
  };

  if (pending.length === 0) {
    return Promise.resolve(summarize());
  }

  return new Promise((resolve) => {
    let remaining = pending.length;
    let settled = false;
    const cleanups: Array<() => void> = [];

    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      for (const cleanup of cleanups) {
        cleanup();
      }
      resolve(summarize());
    };

    const timer = window.setTimeout(finish, timeoutMs);
    cleanups.push(() => window.clearTimeout(timer));

    for (const img of pending) {
      const handleDone = () => {
        remaining -= 1;
        if (remaining <= 0) {
          finish();
        }
      };
      img.addEventListener('load', handleDone, { once: true });
      img.addEventListener('error', handleDone, { once: true });
      cleanups.push(() => {
        img.removeEventListener('load', handleDone);
        img.removeEventListener('error', handleDone);
      });
    }
  });
}

export function ReportPrintControls({
  expectedImageCount,
  imageWaitTimeoutMs = 5000,
  onPrint,
}: ReportPrintControlsProps) {
  const [preparing, setPreparing] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const handlePrint = async (): Promise<void> => {
    if (preparing) {
      return;
    }
    setPreparing(true);
    setStatusMessage('Checking linked screenshots before opening the print dialog…');
    try {
      const result = await waitForReportImages(imageWaitTimeoutMs);
      if (result.timedOut > 0) {
        setStatusMessage(
          `Print dialog opened while ${result.timedOut} screenshot(s) were still loading. Unloaded screenshots may not appear in print.`,
        );
      } else if (result.failed > 0) {
        setStatusMessage(
          `Print dialog opened. ${result.failed} linked screenshot(s) are unavailable and marked with an Evidence unavailable warning.`,
        );
      } else if (expectedImageCount > 0) {
        setStatusMessage(
          `All ${result.loaded} linked screenshot(s) loaded. Print dialog opened.`,
        );
      } else {
        setStatusMessage('Print dialog opened.');
      }
      if (onPrint) {
        onPrint();
      } else if (typeof window !== 'undefined' && typeof window.print === 'function') {
        window.print();
      }
    } finally {
      setPreparing(false);
    }
  };

  return (
    <div className="no-print">
      <div className="button-row">
        <button
          className="btn-primary"
          disabled={preparing}
          id="print-report-button"
          onClick={() => void handlePrint()}
          type="button"
        >
          {preparing ? 'Preparing report for print…' : 'Print report'}
        </button>
      </div>
      <div aria-live="polite" role="status">
        {statusMessage ? <p className="status-detail">{statusMessage}</p> : null}
      </div>
    </div>
  );
}
