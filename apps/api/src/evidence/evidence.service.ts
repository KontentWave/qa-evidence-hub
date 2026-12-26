import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import {
  ConflictException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
  PayloadTooLargeException,
} from '@nestjs/common';
import {
  type Evidence,
  EvidenceKind,
  EvidenceState,
  type Prisma,
  ProjectStatus,
  UploadAttemptState,
  UploadOperationStatus,
} from '@prisma/client';
import type { AuthenticatedActor } from '../auth/auth.decorators';
import {
  EvidenceDeletionImpactConflictException,
  EvidenceOperationException,
  RequestValidationException,
} from '../common/http-exception.filter';
import {
  assertAuthorizedDomainActor,
  assertValidUuidField,
  LONG_TEXT_MAX_LENGTH,
  normalizeOptionalTextField,
  normalizeRequiredTextField,
  parseStrictIsoInstant,
  SHORT_TEXT_MAX_LENGTH,
} from '../common/validation.util';
import { API_ENV, type ApiEnv } from '../config/env.validation';
import { PrismaService } from '../prisma/prisma.service';
import {
  type DeleteEvidenceDto,
  type DeleteEvidenceResponseDto,
  type DiscardEvidenceResponseDto,
  EVIDENCE_LIST_DEFAULT_LIMIT,
  EVIDENCE_LIST_MAX_LIMIT,
  type EvidenceDeletionImpactDto,
  type EvidenceDto,
  type EvidenceListResponseDto,
} from './evidence.dto';
import {
  EVIDENCE_STORAGE_PORT,
  type EvidenceStoragePort,
  type StoredFile,
} from './evidence-storage.port';
import { EvidenceValidator } from './evidence-validator';
import {
  MAX_MULTIPART_ENVELOPE_BYTES,
  readSingleFileMultipartRequest,
  StagedUploadOwnershipUnresolvedError,
  TempUploadManager,
} from './multipart-upload.reader';
import {
  StorageObjectNotFoundError,
  StoragePreconditionFailedError,
  StorageProviderRejectedError,
  StorageUncertainWriteError,
} from './r2-evidence-storage.adapter';
import { verifyConfirmedEvidenceUrl } from './url-sanitizer';

export const EVIDENCE_MODULE_OPTIONS = Symbol('EVIDENCE_MODULE_OPTIONS');

export interface EvidenceModuleOptions {
  readonly runStartupCleanup?: boolean;
}

export interface ReconcileEvidenceOptions {
  readonly operationId?: string;
  readonly dryRun?: boolean;
  readonly forceSettleOrphaned?: boolean;
}

export interface ReconcileEvidenceSummary {
  readonly inspectedOperations: number;
  readonly finalizedReady: readonly string[];
  readonly completedDeletions: readonly string[];
  readonly releasedDormantFailed: readonly string[];
  readonly integrityConflicts: readonly string[];
  readonly deferredUncertain: readonly string[];
  readonly prunedPreReceiptCount: number;
  readonly cleanedTempFilesCount: number;
}

export interface FaultInjectionHooks {
  readonly onBeforeFinalizeReady?: (operationId: string) => Promise<void> | void;
}

export interface ListEvidenceOptions {
  readonly sessionId?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface OpenedEvidenceContent {
  readonly mimeType: string;
  readonly byteSize: number;
  readonly stream: Readable;
}

interface LocalInflightAttempt {
  readonly operationId: string;
  readonly abortController: AbortController;
  readonly settledPromise: Promise<void>;
}

interface EvidenceCursorPayload {
  readonly submittedAt: string;
  readonly id: string;
}

interface EvidenceListQueryRow {
  readonly id: string;
  readonly operationId: string | null;
  readonly projectId: string;
  readonly sessionId: string | null;
  readonly kind: EvidenceKind;
  readonly state: EvidenceState;
  readonly title: string;
  readonly description: string | null;
  readonly sourceLabel: string | null;
  readonly tags: string[];
  readonly capturedAt: Date | null;
  readonly submittedAt: Date;
  readonly sanitizedUrl: string | null;
  readonly pageTitle: string | null;
  readonly viewport: string | null;
  readonly testedBrowser: string | null;
  readonly mimeType: string | null;
  readonly byteSize: number | null;
  readonly sha256: string | null;
  readonly pixelWidth: number | null;
  readonly pixelHeight: number | null;
  readonly submittedAtCursor: string;
}

const UPLOAD_ALLOWED_FIELDS = new Set([
  'projectId',
  'sessionId',
  'title',
  'description',
  'sourceLabel',
  'tags',
  'capturedAt',
  'sourceUrl',
  'urlMode',
  'confirmedSanitizedUrl',
  'pageTitle',
  'viewport',
  'testedBrowser',
]);

const RETRY_ALLOWED_FIELDS = new Set<string>();
// A Completed operation cannot hold a lease (terminal consistency CHECK), so a retry of a completed upload marks its
// staged file as live by moving updated_at past completed_at. Staged-upload cleanup in any process treats such an
// operation as active while the mark is younger than this window; the retry renews it at least every quarter of it.
const COMPLETED_RETRY_PROTECTION_MS = 60_000;
const MAX_TAGS_COUNT = 20;
const MAX_TAG_LENGTH = 100;
const CANONICAL_UTC_MICROS_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const CURSOR_BASE64URL_REGEX = /^[A-Za-z0-9_-]{1,256}$/;
const UUID_CURSOR_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function getSingleField(
  fields: ReadonlyMap<string, readonly string[]>,
  name: string,
): string | undefined {
  const values = fields.get(name);
  if (!values || values.length === 0) {
    return undefined;
  }
  if (values.length > 1) {
    throw new RequestValidationException([
      {
        field: name,
        issues: [`Property "${name}" must not be repeated.`],
      },
    ]);
  }
  return values[0];
}

function parseEvidenceTags(fields: ReadonlyMap<string, readonly string[]>): string[] {
  const rawValues = fields.get('tags');
  if (!rawValues || rawValues.length === 0) {
    return [];
  }

  const rawTokens: string[] = [];
  for (const entry of rawValues) {
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.startsWith('[')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new RequestValidationException([
          { field: 'tags', issues: ['Property "tags" failed "isTagArray" validation.'] },
        ]);
      }
      if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
        throw new RequestValidationException([
          { field: 'tags', issues: ['Property "tags" failed "isTagArray" validation.'] },
        ]);
      }
      rawTokens.push(...(parsed as string[]));
    } else {
      rawTokens.push(...trimmed.split(','));
    }
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const token of rawTokens) {
    const clean = token.trim();
    if (!clean) {
      continue;
    }
    if (clean.length > MAX_TAG_LENGTH) {
      throw new RequestValidationException([
        { field: 'tags', issues: ['Each tag must be 100 characters or fewer.'] },
      ]);
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      deduped.push(clean);
    }
  }

  if (deduped.length > MAX_TAGS_COUNT) {
    throw new RequestValidationException([
      { field: 'tags', issues: ['At most 20 tags may be attached to an evidence item.'] },
    ]);
  }

  return deduped;
}

function encodeEvidenceCursor(payload: EvidenceCursorPayload): string {
  return Buffer.from(`${payload.submittedAt}|${payload.id.toLowerCase()}`, 'utf8').toString(
    'base64url',
  );
}

function decodeEvidenceCursor(raw: string): EvidenceCursorPayload {
  const trimmed = raw.trim();
  if (!CURSOR_BASE64URL_REGEX.test(trimmed)) {
    throw new RequestValidationException([
      { field: 'cursor', issues: ['Property "cursor" failed "isEvidenceCursor" validation.'] },
    ]);
  }
  const decoded = Buffer.from(trimmed, 'base64url').toString('utf8');
  if (Buffer.from(decoded, 'utf8').toString('base64url') !== trimmed) {
    throw new RequestValidationException([
      { field: 'cursor', issues: ['Property "cursor" failed "isEvidenceCursor" validation.'] },
    ]);
  }
  const parts = decoded.split('|');
  if (parts.length !== 2) {
    throw new RequestValidationException([
      { field: 'cursor', issues: ['Property "cursor" failed "isEvidenceCursor" validation.'] },
    ]);
  }
  const [submittedAt, id] = parts as [string, string];
  if (
    !CANONICAL_UTC_MICROS_REGEX.test(submittedAt) ||
    parseStrictIsoInstant(submittedAt) === null ||
    !UUID_CURSOR_REGEX.test(id)
  ) {
    throw new RequestValidationException([
      { field: 'cursor', issues: ['Property "cursor" failed "isEvidenceCursor" validation.'] },
    ]);
  }
  return { submittedAt, id: id.toLowerCase() };
}

function toEvidenceDto(row: Evidence, operationId: string | null): EvidenceDto {
  const isReady = row.state === EvidenceState.Ready;
  return {
    id: row.id,
    operationId: isReady ? null : operationId,
    projectId: row.projectId,
    sessionId: row.sessionId,
    kind: row.kind,
    state: row.state,
    title: row.title ?? 'Deleted evidence',
    description: row.description,
    sourceLabel: row.sourceLabel,
    tags: [...row.tags],
    capturedAt: row.capturedAt ? row.capturedAt.toISOString() : null,
    submittedAt: row.submittedAt.toISOString(),
    sanitizedUrl: row.sanitizedUrl,
    pageTitle: row.pageTitle,
    viewport: row.viewport,
    testedBrowser: row.testedBrowser,
    mimeType: row.mimeType,
    byteSize: row.byteSize,
    sha256: row.sha256,
    pixelWidth: row.pixelWidth,
    pixelHeight: row.pixelHeight,
    contentPath: isReady ? `/api/v1/evidence/${row.id}/content` : null,
  };
}

@Injectable()
export class EvidenceService implements OnModuleInit, OnModuleDestroy {
  private faultHooks: FaultInjectionHooks | null = null;
  private readonly localInflightAttempts = new Map<string, LocalInflightAttempt>();

  constructor(
    @Inject(PrismaService) private readonly prismaService: PrismaService,
    @Inject(EVIDENCE_STORAGE_PORT) private readonly storage: EvidenceStoragePort,
    @Inject(EvidenceValidator) private readonly validator: EvidenceValidator,
    @Inject(TempUploadManager) private readonly tempManager: TempUploadManager,
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Optional()
    @Inject(EVIDENCE_MODULE_OPTIONS)
    private readonly moduleOptions?: EvidenceModuleOptions,
  ) {}

  public async onModuleInit(): Promise<void> {
    if (this.moduleOptions?.runStartupCleanup === false) {
      return;
    }
    await this.cleanupStagedUploads().catch((error: unknown) => {
      // Startup must not fail because upload ownership is unknown; the files wait for a later pass.
      if (!(error instanceof StagedUploadOwnershipUnresolvedError)) {
        throw error;
      }
    });
    await this.prismaService.client.$executeRaw`
      DELETE FROM "evidence_upload_operations"
      WHERE "status" = 'PreReceipt'
        AND "lease_expires_at" <= CURRENT_TIMESTAMP
    `.catch(() => undefined);
    await this.prismaService.client.$executeRaw`
      DELETE FROM "evidence_staging_leases"
      WHERE "lease_expires_at" <= CURRENT_TIMESTAMP
    `.catch(() => undefined);
  }

  private cleanupStagedUploads(): Promise<number> {
    return this.tempManager.cleanupOrphanedFiles(() => this.findProtectedTempOperationIds());
  }

  private hasLocalInflightAttempt(operationId: string): boolean {
    for (const entry of this.localInflightAttempts.values()) {
      if (entry.operationId === operationId) {
        return true;
      }
    }
    return false;
  }

  private async findProtectedTempOperationIds(): Promise<Set<string>> {
    const protectedIds = new Set<string>();
    for (const entry of this.localInflightAttempts.values()) {
      protectedIds.add(entry.operationId);
    }
    const activeRows = await this.prismaService.client.$queryRaw<Array<{ id: string }>>`
      SELECT "id"
      FROM "evidence_upload_operations"
      WHERE "lease_expires_at" > CURRENT_TIMESTAMP
         OR ("status" = 'Completed' AND "completed_at" > CURRENT_TIMESTAMP - interval '30 seconds')
      UNION
      SELECT DISTINCT "operation_id" AS "id"
      FROM "evidence_staging_leases"
      WHERE "lease_expires_at" > CURRENT_TIMESTAMP
    `;
    if (Array.isArray(activeRows)) {
      for (const row of activeRows) {
        if (row?.id) {
          protectedIds.add(row.id);
        }
      }
    }
    return protectedIds;
  }

  private async hasActiveStagingLease(operationId: string): Promise<boolean> {
    const rows = await this.prismaService.client.$queryRaw<Array<{ cnt: number }>>`
      SELECT COUNT(*)::int AS "cnt"
      FROM "evidence_staging_leases"
      WHERE "operation_id" = ${operationId}::uuid
        AND "lease_expires_at" > CURRENT_TIMESTAMP
    `;
    return (rows[0]?.cnt ?? 0) > 0;
  }

  // Coordinates temporary-file creation with concurrent deletion across processes without
  // holding a database transaction across multipart streaming:
  //   Tx1 (<1ms, FOR SHARE): verify eligibility and commit an evidence_staging_leases row.
  //   Tx2 (<1ms, FOR SHARE): re-verify eligibility and open the empty temp file via O_EXCL.
  // Because deletion takes FOR UPDATE on evidence_upload_operations when setting canceled_at
  // and again before settling Deleted, either deletion serializes first (retry rejects before
  // any file is opened) or Tx2 serializes first (deleter observes the committed staging lease
  // and stays DeletionPending until the writer stops, removes its file, and releases the lease).
  private createRetryStagingFence(params: {
    readonly operationId: string;
    readonly evidenceId: string;
    readonly mode: 'completed' | 'unfinished';
    readonly expectedGeneration?: number;
  }): {
    readonly abortSignal: AbortSignal;
    readonly abortError: () => Error;
    readonly beforeCreateFile: (tempFilePath: string) => Promise<fsPromises.FileHandle>;
    readonly release: () => Promise<void>;
  } {
    const abortController = new AbortController();
    let leaseId: string | null = null;
    let stagingHeartbeat: { stop: () => Promise<void> } | null = null;
    const leaseMs = this.env.evidenceLeaseDurationMs;
    const isCompletedMode = params.mode === 'completed';

    const makeNotRetryableError = () =>
      new EvidenceOperationException({
        status: HttpStatus.CONFLICT,
        code: 'OPERATION_NOT_RETRYABLE',
        message: 'Canceled or deleted upload operations cannot be retried.',
        operationId: params.operationId,
        evidenceId: params.evidenceId,
      });

    const isEligible = (row: {
      status: string;
      canceled_at: Date | null;
      current_generation: number;
    } | undefined): boolean => {
      if (!row || row.canceled_at !== null) {
        return false;
      }
      if (isCompletedMode) {
        return row.status === UploadOperationStatus.Completed;
      }
      return (
        row.status !== UploadOperationStatus.Completed &&
        row.status !== UploadOperationStatus.DeletionPending &&
        row.status !== UploadOperationStatus.Deleted &&
        row.status !== UploadOperationStatus.PreReceipt &&
        row.current_generation === params.expectedGeneration
      );
    };

    const deleteLeaseQuietly = async (id: string): Promise<void> => {
      await this.prismaService.client.$executeRaw`
        DELETE FROM "evidence_staging_leases"
        WHERE "id" = ${id}::uuid
      `.catch(() => undefined);
    };

    const beforeCreateFile = async (tempFilePath: string): Promise<fsPromises.FileHandle> => {
      const candidateLeaseId = crypto.randomUUID();

      await this.prismaService.client.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<
          Array<{ status: string; canceled_at: Date | null; current_generation: number }>
        >`
          SELECT "status"::text AS "status", "canceled_at", "current_generation"
          FROM "evidence_upload_operations"
          WHERE "id" = ${params.operationId}::uuid
          FOR SHARE
        `;
        if (!isEligible(rows[0])) {
          throw makeNotRetryableError();
        }
        await tx.$executeRaw`
          INSERT INTO "evidence_staging_leases" (
            "id",
            "operation_id",
            "lease_expires_at"
          ) VALUES (
            ${candidateLeaseId}::uuid,
            ${params.operationId}::uuid,
            CURRENT_TIMESTAMP + (${leaseMs} * interval '1 millisecond')
          )
        `;
      });

