import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateContainerTrivyReports } from './security-scan.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

test('allows only individually reviewed postgres gosu CVEs and snakeoil key, rejecting any unlisted CVE, path, role, or expired entry', async () => {
  const policy = JSON.parse(
    await fs.readFile(path.join(scriptDir, 'container-scan-exceptions.json'), 'utf8'),
  );

  // 1. Reviewed postgres findings pass.
  const reviewedReport = {
    SchemaVersion: 2,
    Results: [
      {
        Target: 'usr/local/bin/gosu',
        Class: 'lang-pkgs',
        Type: 'gobinary',
        Vulnerabilities: [
          {
            VulnerabilityID: 'CVE-2025-68121',
            PkgName: 'stdlib',
            InstalledVersion: 'v1.24.6',
            Severity: 'CRITICAL',
          },
        ],
      },
      {
        Target: '/etc/ssl/private/ssl-cert-snakeoil.key',
        Class: 'secret',
        Secrets: [
          {
            RuleID: 'private-key',
            Severity: 'HIGH',
            Title: 'Asymmetric Private Key',
            StartLine: 1,
          },
        ],
      },
    ],
  };

  const passRes = evaluateContainerTrivyReports({
    imageRole: 'postgres',
    libSecretReport: reviewedReport,
    osReport: { SchemaVersion: 2, Results: [] },
    exceptionsConfig: policy,
    nowIsoDate: '2026-11-21',
  });
  assert.equal(passRes.ok, true);
  assert.equal(passRes.matchedExceptions.length, 2);

  // 2. Same findings inside "api" fail immediately (imageRole isolation).
  const wrongRoleRes = evaluateContainerTrivyReports({
    imageRole: 'api',
    libSecretReport: reviewedReport,
    osReport: { SchemaVersion: 2, Results: [] },
    exceptionsConfig: policy,
    nowIsoDate: '2026-11-21',
  });
  assert.equal(wrongRoleRes.ok, false);
  assert.equal(wrongRoleRes.errors.length, 2);

  // 3. Unlisted CVE on gosu or CVE on another library inside postgres fails immediately.
  const unlistedCveRes = evaluateContainerTrivyReports({
    imageRole: 'postgres',
    libSecretReport: {
      SchemaVersion: 2,
      Results: [
        {
          Target: 'usr/local/bin/gosu',
          Vulnerabilities: [
            {
              VulnerabilityID: 'CVE-2099-00001',
              PkgName: 'stdlib',
              InstalledVersion: 'v1.24.6',
              Severity: 'HIGH',
            },
          ],
        },
        {
          Target: 'opt/other-helper',
          Vulnerabilities: [
            {
              VulnerabilityID: 'CVE-2025-68121',
              PkgName: 'stdlib',
              InstalledVersion: 'v1.24.6',
              Severity: 'CRITICAL',
            },
          ],
        },
      ],
    },
    osReport: { SchemaVersion: 2, Results: [] },
    exceptionsConfig: policy,
    nowIsoDate: '2026-11-21',
  });
  assert.equal(unlistedCveRes.ok, false);
  assert.equal(unlistedCveRes.errors.length, 2);

  // 4. Secret at any non-snakeoil path inside postgres fails without leaking secret Match value.
  const leakedSecretRes = evaluateContainerTrivyReports({
    imageRole: 'postgres',
    libSecretReport: {
      SchemaVersion: 2,
      Results: [
        {
          Target: '/var/lib/postgresql/leaked.pem',
          Secrets: [
            {
              RuleID: 'private-key',
              Severity: 'HIGH',
              Title: 'Asymmetric Private Key',
              StartLine: 1,
              Match: 'NEVER_PRINT_THIS_SECRET_VALUE',
            },
          ],
        },
      ],
    },
    osReport: { SchemaVersion: 2, Results: [] },
    exceptionsConfig: policy,
    nowIsoDate: '2026-11-21',
  });
  assert.equal(leakedSecretRes.ok, false);
  assert.match(leakedSecretRes.errors[0], /\/var\/lib\/postgresql\/leaked\.pem/);
  assert.doesNotMatch(leakedSecretRes.errors[0], /NEVER_PRINT_THIS_SECRET_VALUE/);

  // 5. Expired review window fails closed.
  const expiredRes = evaluateContainerTrivyReports({
    imageRole: 'postgres',
    libSecretReport: reviewedReport,
    osReport: { SchemaVersion: 2, Results: [] },
    exceptionsConfig: policy,
    nowIsoDate: '2027-03-01',
  });
  assert.equal(expiredRes.ok, false);
  assert.match(expiredRes.errors[0], /expired on 2027-02-19/);
});

