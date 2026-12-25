import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { HttpStatus, PayloadTooLargeException } from '@nestjs/common';
import Busboy from 'busboy';
import {
  EvidenceOperationException,
  RequestValidationException,
} from '../common/http-exception.filter';

export const MAX_MULTIPART_ENVELOPE_BYTES = 65_536;
const MAX_FIELD_COUNT = 16;
const MAX_FIELD_VALUE_BYTES = 32_768;
const MAX_HEADER_PAIRS = 64;

export interface ReceivedMultipartUpload {
  readonly fields: ReadonlyMap<string, readonly string[]>;
  readonly tempFilePath: string;
  readonly originalFilename: string | null;
  readonly declaredMimeType: string | null;
  readonly byteSize: number;
  cleanup(): Promise<void>;
}

export interface ReadMultipartOptions {
  readonly allowedFields: ReadonlySet<string>;
  readonly maxFileBytes: number;
  readonly maxReservedBytes: number;
  readonly operationId?: string;
  readonly beforeCreateFile?: (tempFilePath: string) => Promise<fsPromises.FileHandle>;
  readonly abortSignal?: AbortSignal;
  readonly abortError?: () => Error;
}

export type ProtectedOperationIdsResolver = () => Promise<ReadonlySet<string>>;

export class StagedUploadOwnershipUnresolvedError extends Error {
  constructor(cause: unknown) {
    super('Upload ownership could not be resolved; staged files were left for a later cleanup pass.', {
      cause,
    });
    this.name = 'StagedUploadOwnershipUnresolvedError';
  }
}

const STAGED_OPERATION_TEMP_FILE_REGEX =
  /^upload-([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})-[0-9a-f-]+\.part$/i;

function stripAsciiControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) {
      out += value[i];
    }
  }
  return out;
}

function sanitizeOriginalFilename(rawFilename: string | undefined): string | null {
  if (!rawFilename) {
    return null;
  }
  const baseName = path.posix.basename(rawFilename.replace(/\\/g, '/')).trim();
  const cleaned = stripAsciiControlChars(baseName);
  if (!cleaned) {
    return null;
  }
  return cleaned.slice(0, 255);
}

export class TempUploadManager {
  private activeBytes = 0;
  private readonly activeFilePaths = new Set<string>();

  constructor(
    private readonly tempDir: string,
    private readonly maxTotalTempBytes: number,
  ) {}

  public get directoryPath(): string {
    return this.tempDir;
  }

  public registerActiveFile(filePath: string): void {
    this.activeFilePaths.add(path.resolve(filePath));
  }

  public unregisterActiveFile(filePath: string): void {
    this.activeFilePaths.delete(path.resolve(filePath));
  }

  public async ensurePrivateDir(): Promise<void> {
    await fsPromises.mkdir(this.tempDir, { recursive: true, mode: 0o700 });
    await fsPromises.chmod(this.tempDir, 0o700).catch(() => undefined);
  }

  // Another process creates an upload's lease before it stages the file, so a resolver evaluated after the scan covers
  // every file the scan returned. When ownership cannot be resolved nothing is removed and the error is raised.
  public async cleanupOrphanedFiles(
    protectedOperationIds: ReadonlySet<string> | ProtectedOperationIdsResolver = new Set(),
  ): Promise<number> {
    await this.ensurePrivateDir();
    const entries = await fsPromises.readdir(this.tempDir, { withFileTypes: true });
    let protectedLower: ReadonlySet<string>;
    try {
      const resolved =
        typeof protectedOperationIds === 'function'
          ? await protectedOperationIds()
          : protectedOperationIds;
      protectedLower = new Set([...resolved].map((operationId) => operationId.toLowerCase()));
    } catch (error: unknown) {
      throw new StagedUploadOwnershipUnresolvedError(error);
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const target = path.resolve(this.tempDir, entry.name);
      if (this.activeFilePaths.has(target)) {
        continue;
      }
      const match = STAGED_OPERATION_TEMP_FILE_REGEX.exec(entry.name);
      if (match && protectedLower.has(match[1]!.toLowerCase())) {
        continue;
      }
      await fsPromises.rm(target, { force: true });
      removed += 1;
    }
    if (this.activeFilePaths.size === 0) {
      this.activeBytes = 0;
    }
    return removed;
  }