      leaseId = candidateLeaseId;

      const openedRef: { handle: fsPromises.FileHandle | null } = { handle: null };
      try {
        await this.prismaService.client.$transaction(async (tx) => {
          const rows = await tx.$queryRaw<
            Array<{ status: string; canceled_at: Date | null; current_generation: number }>
          >`
            SELECT "status"::text AS "status", "canceled_at", "current_generation"
            FROM "evidence_upload_operations"
            WHERE "id" = ${params.operationId}::uuid
            FOR SHARE
          `;
          if (!isEligible(rows[0])) {
            throw makeNotRetryableError();
          }
          const leaseRows = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT "id"
            FROM "evidence_staging_leases"
            WHERE "id" = ${candidateLeaseId}::uuid
              AND "lease_expires_at" > CURRENT_TIMESTAMP
          `;
          if (!leaseRows[0]) {
            throw makeNotRetryableError();
          }
          openedRef.handle = await fsPromises.open(tempFilePath, 'wx', 0o600);
        });
      } catch (err: unknown) {
        if (openedRef.handle) {
          await openedRef.handle.close().catch(() => undefined);
          openedRef.handle = null;
          await fsPromises.rm(tempFilePath, { force: true }).catch(() => undefined);
        }
        leaseId = null;
        await deleteLeaseQuietly(candidateLeaseId);
        throw err;
      }

      const heartbeatIntervalMs = isCompletedMode
        ? Math.min(this.env.evidenceLeaseHeartbeatMs, COMPLETED_RETRY_PROTECTION_MS / 4)
        : this.env.evidenceLeaseHeartbeatMs;

      const expectedGenerationParam = params.expectedGeneration ?? -1;
      stagingHeartbeat = this.startHeartbeat(async () => {
        const renewed = await this.prismaService.client.$queryRaw<
          Array<{ status: string; canceled_at: Date | null; current_generation: number }>
        >`
          UPDATE "evidence_staging_leases" AS l
          SET
            "lease_expires_at" = CASE
              WHEN op."canceled_at" IS NULL AND (
                (${isCompletedMode} AND op."status" = 'Completed')
                OR (
                  NOT ${isCompletedMode}
                  AND op."status" NOT IN ('Completed', 'DeletionPending', 'Deleted', 'PreReceipt')
                  AND op."current_generation" = ${expectedGenerationParam}
                )
              )
                THEN CURRENT_TIMESTAMP + (${leaseMs} * interval '1 millisecond')
              ELSE l."lease_expires_at"
            END,
            "updated_at" = CURRENT_TIMESTAMP
          FROM "evidence_upload_operations" AS op
          WHERE l."id" = ${candidateLeaseId}::uuid
            AND op."id" = l."operation_id"
          RETURNING op."status"::text AS "status", op."canceled_at", op."current_generation"
        `;
        const opState = renewed[0];
        if (!isEligible(opState)) {
          abortController.abort();
          return;
        }
        if (isCompletedMode) {
          await this.prismaService.client.$executeRaw`
            UPDATE "evidence_upload_operations"
            SET "updated_at" = CURRENT_TIMESTAMP
            WHERE "id" = ${params.operationId}::uuid
              AND "status" = 'Completed'
              AND "canceled_at" IS NULL
          `;
        }
      }, heartbeatIntervalMs);

      return openedRef.handle!;
    };

    const release = async (): Promise<void> => {
      if (stagingHeartbeat) {
        await stagingHeartbeat.stop();
        stagingHeartbeat = null;
      }
      if (leaseId) {
        const toDelete = leaseId;
        leaseId = null;
        await deleteLeaseQuietly(toDelete);
      }
    };

    return {
      abortSignal: abortController.signal,
      abortError: makeNotRetryableError,
      beforeCreateFile,
      release,
    };
  }

  public onModuleDestroy(): void {
    const maybeDestroyable = this.storage as { destroy?: () => void };
    if (typeof maybeDestroyable.destroy === 'function') {
      maybeDestroyable.destroy();
    }
  }

  public setFaultHooksForTest(hooks: FaultInjectionHooks | null): void {
    this.faultHooks = hooks;
  }

  private startLeaseHeartbeat(
    operationId: string,
    generation: number,
  ): { stop: () => Promise<void> } {
    const leaseMs = this.env.evidenceLeaseDurationMs;
    return this.startHeartbeat(
      () => this.prismaService.client.$executeRaw`
        UPDATE "evidence_upload_operations"
        SET
          "lease_expires_at" = CURRENT_TIMESTAMP + (${leaseMs} * interval '1 millisecond'),
          "updated_at" = CURRENT_TIMESTAMP
        WHERE "id" = ${operationId}::uuid
          AND "current_generation" = ${generation}
          AND "canceled_at" IS NULL
          AND "lease_expires_at" > CURRENT_TIMESTAMP
      `,
      this.env.evidenceLeaseHeartbeatMs,
    );
  }

  // Records retry admission for a Completed operation before the first file part arrives.
  // Actual staging-file protection and deletion coordination are enforced by evidence_staging_leases.
  private async markCompletedRetryActive(operationId: string): Promise<void> {
    await this.prismaService.client.$executeRaw`
      UPDATE "evidence_upload_operations"
      SET "updated_at" = CURRENT_TIMESTAMP
      WHERE "id" = ${operationId}::uuid
        AND "status" = 'Completed'
        AND "canceled_at" IS NULL
    `;
  }

  private startHeartbeat(
    tick: () => Promise<unknown>,
    intervalMs: number,
  ): { stop: () => Promise<void> } {
    let stopped = false;
    let inflightTick: Promise<unknown> | null = null;

    const timer = setInterval(() => {
      if (stopped || inflightTick) {
        return;
      }
      inflightTick = tick()
        .catch(() => undefined)
        .finally(() => {
          inflightTick = null;
        });
    }, intervalMs);
    timer.unref();

    return {
      stop: async () => {
        stopped = true;
        clearInterval(timer);
        if (inflightTick) {
          await inflightTick;
        }
      },
    };
  }

  private parseContentLengthHeader(req: IncomingMessage): number | null {
    const rawHeader = req.headers['content-length'];
    if (rawHeader === undefined) {
      return null;
    }
    const raw = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (!raw || !/^\d+$/.test(raw.trim())) {
      return null;
    }
    const parsed = Number.parseInt(raw.trim(), 10);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return null;
    }
    if (parsed > this.env.evidenceMaxBytes + MAX_MULTIPART_ENVELOPE_BYTES) {
      req.resume();
      throw new PayloadTooLargeException();
    }
    return parsed;
  }

  private async acquirePreReceiptOperation(
    ownerId: string,
    contentLength: number | null,
  ): Promise<{ operationId: string; storageKey: string; initialReservedBytes: number }> {
    const operationId = crypto.randomUUID();
    const storageKey = `evidence/${operationId}`;
    const leaseMs = this.env.evidenceLeaseDurationMs;
    const quotaLimit = BigInt(this.env.evidenceQuotaBytes);
    const maxFileBytes = this.env.evidenceMaxBytes;

    const initialReservedBytes = await this.prismaService.client.$transaction(async (tx) => {
      const ownerRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "owners" WHERE "id" = ${ownerId}::uuid FOR UPDATE
      `;
      if (!ownerRows[0]) {
        throw new NotFoundException();
      }

      await tx.$executeRaw`
        DELETE FROM "evidence_upload_operations"
        WHERE "owner_id" = ${ownerId}::uuid
          AND "status" = 'PreReceipt'
          AND "lease_expires_at" <= CURRENT_TIMESTAMP
      `;

      const activeRows = await tx.$queryRaw<Array<{ cnt: number }>>`
        SELECT COUNT(*)::int AS "cnt"
        FROM "evidence_upload_operations"
        WHERE "owner_id" = ${ownerId}::uuid
          AND "lease_expires_at" > CURRENT_TIMESTAMP
      `;
      const activeCount = activeRows[0]?.cnt ?? 0;
      if (activeCount >= this.env.evidenceMaxActiveUploadsPerOwner) {
        throw new EvidenceOperationException({
          status: HttpStatus.CONFLICT,
          code: 'UPLOAD_ALREADY_ACTIVE',
          message: 'Another upload operation is currently active for this owner.',
        });
      }

      const usageRows = await tx.$queryRaw<Array<{ used: bigint; reserved: bigint }>>`
        SELECT
          (
            SELECT COALESCE(SUM("byte_size"), 0)::bigint
            FROM "evidence"
            WHERE "created_by" = ${ownerId}::uuid AND "state" = 'Ready'
          ) AS "used",
          (
            SELECT COALESCE(SUM("reserved_bytes"), 0)::bigint
            FROM "evidence_upload_operations"
            WHERE "owner_id" = ${ownerId}::uuid AND "reserved_bytes" > 0
          ) AS "reserved"
      `;
      const usedBytes = BigInt(usageRows[0]?.used ?? 0n);
      const reservedBytes = BigInt(usageRows[0]?.reserved ?? 0n);
      const available = quotaLimit - (usedBytes + reservedBytes);

      const minPossibleFileBytes =
        contentLength !== null
          ? BigInt(Math.max(1, contentLength - MAX_MULTIPART_ENVELOPE_BYTES))
          : 1n;

      if (available <= 0n || minPossibleFileBytes > available) {
        throw new EvidenceOperationException({
          status: HttpStatus.CONFLICT,
          code: 'QUOTA_EXCEEDED',
          message: 'Owner storage quota is insufficient for this upload.',
        });
      }

      const requestedCeiling = BigInt(
        Math.max(1, Math.min(contentLength ?? maxFileBytes, maxFileBytes)),
      );
      const reserved = Number(minBigInt(available, requestedCeiling));

      await tx.$executeRaw`
        INSERT INTO "evidence_upload_operations" (
          "id",
          "owner_id",
          "storage_key",
          "status",
          "reserved_bytes",
          "current_generation",
          "lease_expires_at",
          "created_at",
          "updated_at"
        ) VALUES (
          ${operationId}::uuid,
          ${ownerId}::uuid,
          ${storageKey},
          'PreReceipt'::"upload_operation_status",
          ${BigInt(reserved)},
          1,
          CURRENT_TIMESTAMP + (${leaseMs} * interval '1 millisecond'),
          CURRENT_TIMESTAMP,
          CURRENT_TIMESTAMP
        )
      `;

      return reserved;
    });

    return { operationId, storageKey, initialReservedBytes };
  }

  private async releasePreReceiptOperation(operationId: string): Promise<void> {
    await this.prismaService.client.$executeRaw`
      DELETE FROM "evidence_upload_operations"
      WHERE "id" = ${operationId}::uuid
        AND "status" = 'PreReceipt'
    `.catch(() => undefined);
  }

