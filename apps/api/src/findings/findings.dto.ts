import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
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
import {
  LONG_TEXT_MAX_LENGTH,
  parseStrictIntegerQuery,
  SHORT_TEXT_MAX_LENGTH,
  trimRequiredText,
} from '../common/validation.util';

export const FINDING_SEVERITIES = ['Critical', 'High', 'Medium', 'Low'] as const;
export type FindingSeverityValue = (typeof FINDING_SEVERITIES)[number];
export const FINDING_LIST_DEFAULT_LIMIT = 50;
export const FINDING_LIST_MAX_LIMIT = 50;
export const FINDING_EVIDENCE_SELECTION_MAX = 50;

function lowercaseUuid(value: unknown): unknown {
  return typeof value === 'string' ? value.trim().toLowerCase() : value;
}

function lowercaseUuidArray(value: unknown): unknown {
  return Array.isArray(value) ? value.map(lowercaseUuid) : value;
}

export class ProjectFindingParamsDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  public projectId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  public findingId!: string;
}

export class CreateFindingDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Client-generated idempotency UUID for this logical finding creation attempt',
  })
  @Transform(({ value }: { value: unknown }) => lowercaseUuid(value))
  @IsUUID()
  public submissionId!: string;

  @ApiProperty({
    format: 'uuid',
    description: 'Test session in the same project where the finding was observed',
  })
  @Transform(({ value }: { value: unknown }) => lowercaseUuid(value))
  @IsUUID()
  public originSessionId!: string;

  @ApiProperty({ minLength: 1, maxLength: SHORT_TEXT_MAX_LENGTH, example: 'Payment submission fails' })
  @Transform(({ value }: { value: unknown }) => trimRequiredText(value))
  @IsString()
  @MinLength(1)
  @MaxLength(SHORT_TEXT_MAX_LENGTH)
  public title!: string;

  @ApiProperty({ minLength: 1, maxLength: LONG_TEXT_MAX_LENGTH })
  @Transform(({ value }: { value: unknown }) => trimRequiredText(value))
  @IsString()
  @MinLength(1)
  @MaxLength(LONG_TEXT_MAX_LENGTH)
  public description!: string;

  @ApiProperty({ enum: FINDING_SEVERITIES })
  @IsIn(FINDING_SEVERITIES)
  public severity!: FindingSeverityValue;

  @ApiProperty({ minLength: 1, maxLength: LONG_TEXT_MAX_LENGTH })
  @Transform(({ value }: { value: unknown }) => trimRequiredText(value))
  @IsString()
  @MinLength(1)
  @MaxLength(LONG_TEXT_MAX_LENGTH)
  public steps!: string;

  @ApiProperty({ minLength: 1, maxLength: LONG_TEXT_MAX_LENGTH })
  @Transform(({ value }: { value: unknown }) => trimRequiredText(value))
  @IsString()
  @MinLength(1)
  @MaxLength(LONG_TEXT_MAX_LENGTH)
  public expectedResult!: string;

  @ApiProperty({ minLength: 1, maxLength: LONG_TEXT_MAX_LENGTH })
  @Transform(({ value }: { value: unknown }) => trimRequiredText(value))
  @IsString()
  @MinLength(1)
  @MaxLength(LONG_TEXT_MAX_LENGTH)
  public actualResult!: string;

  @ApiProperty({
    type: [String],
    format: 'uuid',
    minItems: 1,
    maxItems: FINDING_EVIDENCE_SELECTION_MAX,
    uniqueItems: true,
    description: 'Distinct Ready evidence IDs from the same project (any session or project-wide)',
  })
  @Transform(({ value }: { value: unknown }) => lowercaseUuidArray(value))
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(FINDING_EVIDENCE_SELECTION_MAX)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  public evidenceIds!: string[];
}

export class AddFindingEvidenceLinksDto {
  @ApiProperty({
    type: [String],
    format: 'uuid',
    minItems: 1,
    maxItems: FINDING_EVIDENCE_SELECTION_MAX,
    uniqueItems: true,
    description: 'Distinct Ready evidence IDs from the same project; already-linked IDs are no-ops',
  })
  @Transform(({ value }: { value: unknown }) => lowercaseUuidArray(value))
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(FINDING_EVIDENCE_SELECTION_MAX)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  public evidenceIds!: string[];
}

