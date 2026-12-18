import {
  type ArgumentsHost,
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedActor } from '../auth/auth.decorators';
import {
  FINDING_SUBMISSION_CONFLICT_CODE,
  FindingSubmissionConflictException,
  HttpExceptionFilter,
  RequestValidationException,
} from '../common/http-exception.filter';
import type { PrismaService } from '../prisma/prisma.service';
import { FindingsController } from './findings.controller';
import {
  computeFindingSubmissionFingerprint,
  encodeFindingCursor,
  FindingsService,
  normalizeEvidenceSelection,
} from './findings.service';

const ACTOR: AuthenticatedActor = {
  ownerId: '11111111-2222-4333-8444-555555555555',
  loginIdentifier: 'owner@synthetic.invalid',
  timezone: 'Europe/Bratislava',
  sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
};
const PROJECT_ID = '22222222-3333-4444-8555-666666666666';
const SESSION_ID = '33333333-4444-4555-8666-777777777777';
const FINDING_ID = '44444444-5555-4666-8777-888888888888';
const SUBMISSION_ID = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
const EVIDENCE_A = '55555555-6666-4777-8888-999999999999';
const EVIDENCE_B = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const NOW = new Date('2026-12-15T10:00:00.123Z');

const VALID_INPUT = {
  submissionId: SUBMISSION_ID.toUpperCase(),
  originSessionId: SESSION_ID,
  title: '  Payment fails  ',
  description: 'Error shown',
  severity: 'High',
  steps: 'Submit payment',
  expectedResult: 'Order confirmed',
  actualResult: 'Error',
  evidenceIds: [EVIDENCE_A.toUpperCase()],
};

function findingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: FINDING_ID,
    projectId: PROJECT_ID,
    originSessionId: SESSION_ID,
    title: 'Payment fails',
    description: 'Error shown',
    severity: 'High',
    steps: 'Submit payment',
    expectedResult: 'Order confirmed',
    actualResult: 'Error',
    status: 'Open',
    originEnvironment: 'staging',
    originDevice: null,
    originOs: null,
    originBrowser: 'Firefox',
    originBuildVersion: null,
    createdBy: ACTOR.ownerId,
    createdAt: NOW,
    updatedAt: NOW,
    originSession: { id: SESSION_ID, purpose: 'Regression 1', startedAt: NOW },
    events: [{ id: 'e1', eventType: 'Created', actorId: ACTOR.ownerId, occurredAt: NOW }],
    evidenceLinks: [
      {
        id: 'l1',
        createdAt: NOW,
        evidence: {
          id: EVIDENCE_A,
          kind: 'Screenshot',
          state: 'Ready',
          title: 'Payment error',
          sessionId: SESSION_ID,
          submittedAt: NOW,
          mimeType: 'image/png',
          pixelWidth: 10,
          pixelHeight: 10,
          session: { purpose: 'Regression 1' },
        },
      },
      {
        id: 'l2',
        createdAt: NOW,
        evidence: {
          id: EVIDENCE_B,
          kind: 'Screenshot',
          state: 'Deleted',
          title: null,
          sessionId: null,
          submittedAt: NOW,
          mimeType: null,
          pixelWidth: null,
          pixelHeight: null,
          session: null,
        },
      },
    ],
    ...overrides,
  };
}

function buildService() {
  const finding = { findFirst: vi.fn().mockResolvedValue(findingRow()) };
  const tx = {
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn().mockResolvedValue(1),
    finding,
  };
  const client = {
    $transaction: vi.fn(async (work: (t: typeof tx) => Promise<unknown>) => work(tx)),
    $queryRaw: vi.fn(),
    project: { findUnique: vi.fn() },
    finding,
  };
  const service = new FindingsService({ client } as unknown as PrismaService);
  return { service, tx, client };
}

function expectFieldError(error: unknown, field: string, rule: string): void {
  expect(error).toBeInstanceOf(RequestValidationException);
  const fieldErrors = (error as RequestValidationException).fieldErrors;
  expect(fieldErrors[0]!.field).toBe(field);
  expect(fieldErrors[0]!.issues[0]).toContain(`"${rule}"`);
}

