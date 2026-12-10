/**
 * Local Operations Dashboard Service.
 *
 * Thin, zero-duplication orchestration layer over existing Hazel MailOps services:
 *  - `SqliteMailOpsStore` (single SQLite DB + unified audit log)
 *  - `EmailOperationsPipeline` (HazelJS AgentRuntime + deterministic policy gate)
 *  - `GmailMailboxService` + `MockGmailProvider` (strictly read-only mock mailbox)
 *  - `EmailIntelligenceService` + `MockEmailIntelligenceProvider` (offline mock AI)
 *  - `EmailDraftingService` (strict draft validation, versioning, and explicit human approval)
 *
 * Never duplicates approval logic, never writes directly to SQLite draft tables,
 * never sends emails, and never exposes credentials or raw environment variables.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  EmailIntelligenceService,
  mapIntelligenceToTriageRecommendation,
} from '../ai/intelligence-service';
import { MockEmailIntelligenceProvider } from '../ai/mock-provider';
import type { EmailIntelligenceConfig, EmailIntelligenceOutcome } from '../ai/types';
import type { ApprovalProvider } from '../approval/approval';
import { EmailDraftingService } from '../drafts/draft-service';
import {
  DraftWorkflowError,
  type DraftDecisionHistoryEntry,
  type DraftRecord,
  type DraftStatus,
  type DraftThreadContextMessage,
  type GenerateDraftOutcome,
} from '../drafts/types';
import { GmailMailboxService } from '../gmail/mailbox-service';
import { MockGmailProvider } from '../gmail/mock-provider';
import type { GmailSyncResult, NormalizedGmailMessage } from '../gmail/types';
import { computeIdempotencyKey } from '../persistence/redact';
import { DEFAULT_DB_PATH, SqliteMailOpsStore } from '../persistence/sqlite-store';
import type { AuditEvent, AuditEventType } from '../persistence/types';
import { EmailOperationsPipeline } from '../pipeline/pipeline';
import { scanForInjection } from '../policy/injection';
import { evaluateAction } from '../policy/policy-gate';
import type {
  AuditLogScope,
  DashboardAiAnalysisItem,
  DashboardDraftDetailResponse,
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
      eventType === 'draft_approval_blocked'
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
      eventType === 'draft_approval_blocked'
    );
  }
  return true;
}

export interface DashboardServiceOptions {
  /** Path to SQLite file or `:memory:`. Ignored if `store` is injected. */
  dbPath?: string;
  /** Optional injected store (caller owns lifecycle if provided). */
  store?: SqliteMailOpsStore;
  /** Optional injected mock Gmail provider (for tests). */
  gmailProvider?: MockGmailProvider;
  /** Optional injected mock AI provider (for tests). */
  aiProvider?: MockEmailIntelligenceProvider;
  /** Optional AI intelligence config overrides. */
  aiConfig?: Partial<EmailIntelligenceConfig>;
}

export class DashboardService {
  readonly store: SqliteMailOpsStore;
  readonly pipeline: EmailOperationsPipeline;
  readonly mailbox: GmailMailboxService;
  readonly aiProvider: MockEmailIntelligenceProvider;
  readonly intelligence: EmailIntelligenceService;
  readonly draftService: EmailDraftingService;

  private readonly ownsStore: boolean;
  private readonly dbLocationDisplay: string;
  private readonly appVersion: string;
  private readonly analysisCache = new Map<string, EmailIntelligenceOutcome>();

  constructor(opts: DashboardServiceOptions = {}) {
    if (opts.store) {
      this.store = opts.store;
      this.ownsStore = false;
      this.dbLocationDisplay = formatSafeDbLocation(opts.dbPath ?? ':memory:');
    } else {
      const targetPath = opts.dbPath?.trim() || DEFAULT_DB_PATH;
      this.store = new SqliteMailOpsStore(targetPath);
      this.ownsStore = true;
      this.dbLocationDisplay = formatSafeDbLocation(targetPath);
    }

    this.aiProvider = opts.aiProvider ?? new MockEmailIntelligenceProvider();
    this.intelligence = new EmailIntelligenceService(this.aiProvider, opts.aiConfig);
    this.pipeline = new EmailOperationsPipeline({
      approval: new DeferredDashboardApprovalProvider(),
      store: this.store,
      intelligence: this.intelligence,
    });

    const gmailProvider = opts.gmailProvider ?? new MockGmailProvider();
    this.mailbox = new GmailMailboxService({
      provider: gmailProvider,
      pipeline: this.pipeline,
      config: { pageSize: 25, maxPages: 10, maxMessages: 100, retryBaseDelayMs: 5 },
    });

    this.draftService = new EmailDraftingService({
      store: this.store,
      aiProvider: this.aiProvider,
      intelligenceService: this.intelligence,
    });

    this.appVersion = readPackageVersion();

    // Run startup crash recovery on both processing runs and stranded drafts
    this.store.recoverInterruptedRuns();
    this.draftService.recoverIncompleteDrafts();
  }

