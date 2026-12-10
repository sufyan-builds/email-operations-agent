/**
 * Deterministic, strictly READ-ONLY mock Gmail provider for offline development and testing.
 *
 * Implements `GmailMailboxProvider` using fixed fixtures with zero network calls,
 * zero credentials, and zero randomness. All fault scenarios (auth errors,
 * permission denials, rate limits, transient outages, timeouts, malformed payloads,
 * duplicate IDs across pages, and pagination loops) are configured explicitly via
 * trusted constructor options.
 */
import { GmailProviderError } from './errors';
import { MOCK_GMAIL_MESSAGES, MOCK_MAILBOX_METADATA } from './fixtures';
import { decodeGmailBodyData } from './normalizer';
import { GMAIL_READONLY_SCOPE } from './oauth';
import type {
  GmailListMessagesParams,
  GmailMailboxProvider,
  GmailRequestOptions,
  RawGmailListMessagesResponse,
  RawGmailMailboxMetadata,
  RawGmailMessage,
  RawGmailThread,
} from './types';

export interface MockGmailProviderOptions {
  /** Provider name reported in logs/errors. Default: `'mock-gmail'`. */
  name?: string;
  /** Custom fixture messages (defaults to `MOCK_GMAIL_MESSAGES`). */
  messages?: readonly RawGmailMessage[];
  /** Custom mailbox metadata (defaults to `MOCK_MAILBOX_METADATA`). */
  metadata?: RawGmailMailboxMetadata;
  /** Simulate an empty inbox (overrides `messages` with `[]`). */
  emptyInbox?: boolean;
  /** Artificial latency per call in ms (honors `AbortSignal` for timeout tests). */
  simulateDelayMs?: number;
  /** Always fail with `AUTH_ERROR` (non-retryable, HTTP 401). */
  simulateAuthError?: boolean;
  /** Always fail with `PERMISSION_DENIED` (non-retryable, HTTP 403). */
  simulatePermissionError?: boolean;
  /** Fail the first N calls with `RATE_LIMITED` (HTTP 429, retryable), then succeed. */
  simulateRateLimitCount?: number;
  /** Optional `retryAfterMs` attached to simulated `RATE_LIMITED` errors. */
  simulateRateLimitRetryAfterMs?: number;
  /** Fail the first N calls with `SERVICE_UNAVAILABLE` (HTTP 503, retryable), then succeed. */
  simulateTransientFailureCount?: number;
  /** Return this raw malformed payload from `listMessages`. */
  simulateMalformedListResponse?: unknown;
  /** Return malformed payload for specific message IDs from `getMessage`. */
  simulateMalformedMessageForIds?: Record<string, unknown>;
  /** Return this raw malformed payload from `getThread`. */
  simulateMalformedThreadResponse?: unknown;
  /** Return this raw malformed payload from `getMailboxMetadata`. */
  simulateMalformedMetadataResponse?: unknown;
  /** Include a message ref on page 2 that already appeared on page 1 (duplicate ID test). */
  simulateDuplicateIdOnNextPage?: boolean;
  /** Return a repeating `nextPageToken` to trigger pagination loop detection. */
  simulateInfinitePaginationLoop?: boolean;
  /** Message IDs that appear in `listMessages` but throw `MESSAGE_NOT_FOUND` on `getMessage`. */
  simulateMissingMessageIds?: string[];
}

export interface MockGmailCallCounts {
  getMailboxMetadata: number;
  listMessages: number;
  getMessage: number;
  getThread: number;
}

function encodeCursor(offset: number): string {
  return Buffer.from(`offset:${offset}`, 'utf8').toString('base64url');
}

