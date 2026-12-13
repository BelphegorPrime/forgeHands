const EXACT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const EXACT_SHA256 = /^[0-9a-f]{64}$/;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BOUNDED_TOKEN = /^[a-z][a-z0-9_-]*$/;

/** An exact 40 or 64 hex character commit id; used where only provenance may be accepted. */
export function isExactSha(value: unknown): value is string {
  return typeof value === 'string' && EXACT_SHA.test(value);
}

/** An exact SHA-256 digest, the only digest shape an audit reference may carry. */
export function isExactDigest(value: unknown): value is string {
  return typeof value === 'string' && EXACT_SHA256.test(value);
}

/** A canonical lower-case UUID (version 1-8, RFC 4122 variant). */
export function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_UUID.test(value);
}

/** A short lower-case token for closed policy-independent scopes; never free text or a URL. */
export function isBoundedToken(value: unknown, maxLength = 64): value is string {
  return typeof value === 'string' && value.length <= maxLength && BOUNDED_TOKEN.test(value);
}

// Text that a comment quotes from a run (a revert's pull request body, a log): the configured secret values, `password=...`-style pairs and
// long tokens are replaced. A commit id (40 or 64 hex digits) is not a token and stays.
export function redact(text: string, secrets: string[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 8) out = out.split(secret).join('[redacted]');
  return out
    .replace(
      /\b(password|passwd|pwd|secret|token|api[_-]?key|authorization)(\s*[:=]\s*|\s+bearer\s+)\S+/gi,
      '$1$2[redacted]',
    )
    .replace(/[A-Za-z0-9_\-]{32,}/g, (token) => (/^[0-9a-f]{40,64}$/i.test(token) ? token : '[redacted]'));
}
