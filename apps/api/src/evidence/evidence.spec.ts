import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { ConflictException, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedActor } from '../auth/auth.decorators';
import {
  EvidenceDeletionImpactConflictException,
  EvidenceOperationException,
  RequestValidationException,
} from '../common/http-exception.filter';
import { validateApiEnv } from '../config/env.validation';
import type { PrismaService } from '../prisma/prisma.service';
import type { EvidenceStoragePort } from './evidence-storage.port';
import { EvidenceValidator } from './evidence-validator';
import { EvidenceService } from './evidence.service';
import { FakeEvidenceStorageAdapter } from './fake-evidence-storage.adapter';
import {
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

const ACTOR: AuthenticatedActor = {
  ownerId: '11111111-2222-4333-8444-555555555555',
  loginIdentifier: 'owner@synthetic.invalid',
  timezone: 'Europe/Bratislava',
  sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
};

const PROJECT_ID = '22222222-3333-4444-8555-666666666666';
const SESSION_ID = '33333333-4444-4555-8666-777777777777';

function buildMultipartRequest(
  parts: Array<
    | { kind: 'field'; name: string; value: string }
    | { kind: 'file'; fieldName: string; filename: string; mimeType: string; bytes: Buffer }
  >,
  extraHeaders: Record<string, string> = {},
): IncomingMessage {
  const boundary = '----qaehBoundarySpec123456';
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`, 'utf8'));
    if (part.kind === 'field') {
      chunks.push(
        Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`, 'utf8'),
      );
    } else {
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${part.fieldName}"; filename="${part.filename}"\r\nContent-Type: ${part.mimeType}\r\n\r\n`,
          'utf8',
        ),
      );
      chunks.push(part.bytes);
      chunks.push(Buffer.from('\r\n', 'utf8'));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  const body = Buffer.concat(chunks);

  const stream = Readable.from([body]) as unknown as IncomingMessage;
  stream.headers = {
    'content-type': `multipart/form-data; boundary=${boundary}`,
    'content-length': String(body.length),
    ...extraHeaders,
  };
  (stream as { complete?: boolean }).complete = true;
  return stream;
}

