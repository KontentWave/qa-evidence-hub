import { RequestValidationException } from '../common/http-exception.filter';

export type EvidenceUrlMode = 'full_path' | 'origin_only' | 'omit';

export const EVIDENCE_URL_MAX_LENGTH = 2048;

const EXPLICIT_HTTP_OR_HTTPS_PREFIX_REGEX = /^https?:\/\//i;
const VALID_URL_MODES = new Set<EvidenceUrlMode>(['full_path', 'origin_only', 'omit']);

function throwInvalidUrlField(field: string, rule: string): never {
  throw new RequestValidationException([
    {
      field,
      issues: [`Property "${field}" failed "${rule}" validation.`],
    },
  ]);
}

function hasForbiddenUrlCharacters(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function sanitizeEvidenceUrl(
  rawInput: string | null | undefined,
  mode: EvidenceUrlMode = 'full_path',
): string | null {
  if (!VALID_URL_MODES.has(mode)) {
    throwInvalidUrlField('urlMode', 'isEvidenceUrlMode');
  }
  if (mode === 'omit') {
    return null;
  }
  if (rawInput === undefined || rawInput === null) {
    return null;
  }
  if (typeof rawInput !== 'string') {
    throwInvalidUrlField('sourceUrl', 'isString');
  }

  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > EVIDENCE_URL_MAX_LENGTH) {
    throwInvalidUrlField('sourceUrl', 'maxLength');
  }
  if (hasForbiddenUrlCharacters(trimmed)) {
    throwInvalidUrlField('sourceUrl', 'isAbsoluteHttpUrl');
  }
  if (!EXPLICIT_HTTP_OR_HTTPS_PREFIX_REGEX.test(trimmed)) {
    throwInvalidUrlField('sourceUrl', 'isAbsoluteHttpUrl');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throwInvalidUrlField('sourceUrl', 'isAbsoluteHttpUrl');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throwInvalidUrlField('sourceUrl', 'isAbsoluteHttpUrl');
  }
  if (!parsed.hostname) {
    throwInvalidUrlField('sourceUrl', 'isAbsoluteHttpUrl');
  }

  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';

  const normalizedPath =
    mode === 'origin_only'
      ? '/'
      : parsed.pathname && parsed.pathname.startsWith('/')
        ? parsed.pathname
        : '/';

  const sanitized = `${parsed.origin}${normalizedPath}`;
  if (sanitized.length > EVIDENCE_URL_MAX_LENGTH) {
    throwInvalidUrlField('sourceUrl', 'maxLength');
  }
  return sanitized;
}

export function verifyConfirmedEvidenceUrl(params: {
  readonly sourceUrl?: string | null;
  readonly urlMode?: EvidenceUrlMode | string | null;
  readonly confirmedSanitizedUrl?: string | null;
}): string | null {
  const rawMode =
    params.urlMode === undefined || params.urlMode === null || params.urlMode === ''
      ? 'full_path'
      : params.urlMode;
  if (rawMode !== 'full_path' && rawMode !== 'origin_only' && rawMode !== 'omit') {
    throwInvalidUrlField('urlMode', 'isEvidenceUrlMode');
  }

  const recomputed = sanitizeEvidenceUrl(params.sourceUrl, rawMode);
  if (recomputed === null) {
    if (
      params.confirmedSanitizedUrl !== undefined &&
      params.confirmedSanitizedUrl !== null &&
      params.confirmedSanitizedUrl.trim() !== ''
    ) {
      throwInvalidUrlField('confirmedSanitizedUrl', 'matchesSanitizedPreview');
    }
    return null;
  }

  const confirmed =
    typeof params.confirmedSanitizedUrl === 'string' ? params.confirmedSanitizedUrl.trim() : '';
  if (confirmed !== recomputed) {
    throwInvalidUrlField('confirmedSanitizedUrl', 'matchesSanitizedPreview');
  }

  return recomputed;
}
