/**
 * Read-only Gmail mailbox workflow, pagination, bounded retry/backoff, and
 * integration with `EmailOperationsPipeline` (AI + Policy + Approval + SQLite).
 *
 * Security & operational invariants:
 *  - Read-only: never invokes or exposes any mailbox mutation operation.
 *  - Bounded retries with backoff ONLY on retryable errors (`RATE_LIMITED`,
 *    `SERVICE_UNAVAILABLE`, `TIMEOUT`); never retries permanent auth/permission/schema errors.
 *  - Detects and aborts infinite pagination loops (`PAGINATION_ERROR`).
 *  - Reuses the single `EmailOperationsPipeline` and its SQLite `MailOpsStore`
 *    (no duplicate pipeline or second audit database).
 *  - Fail-closed if initial sync audit logging fails.
 */
import { randomUUID } from 'node:crypto';
import { redactSensitiveText } from '../persistence/redact';
import type { EmailOperationsPipeline } from '../pipeline/pipeline';
import { GmailProviderError, normalizeProviderError } from './errors';
import {
  DEFAULT_MAX_NORMALIZED_BODY_CHARS,
  normalizeGmailMessage,
  validateAndNormalizeThread,
  validateListMessagesResponse,
  validateMailboxMetadata,
  validateRawMessage,
} from './normalizer';
import {
  UnconfiguredGmailOAuthAdapter,
  type GmailAuthStatus,
  type GmailOAuthAuthorizer,
} from './oauth';
import type {
  GmailListMessagesParams,
  GmailMailboxMetadata,
  GmailMailboxProvider,
  GmailMessagePage,
  GmailMessageSyncOutcome,
  GmailRequestOptions,
  GmailSyncConfig,
  GmailSyncResult,
  GmailSyncStatus,
  NormalizedGmailMessage,
  NormalizedGmailThread,
} from './types';

export const DEFAULT_GMAIL_SYNC_CONFIG: GmailSyncConfig = {
  pageSize: 10,
  maxPages: 10,
  maxMessages: 50,
  requestTimeoutMs: 5_000,
  maxRetries: 2,
  retryBaseDelayMs: 50,
  maxBackoffMs: 1_000,
  maxBodyChars: DEFAULT_MAX_NORMALIZED_BODY_CHARS,
};

export function resolveGmailSyncConfig(overrides: Partial<GmailSyncConfig> = {}): GmailSyncConfig {
  const positiveInt = (val: unknown, fallback: number, max: number): number =>
    typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.min(Math.floor(val), max) : fallback;
  const nonNegInt = (val: unknown, fallback: number, max: number): number =>
    typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.min(Math.floor(val), max) : fallback;

  return {
    pageSize: positiveInt(overrides.pageSize, DEFAULT_GMAIL_SYNC_CONFIG.pageSize, 100),
    maxPages: positiveInt(overrides.maxPages, DEFAULT_GMAIL_SYNC_CONFIG.maxPages, 100),
    maxMessages: positiveInt(overrides.maxMessages, DEFAULT_GMAIL_SYNC_CONFIG.maxMessages, 500),
    requestTimeoutMs: positiveInt(overrides.requestTimeoutMs, DEFAULT_GMAIL_SYNC_CONFIG.requestTimeoutMs, 60_000),
    maxRetries: nonNegInt(overrides.maxRetries, DEFAULT_GMAIL_SYNC_CONFIG.maxRetries, 5),
    retryBaseDelayMs: nonNegInt(overrides.retryBaseDelayMs, DEFAULT_GMAIL_SYNC_CONFIG.retryBaseDelayMs, 5_000),
    maxBackoffMs: nonNegInt(overrides.maxBackoffMs, DEFAULT_GMAIL_SYNC_CONFIG.maxBackoffMs, 30_000),
    maxBodyChars: positiveInt(overrides.maxBodyChars, DEFAULT_GMAIL_SYNC_CONFIG.maxBodyChars, 20_000),
    ...(overrides.labelIds ? { labelIds: [...overrides.labelIds] } : {}),
    ...(overrides.query ? { query: overrides.query } : {}),
  };
}