describe('MultipartUploadReader and EvidenceService unit coverage (P1-05)', () => {
  let tmpRoot: string;
  let validPng: Buffer;
  let validSha: string;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qaeh-ev-unit-'));
    validPng = await sharp({
      create: { width: 24, height: 24, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
    })
      .png()
      .toBuffer();
    validSha = crypto.createHash('sha256').update(validPng).digest('hex');
  });

  afterAll(async () => {
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces single-file, allowed-field, byte/quota/temp caps, orphan cleanup, and disconnect cleanup in MultipartUploadReader', async () => {
    const tempDir = path.join(tmpRoot, 'mp-tmp');
    const manager = new TempUploadManager(tempDir, 1024);
    await manager.ensurePrivateDir();
    await fs.writeFile(path.join(tempDir, 'orphan.part'), 'leftover');
    expect(await manager.cleanupOrphanedFiles()).toBe(1);
    expect(await fs.readdir(tempDir)).toEqual([]);

    // Active staged files (in-process or protected DB operationId) survive cleanup while abandoned files are removed.
    const protectedOpId = '11111111-2222-4333-8444-555555555555';
    const protectedStagedName = `upload-${protectedOpId}-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.part`;
    const inProcessActivePath = path.join(tempDir, 'upload-inprocess-active.part');
    const abandonedStagedName =
      'upload-99999999-8888-4777-8666-555555555555-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.part';
    await fs.writeFile(path.join(tempDir, protectedStagedName), 'active-db');
    await fs.writeFile(inProcessActivePath, 'active-mem');
    await fs.writeFile(path.join(tempDir, abandonedStagedName), 'abandoned');
    manager.registerActiveFile(inProcessActivePath);
    expect(manager.tryIncrementActiveBytes(10)).toBe(true);
    expect(await manager.cleanupOrphanedFiles(new Set([protectedOpId]))).toBe(1);
    expect((await fs.readdir(tempDir)).sort()).toEqual(
      [protectedStagedName, 'upload-inprocess-active.part'].sort(),
    );
    manager.unregisterActiveFile(inProcessActivePath);
    manager.releaseActiveBytes(10);
    expect(await manager.cleanupOrphanedFiles()).toBe(2);
    expect(await fs.readdir(tempDir)).toEqual([]);

    // 1. Non-multipart request rejected
    const badReq = Readable.from(['{}']) as unknown as IncomingMessage;
    badReq.headers = { 'content-type': 'application/json' };
    await expect(
      readSingleFileMultipartRequest(badReq, manager, {
        allowedFields: new Set(['title']),
        maxFileBytes: 512,
        maxReservedBytes: 512,
      }),
    ).rejects.toBeInstanceOf(RequestValidationException);

    // 2. Undeclared field rejected & temp cleaned up
    const undeclaredReq = buildMultipartRequest([
      { kind: 'field', name: 'unexpectedField', value: 'bad' },
      { kind: 'file', fieldName: 'file', filename: 'a.png', mimeType: 'image/png', bytes: validPng },
    ]);
    await expect(
      readSingleFileMultipartRequest(undeclaredReq, manager, {
        allowedFields: new Set(['title']),
        maxFileBytes: 4096,
        maxReservedBytes: 4096,
      }),
    ).rejects.toBeInstanceOf(RequestValidationException);

    // 3. Multiple files rejected
    const twoFilesReq = buildMultipartRequest([
      { kind: 'file', fieldName: 'file', filename: 'a.png', mimeType: 'image/png', bytes: validPng },
      { kind: 'file', fieldName: 'file', filename: 'b.png', mimeType: 'image/png', bytes: validPng },
    ]);
    await expect(
      readSingleFileMultipartRequest(twoFilesReq, manager, {
        allowedFields: new Set(['title']),
        maxFileBytes: 4096,
        maxReservedBytes: 4096,
      }),
    ).rejects.toBeInstanceOf(RequestValidationException);

    // 4. Wrong file field name rejected
    const wrongFileFieldReq = buildMultipartRequest([
      { kind: 'file', fieldName: 'avatar', filename: 'a.png', mimeType: 'image/png', bytes: validPng },
    ]);
    await expect(
      readSingleFileMultipartRequest(wrongFileFieldReq, manager, {
        allowedFields: new Set(['title']),
        maxFileBytes: 4096,
        maxReservedBytes: 4096,
      }),
    ).rejects.toBeInstanceOf(RequestValidationException);

    // 5. Missing file rejected
    const noFileReq = buildMultipartRequest([{ kind: 'field', name: 'title', value: 'No file' }]);
    await expect(
      readSingleFileMultipartRequest(noFileReq, manager, {
        allowedFields: new Set(['title']),
        maxFileBytes: 4096,
        maxReservedBytes: 4096,
      }),
    ).rejects.toBeInstanceOf(RequestValidationException);

    // 6. Exceeds maxFileBytes -> 413
    const overMaxReq = buildMultipartRequest([
      { kind: 'file', fieldName: 'file', filename: 'a.png', mimeType: 'image/png', bytes: Buffer.alloc(600, 1) },
    ]);
    await expect(
      readSingleFileMultipartRequest(overMaxReq, manager, {
        allowedFields: new Set(),
        maxFileBytes: 200,
        maxReservedBytes: 1000,
      }),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);

    // 7. Exceeds maxReservedBytes -> 409 QUOTA_EXCEEDED
    const overQuotaReq = buildMultipartRequest([
      { kind: 'file', fieldName: 'file', filename: 'a.png', mimeType: 'image/png', bytes: Buffer.alloc(400, 1) },
    ]);
    await expect(
      readSingleFileMultipartRequest(overQuotaReq, manager, {
        allowedFields: new Set(),
        maxFileBytes: 1000,
        maxReservedBytes: 100,
      }),
    ).rejects.toBeInstanceOf(EvidenceOperationException);

    // 8. Exceeds temp directory budget -> 503 TEMP_STORAGE_FULL
    const tinyTempManager = new TempUploadManager(tempDir, 50);
    const overTempReq = buildMultipartRequest([
      { kind: 'file', fieldName: 'file', filename: 'a.png', mimeType: 'image/png', bytes: Buffer.alloc(200, 1) },
    ]);
    await expect(
      readSingleFileMultipartRequest(overTempReq, tinyTempManager, {
        allowedFields: new Set(),
        maxFileBytes: 1000,
        maxReservedBytes: 1000,
      }),
    ).rejects.toBeInstanceOf(EvidenceOperationException);

    // 9. Aborted / disconnected stream cleans up partial temp file
    const abortedPass = new PassThrough() as unknown as IncomingMessage & PassThrough;
    abortedPass.headers = { 'content-type': 'multipart/form-data; boundary=----b1' };
    (abortedPass as { complete?: boolean }).complete = false;
    const abortPromise = readSingleFileMultipartRequest(abortedPass, manager, {
      allowedFields: new Set(),
      maxFileBytes: 4096,
      maxReservedBytes: 4096,
    });
    abortedPass.write(
      '------b1\r\nContent-Disposition: form-data; name="file"; filename="x.png"\r\nContent-Type: image/png\r\n\r\npartial',
    );
    setTimeout(() => {
      abortedPass.emit('aborted');
    }, 10);
    await expect(abortPromise).rejects.toThrow(/disconnected/);
    expect(await fs.readdir(tempDir)).toEqual([]);
  });

  it('covers EvidenceService upload, tag/timestamp parsing, retry, discard, content streaming, pagination, quota, and reconciliation branches', async () => {
    const tempDir = path.join(tmpRoot, 'svc-tmp');
    const fakeDir = path.join(tmpRoot, 'svc-fake');
    const env = validateApiEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://qaeh:synthetic@localhost:5432/qaeh',
      TRUST_PROXY: 'false',
      APP_ORIGIN: 'http://127.0.0.1:8080',
      EVIDENCE_STORAGE_PROVIDER: 'fake',
      EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
      EVIDENCE_TEMP_DIR: tempDir,
      EVIDENCE_QUOTA_BYTES: '10485760',
    });

    const fixedNow = new Date('2026-11-29T12:00:00.000Z');
    const storage = new FakeEvidenceStorageAdapter({ storageDir: fakeDir });
    const tempManager = new TempUploadManager(tempDir, env.evidenceTempMaxBytes);
    const validator = new EvidenceValidator();

    // Stateful lightweight DB mock exercising all EvidenceService workflows cleanly
    const ops = new Map<
      string,
      {
        id: string;
        ownerId: string;
        evidenceId: string | null;
        projectId: string | null;
        storageKey: string;
        status: string;
        reservedBytes: bigint;
        validatedMimeType: string | null;
        validatedByteSize: number | null;
        validatedSha256: string | null;
        currentGeneration: number;
        leaseLive: boolean;
        canceledAt: Date | null;
      }
    >();
    const evidences = new Map<string, Record<string, unknown>>();
    const stagingLeases = new Map<string, { id: string; operationId: string }>();
    const attempts = new Map<
      string,
      {
        id: string;
        operationId: string;
        state: string;
        failureCode: string | null;
        settleFuture: boolean;
      }
    >();

    const executeSql = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown> => {
      const sql = strings.join(' ? ');
      if (sql.includes('SELECT "id" FROM "owners"')) {
        return [{ id: ACTOR.ownerId }];
      }
      if (sql.includes("DELETE FROM \"evidence_upload_operations\"")) {
        for (const [k, v] of ops) {
          if (v.status === 'PreReceipt') ops.delete(k);
        }
        return 0;
      }
      if (
        sql.includes('SELECT "id"') &&
        sql.includes('FROM "evidence_upload_operations"') &&
        !sql.includes('FOR UPDATE')
      ) {
        return [...ops.values()].filter((o) => o.leaseLive).map((o) => ({ id: o.id }));
      }
      if (sql.includes('SELECT COUNT(*)::int AS "cnt"') && sql.includes('lease_expires_at')) {
        const cnt = [...ops.values()].filter((o) => o.leaseLive).length;
        return [{ cnt }];
      }
      if (sql.includes('AS "used"') && sql.includes('AS "active"')) {
        const used = [...evidences.values()]
          .filter((e) => e.state === 'Ready')
          .reduce((acc, e) => acc + BigInt((e.byteSize as number) ?? 0), 0n);
        const reserved = [...ops.values()].reduce((acc, o) => acc + o.reservedBytes, 0n);
        const active = [...ops.values()].filter((o) => o.leaseLive).length;
        return [{ used, reserved, active }];
      }
      if (sql.includes('AS "used"') && sql.includes('AS "reserved"')) {
        const used = [...evidences.values()]
          .filter((e) => e.state === 'Ready')
          .reduce((acc, e) => acc + BigInt((e.byteSize as number) ?? 0), 0n);
        const reserved = [...ops.values()].reduce((acc, o) => acc + o.reservedBytes, 0n);
        return [{ used, reserved }];
      }
      if (sql.includes("INSERT INTO \"evidence_upload_operations\"")) {
        const [id, ownerId, storageKey, reserved] = values as [string, string, string, bigint];
        ops.set(id, {
          id,
          ownerId,
          evidenceId: null,
          projectId: null,
          storageKey,
          status: 'PreReceipt',
          reservedBytes: reserved,
          validatedMimeType: null,
          validatedByteSize: null,
          validatedSha256: null,
          currentGeneration: 1,
          leaseLive: true,
          canceledAt: null,
        });
        return 1;
      }
      if (sql.includes('FROM "projects"')) {
        return [{ id: PROJECT_ID, status: 'Active' }];
      }
      if (sql.includes('FROM "test_sessions"')) {
        return [{ id: SESSION_ID }];
      }
      if (sql.includes('INSERT INTO "evidence_staging_leases"')) {
        const [leaseId, opId] = values as [string, string];
        stagingLeases.set(leaseId, { id: leaseId, operationId: opId });
        return 1;
      }
      if (sql.includes('DELETE FROM "evidence_staging_leases"')) {
        if (sql.includes('WHERE "id" =')) {
          stagingLeases.delete(values[0] as string);
        } else if (sql.includes('WHERE "operation_id" =')) {
          const opId = values[0] as string;
          for (const [k, v] of stagingLeases) {
            if (v.operationId === opId) stagingLeases.delete(k);
          }
        }
        return 1;
      }
      if (sql.includes('UPDATE "evidence_staging_leases"')) {
        const [, leaseId] = values as [number, string];
        const lease = stagingLeases.get(leaseId);
        const op = lease ? ops.get(lease.operationId) : undefined;
        return op
          ? [
              {
                status: op.status,
                canceled_at: op.canceledAt,
                current_generation: op.currentGeneration,
              },
            ]
          : [];
      }
      if (sql.includes('FROM "evidence_staging_leases"')) {
        if (sql.includes('COUNT(*)::int')) {
          const opId = values[0] as string;
          const cnt = [...stagingLeases.values()].filter((l) => l.operationId === opId).length;
          return [{ cnt }];
        }
        const lease = stagingLeases.get(values[0] as string);
        return lease ? [{ id: lease.id }] : [];
      }
      if (
        sql.includes('FROM "evidence_upload_operations"') &&
        (sql.includes('FOR UPDATE') || sql.includes('FOR SHARE'))
      ) {
        const opId = values[0] as string;
        const op = ops.get(opId);
        if (!op) return [];
        return [
          {
            id: op.id,
            owner_id: op.ownerId,
            evidence_id: op.evidenceId,
            storage_key: op.storageKey,
            status: op.status,
            validated_byte_size: op.validatedByteSize,
            reserved_bytes: op.reservedBytes,
            current_generation: op.currentGeneration,
            canceled_at: op.canceledAt,
            lease_live: op.leaseLive,
          },
        ];
      }
      if (sql.includes("SET") && sql.includes("'Deleted'::\"upload_operation_status\"")) {
        const opId = values[0] as string;
        const op = ops.get(opId)!;
        op.status = 'Deleted';
        op.reservedBytes = 0n;
        op.validatedMimeType = null;
        op.validatedByteSize = null;
        op.validatedSha256 = null;
        op.leaseLive = false;
        return 1;
      }
      if (sql.includes("SET") && sql.includes("'Deleted'::\"evidence_state\"")) {
        const evId = values[0] as string;
        const ev = evidences.get(evId);
        if (ev) {
          ev.state = 'Deleted';
          ev.sessionId = null;
        }
        return sql.includes('RETURNING') ? [{ deleted_at: fixedNow }] : 1;
      }
      if (sql.includes('SELECT "provider_file_id"') && sql.includes('FROM "evidence"')) {
        const evId = values[0] as string;
        const ev = evidences.get(evId);
        return ev ? [{ provider_file_id: (ev.providerFileId as string | null) ?? null }] : [];
      }
      if (sql.includes('FROM "evidence"') && sql.includes('FOR UPDATE')) {
        const evId = values[0] as string;
        const ev = evidences.get(evId);
        return ev ? [{ id: ev.id, state: ev.state }] : [];
      }
      if (sql.includes('SET') && sql.includes('"validated_mime_type"')) {
        const [evId, projId, reserved, mime, size, sha, , opId] = values as [
          string,
          string,
          bigint,
          string,
          number,
          string,
          number,
          string,
        ];
        const op = ops.get(opId)!;
        op.evidenceId = evId;
        op.projectId = projId;
        op.status = 'Pending';
        op.reservedBytes = reserved;
        op.validatedMimeType = mime;
        op.validatedByteSize = size;
        op.validatedSha256 = sha;
        op.leaseLive = true;
        return 1;
      }
      if (sql.includes('INSERT INTO "evidence_upload_attempts"')) {
        const [attemptId, opId] = values as [string, string];
        attempts.set(attemptId, {
          id: attemptId,
          operationId: opId,
          state: 'InFlight',
          failureCode: null,
          settleFuture: false,
        });
        return 1;
      }
      if (sql.includes('UPDATE "evidence_upload_attempts"') && sql.includes("'Committed'")) {
        const idOrOp = values[0] as string;
        const excludedId = sql.includes('AND "id" <>') ? (values[1] as string) : null;
        const a = attempts.get(idOrOp);
        if (a && !excludedId && (a.state === 'InFlight' || a.state === 'Uncertain')) {
          a.state = 'Committed';
        }
        const opAttempts = [...attempts.values()].filter((item) => item.operationId === idOrOp);
        const nonRejected = opAttempts.filter((item) => item.state !== 'RejectedNoCommit');
        const requiresSingle = sql.includes("<> 'RejectedNoCommit'");
        if (!requiresSingle || nonRejected.length === 1) {
          for (const item of opAttempts) {
            if (item.id !== excludedId && (item.state === 'InFlight' || item.state === 'Uncertain')) {
              item.state = 'Committed';
            }
          }
        }
        return 1;
      }
      if (sql.includes('UPDATE "evidence_upload_attempts"')) {
        const lastVal = values[values.length - 1] as string;
        const a = attempts.get(lastVal);
        const onlyInFlight = sql.includes("= 'InFlight'");
        if (a) {
          if (!onlyInFlight || a.state === 'InFlight') {
            if (sql.includes("'RejectedNoCommit'")) {
              a.state = 'RejectedNoCommit';
              if (values.length >= 2 && a.failureCode === null) {
                a.failureCode = String(values[0]);
              }
            } else {
              a.state = String(values[0]);
              if (values.length >= 3 && a.failureCode === null) {
                a.failureCode = String(values[1]);
              }
            }
          }
        } else {
          for (const item of attempts.values()) {
            if (item.operationId === lastVal && (!onlyInFlight || item.state === 'InFlight')) {
              item.state = 'RejectedNoCommit';
            }
          }
        }
        return 1;
      }
      if (sql.includes('"unsettled_cnt"') && sql.includes('"committed_cnt"')) {
        const opId = values[0] as string;
        const list = [...attempts.values()].filter((a) => a.operationId === opId);
        return [
          {
            unsettled_cnt: list.filter((a) => a.state === 'InFlight' || a.state === 'Uncertain')
              .length,
            committed_cnt: list.filter((a) => a.state === 'Committed').length,
          },
        ];
      }
      if (
        sql.includes('FROM "evidence_upload_attempts"') &&
        sql.includes("= 'Uncertain'") &&
        sql.includes('AND "id" <>')
      ) {
        const [opId, excludedId] = values as [string, string];
        const cnt = [...attempts.values()].filter(
          (a) => a.operationId === opId && a.id !== excludedId && a.state === 'Uncertain',
        ).length;
        return [{ cnt }];
      }
      if (sql.includes('FROM "evidence_upload_attempts"')) {
        const opId = values[0] as string;
        const includeCommitted = sql.includes("'Committed'");
        const includePreconditionRetention = sql.includes('PRECONDITION_412_LOOKUP_FAILED');
        const retainedFailureCodes = new Set([
          'PRECONDITION_412_ALREADY_COMMITTED',
          'PRECONDITION_412_LOOKUP_FAILED',
          'PRECONDITION_412_MISSING_HEAD',
          'RECONCILED_EXISTING_OBJECT',
          'INTEGRITY_MISMATCH',
        ]);
        const cnt = [...attempts.values()].filter((a) => {
          if (a.operationId !== opId) return false;
          if (
            includePreconditionRetention &&
            a.failureCode !== null &&
            retainedFailureCodes.has(a.failureCode)
          ) {
            return true;
          }
          return includeCommitted
            ? a.state !== 'RejectedNoCommit'
            : a.state === 'InFlight' || a.state === 'Uncertain';
        }).length;
        return [{ cnt }];
      }
      if (sql.includes("SET") && sql.includes("\"status\" = 'Completed'")) {
        const opId = values[0] as string;
        const op = ops.get(opId)!;
        op.status = 'Completed';
        op.reservedBytes = 0n;
        op.leaseLive = false;
        return 1;
      }
      if (sql.includes("SET") && sql.includes("'DeletionPending'::\"upload_operation_status\"")) {
        const [nextGen, retainBytes, opId] = values as [number, bigint, string, number];
        const op = ops.get(opId)!;
        op.status = 'DeletionPending';
        op.canceledAt = fixedNow;
        op.currentGeneration = nextGen;
        op.leaseLive = false;
        if (op.reservedBytes <= 0n) {
          op.reservedBytes = retainBytes;
        }
        return 1;
      }
      if (sql.includes("SET") && sql.includes("'Failed'::\"upload_operation_status\"")) {
        const opId = values[0] as string;
        const op = ops.get(opId);
        if (op) {
          op.status = 'Failed';
          op.leaseLive = false;
          if (sql.includes('"reserved_bytes" = 0')) op.reservedBytes = 0n;
        }
        return 1;
      }
      if (sql.includes('SET') && sql.includes('"current_generation" =')) {
        const [expectedSize, nextGen, , opId] = values as [bigint, number, number, string];
        const op = ops.get(opId)!;
        op.status = 'Pending';
        op.reservedBytes = expectedSize;
        op.currentGeneration = nextGen;
        op.leaseLive = true;
        return 1;
      }
      if (sql.includes("AND \"status\" IN ('Pending', 'Failed', 'DeletionPending')")) {
        const filterOpId = sql.includes('AND "id" =') ? (values[1] as string) : null;
        return [...ops.values()]
          .filter(
            (o) =>
              ['Pending', 'Failed', 'DeletionPending'].includes(o.status) &&
              (filterOpId === null || o.id === filterOpId),
          )
          .map((o) => ({
            id: o.id,
            evidence_id: o.evidenceId!,
            storage_key: o.storageKey,
            status: o.status,
            validated_sha256: o.validatedSha256!,
            validated_byte_size: o.validatedByteSize!,
            current_generation: o.currentGeneration,
            canceled_at: o.canceledAt,
            lease_live: o.leaseLive,
          }));
      }
      if (sql.includes('SELECT "canceled_at", "status"::text')) {
        const op = ops.get(values[0] as string);
        return op ? [{ canceled_at: op.canceledAt, status: op.status }] : [];
      }
      if (sql.includes('LEFT JOIN "evidence_upload_operations"')) {
        return [...evidences.values()]
          .filter((e) => e.state !== 'Deleted')
          .map((e) => ({
            ...e,
            operationId: null,
            submittedAtCursor: '2026-11-29T12:00:00.000000Z',
          }));
      }
      return 1;
    };

    const mockClient = {
      $queryRaw: vi.fn(executeSql),
      $executeRaw: vi.fn(executeSql),
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(mockClient)),
      evidence: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = {
            ...data,
            submittedAt: fixedNow,
            deletedAt: null,
            updatedAt: fixedNow,
            providerFileId: null,
            body: null,
          };
          evidences.set(String(data.id), row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const existing = evidences.get(where.id)!;
          const updated = { ...existing, ...data, updatedAt: fixedNow };
          evidences.set(where.id, updated);
          return updated;
        }),
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
          const ev = evidences.get(where.id);
          return ev ? { ...ev, uploadOperation: null } : null;
        }),
      },
      evidenceUploadOperation: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          const op = ops.get(where.id);
          if (!op) return null;
          return {
            ...op,
            evidence: op.evidenceId ? evidences.get(op.evidenceId) ?? null : null,
          };
        }),
      },
      project: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === PROJECT_ID ? { id: PROJECT_ID } : null,
        ),
      },
      testSession: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === SESSION_ID ? { id: SESSION_ID } : null,
        ),
      },
    };

    const service = new EvidenceService(
      { client: mockClient } as unknown as PrismaService,
      storage as EvidenceStoragePort,
      validator,
      tempManager,
      env,
    );

    await service.onModuleInit();

    // 1. Successful upload with JSON tags, capturedAt, and URL confirmation
    const uploadReq = buildMultipartRequest([
      { kind: 'field', name: 'projectId', value: PROJECT_ID },
      { kind: 'field', name: 'sessionId', value: SESSION_ID },
      { kind: 'field', name: 'title', value: 'Checkout Screenshot' },
      { kind: 'field', name: 'description', value: 'Payment button overlap' },
      { kind: 'field', name: 'sourceLabel', value: 'Desktop Chromium' },
      { kind: 'field', name: 'tags', value: '["checkout","ui","checkout"]' },
      { kind: 'field', name: 'capturedAt', value: '2026-11-29T11:55:00Z' },
      { kind: 'field', name: 'sourceUrl', value: 'https://user:pw@example.test/pay?x=1#top' },
      { kind: 'field', name: 'urlMode', value: 'full_path' },
      { kind: 'field', name: 'confirmedSanitizedUrl', value: 'https://example.test/pay' },
      { kind: 'field', name: 'pageTitle', value: 'Pay Now' },
      { kind: 'field', name: 'viewport', value: '1440x900' },
      { kind: 'field', name: 'testedBrowser', value: 'Firefox 133' },
      { kind: 'file', fieldName: 'file', filename: 'shot.png', mimeType: 'image/png', bytes: validPng },
    ]);

    const created = await service.uploadScreenshotFromRequest(ACTOR, uploadReq);
    expect(created.state).toBe('Ready');
    expect(created.tags).toEqual(['checkout', 'ui']);
    expect(created.sanitizedUrl).toBe('https://example.test/pay');

    // Detail, content open, list (with and without sessionId + cursor validation)
    const detail = await service.getEvidence(ACTOR, created.id);
    expect(detail.id).toBe(created.id);

    const opened = await service.openEvidenceContent(ACTOR, created.id);
    expect(opened.mimeType).toBe('image/png');
    opened.stream.destroy();

    const listAll = await service.listProjectEvidence(ACTOR, PROJECT_ID, { limit: 1 });
    expect(listAll.items).toHaveLength(1);
    const validCursor = Buffer.from(
      `2026-11-29T12:00:00.000000Z|${created.id}`,
      'utf8',
    ).toString('base64url');
    await service.listProjectEvidence(ACTOR, PROJECT_ID, {
      sessionId: SESSION_ID,
      cursor: validCursor,
      limit: 10,
    });
    await service.listProjectEvidence(ACTOR, PROJECT_ID, { cursor: validCursor });
    await service.listProjectEvidence(ACTOR, PROJECT_ID, { sessionId: SESSION_ID });

    await expect(
      service.listProjectEvidence(ACTOR, PROJECT_ID, { cursor: 'bad-cursor' }),
    ).rejects.toBeInstanceOf(RequestValidationException);
    await expect(
      service.listProjectEvidence(ACTOR, PROJECT_ID, { limit: 999 }),
    ).rejects.toBeInstanceOf(RequestValidationException);
    await expect(
      service.listProjectEvidence(ACTOR, '99999999-9999-4999-8999-999999999999'),
    ).rejects.toBeInstanceOf(NotFoundException);

    // 2. Failed upload (503) -> reconcile / retry / discard branches
    storage.injectFault({ onPutOnce: async () => { throw new StorageProviderRejectedError(); } });
    const failReq = buildMultipartRequest([
      { kind: 'field', name: 'projectId', value: PROJECT_ID },
      { kind: 'field', name: 'title', value: 'Failed shot' },
      { kind: 'field', name: 'tags', value: 'smoke, regression' },
      { kind: 'file', fieldName: 'file', filename: 'fail.png', mimeType: 'image/png', bytes: validPng },
    ]);
    let failedOpId = '';
    try {
      await service.uploadScreenshotFromRequest(ACTOR, failReq);
    } catch (e) {
      failedOpId = (e as EvidenceOperationException).details.operationId!;
    }
    expect(failedOpId).toBeTruthy();

    // Pre-write lookup failure on retry -> marks attempt RejectedNoCommit and returns sanitized 503
    storage.injectFault({ failNextLocate: 1 });
    await expect(
      service.retryUploadFromRequest(
        ACTOR,
        failedOpId,
        buildMultipartRequest([
          {
            kind: 'file',
            fieldName: 'file',
            filename: 'fail.png',
            mimeType: 'image/png',
            bytes: validPng,
          },
        ]),
      ),
    ).rejects.toMatchObject({
      details: { code: 'STORAGE_UNAVAILABLE', operationId: failedOpId },
    });

    // 412 precondition conflict followed by lookup failure -> marks attempt RejectedNoCommit,
    // retains quota reservation (including across empty-HEAD reconcile), and returns sanitized 503.
    storage.injectFault({
      onPutOnce: async () => {
        throw new StoragePreconditionFailedError();
      },
      failNextLocate: 1,
    });
    const preconditionFailReq = buildMultipartRequest([
      { kind: 'field', name: 'projectId', value: PROJECT_ID },
      { kind: 'field', name: 'title', value: 'Precondition lookup fail' },
      {
        kind: 'file',
        fieldName: 'file',
        filename: 'precondition.png',
        mimeType: 'image/png',
        bytes: validPng,
      },
    ]);
    let preconditionLookupFailOpId = '';
    try {
      await service.uploadScreenshotFromRequest(ACTOR, preconditionFailReq);
    } catch (e) {
      const err = e as EvidenceOperationException;
      expect(err.details.code).toBe('STORAGE_UNAVAILABLE');
      preconditionLookupFailOpId = err.details.operationId!;
    }
    expect(preconditionLookupFailOpId).toBeTruthy();
    const preconditionLookupAttempts = [...attempts.values()].filter(
      (a) => a.operationId === preconditionLookupFailOpId,
    );
    expect(preconditionLookupAttempts).toHaveLength(1);
    expect(preconditionLookupAttempts[0]!.state).toBe('RejectedNoCommit');
    expect(preconditionLookupAttempts[0]!.failureCode).toBe('PRECONDITION_412_LOOKUP_FAILED');
    expect(ops.get(preconditionLookupFailOpId)!.reservedBytes).toBe(BigInt(validPng.length));
    const precondLookupReconcile = await service.reconcileUnresolvedOperations(ACTOR, {
      operationId: preconditionLookupFailOpId,
    });
    expect(precondLookupReconcile.deferredUncertain).toContain(preconditionLookupFailOpId);
    expect(precondLookupReconcile.releasedDormantFailed).toEqual([]);
    expect(ops.get(preconditionLookupFailOpId)!.reservedBytes).toBe(BigInt(validPng.length));

    // Reconcile dry-run and live when absent -> releases dormant failed
    const drySummary = await service.reconcileUnresolvedOperations(ACTOR, { dryRun: true });
    expect(drySummary.inspectedOperations).toBeGreaterThanOrEqual(1);
    const liveSummary = await service.reconcileUnresolvedOperations(ACTOR, {
      operationId: failedOpId,
    });
    expect(liveSummary.releasedDormantFailed).toContain(failedOpId);

    // Retry the failed operation to Ready, then retry Completed operation with identical bytes (200)
    const retryReq = buildMultipartRequest([
      { kind: 'file', fieldName: 'file', filename: 'fail.png', mimeType: 'image/png', bytes: validPng },
    ]);
    const retried = await service.retryUploadFromRequest(ACTOR, failedOpId, retryReq);
    expect(retried.state).toBe('Ready');

    const idempotentRetryReq = buildMultipartRequest([
      { kind: 'file', fieldName: 'file', filename: 'fail.png', mimeType: 'image/png', bytes: validPng },
    ]);
    const idempotentRetried = await service.retryUploadFromRequest(
      ACTOR,
      failedOpId,
      idempotentRetryReq,
    );
    expect(idempotentRetried.state).toBe('Ready');

    // Discarding an already Ready operation is rejected with 409
    await expect(service.discardUploadOperation(ACTOR, failedOpId)).rejects.toBeInstanceOf(
      EvidenceOperationException,
    );

    // 3. Uncertain write -> discard keeps DeletionPending while absent -> late write lands -> Deleted + idempotent repeat discard
    const readOnlyStartupService = new EvidenceService(
      { client: mockClient } as unknown as PrismaService,
      storage as EvidenceStoragePort,
      validator,
      tempManager,
      env,
      { runStartupCleanup: false },
    );
    await readOnlyStartupService.onModuleInit();

    storage.injectFault({ onPutOnce: async () => { throw new StorageUncertainWriteError(); } });
    const uncReq = buildMultipartRequest([
      { kind: 'field', name: 'projectId', value: PROJECT_ID },
      { kind: 'field', name: 'title', value: 'Uncertain discard shot' },
      { kind: 'file', fieldName: 'file', filename: 'unc.png', mimeType: 'image/png', bytes: validPng },
    ]);
    let uncOpId = '';
    try {
      await service.uploadScreenshotFromRequest(ACTOR, uncReq);
    } catch (e) {
      uncOpId = (e as EvidenceOperationException).details.operationId!;
    }
    const discardedPending = await service.discardUploadOperation(ACTOR, uncOpId);
    expect(discardedPending.state).toBe('DeletionPending');
    expect(discardedPending.quotaReleased).toBe(false);

    const dryDeferred = await service.reconcileUnresolvedOperations(ACTOR, {
      operationId: uncOpId,
      dryRun: true,
      forceSettleOrphaned: true,
    });
    expect(dryDeferred.deferredUncertain).toContain(uncOpId);

    await storage.writeRawObjectForTest(`evidence/${uncOpId}`, validPng, {
      sha256: validSha,
      byteSize: validPng.length,
    });
    const discarded1 = await service.discardUploadOperation(ACTOR, uncOpId);
    expect(discarded1.state).toBe('Deleted');
    expect(discarded1.quotaReleased).toBe(true);
    const discarded2 = await service.discardUploadOperation(ACTOR, uncOpId);
    expect(discarded2.state).toBe('Deleted');
    expect(discarded2.quotaReleased).toBe(true);

    // 4. 412 Precondition Failed matching existing object succeeds cleanly!
    storage.injectFault({
      onPutOnce: async (key) => {
        await storage.writeRawObjectForTest(key, validPng, {
          sha256: validSha,
          byteSize: validPng.length,
        });
        throw new StoragePreconditionFailedError();
      },
    });
    const precondOkReq = buildMultipartRequest([
      { kind: 'field', name: 'projectId', value: PROJECT_ID },
      { kind: 'field', name: 'title', value: '412 reconciled shot' },
      { kind: 'file', fieldName: 'file', filename: '412.png', mimeType: 'image/png', bytes: validPng },
    ]);
    const precondOk = await service.uploadScreenshotFromRequest(ACTOR, precondOkReq);
    expect(precondOk.state).toBe('Ready');

    const quotaSnap = await service.getOwnerQuotaSnapshot(ACTOR);
    expect(quotaSnap.usedBytes).toBeGreaterThan(0);

    // 5. Additional error, conflict, fencing, controller, and reconciliation branches
    // Repeated field, invalid tags JSON, >20 tags, invalid capturedAt
    for (const badFields of [
      [
        { kind: 'field' as const, name: 'projectId', value: PROJECT_ID },
        { kind: 'field' as const, name: 'projectId', value: PROJECT_ID },
        { kind: 'field' as const, name: 'title', value: 'Dup' },
      ],
      [
        { kind: 'field' as const, name: 'projectId', value: PROJECT_ID },
        { kind: 'field' as const, name: 'title', value: 'Bad JSON tags' },
        { kind: 'field' as const, name: 'tags', value: '[bad-json' },
      ],
      [
        { kind: 'field' as const, name: 'projectId', value: PROJECT_ID },
        { kind: 'field' as const, name: 'title', value: 'Too many tags' },
        {
          kind: 'field' as const,
          name: 'tags',
          value: Array.from({ length: 22 }, (_, i) => `t${i}`).join(','),
        },
      ],
      [
        { kind: 'field' as const, name: 'projectId', value: PROJECT_ID },
        { kind: 'field' as const, name: 'title', value: 'Bad capturedAt' },
        { kind: 'field' as const, name: 'capturedAt', value: 'not-iso' },
      ],
    ]) {
      const req = buildMultipartRequest([
        ...badFields,
        { kind: 'file', fieldName: 'file', filename: 'x.png', mimeType: 'image/png', bytes: validPng },
      ]);
      await expect(service.uploadScreenshotFromRequest(ACTOR, req)).rejects.toBeInstanceOf(
        RequestValidationException,
      );
    }

    // Oversized Content-Length header rejected before reading body
    const hugeHeaderReq = buildMultipartRequest(
      [{ kind: 'file', fieldName: 'file', filename: 'x.png', mimeType: 'image/png', bytes: validPng }],
      { 'content-length': '99999999' },
    );
    await expect(
      service.uploadScreenshotFromRequest(ACTOR, hugeHeaderReq),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);

    // Retry on missing and canceled operations
    await expect(
      service.retryUploadFromRequest(
        ACTOR,
        '99999999-9999-4999-8999-999999999999',
        buildMultipartRequest([
          { kind: 'file', fieldName: 'file', filename: 'x.png', mimeType: 'image/png', bytes: validPng },
        ]),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    await expect(
      service.retryUploadFromRequest(
        ACTOR,
        uncOpId,
        buildMultipartRequest([
          { kind: 'file', fieldName: 'file', filename: 'x.png', mimeType: 'image/png', bytes: validPng },
        ]),
      ),
    ).rejects.toBeInstanceOf(EvidenceOperationException);

    // Retry Completed operation with different bytes -> 409
    const otherPng = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 99, g: 88, b: 77 } },
    })
      .png()
      .toBuffer();
    await expect(
      service.retryUploadFromRequest(
        ACTOR,
        failedOpId,
        buildMultipartRequest([
          { kind: 'file', fieldName: 'file', filename: 'diff.png', mimeType: 'image/png', bytes: otherPng },
        ]),
      ),
    ).rejects.toBeInstanceOf(EvidenceOperationException);

    // DB finalization failure -> reconcileUnresolvedOperations with stored object (both match and mismatch)
    let failFinalize = true;
    service.setFaultHooksForTest({
      onBeforeFinalizeReady: () => {
        if (failFinalize) {
          failFinalize = false;
          throw new Error('DB down after PUT');
        }
      },
    });
    let dbFailOpId = '';
    try {
      await service.uploadScreenshotFromRequest(
        ACTOR,
        buildMultipartRequest([
          { kind: 'field', name: 'projectId', value: PROJECT_ID },
          { kind: 'field', name: 'title', value: 'DB fail shot' },
          { kind: 'file', fieldName: 'file', filename: 'dbf.png', mimeType: 'image/png', bytes: validPng },
        ]),
      );
    } catch (e) {
      dbFailOpId = (e as EvidenceOperationException).details.operationId!;
    }
    service.setFaultHooksForTest(null);

    // Retry with wrong bytes on Failed operation -> 409, then reconcileUnresolvedOperations finalizes Ready!
    await expect(
      service.retryUploadFromRequest(
        ACTOR,
        dbFailOpId,
        buildMultipartRequest([
          { kind: 'file', fieldName: 'file', filename: 'diff.png', mimeType: 'image/png', bytes: otherPng },
        ]),
      ),
    ).rejects.toBeInstanceOf(EvidenceOperationException);

    const reconciledFromStored = await service.reconcileUnresolvedOperations(ACTOR, {
      operationId: dbFailOpId,
    });
    expect(reconciledFromStored.finalizedReady).toContain(dbFailOpId);

    // 412 with tampered metadata -> integrity conflict in both upload and reconcile!
    storage.injectFault({
      onPutOnce: async (key) => {
        await storage.writeRawObjectForTest(key, validPng, { sha256: null, byteSize: validPng.length });
        throw new StoragePreconditionFailedError();
      },
    });
    let conflictOpId = '';
    try {
      await service.uploadScreenshotFromRequest(
        ACTOR,
        buildMultipartRequest([
          { kind: 'field', name: 'projectId', value: PROJECT_ID },
          { kind: 'field', name: 'title', value: 'Integrity conflict shot' },
          { kind: 'file', fieldName: 'file', filename: 'ic.png', mimeType: 'image/png', bytes: validPng },
        ]),
      );
    } catch (e) {
      conflictOpId = (e as EvidenceOperationException).details.operationId!;
    }
    const conflictSummary = await service.reconcileUnresolvedOperations(ACTOR, {
      operationId: conflictOpId,
    });
    expect(conflictSummary.integrityConflicts).toContain(conflictOpId);

    // Retry when generation > 1 sees mismatched located object -> 409
    await expect(
      service.retryUploadFromRequest(
        ACTOR,
        conflictOpId,
        buildMultipartRequest([
          { kind: 'file', fieldName: 'file', filename: 'ic.png', mimeType: 'image/png', bytes: validPng },
        ]),
      ),
    ).rejects.toBeInstanceOf(EvidenceOperationException);

    // Fix stored metadata so retry on generation > 1 reconciles existing object without putOnce!
    await storage.writeRawObjectForTest(`evidence/${conflictOpId}`, validPng, {
      sha256: validSha,
      byteSize: validPng.length,
    });
    const reconciledRetry = await service.retryUploadFromRequest(
      ACTOR,
      conflictOpId,
      buildMultipartRequest([
        { kind: 'file', fieldName: 'file', filename: 'ic.png', mimeType: 'image/png', bytes: validPng },
      ]),
    );
    expect(reconciledRetry.state).toBe('Ready');

    // Retry validation failure on Failed operation (markPreWriteRetryRejected)
    storage.injectFault({ onPutOnce: async () => { throw new StorageProviderRejectedError(); } });
    let valFailRetryOpId = '';
    try {
      await service.uploadScreenshotFromRequest(
        ACTOR,
        buildMultipartRequest([
          { kind: 'field', name: 'projectId', value: PROJECT_ID },
          { kind: 'field', name: 'title', value: 'Retry invalid image test' },
          { kind: 'file', fieldName: 'file', filename: 'ok.png', mimeType: 'image/png', bytes: validPng },
        ]),
        // Also exercise chunked upload without Content-Length header!
      );
    } catch (e) {
      valFailRetryOpId = (e as EvidenceOperationException).details.operationId!;
    }
    await expect(
      service.retryUploadFromRequest(
        ACTOR,
        valFailRetryOpId,
        buildMultipartRequest([
          {
            kind: 'file',
            fieldName: 'file',
            filename: 'bad.png',
            mimeType: 'image/png',
            bytes: Buffer.from('not-a-png'),
          },
        ]),
      ),
    ).rejects.toBeInstanceOf(RequestValidationException);

    // Discard -> reconcileUnresolvedOperations with live lease (deferred) and DeletionPending -> completedDeletions
    ops.get(valFailRetryOpId)!.leaseLive = true;
    const deferredLive = await service.reconcileUnresolvedOperations(ACTOR, {
      operationId: valFailRetryOpId,
    });
    expect(deferredLive.deferredUncertain).toContain(valFailRetryOpId);
    ops.get(valFailRetryOpId)!.leaseLive = false;
    ops.get(valFailRetryOpId)!.status = 'DeletionPending';
    ops.get(valFailRetryOpId)!.canceledAt = fixedNow;
    evidences.get(ops.get(valFailRetryOpId)!.evidenceId!)!.state = 'DeletionPending';
    const dryDelSummary = await service.reconcileUnresolvedOperations(ACTOR, {
      operationId: valFailRetryOpId,
      dryRun: true,
    });
    expect(dryDelSummary.completedDeletions).toContain(valFailRetryOpId);
    const delSummary = await service.reconcileUnresolvedOperations(ACTOR, {
      operationId: valFailRetryOpId,
    });
    expect(delSummary.completedDeletions).toContain(valFailRetryOpId);

    // Generation-mismatch guards on failure and finalization catch preserve newer generation state!
    storage.injectFault({
      onPutOnce: async (key) => {
        const opId = key.replace(/^evidence\//, '');
        const op = ops.get(opId)!;
        op.currentGeneration = 2;
        op.leaseLive = true;
        throw new StorageProviderRejectedError('Stale generation 1 rejected');
      },
    });
    let fencedFailOpId = '';
    try {
      await service.uploadScreenshotFromRequest(
        ACTOR,
        buildMultipartRequest([
          { kind: 'field', name: 'projectId', value: PROJECT_ID },
          { kind: 'field', name: 'title', value: 'Stale failure fenced' },
          { kind: 'file', fieldName: 'file', filename: 'sf.png', mimeType: 'image/png', bytes: validPng },
        ]),
      );
    } catch (e) {
      fencedFailOpId = (e as EvidenceOperationException).details.operationId!;
    }
    expect(ops.get(fencedFailOpId)!.status).toBe('Pending');
    expect(ops.get(fencedFailOpId)!.leaseLive).toBe(true);
    ops.delete(fencedFailOpId);

    service.setFaultHooksForTest({
      onBeforeFinalizeReady: (opId) => {
        ops.get(opId)!.currentGeneration = 2;
        throw new Error('Transient DB error on superseded generation');
      },
    });
    let fencedCatchOpId = '';
    try {
      await service.uploadScreenshotFromRequest(
        ACTOR,
        buildMultipartRequest([
          { kind: 'field', name: 'projectId', value: PROJECT_ID },
          { kind: 'field', name: 'title', value: 'Stale finalize error fenced' },
          { kind: 'file', fieldName: 'file', filename: 'sfc.png', mimeType: 'image/png', bytes: validPng },
        ]),
      );
    } catch (e) {
      fencedCatchOpId = (e as EvidenceOperationException).details.operationId!;
    }
    service.setFaultHooksForTest(null);
    expect(ops.get(fencedCatchOpId)!.status).toBe('Pending');
    expect(ops.get(fencedCatchOpId)!.leaseLive).toBe(true);
    ops.delete(fencedCatchOpId);

    // Reconcile dryRun integrityConflicts + multi-attempt DeletionPending deferral + stale pre-write retry fencing
    const multiUncertainOpId = crypto.randomUUID();
    const multiUncertainEvId = crypto.randomUUID();
    evidences.set(multiUncertainEvId, {
      id: multiUncertainEvId,
      projectId: PROJECT_ID,
      sessionId: null,
      kind: 'Screenshot',
      state: 'DeletionPending',
      title: 'Multi uncertain',
      tags: [],
      submittedAt: fixedNow,
      createdBy: ACTOR.ownerId,
    });
    ops.set(multiUncertainOpId, {
      id: multiUncertainOpId,
      ownerId: ACTOR.ownerId,
      evidenceId: multiUncertainEvId,
      projectId: PROJECT_ID,
      storageKey: `evidence/${multiUncertainOpId}`,
      status: 'DeletionPending',
      reservedBytes: 512n,
      validatedMimeType: 'image/png',
      validatedByteSize: validPng.length,
      validatedSha256: validSha,
      currentGeneration: 3,
      leaseLive: false,
      canceledAt: fixedNow,
    });
    attempts.set(crypto.randomUUID(), {
      id: crypto.randomUUID(),
      operationId: multiUncertainOpId,
      state: 'Uncertain',
      failureCode: null,
      settleFuture: false,
    });
    attempts.set(crypto.randomUUID(), {
      id: crypto.randomUUID(),
      operationId: multiUncertainOpId,
      state: 'InFlight',
      failureCode: null,
      settleFuture: false,
    });
    const multiDiscardRes = await service.discardUploadOperation(ACTOR, multiUncertainOpId);
    expect(multiDiscardRes.state).toBe('DeletionPending');
    expect(multiDiscardRes.quotaReleased).toBe(false);
    ops.delete(multiUncertainOpId);

    // Pre-write retry rejection fenced when a newer generation superseded the retry
    const retryFenceOpId = crypto.randomUUID();
    const retryFenceEvId = crypto.randomUUID();
    evidences.set(retryFenceEvId, {
      id: retryFenceEvId,
      projectId: PROJECT_ID,
      sessionId: null,
      kind: 'Screenshot',
      state: 'Failed',
      title: 'Pre-write retry fence',
      tags: [],
      submittedAt: fixedNow,
      createdBy: ACTOR.ownerId,
    });
    ops.set(retryFenceOpId, {
      id: retryFenceOpId,
      ownerId: ACTOR.ownerId,
      evidenceId: retryFenceEvId,
      projectId: PROJECT_ID,
      storageKey: `evidence/${retryFenceOpId}`,
      status: 'Failed',
      reservedBytes: 0n,
      validatedMimeType: 'image/png',
      validatedByteSize: validPng.length,
      validatedSha256: validSha,
      currentGeneration: 1,
      leaseLive: false,
      canceledAt: null,
    });
    const origVal = validator.validateScreenshotFile.bind(validator);
    validator.validateScreenshotFile = async () => {
      ops.get(retryFenceOpId)!.currentGeneration = 99;
      throw new RequestValidationException([{ field: 'file', issues: ['bad image'] }]);
    };
    try {
      await expect(
        service.retryUploadFromRequest(
          ACTOR,
          retryFenceOpId,
          buildMultipartRequest([
            { kind: 'file', fieldName: 'file', filename: 'bad.png', mimeType: 'image/png', bytes: validPng },
          ]),
        ),
      ).rejects.toBeInstanceOf(RequestValidationException);
    } finally {
      validator.validateScreenshotFile = origVal;
    }
    expect(ops.get(retryFenceOpId)!.status).toBe('Pending');
    expect(ops.get(retryFenceOpId)!.leaseLive).toBe(true);
    ops.delete(retryFenceOpId);

    // Reconcile dryRun integrityConflicts + generation-advance deferral during storage.locate
    const raceReconcileOpId = crypto.randomUUID();
    const raceReconcileEvId = crypto.randomUUID();
    evidences.set(raceReconcileEvId, {
      id: raceReconcileEvId,
      projectId: PROJECT_ID,
      sessionId: null,
      kind: 'Screenshot',
      state: 'Failed',
      title: 'Reconcile generation advance',
      tags: [],
      submittedAt: fixedNow,
      createdBy: ACTOR.ownerId,
    });
    ops.set(raceReconcileOpId, {
      id: raceReconcileOpId,
      ownerId: ACTOR.ownerId,
      evidenceId: raceReconcileEvId,
      projectId: PROJECT_ID,
      storageKey: `evidence/${raceReconcileOpId}`,
      status: 'Failed',
      reservedBytes: 256n,
      validatedMimeType: 'image/png',
      validatedByteSize: validPng.length,
      validatedSha256: validSha,
      currentGeneration: 1,
      leaseLive: false,
      canceledAt: null,
    });
    const dryConflictSummary = await service.reconcileUnresolvedOperations(ACTOR, {
      dryRun: true,
    });
    expect(Array.isArray(dryConflictSummary.integrityConflicts)).toBe(true);

    const origLocate = storage.locate.bind(storage);
    storage.locate = async (k: string) => {
      if (k === `evidence/${raceReconcileOpId}`) {
        ops.get(raceReconcileOpId)!.currentGeneration += 1;
      }
      return origLocate(k);
    };
    try {
      const absentRace = await service.reconcileUnresolvedOperations(ACTOR, {
        operationId: raceReconcileOpId,
      });
      expect(absentRace.deferredUncertain).toContain(raceReconcileOpId);

      await storage.writeRawObjectForTest(`evidence/${raceReconcileOpId}`, validPng, {
        sha256: null,
        byteSize: validPng.length,
      });
      const conflictRace = await service.reconcileUnresolvedOperations(ACTOR, {
        operationId: raceReconcileOpId,
      });
      expect(conflictRace.deferredUncertain).toContain(raceReconcileOpId);

      await storage.writeRawObjectForTest(`evidence/${raceReconcileOpId}`, validPng, {
        sha256: validSha,
        byteSize: validPng.length,
      });
      const finalizeRace = await service.reconcileUnresolvedOperations(ACTOR, {
        operationId: raceReconcileOpId,
      });
      expect(finalizeRace.deferredUncertain).toContain(raceReconcileOpId);
    } finally {
      storage.locate = origLocate;
      ops.delete(raceReconcileOpId);
    }

    // 412 with missing HEAD -> marks attempt RejectedNoCommit (PRECONDITION_412_MISSING_HEAD),
    // retains quota across empty-HEAD reconcile, and returns sanitized 503 STORAGE_UNAVAILABLE.
    storage.injectFault({
      onPutOnce: async () => {
        throw new StoragePreconditionFailedError();
      },
    });
    const chunkedNoLengthReq = buildMultipartRequest([
      { kind: 'field', name: 'projectId', value: PROJECT_ID },
      { kind: 'field', name: 'title', value: '412 missing head' },
      { kind: 'file', fieldName: 'file', filename: '412m.png', mimeType: 'image/png', bytes: validPng },
    ]);
    delete chunkedNoLengthReq.headers['content-length'];
    let missingHeadOpId = '';
    try {
      await service.uploadScreenshotFromRequest(ACTOR, chunkedNoLengthReq);
    } catch (e) {
      expect(e).toBeInstanceOf(EvidenceOperationException);
      const err = e as EvidenceOperationException;
      expect(err.details.code).toBe('STORAGE_UNAVAILABLE');
      missingHeadOpId = err.details.operationId!;
    }
    expect(missingHeadOpId).toBeTruthy();
    const missingHeadAttempts = [...attempts.values()].filter(
      (a) => a.operationId === missingHeadOpId,
    );
    expect(missingHeadAttempts).toHaveLength(1);
    expect(missingHeadAttempts[0]!.state).toBe('RejectedNoCommit');
    expect(missingHeadAttempts[0]!.failureCode).toBe('PRECONDITION_412_MISSING_HEAD');
    expect(ops.get(missingHeadOpId)!.reservedBytes).toBe(BigInt(validPng.length));
    const missingHeadReconcile = await service.reconcileUnresolvedOperations(ACTOR, {
      operationId: missingHeadOpId,
    });
    expect(missingHeadReconcile.deferredUncertain).toContain(missingHeadOpId);
    expect(missingHeadReconcile.releasedDormantFailed).toEqual([]);
    expect(ops.get(missingHeadOpId)!.reservedBytes).toBe(BigInt(validPng.length));

    // Active upload slot occupied -> 409 UPLOAD_ALREADY_ACTIVE, and quota full -> 409 QUOTA_EXCEEDED
    const activeProbeId = crypto.randomUUID();
    ops.set(activeProbeId, {
      id: activeProbeId,
      ownerId: ACTOR.ownerId,
      evidenceId: null,
      projectId: null,
      storageKey: `evidence/${activeProbeId}`,
      status: 'Pending',
      reservedBytes: 100n,
      validatedMimeType: 'image/png',
      validatedByteSize: 100,
      validatedSha256: validSha,
      currentGeneration: 1,
      leaseLive: true,
      canceledAt: null,
    });
    await expect(
      service.uploadScreenshotFromRequest(
        ACTOR,
        buildMultipartRequest([
          { kind: 'field', name: 'projectId', value: PROJECT_ID },
          { kind: 'field', name: 'title', value: 'Blocked by active lease' },
          { kind: 'file', fieldName: 'file', filename: 'b.png', mimeType: 'image/png', bytes: validPng },
        ]),
      ),
    ).rejects.toBeInstanceOf(EvidenceOperationException);

    ops.get(activeProbeId)!.leaseLive = false;
    ops.get(activeProbeId)!.reservedBytes = 10_485_760n;
    await expect(
      service.uploadScreenshotFromRequest(
        ACTOR,
        buildMultipartRequest([
          { kind: 'field', name: 'projectId', value: PROJECT_ID },
          { kind: 'field', name: 'title', value: 'Blocked by quota' },
          { kind: 'file', fieldName: 'file', filename: 'q.png', mimeType: 'image/png', bytes: validPng },
        ]),
      ),
    ).rejects.toBeInstanceOf(EvidenceOperationException);
    ops.delete(activeProbeId);

    // hasMore pagination branch (limit = 1 when > 1 non-deleted items exist)
    const paged = await service.listProjectEvidence(ACTOR, PROJECT_ID, { limit: 1 });
    expect(paged.nextCursor).toBeTruthy();

    // Retry blocked by quota exceeded and active upload slot
    storage.injectFault({ onPutOnce: async () => { throw new StorageProviderRejectedError(); } });
    let quotaRetryOpId = '';
    try {
      await service.uploadScreenshotFromRequest(
        ACTOR,
        buildMultipartRequest([
          { kind: 'field', name: 'projectId', value: PROJECT_ID },
          { kind: 'field', name: 'title', value: 'Quota retry probe' },
          { kind: 'file', fieldName: 'file', filename: 'qr.png', mimeType: 'image/png', bytes: validPng },
        ]),
      );
    } catch (e) {
      quotaRetryOpId = (e as EvidenceOperationException).details.operationId!;
    }
    const blockerId = crypto.randomUUID();
    ops.set(blockerId, {
      id: blockerId,
      ownerId: ACTOR.ownerId,
      evidenceId: null,
      projectId: null,
      storageKey: `evidence/${blockerId}`,
      status: 'Pending',
      reservedBytes: 10_485_760n,
      validatedMimeType: 'image/png',
      validatedByteSize: 100,
      validatedSha256: validSha,
      currentGeneration: 1,
      leaseLive: true,
      canceledAt: null,
    });
    await expect(
      service.retryUploadFromRequest(
        ACTOR,
        quotaRetryOpId,
        buildMultipartRequest([
          { kind: 'file', fieldName: 'file', filename: 'qr.png', mimeType: 'image/png', bytes: validPng },
        ]),
      ),
    ).rejects.toBeInstanceOf(EvidenceOperationException);
    ops.get(blockerId)!.leaseLive = false;
    await expect(
      service.retryUploadFromRequest(
        ACTOR,
        quotaRetryOpId,
        buildMultipartRequest([
          { kind: 'file', fieldName: 'file', filename: 'qr.png', mimeType: 'image/png', bytes: validPng },
        ]),
      ),
    ).rejects.toBeInstanceOf(EvidenceOperationException);
    ops.delete(blockerId);

    // Retry blocked while a prior attempt is Uncertain and storage locate returns null (no duplicate PUT)
    storage.injectFault({
      onPutOnce: async () => {
        throw new StorageUncertainWriteError();
      },
    });
    let uncertainRetryOpId = '';
    try {
      await service.uploadScreenshotFromRequest(
        ACTOR,
        buildMultipartRequest([
          { kind: 'field', name: 'projectId', value: PROJECT_ID },
          { kind: 'field', name: 'title', value: 'Uncertain without object' },
          { kind: 'file', fieldName: 'file', filename: 'uo.png', mimeType: 'image/png', bytes: validPng },
        ]),
      );
    } catch (e) {
      uncertainRetryOpId = (e as EvidenceOperationException).details.operationId!;
    }
    await expect(
      service.retryUploadFromRequest(
        ACTOR,
        uncertainRetryOpId,
        buildMultipartRequest([
          { kind: 'file', fieldName: 'file', filename: 'uo.png', mimeType: 'image/png', bytes: validPng },
        ]),
      ),
    ).rejects.toMatchObject({
      details: expect.objectContaining({ code: 'STORAGE_WRITE_OUTCOME_UNCERTAIN' }),
    });

    // Retry pre-write lookup failure (failNextLocate) marks retry RejectedNoCommit and allows immediate recovery
    storage.injectFault({
      onPutOnce: async () => {
        throw new StorageProviderRejectedError('Initial definitive rejection');
      },
    });
    let locateFailOpId = '';
    try {
      await service.uploadScreenshotFromRequest(
        ACTOR,
        buildMultipartRequest([
          { kind: 'field', name: 'projectId', value: PROJECT_ID },
          { kind: 'field', name: 'title', value: 'Pre-write locate failure' },
          { kind: 'file', fieldName: 'file', filename: 'lf.png', mimeType: 'image/png', bytes: validPng },
        ]),
      );
    } catch (e) {
      locateFailOpId = (e as EvidenceOperationException).details.operationId!;
    }
    storage.injectFault({ failNextLocate: 1 });
    await expect(
      service.retryUploadFromRequest(
        ACTOR,
        locateFailOpId,
        buildMultipartRequest([
          { kind: 'file', fieldName: 'file', filename: 'lf.png', mimeType: 'image/png', bytes: validPng },
        ]),
      ),
    ).rejects.toMatchObject({
      details: expect.objectContaining({ code: 'STORAGE_UNAVAILABLE' }),
    });
    const recoveredAfterLocateFail = await service.retryUploadFromRequest(
      ACTOR,
      locateFailOpId,
      buildMultipartRequest([
        { kind: 'file', fieldName: 'file', filename: 'lf.png', mimeType: 'image/png', bytes: validPng },
      ]),
    );
    expect(recoveredAfterLocateFail.state).toBe('Ready');

    // FakeEvidenceStorageAdapter.locate respects an already-aborted AbortSignal
    const abortedLocate = new AbortController();
    abortedLocate.abort();
    await expect(
      storage.locate(`evidence/${uncertainRetryOpId}`, { signal: abortedLocate.signal }),
    ).rejects.toBeInstanceOf(StorageUncertainWriteError);

    // Missing discard operation -> 404
    await expect(
      service.discardUploadOperation(ACTOR, '99999999-9999-4999-8999-999999999999'),
    ).rejects.toBeInstanceOf(NotFoundException);

    // Missing session in listProjectEvidence -> 404, and storage read generic failure -> 503
    await expect(
      service.listProjectEvidence(ACTOR, PROJECT_ID, {
        sessionId: '99999999-9999-4999-8999-999999999999',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);

    const readSpy = vi
      .spyOn(storage, 'read')
      .mockRejectedValueOnce(new StorageProviderRejectedError('Read failed'));
    await expect(service.openEvidenceContent(ACTOR, created.id)).rejects.toBeInstanceOf(
      EvidenceOperationException,
    );
    readSpy.mockRestore();

    // openEvidenceContent when storage object is missing -> 404
    await storage.delete(`evidence/${failedOpId}`);
    await expect(service.openEvidenceContent(ACTOR, retried.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      service.getEvidence(ACTOR, '99999999-9999-4999-8999-999999999999'),
    ).rejects.toBeInstanceOf(NotFoundException);

    // Field-truncation, field-count limit, backslash filename, and premature close in MultipartUploadReader
    const truncatedFieldReq = buildMultipartRequest([
      { kind: 'field', name: 'description', value: 'x'.repeat(40_000) },
      { kind: 'file', fieldName: 'file', filename: 'C:\\fakepath\\ok.png', mimeType: 'image/png', bytes: validPng },
    ]);
    await expect(
      readSingleFileMultipartRequest(truncatedFieldReq, tempManager, {
        allowedFields: new Set(['description']),
        maxFileBytes: 4096,
        maxReservedBytes: 4096,
      }),
    ).rejects.toBeInstanceOf(RequestValidationException);

    const tooManyFieldsReq = buildMultipartRequest([
      ...Array.from({ length: 18 }, (_, i) => ({
        kind: 'field' as const,
        name: `f${i}`,
        value: 'v',
      })),
      { kind: 'file', fieldName: 'file', filename: '', mimeType: 'image/png', bytes: validPng },
    ]);
    await expect(
      readSingleFileMultipartRequest(tooManyFieldsReq, tempManager, {
        allowedFields: new Set(Array.from({ length: 18 }, (_, i) => `f${i}`)),
        maxFileBytes: 4096,
        maxReservedBytes: 4096,
      }),
    ).rejects.toBeInstanceOf(RequestValidationException);

    const closeBeforeComplete = new PassThrough() as unknown as IncomingMessage & PassThrough;
    closeBeforeComplete.headers = { 'content-type': 'multipart/form-data; boundary=----b2' };
    (closeBeforeComplete as { complete?: boolean }).complete = false;
    const closePromise = readSingleFileMultipartRequest(closeBeforeComplete, tempManager, {
      allowedFields: new Set(),
      maxFileBytes: 4096,
      maxReservedBytes: 4096,
    });
    setTimeout(() => closeBeforeComplete.emit('close'), 5);
    await expect(closePromise).rejects.toThrow(/disconnected/);

    void ConflictException;
    void StorageObjectNotFoundError;
    service.onModuleDestroy();
  }, 15_000);

  describe('staged-upload ownership during cleanup', () => {
    const stagedName = (operationId: string) =>
      `upload-${operationId}-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.part`;
    const ABANDONED_OPERATION_ID = '99999999-8888-4777-8666-555555555555';
    const LATE_OPERATION_ID = '12121212-3434-4565-8787-909090909090';

    function buildStartupCleanupHarness(name: string) {
      const tempDir = path.join(tmpRoot, `${name}-tmp`);
      const fakeDir = path.join(tmpRoot, `${name}-fake`);
      const env = validateApiEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://qaeh:synthetic@localhost:5432/qaeh',
        TRUST_PROXY: 'false',
        APP_ORIGIN: 'http://127.0.0.1:8080',
        EVIDENCE_STORAGE_PROVIDER: 'fake',
        EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
        EVIDENCE_TEMP_DIR: tempDir,
      });
      const tempManager = new TempUploadManager(tempDir, env.evidenceTempMaxBytes);
      const leasedOperationIds = new Set<string>();
      const queryRaw = vi.fn(async () => [...leasedOperationIds].map((id) => ({ id })));
      const service = new EvidenceService(
        {
          client: { $queryRaw: queryRaw, $executeRaw: vi.fn(async () => 0) },
        } as unknown as PrismaService,
        new FakeEvidenceStorageAdapter({ storageDir: fakeDir }),
        new EvidenceValidator(),
        tempManager,
        env,
      );
      return { tempDir, tempManager, leasedOperationIds, queryRaw, service };
    }

    it('resolves ownership only after scanning the directory and removes nothing when ownership cannot be resolved', async () => {
      const tempDir = path.join(tmpRoot, 'ownership-order-tmp');
      const manager = new TempUploadManager(tempDir, 1024);
      await manager.ensurePrivateDir();
      const lateName = stagedName(LATE_OPERATION_ID);
      await fs.writeFile(path.join(tempDir, stagedName(ABANDONED_OPERATION_ID)), 'abandoned');

      // A file staged while ownership is being resolved was not in the scan, so it cannot be judged abandoned.
      expect(
        await manager.cleanupOrphanedFiles(async () => {
          await fs.writeFile(path.join(tempDir, lateName), 'staged during resolution');
          return new Set<string>();
        }),
      ).toBe(1);
      expect(await fs.readdir(tempDir)).toEqual([lateName]);

      // Unknown ownership leaves every file, including unparseable names, for a later pass.
      await fs.writeFile(path.join(tempDir, 'orphan.part'), 'leftover');
      await expect(
        manager.cleanupOrphanedFiles(async () => {
          throw new Error('lease view unavailable');
        }),
      ).rejects.toBeInstanceOf(StagedUploadOwnershipUnresolvedError);
      expect((await fs.readdir(tempDir)).sort()).toEqual([lateName, 'orphan.part'].sort());

      // A resolved lease view still protects its operation while other files are removed.
      expect(
        await manager.cleanupOrphanedFiles(async () => new Set([LATE_OPERATION_ID.toUpperCase()])),
      ).toBe(1);
      expect(await fs.readdir(tempDir)).toEqual([lateName]);
    });

    it('startup cleanup keeps a staged upload that begins after cleanup started and still removes abandoned files', async () => {
      const { tempDir, tempManager, leasedOperationIds, service } =
        buildStartupCleanupHarness('startup-race');
      await tempManager.ensurePrivateDir();
      const lateName = stagedName(LATE_OPERATION_ID);
      await fs.writeFile(path.join(tempDir, stagedName(ABANDONED_OPERATION_ID)), 'abandoned');

      const runCleanup = tempManager.cleanupOrphanedFiles.bind(tempManager);
      const cleanupSpy = vi
        .spyOn(tempManager, 'cleanupOrphanedFiles')
        .mockImplementationOnce(async (...args) => {
          // Another process starts an upload while cleanup is under way: lease row first, then the staged file.
          leasedOperationIds.add(LATE_OPERATION_ID);
          await fs.writeFile(path.join(tempDir, lateName), 'in-flight bytes');
          return runCleanup(...args);
        });
      try {
        await service.onModuleInit();
      } finally {
        cleanupSpy.mockRestore();
      }

      expect(await fs.readdir(tempDir)).toEqual([lateName]);
      expect(await fs.readFile(path.join(tempDir, lateName), 'utf8')).toBe('in-flight bytes');
    });

    it('startup cleanup leaves every staged file when the lease view cannot be read', async () => {
      const { tempDir, tempManager, queryRaw, service } = buildStartupCleanupHarness('startup-blind');
      await tempManager.ensurePrivateDir();
      const stagedFiles = [
        stagedName(ABANDONED_OPERATION_ID),
        stagedName(LATE_OPERATION_ID),
        'orphan.part',
      ].sort();
      for (const name of stagedFiles) {
        await fs.writeFile(path.join(tempDir, name), 'staged');
      }

      queryRaw.mockRejectedValueOnce(new Error('connection refused'));
      await service.onModuleInit();

      expect((await fs.readdir(tempDir)).sort()).toEqual(stagedFiles);
    });

    it('mutating reconciliation fails loudly instead of reporting success when the lease view cannot be read', async () => {
      const { tempDir, tempManager, queryRaw, service } = buildStartupCleanupHarness('reconcile-blind');
      await tempManager.ensurePrivateDir();
      await fs.writeFile(path.join(tempDir, stagedName(ABANDONED_OPERATION_ID)), 'staged');

      queryRaw.mockRejectedValueOnce(new Error('statement timeout'));
      await expect(service.reconcileUnresolvedOperations(ACTOR)).rejects.toBeInstanceOf(
        StagedUploadOwnershipUnresolvedError,
      );

      expect(await fs.readdir(tempDir)).toEqual([stagedName(ABANDONED_OPERATION_ID)]);
    });
  });

  describe('Ready evidence deletion, TempUploadManager.removeForOperation, and FakeEvidenceStorageAdapter faults (P1-07)', () => {
    it('removeForOperation removes matching temp files, ignores missing dirs, and refuses active in-flight files', async () => {
      const missingDir = path.join(tmpRoot, `missing-dir-${crypto.randomUUID()}`);
      const missingMgr = new TempUploadManager(missingDir, 1024 * 1024);
      expect(await missingMgr.removeForOperation(crypto.randomUUID())).toBe(true);

      const dir = path.join(tmpRoot, `rm-op-${crypto.randomUUID()}`);
      const mgr = new TempUploadManager(dir, 1024 * 1024);
      await mgr.ensurePrivateDir();
      const targetOp = crypto.randomUUID();
      const otherOp = crypto.randomUUID();
      const targetFile = path.join(dir, `upload-${targetOp}-1111.part`);
      const otherFile = path.join(dir, `upload-${otherOp}-2222.part`);
      await fs.writeFile(targetFile, 'target');
      await fs.writeFile(otherFile, 'other');
      await fs.mkdir(path.join(dir, 'nested-subdir'));

      // Active file blocks removal safely
      mgr.registerActiveFile(targetFile);
      expect(await mgr.removeForOperation(targetOp)).toBe(false);
      mgr.unregisterActiveFile(targetFile);

      // Once unregistered, only targetOp is removed and otherOp stays untouched
      expect(await mgr.removeForOperation(targetOp)).toBe(true);
      const remaining = await fs.readdir(dir);
      expect(remaining).toContain(`upload-${otherOp}-2222.part`);
      expect(remaining).not.toContain(`upload-${targetOp}-1111.part`);
    });

    it('FakeEvidenceStorageAdapter honors in-memory and file-backed fault flags for delete, locate, and read', async () => {
      const dir = path.join(tmpRoot, `fake-faults-${crypto.randomUUID()}`);
      const adapter = new FakeEvidenceStorageAdapter({ storageDir: dir });
      const payload = Buffer.from('synthetic-image-bytes');
      const sha = crypto.createHash('sha256').update(payload).digest('hex');
      const key = `evidence/${crypto.randomUUID()}`;
      await adapter.putOnce(key, Readable.from([payload]), 'image/png', sha);

      // In-memory failNextLocate, failNextRead, failNextDelete, and onDelete
      adapter.injectFault({ failNextLocate: 1 });
      await expect(adapter.locate(key)).rejects.toBeInstanceOf(StorageUncertainWriteError);
      expect(await adapter.locate(key)).not.toBeNull();

      adapter.injectFault({ failNextRead: 1 });
      await expect(adapter.read(key)).rejects.toBeInstanceOf(StorageUncertainWriteError);
      const stream = await adapter.read(key);
      stream.destroy();

      adapter.injectFault({ failNextDelete: 1 });
      await expect(adapter.delete(key)).rejects.toBeInstanceOf(StorageUncertainWriteError);
      expect(await adapter.locate(key)).not.toBeNull();

      let onDeleteCalled = false;
      adapter.injectFault({
        onDelete: async () => {
          onDeleteCalled = true;
        },
      });
      await adapter.delete(key);
      expect(onDeleteCalled).toBe(true);
      expect(await adapter.locate(key)).toBeNull();

      // File-backed fault plan survives adapter restart
      await adapter.putOnce(key, Readable.from([payload]), 'image/png', sha);
      await fs.writeFile(
        path.join(dir, '_fault-plan.json'),
        JSON.stringify({ failNextDelete: 1, failNextLocate: 1, failNextRead: 1 }),
      );
      const restarted = new FakeEvidenceStorageAdapter({ storageDir: dir });
      await expect(restarted.locate(key)).rejects.toBeInstanceOf(StorageUncertainWriteError);
      await expect(restarted.read(key)).rejects.toBeInstanceOf(StorageUncertainWriteError);
      await expect(restarted.delete(key)).rejects.toBeInstanceOf(StorageUncertainWriteError);
      await restarted.delete(key);
      expect(await restarted.locate(key)).toBeNull();
    });

    it('covers getEvidenceDeletionImpact and deleteEvidence impact checks, conflicts, retries, and synthetic ops', async () => {
      const tempDir = path.join(tmpRoot, `del-unit-tmp-${crypto.randomUUID()}`);
      const fakeDir = path.join(tmpRoot, `del-unit-fake-${crypto.randomUUID()}`);
      const env = validateApiEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://qaeh:synthetic@localhost:5432/qaeh',
        TRUST_PROXY: 'false',
        APP_ORIGIN: 'http://127.0.0.1:8080',
        EVIDENCE_STORAGE_PROVIDER: 'fake',
        EVIDENCE_FAKE_STORAGE_DIR: fakeDir,
        EVIDENCE_TEMP_DIR: tempDir,
      });
      const storage = new FakeEvidenceStorageAdapter({ storageDir: fakeDir });
      const tempManager = new TempUploadManager(tempDir, env.evidenceTempMaxBytes);
      const fixedNow = new Date('2026-12-24T12:00:00.000Z');

      interface EvRow {
        id: string;
        projectId: string;
        createdBy: string;
        state: 'Pending' | 'Ready' | 'Failed' | 'DeletionPending' | 'Deleted';
        title: string | null;
        storageKey: string | null;
        providerFileId: string | null;
        mimeType: string | null;
        byteSize: number | null;
        sha256: string | null;
        deletedAt: Date | null;
        findingCount: number;
      }
      interface OpRow {
        id: string;
        evidenceId: string;
        ownerId: string;
        storageKey: string;
        status: 'Pending' | 'Completed' | 'Failed' | 'DeletionPending' | 'Deleted';
        currentGeneration: number;
        canceledAt: Date | null;
        validatedByteSize: number | null;
      }

      const evMap = new Map<string, EvRow>();
      const opMap = new Map<string, OpRow>();

      const makeKey = (id: string) => `evidence/${id}`;
      const putStored = async (key: string) => {
        const buf = Buffer.from('png-bytes');
        await storage.putOnce(
          key,
          Readable.from([buf]),
          'image/png',
          crypto.createHash('sha256').update(buf).digest('hex'),
        );
      };

      const readyEvId = crypto.randomUUID();
      const readyOpId = crypto.randomUUID();
      await putStored(makeKey(readyOpId));
      evMap.set(readyEvId, {
        id: readyEvId,
        projectId: PROJECT_ID,
        createdBy: ACTOR.ownerId,
        state: 'Ready',
        title: 'Ready screenshot',
        storageKey: makeKey(readyOpId),
        providerFileId: makeKey(readyOpId),
        mimeType: 'image/png',
        byteSize: 9,
        sha256: 'a'.repeat(64),
        deletedAt: null,
        findingCount: 2,
      });
      opMap.set(readyOpId, {
        id: readyOpId,
        evidenceId: readyEvId,
        ownerId: ACTOR.ownerId,
        storageKey: makeKey(readyOpId),
        status: 'Completed',
        currentGeneration: 1,
        canceledAt: null,
        validatedByteSize: 9,
      });

      const pendingEvId = crypto.randomUUID();
      evMap.set(pendingEvId, {
        id: pendingEvId,
        projectId: PROJECT_ID,
        createdBy: ACTOR.ownerId,
        state: 'Pending',
        title: 'Pending upload',
        storageKey: null,
        providerFileId: null,
        mimeType: null,
        byteSize: null,
        sha256: null,
        deletedAt: null,
        findingCount: 0,
      });

      const noOpEvId = crypto.randomUUID();
      await putStored(makeKey(noOpEvId));
      evMap.set(noOpEvId, {
        id: noOpEvId,
        projectId: PROJECT_ID,
        createdBy: ACTOR.ownerId,
        state: 'Ready',
        title: 'Legacy Ready without op',
        storageKey: makeKey(noOpEvId),
        providerFileId: makeKey(noOpEvId),
        mimeType: 'image/png',
        byteSize: 9,
        sha256: 'b'.repeat(64),
        deletedAt: null,
        findingCount: 0,
      });

      const executeSql = (sql: string, values: unknown[]): unknown => {
        if (sql.includes('COUNT(DISTINCT "finding_id")')) {
          const ev = evMap.get(values[0] as string);
          return [{ cnt: ev?.findingCount ?? 0 }];
        }
        if (sql.includes('FROM "evidence_upload_operations"') && sql.includes('WHERE "evidence_id"')) {
          const evId = values[0] as string;
          const found = [...opMap.values()].find((o) => o.evidenceId === evId);
          return found
            ? [
                {
                  id: found.id,
                  owner_id: found.ownerId,
                  storage_key: found.storageKey,
                  status: found.status,
                  current_generation: found.currentGeneration,
                  canceled_at: found.canceledAt,
                  validated_byte_size: found.validatedByteSize,
                },
              ]
            : [];
        }
        if (sql.includes('FROM "evidence_upload_operations"') && sql.includes('WHERE "id"')) {
          const op = opMap.get(values[0] as string);
          return op
            ? [
                {
                  status: op.status,
                  current_generation: op.currentGeneration,
                  deleted_at: op.status === 'Deleted' ? fixedNow : null,
                },
              ]
            : [];
        }
        if (sql.includes('FROM "evidence"') && sql.includes('FOR UPDATE')) {
          const ev = evMap.get(values[0] as string);
          return ev
            ? [
                {
                  id: ev.id,
                  project_id: ev.projectId,
                  created_by: ev.createdBy,
                  state: ev.state,
                  storage_key: ev.storageKey,
                  provider_file_id: ev.providerFileId,
                  mime_type: ev.mimeType,
                  byte_size: ev.byteSize,
                  sha256: ev.sha256,
                  deleted_at: ev.deletedAt,
                },
              ]
            : [];
        }
        if (sql.includes('INSERT INTO "evidence_upload_operations"')) {
          const [id, evidenceId, ownerId, , storageKey] = values as [
            string,
            string,
            string,
            string,
            string,
          ];
          opMap.set(id, {
            id,
            evidenceId,
            ownerId,
            storageKey,
            status: 'DeletionPending',
            currentGeneration: 1,
            canceledAt: fixedNow,
            validatedByteSize: 9,
          });
          return 1;
        }
        if (sql.includes('UPDATE "evidence_upload_operations"') && sql.includes("'DeletionPending'")) {
          const [nextGen, , opId] = values as [number, bigint, string, number];
          const op = opMap.get(opId)!;
          op.status = 'DeletionPending';
          op.currentGeneration = nextGen;
          op.canceledAt = fixedNow;
          return 1;
        }
        if (sql.includes('UPDATE "evidence"') && sql.includes("'DeletionPending'")) {
          const ev = evMap.get(values[0] as string)!;
          ev.state = 'DeletionPending';
          return 1;
        }
        if (sql.includes('FROM "evidence_upload_attempts"') || sql.includes('FROM "evidence_staging_leases"')) {
          return [{ cnt: 0 }];
        }
        if (sql.includes('DELETE FROM "evidence_staging_leases"')) {
          return 0;
        }
        if (sql.includes('UPDATE "evidence_upload_operations"') && sql.includes("'Deleted'")) {
          const op = opMap.get(values[0] as string)!;
          op.status = 'Deleted';
          return 1;
        }
        if (sql.includes('UPDATE "evidence"') && sql.includes("'Deleted'")) {
          const ev = evMap.get(values[0] as string)!;
          ev.state = 'Deleted';
          ev.title = null;
          ev.deletedAt = fixedNow;
          return [{ deleted_at: fixedNow }];
        }
        return [];
      };

      const txStub = {
        $queryRaw: (tpl: TemplateStringsArray, ...vals: unknown[]) =>
          Promise.resolve(executeSql(tpl.join('?'), vals)),
        $executeRaw: (tpl: TemplateStringsArray, ...vals: unknown[]) =>
          Promise.resolve(executeSql(tpl.join('?'), vals)),
      };

      const prismaStub = {
        client: {
          ...txStub,
          $transaction: async <T>(fn: (tx: typeof txStub) => Promise<T>) => fn(txStub),
          evidence: {
            findFirst: async ({ where }: { where: { id: string; createdBy: string } }) => {
              const ev = evMap.get(where.id);
              if (!ev || ev.createdBy !== where.createdBy) {
                return null;
              }
              const op = [...opMap.values()].find((o) => o.evidenceId === ev.id);
              return {
                id: ev.id,
                projectId: ev.projectId,
                state: ev.state,
                title: ev.title,
                deletedAt: ev.deletedAt,
                uploadOperation: op ? { id: op.id } : null,
              };
            },
          },
        },
      } as unknown as PrismaService;

      const service = new EvidenceService(
        prismaStub,
        storage,
        new EvidenceValidator(),
        tempManager,
        env,
        { runStartupCleanup: false },
      );

      // Impact: missing -> 404, Pending -> 409, Ready -> counts
      await expect(
        service.getEvidenceDeletionImpact(ACTOR, crypto.randomUUID()),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.getEvidenceDeletionImpact(ACTOR, pendingEvId),
      ).rejects.toBeInstanceOf(EvidenceOperationException);
      const impact = await service.getEvidenceDeletionImpact(ACTOR, readyEvId);
      expect(impact.affectedFindingCount).toBe(2);
      expect(impact.affectedObservationCount).toBe(0);
      expect(impact.affectedRetestCount).toBe(0);
      expect(impact.canDelete).toBe(true);

      // Delete validation errors: negative count, omitted counts on Ready, wrong project, Pending state
      await expect(
        service.deleteEvidence(ACTOR, readyEvId, {
          projectId: PROJECT_ID,
          expectedFindingCount: -1,
          expectedObservationCount: 0,
          expectedRetestCount: 0,
        }),
      ).rejects.toBeInstanceOf(RequestValidationException);
      await expect(
        service.deleteEvidence(ACTOR, readyEvId, { projectId: PROJECT_ID }),
      ).rejects.toBeInstanceOf(RequestValidationException);
      await expect(
        service.deleteEvidence(ACTOR, readyEvId, {
          projectId: crypto.randomUUID(),
          expectedFindingCount: 2,
          expectedObservationCount: 0,
          expectedRetestCount: 0,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.deleteEvidence(ACTOR, pendingEvId, {
          projectId: PROJECT_ID,
          expectedFindingCount: 0,
          expectedObservationCount: 0,
          expectedRetestCount: 0,
        }),
      ).rejects.toBeInstanceOf(EvidenceOperationException);

      // Stale confirmation -> 409 DELETION_IMPACT_CHANGED
      await expect(
        service.deleteEvidence(ACTOR, readyEvId, {
          projectId: PROJECT_ID,
          expectedFindingCount: 1,
          expectedObservationCount: 0,
          expectedRetestCount: 0,
        }),
      ).rejects.toBeInstanceOf(EvidenceDeletionImpactConflictException);

      // Provider delete failure -> DeletionPending, then retry with just { projectId } -> Deleted, then idempotent!
      storage.injectFault({ failNextDelete: 1 });
      const pendingRes = await service.deleteEvidence(ACTOR, readyEvId, {
        projectId: PROJECT_ID,
        expectedFindingCount: 2,
        expectedObservationCount: 0,
        expectedRetestCount: 0,
      });
      expect(pendingRes.state).toBe('DeletionPending');
      expect(pendingRes.quotaReleased).toBe(false);

      const retriedRes = await service.deleteEvidence(ACTOR, readyEvId, { projectId: PROJECT_ID });
      expect(retriedRes.state).toBe('Deleted');
      expect(retriedRes.quotaReleased).toBe(true);
      expect(retriedRes.deletedAt).toBe(fixedNow.toISOString());

      const idempotentRes = await service.deleteEvidence(ACTOR, readyEvId, {
        projectId: PROJECT_ID,
      });
      expect(idempotentRes.state).toBe('Deleted');
      expect(idempotentRes.quotaReleased).toBe(true);

      const postDeleteImpact = await service.getEvidenceDeletionImpact(ACTOR, readyEvId);
      expect(postDeleteImpact.state).toBe('Deleted');
      expect(postDeleteImpact.title).toBeNull();
      expect(postDeleteImpact.canDelete).toBe(false);

      // Ready evidence without an upload operation creates a synthetic DeletionPending op and settles to Deleted
      const syntheticRes = await service.deleteEvidence(ACTOR, noOpEvId, {
        projectId: PROJECT_ID,
        expectedFindingCount: 0,
        expectedObservationCount: 0,
        expectedRetestCount: 0,
      });
      expect(syntheticRes.state).toBe('Deleted');
      expect(syntheticRes.quotaReleased).toBe(true);
    });

    it('covers fenced multipart file creation, abort signal cancellation, and TempUploadManager active-operation checks', async () => {
      const tempDir = path.join(tmpRoot, 'fenced-tmp');
      const manager = new TempUploadManager(tempDir, 10 * 1024 * 1024);
      const opId = crypto.randomUUID();

      // Active file check blocks removeForOperation until unregistered
      const manualFile = path.join(tempDir, `upload-${opId}-${crypto.randomUUID()}.part`);
      await manager.ensurePrivateDir();
      await fs.writeFile(manualFile, 'active-bytes', { mode: 0o600 });
      manager.registerActiveFile(manualFile);
      expect(manager.hasActiveFilesForOperation(opId)).toBe(true);
      expect(await manager.hasFilesForOperation(opId)).toBe(true);
      expect(await manager.removeForOperation(opId)).toBe(false);
      manager.unregisterActiveFile(manualFile);
      expect(await manager.removeForOperation(opId)).toBe(true);
      expect(await manager.hasFilesForOperation(opId)).toBe(false);

      // beforeCreateFile rejection prevents creating any file on disk
      const rejectedReq = buildMultipartRequest([
        {
          kind: 'file',
          fieldName: 'file',
          filename: 'late.png',
          mimeType: 'image/png',
          bytes: validPng,
        },
      ]);
      await expect(
        readSingleFileMultipartRequest(rejectedReq, manager, {
          allowedFields: new Set(),
          maxFileBytes: 1024 * 1024,
          maxReservedBytes: 1024 * 1024,
          operationId: opId,
          beforeCreateFile: async () => {
            throw new EvidenceOperationException({
              status: 409,
              code: 'OPERATION_NOT_RETRYABLE',
              message: 'Canceled or deleted upload operations cannot be retried.',
              operationId: opId,
            });
          },
        }),
      ).rejects.toMatchObject({
        details: { code: 'OPERATION_NOT_RETRYABLE' },
      });
      expect(await manager.hasFilesForOperation(opId)).toBe(false);

      // Pre-aborted abortSignal rejects immediately without creating a file
      const aborted = new AbortController();
      aborted.abort();
      const abortedReq = buildMultipartRequest([
        {
          kind: 'file',
          fieldName: 'file',
          filename: 'aborted.png',
          mimeType: 'image/png',
          bytes: validPng,
        },
      ]);
      await expect(
        readSingleFileMultipartRequest(abortedReq, manager, {
          allowedFields: new Set(),
          maxFileBytes: 1024 * 1024,
          maxReservedBytes: 1024 * 1024,
          operationId: opId,
          abortSignal: aborted.signal,
          beforeCreateFile: async (filePath) => fs.open(filePath, 'wx', 0o600),
        }),
      ).rejects.toBeInstanceOf(EvidenceOperationException);
      expect(await manager.hasFilesForOperation(opId)).toBe(false);

      // Successful fenced creation streams bytes and cleans up cleanly
      const okReq = buildMultipartRequest([
        {
          kind: 'file',
          fieldName: 'file',
          filename: 'ok.png',
          mimeType: 'image/png',
          bytes: validPng,
        },
      ]);
      const received = await readSingleFileMultipartRequest(okReq, manager, {
        allowedFields: new Set(),
        maxFileBytes: 1024 * 1024,
        maxReservedBytes: 1024 * 1024,
        operationId: opId,
        beforeCreateFile: async (filePath) => fs.open(filePath, 'wx', 0o600),
      });
      expect(received.byteSize).toBe(validPng.length);
      expect(await manager.hasFilesForOperation(opId)).toBe(true);
      await received.cleanup();
      expect(await manager.hasFilesForOperation(opId)).toBe(false);
    });
  });
});
