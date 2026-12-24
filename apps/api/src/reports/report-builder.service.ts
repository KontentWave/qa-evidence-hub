import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthenticatedActor } from '../auth/auth.decorators';
import { assertAuthorizedDomainActor, assertValidUuidField } from '../common/validation.util';
import { API_ENV, type ApiEnv } from '../config/env.validation';
import { EVIDENCE_STORAGE_PORT, type EvidenceStoragePort } from '../evidence/evidence-storage.port';
import type { FindingSeverityValue } from '../findings/findings.dto';
import { PrismaService } from '../prisma/prisma.service';
import type {
  ProjectReportDto,
  ReportCountsBySeverityDto,
  ReportCountsByStatusDto,
  ReportEvidenceAvailability,
  ReportFindingDto,
  ReportFindingEvidenceLinkDto,
  ReportFindingStatus,
  ReportLinkedEvidenceDto,
  ReportSessionDto,
} from './reports.dto';

export const REPORT_SNAPSHOT_NOTE = 'Reflects saved project state at report generation time.';
export const REPORT_SCOPE_LABEL = 'Project-wide across all sessions and statuses';
export const REPORT_APPLICATION_NAME = 'QA Evidence Hub';

const REPORT_PROBE_CONCURRENCY = 16;
const REPORT_PROBE_BUDGET_MS = 2_500;
const REPORT_PROBE_ITEM_TIMEOUT_MS = 1_500;
const SAFE_SANITIZED_URL_REGEX = /^https?:\/\/[^/?#@\s]+\/[^\s?#]*$/i;

export interface ReportSnapshotTestHooks {
  readonly onAfterProjectRead?: (projectId: string) => Promise<void> | void;
  readonly probeBudgetMs?: number;
  readonly probeItemTimeoutMs?: number;
}

interface ProjectClientSnapshotRow {
  readonly snapshotAt: Date;
  readonly clientId: string;
  readonly clientName: string;
  readonly clientNotes: string | null;
  readonly projectId: string;
  readonly projectName: string;
  readonly projectStatus: 'Active' | 'Archived';
  readonly projectDescription: string | null;
  readonly projectTestingContext: string | null;
  readonly projectInstructions: string | null;
  readonly projectCreatedAt: Date;
  readonly projectUpdatedAt: Date;
}

interface SessionSnapshotRow {
  readonly id: string;
  readonly purpose: string;
  readonly environment: string | null;
  readonly device: string | null;
  readonly os: string | null;
  readonly browser: string | null;
  readonly buildVersion: string | null;
  readonly notes: string | null;
  readonly startedAt: Date;
  readonly createdAt: Date;
}

interface FindingSnapshotRow {
  readonly id: string;
  readonly projectId: string;
  readonly originSessionId: string;
  readonly originSessionPurpose: string;
  readonly originSessionStartedAt: Date;
  readonly title: string;
  readonly description: string;
  readonly severity: FindingSeverityValue;
  readonly status: ReportFindingStatus;
  readonly steps: string;
  readonly expectedResult: string;
  readonly actualResult: string;
  readonly originEnvironment: string | null;
  readonly originDevice: string | null;
  readonly originOs: string | null;
  readonly originBrowser: string | null;
  readonly originBuildVersion: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface LinkedEvidenceSnapshotRow {
  readonly linkId: string;
  readonly findingId: string;
  readonly linkedAt: Date;
  readonly evidenceId: string;
  readonly kind: 'Screenshot' | 'Image' | 'Text' | 'URL' | 'File';
  readonly state: 'Pending' | 'Ready' | 'Failed' | 'DeletionPending' | 'Deleted';
  readonly title: string | null;
  readonly description: string | null;
  readonly sanitizedUrl: string | null;
  readonly sessionId: string | null;
  readonly sessionPurpose: string | null;
  readonly submittedAt: Date;
  readonly capturedAt: Date | null;
  readonly deletedAt: Date | null;
  readonly mimeType: string | null;
  readonly pixelWidth: number | null;
  readonly pixelHeight: number | null;
  readonly providerFileId: string | null;
}

export function sanitizeReportUrl(raw: string | null): string | null {
  if (!raw || raw.length > 2048 || !SAFE_SANITIZED_URL_REGEX.test(raw)) {
    return null;
  }
  return raw;
}

function emptySeverityCounts(): ReportCountsBySeverityDto {
  return { Critical: 0, High: 0, Medium: 0, Low: 0 };
}

function emptyStatusCounts(): ReportCountsByStatusDto {
  return { Open: 0, 'Awaiting Retest': 0, 'Verified Fixed': 0, Rejected: 0 };
}

function resolveApplicationVersion(): string {
  const fromEnv = process.env.APP_VERSION?.trim() || process.env.npm_package_version?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : '0.1.0';
}

function mapEvidenceRowToReportDto(
  row: LinkedEvidenceSnapshotRow,
  providerAvailability: ReadonlyMap<string, boolean>,
): ReportLinkedEvidenceDto {
  if (row.state === 'Deleted') {
    return {
      id: row.evidenceId,
      kind: row.kind,
      state: 'Deleted',
      availability: 'deleted',
      warningMessage: 'Evidence deleted',
      caption: null,
      description: null,
      sanitizedUrl: null,
      sessionId: null,
      sessionPurpose: null,
      submittedAt: null,
      capturedAt: null,
      deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
      mimeType: null,
      pixelWidth: null,
      pixelHeight: null,
      contentPath: null,
    };
  }

  if (row.state === 'DeletionPending') {
    return {
      id: row.evidenceId,
      kind: row.kind,
      state: 'DeletionPending',
      availability: 'deletion_pending',
      warningMessage: 'Evidence deletion pending',
      caption: row.title,
      description: row.description,
      sanitizedUrl: sanitizeReportUrl(row.sanitizedUrl),
      sessionId: row.sessionId,
      sessionPurpose: row.sessionPurpose,
      submittedAt: row.submittedAt.toISOString(),
      capturedAt: row.capturedAt ? row.capturedAt.toISOString() : null,
      deletedAt: null,
      mimeType: row.mimeType,
      pixelWidth: row.pixelWidth,
      pixelHeight: row.pixelHeight,
      contentPath: null,
    };
  }

  let availability: ReportEvidenceAvailability = 'unavailable';
  let warningMessage: string | null = 'Evidence unavailable';
  let contentPath: string | null = null;

  if (row.state === 'Ready' && row.providerFileId) {
    const probed = providerAvailability.get(row.providerFileId);
    // Undefined only occurs when the bounded probe budget expired on a large remote catalog;
    // the browser component still handles live image-load failures honestly.
    if (probed !== false) {
      availability = 'ready';
      warningMessage = null;
      contentPath = `/api/v1/evidence/${row.evidenceId}/content`;
    }
  }

  return {
    id: row.evidenceId,
    kind: row.kind,
    state: row.state,
    availability,
    warningMessage,
    caption: row.title,
    description: row.description,
    sanitizedUrl: sanitizeReportUrl(row.sanitizedUrl),
    sessionId: row.sessionId,
    sessionPurpose: row.sessionPurpose,
    submittedAt: row.submittedAt.toISOString(),
    capturedAt: row.capturedAt ? row.capturedAt.toISOString() : null,
    deletedAt: null,
    mimeType: row.mimeType,
    pixelWidth: row.pixelWidth,
    pixelHeight: row.pixelHeight,
    contentPath,
  };
}

@Injectable()
export class ReportBuilderService {
  private snapshotTestHooks: ReportSnapshotTestHooks | null = null;

  constructor(
    @Inject(PrismaService) private readonly prismaService: PrismaService,
    @Inject(EVIDENCE_STORAGE_PORT) private readonly storage: EvidenceStoragePort,
    @Inject(API_ENV) private readonly env: ApiEnv,
  ) {}

  public setSnapshotTestHooksForTest(hooks: ReportSnapshotTestHooks | null): void {
    this.snapshotTestHooks = hooks;
  }

  public async buildProjectReport(
    actor: AuthenticatedActor | undefined,
    rawClientId: string,
    rawProjectId: string,
  ): Promise<ProjectReportDto> {
    assertAuthorizedDomainActor(actor);
    const clientId = assertValidUuidField('clientId', rawClientId).toLowerCase();
    const projectId = assertValidUuidField('projectId', rawProjectId).toLowerCase();

    // All report metadata comes from one consistent READ ONLY REPEATABLE READ PostgreSQL snapshot.
    // Storage availability checks run strictly outside the transaction.
    const snapshot = await this.prismaService.client.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;

        const projectRows = await tx.$queryRaw<ProjectClientSnapshotRow[]>`
          SELECT
            CURRENT_TIMESTAMP AS "snapshotAt",
            c."id" AS "clientId",
            c."name" AS "clientName",
            c."notes" AS "clientNotes",
            p."id" AS "projectId",
            p."name" AS "projectName",
            p."status"::text AS "projectStatus",
            p."description" AS "projectDescription",
            p."testing_context" AS "projectTestingContext",
            p."instructions" AS "projectInstructions",
            p."created_at" AS "projectCreatedAt",
            p."updated_at" AS "projectUpdatedAt"
          FROM "projects" p
          JOIN "clients" c ON c."id" = p."client_id"
          JOIN "owners" o ON o."id" = ${actor.ownerId}::uuid
          WHERE p."id" = ${projectId}::uuid
            AND p."client_id" = ${clientId}::uuid
        `;
        const projectRow = projectRows[0];
        if (!projectRow) {
          throw new NotFoundException();
        }

        if (this.snapshotTestHooks?.onAfterProjectRead) {
          await this.snapshotTestHooks.onAfterProjectRead(projectId);
        }

        const sessionRows = await tx.$queryRaw<SessionSnapshotRow[]>`
          SELECT
            "id",
            "purpose",
            "environment",
            "device",
            "os",
            "browser",
            "build_version" AS "buildVersion",
            "notes",
            "started_at" AS "startedAt",
            "created_at" AS "createdAt"
          FROM "test_sessions"
          WHERE "project_id" = ${projectId}::uuid
          ORDER BY "started_at" DESC, "id" DESC
        `;

        const findingRows = await tx.$queryRaw<FindingSnapshotRow[]>`
          SELECT
            f."id",
            f."project_id" AS "projectId",
            f."origin_session_id" AS "originSessionId",
            s."purpose" AS "originSessionPurpose",
            s."started_at" AS "originSessionStartedAt",
            f."title",
            f."description",
            f."severity"::text AS "severity",
            f."status"::text AS "status",
            f."steps",
            f."expected_result" AS "expectedResult",
            f."actual_result" AS "actualResult",
            f."origin_environment" AS "originEnvironment",
            f."origin_device" AS "originDevice",
            f."origin_os" AS "originOs",
            f."origin_browser" AS "originBrowser",
            f."origin_build_version" AS "originBuildVersion",
            f."created_at" AS "createdAt",
            f."updated_at" AS "updatedAt"
          FROM "findings" f
          JOIN "test_sessions" s ON s."id" = f."origin_session_id"
          WHERE f."project_id" = ${projectId}::uuid
            AND f."created_by" = ${actor.ownerId}::uuid
          ORDER BY f."created_at" DESC, f."id" DESC
        `;

        const linkRows = await tx.$queryRaw<LinkedEvidenceSnapshotRow[]>`
          SELECT
            el."id" AS "linkId",
            el."finding_id" AS "findingId",
            el."created_at" AS "linkedAt",
            e."id" AS "evidenceId",
            e."kind"::text AS "kind",
            e."state"::text AS "state",
            e."title",
            e."description",
            e."sanitized_url" AS "sanitizedUrl",
            e."session_id" AS "sessionId",
            es."purpose" AS "sessionPurpose",
            e."submitted_at" AS "submittedAt",
            e."captured_at" AS "capturedAt",
            e."deleted_at" AS "deletedAt",
            e."mime_type" AS "mimeType",
            e."pixel_width" AS "pixelWidth",
            e."pixel_height" AS "pixelHeight",
            e."provider_file_id" AS "providerFileId"
          FROM "evidence_links" el
          JOIN "findings" f
            ON f."id" = el."finding_id"
            AND f."project_id" = el."project_id"
          JOIN "evidence" e
            ON e."id" = el."evidence_id"
            AND e."project_id" = el."project_id"
          LEFT JOIN "test_sessions" es ON es."id" = e."session_id"
          WHERE el."project_id" = ${projectId}::uuid
            AND f."created_by" = ${actor.ownerId}::uuid
            AND e."created_by" = ${actor.ownerId}::uuid
          ORDER BY el."created_at" ASC, el."id" ASC
        `;

        return { projectRow, sessionRows, findingRows, linkRows };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const readyProviderKeys = new Set<string>();
    for (const link of snapshot.linkRows) {
      if (link.state === 'Ready' && link.providerFileId) {
        readyProviderKeys.add(link.providerFileId);
      }
    }

    const providerAvailability = await this.probeProviderAvailability([...readyProviderKeys]);

    const linksByFindingId = new Map<string, ReportFindingEvidenceLinkDto[]>();
    const distinctEvidenceIds = new Set<string>();
    for (const link of snapshot.linkRows) {
      distinctEvidenceIds.add(link.evidenceId);
      const list = linksByFindingId.get(link.findingId) ?? [];
      list.push({
        linkId: link.linkId,
        linkedAt: link.linkedAt.toISOString(),
        evidence: mapEvidenceRowToReportDto(link, providerAvailability),
      });
      linksByFindingId.set(link.findingId, list);
    }

    const countsBySeverity = emptySeverityCounts();
    const countsByStatus = emptyStatusCounts();
    const findings: ReportFindingDto[] = snapshot.findingRows.map((row) => {
      countsBySeverity[row.severity] += 1;
      countsByStatus[row.status] = (countsByStatus[row.status] ?? 0) + 1;
      return {
        id: row.id,
        projectId: row.projectId,
        originSessionId: row.originSessionId,
        originSessionPurpose: row.originSessionPurpose,
        originSessionStartedAt: row.originSessionStartedAt.toISOString(),
        title: row.title,
        description: row.description,
        severity: row.severity,
        status: row.status,
        steps: row.steps,
        expectedResult: row.expectedResult,
        actualResult: row.actualResult,
        originContext: {
          environment: row.originEnvironment,
          device: row.originDevice,
          os: row.originOs,
          browser: row.originBrowser,
          buildVersion: row.originBuildVersion,
        },
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        evidenceLinks: linksByFindingId.get(row.id) ?? [],
      };
    });

    const sessions: ReportSessionDto[] = snapshot.sessionRows.map((row) => ({
      id: row.id,
      purpose: row.purpose,
      environment: row.environment,
      device: row.device,
      os: row.os,
      browser: row.browser,
      buildVersion: row.buildVersion,
      notes: row.notes,
      startedAt: row.startedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    }));

    return {
      generatedAt: snapshot.projectRow.snapshotAt.toISOString(),
      ownerTimezone: actor.timezone,
      scope: {
        type: 'project',
        label: REPORT_SCOPE_LABEL,
        includesUnlinkedEvidence: false,
      },
      environment: {
        applicationName: REPORT_APPLICATION_NAME,
        applicationVersion: resolveApplicationVersion(),
        nodeEnv: this.env.nodeEnv,
      },
      snapshotNote: REPORT_SNAPSHOT_NOTE,
      client: {
        id: snapshot.projectRow.clientId,
        name: snapshot.projectRow.clientName,
        notes: snapshot.projectRow.clientNotes,
      },
      project: {
        id: snapshot.projectRow.projectId,
        clientId: snapshot.projectRow.clientId,
        name: snapshot.projectRow.projectName,
        status: snapshot.projectRow.projectStatus,
        description: snapshot.projectRow.projectDescription,
        testingContext: snapshot.projectRow.projectTestingContext,
        instructions: snapshot.projectRow.projectInstructions,
        createdAt: snapshot.projectRow.projectCreatedAt.toISOString(),
        updatedAt: snapshot.projectRow.projectUpdatedAt.toISOString(),
      },
      sessions,
      summary: {
        totalFindings: findings.length,
        totalSessions: sessions.length,
        linkedEvidenceLinkCount: snapshot.linkRows.length,
        distinctLinkedEvidenceCount: distinctEvidenceIds.size,
        countsBySeverity,
        countsByStatus,
      },
      findings,
    };
  }

  private async probeSingleProviderKey(
    key: string,
    timeoutMs: number,
  ): Promise<boolean> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Storage availability probe timed out.'));
      }, timeoutMs);
    });

    try {
      const located = await Promise.race([
        this.storage.locate(key, { signal: controller.signal }),
        timeoutPromise,
      ]);
      return located !== null;
    } catch {
      return false;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async probeProviderAvailability(
    providerKeys: readonly string[],
  ): Promise<Map<string, boolean>> {
    const results = new Map<string, boolean>();
    if (providerKeys.length === 0) {
      return results;
    }

    const totalBudgetMs = this.snapshotTestHooks?.probeBudgetMs ?? REPORT_PROBE_BUDGET_MS;
    const itemTimeoutMs = this.snapshotTestHooks?.probeItemTimeoutMs ?? REPORT_PROBE_ITEM_TIMEOUT_MS;
    const deadlineMs = Date.now() + totalBudgetMs;
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      while (nextIndex < providerKeys.length) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          break;
        }
        const key = providerKeys[nextIndex]!;
        nextIndex += 1;
        const perProbeTimeoutMs = Math.max(1, Math.min(itemTimeoutMs, remainingMs));
        const available = await this.probeSingleProviderKey(key, perProbeTimeoutMs);
        results.set(key, available);
      }
    };

    const workerCount = Math.min(REPORT_PROBE_CONCURRENCY, providerKeys.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
  }
}
