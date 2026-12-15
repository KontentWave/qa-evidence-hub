import { CaptureEvidenceForm } from '../../../../../../../src/components/capture-evidence-form';
import { EvidenceList } from '../../../../../../../src/components/evidence-list';
import { WorkspaceHeader } from '../../../../../../../src/components/workspace-header';
import {
  fetchClientDetailForOwner,
  fetchClientProjectDetailForOwner,
  fetchProjectEvidenceForOwner,
  fetchProjectSessionDetailForOwner,
  getRawSessionCookie,
  requireAuthenticatedOwner,
  triggerNotFound,
  unwrapSsrDataOrRedirect,
} from '../../../../../../../src/lib/api';
import { formatUtcInTimeZone } from '../../../../../../../src/lib/timezone';

export const dynamic = 'force-dynamic';

export interface SessionDetailPageProps {
  readonly params: Promise<{
    clientId: string;
    projectId: string;
    sessionId: string;
  }>;
  readonly searchParams?: Promise<{ evidenceCursor?: string | string[] }>;
}

export default async function SessionDetailPage({ params, searchParams }: SessionDetailPageProps) {
  const owner = await requireAuthenticatedOwner();
  const { clientId, projectId, sessionId } = await params;
  const rawEvidenceCursor = searchParams ? (await searchParams).evidenceCursor : undefined;
  if (
    Array.isArray(rawEvidenceCursor) ||
    (typeof rawEvidenceCursor === 'string' && rawEvidenceCursor.trim().length === 0)
  ) {
    triggerNotFound();
  }
  const activeEvidenceCursor =
    typeof rawEvidenceCursor === 'string' ? rawEvidenceCursor.trim() : undefined;
  const rawToken = await getRawSessionCookie();

  const [clientRes, projectRes, sessionRes, evidenceRes] = await Promise.all([
    fetchClientDetailForOwner(clientId, rawToken),
    fetchClientProjectDetailForOwner(clientId, projectId, rawToken),
    fetchProjectSessionDetailForOwner(projectId, sessionId, rawToken),
    fetchProjectEvidenceForOwner(
      projectId,
      rawToken,
      activeEvidenceCursor ? { sessionId, cursor: activeEvidenceCursor } : { sessionId },
    ),
  ]);

  const client = unwrapSsrDataOrRedirect(clientRes);
  const project = unwrapSsrDataOrRedirect(projectRes);
  const session = unwrapSsrDataOrRedirect(sessionRes);
  const evidencePage = unwrapSsrDataOrRedirect(evidenceRes);

  if (!client || !project || !session) {
    return (
      <main id="main-content" tabIndex={-1}>
        <WorkspaceHeader
          breadcrumbs={[
            { label: 'Overview', href: '/' },
            { label: 'Clients', href: '/clients' },
            { label: 'Session unavailable' },
          ]}
          heading="Test session temporarily unavailable"
          owner={owner}
        />
        <div className="status-banner status-banner--not-ready" role="alert">
          <p className="status-heading">Unable to load test session details</p>
          <p className="status-detail">
            The internal API service did not respond. Reload to try again.
          </p>
        </div>
      </main>
    );
  }

  return (
    <main id="main-content" tabIndex={-1}>
      <WorkspaceHeader
        breadcrumbs={[
          { label: 'Overview', href: '/' },
          { label: 'Clients', href: '/clients' },
          { label: client.name, href: `/clients/${client.id}` },
          { label: project.name, href: `/clients/${client.id}/projects/${project.id}` },
          { label: session.purpose },
        ]}
        heading={session.purpose}
        owner={owner}
      />

      <section aria-labelledby="session-details-heading" className="card">
        <h2 id="session-details-heading">Test session details</h2>
        <dl className="detail-grid">
          <div className="detail-entry">
            <dt className="detail-term">Purpose</dt>
            <dd className="detail-value">{session.purpose}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Project</dt>
            <dd className="detail-value">
              <a href={`/clients/${client.id}/projects/${project.id}`}>{project.name}</a>
            </dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Client</dt>
            <dd className="detail-value">
              <a href={`/clients/${client.id}`}>{client.name}</a>
            </dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Start time ({owner.timezone})</dt>
            <dd className="detail-value">
              <time dateTime={session.startedAt}>
                {formatUtcInTimeZone(session.startedAt, owner.timezone)}
              </time>
            </dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">End time ({owner.timezone})</dt>
            <dd className="detail-value">
              {session.endedAt ? (
                <time dateTime={session.endedAt}>
                  {formatUtcInTimeZone(session.endedAt, owner.timezone)}
                </time>
              ) : (
                'Not recorded'
              )}
            </dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Environment</dt>
            <dd className="detail-value">{session.environment ?? 'Not specified'}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Device</dt>
            <dd className="detail-value">{session.device ?? 'Not specified'}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Operating system</dt>
            <dd className="detail-value">{session.os ?? 'Not specified'}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Browser</dt>
            <dd className="detail-value">{session.browser ?? 'Not specified'}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Build or version</dt>
            <dd className="detail-value">{session.buildVersion ?? 'Not specified'}</dd>
          </div>
          <div className="detail-entry">
            <dt className="detail-term">Notes</dt>
            <dd className="detail-value plain-text-block">
              {session.notes ?? 'No session notes recorded.'}
            </dd>
          </div>
        </dl>
      </section>

      <section aria-labelledby="session-findings-heading" className="card no-print">
        <h2 id="session-findings-heading">Findings from this session</h2>
        <div className="button-row">
          {project.status === 'Active' ? (
            <a
              className="btn-primary"
              href={`/clients/${client.id}/projects/${project.id}/findings/new?sessionId=${session.id}`}
            >
              Record a finding from this session
            </a>
          ) : null}
          <a className="btn-secondary" href={`/clients/${client.id}/projects/${project.id}/findings`}>
            View project findings
          </a>
        </div>
      </section>

      <section aria-labelledby="session-capture-evidence-heading" className="card no-print">
        <h2 id="session-capture-evidence-heading">Capture screenshot in this session</h2>
        {project.status === 'Active' ? (
          <CaptureEvidenceForm
            clientId={client.id}
            defaultSessionId={session.id}
            ownerTimezone={owner.timezone}
            projectId={project.id}
            projectName={project.name}
            returnPath={`/clients/${client.id}/projects/${project.id}/sessions/${session.id}`}
            sessions={[{ id: session.id, purpose: session.purpose }]}
          />
        ) : (
          <p className="empty-state">
            Parent project is archived and read-only. Existing Ready evidence remains viewable below.
          </p>
        )}
      </section>

      <section aria-labelledby="session-evidence-list-heading" className="card">
        <h2 id="session-evidence-list-heading">Session screenshot evidence</h2>
        {evidencePage === null ? (
          <div className="status-banner status-banner--not-ready" role="alert">
            <p className="status-heading">Unable to load session evidence</p>
            <p className="status-detail">
              The internal API service did not respond. Reload to try again.
            </p>
          </div>
        ) : (
          <EvidenceList
            items={evidencePage.items}
            ownerTimezone={owner.timezone}
            returnPath={`/clients/${client.id}/projects/${project.id}/sessions/${session.id}`}
            sessionLabelsById={{ [session.id]: session.purpose }}
          />
        )}
        {evidencePage !== null && (activeEvidenceCursor || evidencePage.nextCursor) ? (
          <nav aria-label="Session evidence pagination" className="pagination-nav no-print">
            {activeEvidenceCursor ? (
              <a
                className="pagination-link"
                href={`/clients/${client.id}/projects/${project.id}/sessions/${session.id}`}
              >
                Newest evidence
              </a>
            ) : null}
            {evidencePage.nextCursor ? (
              <a
                className="pagination-link"
                href={`/clients/${client.id}/projects/${project.id}/sessions/${session.id}?evidenceCursor=${encodeURIComponent(
                  evidencePage.nextCursor,
                )}`}
              >
                Older evidence
              </a>
            ) : null}
          </nav>
        ) : null}
      </section>
    </main>
  );
}
