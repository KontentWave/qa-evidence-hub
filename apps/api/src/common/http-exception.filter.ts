import {
  type ArgumentsHost,
  BadRequestException,
  Catch,
  ConflictException,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';

export interface FieldValidationIssue {
  readonly field: string;
  readonly issues: readonly string[];
}

export interface ApiErrorBody {
  readonly code: string;
  readonly message: string;
  readonly fieldErrors?: readonly FieldValidationIssue[];
}

export class RequestValidationException extends BadRequestException {
  public readonly fieldErrors: readonly FieldValidationIssue[];

  constructor(fieldErrors: readonly FieldValidationIssue[]) {
    super('Request validation failed.');
    this.fieldErrors = fieldErrors;
  }
}

export class LoginThrottledException extends HttpException {
  public readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super('Too many requests.', HttpStatus.TOO_MANY_REQUESTS);
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds));
  }
}

export interface EvidenceOperationErrorOptions {
  readonly status: HttpStatus;
  readonly code: string;
  readonly message: string;
  readonly operationId?: string;
  readonly evidenceId?: string;
  readonly state?: string;
}

export class EvidenceOperationException extends HttpException {
  public readonly details: EvidenceOperationErrorOptions;

  constructor(options: EvidenceOperationErrorOptions) {
    super(options.message, options.status);
    this.details = options;
  }
}

export const FINDING_SUBMISSION_CONFLICT_CODE = 'FINDING_SUBMISSION_CONFLICT';

export class FindingSubmissionConflictException extends ConflictException {
  public readonly code = FINDING_SUBMISSION_CONFLICT_CODE;
  public readonly safeMessage =
    'This finding submission ID was already used with different finding details or in another project.';

  constructor() {
    super('Finding submission ID conflict.');
  }
}

export const DELETION_IMPACT_CHANGED_CODE = 'DELETION_IMPACT_CHANGED';

export interface EvidenceDeletionImpactConflictOptions {
  readonly evidenceId: string;
  readonly projectId: string;
  readonly affectedFindingCount: number;
  readonly affectedObservationCount: number;
  readonly affectedRetestCount: number;
}

export class EvidenceDeletionImpactConflictException extends ConflictException {
  public readonly code = DELETION_IMPACT_CHANGED_CODE;
  public readonly details: EvidenceDeletionImpactConflictOptions;

  constructor(options: EvidenceDeletionImpactConflictOptions) {
    super('Evidence deletion impact changed since confirmation was opened. Review updated counts and confirm again.');
    this.details = options;
  }
}

function mapStatusToErrorCode(status: number): { code: string; fallbackMessage: string } {
  switch (status) {
    case HttpStatus.BAD_REQUEST:
      return { code: 'BAD_REQUEST', fallbackMessage: 'Invalid request.' };
    case HttpStatus.UNAUTHORIZED:
      return { code: 'UNAUTHORIZED', fallbackMessage: 'Authentication is required.' };
    case HttpStatus.FORBIDDEN:
      return { code: 'FORBIDDEN', fallbackMessage: 'Access denied.' };
    case HttpStatus.NOT_FOUND:
      return { code: 'NOT_FOUND', fallbackMessage: 'Requested resource was not found.' };
    case HttpStatus.CONFLICT:
      return { code: 'CONFLICT', fallbackMessage: 'Request conflicts with current resource state.' };
    case HttpStatus.PAYLOAD_TOO_LARGE:
      return { code: 'PAYLOAD_TOO_LARGE', fallbackMessage: 'Request payload exceeds the maximum allowed size.' };
    case HttpStatus.TOO_MANY_REQUESTS:
      return { code: 'TOO_MANY_REQUESTS', fallbackMessage: 'Too many requests.' };
    case HttpStatus.SERVICE_UNAVAILABLE:
      return { code: 'SERVICE_UNAVAILABLE', fallbackMessage: 'Service is temporarily unavailable.' };
    default:
      return { code: 'INTERNAL_ERROR', fallbackMessage: 'An unexpected error occurred.' };
  }
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  public catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    if (response.headersSent) {
      response.destroy();
      return;
    }

    if (!response.getHeader('Cache-Control')) {
      response.setHeader('Cache-Control', 'no-store');
    }
    response.setHeader('X-Content-Type-Options', 'nosniff');

    if (exception instanceof LoginThrottledException) {
      response.setHeader('Retry-After', String(exception.retryAfterSeconds));
    }

    if (exception instanceof RequestValidationException) {
      const body: ApiErrorBody = {
        code: 'BAD_REQUEST',
        message: 'Request validation failed.',
        fieldErrors: exception.fieldErrors,
      };
      response.status(HttpStatus.BAD_REQUEST).json(body);
      return;
    }

    if (exception instanceof EvidenceOperationException) {
      const body: Record<string, unknown> = {
        code: exception.details.code,
        message: exception.details.message,
      };
      if (exception.details.operationId) {
        body.operationId = exception.details.operationId;
        response.setHeader('X-Upload-Operation-Id', exception.details.operationId);
      }
      if (exception.details.evidenceId) {
        body.evidenceId = exception.details.evidenceId;
        response.setHeader('X-Evidence-Id', exception.details.evidenceId);
      }
      if (exception.details.state) {
        body.state = exception.details.state;
      }
      response.status(exception.getStatus()).json(body);
      return;
    }

    if (exception instanceof FindingSubmissionConflictException) {
      const body: ApiErrorBody = {
        code: exception.code,
        message: exception.safeMessage,
      };
      response.status(HttpStatus.CONFLICT).json(body);
      return;
    }

    if (exception instanceof EvidenceDeletionImpactConflictException) {
      response.status(HttpStatus.CONFLICT).json({
        code: exception.code,
        message:
          'Affected finding links changed before deletion was confirmed. Review the refreshed impact counts and confirm again.',
        evidenceId: exception.details.evidenceId,
        projectId: exception.details.projectId,
        affectedFindingCount: exception.details.affectedFindingCount,
        affectedObservationCount: exception.details.affectedObservationCount,
        affectedRetestCount: exception.details.affectedRetestCount,
      });
      return;
    }

    const status =
      exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    const { code, fallbackMessage } = mapStatusToErrorCode(status);

    // Never echo raw request paths, queries, provider details, or internal stack messages.
    const body: ApiErrorBody = {
      code,
      message: fallbackMessage,
    };

    response.status(status).json(body);
  }
}