  public hasActiveFilesForOperation(operationId: string): boolean {
    const targetOpLower = operationId.toLowerCase();
    for (const activePath of this.activeFilePaths) {
      const match = STAGED_OPERATION_TEMP_FILE_REGEX.exec(path.basename(activePath));
      if (match && match[1]!.toLowerCase() === targetOpLower) {
        return true;
      }
    }
    return false;
  }

  public async hasFilesForOperation(operationId: string): Promise<boolean> {
    await this.ensurePrivateDir();
    const targetOpLower = operationId.toLowerCase();
    const entries = await fsPromises.readdir(this.tempDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const match = STAGED_OPERATION_TEMP_FILE_REGEX.exec(entry.name);
      if (match && match[1]!.toLowerCase() === targetOpLower) {
        return true;
      }
    }
    return false;
  }

  public async removeForOperation(operationId: string): Promise<boolean> {
    await this.ensurePrivateDir();
    if (this.hasActiveFilesForOperation(operationId)) {
      return false;
    }
    const targetOpLower = operationId.toLowerCase();
    const entries = await fsPromises.readdir(this.tempDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const match = STAGED_OPERATION_TEMP_FILE_REGEX.exec(entry.name);
      if (!match || match[1]!.toLowerCase() !== targetOpLower) {
        continue;
      }
      const target = path.resolve(this.tempDir, entry.name);
      if (this.activeFilePaths.has(target)) {
        return false;
      }
      await fsPromises.rm(target, { force: true });
    }
    return !(await this.hasFilesForOperation(operationId));
  }

  public tryIncrementActiveBytes(delta: number): boolean {
    if (this.activeBytes + delta > this.maxTotalTempBytes) {
      return false;
    }
    this.activeBytes += delta;
    return true;
  }

  public releaseActiveBytes(delta: number): void {
    this.activeBytes = Math.max(0, this.activeBytes - delta);
  }
}

