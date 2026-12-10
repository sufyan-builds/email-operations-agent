/**
 * Local Operations Dashboard Service.
 *
 * Thin, zero-duplication orchestration layer over existing Hazel MailOps services:
 *  - `SqliteMailOpsStore` (single SQLite DB + unified audit log)
 *  - `SqliteMailboxSnapshotStore` (persistent mailbox & AI analysis snapshots — ZERO provider calls on GET!)
 *  - `SqliteExternalDraftLedger` (atomic pre-write approval revalidation & external-sync idempotency ledger)
 *  - `EmailOperationsPipeline` (HazelJS AgentRuntime + deterministic policy gate)
 *  - `GmailMailboxService` + `MockGmailProvider` (strictly read-only mock mailbox)
 *  - `EmailIntelligenceService` + `MockEmailIntelligenceProvider` (offline mock AI)
 *  - `EmailDraftingService` (strict draft validation, versioning, and explicit human approval)
 *
 * Performance & Security Invariants (Phase 7B-0):
 *  - Dashboard `GET` endpoints read strictly from persisted SQLite snapshots and NEVER
 *    invoke `GmailMailboxProvider` or `EmailIntelligenceProvider`.
 *  - Snapshot synchronization and analysis are explicit, bounded, single-flight operations
 *    that persist partial errors honestly instead of silently reporting success.
 *  - Runtime safety configuration (`DRY_RUN`, `ALLOW_EXTERNAL_WRITES`, `allowEmailSending: false`)
 *    is loaded centrally and surfaced truthfully.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  EmailIntelligenceService,
  mapIntelligenceToTriageRecommendation,
} from '../ai/intelligence-service';
import { createAiProviderFromConfig, describeAiProviderStatus } from '../ai/provider-factory';
import type {
  EmailIntelligenceConfig,
  EmailIntelligenceOutcome,
  EmailIntelligenceProvider,
} from '../ai/types';
import type { ApprovalProvider } from '../approval/approval';
import { loadRuntimeConfig, type RuntimeSafetyConfig } from '../config/runtime-config';
import { EmailDraftingService } from '../drafts/draft-service';
import {
  SqliteExternalDraftLedger,
  toExternalDraftStatusSummary,
} from '../drafts/external-draft-ledger';
import {
  DraftWorkflowError,
  type DraftDecisionHistoryEntry,
  type DraftStatus,
  type DraftThreadContextMessage,
  type GenerateDraftOutcome,
} from '../drafts/types';
import { GmailProviderError, normalizeProviderError } from '../gmail/errors';
import { GmailMailboxService } from '../gmail/mailbox-service';
import { MockGmailProvider } from '../gmail/mock-provider';
import type {
  GmailMailboxMetadata,
  GmailSyncResult,
  NormalizedGmailMessage,
} from '../gmail/types';
import {
  SqliteMailboxSnapshotStore,
  type PersistedMailboxSyncState,
} from '../persistence/mailbox-snapshot-store';
import {
  computeContentHash,
  computeIdempotencyKey,
  redactErrorMessage,
} from '../persistence/redact';
import { DEFAULT_DB_PATH, SqliteMailOpsStore } from '../persistence/sqlite-store';
import type { AuditEvent, AuditEventType } from '../persistence/types';
import { EmailOperationsPipeline } from '../pipeline/pipeline';
import { scanForInjection } from '../policy/injection';
import { evaluateAction } from '../policy/policy-gate';
import type {
  AuditLogScope,
  DashboardAiAnalysisItem,
  DashboardDraftDetailResponse,
  DashboardDraftSummary,
  DashboardInboxItem,
  DashboardMessageDetailResponse,
  DashboardOverviewResponse,
  DashboardSettingsResponse,
} from './types';

const AI_ADVISORY_NOTICE =
  'AI analysis is advisory only — recommendations never authorize actions or bypass human approval.';
const LOCAL_DRAFT_NOTICE =
  'Locally persisted draft ONLY. Approving records an immutable local decision and never writes to Gmail or sends an email.';

/**
 * Pipeline approval provider used during dashboard mock-inbox sync.
 * Never auto-approves outward-facing actions; replies are always deferred to explicit
 * human review in the Draft Review workspace.
 */
class DeferredDashboardApprovalProvider implements ApprovalProvider {
  readonly reviewerLabel = 'dashboard-deferred-to-draft-review';

  async request(): Promise<'rejected'> {
    return 'rejected';
  }
}

function formatSafeDbLocation(dbPath: string): string {
  if (dbPath === ':memory:') return 'In-memory SQLite (:memory:)';
  const resolved = path.resolve(dbPath);
  const rel = path.relative(process.cwd(), resolved);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, '/');
  }
  return `${path.basename(resolved)} (local SQLite file)`;
}

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below */
  }
  return '1.0.0';
}

