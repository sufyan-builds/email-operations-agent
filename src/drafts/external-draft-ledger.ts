/**
 * Persistent External-Draft Idempotency Ledger & Atomic Pre-Write Approval Revalidation.
 *
 * Purpose (Phase 7B-0 Track F):
 *  - Establishes the authoritative security and idempotency boundary between local
 *    human draft approval and any future Gmail draft publisher.
 *  - Enforces the centralized `assertExternalWriteAllowed(runtimeConfig, 'create_gmail_draft')`
 *    guard BEFORE touching the database or any future provider.
 *  - Isolates future external draft creation from legacy pipeline / static / mock approval
 *    providers (only an explicit, verified human `draft_decisions` row bound to the exact
 *    immutable `(versionNumber, contentHash)` snapshot is accepted).
 *  - Uses SQLite `BEGIN IMMEDIATE` transactions + `UNIQUE(draft_id, version_number)` and
 *    `UNIQUE(idempotency_key)` so concurrent workers cannot both claim or publish the same
 *    approved version.
 *  - Distinguishes retryable failures (`sync_failed`) from ambiguous timeout/crash outcomes
 *    (`sync_uncertain`), preventing blind retries from creating duplicate Gmail drafts.
 *
 * CRITICAL: This module performs ZERO Gmail API requests, ZERO draft publishing, and ZERO
 * email sending. It is strictly the local persistence, revalidation, and idempotency guard.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import {
  assertExternalWriteAllowed,
  type RuntimeSafetyConfig,
} from '../config/runtime-config';
import { redactSensitiveText } from '../persistence/redact';
import type { SqliteMailOpsStore } from '../persistence/sqlite-store';
import { scanForInjection } from '../policy/injection';
import type { Email } from '../types';
import { DraftWorkflowError } from './types';
import {
  computeDraftContentHash,
  extractEmailAddress,
  isValidHumanActor,
} from './validation';

export type ExternalDraftSyncStatus =
  | 'local_only'
  | 'claiming'
  | 'gmail_draft_created'
  | 'sync_failed'
  | 'sync_uncertain';

export type PersistedExternalSyncStatus = Exclude<ExternalDraftSyncStatus, 'local_only'>;

export interface ExternalDraftSyncRecord {
  syncId: string;
  draftId: string;
  versionNumber: number;
  contentHash: string;
  idempotencyKey: string;
  status: PersistedExternalSyncStatus;
  externalDraftId: string | null;
  externalMessageId: string | null;
  claimOwner: string | null;
  claimToken: string | null;
  attemptCount: number;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  syncedAt: string | null;
}

export interface ExternalDraftStatusSummary {
  status: ExternalDraftSyncStatus;
  versionNumber: number | null;
  externalDraftId: string | null;
  attemptCount: number;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  syncedAt: string | null;
  updatedAt: string | null;
}

export type ExternalApprovalSource = 'human_draft_decision' | 'static_demo' | 'legacy_pipeline' | 'auto';

export interface ClaimApprovedDraftForExternalSyncInput {
  draftId: string;
  versionNumber: number;
  expectedContentHash: string;
  expectedLockVersion?: number;
  /** Must strictly be `'human_draft_decision'`; legacy/static/mock approval paths are rejected. */
  approvalSource: ExternalApprovalSource;
  /** Worker/caller identifier claiming exclusive publication rights for this version. */
  workerId: string;
  /** Active runtime safety configuration (enforces `DRY_RUN`, `allowExternalWrites`, no sending). */
  runtimeConfig: Pick<RuntimeSafetyConfig, 'dryRun' | 'allowExternalWrites' | 'allowEmailSending' | 'gmailProvider'>;
  /** Must be `true` only when a future verified live draft adapter is actually registered. */
  liveWriteAdapterAvailable?: boolean;
  /** Optional source email for strict recipient-to-sender revalidation. */
  sourceEmail?: Email;
  /** Explicitly allow retrying a previously `sync_failed` record (never bypasses `sync_uncertain`). */
  allowRetry?: boolean;
}