  public async uploadScreenshotFromRequest(
    actor: AuthenticatedActor | undefined,
    req: IncomingMessage,
  ): Promise<EvidenceDto> {
    assertAuthorizedDomainActor(actor);

    const contentLength = this.parseContentLengthHeader(req);
    const { operationId, storageKey, initialReservedBytes } =
      await this.acquirePreReceiptOperation(actor.ownerId, contentLength);

    const heartbeat = this.startLeaseHeartbeat(operationId, 1);
    let boundPending = false;

    try {
      const received = await readSingleFileMultipartRequest(req, this.tempManager, {
        allowedFields: UPLOAD_ALLOWED_FIELDS,
        maxFileBytes: this.env.evidenceMaxBytes,
        maxReservedBytes: initialReservedBytes,
        operationId,
      });

      try {
        const rawProjectId = getSingleField(received.fields, 'projectId') ?? '';
        const projectId = assertValidUuidField('projectId', rawProjectId);

        const rawSessionId = getSingleField(received.fields, 'sessionId');
        const sessionId =
          rawSessionId && rawSessionId.trim().length > 0
            ? assertValidUuidField('sessionId', rawSessionId)
            : null;

        const title = normalizeRequiredTextField(
          'title',
          getSingleField(received.fields, 'title') ?? '',
          SHORT_TEXT_MAX_LENGTH,
        );
        const description = normalizeOptionalTextField(
          'description',
          getSingleField(received.fields, 'description'),
          LONG_TEXT_MAX_LENGTH,
        );
        const sourceLabel = normalizeOptionalTextField(
          'sourceLabel',
          getSingleField(received.fields, 'sourceLabel'),
          SHORT_TEXT_MAX_LENGTH,
        );
        const tags = parseEvidenceTags(received.fields);

        const rawCapturedAt = getSingleField(received.fields, 'capturedAt');
        let capturedAt: Date | null = null;
        if (rawCapturedAt && rawCapturedAt.trim().length > 0) {
          const parsedInstant = parseStrictIsoInstant(rawCapturedAt);
          if (!parsedInstant) {
            throw new RequestValidationException([
              {
                field: 'capturedAt',
                issues: ['Property "capturedAt" failed "isStrictIsoTimestamp" validation.'],
              },
            ]);
          }
          capturedAt = parsedInstant.date;
        }

        const sanitizedUrl = verifyConfirmedEvidenceUrl({
          sourceUrl: getSingleField(received.fields, 'sourceUrl'),
          urlMode: getSingleField(received.fields, 'urlMode'),
          confirmedSanitizedUrl: getSingleField(received.fields, 'confirmedSanitizedUrl'),
        });

        const pageTitle = normalizeOptionalTextField(
          'pageTitle',
          getSingleField(received.fields, 'pageTitle'),
          SHORT_TEXT_MAX_LENGTH,
        );
        const viewport = normalizeOptionalTextField(
          'viewport',
          getSingleField(received.fields, 'viewport'),
          SHORT_TEXT_MAX_LENGTH,
        );
        const testedBrowser = normalizeOptionalTextField(
          'testedBrowser',
          getSingleField(received.fields, 'testedBrowser'),
          SHORT_TEXT_MAX_LENGTH,
        );

        const validatedFile = await this.validator.validateScreenshotFile(received.tempFilePath);
        const evidenceId = crypto.randomUUID();
        const attemptId = crypto.randomUUID();
        const leaseMs = this.env.evidenceLeaseDurationMs;
        const settleMs = this.env.evidenceUncertainWriteSettleMs;

        await this.prismaService.client.$transaction(async (tx) => {
          const projectRows = await tx.$queryRaw<Array<{ id: string; status: string }>>`
            SELECT "id", "status"::text AS "status"
            FROM "projects"
            WHERE "id" = ${projectId}::uuid
            FOR SHARE
          `;
          const parentProject = projectRows[0];
          if (!parentProject) {
            throw new NotFoundException();
          }
          if (parentProject.status !== ProjectStatus.Active) {
            throw new ConflictException();
          }

          if (sessionId !== null) {
            const sessionRows = await tx.$queryRaw<Array<{ id: string }>>`
              SELECT "id"
              FROM "test_sessions"
              WHERE "project_id" = ${projectId}::uuid
                AND "id" = ${sessionId}::uuid
            `;
            if (!sessionRows[0]) {
              throw new NotFoundException();
            }
          }

          const opRows = await tx.$queryRaw<
            Array<{ status: string; canceled_at: Date | null; lease_live: boolean }>
          >`
            SELECT
              "status"::text AS "status",
              "canceled_at",
              ("lease_expires_at" IS NOT NULL AND "lease_expires_at" > CURRENT_TIMESTAMP) AS "lease_live"
            FROM "evidence_upload_operations"
            WHERE "id" = ${operationId}::uuid
              AND "current_generation" = 1
            FOR UPDATE
          `;
          const lockedOp = opRows[0];
          if (
            !lockedOp ||
            lockedOp.status !== UploadOperationStatus.PreReceipt ||
            lockedOp.canceled_at !== null ||
            !lockedOp.lease_live
          ) {
            throw new EvidenceOperationException({
              status: HttpStatus.CONFLICT,
              code: 'UPLOAD_LEASE_EXPIRED',
              message: 'Upload lease expired before storage began. Submit again.',
            });
          }

          await tx.evidence.create({
            data: {
              id: evidenceId,
              projectId,
              sessionId,
              kind: EvidenceKind.Screenshot,
              state: EvidenceState.Pending,
              title,
              description,
              sourceLabel,
              tags,
              capturedAt,
              sanitizedUrl,
              pageTitle,
              viewport,
              testedBrowser,
              storageKey,
              originalFilename: received.originalFilename,
              mimeType: validatedFile.mimeType,
              byteSize: validatedFile.byteSize,
              sha256: validatedFile.sha256,
              pixelWidth: validatedFile.pixelWidth,
              pixelHeight: validatedFile.pixelHeight,
              createdBy: actor.ownerId,
            },
          });

          await tx.$executeRaw`
            UPDATE "evidence_upload_operations"
            SET
              "evidence_id" = ${evidenceId}::uuid,
              "project_id" = ${projectId}::uuid,
              "status" = 'Pending'::"upload_operation_status",
              "reserved_bytes" = ${BigInt(validatedFile.byteSize)},
              "validated_mime_type" = ${validatedFile.mimeType},
              "validated_byte_size" = ${validatedFile.byteSize},
              "validated_sha256" = ${validatedFile.sha256},
              "lease_expires_at" = CURRENT_TIMESTAMP + (${leaseMs} * interval '1 millisecond'),
              "updated_at" = CURRENT_TIMESTAMP
            WHERE "id" = ${operationId}::uuid
          `;

          await tx.$executeRaw`
            INSERT INTO "evidence_upload_attempts" (
              "id",
              "operation_id",
              "generation",
              "state",
              "started_at",
              "settle_after"
            ) VALUES (
              ${attemptId}::uuid,
              ${operationId}::uuid,
              1,
              'InFlight'::"upload_attempt_state",
              CURRENT_TIMESTAMP,
              CURRENT_TIMESTAMP + (${settleMs} * interval '1 millisecond')
            )
          `;
        });

        boundPending = true;

        return await this.executeProviderWriteAndFinalize({
          operationId,
          evidenceId,
          attemptId,
          generation: 1,
          storageKey,
          tempFilePath: received.tempFilePath,
          expectedMimeType: validatedFile.mimeType,
          expectedByteSize: validatedFile.byteSize,
          expectedSha256: validatedFile.sha256,
          heartbeat,
        });
      } finally {
        await received.cleanup();
      }
    } finally {
      await heartbeat.stop();
      if (!boundPending) {
        await this.releasePreReceiptOperation(operationId);
      }
    }
  }

