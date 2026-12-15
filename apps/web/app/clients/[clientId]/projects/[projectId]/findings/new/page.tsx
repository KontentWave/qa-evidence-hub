import { CreateFindingForm } from '../../../../../../../src/components/create-finding-form';
import { WorkspaceHeader } from '../../../../../../../src/components/workspace-header';
import {
  fetchClientDetailForOwner,
  fetchClientProjectDetailForOwner,
  fetchProjectEvidenceForOwner,
  fetchProjectSessionDetailForOwner,
  fetchProjectSessionsForOwner,
  getRawSessionCookie,
  requireAuthenticatedOwner,
  triggerNotFound,
  unwrapSsrDataOrRedirect,
} from '../../../../../../../src/lib/api';

export const dynamic = 'force-dynamic';

export interface NewFindingPageProps {
  readonly params: Promise<{ clientId: string; projectId: string }>;
  readonly searchParams?: Promise<{ sessionId?: string | string[] }>;
}

export default async function NewFindingPage({ params, searchParams }: NewFindingPageProps) {
  const owner = await requireAuthenticatedOwner();
  const { clientId, projectId } = await params;
  const rawSessionId = searchParams ? (await searchParams).sessionId : undefined;
  if (Array.isArray(rawSessionId)) {
    triggerNotFound();
  }
  const requestedSessionId =
    typeof rawSessionId === 'string' && rawSessionId.trim().length > 0 ? rawSessionId.trim() : undefined;
  const rawToken = await getRawSessionCookie();

  const [clientRes, projectRes, sessionsRes, evidenceRes, requestedSessionRes] = await Promise.all([
    fetchClientDetailForOwner(clientId, rawToken),
    fetchClientProjectDetailForOwner(clientId, projectId, rawToken),
    fetchProjectSessionsForOwner(projectId, rawToken),
    fetchProjectEvidenceForOwner(projectId, rawToken),
    requestedSessionId
      ? fetchProjectSessionDetailForOwner(projectId, requestedSessionId, rawToken)
      : Promise.resolve(null),
  ]);
  const client = unwrapSsrDataOrRedirect(clientRes);
  const project = unwrapSsrDataOrRedirect(projectRes);
  const sessionPage = unwrapSsrDataOrRedirect(sessionsRes);
  const evidencePage = unwrapSsrDataOrRedirect(evidenceRes);
  const requestedSession = requestedSessionRes ? unwrapSsrDataOrRedirect(requestedSessionRes) : null;

  if (!client || !project || !sessionPage || !evidencePage) {
    return (
      <main id="main-content" tabIndex={-1}>
        <WorkspaceHeader
          breadcrumbs={[
            { label: 'Overview', href: '/' },
            { label: 'Clients', href: '/clients' },
            { label: 'Finding form unavailable' },
          ]}
          heading="Finding form temporarily unavailable"
          owner={owner}
        />
        <div className="status-banner status-banner--not-ready" role="alert">
          <p className="status-heading">Unable to load the finding form</p>
          <p className="status-detail">The internal API service did not respond. Reload to try again.</p>
        </div>
      </main>
    );
  }

  const base = `/clients/${client.id}/projects/${project.id}`;
  const initialSessions =
    requestedSession && !sessionPage.items.some((s) => s.id === requestedSession.id)
      ? [requestedSession, ...sessionPage.items]
      : sessionPage.items;

  return (
    <main id="main-content" tabIndex={-1}>
      <WorkspaceHeader
        breadcrumbs={[
          { label: 'Overview', href: '/' },
          { label: 'Clients', href: '/clients' },
          { label: client.name, href: `/clients/${client.id}` },
          { label: project.name, href: base },
          { label: 'Findings', href: `${base}/findings` },
          { label: 'Record a finding' },
        ]}
        heading="Record a finding"
        owner={owner}
      />
      <section aria-labelledby="new-finding-heading" className="card">
        <h2 id="new-finding-heading">New Open finding in {project.name}</h2>
        {project.status !== 'Active' ? (
          <p className="empty-state">This project is archived and read-only. New findings cannot be recorded.</p>
        ) : sessionPage.items.length === 0 && !requestedSession ? (
          <p className="empty-state">
            Create a test session in <a href={base}>{project.name}</a> before recording a finding.
          </p>
        ) : (
          <CreateFindingForm
            clientId={client.id}
            defaultSessionId={requestedSession?.id}
            initialEvidence={evidencePage.items}
            initialEvidenceCursor={evidencePage.nextCursor}
            initialSessions={initialSessions}
            initialSessionsCursor={sessionPage.nextCursor}
            ownerTimezone={owner.timezone}
            projectId={project.id}
          />
        )}
      </section>
    </main>
  );
}