function decodeCursor(token: string, providerName: string): number {
  try {
    const decoded = Buffer.from(token, 'base64url').toString('utf8');
    const match = /^offset:(\d+)$/.exec(decoded);
    if (!match) {
      throw new Error('invalid token format');
    }
    return Number(match[1]);
  } catch {
    throw new GmailProviderError({
      code: 'PAGINATION_ERROR',
      providerName,
      statusCode: 400,
      message: 'Invalid or corrupted Gmail pageToken.',
    });
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Gmail provider request aborted.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();

    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Gmail provider request aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function messageMatchesQuery(msg: RawGmailMessage, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const headersText = (msg.payload?.headers ?? []).map((h) => `${h.name}: ${h.value}`).join(' ');
  const snippet = msg.snippet ?? '';
  const bodyData = decodeGmailBodyData(msg.payload?.body);
  return `${headersText} ${snippet} ${bodyData}`.toLowerCase().includes(q);
}

export class MockGmailProvider implements GmailMailboxProvider {
  readonly name: string;
  readonly mode = 'mock' as const;
  readonly capabilities = {
    readOnly: true as const,
    scopes: [GMAIL_READONLY_SCOPE] as const,
  };

  private readonly opts: MockGmailProviderOptions;
  private readonly messages: readonly RawGmailMessage[];
  private readonly metadata: RawGmailMailboxMetadata;
  private readonly missingIds: Set<string>;
  private remainingRateLimits: number;
  private remainingTransientFailures: number;
  private readonly calls: MockGmailCallCounts = {
    getMailboxMetadata: 0,
    listMessages: 0,
    getMessage: 0,
    getThread: 0,
  };

  constructor(opts: MockGmailProviderOptions = {}) {
    this.opts = opts;
    this.name = opts.name ?? 'mock-gmail';
    this.messages = opts.emptyInbox ? [] : [...(opts.messages ?? MOCK_GMAIL_MESSAGES)];
    this.metadata = opts.metadata ?? {
      ...MOCK_MAILBOX_METADATA,
      messagesTotal: this.messages.length,
      threadsTotal: new Set(this.messages.map((m) => m.threadId)).size,
    };
    this.missingIds = new Set(opts.simulateMissingMessageIds ?? []);
    this.remainingRateLimits = opts.simulateRateLimitCount ?? 0;
    this.remainingTransientFailures = opts.simulateTransientFailureCount ?? 0;
  }

  getCallCounts(): MockGmailCallCounts {
    return { ...this.calls };
  }

  private async beforeCall(options?: GmailRequestOptions): Promise<void> {
    if (this.opts.simulateDelayMs && this.opts.simulateDelayMs > 0) {
      await sleepWithAbort(this.opts.simulateDelayMs, options?.signal);
    }
    if (options?.signal?.aborted) {
      throw new GmailProviderError({
        code: 'TIMEOUT',
        providerName: this.name,
        message: 'Gmail provider request aborted.',
      });
    }
    if (this.opts.simulateAuthError) {
      throw new GmailProviderError({
        code: 'AUTH_ERROR',
        providerName: this.name,
        statusCode: 401,
        message: 'Mock Gmail authentication failed (invalid or expired OAuth credentials).',
      });
    }
    if (this.opts.simulatePermissionError) {
      throw new GmailProviderError({
        code: 'PERMISSION_DENIED',
        providerName: this.name,
        statusCode: 403,
        message: 'Mock Gmail permission denied (insufficient read-only scope).',
      });
    }
    if (this.remainingRateLimits > 0) {
      this.remainingRateLimits--;
      throw new GmailProviderError({
        code: 'RATE_LIMITED',
        providerName: this.name,
        statusCode: 429,
        retryAfterMs: this.opts.simulateRateLimitRetryAfterMs ?? 10,
        message: 'Mock Gmail rate limit exceeded (429 Too Many Requests).',
      });
    }
    if (this.remainingTransientFailures > 0) {
      this.remainingTransientFailures--;
      throw new GmailProviderError({
        code: 'SERVICE_UNAVAILABLE',
        providerName: this.name,
        statusCode: 503,
        message: 'Mock Gmail backend temporarily unavailable (503).',
      });
    }
  }

  async getMailboxMetadata(options?: GmailRequestOptions): Promise<unknown> {
    this.calls.getMailboxMetadata++;
    await this.beforeCall(options);
    if ('simulateMalformedMetadataResponse' in this.opts) {
      return this.opts.simulateMalformedMetadataResponse;
    }
    return { ...this.metadata };
  }

  async listMessages(params: GmailListMessagesParams = {}, options?: GmailRequestOptions): Promise<unknown> {
    this.calls.listMessages++;
    await this.beforeCall(options);
    if ('simulateMalformedListResponse' in this.opts) {
      return this.opts.simulateMalformedListResponse;
    }

    const pageSize =
      typeof params.maxResults === 'number' && Number.isFinite(params.maxResults) && params.maxResults > 0
        ? Math.min(Math.floor(params.maxResults), 500)
        : 10;

    let filtered = [...this.messages];
    if (!params.includeSpamTrash) {
      filtered = filtered.filter((m) => !(m.labelIds ?? []).some((l) => l === 'SPAM' || l === 'TRASH'));
    }
    if (params.labelIds && params.labelIds.length > 0) {
      filtered = filtered.filter((m) => params.labelIds!.every((reqLabel) => (m.labelIds ?? []).includes(reqLabel)));
    }
    if (params.query) {
      filtered = filtered.filter((m) => messageMatchesQuery(m, params.query!));
    }

    const offset = params.pageToken ? decodeCursor(params.pageToken, this.name) : 0;
    const slice = filtered.slice(offset, offset + pageSize);
    const refs = slice.map((m) => ({ id: m.id, threadId: m.threadId }));

    // Optional deterministic duplicate injection on page 2+ for idempotency tests
    if (this.opts.simulateDuplicateIdOnNextPage && offset > 0 && filtered.length > 0 && refs.length > 0) {
      refs.unshift({ id: filtered[0].id, threadId: filtered[0].threadId });
    }

    let nextPageToken: string | undefined;
    if (this.opts.simulateInfinitePaginationLoop && filtered.length > 0) {
      nextPageToken = encodeCursor(0);
    } else if (offset + pageSize < filtered.length) {
      nextPageToken = encodeCursor(offset + pageSize);
    }

    const response: RawGmailListMessagesResponse = {
      messages: refs,
      ...(nextPageToken ? { nextPageToken } : {}),
      resultSizeEstimate: filtered.length,
    };
    return response;
  }

  async getMessage(messageId: string, options?: GmailRequestOptions): Promise<unknown> {
    this.calls.getMessage++;
    await this.beforeCall(options);

    if (this.opts.simulateMalformedMessageForIds && messageId in this.opts.simulateMalformedMessageForIds) {
      return this.opts.simulateMalformedMessageForIds[messageId];
    }
    if (this.missingIds.has(messageId)) {
      throw new GmailProviderError({
        code: 'MESSAGE_NOT_FOUND',
        providerName: this.name,
        statusCode: 404,
        message: `Gmail message "${messageId}" not found.`,
      });
    }

    const found = this.messages.find((m) => m.id === messageId);
    if (!found) {
      throw new GmailProviderError({
        code: 'MESSAGE_NOT_FOUND',
        providerName: this.name,
        statusCode: 404,
        message: `Gmail message "${messageId}" not found.`,
      });
    }
    return structuredClone(found);
  }

  async getThread(threadId: string, options?: GmailRequestOptions): Promise<unknown> {
    this.calls.getThread++;
    await this.beforeCall(options);
    if ('simulateMalformedThreadResponse' in this.opts) {
      return this.opts.simulateMalformedThreadResponse;
    }

    const threadMessages = this.messages.filter((m) => m.threadId === threadId);
    if (threadMessages.length === 0) {
      throw new GmailProviderError({
        code: 'MESSAGE_NOT_FOUND',
        providerName: this.name,
        statusCode: 404,
        message: `Gmail thread "${threadId}" not found.`,
      });
    }
    const response: RawGmailThread = {
      id: threadId,
      messages: threadMessages.map((m) => structuredClone(m)),
    };
    return response;
  }
}
