/**
 * Future Gmail OAuth2 authentication architecture (UNCONFIGURED / OFFLINE IN PHASE 4).
 *
 * IMPORTANT:
 *  - Phase 4 does NOT perform real OAuth authentication, open browser consent flows,
 *    or contact Google OAuth endpoints.
 *  - These interfaces establish the least-privilege, read-only authentication boundary
 *    intended for final live integration once all development phases are complete.
 *  - Never hardcode credentials, commit token files, or persist access/refresh tokens
 *    in SQLite audit history.
 */
import { z } from 'zod';
import { GmailProviderError } from './errors';

/** Least-privilege Gmail read-only scope planned for initial live integration. */
export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly' as const;
export const GMAIL_METADATA_SCOPE = 'https://www.googleapis.com/auth/gmail.metadata' as const;

/**
 * Allowed OAuth scopes for the read-only integration phase.
 * Write/send/modify/delete scopes (`gmail.send`, `gmail.compose`, `gmail.modify`,
 * `https://mail.google.com/`) are explicitly excluded at the type and schema layers.
 */
export const ALLOWED_READONLY_GMAIL_SCOPES = [
  GMAIL_READONLY_SCOPE,
  GMAIL_METADATA_SCOPE,
] as const;
export type GmailOAuthScope = (typeof ALLOWED_READONLY_GMAIL_SCOPES)[number];

export type GmailAuthState =
  | 'unconfigured'
  | 'unauthenticated'
  | 'authenticated'
  | 'expired'
  | 'revoked'
  | 'error';

export interface GmailOAuthConfig {
  /** OAuth client ID loaded from environment / local gitignored credentials file in live phase. */
  clientId: string;
  /** Local loopback redirect URI (e.g. `http://127.0.0.1:<port>/oauth2callback`). */
  redirectUri: string;
  /** Strictly read-only Gmail scopes. */
  scopes: GmailOAuthScope[];
  /** Optional local gitignored path for encrypted/protected token storage (never committed). */
  tokenStoragePath?: string;
}

/**
 * Runtime token shape for future live OAuth adapters.
 * Security rule: NEVER log, print, or write this object into SQLite `audit_events`.
 */
export interface GmailOAuthTokenSet {
  accessToken: string;
  refreshToken?: string;
  tokenType: 'Bearer';
  scope: string;
  expiresAtIso: string;
}

export interface GmailAuthStatus {
  state: GmailAuthState;
  configured: boolean;
  readOnlyOnly: boolean;
  scopes: readonly string[];
  message: string;
}

export interface GmailAuthorizationInit {
  authorizationUrl: string;
  state: string;
  scopes: readonly GmailOAuthScope[];
}

export interface GmailOAuthCallbackInput {
  code: string;
  state: string;
  expectedState: string;
}

/** Abstraction for future local secure token storage (never SQLite audit tables). */
export interface GmailTokenStore {
  load(): Promise<GmailOAuthTokenSet | null>;
  save(tokens: GmailOAuthTokenSet): Promise<void>;
  clear(): Promise<void>;
}

/** Provider-independent OAuth lifecycle contract for future live Gmail integration. */
export interface GmailOAuthAuthorizer {
  readonly mode: 'unconfigured' | 'live';
  getAuthStatus(): Promise<GmailAuthStatus>;
  initiateAuthorization(): Promise<GmailAuthorizationInit>;
  handleCallback(input: GmailOAuthCallbackInput): Promise<GmailAuthStatus>;
  getValidAccessToken(): Promise<string>;
  refreshAccessToken(): Promise<GmailAuthStatus>;
}

/**
 * Validates future OAuth configuration while enforcing least-privilege read-only scopes
 * and localhost/https redirect URIs. Never requires a real secret during Phase 4.
 */
export const GmailOAuthConfigSchema = z
  .object({
    clientId: z.string().trim().min(1),
    redirectUri: z
      .string()
      .trim()
      .url()
      .refine(
        (u) => u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost') || u.startsWith('https://'),
        'redirectUri must use localhost/127.0.0.1 loopback or https',
      ),
    scopes: z.array(z.enum(ALLOWED_READONLY_GMAIL_SCOPES)).min(1),
    tokenStoragePath: z.string().trim().min(1).optional(),
  })
  .strict();

export function validateGmailOAuthConfig(
  raw: unknown,
): { ok: true; config: GmailOAuthConfig } | { ok: false; error: string } {
  const parsed = GmailOAuthConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '),
    };
  }
  return { ok: true, config: parsed.data };
}

/**
 * Explicit placeholder adapter for offline Phase 4.
 *
 * Clearly reports `state: 'unconfigured'` and fails closed with `UNCONFIGURED`
 * if any live authentication method is invoked.
 */
export class UnconfiguredGmailOAuthAdapter implements GmailOAuthAuthorizer {
  readonly mode = 'unconfigured' as const;
  private readonly scopes: readonly GmailOAuthScope[];

  constructor(scopes: readonly GmailOAuthScope[] = [GMAIL_READONLY_SCOPE]) {
    this.scopes = [...scopes];
  }

  async getAuthStatus(): Promise<GmailAuthStatus> {
    return {
      state: 'unconfigured',
      configured: false,
      readOnlyOnly: true,
      scopes: [...this.scopes],
      message: 'Live Gmail OAuth is unconfigured in Phase 4 (offline architecture phase).',
    };
  }

  async initiateAuthorization(): Promise<GmailAuthorizationInit> {
    throw new GmailProviderError({
      code: 'UNCONFIGURED',
      providerName: 'gmail-oauth',
      message: 'Live Gmail OAuth authorization is disabled during offline Phase 4.',
    });
  }

  async handleCallback(_input: GmailOAuthCallbackInput): Promise<GmailAuthStatus> {
    throw new GmailProviderError({
      code: 'UNCONFIGURED',
      providerName: 'gmail-oauth',
      message: 'Live Gmail OAuth callback handling is disabled during offline Phase 4.',
    });
  }

  async getValidAccessToken(): Promise<string> {
    throw new GmailProviderError({
      code: 'UNCONFIGURED',
      providerName: 'gmail-oauth',
      message: 'No live Gmail access token is available during offline Phase 4.',
    });
  }

  async refreshAccessToken(): Promise<GmailAuthStatus> {
    throw new GmailProviderError({
      code: 'UNCONFIGURED',
      providerName: 'gmail-oauth',
      message: 'Live Gmail token refresh is disabled during offline Phase 4.',
    });
  }
}
