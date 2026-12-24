import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { parseStrictIntegerQuery, trimOptionalTextToNull } from '../common/validation.util';

export const EVIDENCE_LIST_DEFAULT_LIMIT = 50;
export const EVIDENCE_LIST_MAX_LIMIT = 50;

export class EvidenceIdParamDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  public evidenceId!: string;
}

export class OperationIdParamDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  public operationId!: string;
}

export class ListProjectEvidenceQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Optional test session filter within the project',
  })
  @IsOptional()
  @Transform(({ value }) => trimOptionalTextToNull(value) ?? undefined)
  @IsUUID()
  public sessionId?: string;

  @ApiPropertyOptional({
    maxLength: 256,
    description: 'Opaque microsecond keyset cursor returned by a previous page',
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(256)
  @Matches(/^[A-Za-z0-9_-]+$/)
  public cursor?: string;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: EVIDENCE_LIST_MAX_LIMIT,
    default: EVIDENCE_LIST_DEFAULT_LIMIT,
  })
  @IsOptional()
  @Transform(({ value }) => parseStrictIntegerQuery(value))
  @IsInt()
  @Min(1)
  @Max(EVIDENCE_LIST_MAX_LIMIT)
  public limit?: number;
}

export class UploadScreenshotMultipartSchemaDto {
  @ApiProperty({ format: 'uuid' })
  public projectId!: string;

  @ApiPropertyOptional({ type: String, format: 'uuid', nullable: true })
  public sessionId?: string | null;

  @ApiProperty({ maxLength: 200 })
  public title!: string;

  @ApiPropertyOptional({ type: String, maxLength: 20000, nullable: true })
  public description?: string | null;

  @ApiPropertyOptional({ type: String, maxLength: 200, nullable: true })
  public sourceLabel?: string | null;

  @ApiPropertyOptional({
    type: String,
    description: 'Optional comma-separated or JSON array of tags (up to 20 tags)',
    nullable: true,
  })
  public tags?: string | null;

  @ApiPropertyOptional({ type: String, format: 'date-time', nullable: true })
  public capturedAt?: string | null;

  @ApiPropertyOptional({ type: String, maxLength: 2048, nullable: true })
  public sourceUrl?: string | null;

  @ApiPropertyOptional({ type: String, enum: ['full_path', 'origin_only', 'omit'], nullable: true })
  public urlMode?: 'full_path' | 'origin_only' | 'omit' | null;

  @ApiPropertyOptional({ type: String, maxLength: 2048, nullable: true })
  public confirmedSanitizedUrl?: string | null;

  @ApiPropertyOptional({ type: String, maxLength: 200, nullable: true })
  public pageTitle?: string | null;

  @ApiPropertyOptional({ type: String, maxLength: 200, nullable: true })
  public viewport?: string | null;

  @ApiPropertyOptional({ type: String, maxLength: 200, nullable: true })
  public testedBrowser?: string | null;

  @ApiProperty({ type: 'string', format: 'binary' })
  public file!: string;
}

export class RetryScreenshotMultipartSchemaDto {
  @ApiProperty({ type: 'string', format: 'binary' })
  public file!: string;
}

export class EvidenceDto {
  @ApiProperty({ format: 'uuid' })
  public id!: string;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Upload operation ID for Pending, Failed, or DeletionPending items',
  })
  public operationId!: string | null;

  @ApiProperty({ format: 'uuid' })
  public projectId!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  public sessionId!: string | null;

  @ApiProperty({ enum: ['Screenshot', 'Image', 'Text', 'URL', 'File'] })
  public kind!: 'Screenshot' | 'Image' | 'Text' | 'URL' | 'File';

  @ApiProperty({ enum: ['Pending', 'Ready', 'Failed', 'DeletionPending', 'Deleted'] })
  public state!: 'Pending' | 'Ready' | 'Failed' | 'DeletionPending' | 'Deleted';

  @ApiProperty({ maxLength: 200 })
  public title!: string;

  @ApiProperty({ type: String, nullable: true })
  public description!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public sourceLabel!: string | null;

  @ApiProperty({ type: [String] })
  public tags!: string[];

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  public capturedAt!: string | null;

  @ApiProperty({ format: 'date-time' })
  public submittedAt!: string;

  @ApiProperty({ type: String, nullable: true })
  public sanitizedUrl!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public pageTitle!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public viewport!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public testedBrowser!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public mimeType!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  public byteSize!: number | null;

  @ApiProperty({ type: String, nullable: true })
  public sha256!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  public pixelWidth!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  public pixelHeight!: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Same-origin private content endpoint when state is Ready',
  })
  public contentPath!: string | null;
}

