import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { EvidenceStoragePort, PutOnceOptions, StoredFile } from './evidence-storage.port';

export class StoragePreconditionFailedError extends Error {
  constructor(message = 'Object already exists at conditional storage key.') {
    super(message);
    this.name = 'StoragePreconditionFailedError';
  }
}

export class StorageProviderRejectedError extends Error {
  constructor(message = 'Storage provider rejected upload before commit.') {
    super(message);
    this.name = 'StorageProviderRejectedError';
  }
}

export class StorageUncertainWriteError extends Error {
  constructor(message = 'Storage upload outcome is uncertain.') {
    super(message);
    this.name = 'StorageUncertainWriteError';
  }
}

export class StorageObjectNotFoundError extends Error {
  constructor(message = 'Stored evidence object was not found.') {
    super(message);
    this.name = 'StorageObjectNotFoundError';
  }
}

export interface R2StorageConfig {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly client?: Pick<S3Client, 'send' | 'destroy'>;
}

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;
const HTTP_GATEWAY_TIMEOUT = 504;

function extractS3ErrorInfo(error: unknown): {
  readonly statusCode: number | undefined;
  readonly name: string;
} {
  if (typeof error !== 'object' || error === null) {
    return { statusCode: undefined, name: '' };
  }
  const maybeMeta = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata;
  const statusCode =
    typeof maybeMeta?.httpStatusCode === 'number' ? maybeMeta.httpStatusCode : undefined;
  const name = typeof (error as { name?: unknown }).name === 'string' ? String((error as { name: string }).name) : '';
  return { statusCode, name };
}

function isS3NotFound(error: unknown): boolean {
  const info = extractS3ErrorInfo(error);
  return (
    info.statusCode === 404 ||
    info.name === 'NotFound' ||
    info.name === 'NoSuchKey'
  );
}

export class R2EvidenceStorageAdapter implements EvidenceStoragePort {
  private readonly bucket: string;
  private readonly client: Pick<S3Client, 'send' | 'destroy'>;

  constructor(config: R2StorageConfig) {
    this.bucket = config.bucket;
    this.client =
      config.client ??
      new S3Client({
        region: config.region,
        endpoint: config.endpoint,
        forcePathStyle: true,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
      });
  }

  public async putOnce(
    storageKey: string,
    byteStream: Readable,
    mimeType: string,
    checksum: string,
    options?: PutOnceOptions,
  ): Promise<StoredFile> {
    const normalizedSha = checksum.trim().toLowerCase();
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: storageKey,
      Body: byteStream,
      ContentType: mimeType,
      ...(options?.byteSize !== undefined ? { ContentLength: options.byteSize } : {}),
      IfNoneMatch: '*',
      StorageClass: 'STANDARD',
      Metadata: {
        sha256: normalizedSha,
      },
    });

    try {
      const response = await this.client.send(
        command,
        options?.signal ? { abortSignal: options.signal } : undefined,
      );
      return {
        providerFileId: storageKey,
        sha256: normalizedSha,
        byteSize: options?.byteSize ?? null,
        etag: response.ETag ?? null,
      };
    } catch (error: unknown) {
      if (
        error instanceof StoragePreconditionFailedError ||
        error instanceof StorageProviderRejectedError ||
        error instanceof StorageUncertainWriteError
      ) {
        throw error;
      }

      const info = extractS3ErrorInfo(error);
      if (info.statusCode === 412 || info.name === 'PreconditionFailed') {
        throw new StoragePreconditionFailedError();
      }
      // A gateway timeout only says the gateway stopped waiting; the origin may still commit the conditional PUT.
      if (info.statusCode === HTTP_GATEWAY_TIMEOUT) {
        throw new StorageUncertainWriteError();
      }
      if (info.statusCode !== undefined && info.statusCode >= 400 && info.statusCode <= 599) {
        throw new StorageProviderRejectedError();
      }
      throw new StorageUncertainWriteError();
    }
  }

  public async locate(storageKey: string): Promise<StoredFile | null> {
    try {
      const response = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: storageKey,
        }),
      );

      const rawSha = response.Metadata?.sha256?.trim() ?? '';
      const sha256 = SHA256_HEX_REGEX.test(rawSha) ? rawSha.toLowerCase() : null;
      const byteSize =
        typeof response.ContentLength === 'number' && Number.isFinite(response.ContentLength)
          ? response.ContentLength
          : null;

      return {
        providerFileId: storageKey,
        sha256,
        byteSize,
        etag: response.ETag ?? null,
      };
    } catch (error: unknown) {
      if (isS3NotFound(error)) {
        return null;
      }
      throw new StorageProviderRejectedError('Failed to query private object metadata.');
    }
  }

  public async read(providerFileId: string): Promise<Readable> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: providerFileId,
        }),
      );
      if (!response.Body) {
        throw new StorageObjectNotFoundError();
      }
      if (response.Body instanceof Readable) {
        return response.Body;
      }
      if (typeof (response.Body as { transformToWebStream?: unknown }).transformToWebStream === 'function') {
        const webStream = (
          response.Body as { transformToWebStream: () => NodeWebReadableStream }
        ).transformToWebStream();
        return Readable.fromWeb(webStream);
      }
      throw new StorageProviderRejectedError('Unsupported storage response stream.');
    } catch (error: unknown) {
      if (error instanceof StorageObjectNotFoundError || error instanceof StorageProviderRejectedError) {
        throw error;
      }
      if (isS3NotFound(error)) {
        throw new StorageObjectNotFoundError();
      }
      throw new StorageProviderRejectedError('Failed to read private object stream.');
    }
  }

  public async delete(providerFileId: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: providerFileId,
        }),
      );
    } catch (error: unknown) {
      if (isS3NotFound(error)) {
        return;
      }
      throw new StorageProviderRejectedError('Failed to delete private object.');
    }
  }

  public destroy(): void {
    this.client.destroy();
  }
}
