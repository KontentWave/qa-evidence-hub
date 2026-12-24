import { Controller, Get, Header, Inject, Param, Query } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { type AuthenticatedActor, CurrentActor } from '../auth/auth.decorators';
import { EmptyQueryDto } from '../health/health.dto';
import { ReportBuilderService } from './report-builder.service';
import { ClientProjectReportParamsDto, ProjectReportDto } from './reports.dto';

@ApiTags('reports')
@Controller('clients/:clientId/projects/:projectId/report')
export class ReportsController {
  constructor(
    @Inject(ReportBuilderService) private readonly reportBuilderService: ReportBuilderService,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store, no-transform')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({
    operationId: 'getProjectReport',
    summary:
      'Build a consistent project-wide printable report snapshot including all sessions, findings and linked evidence',
  })
  @ApiOkResponse({ description: 'Consistent project report snapshot', type: ProjectReportDto })
  @ApiBadRequestResponse({ description: 'Invalid client ID, project ID, or undeclared query parameter' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required' })
  @ApiNotFoundResponse({ description: 'Client or project was not found' })
  public async getProjectReport(
    @Param() params: ClientProjectReportParamsDto,
    @Query() _query: EmptyQueryDto,
    @CurrentActor() actor: AuthenticatedActor | undefined,
  ): Promise<ProjectReportDto> {
    return this.reportBuilderService.buildProjectReport(actor, params.clientId, params.projectId);
  }
}
