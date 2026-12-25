import { ReportEvidenceImage } from '../../../../../../src/components/report-evidence-image';
import { ReportPrintControls } from '../../../../../../src/components/report-print-controls';
import { WorkspaceHeader } from '../../../../../../src/components/workspace-header';
import {
  fetchProjectReportForOwner,
  requireAuthenticatedOwner,
  unwrapSsrDataOrRedirect,
  type ReportLinkedEvidence,
} from '../../../../../../src/lib/api';
import { formatUtcInTimeZone } from '../../../../../../src/lib/timezone';

export const dynamic = 'force-dynamic';

interface ProjectReportPageProps {
  readonly params: Promise<{
    readonly clientId: string;
    readonly projectId: string;
  }>;
}

const SEVERITY_ORDER = ['Critical', 'High', 'Medium', 'Low'] as const;
const STATUS_ORDER = ['Open', 'Awaiting Retest', 'Verified Fixed', 'Rejected'] as const;

function severityBadgeClass(severity: string): string {
  switch (severity) {
    case 'Critical':
      return 'status-pill status-pill--severity-critical';
    case 'High':
      return 'status-pill status-pill--severity-high';
    case 'Medium':
      return 'status-pill status-pill--severity-medium';
    default:
      return 'status-pill status-pill--severity-low';
  }
}

