import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEvidenceStorageAdapter } from './fake-evidence-storage.adapter';
import {
  R2EvidenceStorageAdapter,
  StorageObjectNotFoundError,
  StoragePreconditionFailedError,
  StorageProviderRejectedError,
  StorageUncertainWriteError,
} from './r2-evidence-storage.adapter';

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('R2EvidenceStorageAdapter and FakeEvidenceStorageAdapter (P1-05)', () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qaeh-storage-spec-'));
  });

  afterAll(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('sends single conditional PutObject with If-None-Match: * and x-amz-meta-sha256, and maps 412 to a precondition failure and 503 and network errors to uncertain writes', async () => {
    const sendMock = vi.fn();
    const adapter = new R2EvidenceStorageAdapter({
      endpoint: 'https://synthetic-account.eu.r2.cloudflarestorage.com',
      region: 'auto',
      bucket: 'qaeh-private-test',
      accessKeyId: 'synthetic-key-id',
      secretAccessKey: 'synthetic-secret-key',
      client: {
        send: sendMock,
        destroy: vi.fn(),
      },
    });

    const payload = Buffer.from('png-bytes-unchanged');
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');

    sendMock.mockResolvedValueOnce({ ETag: '"opaque-etag-1"' });
    const stored = await adapter.putOnce(
      'evidence/11111111-2222-4333-8444-555555555555',
      Readable.from(payload),
      'image/png',
      sha256,
      { byteSize: payload.length },
    );

    expect(stored).toEqual({
      providerFileId: 'evidence/11111111-2222-4333-8444-555555555555',
      sha256,
      byteSize: payload.length,
      etag: '"opaque-etag-1"',
    });

    const sentCmd = sendMock.mock.calls[0]?.[0];
    expect(sentCmd).toBeInstanceOf(PutObjectCommand);
    expect(sentCmd.input).toMatchObject({
      Bucket: 'qaeh-private-test',
      Key: 'evidence/11111111-2222-4333-8444-555555555555',
      ContentType: 'image/png',
      ContentLength: payload.length,
      IfNoneMatch: '*',
      StorageClass: 'STANDARD',
      Metadata: {
        sha256,
      },
    });

    // 412 Precondition Failed -> StoragePreconditionFailedError
    sendMock.mockRejectedValueOnce(
      Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), {
        name: 'PreconditionFailed',
        $metadata: { httpStatusCode: 412 },
      }),
    );
    await expect(
      adapter.putOnce(
        'evidence/11111111-2222-4333-8444-555555555555',
        Readable.from(payload),
        'image/png',
        sha256,
        { byteSize: payload.length },
      ),
    ).rejects.toBeInstanceOf(StoragePreconditionFailedError);

    // 503 ServiceUnavailable -> StorageUncertainWriteError (the origin may still commit the conditional PUT)
    sendMock.mockRejectedValueOnce(
      Object.assign(new Error('ServiceUnavailable'), {
        name: 'ServiceUnavailable',
        $metadata: { httpStatusCode: 503 },
      }),
    );
    await expect(
      adapter.putOnce(
        'evidence/11111111-2222-4333-8444-555555555555',
        Readable.from(payload),
        'image/png',
        sha256,
        { byteSize: payload.length },
      ),
    ).rejects.toBeInstanceOf(StorageUncertainWriteError);

    // Socket reset / timeout without HTTP response -> StorageUncertainWriteError
    sendMock.mockRejectedValueOnce(
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    );
    await expect(
      adapter.putOnce(
        'evidence/11111111-2222-4333-8444-555555555555',
        Readable.from(payload),
        'image/png',
        sha256,
        { byteSize: payload.length },
      ),
    ).rejects.toBeInstanceOf(StorageUncertainWriteError);
  });

  describe('putOnce outcome classification for SDK-shaped provider errors', () => {
    const storageKey = 'evidence/55555555-6666-4777-8888-999999999999';
    const payload = Buffer.from('png-bytes-unchanged');
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');

    function createPutHarness() {
      const sendMock = vi.fn();
      const adapter = new R2EvidenceStorageAdapter({
        endpoint: 'https://synthetic-account.eu.r2.cloudflarestorage.com',
        region: 'auto',
        bucket: 'qaeh-private-test',
        accessKeyId: 'synthetic-key-id',
        secretAccessKey: 'synthetic-secret-key',
        client: {
          send: sendMock,
          destroy: vi.fn(),
        },
      });
      const putOnce = () =>
        adapter.putOnce(storageKey, Readable.from(payload), 'image/png', sha256, {
          byteSize: payload.length,
        });
      const putOutcome = () =>
        putOnce().then(
          () => null,
          (error: unknown) => error,
        );
      return { sendMock, putOnce, putOutcome };
    }

    // Mirrors what @aws-sdk/client-s3 surfaces: S3ServiceException with the status only in $metadata, and the name
    // "Unknown" (message "UnknownError") when the gateway answers without an S3 XML error body.
    const sdkError = (httpStatusCode: number | undefined, name: string, message: string) =>
      new S3ServiceException({
        name,
        message,
        $fault: httpStatusCode !== undefined && httpStatusCode < 500 ? 'client' : 'server',
        $metadata: httpStatusCode === undefined ? {} : { httpStatusCode },
      });

    it.each([
      [500, 'InternalError', 'We encountered an internal error. Please try again.'],
      [502, 'Unknown', 'UnknownError'],
      [503, 'ServiceUnavailable', 'ServiceUnavailable'],
      [504, 'Unknown', 'UnknownError'],
      [524, 'Unknown', 'UnknownError'],
      [599, 'Unknown', 'UnknownError'],
    ] as const)(
      'treats HTTP %i (%s) as an uncertain write: the origin may still commit the single conditional PUT',
      async (status, name, message) => {
        const { sendMock, putOutcome } = createPutHarness();
        sendMock.mockRejectedValueOnce(sdkError(status, name, message));

        const outcome = await putOutcome();

        expect(outcome).toBeInstanceOf(StorageUncertainWriteError);
        expect(outcome).not.toBeInstanceOf(StorageProviderRejectedError);
        expect(sendMock).toHaveBeenCalledTimes(1);
        const sentCommand = sendMock.mock.calls[0]?.[0];
        expect(sentCommand).toBeInstanceOf(PutObjectCommand);
        expect(sentCommand.input).toMatchObject({
          Key: storageKey,
          IfNoneMatch: '*',
          Metadata: { sha256 },
        });
      },
    );

    it.each([
      [400, 'InvalidDigest', 'The Content-MD5 or checksum value you specified is not valid'],
      [400, 'BadDigest', 'The checksum you specified did not match what we received'],
      [401, 'Unauthorized', 'Unauthorized'],
      [403, 'AccessDenied', 'Access Denied'],
      [403, 'SignatureDoesNotMatch', 'The request signature we calculated does not match'],
      [404, 'NoSuchBucket', 'The specified bucket does not exist'],
      [411, 'MissingContentLength', 'You must provide the Content-Length HTTP header'],
    ] as const)(
      'keeps documented pre-commit rejection HTTP %i %s a provider rejection',
      async (status, name, message) => {
        const { sendMock, putOutcome } = createPutHarness();
        sendMock.mockRejectedValueOnce(sdkError(status, name, message));

        const outcome = await putOutcome();

        expect(outcome).toBeInstanceOf(StorageProviderRejectedError);
        expect(outcome).not.toBeInstanceOf(StorageUncertainWriteError);
      },
    );

    it.each([
      ['an undocumented 4xx code', 400, 'SomethingNew'],
      ['a non-XML 403 from a gateway', 403, 'Unknown'],
      ['a documented code with a 5xx status', 500, 'AccessDenied'],
      ['a documented code with another 4xx status', 400, 'AccessDenied'],
      ['a request timeout', 408, 'RequestTimeout'],
      ['a rate limit while another write to the key may be running', 429, 'TooManyRequests'],
      ['a client disconnect that proves nothing about the commit', 400, 'ClientDisconnect'],
      ['a documented code without an HTTP status', undefined, 'InvalidDigest'],
    ] as const)('treats %s (%s %s) as an uncertain write', async (_label, status, name) => {
      const { sendMock, putOutcome } = createPutHarness();
      sendMock.mockRejectedValueOnce(sdkError(status, name, name));

      const outcome = await putOutcome();

      expect(outcome).toBeInstanceOf(StorageUncertainWriteError);
      expect(outcome).not.toBeInstanceOf(StorageProviderRejectedError);
    });

    it('keeps HTTP 412 on its dedicated HEAD reconciliation path', async () => {
      const { sendMock, putOutcome } = createPutHarness();
      sendMock.mockRejectedValueOnce(sdkError(412, 'PreconditionFailed', 'PreconditionFailed'));

      expect(await putOutcome()).toBeInstanceOf(StoragePreconditionFailedError);
    });
  });

  it('implements locate, read, and idempotent delete on R2EvidenceStorageAdapter', async () => {
    const sendMock = vi.fn();
    const adapter = new R2EvidenceStorageAdapter({
      endpoint: 'https://synthetic-account.eu.r2.cloudflarestorage.com',
      region: 'auto',
      bucket: 'qaeh-private-test',
      accessKeyId: 'synthetic-key-id',
      secretAccessKey: 'synthetic-secret-key',
      client: {
        send: sendMock,
        destroy: vi.fn(),
      },
    });

    const sha256 = 'a'.repeat(64);
    const locateController = new AbortController();
    sendMock.mockResolvedValueOnce({
      ContentLength: 512,
      Metadata: { sha256: sha256.toUpperCase() },
      ETag: 'W/"opaque"',
    });
    const located = await adapter.locate('evidence/22222222-3333-4444-8555-666666666666', {
      signal: locateController.signal,
    });
    expect(sendMock.mock.calls[0]?.[0]).toBeInstanceOf(HeadObjectCommand);
    expect(sendMock.mock.calls[0]?.[1]).toEqual({ abortSignal: locateController.signal });
    expect(located).toEqual({
      providerFileId: 'evidence/22222222-3333-4444-8555-666666666666',
      sha256,
      byteSize: 512,
      etag: 'W/"opaque"',
    });

    // Missing x-amz-meta-sha256 returns sha256: null so caller blocks Ready
    sendMock.mockResolvedValueOnce({
      ContentLength: 512,
      Metadata: {},
    });
    const missingMeta = await adapter.locate('evidence/22222222-3333-4444-8555-666666666666');
    expect(missingMeta).toEqual({
      providerFileId: 'evidence/22222222-3333-4444-8555-666666666666',
      sha256: null,
      byteSize: 512,
      etag: null,
    });

    // 404 NotFound -> null
    sendMock.mockRejectedValueOnce(
      Object.assign(new Error('NotFound'), {
        name: 'NotFound',
        $metadata: { httpStatusCode: 404 },
      }),
    );
    expect(await adapter.locate('evidence/22222222-3333-4444-8555-666666666666')).toBeNull();

    // read -> stream
    sendMock.mockResolvedValueOnce({
      Body: Readable.from(Buffer.from('exact-bytes')),
    });
    const readStream = await adapter.read('evidence/22222222-3333-4444-8555-666666666666');
    expect(sendMock.mock.calls[3]?.[0]).toBeInstanceOf(GetObjectCommand);
    expect((await streamToBuffer(readStream)).toString('utf8')).toBe('exact-bytes');

    // read 404 -> StorageObjectNotFoundError
    sendMock.mockRejectedValueOnce(
      Object.assign(new Error('NoSuchKey'), {
        name: 'NoSuchKey',
        $metadata: { httpStatusCode: 404 },
      }),
    );
    await expect(
      adapter.read('evidence/22222222-3333-4444-8555-666666666666'),
    ).rejects.toBeInstanceOf(StorageObjectNotFoundError);

    // delete is idempotent on both 204 and 404
    sendMock.mockResolvedValueOnce({});
    await adapter.delete('evidence/22222222-3333-4444-8555-666666666666');
    expect(sendMock.mock.calls[5]?.[0]).toBeInstanceOf(DeleteObjectCommand);

    sendMock.mockRejectedValueOnce(
      Object.assign(new Error('NoSuchKey'), {
        name: 'NoSuchKey',
        $metadata: { httpStatusCode: 404 },
      }),
    );
    await expect(
      adapter.delete('evidence/22222222-3333-4444-8555-666666666666'),
    ).resolves.toBeUndefined();

    // WebStream transformToWebStream support, missing Body, and error mappings on locate/read/delete + destroy
    sendMock.mockResolvedValueOnce({
      Body: {
        transformToWebStream: () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('web-stream-bytes'));
              controller.close();
            },
          }),
      },
    });
    const webOut = await streamToBuffer(
      await adapter.read('evidence/22222222-3333-4444-8555-666666666666'),
    );
    expect(webOut.toString('utf8')).toBe('web-stream-bytes');

    sendMock.mockResolvedValueOnce({ Body: undefined });
    await expect(
      adapter.read('evidence/22222222-3333-4444-8555-666666666666'),
    ).rejects.toBeInstanceOf(StorageObjectNotFoundError);

    sendMock.mockResolvedValueOnce({ Body: {} });
    await expect(
      adapter.read('evidence/22222222-3333-4444-8555-666666666666'),
    ).rejects.toBeInstanceOf(StorageProviderRejectedError);

    sendMock.mockRejectedValueOnce(
      Object.assign(new Error('InternalError'), { $metadata: { httpStatusCode: 500 } }),
    );
    await expect(
      adapter.locate('evidence/22222222-3333-4444-8555-666666666666'),
    ).rejects.toBeInstanceOf(StorageProviderRejectedError);

    sendMock.mockRejectedValueOnce(
      Object.assign(new Error('InternalError'), { $metadata: { httpStatusCode: 500 } }),
    );
    await expect(
      adapter.delete('evidence/22222222-3333-4444-8555-666666666666'),
    ).rejects.toBeInstanceOf(StorageProviderRejectedError);

    adapter.destroy();
  });

  it('enforces conditional creation, exact byte round-trip, fault injection, and idempotent delete in FakeEvidenceStorageAdapter', async () => {
    const fakeDir = path.join(tmpDir, 'fake-bucket');
    const fake = new FakeEvidenceStorageAdapter({
      storageDir: fakeDir,
    });
    const key = 'evidence/33333333-4444-4555-8666-777777777777';
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

    await expect(fake.read(key)).rejects.toBeInstanceOf(StorageObjectNotFoundError);

    // Programmatic fault injection: failNextPutOnce and uncertainNextPutOnce
    fake.injectFault({ failNextPutOnce: 1 });
    await expect(
      fake.putOnce(key, Readable.from(bytes), 'image/png', sha256),
    ).rejects.toBeInstanceOf(StorageProviderRejectedError);

    const uncertainKey = 'evidence/44444444-5555-4666-8777-888888888888';
    fake.injectFault({ uncertainNextPutOnce: 1, delayPutOnceMs: 5 });
    await expect(
      fake.putOnce(uncertainKey, Readable.from(bytes), 'image/png', sha256),
    ).rejects.toBeInstanceOf(StorageUncertainWriteError);
    expect((await fake.locate(uncertainKey))?.sha256).toBe(sha256);
    await fake.delete(uncertainKey);
    fake.injectFault(null);

    // File-based fault plan (_fault-plan.json) for container E2E fault injection
    await fs.writeFile(
      path.join(fakeDir, '_fault-plan.json'),
      JSON.stringify({ failNextPutOnce: 1 }),
    );
    await expect(
      fake.putOnce(key, Readable.from(bytes), 'image/png', sha256),
    ).rejects.toBeInstanceOf(StorageProviderRejectedError);

    await fs.writeFile(
      path.join(fakeDir, '_fault-plan.json'),
      JSON.stringify({ uncertainNextPutOnce: 1 }),
    );
    await expect(
      fake.putOnce(uncertainKey, Readable.from(bytes), 'image/png', sha256),
    ).rejects.toBeInstanceOf(StorageUncertainWriteError);
    await fake.delete(uncertainKey);

    expect(await fake.locate(key)).toBeNull();

    const stored = await fake.putOnce(key, Readable.from(bytes), 'image/png', sha256, {
      byteSize: bytes.length,
    });
    expect(stored.providerFileId).toBe(key);
    expect(stored.sha256).toBe(sha256);
    expect(stored.byteSize).toBe(bytes.length);
    expect(await fake.listStoredKeysForTest()).toEqual([key]);
    expect(fake.getStatsForTest().putCalls).toBeGreaterThanOrEqual(4);

    // Second putOnce on same key must fail with 412 Precondition Failed!
    await expect(
      fake.putOnce(key, Readable.from(bytes), 'image/png', sha256, { byteSize: bytes.length }),
    ).rejects.toBeInstanceOf(StoragePreconditionFailedError);

    const located = await fake.locate(key);
    expect(located?.sha256).toBe(sha256);
    expect(located?.byteSize).toBe(bytes.length);

    const fetched = await streamToBuffer(await fake.read(key));
    expect(fetched).toEqual(bytes);

    await fake.delete(key);
    await fake.delete(key); // idempotent repeat delete
    expect(await fake.locate(key)).toBeNull();
  });
});
