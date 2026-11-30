import { describe, expect, it } from 'vitest';
import { RequestValidationException } from '../common/http-exception.filter';
import { sanitizeEvidenceUrl, verifyConfirmedEvidenceUrl } from './url-sanitizer';

describe('url-sanitizer (P1-05 AC02)', () => {
  it('strips username, password, query string, and fragment while retaining scheme, host, optional port, and path', () => {
    expect(
      sanitizeEvidenceUrl(
        'https://user:secret@example.test/checkout?token=secret&customer=123#session',
        'full_path',
      ),
    ).toBe('https://example.test/checkout');

    expect(
      sanitizeEvidenceUrl('http://qa:pw123@example.test:8080/cart/review?step=2#pay', 'full_path'),
    ).toBe('http://example.test:8080/cart/review');

    // Default ports normalize away while @ inside path segment is retained safely.
    expect(
      sanitizeEvidenceUrl('https://admin:topsecret@example.test:443/users/@alice?x=1#y', 'full_path'),
    ).toBe('https://example.test/users/@alice');
  });

  it('normalizes empty path to "/" and replaces sensitive paths with "/" in origin_only mode', () => {
    expect(sanitizeEvidenceUrl('https://example.test', 'full_path')).toBe('https://example.test/');
    expect(sanitizeEvidenceUrl('http://127.0.0.1:3000', 'full_path')).toBe(
      'http://127.0.0.1:3000/',
    );
    expect(sanitizeEvidenceUrl('https://[::1]:8443/checkout?secret=1', 'full_path')).toBe(
      'https://[::1]:8443/checkout',
    );

    expect(
      sanitizeEvidenceUrl('https://example.test/customers/private-person?id=99#bio', 'origin_only'),
    ).toBe('https://example.test/');
    expect(
      sanitizeEvidenceUrl('https://user:pass@example.test:8443/secret/path', 'origin_only'),
    ).toBe('https://example.test:8443/');
  });

  it('returns null when omitted or blank', () => {
    expect(sanitizeEvidenceUrl(undefined, 'full_path')).toBeNull();
    expect(sanitizeEvidenceUrl(null, 'full_path')).toBeNull();
    expect(sanitizeEvidenceUrl('   ', 'full_path')).toBeNull();
    expect(
      sanitizeEvidenceUrl('https://user:secret@example.test/customers/private', 'omit'),
    ).toBeNull();
  });

  it('rejects non-HTTP(S) schemes, relative URLs, protocol-relative URLs, schemeless HTTP, whitespace, control chars, and >2048 length without echoing raw input', () => {
    const forbiddenInputs = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(document.cookie)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.test/file.png',
      'mailto:secret@example.test',
      '/checkout/step-1',
      'checkout/step-1',
      '//example.test/checkout',
      'http:example.test/checkout',
      'https:alert(1)',
      'https://example.test/path with spaces',
      'https://example.test/path\u0000null',
      `https://example.test/${'a'.repeat(2040)}`,
    ];

    for (const badInput of forbiddenInputs) {
      let caught: unknown;
      try {
        sanitizeEvidenceUrl(badInput, 'full_path');
      } catch (error) {
        caught = error;
      }
      expect(caught, `Expected "${badInput.slice(0, 40)}" to be rejected`).toBeInstanceOf(
        RequestValidationException,
      );
      const serialized = JSON.stringify(caught);
      expect(serialized).not.toContain('alert(1)');
      expect(serialized).not.toContain('document.cookie');
      expect(serialized).not.toContain('/etc/passwd');
    }
  });

  it('recomputes sanitized URL on the server and requires exact confirmation match without leaking raw URLs on mismatch', () => {
    expect(
      verifyConfirmedEvidenceUrl({
        sourceUrl: 'https://user:secret-token@example.test/checkout?apiKey=ultra-secret#frag',
        urlMode: 'full_path',
        confirmedSanitizedUrl: 'https://example.test/checkout',
      }),
    ).toBe('https://example.test/checkout');

    expect(
      verifyConfirmedEvidenceUrl({
        sourceUrl: 'https://example.test/customers/private-person',
        urlMode: 'origin_only',
        confirmedSanitizedUrl: 'https://example.test/',
      }),
    ).toBe('https://example.test/');

    expect(
      verifyConfirmedEvidenceUrl({
        sourceUrl: 'https://example.test/customers/private-person',
        urlMode: 'omit',
        confirmedSanitizedUrl: null,
      }),
    ).toBeNull();

    // Missing or mismatched confirmation must fail without echoing secret-token or private-person.
    let mismatchErr: unknown;
    try {
      verifyConfirmedEvidenceUrl({
        sourceUrl: 'https://user:secret-token@example.test/customers/private-person?k=v',
        urlMode: 'full_path',
        confirmedSanitizedUrl: 'https://example.test/',
      });
    } catch (error) {
      mismatchErr = error;
    }
    expect(mismatchErr).toBeInstanceOf(RequestValidationException);
    const mismatchJson = JSON.stringify(mismatchErr);
    expect(mismatchJson).not.toContain('secret-token');
    expect(mismatchJson).not.toContain('private-person');
  });
});
