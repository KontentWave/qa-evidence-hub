import { type DynamicModule, Module } from '@nestjs/common';
import { API_ENV, type ApiEnv } from '../config/env.validation';
import { EVIDENCE_STORAGE_PORT } from './evidence-storage.port';
import { EvidenceValidator } from './evidence-validator';
import { EvidenceController } from './evidence.controller';
import {
  EVIDENCE_MODULE_OPTIONS,
  type EvidenceModuleOptions,
  EvidenceService,
} from './evidence.service';
import { FakeEvidenceStorageAdapter } from './fake-evidence-storage.adapter';
import { TempUploadManager } from './multipart-upload.reader';
import { R2EvidenceStorageAdapter } from './r2-evidence-storage.adapter';

@Module({})
export class EvidenceModule {
  public static register(env: ApiEnv, options?: EvidenceModuleOptions): DynamicModule {
    return {
      global: true,
      module: EvidenceModule,
      controllers: [EvidenceController],
      providers: [
        {
          provide: API_ENV,
          useValue: env,
        },
        {
          provide: EVIDENCE_MODULE_OPTIONS,
          useValue: {
            runStartupCleanup: options?.runStartupCleanup ?? true,
          } satisfies EvidenceModuleOptions,
        },
        {
          provide: EvidenceValidator,
          useFactory: () =>
            new EvidenceValidator({
              maxBytes: env.evidenceMaxBytes,
              maxPixels: env.evidenceMaxPixels,
              maxConcurrency: env.evidenceDecoderConcurrency,
            }),
        },
        {
          provide: TempUploadManager,
          useFactory: () => new TempUploadManager(env.evidenceTempDir, env.evidenceTempMaxBytes),
        },
        {
          provide: EVIDENCE_STORAGE_PORT,
          useFactory: () => {
            if (env.evidenceStorageProvider === 'fake') {
              return new FakeEvidenceStorageAdapter({
                storageDir: env.evidenceFakeStorageDir,
              });
            }
            const r2 = env.r2Config!;
            return new R2EvidenceStorageAdapter({
              endpoint: r2.endpoint,
              region: r2.region,
              bucket: r2.bucket,
              accessKeyId: r2.accessKeyId,
              secretAccessKey: r2.secretAccessKey,
            });
          },
        },
        EvidenceService,
      ],
      exports: [EvidenceService, EVIDENCE_STORAGE_PORT],
    };
  }
}
