/**
 * Provider-independent, strictly READ-ONLY Gmail mailbox contracts and types.
 *
 * Security invariants:
 *  - `GmailMailboxProvider` exposes ONLY read operations (`getMailboxMetadata`,
 *    `listMessages`, `getMessage`, `getThread`).
 *  - No send, draft, delete, archive, label-modify, or mark-read methods exist.
 *  - `NormalizedGmailMessage` extends the core `Email` interface so Gmail-specific
 *    wire structures never leak into triage, AI, policy, approval, or execution logic.
 */
import type { Email } from '../types';
import type { PipelineReport } from '../pipeline/pipeline';
import type { GmailOAuthScope } from './oauth';

export type GmailProviderMode = 'mock' | 'live';

export interface GmailRequestOptions {
  signal?: AbortSignal;
}

export interface GmailListMessagesParams {
  /** Page size (1..500, default 10). */
  maxResults?: number;
  /** Opaque cursor returned by the previous page. */
  pageToken?: string;
  /** Optional Gmail label ID filter (e.g. `['INBOX']`). */
  labelIds?: string[];
  /** Optional read-only search query string (Gmail `q` parameter). */
  query?: string;
  /** Include SPAM/TRASH messages (default false). */
  includeSpamTrash?: boolean;
}

/** Raw Gmail API v1-compatible header pair. */
export interface RawGmailHeader {
  name: string;
  value: string;
}

/** Raw Gmail API v1-compatible MIME body metadata/content. */
export interface RawGmailMessageBody {
  size?: number;
  /** Plain UTF-8 text (mock fixtures) or base64url-encoded payload (Gmail API v1). */
  data?: string;
  /** Encoding hint: `'base64url'` matches live Gmail API v1; `'utf8'` supported for fixtures. */
  encoding?: 'base64url' | 'utf8';
  /** Present on attachments; Phase 4 records metadata only and never downloads attachment bytes. */
  attachmentId?: string;
}

/** Raw Gmail API v1-compatible MIME part (supports nested multipart trees). */
export interface RawGmailMessagePart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: RawGmailHeader[];
  body?: RawGmailMessageBody;
  parts?: RawGmailMessagePart[];
}

/** Raw Gmail API v1-compatible message reference returned by `messages.list`. */
export interface RawGmailMessageRef {
  id: string;
  threadId: string;
}

/** Raw Gmail API v1-compatible paginated list response. */
export interface RawGmailListMessagesResponse {
  messages?: RawGmailMessageRef[];
  nextPageToken?: string;
  resultSizeEstimate?: number;
}

/** Raw Gmail API v1-compatible full message payload. */
export interface RawGmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  /** Epoch milliseconds as string or number (matches Gmail API v1 `internalDate`). */
  internalDate?: string | number;
  sizeEstimate?: number;
  payload?: RawGmailMessagePart;
}

/** Raw Gmail API v1-compatible thread payload. */
export interface RawGmailThread {
  id: string;
  messages?: RawGmailMessage[];
}

/** Raw Gmail API v1-compatible mailbox profile/metadata (read-only). */
export interface RawGmailMailboxMetadata {
  emailAddress: string;
  messagesTotal?: number;
  threadsTotal?: number;
  historyId?: string;
}

export interface GmailMailboxMetadata {
  /** Masked mailbox address for safe display/auditing (never raw PII in logs). */
  mailboxLabel: string;
  messagesTotal: number;
  threadsTotal: number;
  historyId: string | null;
  mode: GmailProviderMode;
  providerName: string;
  readOnly: true;
}

export interface GmailAttachmentMetadata {
  filename: string;
  mimeType: string;
  size: number;
  attachmentId?: string;
}

/**
 * Normalized internal representation of a Gmail message.
 * Extends core `Email` so it flows directly into `EmailOperationsPipeline.process()`.
 */
