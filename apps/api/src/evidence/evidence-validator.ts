import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PayloadTooLargeException } from '@nestjs/common';
import sharp, { type Metadata } from 'sharp';
import { RequestValidationException } from '../common/http-exception.filter';

export type AcceptedScreenshotMimeType = 'image/png' | 'image/jpeg';

export interface ValidatedScreenshotFile {
  readonly mimeType: AcceptedScreenshotMimeType;
  readonly byteSize: number;
  readonly sha256: string;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
}

export interface EvidenceValidatorOptions {
  readonly maxBytes?: number;
  readonly maxPixels?: number;
  readonly maxConcurrency?: number;
}

export const DEFAULT_MAX_EVIDENCE_BYTES = 10_485_760;
export const DEFAULT_MAX_EVIDENCE_PIXELS = 25_000_000;
export const DEFAULT_DECODER_CONCURRENCY = 2;

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR = Buffer.from('IHDR', 'ascii');
const PNG_IEND_TRAILER = Buffer.from([
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

sharp.cache(false);
sharp.concurrency(1);

function invalidScreenshotFile(issue: string): RequestValidationException {
  return new RequestValidationException([
    {
      field: 'file',
      issues: [issue],
    },
  ]);
}

async function detectImageFormatAndTrailer(
  filePath: string,
  byteSize: number,
): Promise<{ format: 'png' | 'jpeg'; mimeType: AcceptedScreenshotMimeType }> {
  if (byteSize < 24) {
    throw invalidScreenshotFile('Screenshot file must be a valid non-empty PNG or JPEG image.');
  }

  const handle = await fsPromises.open(filePath, 'r');
  try {
    const head = Buffer.alloc(16);
    const tail = Buffer.alloc(12);
    await handle.read(head, 0, 16, 0);
    await handle.read(tail, 0, 12, byteSize - 12);

    if (
      head.subarray(0, 8).equals(PNG_HEADER) &&
      head.subarray(12, 16).equals(PNG_IHDR)
    ) {
      if (!tail.equals(PNG_IEND_TRAILER)) {
        throw invalidScreenshotFile('PNG file is truncated or missing its IEND trailer.');
      }
      return { format: 'png', mimeType: 'image/png' };
    }

    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
      if (tail[10] !== 0xff || tail[11] !== 0xd9) {
        throw invalidScreenshotFile('JPEG file is truncated or missing its EOI marker.');
      }
      return { format: 'jpeg', mimeType: 'image/jpeg' };
    }

    throw invalidScreenshotFile('Only valid PNG or JPEG screenshot images are permitted.');
  } finally {
    await handle.close();
  }
}

async function computeFileSha256(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  const readStream = fs.createReadStream(filePath);
  for await (const chunk of readStream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

class AsyncSemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {}

  public async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) {
        next();
      }
    }
  }
}

export class EvidenceValidator {
  private readonly maxBytes: number;
  private readonly maxPixels: number;
  private readonly semaphore: AsyncSemaphore;

  constructor(options: EvidenceValidatorOptions = {}) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_EVIDENCE_BYTES;
    this.maxPixels = options.maxPixels ?? DEFAULT_MAX_EVIDENCE_PIXELS;
    this.semaphore = new AsyncSemaphore(
      Math.max(1, options.maxConcurrency ?? DEFAULT_DECODER_CONCURRENCY),
    );
  }

  public async validateScreenshotFile(filePath: string): Promise<ValidatedScreenshotFile> {
    const stat = await fsPromises.stat(filePath);
    const byteSize = stat.size;

    if (byteSize <= 0) {
      throw invalidScreenshotFile('Screenshot file must not be empty.');
    }
    if (byteSize > this.maxBytes) {
      throw new PayloadTooLargeException();
    }

    const detected = await detectImageFormatAndTrailer(filePath, byteSize);
    const sha256 = await computeFileSha256(filePath);

    const dimensions = await this.semaphore.run(async () => {
      let metadata: Metadata;
      try {
        metadata = await sharp(filePath, {
          failOn: 'error',
          limitInputPixels: this.maxPixels,
          sequentialRead: true,
        }).metadata();
      } catch {
        throw invalidScreenshotFile(
          'Screenshot image failed decoding or exceeds the 25-megapixel limit.',
        );
      }

      const width = metadata.width ?? 0;
      const height = metadata.height ?? 0;
      const channels = metadata.channels ?? 0;
      const pages = metadata.pages ?? 1;

      if (
        metadata.format !== detected.format ||
        pages !== 1 ||
        width < 1 ||
        height < 1 ||
        channels < 1 ||
        width * height > this.maxPixels
      ) {
        throw invalidScreenshotFile(
          'Screenshot image failed format or 25-megapixel validation.',
        );
      }

      let decodedRawBytes = 0;
      const boundedDiscardSink = new Writable({
        highWaterMark: 64 * 1024,
        write(chunk: Buffer, _encoding, callback) {
          decodedRawBytes += chunk.length;
          callback();
        },
      });

      try {
        const decodeStream = sharp(filePath, {
          failOn: 'error',
          limitInputPixels: this.maxPixels,
          sequentialRead: true,
        }).raw();
        await pipeline(decodeStream, boundedDiscardSink);
      } catch {
        throw invalidScreenshotFile('Screenshot image bytes are corrupt or truncated.');
      }

      const expectedRawBytes = width * height * channels;
      if (decodedRawBytes !== expectedRawBytes) {
        throw invalidScreenshotFile('Decoded pixel stream ended prematurely.');
      }

      return { pixelWidth: width, pixelHeight: height };
    });

    return {
      mimeType: detected.mimeType,
      byteSize,
      sha256,
      pixelWidth: dimensions.pixelWidth,
      pixelHeight: dimensions.pixelHeight,
    };
  }
}