function matchesAuditScope(eventType: AuditEventType, scope: AuditLogScope): boolean {
  if (scope === 'all') return true;
  if (scope === 'mailbox') return eventType.startsWith('gmail_');
  if (scope === 'ai') return eventType.startsWith('ai_');
  if (scope === 'draft') return eventType.startsWith('draft_');
  if (scope === 'approval') {
    return (
      eventType.startsWith('approval_') ||
      eventType === 'draft_approved' ||
      eventType === 'draft_rejected' ||
      eventType === 'draft_revision_requested' ||
      eventType === 'draft_approval_blocked' ||
      eventType.startsWith('draft_external_')
    );
  }
  if (scope === 'policy') {
    return eventType === 'policy_decision_produced' || eventType === 'processing_blocked';
  }
  if (scope === 'errors') {
    return (
      eventType.endsWith('_failed') ||
      eventType === 'gmail_provider_error' ||
      eventType === 'ai_analysis_rejected' ||
      eventType === 'draft_approval_blocked' ||
      eventType === 'draft_external_claim_blocked' ||
      eventType === 'draft_external_sync_uncertain'
    );
  }
  return true;
}

function fallbackNotAnalyzedOutcome(): EmailIntelligenceOutcome {
  return {
    status: 'failed',
    error: 'Message has not been analyzed yet. Trigger an explicit inbox sync to run analysis.',
    timedOut: false,
    providerName: 'not-analyzed',
    processingTimeMs: 0,
    reviewRequired: true,
    reviewReasons: ['Message has not been analyzed yet; run explicit sync to generate AI triage.'],
  };
}

export interface DashboardServiceOptions {
  /** Path to SQLite file or `:memory:`. Ignored if `store` is injected. */
  dbPath?: string;
  /** Optional injected store (caller owns lifecycle if provided). */
  store?: SqliteMailOpsStore;
  /** Optional injected mock Gmail provider (for tests). */
  gmailProvider?: MockGmailProvider;
  /** Optional injected AI provider (defaults to runtimeConfig.aiProvider: mock or gemini). */
  aiProvider?: EmailIntelligenceProvider;
  /** Optional AI intelligence config overrides. */
  aiConfig?: Partial<EmailIntelligenceConfig>;
  /** Optional validated runtime safety config (defaults to `loadRuntimeConfig()`). */
  runtimeConfig?: RuntimeSafetyConfig;
  /**
   * When true (default in offline mock mode only), `startDashboardServer` seeds initial
   * SQLite snapshots once if the snapshot table is empty. Set `false` to enforce strictly
   * empty state until explicit `POST /api/inbox/sync` (always `false` for future live mode).
   */
  bootstrapMockSnapshots?: boolean;
}

export class DashboardService {
  readonly store: SqliteMailOpsStore;
  readonly snapshotStore: SqliteMailboxSnapshotStore;
  readonly externalDraftLedger: SqliteExternalDraftLedger;
  readonly pipeline: EmailOperationsPipeline;
  readonly mailbox: GmailMailboxService;
  readonly aiProvider: EmailIntelligenceProvider;
  readonly intelligence: EmailIntelligenceService;
  readonly draftService: EmailDraftingService;
  readonly runtimeConfig: RuntimeSafetyConfig;

  private readonly ownsStore: boolean;
  private readonly dbLocationDisplay: string;
  private readonly appVersion: string;
  private readonly bootstrapMockSnapshots: boolean;
  private inFlightSnapshotRefresh: Promise<PersistedMailboxSyncState> | null = null;

  constructor(opts: DashboardServiceOptions = {}) {
    this.runtimeConfig = opts.runtimeConfig ?? loadRuntimeConfig();

    if (opts.store) {
      this.store = opts.store;
      this.ownsStore = false;
      this.dbLocationDisplay = formatSafeDbLocation(opts.dbPath ?? opts.store.dbPath ?? ':memory:');
    } else {
      const targetPath = opts.dbPath?.trim() || DEFAULT_DB_PATH;
      this.store = new SqliteMailOpsStore(targetPath);
      this.ownsStore = true;
      this.dbLocationDisplay = formatSafeDbLocation(targetPath);
    }

    this.snapshotStore = new SqliteMailboxSnapshotStore(this.store);
    this.externalDraftLedger = new SqliteExternalDraftLedger(this.store);

    this.aiProvider = opts.aiProvider ?? createAiProviderFromConfig(this.runtimeConfig);
    this.intelligence = new EmailIntelligenceService(this.aiProvider, {
      timeoutMs: this.runtimeConfig.aiTimeoutMs,
      reviewConfidenceThreshold: this.runtimeConfig.aiReviewConfidenceThreshold,
      highConfidenceThreshold: this.runtimeConfig.aiHighConfidenceThreshold,
      ...opts.aiConfig,
    });
    this.pipeline = new EmailOperationsPipeline({
      approval: new DeferredDashboardApprovalProvider(),
      store: this.store,
      intelligence: this.intelligence,
      approvalTimeoutMs: this.runtimeConfig.approvalTimeoutMs,
    });

    const gmailProvider = opts.gmailProvider ?? new MockGmailProvider();
    this.mailbox = new GmailMailboxService({
      provider: gmailProvider,
      pipeline: this.pipeline,
      config: {
        pageSize: 25,
        maxPages: Math.min(this.runtimeConfig.gmailMaxPages, 10),
        maxMessages: Math.min(this.runtimeConfig.gmailMaxMessages, 100),
        retryBaseDelayMs: 5,
      },
    });

    this.draftService = new EmailDraftingService({
      store: this.store,
      aiProvider: this.aiProvider,
      intelligenceService: this.intelligence,
      draftTimeoutMs: this.runtimeConfig.aiTimeoutMs,
    });

    this.appVersion = readPackageVersion();
    this.bootstrapMockSnapshots =
      opts.bootstrapMockSnapshots !== undefined
        ? opts.bootstrapMockSnapshots && this.mailbox.provider.mode === 'mock'
        : this.mailbox.provider.mode === 'mock';

    // Run startup crash recovery on processing runs, stranded drafts, and stale external draft claims
    this.store.recoverInterruptedRuns();
    this.draftService.recoverIncompleteDrafts();
    this.externalDraftLedger.recoverStaleClaims();
  }