export class EvidenceListResponseDto {
  @ApiProperty({ type: [EvidenceDto] })
  public items!: EvidenceDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Opaque cursor for older evidence items, or null on the final page',
  })
  public nextCursor!: string | null;
}

export class DiscardEvidenceBodyDto {}

export class DiscardEvidenceResponseDto {
  @ApiProperty({ format: 'uuid' })
  public operationId!: string;

  @ApiProperty({ format: 'uuid' })
  public evidenceId!: string;

  @ApiProperty({ enum: ['DeletionPending', 'Deleted'] })
  public state!: 'DeletionPending' | 'Deleted';

  @ApiProperty()
  public quotaReleased!: boolean;
}

export class EvidenceDeletionImpactDto {
  @ApiProperty({ format: 'uuid' })
  public evidenceId!: string;

  @ApiProperty({ format: 'uuid' })
  public projectId!: string;

  @ApiProperty({ enum: ['Ready', 'DeletionPending', 'Deleted'] })
  public state!: 'Ready' | 'DeletionPending' | 'Deleted';

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Evidence title/caption before deletion; null once Deleted',
  })
  public title!: string | null;

  @ApiProperty({ minimum: 0 })
  public affectedFindingCount!: number;

  @ApiProperty({ minimum: 0, description: 'Zero in S1 (observations are deferred to S2)' })
  public affectedObservationCount!: number;

  @ApiProperty({ minimum: 0, description: 'Zero in S1 (retests are deferred to S2)' })
  public affectedRetestCount!: number;

  @ApiProperty({
    description: 'True when Ready (initial delete) or DeletionPending (retry incomplete deletion)',
  })
  public canDelete!: boolean;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  public deletedAt!: string | null;
}

export class DeleteEvidenceDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Expected parent project ID for the evidence item being deleted',
  })
  @IsUUID()
  public projectId!: string;

  @ApiPropertyOptional({
    type: Number,
    minimum: 0,
    description:
      'Distinct affected finding count shown before confirmation (required when deleting Ready evidence; optional when retrying DeletionPending)',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  public expectedFindingCount?: number;

  @ApiPropertyOptional({
    type: Number,
    minimum: 0,
    description:
      'Distinct affected observation count shown before confirmation (0 in S1; required for Ready evidence)',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  public expectedObservationCount?: number;

  @ApiPropertyOptional({
    type: Number,
    minimum: 0,
    description:
      'Distinct affected retest count shown before confirmation (0 in S1; required for Ready evidence)',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  public expectedRetestCount?: number;
}

export class DeleteEvidenceResponseDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  public operationId!: string | null;

  @ApiProperty({ format: 'uuid' })
  public evidenceId!: string;

  @ApiProperty({ format: 'uuid' })
  public projectId!: string;

  @ApiProperty({ enum: ['DeletionPending', 'Deleted'] })
  public state!: 'DeletionPending' | 'Deleted';

  @ApiProperty()
  public quotaReleased!: boolean;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  public deletedAt!: string | null;

  @ApiProperty({ minimum: 0 })
  public affectedFindingCount!: number;

  @ApiProperty({ minimum: 0 })
  public affectedObservationCount!: number;

  @ApiProperty({ minimum: 0 })
  public affectedRetestCount!: number;
}
