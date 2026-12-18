import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { type AuthenticatedActor, CurrentActor } from '../auth/auth.decorators';
import { EmptyQueryDto } from '../health/health.dto';
import { ProjectIdParamDto } from '../sessions/sessions.dto';
import {
  AddFindingEvidenceLinksDto,
  CreateFindingDto,
  FindingDetailDto,
  FindingListResponseDto,
  ListFindingsQueryDto,
  ProjectFindingParamsDto,
} from './findings.dto';
import { FindingsService } from './findings.service';

@ApiTags('findings')
@Controller('projects/:projectId/findings')
export class FindingsController {
  constructor(@Inject(FindingsService) private readonly findingsService: FindingsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'private, no-store, no-transform')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({
    operationId: 'createProjectFinding',
    summary: 'Create an Open finding from a same-project test session with Ready evidence links',
  })
  @ApiHeader({ name: 'X-CSRF-Token', required: true, description: 'Session-bound anti-CSRF token' })
  @ApiCreatedResponse({
    description:
      'Open finding, links and creation event saved, or original finding returned on an identical submissionId replay',
    type: FindingDetailDto,
  })
  @ApiBadRequestResponse({
    description:
      'Validation failed, submissionId missing or malformed, origin session not in project, or evidence missing, foreign or not Ready',
  })
  @ApiUnauthorizedResponse({ description: 'Authentication is required' })
  @ApiForbiddenResponse({ description: 'Missing or invalid Origin or X-CSRF-Token' })
  @ApiNotFoundResponse({ description: 'Project was not found' })
  @ApiConflictResponse({
    description:
      'Project is archived and read-only (code CONFLICT), or submissionId was already used with different finding input or project (code FINDING_SUBMISSION_CONFLICT)',
  })
  public async createFinding(
    @Param() params: ProjectIdParamDto,
    @Query() _query: EmptyQueryDto,
    @Body() body: CreateFindingDto,
    @CurrentActor() actor: AuthenticatedActor | undefined,
  ): Promise<FindingDetailDto> {
    return this.findingsService.createFinding(actor, params.projectId, body);
  }

  @Get()
  @Header('Cache-Control', 'private, no-store, no-transform')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({
    operationId: 'listProjectFindings',
    summary: 'List findings in a project newest-first (50 per page)',
  })
  @ApiOkResponse({ description: 'Project findings', type: FindingListResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid project ID, cursor, limit or undeclared query parameter' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required' })
  @ApiNotFoundResponse({ description: 'Project was not found' })
  public async listFindings(
    @Param() params: ProjectIdParamDto,
    @Query() query: ListFindingsQueryDto,
    @CurrentActor() actor: AuthenticatedActor | undefined,
  ): Promise<FindingListResponseDto> {
    return this.findingsService.listFindings(actor, params.projectId, query);
  }

  @Get(':findingId')
  @Header('Cache-Control', 'private, no-store, no-transform')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({
    operationId: 'getProjectFinding',
    summary: 'Get a finding with its origin snapshot, evidence links and events',
  })
  @ApiOkResponse({ description: 'Finding details', type: FindingDetailDto })
  @ApiBadRequestResponse({ description: 'Invalid project or finding ID' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required' })
  @ApiNotFoundResponse({ description: 'Finding was not found in this project' })
  public async getFinding(
    @Param() params: ProjectFindingParamsDto,
    @Query() _query: EmptyQueryDto,
    @CurrentActor() actor: AuthenticatedActor | undefined,
  ): Promise<FindingDetailDto> {
    return this.findingsService.getFinding(actor, params.projectId, params.findingId);
  }

  @Post(':findingId/evidence-links')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store, no-transform')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({
    operationId: 'addFindingEvidenceLinks',
    summary: 'Link existing Ready same-project evidence to a finding idempotently',
  })
  @ApiHeader({ name: 'X-CSRF-Token', required: true, description: 'Session-bound anti-CSRF token' })
  @ApiOkResponse({ description: 'Finding with its current evidence links', type: FindingDetailDto })
  @ApiBadRequestResponse({ description: 'Validation failed or evidence missing, foreign or not Ready' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required' })
  @ApiForbiddenResponse({ description: 'Missing or invalid Origin or X-CSRF-Token' })
  @ApiNotFoundResponse({ description: 'Project or finding was not found, or parent mismatch' })
  @ApiConflictResponse({ description: 'Project is archived and read-only' })
  public async addEvidenceLinks(
    @Param() params: ProjectFindingParamsDto,
    @Query() _query: EmptyQueryDto,
    @Body() body: AddFindingEvidenceLinksDto,
    @CurrentActor() actor: AuthenticatedActor | undefined,
  ): Promise<FindingDetailDto> {
    return this.findingsService.addEvidenceLinks(actor, params.projectId, params.findingId, body);
  }
}