  close(): void {
    if (this.ownsStore) {
      this.store.close();
    }
  }

  /**
   * Seeds SQLite snapshots ONCE at server startup in offline mock mode if empty.
   * When a live AI provider (e.g. Gemini) is active, seeds ONLY mock mailbox messages
   * without invoking live AI calls on startup — AI analysis runs only on explicit action.
   */
  async ensureInitialMockSnapshotIfConfigured(): Promise<void> {
    if (!this.bootstrapMockSnapshots) return;
    if (this.snapshotStore.hasMessages()) return;
    await this.refreshMailboxSnapshot({ analyze: this.aiProvider.mode === 'mock' });
  }

  /**
   * Explicit, bounded, single-flight snapshot synchronization and AI analysis operation.
   * Persists normalized messages, mailbox metadata, and AI analyses into SQLite and records
   * partial or fatal errors honestly (never marks incomplete runs as `completed`).
   */
  async refreshMailboxSnapshot(
    opts: { analyze?: boolean; forceReanalyze?: boolean } = {},
  ): Promise<PersistedMailboxSyncState> {
    if (this.inFlightSnapshotRefresh) {
      return this.inFlightSnapshotRefresh;
    }

    const run = this.executeSnapshotRefresh(opts).finally(() => {
      this.inFlightSnapshotRefresh = null;
    });
    this.inFlightSnapshotRefresh = run;
    return run;
  }

  private async executeSnapshotRefresh(opts: {
    analyze?: boolean;
    forceReanalyze?: boolean;
  }): Promise<PersistedMailboxSyncState> {
    const syncId = `snap_${randomUUID().slice(0, 12)}`;
    const startedAt = new Date().toISOString();
    const shouldAnalyze = opts.analyze !== false;

    this.snapshotStore.saveSyncState({
      ...this.snapshotStore.getSyncState(),
      state: 'syncing',
      lastSyncId: syncId,
      lastErrorCode: null,
      lastErrorMessage: null,
    });

    const fetchedMessages: NormalizedGmailMessage[] = [];
    const failedMessageIds: string[] = [];
    const seenIds = new Set<string>();
    let pagesFetched = 0;
    let lastErrorCode: string | null = null;
    let lastErrorMessage: string | null = null;

    try {
      const meta = await this.mailbox.getMailboxMetadata(syncId);
      this.snapshotStore.upsertMailboxMetadata(meta);
    } catch (err) {
      const norm = normalizeProviderError(err, this.mailbox.provider.name);
      lastErrorCode = norm.code;
      lastErrorMessage = norm.message;
    }

    let pageToken: string | undefined;
    const seenPageTokens = new Set<string>();
    const maxPages = this.mailbox.config.maxPages;
    const maxMessages = this.mailbox.config.maxMessages;
    let fatalListError = false;

    try {
      for (let page = 0; page < maxPages && fetchedMessages.length < maxMessages; page++) {
        const res = await this.mailbox.listInboxPage(
          { maxResults: this.mailbox.config.pageSize, pageToken },
          syncId,
        );
        pagesFetched++;

        for (const ref of res.messages) {
          if (fetchedMessages.length >= maxMessages) break;
          if (seenIds.has(ref.id)) continue;
          seenIds.add(ref.id);
          try {
            const msg = await this.mailbox.fetchMessage(ref.id, syncId);
            fetchedMessages.push(msg);
          } catch (err) {
            const norm = normalizeProviderError(err, this.mailbox.provider.name);
            failedMessageIds.push(ref.id);
            lastErrorCode = norm.code;
            lastErrorMessage = norm.message;
          }
        }

        if (!res.nextPageToken) break;
        if (seenPageTokens.has(res.nextPageToken)) {
          lastErrorCode = 'PAGINATION_ERROR';
          lastErrorMessage = 'Detected repeated pagination cursor during snapshot refresh.';
          fatalListError = true;
          break;
        }
        seenPageTokens.add(res.nextPageToken);
        pageToken = res.nextPageToken;
      }
    } catch (err) {
      const norm = normalizeProviderError(err, this.mailbox.provider.name);
      lastErrorCode = norm.code;
      lastErrorMessage = norm.message;
      fatalListError = true;
    }

    if (fetchedMessages.length > 0) {
      this.snapshotStore.upsertMessagesBatch(fetchedMessages);
    }

    let messagesAnalyzed = 0;
    if (shouldAnalyze && fetchedMessages.length > 0) {
      const existingAnalyses = this.snapshotStore.listAnalysesMap();
      for (const msg of fetchedMessages) {
        const contentHash = computeContentHash(msg);
        const existing = existingAnalyses.get(msg.id);
        if (!opts.forceReanalyze && existing && existing.contentHash === contentHash) {
          messagesAnalyzed++;
          continue;
        }
        try {
          const outcome = await this.intelligence.analyze(msg, `${syncId}-${msg.id}`);
          const scan = scanForInjection(msg.subject, msg.body, msg.from);
          const warnings = [
            ...scan.matches,
            ...(outcome.status === 'rejected_security'
              ? outcome.matches.filter((m) => !scan.matches.includes(m))
              : []),
          ];
          this.snapshotStore.upsertAnalysis(msg.id, contentHash, outcome, warnings);
          messagesAnalyzed++;
          if (outcome.status === 'failed') {
            lastErrorCode = outcome.timedOut ? 'AI_TIMEOUT' : 'AI_PROVIDER_ERROR';
            lastErrorMessage = outcome.error;
          }
        } catch (err) {
          failedMessageIds.push(msg.id);
          lastErrorCode = 'AI_PROVIDER_ERROR';
          lastErrorMessage = redactErrorMessage(err, 220);
        }
      }
    }

    const finalState: PersistedMailboxSyncState['state'] =
      fatalListError && fetchedMessages.length === 0
        ? 'failed'
        : fatalListError || failedMessageIds.length > 0 || lastErrorCode !== null
          ? 'partial_error'
          : 'completed';

    const syncState: PersistedMailboxSyncState = {
      state: finalState,
      lastSyncId: syncId,
      lastSyncedAt: startedAt,
      pagesFetched,
      messagesSynced: fetchedMessages.length,
      messagesAnalyzed,
      failedMessages: failedMessageIds.length,
      failedMessageIds,
      lastErrorCode,
      lastErrorMessage,
    };
    this.snapshotStore.saveSyncState(syncState);
    return syncState;
  }

