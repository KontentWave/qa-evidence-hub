import crypto from 'node:crypto';
import {
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, ProjectStatus } from '@prisma/client';
import type { AuthenticatedActor } from '../auth/auth.decorators';
import {
  FindingSubmissionConflictException,
  RequestValidationException,
} from '../common/http-exception.filter';
import {
  assertAuthorizedDomainActor,
  assertValidUuidField,
  LONG_TEXT_MAX_LENGTH,
  normalizeRequiredTextField,
  parseStrictIsoInstant,
  SHORT_TEXT_MAX_LENGTH,
} from '../common/validation.util';
import { PrismaService } from '../prisma/prisma.service';
import {
  FINDING_EVIDENCE_SELECTION_MAX,
  FINDING_LIST_DEFAULT_LIMIT,
  FINDING_LIST_MAX_LIMIT,
  FINDING_SEVERITIES,
  type FindingDetailDto,
  type FindingListResponseDto,
  type FindingSeverityValue,
  type FindingSummaryDto,
} from './findings.dto';

export interface CreateFindingInput {
  readonly submissionId?: string;
  readonly originSessionId?: string;
  readonly title: string;
  readonly description: string;
  readonly severity: string;
  readonly steps: string;
  readonly expectedResult: string;
  readonly actualResult: string;
  readonly evidenceIds: readonly string[];
}

export interface NormalizedFindingCreationInput {
  readonly projectId: string;
  readonly originSessionId: string;
  readonly title: string;
  readonly description: string;
  readonly severity: FindingSeverityValue;
  readonly steps: string;
  readonly expectedResult: string;
  readonly actualResult: string;
  readonly sortedEvidenceIds: readonly string[];
}

export interface AddEvidenceLinksInput {
  readonly evidenceIds: readonly string[];
}

export interface ListFindingsOptions {
  readonly cursor?: string;
  readonly limit?: number;
}

type TransactionClient = Prisma.TransactionClient;


interface FindingListRow {
  readonly id: string;
  readonly projectId: string;
  readonly originSessionId: string;
  readonly title: string;
  readonly severity: FindingSeverityValue;
  readonly status: 'Open';
  readonly evidenceCount: number;
  readonly createdBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly createdAtCursor: string;
}

const CURSOR_BASE64URL_REGEX = /^[A-Za-z0-9_-]{1,256}$/;
const CANONICAL_UTC_MICROS_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fieldError(field: string, rule: string): RequestValidationException {
  return new RequestValidationException([
    { field, issues: [`Property "${field}" failed "${rule}" validation.`] },
  ]);
}