export async function readSingleFileMultipartRequest(
  req: IncomingMessage,
  tempManager: TempUploadManager,
  options: ReadMultipartOptions,
): Promise<ReceivedMultipartUpload> {
  const contentType = req.headers['content-type'] ?? '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    req.resume();
    throw new RequestValidationException([
      {
        field: 'file',
        issues: ['Request must use multipart/form-data encoding.'],
      },
    ]);
  }

  await tempManager.ensurePrivateDir();

  const tempFileName = options.operationId
    ? `upload-${options.operationId.toLowerCase()}-${crypto.randomUUID()}.part`
    : `upload-${crypto.randomUUID()}.part`;
  const tempFilePath = path.join(tempManager.directoryPath, tempFileName);

  const fields = new Map<string, string[]>();
  let fileCount = 0;
  let originalFilename: string | null = null;
  let declaredMimeType: string | null = null;
  let bytesTrackedInTempManager = 0;
  let fileBytesWritten = 0;
  let cleanedUp = false;
  let activeFileRegistered = false;
  let writeStream: fs.WriteStream | null = null;
  let writeDonePromise: Promise<void> | null = null;
  let fileSetupPromise: Promise<void> | null = null;
  let failureError: Error | null = null;

  const cleanup = async (): Promise<void> => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    try {
      if (fileSetupPromise) {
        await fileSetupPromise.catch(() => undefined);
      }
      if (writeStream && !writeStream.destroyed) {
        writeStream.destroy();
      }
      if (writeDonePromise) {
        await writeDonePromise.catch(() => undefined);
      }
      await fsPromises.rm(tempFilePath, { force: true }).catch(() => undefined);
    } finally {
      if (activeFileRegistered) {
        tempManager.unregisterActiveFile(tempFilePath);
        activeFileRegistered = false;
      }
      if (bytesTrackedInTempManager > 0) {
        tempManager.releaseActiveBytes(bytesTrackedInTempManager);
        bytesTrackedInTempManager = 0;
      }
    }
  };

  const recordFailureOnce = (err: Error): void => {
    if (!failureError) {
      failureError = err;
    }
  };

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finishResolve = () => {
      if (!settled) {
        settled = true;
        offListeners();
        resolve();
      }
    };
    const finishReject = (err: Error) => {
      if (!settled) {
        settled = true;
        offListeners();
        reject(err);
      }
    };

    if (options.abortSignal?.aborted) {
      recordFailureOnce(
        options.abortError?.() ??
          new EvidenceOperationException({
            status: HttpStatus.CONFLICT,
            code: 'OPERATION_NOT_RETRYABLE',
            message: 'Canceled or deleted upload operations cannot be retried.',
            operationId: options.operationId,
          }),
      );
      req.resume();
      reject(failureError!);
      return;
    }

    const busboy = Busboy({
      headers: req.headers,
      limits: {
        files: 2,
        fields: MAX_FIELD_COUNT,
        fieldSize: MAX_FIELD_VALUE_BYTES,
        headerPairs: MAX_HEADER_PAIRS,
        fileSize: options.maxFileBytes + 1,
      },
    });

    const onRequestAborted = () => {
      recordFailureOnce(new Error('Client disconnected during multipart upload.'));
      req.unpipe(busboy);
      busboy.destroy();
      finishReject(failureError!);
    };

    const onRequestClose = () => {
      if (!req.complete && !settled) {
        onRequestAborted();
      }
    };

    const onAbortSignal = () => {
      recordFailureOnce(
        options.abortError?.() ??
          new EvidenceOperationException({
            status: HttpStatus.CONFLICT,
            code: 'OPERATION_NOT_RETRYABLE',
            message: 'Canceled or deleted upload operations cannot be retried.',
            operationId: options.operationId,
          }),
      );
      req.unpipe(busboy);
      if (writeStream && !writeStream.destroyed) {
        writeStream.destroy();
      }
      busboy.destroy();
      finishReject(failureError!);
      req.resume();
    };

    const offListeners = () => {
      req.off('aborted', onRequestAborted);
      req.off('close', onRequestClose);
      options.abortSignal?.removeEventListener('abort', onAbortSignal);
    };

    busboy.on('error', () => {
      recordFailureOnce(
        new RequestValidationException([
          {
            field: 'file',
            issues: ['Malformed multipart/form-data payload.'],
          },
        ]),
      );
      req.resume();
      finishResolve();
    });

    req.on('aborted', onRequestAborted);
    req.on('close', onRequestClose);
    if (options.abortSignal) {
      options.abortSignal.addEventListener('abort', onAbortSignal, { once: true });
    }

    busboy.on('fieldsLimit', () => {
      recordFailureOnce(
        new RequestValidationException([
          {
            field: 'fields',
            issues: ['Multipart form exceeded maximum permitted field count.'],
          },
        ]),
      );
    });

    busboy.on('filesLimit', () => {
      recordFailureOnce(
        new RequestValidationException([
          {
            field: 'file',
            issues: ['Only one file may be uploaded per submission.'],
          },
        ]),
      );
    });

    busboy.on('field', (name: string, value: string, info) => {
      if (info.nameTruncated || info.valueTruncated) {
        recordFailureOnce(
          new RequestValidationException([
            {
              field: name || 'field',
              issues: ['Multipart field exceeded maximum permitted length.'],
            },
          ]),
        );
        return;
      }
      if (!options.allowedFields.has(name)) {
        recordFailureOnce(
          new RequestValidationException([
            {
              field: name,
              issues: [`Property "${name}" is not permitted.`],
            },
          ]),
        );
        return;
      }
      const list = fields.get(name) ?? [];
      list.push(value);
      fields.set(name, list);
    });

    const attachWriteStream = (
      ws: fs.WriteStream,
      fileStream: NodeJS.ReadableStream,
    ): void => {
      writeStream = ws;
      writeDonePromise = new Promise<void>((resWs, rejWs) => {
        ws.on('finish', () => resWs());
        ws.on('close', () => resWs());
        ws.on('error', (err) => rejWs(err));
      });

      fileStream.on('data', (chunk: Buffer) => {
        if (failureError) {
          return;
        }
        const nextSize = fileBytesWritten + chunk.length;
        if (nextSize > options.maxFileBytes) {
          recordFailureOnce(new PayloadTooLargeException());
          ws.end();
          fileStream.resume();
          return;
        }
        if (nextSize > options.maxReservedBytes) {
          recordFailureOnce(
            new EvidenceOperationException({
              status: HttpStatus.CONFLICT,
              code: 'QUOTA_EXCEEDED',
              message: 'Owner storage quota is insufficient for this upload.',
            }),
          );
          ws.end();
          fileStream.resume();
          return;
        }
        if (!tempManager.tryIncrementActiveBytes(chunk.length)) {
          recordFailureOnce(
            new EvidenceOperationException({
              status: HttpStatus.SERVICE_UNAVAILABLE,
              code: 'TEMP_STORAGE_FULL',
              message: 'Temporary upload workspace is currently full. Retry shortly.',
            }),
          );
          ws.end();
          fileStream.resume();
          return;
        }
        bytesTrackedInTempManager += chunk.length;
        fileBytesWritten = nextSize;
        if (!ws.write(chunk)) {
          fileStream.pause();
          ws.once('drain', () => {
            fileStream.resume();
          });
        }
      });

      fileStream.on('end', () => {
        ws.end();
      });

      const readableLike = fileStream as NodeJS.ReadableStream & {
        readableEnded?: boolean;
        destroyed?: boolean;
      };
      if (readableLike.readableEnded || readableLike.destroyed) {
        ws.end();
      }
    };

    busboy.on('file', (fieldName: string, fileStream, info) => {
      fileCount += 1;
      if (fieldName !== 'file' || fileCount > 1 || failureError) {
        if (fieldName !== 'file') {
          recordFailureOnce(
            new RequestValidationException([
              {
                field: fieldName,
                issues: [`Property "${fieldName}" is not permitted.`],
              },
            ]),
          );
        } else if (fileCount > 1) {
          recordFailureOnce(
            new RequestValidationException([
              {
                field: 'file',
                issues: ['Only one file may be uploaded per submission.'],
              },
            ]),
          );
        }
        fileStream.resume();
        return;
      }

      originalFilename = sanitizeOriginalFilename(info.filename);
      declaredMimeType = info.mimeType ?? null;

      let limitHit = false;
      let streamError = false;
      fileStream.on('limit', () => {
        limitHit = true;
        recordFailureOnce(new PayloadTooLargeException());
        if (writeStream) {
          writeStream.end();
        }
        fileStream.resume();
      });
      fileStream.on('error', () => {
        streamError = true;
        recordFailureOnce(
          new RequestValidationException([
            {
              field: 'file',
              issues: ['Malformed multipart file stream.'],
            },
          ]),
        );
        if (writeStream) {
          writeStream.destroy();
        }
      });

      if (!options.beforeCreateFile) {
        tempManager.registerActiveFile(tempFilePath);
        activeFileRegistered = true;
        const ws = fs.createWriteStream(tempFilePath, { flags: 'wx', mode: 0o600 });
        attachWriteStream(ws, fileStream);
        return;
      }

      fileStream.pause();
      req.pause();

      fileSetupPromise = (async () => {
        let fh: fsPromises.FileHandle | null = null;
        try {
          if (failureError || cleanedUp || options.abortSignal?.aborted) {
            fileStream.resume();
            req.resume();
            return;
          }
          tempManager.registerActiveFile(tempFilePath);
          activeFileRegistered = true;
          fh = await options.beforeCreateFile!(tempFilePath);
          if (failureError || cleanedUp || limitHit || streamError || options.abortSignal?.aborted) {
            await fh.close().catch(() => undefined);
            fh = null;
            await fsPromises.rm(tempFilePath, { force: true }).catch(() => undefined);
            fileStream.resume();
            req.resume();
            return;
          }
          const ws = fh.createWriteStream({ autoClose: true });
          fh = null;
          attachWriteStream(ws, fileStream);
          req.resume();
          fileStream.resume();
        } catch (err: unknown) {
          if (fh) {
            await fh.close().catch(() => undefined);
            await fsPromises.rm(tempFilePath, { force: true }).catch(() => undefined);
          }
          recordFailureOnce(
            err instanceof Error ? err : new Error('Failed to stage temporary upload file.'),
          );
          req.unpipe(busboy);
          busboy.destroy();
          finishReject(failureError!);
          fileStream.resume();
          req.resume();
        }
      })();
    });

    busboy.on('close', () => {
      finishResolve();
    });

    req.pipe(busboy);
  }).catch(async (err: unknown) => {
    await cleanup();
    throw err;
  });

  if (fileSetupPromise) {
    await fileSetupPromise;
  }

  if (writeDonePromise) {
    try {
      await writeDonePromise;
    } catch {
      await cleanup();
      throw new EvidenceOperationException({
        status: HttpStatus.SERVICE_UNAVAILABLE,
        code: 'TEMP_STORAGE_ERROR',
        message: 'Unable to stage temporary upload bytes.',
      });
    }
  }

  if (failureError) {
    await cleanup();
    throw failureError;
  }

  if (fileCount !== 1) {
    await cleanup();
    throw new RequestValidationException([
      {
        field: 'file',
        issues: ['Select exactly one screenshot image file to upload.'],
      },
    ]);
  }

  return {
    fields,
    tempFilePath,
    originalFilename,
    declaredMimeType,
    byteSize: fileBytesWritten,
    cleanup,
  };
}
