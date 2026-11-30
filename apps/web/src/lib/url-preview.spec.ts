import { describe, expect, it } from 'vitest';
import { computeSanitizedUrlPreview } from './url-preview';

describe('computeSanitizedUrlPreview (web)', () => {
  it('previews scheme, host, optional port, and normalized path while stripping credentials, query, and fragment', () => {
    expect(
      computeSanitizedUrlPreview(
        'https://user:secret@example.test/checkout?token=secret#frag',
        'full_path',
      ),
    ).toEqual({
      kind: 'valid',
      sanitizedUrl: 'https://example.test/checkout',
    });

    expect(computeSanitizedUrlPreview('https://example.test:8443', 'full_path')).toEqual({
      kind: 'valid',
      sanitizedUrl: 'https://example.test:8443/',
    });

    expect(
      computeSanitizedUrlPreview('https://example.test/customers/private-person', 'origin_only'),
    ).toEqual({
      kind: 'valid',
      sanitizedUrl: 'https://example.test/',
    });

    expect(
      computeSanitizedUrlPreview('https://example.test/customers/private-person', 'omit'),
    ).toEqual({ kind: 'omitted' });
    expect(computeSanitizedUrlPreview('   ', 'full_path')).toEqual({ kind: 'omitted' });
  });

  it('rejects non-HTTP(S) schemes and relative URLs without echoing the raw URL', () => {
    for (const invalid of ['javascript:alert(1)', 'file:///etc/passwd', '/relative/path', 'http:bad']) {
      const res = computeSanitizedUrlPreview(invalid, 'full_path');
      expect(res.kind).toBe('invalid');
      if (res.kind === 'invalid') {
        expect(res.reason).not.toContain(invalid);
      }
    }
  });
});