export type ClaimApprovedDraftForExternalSyncResult =
  | {
      outcome: 'claimed';
      record: ExternalDraftSyncRecord;
      claimToken: string;
      approvedPayload: {
        draftId: string;
        versionNumber: number;
        contentHash: string;
        recipient: string;
        subject: string;
        body: string;
        approvedBy: string;
        approvedAt: string;
      };
    }
  | {
      outcome: 'already_synced';
      record: ExternalDraftSyncRecord;
      reason: string;
    }
  | {
      outcome: 'already_claimed';
      record: ExternalDraftSyncRecord;
      reason: string;
    }
  | {
      outcome: 'reconciliation_required';
      record: ExternalDraftSyncRecord;
      reason: string;
    }
  | {
      outcome: 'retry_required';
      record: ExternalDraftSyncRecord;
      reason: string;
    };

const EXTERNAL_LEDGER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS draft_external_sync (
  sync_id             TEXT PRIMARY KEY,
  draft_id            TEXT NOT NULL,
  version_number      INTEGER NOT NULL CHECK (version_number >= 1),
  content_hash        TEXT NOT NULL,
  idempotency_key     TEXT NOT NULL UNIQUE,
  status              TEXT NOT NULL CHECK (status IN ('claiming', 'gmail_draft_created', 'sync_failed', 'sync_uncertain')),
  external_draft_id   TEXT,
  external_message_id TEXT,
  claim_owner         TEXT,
  claim_token         TEXT,
  attempt_count       INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  last_error_code     TEXT,
  last_error_message  TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  synced_at           TEXT,
  UNIQUE (draft_id, version_number),
  FOREIGN KEY (draft_id) REFERENCES drafts(draft_id)
);

CREATE INDEX IF NOT EXISTS idx_draft_external_sync_status
  ON draft_external_sync (status, updated_at DESC);
