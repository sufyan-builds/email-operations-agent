/**
 * Persistent SQLite mailbox snapshot & AI analysis store.
 *
 * Shares the exact same `SqliteMailOpsStore` connection (zero second database;
 * safe additive `CREATE TABLE IF NOT EXISTS` migrations preserving all existing tables).
 *
 * Purpose (Phase 7B-0 Track E):
 *  - Dashboard `GET` endpoints read strictly from these SQLite snapshots and NEVER
 *    invoke `GmailMailboxProvider` or `EmailIntelligenceProvider`.
 *  - Synchronization and AI analysis are explicit, bounded operations that persist
 *    results durably across restarts and record partial failures honestly.
 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { EmailIntelligenceOutcome } from '../ai/types';
import type {
  GmailAttachmentMetadata,
  GmailMailboxMetadata,
  GmailProviderMode,
  NormalizedGmailMessage,
} from '../gmail/types';
import { computeContentHash, redactSensitiveText } from './redact';
import type { SqliteMailOpsStore } from './sqlite-store';

export type PersistedSyncStateKind = 'not_synced' | 'syncing' | 'completed' | 'partial_error' | 'failed';

export interface PersistedMailboxSyncState {
  state: PersistedSyncStateKind;
  lastSyncId: string | null;
  lastSyncedAt: string | null;
  pagesFetched: number;
  messagesSynced: number;
  messagesAnalyzed: number;
  failedMessages: number;
  failedMessageIds: string[];
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
}

export interface PersistedMessageAnalysis {
  messageId: string;
  contentHash: string;
  outcome: EmailIntelligenceOutcome;
  securityWarnings: string[];
  analyzedAt: string;
}

const SNAPSHOT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mailbox_metadata_snapshots (
  provider_key    TEXT PRIMARY KEY,
  mailbox_label   TEXT NOT NULL,
  messages_total  INTEGER NOT NULL DEFAULT 0 CHECK (messages_total >= 0),
  threads_total   INTEGER NOT NULL DEFAULT 0 CHECK (threads_total >= 0),
  history_id      TEXT,
  mode            TEXT NOT NULL CHECK (mode IN ('mock', 'live')),
  provider_name   TEXT NOT NULL,
  read_only       INTEGER NOT NULL DEFAULT 1 CHECK (read_only = 1),
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mailbox_messages (
  message_id                  TEXT PRIMARY KEY,
  thread_id                   TEXT NOT NULL,
  from_header                 TEXT NOT NULL,
  to_json                     TEXT NOT NULL,
  cc_json                     TEXT NOT NULL,
  subject                     TEXT NOT NULL,
  body                        TEXT NOT NULL,
  received_at                 TEXT,
  labels_json                 TEXT NOT NULL,
  is_unread                   INTEGER NOT NULL DEFAULT 0 CHECK (is_unread IN (0, 1)),
  attachments_json            TEXT NOT NULL,
  headers_json                TEXT NOT NULL,
  body_truncated              INTEGER NOT NULL DEFAULT 0 CHECK (body_truncated IN (0, 1)),
  body_format                 TEXT NOT NULL CHECK (body_format IN ('plain', 'html_converted', 'snippet', 'empty')),
  normalization_warnings_json TEXT NOT NULL,
  content_hash                TEXT NOT NULL,
  sort_order                  INTEGER NOT NULL DEFAULT 0,
  synced_at                   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mailbox_messages_thread
  ON mailbox_messages (thread_id, received_at ASC, sort_order ASC);

CREATE INDEX IF NOT EXISTS idx_mailbox_messages_order
  ON mailbox_messages (sort_order ASC, message_id ASC);

CREATE TABLE IF NOT EXISTS mailbox_analyses (
  message_id              TEXT PRIMARY KEY,
  content_hash            TEXT NOT NULL,
  outcome_json            TEXT NOT NULL,
  security_warnings_json  TEXT NOT NULL,
  analyzed_at             TEXT NOT NULL,
  FOREIGN KEY (message_id) REFERENCES mailbox_messages(message_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS mailbox_sync_state (
  provider_key            TEXT PRIMARY KEY,
  state                   TEXT NOT NULL CHECK (state IN ('not_synced', 'syncing', 'completed', 'partial_error', 'failed')),
  last_sync_id            TEXT,
  last_synced_at          TEXT,
  pages_fetched           INTEGER NOT NULL DEFAULT 0 CHECK (pages_fetched >= 0),
  messages_synced         INTEGER NOT NULL DEFAULT 0 CHECK (messages_synced >= 0),
  messages_analyzed       INTEGER NOT NULL DEFAULT 0 CHECK (messages_analyzed >= 0),
  failed_messages         INTEGER NOT NULL DEFAULT 0 CHECK (failed_messages >= 0),
  failed_message_ids_json TEXT NOT NULL DEFAULT '[]',
  last_error_code         TEXT,
  last_error_message      TEXT
);
`;

type SqlRow = Record<string, SQLOutputValue>;

function parseJsonSafe<T>(raw: SQLOutputValue, fallback: T): T {
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

function rowToNormalizedMessage(row: SqlRow): NormalizedGmailMessage {
  return {
    source: 'gmail',
    id: String(row.message_id),
    threadId: String(row.thread_id),
    from: String(row.from_header),
    to: parseJsonSafe<string[]>(row.to_json, []),
    cc: parseJsonSafe<string[]>(row.cc_json, []),
    subject: String(row.subject),
    body: String(row.body),
    receivedAt: row.received_at === null || row.received_at === undefined ? null : String(row.received_at),
    labels: parseJsonSafe<string[]>(row.labels_json, []),
    isUnread: Number(row.is_unread) === 1,
    attachments: parseJsonSafe<GmailAttachmentMetadata[]>(row.attachments_json, []),
    headers: parseJsonSafe<Record<string, string>>(row.headers_json, {}),
    bodyTruncated: Number(row.body_truncated) === 1,
    bodyFormat: String(row.body_format) as NormalizedGmailMessage['bodyFormat'],
    normalizationWarnings: parseJsonSafe<string[]>(row.normalization_warnings_json, []),
  };
}

function rowToMailboxMetadata(row: SqlRow): GmailMailboxMetadata {
  return {
    mailboxLabel: String(row.mailbox_label),
    messagesTotal: Number(row.messages_total),
    threadsTotal: Number(row.threads_total),
    historyId: row.history_id === null || row.history_id === undefined ? null : String(row.history_id),
    mode: String(row.mode) as GmailProviderMode,
    providerName: String(row.provider_name),
    readOnly: true,
  };
}

function rowToSyncState(row: SqlRow): PersistedMailboxSyncState {
  return {
    state: String(row.state) as PersistedSyncStateKind,
    lastSyncId: row.last_sync_id === null || row.last_sync_id === undefined ? null : String(row.last_sync_id),
    lastSyncedAt: row.last_synced_at === null || row.last_synced_at === undefined ? null : String(row.last_synced_at),
    pagesFetched: Number(row.pages_fetched),
    messagesSynced: Number(row.messages_synced),
    messagesAnalyzed: Number(row.messages_analyzed),
    failedMessages: Number(row.failed_messages),
    failedMessageIds: parseJsonSafe<string[]>(row.failed_message_ids_json, []),
    lastErrorCode: row.last_error_code === null || row.last_error_code === undefined ? null : String(row.last_error_code),
    lastErrorMessage:
      row.last_error_message === null || row.last_error_message === undefined ? null : String(row.last_error_message),
  };
}

const DEFAULT_PROVIDER_KEY = 'default';

export class SqliteMailboxSnapshotStore {
  private readonly mailOpsStore: SqliteMailOpsStore;
  private readonly db: DatabaseSync;

  constructor(mailOpsStore: SqliteMailOpsStore) {
    this.mailOpsStore = mailOpsStore;
    this.db = mailOpsStore.getDatabaseConnection();
    this.db.exec(SNAPSHOT_SCHEMA_SQL);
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
        /* ignore rollback failure */
      }
      throw err;
    }
  }

  countMessages(): number {
    this.mailOpsStore.getDatabaseConnection();
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM mailbox_messages').get();
    return Number(row?.cnt ?? 0);
  }

  hasMessages(): boolean {
    return this.countMessages() > 0;
  }

  getMailboxMetadata(): GmailMailboxMetadata | null {
    this.mailOpsStore.getDatabaseConnection();
    const row = this.db
      .prepare('SELECT * FROM mailbox_metadata_snapshots WHERE provider_key = ?')
      .get(DEFAULT_PROVIDER_KEY);
    return row ? rowToMailboxMetadata(row) : null;
  }

  upsertMailboxMetadata(meta: GmailMailboxMetadata): void {
    const now = new Date().toISOString();
    this.inImmediateTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO mailbox_metadata_snapshots (
             provider_key, mailbox_label, messages_total, threads_total, history_id,
             mode, provider_name, read_only, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT(provider_key) DO UPDATE SET
             mailbox_label = excluded.mailbox_label,
             messages_total = excluded.messages_total,
             threads_total = excluded.threads_total,
             history_id = excluded.history_id,
             mode = excluded.mode,
             provider_name = excluded.provider_name,
             updated_at = excluded.updated_at`,
        )
        .run(
          DEFAULT_PROVIDER_KEY,
          meta.mailboxLabel,
          meta.messagesTotal,
          meta.threadsTotal,
          meta.historyId,
          meta.mode,
          meta.providerName,
          now,
        );
    });
  }

  upsertMessagesBatch(messages: readonly NormalizedGmailMessage[]): void {
    const now = new Date().toISOString();
    this.inImmediateTransaction(() => {
      const stmt = this.db.prepare(
        `INSERT INTO mailbox_messages (
           message_id, thread_id, from_header, to_json, cc_json, subject, body,
           received_at, labels_json, is_unread, attachments_json, headers_json,
           body_truncated, body_format, normalization_warnings_json, content_hash,
           sort_order, synced_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET
           thread_id = excluded.thread_id,
           from_header = excluded.from_header,
           to_json = excluded.to_json,
           cc_json = excluded.cc_json,
           subject = excluded.subject,
           body = excluded.body,
           received_at = excluded.received_at,
           labels_json = excluded.labels_json,
           is_unread = excluded.is_unread,
           attachments_json = excluded.attachments_json,
           headers_json = excluded.headers_json,
           body_truncated = excluded.body_truncated,
           body_format = excluded.body_format,
           normalization_warnings_json = excluded.normalization_warnings_json,
           content_hash = excluded.content_hash,
           sort_order = excluded.sort_order,
           synced_at = excluded.synced_at`,
      );
      messages.forEach((msg, index) => {
        stmt.run(
          msg.id,
          msg.threadId,
          msg.from,
          JSON.stringify(msg.to),
          JSON.stringify(msg.cc),
          msg.subject,
          msg.body,
          msg.receivedAt,
          JSON.stringify(msg.labels),
          msg.isUnread ? 1 : 0,
          JSON.stringify(msg.attachments),
          JSON.stringify(msg.headers),
          msg.bodyTruncated ? 1 : 0,
          msg.bodyFormat,
          JSON.stringify(msg.normalizationWarnings),
          computeContentHash(msg),
          index,
          now,
        );
      });
    });
  }

  listMessages(limit = 500): NormalizedGmailMessage[] {
    this.mailOpsStore.getDatabaseConnection();
    const bounded = Math.min(Math.max(Math.floor(limit), 1), 1000);
    const rows = this.db
      .prepare('SELECT * FROM mailbox_messages ORDER BY sort_order ASC, message_id ASC LIMIT ?')
      .all(bounded);
    return rows.map(rowToNormalizedMessage);
  }

  getMessage(messageId: string): NormalizedGmailMessage | null {
    this.mailOpsStore.getDatabaseConnection();
    const row = this.db.prepare('SELECT * FROM mailbox_messages WHERE message_id = ?').get(messageId);
    return row ? rowToNormalizedMessage(row) : null;
  }

  getThreadMessages(threadId: string): NormalizedGmailMessage[] {
    this.mailOpsStore.getDatabaseConnection();
    const rows = this.db
      .prepare('SELECT * FROM mailbox_messages WHERE thread_id = ? ORDER BY received_at ASC, sort_order ASC, message_id ASC')
      .all(threadId);
    return rows.map(rowToNormalizedMessage);
  }

  getAnalysis(messageId: string): PersistedMessageAnalysis | null {
    this.mailOpsStore.getDatabaseConnection();
    const row = this.db.prepare('SELECT * FROM mailbox_analyses WHERE message_id = ?').get(messageId);
    if (!row) return null;
    const outcome = parseJsonSafe<EmailIntelligenceOutcome | null>(row.outcome_json, null);
    if (!outcome) return null;
    return {
      messageId: String(row.message_id),
      contentHash: String(row.content_hash),
      outcome,
      securityWarnings: parseJsonSafe<string[]>(row.security_warnings_json, []),
      analyzedAt: String(row.analyzed_at),
    };
  }

  listAnalysesMap(): Map<string, PersistedMessageAnalysis> {
    this.mailOpsStore.getDatabaseConnection();
    const rows = this.db.prepare('SELECT * FROM mailbox_analyses').all();
    const map = new Map<string, PersistedMessageAnalysis>();
    for (const row of rows) {
      const outcome = parseJsonSafe<EmailIntelligenceOutcome | null>(row.outcome_json, null);
      if (!outcome) continue;
      const entry: PersistedMessageAnalysis = {
        messageId: String(row.message_id),
        contentHash: String(row.content_hash),
        outcome,
        securityWarnings: parseJsonSafe<string[]>(row.security_warnings_json, []),
        analyzedAt: String(row.analyzed_at),
      };
      map.set(entry.messageId, entry);
    }
    return map;
  }

  upsertAnalysis(
    messageId: string,
    contentHash: string,
    outcome: EmailIntelligenceOutcome,
    securityWarnings: readonly string[],
  ): void {
    const now = new Date().toISOString();
    this.inImmediateTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO mailbox_analyses (
             message_id, content_hash, outcome_json, security_warnings_json, analyzed_at
           ) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(message_id) DO UPDATE SET
             content_hash = excluded.content_hash,
             outcome_json = excluded.outcome_json,
             security_warnings_json = excluded.security_warnings_json,
             analyzed_at = excluded.analyzed_at`,
        )
        .run(
          messageId,
          contentHash,
          JSON.stringify(outcome),
          JSON.stringify(securityWarnings),
          now,
        );
    });
  }

  getSyncState(): PersistedMailboxSyncState {
    this.mailOpsStore.getDatabaseConnection();
    const row = this.db
      .prepare('SELECT * FROM mailbox_sync_state WHERE provider_key = ?')
      .get(DEFAULT_PROVIDER_KEY);
    if (!row) {
      return {
        state: 'not_synced',
        lastSyncId: null,
        lastSyncedAt: null,
        pagesFetched: 0,
        messagesSynced: 0,
        messagesAnalyzed: 0,
        failedMessages: 0,
        failedMessageIds: [],
        lastErrorCode: null,
        lastErrorMessage: null,
      };
    }
    return rowToSyncState(row);
  }

  saveSyncState(state: PersistedMailboxSyncState): void {
    this.inImmediateTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO mailbox_sync_state (
             provider_key, state, last_sync_id, last_synced_at, pages_fetched,
             messages_synced, messages_analyzed, failed_messages, failed_message_ids_json,
             last_error_code, last_error_message
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(provider_key) DO UPDATE SET
             state = excluded.state,
             last_sync_id = excluded.last_sync_id,
             last_synced_at = excluded.last_synced_at,
             pages_fetched = excluded.pages_fetched,
             messages_synced = excluded.messages_synced,
             messages_analyzed = excluded.messages_analyzed,
             failed_messages = excluded.failed_messages,
             failed_message_ids_json = excluded.failed_message_ids_json,
             last_error_code = excluded.last_error_code,
             last_error_message = excluded.last_error_message`,
        )
        .run(
          DEFAULT_PROVIDER_KEY,
          state.state,
          state.lastSyncId,
          state.lastSyncedAt,
          state.pagesFetched,
          state.messagesSynced,
          state.messagesAnalyzed,
          state.failedMessages,
          JSON.stringify(state.failedMessageIds.slice(0, 100)),
          state.lastErrorCode,
          state.lastErrorMessage ? redactSensitiveText(state.lastErrorMessage, 240) : null,
        );
    });
  }
}