function isSafeHttpUrl(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function buildTimestampsLabel(
  evidence: ReportLinkedEvidence,
  linkedAt: string,
  ownerTimezone: string,
): string {
  const parts: string[] = [];
  if (evidence.capturedAt) {
    parts.push(`Captured ${formatUtcInTimeZone(evidence.capturedAt, ownerTimezone)}`);
  }
  if (evidence.submittedAt) {
    parts.push(`Submitted ${formatUtcInTimeZone(evidence.submittedAt, ownerTimezone)}`);
  }
  parts.push(`Linked ${formatUtcInTimeZone(linkedAt, ownerTimezone)}`);
  return parts.join(' · ');
}

export default async function ProjectReportPage({ params }: ProjectReportPageProps) {
  const owner = await requireAuthenticatedOwner();
  const { clientId, projectId } = await params;

  const report = unwrapSsrDataOrRedirect(
    await fetchProjectReportForOwner(clientId, projectId),
  );

  if (!report) {
    return (
      <main id="main-content" tabIndex={-1}>
        <section aria-labelledby="report-unavailable-heading" className="card">
          <WorkspaceHeader
            breadcrumbs={[
              { label: 'Overview', href: '/' },
              { label: 'Clients', href: '/clients' },
              { label: 'Project report' },
            ]}
            heading="Project report unavailable"
            owner={owner}
          />
          <div className="status-banner status-banner--degraded" role="alert">
            <p className="status-title" id="report-unavailable-heading">
              Unable to assemble the project report right now
            </p>
            <p className="status-detail">
              The backend report service did not return a valid snapshot. Return to the project page
              and try again.
            </p>
          </div>
        </section>
      </main>
    );
  }

  const projectHref = `/clients/${report.client.id}/projects/${report.project.id}`;
  const findingsHref = `${projectHref}/findings`;
  const ownerTimezone = report.ownerTimezone || owner.timezone;
  const generatedLabel = formatUtcInTimeZone(report.generatedAt, ownerTimezone);

  let expectedImageCount = 0;
  for (const finding of report.findings) {
    for (const link of finding.evidenceLinks) {
      if (link.evidence.availability === 'ready' && link.evidence.contentPath) {
        expectedImageCount += 1;
      }
    }
  }

  return (
    <main id="main-content" tabIndex={-1}>
      <article className="report-document" data-project-report="true">
        <section aria-labelledby="report-heading" className="report-header-card">
          <WorkspaceHeader
            breadcrumbs={[
              { label: 'Overview', href: '/' },
              { label: 'Clients', href: '/clients' },
              { label: report.client.name, href: `/clients/${report.client.id}` },
              { label: report.project.name, href: projectHref },
              { label: 'Printable report' },
            ]}
            heading={`Project report — ${report.project.name}`}
            owner={owner}
          />

          <div className="report-header-bar">
            <div>
              <h2 className="section-heading" id="report-heading">
                Report metadata &amp; scope
              </h2>
              <p className="record-item__meta">
                Client: <strong>{report.client.name}</strong> · Project status:{' '}
                <strong>{report.project.status}</strong>
              </p>
            </div>
            <div className="button-row no-print">
              <ReportPrintControls expectedImageCount={expectedImageCount} />
              <a className="btn-secondary" href={projectHref}>
                Back to project
              </a>
              <a className="btn-secondary" href={findingsHref}>
                View findings
              </a>
            </div>
          </div>

          <dl className="detail-grid">
            <div className="detail-row">
              <dt className="detail-label">Generated</dt>
              <dd className="detail-value">
                <time dateTime={report.generatedAt}>{generatedLabel}</time>
              </dd>
            </div>
            <div className="detail-row">
              <dt className="detail-label">Scope</dt>
              <dd className="detail-value">
                {report.scope.label} (unlinked uploads excluded)
              </dd>
            </div>
            <div className="detail-row">
              <dt className="detail-label">Build / environment</dt>
              <dd className="detail-value">
                {report.environment.applicationName} · Build:{' '}
                {report.environment.applicationVersion} ({report.environment.nodeEnv})
              </dd>
            </div>
            {report.client.notes ? (
              <div className="detail-row">
                <dt className="detail-label">Client notes</dt>
                <dd className="detail-value report-wrap">{report.client.notes}</dd>
              </div>
            ) : null}
            {report.project.description ? (
              <div className="detail-row">
                <dt className="detail-label">Project description</dt>
                <dd className="detail-value report-wrap">{report.project.description}</dd>
              </div>
            ) : null}
            {report.project.testingContext ? (
              <div className="detail-row">
                <dt className="detail-label">Testing context</dt>
                <dd className="detail-value report-wrap">{report.project.testingContext}</dd>
              </div>
            ) : null}
            {report.project.instructions ? (
              <div className="detail-row">
                <dt className="detail-label">Instructions</dt>
                <dd className="detail-value report-wrap">{report.project.instructions}</dd>
              </div>
            ) : null}
          </dl>

          <p className="report-snapshot-note">{report.snapshotNote}</p>
        </section>

        <section aria-labelledby="summary-heading" className="card report-summary-card">
          <h2 className="section-heading" id="summary-heading">
            Summary counts
          </h2>
          <p className="record-item__meta">
            Findings: <strong>{report.summary.totalFindings}</strong> · Sessions:{' '}
            <strong>{report.summary.totalSessions}</strong> · Distinct linked evidence:{' '}
            <strong>{report.summary.distinctLinkedEvidenceCount}</strong> · Total evidence links:{' '}
            <strong>{report.summary.linkedEvidenceLinkCount}</strong>
          </p>

          <div className="report-summary-grid">
            <div>
              <h3 className="subsection-heading">Findings by severity</h3>
              <table className="report-count-table">
                <thead>
                  <tr>
                    <th scope="col">Severity</th>
                    <th scope="col">Count</th>
                  </tr>
                </thead>
                <tbody>
                  {SEVERITY_ORDER.map((sev) => (
                    <tr key={sev}>
                      <td>{sev}</td>
                      <td>{report.summary.countsBySeverity[sev]}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div>
              <h3 className="subsection-heading">Findings by status</h3>
              <table className="report-count-table">
                <thead>
                  <tr>
                    <th scope="col">Status</th>
                    <th scope="col">Count</th>
                  </tr>
                </thead>
                <tbody>
                  {STATUS_ORDER.map((status) => (
                    <tr key={status}>
                      <td>{status}</td>
                      <td>{report.summary.countsByStatus[status]}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <section aria-labelledby="sessions-heading" className="card report-section">
          <h2 className="section-heading" id="sessions-heading">
            Test sessions ({report.sessions.length})
          </h2>
          {report.sessions.length === 0 ? (
            <p className="empty-state">No test sessions recorded for this project yet.</p>
          ) : (
            <ul className="record-list">
              {report.sessions.map((session) => (
                <li className="record-item" key={session.id}>
                  <div className="record-item__header">
                    <span className="record-item__title report-wrap">{session.purpose}</span>
                    <span className="record-item__meta">
                      Started{' '}
                      <time dateTime={session.startedAt}>
                        {formatUtcInTimeZone(session.startedAt, ownerTimezone)}
                      </time>
                    </span>
                  </div>
                  <p className="record-item__meta report-wrap">
                    {[
                      session.environment ? `Environment: ${session.environment}` : null,
                      session.device ? `Device: ${session.device}` : null,
                      session.os ? `OS: ${session.os}` : null,
                      session.browser ? `Browser: ${session.browser}` : null,
                      session.buildVersion ? `Build: ${session.buildVersion}` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ') || 'No session environment details recorded.'}
                  </p>
                  {session.notes ? <p className="report-wrap">{session.notes}</p> : null}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-labelledby="findings-heading" className="card report-section">
          <h2 className="section-heading" id="findings-heading">
            Findings ({report.findings.length})
          </h2>
          {report.findings.length === 0 ? (
            <p className="empty-state">No findings recorded for this project yet.</p>
          ) : (
            report.findings.map((finding, index) => (
              <section
                aria-labelledby={`finding-title-${finding.id}`}
                className="report-finding"
                data-report-finding-id={finding.id}
                key={finding.id}
              >
                <div className="report-finding__header">
                  <h3 className="report-finding__title" id={`finding-title-${finding.id}`}>
                    {index + 1}. {finding.title}
                  </h3>
                  <div className="report-finding__badges">
                    <span className={severityBadgeClass(finding.severity)}>{finding.severity}</span>
                    <span className="status-pill status-pill--active">{finding.status}</span>
                  </div>
                </div>

                <p className="record-item__meta report-wrap">
                  Recorded{' '}
                  <time dateTime={finding.createdAt}>
                    {formatUtcInTimeZone(finding.createdAt, ownerTimezone)}
                  </time>
                  {' · '}Origin session: <strong>{finding.originSessionPurpose}</strong> (started{' '}
                  <time dateTime={finding.originSessionStartedAt}>
                    {formatUtcInTimeZone(finding.originSessionStartedAt, ownerTimezone)}
                  </time>
                  )
                </p>

                <p className="record-item__meta report-wrap">
                  Copied origin context:{' '}
                  {[
                    finding.originContext.environment
                      ? `Environment: ${finding.originContext.environment}`
                      : null,
                    finding.originContext.device
                      ? `Device: ${finding.originContext.device}`
                      : null,
                    finding.originContext.os ? `OS: ${finding.originContext.os}` : null,
                    finding.originContext.browser
                      ? `Browser: ${finding.originContext.browser}`
                      : null,
                    finding.originContext.buildVersion
                      ? `Build: ${finding.originContext.buildVersion}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ') || 'None recorded'}
                </p>

                <dl className="detail-grid">
                  <div className="detail-row">
                    <dt className="detail-label">Description</dt>
                    <dd className="detail-value report-wrap">{finding.description}</dd>
                  </div>
                  <div className="detail-row">
                    <dt className="detail-label">Steps to reproduce</dt>
                    <dd className="detail-value report-wrap">{finding.steps}</dd>
                  </div>
                  <div className="detail-row">
                    <dt className="detail-label">Expected result</dt>
                    <dd className="detail-value report-wrap">{finding.expectedResult}</dd>
                  </div>
                  <div className="detail-row">
                    <dt className="detail-label">Actual result</dt>
                    <dd className="detail-value report-wrap">{finding.actualResult}</dd>
                  </div>
                </dl>

                <h4 className="subsection-heading">
                  Linked evidence ({finding.evidenceLinks.length})
                </h4>

                {finding.evidenceLinks.length === 0 ? (
                  <p className="empty-state">No evidence linked to this finding.</p>
                ) : (
                  <ul className="report-evidence-list">
                    {finding.evidenceLinks.map((link) => {
                      const ev = link.evidence;
                      const safeUrl = isSafeHttpUrl(ev.sanitizedUrl);
                      const sourceSessionLabel = ev.sessionPurpose ?? 'Project-wide (no session)';
                      const timestampsLabel = buildTimestampsLabel(
                        ev,
                        link.linkedAt,
                        ownerTimezone,
                      );

                      if (ev.availability === 'ready' && ev.contentPath) {
                        const altText = ev.caption
                          ? `Screenshot for ${finding.title}: ${ev.caption}`
                          : `Screenshot evidence ${ev.id} for ${finding.title}`;
                        return (
                          <li className="report-evidence-item" key={link.linkId}>
                            <ReportEvidenceImage
                              alt={altText}
                              caption={ev.caption}
                              description={ev.description}
                              evidenceId={ev.id}
                              sanitizedUrl={safeUrl}
                              sourceSessionLabel={sourceSessionLabel}
                              src={ev.contentPath}
                              timestampsLabel={timestampsLabel}
                            />
                          </li>
                        );
                      }

                      if (ev.availability === 'unavailable') {
                        return (
                          <li className="report-evidence-item" key={link.linkId}>
                            <div
                              className="report-warning report-warning--unavailable"
                              data-evidence-id={ev.id}
                              data-evidence-warning="unavailable"
                            >
                              <p className="report-warning__heading">Evidence unavailable</p>
                              <p className="report-warning__detail">
                                The linked screenshot file is currently inaccessible in private
                                storage and was not placed in this report.
                              </p>
                              {ev.caption ? (
                                <p className="report-warning__detail report-wrap">
                                  Caption: {ev.caption}
                                </p>
                              ) : null}
                              {ev.description ? (
                                <p className="report-warning__detail report-wrap">
                                  Description: {ev.description}
                                </p>
                              ) : null}
                              <p className="report-warning__detail report-wrap">
                                Source session: {sourceSessionLabel} · {timestampsLabel}
                              </p>
                              {safeUrl ? (
                                <p className="report-warning__detail report-wrap">
                                  Tested URL context: {safeUrl}
                                </p>
                              ) : null}
                            </div>
                          </li>
                        );
                      }

                      if (ev.availability === 'deletion_pending') {
                        return (
                          <li className="report-evidence-item" key={link.linkId}>
                            <div
                              className="report-warning report-warning--pending"
                              data-evidence-id={ev.id}
                              data-evidence-warning="deletion_pending"
                            >
                              <p className="report-warning__heading">Evidence deletion pending</p>
                              <p className="report-warning__detail">
                                Deletion of this screenshot has started and storage cleanup is not
                                yet complete. Downloads are blocked while the finding remains
                                preserved.
                              </p>
                              {ev.caption ? (
                                <p className="report-warning__detail report-wrap">
                                  Caption: {ev.caption}
                                </p>
                              ) : null}
                              <p className="report-warning__detail report-wrap">
                                Source session: {sourceSessionLabel} · {timestampsLabel}
                              </p>
                            </div>
                          </li>
                        );
                      }

                      return (
                        <li className="report-evidence-item" key={link.linkId}>
                          <div
                            className="report-warning report-warning--deleted"
                            data-evidence-id={ev.id}
                            data-evidence-warning="deleted"
                          >
                            <p className="report-warning__heading">Deleted evidence</p>
                            <p className="report-warning__detail">
                              This linked evidence was permanently deleted
                              {ev.deletedAt ? (
                                <>
                                  {' '}
                                  on{' '}
                                  <time dateTime={ev.deletedAt}>
                                    {formatUtcInTimeZone(ev.deletedAt, ownerTimezone)}
                                  </time>
                                </>
                              ) : null}
                              . The finding and its status remain preserved.
                            </p>
                            <p className="report-warning__detail">
                              Tombstone ID: {ev.id} · Linked{' '}
                              <time dateTime={link.linkedAt}>
                                {formatUtcInTimeZone(link.linkedAt, ownerTimezone)}
                              </time>
                            </p>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            ))
          )}
        </section>
      </article>
    </main>
  );
}
