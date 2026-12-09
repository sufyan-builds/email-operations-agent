/**
 * Stable identity hashing and sensitive-data redaction for persistence and audit logs.
 *
 * Security principles:
 *  - Never persist raw email bodies, draft replies, passwords, tokens, API keys,
 *    or authorization headers.
 *  - Strip terminal control/escape/bidi sequences before writing text fields.
 *  - Mask email addresses so audit records remain debuggable without storing
 *    unnecessary personal information.
 */
import { createHash } from 'node:crypto';
import type { Email } from '../types';
import { sanitizeTerminalText } from '../ui/format';

const DEFAULT_MAX_TEXT_LEN = 160;

/**
 * Regexes targeting common credential formats, auth headers, and secret assignments.
 * Applied defensively to error messages, subjects, and audit metadata.
 */
const SECRET_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    re: /\b(authorization\s*[:=]\s*)(bearer|basic|token)\s+[^\s,;]+/gi,
    replacement: '$1[REDACTED_AUTH]',
  },
  {
    re: /\b(bearer|basic)\s+[A-Za-z0-9\-._~+/]+=*/gi,
    replacement: '$1 [REDACTED_TOKEN]',
  },
  {
    re: /\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z\-_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|ya29\.[0-9A-Za-z\-_]+|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,})\b/g,
    replacement: '[REDACTED_KEY]',
  },
  {
    re: /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|client[_-]?secret|password|passwd|secret|private[_-]?key|cookie)\b(\s*[:=]\s*)([^\s,;'"`]+|"[^"]*"|'[^']*')/gi,
    replacement: '$1$2[REDACTED]',
  },
];

const EMAIL_IN_TEXT_RE = /\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

const SENSITIVE_KEY_RE =
  /^(body|raw|rawbody|draft|drafttext|draftresponse|password|passwd|secret|token|accesstoken|refreshtoken|apikey|clientsecret|authorization|cookie|credential|credentials|privatekey)$/i;

/**
 * Computes a deterministic SHA-256 hex digest of an email's normalized fields.
 * Used for traceability without storing raw email bodies in SQLite.
 */
export function computeContentHash(email: Email): string {
  const canonical = JSON.stringify({
    id: email.id.trim(),
    from: email.from.trim().toLowerCase(),
    subject: email.subject.trim(),
    body: email.body,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Derives a stable idempotency key for an email/event.
 *
 * When `email.id` is present (e.g. a sample ID or future Gmail message ID),
 * the key is anchored to `email:<trimmed-id>` so re-deliveries of the same
 * message ID deduplicate reliably across restarts. If `email.id` is blank,
 * falls back to the content hash.
 */
export function computeIdempotencyKey(email: Email): string {
  const trimmedId = email.id.trim();
  if (trimmedId.length > 0) {
    return `email:${trimmedId}`;
  }
  return `content:${computeContentHash(email)}`;
}

/**
 * Masks an email address or RFC 5322 `From` header while preserving the domain
 * for debugging (e.g. `"Priya Sharma" <priya.sharma@example.com>` -> `p***@example.com`).
 */
export function maskEmailAddress(rawFrom: string): string {
  const clean = sanitizeTerminalText(rawFrom).trim();
  const match = clean.match(/\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
  if (!match) {
    return '[redacted-sender]';
  }
  const [, local, domain] = match;
  const prefix = local.slice(0, 1);
  return `${prefix}***@${domain.toLowerCase()}`;
}

/**
 * Redacts secrets, masks embedded email addresses, strips control/escape chars,
 * and bounds string length before persisting text to SQLite.
 */
export function redactSensitiveText(text: string, maxLen = DEFAULT_MAX_TEXT_LEN): string {
  let out = text;
  for (const { re, replacement } of SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  out = out.replace(EMAIL_IN_TEXT_RE, (_m, local: string, domain: string) => {
    const prefix = local.slice(0, 1);
    return `${prefix}***@${domain.toLowerCase()}`;
  });
  out = sanitizeTerminalText(out).trim();
  if (out.length > maxLen) {
    return `${out.slice(0, Math.max(0, maxLen - 3))}...`;
  }
  return out;
}

/**
 * Recursively sanitizes an audit details object:
 *  - Replaces values of sensitive keys (body, draft, token, password, secret, etc.) with `[REDACTED]`.
 *  - Redacts secrets and masks email addresses inside string values.
 *  - Bounds nesting depth so malformed objects never cause recursion crashes.
 */
export function redactAuditDetails(
  details: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  if (depth > 4) return { truncated: true };
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    const normalizedKey = key.replace(/[^A-Za-z0-9]/g, '');
    if (SENSITIVE_KEY_RE.test(normalizedKey)) {
      result[key] = '[REDACTED]';
      continue;
    }
    result[key] = redactValue(value, depth + 1);
  }
  return result;
}

function redactValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveText(value, 240);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    if (depth > 4) return ['[truncated]'];
    return value.slice(0, 20).map((item) => redactValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    return redactAuditDetails(value as Record<string, unknown>, depth);
  }
  return redactSensitiveText(String(value), 120);
}