export class ListFindingsQueryDto {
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
    type: Number,
    minimum: 1,
    maximum: FINDING_LIST_MAX_LIMIT,
    default: FINDING_LIST_DEFAULT_LIMIT,
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => parseStrictIntegerQuery(value))
  @IsInt()
  @Min(1)
  @Max(FINDING_LIST_MAX_LIMIT)
  public limit?: number;
}

export class FindingOriginContextDto {
  @ApiProperty({ type: String, nullable: true })
  public environment!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public device!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public os!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public browser!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public buildVersion!: string | null;
}

export class FindingOriginSessionDto {
  @ApiProperty({ format: 'uuid' })
  public id!: string;

  @ApiProperty()
  public purpose!: string;

  @ApiProperty({ format: 'date-time' })
  public startedAt!: string;
}

export class LinkedEvidenceDto {
  @ApiProperty({ format: 'uuid' })
  public id!: string;

  @ApiProperty({ enum: ['Screenshot', 'Image', 'Text', 'URL', 'File'] })
  public kind!: 'Screenshot' | 'Image' | 'Text' | 'URL' | 'File';

  @ApiProperty({ enum: ['Pending', 'Ready', 'Failed', 'DeletionPending', 'Deleted'] })
  public state!: 'Pending' | 'Ready' | 'Failed' | 'DeletionPending' | 'Deleted';

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Null once the evidence is a deletion tombstone',
  })
  public title!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  public sessionId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public sessionPurpose!: string | null;

  @ApiProperty({ format: 'date-time' })
  public submittedAt!: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Deletion timestamp when state is Deleted',
  })
  public deletedAt!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public mimeType!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  public pixelWidth!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  public pixelHeight!: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Same-origin authenticated content endpoint when state is Ready',
  })
  public contentPath!: string | null;
}

export class FindingEvidenceLinkDto {
  @ApiProperty({ format: 'uuid' })
  public id!: string;

  @ApiProperty({ format: 'date-time' })
  public linkedAt!: string;

  @ApiProperty({ type: LinkedEvidenceDto })
  public evidence!: LinkedEvidenceDto;
}

export class FindingEventDto {
  @ApiProperty({ format: 'uuid' })
  public id!: string;

  @ApiProperty({ enum: ['Created'] })
  public eventType!: 'Created';

  @ApiProperty({ format: 'uuid' })
  public actorId!: string;

  @ApiProperty({ format: 'date-time' })
  public occurredAt!: string;
}

export class FindingSummaryDto {
  @ApiProperty({ format: 'uuid' })
  public id!: string;

  @ApiProperty({ format: 'uuid' })
  public projectId!: string;

  @ApiProperty({ format: 'uuid' })
  public originSessionId!: string;

  @ApiProperty()
  public title!: string;

  @ApiProperty({ enum: FINDING_SEVERITIES })
  public severity!: FindingSeverityValue;

  @ApiProperty({ enum: ['Open'] })
  public status!: 'Open';

  @ApiProperty()
  public evidenceCount!: number;

  @ApiProperty({ format: 'uuid' })
  public createdBy!: string;

  @ApiProperty({ format: 'date-time' })
  public createdAt!: string;

  @ApiProperty({ format: 'date-time' })
  public updatedAt!: string;
}

export class FindingDetailDto extends FindingSummaryDto {
  @ApiProperty()
  public description!: string;

  @ApiProperty()
  public steps!: string;

  @ApiProperty()
  public expectedResult!: string;

  @ApiProperty()
  public actualResult!: string;

  @ApiProperty({
    type: FindingOriginContextDto,
    description: 'Session context copied at creation; later session edits do not change it',
  })
  public originContext!: FindingOriginContextDto;

  @ApiProperty({ type: FindingOriginSessionDto })
  public originSession!: FindingOriginSessionDto;

  @ApiProperty({ type: [FindingEvidenceLinkDto] })
  public evidenceLinks!: FindingEvidenceLinkDto[];

  @ApiProperty({ type: [FindingEventDto] })
  public events!: FindingEventDto[];
}

export class FindingListResponseDto {
  @ApiProperty({ type: [FindingSummaryDto] })
  public items!: FindingSummaryDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Opaque cursor for older findings, or null on the final page',
  })
  public nextCursor!: string | null;
}
