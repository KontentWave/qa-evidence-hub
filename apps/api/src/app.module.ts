import { type DynamicModule, Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module';
import { ClientsModule } from './clients/clients.module';
import type { ApiEnv } from './config/env.validation';
import { EvidenceModule } from './evidence/evidence.module';
import type { EvidenceModuleOptions } from './evidence/evidence.service';
import { FindingsModule } from './findings/findings.module';
import { HealthModule } from './health/health.module';
import { PrismaModule } from './prisma/prisma.module';
import { ProjectsModule } from './projects/projects.module';
import { ReportsModule } from './reports/reports.module';
import { SessionsModule } from './sessions/sessions.module';

@Module({})
export class AppModule {
  public static register(env: ApiEnv, options?: EvidenceModuleOptions): DynamicModule {
    return {
      module: AppModule,
      imports: [
        PrismaModule.register(env),
        HealthModule,
        AuthModule,
        ClientsModule,
        ProjectsModule,
        SessionsModule,
        EvidenceModule.register(env, options),
        FindingsModule,
        ReportsModule,
      ],
    };
  }
}