export interface NormalizedGmailMessage extends Email {
  readonly source: 'gmail';
  /** Gmail conversation thread ID (strictly distinct from message `id`). */
  readonly threadId: string;
  readonly to: string[];
  readonly cc: string[];
  /** ISO-8601 UTC timestamp, or `null` if missing/invalid in raw payload. */
  readonly receivedAt: string | null;
  readonly labels: string[];
  readonly isUnread: boolean;
  /** Metadata only — attachment bytes are never downloaded or stored. */
  readonly attachments: GmailAttachmentMetadata[];
  /** Safe normalized subset of operational headers (lowercase keys; sensitive headers stripped). */
  readonly headers: Record<string, string>;
  readonly bodyTruncated: boolean;
  readonly bodyFormat: 'plain' | 'html_converted' | 'snippet' | 'empty';
  readonly normalizationWarnings: string[];
}

export interface NormalizedGmailThread {
  readonly threadId: string;
  readonly messageCount: number;
  readonly messages: NormalizedGmailMessage[];
}

export interface GmailMessagePage {
  readonly messages: RawGmailMessageRef[];
  readonly nextPageToken: string | null;
  readonly resultSizeEstimate: number;
}

/**
 * Strictly READ-ONLY Gmail mailbox provider interface.
 *
 * All methods return `Promise<unknown>` so every response is validated against
 * strict Zod schemas before entering normalization or pipeline code.
 */
export interface GmailMailboxProvider {
  readonly name: string;
  readonly mode: GmailProviderMode;
  readonly capabilities: {
    readonly readOnly: true;
    readonly scopes: readonly GmailOAuthScope[];
  };
  getMailboxMetadata(options?: GmailRequestOptions): Promise<unknown>;
  listMessages(params?: GmailListMessagesParams, options?: GmailRequestOptions): Promise<unknown>;
  getMessage(messageId: string, options?: GmailRequestOptions): Promise<unknown>;
  getThread(threadId: string, options?: GmailRequestOptions): Promise<unknown>;
}

export interface GmailSyncConfig {
  /** Messages requested per page (default 10, max 100). */
  pageSize: number;
  /** Maximum pages fetched per sync run to prevent runaway loops (default 10). */
  maxPages: number;
  /** Maximum total messages processed per sync run (default 50). */
  maxMessages: number;
  /** Per-provider-call timeout in ms (default 5000). */
  requestTimeoutMs: number;
  /** Maximum retry attempts for transient retryable errors (default 2). */
  maxRetries: number;
  /** Base backoff delay in ms for transient retries (default 50). */
  retryBaseDelayMs: number;
  /** Maximum backoff delay cap in ms (default 1000). */
  maxBackoffMs: number;
  /** Maximum normalized email body length in characters (default 4000). */
  maxBodyChars: number;
  /** Default label filter (e.g. `['INBOX']`). */
  labelIds?: string[];
  /** Optional read-only Gmail search query. */
  query?: string;
}

export interface GmailSyncStatus {
  state: 'idle' | 'running' | 'completed' | 'failed';
  lastSyncId: string | null;
  lastStartedAt: string | null;
  lastCompletedAt: string | null;
  lastPageToken: string | null;
  pagesFetched: number;
  messagesProcessed: number;
  duplicatesSkipped: number;
  messagesFailed: number;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
}

export interface GmailMessageSyncOutcome {
  messageId: string;
  threadId: string;
  status: 'processed' | 'duplicate' | 'failed';
  report?: PipelineReport;
  errorCode?: string;
  errorMessage?: string;
}

export interface GmailSyncResult {
  syncId: string;
  providerName: string;
  mode: GmailProviderMode;
  pagesFetched: number;
  messagesSeen: number;
  messagesProcessed: number;
  duplicatesSkipped: number;
  messagesFailed: number;
  stoppedReason: 'exhausted' | 'max_pages' | 'max_messages' | 'provider_error' | 'audit_error';
  lastPageToken: string | null;
  outcomes: GmailMessageSyncOutcome[];
  fatalError?: {
    code: string;
    message: string;
    retryable: boolean;
  };
}