  private getSnapshotMailboxMetadata(): GmailMailboxMetadata {
    const persisted = this.snapshotStore.getMailboxMetadata();
    if (persisted) return persisted;
    const msgCount = this.snapshotStore.countMessages();
    return {
      mailboxLabel: '(not synced yet)',
      messagesTotal: msgCount,
      threadsTotal: 0,
      historyId: null,
      mode: this.mailbox.provider.mode,
      providerName: this.mailbox.provider.name,
      readOnly: true,
    };
  }

  /**
   * Read-only Overview endpoint: reads 100% from SQLite snapshots & stores.
   * NEVER calls `GmailMailboxProvider` or `EmailIntelligenceProvider`.
   */
  async getOverview(): Promise<DashboardOverviewResponse> {
    const messages = this.snapshotStore.listMessages(500);
    const mailboxMeta = this.getSnapshotMailboxMetadata();
    const snapshotStatus = this.snapshotStore.getSyncState();
    const records = this.store.listRecords({ limit: 500 });
    const drafts = this.draftService.listDrafts({ limit: 500 });
    const allAudit = this.store.listAuditEvents({ limit: 500, order: 'desc' });

    const securityFlaggedInboxEmails = messages.filter(
      (m) => scanForInjection(m.subject, m.body, m.from).suspicious,
    ).length;

    const failedOrFlaggedMessages = records.filter(
      (r) =>
        r.status === 'failed' ||
        r.status === 'blocked' ||
        r.status === 'interrupted' ||
        r.finalAction === 'flag_for_review',
    ).length;

    const isMock = this.mailbox.provider.mode === 'mock' && this.aiProvider.mode === 'mock';
    const aiStatus = describeAiProviderStatus(this.aiProvider, this.runtimeConfig);

    return {
      mode: {
        gmailProvider: this.mailbox.provider.name,
        gmailMode: this.mailbox.provider.mode,
        gmailReadOnly: this.mailbox.provider.capabilities.readOnly,
        aiProvider: this.aiProvider.name,
        aiMode: this.aiProvider.mode,
        dryRun: this.runtimeConfig.dryRun,
        allowExternalWrites: this.runtimeConfig.allowExternalWrites,
        simulationMode: isMock || this.runtimeConfig.dryRun,
        emailSendingEnabled: false,
        realIntegrationsConnected: !isMock,
      },
      aiStatus,
      counts: {
        totalMockEmails: messages.length,
        emailsProcessed: records.length,
        pendingDraftReviews: drafts.filter((d) => d.status === 'pending_review').length,
        approvedDrafts: drafts.filter((d) => d.status === 'approved').length,
        rejectedDrafts: drafts.filter((d) => d.status === 'rejected').length,
        revisionRequestedDrafts: drafts.filter((d) => d.status === 'revision_requested').length,
        failedOrFlaggedMessages,
        securityFlaggedInboxEmails,
        totalAuditEvents: allAudit.length,
      },
      mailbox: mailboxMeta,
      syncStatus: this.mailbox.getSyncStatus(),
      snapshotStatus,
      recentActivity: allAudit.slice(0, 15),
    };
  }

