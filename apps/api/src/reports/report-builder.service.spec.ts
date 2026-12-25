import { NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedActor } from '../auth/auth.decorators';
import { validateApiEnv } from '../config/env.validation';
import type { EvidenceStoragePort } from '../evidence/evidence-storage.port';
import type { PrismaService } from '../prisma/prisma.service';
import { ReportBuilderService, sanitizeReportUrl } from './report-builder.service';

const ACTOR: AuthenticatedActor = {
  ownerId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  loginIdentifier: 'owner@synthetic.invalid',
  timezone: 'Europe/Bratislava',
};

const CLIENT_ID = '33333333-3333-4333-8333-333333333333';
const PROJECT_ID = '44444444-4444-4444-8444-444444444444';
const SESSION_ID = '55555555-5555-4555-8555-555555555555';
const FINDING_1 = '66666666-6666-4666-8666-666666666666';
const FINDING_2 = '77777777-7777-4777-8777-777777777777';
const EV_READY = '88888888-8888-4888-8888-888888888888';
const EV_UNAVAILABLE = '99999999-9999-4999-8999-999999999999';
const EV_PENDING_DEL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EV_DELETED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const BASE_ENV = validateApiEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://qaeh:synthetic@localhost:5432/qaeh',
  TRUST_PROXY: 'false',
  APP_ORIGIN: 'http://127.0.0.1:8080',
  EVIDENCE_STORAGE_PROVIDER: 'fake',
});

function createPrismaMock(responses: {
  header: unknown[];
  sessions?: unknown[];
  findings?: unknown[];
  links?: unknown[];
}): { prisma: PrismaService; executeRaw: ReturnType<typeof vi.fn> } {
  const executeRaw = vi.fn(async () => 0);
  let callIdx = 0;
  const results = [
    responses.header,
    responses.sessions ?? [],
    responses.findings ?? [],
    responses.links ?? [],
  ];
  const queryRaw = vi.fn(async () => results[callIdx++] ?? []);
  const tx = {
    $executeRaw: executeRaw,
    $queryRaw: queryRaw,
  };
  const prisma = {
    client: {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    },
  } as unknown as PrismaService;
  return { prisma, executeRaw };
}

