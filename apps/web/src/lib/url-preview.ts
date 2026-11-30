export type ClientUrlContextMode = 'full_path' | 'origin_only' | 'omit';

export type UrlPreviewResult =
  | { readonly kind: 'omitted' }
  | { readonly kind: 'valid'; readonly sanitizedUrl: string }
  | { readonly kind: 'invalid'; readonly reason: string };

const MAX_URL_LENGTH = 2048;
const EXPLICIT_HTTP_PREFIX_REGEX = /^https?:\/\//i;

function hasForbiddenCharacters(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function computeSanitizedUrlPreview(
  rawInput: string,
  mode: ClientUrlContextMode,
): UrlPreviewResult {
  if (mode === 'omit') {
    return { kind: 'omitted' };
  }

  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return { kind: 'omitted' };
  }

  if (trimmed.length > MAX_URL_LENGTH) {
    return {
      kind: 'invalid',
      reason: 'Tested page URL must be 2,048 characters or fewer.',
    };
  }

  if (hasForbiddenCharacters(trimmed) || !EXPLICIT_HTTP_PREFIX_REGEX.test(trimmed)) {
    return {
      kind: 'invalid',
      reason: 'Enter an absolute http:// or https:// URL without spaces.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      kind: 'invalid',
      reason: 'Enter a valid absolute http:// or https:// URL.',
    };
  }

  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return {
      kind: 'invalid',
      reason: 'Enter a valid absolute http:// or https:// URL.',
    };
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

  const sanitizedUrl = `${parsed.origin}${normalizedPath}`;
  if (sanitizedUrl.length > MAX_URL_LENGTH) {
    return {
      kind: 'invalid',
      reason: 'Sanitized URL exceeds the 2,048-character limit.',
    };
  }

  return { kind: 'valid', sanitizedUrl };
}
