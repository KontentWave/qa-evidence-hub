import { WorkspaceHeader } from '../../../../../../src/components/workspace-header';
import {
  fetchClientDetailForOwner,
  fetchClientProjectDetailForOwner,
  fetchProjectFindingsForOwner,
  getRawSessionCookie,
  requireAuthenticatedOwner,
  triggerNotFound,
  unwrapSsrDataOrRedirect,
} from '../../../../../../src/lib/api';
import { formatUtcInTimeZone } from '../../../../../../src/lib/timezone';

export const dynamic = 'force-dynamic';

export interface FindingListPageProps {
  readonly params: Promise<{ clientId: string; projectId: string }>;
  readonly searchParams?: Promise<{ cursor?: string | string[] }>;
}

export default async function FindingListPage({ params, searchParams }: FindingListPageProps) {
  const owner = await requireAuthenticatedOwner();
  const { clientId, projectId } = await params;
  const rawCursor = searchParams ? (await searchParams).cursor : undefined;
  if (Array.isArray(rawCursor) || (typeof rawCursor === 'string' && rawCursor.trim().length === 0)) {
    triggerNotFound();
  }
  const activeCursor = typeof rawCursor === 'string' ? rawCursor.trim() : undefined;
  const rawToken = await getRawSessionCookie();

  const [clientRes, projectRes, findingsRes] = await Promise.all([
    fetchClientDetailForOwner(clientId, rawToken),
    fetchClientProjectDetailForOwner(clientId, projectId, rawToken),
    fetchProjectFindingsForOwner(projectId, rawToken, activeCursor ? { cursor: activeCursor } : undefined),
  ]);
  const client = unwrapSsrDataOrRedirect(clientRes);
  const project = unwrapSsrDataOrRedirect(projectRes);
  const findingPage = unwrapSsrDataOrRedirect(findingsRes);

  if (!client || !project) {
    return (
      <main id="main-content" tabIndex={-1}>
        <WorkspaceHeader
          breadcrumbs={[
            { label: 'Overview', href: '/' },
            { label: 'Clients', href: '/clients' },
            { label: 'Findings unavailable' },
          ]}
          heading="Findings temporarily unavailable"
          owner={owner}
        />
        <div className="status-banner status-banner--not-ready" role="alert">
          <p className="status-heading">Unable to load findings</p>
          <p className="status-detail">The internal API service did not respond. Reload to try again.</p>
        </div>
      </main>
    );
  }

  const base = `/clients/${client.id}/projects/${project.id}`;

  return (
    <main id="main-content" tabIndex={-1}>
      <WorkspaceHeader
        breadcrumbs={[
          { label: 'Overview', href: '/' },
          { label: 'Clients', href: '/clients' },
          { label: client.name, href: `/clients/${client.id}` },
          { label: project.name, href: base },
          { label: 'Findings' },
        ]}
        heading={`Findings — ${project.name}`}
        owner={owner}
      />

      <section aria-labelledby="findings-list-heading" className="card">
        <div className="record-item__header">
          <h2 id="findings-list-heading">Project findings (newest first)</h2>
          <div className="button-row no-print">
            <a className="btn-secondary" href={`${base}/report`}>
              Printable report
            </a>
            {project.status === 'Active' ? (
              <a className="btn-primary" href={`${base}/findings/new`}>
                Record a finding
              </a>
            ) : null}
          </div>
        </div>
        {findingPage === null ? (
          <div className="status-banner status-banner--not-ready" role="alert">
            <p className="status-heading">Unable to load findings</p>
            <p className="status-detail">The internal API service did not respond. Reload to try again.</p>
          </div>
        ) : findingPage.items.length === 0 ? (
          <p className="empty-state">
            {activeCursor ? 'No older findings in this project.' : 'No findings recorded for this project yet.'}
          </p>
        ) : (
          <ul className="record-list">
            {findingPage.items.map((finding) => (
              <li className="record-item" key={finding.id}>
                <div className="record-item__header">
                  <a className="record-item__title" href={`${base}/findings/${finding.id}`}>
                    {finding.title}
                  </a>
                  <span className="status-pill status-pill--active">Status: {finding.status}</span>
                </div>
                <p className="record-item__meta">
                  Severity: {finding.severity} · Evidence links: {finding.evidenceCount} · Created{' '}
                  <time dateTime={finding.createdAt}>
                    {formatUtcInTimeZone(finding.createdAt, owner.timezone)}
                  </time>
                </p>
              </li>
            ))}
          </ul>
        )}
        {findingPage !== null && (activeCursor || findingPage.nextCursor) ? (
          <nav aria-label="Findings pagination" className="pagination-nav no-print">
            {activeCursor ? (
              <a className="pagination-link" href={`${base}/findings`}>
                Newest findings
              </a>
            ) : null}
            {findingPage.nextCursor ? (
              <a
                className="pagination-link"
                href={`${base}/findings?cursor=${encodeURIComponent(findingPage.nextCursor)}`}
              >
                Older findings
              </a>
            ) : null}
          </nav>
        ) : null}
      </section>
    </main>
  );
}