export interface GmailMailboxServiceOptions {
  provider: GmailMailboxProvider;
  pipeline: EmailOperationsPipeline;
  oauth?: GmailOAuthAuthorizer;
  config?: Partial<GmailSyncConfig>;
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });
}

export class GmailMailboxService {
  readonly provider: GmailMailboxProvider;
  readonly pipeline: EmailOperationsPipeline;
  readonly oauth: GmailOAuthAuthorizer;
  readonly config: GmailSyncConfig;

  private status: GmailSyncStatus = {
    state: 'idle',
    lastSyncId: null,
    lastStartedAt: null,
    lastCompletedAt: null,
    lastPageToken: null,
    pagesFetched: 0,
    messagesProcessed: 0,
    duplicatesSkipped: 0,
    messagesFailed: 0,
    lastErrorCode: null,
    lastErrorMessage: null,
  };

  constructor(opts: GmailMailboxServiceOptions) {
    if (!opts.provider.capabilities?.readOnly) {
      throw new GmailProviderError({
        code: 'PERMISSION_DENIED',
        providerName: opts.provider.name,
        message: 'GmailMailboxService only accepts read-only providers in Phase 4.',
      });
    }
    this.provider = opts.provider;
    this.pipeline = opts.pipeline;
    this.oauth = opts.oauth ?? new UnconfiguredGmailOAuthAdapter();
    this.config = resolveGmailSyncConfig(opts.config);
  }

  getAuthStatus(): Promise<GmailAuthStatus> {
    return this.oauth.getAuthStatus();
  }

  getSyncStatus(): GmailSyncStatus {
    return { ...this.status };
  }

  private recordAuditBestEffort(input: {
    runId: string;
    emailId: string;
    attempt: number;
    eventType:
      | 'gmail_page_fetched'
      | 'gmail_message_normalized'
      | 'gmail_message_skipped'
      | 'gmail_provider_retry'
      | 'gmail_provider_error'
      | 'gmail_sync_completed';
    outcome: string;
    details: Record<string, unknown>;
  }): void {
    try {
      this.pipeline.store.appendAuditEvent({
        idempotencyKey: null,
        runId: input.runId,
        emailId: input.emailId,
        attempt: input.attempt,
        eventType: input.eventType,
        outcome: input.outcome,
        details: input.details,
      });
    } catch {
      /* secondary error-path audit failure should not mask primary error */
    }
  }