`;

type SqlRow = Record<string, SQLOutputValue>;

function rowToSyncRecord(row: SqlRow): ExternalDraftSyncRecord {
  return {
    syncId: String(row.sync_id),
    draftId: String(row.draft_id),
    versionNumber: Number(row.version_number),
    contentHash: String(row.content_hash),
    idempotencyKey: String(row.idempotency_key),
    status: String(row.status) as PersistedExternalSyncStatus,
    externalDraftId: row.external_draft_id == null ? null : String(row.external_draft_id),
    externalMessageId: row.external_message_id == null ? null : String(row.external_message_id),
    claimOwner: row.claim_owner == null ? null : String(row.claim_owner),
    claimToken: row.claim_token == null ? null : String(row.claim_token),
    attemptCount: Number(row.attempt_count),
    lastErrorCode: row.last_error_code == null ? null : String(row.last_error_code),
    lastErrorMessage: row.last_error_message == null ? null : String(row.last_error_message),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    syncedAt: row.synced_at == null ? null : String(row.synced_at),
  };
}

export function computeExternalDraftIdempotencyKey(
  draftId: string,
  versionNumber: number,
  contentHash: string,
): string {
  return `gmail-draft:${draftId}:v${versionNumber}:${contentHash}`;
}

export function toExternalDraftStatusSummary(
  record: ExternalDraftSyncRecord | null | undefined,
): ExternalDraftStatusSummary {
  if (!record) {
    return {
      status: 'local_only',
      versionNumber: null,
      externalDraftId: null,
      attemptCount: 0,
      lastErrorCode: null,
      lastErrorMessage: null,
      syncedAt: null,
      updatedAt: null,
    };
  }
  return {
    status: record.status,
    versionNumber: record.versionNumber,
    externalDraftId: record.externalDraftId,
    attemptCount: record.attemptCount,
    lastErrorCode: record.lastErrorCode,
    lastErrorMessage: record.lastErrorMessage,
    syncedAt: record.syncedAt,
    updatedAt: record.updatedAt,
  };
}

const NOREPLY_RE = /^(no-?reply|donotreply|do-not-reply|mailer-daemon|postmaster|bounces?)@/i;

export class SqliteExternalDraftLedger {
  private readonly mailOpsStore: SqliteMailOpsStore;
  private readonly db: DatabaseSync;

  constructor(mailOpsStore: SqliteMailOpsStore) {
    this.mailOpsStore = mailOpsStore;
    this.db = mailOpsStore.getDatabaseConnection();
    this.db.exec(EXTERNAL_LEDGER_SCHEMA_SQL);
  }

  private inImmediateTransaction<T>(fn: () => T): T {
    this.mailOpsStore.getDatabaseConnection();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const value = fn();
      this.db.exec('COMMIT;');
      return value;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        /* best-effort rollback */
      }
      throw err;
    }
  }

  private appendLedgerAudit(input: {
    draftId: string;
    emailId: string;
    attempt: number;
    eventType:
      | 'draft_external_claim_started'
      | 'draft_external_claim_blocked'
      | 'draft_external_sync_succeeded'
      | 'draft_external_sync_failed'
      | 'draft_external_sync_uncertain'
      | 'draft_external_claim_recovered';
    outcome: string;
    details: Record<string, unknown>;
  }): void {
    this.mailOpsStore.appendAuditEvent({
      idempotencyKey: null,
      runId: input.draftId,
      emailId: input.emailId,
      attempt: Math.max(1, input.attempt),
      eventType: input.eventType,
      outcome: input.outcome,
      details: input.details,
    });
  }

  /**
   * Atomically enforces the centralized runtime safety guard, isolates against legacy/static
   * approval paths, revalidates the immutable approved draft version & SHA-256 content hash,
   * and claims exclusive publication rights in SQLite (`BEGIN IMMEDIATE` + `UNIQUE`).
   */
  claimApprovedDraftForExternalSync(
    input: ClaimApprovedDraftForExternalSyncInput,
  ): ClaimApprovedDraftForExternalSyncResult {
    // 1. Centralized runtime fail-safe guard (DRY_RUN, ALLOW_EXTERNAL_WRITES, no sending, mock-only block)
    assertExternalWriteAllowed(input.runtimeConfig, 'create_gmail_draft', {
      liveWriteAdapterAvailable: input.liveWriteAdapterAvailable,
    });

    // 2. Hard isolation from legacy/static/mock approval paths
    if (input.approvalSource !== 'human_draft_decision') {
      throw new DraftWorkflowError(
        'SECURITY_BLOCKED',
        `External draft publishing rejects approval source "${input.approvalSource}"; explicit human draft decision is required.`,
      );
    }

    const workerId = redactSensitiveText(input.workerId.trim(), 80);
    if (!workerId) {
      throw new DraftWorkflowError('VALIDATION_FAILED', 'workerId must be non-empty when claiming a draft.');
    }

    return this.inImmediateTransaction(() => {
      const draftRow = this.db.prepare('SELECT * FROM drafts WHERE draft_id = ?').get(input.draftId);
      if (!draftRow) {
        throw new DraftWorkflowError('DRAFT_NOT_FOUND', `Draft "${input.draftId}" not found.`);
      }

      const sourceEmailId = String(draftRow.source_email_id);
      const draftStatus = String(draftRow.status);
      const currentVersion = Number(draftRow.current_version);
      const approvedVersion = draftRow.approved_version == null ? null : Number(draftRow.approved_version);
      const lockVersion = Number(draftRow.lock_version);
      const hasBlockingWarning = Number(draftRow.has_blocking_warning) === 1;

      if (input.expectedLockVersion !== undefined && lockVersion !== input.expectedLockVersion) {
        throw new DraftWorkflowError(
          'CONCURRENT_MODIFICATION',
          `Draft "${input.draftId}" lock version changed (expected ${input.expectedLockVersion}, found ${lockVersion}).`,
        );
      }

      if (draftStatus !== 'approved' || approvedVersion !== input.versionNumber || currentVersion !== input.versionNumber) {
        throw new DraftWorkflowError(
          'INVALID_TRANSITION',
          `Draft "${input.draftId}" v${input.versionNumber} is not currently approved (status="${draftStatus}", current=v${currentVersion}, approved=${approvedVersion ?? 'none'}).`,
        );
      }

      if (hasBlockingWarning) {
        throw new DraftWorkflowError('SECURITY_BLOCKED', `Draft "${input.draftId}" has a blocking security warning.`);
      }

      const verRow = this.db
        .prepare('SELECT * FROM draft_versions WHERE draft_id = ? AND version_number = ?')
        .get(input.draftId, input.versionNumber);
      if (!verRow) {
        throw new DraftWorkflowError(
          'VERSION_NOT_FOUND',
          `Version v${input.versionNumber} of draft "${input.draftId}" was not found.`,
        );
      }

      const verStatus = String(verRow.status);
      const validationPassed = Number(verRow.validation_passed) === 1;
      const storedHash = String(verRow.content_hash);
      const recipient = String(verRow.recipient);
      const subject = String(verRow.subject);
      const body = String(verRow.body);

      if (verStatus !== 'approved' || !validationPassed) {
        throw new DraftWorkflowError(
          'SECURITY_BLOCKED',
          `Version v${input.versionNumber} failed approval or validation invariants (status="${verStatus}", validationPassed=${validationPassed}).`,
        );
      }

      // Recompute canonical SHA-256 hash to detect any post-approval DB tampering
      const recomputedHash = computeDraftContentHash(recipient, subject, body);
      if (recomputedHash !== storedHash || storedHash !== input.expectedContentHash.trim().toLowerCase()) {
        throw new DraftWorkflowError(
          'CONTENT_HASH_MISMATCH',
          `Content hash integrity check failed for draft "${input.draftId}" v${input.versionNumber}.`,
        );
      }

      // Independently verify immutable human approval record bound to exact version + hash
      const decisionRows = this.db
        .prepare(
          `SELECT * FROM draft_decisions
            WHERE draft_id = ?
              AND version_number = ?
              AND version_content_hash = ?
              AND decision = 'approved'
            ORDER BY id DESC`,
        )
        .all(input.draftId, input.versionNumber, storedHash);

      const validHumanDecision = decisionRows.find((r) => isValidHumanActor(String(r.actor)));
      if (!validHumanDecision) {
        throw new DraftWorkflowError(
          'SECURITY_BLOCKED',
          `No valid human approval record found for draft "${input.draftId}" v${input.versionNumber} hash ${storedHash.slice(0, 12)}.`,
        );
      }

      // Independently revalidate recipient, subject, and injection safety immediately pre-write
      if (/[\r\n\x00-\x1F\x7F]/.test(recipient) || /[\r\n\x00-\x1F\x7F]/.test(subject)) {
        throw new DraftWorkflowError(
          'SECURITY_BLOCKED',
          'Approved draft recipient or subject contains forbidden header-injection control characters.',
        );
      }
      const normalizedRecipient = extractEmailAddress(recipient);
      if (!normalizedRecipient || NOREPLY_RE.test(normalizedRecipient)) {
        throw new DraftWorkflowError('VALIDATION_FAILED', 'Approved draft recipient is missing, invalid, or no-reply.');
      }
      if (input.sourceEmail) {
        if (input.sourceEmail.id !== sourceEmailId) {
          throw new DraftWorkflowError(
            'SECURITY_BLOCKED',
            'Provided source email ID does not match the approved draft sourceEmailId.',
          );
        }
        const sourceAddr = extractEmailAddress(input.sourceEmail.from);
        if (!sourceAddr || sourceAddr !== normalizedRecipient) {
          throw new DraftWorkflowError(
            'SECURITY_BLOCKED',
            'Approved draft recipient no longer matches the source email sender.',
          );
        }
      }
      const draftScan = scanForInjection(subject, body, recipient);
      if (draftScan.suspicious) {
        throw new DraftWorkflowError(
          'SECURITY_BLOCKED',
          `Pre-write security scan detected disallowed patterns (${draftScan.matches.join(', ')}).`,
        );
      }

      // Check persistent idempotency ledger atomically under BEGIN IMMEDIATE
      const idempotencyKey = computeExternalDraftIdempotencyKey(input.draftId, input.versionNumber, storedHash);
      const existingRow = this.db
        .prepare('SELECT * FROM draft_external_sync WHERE draft_id = ? AND version_number = ?')
        .get(input.draftId, input.versionNumber);

      const now = new Date().toISOString();

      if (existingRow) {
        const existing = rowToSyncRecord(existingRow);
        if (existing.status === 'gmail_draft_created') {
          return {
            outcome: 'already_synced',
            record: existing,
            reason: `Approved version v${input.versionNumber} already synced as external draft "${existing.externalDraftId}".`,
          };
        }
        if (existing.status === 'claiming') {
          return {
            outcome: 'already_claimed',
            record: existing,
            reason: `Approved version v${input.versionNumber} is already claimed in flight by worker "${existing.claimOwner}".`,
          };
        }
        if (existing.status === 'sync_uncertain') {
          return {
            outcome: 'reconciliation_required',
            record: existing,
            reason: `Previous attempt ended in uncertain state (${existing.lastErrorCode ?? 'UNKNOWN'}); reconcile with remote mailbox before retrying to avoid duplicate drafts.`,
          };
        }
        if (existing.status === 'sync_failed' && !input.allowRetry) {
          return {
            outcome: 'retry_required',
            record: existing,
            reason: `Previous sync attempt failed (${existing.lastErrorCode ?? 'ERROR'}); pass allowRetry: true to retry safely.`,
          };
        }

        // Explicit safe retry from `sync_failed`
        const claimToken = `claim_${randomUUID()}`;
        const nextAttempt = existing.attemptCount + 1;
        this.db
          .prepare(
            `UPDATE draft_external_sync
                SET status = 'claiming',
                    claim_owner = ?,
                    claim_token = ?,
                    attempt_count = ?,
                    last_error_code = NULL,
                    last_error_message = NULL,
                    updated_at = ?
              WHERE sync_id = ?
                AND status = 'sync_failed'`,
          )
          .run(workerId, claimToken, nextAttempt, now, existing.syncId);

        const updatedRow = this.db
          .prepare('SELECT * FROM draft_external_sync WHERE sync_id = ?')
          .get(existing.syncId);
        if (!updatedRow) {
          throw new DraftWorkflowError('PERSISTENCE_ERROR', 'Failed to read reclaimed external sync row.');
        }
        const record = rowToSyncRecord(updatedRow);
        this.appendLedgerAudit({
          draftId: input.draftId,
          emailId: sourceEmailId,
          attempt: nextAttempt,
          eventType: 'draft_external_claim_started',
          outcome: 'reclaimed',
          details: {
            syncId: record.syncId,
            draftId: input.draftId,
            versionNumber: input.versionNumber,
            contentHash: storedHash,
            workerId,
            attemptCount: nextAttempt,
          },
        });
        return {
          outcome: 'claimed',
          record,
          claimToken,
          approvedPayload: {
            draftId: input.draftId,
            versionNumber: input.versionNumber,
            contentHash: storedHash,
            recipient: normalizedRecipient,
            subject,
            body,
            approvedBy: String(validHumanDecision.actor),
            approvedAt: String(validHumanDecision.decided_at),
          },
        };
      }

      // First claim for this approved (draft_id, version_number)
      const syncId = `extsync_${randomUUID()}`;
      const claimToken = `claim_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO draft_external_sync (
             sync_id, draft_id, version_number, content_hash, idempotency_key,
             status, claim_owner, claim_token, attempt_count, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'claiming', ?, ?, 1, ?, ?)`,
        )
        .run(syncId, input.draftId, input.versionNumber, storedHash, idempotencyKey, workerId, claimToken, now, now);

      const createdRow = this.db.prepare('SELECT * FROM draft_external_sync WHERE sync_id = ?').get(syncId);
      if (!createdRow) {
        throw new DraftWorkflowError('PERSISTENCE_ERROR', 'Failed to read newly inserted external sync row.');
      }
      const record = rowToSyncRecord(createdRow);
      this.appendLedgerAudit({
        draftId: input.draftId,
        emailId: sourceEmailId,
        attempt: 1,
        eventType: 'draft_external_claim_started',
        outcome: 'claimed',
        details: {
          syncId: record.syncId,
          draftId: input.draftId,
          versionNumber: input.versionNumber,
          contentHash: storedHash,
          workerId,
        },
      });
      return {
        outcome: 'claimed',
        record,
        claimToken,
        approvedPayload: {
          draftId: input.draftId,
          versionNumber: input.versionNumber,
          contentHash: storedHash,
          recipient: normalizedRecipient,
          subject,
          body,
          approvedBy: String(validHumanDecision.actor),
          approvedAt: String(validHumanDecision.decided_at),
        },
      };
    });
  }

  markExternalSyncSucceeded(params: {
    syncId: string;
    claimToken: string;
    externalDraftId: string;
    externalMessageId?: string | null;
  }): ExternalDraftSyncRecord {
    const extId = redactSensitiveText(params.externalDraftId.trim(), 120);
    if (!extId) {
      throw new DraftWorkflowError('VALIDATION_FAILED', 'externalDraftId is required.');
    }
    return this.inImmediateTransaction(() => {
      const existingRow = this.db.prepare('SELECT * FROM draft_external_sync WHERE sync_id = ?').get(params.syncId);
      if (!existingRow) {
        throw new DraftWorkflowError('DRAFT_NOT_FOUND', `External sync record "${params.syncId}" not found.`);
      }
      const existing = rowToSyncRecord(existingRow);
      if (existing.status !== 'claiming' || existing.claimToken !== params.claimToken) {
        throw new DraftWorkflowError(
          'CONCURRENT_MODIFICATION',
          `Claim token mismatch or invalid state ("${existing.status}") for sync "${params.syncId}".`,
        );
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE draft_external_sync
              SET status = 'gmail_draft_created',
                  external_draft_id = ?,
                  external_message_id = ?,
                  claim_token = NULL,
                  last_error_code = NULL,
                  last_error_message = NULL,
                  updated_at = ?,
                  synced_at = ?
            WHERE sync_id = ?
              AND claim_token = ?
              AND status = 'claiming'`,
        )
        .run(extId, params.externalMessageId ?? null, now, now, params.syncId, params.claimToken);

      const updated = rowToSyncRecord(
        this.db.prepare('SELECT * FROM draft_external_sync WHERE sync_id = ?').get(params.syncId)!,
      );
      const draftRow = this.db.prepare('SELECT source_email_id FROM drafts WHERE draft_id = ?').get(updated.draftId);
      this.appendLedgerAudit({
        draftId: updated.draftId,
        emailId: draftRow ? String(draftRow.source_email_id) : updated.draftId,
        attempt: updated.attemptCount,
        eventType: 'draft_external_sync_succeeded',
        outcome: 'gmail_draft_created',
        details: {
          syncId: updated.syncId,
          draftId: updated.draftId,
          versionNumber: updated.versionNumber,
          externalDraftId: updated.externalDraftId,
        },
      });
      return updated;
    });
  }

  markExternalSyncFailed(params: {
    syncId: string;
    claimToken: string;
    errorCode: string;
    errorMessage: string;
    /** Set true on ambiguous network timeouts where remote creation status is unknown. */
    uncertain?: boolean;
  }): ExternalDraftSyncRecord {
    return this.inImmediateTransaction(() => {
      const existingRow = this.db.prepare('SELECT * FROM draft_external_sync WHERE sync_id = ?').get(params.syncId);
      if (!existingRow) {
        throw new DraftWorkflowError('DRAFT_NOT_FOUND', `External sync record "${params.syncId}" not found.`);
      }
      const existing = rowToSyncRecord(existingRow);
      if (existing.status !== 'claiming' || existing.claimToken !== params.claimToken) {
        throw new DraftWorkflowError(
          'CONCURRENT_MODIFICATION',
          `Claim token mismatch or invalid state ("${existing.status}") for sync "${params.syncId}".`,
        );
      }

      const nextStatus: PersistedExternalSyncStatus = params.uncertain ? 'sync_uncertain' : 'sync_failed';
      const safeCode = redactSensitiveText(params.errorCode, 60) || 'EXTERNAL_SYNC_ERROR';
      const safeMsg = redactSensitiveText(params.errorMessage, 240);
      const now = new Date().toISOString();

      this.db
        .prepare(
          `UPDATE draft_external_sync
              SET status = ?,
                  claim_token = NULL,
                  last_error_code = ?,
                  last_error_message = ?,
                  updated_at = ?
            WHERE sync_id = ?
              AND claim_token = ?
              AND status = 'claiming'`,
        )
        .run(nextStatus, safeCode, safeMsg, now, params.syncId, params.claimToken);

      const updated = rowToSyncRecord(
        this.db.prepare('SELECT * FROM draft_external_sync WHERE sync_id = ?').get(params.syncId)!,
      );
      const draftRow = this.db.prepare('SELECT source_email_id FROM drafts WHERE draft_id = ?').get(updated.draftId);
      this.appendLedgerAudit({
        draftId: updated.draftId,
        emailId: draftRow ? String(draftRow.source_email_id) : updated.draftId,
        attempt: updated.attemptCount,
        eventType: params.uncertain ? 'draft_external_sync_uncertain' : 'draft_external_sync_failed',
        outcome: nextStatus,
        details: {
          syncId: updated.syncId,
          draftId: updated.draftId,
          versionNumber: updated.versionNumber,
          errorCode: safeCode,
          errorMessage: safeMsg,
        },
      });
      return updated;
    });
  }

  /**
   * Explicitly resolves a `sync_uncertain` record after remote reconciliation confirms
   * either the external draft ID (`gmail_draft_created`) or absence (`sync_failed`, safe to retry).
   */
  reconcileUncertainSync(params: {
    syncId: string;
    resolvedStatus: 'gmail_draft_created' | 'sync_failed';
    externalDraftId?: string;
    reason?: string;
  }): ExternalDraftSyncRecord {
    return this.inImmediateTransaction(() => {
      const existingRow = this.db.prepare('SELECT * FROM draft_external_sync WHERE sync_id = ?').get(params.syncId);
      if (!existingRow) {
        throw new DraftWorkflowError('DRAFT_NOT_FOUND', `External sync record "${params.syncId}" not found.`);
      }
      const existing = rowToSyncRecord(existingRow);
      if (existing.status !== 'sync_uncertain') {
        throw new DraftWorkflowError(
          'INVALID_TRANSITION',
          `Only "sync_uncertain" records can be reconciled (found "${existing.status}").`,
        );
      }

      const now = new Date().toISOString();
      if (params.resolvedStatus === 'gmail_draft_created') {
        const extId = redactSensitiveText(params.externalDraftId?.trim() ?? '', 120);
        if (!extId) {
          throw new DraftWorkflowError('VALIDATION_FAILED', 'externalDraftId is required when reconciling as created.');
        }
        this.db
          .prepare(
            `UPDATE draft_external_sync
                SET status = 'gmail_draft_created',
                    external_draft_id = ?,
                    last_error_code = NULL,
                    last_error_message = NULL,
                    updated_at = ?,
                    synced_at = ?
              WHERE sync_id = ?`,
          )
          .run(extId, now, now, params.syncId);
      } else {
        const safeReason = redactSensitiveText(
          params.reason ?? 'Reconciled as not created on remote mailbox; eligible for explicit retry.',
          220,
        );
        this.db
          .prepare(
            `UPDATE draft_external_sync
                SET status = 'sync_failed',
                    last_error_code = 'RECONCILED_NOT_CREATED',
                    last_error_message = ?,
                    updated_at = ?
              WHERE sync_id = ?`,
          )
          .run(safeReason, now, params.syncId);
      }

      return rowToSyncRecord(
        this.db.prepare('SELECT * FROM draft_external_sync WHERE sync_id = ?').get(params.syncId)!,
      );
    });
  }

  /**
   * Startup crash recovery: marks abandoned `claiming` records as `sync_uncertain` so
   * crashed workers never block indefinitely and never blindly create duplicate Gmail drafts.
   */
  recoverStaleClaims(opts: { staleAfterMs?: number; now?: Date } = {}): {
    recoveredCount: number;
    recoveredSyncIds: string[];
  } {
    const staleAfterMs =
      typeof opts.staleAfterMs === 'number' && Number.isFinite(opts.staleAfterMs) && opts.staleAfterMs >= 0
        ? opts.staleAfterMs
        : 0;
    const nowDate = opts.now ?? new Date();
    const nowIso = nowDate.toISOString();
    const cutoffIso = new Date(nowDate.getTime() - staleAfterMs).toISOString();

    return this.inImmediateTransaction(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM draft_external_sync
            WHERE status = 'claiming'
              AND updated_at <= ?`,
        )
        .all(cutoffIso);

      const recoveredSyncIds: string[] = [];
      for (const row of rows) {
        const rec = rowToSyncRecord(row);
        const msg = 'External draft claim was interrupted before completion; reconcile before retrying.';
        this.db
          .prepare(
            `UPDATE draft_external_sync
                SET status = 'sync_uncertain',
                    claim_token = NULL,
                    last_error_code = 'INTERRUPTED_CLAIM',
                    last_error_message = ?,
                    updated_at = ?
              WHERE sync_id = ?
                AND status = 'claiming'`,
          )
          .run(msg, nowIso, rec.syncId);
        recoveredSyncIds.push(rec.syncId);

        const draftRow = this.db.prepare('SELECT source_email_id FROM drafts WHERE draft_id = ?').get(rec.draftId);
        this.appendLedgerAudit({
          draftId: rec.draftId,
          emailId: draftRow ? String(draftRow.source_email_id) : rec.draftId,
          attempt: rec.attemptCount,
          eventType: 'draft_external_claim_recovered',
          outcome: 'sync_uncertain',
          details: { syncId: rec.syncId, draftId: rec.draftId, versionNumber: rec.versionNumber },
        });
      }
      return { recoveredCount: recoveredSyncIds.length, recoveredSyncIds };
    });
  }

  getSyncForVersion(draftId: string, versionNumber: number): ExternalDraftSyncRecord | null {
    this.mailOpsStore.getDatabaseConnection();
    const row = this.db
      .prepare('SELECT * FROM draft_external_sync WHERE draft_id = ? AND version_number = ?')
      .get(draftId, versionNumber);
    return row ? rowToSyncRecord(row) : null;
  }

  getLatestSyncForDraft(draftId: string): ExternalDraftSyncRecord | null {
    this.mailOpsStore.getDatabaseConnection();
    const row = this.db
      .prepare('SELECT * FROM draft_external_sync WHERE draft_id = ? ORDER BY version_number DESC LIMIT 1')
      .get(draftId);
    return row ? rowToSyncRecord(row) : null;
  }

  listLatestSyncByDraftMap(): Map<string, ExternalDraftSyncRecord> {
    this.mailOpsStore.getDatabaseConnection();
    const rows = this.db
      .prepare('SELECT * FROM draft_external_sync ORDER BY version_number ASC')
      .all();
    const map = new Map<string, ExternalDraftSyncRecord>();
    for (const row of rows) {
      const rec = rowToSyncRecord(row);
      map.set(rec.draftId, rec);
    }
    return map;
  }
}
