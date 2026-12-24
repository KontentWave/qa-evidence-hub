import type { Readable } from 'node:stream';

export const EVIDENCE_STORAGE_PORT = Symbol('EVIDENCE_STORAGE_PORT');

export interface StoredFile {
  readonly providerFileId: string;
  readonly sha256: string | null;
  readonly byteSize: number | null;
  readonly etag?: string | null;
}

export interface PutOnceOptions {
  readonly byteSize?: number;
  readonly signal?: AbortSignal;
}

export interface LocateOptions {
  readonly signal?: AbortSignal;
}

export interface EvidenceStoragePort {
  putOnce(
    storageKey: string,
    byteStream: Readable,
    mimeType: string,
    checksum: string,
    options?: PutOnceOptions,
  ): Promise<StoredFile>;

  locate(storageKey: string, options?: LocateOptions): Promise<StoredFile | null>;

  read(providerFileId: string): Promise<Readable>;

  delete(providerFileId: string): Promise<void>;
}