describe('FindingsService', () => {
  it('validates the actor, route IDs, required text, severity and evidence selection before any database work', async () => {
    const { service, client } = buildService();
    await expect(service.createFinding(undefined, PROJECT_ID, VALID_INPUT)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ submissionId: undefined }, 'submissionId', 'isUuid'],
      [{ submissionId: 'not-a-uuid' }, 'submissionId', 'isUuid'],
      [{ submissionId: '00000000-0000-0000-0000-000000000000' }, 'submissionId', 'isUuid'],
      [{ originSessionId: undefined }, 'originSessionId', 'isUuid'],
      [{ title: '   ' }, 'title', 'minLength'],
      [{ description: 'd'.repeat(20_001) }, 'description', 'maxLength'],
      [{ severity: 'Blocker' }, 'severity', 'isIn'],
      [{ severity: 3 }, 'severity', 'isIn'],
      [{ steps: '' }, 'steps', 'minLength'],
      [{ expectedResult: '' }, 'expectedResult', 'minLength'],
      [{ actualResult: '' }, 'actualResult', 'minLength'],
      [{ evidenceIds: [] }, 'evidenceIds', 'arrayMinSize'],
    ];
    for (const [overrides, field, rule] of cases) {
      const error = await service
        .createFinding(ACTOR, PROJECT_ID, { ...VALID_INPUT, ...overrides } as never)
        .catch((e: unknown) => e);
      expectFieldError(error, field, rule);
    }
    expectFieldError(
      await service.createFinding(ACTOR, 'bad', VALID_INPUT).catch((e: unknown) => e),
      'projectId',
      'isUuid',
    );
    expect(client.$transaction).not.toHaveBeenCalled();
  });

  it('normalises evidence selections and rejects non-arrays, oversize, malformed and duplicate IDs', () => {
    expect(normalizeEvidenceSelection([` ${EVIDENCE_A.toUpperCase()} `, EVIDENCE_B])).toEqual([EVIDENCE_A, EVIDENCE_B]);
    const attempt = (raw: unknown) => {
      try {
        normalizeEvidenceSelection(raw);
      } catch (error) {
        return error;
      }
      throw new Error('expected rejection');
    };
    expectFieldError(attempt('nope'), 'evidenceIds', 'arrayMinSize');
    expectFieldError(attempt(Array.from({ length: 51 }, () => EVIDENCE_A)), 'evidenceIds', 'arrayMaxSize');
    expectFieldError(attempt([42]), 'evidenceIds', 'isUuid');
    expectFieldError(attempt(['not-a-uuid']), 'evidenceIds', 'isUuid');
    expectFieldError(attempt([EVIDENCE_A, EVIDENCE_A.toUpperCase()]), 'evidenceIds', 'arrayUnique');
  });

  it('rejects missing or archived projects, foreign sessions and non-linkable evidence inside the transaction', async () => {
    const { service, tx } = buildService();
    tx.$queryRaw.mockResolvedValueOnce([]);
    await expect(service.createFinding(ACTOR, PROJECT_ID, VALID_INPUT)).rejects.toBeInstanceOf(NotFoundException);

    tx.$queryRaw.mockResolvedValueOnce([{ status: 'Archived' }]);
    await expect(service.createFinding(ACTOR, PROJECT_ID, VALID_INPUT)).rejects.toBeInstanceOf(ConflictException);

    tx.$queryRaw
      .mockResolvedValueOnce([{ status: 'Active' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    expectFieldError(
      await service.createFinding(ACTOR, PROJECT_ID, VALID_INPUT).catch((e: unknown) => e),
      'originSessionId',
      'sameProjectSession',
    );

    tx.$queryRaw
      .mockResolvedValueOnce([{ status: 'Active' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ environment: null, device: null, os: null, browser: null, buildVersion: null }])
      .mockResolvedValueOnce([]);
    expectFieldError(
      await service.createFinding(ACTOR, PROJECT_ID, VALID_INPUT).catch((e: unknown) => e),
      'evidenceIds',
      'readySameProjectEvidence',
    );
    expect(tx.$executeRaw).toHaveBeenCalledTimes(4);
  });

  it('inserts the finding, links and one creation event, then returns the saved detail inside the transaction', async () => {
    const { service, tx } = buildService();
    tx.$queryRaw
      .mockResolvedValueOnce([{ status: 'Active' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ environment: 'staging', device: null, os: null, browser: 'Firefox', buildVersion: null }])
      .mockResolvedValueOnce([{ id: EVIDENCE_A }]);

    const detail = await service.createFinding(ACTOR, PROJECT_ID.toUpperCase(), VALID_INPUT);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(4);
    const findingInsertValues = tx.$executeRaw.mock.calls[1]!.slice(1);
    expect(findingInsertValues).toContain('Payment fails');
    expect(findingInsertValues).toContain(SUBMISSION_ID);
    expect(findingInsertValues).toContain('staging');
    expect(findingInsertValues).toContain(ACTOR.ownerId);
    expect(tx.finding.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: expect.any(String), projectId: PROJECT_ID } }),
    );
    expect(detail).toMatchObject({
      status: 'Open',
      evidenceCount: 2,
      originContext: { environment: 'staging', browser: 'Firefox', device: null },
      originSession: { id: SESSION_ID, purpose: 'Regression 1', startedAt: NOW.toISOString() },
      events: [{ eventType: 'Created', actorId: ACTOR.ownerId, occurredAt: NOW.toISOString() }],
    });
    expect(detail.evidenceLinks[0]!.evidence).toMatchObject({
      contentPath: `/api/v1/evidence/${EVIDENCE_A}/content`,
      sessionPurpose: 'Regression 1',
    });
    expect(detail.evidenceLinks[1]!.evidence).toMatchObject({ title: null, contentPath: null, sessionPurpose: null });
  });

  it('resolves identical submissionId replays without writes, rejects changed or cross-project replays with 409 FINDING_SUBMISSION_CONFLICT, and fails if the in-transaction detail read is missing', async () => {
    const expectedFingerprint = computeFindingSubmissionFingerprint({
      projectId: PROJECT_ID,
      originSessionId: SESSION_ID,
      title: 'Payment fails',
      description: 'Error shown',
      severity: 'High',
      steps: 'Submit payment',
      expectedResult: 'Order confirmed',
      actualResult: 'Error',
      sortedEvidenceIds: [EVIDENCE_A, EVIDENCE_B],
    });
    expect(expectedFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(
      computeFindingSubmissionFingerprint({
        projectId: PROJECT_ID,
        originSessionId: SESSION_ID,
        title: 'a|b',
        description: 'c',
        severity: 'High',
        steps: 'Submit payment',
        expectedResult: 'Order confirmed',
        actualResult: 'Error',
        sortedEvidenceIds: [EVIDENCE_A],
      }),
    ).not.toBe(
      computeFindingSubmissionFingerprint({
        projectId: PROJECT_ID,
        originSessionId: SESSION_ID,
        title: 'a',
        description: 'b|c',
        severity: 'High',
        steps: 'Submit payment',
        expectedResult: 'Order confirmed',
        actualResult: 'Error',
        sortedEvidenceIds: [EVIDENCE_A],
      }),
    );

    const { service, tx } = buildService();
    tx.$queryRaw
      .mockResolvedValueOnce([{ status: 'Active' }])
      .mockResolvedValueOnce([
        {
          id: FINDING_ID.toUpperCase(),
          projectId: PROJECT_ID.toUpperCase(),
          submissionFingerprint: expectedFingerprint,
        },
      ]);

    const replayed = await service.createFinding(ACTOR, PROJECT_ID, {
      ...VALID_INPUT,
      evidenceIds: [EVIDENCE_B, EVIDENCE_A],
    });
    expect(replayed.id).toBe(FINDING_ID);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);

    tx.$queryRaw
      .mockResolvedValueOnce([{ status: 'Active' }])
      .mockResolvedValueOnce([
        {
          id: FINDING_ID,
          projectId: PROJECT_ID,
          submissionFingerprint: expectedFingerprint,
        },
      ]);
    await expect(
      service.createFinding(ACTOR, PROJECT_ID, { ...VALID_INPUT, title: 'Changed title' }),
    ).rejects.toBeInstanceOf(FindingSubmissionConflictException);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);

    tx.$queryRaw
      .mockResolvedValueOnce([{ status: 'Active' }])
      .mockResolvedValueOnce([
        {
          id: FINDING_ID,
          projectId: '88888888-9999-4aaa-8bbb-cccccccccccc',
          submissionFingerprint: expectedFingerprint,
        },
      ]);
    await expect(
      service.createFinding(ACTOR, PROJECT_ID, {
        ...VALID_INPUT,
        evidenceIds: [EVIDENCE_A, EVIDENCE_B],
      }),
    ).rejects.toBeInstanceOf(FindingSubmissionConflictException);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(3);

    const missingDetail = buildService();
    missingDetail.tx.finding.findFirst.mockResolvedValueOnce(null);
    missingDetail.tx.$queryRaw
      .mockResolvedValueOnce([{ status: 'Active' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ environment: null, device: null, os: null, browser: null, buildVersion: null }])
      .mockResolvedValueOnce([{ id: EVIDENCE_A }]);
    await expect(
      missingDetail.service.createFinding(ACTOR, PROJECT_ID, VALID_INPUT),
    ).rejects.toBeInstanceOf(InternalServerErrorException);

    const filter = new HttpExceptionFilter();
    const invokeFilter = (err: unknown) => {
      const headers = new Map<string, string>();
      let statusCode = 0;
      let payload: unknown = null;
      const res = {
        headersSent: false,
        getHeader: (k: string) => headers.get(k.toLowerCase()),
        setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), v),
        status: (s: number) => {
          statusCode = s;
          return {
            json: (b: unknown) => {
              payload = b;
            },
          };
        },
      };
      const host = {
        switchToHttp: () => ({ getResponse: () => res }),
      } as unknown as ArgumentsHost;
      filter.catch(err, host);
      return { statusCode, payload, headers };
    };

    const subConflict = invokeFilter(new FindingSubmissionConflictException());
    expect(subConflict.statusCode).toBe(409);
    expect(subConflict.payload).toEqual({
      code: FINDING_SUBMISSION_CONFLICT_CODE,
      message:
        'This finding submission ID was already used with different finding details or in another project.',
    });
    const archivedConflict = invokeFilter(new ConflictException());
    expect(archivedConflict.statusCode).toBe(409);
    expect(archivedConflict.payload).toEqual({
      code: 'CONFLICT',
      message: 'Request conflicts with current resource state.',
    });
  });

  it('maps link-constraint races to a stable evidence field error and rethrows other failures', async () => {
    const prime = (tx: ReturnType<typeof buildService>['tx']) =>
      tx.$queryRaw
        .mockResolvedValueOnce([{ status: 'Active' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ environment: null, device: null, os: null, browser: null, buildVersion: null }])
        .mockResolvedValueOnce([{ id: EVIDENCE_A }]);

    for (const error of [
      { meta: { code: '23514' } },
      { meta: { driverAdapterError: { cause: { originalCode: '23503' } } } },
      { message: 'wrapped', cause: { code: '23514' } },
    ]) {
      const { service, tx } = buildService();
      prime(tx);
      tx.$executeRaw
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1)
        .mockRejectedValueOnce(error);
      expectFieldError(
        await service.createFinding(ACTOR, PROJECT_ID, VALID_INPUT).catch((e: unknown) => e),
        'evidenceIds',
        'readySameProjectEvidence',
      );
    }

    const { service, tx } = buildService();
    prime(tx);
    const unexpected = Object.assign(new Error('boom'), { code: '40001' });
    tx.$executeRaw
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(unexpected);
    await expect(service.createFinding(ACTOR, PROJECT_ID, VALID_INPUT)).rejects.toBe(unexpected);
  });

  it('adds only not-yet-linked evidence, treats repeats as no-ops and rejects unknown findings', async () => {
    const { service, tx } = buildService();
    await expect(
      service.addEvidenceLinks(undefined, PROJECT_ID, FINDING_ID, { evidenceIds: [EVIDENCE_A] }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    tx.$queryRaw.mockResolvedValueOnce([{ status: 'Active' }]).mockResolvedValueOnce([]);
    await expect(
      service.addEvidenceLinks(ACTOR, PROJECT_ID, FINDING_ID, { evidenceIds: [EVIDENCE_A] }),
    ).rejects.toBeInstanceOf(NotFoundException);

    tx.$queryRaw
      .mockResolvedValueOnce([{ status: 'Active' }])
      .mockResolvedValueOnce([{ id: FINDING_ID }])
      .mockResolvedValueOnce([{ evidenceId: EVIDENCE_A.toUpperCase() }]);
    await service.addEvidenceLinks(ACTOR, PROJECT_ID, FINDING_ID, { evidenceIds: [EVIDENCE_A] });
    expect(tx.$executeRaw).not.toHaveBeenCalled();

    tx.$queryRaw
      .mockResolvedValueOnce([{ status: 'Active' }])
      .mockResolvedValueOnce([{ id: FINDING_ID }])
      .mockResolvedValueOnce([{ evidenceId: EVIDENCE_A }])
      .mockResolvedValueOnce([{ id: EVIDENCE_B }]);
    const detail = await service.addEvidenceLinks(ACTOR, PROJECT_ID, FINDING_ID, {
      evidenceIds: [EVIDENCE_A, EVIDENCE_B],
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw.mock.calls[0]!.slice(1).some((v: unknown) => JSON.stringify(v).includes(EVIDENCE_B))).toBe(
      true,
    );
    expect(detail.id).toBe(FINDING_ID);
  });

  it('lists newest-first pages with keyset cursors and validates limit, cursor and project', async () => {
    const { service, client } = buildService();
    await expect(service.listFindings(undefined, PROJECT_ID)).rejects.toBeInstanceOf(UnauthorizedException);
    for (const limit of [0, 51, 1.5]) {
      expectFieldError(await service.listFindings(ACTOR, PROJECT_ID, { limit }).catch((e: unknown) => e), 'limit', 'listLimitRange');
    }
    const validCursor = encodeFindingCursor('2026-12-15T10:00:00.123000Z', FINDING_ID.toUpperCase());
    for (const cursor of [
      '***',
      Buffer.from('a|b|c').toString('base64url'),
      Buffer.from(`2026-12-15T10:00:00Z|${FINDING_ID}`).toString('base64url'),
      Buffer.from('2026-12-15T10:00:00.123000Z|nope').toString('base64url'),
      Buffer.from('2026-02-30T10:00:00.123000Z|' + FINDING_ID).toString('base64url'),
      `${validCursor}=`,
    ]) {
      expectFieldError(await service.listFindings(ACTOR, PROJECT_ID, { cursor }).catch((e: unknown) => e), 'cursor', 'isFindingCursor');
    }

    client.project.findUnique.mockResolvedValueOnce(null);
    await expect(service.listFindings(ACTOR, PROJECT_ID)).rejects.toBeInstanceOf(NotFoundException);

    const listRow = (id: string, cursor: string) => ({
      id,
      projectId: PROJECT_ID,
      originSessionId: SESSION_ID,
      title: 'T',
      severity: 'Low',
      status: 'Open',
      evidenceCount: 1,
      createdBy: ACTOR.ownerId,
      createdAt: NOW,
      updatedAt: NOW,
      createdAtCursor: cursor,
    });
    client.project.findUnique.mockResolvedValue({ id: PROJECT_ID });
    client.$queryRaw.mockResolvedValueOnce([
      listRow(FINDING_ID, '2026-12-15T10:00:00.123000Z'),
      listRow(EVIDENCE_A, '2026-12-15T09:00:00.000000Z'),
    ]);
    const page = await service.listFindings(ACTOR, PROJECT_ID, { limit: 1 });
    expect(page.items.map((i) => i.id)).toEqual([FINDING_ID]);
    expect(page.nextCursor).toBe(encodeFindingCursor('2026-12-15T10:00:00.123000Z', FINDING_ID));

    client.$queryRaw.mockResolvedValueOnce([listRow(EVIDENCE_A, '2026-12-15T09:00:00.000000Z')]);
    const last = await service.listFindings(ACTOR, PROJECT_ID, { cursor: page.nextCursor! });
    expect(last).toEqual({ items: [expect.objectContaining({ id: EVIDENCE_A })], nextCursor: null });
  });

  it('returns 404 for findings outside the route project and delegates every controller route', async () => {
    const { service, client } = buildService();
    client.finding.findFirst.mockResolvedValueOnce(null);
    await expect(service.getFinding(ACTOR, PROJECT_ID, FINDING_ID)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.getFinding(undefined, PROJECT_ID, FINDING_ID)).rejects.toBeInstanceOf(UnauthorizedException);

    const stub = {
      createFinding: vi.fn().mockResolvedValue('created'),
      listFindings: vi.fn().mockResolvedValue('list'),
      getFinding: vi.fn().mockResolvedValue('detail'),
      addEvidenceLinks: vi.fn().mockResolvedValue('linked'),
    };
    const controller = new FindingsController(stub as unknown as FindingsService);
    const params = { projectId: PROJECT_ID, findingId: FINDING_ID };
    await expect(controller.createFinding({ projectId: PROJECT_ID }, {}, VALID_INPUT as never, ACTOR)).resolves.toBe('created');
    await expect(controller.listFindings({ projectId: PROJECT_ID }, { limit: 5 }, ACTOR)).resolves.toBe('list');
    await expect(controller.getFinding(params, {}, ACTOR)).resolves.toBe('detail');
    await expect(controller.addEvidenceLinks(params, {}, { evidenceIds: [EVIDENCE_A] }, ACTOR)).resolves.toBe('linked');
    expect(stub.addEvidenceLinks).toHaveBeenCalledWith(ACTOR, PROJECT_ID, FINDING_ID, { evidenceIds: [EVIDENCE_A] });
  });
});
