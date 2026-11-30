import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { EvidenceStoragePort, PutOnceOptions, StoredFile } from './evidence-storage.port';
import {
  StorageObjectNotFoundError,
  StoragePreconditionFailedError,
  StorageProviderRejectedError,
  StorageUncertainWriteError,
} from './r2-evidence-storage.adapter';

export interface FakeStorageOptions {
  readonly storageDir?: string;
}

export interface FakeFaultPlan {
  failNextPutOnce?: number;
  uncertainNextPutOnce?: number;
  delayPutOnceMs?: number;
  onPutOnce?: (storageKey: string, bytes: Buffer, sha256: string) => Promise<void>;
}

interface StoredMetaRecord {
  readonly key: string;
  readonly sha256: string | null;
  readonly byteSize: number | null;
  readonly mimeType: string;
  readonly etag: string;
}

async function collectReadable(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export class FakeEvidenceStorageAdapter implements EvidenceStoragePort {
  private readonly storageDir: string;
  private faultPlan: FakeFaultPlan | null = null;
  private putCalls = 0;
  private locateCalls = 0;
  private readCalls = 0;
  private deleteCalls = 0;

  constructor(options: FakeStorageOptions = {}) {
    this.storageDir = options.storageDir ?? path.join(os.tmpdir(), 'qaeh-fake-storage');
  }

  public injectFault(plan: FakeFaultPlan | null): void {
    this.faultPlan = plan ? { ...plan } : null;
  }

  public resetStatsForTest(): void {
    this.putCalls = 0;
    this.locateCalls = 0;
    this.readCalls = 0;
    this.deleteCalls = 0;
    this.faultPlan = null;
  }

  public getStatsForTest(): {
    readonly putCalls: number;
    readonly locateCalls: number;
    readonly readCalls: number;
    readonly deleteCalls: number;
  } {
    return {
      putCalls: this.putCalls,
      locateCalls: this.locateCalls,
      readCalls: this.readCalls,
      deleteCalls: this.deleteCalls,
    };
  }

  public async listStoredKeysForTest(): Promise<string[]> {
    await fsPromises.mkdir(this.storageDir, { recursive: true, mode: 0o700 });
    const entries = await fsPromises.readdir(this.storageDir);
    const keys: string[] = [];
    for (const entry of entries.sort()) {
      if (!entry.endsWith('.meta.json')) {
        continue;
      }
      const raw = await fsPromises.readFile(path.join(this.storageDir, entry), 'utf8');
      const parsed = JSON.parse(raw) as StoredMetaRecord;
      keys.push(parsed.key);
    }
    return keys;
  }

  public async writeRawObjectForTest(
    storageKey: string,
    bytes: Buffer,
    meta: { sha256: string | null; byteSize: number | null; mimeType?: string },
  ): Promise<void> {
    await fsPromises.mkdir(this.storageDir, { recursive: true, mode: 0o700 });
    const { dataPath, metaPath } = this.pathsForKey(storageKey);
    const record: StoredMetaRecord = {
      key: storageKey,
      sha256: meta.sha256,
      byteSize: meta.byteSize,
      mimeType: meta.mimeType ?? 'image/png',
      etag: `"fake-${crypto.randomUUID()}"`,
    };
    await fsPromises.writeFile(dataPath, bytes, { mode: 0o600 });
    await fsPromises.writeFile(metaPath, JSON.stringify(record), { mode: 0o600 });
  }

  private pathsForKey(storageKey: string): { dataPath: string; metaPath: string } {
    const encoded = Buffer.from(storageKey, 'utf8').toString('base64url');
    return {
      dataPath: path.join(this.storageDir, `${encoded}.bin`),
      metaPath: path.join(this.storageDir, `${encoded}.meta.json`),
    };
  }

  private async consumeFileFaultPlan(): Promise<'fail' | 'uncertain' | null> {
    const planFile = path.join(this.storageDir, '_fault-plan.json');
    try {
      const raw = await fsPromises.readFile(planFile, 'utf8');
      const parsed = JSON.parse(raw) as {
        failNextPutOnce?: number;
        uncertainNextPutOnce?: number;
      };
      if (typeof parsed.failNextPutOnce === 'number' && parsed.failNextPutOnce > 0) {
        parsed.failNextPutOnce -= 1;
        await fsPromises.writeFile(planFile, JSON.stringify(parsed), { mode: 0o600 });
        return 'fail';
      }
      if (typeof parsed.uncertainNextPutOnce === 'number' && parsed.uncertainNextPutOnce > 0) {
        parsed.uncertainNextPutOnce -= 1;
        await fsPromises.writeFile(planFile, JSON.stringify(parsed), { mode: 0o600 });
        return 'uncertain';
      }
      return null;
    } catch {
      return null;
    }
  }

  public async putOnce(
    storageKey: string,
    byteStream: Readable,
    mimeType: string,
    checksum: string,
    _options?: PutOnceOptions,
  ): Promise<StoredFile> {
    this.putCalls += 1;
    await fsPromises.mkdir(this.storageDir, { recursive: true, mode: 0o700 });
    const bytes = await collectReadable(byteStream);
    const normalizedSha = checksum.trim().toLowerCase();

    const fileFault = await this.consumeFileFaultPlan();
    if (fileFault === 'fail') {
      throw new StorageProviderRejectedError();
    }
    if (fileFault === 'uncertain') {
      await this.writeRawObjectForTest(storageKey, bytes, {
        sha256: normalizedSha,
        byteSize: bytes.length,
        mimeType,
      });
      throw new StorageUncertainWriteError();
    }

    const plan = this.faultPlan;
    if (plan) {
      if (plan.delayPutOnceMs && plan.delayPutOnceMs > 0) {
        const ms = plan.delayPutOnceMs;
        plan.delayPutOnceMs = undefined;
        await new Promise((resolve) => setTimeout(resolve, ms));
      }
      if (typeof plan.failNextPutOnce === 'number' && plan.failNextPutOnce > 0) {
        plan.failNextPutOnce -= 1;
        throw new StorageProviderRejectedError();
      }
      if (typeof plan.uncertainNextPutOnce === 'number' && plan.uncertainNextPutOnce > 0) {
        plan.uncertainNextPutOnce -= 1;
        await this.writeRawObjectForTest(storageKey, bytes, {
          sha256: normalizedSha,
          byteSize: bytes.length,
          mimeType,
        });
        throw new StorageUncertainWriteError();
      }
      if (plan.onPutOnce) {
        const hook = plan.onPutOnce;
        plan.onPutOnce = undefined;
        await hook(storageKey, bytes, normalizedSha);
        const existingAfterHook = await this.locate(storageKey);
        if (existingAfterHook) {
          return existingAfterHook;
        }
      }
    }

    const { dataPath, metaPath } = this.pathsForKey(storageKey);
    try {
      await fsPromises.access(metaPath);
      throw new StoragePreconditionFailedError();
    } catch (error: unknown) {
      if (error instanceof StoragePreconditionFailedError) {
        throw error;
      }
    }

    const record: StoredMetaRecord = {
      key: storageKey,
      sha256: normalizedSha,
      byteSize: bytes.length,
      mimeType,
      etag: `"fake-${crypto.randomUUID()}"`,
    };

    const tempData = `${dataPath}.${crypto.randomUUID()}.tmp`;
    const tempMeta = `${metaPath}.${crypto.randomUUID()}.tmp`;
    await fsPromises.writeFile(tempData, bytes, { mode: 0o600 });
    await fsPromises.writeFile(tempMeta, JSON.stringify(record), { mode: 0o600 });
    await fsPromises.rename(tempData, dataPath);

    try {
      // Exclusive link guarantees atomic If-None-Match: * even across concurrent putOnce calls!
      await fsPromises.link(tempMeta, metaPath);
      await fsPromises.unlink(tempMeta).catch(() => undefined);
    } catch {
      await fsPromises.unlink(tempMeta).catch(() => undefined);
      throw new StoragePreconditionFailedError();
    }

    return {
      providerFileId: storageKey,
      sha256: record.sha256,
      byteSize: record.byteSize,
      etag: record.etag,
    };
  }

  public async locate(storageKey: string): Promise<StoredFile | null> {
    this.locateCalls += 1;
    const { metaPath } = this.pathsForKey(storageKey);
    try {
      const raw = await fsPromises.readFile(metaPath, 'utf8');
      const parsed = JSON.parse(raw) as StoredMetaRecord;
      return {
        providerFileId: parsed.key,
        sha256: parsed.sha256,
        byteSize: parsed.byteSize,
        etag: parsed.etag,
      };
    } catch {
      return null;
    }
  }

  public async read(providerFileId: string): Promise<Readable> {
    this.readCalls += 1;
    const { dataPath } = this.pathsForKey(providerFileId);
    try {
      await fsPromises.access(dataPath);
    } catch {
      throw new StorageObjectNotFoundError();
    }
    return fs.createReadStream(dataPath);
  }

  public async delete(providerFileId: string): Promise<void> {
    this.deleteCalls += 1;
    const { dataPath, metaPath } = this.pathsForKey(providerFileId);
    await Promise.all([
      fsPromises.rm(metaPath, { force: true }),
      fsPromises.rm(dataPath, { force: true }),
    ]);
  }
}