  /**
   * Read-only Inbox list: reads 100% from SQLite snapshots & analyses.
   * NEVER calls `GmailMailboxProvider` or `EmailIntelligenceProvider`.
   */
  async listInbox(filter: { q?: string; category?: string; priority?: string } = {}): Promise<DashboardInboxItem[]> {
    const messages = this.snapshotStore.listMessages(500);
    const analysesById = this.snapshotStore.listAnalysesMap();
    const recordsByEmailId = new Map(this.store.listRecords({ limit: 500 }).map((r) => [r.emailId, r]));
    const draftsByEmailId = new Map(this.draftService.listDrafts({ limit: 500 }).map((d) => [d.sourceEmailId, d]));
    const syncByDraftId = this.externalDraftLedger.listLatestSyncByDraftMap();

    const items: DashboardInboxItem[] = [];
    for (const msg of messages) {
      const persisted = analysesById.get(msg.id);
      const outcome = persisted?.outcome ?? null;
      const scan = scanForInjection(msg.subject, msg.body, msg.from);
      const rec = recordsByEmailId.get(msg.id);
      const draft = draftsByEmailId.get(msg.id);

      const aiSummary: DashboardInboxItem['ai'] =
        outcome && (outcome.status === 'ok' || outcome.status === 'needs_review')
          ? {
              status: outcome.status,
              category: outcome.result.category,
              priority: outcome.result.priority,
              intent: outcome.result.intent,
              summary: outcome.result.summary,
              suggestedNextAction: outcome.result.suggestedNextAction,
              confidence: outcome.result.confidence,
              reviewRequired: outcome.reviewRequired,
              reviewReasons: outcome.reviewReasons,
            }
          : outcome
            ? {
                status: outcome.status,
                category: 'other',
                priority: outcome.status === 'rejected_security' ? 'high' : 'normal',
                intent: 'other',
                summary: outcome.reviewReasons.join(' '),
                suggestedNextAction: 'review_required',
                confidence: null,
                reviewRequired: true,
                reviewReasons: outcome.reviewReasons,
              }
            : {
                status: 'not_analyzed',
                category: 'other',
                priority: scan.suspicious ? 'high' : 'normal',
                intent: 'other',
                summary: 'Not analyzed yet — click Sync to analyze this message.',
                suggestedNextAction: 'review_required',
                confidence: null,
                reviewRequired: true,
                reviewReasons: ['Message has not been analyzed yet.'],
              };

      const warnings = Array.from(
        new Set([
          ...scan.matches,
          ...(persisted?.securityWarnings ?? []),
          ...(outcome?.status === 'rejected_security' ? outcome.matches : []),
        ]),
      );

      const extSync = draft ? syncByDraftId.get(draft.draftId) : undefined;

      items.push({
        id: msg.id,
        threadId: msg.threadId,
        from: msg.from,
        to: msg.to,
        subject: msg.subject,
        receivedAt: msg.receivedAt,
        preview: msg.body.slice(0, 160),
        labels: msg.labels,
        isUnread: msg.isUnread,
        attachmentCount: msg.attachments.length,
        bodyFormat: msg.bodyFormat,
        ai: aiSummary,
        securityWarnings: warnings,
        processingStatus: rec?.status ?? null,
        draft: draft
          ? {
              draftId: draft.draftId,
              status: draft.status,
              currentVersion: draft.currentVersion,
              approvedVersion: draft.approvedVersion,
              externalSyncStatus: extSync?.status ?? 'local_only',
            }
          : null,
      });
    }

    const q = filter.q?.trim().toLowerCase() ?? '';
    const cat = filter.category?.trim().toLowerCase() ?? '';
    const prio = filter.priority?.trim().toLowerCase() ?? '';

    return items.filter((item) => {
      if (cat && cat !== 'all' && item.ai.category.toLowerCase() !== cat) return false;
      if (prio && prio !== 'all' && item.ai.priority.toLowerCase() !== prio) return false;
      if (q) {
        const hay = `${item.id} ${item.from} ${item.subject} ${item.preview} ${item.ai.summary}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  /**
   * Read-only Inbox detail: reads 100% from SQLite snapshots & analyses.
   * NEVER calls `GmailMailboxProvider` or `EmailIntelligenceProvider`.
   */
  async getInboxMessage(messageId: string): Promise<DashboardMessageDetailResponse> {
    const message = this.snapshotStore.getMessage(messageId);
    if (!message) {
      throw new GmailProviderError({
        code: 'MESSAGE_NOT_FOUND',
        providerName: this.mailbox.provider.name,
        statusCode: 404,
        message: `Message "${messageId}" was not found in the local mailbox snapshot.`,
      });
    }

    const threadMessages = this.snapshotStore.getThreadMessages(message.threadId);
    const persistedAnalysis = this.snapshotStore.getAnalysis(message.id);
    const intelligence = persistedAnalysis?.outcome ?? fallbackNotAnalyzedOutcome();
    const scan = scanForInjection(message.subject, message.body, message.from);
    const triage = mapIntelligenceToTriageRecommendation(message, intelligence);
    const proposed = triage?.suggestedAction ?? 'flag_for_review';
    const policyPreview = evaluateAction(message, triage, proposed);
    const processingRecord = this.store.getByIdempotencyKey(computeIdempotencyKey(message)) ?? null;
    const draftBundle = this.draftService.getDraftBySourceEmail(message.id);
    const externalSync = draftBundle
      ? toExternalDraftStatusSummary(this.externalDraftLedger.getLatestSyncForDraft(draftBundle.draft.draftId))
      : null;

    return {
      message,
      threadMessages: threadMessages.length > 0 ? threadMessages : [message],
      intelligence,
      advisoryNotice: AI_ADVISORY_NOTICE,
      securityWarnings: scan.matches,
      policyPreview,
      processingRecord,
      draft: draftBundle?.draft ?? null,
      externalSync,
    };
  }

  /**
   * Read-only AI Analyses list: reads 100% from SQLite snapshots & persisted analyses.
   * NEVER calls `GmailMailboxProvider` or `EmailIntelligenceProvider`.
   */
  async listAiAnalyses(filter: {
    category?: string;
    priority?: string;
    reviewOnly?: boolean;
  } = {}): Promise<DashboardAiAnalysisItem[]> {
    const messages = this.snapshotStore.listMessages(500);
    const analysesById = this.snapshotStore.listAnalysesMap();
    const draftsByEmailId = new Map(this.draftService.listDrafts({ limit: 500 }).map((d) => [d.sourceEmailId, d]));

    const items: DashboardAiAnalysisItem[] = [];
    for (const msg of messages) {
      const persisted = analysesById.get(msg.id);
      const outcome = persisted?.outcome ?? fallbackNotAnalyzedOutcome();
      const scan = scanForInjection(msg.subject, msg.body, msg.from);
      const draft = draftsByEmailId.get(msg.id);

      const category = outcome.status === 'ok' || outcome.status === 'needs_review' ? outcome.result.category : 'other';
      const priority =
        outcome.status === 'ok' || outcome.status === 'needs_review'
          ? outcome.result.priority
          : outcome.status === 'rejected_security'
            ? 'high'
            : 'normal';

      if (filter.category && filter.category !== 'all' && category !== filter.category) continue;
      if (filter.priority && filter.priority !== 'all' && priority !== filter.priority) continue;
      if (filter.reviewOnly && !outcome.reviewRequired && scan.matches.length === 0) continue;

      items.push({
        messageId: msg.id,
        threadId: msg.threadId,
        from: msg.from,
        subject: msg.subject,
        receivedAt: msg.receivedAt,
        outcome,
        securityWarnings: scan.matches,
        advisoryNotice: AI_ADVISORY_NOTICE,
        draftStatus: draft?.status ?? null,
        draftId: draft?.draftId ?? null,
      });
    }
    return items;
  }

  /**
   * Explicit mailbox sync (`POST /api/inbox/sync`):
   * Syncs & processes messages through the pipeline AND updates persistent SQLite snapshots & analyses.
   */
  async syncMockInbox(): Promise<{ syncResult: GmailSyncResult; snapshotStatus: PersistedMailboxSyncState }> {
    const syncResult = await this.mailbox.syncAndProcessInbox();
    const snapshotStatus = await this.refreshMailboxSnapshot({ analyze: true });
    return { syncResult, snapshotStatus };
  }

  listDrafts(status?: DraftStatus): DashboardDraftSummary[] {
    const drafts = this.draftService.listDrafts(status ? { status, limit: 200 } : { limit: 200 });
    const syncMap = this.externalDraftLedger.listLatestSyncByDraftMap();
    return drafts.map((d) => ({
      ...d,
      externalSync: toExternalDraftStatusSummary(syncMap.get(d.draftId)),
    }));
  }

  /**
   * Read-only Draft detail: reads strictly from SQLite draft store, external-sync ledger,
   * and persisted mailbox snapshots. Surfaces explicit warnings instead of silently
   * swallowing missing source/thread data.
   */
  async getDraftDetail(draftId: string): Promise<DashboardDraftDetailResponse> {
    const bundle = this.draftService.getDraft(draftId);
    if (!bundle) {
      throw new DraftWorkflowError('DRAFT_NOT_FOUND', `Draft "${draftId}" not found.`);
    }

    const externalSync = toExternalDraftStatusSummary(
      this.externalDraftLedger.getSyncForVersion(bundle.draft.draftId, bundle.currentVersion.versionNumber) ??
        this.externalDraftLedger.getLatestSyncForDraft(bundle.draft.draftId),
    );

    const sourceEmail = this.snapshotStore.getMessage(bundle.draft.sourceEmailId);
    let threadContext: NormalizedGmailMessage[] = [];
    let intelligence: EmailIntelligenceOutcome | null = null;
    let sourceEmailWarning: string | null = null;
    let threadContextWarning: string | null = null;

    if (sourceEmail) {
      const threadMsgs = this.snapshotStore.getThreadMessages(sourceEmail.threadId);
      threadContext = threadMsgs.filter((m) => m.id !== sourceEmail.id);
      if (bundle.draft.sourceThreadId && threadMsgs.length === 0) {
        threadContextWarning = 'Thread snapshot is currently unavailable; run an inbox sync to refresh thread context.';
      }
      intelligence = this.snapshotStore.getAnalysis(sourceEmail.id)?.outcome ?? null;
    } else {
      sourceEmailWarning =
        `Source message "${bundle.draft.sourceEmailId}" is not present in the local mailbox snapshot ` +
        '(it may have originated from CLI sample data or has not been synced yet).';
    }

    return {
      bundle,
      sourceEmail,
      threadContext,
      intelligence,
      externalSync,
      sourceEmailWarning,
      threadContextWarning,
      localOnlyNotice: LOCAL_DRAFT_NOTICE,
    };
  }

  private async resolveMessageAndAnalysisForWrite(messageId: string): Promise<{
    msg: NormalizedGmailMessage;
    priorContext: DraftThreadContextMessage[];
    intelligenceOutcome: EmailIntelligenceOutcome;
  }> {
    let msg = this.snapshotStore.getMessage(messageId);
    if (!msg) {
      msg = await this.mailbox.fetchMessage(messageId);
      this.snapshotStore.upsertMessagesBatch([msg]);
    }
    const threadMsgs = this.snapshotStore.getThreadMessages(msg.threadId);
    const priorContext: DraftThreadContextMessage[] = threadMsgs
      .filter((m) => m.id !== msg!.id)
      .map((m) => ({
        id: m.id,
        from: m.from,
        subject: m.subject,
        body: m.body,
        receivedAt: m.receivedAt,
      }));

    let persisted = this.snapshotStore.getAnalysis(msg.id);
    if (!persisted) {
      const outcome = await this.intelligence.analyze(msg, `dash-ai-${msg.id}`);
      const scan = scanForInjection(msg.subject, msg.body, msg.from);
      const warnings = [
        ...scan.matches,
        ...(outcome.status === 'rejected_security' ? outcome.matches.filter((m) => !scan.matches.includes(m)) : []),
      ];
      this.snapshotStore.upsertAnalysis(msg.id, computeContentHash(msg), outcome, warnings);
      persisted = this.snapshotStore.getAnalysis(msg.id);
    }

    return {
      msg,
      priorContext,
      intelligenceOutcome: persisted!.outcome,
    };
  }

  async generateDraftForMessage(messageId: string): Promise<GenerateDraftOutcome> {
    const { msg, priorContext, intelligenceOutcome } = await this.resolveMessageAndAnalysisForWrite(messageId);
    return this.draftService.generateDraft({
      email: msg,
      threadId: msg.threadId,
      threadContext: priorContext,
      intelligenceOutcome,
      sourceIdempotencyKey: computeIdempotencyKey(msg),
    });
  }

  async generateDraftsForMockInbox(): Promise<{
    created: number;
    duplicates: number;
    reviewRequired: number;
    failed: number;
    results: Array<{ messageId: string; outcome: GenerateDraftOutcome['outcome']; draftId?: string; reason?: string }>;
  }> {
    let messages = this.snapshotStore.listMessages(500);
    if (messages.length === 0 && this.mailbox.provider.mode === 'mock') {
      await this.refreshMailboxSnapshot({ analyze: true });
      messages = this.snapshotStore.listMessages(500);
    }

    let created = 0;
    let duplicates = 0;
    let reviewRequired = 0;
    let failed = 0;
    const results: Array<{
      messageId: string;
      outcome: GenerateDraftOutcome['outcome'];
      draftId?: string;
      reason?: string;
    }> = [];

    for (const msg of messages) {
      const outcome = await this.generateDraftForMessage(msg.id);
      if (outcome.outcome === 'created') {
        created++;
        results.push({ messageId: msg.id, outcome: 'created', draftId: outcome.bundle.draft.draftId });
      } else if (outcome.outcome === 'duplicate') {
        duplicates++;
        results.push({
          messageId: msg.id,
          outcome: 'duplicate',
          draftId: outcome.bundle.draft.draftId,
          reason: outcome.reason,
        });
      } else if (outcome.outcome === 'review_required') {
        reviewRequired++;
        results.push({ messageId: msg.id, outcome: 'review_required', reason: outcome.reasons.join(' ') });
      } else {
        failed++;
        results.push({ messageId: msg.id, outcome: 'failed', reason: outcome.error });
      }
    }
    return { created, duplicates, reviewRequired, failed, results };
  }

  approveDraft(
    draftId: string,
    payload: {
      versionNumber: number;
      expectedContentHash: string;
      actor: string;
      expectedLockVersion?: number;
    },
  ) {
    return this.draftService.approveDraft({
      draftId,
      versionNumber: payload.versionNumber,
      expectedContentHash: payload.expectedContentHash,
      actor: payload.actor,
      expectedLockVersion: payload.expectedLockVersion,
    });
  }

  rejectDraft(
    draftId: string,
    payload: {
      versionNumber: number;
      actor: string;
      reason?: string;
      expectedLockVersion?: number;
    },
  ) {
    return this.draftService.rejectDraft({
      draftId,
      versionNumber: payload.versionNumber,
      actor: payload.actor,
      reason: payload.reason,
      expectedLockVersion: payload.expectedLockVersion,
    });
  }

  async requestAndOptionallyGenerateRevision(
    draftId: string,
    payload: {
      versionNumber: number;
      actor: string;
      instructions: string;
      expectedLockVersion?: number;
      generateNow?: boolean;
    },
  ): Promise<{
    revisionRequest: ReturnType<EmailDraftingService['requestRevision']>;
    generated?: GenerateDraftOutcome;
  }> {
    const revisionRequest = this.draftService.requestRevision({
      draftId,
      versionNumber: payload.versionNumber,
      actor: payload.actor,
      instructions: payload.instructions,
      expectedLockVersion: payload.expectedLockVersion,
    });

    if (payload.generateNow === false) {
      return { revisionRequest };
    }

    const generated = await this.generateRevisionForDraft(draftId);
    return { revisionRequest, generated };
  }

  async generateRevisionForDraft(draftId: string): Promise<GenerateDraftOutcome> {
    const bundle = this.draftService.getDraft(draftId);
    if (!bundle) {
      throw new DraftWorkflowError('DRAFT_NOT_FOUND', `Draft "${draftId}" not found.`);
    }
    const { msg, priorContext, intelligenceOutcome } = await this.resolveMessageAndAnalysisForWrite(
      bundle.draft.sourceEmailId,
    );
    return this.draftService.generateRevision({
      draftId,
      sourceEmail: msg,
      threadContext: priorContext,
      intelligenceOutcome,
    });
  }

  listApprovalHistory(limit = 150): DraftDecisionHistoryEntry[] {
    return this.draftService.listAllDecisions(limit);
  }

  listAuditLogs(filter: { eventType?: string; scope?: AuditLogScope; limit?: number } = {}): AuditEvent[] {
    const scope = filter.scope ?? 'all';
    const rawLimit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) ? filter.limit : 150;
    const boundedLimit = Math.min(Math.max(Math.floor(rawLimit), 1), 500);
    const events = this.store.listAuditEvents({ limit: 500, order: 'desc' });
    const exactType = filter.eventType?.trim() || '';

    return events
      .filter((ev) => {
        if (exactType && exactType !== 'all' && ev.eventType !== exactType) return false;
        return matchesAuditScope(ev.eventType, scope);
      })
      .slice(0, boundedLimit);
  }

  async getSettings(): Promise<DashboardSettingsResponse> {
    const oauthStatus = await this.mailbox.getAuthStatus();
    const snapshotStatus = this.snapshotStore.getSyncState();
    const isMock = this.mailbox.provider.mode === 'mock' && this.aiProvider.mode === 'mock';
    const aiStatus = describeAiProviderStatus(this.aiProvider, this.runtimeConfig);

    const statusNotice = isMock
      ? 'Offline local simulation mode. Real Gmail API, Google OAuth, and external LLM integrations are not connected.'
      : this.mailbox.provider.mode === 'mock'
        ? `${aiStatus.statusLabel} (${aiStatus.model}) with offline sample emails. Real Gmail is not connected and emails are never sent.`
        : 'Live provider configured under DRY_RUN safety guard; email sending remains permanently disabled.';

    return {
      appName: 'Hazel MailOps — Local Operations Dashboard',
      appVersion: this.appVersion,
      nodeVersion: process.version,
      bindHost: '127.0.0.1',
      dryRun: this.runtimeConfig.dryRun,
      allowExternalWrites: this.runtimeConfig.allowExternalWrites,
      gmailProviderName: this.mailbox.provider.name,
      gmailProviderMode: this.mailbox.provider.mode,
      gmailReadOnly: this.mailbox.provider.capabilities.readOnly,
      aiProviderName: this.aiProvider.name,
      aiProviderMode: this.aiProvider.mode,
      aiStatus,
      simulationMode: isMock || this.runtimeConfig.dryRun,
      emailSendingEnabled: false,
      realIntegrationsConnected: !isMock,
      databaseLocationDisplay: this.dbLocationDisplay,
      oauthStatus,
      snapshotStatus,
      statusNotice,
    };
  }
}
