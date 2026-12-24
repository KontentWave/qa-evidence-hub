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
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiConsumes,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiProduces,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { pipeline } from 'node:stream/promises';
import {
  type AuthenticatedActor,
  type AuthenticatedRequest,
  CurrentActor,
} from '../auth/auth.decorators';
import { EmptyQueryDto } from '../health/health.dto';
import { ProjectIdParamDto } from '../sessions/sessions.dto';
import {
  DeleteEvidenceDto,
  DeleteEvidenceResponseDto,
  DiscardEvidenceBodyDto,
  DiscardEvidenceResponseDto,
  EvidenceDeletionImpactDto,
  EvidenceDto,
  EvidenceIdParamDto,
  EvidenceListResponseDto,
  ListProjectEvidenceQueryDto,
  OperationIdParamDto,
  RetryScreenshotMultipartSchemaDto,
  UploadScreenshotMultipartSchemaDto,
} from './evidence.dto';
import { EvidenceService } from './evidence.service';

@ApiTags('evidence')
@Controller()
export class EvidenceController {
  constructor(@Inject(EvidenceService) private readonly evidenceService: EvidenceService) {}

  @Post('evidence')
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'private, no-store, no-transform')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({
    operationId: 'uploadScreenshotEvidence',
    summary: 'Capture and store a validated PNG or JPEG screenshot in an active project',
  })
  @ApiConsumes('multipart/form-data')
  @ApiHeader({
    name: 'X-CSRF-Token',
    required: true,
    description: 'Session-bound anti-CSRF token',
  })
  @ApiBody({ type: UploadScreenshotMultipartSchemaDto })
  @ApiCreatedResponse({ description: 'Screenshot evidence stored and finalized Ready', type: EvidenceDto })
  @ApiBadRequestResponse({ description: 'Validation failed before provider upload' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required' })
  @ApiForbiddenResponse({ description: 'Missing or invalid Origin or X-CSRF-Token' })
  @ApiNotFoundResponse({ description: 'Target project or session was not found' })
  @ApiConflictResponse({
    description: 'Project archived, active upload lease occupied, quota exceeded, or integrity conflict',
  })
  @ApiPayloadTooLargeResponse({ description: 'File exceeds the 10 MiB (10,485,760-byte) limit' })
  @ApiServiceUnavailableResponse({
    description: 'Storage write or finalization failed; retry or discard using returned operationId',
  })
  public async uploadScreenshot(
    @Query() _query: EmptyQueryDto,
    @Req() req: AuthenticatedRequest,
    @CurrentActor() actor: AuthenticatedActor | undefined,
  ): Promise<EvidenceDto> {
    return this.evidenceService.uploadScreenshotFromRequest(actor, req);
  }

  @Post('evidence/operations/:operationId/retry')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store, no-transform')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({
    operationId: 'retryScreenshotUpload',
    summary: 'Retry an unfinished Pending or Failed upload operation with identical file bytes',
  })
  @ApiConsumes('multipart/form-data')
  @ApiHeader({
    name: 'X-CSRF-Token',
    required: true,
    description: 'Session-bound anti-CSRF token',
  })
  @ApiBody({ type: RetryScreenshotMultipartSchemaDto })
  @ApiOkResponse({ description: 'Upload operation reconciled and finalized Ready', type: EvidenceDto })
  @ApiBadRequestResponse({ description: 'Invalid operation ID or invalid file submission' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required' })
  @ApiForbiddenResponse({ description: 'Missing or invalid Origin or X-CSRF-Token' })
  @ApiNotFoundResponse({ description: 'Upload operation was not found' })
  @ApiConflictResponse({
    description: 'Retried bytes do not match original operation, canceled operation, or quota/lease conflict',
  })
  @ApiServiceUnavailableResponse({ description: 'Storage provider remained unavailable' })
  public async retryUpload(
    @Param() params: OperationIdParamDto,
    @Query() _query: EmptyQueryDto,
    @Req() req: AuthenticatedRequest,
    @CurrentActor() actor: AuthenticatedActor | undefined,
  ): Promise<EvidenceDto> {
    return this.evidenceService.retryUploadFromRequest(actor, params.operationId, req);
  }

  @Post('evidence/operations/:operationId/discard')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store, no-transform')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({
    operationId: 'discardEvidenceUpload',
    summary: 'Cancel and discard a Pending or Failed upload operation idempotently',
  })
  @ApiHeader({
    name: 'X-CSRF-Token',
    required: true,
    description: 'Session-bound anti-CSRF token',
  })
  @ApiOkResponse({
    description: 'Upload operation canceled and cleaned up (or retained DeletionPending while write settles)',
    type: DiscardEvidenceResponseDto,
  })
  @ApiBadRequestResponse({ description: 'Invalid operation ID or undeclared fields' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required' })
  @ApiForbiddenResponse({ description: 'Missing or invalid Origin or X-CSRF-Token' })
  @ApiNotFoundResponse({ description: 'Upload operation was not found' })
  @ApiConflictResponse({ description: 'Evidence is already Ready and requires explicit deletion flow' })
  public async discardUpload(
    @Param() params: OperationIdParamDto,
    @Query() _query: EmptyQueryDto,
    @Body() _body: DiscardEvidenceBodyDto,
    @CurrentActor() actor: AuthenticatedActor | undefined,
  ): Promise<DiscardEvidenceResponseDto> {
    return this.evidenceService.discardUploadOperation(actor, params.operationId);
  }

  @Get('projects/:projectId/evidence')
  @Header('Cache-Control', 'private, no-store, no-transform')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({
    operationId: 'listProjectEvidence',
    summary: 'List non-deleted evidence items in a project newest-first (50 per page)',
  })
  @ApiOkResponse({ description: 'Project evidence items', type: EvidenceListResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid project ID, session ID, cursor, or limit' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required' })
  @ApiNotFoundResponse({ description: 'Project was not found' })
  public async listProjectEvidence(
    @Param() params: ProjectIdParamDto,
    @Query() query: ListProjectEvidenceQueryDto,
    @CurrentActor() actor: AuthenticatedActor | undefined,
  ): Promise<EvidenceListResponseDto> {
    return this.evidenceService.listProjectEvidence(actor, params.projectId, query);
  }

  @Get('evidence/:evidenceId/deletion-impact')
  @Header('Cache-Control', 'private, no-store, no-transform')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({
    operationId: 'getEvidenceDeletionImpact',
    summary: 'Inspect distinct affected finding, observation and retest counts before deleting Ready evidence',
  })
  @ApiOkResponse({ description: 'Deletion impact preview', type: EvidenceDeletionImpactDto })
  @ApiBadRequestResponse({ description: 'Invalid evidence ID' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required' })
  @ApiNotFoundResponse({ description: 'Evidence item was not found' })
  @ApiConflictResponse({ description: 'Unfinished upload must use the discard action instead' })
  public async getEvidenceDeletionImpact(
    @Param() params: EvidenceIdParamDto,
    @Query() _query: EmptyQueryDto,
    @CurrentActor() actor: AuthenticatedActor | undefined,
  ): Promise<EvidenceDeletionImpactDto> {
    return this.evidenceService.getEvidenceDeletionImpact(actor, params.evidenceId);
  }

  @Post('evidence/:evidenceId/delete')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store, no-transform')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({
    operationId: 'deleteEvidence',
    summary:
      'Confirm deletion of Ready evidence (or retry incomplete DeletionPending cleanup) while preserving findings',
  })
  @ApiHeader({
    name: 'X-CSRF-Token',
    required: true,
    description: 'Session-bound anti-CSRF token',
  })
  @ApiOkResponse({
    description: 'Evidence entered DeletionPending or settled to a minimal Deleted tombstone',
    type: DeleteEvidenceResponseDto,
  })
  @ApiBadRequestResponse({ description: 'Invalid evidence ID or confirmation payload' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required' })
  @ApiForbiddenResponse({ description: 'Missing or invalid Origin or X-CSRF-Token' })
  @ApiNotFoundResponse({ description: 'Evidence item was not found in the specified project' })
  @ApiConflictResponse({
    description: 'Impact changed before confirmation (DELETION_IMPACT_CHANGED) or evidence is unfinished',
  })
  public async deleteEvidence(
    @Param() params: EvidenceIdParamDto,
    @Query() _query: EmptyQueryDto,
    @Body() body: DeleteEvidenceDto,
    @CurrentActor() actor: AuthenticatedActor | undefined,
  ): Promise<DeleteEvidenceResponseDto> {
    return this.evidenceService.deleteEvidence(actor, params.evidenceId, body);
  }

  @Get('evidence/:evidenceId')
  @Header('Cache-Control', 'private, no-store, no-transform')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({
    operationId: 'getEvidence',
    summary: 'Get evidence metadata record by ID',
  })
  @ApiOkResponse({ description: 'Evidence metadata', type: EvidenceDto })
  @ApiBadRequestResponse({ description: 'Invalid evidence ID' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required' })
  @ApiNotFoundResponse({ description: 'Evidence item was not found or deleted' })
  public async getEvidence(
    @Param() params: EvidenceIdParamDto,
    @Query() _query: EmptyQueryDto,
    @CurrentActor() actor: AuthenticatedActor | undefined,
  ): Promise<EvidenceDto> {
    return this.evidenceService.getEvidence(actor, params.evidenceId);
  }

  @Get('evidence/:evidenceId/content')
  @ApiOperation({
    operationId: 'getEvidenceContent',
    summary: 'Stream authenticated Ready screenshot bytes privately without caching',
  })
  @ApiProduces('image/png', 'image/jpeg')
  @ApiOkResponse({
    description: 'Exact submitted screenshot bytes',
    schema: { type: 'string', format: 'binary' },
  })
  @ApiBadRequestResponse({ description: 'Invalid evidence ID' })
  @ApiUnauthorizedResponse({ description: 'Authentication is required' })
  @ApiNotFoundResponse({ description: 'Ready evidence content was not found' })
  public async getEvidenceContent(
    @Param() params: EvidenceIdParamDto,
    @Query() _query: EmptyQueryDto,
    @CurrentActor() actor: AuthenticatedActor | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const content = await this.evidenceService.openEvidenceContent(actor, params.evidenceId);

    res.status(HttpStatus.OK);
    res.setHeader('Cache-Control', 'private, no-store, no-transform');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', content.mimeType);
    res.setHeader('Content-Length', String(content.byteSize));
    res.setHeader('Content-Disposition', 'inline');

    try {
      await pipeline(content.stream, res);
    } catch (error: unknown) {
      content.stream.destroy();
      if (!res.headersSent) {
        throw error;
      }
      res.destroy();
    }
  }
}
