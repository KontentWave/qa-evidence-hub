import createClient, { type Client, type ClientOptions } from 'openapi-fetch';
import type { components, paths } from './generated/openapi.js';

export type { components, paths };

export type LivenessResponse = components['schemas']['LivenessResponseDto'];
export type ReadinessOkResponse = components['schemas']['ReadinessOkResponseDto'];
export type ReadinessUnavailableResponse = components['schemas']['ReadinessUnavailableResponseDto'];
export type CsrfTokenResponse = components['schemas']['CsrfTokenResponseDto'];
export type LoginRequest = components['schemas']['LoginRequestDto'];
export type LoginResponse = components['schemas']['LoginResponseDto'];
export type OwnerSummary = components['schemas']['OwnerSummaryDto'];
export type SessionStatusResponse = components['schemas']['SessionStatusResponseDto'];
export type LogoutResponse = components['schemas']['LogoutResponseDto'];
export type CreateClientRequest = components['schemas']['CreateClientDto'];
export type ClientSummary = components['schemas']['ClientDto'];
export type ClientListResponse = components['schemas']['ClientListResponseDto'];
export type CreateProjectRequest = components['schemas']['CreateProjectDto'];
export type ProjectSummary = components['schemas']['ProjectDto'];
export type ProjectListResponse = components['schemas']['ProjectListResponseDto'];
export type CreateSessionRequest = components['schemas']['CreateSessionDto'];
export type ListProjectSessionsQuery = NonNullable<
  paths['/api/v1/projects/{projectId}/sessions']['get']['parameters']['query']
>;
export type TestSessionSummary = components['schemas']['SessionDto'];
export type TestSessionListResponse = components['schemas']['SessionListResponseDto'];
export type ListProjectEvidenceQuery = NonNullable<
  paths['/api/v1/projects/{projectId}/evidence']['get']['parameters']['query']
>;
export type EvidenceSummary = components['schemas']['EvidenceDto'];
export type EvidenceListResponse = components['schemas']['EvidenceListResponseDto'];
export type DiscardEvidenceResponse = components['schemas']['DiscardEvidenceResponseDto'];
export type EvidenceDeletionImpact = components['schemas']['EvidenceDeletionImpactDto'];
export type DeleteEvidenceRequest = components['schemas']['DeleteEvidenceDto'];
export type DeleteEvidenceResponse = components['schemas']['DeleteEvidenceResponseDto'];
export type CreateFindingRequest = components['schemas']['CreateFindingDto'];
export type AddFindingEvidenceLinksRequest = components['schemas']['AddFindingEvidenceLinksDto'];
export type ListProjectFindingsQuery = NonNullable<
  paths['/api/v1/projects/{projectId}/findings']['get']['parameters']['query']
>;
export type FindingSummary = components['schemas']['FindingSummaryDto'];
export type FindingDetail = components['schemas']['FindingDetailDto'];
export type FindingListResponse = components['schemas']['FindingListResponseDto'];
export type FindingEvidenceLink = components['schemas']['FindingEvidenceLinkDto'];
export type ProjectReport = components['schemas']['ProjectReportDto'];
export type ReportFinding = components['schemas']['ReportFindingDto'];
export type ReportLinkedEvidence = components['schemas']['ReportLinkedEvidenceDto'];

export interface CreateApiClientOptions {
  readonly baseUrl: string;
  readonly fetch?: ClientOptions['fetch'];
  readonly headers?: ClientOptions['headers'];
}

export type QaEvidenceHubApiClient = Client<paths>;

export function createApiClient(options: CreateApiClientOptions): QaEvidenceHubApiClient {
  return createClient<paths>({
    baseUrl: options.baseUrl.replace(/\/+$/, ''),
    fetch: options.fetch,
    headers: options.headers,
  });
}