  private async invokeWithRetry<T>(
    operation: string,
    syncId: string,
    emailId: string,
    fn: (options: GmailRequestOptions) => Promise<T>,
  ): Promise<T> {
    let attempt = 0;
    for (;;) {
      attempt++;
      const controller = new AbortController();
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          fn({ signal: controller.signal }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              controller.abort();
              reject(
                new GmailProviderError({
                  code: 'TIMEOUT',
                  providerName: this.provider.name,
                  message: `Gmail ${operation} timed out after ${this.config.requestTimeoutMs}ms.`,
                }),
              );
            }, this.config.requestTimeoutMs);
            timer.unref();
          }),
        ]);
      } catch (err) {
        const providerErr = normalizeProviderError(err, this.provider.name, timedOut);
        const canRetry = providerErr.retryable && attempt <= this.config.maxRetries;
        if (!canRetry) {
          this.recordAuditBestEffort({
            runId: syncId,
            emailId,
            attempt,
            eventType: 'gmail_provider_error',
            outcome: providerErr.code,
            details: {
              operation,
              providerName: this.provider.name,
              code: providerErr.code,
              retryable: providerErr.retryable,
              statusCode: providerErr.statusCode ?? null,
              message: providerErr.message,
            },
          });
          throw providerErr;
        }

        const exponentialMs = this.config.retryBaseDelayMs * Math.pow(2, attempt - 1);
        const backoffMs = Math.min(
          Math.max(providerErr.retryAfterMs ?? 0, exponentialMs),
          this.config.maxBackoffMs,
        );
        this.recordAuditBestEffort({
          runId: syncId,
          emailId,
          attempt,
          eventType: 'gmail_provider_retry',
          outcome: 'retrying',
          details: {
            operation,
            providerName: this.provider.name,
            code: providerErr.code,
            backoffMs,
            nextAttempt: attempt + 1,
          },
        });
        await delay(backoffMs);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }

  async getMailboxMetadata(syncId = `meta-${randomUUID().slice(0, 8)}`): Promise<GmailMailboxMetadata> {
    return this.invokeWithRetry('getMailboxMetadata', syncId, '(mailbox)', async (opts) => {
      const raw = await this.provider.getMailboxMetadata(opts);
      return validateMailboxMetadata(raw, this.provider.name, this.provider.mode);
    });
  }

  async listInboxPage(
    params: GmailListMessagesParams = {},
    syncId = `list-${randomUUID().slice(0, 8)}`,
  ): Promise<GmailMessagePage> {
    return this.invokeWithRetry('listMessages', syncId, '(mailbox)', async (opts) => {
      const raw = await this.provider.listMessages(
        {
          maxResults: params.maxResults ?? this.config.pageSize,
          pageToken: params.pageToken,
          labelIds: params.labelIds ?? this.config.labelIds,
          query: params.query ?? this.config.query,
          includeSpamTrash: params.includeSpamTrash ?? false,
        },
        opts,
      );
      return validateListMessagesResponse(raw, this.provider.name);
    });
  }

  async fetchMessage(
    messageId: string,
    syncId = `msg-${randomUUID().slice(0, 8)}`,
  ): Promise<NormalizedGmailMessage> {
    return this.invokeWithRetry('getMessage', syncId, messageId, async (opts) => {
      const raw = await this.provider.getMessage(messageId, opts);
      const validated = validateRawMessage(raw, this.provider.name);
      if (validated.id !== messageId) {
        throw new GmailProviderError({
          code: 'INVALID_RESPONSE',
          providerName: this.provider.name,
          message: `Provider returned mismatched message ID "${validated.id}" when "${messageId}" was requested.`,
        });
      }
      return normalizeGmailMessage(validated, { maxBodyChars: this.config.maxBodyChars });
    });
  }

  async fetchThread(
    threadId: string,
    syncId = `thr-${randomUUID().slice(0, 8)}`,
  ): Promise<NormalizedGmailThread> {
    return this.invokeWithRetry('getThread', syncId, threadId, async (opts) => {
      const raw = await this.provider.getThread(threadId, opts);
      return validateAndNormalizeThread(raw, this.provider.name, { maxBodyChars: this.config.maxBodyChars });
    });
  }

  /**
   * Paginates through inbox messages (read-only), normalizes each message,
   * and feeds it into the single existing `EmailOperationsPipeline` (AI + Policy + Approval + SQLite).
   */
  async syncAndProcessInbox(
    params: {
      pageToken?: string;
      pageSize?: number;
      maxPages?: number;
      maxMessages?: number;
      labelIds?: string[];
      query?: string;
    } = {},
  ): Promise<GmailSyncResult> {
    const syncId = `gmail-sync-${randomUUID().slice(0, 8)}`;
    const startedAt = new Date().toISOString();
    const pageSize = params.pageSize ?? this.config.pageSize;
    const maxPages = params.maxPages ?? this.config.maxPages;
    const maxMessages = params.maxMessages ?? this.config.maxMessages;

    this.status = {
      state: 'running',
      lastSyncId: syncId,
      lastStartedAt: startedAt,
      lastCompletedAt: null,
      lastPageToken: params.pageToken ?? null,
      pagesFetched: 0,
      messagesProcessed: 0,
      duplicatesSkipped: 0,
      messagesFailed: 0,
      lastErrorCode: null,
      lastErrorMessage: null,
    };

    // Fail-closed: never fetch or process mailbox messages if initial SQLite audit logging fails.
    try {
      this.pipeline.store.appendAuditEvent({
        idempotencyKey: null,
        runId: syncId,
        emailId: '(mailbox)',
        attempt: 1,
        eventType: 'gmail_sync_started',
        outcome: 'started',
        details: {
          providerName: this.provider.name,
          mode: this.provider.mode,
          readOnly: this.provider.capabilities.readOnly,
          pageSize,
          maxPages,
          maxMessages,
        },
      });
    } catch (e) {
      const msg = redactSensitiveText(e instanceof Error ? e.message : String(e), 200);
      this.status = {
        ...this.status,
        state: 'failed',
        lastCompletedAt: new Date().toISOString(),
        lastErrorCode: 'AUDIT_ERROR',
        lastErrorMessage: msg,
      };
      return {
        syncId,
        providerName: this.provider.name,
        mode: this.provider.mode,
        pagesFetched: 0,
        messagesSeen: 0,
        messagesProcessed: 0,
        duplicatesSkipped: 0,
        messagesFailed: 0,
        stoppedReason: 'audit_error',
        lastPageToken: params.pageToken ?? null,
        outcomes: [],
        fatalError: {
          code: 'AUDIT_ERROR',
          message: `Audit write failed before Gmail sync: ${msg}`,
          retryable: false,
        },
      };
    }

    const outcomes: GmailMessageSyncOutcome[] = [];
    const seenPageTokens = new Set<string>();
    const seenMessageIdsInSync = new Set<string>();
    let currentPageToken: string | undefined = params.pageToken;
    let pagesFetched = 0;
    let messagesSeen = 0;
    let messagesProcessed = 0;
    let duplicatesSkipped = 0;
    let messagesFailed = 0;
    let stoppedReason: GmailSyncResult['stoppedReason'] = 'exhausted';
    let fatalError: GmailSyncResult['fatalError'];

    if (currentPageToken) {
      seenPageTokens.add(currentPageToken);
    }

    try {
      while (pagesFetched < maxPages && messagesSeen < maxMessages) {
        const page = await this.listInboxPage(
          {
            maxResults: pageSize,
            pageToken: currentPageToken,
            labelIds: params.labelIds ?? this.config.labelIds,
            query: params.query ?? this.config.query,
          },
          syncId,
        );
        pagesFetched++;
        this.status.pagesFetched = pagesFetched;
        this.status.lastPageToken = page.nextPageToken;

        this.recordAuditBestEffort({
          runId: syncId,
          emailId: '(mailbox)',
          attempt: pagesFetched,
          eventType: 'gmail_page_fetched',
          outcome: 'ok',
          details: {
            pageNumber: pagesFetched,
            messageCount: page.messages.length,
            hasNextPage: page.nextPageToken !== null,
          },
        });

        for (const ref of page.messages) {
          if (messagesSeen >= maxMessages) {
            stoppedReason = 'max_messages';
            break;
          }
          messagesSeen++;

          if (seenMessageIdsInSync.has(ref.id)) {
            duplicatesSkipped++;
            this.status.duplicatesSkipped = duplicatesSkipped;
            this.recordAuditBestEffort({
              runId: syncId,
              emailId: ref.id,
              attempt: 1,
              eventType: 'gmail_message_skipped',
              outcome: 'duplicate_in_sync',
              details: {
                threadId: ref.threadId,
                reason: 'Duplicate message ID returned within the same paginated sync.',
              },
            });
            outcomes.push({
              messageId: ref.id,
              threadId: ref.threadId,
              status: 'duplicate',
            });
            continue;
          }
          seenMessageIdsInSync.add(ref.id);

          let normalized: NormalizedGmailMessage;
          try {
            normalized = await this.fetchMessage(ref.id, syncId);
          } catch (err) {
            const pErr = normalizeProviderError(err, this.provider.name);
            messagesFailed++;
            this.status.messagesFailed = messagesFailed;
            outcomes.push({
              messageId: ref.id,
              threadId: ref.threadId,
              status: 'failed',
              errorCode: pErr.code,
              errorMessage: pErr.message,
            });
            // Fatal auth/permission errors halt the entire sync immediately (fail closed).
            if (pErr.code === 'AUTH_ERROR' || pErr.code === 'PERMISSION_DENIED') {
              throw pErr;
            }
            continue;
          }

          this.recordAuditBestEffort({
            runId: syncId,
            emailId: normalized.id,
            attempt: 1,
            eventType: 'gmail_message_normalized',
            outcome: 'ok',
            details: {
              threadId: normalized.threadId,
              labels: normalized.labels,
              isUnread: normalized.isUnread,
              attachmentCount: normalized.attachments.length,
              bodyFormat: normalized.bodyFormat,
              bodyTruncated: normalized.bodyTruncated,
              warningCount: normalized.normalizationWarnings.length,
            },
          });

          const report = await this.pipeline.process(normalized);
          if (report.duplicate?.skipped) {
            duplicatesSkipped++;
            this.status.duplicatesSkipped = duplicatesSkipped;
            outcomes.push({
              messageId: normalized.id,
              threadId: normalized.threadId,
              status: 'duplicate',
              report,
            });
          } else if (report.execution.status === 'failed' || report.execution.status === 'refused') {
            messagesFailed++;
            this.status.messagesFailed = messagesFailed;
            outcomes.push({
              messageId: normalized.id,
              threadId: normalized.threadId,
              status: 'failed',
              report,
              errorCode: 'PIPELINE_FAILED',
              errorMessage: report.execution.detail,
            });
          } else {
            messagesProcessed++;
            this.status.messagesProcessed = messagesProcessed;
            outcomes.push({
              messageId: normalized.id,
              threadId: normalized.threadId,
              status: 'processed',
              report,
            });
          }
        }

        if (messagesSeen >= maxMessages) {
          stoppedReason = 'max_messages';
          break;
        }
        if (!page.nextPageToken) {
          stoppedReason = 'exhausted';
          currentPageToken = undefined;
          break;
        }
        if (seenPageTokens.has(page.nextPageToken)) {
          const loopErr = new GmailProviderError({
            code: 'PAGINATION_ERROR',
            providerName: this.provider.name,
            message: 'Pagination loop detected: provider repeated an already-visited nextPageToken.',
          });
          this.recordAuditBestEffort({
            runId: syncId,
            emailId: '(mailbox)',
            attempt: pagesFetched,
            eventType: 'gmail_provider_error',
            outcome: loopErr.code,
            details: {
              operation: 'listMessages',
              code: loopErr.code,
              message: loopErr.message,
            },
          });
          throw loopErr;
        }
        seenPageTokens.add(page.nextPageToken);
        currentPageToken = page.nextPageToken;
        if (pagesFetched >= maxPages) {
          stoppedReason = 'max_pages';
          break;
        }
      }
    } catch (err) {
      const pErr = normalizeProviderError(err, this.provider.name);
      stoppedReason = 'provider_error';
      fatalError = {
        code: pErr.code,
        message: pErr.message,
        retryable: pErr.retryable,
      };
    }

    const completedAt = new Date().toISOString();
    this.status = {
      ...this.status,
      state: fatalError ? 'failed' : 'completed',
      lastCompletedAt: completedAt,
      lastPageToken: currentPageToken ?? null,
      pagesFetched,
      messagesProcessed,
      duplicatesSkipped,
      messagesFailed,
      lastErrorCode: fatalError?.code ?? null,
      lastErrorMessage: fatalError?.message ?? null,
    };

    this.recordAuditBestEffort({
      runId: syncId,
      emailId: '(mailbox)',
      attempt: 1,
      eventType: 'gmail_sync_completed',
      outcome: fatalError ? 'failed' : stoppedReason,
      details: {
        pagesFetched,
        messagesSeen,
        messagesProcessed,
        duplicatesSkipped,
        messagesFailed,
        stoppedReason,
        fatalErrorCode: fatalError?.code ?? null,
      },
    });

    return {
      syncId,
      providerName: this.provider.name,
      mode: this.provider.mode,
      pagesFetched,
      messagesSeen,
      messagesProcessed,
      duplicatesSkipped,
      messagesFailed,
      stoppedReason,
      lastPageToken: currentPageToken ?? null,
      outcomes,
      ...(fatalError ? { fatalError } : {}),
    };
  }
}
