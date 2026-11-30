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
  EvidenceOperationException,
  RequestValidationException,
} from '../common/http-exception.filter';
import { validateApiEnv } from '../config/env.validation';
import type { PrismaService } from '../prisma/prisma.service';
import type { EvidenceStoragePort } from './evidence-storage.port';
import { EvidenceValidator } from './evidence-validator';
import { EvidenceService } from './evidence.service';
import { FakeEvidenceStorageAdapter } from './fake-evidence-storage.adapter';
import { readSingleFileMultipartRequest, TempUploadManager } from './multipart-upload.reader';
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
    const attempts = new Map<string, { id: string; operationId: string; state: string; settleFuture: boolean }>();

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
      if (sql.includes('FROM "evidence_upload_operations"') && sql.includes('FOR UPDATE')) {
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
          settleFuture: false,
        });
        return 1;
      }
      if (sql.includes('UPDATE "evidence_upload_attempts"') && sql.includes("'Committed'")) {
        const idOrOp = values[0] as string;
        const a = attempts.get(idOrOp);
        if (a) a.state = 'Committed';
        for (const item of attempts.values()) {
          if (item.operationId === idOrOp) item.state = 'Committed';
        }
        return 1;
      }
      if (sql.includes('UPDATE "evidence_upload_attempts"')) {
        const lastVal = values[values.length - 1] as string;
        const a = attempts.get(lastVal);
        if (a) {
          a.state = sql.includes('RejectedNoCommit') ? 'RejectedNoCommit' : String(values[0]);
        } else {
          for (const item of attempts.values()) {
            if (item.operationId === lastVal) item.state = 'RejectedNoCommit';
          }
        }
        return 1;
      }
      if (sql.includes('FROM "evidence_upload_attempts"')) {
        const opId = values[0] as string;
        const requireUnsettledWindow = sql.includes('settle_after');
        const cnt = [...attempts.values()].filter(
          (a) =>
            a.operationId === opId &&
            (requireUnsettledWindow
              ? (a.state === 'InFlight' || a.state === 'Uncertain') && a.settleFuture
              : a.state !== 'RejectedNoCommit'),
        ).length;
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
        const opId = values[values.length - 1] as string;
        const op = ops.get(opId)!;
        op.status = 'DeletionPending';
        op.canceledAt = fixedNow;
        op.currentGeneration += 1;
        op.leaseLive = false;
        return 1;
      }
      if (sql.includes("SET") && sql.includes("'Deleted'::\"upload_operation_status\"")) {
        const opId = values[values.length - 1] as string;
        const op = ops.get(opId)!;
        op.status = 'Deleted';
        op.reservedBytes = 0n;
        op.leaseLive = false;
        return 1;
      }
      if (sql.includes("SET") && sql.includes("'Deleted'::\"evidence_state\"")) {
        const evId = values[values.length - 1] as string;
        const ev = evidences.get(evId);
        if (ev) ev.state = 'Deleted';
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
        return [...ops.values()]
          .filter((o) => ['Pending', 'Failed', 'DeletionPending'].includes(o.status))
          .map((o) => ({
            id: o.id,
            evidence_id: o.evidenceId!,
            storage_key: o.storageKey,
            status: o.status,
            validated_sha256: o.validatedSha256!,
            validated_byte_size: o.validatedByteSize!,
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

    // 3. Uncertain write -> discard -> Deleted + idempotent repeat discard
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
    const discarded1 = await service.discardUploadOperation(ACTOR, uncOpId);
    expect(discarded1.state).toBe('Deleted');
    const discarded2 = await service.discardUploadOperation(ACTOR, uncOpId);
    expect(discarded2.state).toBe('Deleted');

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
    const delSummary = await service.reconcileUnresolvedOperations(ACTOR, {
      operationId: valFailRetryOpId,
    });
    expect(delSummary.completedDeletions).toContain(valFailRetryOpId);

    // 412 with missing HEAD -> 503 STORAGE_UNAVAILABLE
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
    await expect(
      service.uploadScreenshotFromRequest(ACTOR, chunkedNoLengthReq),
    ).rejects.toBeInstanceOf(EvidenceOperationException);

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
  });
});
