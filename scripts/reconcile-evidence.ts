import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ParsedReconcileArgs {
  readonly operationId?: string;
  readonly dryRun: boolean;
  readonly forceSettleOrphaned: boolean;
  readonly json: boolean;
}

class ReconcileCliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReconcileCliUsageError';
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function formatUsage(): string {
  return [
    'Usage:',
    '  node scripts/reconcile-evidence.ts [--operation-id <uuid>] [--dry-run] [--force-settle-orphaned] [--json]',
    '',
    'Options:',
    '  --operation-id <uuid>     Reconcile a single upload operation UUID.',
    '  --dry-run                 Inspect unresolved operations without mutating DB or storage.',
    '  --force-settle-orphaned   Inspect operations with orphaned DB leases immediately when API writers are drained.',
    '  --json                    Emit machine-readable sanitized JSON summary.',
  ].join('\n');
}

export function parseReconcileArgs(argv: readonly string[]): ParsedReconcileArgs {
  if (argv.includes('--help') || argv.includes('-h')) {
    throw new ReconcileCliUsageError(formatUsage());
  }

  let operationId: string | undefined;
  let dryRun = false;
  let forceSettleOrphaned = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (token === '--force-settle-orphaned') {
      forceSettleOrphaned = true;
      continue;
    }
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token === '--operation-id') {
      const next = argv[i + 1];
      if (!next || !UUID_REGEX.test(next.trim())) {
        throw new ReconcileCliUsageError('--operation-id requires a valid UUID.');
      }
      operationId = next.trim();
      i += 1;
      continue;
    }
    if (token?.startsWith('--operation-id=')) {
      const val = token.slice('--operation-id='.length).trim();
      if (!UUID_REGEX.test(val)) {
        throw new ReconcileCliUsageError('--operation-id requires a valid UUID.');
      }
      operationId = val;
      continue;
    }

    throw new ReconcileCliUsageError(`Unrecognized CLI option.\n${formatUsage()}`);
  }

  return { operationId, dryRun, forceSettleOrphaned, json };
}

async function executeReconcile(parsed: ParsedReconcileArgs): Promise<string> {
  const currentFilePath = fileURLToPath(import.meta.url);
  const scriptDir = path.dirname(currentFilePath);
  const apiDir = path.resolve(scriptDir, '../apps/api');
  const apiRequire = createRequire(path.join(apiDir, 'package.json'));

  apiRequire('reflect-metadata');
  const { NestFactory } = apiRequire('@nestjs/core') as {
    NestFactory: {
      createApplicationContext: (
        module: unknown,
        opts: { logger: false },
      ) => Promise<{
        get: <T>(token: unknown) => T;
        close: () => Promise<void>;
      }>;
    };
  };

  let distAppModule: {
    AppModule: { register: (env: unknown, options?: { runStartupCleanup?: boolean }) => unknown };
  };
  let distEnvValidation: { validateApiEnv: (raw: Record<string, string | undefined>) => unknown };
  let distPrisma: {
    PrismaService: unknown;
  };
  let distEvidence: {
    EvidenceService: unknown;
  };

  try {
    distAppModule = apiRequire(path.join(apiDir, 'dist/app.module.js'));
    distEnvValidation = apiRequire(path.join(apiDir, 'dist/config/env.validation.js'));
    distPrisma = apiRequire(path.join(apiDir, 'dist/prisma/prisma.service.js'));
    distEvidence = apiRequire(path.join(apiDir, 'dist/evidence/evidence.service.js'));
  } catch {
    throw new ReconcileCliUsageError(
      'Compiled API artifacts not found at apps/api/dist. Run "pnpm --filter @qa-evidence-hub/api build" first.',
    );
  }

  const env = distEnvValidation.validateApiEnv(process.env);
  const appContext = await NestFactory.createApplicationContext(
    distAppModule.AppModule.register(env, { runStartupCleanup: false }),
    { logger: false },
  );

  try {
    const prismaService = appContext.get<{
      client: {
        owner: {
          findFirst: () => Promise<{
            id: string;
            loginIdentifier: string;
            timezone: string;
          } | null>;
        };
      };
    }>(distPrisma.PrismaService);

    const owner = await prismaService.client.owner.findFirst();
    if (!owner) {
      throw new ReconcileCliUsageError(
        'Reconciliation refused: no provisioned owner account exists yet.',
      );
    }

    const evidenceService = appContext.get<{
      reconcileUnresolvedOperations: (
        actor: {
          ownerId: string;
          sessionId: string;
          loginIdentifier: string;
          timezone: string;
        },
        options: {
          operationId?: string;
          dryRun?: boolean;
          forceSettleOrphaned?: boolean;
        },
      ) => Promise<{
        inspectedOperations: number;
        finalizedReady: readonly string[];
        completedDeletions: readonly string[];
        releasedDormantFailed: readonly string[];
        integrityConflicts: readonly string[];
        deferredUncertain: readonly string[];
        prunedPreReceiptCount: number;
        cleanedTempFilesCount: number;
      }>;
    }>(distEvidence.EvidenceService);

    const summary = await evidenceService.reconcileUnresolvedOperations(
      {
        ownerId: owner.id,
        sessionId: 'operator-reconcile-cli',
        loginIdentifier: owner.loginIdentifier,
        timezone: owner.timezone,
      },
      {
        operationId: parsed.operationId,
        dryRun: parsed.dryRun,
        forceSettleOrphaned: parsed.forceSettleOrphaned,
      },
    );

    if (parsed.json) {
      return JSON.stringify(summary);
    }

    return [
      `Evidence reconciliation completed (${parsed.dryRun ? 'dry-run' : 'live'}):`,
      `  inspectedOperations=${summary.inspectedOperations}`,
      `  finalizedReady=${summary.finalizedReady.length}`,
      `  completedDeletions=${summary.completedDeletions.length}`,
      `  releasedDormantFailed=${summary.releasedDormantFailed.length}`,
      `  integrityConflicts=${summary.integrityConflicts.length}`,
      `  deferredUncertain=${summary.deferredUncertain.length}`,
      `  prunedPreReceiptCount=${summary.prunedPreReceiptCount}`,
      `  cleanedTempFilesCount=${summary.cleanedTempFilesCount}`,
    ].join('\n');
  } finally {
    await appContext.close();
  }
}

async function main(): Promise<void> {
  try {
    const parsed = parseReconcileArgs(process.argv.slice(2));
    const output = await executeReconcile(parsed);
    process.stdout.write(`${output}\n`);
  } catch (error: unknown) {
    if (error instanceof ReconcileCliUsageError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    if (error instanceof Error && error.name === 'EnvValidationError') {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    process.stderr.write('Evidence reconciliation failed due to an unexpected runtime error.\n');
    process.exit(1);
  }
}

const currentFilePath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === currentFilePath) {
  void main();
}
