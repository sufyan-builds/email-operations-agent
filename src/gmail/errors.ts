/**
 * Typed error model for Gmail provider and synchronization failures.
 *
 * Clearly distinguishes retryable transient faults (rate limits, temporary
 * unavailability, network timeouts) from permanent errors (auth failures,
 * permission errors, invalid responses, pagination loops, missing messages).
 * All error messages are redacted before exposure so secrets/tokens never leak.
 */
import { redactSensitiveText } from '../persistence/redact';

export type GmailProviderErrorCode =
  | 'AUTH_ERROR'
  | 'PERMISSION_DENIED'
  | 'RATE_LIMITED'
  | 'SERVICE_UNAVAILABLE'
  | 'TIMEOUT'
  | 'INVALID_RESPONSE'
  | 'MESSAGE_NOT_FOUND'
  | 'PAGINATION_ERROR'
  | 'UNCONFIGURED';

const RETRYABLE_CODES: ReadonlySet<GmailProviderErrorCode> = new Set([
  'RATE_LIMITED',
  'SERVICE_UNAVAILABLE',
  'TIMEOUT',
]);

export interface GmailProviderErrorOptions {
  code: GmailProviderErrorCode;
  message: string;
  providerName: string;
  statusCode?: number;
  retryAfterMs?: number;
  retryable?: boolean;
  cause?: unknown;
}

export class GmailProviderError extends Error {
  readonly code: GmailProviderErrorCode;
  readonly providerName: string;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;

  constructor(opts: GmailProviderErrorOptions) {
    const safeMessage = redactSensitiveText(opts.message, 260);
    super(safeMessage);
    this.name = 'GmailProviderError';
    this.code = opts.code;
    this.providerName = redactSensitiveText(opts.providerName, 80);
    this.retryable = opts.retryable ?? RETRYABLE_CODES.has(opts.code);
    this.statusCode = opts.statusCode;
    this.retryAfterMs =
      typeof opts.retryAfterMs === 'number' && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs >= 0
        ? Math.floor(opts.retryAfterMs)
        : undefined;
    if (opts.cause !== undefined) {
      this.cause = opts.cause;
    }
  }
}

export function isGmailProviderError(err: unknown): err is GmailProviderError {
  return err instanceof GmailProviderError;
}

/**
 * Normalizes any thrown value from a provider call into a safe `GmailProviderError`
 * without leaking credentials or stack-embedded secrets.
 */
export function normalizeProviderError(
  err: unknown,
  providerName: string,
  timedOut = false,
): GmailProviderError {
  if (err instanceof GmailProviderError) {
    return err;
  }
  if (timedOut) {
    return new GmailProviderError({
      code: 'TIMEOUT',
      providerName,
      message: err instanceof Error ? err.message : 'Gmail provider request timed out.',
      cause: err,
    });
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new GmailProviderError({
    code: 'SERVICE_UNAVAILABLE',
    providerName,
    message: msg || 'Unknown Gmail provider error.',
    cause: err,
  });
}