  close(): void {
    if (this.ownsStore) {
      this.store.close();
    }
  }

  private async fetchAllMockMessages(): Promise<NormalizedGmailMessage[]> {
    const messages: NormalizedGmailMessage[] = [];
    const seen = new Set<string>();
    let pageToken: string | undefined;

    for (let page = 0; page < 10; page++) {
      const res = await this.mailbox.listInboxPage({ maxResults: 25, pageToken });
      for (const ref of res.messages) {
        if (seen.has(ref.id)) continue;
        seen.add(ref.id);
        messages.push(await this.mailbox.fetchMessage(ref.id));
      }
      if (!res.nextPageToken) break;
      pageToken = res.nextPageToken;
    }
    return messages;
  }

  private async getAnalysisForMessage(msg: NormalizedGmailMessage): Promise<EmailIntelligenceOutcome> {
    const cached = this.analysisCache.get(msg.id);
    if (cached) return cached;
    const outcome = await this.intelligence.analyze(msg, `dash-ai-${msg.id}`);
    this.analysisCache.set(msg.id, outcome);
    return outcome;
  }

  private async getThreadContextForMessage(msg: NormalizedGmailMessage): Promise<{
    allThreadMessages: NormalizedGmailMessage[];
    priorContext: DraftThreadContextMessage[];
  }> {
    try {
      const thread = await this.mailbox.fetchThread(msg.threadId);
      const priorContext: DraftThreadContextMessage[] = thread.messages
        .filter((m) => m.id !== msg.id)
        .map((m) => ({
          id: m.id,
          from: m.from,
          subject: m.subject,
          body: m.body,
          receivedAt: m.receivedAt,
        }));
      return { allThreadMessages: thread.messages, priorContext };
    } catch {
      return { allThreadMessages: [msg], priorContext: [] };
    }
  }

  async getOverview(): Promise<DashboardOverviewResponse> {
    const [messages, mailboxMeta] = await Promise.all([
      this.fetchAllMockMessages(),
      this.mailbox.getMailboxMetadata(),
    ]);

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

    return {
      mode: {
        gmailProvider: this.mailbox.provider.name,
        gmailMode: 'mock',
        gmailReadOnly: true,
        aiProvider: this.aiProvider.name,
        aiMode: 'mock',
        simulationMode: true,
        emailSendingEnabled: false,
        realIntegrationsConnected: false,
      },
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
      recentActivity: allAudit.slice(0, 15),
    };
  }

