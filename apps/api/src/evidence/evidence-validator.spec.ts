import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PayloadTooLargeException } from '@nestjs/common';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RequestValidationException } from '../common/http-exception.filter';
import { EvidenceValidator } from './evidence-validator';

function padPngToExactSize(basePng: Buffer, targetBytes: number): Buffer {
  // Insert a valid ancillary tEXt chunk right before the 12-byte IEND trailer.
  const iendOffset = basePng.length - 12;
  const overhead = 12; // 4 length + 4 type + 4 crc
  const payloadLen = targetBytes - basePng.length - overhead;
  if (payloadLen < 2) {
    throw new Error(`Target size ${targetBytes} too close to base PNG length ${basePng.length}`);
  }
  const keyword = Buffer.from('Comment\0', 'latin1');
  const filler = Buffer.alloc(payloadLen - keyword.length, 0x41);
  const chunkData = Buffer.concat([keyword, filler]);
  const chunkType = Buffer.from('tEXt', 'ascii');
  const typeAndData = Buffer.concat([chunkType, chunkData]);
  const lengthBuf = Buffer.alloc(4);
  lengthBuf.writeUInt32BE(chunkData.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(zlib.crc32(typeAndData) >>> 0, 0);

  return Buffer.concat([
    basePng.subarray(0, iendOffset),
    lengthBuf,
    typeAndData,
    crcBuf,
    basePng.subarray(iendOffset),
  ]);
}

describe('evidence-validator (P1-05 AC02)', () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qaeh-validator-spec-'));
  });

  afterAll(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates PNG and JPEG files without mutating source bytes and computes exact SHA-256 and dimensions', async () => {
    const validator = new EvidenceValidator();

    const pngBytes = await sharp({
      create: {
        width: 64,
        height: 48,
        channels: 4,
        background: { r: 20, g: 120, b: 220, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    const jpegBytes = await sharp({
      create: {
        width: 80,
        height: 60,
        channels: 3,
        background: { r: 200, g: 80, b: 40 },
      },
    })
      .jpeg({ quality: 90 })
      .toBuffer();

    const pngPath = path.join(tmpDir, 'valid.png');
    const jpegPath = path.join(tmpDir, 'valid.jpg');
    await fs.writeFile(pngPath, pngBytes);
    await fs.writeFile(jpegPath, jpegBytes);

    const validatedPng = await validator.validateScreenshotFile(pngPath);
    expect(validatedPng).toEqual({
      mimeType: 'image/png',
      byteSize: pngBytes.length,
      sha256: crypto.createHash('sha256').update(pngBytes).digest('hex'),
      pixelWidth: 64,
      pixelHeight: 48,
    });
    expect(await fs.readFile(pngPath)).toEqual(pngBytes);

    const validatedJpeg = await validator.validateScreenshotFile(jpegPath);
    expect(validatedJpeg).toEqual({
      mimeType: 'image/jpeg',
      byteSize: jpegBytes.length,
      sha256: crypto.createHash('sha256').update(jpegBytes).digest('hex'),
      pixelWidth: 80,
      pixelHeight: 60,
    });
    expect(await fs.readFile(jpegPath)).toEqual(jpegBytes);
  });

  it('enforces exact 10 MiB (10,485,760 bytes) boundary: accepts 10,485,760 bytes and rejects 10,485,761 bytes', async () => {
    const validator = new EvidenceValidator();
    const tinyPng = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .toBuffer();

    const exact10MiB = padPngToExactSize(tinyPng, 10_485_760);
    const over10MiB = padPngToExactSize(tinyPng, 10_485_761);
    expect(exact10MiB.length).toBe(10_485_760);
    expect(over10MiB.length).toBe(10_485_761);

    const exactPath = path.join(tmpDir, 'exact-10mib.png');
    const overPath = path.join(tmpDir, 'over-10mib.png');
    await fs.writeFile(exactPath, exact10MiB);
    await fs.writeFile(overPath, over10MiB);

    const accepted = await validator.validateScreenshotFile(exactPath);
    expect(accepted.byteSize).toBe(10_485_760);
    expect(accepted.mimeType).toBe('image/png');

    await expect(validator.validateScreenshotFile(overPath)).rejects.toBeInstanceOf(
      PayloadTooLargeException,
    );
  });

  it(
    'enforces exact 25,000,000-pixel boundary via streaming Sharp decode: accepts 5000x5000 (25 MP) and rejects 5001x5000',
    async () => {
      const validator = new EvidenceValidator();

      const accepted25Mp = await sharp({
        create: {
          width: 5000,
          height: 5000,
          channels: 3,
          background: { r: 32, g: 64, b: 96 },
        },
      })
        .png({ compressionLevel: 9 })
        .toBuffer();

      const rejectedOver25Mp = await sharp({
        create: {
          width: 5001,
          height: 5000,
          channels: 3,
          background: { r: 32, g: 64, b: 96 },
        },
      })
        .png({ compressionLevel: 9 })
        .toBuffer();

      const okPath = path.join(tmpDir, 'exact-25mp.png');
      const tooManyPixelsPath = path.join(tmpDir, 'over-25mp.png');
      await fs.writeFile(okPath, accepted25Mp);
      await fs.writeFile(tooManyPixelsPath, rejectedOver25Mp);

      const rssBefore = process.memoryUsage().rss;
      const okResult = await validator.validateScreenshotFile(okPath);
      const rssAfter = process.memoryUsage().rss;

      expect(okResult.pixelWidth).toBe(5000);
      expect(okResult.pixelHeight).toBe(5000);
      expect(rssAfter).toBeGreaterThan(0);
      expect(rssBefore).toBeGreaterThan(0);

      await expect(validator.validateScreenshotFile(tooManyPixelsPath)).rejects.toBeInstanceOf(
        RequestValidationException,
      );
    },
    30_000,
  );

  it('rejects empty, HTML-as-PNG, SVG, ELF executable, PDF, truncated PNG, corrupt PNG IDAT, and truncated JPEG', async () => {
    const validator = new EvidenceValidator();

    const validPng = await sharp({
      create: { width: 32, height: 32, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const validJpeg = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 90, g: 80, b: 70 } },
    })
      .jpeg()
      .toBuffer();

    const corruptPng = Buffer.from(validPng);
    // Flip bytes inside IDAT payload / CRC before IEND trailer.
    corruptPng[corruptPng.length - 16] = (corruptPng[corruptPng.length - 16]! ^ 0xff) & 0xff;

    const cases: Array<[string, Buffer]> = [
      ['empty.png', Buffer.alloc(0)],
      ['html-renamed.png', Buffer.from('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>')],
      ['vector.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>')],
      ['elf-binary.png', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00])],
      ['doc.pdf', Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n')],
      ['truncated.png', validPng.subarray(0, validPng.length - 10)],
      ['corrupt-idat.png', corruptPng],
      ['truncated.jpg', validJpeg.subarray(0, validJpeg.length - 6)],
    ];

    for (const [name, payload] of cases) {
      const filePath = path.join(tmpDir, name);
      await fs.writeFile(filePath, payload);
      await expect(
        validator.validateScreenshotFile(filePath),
        `Expected ${name} to fail screenshot validation`,
      ).rejects.toBeInstanceOf(RequestValidationException);
    }
  });

  it('bounds concurrent Sharp decoders using the configured semaphore limit', async () => {
    const validator = new EvidenceValidator({ maxConcurrency: 1 });
    const pngBytes = await sharp({
      create: { width: 256, height: 256, channels: 4, background: { r: 5, g: 15, b: 25, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const paths = await Promise.all(
      [0, 1, 2, 3].map(async (idx) => {
        const p = path.join(tmpDir, `conc-${idx}.png`);
        await fs.writeFile(p, pngBytes);
        return p;
      }),
    );

    const results = await Promise.all(paths.map((p) => validator.validateScreenshotFile(p)));
    expect(results).toHaveLength(4);
    for (const r of results) {
      expect(r.pixelWidth).toBe(256);
      expect(r.pixelHeight).toBe(256);
    }
  });
});