describe('ReportBuilderService (P1-07)', () => {
  it('sanitizes report URLs strictly to safe http/https URLs without query or fragments', () => {
    expect(sanitizeReportUrl('https://staging.example.invalid/checkout/step-1')).toBe(
      'https://staging.example.invalid/checkout/step-1',
    );
    expect(sanitizeReportUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeReportUrl('https://staging.example.invalid/checkout?token=secret')).toBeNull();
    expect(sanitizeReportUrl('https://user:pass@staging.example.invalid/checkout')).toBeNull();
    expect(sanitizeReportUrl(null)).toBeNull();
  });

  it('throws NotFoundException when client/project ownership check returns no rows', async () => {
    const { prisma } = createPrismaMock({ header: [] });
    const storage: EvidenceStoragePort = {
      putOnce: vi.fn(),
      locate: vi.fn(),
      read: vi.fn(),
      delete: vi.fn(),
    };
    const service = new ReportBuilderService(prisma, storage, BASE_ENV);
    await expect(service.buildProjectReport(ACTOR, CLIENT_ID, PROJECT_ID)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(storage.locate).not.toHaveBeenCalled();
  });

  it('assembles a consistent snapshot report across Ready, unavailable, DeletionPending, and Deleted links', async () => {
    const now = new Date('2026-12-24T12:00:00.000Z');
    const onAfterProjectRead = vi.fn();
    const { prisma, executeRaw } = createPrismaMock({
      header: [
        {
          snapshotAt: now,
          clientId: CLIENT_ID,
          clientName: 'Synthetic Client',
          clientNotes: 'Notes',
          projectId: PROJECT_ID,
          projectName: 'Checkout QA',
          projectStatus: 'Archived',
          projectDescription: 'Desc',
          projectTestingContext: 'Staging',
          projectInstructions: 'Instructions',
          projectCreatedAt: now,
          projectUpdatedAt: now,
        },
      ],
      sessions: [
        {
          id: SESSION_ID,
          purpose: 'Regression pass',
          environment: 'staging',
          device: 'Desktop',
          os: 'Linux',
          browser: 'Chromium',
          buildVersion: '2.7.0',
          notes: 'Session note',
          startedAt: now,
          createdAt: now,
        },
      ],
      findings: [
        {
          id: FINDING_1,
          projectId: PROJECT_ID,
          title: 'Checkout CTA locked',
          severity: 'High',
          status: 'Open',
          description: 'Desc 1',
          steps: 'Step 1',
          expectedResult: 'Expected 1',
          actualResult: 'Actual 1',
          originSessionId: SESSION_ID,
          originSessionPurpose: 'Regression pass',
          originSessionStartedAt: now,
          originEnvironment: 'staging',
          originDevice: 'Desktop',
          originOs: 'Linux',
          originBrowser: 'Chromium',
          originBuildVersion: '2.7.0',
          createdAt: now,
          updatedAt: now,
        },
        {
          id: FINDING_2,
          projectId: PROJECT_ID,
          title: 'Coupon tooltip overflow',
          severity: 'Low',
          status: 'Awaiting Retest',
          description: 'Desc 2',
          steps: 'Step 2',
          expectedResult: 'Expected 2',
          actualResult: 'Actual 2',
          originSessionId: SESSION_ID,
          originSessionPurpose: 'Regression pass',
          originSessionStartedAt: now,
          originEnvironment: null,
          originDevice: null,
          originOs: null,
          originBrowser: null,
          originBuildVersion: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
      links: [
        {
          linkId: 'l-1',
          findingId: FINDING_1,
          linkedAt: now,
          evidenceId: EV_READY,
          kind: 'Screenshot',
          state: 'Ready',
          title: 'Locked CTA',
          description: 'Visible freeze',
          sanitizedUrl: 'https://staging.example.invalid/checkout',
          sessionId: SESSION_ID,
          sessionPurpose: 'Regression pass',
          providerFileId: `evidence/${EV_READY}`,
          mimeType: 'image/png',
          pixelWidth: 800,
          pixelHeight: 600,
          capturedAt: now,
          submittedAt: now,
          deletedAt: null,
        },
        {
          linkId: 'l-2',
          findingId: FINDING_1,
          linkedAt: now,
          evidenceId: EV_UNAVAILABLE,
          kind: 'Screenshot',
          state: 'Ready',
          title: 'Missing provider shot',
          description: null,
          sanitizedUrl: null,
          sessionId: null,
          sessionPurpose: null,
          providerFileId: `evidence/${EV_UNAVAILABLE}`,
          mimeType: 'image/png',
          pixelWidth: 640,
          pixelHeight: 480,
          capturedAt: null,
          submittedAt: now,
          deletedAt: null,
        },
        {
          linkId: 'l-3',
          findingId: FINDING_1,
          linkedAt: now,
          evidenceId: EV_PENDING_DEL,
          kind: 'Screenshot',
          state: 'DeletionPending',
          title: 'Pending delete shot',
          description: 'Still being deleted',
          sanitizedUrl: 'https://staging.example.invalid/pending',
          sessionId: SESSION_ID,
          sessionPurpose: 'Regression pass',
          providerFileId: `evidence/${EV_PENDING_DEL}`,
          mimeType: 'image/png',
          pixelWidth: 100,
          pixelHeight: 100,
          capturedAt: null,
          submittedAt: now,
          deletedAt: null,
        },
        {
          linkId: 'l-4',
          findingId: FINDING_2,
          linkedAt: now,
          evidenceId: EV_DELETED,
          kind: 'Screenshot',
          state: 'Deleted',
          title: 'LEAKED_TITLE_MUST_NOT_APPEAR',
          description: 'LEAKED_DESC',
          sanitizedUrl: 'https://leaked.invalid/x',
          sessionId: SESSION_ID,
          sessionPurpose: 'LEAKED_SESSION',
          providerFileId: 'evidence/leaked',
          mimeType: 'image/png',
          pixelWidth: 100,
          pixelHeight: 100,
          capturedAt: now,
          submittedAt: now,
          deletedAt: now,
        },
        {
          linkId: 'l-5',
          findingId: FINDING_2,
          linkedAt: now,
          evidenceId: EV_READY,
          kind: 'Screenshot',
          state: 'Ready',
          title: 'Locked CTA',
          description: 'Visible freeze',
          sanitizedUrl: 'https://staging.example.invalid/checkout',
          sessionId: SESSION_ID,
          sessionPurpose: 'Regression pass',
          providerFileId: `evidence/${EV_READY}`,
          mimeType: 'image/png',
          pixelWidth: 800,
          pixelHeight: 600,
          capturedAt: now,
          submittedAt: now,
          deletedAt: null,
        },
      ],
    });

    const locate = vi.fn(async (key: string) => {
      if (key === `evidence/${EV_READY}`) {
        return {
          providerFileId: key,
          storageKey: key,
          byteSize: 2048,
          sha256: 'abc',
          mimeType: 'image/png',
        };
      }
      return null;
    });

    const storage: EvidenceStoragePort = {
      putOnce: vi.fn(),
      locate,
      read: vi.fn(),
      delete: vi.fn(),
    };

    const service = new ReportBuilderService(prisma, storage, BASE_ENV);
    service.setSnapshotTestHooksForTest({ onAfterProjectRead });
    const report = await service.buildProjectReport(ACTOR, CLIENT_ID, PROJECT_ID);
    service.setSnapshotTestHooksForTest(null);

    expect(onAfterProjectRead).toHaveBeenCalledWith(PROJECT_ID);
    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect(locate).toHaveBeenCalledTimes(2);

    expect(report.summary.totalFindings).toBe(2);
    expect(report.summary.countsBySeverity).toEqual({ Critical: 0, High: 1, Medium: 0, Low: 1 });
    expect(report.summary.countsByStatus).toEqual({
      Open: 1,
      'Awaiting Retest': 1,
      'Verified Fixed': 0,
      Rejected: 0,
    });
    expect(report.summary.distinctLinkedEvidenceCount).toBe(4);
    expect(report.summary.linkedEvidenceLinkCount).toBe(5);
    expect(report.ownerTimezone).toBe('Europe/Bratislava');
    expect(report.scope.type).toBe('project');
    expect(report.environment).toEqual({
      applicationName: 'QA Evidence Hub',
      applicationVersion: 'unknown',
      nodeEnv: 'test',
    });
    expect(report.environment.applicationVersion).not.toBe('0.1.0');
    expect('storageProvider' in report.environment).toBe(false);

    const f1Links = report.findings[0]!.evidenceLinks;
    expect(f1Links[0]!.evidence.availability).toBe('ready');
    expect(f1Links[0]!.evidence.contentPath).toBe(`/api/v1/evidence/${EV_READY}/content`);
    expect(f1Links[1]!.evidence.availability).toBe('unavailable');
    expect(f1Links[1]!.evidence.warningMessage).toBe('Evidence unavailable');
    expect(f1Links[1]!.evidence.contentPath).toBeNull();
    expect(f1Links[2]!.evidence.availability).toBe('deletion_pending');
    expect(f1Links[2]!.evidence.contentPath).toBeNull();

    const deletedEvidence = report.findings[1]!.evidenceLinks[0]!.evidence;
    expect(deletedEvidence.availability).toBe('deleted');
    expect(deletedEvidence.caption).toBeNull();
    expect(deletedEvidence.description).toBeNull();
    expect(deletedEvidence.sanitizedUrl).toBeNull();
    expect(deletedEvidence.sessionId).toBeNull();
    expect(deletedEvidence.sessionPurpose).toBeNull();
    expect(deletedEvidence.deletedAt).toBe(now.toISOString());
    expect(JSON.stringify(report)).not.toContain('LEAKED_');
  });

  it('reports verified APP_VERSION when supplied and explicit unknown when absent (never 0.1.0 or npm_package_version)', async () => {
    const now = new Date('2026-12-24T12:00:00.000Z');
    const storage: EvidenceStoragePort = {
      putOnce: vi.fn(),
      locate: vi.fn(),
      read: vi.fn(),
      delete: vi.fn(),
    };
    const header = [
      {
        snapshotAt: now,
        clientId: CLIENT_ID,
        clientName: 'Client',
        clientNotes: null,
        projectId: PROJECT_ID,
        projectName: 'Proj',
        projectStatus: 'Active',
        projectDescription: null,
        projectTestingContext: null,
        projectInstructions: null,
        projectCreatedAt: now,
        projectUpdatedAt: now,
      },
    ];

    const previousNpmVersion = process.env.npm_package_version;
    process.env.npm_package_version = '0.1.0';
    try {
      const missingVersionEnv = validateApiEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://qaeh:synthetic@localhost:5432/qaeh',
        TRUST_PROXY: 'false',
        APP_ORIGIN: 'http://127.0.0.1:8080',
        EVIDENCE_STORAGE_PROVIDER: 'fake',
      });
      const { prisma: prismaMissing } = createPrismaMock({ header });
      const missingReport = await new ReportBuilderService(
        prismaMissing,
        storage,
        missingVersionEnv,
      ).buildProjectReport(ACTOR, CLIENT_ID, PROJECT_ID);
      expect(missingReport.environment.applicationVersion).toBe('unknown');

      const suppliedVersionEnv = validateApiEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://qaeh:synthetic@localhost:5432/qaeh',
        TRUST_PROXY: 'false',
        APP_ORIGIN: 'http://127.0.0.1:8080',
        APP_VERSION: 'sha-ff9f2bdbd562',
        EVIDENCE_STORAGE_PROVIDER: 'fake',
      });
      const { prisma: prismaSupplied } = createPrismaMock({ header });
      const suppliedReport = await new ReportBuilderService(
        prismaSupplied,
        storage,
        suppliedVersionEnv,
      ).buildProjectReport(ACTOR, CLIENT_ID, PROJECT_ID);
      expect(suppliedReport.environment.applicationVersion).toBe('sha-ff9f2bdbd562');
    } finally {
      if (previousNpmVersion === undefined) {
        delete process.env.npm_package_version;
      } else {
        process.env.npm_package_version = previousNpmVersion;
      }
    }
  });

  it('marks Ready evidence unavailable when storage.locate throws or when providerFileId is null', async () => {
    const now = new Date('2026-12-24T12:00:00.000Z');
    const { prisma } = createPrismaMock({
      header: [
        {
          snapshotAt: now,
          clientId: CLIENT_ID,
          clientName: 'Client',
          clientNotes: null,
          projectId: PROJECT_ID,
          projectName: 'Proj',
          projectStatus: 'Active',
          projectDescription: null,
          projectTestingContext: null,
          projectInstructions: null,
          projectCreatedAt: now,
          projectUpdatedAt: now,
        },
      ],
      sessions: [],
      findings: [
        {
          id: FINDING_1,
          projectId: PROJECT_ID,
          title: 'F1',
          severity: 'Critical',
          status: 'Rejected',
          description: 'D',
          steps: 'S',
          expectedResult: 'E',
          actualResult: 'A',
          originSessionId: SESSION_ID,
          originSessionPurpose: 'Sess',
          originSessionStartedAt: now,
          originEnvironment: null,
          originDevice: null,
          originOs: null,
          originBrowser: null,
          originBuildVersion: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
      links: [
        {
          linkId: 'l-err',
          findingId: FINDING_1,
          linkedAt: now,
          evidenceId: EV_READY,
          kind: 'Screenshot',
          state: 'Ready',
          title: 'Throws locate error',
          description: null,
          sanitizedUrl: null,
          sessionId: null,
          sessionPurpose: null,
          providerFileId: `evidence/${EV_READY}`,
          mimeType: 'image/png',
          pixelWidth: 10,
          pixelHeight: 10,
          capturedAt: null,
          submittedAt: now,
          deletedAt: null,
        },
        {
          linkId: 'l-nokey',
          findingId: FINDING_1,
          linkedAt: now,
          evidenceId: EV_UNAVAILABLE,
          kind: 'Screenshot',
          state: 'Ready',
          title: 'Null storage key',
          description: null,
          sanitizedUrl: null,
          sessionId: null,
          sessionPurpose: null,
          providerFileId: null,
          mimeType: 'image/png',
          pixelWidth: 10,
          pixelHeight: 10,
          capturedAt: null,
          submittedAt: now,
          deletedAt: null,
        },
        {
          linkId: 'l-failed',
          findingId: FINDING_1,
          linkedAt: now,
          evidenceId: EV_PENDING_DEL,
          kind: 'Screenshot',
          state: 'Failed',
          title: 'Unexpected non-ready state',
          description: null,
          sanitizedUrl: null,
          sessionId: null,
          sessionPurpose: null,
          providerFileId: null,
          mimeType: null,
          pixelWidth: null,
          pixelHeight: null,
          capturedAt: null,
          submittedAt: now,
          deletedAt: null,
        },
      ],
    });

    const storage: EvidenceStoragePort = {
      putOnce: vi.fn(),
      locate: vi.fn(async () => {
        throw new Error('Provider network outage');
      }),
      read: vi.fn(),
      delete: vi.fn(),
    };

    const service = new ReportBuilderService(prisma, storage, BASE_ENV);
    const report = await service.buildProjectReport(ACTOR, CLIENT_ID, PROJECT_ID);

    expect(report.summary.countsBySeverity.Critical).toBe(1);
    expect(report.summary.countsByStatus.Rejected).toBe(1);
    const links = report.findings[0]!.evidenceLinks;
    expect(links[0]!.evidence.availability).toBe('unavailable');
    expect(links[0]!.evidence.contentPath).toBeNull();
    expect(links[1]!.evidence.availability).toBe('unavailable');
    expect(links[2]!.evidence.availability).toBe('unavailable');
  });

  it('defaults to ready and relies on browser content fallback when locate probe wall-clock budget expires', async () => {
    const now = new Date('2026-12-24T12:00:00.000Z');
    const { prisma } = createPrismaMock({
      header: [
        {
          snapshotAt: now,
          clientId: CLIENT_ID,
          clientName: 'Client',
          clientNotes: null,
          projectId: PROJECT_ID,
          projectName: 'Proj',
          projectStatus: 'Active',
          projectDescription: null,
          projectTestingContext: null,
          projectInstructions: null,
          projectCreatedAt: now,
          projectUpdatedAt: now,
        },
      ],
      sessions: [],
      findings: [
        {
          id: FINDING_1,
          projectId: PROJECT_ID,
          title: 'F1',
          severity: 'Medium',
          status: 'Verified Fixed',
          description: 'D',
          steps: 'S',
          expectedResult: 'E',
          actualResult: 'A',
          originSessionId: SESSION_ID,
          originSessionPurpose: 'Sess',
          originSessionStartedAt: now,
          originEnvironment: null,
          originDevice: null,
          originOs: null,
          originBrowser: null,
          originBuildVersion: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
      links: Array.from({ length: 18 }, (_, i) => ({
        linkId: `l-${i}`,
        findingId: FINDING_1,
        linkedAt: now,
        evidenceId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        kind: 'Screenshot',
        state: 'Ready',
        title: `Shot ${i}`,
        description: null,
        sanitizedUrl: null,
        sessionId: null,
        sessionPurpose: null,
        providerFileId: `evidence/k-${i}`,
        mimeType: 'image/png',
        pixelWidth: 10,
        pixelHeight: 10,
        capturedAt: null,
        submittedAt: now,
        deletedAt: null,
      })),
    });

    const nowSpy = vi.spyOn(Date, 'now');
    let calls = 0;
    nowSpy.mockImplementation(() => {
      calls += 1;
      return calls <= 2 ? 1000 : 5000;
    });

    const storage: EvidenceStoragePort = {
      putOnce: vi.fn(),
      locate: vi.fn(async (key: string) => ({
        providerFileId: key,
        storageKey: key,
        byteSize: 100,
        sha256: 'abc',
        mimeType: 'image/png',
      })),
      read: vi.fn(),
      delete: vi.fn(),
    };

    try {
      const service = new ReportBuilderService(prisma, storage, BASE_ENV);
      const report = await service.buildProjectReport(ACTOR, CLIENT_ID, PROJECT_ID);
      expect(report.summary.countsBySeverity.Medium).toBe(1);
      expect(report.summary.countsByStatus['Verified Fixed']).toBe(1);
      expect(report.findings[0]!.evidenceLinks.length).toBe(18);
      expect(
        report.findings[0]!.evidenceLinks.every((l) => l.evidence.availability === 'ready'),
      ).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('aborts stalled storage.locate probes within the bounded timeout and marks timed-out items unavailable', async () => {
    const now = new Date('2026-12-24T12:00:00.000Z');
    const { prisma } = createPrismaMock({
      header: [
        {
          snapshotAt: now,
          clientId: CLIENT_ID,
          clientName: 'Client',
          clientNotes: null,
          projectId: PROJECT_ID,
          projectName: 'Proj',
          projectStatus: 'Active',
          projectDescription: null,
          projectTestingContext: null,
          projectInstructions: null,
          projectCreatedAt: now,
          projectUpdatedAt: now,
        },
      ],
      sessions: [],
      findings: [
        {
          id: FINDING_1,
          projectId: PROJECT_ID,
          title: 'F1',
          severity: 'High',
          status: 'Open',
          description: 'D',
          steps: 'S',
          expectedResult: 'E',
          actualResult: 'A',
          originSessionId: SESSION_ID,
          originSessionPurpose: 'Sess',
          originSessionStartedAt: now,
          originEnvironment: null,
          originDevice: null,
          originOs: null,
          originBrowser: null,
          originBuildVersion: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
      links: [
        {
          linkId: 'l-hang',
          findingId: FINDING_1,
          linkedAt: now,
          evidenceId: EV_READY,
          kind: 'Screenshot',
          state: 'Ready',
          title: 'Hung probe shot',
          description: null,
          sanitizedUrl: null,
          sessionId: null,
          sessionPurpose: null,
          providerFileId: `evidence/${EV_READY}`,
          mimeType: 'image/png',
          pixelWidth: 10,
          pixelHeight: 10,
          capturedAt: null,
          submittedAt: now,
          deletedAt: null,
        },
      ],
    });

    let receivedSignal: AbortSignal | undefined;
    const storage: EvidenceStoragePort = {
      putOnce: vi.fn(),
      locate: vi.fn(
        (_key: string, options?: { readonly signal?: AbortSignal }) =>
          new Promise<null>((_resolve, reject) => {
            receivedSignal = options?.signal;
            options?.signal?.addEventListener('abort', () => {
              reject(new Error('Aborted'));
            });
          }),
      ),
      read: vi.fn(),
      delete: vi.fn(),
    };

    const service = new ReportBuilderService(prisma, storage, BASE_ENV);
    service.setSnapshotTestHooksForTest({ probeBudgetMs: 80, probeItemTimeoutMs: 30 });
    const startedAt = Date.now();
    const report = await service.buildProjectReport(ACTOR, CLIENT_ID, PROJECT_ID);
    const elapsedMs = Date.now() - startedAt;
    service.setSnapshotTestHooksForTest(null);

    expect(elapsedMs).toBeLessThan(500);
    expect(receivedSignal?.aborted).toBe(true);
    expect(report.findings[0]!.evidenceLinks[0]!.evidence.availability).toBe('unavailable');
    expect(report.findings[0]!.evidenceLinks[0]!.evidence.warningMessage).toBe(
      'Evidence unavailable',
    );
    expect(report.findings[0]!.evidenceLinks[0]!.evidence.contentPath).toBeNull();
  });
});