  async listInbox(filter: { q?: string; category?: string; priority?: string } = {}): Promise<DashboardInboxItem[]> {
    const messages = await this.fetchAllMockMessages();
    const recordsByEmailId = new Map(this.store.listRecords({ limit: 500 }).map((r) => [r.emailId, r]));
    const draftsByEmailId = new Map(this.draftService.listDrafts({ limit: 500 }).map((d) => [d.sourceEmailId, d]));

    const items: DashboardInboxItem[] = [];
    for (const msg of messages) {
      const outcome = await this.getAnalysisForMessage(msg);
      const scan = scanForInjection(msg.subject, msg.body, msg.from);
      const rec = recordsByEmailId.get(msg.id);
      const draft = draftsByEmailId.get(msg.id);

      const aiSummary =
        outcome.status === 'ok' || outcome.status === 'needs_review'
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
          : {
              status: outcome.status,
              category: 'other',
              priority: outcome.status === 'rejected_security' ? 'high' : 'normal',
              intent: 'other',
              summary: outcome.reviewReasons.join(' '),
              suggestedNextAction: 'review_required',
              confidence: null,
              reviewRequired: true,
              reviewReasons: outcome.reviewReasons,
            };

      const warnings = [
        ...scan.matches,
        ...(outcome.status === 'rejected_security' ? outcome.matches.filter((m) => !scan.matches.includes(m)) : []),
      ];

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

  async getInboxMessage(messageId: string): Promise<DashboardMessageDetailResponse> {
    const message = await this.mailbox.fetchMessage(messageId);
    const { allThreadMessages } = await this.getThreadContextForMessage(message);
    const intelligence = await this.getAnalysisForMessage(message);
    const scan = scanForInjection(message.subject, message.body, message.from);
    const triage = mapIntelligenceToTriageRecommendation(message, intelligence);
    const proposed = triage?.suggestedAction ?? 'flag_for_review';
    const policyPreview = evaluateAction(message, triage, proposed);
    const processingRecord = this.store.getByIdempotencyKey(computeIdempotencyKey(message)) ?? null;
    const draftBundle = this.draftService.getDraftBySourceEmail(message.id);

    return {
      message,
      threadMessages: allThreadMessages,
      intelligence,
      advisoryNotice: AI_ADVISORY_NOTICE,
      securityWarnings: scan.matches,
      policyPreview,
      processingRecord,
      draft: draftBundle?.draft ?? null,
    };
  }

  async listAiAnalyses(filter: {
    category?: string;
    priority?: string;
    reviewOnly?: boolean;
  } = {}): Promise<DashboardAiAnalysisItem[]> {
    const messages = await this.fetchAllMockMessages();
    const draftsByEmailId = new Map(this.draftService.listDrafts({ limit: 500 }).map((d) => [d.sourceEmailId, d]));

    const items: DashboardAiAnalysisItem[] = [];
    for (const msg of messages) {
      const outcome = await this.getAnalysisForMessage(msg);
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

  async syncMockInbox(): Promise<GmailSyncResult> {
    return this.mailbox.syncAndProcessInbox();
  }

  listDrafts(status?: DraftStatus): DraftRecord[] {
    return this.draftService.listDrafts(status ? { status, limit: 200 } : { limit: 200 });
  }

  async getDraftDetail(draftId: string): Promise<DashboardDraftDetailResponse> {
    const bundle = this.draftService.getDraft(draftId);
    if (!bundle) {
      throw new DraftWorkflowError('DRAFT_NOT_FOUND', `Draft "${draftId}" not found.`);
    }

    let sourceEmail: NormalizedGmailMessage | null = null;
    let threadContext: NormalizedGmailMessage[] = [];
    let intelligence: EmailIntelligenceOutcome | null = null;

    try {
      sourceEmail = await this.mailbox.fetchMessage(bundle.draft.sourceEmailId);
      const thread = await this.getThreadContextForMessage(sourceEmail);
      threadContext = thread.allThreadMessages.filter((m) => m.id !== sourceEmail!.id);
      intelligence = await this.getAnalysisForMessage(sourceEmail);
    } catch {
      /* Source email may originate from CLI sample emails outside mock Gmail fixtures */
    }

    return {
      bundle,
      sourceEmail,
      threadContext,
      intelligence,
      localOnlyNotice: LOCAL_DRAFT_NOTICE,
    };
  }

  async generateDraftForMessage(messageId: string): Promise<GenerateDraftOutcome> {
    const msg = await this.mailbox.fetchMessage(messageId);
    const { priorContext } = await this.getThreadContextForMessage(msg);
    const intelligenceOutcome = await this.getAnalysisForMessage(msg);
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
    const messages = await this.fetchAllMockMessages();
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
    const sourceMsg = await this.mailbox.fetchMessage(bundle.draft.sourceEmailId);
    const { priorContext } = await this.getThreadContextForMessage(sourceMsg);
    const intelligenceOutcome = await this.getAnalysisForMessage(sourceMsg);
    return this.draftService.generateRevision({
      draftId,
      sourceEmail: sourceMsg,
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
    return {
      appName: 'Hazel MailOps — Local Operations Dashboard',
      appVersion: this.appVersion,
      nodeVersion: process.version,
      bindHost: '127.0.0.1',
      gmailProviderName: this.mailbox.provider.name,
      gmailProviderMode: 'mock',
      gmailReadOnly: true,
      aiProviderName: this.aiProvider.name,
      aiProviderMode: 'mock',
      simulationMode: true,
      emailSendingEnabled: false,
      realIntegrationsConnected: false,
      databaseLocationDisplay: this.dbLocationDisplay,
      oauthStatus,
      statusNotice:
        'Offline local simulation mode. Real Gmail API, Google OAuth, and external LLM integrations are not connected in Phase 6.',
    };
  }
}
