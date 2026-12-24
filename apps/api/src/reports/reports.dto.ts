import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';
import { FINDING_SEVERITIES, type FindingSeverityValue } from '../findings/findings.dto';

export const REPORT_EVIDENCE_AVAILABILITIES = [
  'ready',
  'unavailable',
  'deletion_pending',
  'deleted',
] as const;
export type ReportEvidenceAvailability = (typeof REPORT_EVIDENCE_AVAILABILITIES)[number];

export const REPORT_FINDING_STATUSES = [
  'Open',
  'Awaiting Retest',
  'Verified Fixed',
  'Rejected',
] as const;
export type ReportFindingStatus = (typeof REPORT_FINDING_STATUSES)[number];

export class ClientProjectReportParamsDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  public clientId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  public projectId!: string;
}

export class ReportScopeDto {
  @ApiProperty({ enum: ['project'] })
  public type!: 'project';

  @ApiProperty()
  public label!: string;

  @ApiProperty()
  public includesUnlinkedEvidence!: boolean;
}

export class ReportEnvironmentDto {
  @ApiProperty()
  public applicationName!: string;

  @ApiProperty()
  public applicationVersion!: string;

  @ApiProperty()
  public nodeEnv!: string;
}

export class ReportClientDto {
  @ApiProperty({ format: 'uuid' })
  public id!: string;

  @ApiProperty()
  public name!: string;

  @ApiProperty({ type: String, nullable: true })
  public notes!: string | null;
}

export class ReportProjectDto {
  @ApiProperty({ format: 'uuid' })
  public id!: string;

  @ApiProperty({ format: 'uuid' })
  public clientId!: string;

  @ApiProperty()
  public name!: string;

  @ApiProperty({ enum: ['Active', 'Archived'] })
  public status!: 'Active' | 'Archived';

  @ApiProperty({ type: String, nullable: true })
  public description!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public testingContext!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public instructions!: string | null;

  @ApiProperty({ format: 'date-time' })
  public createdAt!: string;

  @ApiProperty({ format: 'date-time' })
  public updatedAt!: string;
}

export class ReportSessionDto {
  @ApiProperty({ format: 'uuid' })
  public id!: string;

  @ApiProperty()
  public purpose!: string;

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

  @ApiProperty({ type: String, nullable: true })
  public notes!: string | null;

  @ApiProperty({ format: 'date-time' })
  public startedAt!: string;

  @ApiProperty({ format: 'date-time' })
  public createdAt!: string;
}

export class ReportCountsBySeverityDto {
  @ApiProperty({ minimum: 0 })
  public Critical!: number;

  @ApiProperty({ minimum: 0 })
  public High!: number;

  @ApiProperty({ minimum: 0 })
  public Medium!: number;

  @ApiProperty({ minimum: 0 })
  public Low!: number;
}

export class ReportCountsByStatusDto {
  @ApiProperty({ minimum: 0 })
  public Open!: number;

  @ApiProperty({ name: 'Awaiting Retest', minimum: 0 })
  public ['Awaiting Retest']!: number;

  @ApiProperty({ name: 'Verified Fixed', minimum: 0 })
  public ['Verified Fixed']!: number;

  @ApiProperty({ minimum: 0 })
  public Rejected!: number;
}

export class ReportSummaryDto {
  @ApiProperty({ minimum: 0 })
  public totalFindings!: number;

  @ApiProperty({ minimum: 0 })
  public totalSessions!: number;

  @ApiProperty({ minimum: 0 })
  public linkedEvidenceLinkCount!: number;

  @ApiProperty({ minimum: 0 })
  public distinctLinkedEvidenceCount!: number;

  @ApiProperty({ type: ReportCountsBySeverityDto })
  public countsBySeverity!: ReportCountsBySeverityDto;

  @ApiProperty({ type: ReportCountsByStatusDto })
  public countsByStatus!: ReportCountsByStatusDto;
}

export class ReportOriginContextDto {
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

export class ReportLinkedEvidenceDto {
  @ApiProperty({ format: 'uuid' })
  public id!: string;

  @ApiProperty({ enum: ['Screenshot', 'Image', 'Text', 'URL', 'File'] })
  public kind!: 'Screenshot' | 'Image' | 'Text' | 'URL' | 'File';

  @ApiProperty({ enum: ['Pending', 'Ready', 'Failed', 'DeletionPending', 'Deleted'] })
  public state!: 'Pending' | 'Ready' | 'Failed' | 'DeletionPending' | 'Deleted';

  @ApiProperty({ enum: REPORT_EVIDENCE_AVAILABILITIES })
  public availability!: ReportEvidenceAvailability;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Explicit warning when the evidence file is unavailable, deletion pending, or deleted',
  })
  public warningMessage!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public caption!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public description!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public sanitizedUrl!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  public sessionId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  public sessionPurpose!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  public submittedAt!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  public capturedAt!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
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
    description: 'Same-origin authenticated content endpoint only when Ready and available',
  })
  public contentPath!: string | null;
}

export class ReportFindingEvidenceLinkDto {
  @ApiProperty({ format: 'uuid' })
  public linkId!: string;

  @ApiProperty({ format: 'date-time' })
  public linkedAt!: string;

  @ApiProperty({ type: ReportLinkedEvidenceDto })
  public evidence!: ReportLinkedEvidenceDto;
}

export class ReportFindingDto {
  @ApiProperty({ format: 'uuid' })
  public id!: string;

  @ApiProperty({ format: 'uuid' })
  public projectId!: string;

  @ApiProperty({ format: 'uuid' })
  public originSessionId!: string;

  @ApiProperty()
  public originSessionPurpose!: string;

  @ApiProperty({ format: 'date-time' })
  public originSessionStartedAt!: string;

  @ApiProperty()
  public title!: string;

  @ApiProperty()
  public description!: string;

  @ApiProperty({ enum: FINDING_SEVERITIES })
  public severity!: FindingSeverityValue;

  @ApiProperty({ enum: REPORT_FINDING_STATUSES })
  public status!: ReportFindingStatus;

  @ApiProperty()
  public steps!: string;

  @ApiProperty()
  public expectedResult!: string;

  @ApiProperty()
  public actualResult!: string;

  @ApiProperty({ type: ReportOriginContextDto })
  public originContext!: ReportOriginContextDto;

  @ApiProperty({ format: 'date-time' })
  public createdAt!: string;

  @ApiProperty({ format: 'date-time' })
  public updatedAt!: string;

  @ApiProperty({ type: [ReportFindingEvidenceLinkDto] })
  public evidenceLinks!: ReportFindingEvidenceLinkDto[];
}

export class ProjectReportDto {
  @ApiProperty({ format: 'date-time' })
  public generatedAt!: string;

  @ApiProperty()
  public ownerTimezone!: string;

  @ApiProperty({ type: ReportScopeDto })
  public scope!: ReportScopeDto;

  @ApiProperty({ type: ReportEnvironmentDto })
  public environment!: ReportEnvironmentDto;

  @ApiProperty()
  public snapshotNote!: string;

  @ApiProperty({ type: ReportClientDto })
  public client!: ReportClientDto;

  @ApiProperty({ type: ReportProjectDto })
  public project!: ReportProjectDto;

  @ApiProperty({ type: [ReportSessionDto] })
  public sessions!: ReportSessionDto[];

  @ApiProperty({ type: ReportSummaryDto })
  public summary!: ReportSummaryDto;

  @ApiProperty({ type: [ReportFindingDto] })
  public findings!: ReportFindingDto[];
}
