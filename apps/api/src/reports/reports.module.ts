import { Module } from '@nestjs/common';
import { ReportBuilderService } from './report-builder.service';
import { ReportsController } from './reports.controller';

@Module({
  controllers: [ReportsController],
  providers: [ReportBuilderService],
  exports: [ReportBuilderService],
})
export class ReportsModule {}
