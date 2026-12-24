import {
  IncompleteDeletionControls,
  ReadyEvidenceDeleteAction,
} from '../../../../../../../src/components/delete-evidence-dialog';
import { LinkFindingEvidenceForm } from '../../../../../../../src/components/link-finding-evidence-form';
import { WorkspaceHeader } from '../../../../../../../src/components/workspace-header';
import {
  fetchClientDetailForOwner,
  fetchClientProjectDetailForOwner,
  fetchProjectEvidenceForOwner,
  fetchProjectFindingDetailForOwner,
  fetchProjectSessionsForOwner,
  getRawSessionCookie,
  requireAuthenticatedOwner,
  unwrapSsrDataOrRedirect,
} from '../../../../../../../src/lib/api';
import { formatUtcInTimeZone } from '../../../../../../../src/lib/timezone';

export const dynamic = 'force-dynamic';

export interface FindingDetailPageProps {
  readonly params: Promise<{ clientId: string; projectId: string; findingId: string }>;
}

function evidenceStateLabel(state: string): string {
  if (state === 'Deleted') return 'Deleted — the screenshot was removed and only a tombstone remains';
  if (state === 'DeletionPending') return 'Deletion pending — the screenshot is no longer available';
  return `Status: ${state}`;
}

export default async function FindingDetailPage({ params }: FindingDetailPageProps) {
  const owner = await requireAuthenticatedOwner();
  const { clientId, projectId, findingId } = await params;
  const rawToken = await getRawSessionCookie();

  const [clientRes, projectRes, findingRes, sessionsRes, evidenceRes] = await Promise.all([
    fetchClientDetailForOwner(clientId, rawToken),
    fetchClientProjectDetailForOwner(clientId, projectId, rawToken),
    fetchProjectFindingDetailForOwner(projectId, findingId, rawToken),
    fetchProjectSessionsForOwner(projectId, rawToken),
    fetchProjectEvidenceForOwner(projectId, rawToken),
  ]);
  const client = unwrapSsrDataOrRedirect(clientRes);
  const project = unwrapSsrDataOrRedirect(projectRes);
  const finding = unwrapSsrDataOrRedirect(findingRes);
  const sessionPage = unwrapSsrDataOrRedirect(sessionsRes);
  const evidencePage = unwrapSsrDataOrRedirect(evidenceRes);

  if (!client || !project || !finding) {
    return (
      <main id="main-content" tabIndex={-1}>
        <WorkspaceHeader
          breadcrumbs={[
            { label: 'Overview', href: '/' },
            { label: 'Clients', href: '/clients' },
            { label: 'Finding unavailable' },
          ]}
          heading="Finding temporarily unavailable"
          owner={owner}
        />
        <div className="status-banner status-banner--not-ready" role="alert">
          <p className="status-heading">Unable to load finding details</p>
          <p className="status-detail">The internal API service did not respond. Reload to try again.</p>
        </div>
      </main>
    );
  }

  const base = `/clients/${client.id}/projects/${project.id}`;
  const originSessionHref = `${base}/sessions/${finding.originSession.id}`;
  const notRecorded = 'Not recorded in the origin session';
  const sessionLabelsById = Object.fromEntries((sessionPage?.items ?? []).map((s) => [s.id, s.purpose]));
  sessionLabelsById[finding.originSession.id] = finding.originSession.purpose;

  return (
    <main id="main-content" tabIndex={-1}>
      <WorkspaceHeader
        breadcrumbs={[
          { label: 'Overview', href: '/' },
          { label: 'Clients', href: '/clients' },
          { label: client.name, href: `/clients/${client.id}` },
          { label: project.name, href: base },
          { label: 'Findings', href: `${base}/findings` },
          { label: finding.title },
        ]}
        heading={finding.title}
        owner={owner}
      />

      <section aria-labelledby="finding-details-heading" className="card">
        <div className="record-item__header">
          <h2 id="finding-details-heading">Finding details</h2>
          <div className="button-row">
            <span className="status-pill status-pill--active">Status: {finding.status}</span>
            <a className="btn-secondary no-print" href={`${base}/report`}>
              Printable report
            </a>
          </div>
        </div>
        <dl className="detail-grid">
          <div className="detail-entry">
            <dt className="detail-term">Severity</dt>
            <dd className="detail-value">{finding.severity}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Created ({owner.timezone})</dt>
            <dd className="detail-value">
              <time dateTime={finding.createdAt}>{formatUtcInTimeZone(finding.createdAt, owner.timezone)}</time>
            </dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Description</dt>
            <dd className="detail-value plain-text-block">{finding.description}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Steps to reproduce</dt>
            <dd className="detail-value plain-text-block">{finding.steps}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Expected result</dt>
            <dd className="detail-value plain-text-block">{finding.expectedResult}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Actual result</dt>
            <dd className="detail-value plain-text-block">{finding.actualResult}</dd>
          </div>
        </dl>
      </section>

      <section aria-labelledby="finding-origin-heading" className="card">
        <h2 id="finding-origin-heading">Origin session and saved context</h2>
        <p className="form-hint">
          Context copied from the origin session when the finding was created. Later session edits do not change it.
        </p>
        <dl className="detail-grid">
          <div className="detail-entry">
            <dt className="detail-term">Origin session</dt>
            <dd className="detail-value">
              <a href={originSessionHref}>{finding.originSession.purpose}</a> (started{' '}
              <time dateTime={finding.originSession.startedAt}>
                {formatUtcInTimeZone(finding.originSession.startedAt, owner.timezone)}
              </time>
              )
            </dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Environment</dt>
            <dd className="detail-value">{finding.originContext.environment ?? notRecorded}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Device</dt>
            <dd className="detail-value">{finding.originContext.device ?? notRecorded}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Operating system</dt>
            <dd className="detail-value">{finding.originContext.os ?? notRecorded}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Browser</dt>
            <dd className="detail-value">{finding.originContext.browser ?? notRecorded}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Build or version</dt>
            <dd className="detail-value">{finding.originContext.buildVersion ?? notRecorded}</dd>
          </div>
        </dl>
      </section>

      <section aria-labelledby="finding-evidence-heading" className="card">
        <h2 id="finding-evidence-heading">Linked evidence ({finding.evidenceLinks.length})</h2>
        <ul className="record-list">
          {finding.evidenceLinks.map((link) => {
            const evidence = link.evidence;
            const caption = evidence.title ?? 'Deleted evidence';
            return (
              <li className="record-item" key={link.id}>
                <div className="record-item__header">
                  <span className="record-item__title">{caption}</span>
                  <span
                    className={`status-pill ${evidence.state === 'Ready' ? 'status-pill--active' : 'status-pill--failed'}`}
                  >
                    {evidenceStateLabel(evidence.state)}
                  </span>
                </div>
                {evidence.state === 'Deleted' ? (
                  <p className="record-item__meta">
                    Tombstone ID: {evidence.id}
                    {evidence.deletedAt ? (
                      <>
                        {' · '}Deleted{' '}
                        <time dateTime={evidence.deletedAt}>
                          {formatUtcInTimeZone(evidence.deletedAt, owner.timezone)}
                        </time>
                      </>
                    ) : null}
                    {' · '}Linked{' '}
                    <time dateTime={link.linkedAt}>
                      {formatUtcInTimeZone(link.linkedAt, owner.timezone)}
                    </time>
                  </p>
                ) : (
                  <p className="record-item__meta">
                    Source:{' '}
                    {evidence.sessionId ? (
                      <a href={`${base}/sessions/${evidence.sessionId}`}>
                        {evidence.sessionPurpose ?? 'Test session'}
                      </a>
                    ) : (
                      'Project-wide (no session)'
                    )}{' '}
                    · Submitted{' '}
                    <time dateTime={evidence.submittedAt}>
                      {formatUtcInTimeZone(evidence.submittedAt, owner.timezone)}
                    </time>{' '}
                    · Linked{' '}
                    <time dateTime={link.linkedAt}>
                      {formatUtcInTimeZone(link.linkedAt, owner.timezone)}
                    </time>
                  </p>
                )}
                {evidence.contentPath ? (
                  <figure className="evidence-figure">
                    <img
                      alt={caption}
                      className="evidence-preview-img"
                      decoding="async"
                      loading="lazy"
                      src={evidence.contentPath}
                    />
                    <figcaption className="evidence-caption">
                      {caption}
                      {evidence.pixelWidth && evidence.pixelHeight
                        ? ` · ${evidence.pixelWidth}×${evidence.pixelHeight} px`
                        : ''}
                      {' · '}
                      <a className="no-print" href={evidence.contentPath}>
                        Open original screenshot
                      </a>
                    </figcaption>
                  </figure>
                ) : null}
                {evidence.state === 'Ready' ? (
                  <div className="button-row no-print">
                    <ReadyEvidenceDeleteAction
                      evidenceId={evidence.id}
                      evidenceLabel={caption}
                      projectId={project.id}
                      returnPath={`${base}/findings/${finding.id}`}
                    />
                  </div>
                ) : evidence.state === 'DeletionPending' ? (
                  <IncompleteDeletionControls
                    evidenceId={evidence.id}
                    projectId={project.id}
                    returnPath={`${base}/findings/${finding.id}`}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>

      {project.status === 'Active' ? (
        <section aria-labelledby="finding-link-heading" className="card no-print">
          <h2 id="finding-link-heading">Add existing evidence</h2>
          {evidencePage === null ? (
            <div className="status-banner status-banner--not-ready" role="alert">
              <p className="status-heading">Unable to load project evidence</p>
              <p className="status-detail">The internal API service did not respond. Reload to try again.</p>
            </div>
          ) : (
            <LinkFindingEvidenceForm
              findingId={finding.id}
              initialEvidence={evidencePage.items}
              initialEvidenceCursor={evidencePage.nextCursor}
              linkedEvidenceIds={finding.evidenceLinks.map((link) => link.evidence.id)}
              ownerTimezone={owner.timezone}
              projectId={project.id}
              returnPath={`${base}/findings/${finding.id}`}
              sessionLabelsById={sessionLabelsById}
            />
          )}
        </section>
      ) : null}

      <section aria-labelledby="finding-history-heading" className="card">
        <h2 id="finding-history-heading">History</h2>
        <ol className="record-list">
          {finding.events.map((event) => (
            <li className="record-item" key={event.id}>
              <p className="record-item__meta">
                {event.eventType === 'Created' ? 'Created as Open' : event.eventType} by{' '}
                {event.actorId === owner.id ? owner.loginIdentifier : 'the provisioned owner'} at{' '}
                <time dateTime={event.occurredAt}>{formatUtcInTimeZone(event.occurredAt, owner.timezone)}</time>
              </p>
            </li>
          ))}
        </ol>
      </section>
    </main>
  );
}