export function encodeFindingCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id.toLowerCase()}`, 'utf8').toString('base64url');
}

function decodeFindingCursor(raw: string): { createdAt: string; id: string } {
  const trimmed = raw.trim();
  if (!CURSOR_BASE64URL_REGEX.test(trimmed)) {
    throw fieldError('cursor', 'isFindingCursor');
  }
  const decoded = Buffer.from(trimmed, 'base64url').toString('utf8');
  const parts = decoded.split('|');
  if (
    Buffer.from(decoded, 'utf8').toString('base64url') !== trimmed ||
    parts.length !== 2 ||
    !CANONICAL_UTC_MICROS_REGEX.test(parts[0]!) ||
    parseStrictIsoInstant(parts[0]) === null ||
    !UUID_REGEX.test(parts[1]!)
  ) {
    throw fieldError('cursor', 'isFindingCursor');
  }
  return { createdAt: parts[0]!, id: parts[1]!.toLowerCase() };
}

export function normalizeEvidenceSelection(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length < 1) {
    throw fieldError('evidenceIds', 'arrayMinSize');
  }
  if (raw.length > FINDING_EVIDENCE_SELECTION_MAX) {
    throw fieldError('evidenceIds', 'arrayMaxSize');
  }
  const normalized = raw.map((value) => {
    if (typeof value !== 'string' || !UUID_REGEX.test(value.trim())) {
      throw fieldError('evidenceIds', 'isUuid');
    }
    return value.trim().toLowerCase();
  });
  if (new Set(normalized).size !== normalized.length) {
    throw fieldError('evidenceIds', 'arrayUnique');
  }
  return normalized;
}

export function computeFindingSubmissionFingerprint(
  input: NormalizedFindingCreationInput,
): string {
  const canonical = JSON.stringify([
    'qaeh-finding-create-v1',
    input.projectId,
    input.originSessionId,
    input.title,
    input.description,
    input.severity,
    input.steps,
    input.expectedResult,
    input.actualResult,
    input.sortedEvidenceIds,
  ]);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function normalizeSeverity(raw: unknown): FindingSeverityValue {
  if (typeof raw !== 'string' || !(FINDING_SEVERITIES as readonly string[]).includes(raw)) {
    throw fieldError('severity', 'isIn');
  }
  return raw as FindingSeverityValue;
}

function postgresErrorCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as {
      code?: unknown;
      meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } };
      cause?: unknown;
    };
    for (const code of [
      candidate.meta?.code,
      candidate.meta?.driverAdapterError?.cause?.originalCode,
      candidate.code,
    ]) {
      if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
        return code;
      }
    }
    current = candidate.cause;
  }
  return null;
}

function toSummaryDto(row: Omit<FindingListRow, 'createdAtCursor'>): FindingSummaryDto {
  return {
    id: row.id,
    projectId: row.projectId,
    originSessionId: row.originSessionId,
    title: row.title,
    severity: row.severity,
    status: row.status,
    evidenceCount: row.evidenceCount,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

@Injectable()
export class FindingsService {
  constructor(@Inject(PrismaService) private readonly prismaService: PrismaService) {}

  public async createFinding(
    actor: AuthenticatedActor | undefined,
    rawProjectId: string,
    input: CreateFindingInput,
  ): Promise<FindingDetailDto> {
    assertAuthorizedDomainActor(actor);
    const projectId = assertValidUuidField('projectId', rawProjectId).toLowerCase();
    const submissionId = assertValidUuidField(
      'submissionId',
      input.submissionId ?? '',
    ).toLowerCase();
    const originSessionId = assertValidUuidField(
      'originSessionId',
      input.originSessionId ?? '',
    ).toLowerCase();
    const title = normalizeRequiredTextField('title', input.title, SHORT_TEXT_MAX_LENGTH);
    const description = normalizeRequiredTextField(
      'description',
      input.description,
      LONG_TEXT_MAX_LENGTH,
    );
    const severity = normalizeSeverity(input.severity);
    const steps = normalizeRequiredTextField('steps', input.steps, LONG_TEXT_MAX_LENGTH);
    const expectedResult = normalizeRequiredTextField(
      'expectedResult',
      input.expectedResult,
      LONG_TEXT_MAX_LENGTH,
    );
    const actualResult = normalizeRequiredTextField(
      'actualResult',
      input.actualResult,
      LONG_TEXT_MAX_LENGTH,
    );
    const evidenceIds = normalizeEvidenceSelection(input.evidenceIds);
    const sortedEvidenceIds = [...evidenceIds].sort();
    const submissionFingerprint = computeFindingSubmissionFingerprint({
      projectId,
      originSessionId,
      title,
      description,
      severity,
      steps,
      expectedResult,
      actualResult,
      sortedEvidenceIds,
    });
    const findingId = crypto.randomUUID();

    return this.prismaService.client.$transaction(async (tx) => {
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(
          hashtextextended(${`${actor.ownerId}:${submissionId}`}::text, 0::bigint)
        )
      `;

      await this.lockActiveProject(tx, projectId);

      const existingRows = await tx.$queryRaw<
        Array<{
          id: string;
          projectId: string;
          submissionFingerprint: string | null;
        }>
      >`
        SELECT
          "id",
          "project_id" AS "projectId",
          "submission_fingerprint" AS "submissionFingerprint"
        FROM "findings"
        WHERE "created_by" = ${actor.ownerId}::uuid
          AND "submission_id" = ${submissionId}::uuid
      `;
      const existing = existingRows[0];
      if (existing) {
        if (
          existing.projectId.toLowerCase() !== projectId ||
          existing.submissionFingerprint !== submissionFingerprint
        ) {
          throw new FindingSubmissionConflictException();
        }
        return this.loadRequiredFindingDetail(tx, projectId, existing.id.toLowerCase());
      }

      const sessions = await tx.$queryRaw<
        Array<{
          environment: string | null;
          device: string | null;
          os: string | null;
          browser: string | null;
          buildVersion: string | null;
        }>
      >`
        SELECT "environment", "device", "os", "browser", "build_version" AS "buildVersion"
        FROM "test_sessions"
        WHERE "id" = ${originSessionId}::uuid AND "project_id" = ${projectId}::uuid
        FOR SHARE
      `;
      const session = sessions[0];
      if (!session) {
        throw fieldError('originSessionId', 'sameProjectSession');
      }

      await this.assertLinkableEvidence(tx, actor, projectId, sortedEvidenceIds);

      await tx.$executeRaw`
        INSERT INTO "findings" (
          "id", "project_id", "origin_session_id", "submission_id", "submission_fingerprint",
          "title", "description", "severity",
          "steps", "expected_result", "actual_result", "status",
          "origin_environment", "origin_device", "origin_os", "origin_browser",
          "origin_build_version", "created_by", "created_at", "updated_at"
        ) VALUES (
          ${findingId}::uuid, ${projectId}::uuid, ${originSessionId}::uuid,
          ${submissionId}::uuid, ${submissionFingerprint},
          ${title}, ${description}, ${severity}::"finding_severity", ${steps}, ${expectedResult},
          ${actualResult}, 'Open'::"finding_status",
          ${session.environment}, ${session.device}, ${session.os}, ${session.browser},
          ${session.buildVersion}, ${actor.ownerId}::uuid, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
        )
      `;

      await this.insertLinks(tx, actor, projectId, findingId, sortedEvidenceIds);

      await tx.$executeRaw`
        INSERT INTO "finding_events" ("id", "finding_id", "actor_id", "event_type", "occurred_at")
        VALUES (
          ${crypto.randomUUID()}::uuid, ${findingId}::uuid, ${actor.ownerId}::uuid,
          'Created'::"finding_event_type", CURRENT_TIMESTAMP
        )
      `;

      return this.loadRequiredFindingDetail(tx, projectId, findingId);
    });
  }

  public async addEvidenceLinks(
    actor: AuthenticatedActor | undefined,
    rawProjectId: string,
    rawFindingId: string,
    input: AddEvidenceLinksInput,
  ): Promise<FindingDetailDto> {
    assertAuthorizedDomainActor(actor);
    const projectId = assertValidUuidField('projectId', rawProjectId).toLowerCase();
    const findingId = assertValidUuidField('findingId', rawFindingId).toLowerCase();
    const evidenceIds = normalizeEvidenceSelection(input.evidenceIds);

    await this.prismaService.client.$transaction(async (tx) => {
      await this.lockActiveProject(tx, projectId);

      const findings = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "findings"
        WHERE "id" = ${findingId}::uuid AND "project_id" = ${projectId}::uuid
        FOR SHARE
      `;
      if (findings.length === 0) {
        throw new NotFoundException();
      }

      const existing = await tx.$queryRaw<Array<{ evidenceId: string }>>`
        SELECT "evidence_id" AS "evidenceId" FROM "evidence_links"
        WHERE "finding_id" = ${findingId}::uuid
          AND "evidence_id" IN (${Prisma.join(evidenceIds.map((id) => Prisma.sql`${id}::uuid`))})
      `;
      const alreadyLinked = new Set(existing.map((row) => row.evidenceId.toLowerCase()));
      const newIds = evidenceIds.filter((id) => !alreadyLinked.has(id));
      if (newIds.length === 0) {
        return;
      }

      await this.assertLinkableEvidence(tx, actor, projectId, newIds);
      await this.insertLinks(tx, actor, projectId, findingId, newIds);
    });

    return this.getFinding(actor, projectId, findingId);
  }

  public async listFindings(
    actor: AuthenticatedActor | undefined,
    rawProjectId: string,
    options: ListFindingsOptions = {},
  ): Promise<FindingListResponseDto> {
    assertAuthorizedDomainActor(actor);
    const projectId = assertValidUuidField('projectId', rawProjectId).toLowerCase();
    const limit = options.limit ?? FINDING_LIST_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > FINDING_LIST_MAX_LIMIT) {
      throw fieldError('limit', 'listLimitRange');
    }
    const cursor = options.cursor !== undefined ? decodeFindingCursor(options.cursor) : null;

    const project = await this.prismaService.client.project.findUnique({
      where: { id: projectId },
      select: { id: true },
    });
    if (!project) {
      throw new NotFoundException();
    }

    const cursorClause = cursor
      ? Prisma.sql`AND (f."created_at", f."id") < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
      : Prisma.empty;

    const rows = await this.prismaService.client.$queryRaw<FindingListRow[]>`
      SELECT
        f."id",
        f."project_id" AS "projectId",
        f."origin_session_id" AS "originSessionId",
        f."title",
        f."severity"::text AS "severity",
        f."status"::text AS "status",
        (SELECT count(*)::int FROM "evidence_links" l WHERE l."finding_id" = f."id") AS "evidenceCount",
        f."created_by" AS "createdBy",
        f."created_at" AS "createdAt",
        f."updated_at" AS "updatedAt",
        to_char(f."created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAtCursor"
      FROM "findings" f
      WHERE f."project_id" = ${projectId}::uuid
      ${cursorClause}
      ORDER BY f."created_at" DESC, f."id" DESC
      LIMIT ${limit + 1}
    `;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows[pageRows.length - 1];
    return {
      items: pageRows.map(toSummaryDto),
      nextCursor: hasMore && last ? encodeFindingCursor(last.createdAtCursor, last.id) : null,
    };
  }

  public async getFinding(
    actor: AuthenticatedActor | undefined,
    rawProjectId: string,
    rawFindingId: string,
  ): Promise<FindingDetailDto> {
    assertAuthorizedDomainActor(actor);
    const projectId = assertValidUuidField('projectId', rawProjectId).toLowerCase();
    const findingId = assertValidUuidField('findingId', rawFindingId).toLowerCase();

    const detail = await this.findFindingDetail(this.prismaService.client, projectId, findingId);
    if (!detail) {
      throw new NotFoundException();
    }
    return detail;
  }

  private async loadRequiredFindingDetail(
    db: Pick<TransactionClient, 'finding'>,
    projectId: string,
    findingId: string,
  ): Promise<FindingDetailDto> {
    const detail = await this.findFindingDetail(db, projectId, findingId);
    if (!detail) {
      throw new InternalServerErrorException();
    }
    return detail;
  }

  private async findFindingDetail(
    db: Pick<TransactionClient, 'finding'>,
    projectId: string,
    findingId: string,
  ): Promise<FindingDetailDto | null> {
    const row = await db.finding.findFirst({
      where: { id: findingId, projectId },
      include: {
        originSession: { select: { id: true, purpose: true, startedAt: true } },
        events: { orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }] },
        evidenceLinks: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: {
            evidence: {
              select: {
                id: true,
                kind: true,
                state: true,
                title: true,
                sessionId: true,
                submittedAt: true,
                deletedAt: true,
                mimeType: true,
                pixelWidth: true,
                pixelHeight: true,
                session: { select: { purpose: true } },
              },
            },
          },
        },
      },
    });
    if (!row) {
      return null;
    }

    return {
      ...toSummaryDto({ ...row, evidenceCount: row.evidenceLinks.length }),
      description: row.description,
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
      originSession: {
        id: row.originSession.id,
        purpose: row.originSession.purpose,
        startedAt: row.originSession.startedAt.toISOString(),
      },
      evidenceLinks: row.evidenceLinks.map((link) => ({
        id: link.id,
        linkedAt: link.createdAt.toISOString(),
        evidence: {
          id: link.evidence.id,
          kind: link.evidence.kind,
          state: link.evidence.state,
          title: link.evidence.title,
          sessionId: link.evidence.sessionId,
          sessionPurpose: link.evidence.session?.purpose ?? null,
          submittedAt: link.evidence.submittedAt.toISOString(),
          deletedAt: link.evidence.deletedAt ? link.evidence.deletedAt.toISOString() : null,
          mimeType: link.evidence.mimeType,
          pixelWidth: link.evidence.pixelWidth,
          pixelHeight: link.evidence.pixelHeight,
          contentPath:
            link.evidence.state === 'Ready' ? `/api/v1/evidence/${link.evidence.id}/content` : null,
        },
      })),
      events: row.events.map((event) => ({
        id: event.id,
        eventType: event.eventType,
        actorId: event.actorId,
        occurredAt: event.occurredAt.toISOString(),
      })),
    };
  }

  private async lockActiveProject(tx: TransactionClient, projectId: string): Promise<void> {
    const projects = await tx.$queryRaw<Array<{ status: string }>>`
      SELECT "status"::text AS "status" FROM "projects"
      WHERE "id" = ${projectId}::uuid
      FOR SHARE
    `;
    const project = projects[0];
    if (!project) {
      throw new NotFoundException();
    }
    if (project.status !== ProjectStatus.Active) {
      throw new ConflictException();
    }
  }

  private async assertLinkableEvidence(
    tx: TransactionClient,
    actor: AuthenticatedActor,
    projectId: string,
    evidenceIds: readonly string[],
  ): Promise<void> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "evidence"
      WHERE "project_id" = ${projectId}::uuid
        AND "created_by" = ${actor.ownerId}::uuid
        AND "state" = 'Ready'
        AND "id" IN (${Prisma.join(evidenceIds.map((id) => Prisma.sql`${id}::uuid`))})
      FOR SHARE
    `;
    if (rows.length !== evidenceIds.length) {
      throw fieldError('evidenceIds', 'readySameProjectEvidence');
    }
  }

  private async insertLinks(
    tx: TransactionClient,
    actor: AuthenticatedActor,
    projectId: string,
    findingId: string,
    evidenceIds: readonly string[],
  ): Promise<void> {
    const values = evidenceIds.map(
      (evidenceId) =>
        Prisma.sql`(${crypto.randomUUID()}::uuid, ${projectId}::uuid, ${evidenceId}::uuid, ${findingId}::uuid, ${actor.ownerId}::uuid, CURRENT_TIMESTAMP)`,
    );
    try {
      await tx.$executeRaw`
        INSERT INTO "evidence_links" ("id", "project_id", "evidence_id", "finding_id", "created_by", "created_at")
        VALUES ${Prisma.join(values)}
        ON CONFLICT ("finding_id", "evidence_id") DO NOTHING
      `;
    } catch (error: unknown) {
      const code = postgresErrorCode(error);
      // The Ready trigger (23514) or a composite foreign key (23503) rejected the relationship.
      if (code === '23503' || code === '23514') {
        throw fieldError('evidenceIds', 'readySameProjectEvidence');
      }
      throw error;
    }
  }
}
