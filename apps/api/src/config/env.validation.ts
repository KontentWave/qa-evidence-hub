import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';

export type NodeEnv = 'development' | 'test' | 'production';
export type EvidenceStorageProviderKind = 'r2' | 'fake';

export interface R2EnvConfig {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export interface DisabledTrustProxyConfig {
  readonly mode: 'disabled';
}

export interface AllowlistTrustProxyConfig {
  readonly mode: 'allowlist';
  readonly cidrs: readonly string[];
  readonly hostnames: readonly string[];
}

export type TrustProxySetting = DisabledTrustProxyConfig | AllowlistTrustProxyConfig;

export interface ApiEnv {
  readonly nodeEnv: NodeEnv;
  readonly apiPort: number;
  readonly appOrigin: string;
  readonly appVersion: string | null;
  readonly databaseUrl: string;
  readonly databasePoolMax: number;
  readonly postgresMaxConnections: number;
  readonly databaseStatementTimeoutMs: number;
  readonly trustProxy: TrustProxySetting;
  readonly sessionTtlSeconds: number;
  readonly loginMaxAttempts: number;
  readonly loginWindowSeconds: number;
  readonly loginBlockSeconds: number;
  readonly loginThrottleMaxKeys: number;
  readonly passwordScryptLn: number;
  readonly evidenceStorageProvider: EvidenceStorageProviderKind;
  readonly r2Config: R2EnvConfig | null;
  readonly evidenceFakeStorageDir: string;
  readonly evidenceTempDir: string;
  readonly evidenceTempMaxBytes: number;
  readonly evidenceMaxBytes: number;
  readonly evidenceMaxPixels: number;
  readonly evidenceQuotaBytes: number;
  readonly evidenceMaxActiveUploadsPerOwner: number;
  readonly evidenceLeaseDurationMs: number;
  readonly evidenceLeaseHeartbeatMs: number;
  readonly evidenceDecoderConcurrency: number;
  readonly evidenceUncertainWriteSettleMs: number;
  readonly evidenceDiscardAwaitInflightMs: number;
}

export const API_ENV = Symbol('API_ENV');

export class EnvValidationError extends Error {
  public readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid API environment configuration: ${issues.join('; ')}`);
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

const FORBIDDEN_BROAD_PROXY_TOKENS = new Set([
  'true',
  '*',
  '0.0.0.0/0',
  '::/0',
  '0/0',
  'uniquelocal',
  'linklocal',
]);

const HOSTNAME_LABEL_REGEX =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const APP_VERSION_REGEX = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

function parseOptionalAppVersion(raw: string | undefined, issues: string[]): string | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return null;
  }
  if (!APP_VERSION_REGEX.test(trimmed)) {
    issues.push(
      'APP_VERSION must be 1..128 characters starting with an alphanumeric character and containing only [A-Za-z0-9._+-]',
    );
    return null;
  }
  return trimmed;
}

function parseBoundedInt(
  raw: string | undefined,
  defaultValue: number,
  name: string,
  min: number,
  max: number,
  issues: string[],
): number {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    issues.push(`${name} must be an integer between ${min} and ${max}`);
    return defaultValue;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    issues.push(`${name} must be between ${min} and ${max}`);
    return defaultValue;
  }
  return parsed;
}

function normalizeExplicitIpOrCidr(token: string): string | null {
  if (FORBIDDEN_BROAD_PROXY_TOKENS.has(token.toLowerCase())) {
    return null;
  }
  const slashIndex = token.indexOf('/');
  if (slashIndex === -1) {
    const version = isIP(token);
    if (version === 4) {
      return `${token}/32`;
    }
    if (version === 6) {
      return `${token}/128`;
    }
    return null;
  }

  const address = token.slice(0, slashIndex);
  const prefixRaw = token.slice(slashIndex + 1);
  const ipVersion = isIP(address);
  if (ipVersion === 0 || !/^\d+$/.test(prefixRaw)) {
    return null;
  }
  const prefix = Number.parseInt(prefixRaw, 10);
  if (ipVersion === 4 && prefix >= 8 && prefix <= 32) {
    return `${address}/${prefix}`;
  }
  if (ipVersion === 6 && prefix >= 16 && prefix <= 128) {
    return `${address}/${prefix}`;
  }
  return null;
}

function isExplicitProxyHostname(tokenLower: string): boolean {
  if (FORBIDDEN_BROAD_PROXY_TOKENS.has(tokenLower) || tokenLower === 'false') {
    return false;
  }
  if (/^\d+$/.test(tokenLower) || tokenLower.includes('/')) {
    return false;
  }
  if (tokenLower.length > 253) {
    return false;
  }
  return HOSTNAME_LABEL_REGEX.test(tokenLower);
}

function parseTrustProxy(raw: string | undefined, issues: string[]): TrustProxySetting {
  if (raw === undefined || raw.trim() === '') {
    return { mode: 'disabled' };
  }
  const normalized = raw.trim();
  const lower = normalized.toLowerCase();

  if (lower === 'false' || lower === '0') {
    return { mode: 'disabled' };
  }

  if (FORBIDDEN_BROAD_PROXY_TOKENS.has(lower) || /^\d+$/.test(lower)) {
    issues.push(
      'TRUST_PROXY must restrict forwarded headers to the configured Nginx ingress ("false", "loopback", explicit IP/CIDR, or explicit proxy service hostname; wildcard, hop-count, and broad private ranges are forbidden)',
    );
    return { mode: 'disabled' };
  }

  const tokens = normalized
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (tokens.length === 0) {
    return { mode: 'disabled' };
  }

  const cidrs: string[] = [];
  const hostnames: string[] = [];

  for (const token of tokens) {
    const tokenLower = token.toLowerCase();
    if (tokenLower === 'loopback') {
      cidrs.push('127.0.0.0/8', '::1/128');
      continue;
    }

    const explicitCidr = normalizeExplicitIpOrCidr(token);
    if (explicitCidr) {
      cidrs.push(explicitCidr);
      continue;
    }

    if (isExplicitProxyHostname(tokenLower)) {
      hostnames.push(tokenLower);
      continue;
    }

    issues.push(
      'TRUST_PROXY contains an invalid or overly broad proxy entry; specify "false", "loopback", explicit IP/CIDR, or explicit Nginx ingress hostname',
    );
    return { mode: 'disabled' };
  }

  return {
    mode: 'allowlist',
    cidrs: [...new Set(cidrs)],
    hostnames: [...new Set(hostnames)],
  };
}

function validateAppOrigin(
  raw: string | undefined,
  nodeEnv: NodeEnv,
  issues: string[],
): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    if (nodeEnv === 'production') {
      issues.push('APP_ORIGIN is required in production');
      return '';
    }
    return 'http://127.0.0.1:8080';
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    issues.push('APP_ORIGIN must be a valid exact HTTP or HTTPS origin');
    return '';
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    issues.push('APP_ORIGIN must use http:// or https:// scheme');
    return '';
  }

  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== '/' && parsed.pathname !== '') ||
    trimmed.endsWith('/')
  ) {
    issues.push(
      'APP_ORIGIN must be an exact bare origin (scheme://host[:port]) with no path, trailing slash, credentials, query, or hash',
    );
    return '';
  }

  if (
    nodeEnv === 'production' &&
    parsed.protocol === 'http:' &&
    !LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())
  ) {
    issues.push('APP_ORIGIN must use https:// in production for non-loopback hosts');
    return '';
  }

  return parsed.origin;
}

function validateDatabaseUrl(raw: string | undefined, issues: string[]): string {
  if (!raw || raw.trim() === '') {
    issues.push('DATABASE_URL is required');
    return '';
  }

  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    issues.push('DATABASE_URL must be a valid PostgreSQL connection URI');
    return '';
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    issues.push('DATABASE_URL must use postgresql:// or postgres:// scheme');
    return '';
  }

  const dbName = parsed.pathname.replace(/^\/+/, '');
  if (!parsed.hostname || !dbName) {
    issues.push('DATABASE_URL must include both a hostname and database name');
    return '';
  }

  if (parsed.port !== '') {
    const port = Number.parseInt(parsed.port, 10);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      issues.push('DATABASE_URL port must be between 1 and 65535');
      return '';
    }
  }

  return trimmed;
}

function parsePasswordScryptLn(raw: string | undefined, issues: string[]): number {
  if (raw === undefined || raw.trim() === '') {
    return 16;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    issues.push(
      'AUTH_PASSWORD_SCRYPT_LN must be an integer between 14 and 16 (within the 128 MiB per-hash scrypt memory limit)',
    );
    return 16;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 14 || parsed > 16) {
    issues.push(
      'AUTH_PASSWORD_SCRYPT_LN must be between 14 and 16 (within the 128 MiB per-hash scrypt memory limit)',
    );
    return 16;
  }
  return parsed;
}

const BUCKET_NAME_REGEX = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasControlOrWhitespace(value: string): boolean {
  return hasAsciiControlChar(value) || /\s/.test(value);
}

function isLoopbackAppOrigin(appOrigin: string): boolean {
  if (!appOrigin) {
    return false;
  }
  try {
    const parsed = new URL(appOrigin);
    return LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function parseDirectoryPath(
  raw: string | undefined,
  defaultDir: string,
  envName: string,
  issues: string[],
): string {
  const candidate = raw?.trim() || defaultDir;
  if (candidate.includes('\u0000')) {
    issues.push(`${envName} must not contain null bytes`);
    return defaultDir;
  }
  return path.resolve(candidate);
}

function validateEvidenceStorageConfig(
  rawEnv: Record<string, string | undefined>,
  nodeEnv: NodeEnv,
  appOrigin: string,
  issues: string[],
): { provider: EvidenceStorageProviderKind; r2Config: R2EnvConfig | null } {
  const rawProvider = rawEnv.EVIDENCE_STORAGE_PROVIDER?.trim().toLowerCase();
  let provider: EvidenceStorageProviderKind;

  if (!rawProvider) {
    provider = nodeEnv === 'production' ? 'r2' : 'fake';
  } else if (rawProvider === 'r2' || rawProvider === 'fake') {
    provider = rawProvider;
  } else {
    issues.push('EVIDENCE_STORAGE_PROVIDER must be either "r2" or "fake"');
    return { provider: 'r2', r2Config: null };
  }

  if (provider === 'fake') {
    if (nodeEnv === 'production' && appOrigin && !isLoopbackAppOrigin(appOrigin)) {
      issues.push(
        'EVIDENCE_STORAGE_PROVIDER="fake" is forbidden for non-loopback production origins; configure private R2 storage',
      );
    }
    return { provider: 'fake', r2Config: null };
  }

  const endpointRaw = rawEnv.R2_ENDPOINT?.trim() ?? '';
  let normalizedEndpoint = '';
  if (!endpointRaw) {
    issues.push('R2_ENDPOINT is required when EVIDENCE_STORAGE_PROVIDER is "r2"');
  } else {
    try {
      const parsed = new URL(endpointRaw);
      const isAllowedHttpTest =
        nodeEnv === 'test' &&
        parsed.protocol === 'http:' &&
        LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
      if (parsed.protocol !== 'https:' && !isAllowedHttpTest) {
        issues.push('R2_ENDPOINT must use https://');
      } else if (
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash ||
        (parsed.pathname !== '/' && parsed.pathname !== '') ||
        endpointRaw.endsWith('/')
      ) {
        issues.push(
          'R2_ENDPOINT must be a bare origin without credentials, path, trailing slash, query, or hash',
        );
      } else {
        normalizedEndpoint = parsed.origin;
      }
    } catch {
      issues.push('R2_ENDPOINT must be a valid HTTPS origin URL');
    }
  }

  const bucket = rawEnv.R2_BUCKET?.trim() ?? '';
  if (!bucket || !BUCKET_NAME_REGEX.test(bucket)) {
    issues.push('R2_BUCKET must be a valid 3..63 character lowercase bucket identifier');
  }

  const region = rawEnv.R2_REGION?.trim() || 'auto';
  if (region.length > 64 || hasControlOrWhitespace(region)) {
    issues.push('R2_REGION must be 1..64 printable non-whitespace characters');
  }

  const accessKeyId = rawEnv.R2_ACCESS_KEY_ID?.trim() ?? '';
  if (!accessKeyId || hasControlOrWhitespace(accessKeyId)) {
    issues.push('R2_ACCESS_KEY_ID is required when EVIDENCE_STORAGE_PROVIDER is "r2"');
  }

  const secretAccessKey = rawEnv.R2_SECRET_ACCESS_KEY?.trim() ?? '';
  if (!secretAccessKey || hasAsciiControlChar(secretAccessKey)) {
    issues.push('R2_SECRET_ACCESS_KEY is required when EVIDENCE_STORAGE_PROVIDER is "r2"');
  }

  return {
    provider: 'r2',
    r2Config: {
      endpoint: normalizedEndpoint,
      region,
      bucket,
      accessKeyId,
      secretAccessKey,
    },
  };
}

export function validateApiEnv(rawEnv: Record<string, string | undefined>): ApiEnv {
  const issues: string[] = [];

  const rawNodeEnv = rawEnv.NODE_ENV?.trim() || 'development';
  if (rawNodeEnv !== 'development' && rawNodeEnv !== 'test' && rawNodeEnv !== 'production') {
    issues.push('NODE_ENV must be one of development, test, or production');
  }
  const nodeEnv: NodeEnv =
    rawNodeEnv === 'production' || rawNodeEnv === 'test' ? rawNodeEnv : 'development';

  const apiPort = parseBoundedInt(rawEnv.API_PORT, 3001, 'API_PORT', 1, 65535, issues);
  const appOrigin = validateAppOrigin(rawEnv.APP_ORIGIN, nodeEnv, issues);
  const appVersion = parseOptionalAppVersion(rawEnv.APP_VERSION, issues);
  const databaseUrl = validateDatabaseUrl(rawEnv.DATABASE_URL, issues);
  const postgresMaxConnections = parseBoundedInt(
    rawEnv.POSTGRES_MAX_CONNECTIONS,
    30,
    'POSTGRES_MAX_CONNECTIONS',
    5,
    500,
    issues,
  );
  const databasePoolMax = parseBoundedInt(
    rawEnv.DATABASE_POOL_MAX,
    10,
    'DATABASE_POOL_MAX',
    1,
    100,
    issues,
  );

  if (databasePoolMax >= postgresMaxConnections) {
    issues.push(
      `DATABASE_POOL_MAX (${databasePoolMax}) must be strictly below POSTGRES_MAX_CONNECTIONS (${postgresMaxConnections})`,
    );
  }

  const databaseStatementTimeoutMs = parseBoundedInt(
    rawEnv.DATABASE_STATEMENT_TIMEOUT_MS,
    5000,
    'DATABASE_STATEMENT_TIMEOUT_MS',
    500,
    30_000,
    issues,
  );

  const trustProxy = parseTrustProxy(rawEnv.TRUST_PROXY, issues);

  const sessionTtlSeconds = parseBoundedInt(
    rawEnv.AUTH_SESSION_TTL_SECONDS,
    43_200,
    'AUTH_SESSION_TTL_SECONDS',
    60,
    604_800,
    issues,
  );
  const loginMaxAttempts = parseBoundedInt(
    rawEnv.AUTH_LOGIN_MAX_ATTEMPTS,
    5,
    'AUTH_LOGIN_MAX_ATTEMPTS',
    1,
    50,
    issues,
  );
  const loginWindowSeconds = parseBoundedInt(
    rawEnv.AUTH_LOGIN_WINDOW_SECONDS,
    900,
    'AUTH_LOGIN_WINDOW_SECONDS',
    1,
    86_400,
    issues,
  );
  const loginBlockSeconds = parseBoundedInt(
    rawEnv.AUTH_LOGIN_BLOCK_SECONDS,
    900,
    'AUTH_LOGIN_BLOCK_SECONDS',
    1,
    86_400,
    issues,
  );
  const loginThrottleMaxKeys = parseBoundedInt(
    rawEnv.AUTH_THROTTLE_MAX_KEYS,
    4096,
    'AUTH_THROTTLE_MAX_KEYS',
    16,
    65_536,
    issues,
  );
  const passwordScryptLn = parsePasswordScryptLn(rawEnv.AUTH_PASSWORD_SCRYPT_LN, issues);

  const storageConfig = validateEvidenceStorageConfig(rawEnv, nodeEnv, appOrigin, issues);
  const evidenceFakeStorageDir = parseDirectoryPath(
    rawEnv.EVIDENCE_FAKE_STORAGE_DIR,
    path.join(os.tmpdir(), 'qaeh-fake-storage'),
    'EVIDENCE_FAKE_STORAGE_DIR',
    issues,
  );
  const evidenceTempDir = parseDirectoryPath(
    rawEnv.EVIDENCE_TEMP_DIR,
    path.join(os.tmpdir(), 'qaeh-evidence-tmp'),
    'EVIDENCE_TEMP_DIR',
    issues,
  );
  const evidenceMaxBytes = parseBoundedInt(
    rawEnv.EVIDENCE_MAX_BYTES,
    10_485_760,
    'EVIDENCE_MAX_BYTES',
    1024,
    10_485_760,
    issues,
  );
  const evidenceTempMaxBytes = parseBoundedInt(
    rawEnv.EVIDENCE_TEMP_MAX_BYTES,
    67_108_864,
    'EVIDENCE_TEMP_MAX_BYTES',
    10_485_760,
    1_073_741_824,
    issues,
  );
  const evidenceMaxPixels = parseBoundedInt(
    rawEnv.EVIDENCE_MAX_PIXELS,
    25_000_000,
    'EVIDENCE_MAX_PIXELS',
    1,
    25_000_000,
    issues,
  );
  const evidenceQuotaBytes = parseBoundedInt(
    rawEnv.EVIDENCE_QUOTA_BYTES,
    1_073_741_824,
    'EVIDENCE_QUOTA_BYTES',
    1024,
    109_951_162_777_600,
    issues,
  );
  const evidenceMaxActiveUploadsPerOwner = parseBoundedInt(
    rawEnv.EVIDENCE_MAX_ACTIVE_UPLOADS_PER_OWNER,
    1,
    'EVIDENCE_MAX_ACTIVE_UPLOADS_PER_OWNER',
    1,
    10,
    issues,
  );
  const evidenceLeaseDurationMs = parseBoundedInt(
    rawEnv.EVIDENCE_LEASE_DURATION_MS,
    60_000,
    'EVIDENCE_LEASE_DURATION_MS',
    200,
    600_000,
    issues,
  );
  const evidenceLeaseHeartbeatMs = parseBoundedInt(
    rawEnv.EVIDENCE_LEASE_HEARTBEAT_MS,
    15_000,
    'EVIDENCE_LEASE_HEARTBEAT_MS',
    50,
    120_000,
    issues,
  );
  if (evidenceLeaseHeartbeatMs >= evidenceLeaseDurationMs) {
    issues.push(
      `EVIDENCE_LEASE_HEARTBEAT_MS (${evidenceLeaseHeartbeatMs}) must be strictly below EVIDENCE_LEASE_DURATION_MS (${evidenceLeaseDurationMs})`,
    );
  }
  const evidenceDecoderConcurrency = parseBoundedInt(
    rawEnv.EVIDENCE_DECODER_CONCURRENCY,
    2,
    'EVIDENCE_DECODER_CONCURRENCY',
    1,
    8,
    issues,
  );
  const evidenceUncertainWriteSettleMs = parseBoundedInt(
    rawEnv.EVIDENCE_UNCERTAIN_WRITE_SETTLE_MS,
    120_000,
    'EVIDENCE_UNCERTAIN_WRITE_SETTLE_MS',
    50,
    3_600_000,
    issues,
  );
  const evidenceDiscardAwaitInflightMs = parseBoundedInt(
    rawEnv.EVIDENCE_DISCARD_AWAIT_INFLIGHT_MS,
    250,
    'EVIDENCE_DISCARD_AWAIT_INFLIGHT_MS',
    0,
    10_000,
    issues,
  );

  if (issues.length > 0) {
    throw new EnvValidationError(issues);
  }

  return {
    nodeEnv,
    apiPort,
    appOrigin,
    appVersion,
    databaseUrl,
    databasePoolMax,
    postgresMaxConnections,
    databaseStatementTimeoutMs,
    trustProxy,
    sessionTtlSeconds,
    loginMaxAttempts,
    loginWindowSeconds,
    loginBlockSeconds,
    loginThrottleMaxKeys,
    passwordScryptLn,
    evidenceStorageProvider: storageConfig.provider,
    r2Config: storageConfig.r2Config,
    evidenceFakeStorageDir,
    evidenceTempDir,
    evidenceTempMaxBytes,
    evidenceMaxBytes,
    evidenceMaxPixels,
    evidenceQuotaBytes,
    evidenceMaxActiveUploadsPerOwner,
    evidenceLeaseDurationMs,
    evidenceLeaseHeartbeatMs,
    evidenceDecoderConcurrency,
    evidenceUncertainWriteSettleMs,
    evidenceDiscardAwaitInflightMs,
  };
}