test('reproduces the reviewed baseline expiry schedule (0, 4, 6, 7, 10) and proves any expired entry blocks all four image roles', () => {
  const emptyReport = { SchemaVersion: 2, Results: [] };
  const makeEntry = (imageRole, pkgName, cve, reviewedAt, expiresOn) => ({
    imageRole,
    kind: 'vulnerability',
    target:
      imageRole === 'nginx'
        ? '/scan/nginx.tar (alpine 3.24.4)'
        : '/scan/postgres.tar (debian 12.15)',
    pkgName,
    installedVersion: imageRole === 'nginx' ? '1.37.0-r31' : '1.0.0-1',
    vulnerabilityIds: [cve],
    reviewedAt,
    reviewedBy: 'KontentWave',
    expiresOn,
    docRef: '.github/docs/runbook.md#4-dependency-and-container-vulnerability-policy',
    rationale: 'Isolated baseline expiry schedule fixture.',
  });

  const baselinePolicy = {
    policyVersion: '1.0.0',
    docRef: '.github/docs/runbook.md#4-dependency-and-container-vulnerability-policy',
    exceptions: [
      makeEntry('postgres', 'libpam-modules', 'CVE-2025-6020', '2026-11-27', '2026-12-27'),
      makeEntry('postgres', 'libpam-modules-bin', 'CVE-2025-6020', '2026-11-27', '2026-12-27'),
      makeEntry('postgres', 'libpam-runtime', 'CVE-2025-6020', '2026-11-27', '2026-12-27'),
      makeEntry('postgres', 'libpam0g', 'CVE-2025-6020', '2026-11-27', '2026-12-27'),
      makeEntry('postgres', 'libzstd1', 'CVE-2026-124851', '2026-11-28', '2026-12-28'),
      makeEntry('postgres', 'zstd', 'CVE-2026-124851', '2026-11-28', '2026-12-28'),
      makeEntry('postgres', 'zlib1g', 'CVE-2026-85091', '2026-11-29', '2026-12-29'),
      makeEntry('nginx', 'busybox', 'CVE-2026-140044', '2026-12-03', '2027-01-02'),
      makeEntry('nginx', 'busybox-binsh', 'CVE-2026-140044', '2026-12-03', '2027-01-02'),
      makeEntry('nginx', 'ssl_client', 'CVE-2026-140044', '2026-12-03', '2027-01-02'),
      makeEntry('postgres', 'login', 'CVE-2026-150246', '2026-12-16', '2027-01-15'),
      makeEntry('nginx', 'busybox', 'CVE-2026-124747', '2026-12-18', '2027-01-17'),
    ],
  };

  const roles = ['api', 'web', 'nginx', 'postgres'];
  const expectedByDate = [
    ['2026-12-27', 0],
    ['2026-12-28', 4],
    ['2026-12-29', 6],
    ['2026-12-30', 7],
    ['2027-01-03', 10],
  ];

  for (const [nowIsoDate, expectedExpired] of expectedByDate) {
    for (const imageRole of roles) {
      const res = evaluateContainerTrivyReports({
        imageRole,
        libSecretReport: emptyReport,
        osReport: emptyReport,
        exceptionsConfig: baselinePolicy,
        nowIsoDate,
      });
      assert.equal(
        res.ok,
        expectedExpired === 0,
        `Expected ok=${expectedExpired === 0} for role=${imageRole} on ${nowIsoDate}`,
      );
      assert.equal(
        res.errors.length,
        expectedExpired,
        `Expected ${expectedExpired} expired entries for role=${imageRole} on ${nowIsoDate}`,
      );
      for (const err of res.errors) {
        assert.match(err, /expired on \d{4}-\d{2}-\d{2}/);
      }
    }
  }
});

test('current container-scan-exceptions.json has no obsolete Debian OS postgres entries and validates cleanly across all roles on 2027-01-01', async () => {
  const policy = JSON.parse(
    await fs.readFile(path.join(scriptDir, 'container-scan-exceptions.json'), 'utf8'),
  );
  const emptyReport = { SchemaVersion: 2, Results: [] };

  const debianOsPostgresEntries = policy.exceptions.filter(
    (exc) => exc.imageRole === 'postgres' && exc.target.includes('(debian 12.15)'),
  );
  assert.equal(debianOsPostgresEntries.length, 0);

  for (const imageRole of ['api', 'web', 'nginx', 'postgres']) {
    const res = evaluateContainerTrivyReports({
      imageRole,
      libSecretReport: emptyReport,
      osReport: emptyReport,
      exceptionsConfig: policy,
      nowIsoDate: '2027-01-01',
    });
    assert.equal(res.ok, true, `Expected clean policy validation for role=${imageRole} on 2027-01-01`);
  }
});