  public async retryUploadFromRequest(
    actor: AuthenticatedActor | undefined,
    rawOperationId: string,
    req: IncomingMessage,
  ): Promise<EvidenceDto> {
    assertAuthorizedDomainActor(actor);
    const operationId = assertValidUuidField('operationId', rawOperationId);
    void this.parseContentLengthHeader(req);

    const existingOp = await this.prismaService.client.evidenceUploadOperation.findUnique({
      where: { id: operationId },
      include: { evidence: true },
    });

    if (!existingOp || existingOp.ownerId !== actor.ownerId || !existingOp.evidence) {
      req.resume();
      throw new NotFoundException();
    }

    if (
      existingOp.canceledAt !== null ||
      existingOp.status === UploadOperationStatus.DeletionPending ||
      existingOp.status === UploadOperationStatus.Deleted ||
      existingOp.status === UploadOperationStatus.PreReceipt
    ) {
      req.resume();
      throw new EvidenceOperationException({
        status: HttpStatus.CONFLICT,
        code: 'OPERATION_NOT_RETRYABLE',
        message: 'Canceled or deleted upload operations cannot be retried.',
        operationId,
        evidenceId: existingOp.evidence.id,
      });
    }

    // If already Completed/Ready, still validate retried bytes so changed bytes always reject with 409!
    if (
      existingOp.status === UploadOperationStatus.Completed &&
      existingOp.evidence.state === EvidenceState.Ready
    ) {
      await this.markCompletedRetryActive(operationId);
      const stagingFence = this.createRetryStagingFence({
        operationId,
        evidenceId: existingOp.evidence.id,
        mode: 'completed',
      });
      try {
        const receivedCompleted = await readSingleFileMultipartRequest(req, this.tempManager, {
          allowedFields: RETRY_ALLOWED_FIELDS,
          maxFileBytes: this.env.evidenceMaxBytes,
          maxReservedBytes: this.env.evidenceMaxBytes,
          operationId,
          beforeCreateFile: stagingFence.beforeCreateFile,
          abortSignal: stagingFence.abortSignal,
          abortError: stagingFence.abortError,
        });
        try {
          const validated = await this.validator.validateScreenshotFile(
            receivedCompleted.tempFilePath,
          );
          if (
            validated.sha256 !== existingOp.validatedSha256 ||
            validated.byteSize !== existingOp.validatedByteSize ||
            validated.mimeType !== existingOp.validatedMimeType
          ) {
            throw new EvidenceOperationException({
              status: HttpStatus.CONFLICT,
              code: 'CONTENT_IDENTITY_MISMATCH',
              message: 'Retried file does not match the original upload operation.',
              operationId,
              evidenceId: existingOp.evidence.id,
            });
          }
          const latest = await this.prismaService.client.evidenceUploadOperation.findUnique({
            where: { id: operationId },
            select: {
              status: true,
              evidence: { select: { state: true } },
            },
          });
          if (
            !latest ||
            latest.status !== UploadOperationStatus.Completed ||
            latest.evidence?.state !== EvidenceState.Ready
          ) {
            throw new EvidenceOperationException({
              status: HttpStatus.CONFLICT,
              code: 'OPERATION_NOT_RETRYABLE',
              message: 'Canceled or deleted upload operations cannot be retried.',
              operationId,
              evidenceId: existingOp.evidence.id,
            });
          }
          return toEvidenceDto(existingOp.evidence, null);
        } finally {
          await receivedCompleted.cleanup();
        }
      } finally {
        await stagingFence.release();
      }
    }

    const expectedSha256 = existingOp.validatedSha256!;
    const expectedByteSize = existingOp.validatedByteSize!;
    const expectedMimeType = existingOp.validatedMimeType!;
    const evidenceId = existingOp.evidence.id;
    const storageKey = existingOp.storageKey;
    const leaseMs = this.env.evidenceLeaseDurationMs;
    const settleMs = this.env.evidenceUncertainWriteSettleMs;
    const quotaLimit = BigInt(this.env.evidenceQuotaBytes);

    const { generation, attemptId } =
      await this.prismaService.client.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT "id" FROM "owners" WHERE "id" = ${actor.ownerId}::uuid FOR UPDATE
        `;

        await tx.$executeRaw`
          DELETE FROM "evidence_upload_operations"
          WHERE "owner_id" = ${actor.ownerId}::uuid
            AND "status" = 'PreReceipt'
            AND "lease_expires_at" <= CURRENT_TIMESTAMP
        `;

        const projectRows = await tx.$queryRaw<Array<{ status: string }>>`
          SELECT "status"::text AS "status"
          FROM "projects"
          WHERE "id" = ${existingOp.projectId}::uuid
          FOR SHARE
        `;
        if (!projectRows[0]) {
          req.resume();
          throw new NotFoundException();
        }
        if (projectRows[0].status !== ProjectStatus.Active) {
          req.resume();
          throw new ConflictException();
        }

        const lockedOps = await tx.$queryRaw<
          Array<{
            status: string;
            reserved_bytes: bigint;
            current_generation: number;
            canceled_at: Date | null;
            lease_live: boolean;
          }>
        >`
          SELECT
            "status"::text AS "status",
            "reserved_bytes",
            "current_generation",
            "canceled_at",
            ("lease_expires_at" IS NOT NULL AND "lease_expires_at" > CURRENT_TIMESTAMP) AS "lease_live"
          FROM "evidence_upload_operations"
          WHERE "id" = ${operationId}::uuid
          FOR UPDATE
        `;
        const opRow = lockedOps[0];
        if (
          !opRow ||
          opRow.canceled_at !== null ||
          opRow.status === UploadOperationStatus.Completed ||
          opRow.status === UploadOperationStatus.DeletionPending ||
          opRow.status === UploadOperationStatus.Deleted ||
          opRow.status === UploadOperationStatus.PreReceipt
        ) {
          req.resume();
          throw new EvidenceOperationException({
            status: HttpStatus.CONFLICT,
            code: 'OPERATION_NOT_RETRYABLE',
            message: 'Upload operation is no longer eligible for retry.',
            operationId,
            evidenceId,
          });
        }

        const activeRows = await tx.$queryRaw<Array<{ cnt: number }>>`
          SELECT COUNT(*)::int AS "cnt"
          FROM "evidence_upload_operations"
          WHERE "owner_id" = ${actor.ownerId}::uuid
            AND "lease_expires_at" > CURRENT_TIMESTAMP
        `;
        if ((activeRows[0]?.cnt ?? 0) >= this.env.evidenceMaxActiveUploadsPerOwner) {
          req.resume();
          throw new EvidenceOperationException({
            status: HttpStatus.CONFLICT,
            code: 'UPLOAD_ALREADY_ACTIVE',
            message: 'Another upload operation is currently active for this owner.',
            operationId,
            evidenceId,
          });
        }

        const priorReserved = BigInt(opRow.reserved_bytes ?? 0n);
        if (priorReserved < BigInt(expectedByteSize)) {
          const needed = BigInt(expectedByteSize) - priorReserved;
          const usageRows = await tx.$queryRaw<Array<{ used: bigint; reserved: bigint }>>`
            SELECT
              (
                SELECT COALESCE(SUM("byte_size"), 0)::bigint
                FROM "evidence"
                WHERE "created_by" = ${actor.ownerId}::uuid AND "state" = 'Ready'
              ) AS "used",
              (
                SELECT COALESCE(SUM("reserved_bytes"), 0)::bigint
                FROM "evidence_upload_operations"
                WHERE "owner_id" = ${actor.ownerId}::uuid AND "reserved_bytes" > 0
              ) AS "reserved"
          `;
          const used = BigInt(usageRows[0]?.used ?? 0n);
          const reserved = BigInt(usageRows[0]?.reserved ?? 0n);
          if (used + reserved + needed > quotaLimit) {
            req.resume();
            throw new EvidenceOperationException({
              status: HttpStatus.CONFLICT,
              code: 'QUOTA_EXCEEDED',
              message: 'Owner storage quota is insufficient to retry this upload.',
              operationId,
              evidenceId,
            });
          }
        }

        const nextGen = opRow.current_generation + 1;
        const newAttemptId = crypto.randomUUID();

        await tx.$executeRaw`
          UPDATE "evidence_upload_operations"
          SET
            "status" = 'Pending'::"upload_operation_status",
            "reserved_bytes" = ${BigInt(expectedByteSize)},
            "current_generation" = ${nextGen},
            "lease_expires_at" = CURRENT_TIMESTAMP + (${leaseMs} * interval '1 millisecond'),
            "updated_at" = CURRENT_TIMESTAMP
          WHERE "id" = ${operationId}::uuid
        `;

        await tx.$executeRaw`
          UPDATE "evidence"
          SET "state" = 'Pending'::"evidence_state", "updated_at" = CURRENT_TIMESTAMP
          WHERE "id" = ${evidenceId}::uuid
            AND "state" IN ('Pending', 'Failed')
        `;

        await tx.$executeRaw`
          INSERT INTO "evidence_upload_attempts" (
            "id",
            "operation_id",
            "generation",
            "state",
            "started_at",
            "settle_after"
          ) VALUES (
            ${newAttemptId}::uuid,
            ${operationId}::uuid,
            ${nextGen},
            'InFlight'::"upload_attempt_state",
            CURRENT_TIMESTAMP,
            CURRENT_TIMESTAMP + (${settleMs} * interval '1 millisecond')
          )
        `;

        return {
          generation: nextGen,
          attemptId: newAttemptId,
        };
      });

    const heartbeat = this.startLeaseHeartbeat(operationId, generation);
    const stagingFence = this.createRetryStagingFence({
      operationId,
      evidenceId,
      mode: 'unfinished',
      expectedGeneration: generation,
    });
    try {
      let received: Awaited<ReturnType<typeof readSingleFileMultipartRequest>>;
      try {
        received = await readSingleFileMultipartRequest(req, this.tempManager, {
          allowedFields: RETRY_ALLOWED_FIELDS,
          maxFileBytes: this.env.evidenceMaxBytes,
          maxReservedBytes: this.env.evidenceMaxBytes,
          operationId,
          beforeCreateFile: stagingFence.beforeCreateFile,
          abortSignal: stagingFence.abortSignal,
          abortError: stagingFence.abortError,
        });
      } catch (err: unknown) {
        await heartbeat.stop();
        await this.markPreWriteRetryRejected(
          operationId,
          evidenceId,
          attemptId,
          generation,
          'RECEIPT_FAILED',
        );
        throw err;
      }

      try {
        let validated: Awaited<ReturnType<EvidenceValidator['validateScreenshotFile']>>;
        try {
          validated = await this.validator.validateScreenshotFile(received.tempFilePath);
        } catch (err: unknown) {
          await heartbeat.stop();
          await this.markPreWriteRetryRejected(
            operationId,
            evidenceId,
            attemptId,
            generation,
            'VALIDATION_FAILED',
          );
          throw err;
        }

        if (
          validated.sha256 !== expectedSha256 ||
          validated.byteSize !== expectedByteSize ||
          validated.mimeType !== expectedMimeType
        ) {
          await heartbeat.stop();
          await this.markPreWriteRetryRejected(
            operationId,
            evidenceId,
            attemptId,
            generation,
            'IDENTITY_MISMATCH',
          );
          throw new EvidenceOperationException({
            status: HttpStatus.CONFLICT,
            code: 'CONTENT_IDENTITY_MISMATCH',
            message: 'Retried file does not match the original upload operation.',
            operationId,
            evidenceId,
          });
        }

        return await this.executeProviderWriteAndFinalize({
          operationId,
          evidenceId,
          attemptId,
          generation,
          storageKey,
          tempFilePath: received.tempFilePath,
          expectedMimeType,
          expectedByteSize,
          expectedSha256,
          heartbeat,
        });
      } finally {
        await received.cleanup();
      }
    } finally {
      await stagingFence.release();
      await heartbeat.stop();
    }
  }

  private async markPreWriteRetryRejected(
    operationId: string,
    evidenceId: string,
    attemptId: string,
    generation: number,
    failureCode: string,
  ): Promise<void> {
    await this.prismaService.client.$transaction(async (tx) => {
      const lockedOps = await tx.$queryRaw<
        Array<{ status: string; current_generation: number; canceled_at: Date | null }>
      >`
        SELECT
          "status"::text AS "status",
          "current_generation",
          "canceled_at"
        FROM "evidence_upload_operations"
        WHERE "id" = ${operationId}::uuid
        FOR UPDATE
      `;

      await tx.$executeRaw`
        UPDATE "evidence_upload_attempts"
        SET
          "state" = 'RejectedNoCommit'::"upload_attempt_state",
          "settled_at" = CURRENT_TIMESTAMP,
          "failure_code" = ${failureCode}
        WHERE "id" = ${attemptId}::uuid
          AND "state" = 'InFlight'::"upload_attempt_state"
      `;

      const lockedOp = lockedOps[0];
      if (
        !lockedOp ||
        lockedOp.canceled_at !== null ||
        lockedOp.status === UploadOperationStatus.Completed ||
        lockedOp.status === UploadOperationStatus.DeletionPending ||
        lockedOp.status === UploadOperationStatus.Deleted ||
        lockedOp.current_generation !== generation
      ) {
        return;
      }

      const otherUnresolved = await tx.$queryRaw<Array<{ cnt: number }>>`
        SELECT COUNT(*)::int AS "cnt"
        FROM "evidence_upload_attempts"
        WHERE "operation_id" = ${operationId}::uuid
          AND (
            "state" IN ('Committed', 'Uncertain', 'InFlight')
            OR "failure_code" IN (
              'PRECONDITION_412_ALREADY_COMMITTED',
              'PRECONDITION_412_LOOKUP_FAILED',
              'PRECONDITION_412_MISSING_HEAD',
              'RECONCILED_EXISTING_OBJECT',
              'INTEGRITY_MISMATCH'
            )
          )
      `;
      const shouldReleaseQuota = (otherUnresolved[0]?.cnt ?? 0) === 0;

      if (shouldReleaseQuota) {
        await tx.$executeRaw`
          UPDATE "evidence_upload_operations"
          SET
            "status" = 'Failed'::"upload_operation_status",
            "lease_expires_at" = NULL,
            "reserved_bytes" = 0,
            "updated_at" = CURRENT_TIMESTAMP
          WHERE "id" = ${operationId}::uuid
            AND "current_generation" = ${generation}
            AND "canceled_at" IS NULL
            AND "status" <> 'Completed'
        `;
      } else {
        await tx.$executeRaw`
          UPDATE "evidence_upload_operations"
          SET
            "status" = 'Failed'::"upload_operation_status",
            "lease_expires_at" = NULL,
            "updated_at" = CURRENT_TIMESTAMP
          WHERE "id" = ${operationId}::uuid
            AND "current_generation" = ${generation}
            AND "canceled_at" IS NULL
            AND "status" <> 'Completed'
        `;
      }

      await tx.$executeRaw`
        UPDATE "evidence"
        SET "state" = 'Failed'::"evidence_state", "updated_at" = CURRENT_TIMESTAMP
        WHERE "id" = ${evidenceId}::uuid
          AND "state" = 'Pending'
      `;
    });
  }

  private async executeProviderWriteAndFinalize(params: {
    readonly operationId: string;
    readonly evidenceId: string;
    readonly attemptId: string;
    readonly generation: number;
    readonly storageKey: string;
    readonly tempFilePath: string;
    readonly expectedMimeType: string;
    readonly expectedByteSize: number;
    readonly expectedSha256: string;
    readonly heartbeat: { stop: () => Promise<void> };
  }): Promise<EvidenceDto> {
    const abortController = new AbortController();
    let resolveInflight!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveInflight = resolve;
    });

    this.localInflightAttempts.set(params.attemptId, {
      operationId: params.operationId,
      abortController,
      settledPromise,
    });

    let providerFileId: string;
    try {
      const preWriteOp = await this.prismaService.client.evidenceUploadOperation.findUnique({
        where: { id: params.operationId },
        select: { canceledAt: true, currentGeneration: true },
      });

      if (
        !preWriteOp ||
        preWriteOp.canceledAt !== null ||
        preWriteOp.currentGeneration !== params.generation
      ) {
        await params.heartbeat.stop();
        await this.prismaService.client.$executeRaw`
          UPDATE "evidence_upload_attempts"
          SET
            "state" = 'RejectedNoCommit'::"upload_attempt_state",
            "settled_at" = CURRENT_TIMESTAMP,
            "failure_code" = 'CANCELED_BEFORE_WRITE'
          WHERE "id" = ${params.attemptId}::uuid
            AND "state" = 'InFlight'::"upload_attempt_state"
        `;
        throw new EvidenceOperationException({
          status: HttpStatus.CONFLICT,
          code: 'UPLOAD_CANCELED',
          message: 'Upload operation was canceled or superseded before storage write.',
          operationId: params.operationId,
          evidenceId: params.evidenceId,
        });
      }

      let reconciledExisting = false;
      if (params.generation > 1) {
        let locatedBeforePut: StoredFile | null;
        try {
          locatedBeforePut = await this.storage.locate(params.storageKey, {
            signal: abortController.signal,
          });
        } catch {
          await params.heartbeat.stop();
          await this.markPreWriteRetryRejected(
            params.operationId,
            params.evidenceId,
            params.attemptId,
            params.generation,
            'PRE_WRITE_LOOKUP_FAILED',
          );
          throw new EvidenceOperationException({
            status: HttpStatus.SERVICE_UNAVAILABLE,
            code: 'STORAGE_UNAVAILABLE',
            message:
              'Evidence storage lookup failed before retrying upload. Retry or discard this operation.',
            operationId: params.operationId,
            evidenceId: params.evidenceId,
            state: EvidenceState.Failed,
          });
        }
        if (locatedBeforePut !== null) {
          if (
            locatedBeforePut.sha256 !== params.expectedSha256 ||
            locatedBeforePut.byteSize !== params.expectedByteSize
          ) {
            await params.heartbeat.stop();
            await this.recordAttemptOutcomeAndDormantFail({
              operationId: params.operationId,
              evidenceId: params.evidenceId,
              attemptId: params.attemptId,
              generation: params.generation,
              attemptState: UploadAttemptState.RejectedNoCommit,
              failureCode: 'INTEGRITY_MISMATCH',
              canReleaseQuotaIfAlone: false,
            });
            throw new EvidenceOperationException({
              status: HttpStatus.CONFLICT,
              code: 'STORAGE_INTEGRITY_CONFLICT',
              message:
                'Stored object metadata did not match expected SHA-256 and byte size; item retained for reconciliation.',
              operationId: params.operationId,
              evidenceId: params.evidenceId,
              state: EvidenceState.Failed,
            });
          }
          providerFileId = locatedBeforePut.providerFileId;
          reconciledExisting = true;
          await this.settleReconciledExistingAttempt(
            params.operationId,
            params.attemptId,
            params.generation,
            'RECONCILED_EXISTING_OBJECT',
          );
        } else {
          const priorUncertain = await this.prismaService.client.$queryRaw<
            Array<{ cnt: number }>
          >`
            SELECT COUNT(*)::int AS "cnt"
            FROM "evidence_upload_attempts"
            WHERE "operation_id" = ${params.operationId}::uuid
              AND "id" <> ${params.attemptId}::uuid
              AND "state" = 'Uncertain'
          `;
          if ((priorUncertain[0]?.cnt ?? 0) > 0) {
            await params.heartbeat.stop();
            await this.recordAttemptOutcomeAndDormantFail({
              operationId: params.operationId,
              evidenceId: params.evidenceId,
              attemptId: params.attemptId,
              generation: params.generation,
              attemptState: UploadAttemptState.RejectedNoCommit,
              failureCode: 'PRIOR_ATTEMPT_UNCERTAIN',
              canReleaseQuotaIfAlone: false,
            });
            throw new EvidenceOperationException({
              status: HttpStatus.SERVICE_UNAVAILABLE,
              code: 'STORAGE_WRITE_OUTCOME_UNCERTAIN',
              message:
                'A previous upload attempt still has an uncertain storage outcome. Wait for reconciliation or upload a new screenshot instead.',
              operationId: params.operationId,
              evidenceId: params.evidenceId,
              state: EvidenceState.Failed,
            });
          }
        }
      }

      if (!reconciledExisting) {
        const readStream = fs.createReadStream(params.tempFilePath);
        try {
          const stored = await this.storage.putOnce(
            params.storageKey,
            readStream,
            params.expectedMimeType,
            params.expectedSha256,
            {
              byteSize: params.expectedByteSize,
              signal: abortController.signal,
            },
          );

          if (
            stored.sha256 !== params.expectedSha256 ||
            (stored.byteSize !== null && stored.byteSize !== params.expectedByteSize)
          ) {
            await params.heartbeat.stop();
            await this.recordAttemptOutcomeAndDormantFail({
              operationId: params.operationId,
              evidenceId: params.evidenceId,
              attemptId: params.attemptId,
              generation: params.generation,
              attemptState: UploadAttemptState.Committed,
              failureCode: 'INTEGRITY_MISMATCH',
              canReleaseQuotaIfAlone: false,
            });
            throw new EvidenceOperationException({
              status: HttpStatus.CONFLICT,
              code: 'STORAGE_INTEGRITY_CONFLICT',
              message:
                'Stored object metadata did not match expected SHA-256 and byte size; item retained for reconciliation.',
              operationId: params.operationId,
              evidenceId: params.evidenceId,
              state: EvidenceState.Failed,
            });
          }

          providerFileId = stored.providerFileId;
          await this.prismaService.client.$executeRaw`
            UPDATE "evidence_upload_attempts"
            SET
              "state" = 'Committed'::"upload_attempt_state",
              "settled_at" = COALESCE("settled_at", CURRENT_TIMESTAMP)
            WHERE "id" = ${params.attemptId}::uuid
              AND "state" IN ('InFlight', 'Uncertain')
          `;
        } catch (error: unknown) {
          readStream.destroy();

          if (error instanceof EvidenceOperationException) {
            throw error;
          }

          if (error instanceof StoragePreconditionFailedError) {
            let located: StoredFile | null;
            try {
              located = await this.storage.locate(params.storageKey, {
                signal: abortController.signal,
              });
            } catch {
              // HTTP 412 on If-None-Match: * proves this attempt did not write; only the existing
              // object's metadata is temporarily unreadable, so settle this attempt RejectedNoCommit
              // while retaining quota and leaving any prior Committed/Uncertain attempt intact.
              await params.heartbeat.stop();
              await this.recordAttemptOutcomeAndDormantFail({
                operationId: params.operationId,
                evidenceId: params.evidenceId,
                attemptId: params.attemptId,
                generation: params.generation,
                attemptState: UploadAttemptState.RejectedNoCommit,
                failureCode: 'PRECONDITION_412_LOOKUP_FAILED',
                canReleaseQuotaIfAlone: false,
              });
              throw new EvidenceOperationException({
                status: HttpStatus.SERVICE_UNAVAILABLE,
                code: 'STORAGE_UNAVAILABLE',
                message:
                  'Storage reported a conditional conflict and follow-up lookup failed. Retry or reconcile.',
                operationId: params.operationId,
                evidenceId: params.evidenceId,
                state: EvidenceState.Failed,
              });
            }
            if (!located) {
              // HTTP 412 proves this attempt did not write, but missing HEAD metadata cannot
              // establish Ready or release quota.
              await params.heartbeat.stop();
              await this.recordAttemptOutcomeAndDormantFail({
                operationId: params.operationId,
                evidenceId: params.evidenceId,
                attemptId: params.attemptId,
                generation: params.generation,
                attemptState: UploadAttemptState.RejectedNoCommit,
                failureCode: 'PRECONDITION_412_MISSING_HEAD',
                canReleaseQuotaIfAlone: false,
              });
              throw new EvidenceOperationException({
                status: HttpStatus.SERVICE_UNAVAILABLE,
                code: 'STORAGE_UNAVAILABLE',
                message:
                  'Storage reported a conditional conflict without readable metadata. Retry or reconcile.',
                operationId: params.operationId,
                evidenceId: params.evidenceId,
                state: EvidenceState.Failed,
              });
            }

            if (
              located.sha256 !== params.expectedSha256 ||
              located.byteSize !== params.expectedByteSize
            ) {
              await params.heartbeat.stop();
              await this.recordAttemptOutcomeAndDormantFail({
                operationId: params.operationId,
                evidenceId: params.evidenceId,
                attemptId: params.attemptId,
                generation: params.generation,
                attemptState: UploadAttemptState.RejectedNoCommit,
                failureCode: 'INTEGRITY_MISMATCH',
                canReleaseQuotaIfAlone: false,
              });
              throw new EvidenceOperationException({
                status: HttpStatus.CONFLICT,
                code: 'STORAGE_INTEGRITY_CONFLICT',
                message:
                  'Existing storage object SHA-256 or byte size mismatched the upload operation.',
                operationId: params.operationId,
                evidenceId: params.evidenceId,
                state: EvidenceState.Failed,
              });
            }

            providerFileId = located.providerFileId;
            await this.settleReconciledExistingAttempt(
              params.operationId,
              params.attemptId,
              params.generation,
              'PRECONDITION_412_ALREADY_COMMITTED',
            );
          } else if (error instanceof StorageProviderRejectedError) {
            await params.heartbeat.stop();
            await this.recordAttemptOutcomeAndDormantFail({
              operationId: params.operationId,
              evidenceId: params.evidenceId,
              attemptId: params.attemptId,
              generation: params.generation,
              attemptState: UploadAttemptState.RejectedNoCommit,
              failureCode: 'PROVIDER_REJECTED',
              canReleaseQuotaIfAlone: true,
            });
            throw new EvidenceOperationException({
              status: HttpStatus.SERVICE_UNAVAILABLE,
              code: 'STORAGE_UNAVAILABLE',
              message:
                'Evidence storage rejected the upload before commit. Retry or discard this operation.',
              operationId: params.operationId,
              evidenceId: params.evidenceId,
              state: EvidenceState.Failed,
            });
          } else {
            const code =
              error instanceof StorageUncertainWriteError ? 'UNCERTAIN_WRITE' : 'UNKNOWN_WRITE_ERROR';
            await params.heartbeat.stop();
            await this.recordAttemptOutcomeAndDormantFail({
              operationId: params.operationId,
              evidenceId: params.evidenceId,
              attemptId: params.attemptId,
              generation: params.generation,
              attemptState: UploadAttemptState.Uncertain,
              failureCode: code,
              canReleaseQuotaIfAlone: false,
            });
            throw new EvidenceOperationException({
              status: HttpStatus.SERVICE_UNAVAILABLE,
              code: 'STORAGE_UNAVAILABLE',
              message:
                'Evidence storage transfer failed with uncertain status. Retry or discard this operation.',
              operationId: params.operationId,
              evidenceId: params.evidenceId,
              state: EvidenceState.Failed,
            });
          }
        }
      }
    } finally {
      this.localInflightAttempts.delete(params.attemptId);
      resolveInflight();
    }

    // Provider write/reconciliation succeeded; stop heartbeat and finalize Ready with DB fencing.
    await params.heartbeat.stop();

    try {
      if (this.faultHooks?.onBeforeFinalizeReady) {
        await this.faultHooks.onBeforeFinalizeReady(params.operationId);
      }

      const finalized = await this.prismaService.client.$transaction(async (tx) => {
        const opRows = await tx.$queryRaw<
          Array<{
            status: string;
            current_generation: number;
            canceled_at: Date | null;
            lease_live: boolean;
          }>
        >`
          SELECT
            "status"::text AS "status",
            "current_generation",
            "canceled_at",
            ("lease_expires_at" IS NOT NULL AND "lease_expires_at" > CURRENT_TIMESTAMP) AS "lease_live"
          FROM "evidence_upload_operations"
          WHERE "id" = ${params.operationId}::uuid
          FOR UPDATE
        `;
        const opRow = opRows[0];
        if (
          !opRow ||
          opRow.canceled_at !== null ||
          opRow.status === UploadOperationStatus.DeletionPending ||
          opRow.status === UploadOperationStatus.Deleted ||
          opRow.current_generation !== params.generation ||
          !opRow.lease_live
        ) {
          throw new EvidenceOperationException({
            status: HttpStatus.CONFLICT,
            code: 'UPLOAD_FENCED',
            message:
              'Upload operation was canceled, expired, or superseded before finalization.',
            operationId: params.operationId,
            evidenceId: params.evidenceId,
          });
        }

        const updatedEvidence = await tx.evidence.update({
          where: { id: params.evidenceId },
          data: {
            state: EvidenceState.Ready,
            providerFileId: providerFileId!,
          },
        });

        await tx.$executeRaw`
          UPDATE "evidence_upload_operations"
          SET
            "status" = 'Completed'::"upload_operation_status",
            "completed_at" = CURRENT_TIMESTAMP,
            "reserved_bytes" = 0,
            "lease_expires_at" = NULL,
            "updated_at" = CURRENT_TIMESTAMP
          WHERE "id" = ${params.operationId}::uuid
            AND "current_generation" = ${params.generation}
        `;

        return updatedEvidence;
      });

      return toEvidenceDto(finalized, null);
    } catch (error: unknown) {
      if (error instanceof EvidenceOperationException) {
        throw error;
      }

      // DB finalization failed after object was uploaded: release active lease only if this attempt's
      // generation is still current, while retaining quota reservation and Pending/Failed record.
      await this.prismaService.client
        .$transaction(async (tx) => {
          const lockedOps = await tx.$queryRaw<
            Array<{ status: string; current_generation: number; canceled_at: Date | null }>
          >`
            SELECT
              "status"::text AS "status",
              "current_generation",
              "canceled_at"
            FROM "evidence_upload_operations"
            WHERE "id" = ${params.operationId}::uuid
            FOR UPDATE
          `;
          const lockedOp = lockedOps[0];
          if (
            !lockedOp ||
            lockedOp.canceled_at !== null ||
            lockedOp.status === UploadOperationStatus.Completed ||
            lockedOp.status === UploadOperationStatus.DeletionPending ||
            lockedOp.status === UploadOperationStatus.Deleted ||
            lockedOp.current_generation !== params.generation
          ) {
            return;
          }

          await tx.$executeRaw`
            UPDATE "evidence_upload_operations"
            SET
              "status" = 'Failed'::"upload_operation_status",
              "lease_expires_at" = NULL,
              "updated_at" = CURRENT_TIMESTAMP
            WHERE "id" = ${params.operationId}::uuid
              AND "current_generation" = ${params.generation}
              AND "canceled_at" IS NULL
              AND "status" <> 'Completed'
          `;
          await tx.$executeRaw`
            UPDATE "evidence"
            SET
              "state" = 'Failed'::"evidence_state",
              "updated_at" = CURRENT_TIMESTAMP
            WHERE "id" = ${params.evidenceId}::uuid
              AND "state" = 'Pending'
          `;
        })
        .catch(() => undefined);

      throw new EvidenceOperationException({
        status: HttpStatus.SERVICE_UNAVAILABLE,
        code: 'FINALIZATION_FAILED',
        message:
          'Evidence bytes were stored but database finalization failed. Retry to reconcile this operation.',
        operationId: params.operationId,
        evidenceId: params.evidenceId,
        state: EvidenceState.Failed,
      });
    }
  }

  private async recordAttemptOutcomeAndDormantFail(params: {
    readonly operationId: string;
    readonly evidenceId: string;
    readonly attemptId: string;
    readonly generation: number;
    readonly attemptState: UploadAttemptState;
    readonly failureCode: string;
    readonly canReleaseQuotaIfAlone: boolean;
  }): Promise<void> {
    await this.prismaService.client.$transaction(async (tx) => {
      const lockedOps = await tx.$queryRaw<
        Array<{ status: string; current_generation: number; canceled_at: Date | null }>
      >`
        SELECT
          "status"::text AS "status",
          "current_generation",
          "canceled_at"
        FROM "evidence_upload_operations"
        WHERE "id" = ${params.operationId}::uuid
        FOR UPDATE
      `;

      if (
        params.attemptState === UploadAttemptState.Committed ||
        params.attemptState === UploadAttemptState.RejectedNoCommit
      ) {
        await tx.$executeRaw`
          UPDATE "evidence_upload_attempts"
          SET
            "state" = ${params.attemptState}::"upload_attempt_state",
            "settled_at" = COALESCE("settled_at", CURRENT_TIMESTAMP),
            "failure_code" = COALESCE("failure_code", ${params.failureCode})
          WHERE "id" = ${params.attemptId}::uuid
            AND "state" = 'InFlight'::"upload_attempt_state"
        `;
      } else {
        await tx.$executeRaw`
          UPDATE "evidence_upload_attempts"
          SET
            "state" = ${params.attemptState}::"upload_attempt_state",
            "failure_code" = COALESCE("failure_code", ${params.failureCode})
          WHERE "id" = ${params.attemptId}::uuid
            AND "state" = 'InFlight'::"upload_attempt_state"
        `;
      }

      const lockedOp = lockedOps[0];
      if (
        !lockedOp ||
        lockedOp.canceled_at !== null ||
        lockedOp.status === UploadOperationStatus.Completed ||
        lockedOp.status === UploadOperationStatus.DeletionPending ||
        lockedOp.status === UploadOperationStatus.Deleted ||
        lockedOp.current_generation !== params.generation
      ) {
        return;
      }

      const unresolvedRows = await tx.$queryRaw<Array<{ cnt: number }>>`
        SELECT COUNT(*)::int AS "cnt"
        FROM "evidence_upload_attempts"
        WHERE "operation_id" = ${params.operationId}::uuid
          AND (
            "state" IN ('Committed', 'Uncertain', 'InFlight')
            OR "failure_code" IN (
              'PRECONDITION_412_ALREADY_COMMITTED',
              'PRECONDITION_412_LOOKUP_FAILED',
              'PRECONDITION_412_MISSING_HEAD',
              'RECONCILED_EXISTING_OBJECT',
              'INTEGRITY_MISMATCH'
            )
          )
      `;
      const releaseQuota =
        params.canReleaseQuotaIfAlone && (unresolvedRows[0]?.cnt ?? 0) === 0;

      if (releaseQuota) {
        await tx.$executeRaw`
          UPDATE "evidence_upload_operations"
          SET
            "status" = 'Failed'::"upload_operation_status",
            "lease_expires_at" = NULL,
            "reserved_bytes" = 0,
            "updated_at" = CURRENT_TIMESTAMP
          WHERE "id" = ${params.operationId}::uuid
            AND "current_generation" = ${params.generation}
            AND "canceled_at" IS NULL
            AND "status" <> 'Completed'
        `;
      } else {
        await tx.$executeRaw`
          UPDATE "evidence_upload_operations"
          SET
            "status" = 'Failed'::"upload_operation_status",
            "lease_expires_at" = NULL,
            "updated_at" = CURRENT_TIMESTAMP
          WHERE "id" = ${params.operationId}::uuid
            AND "current_generation" = ${params.generation}
            AND "canceled_at" IS NULL
            AND "status" <> 'Completed'
        `;
      }

      await tx.$executeRaw`
        UPDATE "evidence"
        SET
          "state" = 'Failed'::"evidence_state",
          "updated_at" = CURRENT_TIMESTAMP
        WHERE "id" = ${params.evidenceId}::uuid
          AND "state" IN ('Pending', 'Failed')
      `;
    });
  }

  public async discardUploadOperation(
    actor: AuthenticatedActor | undefined,
    rawOperationId: string,
  ): Promise<DiscardEvidenceResponseDto> {
    assertAuthorizedDomainActor(actor);
    const operationId = assertValidUuidField('operationId', rawOperationId);

    const canceledInfo = await this.prismaService.client.$transaction(async (tx) => {
      const opRows = await tx.$queryRaw<
        Array<{
          id: string;
          owner_id: string;
          evidence_id: string | null;
          storage_key: string;
          status: string;
          current_generation: number;
          canceled_at: Date | null;
          validated_byte_size: number | null;
        }>
      >`
        SELECT
          "id",
          "owner_id",
          "evidence_id",
          "storage_key",
          "status"::text AS "status",
          "current_generation",
          "canceled_at",
          "validated_byte_size"
        FROM "evidence_upload_operations"
        WHERE "id" = ${operationId}::uuid
        FOR UPDATE
      `;

      const opRow = opRows[0];
      if (!opRow || opRow.owner_id !== actor.ownerId || !opRow.evidence_id) {
        throw new NotFoundException();
      }

      const evRows = await tx.$queryRaw<Array<{ id: string; state: string }>>`
        SELECT "id", "state"::text AS "state"
        FROM "evidence"
        WHERE "id" = ${opRow.evidence_id}::uuid
        FOR UPDATE
      `;
      const evRow = evRows[0];
      if (!evRow) {
        throw new NotFoundException();
      }

      if (
        opRow.status === UploadOperationStatus.Completed ||
        evRow.state === EvidenceState.Ready
      ) {
        throw new EvidenceOperationException({
          status: HttpStatus.CONFLICT,
          code: 'EVIDENCE_ALREADY_READY',
          message: 'Ready evidence cannot be discarded through unfinished-upload discard.',
          operationId,
          evidenceId: evRow.id,
        });
      }

      if (
        opRow.status === UploadOperationStatus.Deleted &&
        evRow.state === EvidenceState.Deleted
      ) {
        return {
          alreadyDeleted: true,
          evidenceId: evRow.id,
          storageKey: opRow.storage_key,
          expectedGeneration: opRow.current_generation,
        };
      }

      const unresolvedAttempts = await tx.$queryRaw<Array<{ cnt: number }>>`
        SELECT COUNT(*)::int AS "cnt"
        FROM "evidence_upload_attempts"
        WHERE "operation_id" = ${operationId}::uuid
          AND (
            "state" IN ('InFlight', 'Uncertain', 'Committed')
            OR "failure_code" IN (
              'PRECONDITION_412_ALREADY_COMMITTED',
              'PRECONDITION_412_LOOKUP_FAILED',
              'PRECONDITION_412_MISSING_HEAD',
              'RECONCILED_EXISTING_OBJECT',
              'INTEGRITY_MISMATCH'
            )
          )
      `;
      const retainBytes =
        (unresolvedAttempts[0]?.cnt ?? 0) > 0 ? BigInt(opRow.validated_byte_size ?? 0) : 0n;
      const nextGeneration =
        opRow.status === UploadOperationStatus.DeletionPending && opRow.canceled_at !== null
          ? opRow.current_generation
          : opRow.current_generation + 1;

      await tx.$executeRaw`
        UPDATE "evidence_upload_operations"
        SET
          "status" = 'DeletionPending'::"upload_operation_status",
          "canceled_at" = COALESCE("canceled_at", CURRENT_TIMESTAMP),
          "current_generation" = ${nextGeneration},
          "lease_expires_at" = NULL,
          "reserved_bytes" = CASE
            WHEN "reserved_bytes" > 0 THEN "reserved_bytes"
            ELSE ${retainBytes}
          END,
          "updated_at" = CURRENT_TIMESTAMP
        WHERE "id" = ${operationId}::uuid
          AND "current_generation" = ${opRow.current_generation}
      `;

      await tx.$executeRaw`
        UPDATE "evidence"
        SET
          "state" = 'DeletionPending'::"evidence_state",
          "updated_at" = CURRENT_TIMESTAMP
        WHERE "id" = ${evRow.id}::uuid
          AND "state" <> 'Deleted'
      `;

      return {
        alreadyDeleted: false,
        evidenceId: evRow.id,
        storageKey: opRow.storage_key,
        expectedGeneration: nextGeneration,
      };
    });

    if (canceledInfo.alreadyDeleted) {
      return {
        operationId,
        evidenceId: canceledInfo.evidenceId,
        state: 'Deleted',
        quotaReleased: true,
      };
    }

    // Signal local in-flight attempts for this operation and wait up to configured grace period.
    const matchingLocal: LocalInflightAttempt[] = [];
    for (const entry of this.localInflightAttempts.values()) {
      if (entry.operationId === operationId) {
        entry.abortController.abort();
        matchingLocal.push(entry);
      }
    }

    if (matchingLocal.length > 0 && this.env.evidenceDiscardAwaitInflightMs > 0) {
      await Promise.race([
        Promise.allSettled(matchingLocal.map((m) => m.settledPromise)),
        new Promise((resolve) => setTimeout(resolve, this.env.evidenceDiscardAwaitInflightMs)),
      ]);
    }

    const settled = await this.trySettleDeletionPendingOperation(
      operationId,
      canceledInfo.evidenceId,
      canceledInfo.storageKey,
      canceledInfo.expectedGeneration,
    );
    return {
      operationId: settled.operationId,
      evidenceId: settled.evidenceId,
      state: settled.state,
      quotaReleased: settled.quotaReleased,
    };
  }

  public async getEvidenceDeletionImpact(
    actor: AuthenticatedActor | undefined,
    rawEvidenceId: string,
  ): Promise<EvidenceDeletionImpactDto> {
    assertAuthorizedDomainActor(actor);
    const evidenceId = assertValidUuidField('evidenceId', rawEvidenceId).toLowerCase();

    const row = await this.prismaService.client.evidence.findFirst({
      where: {
        id: evidenceId,
        createdBy: actor.ownerId,
      },
      select: {
        id: true,
        projectId: true,
        state: true,
        title: true,
        deletedAt: true,
        uploadOperation: { select: { id: true } },
      },
    });
    if (!row) {
      throw new NotFoundException();
    }

    if (row.state === EvidenceState.Pending || row.state === EvidenceState.Failed) {
      throw new EvidenceOperationException({
        status: HttpStatus.CONFLICT,
        code: 'EVIDENCE_NOT_READY_FOR_DELETION',
        message: 'Unfinished uploads must be discarded via the upload-discard action.',
        operationId: row.uploadOperation?.id,
        evidenceId: row.id,
        state: row.state,
      });
    }

    const impactRows = await this.prismaService.client.$queryRaw<Array<{ cnt: number }>>`
      SELECT COUNT(DISTINCT "finding_id")::int AS "cnt"
      FROM "evidence_links"
      WHERE "evidence_id" = ${row.id}::uuid
        AND "project_id" = ${row.projectId}::uuid
    `;
    const affectedFindingCount = impactRows[0]?.cnt ?? 0;

    return {
      evidenceId: row.id,
      projectId: row.projectId,
      state: row.state as 'Ready' | 'DeletionPending' | 'Deleted',
      title: row.state === EvidenceState.Deleted ? null : row.title,
      affectedFindingCount,
      affectedObservationCount: 0,
      affectedRetestCount: 0,
      canDelete:
        row.state === EvidenceState.Ready || row.state === EvidenceState.DeletionPending,
      deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
    };
  }

  private async insertSyntheticDeletionPendingOperation(
    tx: Prisma.TransactionClient,
    ownerId: string,
    evRow: {
      readonly id: string;
      readonly project_id: string;
      readonly storage_key: string | null;
      readonly mime_type: string | null;
      readonly byte_size: number | null;
      readonly sha256: string | null;
    },
  ): Promise<{
    id: string;
    owner_id: string;
    storage_key: string;
    status: string;
    current_generation: number;
    canceled_at: Date | null;
    validated_byte_size: number | null;
  }> {
    const newOpId = crypto.randomUUID();
    const syntheticStorageKey = evRow.storage_key ?? `evidence/${newOpId}`;
    const retainBytes = BigInt(evRow.byte_size ?? 0);
    await tx.$executeRaw`
      INSERT INTO "evidence_upload_operations" (
        "id",
        "evidence_id",
        "owner_id",
        "project_id",
        "storage_key",
        "status",
        "reserved_bytes",
        "validated_mime_type",
        "validated_byte_size",
        "validated_sha256",
        "current_generation",
        "lease_expires_at",
        "canceled_at",
        "completed_at",
        "deleted_at",
        "created_at",
        "updated_at"
      ) VALUES (
        ${newOpId}::uuid,
        ${evRow.id}::uuid,
        ${ownerId}::uuid,
        ${evRow.project_id}::uuid,
        ${syntheticStorageKey},
        'DeletionPending'::"upload_operation_status",
        ${retainBytes},
        ${evRow.mime_type},
        ${evRow.byte_size},
        ${evRow.sha256},
        1,
        NULL,
        CURRENT_TIMESTAMP,
        NULL,
        NULL,
        CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP
      )
    `;
    return {
      id: newOpId,
      owner_id: ownerId,
      storage_key: syntheticStorageKey,
      status: UploadOperationStatus.DeletionPending,
      current_generation: 1,
      canceled_at: new Date(),
      validated_byte_size: evRow.byte_size,
    };
  }

  public async deleteEvidence(
    actor: AuthenticatedActor | undefined,
    rawEvidenceId: string,
    input: DeleteEvidenceDto,
  ): Promise<DeleteEvidenceResponseDto> {
    assertAuthorizedDomainActor(actor);
    const evidenceId = assertValidUuidField('evidenceId', rawEvidenceId).toLowerCase();
    const expectedProjectId = assertValidUuidField('projectId', input.projectId).toLowerCase();
    const countFields: Array<readonly [string, number | undefined]> = [
      ['expectedFindingCount', input.expectedFindingCount],
      ['expectedObservationCount', input.expectedObservationCount],
      ['expectedRetestCount', input.expectedRetestCount],
    ];
    for (const [field, value] of countFields) {
      if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
        throw new RequestValidationException([
          {
            field,
            issues: ['Expected impact counts must be non-negative integers.'],
          },
        ]);
      }
    }

    // Lock upload operation (when present) before evidence to preserve global lock ordering
    // with discardUploadOperation and serialize against FindingsService FOR SHARE on evidence.
    const prepared = await this.prismaService.client.$transaction(async (tx) => {
      const opRows = await tx.$queryRaw<
        Array<{
          id: string;
          owner_id: string;
          storage_key: string;
          status: string;
          current_generation: number;
          canceled_at: Date | null;
          validated_byte_size: number | null;
        }>
      >`
        SELECT
          "id",
          "owner_id",
          "storage_key",
          "status"::text AS "status",
          "current_generation",
          "canceled_at",
          "validated_byte_size"
        FROM "evidence_upload_operations"
        WHERE "evidence_id" = ${evidenceId}::uuid
        FOR UPDATE
      `;
      let opRow = opRows[0] ?? null;

      const evRows = await tx.$queryRaw<
        Array<{
          id: string;
          project_id: string;
          created_by: string;
          state: string;
          storage_key: string | null;
          provider_file_id: string | null;
          mime_type: string | null;
          byte_size: number | null;
          sha256: string | null;
          deleted_at: Date | null;
        }>
      >`
        SELECT
          "id",
          "project_id",
          "created_by",
          "state"::text AS "state",
          "storage_key",
          "provider_file_id",
          "mime_type",
          "byte_size",
          "sha256",
          "deleted_at"
        FROM "evidence"
        WHERE "id" = ${evidenceId}::uuid
        FOR UPDATE
      `;
      const evRow = evRows[0];
      if (!evRow || evRow.created_by !== actor.ownerId || evRow.project_id !== expectedProjectId) {
        throw new NotFoundException();
      }
      if (opRow && opRow.owner_id !== actor.ownerId) {
        throw new NotFoundException();
      }

      const impactRows = await tx.$queryRaw<Array<{ cnt: number }>>`
        SELECT COUNT(DISTINCT "finding_id")::int AS "cnt"
        FROM "evidence_links"
        WHERE "evidence_id" = ${evRow.id}::uuid
          AND "project_id" = ${evRow.project_id}::uuid
      `;
      const affectedFindingCount = impactRows[0]?.cnt ?? 0;

      if (evRow.state === EvidenceState.Deleted) {
        return {
          alreadyDeleted: true as const,
          operationId: opRow?.id ?? null,
          evidenceId: evRow.id,
          projectId: evRow.project_id,
          deletedAt: evRow.deleted_at ? evRow.deleted_at.toISOString() : null,
          affectedFindingCount,
        };
      }

      if (evRow.state === EvidenceState.Pending || evRow.state === EvidenceState.Failed) {
        throw new EvidenceOperationException({
          status: HttpStatus.CONFLICT,
          code: 'EVIDENCE_NOT_READY_FOR_DELETION',
          message: 'Unfinished uploads must be discarded via the upload-discard action.',
          operationId: opRow?.id,
          evidenceId: evRow.id,
          state: evRow.state,
        });
      }

      if (evRow.state === EvidenceState.Ready) {
        if (
          input.expectedFindingCount === undefined ||
          input.expectedObservationCount === undefined ||
          input.expectedRetestCount === undefined
        ) {
          throw new RequestValidationException([
            {
              field: 'expectedFindingCount',
              issues: ['Expected impact counts are required to confirm Ready evidence deletion.'],
            },
          ]);
        }

        if (
          input.expectedFindingCount !== affectedFindingCount ||
          input.expectedObservationCount !== 0 ||
          input.expectedRetestCount !== 0
        ) {
          throw new EvidenceDeletionImpactConflictException({
            evidenceId: evRow.id,
            projectId: evRow.project_id,
            affectedFindingCount,
            affectedObservationCount: 0,
            affectedRetestCount: 0,
          });
        }

        const retainBytes = BigInt(opRow?.validated_byte_size ?? evRow.byte_size ?? 0);

        if (opRow) {
          const nextGeneration = opRow.current_generation + 1;
          await tx.$executeRaw`
            UPDATE "evidence_upload_operations"
            SET
              "status" = 'DeletionPending'::"upload_operation_status",
              "canceled_at" = COALESCE("canceled_at", CURRENT_TIMESTAMP),
              "current_generation" = ${nextGeneration},
              "lease_expires_at" = NULL,
              "reserved_bytes" = CASE
                WHEN "reserved_bytes" > 0 THEN "reserved_bytes"
                ELSE ${retainBytes}
              END,
              "updated_at" = CURRENT_TIMESTAMP
            WHERE "id" = ${opRow.id}::uuid
              AND "current_generation" = ${opRow.current_generation}
          `;
          opRow = {
            ...opRow,
            status: UploadOperationStatus.DeletionPending,
            current_generation: nextGeneration,
          };
        } else {
          opRow = await this.insertSyntheticDeletionPendingOperation(tx, actor.ownerId, evRow);
        }

        await tx.$executeRaw`
          UPDATE "evidence"
          SET
            "state" = 'DeletionPending'::"evidence_state",
            "updated_at" = CURRENT_TIMESTAMP
          WHERE "id" = ${evRow.id}::uuid
            AND "state" = 'Ready'
        `;
      } else if (!opRow) {
        opRow = await this.insertSyntheticDeletionPendingOperation(tx, actor.ownerId, evRow);
      }

      return {
        alreadyDeleted: false as const,
        operationId: opRow.id,
        evidenceId: evRow.id,
        projectId: evRow.project_id,
        storageKey: opRow.storage_key,
        providerFileId: evRow.provider_file_id,
        expectedGeneration: opRow.current_generation,
        affectedFindingCount,
      };
    });

    if (prepared.alreadyDeleted) {
      return {
        operationId: prepared.operationId,
        evidenceId: prepared.evidenceId,
        projectId: prepared.projectId,
        state: 'Deleted',
        quotaReleased: true,
        deletedAt: prepared.deletedAt,
        affectedFindingCount: prepared.affectedFindingCount,
        affectedObservationCount: 0,
        affectedRetestCount: 0,
      };
    }

    const matchingLocal: LocalInflightAttempt[] = [];
    for (const entry of this.localInflightAttempts.values()) {
      if (entry.operationId === prepared.operationId) {
        entry.abortController.abort();
        matchingLocal.push(entry);
      }
    }
    if (matchingLocal.length > 0 && this.env.evidenceDiscardAwaitInflightMs > 0) {
      await Promise.race([
        Promise.allSettled(matchingLocal.map((m) => m.settledPromise)),
        new Promise((resolve) => setTimeout(resolve, this.env.evidenceDiscardAwaitInflightMs)),
      ]);
    }

    const settled = await this.trySettleDeletionPendingOperation(
      prepared.operationId,
      prepared.evidenceId,
      prepared.storageKey,
      prepared.expectedGeneration,
      prepared.providerFileId,
    );

    return {
      operationId: settled.operationId,
      evidenceId: settled.evidenceId,
      projectId: prepared.projectId,
      state: settled.state,
      quotaReleased: settled.quotaReleased,
      deletedAt: settled.deletedAt,
      affectedFindingCount: prepared.affectedFindingCount,
      affectedObservationCount: 0,
      affectedRetestCount: 0,
    };
  }

  private async settleReconciledExistingAttempt(
    operationId: string,
    attemptId: string,
    generation: number,
    failureCode: string,
  ): Promise<void> {
    // Reconciling an already-stored object (via pre-PUT locate or HTTP 412) proves this retry
    // attempt did not commit the write. Lock the operation row first (matching global lock order),
    // mark this attempt RejectedNoCommit, then promote only an earlier generation (< generation)
    // when it is the sole remaining non-RejectedNoCommit attempt across the entire operation.
    await this.prismaService.client.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT "id"
        FROM "evidence_upload_operations"
        WHERE "id" = ${operationId}::uuid
        FOR UPDATE
      `;

      await tx.$executeRaw`
        UPDATE "evidence_upload_attempts"
        SET
          "state" = 'RejectedNoCommit'::"upload_attempt_state",
          "settled_at" = COALESCE("settled_at", CURRENT_TIMESTAMP),
          "failure_code" = COALESCE("failure_code", ${failureCode})
        WHERE "id" = ${attemptId}::uuid
          AND "state" = 'InFlight'::"upload_attempt_state"
      `;

      await tx.$executeRaw`
        UPDATE "evidence_upload_attempts"
        SET
          "state" = 'Committed'::"upload_attempt_state",
          "settled_at" = COALESCE("settled_at", CURRENT_TIMESTAMP)
        WHERE "operation_id" = ${operationId}::uuid
          AND "id" <> ${attemptId}::uuid
          AND "generation" < ${generation}
          AND "state" IN ('InFlight', 'Uncertain')
          AND (
            SELECT COUNT(*)::int
            FROM "evidence_upload_attempts"
            WHERE "operation_id" = ${operationId}::uuid
              AND "state" <> 'RejectedNoCommit'
          ) = 1
      `;
    });
  }

  private async canSettleDeletionPendingAttempts(
    operationId: string,
    storageKey: string,
    dryRun: boolean,
  ): Promise<boolean> {
    if (this.hasLocalInflightAttempt(operationId)) {
      return false;
    }

    // Cleanup requires positive proof that no tracked write can still commit:
    // (a) every tracked attempt recorded RejectedNoCommit or Committed (unsettled === 0), or
    // (b) a single non-RejectedNoCommit attempt exists (unsettled === 1 && committed === 0) and
    //     storage.locate observes the object at evidence/<operationId>, proving that sole
    //     If-None-Match: * write already committed. Timeouts, restarts, --force-settle-orphaned,
    //     and empty HEAD (locate === null) never settle an InFlight or Uncertain write.
    const counts = await this.prismaService.client.$queryRaw<
      Array<{ unsettled_cnt: number; committed_cnt: number }>
    >`
      SELECT
        COUNT(*) FILTER (WHERE "state" IN ('InFlight', 'Uncertain'))::int AS "unsettled_cnt",
        COUNT(*) FILTER (WHERE "state" = 'Committed')::int AS "committed_cnt"
      FROM "evidence_upload_attempts"
      WHERE "operation_id" = ${operationId}::uuid
    `;
    const unsettledCnt = counts[0]?.unsettled_cnt ?? 0;
    const committedCnt = counts[0]?.committed_cnt ?? 0;

    if (unsettledCnt === 0) {
      return true;
    }

    if (unsettledCnt === 1 && committedCnt === 0) {
      try {
        const existing = await this.storage.locate(storageKey);
        if (existing === null) {
          return false;
        }
        if (!dryRun) {
          await this.prismaService.client.$executeRaw`
            UPDATE "evidence_upload_attempts"
            SET
              "state" = 'Committed'::"upload_attempt_state",
              "settled_at" = COALESCE("settled_at", CURRENT_TIMESTAMP),
              "failure_code" = COALESCE("failure_code", 'LATE_WRITE_OBSERVED_ON_CLEANUP')
            WHERE "operation_id" = ${operationId}::uuid
              AND "state" IN ('InFlight', 'Uncertain')
              AND (
                SELECT COUNT(*)::int
                FROM "evidence_upload_attempts"
                WHERE "operation_id" = ${operationId}::uuid
                  AND "state" <> 'RejectedNoCommit'
              ) = 1
          `;
        }
        return true;
      } catch {
        return false;
      }
    }

    return false;
  }

  private async trySettleDeletionPendingOperation(
    operationId: string,
    evidenceId: string,
    storageKey: string,
    expectedGeneration: number,
    providerFileId?: string | null,
  ): Promise<DiscardEvidenceResponseDto & { readonly deletedAt: string | null }> {
    const canSettle = await this.canSettleDeletionPendingAttempts(operationId, storageKey, false);
    if (!canSettle) {
      return {
        operationId,
        evidenceId,
        state: 'DeletionPending',
        quotaReleased: false,
        deletedAt: null,
      };
    }

    if (await this.hasActiveStagingLease(operationId)) {
      return {
        operationId,
        evidenceId,
        state: 'DeletionPending',
        quotaReleased: false,
        deletedAt: null,
      };
    }

    let resolvedProviderFileId = providerFileId ?? null;
    if (providerFileId === undefined) {
      const evRows = await this.prismaService.client.$queryRaw<
        Array<{ provider_file_id: string | null }>
      >`
        SELECT "provider_file_id"
        FROM "evidence"
        WHERE "id" = ${evidenceId}::uuid
      `;
      resolvedProviderFileId = evRows[0]?.provider_file_id ?? null;
    }

    try {
      const tempRemoved = await this.tempManager.removeForOperation(operationId);
      if (!tempRemoved) {
        return {
          operationId,
          evidenceId,
          state: 'DeletionPending',
          quotaReleased: false,
          deletedAt: null,
        };
      }
      await this.storage.delete(storageKey);
      const stillPresent = await this.storage.locate(storageKey);
      if (stillPresent !== null) {
        return {
          operationId,
          evidenceId,
          state: 'DeletionPending',
          quotaReleased: false,
          deletedAt: null,
        };
      }
      if (resolvedProviderFileId && resolvedProviderFileId !== storageKey) {
        await this.storage.delete(resolvedProviderFileId);
        const providerStillPresent = await this.storage.locate(resolvedProviderFileId);
        if (providerStillPresent !== null) {
          return {
            operationId,
            evidenceId,
            state: 'DeletionPending',
            quotaReleased: false,
            deletedAt: null,
          };
        }
      }
    } catch {
      return {
        operationId,
        evidenceId,
        state: 'DeletionPending',
        quotaReleased: false,
        deletedAt: null,
      };
    }

    const settledOutcome = await this.prismaService.client.$transaction(async (tx) => {
      const lockedOps = await tx.$queryRaw<
        Array<{ status: string; current_generation: number; deleted_at: Date | null }>
      >`
        SELECT "status"::text AS "status", "current_generation", "deleted_at"
        FROM "evidence_upload_operations"
        WHERE "id" = ${operationId}::uuid
        FOR UPDATE
      `;
      const lockedOp = lockedOps[0];
      if (!lockedOp) {
        return { settled: false as const, deletedAt: null };
      }
      if (lockedOp.status === UploadOperationStatus.Deleted) {
        return {
          settled: true as const,
          deletedAt: lockedOp.deleted_at ? lockedOp.deleted_at.toISOString() : null,
        };
      }
      if (
        lockedOp.status !== UploadOperationStatus.DeletionPending ||
        lockedOp.current_generation !== expectedGeneration
      ) {
        return { settled: false as const, deletedAt: null };
      }

      const remainingUnsettled = await tx.$queryRaw<Array<{ cnt: number }>>`
        SELECT COUNT(*)::int AS "cnt"
        FROM "evidence_upload_attempts"
        WHERE "operation_id" = ${operationId}::uuid
          AND "state" IN ('InFlight', 'Uncertain')
      `;
      if ((remainingUnsettled[0]?.cnt ?? 0) > 0) {
        return { settled: false as const, deletedAt: null };
      }

      const activeStagingLeases = await tx.$queryRaw<Array<{ cnt: number }>>`
        SELECT COUNT(*)::int AS "cnt"
        FROM "evidence_staging_leases"
        WHERE "operation_id" = ${operationId}::uuid
          AND "lease_expires_at" > CURRENT_TIMESTAMP
      `;
      if (
        (activeStagingLeases[0]?.cnt ?? 0) > 0 ||
        this.tempManager.hasActiveFilesForOperation(operationId) ||
        (await this.tempManager.hasFilesForOperation(operationId))
      ) {
        return { settled: false as const, deletedAt: null };
      }

      await tx.$executeRaw`
        DELETE FROM "evidence_staging_leases"
        WHERE "operation_id" = ${operationId}::uuid
      `;

      const deletedRows = await tx.$queryRaw<Array<{ deleted_at: Date }>>`
        UPDATE "evidence"
        SET
          "state" = 'Deleted'::"evidence_state",
          "deleted_at" = COALESCE("deleted_at", CURRENT_TIMESTAMP),
          "session_id" = NULL,
          "title" = NULL,
          "description" = NULL,
          "source_label" = NULL,
          "tags" = ARRAY[]::TEXT[],
          "captured_at" = NULL,
          "sanitized_url" = NULL,
          "page_title" = NULL,
          "viewport" = NULL,
          "tested_browser" = NULL,
          "body" = NULL,
          "storage_key" = NULL,
          "provider_file_id" = NULL,
          "original_filename" = NULL,
          "mime_type" = NULL,
          "byte_size" = NULL,
          "sha256" = NULL,
          "pixel_width" = NULL,
          "pixel_height" = NULL,
          "updated_at" = CURRENT_TIMESTAMP
        WHERE "id" = ${evidenceId}::uuid
        RETURNING "deleted_at"
      `;

      await tx.$executeRaw`
        UPDATE "evidence_upload_operations"
        SET
          "status" = 'Deleted'::"upload_operation_status",
          "deleted_at" = COALESCE("deleted_at", CURRENT_TIMESTAMP),
          "completed_at" = NULL,
          "validated_sha256" = NULL,
          "validated_byte_size" = NULL,
          "validated_mime_type" = NULL,
          "reserved_bytes" = 0,
          "lease_expires_at" = NULL,
          "updated_at" = CURRENT_TIMESTAMP
        WHERE "id" = ${operationId}::uuid
          AND "current_generation" = ${expectedGeneration}
      `;

      return {
        settled: true as const,
        deletedAt: deletedRows[0]?.deleted_at ? deletedRows[0].deleted_at.toISOString() : null,
      };
    });

    if (!settledOutcome.settled) {
      return {
        operationId,
        evidenceId,
        state: 'DeletionPending',
        quotaReleased: false,
        deletedAt: null,
      };
    }

    return {
      operationId,
      evidenceId,
      state: 'Deleted',
      quotaReleased: true,
      deletedAt: settledOutcome.deletedAt,
    };
  }

  public async listProjectEvidence(
    actor: AuthenticatedActor | undefined,
    rawProjectId: string,
    options: ListEvidenceOptions = {},
  ): Promise<EvidenceListResponseDto> {
    assertAuthorizedDomainActor(actor);
    const projectId = assertValidUuidField('projectId', rawProjectId);
    const sessionId =
      options.sessionId !== undefined
        ? assertValidUuidField('sessionId', options.sessionId)
        : null;
    const limit = options.limit ?? EVIDENCE_LIST_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > EVIDENCE_LIST_MAX_LIMIT) {
      throw new RequestValidationException([
        { field: 'limit', issues: ['Property "limit" failed "listLimitRange" validation.'] },
      ]);
    }
    const decodedCursor =
      options.cursor !== undefined ? decodeEvidenceCursor(options.cursor) : null;

    const project = await this.prismaService.client.project.findUnique({
      where: { id: projectId },
      select: { id: true },
    });
    if (!project) {
      throw new NotFoundException();
    }

    if (sessionId !== null) {
      const session = await this.prismaService.client.testSession.findFirst({
        where: { id: sessionId, projectId },
        select: { id: true },
      });
      if (!session) {
        throw new NotFoundException();
      }
    }

    const takePlusOne = limit + 1;
    let rows: EvidenceListQueryRow[];

    if (sessionId !== null && decodedCursor !== null) {
      rows = await this.prismaService.client.$queryRaw<EvidenceListQueryRow[]>`
        SELECT
          e."id",
          op."id" AS "operationId",
          e."project_id" AS "projectId",
          e."session_id" AS "sessionId",
          e."kind",
          e."state",
          e."title",
          e."description",
          e."source_label" AS "sourceLabel",
          e."tags",
          e."captured_at" AS "capturedAt",
          e."submitted_at" AS "submittedAt",
          e."sanitized_url" AS "sanitizedUrl",
          e."page_title" AS "pageTitle",
          e."viewport",
          e."tested_browser" AS "testedBrowser",
          e."mime_type" AS "mimeType",
          e."byte_size" AS "byteSize",
          e."sha256",
          e."pixel_width" AS "pixelWidth",
          e."pixel_height" AS "pixelHeight",
          to_char(e."submitted_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "submittedAtCursor"
        FROM "evidence" e
        LEFT JOIN "evidence_upload_operations" op ON op."evidence_id" = e."id"
        WHERE e."project_id" = ${projectId}::uuid
          AND e."created_by" = ${actor.ownerId}::uuid
          AND e."session_id" = ${sessionId}::uuid
          AND e."state" <> 'Deleted'
          AND (e."submitted_at", e."id") < (${decodedCursor.submittedAt}::timestamptz, ${decodedCursor.id}::uuid)
        ORDER BY e."submitted_at" DESC, e."id" DESC
        LIMIT ${takePlusOne}
      `;
    } else if (sessionId !== null) {
      rows = await this.prismaService.client.$queryRaw<EvidenceListQueryRow[]>`
        SELECT
          e."id",
          op."id" AS "operationId",
          e."project_id" AS "projectId",
          e."session_id" AS "sessionId",
          e."kind",
          e."state",
          e."title",
          e."description",
          e."source_label" AS "sourceLabel",
          e."tags",
          e."captured_at" AS "capturedAt",
          e."submitted_at" AS "submittedAt",
          e."sanitized_url" AS "sanitizedUrl",
          e."page_title" AS "pageTitle",
          e."viewport",
          e."tested_browser" AS "testedBrowser",
          e."mime_type" AS "mimeType",
          e."byte_size" AS "byteSize",
          e."sha256",
          e."pixel_width" AS "pixelWidth",
          e."pixel_height" AS "pixelHeight",
          to_char(e."submitted_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "submittedAtCursor"
        FROM "evidence" e
        LEFT JOIN "evidence_upload_operations" op ON op."evidence_id" = e."id"
        WHERE e."project_id" = ${projectId}::uuid
          AND e."created_by" = ${actor.ownerId}::uuid
          AND e."session_id" = ${sessionId}::uuid
          AND e."state" <> 'Deleted'
        ORDER BY e."submitted_at" DESC, e."id" DESC
        LIMIT ${takePlusOne}
      `;
    } else if (decodedCursor !== null) {
      rows = await this.prismaService.client.$queryRaw<EvidenceListQueryRow[]>`
        SELECT
          e."id",
          op."id" AS "operationId",
          e."project_id" AS "projectId",
          e."session_id" AS "sessionId",
          e."kind",
          e."state",
          e."title",
          e."description",
          e."source_label" AS "sourceLabel",
          e."tags",
          e."captured_at" AS "capturedAt",
          e."submitted_at" AS "submittedAt",
          e."sanitized_url" AS "sanitizedUrl",
          e."page_title" AS "pageTitle",
          e."viewport",
          e."tested_browser" AS "testedBrowser",
          e."mime_type" AS "mimeType",
          e."byte_size" AS "byteSize",
          e."sha256",
          e."pixel_width" AS "pixelWidth",
          e."pixel_height" AS "pixelHeight",
          to_char(e."submitted_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "submittedAtCursor"
        FROM "evidence" e
        LEFT JOIN "evidence_upload_operations" op ON op."evidence_id" = e."id"
        WHERE e."project_id" = ${projectId}::uuid
          AND e."created_by" = ${actor.ownerId}::uuid
          AND e."state" <> 'Deleted'
          AND (e."submitted_at", e."id") < (${decodedCursor.submittedAt}::timestamptz, ${decodedCursor.id}::uuid)
        ORDER BY e."submitted_at" DESC, e."id" DESC
        LIMIT ${takePlusOne}
      `;
    } else {
      rows = await this.prismaService.client.$queryRaw<EvidenceListQueryRow[]>`
        SELECT
          e."id",
          op."id" AS "operationId",
          e."project_id" AS "projectId",
          e."session_id" AS "sessionId",
          e."kind",
          e."state",
          e."title",
          e."description",
          e."source_label" AS "sourceLabel",
          e."tags",
          e."captured_at" AS "capturedAt",
          e."submitted_at" AS "submittedAt",
          e."sanitized_url" AS "sanitizedUrl",
          e."page_title" AS "pageTitle",
          e."viewport",
          e."tested_browser" AS "testedBrowser",
          e."mime_type" AS "mimeType",
          e."byte_size" AS "byteSize",
          e."sha256",
          e."pixel_width" AS "pixelWidth",
          e."pixel_height" AS "pixelHeight",
          to_char(e."submitted_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "submittedAtCursor"
        FROM "evidence" e
        LEFT JOIN "evidence_upload_operations" op ON op."evidence_id" = e."id"
        WHERE e."project_id" = ${projectId}::uuid
          AND e."created_by" = ${actor.ownerId}::uuid
          AND e."state" <> 'Deleted'
        ORDER BY e."submitted_at" DESC, e."id" DESC
        LIMIT ${takePlusOne}
      `;
    }

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore
      ? encodeEvidenceCursor({
          submittedAt: pageRows[pageRows.length - 1]!.submittedAtCursor,
          id: pageRows[pageRows.length - 1]!.id,
        })
      : null;

    const items: EvidenceDto[] = pageRows.map((row) => ({
      id: row.id,
      operationId: row.state === EvidenceState.Ready ? null : row.operationId,
      projectId: row.projectId,
      sessionId: row.sessionId,
      kind: row.kind,
      state: row.state,
      title: row.title,
      description: row.description,
      sourceLabel: row.sourceLabel,
      tags: [...row.tags],
      capturedAt: row.capturedAt ? row.capturedAt.toISOString() : null,
      submittedAt: row.submittedAt.toISOString(),
      sanitizedUrl: row.sanitizedUrl,
      pageTitle: row.pageTitle,
      viewport: row.viewport,
      testedBrowser: row.testedBrowser,
      mimeType: row.mimeType,
      byteSize: row.byteSize,
      sha256: row.sha256,
      pixelWidth: row.pixelWidth,
      pixelHeight: row.pixelHeight,
      contentPath: row.state === EvidenceState.Ready ? `/api/v1/evidence/${row.id}/content` : null,
    }));

    return { items, nextCursor };
  }

  public async getEvidence(
    actor: AuthenticatedActor | undefined,
    rawEvidenceId: string,
  ): Promise<EvidenceDto> {
    assertAuthorizedDomainActor(actor);
    const evidenceId = assertValidUuidField('evidenceId', rawEvidenceId);

    const row = await this.prismaService.client.evidence.findFirst({
      where: {
        id: evidenceId,
        createdBy: actor.ownerId,
      },
      include: {
        uploadOperation: {
          select: { id: true },
        },
      },
    });

    if (!row || row.state === EvidenceState.Deleted) {
      throw new NotFoundException();
    }

    return toEvidenceDto(row, row.uploadOperation?.id ?? null);
  }

  public async openEvidenceContent(
    actor: AuthenticatedActor | undefined,
    rawEvidenceId: string,
  ): Promise<OpenedEvidenceContent> {
    assertAuthorizedDomainActor(actor);
    const evidenceId = assertValidUuidField('evidenceId', rawEvidenceId);

    const row = await this.prismaService.client.evidence.findFirst({
      where: {
        id: evidenceId,
        createdBy: actor.ownerId,
      },
    });

    if (
      !row ||
      row.state !== EvidenceState.Ready ||
      !row.providerFileId ||
      !row.mimeType ||
      row.byteSize === null
    ) {
      throw new NotFoundException();
    }

    try {
      const stream = await this.storage.read(row.providerFileId);
      return {
        mimeType: row.mimeType,
        byteSize: row.byteSize,
        stream,
      };
    } catch (error: unknown) {
      if (error instanceof StorageObjectNotFoundError) {
        throw new NotFoundException();
      }
      throw new EvidenceOperationException({
        status: HttpStatus.SERVICE_UNAVAILABLE,
        code: 'STORAGE_UNAVAILABLE',
        message: 'Stored evidence bytes are temporarily unavailable.',
        evidenceId,
      });
    }
  }

  public async getOwnerQuotaSnapshot(actor: AuthenticatedActor | undefined): Promise<{
    readonly quotaBytes: number;
    readonly usedBytes: number;
    readonly reservedBytes: number;
    readonly activeUploads: number;
  }> {
    assertAuthorizedDomainActor(actor);

    const rows = await this.prismaService.client.$queryRaw<
      Array<{ used: bigint; reserved: bigint; active: number }>
    >`
      SELECT
        (
          SELECT COALESCE(SUM("byte_size"), 0)::bigint
          FROM "evidence"
          WHERE "created_by" = ${actor.ownerId}::uuid AND "state" = 'Ready'
        ) AS "used",
        (
          SELECT COALESCE(SUM("reserved_bytes"), 0)::bigint
          FROM "evidence_upload_operations"
          WHERE "owner_id" = ${actor.ownerId}::uuid
            AND "reserved_bytes" > 0
            AND NOT ("status" = 'PreReceipt' AND "lease_expires_at" <= CURRENT_TIMESTAMP)
        ) AS "reserved",
        (
          SELECT COUNT(*)::int
          FROM "evidence_upload_operations"
          WHERE "owner_id" = ${actor.ownerId}::uuid
            AND "lease_expires_at" > CURRENT_TIMESTAMP
        ) AS "active"
    `;

    return {
      quotaBytes: this.env.evidenceQuotaBytes,
      usedBytes: Number(rows[0]?.used ?? 0n),
      reservedBytes: Number(rows[0]?.reserved ?? 0n),
      activeUploads: rows[0]?.active ?? 0,
    };
  }

  public async reconcileUnresolvedOperations(
    actor: AuthenticatedActor | undefined,
    options: ReconcileEvidenceOptions = {},
  ): Promise<ReconcileEvidenceSummary> {
    assertAuthorizedDomainActor(actor);

    const dryRun = Boolean(options.dryRun);
    const forceSettleOrphaned = Boolean(options.forceSettleOrphaned);
    const filterOperationId = options.operationId
      ? assertValidUuidField('operationId', options.operationId)
      : null;

    let prunedPreReceiptCount = 0;
    let cleanedTempFilesCount = 0;

    if (!dryRun) {
      const pruned = filterOperationId
        ? await this.prismaService.client.$executeRaw`
            DELETE FROM "evidence_upload_operations"
            WHERE "owner_id" = ${actor.ownerId}::uuid
              AND "id" = ${filterOperationId}::uuid
              AND "status" = 'PreReceipt'
              AND "lease_expires_at" <= CURRENT_TIMESTAMP
          `
        : await this.prismaService.client.$executeRaw`
            DELETE FROM "evidence_upload_operations"
            WHERE "owner_id" = ${actor.ownerId}::uuid
              AND "status" = 'PreReceipt'
              AND "lease_expires_at" <= CURRENT_TIMESTAMP
          `;
      prunedPreReceiptCount = Number(pruned);
      await this.prismaService.client.$executeRaw`
        DELETE FROM "evidence_staging_leases"
        WHERE "lease_expires_at" <= CURRENT_TIMESTAMP
      `;
      if (!filterOperationId) {
        cleanedTempFilesCount = await this.cleanupStagedUploads();
      }
    }

    const candidates = filterOperationId
      ? await this.prismaService.client.$queryRaw<
          Array<{
            id: string;
            evidence_id: string;
            storage_key: string;
            status: string;
            validated_sha256: string;
            validated_byte_size: number;
            current_generation: number;
            canceled_at: Date | null;
            lease_live: boolean;
          }>
        >`
          SELECT
            "id",
            "evidence_id",
            "storage_key",
            "status"::text AS "status",
            "validated_sha256",
            "validated_byte_size",
            "current_generation",
            "canceled_at",
            ("lease_expires_at" IS NOT NULL AND "lease_expires_at" > CURRENT_TIMESTAMP) AS "lease_live"
          FROM "evidence_upload_operations"
          WHERE "owner_id" = ${actor.ownerId}::uuid
            AND "id" = ${filterOperationId}::uuid
            AND "status" IN ('Pending', 'Failed', 'DeletionPending')
          ORDER BY "created_at" ASC
        `
      : await this.prismaService.client.$queryRaw<
          Array<{
            id: string;
            evidence_id: string;
            storage_key: string;
            status: string;
            validated_sha256: string;
            validated_byte_size: number;
            current_generation: number;
            canceled_at: Date | null;
            lease_live: boolean;
          }>
        >`
          SELECT
            "id",
            "evidence_id",
            "storage_key",
            "status"::text AS "status",
            "validated_sha256",
            "validated_byte_size",
            "current_generation",
            "canceled_at",
            ("lease_expires_at" IS NOT NULL AND "lease_expires_at" > CURRENT_TIMESTAMP) AS "lease_live"
          FROM "evidence_upload_operations"
          WHERE "owner_id" = ${actor.ownerId}::uuid
            AND "status" IN ('Pending', 'Failed', 'DeletionPending')
          ORDER BY "created_at" ASC
        `;

    const finalizedReady: string[] = [];
    const completedDeletions: string[] = [];
    const releasedDormantFailed: string[] = [];
    const integrityConflicts: string[] = [];
    const deferredUncertain: string[] = [];

    for (const op of candidates) {
      if ((op.lease_live && !forceSettleOrphaned) || this.hasLocalInflightAttempt(op.id)) {
        deferredUncertain.push(op.id);
        continue;
      }

      if (op.canceled_at !== null || op.status === UploadOperationStatus.DeletionPending) {
        if (dryRun) {
          const wouldSettle =
            !(await this.hasActiveStagingLease(op.id)) &&
            !this.tempManager.hasActiveFilesForOperation(op.id) &&
            (await this.canSettleDeletionPendingAttempts(op.id, op.storage_key, true));
          if (wouldSettle) {
            completedDeletions.push(op.id);
          } else {
            deferredUncertain.push(op.id);
          }
          continue;
        }
        const res = await this.trySettleDeletionPendingOperation(
          op.id,
          op.evidence_id,
          op.storage_key,
          op.current_generation,
        );
        if (res.state === 'Deleted') {
          completedDeletions.push(op.id);
        } else {
          deferredUncertain.push(op.id);
        }
        continue;
      }

      const located = await this.storage.locate(op.storage_key);
      if (located !== null) {
        if (
          located.sha256 !== op.validated_sha256 ||
          located.byteSize !== op.validated_byte_size
        ) {
          if (dryRun) {
            integrityConflicts.push(op.id);
            continue;
          }
          const markedConflict = await this.prismaService.client.$transaction(async (tx) => {
            const locked = await tx.$queryRaw<
              Array<{
                canceled_at: Date | null;
                status: string;
                current_generation: number;
                lease_live: boolean;
              }>
            >`
              SELECT
                "canceled_at",
                "status"::text AS "status",
                "current_generation",
                ("lease_expires_at" IS NOT NULL AND "lease_expires_at" > CURRENT_TIMESTAMP) AS "lease_live"
              FROM "evidence_upload_operations"
              WHERE "id" = ${op.id}::uuid
              FOR UPDATE
            `;
            const lockedOp = locked[0];
            if (
              !lockedOp ||
              lockedOp.canceled_at !== null ||
              lockedOp.status === UploadOperationStatus.Completed ||
              lockedOp.status === UploadOperationStatus.DeletionPending ||
              lockedOp.status === UploadOperationStatus.Deleted ||
              lockedOp.current_generation !== op.current_generation ||
              (lockedOp.lease_live && !forceSettleOrphaned)
            ) {
              return false;
            }
            await tx.$executeRaw`
              UPDATE "evidence_upload_operations"
              SET
                "status" = 'Failed'::"upload_operation_status",
                "lease_expires_at" = NULL,
                "updated_at" = CURRENT_TIMESTAMP
              WHERE "id" = ${op.id}::uuid
                AND "current_generation" = ${op.current_generation}
                AND "canceled_at" IS NULL
                AND "status" <> 'Completed'
            `;
            await tx.$executeRaw`
              UPDATE "evidence"
              SET "state" = 'Failed'::"evidence_state", "updated_at" = CURRENT_TIMESTAMP
              WHERE "id" = ${op.evidence_id}::uuid
                AND "state" IN ('Pending', 'Failed')
            `;
            return true;
          });
          if (markedConflict) {
            integrityConflicts.push(op.id);
          } else {
            deferredUncertain.push(op.id);
          }
          continue;
        }

        if (!dryRun) {
          const didFinalize = await this.prismaService.client.$transaction(async (tx) => {
            const locked = await tx.$queryRaw<
              Array<{
                canceled_at: Date | null;
                status: string;
                current_generation: number;
                lease_live: boolean;
              }>
            >`
              SELECT
                "canceled_at",
                "status"::text AS "status",
                "current_generation",
                ("lease_expires_at" IS NOT NULL AND "lease_expires_at" > CURRENT_TIMESTAMP) AS "lease_live"
              FROM "evidence_upload_operations"
              WHERE "id" = ${op.id}::uuid
              FOR UPDATE
            `;
            const lockedOp = locked[0];
            if (!lockedOp || lockedOp.canceled_at !== null) {
              return false;
            }
            if (lockedOp.status === UploadOperationStatus.Completed) {
              return true;
            }
            if (
              lockedOp.current_generation !== op.current_generation ||
              (lockedOp.lease_live && !forceSettleOrphaned)
            ) {
              return false;
            }

            await tx.$executeRaw`
              UPDATE "evidence_upload_attempts"
              SET
                "state" = 'Committed'::"upload_attempt_state",
                "settled_at" = COALESCE("settled_at", CURRENT_TIMESTAMP)
              WHERE "operation_id" = ${op.id}::uuid
                AND "generation" <= ${op.current_generation}
                AND "state" IN ('InFlight', 'Uncertain')
                AND (
                  SELECT COUNT(*)::int
                  FROM "evidence_upload_attempts"
                  WHERE "operation_id" = ${op.id}::uuid
                    AND "state" <> 'RejectedNoCommit'
                ) = 1
            `;

            await tx.evidence.update({
              where: { id: op.evidence_id },
              data: {
                state: EvidenceState.Ready,
                providerFileId: located.providerFileId,
              },
            });

            await tx.$executeRaw`
              UPDATE "evidence_upload_operations"
              SET
                "status" = 'Completed'::"upload_operation_status",
                "completed_at" = CURRENT_TIMESTAMP,
                "reserved_bytes" = 0,
                "lease_expires_at" = NULL,
                "updated_at" = CURRENT_TIMESTAMP
              WHERE "id" = ${op.id}::uuid
                AND "current_generation" = ${op.current_generation}
            `;

            return true;
          });
          if (didFinalize) {
            finalizedReady.push(op.id);
          } else {
            deferredUncertain.push(op.id);
          }
        } else {
          finalizedReady.push(op.id);
        }
        continue;
      }

      // located === null (HEAD 404): neither timeout (settle_after), restart, --force-settle-orphaned,
      // nor empty HEAD settles an InFlight, Uncertain, Committed, 412, or integrity-mismatched attempt.
      // Release reservation only when every tracked attempt definitively rejected without observing an
      // existing object or conditional conflict.
      const unsettledAttempts = await this.prismaService.client.$queryRaw<Array<{ cnt: number }>>`
        SELECT COUNT(*)::int AS "cnt"
        FROM "evidence_upload_attempts"
        WHERE "operation_id" = ${op.id}::uuid
          AND (
            "state" IN ('InFlight', 'Uncertain', 'Committed')
            OR "failure_code" IN (
              'PRECONDITION_412_ALREADY_COMMITTED',
              'PRECONDITION_412_LOOKUP_FAILED',
              'PRECONDITION_412_MISSING_HEAD',
              'RECONCILED_EXISTING_OBJECT',
              'INTEGRITY_MISMATCH'
            )
          )
      `;

      if ((unsettledAttempts[0]?.cnt ?? 0) > 0) {
        deferredUncertain.push(op.id);
        continue;
      }

      if (dryRun) {
        releasedDormantFailed.push(op.id);
        continue;
      }

      const didReleaseDormant = await this.prismaService.client.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<
          Array<{
            canceled_at: Date | null;
            status: string;
            current_generation: number;
            lease_live: boolean;
          }>
        >`
          SELECT
            "canceled_at",
            "status"::text AS "status",
            "current_generation",
            ("lease_expires_at" IS NOT NULL AND "lease_expires_at" > CURRENT_TIMESTAMP) AS "lease_live"
          FROM "evidence_upload_operations"
          WHERE "id" = ${op.id}::uuid
          FOR UPDATE
        `;
        const lockedOp = locked[0];
        if (
          !lockedOp ||
          lockedOp.canceled_at !== null ||
          lockedOp.status === UploadOperationStatus.Completed ||
          lockedOp.status === UploadOperationStatus.DeletionPending ||
          lockedOp.status === UploadOperationStatus.Deleted ||
          lockedOp.current_generation !== op.current_generation ||
          (lockedOp.lease_live && !forceSettleOrphaned)
        ) {
          return false;
        }

        const recheckUnsettled = await tx.$queryRaw<Array<{ cnt: number }>>`
          SELECT COUNT(*)::int AS "cnt"
          FROM "evidence_upload_attempts"
          WHERE "operation_id" = ${op.id}::uuid
            AND (
              "state" IN ('InFlight', 'Uncertain', 'Committed')
              OR "failure_code" IN (
                'PRECONDITION_412_ALREADY_COMMITTED',
                'PRECONDITION_412_LOOKUP_FAILED',
                'PRECONDITION_412_MISSING_HEAD',
                'RECONCILED_EXISTING_OBJECT',
                'INTEGRITY_MISMATCH'
              )
            )
        `;
        if ((recheckUnsettled[0]?.cnt ?? 0) > 0) {
          return false;
        }

        await tx.$executeRaw`
          UPDATE "evidence_upload_operations"
          SET
            "status" = 'Failed'::"upload_operation_status",
            "reserved_bytes" = 0,
            "lease_expires_at" = NULL,
            "updated_at" = CURRENT_TIMESTAMP
          WHERE "id" = ${op.id}::uuid
            AND "current_generation" = ${op.current_generation}
            AND "canceled_at" IS NULL
            AND "status" <> 'Completed'
        `;
        await tx.$executeRaw`
          UPDATE "evidence"
          SET "state" = 'Failed'::"evidence_state", "updated_at" = CURRENT_TIMESTAMP
          WHERE "id" = ${op.evidence_id}::uuid
            AND "state" = 'Pending'
        `;
        return true;
      });

      if (didReleaseDormant) {
        releasedDormantFailed.push(op.id);
      } else {
        deferredUncertain.push(op.id);
      }
    }

    return {
      inspectedOperations: candidates.length,
      finalizedReady,
      completedDeletions,
      releasedDormantFailed,
      integrityConflicts,
      deferredUncertain,
      prunedPreReceiptCount,
      cleanedTempFilesCount,
    };
  }
}
